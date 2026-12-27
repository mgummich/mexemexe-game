//! Per-match round stats, bounded room feed/history, and privacy-scrubbed crash replay capture,
//! matching `server/match-ledger.ts`.

use std::collections::HashMap;

use crate::protocol::{
    ActivityEvent, ActivityKind, MatchSummary, ReactionId, SeatMatchStats, SubmitTurnMeld,
    MAX_ACTIVITY, MAX_MATCH_HISTORY,
};
use crate::replay::{replay_hash, Replay, ReplayAction, ReplayStart, REPLAY_VERSION};
use crate::rules::{create_new_game, GameState, Meld, PlayerConfig};

#[derive(Debug, Clone, Default)]
pub struct PlayerTally {
    pub turns_played: usize,
    pub cards_played: usize,
    pub draws: usize,
}

#[derive(Debug, Clone)]
pub struct MatchLedger {
    pub initial: GameState,
    pub actions: Vec<ReplayAction>,
    pub tallies: Vec<PlayerTally>,
}

pub fn create_match_ledger(initial: GameState) -> MatchLedger {
    let tallies = vec![PlayerTally::default(); initial.players.len()];
    MatchLedger {
        initial,
        actions: Vec::new(),
        tallies,
    }
}

pub fn count_moved_table_cards(before_table: &[Meld], final_melds: &[Meld]) -> usize {
    let mut prev_meld_of: HashMap<&str, &str> = HashMap::new();
    for meld in before_table {
        for card in &meld.cards {
            prev_meld_of.insert(card.id.as_str(), meld.id.as_str());
        }
    }
    let mut moved = 0usize;
    for meld in final_melds {
        for card in &meld.cards {
            if let Some(&prev) = prev_meld_of.get(card.id.as_str()) {
                if prev != meld.id {
                    moved += 1;
                }
            }
        }
    }
    moved
}

pub fn record_confirmed_ledger_turn(
    ledger: Option<&mut MatchLedger>,
    actor_index: usize,
    melds: &[SubmitTurnMeld],
    cards_played: usize,
) {
    let Some(ledger) = ledger else { return };
    ledger.actions.push(ReplayAction::ConfirmTurn {
        actor_index,
        melds: melds.to_vec(),
    });
    if let Some(t) = ledger.tallies.get_mut(actor_index) {
        t.turns_played += 1;
        t.cards_played += cards_played;
    }
}

pub fn record_drawn_ledger_turn(ledger: Option<&mut MatchLedger>, actor_index: usize) {
    let Some(ledger) = ledger else { return };
    ledger.actions.push(ReplayAction::DrawAndEndTurn { actor_index });
    if let Some(t) = ledger.tallies.get_mut(actor_index) {
        t.turns_played += 1;
        t.draws += 1;
    }
}

pub fn ledger_stats_by_seat(
    ledger: Option<&MatchLedger>,
    match_seats: &[usize],
) -> Vec<SeatMatchStats> {
    let Some(ledger) = ledger else {
        return Vec::new();
    };
    match_seats
        .iter()
        .enumerate()
        .map(|(i, &seat)| {
            let t = ledger.tallies.get(i);
            SeatMatchStats {
                seat,
                turns_played: t.map_or(0, |x| x.turns_played),
                cards_played: t.map_or(0, |x| x.cards_played),
                draws: t.map_or(0, |x| x.draws),
            }
        })
        .collect()
}

pub fn append_activity(
    activity: &mut Vec<ActivityEvent>,
    seq: usize,
    kind: ActivityKind,
    seat: Option<(usize, &str)>,
    reaction: Option<ReactionId>,
) {
    activity.push(ActivityEvent {
        seq,
        kind,
        seat: seat.map(|(s, _)| s),
        name: seat.map(|(_, n)| n.to_owned()),
        reaction,
    });
    if activity.len() > MAX_ACTIVITY {
        let excess = activity.len() - MAX_ACTIVITY;
        activity.drain(0..excess);
    }
}

pub fn append_match_history(history: &mut Vec<MatchSummary>, entry: MatchSummary) {
    history.push(entry);
    if history.len() > MAX_MATCH_HISTORY {
        let excess = history.len() - MAX_MATCH_HISTORY;
        history.drain(0..excess);
    }
}

pub fn build_scrubbed_crash_replay(ledger: &MatchLedger) -> Replay {
    let initial = &ledger.initial;
    let orig_players: Vec<PlayerConfig> = initial
        .players
        .iter()
        .map(|p| PlayerConfig {
            name: p.name.clone(),
            is_ai: p.is_ai,
            ai_type: p.ai_type,
        })
        .collect();
    let scrubbed_players: Vec<PlayerConfig> = initial
        .players
        .iter()
        .enumerate()
        .map(|(i, p)| PlayerConfig {
            name: format!("p{i}"),
            is_ai: p.is_ai,
            ai_type: p.ai_type,
        })
        .collect();

    let start = match create_new_game(initial.seed, &orig_players, initial.config) {
        Ok(dealt) if replay_hash(&dealt) == replay_hash(initial) => ReplayStart::New {
            seed: initial.seed,
            players: scrubbed_players,
            config: initial.config,
        },
        _ => {
            let mut scrubbed_state = initial.clone();
            for (i, p) in scrubbed_state.players.iter_mut().enumerate() {
                p.name = format!("p{i}");
            }
            ReplayStart::Snapshot {
                state: scrubbed_state,
            }
        }
    };

    Replay {
        version: REPLAY_VERSION,
        start,
        actions: ledger.actions.clone(),
        final_hash: None,
    }
}
