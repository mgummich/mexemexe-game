//! One chair in a room, matching `server/seat.ts`.

use crate::display_name::display_name;
use crate::protocol::RoomSettings;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Seat {
    pub seat: usize,
    pub name: String,
    pub token: String,
    pub ready: bool,
    pub connected: bool,
    pub disconnected_at: Option<i64>,
    pub missed_turns: usize,
    pub left: bool,
    pub last_reaction_at: i64,
    pub wins: usize,
}

pub fn past_grace(settings: &RoomSettings, s: &Seat, t: i64) -> bool {
    !s.connected
        && s.disconnected_at
            .is_some_and(|disc| t - disc > settings.reconnect_grace_ms)
}

pub fn new_seat(seat: usize, name: &str, token: String) -> Seat {
    Seat {
        seat,
        name: display_name(name, seat),
        token,
        ready: false,
        connected: true,
        disconnected_at: None,
        missed_turns: 0,
        left: false,
        last_reaction_at: 0,
        wins: 0,
    }
}
