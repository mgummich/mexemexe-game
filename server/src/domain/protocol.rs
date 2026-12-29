//! Wire protocol types, redaction, state hashing, settings normalization, and client frame
//! boundary validator matching `src/net/protocol.ts`.

use std::collections::HashSet;

use serde::{Deserialize, Serialize, Serializer};
use serde_json::Value;

use crate::domain::hash::fnv1a;
use crate::domain::rules::{Card, GamePhase, GameState, Meld, ReasonCode, RulesConfig};

pub const PROTOCOL_VERSION: u32 = 12;
pub const ROOM_CODE_LENGTH: usize = 5;
pub const MAX_SEATS: usize = 4;
pub const MAX_NAME_LENGTH: usize = 12;
pub const REACTION_COOLDOWN_MS: i64 = 3_000;
pub const MAX_ROOM_LISTINGS: usize = 20;
pub const MAX_MATCH_HISTORY: usize = 10;
pub const MAX_ACTIVITY: usize = 25;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ServerErrorCode {
    RoomFull,
    RoomNotFound,
    GameStarted,
    RoomLimit,
    RoomCreateLimit,
    AlreadyInRoom,
    NoRoom,
    NotMember,
    NotHost,
    NotReady,
    InvalidToken,
    RoomClosed,
    ServerShutdown,
    RateLimited,
    AlreadyInMatch,
    QueueBusy,
    BadMessage,
    UnsupportedVersion,
    InternalError,
}

impl ServerErrorCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::RoomFull => "room_full",
            Self::RoomNotFound => "room_not_found",
            Self::GameStarted => "game_started",
            Self::RoomLimit => "room_limit",
            Self::RoomCreateLimit => "room_create_limit",
            Self::AlreadyInRoom => "already_in_room",
            Self::NoRoom => "no_room",
            Self::NotMember => "not_member",
            Self::NotHost => "not_host",
            Self::NotReady => "not_ready",
            Self::InvalidToken => "invalid_token",
            Self::RoomClosed => "room_closed",
            Self::ServerShutdown => "server_shutdown",
            Self::RateLimited => "rate_limited",
            Self::AlreadyInMatch => "already_in_match",
            Self::QueueBusy => "queue_busy",
            Self::BadMessage => "bad_message",
            Self::UnsupportedVersion => "unsupported_version",
            Self::InternalError => "internal_error",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TimerMode {
    Off,
    Casual,
    Fast,
    Blitz,
    #[serde(rename = "timeattack")]
    TimeAttack,
    Custom,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomSettings {
    pub timer_mode: TimerMode,
    pub turn_ms: i64,
    pub mexe_bonus_ms: i64,
    pub warn_ms: i64,
    pub reconnect_grace_ms: i64,
    pub missed_turn_limit: i64,
    pub start_clock_ms: i64,
    pub increment_ms: i64,
    pub panic_ms: i64,
    pub panic_uses: i64,
    pub last_breath_ms: i64,
    pub freeze_ms: i64,
    pub freeze_uses: i64,
    pub max_debt_ms: i64,
}

pub const PRESET_OFF: RoomSettings = RoomSettings {
    timer_mode: TimerMode::Off,
    turn_ms: 0,
    mexe_bonus_ms: 0,
    warn_ms: 0,
    reconnect_grace_ms: 60_000,
    missed_turn_limit: 2,
    start_clock_ms: 0,
    increment_ms: 0,
    panic_ms: 0,
    panic_uses: 0,
    last_breath_ms: 0,
    freeze_ms: 0,
    freeze_uses: 0,
    max_debt_ms: 0,
};

pub const PRESET_CASUAL: RoomSettings = RoomSettings {
    timer_mode: TimerMode::Casual,
    turn_ms: 90_000,
    mexe_bonus_ms: 45_000,
    warn_ms: 10_000,
    reconnect_grace_ms: 60_000,
    missed_turn_limit: 2,
    start_clock_ms: 0,
    increment_ms: 0,
    panic_ms: 0,
    panic_uses: 0,
    last_breath_ms: 0,
    freeze_ms: 0,
    freeze_uses: 0,
    max_debt_ms: 0,
};

pub const PRESET_FAST: RoomSettings = RoomSettings {
    timer_mode: TimerMode::Fast,
    turn_ms: 45_000,
    mexe_bonus_ms: 20_000,
    warn_ms: 10_000,
    reconnect_grace_ms: 30_000,
    missed_turn_limit: 2,
    start_clock_ms: 0,
    increment_ms: 0,
    panic_ms: 0,
    panic_uses: 0,
    last_breath_ms: 0,
    freeze_ms: 0,
    freeze_uses: 0,
    max_debt_ms: 0,
};

pub const PRESET_BLITZ: RoomSettings = RoomSettings {
    timer_mode: TimerMode::Blitz,
    turn_ms: 7_000,
    mexe_bonus_ms: 0,
    warn_ms: 4_000,
    reconnect_grace_ms: 30_000,
    missed_turn_limit: 3,
    start_clock_ms: 0,
    increment_ms: 0,
    panic_ms: 4_000,
    panic_uses: 1,
    last_breath_ms: 2_000,
    freeze_ms: 0,
    freeze_uses: 0,
    max_debt_ms: 0,
};

pub const PRESET_TIMEATTACK: RoomSettings = RoomSettings {
    timer_mode: TimerMode::TimeAttack,
    turn_ms: 0,
    mexe_bonus_ms: 0,
    warn_ms: 15_000,
    reconnect_grace_ms: 30_000,
    missed_turn_limit: 1,
    start_clock_ms: 60_000,
    increment_ms: 3_000,
    panic_ms: 6_000,
    panic_uses: 1,
    last_breath_ms: 3_000,
    freeze_ms: 0,
    freeze_uses: 0,
    max_debt_ms: 0,
};

pub const DEFAULT_ROOM_SETTINGS: RoomSettings = PRESET_CASUAL;

pub const fn is_time_attack(settings: &RoomSettings) -> bool {
    settings.start_clock_ms > 0
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ReactionId {
    Nice,
    Gg,
    Oops,
    Wow,
}

impl ReactionId {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "nice" => Some(Self::Nice),
            "gg" => Some(Self::Gg),
            "oops" => Some(Self::Oops),
            "wow" => Some(Self::Wow),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RoomVisibility {
    Private,
    Listed,
}

pub const DEFAULT_ROOM_VISIBILITY: RoomVisibility = RoomVisibility::Private;

impl RoomVisibility {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "private" => Some(Self::Private),
            "listed" => Some(Self::Listed),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RoomListingStatus {
    Waiting,
    Full,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomListing {
    pub code: String,
    pub host_name: String,
    pub players: usize,
    pub capacity: usize,
    pub status: RoomListingStatus,
    pub timer_mode: TimerMode,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QueueTarget {
    Two,
    Three,
    Four,
    Any,
}

pub const DEFAULT_QUEUE_TARGET: QueueTarget = QueueTarget::Any;

impl QueueTarget {
    pub const fn matches_size(self, size: usize) -> bool {
        match self {
            Self::Two => size == 2,
            Self::Three => size == 3,
            Self::Four => size == 4,
            Self::Any => true,
        }
    }

    pub const fn exact_size(self) -> Option<usize> {
        match self {
            Self::Two => Some(2),
            Self::Three => Some(3),
            Self::Four => Some(4),
            Self::Any => None,
        }
    }
}

impl Serialize for QueueTarget {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Two => serializer.serialize_u8(2),
            Self::Three => serializer.serialize_u8(3),
            Self::Four => serializer.serialize_u8(4),
            Self::Any => serializer.serialize_str("any"),
        }
    }
}

impl<'de> Deserialize<'de> for QueueTarget {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let v = Value::deserialize(deserializer)?;
        parse_queue_target(Some(&v)).ok_or_else(|| serde::de::Error::custom("invalid QueueTarget"))
    }
}

fn parse_queue_target(v: Option<&Value>) -> Option<QueueTarget> {
    match v? {
        Value::String(s) if s == "any" => Some(QueueTarget::Any),
        Value::Number(n) => {
            let f = n.as_f64()?;
            if f == 2.0 {
                Some(QueueTarget::Two)
            } else if f == 3.0 {
                Some(QueueTarget::Three)
            } else if f == 4.0 {
                Some(QueueTarget::Four)
            } else {
                None
            }
        }
        _ => None,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum QueueStatus {
    Idle,
    Queued,
    Matched,
    Expired,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActivityKind {
    Joined,
    Left,
    Ready,
    Settings,
    MatchStarted,
    LastCard,
    Won,
    Stalemate,
    Reaction,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ActivityEvent {
    pub seq: usize,
    pub kind: ActivityKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seat: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reaction: Option<ReactionId>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MatchSummary {
    pub match_id: String,
    pub seq: usize,
    pub winner_seat: Option<usize>,
    pub winner_name: Option<String>,
    pub stalemate: bool,
    pub duration_sec: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PartyState {
    pub matches: Vec<MatchSummary>,
    pub activity: Vec<ActivityEvent>,
}

/// JS `Math.round(x)` semantics: rounds half towards +infinity.
fn js_round(v: f64) -> i64 {
    (v + 0.5).floor() as i64
}

fn clamp_int(value: Option<&Value>, (lo, hi): (i64, i64), fallback: i64) -> i64 {
    let Some(Value::Number(n)) = value else {
        return fallback;
    };
    let Some(f) = n.as_f64() else {
        return fallback;
    };
    if !f.is_finite() {
        return fallback;
    }
    js_round(f).clamp(lo, hi)
}

fn is_zero_num(value: Option<&Value>) -> bool {
    matches!(value, Some(Value::Number(n)) if n.as_f64() == Some(0.0))
}

pub fn normalize_room_settings(raw: Option<&Value>) -> RoomSettings {
    let Some(Value::Object(o)) = raw else {
        return DEFAULT_ROOM_SETTINGS;
    };
    let mode = o.get("timerMode").and_then(Value::as_str);
    let preset = match mode {
        Some("off") => Some(PRESET_OFF),
        Some("casual") => Some(PRESET_CASUAL),
        Some("fast") => Some(PRESET_FAST),
        Some("blitz") => Some(PRESET_BLITZ),
        Some("timeattack") => Some(PRESET_TIMEATTACK),
        _ => None,
    };
    if let Some(mut p) = preset {
        if is_zero_num(o.get("panicMs")) || is_zero_num(o.get("panicUses")) {
            p.panic_ms = 0;
            p.panic_uses = 0;
        }
        if is_zero_num(o.get("lastBreathMs")) {
            p.last_breath_ms = 0;
        }
        return p;
    }
    if mode != Some("custom") {
        return DEFAULT_ROOM_SETTINGS;
    }
    let turn_ms = clamp_int(
        o.get("turnMs"),
        (5_000, 600_000),
        DEFAULT_ROOM_SETTINGS.turn_ms,
    );
    let warn_ms = turn_ms.min(clamp_int(
        o.get("warnMs"),
        (0, 60_000),
        DEFAULT_ROOM_SETTINGS.warn_ms,
    ));
    let start_clock_ms = if !o.contains_key("startClockMs") || is_zero_num(o.get("startClockMs")) {
        0
    } else {
        clamp_int(
            o.get("startClockMs"),
            (30_000, 1_800_000),
            PRESET_TIMEATTACK.start_clock_ms,
        )
    };
    RoomSettings {
        timer_mode: TimerMode::Custom,
        turn_ms,
        mexe_bonus_ms: clamp_int(
            o.get("mexeBonusMs"),
            (0, 300_000),
            DEFAULT_ROOM_SETTINGS.mexe_bonus_ms,
        ),
        warn_ms,
        reconnect_grace_ms: clamp_int(
            o.get("reconnectGraceMs"),
            (10_000, 300_000),
            DEFAULT_ROOM_SETTINGS.reconnect_grace_ms,
        ),
        missed_turn_limit: clamp_int(
            o.get("missedTurnLimit"),
            (1, 10),
            DEFAULT_ROOM_SETTINGS.missed_turn_limit,
        ),
        start_clock_ms,
        increment_ms: clamp_int(o.get("incrementMs"), (0, 60_000), 0),
        panic_ms: clamp_int(o.get("panicMs"), (0, 60_000), 0),
        panic_uses: clamp_int(o.get("panicUses"), (0, 5), 0),
        last_breath_ms: clamp_int(o.get("lastBreathMs"), (0, 30_000), 0),
        freeze_ms: clamp_int(o.get("freezeMs"), (0, 60_000), 0),
        freeze_uses: clamp_int(o.get("freezeUses"), (0, 5), 0),
        max_debt_ms: clamp_int(o.get("maxDebtMs"), (0, 120_000), 0),
    }
}

// ---------------------------------------------------------------------------
// Redacted GameView & stateHash
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerView {
    pub seat: usize,
    pub id: String,
    pub name: String,
    pub hand_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hand: Option<Vec<Card>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GameView {
    pub seat: i32,
    pub match_id: String,
    pub players: Vec<PlayerView>,
    pub table: Vec<Meld>,
    pub draw_count: usize,
    pub active_seat: usize,
    pub turn: usize,
    pub rev: u64,
    pub phase: GamePhase,
    pub winner_id: Option<String>,
    pub config: RulesConfig,
    pub settings: RoomSettings,
    pub turn_ms_left: Option<i64>,
    pub clocks_ms: Vec<i64>,
    pub panic_left: Vec<i64>,
    pub freeze_left: Vec<i64>,
    pub debt_ms: Vec<i64>,
    pub missed_turns: Vec<usize>,
    pub mexe_bonus_claimed: bool,
    pub seats: Vec<usize>,
    pub hash: String,
}

pub struct StateDigestInput {
    pub rev: u64,
    pub active_seat: usize,
    pub turn: usize,
    pub phase: &'static str,
    pub hand_counts: Vec<usize>,
    pub draw_count: usize,
    pub table: Vec<(String, Vec<String>)>,
}

pub fn state_hash(input: &StateDigestInput) -> String {
    let hand_counts = input
        .hand_counts
        .iter()
        .map(usize::to_string)
        .collect::<Vec<_>>()
        .join(",");
    let table = input
        .table
        .iter()
        .map(|(id, cards)| format!("{id}:{}", cards.join(".")))
        .collect::<Vec<_>>()
        .join("|");
    let canonical = format!(
        "{};{};{};{};{};{};{}",
        input.rev, input.active_seat, input.turn, input.phase, hand_counts, input.draw_count, table
    );
    fnv1a(&canonical)
}

pub fn digest_of_view(view: &GameView) -> StateDigestInput {
    StateDigestInput {
        rev: view.rev,
        active_seat: view.active_seat,
        turn: view.turn,
        phase: view.phase.as_str(),
        hand_counts: view.players.iter().map(|p| p.hand_count).collect(),
        draw_count: view.draw_count,
        table: view
            .table
            .iter()
            .map(|m| (m.id.clone(), m.cards.iter().map(|c| c.id.clone()).collect()))
            .collect(),
    }
}

#[allow(clippy::too_many_arguments)]
pub fn build_view(
    state: &GameState,
    seat: i32,
    rev: u64,
    settings: RoomSettings,
    turn_ms_left: Option<i64>,
    missed_turns: &[usize],
    mexe_bonus_claimed: bool,
    match_id: &str,
    seats: &[usize],
    clocks_ms: &[i64],
    panic_left: &[i64],
    freeze_left: &[i64],
    debt_ms: &[i64],
) -> GameView {
    let n = state.players.len();
    let players = state
        .players
        .iter()
        .enumerate()
        .map(|(i, p)| PlayerView {
            seat: i,
            id: p.id.clone(),
            name: p.name.clone(),
            hand_count: p.hand.len(),
            hand: (i as i32 == seat).then(|| p.hand.clone()),
        })
        .collect();
    let map_i64 = |src: &[i64]| -> Vec<i64> {
        if src.is_empty() {
            Vec::new()
        } else {
            (0..n).map(|i| src.get(i).copied().unwrap_or(0)).collect()
        }
    };
    let mut view = GameView {
        seat,
        match_id: match_id.to_owned(),
        players,
        table: state.table.clone(),
        draw_count: state.draw_pile.len(),
        active_seat: state.active_player_index,
        turn: state.turn,
        rev,
        phase: state.phase,
        winner_id: state.winner_id.clone(),
        config: state.config,
        settings,
        turn_ms_left,
        clocks_ms: map_i64(clocks_ms),
        panic_left: map_i64(panic_left),
        freeze_left: map_i64(freeze_left),
        debt_ms: map_i64(debt_ms),
        missed_turns: (0..n)
            .map(|i| missed_turns.get(i).copied().unwrap_or(0))
            .collect(),
        mexe_bonus_claimed,
        seats: (0..n).map(|i| seats.get(i).copied().unwrap_or(i)).collect(),
        hash: String::new(),
    };
    view.hash = state_hash(&digest_of_view(&view));
    view
}

// ---------------------------------------------------------------------------
// Client -> Server messages & validator
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmitTurnMeld {
    pub id: String,
    pub card_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClientMessage {
    CreateRoom {
        req_id: String,
        name: String,
    },
    JoinRoom {
        req_id: String,
        code: String,
        name: String,
    },
    LeaveRoom {
        req_id: String,
    },
    Ready {
        req_id: String,
        ready: bool,
    },
    SetRoomSettings {
        req_id: String,
        settings: RoomSettings,
    },
    SetRoomVisibility {
        req_id: String,
        visibility: RoomVisibility,
    },
    JoinQueue {
        req_id: String,
        target: QueueTarget,
        name: String,
    },
    CancelQueue {
        req_id: String,
    },
    ListRooms {
        req_id: String,
    },
    MexeStarted {
        req_id: String,
    },
    UsePanic {
        req_id: String,
    },
    UseFreeze {
        req_id: String,
    },
    StartGame {
        req_id: String,
    },
    SubmitTurn {
        req_id: String,
        rev: u64,
        melds: Vec<SubmitTurnMeld>,
    },
    DrawEndTurn {
        req_id: String,
        rev: u64,
    },
    Reconnect {
        req_id: String,
        token: String,
    },
    Ping {
        req_id: String,
    },
    Resync {
        req_id: String,
    },
    Reaction {
        req_id: String,
        reaction: ReactionId,
    },
}

impl ClientMessage {
    pub const fn is_turn_action(&self) -> bool {
        matches!(
            self,
            Self::SubmitTurn { .. }
                | Self::DrawEndTurn { .. }
                | Self::MexeStarted { .. }
                | Self::UsePanic { .. }
                | Self::UseFreeze { .. }
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParseError {
    pub error: &'static str,
    pub code: Option<ServerErrorCode>,
}

const MAX_STR: usize = 64;
const MAX_MELDS: usize = 60;
const MAX_CARDS_PER_MELD: usize = 60;
const MAX_TOTAL_CARDS: usize = 120;

fn as_bounded_str(v: Option<&Value>, max_len: usize) -> Option<&str> {
    let s = v?.as_str()?;
    let utf16_len = s.encode_utf16().count();
    (utf16_len > 0 && utf16_len <= max_len).then_some(s)
}

fn as_rev(v: Option<&Value>) -> Option<u64> {
    let n = v?.as_number()?;
    if let Some(u) = n.as_u64() {
        return (u <= 9_007_199_254_740_991).then_some(u);
    }
    let f = n.as_f64()?;
    if f.is_finite() && f >= 0.0 && f.fract() == 0.0 && f <= 9_007_199_254_740_991.0 {
        Some(f as u64)
    } else {
        None
    }
}

fn is_protocol_version(v: Option<&Value>) -> bool {
    let Some(Value::Number(n)) = v else {
        return false;
    };
    n.as_f64() == Some(f64::from(PROTOCOL_VERSION))
}

pub fn parse_client_message(raw: &str) -> Result<ClientMessage, ParseError> {
    let bad = |error: &'static str| ParseError { error, code: None };
    let parsed: Value = serde_json::from_str(raw).map_err(|_| bad("invalid json"))?;
    let Value::Object(o) = parsed else {
        return Err(bad("not an object"));
    };
    if !is_protocol_version(o.get("v")) {
        return Err(ParseError {
            error: "unsupported protocol version",
            code: Some(ServerErrorCode::UnsupportedVersion),
        });
    }
    let Some(msg_type) = as_bounded_str(o.get("type"), 32) else {
        return Err(bad("missing type"));
    };
    let Some(req_id_str) = as_bounded_str(o.get("reqId"), MAX_STR) else {
        return Err(bad("missing reqId"));
    };
    let req_id = req_id_str.to_owned();

    match msg_type {
        "create_room" => {
            let name = as_bounded_str(o.get("name"), MAX_STR)
                .ok_or_else(|| bad("bad name"))?
                .to_owned();
            Ok(ClientMessage::CreateRoom { req_id, name })
        }
        "join_room" => {
            let Some(code) = as_bounded_str(o.get("code"), 16) else {
                return Err(bad("bad join_room payload"));
            };
            let Some(name) = as_bounded_str(o.get("name"), MAX_STR) else {
                return Err(bad("bad join_room payload"));
            };
            Ok(ClientMessage::JoinRoom {
                req_id,
                code: code.to_owned(),
                name: name.to_owned(),
            })
        }
        "leave_room" => Ok(ClientMessage::LeaveRoom { req_id }),
        "ready" => {
            let Some(ready) = o.get("ready").and_then(Value::as_bool) else {
                return Err(bad("bad ready payload"));
            };
            Ok(ClientMessage::Ready { req_id, ready })
        }
        "set_room_settings" => Ok(ClientMessage::SetRoomSettings {
            req_id,
            settings: normalize_room_settings(o.get("settings")),
        }),
        "set_room_visibility" => {
            let vis = o
                .get("visibility")
                .and_then(Value::as_str)
                .and_then(RoomVisibility::parse)
                .ok_or_else(|| bad("bad visibility"))?;
            Ok(ClientMessage::SetRoomVisibility {
                req_id,
                visibility: vis,
            })
        }
        "join_queue" => {
            let Some(target) = parse_queue_target(o.get("target")) else {
                return Err(bad("bad join_queue payload"));
            };
            let Some(name) = as_bounded_str(o.get("name"), MAX_STR) else {
                return Err(bad("bad join_queue payload"));
            };
            Ok(ClientMessage::JoinQueue {
                req_id,
                target,
                name: name.to_owned(),
            })
        }
        "cancel_queue" => Ok(ClientMessage::CancelQueue { req_id }),
        "list_rooms" => Ok(ClientMessage::ListRooms { req_id }),
        "mexe_started" => Ok(ClientMessage::MexeStarted { req_id }),
        "use_panic" => Ok(ClientMessage::UsePanic { req_id }),
        "use_freeze" => Ok(ClientMessage::UseFreeze { req_id }),
        "start_game" => Ok(ClientMessage::StartGame { req_id }),
        "submit_turn" => {
            let rev = as_rev(o.get("rev")).ok_or_else(|| bad("bad rev"))?;
            let Some(raw_melds) = o.get("melds").and_then(Value::as_array) else {
                return Err(bad("bad melds"));
            };
            if raw_melds.len() > MAX_MELDS {
                return Err(bad("bad melds"));
            }
            let mut melds = Vec::with_capacity(raw_melds.len());
            let mut meld_ids = HashSet::with_capacity(raw_melds.len());
            let mut total_cards = 0usize;
            for raw_meld in raw_melds {
                let Value::Object(m) = raw_meld else {
                    if raw_meld.is_array() {
                        return Err(bad("bad meld id"));
                    }
                    return Err(bad("bad meld"));
                };
                let Some(id) = as_bounded_str(m.get("id"), MAX_STR) else {
                    return Err(bad("bad meld id"));
                };
                if !meld_ids.insert(id) {
                    return Err(bad("bad meld id"));
                }
                let Some(raw_cards) = m.get("cardIds").and_then(Value::as_array) else {
                    return Err(bad("bad cardIds"));
                };
                if raw_cards.len() > MAX_CARDS_PER_MELD {
                    return Err(bad("bad cardIds"));
                }
                let mut card_ids = Vec::with_capacity(raw_cards.len());
                for c in raw_cards {
                    let Some(cid) = as_bounded_str(Some(c), MAX_STR) else {
                        return Err(bad("bad card id"));
                    };
                    total_cards += 1;
                    if total_cards > MAX_TOTAL_CARDS {
                        return Err(bad("too many cards"));
                    }
                    card_ids.push(cid.to_owned());
                }
                melds.push(SubmitTurnMeld {
                    id: id.to_owned(),
                    card_ids,
                });
            }
            Ok(ClientMessage::SubmitTurn { req_id, rev, melds })
        }
        "draw_end_turn" => {
            let rev = as_rev(o.get("rev")).ok_or_else(|| bad("bad rev"))?;
            Ok(ClientMessage::DrawEndTurn { req_id, rev })
        }
        "reconnect" => {
            let token = as_bounded_str(o.get("token"), MAX_STR)
                .ok_or_else(|| bad("bad token"))?
                .to_owned();
            Ok(ClientMessage::Reconnect { req_id, token })
        }
        "ping" => Ok(ClientMessage::Ping { req_id }),
        "resync" => Ok(ClientMessage::Resync { req_id }),
        "reaction" => {
            let reaction = as_bounded_str(o.get("reaction"), 16)
                .and_then(ReactionId::parse)
                .ok_or_else(|| bad("bad reaction"))?;
            Ok(ClientMessage::Reaction { req_id, reaction })
        }
        _ => Err(bad("unknown type")),
    }
}

// ---------------------------------------------------------------------------
// Server -> Client messages
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RoomPlayerSummary {
    pub seat: usize,
    pub name: String,
    pub ready: bool,
    pub connected: bool,
    pub wins: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WinningMove {
    pub seat: usize,
    pub cards_played: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cards_moved: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeatMatchStats {
    pub seat: usize,
    pub turns_played: usize,
    pub cards_played: usize,
    pub draws: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerMessage {
    #[serde(rename_all = "camelCase")]
    RoomJoined {
        v: u32,
        code: String,
        seat: usize,
        token: String,
        players: Vec<RoomPlayerSummary>,
        settings: RoomSettings,
        host_seat: usize,
        party: PartyState,
        visibility: RoomVisibility,
    },
    #[serde(rename_all = "camelCase")]
    RoomState {
        v: u32,
        players: Vec<RoomPlayerSummary>,
        settings: RoomSettings,
        host_seat: usize,
        locked: bool,
        party: PartyState,
        visibility: RoomVisibility,
    },
    #[serde(rename_all = "camelCase")]
    RoomList {
        v: u32,
        req_id: String,
        rooms: Vec<RoomListing>,
    },
    GameStarted {
        v: u32,
        view: Box<GameView>,
    },
    StateSync {
        v: u32,
        view: Box<GameView>,
    },
    #[serde(rename_all = "camelCase")]
    ProposalRejected {
        v: u32,
        req_id: String,
        reasons: Vec<ReasonCode>,
    },
    TurnTimeout {
        v: u32,
        seat: usize,
    },
    PlayerDisconnected {
        v: u32,
        seat: usize,
    },
    PlayerReconnected {
        v: u32,
        seat: usize,
    },
    #[serde(rename_all = "camelCase")]
    GameOver {
        v: u32,
        winner_id: Option<String>,
        stalemate: bool,
        view: Box<GameView>,
        winning_move: Option<WinningMove>,
        #[serde(skip_serializing_if = "Option::is_none")]
        stats: Option<Vec<SeatMatchStats>>,
    },
    PlayerReaction {
        v: u32,
        seat: usize,
        reaction: ReactionId,
    },
    #[serde(rename_all = "camelCase")]
    Error {
        v: u32,
        code: ServerErrorCode,
        message: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        req_id: Option<String>,
    },
    Pong {
        v: u32,
    },
    #[serde(rename_all = "camelCase")]
    QueueState {
        v: u32,
        status: QueueStatus,
        target: QueueTarget,
        #[serde(skip_serializing_if = "Option::is_none")]
        token: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        players: Option<usize>,
        #[serde(skip_serializing_if = "Option::is_none")]
        req_id: Option<String>,
    },
}
