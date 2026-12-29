//! Prometheus text-format aggregate metrics.

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Counters {
    pub connections_total: u64,
    pub connections_rejected_global_cap: u64,
    pub connections_rejected_ip_cap: u64,
    pub connections_rejected_origin: u64,
    pub connections_rejected_banned: u64,
    pub disconnects_total: u64,
    pub reconnects_total: u64,
    pub rooms_created_total: u64,
    pub games_started_total: u64,
    pub games_finished_total: u64,
    pub queue_joins_total: u64,
    pub queue_cancels_total: u64,
    pub queue_timeouts_total: u64,
    pub matches_formed_total: u64,
    pub match_alloc_failures_total: u64,
    pub message_handler_errors_total: u64,
    pub socket_errors_total: u64,
}

#[derive(Debug, Clone, Copy)]
pub struct MetricsSnapshot {
    pub connections: usize,
    pub rooms: usize,
    pub queued: usize,
    pub max_connections: usize,
    pub max_rooms: usize,
    pub uptime_sec: u64,
    pub heap_used_bytes: usize,
    pub resident_bytes: usize,
}

fn metric(out: &mut String, name: &str, help: &str, kind: &str, lines: &[String]) {
    out.push_str("# HELP ");
    out.push_str(name);
    out.push(' ');
    out.push_str(help);
    out.push_str("\n# TYPE ");
    out.push_str(name);
    out.push(' ');
    out.push_str(kind);
    out.push('\n');
    for line in lines {
        out.push_str(line);
        out.push('\n');
    }
}

pub fn render_metrics(s: &MetricsSnapshot, c: &Counters) -> String {
    let conn_ratio = if s.max_connections > 0 {
        (s.connections as f64) / (s.max_connections as f64)
    } else {
        0.0
    };
    let room_ratio = if s.max_rooms > 0 {
        (s.rooms as f64) / (s.max_rooms as f64)
    } else {
        0.0
    };
    let mut out = String::with_capacity(3072);
    metric(
        &mut out,
        "mexemexe_connections_current",
        "WebSocket connections currently open.",
        "gauge",
        &[format!("mexemexe_connections_current {}", s.connections)],
    );
    metric(
        &mut out,
        "mexemexe_rooms_current",
        "Rooms currently held in memory.",
        "gauge",
        &[format!("mexemexe_rooms_current {}", s.rooms)],
    );
    metric(
        &mut out,
        "mexemexe_connections_capacity_ratio",
        "Open connections as a fraction of MEXE_MAX_CONNECTIONS.",
        "gauge",
        &[format!(
            "mexemexe_connections_capacity_ratio {conn_ratio:.4}"
        )],
    );
    metric(
        &mut out,
        "mexemexe_rooms_capacity_ratio",
        "Live rooms as a fraction of MEXE_MAX_ROOMS.",
        "gauge",
        &[format!("mexemexe_rooms_capacity_ratio {room_ratio:.4}")],
    );
    metric(
        &mut out,
        "mexemexe_queue_current",
        "Players waiting in the casual matchmaking queue.",
        "gauge",
        &[format!("mexemexe_queue_current {}", s.queued)],
    );
    metric(
        &mut out,
        "mexemexe_uptime_seconds",
        "Seconds since this process started serving.",
        "gauge",
        &[format!("mexemexe_uptime_seconds {}", s.uptime_sec)],
    );
    metric(
        &mut out,
        "mexemexe_heap_used_bytes",
        "Process heap in use.",
        "gauge",
        &[format!("mexemexe_heap_used_bytes {}", s.heap_used_bytes)],
    );
    metric(
        &mut out,
        "mexemexe_resident_bytes",
        "Process resident set size.",
        "gauge",
        &[format!("mexemexe_resident_bytes {}", s.resident_bytes)],
    );
    metric(
        &mut out,
        "mexemexe_connections_total",
        "WebSocket connections accepted since start.",
        "counter",
        &[format!(
            "mexemexe_connections_total {}",
            c.connections_total
        )],
    );
    metric(
        &mut out,
        "mexemexe_connections_rejected_total",
        "Connections refused by an admission cap.",
        "counter",
        &[
            format!(
                "mexemexe_connections_rejected_total{{reason=\"global_cap\"}} {}",
                c.connections_rejected_global_cap
            ),
            format!(
                "mexemexe_connections_rejected_total{{reason=\"ip_cap\"}} {}",
                c.connections_rejected_ip_cap
            ),
            format!(
                "mexemexe_connections_rejected_total{{reason=\"origin\"}} {}",
                c.connections_rejected_origin
            ),
            format!(
                "mexemexe_connections_rejected_total{{reason=\"banned\"}} {}",
                c.connections_rejected_banned
            ),
        ],
    );
    metric(
        &mut out,
        "mexemexe_disconnects_total",
        "WebSocket connections closed since start.",
        "counter",
        &[format!(
            "mexemexe_disconnects_total {}",
            c.disconnects_total
        )],
    );
    metric(
        &mut out,
        "mexemexe_reconnects_total",
        "Successful seat reconnects since start.",
        "counter",
        &[format!("mexemexe_reconnects_total {}", c.reconnects_total)],
    );
    metric(
        &mut out,
        "mexemexe_rooms_created_total",
        "Rooms created since start.",
        "counter",
        &[format!(
            "mexemexe_rooms_created_total {}",
            c.rooms_created_total
        )],
    );
    metric(
        &mut out,
        "mexemexe_games_started_total",
        "Matches started since start.",
        "counter",
        &[format!(
            "mexemexe_games_started_total {}",
            c.games_started_total
        )],
    );
    metric(
        &mut out,
        "mexemexe_games_finished_total",
        "Matches that reached game over since start.",
        "counter",
        &[format!(
            "mexemexe_games_finished_total {}",
            c.games_finished_total
        )],
    );
    metric(
        &mut out,
        "mexemexe_queue_joins_total",
        "Queue entries created since start.",
        "counter",
        &[format!(
            "mexemexe_queue_joins_total {}",
            c.queue_joins_total
        )],
    );
    metric(
        &mut out,
        "mexemexe_queue_cancels_total",
        "Queue entries cancelled by their player since start.",
        "counter",
        &[format!(
            "mexemexe_queue_cancels_total {}",
            c.queue_cancels_total
        )],
    );
    metric(
        &mut out,
        "mexemexe_queue_timeouts_total",
        "Queue entries that expired without a match.",
        "counter",
        &[format!(
            "mexemexe_queue_timeouts_total {}",
            c.queue_timeouts_total
        )],
    );
    metric(
        &mut out,
        "mexemexe_matches_formed_total",
        "Matchmade rooms allocated since start.",
        "counter",
        &[format!(
            "mexemexe_matches_formed_total {}",
            c.matches_formed_total
        )],
    );
    metric(
        &mut out,
        "mexemexe_match_alloc_failures_total",
        "Match allocations that failed and returned their group to the queue.",
        "counter",
        &[format!(
            "mexemexe_match_alloc_failures_total {}",
            c.match_alloc_failures_total
        )],
    );
    metric(
        &mut out,
        "mexemexe_message_handler_errors_total",
        "Throws caught by the inbound message handler.",
        "counter",
        &[format!(
            "mexemexe_message_handler_errors_total {}",
            c.message_handler_errors_total
        )],
    );
    metric(
        &mut out,
        "mexemexe_socket_errors_total",
        "Socket-level WebSocket transport errors.",
        "counter",
        &[format!(
            "mexemexe_socket_errors_total {}",
            c.socket_errors_total
        )],
    );
    out
}
