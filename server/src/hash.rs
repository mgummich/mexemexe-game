//! FNV-1a over UTF-16 code units, matching `src/rules/hash.ts` (`text.charCodeAt(i)`).

pub fn fnv1a(text: &str) -> String {
    let mut h: u32 = 0x811c_9dc5;
    for unit in text.encode_utf16() {
        h ^= u32::from(unit);
        h = h.wrapping_mul(0x0100_0193);
    }
    format!("{h:08x}")
}
