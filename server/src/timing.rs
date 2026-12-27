//! Timing domain and Speed Mode rules matching `src/game-state/timing.ts` and `server/speed-rules.ts`.

use crate::protocol::{is_time_attack, RoomSettings};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TurnClock {
    pub started_at: Option<i64>,
    pub budget_ms: i64,
    pub bonus_claimed: bool,
    pub last_breath_used: bool,
}

pub const IDLE_CLOCK: TurnClock = TurnClock {
    started_at: None,
    budget_ms: 0,
    bonus_claimed: false,
    last_breath_used: false,
};

pub fn start_turn(now: i64, budget_ms: i64) -> TurnClock {
    if budget_ms <= 0 {
        return IDLE_CLOCK;
    }
    TurnClock {
        started_at: Some(now),
        budget_ms,
        bonus_claimed: false,
        last_breath_used: false,
    }
}

pub fn ms_left(clock: TurnClock, now: i64) -> Option<i64> {
    let started_at = clock.started_at?;
    Some((started_at + clock.budget_ms - now).max(0))
}

pub fn expired(clock: TurnClock, now: i64) -> bool {
    clock
        .started_at
        .is_some_and(|started| now - started >= clock.budget_ms)
}

pub fn grant_bonus(clock: TurnClock, bonus_ms: i64) -> (TurnClock, bool) {
    if clock.started_at.is_none() || clock.bonus_claimed || bonus_ms <= 0 {
        return (clock, false);
    }
    (
        TurnClock {
            budget_ms: clock.budget_ms + bonus_ms,
            bonus_claimed: true,
            ..clock
        },
        true,
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Assists {
    pub panic_ms: i64,
    pub panic_uses: i64,
    pub last_breath_ms: i64,
    pub freeze_ms: i64,
    pub freeze_uses: i64,
    pub max_debt_ms: i64,
}

pub const NO_ASSISTS: Assists = Assists {
    panic_ms: 0,
    panic_uses: 0,
    last_breath_ms: 0,
    freeze_ms: 0,
    freeze_uses: 0,
    max_debt_ms: 0,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AssistState {
    pub panic_left: i64,
    pub freeze_left: i64,
    pub debt_ms: i64,
}

pub fn assist_state_for(assists: Assists) -> AssistState {
    AssistState {
        panic_left: if assists.panic_ms > 0 { assists.panic_uses } else { 0 },
        freeze_left: if assists.freeze_ms > 0 { assists.freeze_uses } else { 0 },
        debt_ms: 0,
    }
}

pub fn use_panic(clock: TurnClock, state: AssistState, assists: Assists) -> (TurnClock, AssistState, bool) {
    if clock.started_at.is_none() || assists.panic_ms <= 0 || state.panic_left <= 0 {
        return (clock, state, false);
    }
    (
        TurnClock {
            budget_ms: clock.budget_ms + assists.panic_ms,
            ..clock
        },
        AssistState {
            panic_left: state.panic_left - 1,
            ..state
        },
        true,
    )
}

pub fn use_freeze(clock: TurnClock, state: AssistState, assists: Assists) -> (TurnClock, AssistState, bool) {
    if clock.started_at.is_none() || assists.freeze_ms <= 0 || state.freeze_left <= 0 {
        return (clock, state, false);
    }
    (
        TurnClock {
            budget_ms: clock.budget_ms + assists.freeze_ms,
            ..clock
        },
        AssistState {
            freeze_left: state.freeze_left - 1,
            ..state
        },
        true,
    )
}

pub fn borrow_time(clock_ms: i64, state: AssistState, assists: Assists) -> (i64, AssistState, i64) {
    let room = (assists.max_debt_ms - state.debt_ms).max(0);
    if room <= 0 {
        return (clock_ms, state, 0);
    }
    (
        clock_ms + room,
        AssistState {
            debt_ms: state.debt_ms + room,
            ..state
        },
        room,
    )
}

pub fn enter_last_breath(clock: TurnClock, assists: Assists) -> (TurnClock, bool) {
    if clock.started_at.is_none() || assists.last_breath_ms <= 0 || clock.last_breath_used {
        return (clock, false);
    }
    (
        TurnClock {
            budget_ms: clock.budget_ms + assists.last_breath_ms,
            last_breath_used: true,
            ..clock
        },
        true,
    )
}

pub fn spend_clock(clock_ms: i64, used_ms: i64, increment_ms: i64, debt_ms: i64) -> (i64, i64) {
    let left = (clock_ms - used_ms.max(0)).max(0);
    if left == 0 {
        return (0, debt_ms);
    }
    let earned = increment_ms.max(0);
    let repaid = debt_ms.min(earned);
    (left + (earned - repaid), debt_ms - repaid)
}

// ---------------------------------------------------------------------------
// Speed Mode room helpers (`server/speed-rules.ts`)
// ---------------------------------------------------------------------------

pub fn assists_of(settings: &RoomSettings) -> Assists {
    Assists {
        panic_ms: settings.panic_ms,
        panic_uses: settings.panic_uses,
        last_breath_ms: settings.last_breath_ms,
        freeze_ms: settings.freeze_ms,
        freeze_uses: settings.freeze_uses,
        max_debt_ms: settings.max_debt_ms,
    }
}

pub fn start_seat_turn(
    settings: &RoomSettings,
    seat_clocks: &[i64],
    active_index: usize,
    now: i64,
) -> TurnClock {
    if !is_time_attack(settings) {
        return start_turn(now, settings.turn_ms);
    }
    let budget_ms = seat_clocks.get(active_index).copied().unwrap_or(0);
    if budget_ms > 0 {
        start_turn(now, budget_ms)
    } else {
        TurnClock {
            started_at: Some(now),
            ..IDLE_CLOCK
        }
    }
}

pub fn charge_seat(
    settings: &RoomSettings,
    seat_clocks: &mut [i64],
    index: usize,
    used_ms: i64,
    debt_ms: i64,
) -> i64 {
    if !is_time_attack(settings) {
        return debt_ms;
    }
    let cur = seat_clocks.get(index).copied().unwrap_or(0);
    let (clock_ms, next_debt) = spend_clock(cur, used_ms, settings.increment_ms, debt_ms);
    if let Some(slot) = seat_clocks.get_mut(index) {
        *slot = clock_ms;
    }
    next_debt
}

pub fn credit_seat(settings: &RoomSettings, seat_clocks: &mut [i64], index: usize, ms: i64) {
    if !is_time_attack(settings) {
        return;
    }
    if let Some(slot) = seat_clocks.get_mut(index) {
        *slot += ms;
    }
}
