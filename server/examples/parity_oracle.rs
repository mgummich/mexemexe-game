//! JSON stdin/stdout differential parity oracle used by `tests/rules-rust-parity.test.ts`
//! to verify that Rust domain modules match TypeScript byte-for-byte.

use std::io::{self, BufRead, Write};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use mexe_server::domain::hash::fnv1a;
use mexe_server::domain::protocol::{
    build_view, normalize_room_settings, parse_client_message, RoomSettings, SubmitTurnMeld,
};
use mexe_server::domain::rng::SeededRng;
use mexe_server::domain::rules::{
    analyze_meld, apply_confirmed_turn, can_confirm_turn, cards_conserved, create_new_game,
    draft_from_card_ids, draw_and_end_turn, serialize_game_state, sort_meld_cards, Card,
    ConfirmResult, DraftState, GameState, MeldAnalysis, PlayerConfig, RulesConfig,
};
use mexe_server::domain::timing::{
    assist_state_for, borrow_time, enter_last_breath, expired, grant_bonus, ms_left, spend_clock,
    start_turn, use_freeze, use_panic, AssistState, Assists, TurnClock,
};
use mexe_server::room::display_name::display_name;

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Request {
    Fnv1a {
        text: String,
    },
    Rng {
        seed: i64,
        count: usize,
        max_exclusive: usize,
    },
    DisplayName {
        name: String,
        seat: usize,
    },
    NewGame {
        seed: i64,
        players: Vec<PlayerConfig>,
        config: RulesConfig,
    },
    AnalyzeMeld {
        cards: Vec<Card>,
    },
    CanConfirm {
        state: GameState,
        draft: DraftState,
    },
    SubmitTurn {
        state: GameState,
        actor_index: usize,
        melds: Vec<SubmitTurnMeld>,
    },
    DrawTurn {
        state: GameState,
    },
    BuildView {
        state: GameState,
        seat: i32,
        rev: u64,
        settings: RoomSettings,
        turn_ms_left: Option<i64>,
    },
    NormalizeSettings {
        raw: Option<Value>,
    },
    ParseClient {
        raw: String,
    },
    TimingCheck {
        now: i64,
        budget_ms: i64,
        at: i64,
        bonus_ms: i64,
        clock_ms: i64,
        used_ms: i64,
        increment_ms: i64,
        debt_ms: i64,
        panic_ms: i64,
        panic_uses: i64,
        last_breath_ms: i64,
        freeze_ms: i64,
        freeze_uses: i64,
        max_debt_ms: i64,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ClockJson {
    started_at: Option<i64>,
    budget_ms: i64,
    bonus_claimed: bool,
    last_breath_used: bool,
}

impl From<TurnClock> for ClockJson {
    fn from(c: TurnClock) -> Self {
        Self {
            started_at: c.started_at,
            budget_ms: c.budget_ms,
            bonus_claimed: c.bonus_claimed,
            last_breath_used: c.last_breath_used,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AssistStateJson {
    panic_left: i64,
    freeze_left: i64,
    debt_ms: i64,
}

impl From<AssistState> for AssistStateJson {
    fn from(s: AssistState) -> Self {
        Self {
            panic_left: s.panic_left,
            freeze_left: s.freeze_left,
            debt_ms: s.debt_ms,
        }
    }
}

fn handle(req: Request) -> Value {
    match req {
        Request::Fnv1a { text } => json!({ "hash": fnv1a(&text) }),
        Request::Rng {
            seed,
            count,
            max_exclusive,
        } => {
            let mut rng = SeededRng::new(seed);
            let floats: Vec<f64> = (0..count).map(|_| rng.next_f64()).collect();
            let mut rng2 = SeededRng::new(seed);
            let ints: Vec<usize> = (0..count).map(|_| rng2.int(max_exclusive)).collect();
            json!({ "floats": floats, "ints": ints })
        }
        Request::DisplayName { name, seat } => json!({ "name": display_name(&name, seat) }),
        Request::NewGame {
            seed,
            players,
            config,
        } => match create_new_game(seed, &players, config) {
            Ok(state) => json!({
                "ok": true,
                "serialized": serialize_game_state(&state),
                "replayHash": fnv1a(&serialize_game_state(&state)),
                "conserved": cards_conserved(&state),
            }),
            Err(e) => json!({ "ok": false, "error": e.message }),
        },
        Request::AnalyzeMeld { cards } => {
            let analysis = match analyze_meld(&cards) {
                MeldAnalysis::Valid { kind, assignments } => {
                    json!({ "valid": true, "kind": kind, "assignments": assignments })
                }
                MeldAnalysis::Invalid { reason } => {
                    json!({ "valid": false, "reason": reason })
                }
            };
            let sorted = sort_meld_cards(&cards);
            json!({ "analysis": analysis, "sortedIds": sorted.into_iter().map(|c| c.id).collect::<Vec<_>>() })
        }
        Request::CanConfirm { state, draft } => match can_confirm_turn(&state, &draft) {
            ConfirmResult::Ok => json!({ "ok": true }),
            ConfirmResult::Err(reasons) => json!({ "ok": false, "reasons": reasons }),
        },
        Request::SubmitTurn {
            state,
            actor_index,
            melds,
        } => {
            let pairs: Vec<(String, Vec<String>)> =
                melds.into_iter().map(|m| (m.id, m.card_ids)).collect();
            let Some(draft) = draft_from_card_ids(&state, actor_index, &pairs) else {
                return json!({ "ok": false, "reasons": ["reason.unknownCard"] });
            };
            match can_confirm_turn(&state, &draft) {
                ConfirmResult::Err(reasons) => json!({ "ok": false, "reasons": reasons }),
                ConfirmResult::Ok => {
                    let next = apply_confirmed_turn(&state, &draft).expect("checked confirm");
                    json!({
                        "ok": true,
                        "serialized": serialize_game_state(&next),
                        "replayHash": fnv1a(&serialize_game_state(&next)),
                        "conserved": cards_conserved(&next),
                    })
                }
            }
        }
        Request::DrawTurn { state } => {
            let next = draw_and_end_turn(&state);
            json!({
                "serialized": serialize_game_state(&next),
                "replayHash": fnv1a(&serialize_game_state(&next)),
                "conserved": cards_conserved(&next),
            })
        }
        Request::BuildView {
            state,
            seat,
            rev,
            settings,
            turn_ms_left,
        } => {
            let view = build_view(
                &state,
                seat,
                rev,
                settings,
                turn_ms_left,
                &[],
                false,
                "m1",
                &[],
                &[],
                &[],
                &[],
                &[],
            );
            json!({ "view": view })
        }
        Request::NormalizeSettings { raw } => {
            json!({ "settings": normalize_room_settings(raw.as_ref()) })
        }
        Request::ParseClient { raw } => match parse_client_message(&raw) {
            Ok(_) => json!({ "ok": true }),
            Err(e) => json!({
                "ok": false,
                "error": e.error,
                "code": e.code,
            }),
        },
        Request::TimingCheck {
            now,
            budget_ms,
            at,
            bonus_ms,
            clock_ms,
            used_ms,
            increment_ms,
            debt_ms,
            panic_ms,
            panic_uses,
            last_breath_ms,
            freeze_ms,
            freeze_uses,
            max_debt_ms,
        } => {
            let clock = start_turn(now, budget_ms);
            let left = ms_left(clock, at);
            let is_exp = expired(clock, at);
            let (bonus_clock, bonus_granted) = grant_bonus(clock, bonus_ms);
            let assists = Assists {
                panic_ms,
                panic_uses,
                last_breath_ms,
                freeze_ms,
                freeze_uses,
                max_debt_ms,
            };
            let init_assist = assist_state_for(assists);
            let (p_clock, p_state, p_ok) = use_panic(clock, init_assist, assists);
            let (f_clock, f_state, f_ok) = use_freeze(clock, init_assist, assists);
            let (b_clock_ms, b_state, borrowed_ms) = borrow_time(clock_ms, init_assist, assists);
            let (lb_clock, lb_entered) = enter_last_breath(clock, assists);
            let (spent_clock, spent_debt) = spend_clock(clock_ms, used_ms, increment_ms, debt_ms);
            json!({
                "clock": ClockJson::from(clock),
                "msLeft": left,
                "expired": is_exp,
                "bonusClock": ClockJson::from(bonus_clock),
                "bonusGranted": bonus_granted,
                "initAssist": AssistStateJson::from(init_assist),
                "panic": { "clock": ClockJson::from(p_clock), "state": AssistStateJson::from(p_state), "granted": p_ok },
                "freeze": { "clock": ClockJson::from(f_clock), "state": AssistStateJson::from(f_state), "granted": f_ok },
                "borrow": { "clockMs": b_clock_ms, "state": AssistStateJson::from(b_state), "borrowedMs": borrowed_ms },
                "lastBreath": { "clock": ClockJson::from(lb_clock), "entered": lb_entered },
                "spend": { "clockMs": spent_clock, "debtMs": spent_debt },
            })
        }
    }
}

fn main() {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = io::BufWriter::new(stdout.lock());
    for line in stdin.lock().lines() {
        let line = line.expect("stdin read");
        if line.trim().is_empty() {
            continue;
        }
        let req: Request = serde_json::from_str(&line).expect("valid oracle request");
        let resp = handle(req);
        serde_json::to_writer(&mut out, &resp).expect("serialize response");
        out.write_all(b"\n").expect("newline");
        out.flush().expect("flush");
    }
}
