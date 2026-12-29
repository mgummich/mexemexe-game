# Threat model — MEXEMEXE!

**Canonical for:** what is worth protecting here, where the trust boundaries are,
which threats are real for *this* product, and who owns each mitigation.

Not canonical for the mitigations themselves — each row points at the document
that owns it ([MULTIPLAYER.md](../reference/multiplayer-protocol.md) §9 for protocol and anti-cheat,
[OBSERVABILITY_PRIVACY.md](observability-and-privacy.md) for logs and metrics,
[OPERATIONS.md](../guides/operations.md) for deployment, [DEVELOPMENT.md](../guides/development.md)
§Dependencies for supply chain). This file is the map, not a second copy.

## What this product actually has to protect

Short, because the product is deliberately small. There are **no accounts, no
passwords, no payments, no personal profiles and no database.**

| Asset | Why it matters | Where it lives |
|---|---|---|
| Hidden game state (opponent hands, the draw pile) | knowing them is cheating, and there is no way to un-know them | server memory only; clients hold a redacted projection |
| Seat ownership (the reconnect token) | it is the only credential in the system; holding it *is* being that player | `sessionStorage` in one tab, paired with the endpoint that issued it |
| Match integrity (legality, turn order, revision) | a game that can be cheated is not the game | `server/src/domain/rules.rs` on the server (locked to `src/rules` by `tests/integration/rules-rust-parity.test.ts`); the client never decides legality |
| Room availability | a room farm denies play to everyone else | server admission and per-source budgets |
| Player-typed text (display name) and network address | the only personal data that exists at all | name: memory + one `localStorage` key; address: a `Map` key while the socket is open |
| The delivered build | a tampered client is a tampered game | static hosting, service-worker cache keyed by version |

## Trust boundaries

```text
[ player's browser ]  UNTRUSTED to the server
      │  WebSocket JSON frames ───────────► parse_client_message (shape, size, version)
      │                                     RoomManager          (membership, seat, turn)
      │                                     server/src/domain/rules.rs  (legality, parity-locked to src/rules)
      │  WebSocket JSON frames ◄────────── parseServerMessage  (shape, size, version)
      │                                     viewProjectionProblem (view can become state)
      │  HTTP asset/shell fetch ──────────► nginx (static files only, no app logic)
      │
      ├─ localStorage / sessionStorage  UNTRUSTED to the client itself → parseSave, token/endpoint pairing
      ├─ URL parameters                 UNTRUSTED input          → owned in installDebugApi, ?ws= documented
      └─ window.__MEXE__                bounded by what the client already knows

[ server process ]    TRUSTED: it is the authority
      ├─ /health   open, six aggregate fields (`ok`, `uptimeSec`, `rooms`, `connections`, `queued`, `protocol`)
      ├─ /metrics  token-gated in production, 404 without
      └─ stdout/stderr  redacted inside the logger, never written to disk by the app

[ supply chain ]      1 npm runtime dependency (`phaser`) + Rust server crate (`server/Cargo.toml`), lockfiles committed, advisories audited nightly
```

## Threats

Priorities use the repo's own scale ([ARCHITECTURE_AUDIT.md](architecture-audit.md)
§11): **P0** correctness/privacy/authority · **P1** blocks or breaks a lifecycle ·
**P2** structural risk · **P3** debt.

| ID | Threat | Boundary | P | Status | Mitigation and owner |
|---|---|---|---|---|---|
| TM-01 | A client sends a malformed, oversized or hostile frame | wire | P0 | mitigated | `parseClientMessage` (`src/net/protocol.ts` + `server/src/domain/protocol.rs`, locked by `tests/integration/rules-rust-parity.test.ts`) validates shape, size and version before anything else; frames over 16 KiB close with `1009`; handlers run under panic isolation so a fault becomes `internal_error`, and closed sockets stop serving immediately. `src/net/parse-client-message.test.ts`, `tests/integration/server/*` |
| TM-02 | A client plays out of turn, plays a card it does not hold, or forges a card id | wire → rules | P0 | mitigated | seat and turn checks in `RoomManager`; card **ids** are rehydrated against server state; legality is `src/rules` mirrored in `server/src/domain/rules.rs` under differential parity (`tests/integration/rules-rust-parity.test.ts`) |
| TM-03 | A client learns an opponent's hand | server → client | P0 | mitigated | the server sends a redacted `GameView` (placeholder cards); `tests/integration/property/protocol.property.test.ts` proves it over generated states; `verify:multiplayer` asserts hand privacy on real clients |
| TM-04 | Someone steals a seat | token | P0 | mitigated | the token is a v4 UUID drawn from the OS CSPRNG (`getrandom` in `server/src/matchmaking/mod.rs`), lives in `sessionStorage` paired with its endpoint, is never in `localStorage`, and exactly one transport may hold a seat — a reconnect evicts the previous one |
| TM-05 | A crafted link (`?ws=`) makes a player's client hand its token to a hostile server | URL | P1 | mitigated | the token is replayed only when the endpoint matches the one that issued it; a token from an older build has no endpoint beside it and is discarded |
| TM-06 | Room-code guessing | wire | P1 | bounded | ten failed lookups per connection and thirty per source per minute; past that, joins are refused before the lookup and the socket is closed, so reconnecting buys nothing. Sources are IPv4 addresses or IPv6 /64s. Codes are rejection-sampled from the OS CSPRNG (`getrandom` in `server/src/room/rooms.rs`) over 28 symbols. A large connection farm is explicitly *not* mitigated |
| TM-07 | Resource abuse: socket floods, room farms, resync spam, half-open sockets | admission | P1 | bounded | per-connection message rate (close `1008`), per-source room-create budget (matchmaking searches spend it too), idle lobbies closed even with a tab attached, resync cap, global and per-IP connection caps, 15 s heartbeat that also drops a peer whose send is blocked, 10 s to finish request headers (those sockets precede admission, so no cap counts them). Windowed counters, pruned by the existing sweep |
| TM-08 | `X-Forwarded-For` spoofing defeats every per-source budget | proxy | P1 | mitigated by config | `MEXE_TRUSTED_PROXY_HOPS` — XFF is ignored at the default 0 and read only that many entries from the right, and undecodable bytes in the client's part never discard the header. Misconfiguration is the residual risk, documented in OPERATIONS.md |
| TM-09 | Load information leaks through `/metrics` | HTTP | P2 | mitigated | production 404s without `MEXE_METRICS_TOKEN`, bearer-compared in constant time; a short token is a fatal config error |
| TM-10 | Player data leaks into logs | logging | P0 | mitigated | redaction is inside the logger (`server/src/transport/log.rs`), not at call sites; errors/panics log their *class*, never their text; arrays and objects collapse to a size. `server/tests/server_unit.rs` privacy canaries |
| TM-11 | The shipped debug surface exposes something | client | P2 | mitigated | `window.__MEXE__` is bounded by the client's own knowledge — redacted projection, no token, no online replay ([OBSERVABILITY_PRIVACY.md](observability-and-privacy.md)) |
| TM-12 | Tampered `localStorage` changes gameplay | storage | P1 | mitigated | nothing persisted decides a legality question; `parseSave` falls back per field; a snapshot is validated by the same invariants the server asserts |
| TM-13 | A stale cached client talks to a newer server | version | P2 | mitigated | `unsupported_version` on the first frame, with copy that tells the player to reload ([ARCHITECTURE.md](architecture.md) §Compatibility policy) |
| TM-14 | Compromised or vulnerable dependency | supply chain | P2 | monitored | 1 client runtime dep + `server/Cargo.lock` & `package-lock.json` committed, `--locked` / `npm ci` everywhere, npm and cargo advisories audited nightly, Dependabot on both lockfiles, CodeQL on push |
| TM-15 | No security headers on the static host | deployment | P2 | mitigated | `deploy/nginx.conf` sends a CSP with no script escape hatch (`'unsafe-inline'` for style only, no `'unsafe-eval'`), plus `nosniff`, `Referrer-Policy: no-referrer` and `X-Frame-Options: DENY`. Exercised against the built app in a browser; regression-guarded by `tests/integration/deployment.test.ts` |
| TM-16 | The server container runs as root | deployment | P2 | mitigated | the `server` image declares `USER 65532:65532` and runs a static `mexe-server` binary that needs no writable filesystem. CI builds the stage, boots it, reads `/health` and asserts uid `65532` |
| TM-21 | The `web` image's nginx master still runs as root | deployment | P3 | mitigated | the `web` stage is built from `nginxinc/nginx-unprivileged`, whose master runs as uid 101; the static server listens on 8080 because it can no longer bind 80. `tests/integration/deployment.test.ts` guards the base image and port |
| TM-17 | Runtime tooling, shell or transpilers sit in the production server image | deployment | P2 | mitigated | `server-build` compiles one stripped static musl binary (musl's default, verified free of `INTERP`), and `FROM scratch AS server` copies only `/app/mexe-server` and `package.json`. No OS userland, `/bin/sh`, Node, npm, `tsx` or `esbuild` exists in the image; CI and `tests/integration/deployment.test.ts` assert both ([DEVELOPMENT.md](../guides/development.md) §Dependencies) |
| TM-18 | Denial of service at volume | network | P2 | bounded, by design | nginx refuses more than 100 r/s per source (burst 300) and caps request bodies at 1k; the Traefik compose files add a per-client rate limit to the page and to WebSocket handshakes; the server keeps its per-source admission and message budgets. Bandwidth or connection saturation below those ceilings is a hosting problem this alpha does not solve ([MULTIPLAYER.md](../reference/multiplayer-protocol.md) §9) |
| TM-19 | Timing or behavioural inference about an opponent (how long they thought) | client | P3 | accepted | inherent to a turn-based game played by humans; a player sees their own clock and nothing about the opponent's hidden state, so no rule information is derivable from response timing |
| TM-20 | A hostile *player* rather than a hostile client: stalling, rage-quitting, abusive display names | product | P3 | bounded | the turn timer and missed-turn limit end a stalled turn; names are normalized, stripped to letters/digits/spaces and cut to 12 code points server-side, so a modified client cannot inject control, bidi, zero-width or blank-letter (Hangul filler) characters. `MEXE_BANNED_IPS` is the operator's ban lever. There is still no in-product report flow — reports arrive out of band — and no chat to abuse |
| TM-22 | A malformed or hostile frame reaches the client (server regression, protocol change on one side, a server the player was pointed at) | wire → client | P1 | mitigated | `parseServerMessage` refuses anything that is not a protocol frame — version, type, per-type fields and wire bounds — before the transport stores a token or a listener reads it. The view-as-state question stays with `viewProjectionProblem`/the digest (MULTIPLAYER.md §5a). `src/net/parse-server-message.test.ts` |
| TM-23 | A player reconstructs the deal offline: their own hand plus the public shuffle identify a 31-bit seed, and with it every hand and the draw pile | shuffle | P0 | mitigated | a live deal has no seed: `server/src/room/rooms.rs` runs Fisher-Yates from the OS CSPRNG with unbiased indices. `MEXE_TEST_SEED` restores the seeded deal for tests and is a fatal config error in production. `server/tests/server_unit.rs` (`a_production_deal_cannot_be_rebuilt_from_a_seed`) |

## What this model deliberately does not include

- **Account security, password handling, payment flows.** None exist.
- **Multi-tenant isolation.** One process, one deployment, rooms in memory.
- **Compliance certification.** [OBSERVABILITY_PRIVACY.md](observability-and-privacy.md)
  states what is and is not collected; that is the honest artefact, not a badge.
- **Anti-cheat against a modified client.** The server is the authority, so a
  modified client can only ask; TM-02 is the whole answer.

## Keeping it true

A change that adds a trust boundary — a new endpoint, a new stored key, a new
message type, a new dependency that runs in production — adds or updates a row
here in the same change. The threats are ordered by priority, not by discovery,
so a new P0 goes at the top and does not ship open.
