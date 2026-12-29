//! Per-match round stats and the bounded room feed/history.

use std::collections::HashMap;

use crate::domain::protocol::{
    ActivityEvent, ActivityKind, MatchSummary, ReactionId, SeatMatchStats, MAX_ACTIVITY,
    MAX_MATCH_HISTORY,
};
use crate::domain::rules::Meld;

#[derive(Debug, Clone, Default)]
pub struct PlayerTally {
    pub turns_played: usize,
    pub cards_played: usize,
    pub draws: usize,
}

#[derive(Debug, Clone)]
pub struct MatchLedger {
    pub tallies: Vec<PlayerTally>,
}

pub fn create_match_ledger(player_count: usize) -> MatchLedger {
    MatchLedger {
        tallies: vec![PlayerTally::default(); player_count],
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
    cards_played: usize,
) {
    let Some(ledger) = ledger else { return };
    if let Some(t) = ledger.tallies.get_mut(actor_index) {
        t.turns_played += 1;
        t.cards_played += cards_played;
    }
}

pub fn record_drawn_ledger_turn(ledger: Option<&mut MatchLedger>, actor_index: usize) {
    let Some(ledger) = ledger else { return };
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
