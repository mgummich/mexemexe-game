//! Deterministic seeded RNG (mulberry32). Bit-identical to `src/rules/rng.ts`.

#[derive(Debug, Clone)]
pub struct SeededRng {
    a: u32,
}

impl SeededRng {
    pub fn new(seed: i64) -> Self {
        // Matches JS `seed >>> 0` (ToUint32).
        Self {
            a: ((seed as u64) & 0xffff_ffff) as u32,
        }
    }

    pub fn next_f64(&mut self) -> f64 {
        self.a = self.a.wrapping_add(0x6d2b_79f5);
        let mut t = (self.a ^ (self.a >> 15)).wrapping_mul(1 | self.a);
        t = t.wrapping_add((t ^ (t >> 7)).wrapping_mul(61 | t)) ^ t;
        let out = t ^ (t >> 14);
        f64::from(out) / 4_294_967_296.0
    }

    pub fn int(&mut self, max_exclusive: usize) -> usize {
        (self.next_f64() * (max_exclusive as f64)).floor() as usize
    }
}
