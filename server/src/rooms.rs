//! Authoritative room manager matching `server/rooms.ts`.

use std::collections::HashMap;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::config::{DEFAULT_DISCONNECT_GRACE_MS, DEFAULT_IDLE_TIMEOUT_MS, DEFAULT_MAX_ROOMS};
use crate::match_ledger::{
    append_activity, append_match_history, build_scrubbed_crash_replay, count_moved_table_cards,
    create_match_ledger, ledger_stats_by_seat, record_confirmed_ledger_turn,
    record_drawn_ledger_turn, MatchLedger,
};
use crate::matchmaking::random_uuid_v4;
use crate::protocol::{
    build_view, is_time_attack, normalize_room_settings, ActivityEvent, ActivityKind, GameView,
    MatchSummary, PartyState, ReactionId, RoomListing, RoomListingStatus, RoomPlayerSummary,
    RoomSettings, RoomVisibility, SeatMatchStats, ServerErrorCode, SubmitTurnMeld, WinningMove,
    DEFAULT_ROOM_SETTINGS, DEFAULT_ROOM_VISIBILITY, MAX_ROOM_LISTINGS, MAX_SEATS, PRESET_CASUAL,
    REACTION_COOLDOWN_MS, ROOM_CODE_LENGTH,
};
use crate::replay::Replay;
use crate::rules::{
    apply_confirmed_turn, can_confirm_turn, cards_conserved, create_deck, create_new_game,
    deal_new_game, draft_from_card_ids, draw_and_end_turn, shuffle_deck_with, timer_expire_turn,
    ConfirmResult, GamePhase, GameState, PlayerConfig,
    ReasonCode, RulesError, RulesErrorCode, DEFAULT_RULES,
};
use crate::seat::{new_seat, past_grace, Seat};
use crate::timing::{
    assist_state_for, assists_of, borrow_time, charge_seat, credit_seat, enter_last_breath,
    expired, grant_bonus, ms_left, start_seat_turn, use_freeze, use_panic, AssistState, TurnClock,
    IDLE_CLOCK,
};

const CODE_ALPHABET: &[u8; 28] = b"BCDFGHJKMNPQRSTVWXYZ23456789";
const MIN_PLAYERS: usize = 2;
const HOST_SEAT: usize = 0;
const MATCHMADE_SETTINGS: RoomSettings = PRESET_CASUAL;

pub fn system_now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

pub fn default_gen_code() -> String {
    let mut out = String::with_capacity(ROOM_CODE_LENGTH);
    let mut buf = [0u8; 16];
    // 252 = 28 * 9 -> rejection threshold to avoid modulo bias.
    while out.len() < ROOM_CODE_LENGTH {
        getrandom::getrandom(&mut buf).expect("OS CSPRNG available");
        for &b in &buf {
            if b < 252 {
                out.push(CODE_ALPHABET[(b % 28) as usize] as char);
                if out.len() == ROOM_CODE_LENGTH {
                    break;
                }
            }
        }
    }
    out
}

/// Unbiased index below `n` from the OS CSPRNG.
fn secure_index(n: usize) -> usize {
    let n = u32::try_from(n).expect("a deck index fits u32");
    let limit = u32::MAX - u32::MAX % n;
    let mut b = [0u8; 4];
    loop {
        getrandom::getrandom(&mut b).expect("OS CSPRNG available");
        let v = u32::from_le_bytes(b);
        if v < limit {
            return (v % n) as usize;
        }
    }
}

#[derive(Debug, Clone)]
pub struct StalledTurnResult {
    pub code: String,
    pub game_over: bool,
    pub crashed: bool,
    pub error_type: Option<String>,
    pub error_message: Option<String>,
    pub closed: bool,
    pub timed_out: Option<usize>,
    pub breath: Option<usize>,
}

#[derive(Default)]
pub struct RoomManagerDeps {
    pub now: Option<Box<dyn Fn() -> i64 + Send>>,
    pub gen_code: Option<Box<dyn FnMut() -> String + Send>>,
    pub gen_token: Option<Box<dyn FnMut() -> String + Send>>,
    /// Tests only. A seeded deal can be searched offline from one hand, revealing every other card;
    /// without this, deals are shuffled from the OS CSPRNG.
    pub gen_seed: Option<Box<dyn FnMut() -> i64 + Send>>,
    pub disconnect_grace_ms: Option<i64>,
    pub idle_timeout_ms: Option<i64>,
    pub max_rooms: Option<usize>,
}

struct RoomInternal {
    code: String,
    seats: [Option<Seat>; MAX_SEATS],
    state: Option<GameState>,
    rev: u64,
    last_activity_at: i64,
    host_seat: usize,
    settings: RoomSettings,
    visibility: RoomVisibility,
    clock: TurnClock,
    seat_clocks: Vec<i64>,
    panic: Vec<AssistState>,
    winning_move: Option<WinningMove>,
    match_id: Option<String>,
    match_seats: Vec<usize>,
    match_seq: usize,
    match_started_at: i64,
    history: Vec<MatchSummary>,
    activity: Vec<ActivityEvent>,
    activity_seq: usize,
    matchmade: bool,
    result_recorded: bool,
    ledger: Option<MatchLedger>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreatedRoom {
    pub code: String,
    pub seat: usize,
    pub token: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JoinedRoom {
    pub seat: usize,
    pub token: String,
    pub players: Vec<RoomPlayerSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReconnectedSeat {
    pub code: String,
    pub seat: usize,
    pub view: Option<GameView>,
    pub players: Vec<RoomPlayerSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RoomInfo {
    pub players: Vec<RoomPlayerSummary>,
    pub settings: RoomSettings,
    pub locked: bool,
    pub party: PartyState,
    pub visibility: RoomVisibility,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TurnOutcome {
    Accepted { game_over: bool },
    Rejected { reasons: Vec<ReasonCode> },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PowerKind {
    Panic,
    Freeze,
}

pub struct RoomManager {
    rooms: HashMap<String, RoomInternal>,
    order: Vec<String>,
    crashed_replays: HashMap<String, Replay>,
    now: Box<dyn Fn() -> i64 + Send>,
    gen_code: Box<dyn FnMut() -> String + Send>,
    gen_token: Box<dyn FnMut() -> String + Send>,
    gen_seed: Option<Box<dyn FnMut() -> i64 + Send>>,
    disconnect_grace_ms: i64,
    idle_timeout_ms: i64,
    max_rooms: usize,
}

impl Default for RoomManager {
    fn default() -> Self {
        Self::new(RoomManagerDeps::default())
    }
}

impl RoomManager {
    pub fn new(deps: RoomManagerDeps) -> Self {
        Self {
            rooms: HashMap::new(),
            order: Vec::new(),
            crashed_replays: HashMap::new(),
            now: deps.now.unwrap_or_else(|| Box::new(system_now_ms)),
            gen_code: deps.gen_code.unwrap_or_else(|| Box::new(default_gen_code)),
            gen_token: deps.gen_token.unwrap_or_else(|| Box::new(random_uuid_v4)),
            gen_seed: deps.gen_seed,
            disconnect_grace_ms: deps
                .disconnect_grace_ms
                .unwrap_or(DEFAULT_DISCONNECT_GRACE_MS),
            idle_timeout_ms: deps.idle_timeout_ms.unwrap_or(DEFAULT_IDLE_TIMEOUT_MS),
            max_rooms: deps.max_rooms.unwrap_or(DEFAULT_MAX_ROOMS),
        }
    }

    pub fn room_count(&self) -> usize {
        self.rooms.len()
    }

    fn remove_room_entry(&mut self, code: &str) -> Option<RoomInternal> {
        self.order.retain(|c| c != code);
        self.rooms.remove(code)
    }

    fn note(
        room: &mut RoomInternal,
        kind: ActivityKind,
        seat: Option<(usize, &str)>,
        reaction: Option<ReactionId>,
    ) {
        room.activity_seq += 1;
        append_activity(&mut room.activity, room.activity_seq, kind, seat, reaction);
    }

    fn record_result(room: &mut RoomInternal, now: i64) {
        let Some(state) = room.state.as_ref() else {
            return;
        };
        if room.result_recorded || state.phase != GamePhase::Finished {
            return;
        }
        room.result_recorded = true;
        let stalemate = !state.players.iter().any(|p| p.hand.is_empty());
        let winner_index = state
            .players
            .iter()
            .position(|p| Some(&p.id) == state.winner_id.as_ref());
        let winner_seat = winner_index.and_then(|idx| room.match_seats.get(idx).copied());
        if let Some(ws) = winner_seat {
            if let Some(Some(w)) = room.seats.get_mut(ws) {
                w.wins += 1;
            }
        }
        let winner_info: Option<(usize, String)> = winner_seat
            .and_then(|ws| room.seats.get(ws).and_then(Option::as_ref))
            .map(|w| (w.seat, w.name.clone()));
        let winner_name = winner_info
            .as_ref()
            .map(|(_, n)| n.clone())
            .or_else(|| {
                winner_index
                    .and_then(|idx| state.players.get(idx))
                    .map(|p| p.name.clone())
            });
        let duration_sec = (((now - room.match_started_at) as f64 / 1000.0 + 0.5).floor() as i64)
            .max(0);
        append_match_history(
            &mut room.history,
            MatchSummary {
                match_id: room.match_id.clone().unwrap_or_default(),
                seq: room.match_seq,
                winner_seat,
                winner_name,
                stalemate,
                duration_sec,
            },
        );
        let seat_ref = winner_info.as_ref().map(|(s, n)| (*s, n.as_str()));
        Self::note(
            room,
            if stalemate {
                ActivityKind::Stalemate
            } else {
                ActivityKind::Won
            },
            seat_ref,
            None,
        );
    }

    pub fn get_party(&self, code: &str) -> PartyState {
        let Some(room) = self.rooms.get(code) else {
            return PartyState::default();
        };
        PartyState {
            matches: room.history.clone(),
            activity: room.activity.clone(),
        }
    }

    pub fn get_host_seat(&self, code: &str) -> usize {
        self.rooms.get(code).map_or(HOST_SEAT, |r| r.host_seat)
    }

    pub fn create_room(&mut self, name: &str) -> Result<CreatedRoom, ServerErrorCode> {
        let token = (self.gen_token)();
        self.create_room_with_token(name, token)
    }

    pub fn create_room_with_token(
        &mut self,
        name: &str,
        token: String,
    ) -> Result<CreatedRoom, ServerErrorCode> {
        if self.rooms.len() >= self.max_rooms {
            return Err(ServerErrorCode::RoomLimit);
        }
        let mut code = (self.gen_code)();
        while self.rooms.contains_key(&code) {
            code = (self.gen_code)();
        }
        let seat = new_seat(0, name, token.clone());
        let seat_name = seat.name.clone();
        let now = (self.now)();
        let mut settings = DEFAULT_ROOM_SETTINGS;
        settings.reconnect_grace_ms = self.disconnect_grace_ms;
        let mut room = RoomInternal {
            code: code.clone(),
            seats: [Some(seat), None, None, None],
            state: None,
            rev: 0,
            last_activity_at: now,
            host_seat: 0,
            settings,
            visibility: DEFAULT_ROOM_VISIBILITY,
            clock: IDLE_CLOCK,
            seat_clocks: Vec::new(),
            panic: Vec::new(),
            winning_move: None,
            match_id: None,
            match_seats: Vec::new(),
            match_seq: 0,
            match_started_at: 0,
            history: Vec::new(),
            activity: Vec::new(),
            activity_seq: 0,
            matchmade: false,
            result_recorded: false,
            ledger: None,
        };
        Self::note(&mut room, ActivityKind::Joined, Some((0, &seat_name)), None);
        self.order.push(code.clone());
        self.rooms.insert(code.clone(), room);
        Ok(CreatedRoom {
            code,
            seat: 0,
            token,
        })
    }

    pub fn create_match_room(
        &mut self,
        players: &[(String, String)],
    ) -> Result<CreatedRoom, ServerErrorCode> {
        if !(MIN_PLAYERS..=MAX_SEATS).contains(&players.len()) {
            return Err(ServerErrorCode::RoomLimit);
        }
        let (first_name, first_token) = &players[0];
        let created = self.create_room_with_token(first_name, first_token.clone())?;
        {
            let room = self.rooms.get_mut(&created.code).expect("just created");
            room.matchmade = true;
            room.settings = MATCHMADE_SETTINGS;
            for (idx, (p_name, p_token)) in players[1..].iter().enumerate() {
                let seat_num = idx + 1;
                let s = new_seat(seat_num, p_name, p_token.clone());
                let s_name = s.name.clone();
                room.seats[seat_num] = Some(s);
                Self::note(
                    room,
                    ActivityKind::Joined,
                    Some((seat_num, &s_name)),
                    None,
                );
            }
            for s in room.seats.iter_mut().flatten() {
                s.ready = true;
            }
        }
        let host_seat = self.get_host_seat(&created.code);
        if self.start_game(&created.code, host_seat).is_err() {
            self.remove_room_entry(&created.code);
            return Err(ServerErrorCode::RoomLimit);
        }
        Ok(created)
    }

    pub fn join_room(&mut self, code: &str, name: &str) -> Result<JoinedRoom, ServerErrorCode> {
        let token = (self.gen_token)();
        let now = (self.now)();
        let room = self
            .rooms
            .get_mut(code)
            .ok_or(ServerErrorCode::RoomNotFound)?;
        if room.state.is_some() {
            return Err(ServerErrorCode::GameStarted);
        }
        let free_seat = room
            .seats
            .iter()
            .position(Option::is_none)
            .ok_or(ServerErrorCode::RoomFull)?;
        let seat = new_seat(free_seat, name, token.clone());
        let seat_name = seat.name.clone();
        room.seats[free_seat] = Some(seat);
        room.last_activity_at = now;
        Self::note(
            room,
            ActivityKind::Joined,
            Some((free_seat, &seat_name)),
            None,
        );
        let players = Self::summarize(room);
        Ok(JoinedRoom {
            seat: free_seat,
            token,
            players,
        })
    }

    pub fn leave_room(&mut self, code: &str, seat: usize) -> bool {
        let now = (self.now)();
        let Some(room) = self.rooms.get_mut(code) else {
            return false;
        };
        let was_active = room.state.is_some();
        if let Some(Some(leaving)) = room.seats.get(seat) {
            let l_seat = leaving.seat;
            let l_name = leaving.name.clone();
            Self::note(room, ActivityKind::Left, Some((l_seat, &l_name)), None);
        }
        if seat < MAX_SEATS {
            if was_active {
                if let Some(leaving) = &mut room.seats[seat] {
                    leaving.left = true;
                    leaving.connected = false;
                    leaving.disconnected_at = Some(now);
                }
            } else {
                room.seats[seat] = None;
            }
        }
        room.last_activity_at = now;
        let remaining = room
            .seats
            .iter()
            .filter(|s| s.as_ref().is_some_and(|x| !x.left))
            .count();
        let min_remaining = if was_active { MIN_PLAYERS } else { 1 };
        if remaining < min_remaining {
            self.remove_room_entry(code);
            return true;
        }
        if seat == room.host_seat {
            if let Some(next_host) = room
                .seats
                .iter()
                .position(|s| s.as_ref().is_some_and(|x| !x.left))
            {
                room.host_seat = next_host;
            }
        }
        false
    }

    pub fn set_ready(
        &mut self,
        code: &str,
        seat: usize,
        ready: bool,
    ) -> Result<Vec<RoomPlayerSummary>, ServerErrorCode> {
        let now = (self.now)();
        let room = self
            .rooms
            .get_mut(code)
            .ok_or(ServerErrorCode::RoomNotFound)?;
        if room.state.is_some() {
            return Err(ServerErrorCode::GameStarted);
        }
        let Some(Some(s)) = room.seats.get_mut(seat) else {
            return Err(ServerErrorCode::NotMember);
        };
        let rising = ready && !s.ready;
        let s_name = s.name.clone();
        s.ready = ready;
        if rising {
            Self::note(room, ActivityKind::Ready, Some((seat, &s_name)), None);
        }
        room.last_activity_at = now;
        Ok(Self::summarize(room))
    }

    pub fn set_room_settings(
        &mut self,
        code: &str,
        seat: usize,
        proposed: RoomSettings,
    ) -> Result<(RoomSettings, bool), ServerErrorCode> {
        let now = (self.now)();
        let room = self
            .rooms
            .get_mut(code)
            .ok_or(ServerErrorCode::RoomNotFound)?;
        if room.state.is_some() {
            return Err(ServerErrorCode::GameStarted);
        }
        if room.matchmade || seat != room.host_seat {
            return Err(ServerErrorCode::NotHost);
        }
        // Re-normalize defensively in case called directly outside parse_client_message.
        let as_val = serde_json::to_value(proposed).ok();
        let next = normalize_room_settings(as_val.as_ref());
        let changed = room.settings != next;
        room.settings = next;
        if changed {
            for s in room.seats.iter_mut().flatten() {
                s.ready = false;
            }
            let actor = room
                .seats
                .get(seat)
                .and_then(Option::as_ref)
                .map(|s| (s.seat, s.name.clone()));
            Self::note(
                room,
                ActivityKind::Settings,
                actor.as_ref().map(|(idx, n)| (*idx, n.as_str())),
                None,
            );
        }
        room.last_activity_at = now;
        Ok((room.settings, changed))
    }

    pub fn set_visibility(
        &mut self,
        code: &str,
        seat: usize,
        visibility: RoomVisibility,
    ) -> Result<(RoomVisibility, bool), ServerErrorCode> {
        let now = (self.now)();
        let room = self
            .rooms
            .get_mut(code)
            .ok_or(ServerErrorCode::RoomNotFound)?;
        if room.state.is_some() {
            return Err(ServerErrorCode::GameStarted);
        }
        if room.matchmade || seat != room.host_seat {
            return Err(ServerErrorCode::NotHost);
        }
        let changed = room.visibility != visibility;
        room.visibility = visibility;
        room.last_activity_at = now;
        Ok((room.visibility, changed))
    }

    pub fn get_visibility(&self, code: &str) -> RoomVisibility {
        self.rooms
            .get(code)
            .map_or(DEFAULT_ROOM_VISIBILITY, |r| r.visibility)
    }

    pub fn list_rooms(&self, limit: usize) -> Vec<RoomListing> {
        let mut out = Vec::new();
        for code in &self.order {
            if out.len() >= limit {
                break;
            }
            let Some(room) = self.rooms.get(code) else {
                continue;
            };
            if room.visibility != RoomVisibility::Listed || room.state.is_some() {
                continue;
            }
            let occupied: Vec<&Seat> = room.seats.iter().filter_map(Option::as_ref).collect();
            if occupied.is_empty() {
                continue;
            }
            let host = room
                .seats
                .get(room.host_seat)
                .and_then(Option::as_ref)
                .unwrap_or(occupied[0]);
            out.push(RoomListing {
                code: room.code.clone(),
                host_name: host.name.clone(),
                players: occupied.len(),
                capacity: MAX_SEATS,
                status: if occupied.len() >= MAX_SEATS {
                    RoomListingStatus::Full
                } else {
                    RoomListingStatus::Waiting
                },
                timer_mode: room.settings.timer_mode,
            });
        }
        out
    }

    pub fn list_default_rooms(&self) -> Vec<RoomListing> {
        self.list_rooms(MAX_ROOM_LISTINGS)
    }

    fn start_turn_clock(room: &mut RoomInternal, now: i64) {
        let Some(state) = room.state.as_ref() else {
            room.clock = IDLE_CLOCK;
            return;
        };
        if state.phase != GamePhase::Playing {
            room.clock = IDLE_CLOCK;
            return;
        }
        room.clock = start_seat_turn(
            &room.settings,
            &room.seat_clocks,
            state.active_player_index,
            now,
        );
    }

    fn room_ms_left(&self, room: &RoomInternal) -> Option<i64> {
        ms_left(room.clock, (self.now)())
    }

    fn charge_clock(room: &mut RoomInternal, player_index: usize, now: i64) {
        let Some(started_at) = room.clock.started_at else {
            return;
        };
        let prev_debt = room.panic.get(player_index).map_or(0, |s| s.debt_ms);
        let debt = charge_seat(
            &room.settings,
            &mut room.seat_clocks,
            player_index,
            now - started_at,
            prev_debt,
        );
        if let Some(slot) = room.panic.get_mut(player_index) {
            slot.debt_ms = debt;
        }
    }

    fn player_index(room: &RoomInternal, seat: usize) -> Option<usize> {
        room.match_seats.iter().position(|&s| s == seat)
    }

    pub fn claim_mexe_bonus(&mut self, code: &str, seat: usize) -> (bool, Option<i64>) {
        let now = (self.now)();
        let Some(room) = self.rooms.get_mut(code) else {
            return (false, None);
        };
        let Some(state) = room.state.as_ref() else {
            return (false, None);
        };
        let active_idx = state.active_player_index;
        if Self::player_index(room, seat) != Some(active_idx) {
            return (false, None);
        }
        if expired(room.clock, now) {
            return (false, Some(0));
        }
        let (clock, granted) = grant_bonus(room.clock, room.settings.mexe_bonus_ms);
        room.clock = clock;
        if granted {
            credit_seat(
                &room.settings,
                &mut room.seat_clocks,
                active_idx,
                room.settings.mexe_bonus_ms,
            );
        }
        let left = ms_left(room.clock, now);
        (granted, left)
    }

    fn spend_time_power(
        &mut self,
        code: &str,
        seat: usize,
        kind: PowerKind,
    ) -> (bool, Option<i64>) {
        let now = (self.now)();
        let Some(room) = self.rooms.get_mut(code) else {
            return (false, None);
        };
        let Some(state) = room.state.as_ref() else {
            return (false, None);
        };
        let Some(index) = Self::player_index(room, seat) else {
            return (false, None);
        };
        if state.active_player_index != index {
            return (false, None);
        }
        let Some(&assist_state) = room.panic.get(index) else {
            return (false, ms_left(room.clock, now));
        };
        if expired(room.clock, now) {
            return (false, ms_left(room.clock, now));
        }
        let assists = assists_of(&room.settings);
        let (next_clock, next_state, granted) = match kind {
            PowerKind::Panic => use_panic(room.clock, assist_state, assists),
            PowerKind::Freeze => use_freeze(room.clock, assist_state, assists),
        };
        if !granted {
            return (false, ms_left(room.clock, now));
        }
        room.clock = next_clock;
        room.panic[index] = next_state;
        let bonus = match kind {
            PowerKind::Panic => assists.panic_ms,
            PowerKind::Freeze => assists.freeze_ms,
        };
        credit_seat(&room.settings, &mut room.seat_clocks, index, bonus);
        (true, ms_left(room.clock, now))
    }

    pub fn use_panic_button(&mut self, code: &str, seat: usize) -> (bool, Option<i64>) {
        self.spend_time_power(code, seat, PowerKind::Panic)
    }

    pub fn use_freeze_button(&mut self, code: &str, seat: usize) -> (bool, Option<i64>) {
        self.spend_time_power(code, seat, PowerKind::Freeze)
    }

    pub fn start_game(
        &mut self,
        code: &str,
        seat: usize,
    ) -> Result<Vec<RoomPlayerSummary>, ServerErrorCode> {
        let seed = self.gen_seed.as_mut().map(|gen| gen());
        let match_id = (self.gen_token)();
        let now = (self.now)();
        let room = self
            .rooms
            .get_mut(code)
            .ok_or(ServerErrorCode::RoomNotFound)?;
        if room.state.is_some() {
            return Err(ServerErrorCode::GameStarted);
        }
        if seat != room.host_seat {
            return Err(ServerErrorCode::NotHost);
        }
        let occupied: Vec<(usize, String, bool, bool)> = room
            .seats
            .iter()
            .filter_map(|s| {
                s.as_ref()
                    .map(|x| (x.seat, x.name.clone(), x.ready, x.connected))
            })
            .collect();
        if occupied.len() < MIN_PLAYERS || occupied.iter().any(|(_, _, r, c)| !*r || !*c) {
            return Err(ServerErrorCode::NotReady);
        }
        room.match_seats = occupied.iter().map(|(s, _, _, _)| *s).collect();
        let configs: Vec<PlayerConfig> = occupied
            .iter()
            .map(|(_, name, _, _)| PlayerConfig {
                name: name.clone(),
                is_ai: false,
                ai_type: None,
            })
            .collect();
        let dealt = match seed {
            Some(seed) => create_new_game(seed, &configs, DEFAULT_RULES),
            None => {
                let deck = shuffle_deck_with(&create_deck(DEFAULT_RULES), secure_index);
                deal_new_game(&deck, 0, &configs, DEFAULT_RULES)
            }
        }
        .map_err(|_| ServerErrorCode::InternalError)?;
        room.ledger = Some(create_match_ledger(dealt.clone()));
        room.state = Some(dealt);
        room.rev = 1;
        room.last_activity_at = now;
        room.match_id = Some(match_id);
        room.match_seq += 1;
        room.match_started_at = now;
        room.result_recorded = false;
        room.seat_clocks = if is_time_attack(&room.settings) {
            vec![room.settings.start_clock_ms; occupied.len()]
        } else {
            Vec::new()
        };
        let init_assist = assist_state_for(assists_of(&room.settings));
        room.panic = vec![init_assist; occupied.len()];
        for s in room.seats.iter_mut().flatten() {
            s.missed_turns = 0;
            s.ready = false;
        }
        let host_info = room
            .seats
            .get(seat)
            .and_then(Option::as_ref)
            .map(|s| (s.seat, s.name.clone()));
        Self::note(
            room,
            ActivityKind::MatchStarted,
            host_info.as_ref().map(|(idx, n)| (*idx, n.as_str())),
            None,
        );
        Self::start_turn_clock(room, now);
        let players = Self::summarize(room);
        Ok(players)
    }

    fn claim_turn_check(
        &self,
        code: &str,
        seat: usize,
        rev: u64,
    ) -> Result<usize, Vec<ReasonCode>> {
        let Some(room) = self.rooms.get(code) else {
            return Err(vec![ReasonCode::NotYourTurn]);
        };
        let Some(state) = room.state.as_ref() else {
            return Err(vec![ReasonCode::NotYourTurn]);
        };
        if state.phase != GamePhase::Playing {
            return Err(vec![ReasonCode::NotYourTurn]);
        }
        let Some(me) = Self::player_index(room, seat) else {
            return Err(vec![ReasonCode::NotYourTurn]);
        };
        if state.active_player_index != me {
            return Err(vec![ReasonCode::NotYourTurn]);
        }
        if rev != room.rev {
            return Err(vec![ReasonCode::StaleRevision]);
        }
        if expired(room.clock, (self.now)()) {
            return Err(vec![ReasonCode::NotYourTurn]);
        }
        Ok(me)
    }

    fn note_card_counts(room: &mut RoomInternal, before: Option<&GameState>, after: &GameState) {
        for (i, p) in after.players.iter().enumerate() {
            if p.hand.len() != 1 {
                continue;
            }
            let prev_len = before
                .and_then(|b| b.players.get(i))
                .map_or(1, |bp| bp.hand.len());
            if prev_len == 1 {
                continue;
            }
            let Some(&room_seat) = room.match_seats.get(i) else {
                continue;
            };
            let info = room
                .seats
                .get(room_seat)
                .and_then(Option::as_ref)
                .map(|s| (s.seat, s.name.clone()));
            if let Some((idx, name)) = info {
                Self::note(room, ActivityKind::LastCard, Some((idx, &name)), None);
            }
        }
    }

    fn commit_turn(
        &mut self,
        code: &str,
        seat: usize,
        next: GameState,
    ) -> Result<TurnOutcome, RulesError> {
        assert_conservation(&next)?;
        let now = (self.now)();
        let game_over = next.phase == GamePhase::Finished;
        {
            let room = self.rooms.get_mut(code).expect("claimed room exists");
            let before = room.state.clone();
            if let Some(b) = before.as_ref() {
                Self::charge_clock(room, b.active_player_index, now);
            }
            Self::note_card_counts(room, before.as_ref(), &next);
            room.state = Some(next);
            room.rev += 1;
            room.last_activity_at = now;
            if let Some(Some(s)) = room.seats.get_mut(seat) {
                s.missed_turns = 0;
            }
            Self::start_turn_clock(room, now);
            if game_over {
                Self::record_result(room, now);
            }
        }
        Ok(TurnOutcome::Accepted { game_over })
    }

    pub fn submit_turn(
        &mut self,
        code: &str,
        seat: usize,
        rev: u64,
        melds: &[SubmitTurnMeld],
    ) -> Result<TurnOutcome, RulesError> {
        let me = match self.claim_turn_check(code, seat, rev) {
            Ok(me) => me,
            Err(reasons) => return Ok(TurnOutcome::Rejected { reasons }),
        };
        let (next, cards_played, cards_moved) = {
            let room = self.rooms.get_mut(code).expect("claimed room");
            let state = room.state.as_ref().expect("claimed state");
            let pairs: Vec<(String, Vec<String>)> = melds
                .iter()
                .map(|m| (m.id.clone(), m.card_ids.clone()))
                .collect();
            let Some(draft) = draft_from_card_ids(state, me, &pairs) else {
                return Ok(TurnOutcome::Rejected {
                    reasons: vec![ReasonCode::UnknownCard],
                });
            };
            if let ConfirmResult::Err(reasons) = can_confirm_turn(state, &draft) {
                return Ok(TurnOutcome::Rejected { reasons });
            }
            let next = apply_confirmed_turn(state, &draft)?;
            let played = state.players[me].hand.len() - next.players[me].hand.len();
            let moved = count_moved_table_cards(&state.table, &draft.melds);
            (next, played, moved)
        };

        if next.phase == GamePhase::Finished {
            if let Some(room) = self.rooms.get_mut(code) {
                room.winning_move = Some(WinningMove {
                    seat,
                    cards_played,
                    cards_moved: (cards_moved > 0).then_some(cards_moved),
                });
            }
        }

        let res = self.commit_turn(code, seat, next);
        if let Some(room) = self.rooms.get_mut(code) {
            if res.is_ok() {
                record_confirmed_ledger_turn(room.ledger.as_mut(), me, melds, cards_played);
            }
        }
        res
    }

    pub fn draw_end_turn(
        &mut self,
        code: &str,
        seat: usize,
        rev: u64,
    ) -> Result<TurnOutcome, RulesError> {
        let me = match self.claim_turn_check(code, seat, rev) {
            Ok(me) => me,
            Err(reasons) => return Ok(TurnOutcome::Rejected { reasons }),
        };
        let next = {
            let room = self.rooms.get_mut(code).expect("claimed room");
            let state = room.state.as_ref().expect("claimed state");
            draw_and_end_turn(state)
        };
        let res = self.commit_turn(code, seat, next);
        if let Some(room) = self.rooms.get_mut(code) {
            if res.is_ok() {
                record_drawn_ledger_turn(room.ledger.as_mut(), me);
            }
        }
        res
    }

    pub fn advance_stalled_turns(&mut self, only: Option<&str>) -> Vec<StalledTurnResult> {
        let t = (self.now)();
        let codes = self.order.clone();
        let mut advanced = Vec::new();
        let mut to_delete: Vec<String> = Vec::new();

        for code in codes {
            if only.is_some_and(|o| o != code) {
                continue;
            }
            let Some(room) = self.rooms.get_mut(&code) else {
                continue;
            };
            let Some(state) = room.state.clone() else {
                continue;
            };
            if state.phase != GamePhase::Playing {
                continue;
            }
            let Some(&active_room_seat) = room.match_seats.get(state.active_player_index) else {
                continue;
            };
            let Some(Some(active_snapshot)) = room.seats.get(active_room_seat).cloned() else {
                continue;
            };
            if !room
                .seats
                .iter()
                .any(|s| s.as_ref().is_some_and(|x| x.connected))
            {
                continue;
            }

            let absent_too_long =
                active_snapshot.left || past_grace(&room.settings, &active_snapshot, t);
            let timed_out = expired(room.clock, t);
            if !absent_too_long && !timed_out {
                continue;
            }

            if timed_out && !absent_too_long && active_snapshot.connected {
                let assists = assists_of(&room.settings);
                let (breath_clock, entered) = enter_last_breath(room.clock, assists);
                if entered {
                    room.clock = breath_clock;
                    let lb_ms = room.settings.last_breath_ms;
                    credit_seat(
                        &room.settings,
                        &mut room.seat_clocks,
                        state.active_player_index,
                        lb_ms,
                    );
                    advanced.push(StalledTurnResult {
                        code,
                        game_over: false,
                        crashed: false,
                        error_type: None,
                        error_message: None,
                        closed: false,
                        timed_out: None,
                        breath: Some(active_snapshot.seat),
                    });
                    continue;
                }
                let index = state.active_player_index;
                if is_time_attack(&room.settings) {
                    if let Some(&assist_state) = room.panic.get(index) {
                        let cur_clock = room.seat_clocks.get(index).copied().unwrap_or(0);
                        let (next_clock_ms, next_state, borrowed_ms) =
                            borrow_time(cur_clock, assist_state, assists);
                        if borrowed_ms > 0 {
                            if let Some(slot) = room.seat_clocks.get_mut(index) {
                                *slot = next_clock_ms;
                            }
                            room.panic[index] = next_state;
                            room.clock.budget_ms += borrowed_ms;
                            advanced.push(StalledTurnResult {
                                code,
                                game_over: false,
                                crashed: false,
                                error_type: None,
                                error_message: None,
                                closed: false,
                                timed_out: None,
                                breath: Some(active_snapshot.seat),
                            });
                            continue;
                        }
                    }
                }
            }

            let next = timer_expire_turn(&state);
            if let Err(err) = assert_conservation(&next) {
                if let Some(ledger) = &room.ledger {
                    self.crashed_replays
                        .insert(code.clone(), build_scrubbed_crash_replay(ledger));
                }
                to_delete.push(code.clone());
                advanced.push(StalledTurnResult {
                    code,
                    game_over: false,
                    crashed: true,
                    error_type: Some("RulesError".into()),
                    error_message: Some(err.message),
                    closed: false,
                    timed_out: None,
                    breath: None,
                });
                continue;
            }

            record_drawn_ledger_turn(room.ledger.as_mut(), state.active_player_index);
            Self::note_card_counts(room, Some(&state), &next);
            let finished = next.phase == GamePhase::Finished;
            room.state = Some(next);
            room.rev += 1;
            room.last_activity_at = t;
            let mut active_missed = active_snapshot.missed_turns;
            if !active_snapshot.left {
                if let Some(Some(s)) = room.seats.get_mut(active_room_seat) {
                    s.missed_turns += 1;
                    active_missed = s.missed_turns;
                }
            }
            if timed_out && is_time_attack(&room.settings) {
                if let Some(slot) = room.seat_clocks.get_mut(state.active_player_index) {
                    *slot = 0;
                }
            }
            let missed_limit = room.settings.missed_turn_limit.max(0) as usize;
            Self::start_turn_clock(room, t);
            if finished {
                Self::record_result(room, t);
            }
            if active_snapshot.left {
                advanced.push(StalledTurnResult {
                    code,
                    game_over: finished,
                    crashed: false,
                    error_type: None,
                    error_message: None,
                    closed: false,
                    timed_out: None,
                    breath: None,
                });
                continue;
            }
            if !finished && active_missed >= missed_limit {
                to_delete.push(code.clone());
                advanced.push(StalledTurnResult {
                    code,
                    game_over: false,
                    crashed: false,
                    error_type: None,
                    error_message: None,
                    closed: true,
                    timed_out: Some(active_snapshot.seat),
                    breath: None,
                });
                continue;
            }
            advanced.push(StalledTurnResult {
                code,
                game_over: finished,
                crashed: false,
                error_type: None,
                error_message: None,
                closed: false,
                timed_out: Some(active_snapshot.seat),
                breath: None,
            });
        }

        for code in to_delete {
            self.remove_room_entry(&code);
        }
        advanced
    }

    pub fn get_winning_move(&self, code: &str) -> Option<WinningMove> {
        self.rooms.get(code).and_then(|r| r.winning_move.clone())
    }

    pub fn get_match_stats(&self, code: &str) -> Vec<SeatMatchStats> {
        let Some(room) = self.rooms.get(code) else {
            return Vec::new();
        };
        ledger_stats_by_seat(room.ledger.as_ref(), &room.match_seats)
    }

    pub fn take_crash_replay(&mut self, code: &str) -> Option<Replay> {
        self.crashed_replays.remove(code)
    }

    pub fn crash_room(&mut self, code: &str) -> Option<Replay> {
        let room = self.remove_room_entry(code)?;
        room.ledger
            .as_ref()
            .map(build_scrubbed_crash_replay)
    }

    pub fn recycle_for_rematch(&mut self, code: &str) -> bool {
        let now = (self.now)();
        let Some(room) = self.rooms.get_mut(code) else {
            return false;
        };
        Self::record_result(room, now);
        room.state = None;
        room.rev = 0;
        room.match_id = None;
        room.match_seats.clear();
        room.winning_move = None;
        room.ledger = None;
        room.clock = IDLE_CLOCK;
        room.seat_clocks.clear();
        room.panic.clear();
        room.last_activity_at = now;
        for slot in &mut room.seats {
            let Some(s) = slot else { continue };
            if s.left {
                *slot = None;
            } else {
                s.ready = false;
                s.missed_turns = 0;
            }
        }
        true
    }

    pub fn claim_reaction(
        &mut self,
        code: &str,
        seat: usize,
        reaction: Option<ReactionId>,
    ) -> bool {
        let t = (self.now)();
        let Some(room) = self.rooms.get_mut(code) else {
            return false;
        };
        let Some(Some(s)) = room.seats.get_mut(seat) else {
            return false;
        };
        if t - s.last_reaction_at < REACTION_COOLDOWN_MS {
            return false;
        }
        s.last_reaction_at = t;
        let s_name = s.name.clone();
        if let Some(rxn) = reaction {
            Self::note(
                room,
                ActivityKind::Reaction,
                Some((seat, &s_name)),
                Some(rxn),
            );
        }
        true
    }

    pub fn disconnect(&mut self, code: &str, seat: usize) {
        let now = (self.now)();
        let Some(room) = self.rooms.get_mut(code) else {
            return;
        };
        if let Some(Some(s)) = room.seats.get_mut(seat) {
            s.connected = false;
            s.disconnected_at = Some(now);
        }
    }

    pub fn reconnect(&mut self, token: &str) -> Result<ReconnectedSeat, ServerErrorCode> {
        let now = (self.now)();
        let found_code = self
            .order
            .iter()
            .find(|c| {
                self.rooms.get(*c).is_some_and(|r| {
                    r.seats
                        .iter()
                        .any(|s| s.as_ref().is_some_and(|x| x.token == token && !x.left))
                })
            })
            .cloned();
        let Some(code) = found_code else {
            return Err(ServerErrorCode::InvalidToken);
        };
        let seat_num = {
            let room = self.rooms.get_mut(&code).expect("found room");
            let s = room
                .seats
                .iter_mut()
                .flatten()
                .find(|x| x.token == token && !x.left)
                .expect("found seat");
            s.connected = true;
            s.disconnected_at = None;
            let num = s.seat;
            room.last_activity_at = now;
            num
        };
        let room = self.rooms.get(&code).expect("found room");
        let view = room.state.as_ref().map(|_| self.view_for(room, seat_num));
        let players = Self::summarize(room);
        Ok(ReconnectedSeat {
            code,
            seat: seat_num,
            view,
            players,
        })
    }

    pub fn get_view(&self, code: &str, seat: usize) -> Option<GameView> {
        let room = self.rooms.get(code)?;
        room.state.as_ref()?;
        Some(self.view_for(room, seat))
    }

    fn view_for(&self, room: &RoomInternal, seat: usize) -> GameView {
        let state = room.state.as_ref().expect("state exists");
        let viewer_index = Self::player_index(room, seat).map_or(-1, |idx| idx as i32);
        let missed_turns: Vec<usize> = room
            .match_seats
            .iter()
            .map(|&s| {
                room.seats
                    .get(s)
                    .and_then(Option::as_ref)
                    .map_or(0, |x| x.missed_turns)
            })
            .collect();
        let panic_left: Vec<i64> = room.panic.iter().map(|p| p.panic_left).collect();
        let freeze_left: Vec<i64> = room.panic.iter().map(|p| p.freeze_left).collect();
        let debt_ms: Vec<i64> = room.panic.iter().map(|p| p.debt_ms).collect();
        build_view(
            state,
            viewer_index,
            room.rev,
            room.settings,
            self.room_ms_left(room),
            &missed_turns,
            room.clock.bonus_claimed,
            room.match_id.as_deref().unwrap_or(""),
            &room.match_seats,
            &room.seat_clocks,
            &panic_left,
            &freeze_left,
            &debt_ms,
        )
    }

    pub fn get_players(&self, code: &str) -> Option<Vec<RoomPlayerSummary>> {
        self.rooms.get(code).map(Self::summarize)
    }

    pub fn get_room_info(&self, code: &str) -> Option<RoomInfo> {
        let room = self.rooms.get(code)?;
        Some(RoomInfo {
            players: Self::summarize(room),
            settings: room.settings,
            locked: room.state.is_some(),
            party: self.get_party(code),
            visibility: room.visibility,
        })
    }

    pub fn delete_room(&mut self, code: &str) {
        self.remove_room_entry(code);
    }

    pub fn get_room(&self, code: &str) -> Option<(u64, Option<GameState>)> {
        let room = self.rooms.get(code)?;
        Some((room.rev, room.state.clone()))
    }

    pub fn set_state_for_test(&mut self, code: &str, state: GameState) {
        let Some(room) = self.rooms.get_mut(code) else {
            return;
        };
        if room.ledger.is_none() {
            room.ledger = Some(create_match_ledger(state.clone()));
        }
        room.state = Some(state);
    }

    pub fn sweep(&mut self) -> Vec<String> {
        let t = (self.now)();
        let codes = self.order.clone();
        let mut removed = Vec::new();
        for code in codes {
            let Some(room) = self.rooms.get(&code) else {
                continue;
            };
            let all_gone = room
                .seats
                .iter()
                .all(|s| s.as_ref().is_none_or(|x| past_grace(&room.settings, x, t)));
            let any_connected = room
                .seats
                .iter()
                .any(|s| s.as_ref().is_some_and(|x| x.connected));
            let idle_backstop = !any_connected && t - room.last_activity_at > self.idle_timeout_ms;
            if all_gone || idle_backstop {
                self.remove_room_entry(&code);
                removed.push(code);
            }
        }
        removed
    }

    pub fn vacate_absent_seats(&mut self) -> Vec<String> {
        let t = (self.now)();
        let codes = self.order.clone();
        let mut changed = Vec::new();
        for code in codes {
            let gone_seats: Vec<usize> = {
                let Some(room) = self.rooms.get(&code) else {
                    continue;
                };
                if room.state.is_some()
                    || !room
                        .seats
                        .iter()
                        .any(|s| s.as_ref().is_some_and(|x| x.connected))
                {
                    continue;
                }
                room.seats
                    .iter()
                    .filter_map(|s| s.as_ref())
                    .filter(|s| past_grace(&room.settings, s, t))
                    .map(|s| s.seat)
                    .collect()
            };
            if !gone_seats.is_empty() {
                for s in gone_seats {
                    self.leave_room(&code, s);
                }
                changed.push(code);
            }
        }
        changed
    }

    fn summarize(room: &RoomInternal) -> Vec<RoomPlayerSummary> {
        room.seats
            .iter()
            .enumerate()
            .filter_map(|(i, s)| {
                let s = s.as_ref()?;
                (!s.left).then(|| RoomPlayerSummary {
                    seat: i,
                    name: s.name.clone(),
                    ready: s.ready,
                    connected: s.connected,
                    wins: s.wins,
                })
            })
            .collect()
    }
}

fn assert_conservation(state: &GameState) -> Result<(), RulesError> {
    if cards_conserved(state) {
        Ok(())
    } else {
        Err(RulesError::new(
            "server invariant violated: card conservation",
            RulesErrorCode::CorruptState,
        ))
    }
}
