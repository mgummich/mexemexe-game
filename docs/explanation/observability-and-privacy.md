# Observability and privacy — MEXEMEXE!

How the deployment is monitored, and what it deliberately refuses to collect. The rule behind
every decision here is: **monitor the game and the service, not the player.** Data that does
not exist cannot leak, cannot be subpoenaed and cannot be breached.

For environment variables, deployment and troubleshooting see [OPERATIONS.md](../guides/operations.md);
for the container walkthrough see [SELF_HOSTING.md](../guides/self-hosting.md).

## What is collected

| Surface | What it holds | Where it lives |
| ------- | ------------- | -------------- |
| Server logs | One JSON line per event: `{ts, level, event, ...bounded fields}` | Container stdout/stderr only |
| `/metrics` | Aggregate process counters and gauges, no labels beyond a four-value `reason` | In memory, scraped |
| `/health` | `ok`, uptime, room count, connection count, queue size, protocol version | In memory |
| nginx | Errors only | Container stderr |
| Client play log | In-session gameplay counters | The player's own tab, in memory |

## What is never collected

Not redacted late — **never written in the first place**, or stripped centrally before any sink
sees it:

player names · email addresses · player or account IDs · room codes · reconnect tokens · auth
tokens · cookies · passwords or secrets · IP addresses · user-agent strings · location ·
device fingerprints · request or response bodies · raw WebSocket payloads · player-entered free
text · hidden game state · opponent hands · shuffle seeds · exception messages.

And no third-party tooling of any kind: no Google Analytics, no Meta pixel, no Hotjar, no
FullStory, no session replay, no fingerprinting, no behavioural analytics, no cross-session
identifier, no tracking pixel, no automatic gameplay-event upload. `tests/integration/no-telemetry.test.ts`
fails the build if any of that appears in `src/`, `public/` or `index.html`.

## IP addresses — the honest version

The server **does** process network addresses, briefly and in memory. It has to: the per-IP
connection cap (`MEXE_MAX_CONNECTIONS_PER_IP`) cannot work without counting connections per
address. The address is held as a key in a `Map` for exactly as long as that socket is open,
decremented on close, and deleted when the count reaches zero. It is never logged, never
exported in a metric, never written to disk and never leaves the process.

This is why the wording throughout is "not persisted" rather than "no personal data is
processed" — the latter would not be true.

## Server logs

Structured, level-gated, one JSON object per line (`server/src/transport/log.rs`). stdout carries `debug` and
`info`; stderr carries only genuine errors, so a non-empty stderr is always worth reading.
Nothing is written to disk by the application itself. The first line a process writes is
`server_listening`, which carries the `build` (the `package.json` version of the running code) —
after a deploy or a rollback, the running build is a fact worth having next to the failures. It
is in the log, not on the open `/health` endpoint, which still says nothing a stranger can
fingerprint the deployment with.

Privacy is enforced **inside the logger**, not at call sites, so a new call site cannot leak by
forgetting:

- **Sensitive-looking keys are redacted.** Any string under a key containing `name`, `token`,
  `ip`, `address`, `remote`, `agent`, `secret`, `password`, `auth`, `code`, `email`, `session`
  or `fingerprint` (case-insensitive substring) becomes `[redacted]`.
- **Free-form text keys are redacted outright.** A field named exactly `message`, `err`,
  `error`, `errors`, `stack`, `detail`, `details`, `payload`, `text` or `body` is dropped —
  matched exactly, so a bounded field like `messageType` still passes through.
- **Arrays and objects are collapsed to a size.** A hand, a meld list or a whole game view can
  never be serialized into a line; only `{length: n}` or `{keys: n}` survives.
- **Surviving strings are capped** at 200 characters.
- **Numbers always pass through**, which is why room codes appear only as `codeLength`.

### Exceptions are logged as a type, not as text

An exception or panic message is attacker- and player-influenced free text: a name, a room code or an
entire payload can end up inside one. Every error site therefore logs `error_fields(name, msg, config.mode)`
(`server/src/transport/log.rs`), which in production yields the error's *class* and nothing else:

```json
{"ts":"2026-01-01T00:00:00.000Z","level":"error","event":"message_handler_error","errorType":"RulesError"}
```

`errorType` is validated as a source-code identifier (`[A-Za-z][A-Za-z0-9_]{0,39}`); anything
not matching is reported as plain `Error` so runtime data in an error name can never smuggle
free text back into the line.

**In development the message is kept** (as `errorMessage`, still redacted and length-capped by
the logger), because there the operator is the developer. The mode comes explicitly from `config.mode`.

So the debugging path for a production throw is: read the `errorType` and the rate, then
reproduce locally or in staging, where the message and the stack are in front of you.
Production keeps the *rate* and the *type* — which is what
`mexemexe_message_handler_errors_total` alerts on — and discards the text.

## Metrics

`GET /metrics` on the server port, Prometheus text format. Every series is a process-wide
aggregate; there is no per-room, per-player, per-socket or per-request series, because one time
series per player *is* a tracking system however it is labelled.

| Metric | Type | Meaning |
| ------ | ---- | ------- |
| `mexemexe_connections_current` | gauge | Open WebSocket connections |
| `mexemexe_rooms_current` | gauge | Rooms held in memory |
| `mexemexe_connections_capacity_ratio` | gauge | Connections ÷ `MEXE_MAX_CONNECTIONS` |
| `mexemexe_rooms_capacity_ratio` | gauge | Rooms ÷ `MEXE_MAX_ROOMS` |
| `mexemexe_uptime_seconds` | gauge | Seconds since this process started serving |
| `mexemexe_heap_used_bytes` | gauge | Process heap in use |
| `mexemexe_resident_bytes` | gauge | Process RSS |
| `mexemexe_connections_total` | counter | Connections accepted |
| `mexemexe_connections_rejected_total` | counter | Refused by an admission cap — label `reason="global_cap"\|"ip_cap"\|"origin"\|"banned"` |
| `mexemexe_disconnects_total` | counter | Connections closed |
| `mexemexe_reconnects_total` | counter | Successful seat reconnects |
| `mexemexe_rooms_created_total` | counter | Rooms created |
| `mexemexe_games_started_total` | counter | Matches started |
| `mexemexe_games_finished_total` | counter | Matches that reached game over |
| `mexemexe_queue_current` | gauge | Players waiting in the casual queue — a count, never a roster |
| `mexemexe_queue_joins_total` | counter | Queue entries created |
| `mexemexe_queue_cancels_total` | counter | Queue entries cancelled by their player |
| `mexemexe_queue_timeouts_total` | counter | Queue entries that expired without a match |
| `mexemexe_matches_formed_total` | counter | Matchmade rooms allocated |
| `mexemexe_match_alloc_failures_total` | counter | Allocations that failed and returned the group to the queue |
| `mexemexe_message_handler_errors_total` | counter | Throws caught by the inbound handler |
| `mexemexe_socket_errors_total` | counter | Socket-level errors from the WebSocket layer |

**Label policy.** `reason`, drawn from a fixed four-value set (`global_cap`, `ip_cap`, `origin`, `banned`), is the only label in the whole
exposition — and `tests/integration/server/index.integration.test.ts` asserts exactly that by matching every
label in the rendered output against that set. A label may never carry a player ID or name, a
room code, an IP, a token, a user agent, a request or session ID, a URL, or an exception
message.

### Access

`/metrics` says nothing about any individual, but it does reveal load, so it is **not open by
default in production**:

| Mode | `MEXE_METRICS_TOKEN` | `/metrics` |
| ---- | -------------------- | ---------- |
| development | unset | Open — `curl` it with no setup |
| production | unset | **404.** The endpoint does not exist |
| production | set (≥16 chars) | Requires `Authorization: Bearer <token>` |

A refusal is a 404, not a 401, so an unauthenticated caller learns nothing about whether the
endpoint is there. The comparison is constant-time. A token shorter than 16 characters is a
fatal config error — protection that can be guessed is worse than none, because it reads as
protection.

`/health` stays open regardless: load balancers and the Docker healthcheck depend on it, and it
is six aggregate fields.

To run the monitoring profile, create both halves of the secret at once:

```bash
openssl rand -hex 32 | tee deploy/monitoring/metrics_token | sed 's/^/MEXE_METRICS_TOKEN=/' >> .env
openssl rand -hex 16 > deploy/monitoring/grafana_password
```

Prometheus reads `deploy/monitoring/metrics_token` (its config file cannot expand environment
variables, hence a file); the server reads `MEXE_METRICS_TOKEN` from `.env`. Both are
git-ignored.

## `/health`

```bash
curl http://localhost:8787/health
{"ok":true,"uptimeSec":142,"rooms":3,"connections":7,"queued":0,"protocol":12}
```

Six fields (`ok` plus five aggregate integers), all aggregate. No identifiers, no config dump, no
diagnostics. Any other path is a 404. The Docker healthcheck polls it every 30s.

## nginx

The static-game container ships `deploy/nginx.conf` with **`access_log off;`**. A default access log
line persists the client IP, the user agent, the referrer and the full request URL for every
asset fetch — personal data the game has no use for, accumulating by default.

Error logging stays on, at **`crit`** rather than the stock `error`. This matters: nginx writes
the client IP *and* the full request line into every error entry, and at the default level a
missing favicon counts as one — so leaving the default would have quietly persisted an IP per
404 through the back door. `crit` keeps the failures an operator must act on (worker, socket
and upstream failures; `emerg` config errors sit above it and are always logged) and drops the
per-request 4xx noise. Startup notices come from the main `deploy/nginx.conf` and are unaffected.

Verified by building the `web` image and requesting a URL carrying a canary query string and
user agent, plus a 404: the container log contains the startup notices and nothing else.

## Client diagnostics

`src/internal/platform/playlog.ts` is a session-scoped, in-memory ring buffer (2000 entries) of gameplay
counters — turns, draws, undos, rejection reasons. It:

- **never leaves the browser.** It has no `fetch`, no `WebSocket`, no `sendBeacon`, no upload
  path of any kind, and a test asserts so.
- **uses no storage.** No `localStorage`, no cookie, no `indexedDB`, no generated UUID — so
  there is no persistent diagnostic identifier and nothing survives a reload.
- **timestamps relatively.** `performance.now()` since module load, never a wall clock.
- **strips player-typed keys** (`name`, `playerName`, `token`, `sessionToken`) from anything a
  caller passes.
- **is bounded** — the oldest entry is dropped past the cap.
- **has an explicit lifecycle.** Two attachments, two owners: `main.ts` holds the
  app-lifetime one (`attachAppEvents`, orientation flips only), and `GameScene`
  holds the match-lifetime one (`attachMatch`), detached on scene shutdown with
  the rest of its subscriptions. A finished match therefore cannot record into
  the next one, and a reload cannot leave a second subscription behind
  (ARCH-007).

It is on by default because the results screen reads its per-player counters; `?playlog=0`
turns it off. A player can export it themselves from Settings → Advanced (it goes to the
clipboard) and choose to attach it to a bug report. Nothing exports it for them.

`window.__MEXE__.errors` is the other client-side buffer: the messages of uncaught errors and
rejected promises, kept in memory for the e2e suites and for a developer looking at a stuck tab.
It goes nowhere either — there is no reporting backend, and a failure never depends on one. It
is capped at 50 entries and drops a repeat of the message already on top, because the failure
worth reading is the first distinct one, not the thousandth copy of a throw that fires every
frame in a tab an installed PWA keeps open for days.

Player saves and settings are `localStorage` only; clearing site data resets them.

### The verification surface ships in production

`window.__MEXE__` (`src/internal/verification/debug-api.ts`) exists in the production
bundle, deliberately: the Playwright suites run against `dist/`, and a
verification surface that only exists in a dev build proves nothing about what
players get. It is a read surface over objects the product already owns
(ARCH-011), so the privacy question is only ever "what can it reach":

| Reachable | Not reachable |
|---|---|
| the local match state — the player's own game | any opponent hand: online it reads `OnlineSession.state()`, the redacted projection whose opponent cards are placeholders (INV-N2) |
| the play log and its export | the reconnect token, in `sessionStorage` under its own key and never surfaced here |
| rendered lobby/seat text, the connection notice, captured error messages | a replay of an online match — `replay()` returns `null` there, because a client-side replay of a redacted projection would be fiction |
| a handful of product actions (join, ready, COMPRAR) — the same paths a tap takes | any privileged action: every one goes through the server, which validates it exactly as it validates a tap |

So the surface is bounded by the client's own knowledge, and the client's own
knowledge is bounded by the server. Opening a console gains a player nothing
they could not already see, which is the property that makes shipping it
acceptable rather than convenient.

## Replay artifacts

A replay (`src/game-state/replay.ts`, captured with `window.__MEXE__.replay()`
or `npm run replay record`) is a reproduction input, not a diagnostic sink. It
is created only when a developer asks for one, is written only where that
developer writes it, and has no upload path — the same rule as the play log.

What a replay contains: a format version, the seed, the seat configuration
(`isAi`, and the fixed local names "Você"/"Dona Cida"/"Juninho"/"Bia"/"Seu Zé"),
the ordered actions as card **ids**, and a digest of the final state. What it
does not contain: player-typed text, room codes, tokens, timestamps, IP or
device data, or anything about an online opponent.

It does reveal the full deal for the match it describes, since the seed is the
deal. That is harmless offline — it is the reporter's own game — and is one
reason `replay()` returns `null` online: the client holds a redacted projection
there, and a client-side replay of a live multiplayer match would be both a
fiction and a privacy question nobody needs to answer. Server-side
reproduction, if it is ever built, starts from the dealt state: a live deal has
no seed.

### Replay, play log and save are three artifacts

Canonical comparison and storage boundaries live in [ARCHITECTURE.md](architecture.md#persistence):
preferences/progress/cosmetics persist in `localStorage` (`mexe-save`, never a raw `serializeGameState`
snapshot), deterministic replays (`src/game-state/replay.ts`) hold inputs with no wall-clock timing
and are exported only on explicit developer request, and the play log (`src/internal/platform/playlog.ts`) holds
in-memory session timing/counters with no raw player inputs. Do not merge them.

## Retention

| Data | Retention | Set where |
| ---- | --------- | --------- |
| Container logs (app + nginx) | 10 MB × 3 files per container, rotated | `docker-compose.yml` `logging:` |
| nginx access logs | **Disabled** | `deploy/nginx.conf` |
| Debug-level logs | Off in production (`LOG_LEVEL=info`) | `server/src/transport/config.rs` |
| Prometheus metrics | 30 days | `--storage.tsdb.retention.time=30d` |
| Client diagnostics | Session only, never uploaded | `src/internal/platform/playlog.ts` |
| Room and game state | Process lifetime — in memory, no database, no volume | `server/src/room/rooms.rs` |

There is no log shipping, no centralized log search and no Loki: with one service and bounded
container logs, `docker compose logs` answers every question a log index would, and a log index
would mean copying the same lines somewhere they live longer.

There is no tracing, no OpenTelemetry and no Tempo either. Nothing in this system is a
distributed call graph — it is one process holding rooms in a map.

## Monitoring stack

Optional and off by default:

```bash
docker compose --profile monitoring up -d     # Prometheus :9090, Grafana :3000
```

- `deploy/monitoring/prometheus.yml` — scrapes `mexe-server:8787/metrics` every 30s. Nothing else.
- `deploy/monitoring/alerts.yml` — the alerts below.
- `deploy/monitoring/dashboard.json` — one Grafana dashboard, auto-provisioned: up/uptime, capacity,
  memory, connections, rooms, connect/disconnect/reconnect rate, errors, matches, refusals.
  There is deliberately no player-level panel; the metrics carry no labels that would allow one.

Grafana reads its admin password from `deploy/monitoring/grafana_password` via
`GF_SECURITY_ADMIN_PASSWORD__FILE` — there is deliberately no `admin` default to forget about,
and it refuses to start if the file is missing. A single-host deployment can skip both
containers entirely and read `/health` and `/metrics` directly.

### Alerts

Each one means a human should look now.

| Alert | Fires when |
| ----- | ---------- |
| `ServerDown` | `/metrics` unscrapeable for 2 minutes |
| `ServerRestarting` | Uptime keeps resetting — crash loop; every restart ends every match |
| `MessageHandlerErrors` | Inbound handler throwing above a trickle for 10 minutes |
| `SocketErrors` | Socket-level errors elevated for 10 minutes |
| `DisconnectStorm` | Disconnect rate far above connect rate — sessions being dropped |
| `ConnectionsRejected` | An admission cap is refusing connections |
| `CapacityNearLimit` | Connection or room capacity above 80% |
| `MemoryGrowth` | Heap climbing steadily for hours — state is bounded, so this is a leak |

Nothing alerts on an individual player's behaviour.

## Debugging workflow

Deliberately, production logs will not tell you *what* an error said. The path is:

1. **Is it the service or a change?** `/health` — low `uptimeSec` means a restart, and rooms
   are in-memory, so a restart ends matches.
2. **What is the shape of the failure?** `/metrics`, or the Grafana dashboard: which counter is
   climbing, and since when. `errorType` in the stderr line names the error class.
3. **Reproduce it off production.** `LOG_LEVEL=debug` locally or in staging adds room lifecycle
   lines and gives you the real stack on the console.
4. **Ask the player for their play log** if it is client-side — Settings → Advanced copies it
   to the clipboard, and it contains no names or tokens.

If step 3 is repeatedly impossible for some class of failure, add a **bounded, predefined**
error code to the log line at the throw site. Do not widen the logger.
