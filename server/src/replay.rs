//! Replay artifact types and digest matching `src/game-state/replay.ts`.

use serde::{Deserialize, Serialize};

use crate::hash::fnv1a;
use crate::protocol::SubmitTurnMeld;
use crate::rules::{serialize_game_state, GameState, PlayerConfig, RulesConfig};

pub const REPLAY_VERSION: u32 = 1;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum ReplayStart {
    New {
        seed: i64,
        players: Vec<PlayerConfig>,
        config: RulesConfig,
    },
    Snapshot {
        state: GameState,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum ReplayAction {
    #[serde(rename = "confirmTurn")]
    ConfirmTurn {
        #[serde(rename = "actorIndex")]
        actor_index: usize,
        melds: Vec<SubmitTurnMeld>,
    },
    #[serde(rename = "drawAndEndTurn")]
    DrawAndEndTurn {
        #[serde(rename = "actorIndex")]
        actor_index: usize,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Replay {
    pub version: u32,
    pub start: ReplayStart,
    pub actions: Vec<ReplayAction>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub final_hash: Option<String>,
}

pub fn replay_hash(state: &GameState) -> String {
    fnv1a(&serialize_game_state(state))
}
