//! Level-gated privacy-redacting JSON structured logger matching `server/log.ts`.

use std::io::{self, Write};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Map, Value};

use crate::config::{LogLevel, Mode};

const REDACT_KEY_PARTS: [&str; 13] = [
    "name",
    "token",
    "ip",
    "address",
    "remote",
    "agent",
    "secret",
    "password",
    "auth",
    "code",
    "email",
    "session",
    "fingerprint",
];

const REDACT_EXACT_KEYS: [&str; 10] = [
    "message", "err", "error", "errors", "stack", "detail", "details", "payload", "text", "body",
];

const MAX_STRING_LEN: usize = 200;

pub trait LogSink: Send + Sync {
    fn stdout(&self, line: &str);
    fn stderr(&self, line: &str);
}

pub struct StdioSink;

impl LogSink for StdioSink {
    fn stdout(&self, line: &str) {
        let mut out = io::stdout().lock();
        let _ = writeln!(out, "{line}");
        let _ = out.flush();
    }

    fn stderr(&self, line: &str) {
        let mut err = io::stderr().lock();
        let _ = writeln!(err, "{line}");
        let _ = err.flush();
    }
}

fn truncate(value: &str) -> String {
    let count = value.chars().count();
    if count > MAX_STRING_LEN {
        let mut s: String = value.chars().take(MAX_STRING_LEN).collect();
        s.push('…');
        s
    } else {
        value.to_owned()
    }
}

fn safe_field(key: &str, value: &Value) -> Value {
    match value {
        Value::Array(arr) => json!({ "length": arr.len() }),
        Value::Object(map) => json!({ "keys": map.len() }),
        Value::String(s) => {
            let lower = key.to_ascii_lowercase();
            if REDACT_EXACT_KEYS.contains(&lower.as_str())
                || REDACT_KEY_PARTS.iter().any(|part| lower.contains(part))
            {
                Value::String("[redacted]".into())
            } else {
                Value::String(truncate(s))
            }
        }
        other => other.clone(),
    }
}

/// Howard Hinnant's civil-from-days conversion for UTC ISO-8601 (`YYYY-MM-DDTHH:MM:SS.sssZ`).
fn iso_now() -> String {
    let dur = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let secs = dur.as_secs() as i64;
    let millis = dur.subsec_millis();
    let days = secs.div_euclid(86_400);
    let sod = secs.rem_euclid(86_400);
    let hour = sod / 3_600;
    let min = (sod % 3_600) / 60;
    let sec = sod % 60;

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{min:02}:{sec:02}.{millis:03}Z")
}

#[derive(Clone)]
pub struct Logger {
    level: LogLevel,
    sink: Arc<dyn LogSink>,
}

impl Logger {
    pub fn new(level: LogLevel) -> Self {
        Self {
            level,
            sink: Arc::new(StdioSink),
        }
    }

    pub fn with_sink(level: LogLevel, sink: Arc<dyn LogSink>) -> Self {
        Self { level, sink }
    }

    fn format_line(&self, lvl: LogLevel, event: &str, fields: Option<&Value>) -> String {
        let mut out = Map::new();
        out.insert("ts".into(), Value::String(iso_now()));
        out.insert("level".into(), Value::String(lvl.as_str().into()));
        out.insert("event".into(), Value::String(event.into()));
        if let Some(Value::Object(map)) = fields {
            for (k, v) in map {
                out.insert(k.clone(), safe_field(k, v));
            }
        }
        serde_json::to_string(&Value::Object(out)).expect("log line JSON")
    }

    pub fn debug(&self, event: &str, fields: Option<Value>) {
        if self.level.rank() > LogLevel::Debug.rank() {
            return;
        }
        self.sink
            .stdout(&self.format_line(LogLevel::Debug, event, fields.as_ref()));
    }

    pub fn info(&self, event: &str, fields: Option<Value>) {
        if self.level.rank() > LogLevel::Info.rank() {
            return;
        }
        self.sink
            .stdout(&self.format_line(LogLevel::Info, event, fields.as_ref()));
    }

    pub fn error(&self, event: &str, fields: Option<Value>) {
        self.sink
            .stderr(&self.format_line(LogLevel::Error, event, fields.as_ref()));
    }
}

fn is_valid_error_identifier(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_alphabetic() {
        return false;
    }
    let rest_count = chars.clone().count();
    rest_count <= 39 && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

pub fn error_fields(error_name: &str, error_message: Option<&str>, mode: Mode) -> Value {
    let error_type = if is_valid_error_identifier(error_name) {
        error_name
    } else {
        "Error"
    };
    if mode == Mode::Production {
        json!({ "errorType": error_type })
    } else if let Some(msg) = error_message {
        json!({ "errorType": error_type, "errorMessage": msg })
    } else {
        json!({ "errorType": error_type })
    }
}
