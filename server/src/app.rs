//! Constructible protocol dispatcher, broadcaster, rate-limit coordinator, and tick runner
//! matching `server/app.ts` (ARCH-013).

use std::cell::Cell;
use std::collections::{HashMap, HashSet};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::Arc;

use serde::Serialize;
use serde_json::json;

use crate::config::Config;
use crate::connections::{
    attach_socket, close_room_sockets, detach_socket, evict_seat, hit_flood, hit_join_limit,
    hit_list_limit, hit_queue_limit, hit_resync_limit, hit_room_create_limit, move_socket,
    new_conn_state, origin_allowed, prune_counters, reap_dead_sockets, ConnState, Counter, Sock,
};
use crate::log::{error_fields, Logger};
use crate::matchmaking::{MatchQueue, QueueEntry};
use crate::metrics::{render_metrics, Counters, MetricsSnapshot};
use crate::protocol::{
    parse_client_message, ClientMessage, PartyState, QueueStatus, ServerErrorCode, ServerMessage,
    DEFAULT_QUEUE_TARGET, DEFAULT_ROOM_SETTINGS, DEFAULT_ROOM_VISIBILITY, MAX_SEATS,
    PROTOCOL_VERSION,
};
use crate::replay::Replay;
use crate::rooms::{system_now_ms, RoomManager, RoomManagerDeps, TurnOutcome};
use crate::rules::{RulesError, RulesErrorCode};

const ROOM_CREATE_WINDOW_MS: i64 = 60_000;
const RESYNC_WINDOW_MS: i64 = 10_000;
const RESYNC_MAX: usize = 5;
const LIST_WINDOW_MS: i64 = 10_000;
const LIST_MAX: usize = 12;
const QUEUE_WINDOW_MS: i64 = 10_000;
const QUEUE_MAX: usize = 10;
const FLOOD_WINDOW_MS: i64 = 1_000;
const FLOOD_MAX: usize = 30;
const JOIN_FAIL_MAX: usize = 10;
const MAX_CRASH_REPLAYS: usize = 8;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthSnapshot {
    pub ok: bool,
    pub uptime_sec: u64,
    pub rooms: usize,
    pub connections: usize,
    pub queued: usize,
    pub protocol: u32,
}

thread_local! {
    static IN_MESSAGE_HANDLER: Cell<bool> = const { Cell::new(false) };
}

/// Whether a panic on this thread will be caught and answered with `internal_error`.
pub fn in_message_handler() -> bool {
    IN_MESSAGE_HANDLER.get()
}

pub struct ServerAppOptions {
    pub config: Config,
    pub log: Logger,
    pub counters: Option<Counters>,
    pub rooms: Option<RoomManager>,
    pub queue: Option<MatchQueue>,
    pub now: Option<Arc<dyn Fn() -> i64 + Send + Sync>>,
}

pub struct ServerApp<S: Sock> {
    pub config: Config,
    pub log: Logger,
    pub counters: Counters,
    pub rooms: RoomManager,
    pub queue: MatchQueue,
    now: Arc<dyn Fn() -> i64 + Send + Sync>,
    started_at: i64,
    queue_sockets: HashMap<String, S>,
    pub connections: HashMap<S, ConnState>,
    conn_order: Vec<S>,
    connections_by_ip: HashMap<String, usize>,
    room_creates_by_ip: HashMap<String, Counter>,
    sockets: HashMap<String, HashMap<usize, S>>,
    alive: HashSet<S>,
    crash_replays: Vec<Replay>,
}

impl<S: Sock> ServerApp<S> {
    pub fn new(opts: ServerAppOptions) -> Self {
        let now_fn: Arc<dyn Fn() -> i64 + Send + Sync> =
            opts.now.unwrap_or_else(|| Arc::new(system_now_ms));
        let started_at = now_fn();
        let config = opts.config;
        let rooms = opts.rooms.unwrap_or_else(|| {
            let now_for_rooms = Arc::clone(&now_fn);
            let gen_seed: Option<Box<dyn FnMut() -> i64 + Send>> = config
                .test_seed
                .map(|seed| Box::new(move || seed) as Box<dyn FnMut() -> i64 + Send>);
            RoomManager::new(RoomManagerDeps {
                max_rooms: Some(config.max_rooms),
                disconnect_grace_ms: Some(config.disconnect_grace_ms),
                idle_timeout_ms: Some(config.idle_timeout_ms),
                now: Some(Box::new(move || now_for_rooms())),
                gen_seed,
                ..RoomManagerDeps::default()
            })
        });
        Self {
            config,
            log: opts.log,
            counters: opts.counters.unwrap_or_default(),
            rooms,
            queue: opts.queue.unwrap_or_default(),
            now: now_fn,
            started_at,
            queue_sockets: HashMap::new(),
            connections: HashMap::new(),
            conn_order: Vec::new(),
            connections_by_ip: HashMap::new(),
            room_creates_by_ip: HashMap::new(),
            sockets: HashMap::new(),
            alive: HashSet::new(),
            crash_replays: Vec::new(),
        }
    }

    fn now(&self) -> i64 {
        (self.now)()
    }

    fn remember_crash_replay(&mut self, replay: Option<Replay>) {
        let Some(replay) = replay else { return };
        self.crash_replays.push(replay);
        if self.crash_replays.len() > MAX_CRASH_REPLAYS {
            let excess = self.crash_replays.len() - MAX_CRASH_REPLAYS;
            self.crash_replays.drain(0..excess);
        }
    }

    fn send(&self, ws: &S, msg: &ServerMessage) {
        if !ws.is_open() {
            return;
        }
        let payload = serde_json::to_string(msg).expect("ServerMessage JSON");
        if let Err(err) = ws.send_text(payload) {
            self.log.error(
                "send_failed",
                Some(error_fields("SendError", Some(&err), self.config.mode)),
            );
        }
    }

    fn send_error(
        &self,
        ws: &S,
        code: ServerErrorCode,
        message: impl Into<String>,
        req_id: Option<String>,
    ) {
        self.send(
            ws,
            &ServerMessage::Error {
                v: PROTOCOL_VERSION,
                code,
                message: message.into(),
                req_id,
            },
        );
    }

    fn close_room(&mut self, code: &str, message: &str) {
        let msg = ServerMessage::Error {
            v: PROTOCOL_VERSION,
            code: ServerErrorCode::RoomClosed,
            message: message.to_owned(),
            req_id: None,
        };
        let payload = serde_json::to_string(&msg).expect("ServerMessage JSON");
        close_room_sockets(&mut self.sockets, &mut self.connections, code, &payload);
        self.log
            .debug("room_closed", Some(json!({ "codeLength": code.len() })));
    }

    fn room_sockets_ordered(&self, code: &str) -> Vec<(usize, S)> {
        let Some(by_seat) = self.sockets.get(code) else {
            return Vec::new();
        };
        (0..MAX_SEATS)
            .filter_map(|seat| by_seat.get(&seat).map(|ws| (seat, ws.clone())))
            .collect()
    }

    fn broadcast_state_sync(&self, code: &str) {
        for (seat, ws) in self.room_sockets_ordered(code) {
            if let Some(view) = self.rooms.get_view(code, seat) {
                self.send(
                    &ws,
                    &ServerMessage::StateSync {
                        v: PROTOCOL_VERSION,
                        view: Box::new(view),
                    },
                );
            }
        }
    }

    fn broadcast_game_over(&self, code: &str) {
        let Some((_, Some(state))) = self.rooms.get_room(code) else {
            return;
        };
        let targets = self.room_sockets_ordered(code);
        if targets.is_empty() {
            return;
        }
        let stalemate = !state.players.iter().any(|p| p.hand.is_empty());
        let stats = self.rooms.get_match_stats(code);
        let winning_move = if stalemate {
            None
        } else {
            self.rooms.get_winning_move(code)
        };
        for (seat, ws) in targets {
            if let Some(view) = self.rooms.get_view(code, seat) {
                self.send(
                    &ws,
                    &ServerMessage::GameOver {
                        v: PROTOCOL_VERSION,
                        winner_id: state.winner_id.clone(),
                        stalemate,
                        view: Box::new(view),
                        winning_move: winning_move.clone(),
                        stats: Some(stats.clone()),
                    },
                );
            }
        }
    }

    fn recycle_finished_room(&mut self, code: &str) {
        self.counters.games_finished_total += 1;
        self.rooms.recycle_for_rematch(code);
        self.broadcast_room_state(code);
    }

    fn room_state_msg(&self, code: &str) -> Option<ServerMessage> {
        let info = self.rooms.get_room_info(code)?;
        Some(ServerMessage::RoomState {
            v: PROTOCOL_VERSION,
            players: info.players,
            settings: info.settings,
            host_seat: self.rooms.get_host_seat(code),
            locked: info.locked,
            party: info.party,
            visibility: info.visibility,
        })
    }

    fn broadcast_room_state(&self, code: &str) {
        let Some(msg) = self.room_state_msg(code) else {
            return;
        };
        for (_, ws) in self.room_sockets_ordered(code) {
            self.send(&ws, &msg);
        }
    }

    fn room_joined(&self, code: &str, seat: usize, token: &str) -> ServerMessage {
        let info = self.rooms.get_room_info(code);
        ServerMessage::RoomJoined {
            v: PROTOCOL_VERSION,
            code: code.to_owned(),
            seat,
            token: token.to_owned(),
            players: info.as_ref().map_or_else(Vec::new, |i| i.players.clone()),
            settings: info.as_ref().map_or(DEFAULT_ROOM_SETTINGS, |i| i.settings),
            host_seat: self.rooms.get_host_seat(code),
            party: info
                .as_ref()
                .map_or_else(PartyState::default, |i| i.party.clone()),
            visibility: info
                .as_ref()
                .map_or(DEFAULT_ROOM_VISIBILITY, |i| i.visibility),
        }
    }

    fn queue_state(
        status: QueueStatus,
        entry: Option<&QueueEntry>,
        req_id: Option<String>,
        players: Option<usize>,
    ) -> ServerMessage {
        ServerMessage::QueueState {
            v: PROTOCOL_VERSION,
            status,
            target: entry.map_or(DEFAULT_QUEUE_TARGET, |e| e.target),
            token: (status == QueueStatus::Queued)
                .then(|| entry.map(|e| e.token.clone()))
                .flatten(),
            players,
            req_id,
        }
    }

    fn release_queue_socket(&mut self, ws: &S) {
        let Some(token) = self
            .connections
            .get_mut(ws)
            .and_then(|c| c.queue_token.take())
        else {
            return;
        };
        if self.queue_sockets.get(&token) == Some(ws) {
            self.queue_sockets.remove(&token);
        }
    }

    fn leave_queue_for_seat(&mut self, ws: &S) {
        let Some(token) = self
            .connections
            .get(ws)
            .and_then(|c| c.queue_token.clone())
        else {
            return;
        };
        if self.queue.cancel(&token) {
            self.counters.queue_cancels_total += 1;
        }
        self.release_queue_socket(ws);
        self.send(ws, &Self::queue_state(QueueStatus::Idle, None, None, None));
    }

    fn attempt_matches(&mut self) {
        let groups = self.queue.take_groups();
        for (i, group) in groups.iter().enumerate() {
            let players: Vec<(String, String)> = group
                .iter()
                .map(|e| (e.name.clone(), e.token.clone()))
                .collect();
            let Ok(created) = self.rooms.create_match_room(&players) else {
                for refused in &groups[i..] {
                    self.queue.restore(refused.clone());
                }
                self.counters.match_alloc_failures_total += 1;
                self.log
                    .info("match_alloc_failed", Some(json!({ "size": group.len() })));
                for entry in groups[i..].iter().flatten() {
                    if let Some(sock) = self.queue_sockets.get(&entry.token).cloned() {
                        self.send(
                            &sock,
                            &Self::queue_state(QueueStatus::Queued, Some(entry), None, None),
                        );
                    }
                }
                break;
            };

            self.counters.matches_formed_total += 1;
            self.counters.games_started_total += 1;
            self.log
                .debug("match_formed", Some(json!({ "size": group.len() })));

            for (seat, entry) in group.iter().enumerate() {
                let Some(sock) = self.queue_sockets.remove(&entry.token) else {
                    self.rooms.disconnect(&created.code, seat);
                    continue;
                };
                let now = self.now();
                if let Some(state) = self.connections.get_mut(&sock) {
                    state.queue_token = None;
                    move_socket(&mut self.sockets, state, &created.code, seat, sock.clone());
                } else {
                    let mut tmp = new_conn_state(now, "unknown");
                    move_socket(&mut self.sockets, &mut tmp, &created.code, seat, sock.clone());
                }
                self.send(
                    &sock,
                    &Self::queue_state(
                        QueueStatus::Matched,
                        Some(entry),
                        None,
                        Some(group.len()),
                    ),
                );
                let joined_msg = self.room_joined(&created.code, seat, &entry.token);
                self.send(&sock, &joined_msg);
                if let Some(view) = self.rooms.get_view(&created.code, seat) {
                    self.send(
                        &sock,
                        &ServerMessage::GameStarted {
                            v: PROTOCOL_VERSION,
                            view: Box::new(view),
                        },
                    );
                }
            }
        }
    }

    pub fn tick_turns(&mut self, only: Option<&str>) {
        let outcomes = self.rooms.advance_stalled_turns(only);
        for item in outcomes {
            if item.crashed {
                let crash_replay = self.rooms.take_crash_replay(&item.code);
                let replay_actions = crash_replay.as_ref().map_or(0, |r| r.actions.len());
                self.remember_crash_replay(crash_replay);
                let mut fields = error_fields(
                    item.error_type.as_deref().unwrap_or("Error"),
                    item.error_message.as_deref(),
                    self.config.mode,
                );
                if let Some(obj) = fields.as_object_mut() {
                    obj.insert("replayActions".into(), json!(replay_actions));
                }
                self.log.error("room_crashed", Some(fields));
                self.close_room(&item.code, "internal error, match ended");
                continue;
            }
            if !item.closed {
                self.broadcast_state_sync(&item.code);
            }
            if item.breath.is_some() {
                continue;
            }
            if let Some(timed_out_seat) = item.timed_out {
                for (_, sock) in self.room_sockets_ordered(&item.code) {
                    self.send(
                        &sock,
                        &ServerMessage::TurnTimeout {
                            v: PROTOCOL_VERSION,
                            seat: timed_out_seat,
                        },
                    );
                }
            }
            if item.closed {
                self.close_room(&item.code, "a player missed too many turns, match ended");
                continue;
            }
            if item.game_over {
                self.broadcast_game_over(&item.code);
                self.recycle_finished_room(&item.code);
            }
        }
    }

    fn handle_message(&mut self, ws: &S, msg: ClientMessage) -> Result<(), RulesError> {
        if msg.is_turn_action() {
            let maybe_code = self.connections.get(ws).and_then(|c| c.code.clone());
            if let Some(code) = maybe_code {
                self.tick_turns(Some(&code));
                if self
                    .connections
                    .get(ws)
                    .and_then(|c| c.code.as_ref())
                    .is_none()
                {
                    return Ok(());
                }
            }
        }

        match msg {
            ClientMessage::CreateRoom { req_id, name } => {
                let (has_code, ip) = {
                    let conn = self.connections.get(ws).expect("connected");
                    (conn.code.is_some(), conn.ip.clone())
                };
                if has_code {
                    self.send_error(
                        ws,
                        ServerErrorCode::AlreadyInRoom,
                        "leave current room before creating another",
                        Some(req_id),
                    );
                    return Ok(());
                }
                let now = self.now();
                if hit_room_create_limit(
                    &mut self.room_creates_by_ip,
                    &ip,
                    now,
                    self.config.max_room_creates_per_ip,
                    ROOM_CREATE_WINDOW_MS,
                ) {
                    self.log.info("room_create_limit", Some(json!({})));
                    self.send_error(
                        ws,
                        ServerErrorCode::RoomCreateLimit,
                        "too many rooms created from this source",
                        Some(req_id),
                    );
                    return Ok(());
                }
                let created = match self.rooms.create_room(&name) {
                    Ok(c) => c,
                    Err(err_code) => {
                        self.send_error(
                            ws,
                            err_code,
                            "server has reached its room limit, try again later",
                            Some(req_id),
                        );
                        return Ok(());
                    }
                };
                self.leave_queue_for_seat(ws);
                if let Some(conn) = self.connections.get_mut(ws) {
                    conn.code = Some(created.code.clone());
                    conn.seat = Some(created.seat);
                }
                attach_socket(&mut self.sockets, &created.code, created.seat, ws.clone());
                self.counters.rooms_created_total += 1;
                self.log.debug(
                    "room_created",
                    Some(json!({ "codeLength": created.code.len() })),
                );
                let joined_msg = self.room_joined(&created.code, created.seat, &created.token);
                self.send(ws, &joined_msg);
            }

            ClientMessage::JoinRoom { req_id, code, name } => {
                if self
                    .connections
                    .get(ws)
                    .is_some_and(|c| c.code.is_some())
                {
                    self.send_error(
                        ws,
                        ServerErrorCode::AlreadyInRoom,
                        "leave current room before joining another",
                        Some(req_id),
                    );
                    return Ok(());
                }
                let joined = match self.rooms.join_room(&code, &name) {
                    Ok(j) => j,
                    Err(err_code) => {
                        self.send_error(
                            ws,
                            err_code,
                            format!("cannot join room: {}", err_code.as_str()),
                            Some(req_id),
                        );
                        if err_code == ServerErrorCode::RoomNotFound {
                            let exceeded = self
                                .connections
                                .get_mut(ws)
                                .is_some_and(|c| hit_join_limit(c, JOIN_FAIL_MAX));
                            if exceeded {
                                self.log.info("join_limit_exceeded", Some(json!({})));
                                ws.close_with(Some(1008), "too many failed joins");
                            }
                        }
                        return Ok(());
                    }
                };
                self.leave_queue_for_seat(ws);
                if let Some(conn) = self.connections.get_mut(ws) {
                    conn.code = Some(code.clone());
                    conn.seat = Some(joined.seat);
                }
                attach_socket(&mut self.sockets, &code, joined.seat, ws.clone());
                let joined_msg = self.room_joined(&code, joined.seat, &joined.token);
                self.send(ws, &joined_msg);
                self.broadcast_room_state(&code);
            }

            ClientMessage::LeaveRoom { .. } => {
                let held = self
                    .connections
                    .get(ws)
                    .and_then(|c| Some((c.code.clone()?, c.seat?)));
                if let Some((code, seat)) = held {
                    detach_socket(&mut self.sockets, &code, seat, ws);
                    let closed = self.rooms.leave_room(&code, seat);
                    if closed {
                        self.close_room(&code, "opponent left, match ended");
                    } else {
                        self.broadcast_room_state(&code);
                    }
                }
                if let Some(conn) = self.connections.get_mut(ws) {
                    conn.code = None;
                    conn.seat = None;
                }
            }

            ClientMessage::Ready { req_id, ready } => {
                let Some((code, seat)) = self
                    .connections
                    .get(ws)
                    .and_then(|c| Some((c.code.clone()?, c.seat?)))
                else {
                    self.send_error(ws, ServerErrorCode::NoRoom, "not in a room", Some(req_id));
                    return Ok(());
                };
                if let Err(err_code) = self.rooms.set_ready(&code, seat, ready) {
                    self.send_error(ws, err_code, "room not found", Some(req_id));
                    return Ok(());
                }
                self.broadcast_room_state(&code);
            }

            ClientMessage::SetRoomSettings { req_id, settings } => {
                let Some((code, seat)) = self
                    .connections
                    .get(ws)
                    .and_then(|c| Some((c.code.clone()?, c.seat?)))
                else {
                    self.send_error(ws, ServerErrorCode::NoRoom, "not in a room", Some(req_id));
                    return Ok(());
                };
                if let Err(err_code) = self.rooms.set_room_settings(&code, seat, settings) {
                    self.send_error(
                        ws,
                        err_code,
                        format!("cannot change room settings: {}", err_code.as_str()),
                        Some(req_id),
                    );
                    return Ok(());
                }
                self.broadcast_room_state(&code);
            }

            ClientMessage::SetRoomVisibility { req_id, visibility } => {
                let Some((code, seat)) = self
                    .connections
                    .get(ws)
                    .and_then(|c| Some((c.code.clone()?, c.seat?)))
                else {
                    self.send_error(ws, ServerErrorCode::NoRoom, "not in a room", Some(req_id));
                    return Ok(());
                };
                if let Err(err_code) = self.rooms.set_visibility(&code, seat, visibility) {
                    self.send_error(
                        ws,
                        err_code,
                        format!("cannot change visibility: {}", err_code.as_str()),
                        Some(req_id),
                    );
                    return Ok(());
                }
                self.broadcast_room_state(&code);
            }

            ClientMessage::ListRooms { req_id } => {
                let now = self.now();
                let limited = self
                    .connections
                    .get_mut(ws)
                    .is_some_and(|c| hit_list_limit(c, now, LIST_MAX, LIST_WINDOW_MS));
                if limited {
                    self.log.debug("list_limit", Some(json!({})));
                    self.send_error(
                        ws,
                        ServerErrorCode::RateLimited,
                        "too many room list requests",
                        Some(req_id),
                    );
                    return Ok(());
                }
                let rooms = self.rooms.list_default_rooms();
                self.send(
                    ws,
                    &ServerMessage::RoomList {
                        v: PROTOCOL_VERSION,
                        req_id,
                        rooms,
                    },
                );
            }

            ClientMessage::JoinQueue {
                req_id,
                target,
                name,
            } => {
                let now = self.now();
                let (limited, has_code, existing_qtoken, ip) = {
                    let conn = self.connections.get_mut(ws).expect("connected");
                    let lim = hit_queue_limit(conn, now, QUEUE_MAX, QUEUE_WINDOW_MS);
                    (
                        lim,
                        conn.code.is_some(),
                        conn.queue_token.clone(),
                        conn.ip.clone(),
                    )
                };
                if limited {
                    self.log.debug("queue_limit", Some(json!({})));
                    self.send_error(
                        ws,
                        ServerErrorCode::RateLimited,
                        "too many matchmaking requests",
                        Some(req_id),
                    );
                    return Ok(());
                }
                if has_code {
                    self.send_error(
                        ws,
                        ServerErrorCode::AlreadyInMatch,
                        "already seated in a room",
                        Some(req_id),
                    );
                    return Ok(());
                }
                if let Some(qtok) = existing_qtoken {
                    if let Some(existing) = self.queue.get(&qtok) {
                        self.send(
                            ws,
                            &Self::queue_state(
                                QueueStatus::Queued,
                                Some(&existing),
                                Some(req_id),
                                None,
                            ),
                        );
                        return Ok(());
                    }
                    self.release_queue_socket(ws);
                }
                if hit_room_create_limit(
                    &mut self.room_creates_by_ip,
                    &ip,
                    now,
                    self.config.max_room_creates_per_ip,
                    ROOM_CREATE_WINDOW_MS,
                ) {
                    self.log.info("room_create_limit", Some(json!({})));
                    self.send_error(
                        ws,
                        ServerErrorCode::RateLimited,
                        "too many matchmaking requests from this source",
                        Some(req_id),
                    );
                    return Ok(());
                }
                let Some(entry) = self.queue.join(&name, target, now) else {
                    self.send_error(
                        ws,
                        ServerErrorCode::QueueBusy,
                        "matchmaking is at capacity",
                        Some(req_id),
                    );
                    return Ok(());
                };
                if let Some(conn) = self.connections.get_mut(ws) {
                    conn.queue_token = Some(entry.token.clone());
                }
                self.queue_sockets.insert(entry.token.clone(), ws.clone());
                self.counters.queue_joins_total += 1;
                self.send(
                    ws,
                    &Self::queue_state(QueueStatus::Queued, Some(&entry), Some(req_id), None),
                );
                self.attempt_matches();
            }

            ClientMessage::CancelQueue { req_id } => {
                let now = self.now();
                let (limited, has_code, qtok) = {
                    let conn = self.connections.get_mut(ws).expect("connected");
                    let lim = hit_queue_limit(conn, now, QUEUE_MAX, QUEUE_WINDOW_MS);
                    (lim, conn.code.is_some(), conn.queue_token.clone())
                };
                if limited {
                    self.log.debug("queue_limit", Some(json!({})));
                    self.send_error(
                        ws,
                        ServerErrorCode::RateLimited,
                        "too many matchmaking requests",
                        Some(req_id),
                    );
                    return Ok(());
                }
                if has_code {
                    self.send(
                        ws,
                        &Self::queue_state(QueueStatus::Matched, None, Some(req_id), None),
                    );
                    return Ok(());
                }
                if let Some(tok) = qtok {
                    if self.queue.cancel(&tok) {
                        self.counters.queue_cancels_total += 1;
                    }
                }
                self.release_queue_socket(ws);
                self.send(
                    ws,
                    &Self::queue_state(QueueStatus::Idle, None, Some(req_id), None),
                );
            }

            ClientMessage::MexeStarted { req_id } => {
                let Some((code, seat)) = self
                    .connections
                    .get(ws)
                    .and_then(|c| Some((c.code.clone()?, c.seat?)))
                else {
                    self.send_error(ws, ServerErrorCode::NoRoom, "not in a room", Some(req_id));
                    return Ok(());
                };
                if self.rooms.claim_mexe_bonus(&code, seat).0 {
                    self.broadcast_state_sync(&code);
                }
            }

            ClientMessage::UsePanic { req_id } => {
                let Some((code, seat)) = self
                    .connections
                    .get(ws)
                    .and_then(|c| Some((c.code.clone()?, c.seat?)))
                else {
                    self.send_error(ws, ServerErrorCode::NoRoom, "not in a room", Some(req_id));
                    return Ok(());
                };
                if self.rooms.use_panic_button(&code, seat).0 {
                    self.broadcast_state_sync(&code);
                }
            }

            ClientMessage::UseFreeze { req_id } => {
                let Some((code, seat)) = self
                    .connections
                    .get(ws)
                    .and_then(|c| Some((c.code.clone()?, c.seat?)))
                else {
                    self.send_error(ws, ServerErrorCode::NoRoom, "not in a room", Some(req_id));
                    return Ok(());
                };
                if self.rooms.use_freeze_button(&code, seat).0 {
                    self.broadcast_state_sync(&code);
                }
            }

            ClientMessage::StartGame { req_id } => {
                let Some((code, seat)) = self
                    .connections
                    .get(ws)
                    .and_then(|c| Some((c.code.clone()?, c.seat?)))
                else {
                    self.send_error(ws, ServerErrorCode::NoRoom, "not in a room", Some(req_id));
                    return Ok(());
                };
                if let Err(err_code) = self.rooms.start_game(&code, seat) {
                    self.send_error(
                        ws,
                        err_code,
                        format!("cannot start room: {}", err_code.as_str()),
                        Some(req_id),
                    );
                    return Ok(());
                }
                self.counters.games_started_total += 1;
                for (s, sock) in self.room_sockets_ordered(&code) {
                    if let Some(view) = self.rooms.get_view(&code, s) {
                        self.send(
                            &sock,
                            &ServerMessage::GameStarted {
                                v: PROTOCOL_VERSION,
                                view: Box::new(view),
                            },
                        );
                    }
                }
            }

            ClientMessage::SubmitTurn { req_id, rev, melds } => {
                let Some((code, seat)) = self
                    .connections
                    .get(ws)
                    .and_then(|c| Some((c.code.clone()?, c.seat?)))
                else {
                    self.send_error(ws, ServerErrorCode::NoRoom, "not in a room", Some(req_id));
                    return Ok(());
                };
                match self.rooms.submit_turn(&code, seat, rev, &melds)? {
                    TurnOutcome::Rejected { reasons } => {
                        self.send(
                            ws,
                            &ServerMessage::ProposalRejected {
                                v: PROTOCOL_VERSION,
                                req_id,
                                reasons,
                            },
                        );
                    }
                    TurnOutcome::Accepted { game_over } => {
                        self.broadcast_state_sync(&code);
                        if game_over {
                            self.broadcast_game_over(&code);
                            self.recycle_finished_room(&code);
                        }
                    }
                }
            }

            ClientMessage::DrawEndTurn { req_id, rev } => {
                let Some((code, seat)) = self
                    .connections
                    .get(ws)
                    .and_then(|c| Some((c.code.clone()?, c.seat?)))
                else {
                    self.send_error(ws, ServerErrorCode::NoRoom, "not in a room", Some(req_id));
                    return Ok(());
                };
                match self.rooms.draw_end_turn(&code, seat, rev)? {
                    TurnOutcome::Rejected { reasons } => {
                        self.send(
                            ws,
                            &ServerMessage::ProposalRejected {
                                v: PROTOCOL_VERSION,
                                req_id,
                                reasons,
                            },
                        );
                    }
                    TurnOutcome::Accepted { game_over } => {
                        self.broadcast_state_sync(&code);
                        if game_over {
                            self.broadcast_game_over(&code);
                            self.recycle_finished_room(&code);
                        }
                    }
                }
            }

            ClientMessage::Reconnect { req_id, token } => {
                let resumed = match self.rooms.reconnect(&token) {
                    Ok(r) => r,
                    Err(err_code) => {
                        if let Some(entry) = self.queue.get(&token) {
                            let (has_code, same_qtok) = {
                                let conn = self.connections.get(ws).expect("connected");
                                (
                                    conn.code.is_some(),
                                    conn.queue_token.as_deref() == Some(token.as_str()),
                                )
                            };
                            if has_code {
                                self.send_error(
                                    ws,
                                    ServerErrorCode::AlreadyInMatch,
                                    "already seated in a room",
                                    Some(req_id),
                                );
                                return Ok(());
                            }
                            if !same_qtok {
                                self.leave_queue_for_seat(ws);
                            }
                            if let Some(prev) = self.queue_sockets.get(&token).cloned() {
                                if &prev != ws {
                                    if let Some(prev_state) = self.connections.get_mut(&prev) {
                                        prev_state.queue_token = None;
                                    }
                                }
                            }
                            self.queue_sockets.insert(token.clone(), ws.clone());
                            if let Some(conn) = self.connections.get_mut(ws) {
                                conn.queue_token = Some(token);
                            }
                            self.send(
                                ws,
                                &Self::queue_state(
                                    QueueStatus::Queued,
                                    Some(&entry),
                                    Some(req_id),
                                    None,
                                ),
                            );
                            return Ok(());
                        }
                        self.send_error(ws, err_code, "invalid or expired token", Some(req_id));
                        return Ok(());
                    }
                };

                self.leave_queue_for_seat(ws);
                self.counters.reconnects_total += 1;

                let held = self.connections.get(ws).and_then(|c| {
                    let (old_code, old_seat) = (c.code.clone()?, c.seat?);
                    (old_code != resumed.code || old_seat != resumed.seat)
                        .then_some((old_code, old_seat))
                });

                if let Some(prev) = self
                    .sockets
                    .get(&resumed.code)
                    .and_then(|m| m.get(&resumed.seat))
                    .cloned()
                {
                    if &prev != ws {
                        self.send_error(
                            &prev,
                            ServerErrorCode::InvalidToken,
                            "seat taken over by a newer connection",
                            None,
                        );
                    }
                }
                evict_seat(
                    &mut self.sockets,
                    &mut self.connections,
                    &resumed.code,
                    resumed.seat,
                    ws,
                );
                if let Some(conn) = self.connections.get_mut(ws) {
                    move_socket(
                        &mut self.sockets,
                        conn,
                        &resumed.code,
                        resumed.seat,
                        ws.clone(),
                    );
                }
                if let Some((held_code, held_seat)) = held {
                    self.rooms.disconnect(&held_code, held_seat);
                    for (_, sock) in self.room_sockets_ordered(&held_code) {
                        self.send(
                            &sock,
                            &ServerMessage::PlayerDisconnected {
                                v: PROTOCOL_VERSION,
                                seat: held_seat,
                            },
                        );
                    }
                    self.broadcast_room_state(&held_code);
                }

                let joined_msg = self.room_joined(&resumed.code, resumed.seat, &token);
                self.send(ws, &joined_msg);
                if let Some(view) = resumed.view {
                    self.send(
                        ws,
                        &ServerMessage::StateSync {
                            v: PROTOCOL_VERSION,
                            view: Box::new(view),
                        },
                    );
                }
                for (seat, sock) in self.room_sockets_ordered(&resumed.code) {
                    if seat != resumed.seat {
                        self.send(
                            &sock,
                            &ServerMessage::PlayerReconnected {
                                v: PROTOCOL_VERSION,
                                seat: resumed.seat,
                            },
                        );
                    }
                }
                self.broadcast_room_state(&resumed.code);
            }

            ClientMessage::Resync { req_id } => {
                let (room_pair, qtok) = {
                    let conn = self.connections.get(ws).expect("connected");
                    (
                        conn.code.clone().zip(conn.seat),
                        conn.queue_token.clone(),
                    )
                };
                let Some((code, seat)) = room_pair else {
                    if let Some(tok) = qtok {
                        if let Some(entry) = self.queue.get(&tok) {
                            self.send(
                                ws,
                                &Self::queue_state(
                                    QueueStatus::Queued,
                                    Some(&entry),
                                    Some(req_id),
                                    None,
                                ),
                            );
                            return Ok(());
                        }
                    }
                    self.send_error(ws, ServerErrorCode::NoRoom, "not in a room", Some(req_id));
                    return Ok(());
                };
                let now = self.now();
                let throttled = self
                    .connections
                    .get_mut(ws)
                    .is_some_and(|c| hit_resync_limit(c, now, RESYNC_MAX, RESYNC_WINDOW_MS));
                if throttled {
                    self.log.debug("resync_limit", Some(json!({})));
                    return Ok(());
                }
                if let Some(room_state) = self.room_state_msg(&code) {
                    self.send(ws, &room_state);
                }
                if let Some(view) = self.rooms.get_view(&code, seat) {
                    self.send(
                        ws,
                        &ServerMessage::StateSync {
                            v: PROTOCOL_VERSION,
                            view: Box::new(view),
                        },
                    );
                }
            }

            ClientMessage::Reaction { req_id, reaction } => {
                let Some((code, seat)) = self
                    .connections
                    .get(ws)
                    .and_then(|c| Some((c.code.clone()?, c.seat?)))
                else {
                    self.send_error(ws, ServerErrorCode::NoRoom, "not in a room", Some(req_id));
                    return Ok(());
                };
                if !self.rooms.claim_reaction(&code, seat, Some(reaction)) {
                    return Ok(());
                }
                for (_, sock) in self.room_sockets_ordered(&code) {
                    self.send(
                        &sock,
                        &ServerMessage::PlayerReaction {
                            v: PROTOCOL_VERSION,
                            seat,
                            reaction,
                        },
                    );
                }
                self.broadcast_room_state(&code);
            }

            ClientMessage::Ping { .. } => {
                self.send(ws, &ServerMessage::Pong { v: PROTOCOL_VERSION });
            }
        }
        Ok(())
    }

    pub fn verify_origin(&mut self, origin: Option<&str>) -> bool {
        if origin_allowed(origin, &self.config.allowed_origins) {
            return true;
        }
        self.counters.connections_rejected_origin += 1;
        self.log
            .info("connection_rejected", Some(json!({ "reason": "origin" })));
        false
    }

    pub fn note_socket_error(&mut self, error_name: &str, message: Option<&str>) {
        self.counters.socket_errors_total += 1;
        self.log.error(
            "socket_error",
            Some(error_fields(error_name, message, self.config.mode)),
        );
    }

    pub fn admit_connection(&mut self, ws: S, ip: &str) -> bool {
        if self.config.banned_ips.iter().any(|b| b == ip) {
            self.counters.connections_rejected_banned += 1;
            self.log
                .info("connection_rejected", Some(json!({ "reason": "banned" })));
            ws.close_with(Some(1008), "banned");
            return false;
        }
        let ip_count = self.connections_by_ip.get(ip).copied().unwrap_or(0);
        if self.connections.len() >= self.config.max_connections
            || ip_count >= self.config.max_connections_per_ip
        {
            let reason = if self.connections.len() >= self.config.max_connections {
                self.counters.connections_rejected_global_cap += 1;
                "global_cap"
            } else {
                self.counters.connections_rejected_ip_cap += 1;
                "ip_cap"
            };
            self.log
                .info("connection_rejected", Some(json!({ "reason": reason })));
            ws.close_with(Some(1013), "capacity");
            return false;
        }
        self.counters.connections_total += 1;
        let conn = new_conn_state(self.now(), ip);
        self.connections.insert(ws.clone(), conn);
        self.conn_order.push(ws.clone());
        self.connections_by_ip.insert(ip.to_owned(), ip_count + 1);
        self.alive.insert(ws);
        true
    }

    pub fn mark_alive(&mut self, ws: &S) {
        if self.connections.contains_key(ws) {
            self.alive.insert(ws.clone());
        }
    }

    pub fn handle_raw_message(&mut self, ws: &S, raw: &str) {
        if !ws.is_open() || !self.connections.contains_key(ws) {
            return;
        }
        let now = self.now();
        let flooded = self
            .connections
            .get_mut(ws)
            .is_some_and(|c| hit_flood(c, now, FLOOD_MAX, FLOOD_WINDOW_MS));
        if flooded {
            self.send_error(
                ws,
                ServerErrorCode::RateLimited,
                "too many messages, closing connection",
                None,
            );
            ws.close_with(Some(1008), "rate limited");
            return;
        }

        let parsed = match parse_client_message(raw) {
            Ok(msg) => msg,
            Err(e) => {
                self.send_error(
                    ws,
                    e.code.unwrap_or(ServerErrorCode::BadMessage),
                    e.error,
                    None,
                );
                return;
            }
        };

        IN_MESSAGE_HANDLER.set(true);
        let res = catch_unwind(AssertUnwindSafe(|| self.handle_message(ws, parsed)));
        IN_MESSAGE_HANDLER.set(false);
        match res {
            Ok(Ok(())) => {}
            Ok(Err(rules_err)) => {
                let held_code = self.connections.get(ws).and_then(|c| c.code.clone());
                if rules_err.code == RulesErrorCode::CorruptState {
                    if let Some(code) = held_code {
                        let replay = self.rooms.crash_room(&code);
                        let actions = replay.as_ref().map_or(0, |r| r.actions.len());
                        self.remember_crash_replay(replay);
                        let mut fields = error_fields(
                            "RulesError",
                            Some(&rules_err.message),
                            self.config.mode,
                        );
                        if let Some(obj) = fields.as_object_mut() {
                            obj.insert("replayActions".into(), json!(actions));
                        }
                        self.log.error("room_crashed", Some(fields));
                        self.close_room(&code, "internal error, match ended");
                        return;
                    }
                }
                self.counters.message_handler_errors_total += 1;
                self.log.error(
                    "message_handler_error",
                    Some(error_fields(
                        "RulesError",
                        Some(&rules_err.message),
                        self.config.mode,
                    )),
                );
                self.send_error(ws, ServerErrorCode::InternalError, "internal error", None);
            }
            Err(_) => {
                self.counters.message_handler_errors_total += 1;
                self.log.error(
                    "message_handler_error",
                    Some(error_fields("PanicError", None, self.config.mode)),
                );
                self.send_error(ws, ServerErrorCode::InternalError, "internal error", None);
            }
        }
    }

    pub fn handle_disconnect(&mut self, ws: &S) {
        self.release_queue_socket(ws);
        let Some(conn) = self.connections.remove(ws) else {
            return;
        };
        self.conn_order.retain(|c| c != ws);
        self.counters.disconnects_total += 1;
        if let (Some(code), Some(seat)) = (conn.code, conn.seat) {
            detach_socket(&mut self.sockets, &code, seat, ws);
            self.rooms.disconnect(&code, seat);
            for (_, sock) in self.room_sockets_ordered(&code) {
                self.send(
                    &sock,
                    &ServerMessage::PlayerDisconnected {
                        v: PROTOCOL_VERSION,
                        seat,
                    },
                );
            }
            self.broadcast_room_state(&code);
        }
        let remaining = self
            .connections_by_ip
            .get(&conn.ip)
            .copied()
            .unwrap_or(1)
            .saturating_sub(1);
        if remaining > 0 {
            self.connections_by_ip.insert(conn.ip, remaining);
        } else {
            self.connections_by_ip.remove(&conn.ip);
        }
        self.alive.remove(ws);
    }

    pub fn sweep(&mut self) {
        for code in self.rooms.sweep() {
            self.close_room(&code, "room closed: timed out");
        }
        for code in self.rooms.vacate_absent_seats() {
            self.broadcast_room_state(&code);
        }
        let now = self.now();
        for entry in self.queue.expire(now) {
            self.counters.queue_timeouts_total += 1;
            if let Some(sock) = self.queue_sockets.remove(&entry.token) {
                if let Some(state) = self.connections.get_mut(&sock) {
                    state.queue_token = None;
                }
                self.send(
                    &sock,
                    &Self::queue_state(QueueStatus::Expired, Some(&entry), None, None),
                );
            }
        }
        self.attempt_matches();
        prune_counters(&mut self.room_creates_by_ip, now, ROOM_CREATE_WINDOW_MS);
    }

    pub fn heartbeat(&mut self) {
        let (dead, probe) = reap_dead_sockets(&self.conn_order, &mut self.alive);
        for ws in dead {
            ws.terminate();
        }
        for ws in probe {
            ws.send_ping();
        }
    }

    pub fn shutdown_connections(&self) {
        let shutdown_msg = ServerMessage::Error {
            v: PROTOCOL_VERSION,
            code: ServerErrorCode::ServerShutdown,
            message: "server shutting down".into(),
            req_id: None,
        };
        for ws in &self.conn_order {
            self.send(ws, &shutdown_msg);
            ws.close_with(None, "");
        }
    }

    pub fn recent_crash_replays(&self) -> &[Replay] {
        &self.crash_replays
    }

    pub fn health_snapshot(&self) -> HealthSnapshot {
        HealthSnapshot {
            ok: true,
            uptime_sec: ((self.now() - self.started_at).max(0) / 1000) as u64,
            rooms: self.rooms.room_count(),
            connections: self.connections.len(),
            queued: self.queue.size(),
            protocol: PROTOCOL_VERSION,
        }
    }

    pub fn render_app_metrics(&self, heap_used_bytes: usize, resident_bytes: usize) -> String {
        render_metrics(
            &MetricsSnapshot {
                connections: self.connections.len(),
                rooms: self.rooms.room_count(),
                queued: self.queue.size(),
                max_connections: self.config.max_connections,
                max_rooms: self.config.max_rooms,
                uptime_sec: ((self.now() - self.started_at).max(0) / 1000) as u64,
                heap_used_bytes,
                resident_bytes,
            },
            &self.counters,
        )
    }
}
