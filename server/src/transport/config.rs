//! Server configuration parsed from environment variables.

use std::collections::HashMap;
use std::fmt;
use std::net::IpAddr;

use crate::transport::connections::address_key;

pub const DEFAULT_PORT: u16 = 8787;
pub const DEFAULT_HOST: &str = "0.0.0.0";
pub const DEFAULT_MAX_ROOMS: usize = 500;
pub const DEFAULT_MAX_CONNECTIONS: usize = 2_000;
pub const DEFAULT_MAX_CONNECTIONS_PER_IP: usize = 20;
pub const DEFAULT_MAX_ROOM_CREATES_PER_IP: usize = 20;
pub const DEFAULT_TRUSTED_PROXY_HOPS: usize = 0;
pub const DEFAULT_DISCONNECT_GRACE_MS: i64 = 30_000;
pub const DEFAULT_IDLE_TIMEOUT_MS: i64 = 10 * 60_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfigError(pub String);

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ConfigError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Development,
    Production,
}

impl Mode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Development => "development",
            Self::Production => "production",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LogLevel {
    Debug,
    Info,
    Error,
}

impl LogLevel {
    pub const fn rank(self) -> u8 {
        match self {
            Self::Debug => 0,
            Self::Info => 1,
            Self::Error => 2,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Debug => "debug",
            Self::Info => "info",
            Self::Error => "error",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Config {
    pub port: u16,
    pub host: String,
    pub mode: Mode,
    pub log_level: LogLevel,
    pub max_rooms: usize,
    pub max_connections: usize,
    pub max_connections_per_ip: usize,
    pub max_room_creates_per_ip: usize,
    pub trusted_proxy_hops: usize,
    pub disconnect_grace_ms: i64,
    pub idle_timeout_ms: i64,
    pub test_seed: Option<i64>,
    pub metrics_token: Option<String>,
    pub allowed_origins: Vec<String>,
    pub banned_ips: Vec<String>,
}

fn parse_integer(
    env: &HashMap<String, String>,
    name: &str,
    fallback: i64,
    min: i64,
) -> Result<i64, ConfigError> {
    let Some(raw) = env.get(name) else {
        return Ok(fallback);
    };
    if raw.is_empty() {
        return Ok(fallback);
    }
    raw.trim()
        .parse::<i64>()
        .ok()
        .filter(|&n| n >= min)
        .ok_or_else(|| {
            ConfigError(format!(
                "invalid {name}: \"{raw}\" must be an integer of at least {min}"
            ))
        })
}

fn parse_positive_int(
    env: &HashMap<String, String>,
    name: &str,
    fallback: i64,
) -> Result<i64, ConfigError> {
    parse_integer(env, name, fallback, 1)
}

fn parse_mode(env: &HashMap<String, String>) -> Result<Mode, ConfigError> {
    match env.get("MEXE_ENV").map(String::as_str) {
        Some("production") => Ok(Mode::Production),
        Some("development") => Ok(Mode::Development),
        None | Some("") => {
            if env.get("NODE_ENV").is_some_and(|v| v == "production") {
                Ok(Mode::Production)
            } else {
                Ok(Mode::Development)
            }
        }
        Some(raw) => Err(ConfigError(format!(
            "invalid MEXE_ENV: \"{raw}\" must be production or development"
        ))),
    }
}

fn parse_log_level(env: &HashMap<String, String>) -> LogLevel {
    match env.get("LOG_LEVEL").map(String::as_str) {
        Some("debug") => LogLevel::Debug,
        Some("error") => LogLevel::Error,
        _ => LogLevel::Info,
    }
}

fn parse_origins(raw: Option<&str>) -> Vec<String> {
    let Some(raw) = raw else {
        return Vec::new();
    };
    raw.split(',')
        .map(|o| o.trim().trim_end_matches('/').to_owned())
        .filter(|o| !o.is_empty())
        .collect()
}

/// A ban that cannot match anyone must stop startup, or the operator believes it works.
fn parse_banned_ips(raw: Option<&str>) -> Result<Vec<String>, ConfigError> {
    raw.unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|entry| !entry.is_empty())
        .map(|entry| {
            entry.parse::<IpAddr>().map(address_key).map_err(|_| {
                ConfigError(format!(
                    "invalid MEXE_BANNED_IPS: \"{entry}\" must be an IPv4 or IPv6 address"
                ))
            })
        })
        .collect()
}

pub fn load_config(env: &HashMap<String, String>) -> Result<Config, ConfigError> {
    let mode = parse_mode(env)?;
    let test_seed = match env.get("MEXE_TEST_SEED") {
        Some(raw) if !raw.is_empty() => Some(parse_positive_int(env, "MEXE_TEST_SEED", 0)?),
        _ => None,
    };
    if mode == Mode::Production && test_seed.is_some() {
        return Err(ConfigError(
            "MEXE_TEST_SEED must not be set when MEXE_ENV/NODE_ENV=production".into(),
        ));
    }
    let metrics_token = match env.get("MEXE_METRICS_TOKEN") {
        Some(t) if !t.is_empty() => {
            if t.encode_utf16().count() < 16 {
                return Err(ConfigError(
                    "MEXE_METRICS_TOKEN must be at least 16 characters".into(),
                ));
            }
            Some(t.clone())
        }
        _ => None,
    };
    let allowed_origins = parse_origins(env.get("MEXE_ALLOWED_ORIGINS").map(String::as_str));
    if mode == Mode::Production && allowed_origins.is_empty() {
        return Err(ConfigError(
            "MEXE_ALLOWED_ORIGINS must be set in production: your site origin(s), comma-separated, or * to accept any origin".into(),
        ));
    }
    let port_i64 = parse_positive_int(env, "PORT", i64::from(DEFAULT_PORT))?;
    let port = u16::try_from(port_i64).map_err(|_| {
        ConfigError(format!(
            "invalid PORT: \"{port_i64}\" must be between 1 and 65535"
        ))
    })?;
    let host = env
        .get("HOST")
        .filter(|h| !h.is_empty())
        .cloned()
        .unwrap_or_else(|| DEFAULT_HOST.to_owned());

    Ok(Config {
        port,
        host,
        mode,
        log_level: parse_log_level(env),
        max_rooms: parse_positive_int(env, "MEXE_MAX_ROOMS", DEFAULT_MAX_ROOMS as i64)? as usize,
        max_connections: parse_positive_int(
            env,
            "MEXE_MAX_CONNECTIONS",
            DEFAULT_MAX_CONNECTIONS as i64,
        )? as usize,
        max_connections_per_ip: parse_positive_int(
            env,
            "MEXE_MAX_CONNECTIONS_PER_IP",
            DEFAULT_MAX_CONNECTIONS_PER_IP as i64,
        )? as usize,
        max_room_creates_per_ip: parse_positive_int(
            env,
            "MEXE_MAX_ROOM_CREATES_PER_IP",
            DEFAULT_MAX_ROOM_CREATES_PER_IP as i64,
        )? as usize,
        trusted_proxy_hops: parse_integer(
            env,
            "MEXE_TRUSTED_PROXY_HOPS",
            DEFAULT_TRUSTED_PROXY_HOPS as i64,
            0,
        )? as usize,
        disconnect_grace_ms: parse_positive_int(
            env,
            "MEXE_DISCONNECT_GRACE_MS",
            DEFAULT_DISCONNECT_GRACE_MS,
        )?,
        idle_timeout_ms: parse_positive_int(env, "MEXE_IDLE_TIMEOUT_MS", DEFAULT_IDLE_TIMEOUT_MS)?,
        test_seed,
        metrics_token,
        allowed_origins,
        banned_ips: parse_banned_ips(env.get("MEXE_BANNED_IPS").map(String::as_str))?,
    })
}

pub fn load_config_from_process_env() -> Result<Config, ConfigError> {
    let env: HashMap<String, String> = std::env::vars().collect();
    load_config(&env)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn production_rejects_test_seed_and_missing_allowed_origins() {
        let mut env = HashMap::from([
            ("MEXE_ENV".to_owned(), "production".to_owned()),
            ("MEXE_TEST_SEED".to_owned(), "42".to_owned()),
            ("MEXE_ALLOWED_ORIGINS".to_owned(), "*".to_owned()),
        ]);
        assert!(load_config(&env).is_err());

        env.remove("MEXE_TEST_SEED");
        env.remove("MEXE_ALLOWED_ORIGINS");
        assert!(load_config(&env).is_err());

        env.insert("MEXE_ALLOWED_ORIGINS".to_owned(), "*".to_owned());
        assert_eq!(load_config(&env).unwrap().mode, Mode::Production);
    }
}
