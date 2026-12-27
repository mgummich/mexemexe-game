//! Pure deterministic gameplay rules, matching `src/rules/types.ts` and `src/rules/rules.ts`.

use std::collections::{HashMap, HashSet};
use std::fmt;

use serde::{Deserialize, Serialize};

use crate::rng::SeededRng;

pub const GAME_STATE_VERSION: u32 = 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Suit {
    Hearts,
    Diamonds,
    Clubs,
    Spades,
}

pub const SUITS: [Suit; 4] = [Suit::Hearts, Suit::Diamonds, Suit::Clubs, Suit::Spades];

impl Suit {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Hearts => "hearts",
            Self::Diamonds => "diamonds",
            Self::Clubs => "clubs",
            Self::Spades => "spades",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Card {
    pub id: String,
    pub deck_id: usize,
    pub suit: Option<Suit>,
    pub rank: Option<u8>,
    pub is_joker: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Meld {
    pub id: String,
    pub cards: Vec<Card>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AiType {
    Simple,
    Rearranger,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerState {
    pub id: String,
    pub name: String,
    pub is_ai: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ai_type: Option<AiType>,
    pub hand: Vec<Card>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerConfig {
    pub name: String,
    pub is_ai: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ai_type: Option<AiType>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RulesConfig {
    pub deck_count: usize,
    pub jokers_per_deck: usize,
    pub hand_size: usize,
}

pub const DEFAULT_RULES: RulesConfig = RulesConfig {
    deck_count: 2,
    jokers_per_deck: 2,
    hand_size: 7,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GamePhase {
    Playing,
    Finished,
}

impl GamePhase {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Playing => "playing",
            Self::Finished => "finished",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GameState {
    pub seed: i64,
    pub players: Vec<PlayerState>,
    pub active_player_index: usize,
    pub table: Vec<Meld>,
    pub draw_pile: Vec<Card>,
    pub turn: usize,
    pub winner_id: Option<String>,
    pub phase: GamePhase,
    pub config: RulesConfig,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftState {
    pub melds: Vec<Meld>,
    pub hand_cards_played: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ReasonCode {
    #[serde(rename = "reason.meldTooSmall")]
    MeldTooSmall,
    #[serde(rename = "reason.notAMeld")]
    NotAMeld,
    #[serde(rename = "reason.runSuitMismatch")]
    RunSuitMismatch,
    #[serde(rename = "reason.runGap")]
    RunGap,
    #[serde(rename = "reason.noHandCard")]
    NoHandCard,
    #[serde(rename = "reason.cardMissing")]
    CardMissing,
    #[serde(rename = "reason.duplicateCard")]
    DuplicateCard,
    #[serde(rename = "reason.foreignCard")]
    ForeignCard,
    #[serde(rename = "reason.groupTooLarge")]
    GroupTooLarge,
    #[serde(rename = "reason.groupDuplicateSuit")]
    GroupDuplicateSuit,
    #[serde(rename = "reason.groupAllJokers")]
    GroupAllJokers,
    #[serde(rename = "reason.jokerUnassignable")]
    JokerUnassignable,
    #[serde(rename = "reason.tooManyJokers")]
    TooManyJokers,
    #[serde(rename = "reason.runWrap")]
    RunWrap,
    #[serde(rename = "reason.notYourTurn")]
    NotYourTurn,
    #[serde(rename = "reason.staleRevision")]
    StaleRevision,
    #[serde(rename = "reason.alreadySubmitted")]
    AlreadySubmitted,
    #[serde(rename = "reason.unknownCard")]
    UnknownCard,
}

impl ReasonCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::MeldTooSmall => "reason.meldTooSmall",
            Self::NotAMeld => "reason.notAMeld",
            Self::RunSuitMismatch => "reason.runSuitMismatch",
            Self::RunGap => "reason.runGap",
            Self::NoHandCard => "reason.noHandCard",
            Self::CardMissing => "reason.cardMissing",
            Self::DuplicateCard => "reason.duplicateCard",
            Self::ForeignCard => "reason.foreignCard",
            Self::GroupTooLarge => "reason.groupTooLarge",
            Self::GroupDuplicateSuit => "reason.groupDuplicateSuit",
            Self::GroupAllJokers => "reason.groupAllJokers",
            Self::JokerUnassignable => "reason.jokerUnassignable",
            Self::TooManyJokers => "reason.tooManyJokers",
            Self::RunWrap => "reason.runWrap",
            Self::NotYourTurn => "reason.notYourTurn",
            Self::StaleRevision => "reason.staleRevision",
            Self::AlreadySubmitted => "reason.alreadySubmitted",
            Self::UnknownCard => "reason.unknownCard",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeldReason {
    pub meld_id: String,
    pub reason: ReasonCode,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConfirmResult {
    Ok,
    Err(Vec<ReasonCode>),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MeldKind {
    Run,
    Group,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JokerAssignment {
    pub card_id: String,
    pub suit: Option<Suit>,
    pub rank: u8,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MeldAnalysis {
    Valid {
        kind: MeldKind,
        assignments: Vec<JokerAssignment>,
    },
    Invalid {
        reason: ReasonCode,
    },
}

impl MeldAnalysis {
    pub const fn is_valid(&self) -> bool {
        matches!(self, Self::Valid { .. })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RulesErrorCode {
    CorruptSave,
    UnsupportedSaveVersion,
    CorruptReplay,
    UnsupportedReplayVersion,
    ReplayDiverged,
    BadPlayerCount,
    DeckTooSmall,
    IllegalConfirm,
    CorruptState,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RulesError {
    pub message: String,
    pub code: RulesErrorCode,
}

impl RulesError {
    pub fn new(message: impl Into<String>, code: RulesErrorCode) -> Self {
        Self {
            message: message.into(),
            code,
        }
    }
}

impl fmt::Display for RulesError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for RulesError {}

pub fn card_id(suit: Suit, rank: u8, deck_id: usize) -> String {
    format!("{}-{rank}-d{deck_id}", suit.as_str())
}

pub fn joker_id(deck_id: usize, n: usize) -> String {
    format!("joker-d{deck_id}-{n}")
}

pub fn create_deck(config: RulesConfig) -> Vec<Card> {
    let mut deck = Vec::with_capacity(config.deck_count * (52 + config.jokers_per_deck));
    for deck_id in 0..config.deck_count {
        for suit in SUITS {
            for rank in 1..=13 {
                deck.push(Card {
                    id: card_id(suit, rank, deck_id),
                    deck_id,
                    suit: Some(suit),
                    rank: Some(rank),
                    is_joker: false,
                });
            }
        }
        for n in 1..=config.jokers_per_deck {
            deck.push(Card {
                id: joker_id(deck_id, n),
                deck_id,
                suit: None,
                rank: None,
                is_joker: true,
            });
        }
    }
    deck
}

pub fn shuffle_deck(deck: &[Card], rng: &mut SeededRng) -> Vec<Card> {
    shuffle_deck_with(deck, |n| rng.int(n))
}

/// Fisher-Yates over any index source; `pick(n)` must return a value below `n`.
pub fn shuffle_deck_with(deck: &[Card], mut pick: impl FnMut(usize) -> usize) -> Vec<Card> {
    let mut out = deck.to_vec();
    for i in (1..out.len()).rev() {
        out.swap(i, pick(i + 1));
    }
    out
}

pub fn deal_initial_hands(
    deck: &[Card],
    player_count: usize,
    hand_size: usize,
) -> Result<(Vec<Vec<Card>>, Vec<Card>), RulesError> {
    if !(2..=4).contains(&player_count) {
        return Err(RulesError::new(
            format!("playerCount must be 2-4, got {player_count}"),
            RulesErrorCode::BadPlayerCount,
        ));
    }
    if deck.len() < player_count * hand_size {
        return Err(RulesError::new("deck too small to deal", RulesErrorCode::DeckTooSmall));
    }
    let mut hands = vec![Vec::with_capacity(hand_size); player_count];
    let mut i = 0;
    for _ in 0..hand_size {
        for hand in &mut hands {
            hand.push(deck[i].clone());
            i += 1;
        }
    }
    Ok((hands, deck[i..].to_vec()))
}

pub fn create_new_game(
    seed: i64,
    player_configs: &[PlayerConfig],
    config: RulesConfig,
) -> Result<GameState, RulesError> {
    let mut rng = SeededRng::new(seed);
    let deck = shuffle_deck(&create_deck(config), &mut rng);
    deal_new_game(&deck, seed, player_configs, config)
}

/// Starts a game from an already shuffled deck; `seed` is only recorded.
pub fn deal_new_game(
    deck: &[Card],
    seed: i64,
    player_configs: &[PlayerConfig],
    config: RulesConfig,
) -> Result<GameState, RulesError> {
    let (hands, draw_pile) = deal_initial_hands(deck, player_configs.len(), config.hand_size)?;
    let players = player_configs
        .iter()
        .zip(hands)
        .enumerate()
        .map(|(i, (cfg, hand))| PlayerState {
            id: format!("p{i}"),
            name: cfg.name.clone(),
            is_ai: cfg.is_ai,
            ai_type: cfg.ai_type,
            hand,
        })
        .collect();
    Ok(GameState {
        seed,
        players,
        active_player_index: 0,
        table: Vec::new(),
        draw_pile,
        turn: 1,
        winner_id: None,
        phase: GamePhase::Playing,
        config,
    })
}

#[derive(Clone, Copy)]
struct AceMode {
    high: bool,
    bounds_low: i32,
    bounds_high: i32,
}

const ACE_MODES: [AceMode; 2] = [
    AceMode {
        high: false,
        bounds_low: 1,
        bounds_high: 13,
    },
    AceMode {
        high: true,
        bounds_low: 2,
        bounds_high: 14,
    },
];

fn has_duplicate_ids(cards: &[Card]) -> bool {
    let mut seen = HashSet::with_capacity(cards.len());
    cards.iter().any(|c| !seen.insert(c.id.as_str()))
}

fn analyze_run(cards: &[Card]) -> MeldAnalysis {
    if has_duplicate_ids(cards) {
        return MeldAnalysis::Invalid {
            reason: ReasonCode::DuplicateCard,
        };
    }
    if cards.len() < 3 {
        return MeldAnalysis::Invalid {
            reason: ReasonCode::MeldTooSmall,
        };
    }
    let naturals: Vec<&Card> = cards.iter().filter(|c| !c.is_joker).collect();
    let jokers: Vec<&Card> = cards.iter().filter(|c| c.is_joker).collect();
    if naturals.is_empty() {
        return MeldAnalysis::Invalid {
            reason: ReasonCode::JokerUnassignable,
        };
    }
    if jokers.len() > 1 {
        return MeldAnalysis::Invalid {
            reason: ReasonCode::TooManyJokers,
        };
    }
    let Some(suit) = naturals[0].suit else {
        return MeldAnalysis::Invalid {
            reason: ReasonCode::JokerUnassignable,
        };
    };
    if !naturals.iter().all(|c| c.suit == Some(suit)) {
        return MeldAnalysis::Invalid {
            reason: ReasonCode::RunSuitMismatch,
        };
    }

    let n = cards.len() as i32;
    let natural_index: Vec<i32> = cards
        .iter()
        .enumerate()
        .filter_map(|(i, c)| (!c.is_joker).then_some(i as i32))
        .collect();

    for mode in ACE_MODES {
        let values: Vec<i32> = naturals
            .iter()
            .map(|c| {
                let r = i32::from(c.rank.unwrap_or(0));
                if r == 1 && mode.high { 14 } else { r }
            })
            .collect();
        if values.iter().any(|&v| v < mode.bounds_low || v > mode.bounds_high) {
            continue;
        }
        let unique: HashSet<i32> = values.iter().copied().collect();
        if unique.len() != values.len() {
            continue;
        }
        let min = *values.iter().min().unwrap();
        let max = *values.iter().max().unwrap();
        let low_start = mode.bounds_low.max(max - n + 1);
        let high_start = min.min(mode.bounds_high - n + 1);
        if low_start > high_start {
            continue;
        }

        let mut start = low_start;
        for candidate in low_start..=high_start {
            let positional = values
                .iter()
                .enumerate()
                .all(|(i, &v)| v == candidate + natural_index[i]);
            if positional {
                start = candidate;
                break;
            }
        }

        let slots: Vec<i32> = (start..=start + n - 1).filter(|v| !unique.contains(v)).collect();
        if slots.len() != jokers.len() {
            continue;
        }

        let assignments = jokers
            .iter()
            .zip(slots)
            .map(|(j, slot)| JokerAssignment {
                card_id: j.id.clone(),
                suit: Some(suit),
                rank: if slot == 14 { 1 } else { slot as u8 },
            })
            .collect();
        return MeldAnalysis::Valid {
            kind: MeldKind::Run,
            assignments,
        };
    }

    let has_natural_ace = naturals.iter().any(|c| c.rank == Some(1));
    let reason = if has_natural_ace {
        ReasonCode::RunWrap
    } else if jokers.is_empty() {
        ReasonCode::RunGap
    } else {
        ReasonCode::JokerUnassignable
    };
    MeldAnalysis::Invalid { reason }
}

fn analyze_group(cards: &[Card]) -> MeldAnalysis {
    if has_duplicate_ids(cards) {
        return MeldAnalysis::Invalid {
            reason: ReasonCode::DuplicateCard,
        };
    }
    if cards.len() < 3 {
        return MeldAnalysis::Invalid {
            reason: ReasonCode::MeldTooSmall,
        };
    }
    if cards.len() > 4 {
        return MeldAnalysis::Invalid {
            reason: ReasonCode::GroupTooLarge,
        };
    }
    let naturals: Vec<&Card> = cards.iter().filter(|c| !c.is_joker).collect();
    let jokers: Vec<&Card> = cards.iter().filter(|c| c.is_joker).collect();
    if naturals.is_empty() {
        return MeldAnalysis::Invalid {
            reason: ReasonCode::GroupAllJokers,
        };
    }
    if jokers.len() > 1 {
        return MeldAnalysis::Invalid {
            reason: ReasonCode::TooManyJokers,
        };
    }
    let Some(rank) = naturals[0].rank else {
        return MeldAnalysis::Invalid {
            reason: ReasonCode::GroupAllJokers,
        };
    };
    if !naturals.iter().all(|c| c.rank == Some(rank)) {
        return MeldAnalysis::Invalid {
            reason: ReasonCode::NotAMeld,
        };
    }
    let mut natural_suits = Vec::with_capacity(naturals.len());
    for c in &naturals {
        let Some(s) = c.suit else {
            return MeldAnalysis::Invalid {
                reason: ReasonCode::NotAMeld,
            };
        };
        if natural_suits.contains(&s) {
            return MeldAnalysis::Invalid {
                reason: ReasonCode::GroupDuplicateSuit,
            };
        }
        natural_suits.push(s);
    }
    let unused_suits: Vec<Suit> = SUITS
        .into_iter()
        .filter(|s| !natural_suits.contains(s))
        .collect();
    if jokers.len() > unused_suits.len() {
        return MeldAnalysis::Invalid {
            reason: ReasonCode::JokerUnassignable,
        };
    }
    let assignments = jokers
        .iter()
        .enumerate()
        .map(|(idx, j)| JokerAssignment {
            card_id: j.id.clone(),
            suit: Some(unused_suits[idx]),
            rank,
        })
        .collect();
    MeldAnalysis::Valid {
        kind: MeldKind::Group,
        assignments,
    }
}

pub fn analyze_meld(cards: &[Card]) -> MeldAnalysis {
    let run = analyze_run(cards);
    if run.is_valid() {
        return run;
    }
    let group = analyze_group(cards);
    if group.is_valid() {
        return group;
    }
    let naturals: Vec<&Card> = cards.iter().filter(|c| !c.is_joker).collect();
    let all_share_rank = !naturals.is_empty() && naturals.iter().all(|c| c.rank == naturals[0].rank);
    if all_share_rank || naturals.is_empty() {
        group
    } else {
        run
    }
}

pub fn validate_table(melds: &[Meld]) -> bool {
    get_invalid_meld_reasons(melds).is_empty()
}

pub fn get_invalid_meld_reasons(melds: &[Meld]) -> Vec<MeldReason> {
    let mut out = Vec::new();
    let mut seen_card_ids: HashSet<&str> = HashSet::new();
    for m in melds {
        if let MeldAnalysis::Invalid { reason } = analyze_meld(&m.cards) {
            out.push(MeldReason {
                meld_id: m.id.clone(),
                reason,
            });
        }
        if m.cards.iter().any(|c| seen_card_ids.contains(c.id.as_str()))
            && !out
                .iter()
                .any(|e| e.meld_id == m.id && e.reason == ReasonCode::DuplicateCard)
        {
            out.push(MeldReason {
                meld_id: m.id.clone(),
                reason: ReasonCode::DuplicateCard,
            });
        }
        for c in &m.cards {
            seen_card_ids.insert(c.id.as_str());
        }
    }
    out
}

pub fn draft_from_card_ids(
    state: &GameState,
    player_index: usize,
    melds: &[(String, Vec<String>)],
) -> Option<DraftState> {
    let player = state.players.get(player_index)?;
    let mut by_id: HashMap<&str, &Card> = HashMap::new();
    for c in &player.hand {
        by_id.insert(c.id.as_str(), c);
    }
    for m in &state.table {
        for c in &m.cards {
            by_id.insert(c.id.as_str(), c);
        }
    }
    let mut draft_melds = Vec::with_capacity(melds.len());
    for (meld_id, card_ids) in melds {
        let mut cards = Vec::with_capacity(card_ids.len());
        for cid in card_ids {
            let card = *by_id.get(cid.as_str())?;
            cards.push(card.clone());
        }
        draft_melds.push(Meld {
            id: meld_id.clone(),
            cards,
        });
    }
    Some(DraftState {
        melds: draft_melds,
        hand_cards_played: Vec::new(),
    })
}

pub fn can_confirm_turn(state: &GameState, draft: &DraftState) -> ConfirmResult {
    let mut reasons: Vec<ReasonCode> = Vec::new();
    let draft_cards: Vec<&Card> = draft.melds.iter().flat_map(|m| m.cards.iter()).collect();
    let mut draft_count: HashMap<&str, usize> = HashMap::with_capacity(draft_cards.len());
    // Preserve insertion order for duplicate detection just like JS Map.
    let mut ordered_keys: Vec<&str> = Vec::with_capacity(draft_cards.len());
    for c in &draft_cards {
        let entry = draft_count.entry(c.id.as_str()).or_insert_with(|| {
            ordered_keys.push(c.id.as_str());
            0
        });
        *entry += 1;
    }

    for k in ordered_keys {
        if draft_count[k] > 1 {
            reasons.push(ReasonCode::DuplicateCard);
            break;
        }
    }

    let table_ids: Vec<&str> = state
        .table
        .iter()
        .flat_map(|m| m.cards.iter().map(|c| c.id.as_str()))
        .collect();
    let table_set: HashSet<&str> = table_ids.iter().copied().collect();
    let hand = &state.players[state.active_player_index].hand;
    let hand_set: HashSet<&str> = hand.iter().map(|c| c.id.as_str()).collect();

    for c in &draft_cards {
        if !table_set.contains(c.id.as_str()) && !hand_set.contains(c.id.as_str()) {
            reasons.push(ReasonCode::ForeignCard);
            break;
        }
    }

    for id in &table_ids {
        if !draft_count.contains_key(id) {
            reasons.push(ReasonCode::CardMissing);
            break;
        }
    }

    let played_from_hand = draft_cards.iter().any(|c| hand_set.contains(c.id.as_str()));
    if !played_from_hand {
        reasons.push(ReasonCode::NoHandCard);
    }

    for r in get_invalid_meld_reasons(&draft.melds) {
        if !reasons.contains(&r.reason) {
            reasons.push(r.reason);
        }
    }

    if reasons.is_empty() {
        ConfirmResult::Ok
    } else {
        ConfirmResult::Err(reasons)
    }
}

fn next_player_index(state: &GameState) -> usize {
    (state.active_player_index + 1) % state.players.len()
}

fn fallback_sort(cards: &[Card]) -> Vec<Card> {
    let mut out = cards.to_vec();
    out.sort_by(|a, b| {
        if a.is_joker || b.is_joker {
            if a.is_joker && b.is_joker {
                return a.id.cmp(&b.id);
            }
            return if a.is_joker {
                std::cmp::Ordering::Greater
            } else {
                std::cmp::Ordering::Less
            };
        }
        a.rank
            .unwrap_or(0)
            .cmp(&b.rank.unwrap_or(0))
            .then_with(|| {
                let sa = a.suit.map_or("", Suit::as_str);
                let sb = b.suit.map_or("", Suit::as_str);
                sa.cmp(sb)
            })
    });
    out
}

fn run_ace_mode(naturals: &[&Card], n: i32) -> Option<AceMode> {
    for mode in ACE_MODES {
        let values: Vec<i32> = naturals
            .iter()
            .map(|c| {
                let r = i32::from(c.rank.unwrap_or(0));
                if r == 1 && mode.high { 14 } else { r }
            })
            .collect();
        if values.iter().any(|&v| v < mode.bounds_low || v > mode.bounds_high) {
            continue;
        }
        let unique: HashSet<i32> = values.iter().copied().collect();
        if unique.len() != values.len() {
            continue;
        }
        let min = *values.iter().min()?;
        let max = *values.iter().max()?;
        let low_start = mode.bounds_low.max(max - n + 1);
        let high_start = min.min(mode.bounds_high - n + 1);
        if low_start > high_start {
            continue;
        }
        return Some(mode);
    }
    None
}

pub fn sort_meld_cards(cards: &[Card]) -> Vec<Card> {
    let MeldAnalysis::Valid { kind, assignments } = analyze_meld(cards) else {
        return fallback_sort(cards);
    };
    if kind == MeldKind::Group {
        return fallback_sort(cards);
    }
    let naturals: Vec<&Card> = cards.iter().filter(|c| !c.is_joker).collect();
    let Some(mode) = run_ace_mode(&naturals, cards.len() as i32) else {
        return fallback_sort(cards);
    };
    let joker_rank: HashMap<&str, u8> = assignments
        .iter()
        .map(|a| (a.card_id.as_str(), a.rank))
        .collect();
    let value_of = |c: &Card| -> i32 {
        let rank = if c.is_joker {
            joker_rank.get(c.id.as_str()).copied().unwrap_or(0)
        } else {
            c.rank.unwrap_or(0)
        };
        if rank == 1 && mode.high {
            14
        } else {
            i32::from(rank)
        }
    };
    let mut out = cards.to_vec();
    out.sort_by_key(value_of);
    out
}

pub fn apply_confirmed_turn(state: &GameState, draft: &DraftState) -> Result<GameState, RulesError> {
    if let ConfirmResult::Err(reasons) = can_confirm_turn(state, draft) {
        let joined = reasons
            .iter()
            .map(|r| r.as_str())
            .collect::<Vec<_>>()
            .join(",");
        return Err(RulesError::new(
            format!("illegal confirm: {joined}"),
            RulesErrorCode::IllegalConfirm,
        ));
    }
    let draft_ids: HashSet<&str> = draft
        .melds
        .iter()
        .flat_map(|m| m.cards.iter().map(|c| c.id.as_str()))
        .collect();
    let players = state
        .players
        .iter()
        .enumerate()
        .map(|(i, p)| {
            if i == state.active_player_index {
                let mut next_p = p.clone();
                next_p.hand.retain(|c| !draft_ids.contains(c.id.as_str()));
                next_p
            } else {
                p.clone()
            }
        })
        .collect();
    let mut next = GameState {
        seed: state.seed,
        players,
        active_player_index: next_player_index(state),
        table: draft
            .melds
            .iter()
            .map(|m| Meld {
                id: m.id.clone(),
                cards: sort_meld_cards(&m.cards),
            })
            .collect(),
        draw_pile: state.draw_pile.clone(),
        turn: state.turn + 1,
        winner_id: state.winner_id.clone(),
        phase: state.phase,
        config: state.config,
    };
    if let Some(winner_id) = check_winner(&next) {
        next.winner_id = Some(winner_id);
        next.phase = GamePhase::Finished;
    }
    Ok(next)
}

fn fewest_cards_winner(state: &GameState) -> String {
    let mut sorted: Vec<&PlayerState> = state.players.iter().collect();
    sorted.sort_by_key(|p| p.hand.len());
    sorted[0].id.clone()
}

pub fn draw_and_end_turn(state: &GameState) -> GameState {
    if state.draw_pile.is_empty() {
        let mut finished = state.clone();
        finished.winner_id = Some(fewest_cards_winner(state));
        finished.phase = GamePhase::Finished;
        return finished;
    }
    let mut players = state.players.clone();
    let mut draw_pile = state.draw_pile.clone();
    let card = draw_pile.remove(0);
    players[state.active_player_index].hand.push(card);
    GameState {
        seed: state.seed,
        players,
        active_player_index: next_player_index(state),
        table: state.table.clone(),
        draw_pile,
        turn: state.turn + 1,
        winner_id: state.winner_id.clone(),
        phase: state.phase,
        config: state.config,
    }
}

pub fn timer_expire_turn(state: &GameState) -> GameState {
    draw_and_end_turn(state)
}

pub fn cards_conserved(state: &GameState) -> bool {
    let expected = state.config.deck_count * (52 + state.config.jokers_per_deck);
    let mut seen: HashSet<&str> = HashSet::with_capacity(expected);
    let mut count = 0usize;
    for c in state
        .players
        .iter()
        .flat_map(|p| p.hand.iter())
        .chain(state.table.iter().flat_map(|m| m.cards.iter()))
        .chain(state.draw_pile.iter())
    {
        count += 1;
        seen.insert(c.id.as_str());
    }
    count == expected && seen.len() == expected
}

pub fn check_winner(state: &GameState) -> Option<String> {
    state
        .players
        .iter()
        .find(|p| p.hand.is_empty())
        .map(|p| p.id.clone())
}

#[derive(Serialize)]
struct GameStateEnvelopeV2<'a> {
    version: u32,
    state: &'a GameState,
}

pub fn serialize_game_state(state: &GameState) -> String {
    serde_json::to_string(&GameStateEnvelopeV2 {
        version: GAME_STATE_VERSION,
        state,
    })
    .expect("GameState serialization is infallible")
}
