//! Socket bookkeeping, rate-limit windows, Origin check, and proxy-aware IP resolution.

use std::collections::{HashMap, HashSet};
use std::hash::Hash;
use std::net::{IpAddr, Ipv6Addr};
use std::str::FromStr;

pub trait Sock: Clone + Eq + Hash {
    fn is_open(&self) -> bool;
    fn send_text(&self, data: String) -> Result<(), String>;
    fn close_with(&self, code: Option<u16>, reason: &str);
    fn send_ping(&self);
    fn terminate(&self);
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Counter {
    pub count: usize,
    pub start: i64,
}

#[derive(Debug, Clone)]
pub struct ConnState {
    pub code: Option<String>,
    pub seat: Option<usize>,
    pub flood: Counter,
    pub failed_joins: usize,
    pub resyncs: Counter,
    pub listings: Counter,
    pub queue_ops: Counter,
    pub queue_token: Option<String>,
    pub ip: String,
}

pub fn new_conn_state(now: i64, ip: &str) -> ConnState {
    ConnState {
        code: None,
        seat: None,
        flood: Counter {
            count: 0,
            start: now,
        },
        failed_joins: 0,
        resyncs: Counter {
            count: 0,
            start: now,
        },
        listings: Counter {
            count: 0,
            start: now,
        },
        queue_ops: Counter {
            count: 0,
            start: now,
        },
        queue_token: None,
        ip: ip.to_owned(),
    }
}

fn hit_window(c: &mut Counter, now: i64, max: usize, window_ms: i64) -> bool {
    if now - c.start > window_ms {
        c.start = now;
        c.count = 0;
    }
    c.count += 1;
    c.count > max
}

pub fn hit_address_window(
    map: &mut HashMap<String, Counter>,
    ip: &str,
    now: i64,
    max: usize,
    window_ms: i64,
) -> bool {
    let c = map.entry(ip.to_owned()).or_insert(Counter {
        count: 0,
        start: now,
    });
    hit_window(c, now, max, window_ms)
}

pub fn prune_counters(map: &mut HashMap<String, Counter>, now: i64, window_ms: i64) {
    map.retain(|_, c| now - c.start <= window_ms);
}

/// Whether an address has already spent its window, without spending from it.
pub fn address_window_spent(
    map: &HashMap<String, Counter>,
    ip: &str,
    now: i64,
    max: usize,
    window_ms: i64,
) -> bool {
    map.get(ip)
        .is_some_and(|c| c.count >= max && now - c.start <= window_ms)
}

pub fn hit_resync_limit(state: &mut ConnState, now: i64, max: usize, window_ms: i64) -> bool {
    hit_window(&mut state.resyncs, now, max, window_ms)
}

pub fn hit_list_limit(state: &mut ConnState, now: i64, max: usize, window_ms: i64) -> bool {
    hit_window(&mut state.listings, now, max, window_ms)
}

pub fn hit_queue_limit(state: &mut ConnState, now: i64, max: usize, window_ms: i64) -> bool {
    hit_window(&mut state.queue_ops, now, max, window_ms)
}

pub fn origin_allowed(origin: Option<&str>, allowed: &[String]) -> bool {
    if allowed.is_empty() || allowed.iter().any(|o| o == "*") {
        return true;
    }
    let Some(origin) = origin else {
        return true;
    };
    if origin.is_empty() {
        return true;
    }
    let normalized = origin.trim_end_matches('/');
    allowed.iter().any(|a| a == normalized)
}

fn strip_addr_port(candidate: &str) -> &str {
    if let Some(rest) = candidate.strip_prefix('[') {
        if let Some((inside, suffix)) = rest.split_once(']') {
            if suffix.is_empty()
                || (suffix.starts_with(':') && suffix[1..].chars().all(|c| c.is_ascii_digit()))
            {
                return inside;
            }
        }
    }
    // IPv4 with `:port`: exactly one colon and digits after it, with 3 dots before it.
    if let Some((host, port)) = candidate.rsplit_once(':') {
        if !host.contains(':')
            && host.split('.').count() == 4
            && !port.is_empty()
            && port.chars().all(|c| c.is_ascii_digit())
        {
            return host;
        }
    }
    candidate
}

/// The form every per-address cap, budget and ban compares. IPv4-mapped IPv6 is the IPv4 address,
/// and IPv6 is its /64: one customer holds that whole network and can switch address at will.
pub fn address_key(ip: IpAddr) -> String {
    match ip.to_canonical() {
        IpAddr::V4(v4) => v4.to_string(),
        IpAddr::V6(v6) => {
            let [a, b, c, d, ..] = v6.segments();
            format!("{}/64", Ipv6Addr::new(a, b, c, d, 0, 0, 0, 0))
        }
    }
}

/// The client's [`address_key`], read through `trusted_hops` proxies.
pub fn client_ip(remote: IpAddr, forwarded_for: Option<&str>, trusted_hops: usize) -> String {
    let direct = address_key(remote);
    if trusted_hops == 0 {
        return direct;
    }
    let Some(xff) = forwarded_for.filter(|s| !s.is_empty()) else {
        return direct;
    };
    let chain: Vec<&str> = xff
        .split(',')
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .collect();
    if chain.len() < trusted_hops {
        return direct;
    }
    let candidate = chain[chain.len() - trusted_hops];
    let bare = strip_addr_port(candidate);
    IpAddr::from_str(bare).map_or(direct, address_key)
}

pub fn reap_dead_sockets<S: Clone + Eq + Hash>(
    conns: &[S],
    alive: &mut HashSet<S>,
) -> (Vec<S>, Vec<S>) {
    let mut dead = Vec::new();
    let mut probe = Vec::new();
    for c in conns {
        if alive.remove(c) {
            probe.push(c.clone());
        } else {
            dead.push(c.clone());
        }
    }
    (dead, probe)
}

pub fn hit_join_limit(state: &mut ConnState, max_failures: usize) -> bool {
    state.failed_joins += 1;
    state.failed_joins > max_failures
}

pub fn attach_socket<S: Sock>(
    sockets: &mut HashMap<String, HashMap<usize, S>>,
    code: &str,
    seat: usize,
    sock: S,
) {
    sockets
        .entry(code.to_owned())
        .or_default()
        .insert(seat, sock);
}

pub fn detach_socket<S: Sock>(
    sockets: &mut HashMap<String, HashMap<usize, S>>,
    code: &str,
    seat: usize,
    sock: &S,
) {
    let mut remove_room = false;
    if let Some(by_seat) = sockets.get_mut(code) {
        if by_seat.get(&seat) == Some(sock) {
            by_seat.remove(&seat);
        }
        remove_room = by_seat.is_empty();
    }
    if remove_room {
        sockets.remove(code);
    }
}

pub fn move_socket<S: Sock>(
    sockets: &mut HashMap<String, HashMap<usize, S>>,
    conn: &mut ConnState,
    code: &str,
    seat: usize,
    sock: S,
) {
    if let (Some(old_code), Some(old_seat)) = (conn.code.as_deref(), conn.seat) {
        detach_socket(sockets, old_code, old_seat, &sock);
    }
    conn.code = Some(code.to_owned());
    conn.seat = Some(seat);
    attach_socket(sockets, code, seat, sock);
}

pub fn evict_seat<S: Sock>(
    sockets: &mut HashMap<String, HashMap<usize, S>>,
    connections: &mut HashMap<S, ConnState>,
    code: &str,
    seat: usize,
    new_sock: &S,
) -> Option<S> {
    let old = sockets.get(code).and_then(|m| m.get(&seat)).cloned()?;
    if &old == new_sock {
        return None;
    }
    if let Some(old_state) = connections.get_mut(&old) {
        old_state.code = None;
        old_state.seat = None;
    }
    detach_socket(sockets, code, seat, &old);
    if old.is_open() {
        old.close_with(None, "");
    }
    Some(old)
}

pub fn close_room_sockets<S: Sock>(
    sockets: &mut HashMap<String, HashMap<usize, S>>,
    connections: &mut HashMap<S, ConnState>,
    code: &str,
    payload: &str,
) {
    let Some(by_seat) = sockets.remove(code) else {
        return;
    };
    for sock in by_seat.into_values() {
        if let Some(state) = connections.get_mut(&sock) {
            state.code = None;
            state.seat = None;
        }
        if sock.is_open() {
            let _ = sock.send_text(payload.to_owned());
        }
    }
}

pub fn hit_flood(state: &mut ConnState, now: i64, max_per_window: usize, window_ms: i64) -> bool {
    hit_window(&mut state.flood, now, max_per_window, window_ms)
}
