//! Comprehensive Rust unit and module integration suite for `mexe-server`, porting the
//! TypeScript server unit suites (`config`, `log`, `connections`, `matchmaking`, `rooms`,
//! `reconnect`, `timer`, `party`, `discovery`, `public-rooms`, `crash-replay`, `app`, and
//! 10-seed x 1200-step `lobby-soak`).

use std::cell::Cell;
use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::rc::Rc;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

use mexe_server::app::{ServerApp, ServerAppOptions};
use mexe_server::config::{
    load_config, Config, LogLevel, Mode, DEFAULT_DISCONNECT_GRACE_MS, DEFAULT_IDLE_TIMEOUT_MS,
    DEFAULT_MAX_ROOMS,
};
use mexe_server::connections::{
    attach_socket, client_ip, close_room_sockets, evict_seat, hit_flood, hit_join_limit,
    hit_resync_limit, hit_room_create_limit, move_socket, new_conn_state, origin_allowed,
    prune_counters, reap_dead_sockets, Counter, Sock,
};
use mexe_server::log::{error_fields, LogSink, Logger};
use mexe_server::match_ledger::{
    build_scrubbed_crash_replay, count_moved_table_cards, create_match_ledger,
};
use mexe_server::matchmaking::{MatchQueue, MatchQueueDeps};
use mexe_server::metrics::Counters;
use mexe_server::protocol::{
    digest_of_view, normalize_room_settings, state_hash, QueueTarget, ReactionId,
    RoomListingStatus, RoomVisibility, ServerErrorCode, SubmitTurnMeld, MAX_ROOM_LISTINGS,
    PRESET_CASUAL, PRESET_FAST, PROTOCOL_VERSION, REACTION_COOLDOWN_MS,
};
use mexe_server::replay::ReplayStart;
use mexe_server::rng::SeededRng;
use mexe_server::rooms::{RoomManager, RoomManagerDeps, TurnOutcome};
use mexe_server::rules::{
    card_id, create_deck, create_new_game, deal_initial_hands, shuffle_deck, Card, Meld,
    PlayerConfig, ReasonCode, Suit, DEFAULT_RULES,
};

// ---------------------------------------------------------------------------
// Helpers & FakeSocket
// ---------------------------------------------------------------------------

#[derive(Default)]
struct CaptureSink {
    out: Mutex<Vec<String>>,
    err: Mutex<Vec<String>>,
}

impl LogSink for CaptureSink {
    fn stdout(&self, line: &str) {
        self.out.lock().unwrap().push(line.to_owned());
    }
    fn stderr(&self, line: &str) {
        self.err.lock().unwrap().push(line.to_owned());
    }
}

static FAKE_SOCK_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Default)]
struct FakeInner {
    open: bool,
    sent: Vec<Value>,
    close_code: Option<u16>,
    close_reason: Option<String>,
    pings: usize,
    terminated: bool,
}

#[derive(Debug, Clone)]
struct FakeSock {
    id: u64,
    inner: Arc<Mutex<FakeInner>>,
}

impl FakeSock {
    fn new() -> Self {
        Self {
            id: FAKE_SOCK_ID.fetch_add(1, Ordering::Relaxed),
            inner: Arc::new(Mutex::new(FakeInner {
                open: true,
                ..FakeInner::default()
            })),
        }
    }

    fn sent(&self) -> Vec<Value> {
        self.inner.lock().unwrap().sent.clone()
    }

    fn of_type(&self, t: &str) -> Vec<Value> {
        self.sent()
            .into_iter()
            .filter(|m| m.get("type").and_then(Value::as_str) == Some(t))
            .collect()
    }

    fn close_code(&self) -> Option<u16> {
        self.inner.lock().unwrap().close_code
    }

    fn pings(&self) -> usize {
        self.inner.lock().unwrap().pings
    }

    fn terminated(&self) -> bool {
        self.inner.lock().unwrap().terminated
    }
}

impl PartialEq for FakeSock {
    fn eq(&self, other: &Self) -> bool {
        self.id == other.id
    }
}
impl Eq for FakeSock {}
impl Hash for FakeSock {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.id.hash(state);
    }
}

impl Sock for FakeSock {
    fn is_open(&self) -> bool {
        self.inner.lock().unwrap().open
    }
    fn send_text(&self, data: String) -> Result<(), String> {
        let v: Value = serde_json::from_str(&data).expect("valid json frame");
        self.inner.lock().unwrap().sent.push(v);
        Ok(())
    }
    fn close_with(&self, code: Option<u16>, reason: &str) {
        let mut g = self.inner.lock().unwrap();
        g.open = false;
        g.close_code = code;
        g.close_reason = Some(reason.to_owned());
    }
    fn send_ping(&self) {
        self.inner.lock().unwrap().pings += 1;
    }
    fn terminate(&self) {
        let mut g = self.inner.lock().unwrap();
        g.open = false;
        g.terminated = true;
    }
}

fn env_of(pairs: &[(&str, &str)]) -> HashMap<String, String> {
    pairs
        .iter()
        .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
        .collect()
}

fn test_manager(clock: Arc<AtomicI64>, seed: i64) -> RoomManager {
    let mut code_seq = 0usize;
    let mut tok_seq = 0usize;
    RoomManager::new(RoomManagerDeps {
        now: Some(Box::new(move || clock.load(Ordering::Relaxed))),
        gen_code: Some(Box::new(move || {
            code_seq += 1;
            format!("CODE{code_seq}")
        })),
        gen_token: Some(Box::new(move || {
            tok_seq += 1;
            format!("TOKEN{tok_seq}")
        })),
        gen_seed: Some(Box::new(move || seed)),
        ..RoomManagerDeps::default()
    })
}

fn seed_with_triple() -> (i64, Vec<Card>) {
    for seed in 1..500 {
        let mut rng = SeededRng::new(seed);
        let deck = shuffle_deck(&create_deck(DEFAULT_RULES), &mut rng);
        let (hands, _) = deal_initial_hands(&deck, 2, DEFAULT_RULES.hand_size).unwrap();
        let naturals: Vec<Card> = hands[0].iter().filter(|c| !c.is_joker).cloned().collect();
        let mut by_rank: HashMap<u8, HashMap<Suit, Card>> = HashMap::new();
        for c in naturals {
            by_rank
                .entry(c.rank.unwrap())
                .or_default()
                .entry(c.suit.unwrap())
                .or_insert(c);
        }
        for suits in by_rank.into_values() {
            if suits.len() >= 3 {
                let triple: Vec<Card> = suits.into_values().take(3).collect();
                return (seed, triple);
            }
        }
    }
    panic!("no seed with triple found");
}

// ---------------------------------------------------------------------------
// 1. Config (`tests/server/config.test.ts`)
// ---------------------------------------------------------------------------

#[test]
fn config_defaults_and_validation() {
    let cfg = load_config(&env_of(&[])).unwrap();
    assert_eq!(cfg.port, 8787);
    assert_eq!(cfg.host, "0.0.0.0");
    assert_eq!(cfg.mode, Mode::Development);
    assert_eq!(cfg.log_level, LogLevel::Info);
    assert_eq!(cfg.max_rooms, DEFAULT_MAX_ROOMS);
    assert_eq!(cfg.max_connections, 2_000);
    assert_eq!(cfg.max_connections_per_ip, 20);
    assert_eq!(cfg.disconnect_grace_ms, DEFAULT_DISCONNECT_GRACE_MS);
    assert_eq!(cfg.idle_timeout_ms, DEFAULT_IDLE_TIMEOUT_MS);
    assert_eq!(cfg.test_seed, None);
    assert_eq!(cfg.trusted_proxy_hops, 0);
    assert!(cfg.banned_ips.is_empty());
    assert!(cfg.allowed_origins.is_empty());

    assert!(load_config(&env_of(&[("PORT", "nope")])).unwrap_err().0.contains("PORT"));
    assert!(load_config(&env_of(&[("PORT", "80.5")])).unwrap_err().0.contains("PORT"));
    assert!(load_config(&env_of(&[("PORT", "-1")])).unwrap_err().0.contains("PORT"));
    assert!(load_config(&env_of(&[("MEXE_ENV", "prod")])).unwrap_err().0.contains("MEXE_ENV"));
    assert_eq!(
        load_config(&env_of(&[("NODE_ENV", "test")])).unwrap().mode,
        Mode::Development
    );
    assert!(load_config(&env_of(&[("MEXE_ENV", "production"), ("MEXE_TEST_SEED", "42")]))
        .unwrap_err()
        .0
        .contains("MEXE_TEST_SEED"));
    assert_eq!(
        load_config(&env_of(&[("MEXE_TEST_SEED", "42")])).unwrap().test_seed,
        Some(42)
    );
    assert!(load_config(&env_of(&[("MEXE_METRICS_TOKEN", "short")])).is_err());
    assert_eq!(
        load_config(&env_of(&[("MEXE_METRICS_TOKEN", &"x".repeat(16))]))
            .unwrap()
            .metrics_token
            .as_deref(),
        Some("xxxxxxxxxxxxxxxx")
    );
    assert!(load_config(&env_of(&[("MEXE_ENV", "production")]))
        .unwrap_err()
        .0
        .contains("MEXE_ALLOWED_ORIGINS"));
    assert_eq!(
        load_config(&env_of(&[
            ("MEXE_ENV", "production"),
            ("MEXE_ALLOWED_ORIGINS", "https://mexe.example/, http://localhost:5173 ,"),
        ]))
        .unwrap()
        .allowed_origins,
        vec!["https://mexe.example", "http://localhost:5173"]
    );
    assert!(load_config(&env_of(&[("MEXE_TRUSTED_PROXY_HOPS", "-1")])).is_err());
    assert_eq!(
        load_config(&env_of(&[("MEXE_TRUSTED_PROXY_HOPS", "2")]))
            .unwrap()
            .trusted_proxy_hops,
        2
    );
}

// ---------------------------------------------------------------------------
// 2. Logger privacy redaction (`tests/server/log.test.ts`)
// ---------------------------------------------------------------------------

#[test]
fn logger_redaction_levels_and_error_fields() {
    let sink = Arc::new(CaptureSink::default());
    let log = Logger::with_sink(LogLevel::Info, Arc::clone(&sink) as Arc<dyn LogSink>);
    log.debug("hidden", None);
    assert!(sink.out.lock().unwrap().is_empty());

    log.info(
        "conn",
        Some(json!({
            "name": "SECRET_PLAYER",
            "token": "SECRET_TOKEN",
            "clientIp": "203.0.113.42",
            "userAgent": "Mozilla",
            "code": "ABCD1",
            "codeLength": 5,
            "message": "SECRET_MSG",
            "messageType": "submit_turn",
            "hand": [{"id": "hearts-1-d0"}, {"id": "hearts-2-d0"}],
            "meta": {"a": 1, "b": 2},
            "reason": "x".repeat(300),
        })),
    );
    log.error(
        "boom",
        Some(error_fields(
            "Error: SECRET_PLAYER in ABCD1",
            Some("SECRET_TOKEN"),
            Mode::Production,
        )),
    );

    let out_lines = sink.out.lock().unwrap();
    assert_eq!(out_lines.len(), 1);
    let entry: Value = serde_json::from_str(&out_lines[0]).unwrap();
    assert_eq!(entry["name"], "[redacted]");
    assert_eq!(entry["token"], "[redacted]");
    assert_eq!(entry["clientIp"], "[redacted]");
    assert_eq!(entry["userAgent"], "[redacted]");
    assert_eq!(entry["code"], "[redacted]");
    assert_eq!(entry["codeLength"], 5);
    assert_eq!(entry["message"], "[redacted]");
    assert_eq!(entry["messageType"], "submit_turn");
    assert_eq!(entry["hand"], json!({ "length": 2 }));
    assert_eq!(entry["meta"], json!({ "keys": 2 }));
    assert_eq!(entry["reason"].as_str().unwrap().chars().count(), 201);
    assert!(entry["reason"].as_str().unwrap().ends_with('…'));

    let err_lines = sink.err.lock().unwrap();
    assert_eq!(err_lines.len(), 1);
    let err_entry: Value = serde_json::from_str(&err_lines[0]).unwrap();
    assert_eq!(err_entry["errorType"], "Error");
    assert!(!err_lines[0].contains("SECRET_PLAYER"));
    assert!(!err_lines[0].contains("SECRET_TOKEN"));

    let dev_ef = error_fields("ProtocolError", Some("bad meld"), Mode::Development);
    assert_eq!(
        dev_ef,
        json!({ "errorType": "ProtocolError", "errorMessage": "bad meld" })
    );
}

// ---------------------------------------------------------------------------
// 3. Connections, IP proxy hops, Origin, rate windows (`connections.test.ts`)
// ---------------------------------------------------------------------------

// FakeSock hashes and compares only its immutable `id: usize` (mirroring main.rs's WsHandle).
#[allow(clippy::mutable_key_type)]
#[test]
fn connections_registry_budgets_origin_and_proxy_ip() {
    let mut sockets: HashMap<String, HashMap<usize, FakeSock>> = HashMap::new();
    let mut conns = HashMap::new();
    let a = FakeSock::new();
    let b = FakeSock::new();
    let mut ca = new_conn_state(0, "1.1.1.1");
    ca.code = Some("ROOM1".into());
    ca.seat = Some(0);
    let mut cb = new_conn_state(0, "1.1.1.2");
    cb.code = Some("ROOM1".into());
    cb.seat = Some(1);
    conns.insert(a.clone(), ca);
    conns.insert(b.clone(), cb);
    attach_socket(&mut sockets, "ROOM1", 0, a.clone());
    attach_socket(&mut sockets, "ROOM1", 1, b.clone());

    close_room_sockets(
        &mut sockets,
        &mut conns,
        "ROOM1",
        r#"{"type":"error","code":"room_closed"}"#,
    );
    assert_eq!(a.sent().len(), 1);
    assert_eq!(b.sent().len(), 1);
    assert!(conns[&a].code.is_none());
    assert!(!sockets.contains_key("ROOM1"));

    // Eviction
    let old_s = FakeSock::new();
    let new_s = FakeSock::new();
    let mut old_c = new_conn_state(0, "1.1.1.1");
    old_c.code = Some("R".into());
    old_c.seat = Some(0);
    conns.insert(old_s.clone(), old_c);
    attach_socket(&mut sockets, "R", 0, old_s.clone());
    let evicted = evict_seat(&mut sockets, &mut conns, "R", 0, &new_s);
    assert_eq!(evicted, Some(old_s.clone()));
    assert!(!old_s.is_open());
    assert!(conns[&old_s].code.is_none());

    // Move socket
    let mover = FakeSock::new();
    let mut mc = new_conn_state(0, "1.1.1.1");
    mc.code = Some("RA".into());
    mc.seat = Some(0);
    attach_socket(&mut sockets, "RA", 0, mover.clone());
    move_socket(&mut sockets, &mut mc, "RB", 2, mover.clone());
    assert!(!sockets.contains_key("RA"));
    assert_eq!(sockets["RB"][&2], mover);

    // Rate windows
    let mut st = new_conn_state(0, "1.2.3.4");
    for _ in 0..5 {
        assert!(!hit_flood(&mut st, 0, 5, 1000));
    }
    assert!(hit_flood(&mut st, 0, 5, 1000));
    assert!(!hit_flood(&mut st, 2000, 5, 1000));

    let mut jst = new_conn_state(0, "1.2.3.4");
    for _ in 0..3 {
        assert!(!hit_join_limit(&mut jst, 3));
    }
    assert!(hit_join_limit(&mut jst, 3));

    let mut creates: HashMap<String, Counter> = HashMap::new();
    for _ in 0..20 {
        assert!(!hit_room_create_limit(&mut creates, "1.2.3.4", 0, 20, 60_000));
    }
    assert!(hit_room_create_limit(&mut creates, "1.2.3.4", 0, 20, 60_000));
    assert!(!hit_room_create_limit(&mut creates, "9.9.9.9", 0, 20, 60_000));
    prune_counters(&mut creates, 61_000, 60_000);
    assert!(creates.is_empty());

    let mut rst = new_conn_state(0, "1.2.3.4");
    for i in 0..5 {
        assert!(!hit_resync_limit(&mut rst, i * 100, 5, 10_000));
    }
    assert!(hit_resync_limit(&mut rst, 500, 5, 10_000));
    assert!(hit_resync_limit(&mut rst, 10_000, 5, 10_000));
    assert!(!hit_resync_limit(&mut rst, 10_001, 5, 10_000));

    // Origin
    let allowed = vec!["https://mexe.example".to_owned(), "http://localhost:5173".to_owned()];
    assert!(origin_allowed(Some("https://mexe.example/"), &allowed));
    assert!(!origin_allowed(Some("https://evil.example"), &allowed));
    assert!(origin_allowed(None, &allowed));
    assert!(origin_allowed(Some("https://anything.example"), &["*".to_owned()]));

    // Heartbeat liveness
    let live = FakeSock::new();
    let half_open = FakeSock::new();
    let mut alive_set = HashSet::from([live.clone()]);
    let (dead, probe) = reap_dead_sockets(&[live.clone(), half_open.clone()], &mut alive_set);
    assert_eq!(dead, vec![half_open]);
    assert_eq!(probe, vec![live]);

    // Proxy-aware clientIp
    assert_eq!(client_ip(Some("203.0.113.9"), Some("1.2.3.4"), 0), "203.0.113.9");
    assert_eq!(
        client_ip(Some("203.0.113.9"), Some("9.9.9.9, 70.0.0.1"), 1),
        "70.0.0.1"
    );
    assert_eq!(
        client_ip(Some("203.0.113.9"), Some("9.9.9.9, 70.0.0.1, 10.0.0.2"), 2),
        "70.0.0.1"
    );
    assert_eq!(
        client_ip(Some("203.0.113.9"), Some("[2001:db8::1]:443"), 1),
        "2001:db8::1"
    );
    assert_eq!(
        client_ip(Some("203.0.113.9"), Some("70.0.0.1:51234"), 1),
        "70.0.0.1"
    );
    assert_eq!(
        client_ip(Some("203.0.113.9"), Some("not-an-ip"), 1),
        "203.0.113.9"
    );
}

// ---------------------------------------------------------------------------
// 4. Casual matchmaking queue & handoff (`matchmaking.test.ts`)
// ---------------------------------------------------------------------------

#[test]
fn matchmaking_queue_groups_expiry_restore_and_handoff() {
    let seq = Rc::new(Cell::new(0usize));
    let mut tok_n = 0usize;
    let mut q = MatchQueue::new(MatchQueueDeps {
        gen_token: Some(Box::new(move || {
            tok_n += 1;
            format!("Q{tok_n}")
        })),
        timeout_ms: Some(1000),
        max_entries: Some(500),
    });
    let _ = seq;

    let e1 = q.join("P0", QueueTarget::Any, 1000).unwrap();
    assert_eq!(q.size(), 1);
    assert!(q.cancel(&e1.token));
    assert!(!q.cancel(&e1.token));
    assert_eq!(q.size(), 0);

    // Expiry
    let stale = q.join("P1", QueueTarget::Any, 1000).unwrap();
    let fresh = q.join("P2", QueueTarget::Any, 1500).unwrap();
    let exp = q.expire(2000);
    assert_eq!(exp.len(), 1);
    assert_eq!(exp[0].token, stale.token);
    assert!(q.get(&fresh.token).is_some());
    q.cancel(&fresh.token);

    // Explicit + Any mixing
    let a = q.join("A", QueueTarget::Three, 1000).unwrap();
    let b = q.join("B", QueueTarget::Any, 1001).unwrap();
    let c = q.join("C", QueueTarget::Any, 1002).unwrap();
    let d = q.join("D", QueueTarget::Any, 1003).unwrap();
    let groups = q.take_groups();
    assert_eq!(groups.len(), 1);
    assert_eq!(
        groups[0].iter().map(|e| e.token.clone()).collect::<Vec<_>>(),
        vec![a.token, b.token, c.token]
    );
    assert_eq!(q.size(), 1);
    // Restore puts group ahead of d
    q.restore(groups.into_iter().next().unwrap());
    assert_eq!(q.size(), 4);
    assert_ne!(q.take_groups()[0][2].token, d.token);
    q.expire(10_000);

    // 400-entry mixed load
    for i in 0..400 {
        let target = match i % 4 {
            0 => QueueTarget::Two,
            1 => QueueTarget::Three,
            2 => QueueTarget::Four,
            _ => QueueTarget::Any,
        };
        q.join(&format!("M{i}"), target, 1000 + i as i64).unwrap();
    }
    let formed = q.take_groups();
    let mut seen = HashSet::new();
    for g in &formed {
        assert!((2..=4).contains(&g.len()));
        for e in g {
            assert!(seen.insert(e.token.clone()));
            if let Some(exact) = e.target.exact_size() {
                assert_eq!(g.len(), exact);
            }
        }
    }
    assert_eq!(seen.len() + q.size(), 400);

    // RoomManager matchmade handoff invariants
    let clock = Arc::new(AtomicI64::new(1000));
    let mut rooms = test_manager(clock, 7);
    let created = rooms
        .create_match_room(&[
            ("P0".into(), "T0".into()),
            ("P1".into(), "T1".into()),
            ("P2".into(), "T2".into()),
        ])
        .unwrap();
    assert!(rooms.get_room_info(&created.code).unwrap().locked);
    assert_eq!(
        rooms.get_room_info(&created.code).unwrap().settings,
        PRESET_CASUAL
    );
    for s in 0..3 {
        let rec = rooms.reconnect(&format!("T{s}")).unwrap();
        assert_eq!(rec.seat, s);
    }
    rooms.recycle_for_rematch(&created.code);
    assert_eq!(
        rooms.set_room_settings(&created.code, 0, PRESET_FAST),
        Err(ServerErrorCode::NotHost)
    );
    assert_eq!(
        rooms.set_visibility(&created.code, 0, RoomVisibility::Listed),
        Err(ServerErrorCode::NotHost)
    );
}

// ---------------------------------------------------------------------------
// 5. Room lifecycle, redaction, discovery, party, reconnect, and timers
// ---------------------------------------------------------------------------

#[test]
fn room_lifecycle_discovery_party_reconnect_and_speed_timers() {
    let (seed, triple) = seed_with_triple();
    let clock = Arc::new(AtomicI64::new(1000));
    let mut mgr = test_manager(Arc::clone(&clock), seed);

    // Discovery & host transfer
    let c1 = mgr.create_room("Marina").unwrap();
    assert_eq!(mgr.get_visibility(&c1.code), RoomVisibility::Private);
    assert!(mgr.list_default_rooms().is_empty());
    mgr.set_visibility(&c1.code, 0, RoomVisibility::Listed).unwrap();
    assert_eq!(
        mgr.list_default_rooms()[0].status,
        RoomListingStatus::Waiting
    );
    let j1 = mgr.join_room(&c1.code, "Bruno").unwrap();
    let j2 = mgr.join_room(&c1.code, "Carla").unwrap();
    assert_eq!((j1.seat, j2.seat), (1, 2));
    assert!(!mgr.leave_room(&c1.code, 0));
    assert_eq!(mgr.get_host_seat(&c1.code), 1);
    // Refilling seat 0 does NOT steal host authority from seat 1
    let j0 = mgr.join_room(&c1.code, "Novo").unwrap();
    assert_eq!(j0.seat, 0);
    assert_eq!(mgr.get_host_seat(&c1.code), 1);
    assert_eq!(
        mgr.set_visibility(&c1.code, 0, RoomVisibility::Private),
        Err(ServerErrorCode::NotHost)
    );
    mgr.delete_room(&c1.code);

    // Listing cap
    for i in 0..(MAX_ROOM_LISTINGS + 4) {
        let cr = mgr.create_room(&format!("H{i}")).unwrap();
        mgr.set_visibility(&cr.code, 0, RoomVisibility::Listed).unwrap();
    }
    assert_eq!(mgr.list_default_rooms().len(), MAX_ROOM_LISTINGS);

    // Party wins, last_card, reactions, winningMove, stats, rematch
    let mut pmgr = test_manager(Arc::clone(&clock), seed);
    let room = pmgr.create_room("Alice").unwrap();
    let bob = pmgr.join_room(&room.code, "Bob").unwrap();
    pmgr.set_ready(&room.code, 0, true).unwrap();
    pmgr.set_ready(&room.code, 1, true).unwrap();
    pmgr.start_game(&room.code, 0).unwrap();

    // Redaction & state digest agreement
    let v0 = pmgr.get_view(&room.code, 0).unwrap();
    let v1 = pmgr.get_view(&room.code, 1).unwrap();
    assert_eq!(v0.hash, v1.hash);
    assert_eq!(v0.hash, state_hash(&digest_of_view(&v0)));
    assert!(v0.players[0].hand.is_some());
    assert!(v0.players[1].hand.is_none());
    let (_, st_opt) = pmgr.get_room(&room.code).unwrap();
    let st = st_opt.unwrap();
    let v0_json = serde_json::to_string(&v0).unwrap();
    for opp_card in &st.players[1].hand {
        assert!(!v0_json.contains(&opp_card.id));
    }
    // Submitting opponent card -> unknownCard
    assert_eq!(
        pmgr.submit_turn(
            &room.code,
            0,
            1,
            &[SubmitTurnMeld {
                id: "m1".into(),
                card_ids: vec![st.players[0].hand[0].id.clone(), st.players[1].hand[0].id.clone()],
            }]
        )
        .unwrap(),
        TurnOutcome::Rejected {
            reasons: vec![ReasonCode::UnknownCard]
        }
    );

    // Reaction cooldown
    clock.fetch_add(REACTION_COOLDOWN_MS, Ordering::Relaxed);
    assert!(pmgr.claim_reaction(&room.code, 1, Some(ReactionId::Nice)));
    assert!(!pmgr.claim_reaction(&room.code, 1, Some(ReactionId::Wow)));

    // Win with triple -> session win + history + winningMove
    let keep: HashSet<String> = triple.iter().map(|c| c.id.clone()).collect();
    let mut rigged = st.clone();
    let extra: Vec<Card> = rigged.players[0]
        .hand
        .iter()
        .filter(|c| !keep.contains(&c.id))
        .cloned()
        .collect();
    rigged.players[0].hand = triple.clone();
    rigged.draw_pile.extend(extra);
    pmgr.set_state_for_test(&room.code, rigged);

    clock.fetch_add(12_000, Ordering::Relaxed);
    let outcome = pmgr
        .submit_turn(
            &room.code,
            0,
            1,
            &[SubmitTurnMeld {
                id: "win".into(),
                card_ids: triple.iter().map(|c| c.id.clone()).collect(),
            }],
        )
        .unwrap();
    assert_eq!(outcome, TurnOutcome::Accepted { game_over: true });
    let wm = pmgr.get_winning_move(&room.code).unwrap();
    assert_eq!(wm.seat, 0);
    assert_eq!(wm.cards_played, 3);
    assert_eq!(pmgr.get_match_stats(&room.code)[0].cards_played, 3);

    // Duplicate recycle does not double-count win
    assert!(pmgr.recycle_for_rematch(&room.code));
    assert!(pmgr.recycle_for_rematch(&room.code));
    let players = pmgr.get_players(&room.code).unwrap();
    assert_eq!(players[0].wins, 1);
    assert_eq!(pmgr.get_party(&room.code).matches.len(), 1);

    // Reconnect in lobby restores no playing view
    pmgr.disconnect(&room.code, 1);
    let rec = pmgr.reconnect(&bob.token).unwrap();
    assert_eq!(rec.seat, 1);
    assert!(rec.view.is_none());

    // Time Attack + Freeze + Time Debt + Last Breath
    let custom_ta = normalize_room_settings(Some(&json!({
        "timerMode": "custom",
        "turnMs": 60_000,
        "warnMs": 10_000,
        "reconnectGraceMs": 30_000,
        "missedTurnLimit": 1,
        "startClockMs": 60_000,
        "incrementMs": 3_000,
        "freezeMs": 10_000,
        "freezeUses": 1,
        "maxDebtMs": 20_000,
        "lastBreathMs": 0,
        "panicMs": 0,
        "panicUses": 0
    })));
    pmgr.set_room_settings(&room.code, 0, custom_ta).unwrap();
    pmgr.set_ready(&room.code, 0, true).unwrap();
    pmgr.set_ready(&room.code, 1, true).unwrap();
    pmgr.start_game(&room.code, 0).unwrap();

    assert!(pmgr.use_freeze_button(&room.code, 0).0);
    clock.fetch_add(10_000, Ordering::Relaxed);
    pmgr.draw_end_turn(&room.code, 0, 1).unwrap();
    assert_eq!(pmgr.get_view(&room.code, 0).unwrap().clocks_ms[0], 63_000);

    // Seat 1 runs out of 60s -> borrows 20s Time Debt instead of losing
    clock.fetch_add(60_000, Ordering::Relaxed);
    let stalled = pmgr.advance_stalled_turns(None);
    assert_eq!(stalled.len(), 1);
    assert_eq!(stalled[0].breath, Some(1));
    assert_eq!(pmgr.get_view(&room.code, 0).unwrap().debt_ms, vec![0, 20_000]);
    pmgr.draw_end_turn(&room.code, 1, 2).unwrap();
    assert_eq!(pmgr.get_view(&room.code, 0).unwrap().debt_ms[1], 17_000);
}

/// A player knows their own hand and the public shuffle, so a deal that any small seed reproduces
/// can be searched offline for everyone's cards.
#[test]
fn a_production_deal_cannot_be_rebuilt_from_a_seed() {
    let mut mgr = RoomManager::default();
    let mut deals = Vec::new();
    for _ in 0..2 {
        let room = mgr.create_room("Alice").unwrap();
        mgr.join_room(&room.code, "Bob").unwrap();
        mgr.set_ready(&room.code, 0, true).unwrap();
        mgr.set_ready(&room.code, 1, true).unwrap();
        mgr.start_game(&room.code, 0).unwrap();
        let state = mgr.get_room(&room.code).unwrap().1.unwrap();

        let configs: Vec<PlayerConfig> = ["Alice", "Bob"]
            .map(|name| PlayerConfig { name: name.into(), is_ai: false, ai_type: None })
            .to_vec();
        let reseeded = create_new_game(state.seed, &configs, DEFAULT_RULES).unwrap();
        assert_ne!(state.draw_pile, reseeded.draw_pile, "the recorded seed rebuilds the deal");

        let mut ids: Vec<String> = state
            .players
            .iter()
            .flat_map(|p| &p.hand)
            .chain(&state.draw_pile)
            .map(|c| c.id.clone())
            .collect();
        let mut full: Vec<String> = create_deck(DEFAULT_RULES).into_iter().map(|c| c.id).collect();
        ids.sort_unstable();
        full.sort_unstable();
        assert_eq!(ids, full, "every card dealt exactly once");

        // Without a seed, the crash replay has to carry the dealt state itself.
        let replay = mgr.crash_room(&room.code).unwrap();
        let ReplayStart::Snapshot { state: captured } = replay.start else {
            panic!("a production crash replay must be a snapshot");
        };
        assert_eq!(captured.draw_pile, state.draw_pile);
        deals.push(state.draw_pile);
    }
    assert_ne!(deals[0], deals[1]);
}

// ---------------------------------------------------------------------------
// 6. ServerApp constructible dispatcher & privacy-scrubbed crash replay
// ---------------------------------------------------------------------------

#[test]
fn server_app_admission_dispatch_deadlines_and_crash_replay() {
    let clock = Arc::new(AtomicI64::new(1_000_000));
    let sink = Arc::new(CaptureSink::default());
    let log = Logger::with_sink(LogLevel::Debug, Arc::clone(&sink) as Arc<dyn LogSink>);
    let mut cfg: Config = load_config(&env_of(&[("MEXE_TEST_SEED", "77")])).unwrap();
    cfg.allowed_origins = vec!["https://mexe.example".into()];
    cfg.banned_ips = vec!["10.0.0.9".into()];
    cfg.max_connections_per_ip = 1;
    cfg.max_connections = 3;

    let now_clock = Arc::clone(&clock);
    let mut app = ServerApp::new(ServerAppOptions {
        config: cfg,
        log,
        counters: Some(Counters::default()),
        rooms: None,
        queue: None,
        now: Some(Arc::new(move || now_clock.load(Ordering::Relaxed))),
    });

    assert!(app.verify_origin(Some("https://mexe.example")));
    assert!(!app.verify_origin(Some("https://evil.example")));
    assert_eq!(app.counters.connections_rejected_origin, 1);

    let banned = FakeSock::new();
    assert!(!app.admit_connection(banned.clone(), "10.0.0.9"));
    assert_eq!(banned.close_code(), Some(1008));

    let a = FakeSock::new();
    assert!(app.admit_connection(a.clone(), "10.0.0.1"));
    let ip_cap = FakeSock::new();
    assert!(!app.admit_connection(ip_cap.clone(), "10.0.0.1"));
    assert_eq!(ip_cap.close_code(), Some(1013));

    let b = FakeSock::new();
    assert!(app.admit_connection(b.clone(), "10.0.0.2"));

    let send = |app: &mut ServerApp<FakeSock>, ws: &FakeSock, mut body: Value| {
        body["v"] = json!(PROTOCOL_VERSION);
        body["reqId"] = json!("r1");
        app.handle_raw_message(ws, &body.to_string());
    };

    send(&mut app, &a, json!({ "type": "create_room", "name": "SecretAlice" }));
    let code = a.of_type("room_joined")[0]["code"]
        .as_str()
        .unwrap()
        .to_owned();
    let tok_a = a.of_type("room_joined")[0]["token"]
        .as_str()
        .unwrap()
        .to_owned();
    send(&mut app, &b, json!({ "type": "join_room", "code": code, "name": "SecretBruno" }));
    let tok_b = b.of_type("room_joined")[0]["token"]
        .as_str()
        .unwrap()
        .to_owned();

    send(&mut app, &a, json!({ "type": "set_room_settings", "settings": { "timerMode": "fast" } }));
    send(&mut app, &a, json!({ "type": "ready", "ready": true }));
    send(&mut app, &b, json!({ "type": "ready", "ready": true }));
    send(&mut app, &a, json!({ "type": "start_game" }));

    // Last millisecond move succeeds
    clock.fetch_add(44_999, Ordering::Relaxed);
    send(&mut app, &a, json!({ "type": "draw_end_turn", "rev": 1 }));
    assert!(a.of_type("turn_timeout").is_empty());

    // Deadline-exact move resolves timeout first
    clock.fetch_add(45_000, Ordering::Relaxed);
    send(&mut app, &b, json!({ "type": "draw_end_turn", "rev": 2 }));
    assert_eq!(a.of_type("turn_timeout").len(), 1);

    // A panic in one handler is answered, and the room still takes the next turn.
    let (_, healthy) = app.rooms.get_room(&code).unwrap();
    let healthy = healthy.unwrap();
    let mut no_players = healthy.clone();
    no_players.players.clear();
    app.rooms.set_state_for_test(&code, no_players);
    send(&mut app, &a, json!({ "type": "draw_end_turn", "rev": 3 }));
    assert_eq!(a.of_type("error")[0]["code"], "internal_error");
    app.rooms.set_state_for_test(&code, healthy);
    send(&mut app, &a, json!({ "type": "draw_end_turn", "rev": 3 }));
    assert_eq!(app.rooms.get_room(&code).unwrap().0, 4);
    send(&mut app, &b, json!({ "type": "draw_end_turn", "rev": 4 }));

    // Corrupt state -> synchronous commit captures privacy-scrubbed crash replay and closes room
    let (_, st_opt) = app.rooms.get_room(&code).unwrap();
    let mut broken = st_opt.unwrap();
    broken.draw_pile.pop();
    app.rooms.set_state_for_test(&code, broken);

    send(&mut app, &a, json!({ "type": "draw_end_turn", "rev": 5 }));
    assert_eq!(app.recent_crash_replays().len(), 1);
    let replay_json = serde_json::to_string(&app.recent_crash_replays()[0]).unwrap();
    let all_logs = format!(
        "{}\n{}",
        sink.out.lock().unwrap().join("\n"),
        sink.err.lock().unwrap().join("\n")
    );
    for secret in ["SecretAlice", "SecretBruno", &code, &tok_a, &tok_b, "10.0.0.1", "10.0.0.2"] {
        assert!(!replay_json.contains(secret));
        assert!(!all_logs.contains(secret));
    }
    assert!(all_logs.contains("\"event\":\"room_crashed\""));
    assert_eq!(a.of_type("error")[1]["code"], "room_closed");

    // Snapshot scrubbing & count_moved_table_cards
    let mut non_seeded = create_new_game(
        1,
        &[
            PlayerConfig {
                name: "SecretAlice".into(),
                is_ai: false,
                ai_type: None,
            },
            PlayerConfig {
                name: "SecretBruno".into(),
                is_ai: false,
                ai_type: None,
            },
        ],
        DEFAULT_RULES,
    )
    .unwrap();
    non_seeded.turn = 99;
    let snap_replay = build_scrubbed_crash_replay(&create_match_ledger(non_seeded));
    assert!(matches!(snap_replay.start, ReplayStart::Snapshot { .. }));
    assert!(!serde_json::to_string(&snap_replay)
        .unwrap()
        .contains("SecretAlice"));

    let c3 = Card {
        id: card_id(Suit::Hearts, 3, 0),
        deck_id: 0,
        suit: Some(Suit::Hearts),
        rank: Some(3),
        is_joker: false,
    };
    let c4 = Card {
        id: card_id(Suit::Hearts, 4, 0),
        deck_id: 0,
        suit: Some(Suit::Hearts),
        rank: Some(4),
        is_joker: false,
    };
    let before = vec![Meld {
        id: "t1".into(),
        cards: vec![c3.clone(), c4.clone()],
    }];
    assert_eq!(
        count_moved_table_cards(
            &before,
            &[
                Meld {
                    id: "t1".into(),
                    cards: vec![c3]
                },
                Meld {
                    id: "t2".into(),
                    cards: vec![c4]
                },
            ]
        ),
        1
    );

    // Heartbeat & shutdown
    app.heartbeat();
    assert_eq!(a.pings(), 1);
    app.mark_alive(&a);
    app.heartbeat();
    assert!(b.terminated());
    assert!(!a.terminated());
    app.shutdown_connections();
    assert!(a
        .of_type("error")
        .iter()
        .any(|e| e["code"] == "server_shutdown"));
}

// ---------------------------------------------------------------------------
// 7. Seeded 10 x 1200-step lobby soak (`tests/server/lobby-soak.test.ts`)
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct SoakMember {
    seat: usize,
    token: String,
}

fn check_soak_invariants(
    mgr: &mut RoomManager,
    code: &str,
    members: &[SoakMember],
    departed: &[usize],
) {
    let info = mgr.get_room_info(code);
    if members.is_empty() {
        assert!(info.is_none(), "empty room still exists");
        return;
    }
    let info = info.expect("room vanished with members seated");
    let seats: Vec<usize> = info.players.iter().map(|p| p.seat).collect();
    let unique: HashSet<usize> = seats.iter().copied().collect();
    assert_eq!(unique.len(), seats.len());
    assert!(seats.iter().all(|&s| s < 4));

    let mut sorted_seats = seats.clone();
    sorted_seats.sort_unstable();
    let mut member_seats: Vec<usize> = members.iter().map(|m| m.seat).collect();
    member_seats.sort_unstable();
    assert_eq!(sorted_seats, member_seats);

    let host_seat = mgr.get_host_seat(code);
    assert!(seats.contains(&host_seat));

    let room = mgr.get_room(code).unwrap();
    assert_eq!(info.locked, room.1.is_some());

    for m in members {
        let back = mgr.reconnect(&m.token).unwrap();
        assert_eq!(back.seat, m.seat);
    }

    let Some(state) = room.1 else { return };
    let view = mgr.get_view(code, members[0].seat).unwrap();
    assert_eq!(view.seats.len(), state.players.len());
    let mut expected_dealt = seats;
    expected_dealt.extend_from_slice(departed);
    expected_dealt.sort_unstable();
    let mut view_seats = view.seats.clone();
    view_seats.sort_unstable();
    assert_eq!(view_seats, expected_dealt);
    assert_eq!(
        view.seat as usize,
        view.seats.iter().position(|&s| s == members[0].seat).unwrap()
    );
    assert_eq!(view.active_seat, state.active_player_index);
}

#[test]
fn lobby_soak_holds_every_room_invariant_across_10_seeds_x_1200_steps() {
    for seed in 1..=10_i64 {
        let mut seed_seq = seed;
        let mut code_seq = 0usize;
        let mut tok_seq = 0usize;
        let mut mgr = RoomManager::new(RoomManagerDeps {
            now: Some(Box::new(|| 1000)),
            gen_code: Some(Box::new(move || {
                code_seq += 1;
                format!("SK{code_seq}")
            })),
            gen_token: Some(Box::new(move || {
                tok_seq += 1;
                format!("TK{tok_seq}")
            })),
            gen_seed: Some(Box::new(move || {
                seed_seq += 1;
                seed_seq
            })),
            ..RoomManagerDeps::default()
        });
        let mut rng = SeededRng::new(seed);
        let mut names = 0usize;

        let create = |mgr: &mut RoomManager, names: &mut usize| -> (String, Vec<SoakMember>) {
            *names += 1;
            let res = mgr.create_room(&format!("P{names}")).unwrap();
            (
                res.code,
                vec![SoakMember {
                    seat: res.seat,
                    token: res.token,
                }],
            )
        };

        let (mut code, mut members) = create(&mut mgr, &mut names);
        let mut departed: Vec<usize> = Vec::new();

        for _ in 0..1200 {
            let playing = mgr.get_room(&code).and_then(|(_, st)| st);
            let pick = members[rng.int(members.len())].clone();

            if let Some(st) = playing {
                let op = rng.int(40);
                if op == 0 {
                    let closed = mgr.leave_room(&code, pick.seat);
                    assert_eq!(closed, members.len() <= 2);
                    if closed {
                        members.clear();
                        departed.clear();
                    } else {
                        members.retain(|m| m.seat != pick.seat);
                        departed.push(pick.seat);
                    }
                } else if op == 1 {
                    mgr.disconnect(&code, pick.seat);
                } else if op == 2 {
                    let _ = mgr.reconnect(&pick.token);
                } else {
                    let view = mgr.get_view(&code, members[0].seat).unwrap();
                    let active_seat = view.seats[st.active_player_index];
                    let rev = mgr.get_room(&code).unwrap().0;
                    let game_over = if departed.contains(&active_seat) {
                        let ticked = mgr.advance_stalled_turns(None);
                        assert_eq!(ticked.len(), 1);
                        ticked[0].game_over
                    } else {
                        match mgr.draw_end_turn(&code, active_seat, rev).unwrap() {
                            TurnOutcome::Accepted { game_over } => game_over,
                            TurnOutcome::Rejected { reasons } => {
                                panic!("active seat refused: {reasons:?}")
                            }
                        }
                    };
                    if game_over {
                        mgr.recycle_for_rematch(&code);
                        departed.clear();
                        let info = mgr.get_room_info(&code).unwrap();
                        assert!(!info.locked);
                        assert!(info.players.iter().all(|p| !p.ready));
                    }
                }
            } else {
                let op = rng.int(12);
                if op <= 1 && members.len() < 4 {
                    names += 1;
                    if let Ok(res) = mgr.join_room(&code, &format!("P{names}")) {
                        members.push(SoakMember {
                            seat: res.seat,
                            token: res.token,
                        });
                    }
                } else if op == 2 {
                    let closed = mgr.leave_room(&code, pick.seat);
                    if closed {
                        members.clear();
                    } else {
                        members.retain(|m| m.seat != pick.seat);
                    }
                } else if op == 3 {
                    mgr.disconnect(&code, pick.seat);
                } else if op == 4 {
                    let _ = mgr.reconnect(&pick.token);
                } else if op <= 7 {
                    let _ = mgr.set_ready(&code, pick.seat, true);
                } else if op == 8 {
                    let _ = mgr.set_ready(&code, pick.seat, false);
                } else {
                    let host = mgr.get_host_seat(&code);
                    let info = mgr.get_room_info(&code).unwrap();
                    let startable = info.players.len() >= 2
                        && info.players.iter().all(|p| p.ready && p.connected);
                    let res = mgr.start_game(&code, pick.seat);
                    assert_eq!(res.is_ok(), pick.seat == host && startable);
                    if res.is_ok() {
                        assert_eq!(
                            mgr.join_room(&code, "latecomer"),
                            Err(ServerErrorCode::GameStarted)
                        );
                    }
                }
            }

            check_soak_invariants(&mut mgr, &code, &members, &departed);
            if members.is_empty() {
                let next = create(&mut mgr, &mut names);
                code = next.0;
                members = next.1;
                departed.clear();
            }
        }
    }
}
