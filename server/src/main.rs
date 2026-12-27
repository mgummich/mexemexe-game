//! MEXEMEXE! online WebSocket + HTTP server process entrypoint (`mexe-server`).

use std::alloc::{GlobalAlloc, Layout, System};
use std::convert::Infallible;
use std::fs;
use std::future::Future;
use std::hash::{Hash, Hasher};
use std::io::{ErrorKind, Read, Write};
use std::net::{IpAddr, SocketAddr, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Body;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{FromRequestParts, Request};
use axum::http::{header, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::{TokioIo, TokioTimer};
use serde_json::json;
use tokio::net::TcpListener;
use tokio::sync::{mpsc, watch, Notify};

use mexe_server::app::{in_message_handler, ServerApp, ServerAppOptions};
use mexe_server::config::{load_config_from_process_env, Config, Mode, DEFAULT_PORT};
use mexe_server::connections::{client_ip, Sock};
use mexe_server::log::Logger;
use mexe_server::protocol::PROTOCOL_VERSION;

// ---------------------------------------------------------------------------
// Zero-dependency atomic heap tracker for `/metrics` (`mexemexe_heap_used_bytes`)
// ---------------------------------------------------------------------------

struct TrackingAllocator;

static HEAP_ALLOCATED: AtomicUsize = AtomicUsize::new(0);

#[global_allocator]
static GLOBAL_ALLOC: TrackingAllocator = TrackingAllocator;

unsafe impl GlobalAlloc for TrackingAllocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        // SAFETY: delegates directly to std::alloc::System with unmodified layout.
        let ptr = unsafe { System.alloc(layout) };
        if !ptr.is_null() {
            HEAP_ALLOCATED.fetch_add(layout.size(), Ordering::Relaxed);
        }
        ptr
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        // SAFETY: delegates directly to std::alloc::System with unmodified ptr and layout.
        unsafe { System.dealloc(ptr, layout) };
        HEAP_ALLOCATED.fetch_sub(layout.size(), Ordering::Relaxed);
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        // SAFETY: delegates directly to std::alloc::System with unmodified arguments.
        let new_ptr = unsafe { System.realloc(ptr, layout, new_size) };
        if !new_ptr.is_null() {
            if new_size >= layout.size() {
                HEAP_ALLOCATED.fetch_add(new_size - layout.size(), Ordering::Relaxed);
            } else {
                HEAP_ALLOCATED.fetch_sub(layout.size() - new_size, Ordering::Relaxed);
            }
        }
        new_ptr
    }
}

fn allocated_heap_bytes() -> usize {
    HEAP_ALLOCATED.load(Ordering::Relaxed)
}

fn resident_memory_bytes() -> usize {
    #[cfg(target_os = "linux")]
    {
        if let Ok(statm) = fs::read_to_string("/proc/self/statm") {
            if let Some(rss_pages) = statm
                .split_whitespace()
                .nth(1)
                .and_then(|s| s.parse::<usize>().ok())
            {
                // SAFETY: sysconf(_SC_PAGESIZE) is thread-safe and has no memory hazards.
                let page_size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
                let page_bytes = usize::try_from(page_size).unwrap_or(4096);
                return rss_pages.saturating_mul(page_bytes);
            }
        }
    }
    #[cfg(unix)]
    {
        // SAFETY: zero-initialized libc::rusage passed to getrusage(RUSAGE_SELF).
        unsafe {
            let mut usage: libc::rusage = std::mem::zeroed();
            if libc::getrusage(libc::RUSAGE_SELF, &mut usage) == 0 {
                let raw = usize::try_from(usage.ru_maxrss).unwrap_or(0);
                #[cfg(target_os = "macos")]
                {
                    return raw;
                }
                #[cfg(not(target_os = "macos"))]
                {
                    return raw.saturating_mul(1024);
                }
            }
        }
    }
    allocated_heap_bytes()
}

// ---------------------------------------------------------------------------
// `--healthcheck` CLI probe for distroless/scratch containers (no wget/curl)
// ---------------------------------------------------------------------------

fn run_cli_healthcheck() -> i32 {
    let port = std::env::var("PORT")
        .ok()
        .and_then(|s| s.trim().parse::<u16>().ok())
        .unwrap_or(DEFAULT_PORT);
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_secs(2)) else {
        return 1;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
    let req = format!(
        "GET /health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return 1;
    }
    let mut resp = String::new();
    if stream.read_to_string(&mut resp).is_err() {
        return 1;
    }
    let ok_status = resp.starts_with("HTTP/1.1 200") || resp.starts_with("HTTP/1.0 200");
    if ok_status && resp.contains("\"ok\":true") {
        0
    } else {
        1
    }
}

// ---------------------------------------------------------------------------
// Live WebSocket handle implementing `Sock`
// ---------------------------------------------------------------------------

const SWEEP_INTERVAL_MS: u64 = 30_000;
const HEARTBEAT_INTERVAL_MS: u64 = 15_000;
const TURN_TICK_MS: u64 = 1_000;
const MAX_PAYLOAD_BYTES: usize = 16 * 1024;
const SHUTDOWN_TIMEOUT_MS: u64 = 5_000;
/// Admission runs after the upgrade, so no connection cap covers a request still being received.
const HEADER_READ_TIMEOUT: Duration = Duration::from_secs(10);
/// Longest a closing socket may wait on a peer that is not reading.
const CLOSE_TIMEOUT: Duration = Duration::from_secs(2);

type WsTx = SplitSink<WebSocket, Message>;
type WsRx = SplitStream<WebSocket>;
type CloseReason = Option<(u16, String)>;

enum WsCmd {
    Text(String),
    Ping,
    Close(CloseReason),
}

static NEXT_CONN_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Clone)]
struct LiveSock {
    id: u64,
    open: Arc<AtomicBool>,
    tx: mpsc::UnboundedSender<WsCmd>,
    /// Not a `WsCmd`: a peer that stops reading blocks the queue, which is when this is needed.
    terminated: Arc<Notify>,
}

impl LiveSock {
    fn new(tx: mpsc::UnboundedSender<WsCmd>) -> Self {
        Self {
            id: NEXT_CONN_ID.fetch_add(1, Ordering::Relaxed),
            open: Arc::new(AtomicBool::new(true)),
            tx,
            terminated: Arc::new(Notify::new()),
        }
    }

    fn mark_closed(&self) {
        self.open.store(false, Ordering::Release);
    }
}

impl PartialEq for LiveSock {
    fn eq(&self, other: &Self) -> bool {
        self.id == other.id
    }
}

impl Eq for LiveSock {}

impl Hash for LiveSock {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.id.hash(state);
    }
}

impl Sock for LiveSock {
    fn is_open(&self) -> bool {
        self.open.load(Ordering::Acquire)
    }

    fn send_text(&self, data: String) -> Result<(), String> {
        self.tx
            .send(WsCmd::Text(data))
            .map_err(|_| "channel closed".to_owned())
    }

    fn close_with(&self, code: Option<u16>, reason: &str) {
        self.open.store(false, Ordering::Release);
        let frame = code.map(|c| (c, reason.to_owned()));
        let _ = self.tx.send(WsCmd::Close(frame));
    }

    fn send_ping(&self) {
        let _ = self.tx.send(WsCmd::Ping);
    }

    fn terminate(&self) {
        self.open.store(false, Ordering::Release);
        self.terminated.notify_one();
    }
}

struct SharedState {
    config: Config,
    app: Mutex<ServerApp<LiveSock>>,
    /// Running socket tasks, which shutdown waits for.
    live_sockets: watch::Sender<usize>,
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    std::hint::black_box(diff) == 0
}

fn metrics_allowed(config: &Config, auth_header: Option<&HeaderValue>) -> bool {
    let Some(token) = config.metrics_token.as_deref() else {
        return config.mode != Mode::Production;
    };
    let Some(header_bytes) = auth_header.map(HeaderValue::as_bytes) else {
        return false;
    };
    let expected = format!("Bearer {token}");
    constant_time_eq(header_bytes, expected.as_bytes())
}

fn normalize_peer_ip(ip: IpAddr) -> String {
    match ip {
        IpAddr::V4(v4) => v4.to_string(),
        IpAddr::V6(v6) => v6
            .to_ipv4_mapped()
            .map_or_else(|| v6.to_string(), |v4| v4.to_string()),
    }
}

fn is_benign_disconnect_error(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    lower.contains("connection reset")
        || lower.contains("without closing handshake")
        || lower.contains("broken pipe")
        || lower.contains("connection closed")
        || lower.contains("already closed")
        || lower.contains("unexpected eof")
}

fn is_oversized_error(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    lower.contains("space limit exceeded")
        || lower.contains("message too long")
        || lower.contains("frame too long")
        || lower.contains("too big")
}

async fn graceful_ws_close(mut ws_tx: WsTx, mut ws_rx: WsRx, frame: CloseReason) {
    let cf = frame.map(|(code, reason)| CloseFrame {
        code,
        reason: reason.into(),
    });
    if ws_tx.send(Message::Close(cf)).await.is_ok() {
        let _ = ws_tx.flush().await;
        // Drain unread in-flight frames briefly until the peer echoes Close/EOF so the OS
        // kernel closes with FIN instead of RST (which turns close code 1008 into 1006).
        let _ = tokio::time::timeout(Duration::from_millis(500), async {
            while let Some(msg) = ws_rx.next().await {
                match msg {
                    Ok(Message::Close(_)) | Err(_) => break,
                    _ => {}
                }
            }
        })
        .await;
    }
    let _ = ws_tx.close().await;
}

async fn handle_socket(shared: Arc<SharedState>, socket: WebSocket, ip: String) {
    shared.live_sockets.send_modify(|n| *n += 1);
    serve_socket(&shared, socket, &ip).await;
    shared.live_sockets.send_modify(|n| *n -= 1);
}

async fn serve_socket(shared: &SharedState, socket: WebSocket, ip: &str) {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let live = LiveSock::new(tx);
    let admitted = shared.app.lock().unwrap().admit_connection(live.clone(), ip);
    let (mut ws_tx, mut ws_rx) = socket.split();

    if !admitted {
        let mut close_frame = None;
        while let Ok(cmd) = rx.try_recv() {
            if let WsCmd::Close(frame) = cmd {
                close_frame = frame;
                break;
            }
        }
        let _ = tokio::time::timeout(CLOSE_TIMEOUT, graceful_ws_close(ws_tx, ws_rx, close_frame)).await;
        return;
    }

    // Outside the pump, so it also interrupts a send blocked on a full socket buffer.
    let pending_close = tokio::select! {
        biased;
        () = live.terminated.notified() => None,
        close = pump_socket(shared, &live, &mut rx, &mut ws_tx, &mut ws_rx) => close,
    };

    live.mark_closed();
    shared.app.lock().unwrap().handle_disconnect(&live);
    if let Some(frame) = pending_close {
        let _ = tokio::time::timeout(CLOSE_TIMEOUT, graceful_ws_close(ws_tx, ws_rx, frame)).await;
    }
}

/// Runs one admitted socket until it ends. `Some` means the server asked for a closing handshake.
async fn pump_socket(
    shared: &SharedState,
    live: &LiveSock,
    rx: &mut mpsc::UnboundedReceiver<WsCmd>,
    ws_tx: &mut WsTx,
    ws_rx: &mut WsRx,
) -> Option<CloseReason> {
    loop {
        tokio::select! {
            biased;
            cmd = rx.recv() => {
                match cmd {
                    Some(WsCmd::Text(text)) => {
                        if ws_tx.send(Message::Text(text.into())).await.is_err() {
                            break;
                        }
                    }
                    Some(WsCmd::Ping) => {
                        if ws_tx.send(Message::Ping(Default::default())).await.is_err() {
                            break;
                        }
                    }
                    Some(WsCmd::Close(frame)) => return Some(frame),
                    None => break,
                }
            }
            incoming = ws_rx.next() => {
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        shared.app.lock().unwrap().handle_raw_message(live, &text);
                    }
                    Some(Ok(Message::Binary(bin))) => {
                        match std::str::from_utf8(&bin) {
                            Ok(text) => shared.app.lock().unwrap().handle_raw_message(live, text),
                            Err(_) => {
                                shared.app.lock().unwrap().note_socket_error("InvalidUtf8", Some("invalid utf-8"));
                                break;
                            }
                        }
                    }
                    Some(Ok(Message::Pong(_))) => {
                        shared.app.lock().unwrap().mark_alive(live);
                    }
                    Some(Ok(Message::Ping(_))) => {
                        let _ = ws_tx.flush().await;
                    }
                    Some(Ok(Message::Close(_))) | None => {
                        break;
                    }
                    Some(Err(err)) => {
                        let err_str = err.to_string();
                        if is_oversized_error(&err_str) {
                            // Ensure tungstenite's queued 1009 CloseFrame reaches the peer.
                            let _ = ws_tx.flush().await;
                            let _ = ws_tx.send(Message::Close(Some(CloseFrame {
                                code: 1009,
                                reason: "message too big".into(),
                            }))).await;
                            let _ = ws_tx.close().await;
                        } else if !is_benign_disconnect_error(&err_str) {
                            shared.app.lock().unwrap().note_socket_error("WebSocketError", Some(&err_str));
                        }
                        break;
                    }
                }
            }
        }
    }
    None
}

async fn handle_request(shared: Arc<SharedState>, peer_addr: SocketAddr, req: Request) -> Response {
    let (mut parts, _body) = req.into_parts();

    // WebSocket upgrades on any path (`/` locally, `/ws` behind Traefik/Caddy).
    if parts.headers.contains_key(header::UPGRADE) {
        let origin = parts
            .headers
            .get(header::ORIGIN)
            .and_then(|v| v.to_str().ok());
        let allowed = shared.app.lock().unwrap().verify_origin(origin);
        if !allowed {
            return StatusCode::UNAUTHORIZED.into_response();
        }
        return match WebSocketUpgrade::from_request_parts(&mut parts, &shared).await {
            Ok(ws) => {
                // Lossy, never dropped: the client controls the left of this header, and losing
                // the whole value would hide the address the proxy appended on the right.
                let xff_vals: Vec<_> = parts
                    .headers
                    .get_all("x-forwarded-for")
                    .iter()
                    .map(|v| String::from_utf8_lossy(v.as_bytes()))
                    .collect();
                let xff = (!xff_vals.is_empty()).then(|| xff_vals.join(", "));
                let remote_ip = normalize_peer_ip(peer_addr.ip());
                let ip = client_ip(
                    Some(&remote_ip),
                    xff.as_deref(),
                    shared.config.trusted_proxy_hops,
                );
                ws.max_message_size(MAX_PAYLOAD_BYTES)
                    .max_frame_size(MAX_PAYLOAD_BYTES)
                    .on_upgrade(move |socket| handle_socket(shared, socket, ip))
            }
            Err(rejection) => rejection.into_response(),
        };
    }

    match (&parts.method, parts.uri.path()) {
        (&Method::GET | &Method::HEAD, "/health") => {
            let snap = shared.app.lock().unwrap().health_snapshot();
            let body = serde_json::to_string(&snap).expect("health json");
            (
                StatusCode::OK,
                [(header::CONTENT_TYPE, "application/json")],
                body,
            )
                .into_response()
        }
        (&Method::GET | &Method::HEAD, "/metrics") => {
            if !metrics_allowed(&shared.config, parts.headers.get(header::AUTHORIZATION)) {
                return StatusCode::NOT_FOUND.into_response();
            }
            let body = shared
                .app
                .lock()
                .unwrap()
                .render_app_metrics(allocated_heap_bytes(), resident_memory_bytes());
            (
                StatusCode::OK,
                [(
                    header::CONTENT_TYPE,
                    "text/plain; version=0.0.4; charset=utf-8",
                )],
                body,
            )
                .into_response()
        }
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

fn build_version() -> String {
    for candidate in ["package.json", "../package.json"] {
        if let Ok(raw) = fs::read_to_string(candidate) {
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
                if let Some(v) = val.get("version").and_then(serde_json::Value::as_str) {
                    return v.to_owned();
                }
            }
        }
    }
    env!("CARGO_PKG_VERSION").to_owned()
}

fn errno_code(kind: ErrorKind) -> &'static str {
    match kind {
        ErrorKind::AddrInUse => "EADDRINUSE",
        ErrorKind::PermissionDenied => "EACCES",
        ErrorKind::AddrNotAvailable => "EADDRNOTAVAIL",
        _ => "UNKNOWN",
    }
}

#[cfg(unix)]
async fn wait_for_shutdown_signal() -> &'static str {
    use tokio::signal::unix::{signal, SignalKind};
    let mut sigterm = signal(SignalKind::terminate()).expect("SIGTERM listener");
    let mut sigint = signal(SignalKind::interrupt()).expect("SIGINT listener");
    tokio::select! {
        _ = sigterm.recv() => "SIGTERM",
        _ = sigint.recv() => "SIGINT",
    }
}

#[cfg(not(unix))]
async fn wait_for_shutdown_signal() -> &'static str {
    let _ = tokio::signal::ctrl_c().await;
    "SIGINT"
}

/// `axum::serve` cannot set a header read timeout, hence the hand-written accept loop.
async fn serve_http(
    listener: TcpListener,
    shared: Arc<SharedState>,
    shutdown: impl Future<Output = ()>,
) {
    let mut http = http1::Builder::new();
    http.timer(TokioTimer::new())
        .header_read_timeout(HEADER_READ_TIMEOUT);
    tokio::pin!(shutdown);
    loop {
        let (stream, peer_addr) = tokio::select! {
            () = &mut shutdown => return,
            accepted = listener.accept() => match accepted {
                Ok(conn) => conn,
                Err(err) => {
                    // A connection that died in the backlog says nothing about the listener;
                    // anything else (out of descriptors) needs a pause, not a hot loop.
                    if !matches!(
                        err.kind(),
                        ErrorKind::ConnectionRefused
                            | ErrorKind::ConnectionAborted
                            | ErrorKind::ConnectionReset
                    ) {
                        tokio::time::sleep(Duration::from_secs(1)).await;
                    }
                    continue;
                }
            },
        };
        let shared = Arc::clone(&shared);
        let service = service_fn(move |req: hyper::Request<Incoming>| {
            let shared = Arc::clone(&shared);
            async move {
                Ok::<_, Infallible>(handle_request(shared, peer_addr, req.map(Body::new)).await)
            }
        });
        let conn = http
            .serve_connection(TokioIo::new(stream), service)
            .with_upgrades();
        // An error here is the peer's: a malformed request, a reset or the header timeout.
        tokio::spawn(async move {
            let _ = conn.await;
        });
    }
}

fn main() {
    if std::env::args().skip(1).any(|a| a == "--healthcheck") {
        std::process::exit(run_cli_healthcheck());
    }

    let config = match load_config_from_process_env() {
        Ok(cfg) => cfg,
        Err(err) => {
            eprintln!("[config] {err}");
            std::process::exit(1);
        }
    };

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    rt.block_on(async_main(config));
}

/// A panic outside a message handler leaves the app half-changed behind a poisoned lock, so exit
/// and let the supervisor restart. Logs where it happened, never its text: that can hold game data.
fn exit_on_unhandled_panic(log: Logger) {
    std::panic::set_hook(Box::new(move |info| {
        let handled = in_message_handler();
        let event = if handled { "message_handler_panic" } else { "uncaught_exception" };
        let location = info.location().map(|l| format!("{}:{}", l.file(), l.line()));
        log.error(event, Some(json!({ "errorType": "PanicError", "location": location })));
        if !handled {
            std::process::exit(1);
        }
    }));
}

async fn async_main(config: Config) {
    let log = Logger::new(config.log_level);
    exit_on_unhandled_panic(log.clone());
    let bind_target = (config.host.as_str(), config.port);
    let listener = match TcpListener::bind(bind_target).await {
        Ok(l) => l,
        Err(err) => {
            log.error(
                "server_listen_failed",
                Some(json!({
                    "port": config.port,
                    "host": config.host,
                    "errno": errno_code(err.kind()),
                })),
            );
            std::process::exit(1);
        }
    };
    let actual_port = listener.local_addr().map_or(config.port, |a| a.port());

    let app = ServerApp::new(ServerAppOptions {
        config: config.clone(),
        log: log.clone(),
        counters: None,
        rooms: None,
        queue: None,
        now: None,
    });

    log.info(
        "server_listening",
        Some(json!({
            "port": actual_port,
            "host": config.host,
            "mode": config.mode.as_str(),
            "build": build_version(),
            "protocol": PROTOCOL_VERSION,
            "maxRooms": config.max_rooms,
        })),
    );

    let shared = Arc::new(SharedState {
        config,
        app: Mutex::new(app),
        live_sockets: watch::Sender::new(0),
    });

    let stop_timers = Arc::new(Notify::new());

    let sweep_shared = Arc::clone(&shared);
    let sweep_stop = Arc::clone(&stop_timers);
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_millis(SWEEP_INTERVAL_MS));
        interval.tick().await;
        loop {
            tokio::select! {
                _ = sweep_stop.notified() => break,
                _ = interval.tick() => sweep_shared.app.lock().unwrap().sweep(),
            }
        }
    });

    let hb_shared = Arc::clone(&shared);
    let hb_stop = Arc::clone(&stop_timers);
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_millis(HEARTBEAT_INTERVAL_MS));
        interval.tick().await;
        loop {
            tokio::select! {
                _ = hb_stop.notified() => break,
                _ = interval.tick() => hb_shared.app.lock().unwrap().heartbeat(),
            }
        }
    });

    let tick_shared = Arc::clone(&shared);
    let tick_stop = Arc::clone(&stop_timers);
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_millis(TURN_TICK_MS));
        interval.tick().await;
        loop {
            tokio::select! {
                _ = tick_stop.notified() => break,
                _ = interval.tick() => tick_shared.app.lock().unwrap().tick_turns(None),
            }
        }
    });

    serve_http(listener, Arc::clone(&shared), async {
        let sig = wait_for_shutdown_signal().await;
        log.info("shutdown_start", Some(json!({ "signal": sig })));
    })
    .await;

    stop_timers.notify_waiters();
    let mut live_sockets = shared.live_sockets.subscribe();
    shared.app.lock().unwrap().shutdown_connections();
    let drained = tokio::time::timeout(
        Duration::from_millis(SHUTDOWN_TIMEOUT_MS),
        live_sockets.wait_for(|n| *n == 0),
    )
    .await
    .is_ok();
    if !drained {
        log.error("shutdown_timeout", None);
        std::process::exit(1);
    }

    log.info("shutdown_complete", None);
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use mexe_server::config::load_config;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    use super::*;

    /// Runs itself in a child process, because the behaviour under test ends the process.
    #[test]
    fn a_panic_outside_a_message_handler_exits_without_leaking_its_text() {
        const CHILD: &str = "MEXE_TEST_PANIC_CHILD";
        if std::env::var_os(CHILD).is_some() {
            exit_on_unhandled_panic(Logger::new(mexe_server::config::LogLevel::Info));
            panic!("SECRET_PLAYER");
        }
        let out = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "tests::a_panic_outside_a_message_handler_exits_without_leaking_its_text"])
            .env(CHILD, "1")
            .output()
            .unwrap();
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert_eq!(out.status.code(), Some(1), "{stderr}");
        assert!(stderr.contains("\"event\":\"uncaught_exception\""), "{stderr}");
        assert!(stderr.contains("main.rs:"), "{stderr}");
        assert!(!stderr.contains("SECRET_PLAYER"), "{stderr}");
    }

    #[tokio::test]
    async fn heartbeat_drops_a_peer_that_stopped_reading() {
        let config = load_config(&HashMap::new()).unwrap();
        let shared = Arc::new(SharedState {
            app: Mutex::new(ServerApp::new(ServerAppOptions {
                config: config.clone(),
                log: Logger::new(config.log_level),
                counters: None,
                rooms: None,
                queue: None,
                now: None,
            })),
            config,
            live_sockets: watch::Sender::new(0),
        });
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(serve_http(listener, Arc::clone(&shared), std::future::pending()));

        let mut peer = tokio::net::TcpStream::connect(addr).await.unwrap();
        peer.write_all(
            b"GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\
              Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
        )
        .await
        .unwrap();
        let mut head = [0u8; 12];
        peer.read_exact(&mut head).await.unwrap();
        assert_eq!(&head, b"HTTP/1.1 101");

        let mut live_sockets = shared.live_sockets.subscribe();
        live_sockets.wait_for(|n| *n == 1).await.unwrap();
        let live = shared.app.lock().unwrap().connections.keys().next().cloned().unwrap();
        // Far more than the kernel buffers for a peer that never reads: the send blocks.
        live.send_text("x".repeat(32 * 1024 * 1024)).unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;

        shared.app.lock().unwrap().heartbeat();
        shared.app.lock().unwrap().heartbeat();
        tokio::time::timeout(Duration::from_secs(2), live_sockets.wait_for(|n| *n == 0))
            .await
            .expect("a missed heartbeat must end a socket whose send is blocked")
            .unwrap();
        assert!(shared.app.lock().unwrap().connections.is_empty());
        drop(peer);
    }
}
