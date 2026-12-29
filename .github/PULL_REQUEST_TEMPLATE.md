## Summary

- 

## Related Issue

Closes #

## Verification

- [ ] `just check` passes locally (`cargo fmt --check`, `eslint`, `tsc`, `clippy`, `cargo test`, `vitest --coverage`)
- [ ] `just docs-check` passes if Markdown, CLI flags, env vars, or architecture boundaries changed
- [ ] TypeScript (`src/rules`) and Rust (`server/`) rules stay parity-locked (`rules-rust-parity.test.ts`) if gameplay rules changed
- [ ] Relevant Playwright browser gate ran if UI rendering, mobile layout, online rooms, or PWA offline behavior changed
