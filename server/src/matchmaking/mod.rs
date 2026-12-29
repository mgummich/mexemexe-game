//! Casual FIFO matchmaking queue.

use crate::domain::protocol::{QueueTarget, MAX_SEATS};

pub const QUEUE_TIMEOUT_MS: i64 = 120_000;
pub const MAX_QUEUE_ENTRIES: usize = 200;
const SIZES: [usize; 3] = [2, 3, 4];

pub fn random_uuid_v4() -> String {
    let mut b = [0u8; 16];
    getrandom::fill(&mut b).expect("OS CSPRNG available");
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
        b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]
    )
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QueueEntry {
    pub token: String,
    pub name: String,
    pub target: QueueTarget,
    pub joined_at: i64,
}

#[derive(Default)]
pub struct MatchQueueDeps {
    pub gen_token: Option<Box<dyn FnMut() -> String + Send>>,
    pub timeout_ms: Option<i64>,
    pub max_entries: Option<usize>,
}

pub struct MatchQueue {
    entries: Vec<QueueEntry>,
    gen_token: Box<dyn FnMut() -> String + Send>,
    timeout_ms: i64,
    max_entries: usize,
}

impl Default for MatchQueue {
    fn default() -> Self {
        Self::new(MatchQueueDeps::default())
    }
}

impl MatchQueue {
    pub fn new(deps: MatchQueueDeps) -> Self {
        Self {
            entries: Vec::new(),
            gen_token: deps.gen_token.unwrap_or_else(|| Box::new(random_uuid_v4)),
            timeout_ms: deps.timeout_ms.unwrap_or(QUEUE_TIMEOUT_MS),
            max_entries: deps.max_entries.unwrap_or(MAX_QUEUE_ENTRIES),
        }
    }

    pub fn size(&self) -> usize {
        self.entries.len()
    }

    pub fn get(&self, token: &str) -> Option<QueueEntry> {
        self.entries.iter().find(|e| e.token == token).cloned()
    }

    pub fn join(&mut self, name: &str, target: QueueTarget, now: i64) -> Option<QueueEntry> {
        if self.entries.len() >= self.max_entries {
            return None;
        }
        let entry = QueueEntry {
            token: (self.gen_token)(),
            name: name.to_owned(),
            target,
            joined_at: now,
        };
        self.entries.push(entry.clone());
        Some(entry)
    }

    pub fn cancel(&mut self, token: &str) -> bool {
        let Some(idx) = self.entries.iter().position(|e| e.token == token) else {
            return false;
        };
        self.entries.remove(idx);
        true
    }

    pub fn expire(&mut self, now: i64) -> Vec<QueueEntry> {
        let mut expired = Vec::new();
        self.entries.retain(|e| {
            if now - e.joined_at >= self.timeout_ms {
                expired.push(e.clone());
                false
            } else {
                true
            }
        });
        expired
    }

    pub fn take_groups(&mut self) -> Vec<Vec<QueueEntry>> {
        let mut groups = Vec::new();
        let mut pool = std::mem::take(&mut self.entries);

        for size in SIZES {
            loop {
                let eligible_indices: Vec<usize> = pool
                    .iter()
                    .enumerate()
                    .filter(|(_, e)| e.target.matches_size(size))
                    .map(|(i, _)| i)
                    .collect();
                let has_explicit = eligible_indices
                    .iter()
                    .any(|&i| pool[i].target.exact_size() == Some(size));
                if eligible_indices.len() < size || !has_explicit {
                    break;
                }
                let chosen: Vec<usize> = eligible_indices.into_iter().take(size).collect();
                groups.push(take_at_indices(&mut pool, &chosen));
            }
        }

        loop {
            let any_indices: Vec<usize> = pool
                .iter()
                .enumerate()
                .filter(|(_, e)| e.target == QueueTarget::Any)
                .map(|(i, _)| i)
                .collect();
            if any_indices.len() < 2 {
                break;
            }
            let take_n = any_indices.len().min(MAX_SEATS);
            let chosen: Vec<usize> = any_indices.into_iter().take(take_n).collect();
            groups.push(take_at_indices(&mut pool, &chosen));
        }

        self.entries = pool;
        groups
    }

    pub fn restore(&mut self, group: Vec<QueueEntry>) {
        self.entries.extend(group);
        self.entries.sort_by_key(|e| e.joined_at);
    }
}

fn take_at_indices(pool: &mut Vec<QueueEntry>, chosen: &[usize]) -> Vec<QueueEntry> {
    let group: Vec<QueueEntry> = chosen.iter().map(|&idx| pool[idx].clone()).collect();
    // Remove in reverse index order so earlier indices remain valid.
    for &idx in chosen.iter().rev() {
        pool.remove(idx);
    }
    group
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn random_uuid_v4_emits_rfc4122_version_and_variant_nibbles() {
        let id = random_uuid_v4();
        assert_eq!(id.len(), 36);
        assert_eq!(&id[14..15], "4");
        assert!(matches!(&id[19..20], "8" | "9" | "a" | "b"));
    }
}
