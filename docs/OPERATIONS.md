# Operations — MEXEMEXE!

How to build, run, observe and roll back a deployment. For the *why* behind the
architecture see `ARCHITECTURE.md` and `MULTIPLAYER.md`; for the
container/reverse-proxy walkthrough see `SELF_HOSTING.md`. This document covers running it
in production.

The game is two independently deployable pieces:

| Piece            | What it is                          | Required?                             |
| ---------------- | ----------------------------------- | ------------------------------------- |
| Static client    | `dist/`, served by any web server    | Yes                                   |
| WebSocket server | `server/`, static Rust binary, port 8787 | Only for the ONLINE (ALFA) menu path  |

Offline and local hot-seat play never contact the server. If the server is down, never
deployed, or unreachable, everything except online rooms still works.

## Environment variables

### Server (runtime)

All are read once at startup by `server/src/config.rs`. Every numeric variable must be a
positive whole number (`MEXE_TRUSTED_PROXY_HOPS` may be `0`); anything else fails startup with a message naming the variable,
rather than silently falling back to a default.

| Variable                   | Default     | Meaning                                                     |
| -------------------------- | ----------- | ----------------------------------------------------------- |
| `PORT`                     | `8787`      | TCP port to listen on.                                       |
| `HOST`                     | `0.0.0.0`   | Bind address. `127.0.0.1` to accept only proxied traffic.    |
| `MEXE_ENV` / `NODE_ENV`    | development | `production` enables production checks. `MEXE_ENV` wins, and accepts only `production` or `development`: a typo stops startup. |
| `LOG_LEVEL`                | `info`      | `debug` \| `info` \| `error`. `debug` only when set explicitly. |
| `MEXE_MAX_ROOMS`           | `500`       | Room capacity. Beyond it, room creation is refused cleanly.  |
| `MEXE_MAX_CONNECTIONS`     | `2000`      | Global WebSocket admission cap. Beyond it, new sockets are closed with `capacity`. |
| `MEXE_MAX_CONNECTIONS_PER_IP` | `20`     | Per-IP admission cap, same refusal.                          |
| `MEXE_MAX_ROOM_CREATES_PER_IP` | `20`    | Rooms one source may create per minute; each matchmaking search counts as one. Over it, `create_room` is refused with `room_create_limit` and `join_queue` with `rate_limited`. Raise it behind a reverse proxy, where every client shares one address. |
| `MEXE_BANNED_IPS`          | unset       | Comma-separated client addresses refused at the WebSocket door with `1008` (`banned`). Compared against the address resolved with `MEXE_TRUSTED_PROXY_HOPS`, so behind Traefik it names the client, not the proxy. Operator-applied after a report arrives out of band; there is no in-product report flow. |
| `MEXE_ALLOWED_ORIGINS`     | unset       | Comma-separated browser origins allowed to open a WebSocket (e.g. `https://mexe.example,http://localhost:5173`), or `*` for any. **Required in production** — the server refuses to start without it. Unset in development means no check. |
| `MEXE_TRUSTED_PROXY_HOPS`  | `0`         | Reverse proxies in front of the server. `0` ignores `X-Forwarded-For`; `n` reads the client address `n` entries from the right of that header. Only raise it when the server's port is unreachable except through those proxies. |
| `MEXE_DISCONNECT_GRACE_MS` | `30000`     | Seeds a new room's reconnect grace and bounds the room sweep. A lobby timer preset replaces the room's own value (Casual/Off 60s, Fast 30s). |
| `MEXE_IDLE_TIMEOUT_MS`     | `600000`    | Idle room lifetime before the sweep reaps it.                |
| `MEXE_METRICS_TOKEN`       | unset       | Bearer token for `/metrics`. Minimum 16 characters. Unset in production means `/metrics` returns 404. |
| `MEXE_TEST_SEED`           | unset       | Forces a deterministic deal. **Test-only.**                  |

`MEXE_ALLOWED_ORIGINS` is a required, deliberate choice in production: a list pins the
browsers that may open a socket, `*` accepts any (correct behind someone else's proxy, or when
clients are not all browsers). The server refuses to start on silence so a forgotten variable
and a considered decision cannot look identical, and the compose files fail with the same
message before a container is even created.

`MEXE_TEST_SEED` exists solely for `verify:multiplayer`. Setting it with
`MEXE_ENV`/`NODE_ENV=production` is a **fatal** config error and the process refuses to
start — a seeded deck in production would deal every player identical hands.

### Client (build time)

| Variable      | Meaning                                                        |
| ------------- | -------------------------------------------------------------- |
| `VITE_WS_URL` | WebSocket URL baked into the bundle. Optional; see below.       |

Only `VITE_`-prefixed variables reach the bundle at all, and **none of them may hold a
secret** — everything in `src/config.ts` ends up readable in the shipped JavaScript. The
game has no API keys, no credentials and no third-party services, so there is nothing to
leak today; keep it that way. `npm run verify:preview` scans the built bundle for
credential-shaped strings as a standing check.

The client resolves its WebSocket URL in this order:

1. `?ws=` query parameter — used by the e2e suites, and handy for one-off testing.
2. `VITE_WS_URL`, baked in at build time.
3. Same-origin default: `ws://<hostname>:8787` over http, `wss://<host>/ws` over https.

The https default matches the reverse-proxy shape documented in `SELF_HOSTING.md` (Caddy
proxying `/ws` to the server, root to the static game), so an HTTPS deployment that follows
that guide works without setting `VITE_WS_URL` at all. Set it explicitly if your proxy puts
the WebSocket endpoint anywhere else. `VITE_WS_URL` is a **build** argument: changing it
means rebuilding the client.

## Local development

```bash
npm ci
npm run dev          # client on :5173
npm run server       # optional, WebSocket server on :8787
```

The dev client's default resolves to `ws://localhost:8787`, so online play works locally
with no configuration.

## Production build

```bash
npm run build        # tsc --noEmit && vite build  ->  dist/
```

Output is two hashed chunks — the game code and a separate Phaser vendor chunk, so a
game-only release does not invalidate the ~1.5 MB Phaser chunk in returning players'
caches. `base: './'` means `dist/` can be served from any path, including a subdirectory.
No source maps are emitted in production; that is deliberate.

Serve `dist/` with anything: nginx, Caddy, S3, GitHub Pages, `npx serve dist`.
`npm run preview` serves the built output locally on `:4173` for a last look before
shipping.

## Running the server in production

```bash
MEXE_ENV=production PORT=8787 npm run server
```

Or via Docker, which is the supported path (`docker compose up -d --build`, see
`SELF_HOSTING.md`). Notes that matter in production:

- **State is in memory.** No database, no volumes. Restarting the server ends every match
  in progress. There is no way to preserve rooms across a restart, by design.
- **Deploy during quiet hours**, or accept that in-flight matches end.
- **Shutdown is graceful.** On `SIGTERM`/`SIGINT` the server stops accepting connections,
  sends every connected client a `server_shutdown` error so they see a real message instead
  of a silent drop, closes sockets and the HTTP listener, and exits 0. A shutdown that
  hangs past 5 seconds hard-exits rather than blocking the rollout. A second signal during
  shutdown is ignored.
- **Put it behind TLS.** The server speaks plain ws; terminate TLS at the proxy.

## Health check

```bash
curl http://localhost:8787/health
{"ok":true,"uptimeSec":142,"rooms":3,"connections":7,"protocol":4}
```

Any other path returns 404. The response deliberately contains **no room codes and no
player names** — room codes are shared secrets that grant entry to a room.

Read it as: `ok` means the process is listening; `uptimeSec` resetting repeatedly means the
process is crash-looping; `rooms`/`connections` are the live load; `protocol` must match
the client build's protocol version or clients will be rejected on connect.

The Docker healthcheck runs `/app/mexe-server --healthcheck` against this endpoint every 30s (`docker-compose.yml`), so the `FROM scratch` container needs no shell, `curl` or `wget`.

## Metrics

```bash
curl http://localhost:8787/metrics
```

Prometheus text format, aggregate counters and gauges only — connections, rooms, capacity
ratios, uptime, memory, and lifecycle/error counters. No per-room, per-player or per-request
series exists, and the only label in the whole exposition is a fixed-set `reason` on the
rejection counter.

In production the endpoint is closed unless `MEXE_METRICS_TOKEN` is set, and then requires
`Authorization: Bearer <token>`; an unauthorized request gets a 404. Development is open. The
full metric list, the label policy and the optional
`docker compose --profile monitoring up -d` Prometheus/Grafana stack are in
[OBSERVABILITY_PRIVACY.md](OBSERVABILITY_PRIVACY.md).

## Logs and privacy

The server logs one JSON object per line: `{ts, level, event, ...fields}`. **stdout carries
`debug` and `info`; stderr carries only genuine errors** — so a non-empty stderr is always
worth looking at, and `verify:multiplayer` enforces exactly that by failing if the server
writes anything to stderr on a clean run.

Privacy is enforced inside the logger (`server/src/log.rs`), not left to call sites:

- Any string field whose key looks sensitive — it contains `name`, `token`, `ip`,
  `address`, `remote`, `agent`, `secret`, `password`, `auth`, `code`, `email`, `session`
  or `fingerprint`, case-insensitively — is replaced with `[redacted]`. So is any field
  named exactly `message`, `error`, `stack`, `payload` or similar free-form text (see
  `docs/OBSERVABILITY_PRIVACY.md`). Numbers pass through, which is why room codes are logged as
  `codeLength`. Surviving strings are length-capped so an unexpected payload cannot be
  dumped into a log line.
- Any array or object field is collapsed to its length/key-count. Hands, melds and card
  lists can therefore never be serialized into a log line, whatever a call site passes.
- Room codes are logged only as `codeLength`, never as the code itself.
- Room create/close are `debug`-level, so they are off by default in production.

- Caught exceptions are logged as `errorFields(err, config.mode)` — an `errorType` naming the
  error class (validated as a source identifier), and in production never the message. An exception message is player- and attacker-influenced free text, so it
  is not persisted; reproduce off production with `LOG_LEVEL=debug` to see the stack.

What the server does **not** do: no persistent logs, no log shipping, no analytics, no
telemetry, no cookies, no personal-data storage. Nothing is written to disk. It *does* hold
client IP addresses in memory while their sockets are open, because the per-IP connection cap
needs them — never logged, never exported, never stored. Container logs are bounded by
`docker-compose.yml` (10 MB × 3 per service) and nginx access logging is off entirely,
with error logging kept at `crit` so a 404 cannot persist a client IP (`nginx.conf`). Full detail: [OBSERVABILITY_PRIVACY.md](OBSERVABILITY_PRIVACY.md).

Client-side, the in-session play log (`src/core/playlog.ts`) is memory-only, capped at 2000
entries, timestamped with `performance.now()` rather than a wall clock, and strips
name/token keys from anything it exports. It never leaves the browser. Player saves and
settings are `localStorage` only; clearing site data resets them.

Turn `LOG_LEVEL=debug` on to diagnose a live problem, and turn it back off — debug adds
per-room lifecycle lines.

### Crash policy

Every inbound message already runs under `catch_unwind`, so a panic anywhere else
means the process state is unknown rather than that a client sent something hostile. The
server logs `uncaught_exception` with the source location to stderr and then **exits with status 1** — serving rooms
out of a half-applied state is worse than dropping them, and both `docker-compose.yml`
(`restart: unless-stopped`) and any normal supervisor restart it immediately. Clients get a
socket close and the usual single reconnect attempt; in-memory rooms are lost, as they are on
any restart. A panic inside a message handler logs `message_handler_panic`, answers that
client `internal_error` and keeps serving.

A single corrupt room is handled one level down and never reaches this path: `advanceStalledTurns`
catches a throw per room, drops that room, and tells its sockets (`room_closed`), leaving every
other room running.

## Troubleshooting

**ONLINE menu never connects, page served over HTTPS.** The classic one. A page on
`https://` cannot open a plain `ws://` socket; the browser blocks it silently. Check that
your proxy exposes the WebSocket endpoint at `/ws` (the built-in default), or rebuild with
a matching `VITE_WS_URL=wss://your.host/path`. Confirm quickly by loading the game with
`?ws=wss://your.host/ws` — if that works, the build's baked-in URL is the problem.

**Connects locally, not from another machine.** Port 8787 is not reachable from the
browser's network. Either open it or proxy it; the client talks to the server directly, not
through the web server.

**`server_listen_failed` with `errno: "EADDRINUSE"` and immediate exit 1.** Something else
already holds the port — a previous instance that has not finished shutting down, another
container publishing the same port, or a local proxy. The process refuses to keep running in
that state and says which port and host it tried, rather than dying on an unhandled error or
appearing to start while a stranger answers the health check. Free the port or set `PORT`.

**`invalid PORT: "..." must be a finite positive number` on startup.** Exactly what it
says — the process refuses to start on a malformed value rather than booting on a default
you did not intend. Same for the other numeric variables.

**`MEXE_TEST_SEED must not be set when MEXE_ENV/NODE_ENV=production`.** A test variable
leaked into the production environment. Unset it; do not switch off production mode.

**`/metrics` returns 404 in production.** Expected unless `MEXE_METRICS_TOKEN` is set — and
then the request needs `Authorization: Bearer <token>`. A wrong token gets the same 404, on
purpose.

**Players dropped mid-match, server still up.** Check whether the process restarted
(`uptimeSec` low). Rooms are in-memory, so a restart ends matches. If uptime is high, look
for `room_closed` at debug level. A seat gone past the room's reconnect grace has its turn
played for it (draw and pass), and losing `missedTurnLimit` turns in a row closes the room
for the survivors rather than stranding them on a board that only advances by draw.

**Room creation refused.** `rooms` in `/health` is at `MEXE_MAX_ROOMS`. Raise the limit or
add capacity.

**Something desyncs.** The server is authoritative and the client can never apply an
unconfirmed move. A client that believes it is out of step sends `resync` and the server
re-sends its view; nothing client-side is ever trusted. If it persists, the protocol
version in `/health` and in the client build have most likely diverged.

## Releasing a new version / cache busting

The client is a PWA with a service worker (`public/sw.js`) that caches the app shell and
runtime assets. The cache name is the release version: `public/sw.js` carries a
`__BUILD_VERSION__` placeholder that the `vite.config.ts` build plugin substitutes from
`package.json`, so bumping the package version — which `npm run release` does — is what
makes a deploy reach cached clients. There is no constant to edit by hand. The `activate`
handler deletes any cache that isn't the current version, so a stale build never lingers. Navigations are network-first, so a new `index.html` (and its new hashed
asset URLs) is always picked up on next load without a manual cache purge. Players see a
non-intrusive update banner and apply it themselves after their current match; a new
worker never takes over mid-match.

Known limitation: applying an update is registration-wide, not per-tab. If a player has
the game open in several tabs on the same origin and applies the update in one of them,
the `controllerchange` reload fires in all of them — including a tab that is mid-match.
Single-tab play, which is how the game is played on phones and how every verification run
exercises it, is unaffected.

## Release channels

Three places this code runs, and one rule: **a build is promoted, never rebuilt
differently.** The version in `package.json` is the only version there is — it
feeds the git tag, the release notes, the image tags and the service-worker cache
key.

| Channel | What it is | Triggered by | Gates it must pass first | Config |
|---|---|---|---|---|
| **Local** | `npm run dev` (Vite) or `npm run preview` (the built client) | a developer | whatever they run; `npm run verify` before a PR | no service worker in dev (it actively unregisters one), `/metrics` open, `MEXE_TEST_SEED` allowed, debug log level |
| **Public build** (GitHub Pages) | the playable game at `/`, the docs at `/docs` — local play only, no room server | a green **CI** run on `main` (`workflow_run`), or a manual dispatch | CI: lint + unit suites + build, multiplayer (Chromium), PWA, cross-viewport, server image boots unprivileged | production build, service worker on, no room server to talk to, no security headers (GitHub Pages sets its own) |
| **Released images** (ghcr.io) | `mexemexe-game-web` and `-server`, multi-arch, pushed by digest and joined into one tag | pushing a `vX.Y.Z` tag | release workflow re-runs lint + unit suites + build and refuses a tag that disagrees with `package.json`; the browser/multiplayer gates ran on the commit before it was tagged | `.env` per deployment ([Environment variables](#environment-variables)); `MEXE_VERSION` pins which digest is deployed |

### Environment differences, on purpose

These are the behaviours that are *not* the same everywhere. Every one is a
decision, and each is enforced in code rather than by convention:

| Behaviour | Development | Production | Enforced by |
|---|---|---|---|
| Service worker | unregistered, so a stale cache cannot shadow the dev server | registered, cache keyed by version | `src/core/pwa.ts` |
| `MEXE_TEST_SEED` | allowed — it is how `verify:multiplayer` deals a known hand | **refuses to start** | `server/src/config.rs` |
| `/metrics` | open, `curl` it | 404 without `MEXE_METRICS_TOKEN`, bearer-gated with one | `server/src/main.rs` |
| Exception text in logs | kept (the operator is the developer) | dropped, only the error *class* survives | `error_fields` in `server/src/log.rs` |
| `MEXE_ALLOWED_ORIGINS` | optional | **required** — the server refuses to start on silence rather than let an omission pass for a decision | `server/src/config.rs` |
| Log level | `debug` | `info` | `server/src/config.rs` |
| Security headers | none (Vite preview) | CSP, nosniff, referrer and frame policy from `nginx.conf` | the `web` image |

The last row is worth knowing when a CSP question comes up: the browser suites
run against `npm run preview`, which sends no headers, so a CSP regression is not
something they can catch. `tests/deployment.test.ts` guards the header set, and
the policy itself was exercised against the built app under exactly those headers
([THREAT_MODEL.md](THREAT_MODEL.md) TM-15).

### Reproducing a production deployment

```bash
git checkout v1.11.0            # the tag is the truth; package.json agrees with it by gate
npm ci                          # the committed lockfile, never a fresh resolve
cp .env.example .env            # then fill it in; MEXE_VERSION pins the images
docker compose -f docker-compose.traefik.prod.yml up -d
curl -fsS https://<host>/health # protocol + uptime; the log's first line carries `build`
```

Nothing about a deployment is generated at deploy time except the TLS
certificate. There is no config service, no feature flags and no per-environment
build of the game other than `VITE_WS_URL`, which is baked in at image-build time
and documented in [SELF_HOSTING.md](SELF_HOSTING.md).

## Rollback

The client is a static directory and the server is stateless. Rollback is therefore
just deploying the previous artefacts:

1. **Client** — re-deploy the previous `dist/` (or check out the previous tag and rebuild).
   Hashed filenames mean old and new assets can coexist; players get the new `index.html`
   on their next load.
2. **Server** — redeploy the previous image/commit. On a source deployment, `docker compose
   up -d --build` after a `git checkout <previous-tag>`. On a released-image deployment,
   point `MEXE_VERSION` at the previous tag and `up -d` again (see `SELF_HOSTING.md`).
3. **Both together if the protocol version changed.** `PROTOCOL_VERSION` in
   `src/net/protocol.ts` is the coupling point: a client and server on different protocol
   versions refuse each other. Roll both, or neither.

There is no database and no migration to reverse. Matches in progress end on either
rollback; there is nothing else to restore.

### What a rollback does and does not reach

| | When it takes effect |
|---|---|
| A player opening the game fresh | immediately: navigations are network-first, so they get the rolled-back `index.html` and its assets |
| A player with the tab already open | when they accept the update banner, or open a new tab. The rolled-back worker installs and *waits* — an update, forward or back, never takes a match away mid-hand |
| A player mid-match online | after the match: the client keeps talking to the server it is connected to. If the rollback changed `PROTOCOL_VERSION`, that client is refused on its next frame and told to reload (`unsupported_version`) |
| The previous build's cache | deleted on activate, so nothing of the bad build survives the handover |

Rehearsed, not assumed: `e2e-pwa/update.spec.ts` serves a *lower* version to an
installed client and asserts the handover happens, the old cache keeps serving until
the player accepts, and only the rolled-back cache remains afterwards.

### Unsafe rollback conditions

Check these before rolling back, in this order:

1. **Did `PROTOCOL_VERSION` change between the two versions?** If yes, client and server
   must move together — a mismatch is refused by design
   ([ARCHITECTURE.md](ARCHITECTURE.md#compatibility-policy)). Rolling back one
   half alone takes online play down as surely as the bad release did.
2. **Did the save envelope version change?** Today it is `version: 1` and has never
   moved, so rollback is lossless. If a future release bumps it, a client that already
   wrote the newer envelope will read it back as unsupported and fall back to defaults —
   the player silently loses settings and cosmetics. That makes a save bump a
   **one-way door**: plan the rollback window before shipping it, not after.
3. **Did `public/assets/` change without a version bump?** Then the rolled-back build
   shares a cache name with the bad one and cached clients keep the bad assets. Bump the
   version for the rollback deploy too — a rollback is a release.
4. **Is the rolled-back image actually still available?** Released images are kept by
   digest; a rollback that depends on rebuilding from a tag needs that tag to build with
   today's toolchain.

### After a rollback

```bash
curl -fsS https://<host>/health                 # ok:true, and `protocol` is the value you expect
npm run verify:preview                          # the served client: assets resolve, no secrets
npm run verify:multiplayer:chromium             # two real clients against the rolled-back pair
```

Then read the server's first log line: `server_listening` carries `build`, which is the
answer to "is the rollback actually what is running" — an image tag is what you asked
for, not what booted.

## Verification commands

| Command                     | What it gates                                                        |
| --------------------------- | -------------------------------------------------------------------- |
| `npm run test`              | Unit + parity + live wire tests (Vitest) and Rust server unit/soak tests. |
| `npm run lint`              | `eslint` + `tsc --noEmit` + `cargo clippy -D warnings`.               |
| `npm run build`             | Type-check and production build.                                      |
| `npm run preview`           | Serves the built client on `:4173`.                                   |
| `npm run verify`            | Tests, lint, screenshot e2e, plus the console-error/FPS gate.         |
| `npm run verify:preview`    | Built-client smoke: assets resolve, no secrets in the bundle.         |
| `npm run verify:multiplayer`| Online 2P/3P/4P, reconnect/resync, illegal-move rejection, hand privacy. |
| `npm run verify:cross`      | Cross-viewport layout checks.                                         |
| `npm run verify:pwa`        | Offline boot, offline play and the update handover.                   |
| `npm run test:server`       | Rust server unit/soak tests + live WebSocket wire suites (fast inner loop). |

Release gate: `verify`, `verify:preview`, `verify:multiplayer` and `verify:pwa` must all pass,
with zero console errors and zero server stderr lines. `verify:multiplayer` here means the
three-engine form, not the Chromium-only PR variant — see [TESTING.md](TESTING.md).

## Known limits

- **Rooms are in-memory and single-process.** No horizontal scaling: two server instances
  do not share rooms, so any load balancer in front of them must pin a room's players to
  one instance, and a restart ends every match.
- **Online alpha scope.** No accounts, no ranked play, no chat, no spectators. Rooms are
  private by code or invite link unless the host lists one, alongside one FIFO casual
  matchmaking queue and in-room rematch.
- **Rate limiting is admission caps plus edge and per-source guards, not general
  throttling.** nginx refuses more than 100 r/s from one address (burst 300) and caps request
  bodies at 1 KB; the Traefik compose files apply a per-client limit to the page (100 r/s,
  burst 300) and to WebSocket handshakes (20 r/s, burst 40). The server keeps its global and
  per-IP connection caps, closes a looping client (`1008`), closes a connection after ten
  failed room-code guesses (also `1008`), bounds room creation per source per minute with
  `MEXE_MAX_ROOM_CREATES_PER_IP` (a create-then-drop loop is the only way to park rooms against
  `MEXE_MAX_ROOMS`, because leaving a room deletes an empty one), and caps full-state `resync`
  at five per connection per ten seconds. `MEXE_BANNED_IPS` refuses a named source entirely.
  A distributed abuser that stays under every one of those is not throttled further.
- **Per-address limits need `MEXE_TRUSTED_PROXY_HOPS` when the server sits behind a proxy.**
  `X-Forwarded-For` is client-settable, so it is ignored by default — trusting it unasked
  would turn every per-address limit into a no-op any abuser can spoof. Set the number of
  proxies in front of the server (`1` for the Traefik compose files, which already default to
  it) and the client address is read that many entries from the right of the header, with
  everything to its left treated as the client's own claim. This is sound **only** while the
  server's port is unreachable except through those proxies: a client that can connect
  directly appends whatever chain it likes. Left at `0` behind a proxy, every player shares
  the proxy's address and `MEXE_MAX_CONNECTIONS_PER_IP` / `MEXE_MAX_ROOM_CREATES_PER_IP`
  become second global caps — raise both, or accept that they no longer separate players.
- **Room codes are 5 characters from a 28-symbol alphabet** (~17.2M combinations), generated
  from the OS CSPRNG (`getrandom`) with rejection sampling and retried on collision, throttled to ten failed lookups per
  connection. Practical to brute-force only with a large, throttle-resetting connection farm;
  a per-IP failed-join counter is the next step if that ever shows up in practice. A room code
  is a public locator, never a credential — the session token (a CSPRNG v4 UUID) is the only
  thing that owns a seat.
- **Origin is a stated policy, never authentication.** Production must set
  `MEXE_ALLOWED_ORIGINS` to a list or to `*`. With a list, a browser page on any other origin
  is refused at the upgrade with `401`. A request with no `Origin` header at all is still
  accepted under either setting, because only browsers send one and requiring it would block
  non-browser clients while stopping nobody — anything that is not a browser can send any
  `Origin` it likes. `*` is therefore a real option, not a failure: it is the honest answer for
  a deployment reached through someone else's proxy.
- **No online results summary.** The win screen's per-player stats are local-only; the
  client never observes the other seats' turn history online, so the line is hidden rather
  than faked. Fixing it needs a protocol change.
- **Local play is untimed unless a Speed Mode is picked.** The setup screen offers Blitz (a fixed
  per-turn clock, four difficulties plus custom) and Tempo (a survival clock with its own powers);
  both are local and scene-owned. Online, the clock is always the server's: a room setting the host
  picks in the lobby, with `MEXE_DISCONNECT_GRACE_MS` seeding a new room's reconnect grace. See
  `docs/MULTIPLAYER.md` §7b and `docs/specs/speed-modes-timing.md`.
- **No persistence of any kind** — no accounts, no cloud saves, no server-side history.
