# Contributing to MEXEMEXE!

Thanks for your interest in contributing! This project welcomes bug reports,
feature ideas and pull requests.

## Getting started

Local setup takes three commands (requires Node 26+, Rust stable, and [`just`](https://github.com/casey/just)):

```bash
just setup         # installs npm/cargo dependencies and enables .githooks/pre-push
just dev           # starts Vite dev server at http://localhost:5173
just check         # runs cargo fmt --check, lint/typecheck/clippy, and unit + wire tests
```

Without `just`, run `npm install`, `npm run dev`, and `npm run lint && npm run test`. Setup, scripts, URL parameters and troubleshooting: [`docs/guides/development.md`](https://github.com/mgummich/mexemexe-game/blob/main/docs/guides/development.md).

## Before opening a pull request

Run the fast local CI gate (`just check`), or the full browser verification gate:

```bash
npm run verify
```

That is unit tests, lint, a production build, the Playwright screenshot suite
and its console/asset/fps gate. If you touched online play, mobile layout or
offline behaviour, also run the matching `verify:multiplayer`, `verify:cross`
or `verify:pwa`. What each suite covers: [`docs/guides/testing.md`](https://github.com/mgummich/mexemexe-game/blob/main/docs/guides/testing.md).

Playwright needs its browsers once: `npx playwright install chromium firefox webkit`.

### Pre-push hook

`.githooks/pre-push` runs `npm run lint` and `npm run test` (about five seconds
together). The Playwright suites are left to CI so pushing stays fast. Enable it
once per clone:

```bash
git config core.hooksPath .githooks
```

## Project conventions

The permanent rules are in [`AGENTS.md`](https://github.com/mgummich/mexemexe-game/blob/main/AGENTS.md) — rules purity, server
authority, state ownership, error handling, verification. Two habits that only
show up when you write code here:

- New game logic needs unit tests in `tests/`; user-visible behavior should be
  reachable from a `?showcase=` URL param so the screenshot suite can cover it.
- Meld ids in `src/mexe-mode` are namespaced per turn; never reuse ids across
  turns.

The module table in [`docs/explanation/architecture.md`](https://github.com/mgummich/mexemexe-game/blob/main/docs/explanation/architecture.md) says where
each kind of change belongs, and which doc it needs to keep current.

## Releases

Every user-visible change lands under a `## Unreleased — <title>` heading at the
top of `CHANGELOG.md`; several may stack up between releases. Cutting a release
collapses them into one version:

```
npm run release minor          # or patch / major / an explicit 1.7.0
git push origin main --follow-tags
```

`scripts/release.mjs` stamps the version across `package.json`, `package-lock.json`,
`server/Cargo.toml` and `server/Cargo.lock`, rewrites those `Unreleased` headings
into a single `## X.Y.Z — <date>` section (each keeps its title as an `###`
subhead), commits and creates an annotated `vX.Y.Z` tag. Nothing is pushed until
you push it.

Pushing the tag runs `.github/workflows/release.yml`, which re-runs lint, tests
and the build, checks the tag matches `package.json`, and publishes a GitHub
Release. Its body is rendered from that CHANGELOG section by
`node scripts/release.mjs --notes X.Y.Z`: a stat line, play/docs links, the
bullets regrouped into Fixed / Added / Changed / Docs with the phase each came
from, then the verbatim section folded into a `<details>` block and a compare
link. That grouping reads the `- **Fixed: what broke.** why` bullet convention,
so keep writing them that way — anything unrecognized still shows up, under
"Also". `--raw-notes X.Y.Z` prints the section unrendered. `package.json` is the
canonical version source (mirrored into `server/Cargo.toml` by `scripts/release.mjs`),
feeding the git tag, the release notes, the runtime `/health` + `server_listening`
build stamp, and — via `vite.config.ts` — the service worker's cache key.

`node scripts/release.mjs --selfcheck` covers the bump and CHANGELOG rewriting.

Which build runs where, and which gates stand between them, is
[`docs/guides/operations.md`](https://github.com/mgummich/mexemexe-game/blob/main/docs/guides/operations.md#release-channels) — in short: a green CI run on
`main` promotes the public build, and a tag promotes the released images. Neither
is rebuilt differently; both are the same version.

## Art & audio

All art is generated with PixelLab (`docs/reference/assets.md` has the full
prompt/path table). Replacements just need the same path and size under
`public/assets/` — missing files fall back to procedural placeholders, never a
crash. SFX are synthesized by `node scripts/gen-sfx.mjs`.

## Reporting bugs

Open a GitHub issue with: what you did, what you expected, what happened, and
the `?seed=` value if the deal matters (deals are deterministic per seed).
