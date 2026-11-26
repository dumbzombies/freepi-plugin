# State

## Goal

Provide free-pi (freepi.ai) as a native provider in pi, omp, pi-bolt (one extension, shared
`~/.pi/agent/settings.json`) and opencode (static provider + the shared daemon) — GitHub device
login, quota/status commands, an OpenAI-compatible API that preserves ad billing, session rotation
and exact-response caching — and run safely beside every other loopback plugin on the box
(mistral-vibe 8790-8799, minimax-plan 8897, purge-pro 8474). Last commit: `8369f01`.

## Architecture

One daemon per user, as a runit service (`freepi-loopback` → `node scripts/serve.mjs`). It owns the
loopback port, the upstream session id, the response cache and the ad cycle, and publishes
`{port, pid, startedAt, service}` atomically to `~/.freepi-plugin/server.json`. Every host — omp, pi,
pi-bolt, opencode — is a client: it reads that file and adopts the daemon only when `GET /healthz`
reports `service: "freepi-plugin"`; with nothing there the first host spawns the daemon under
`server.json.lock` and waits for the handshake.

Port is exact (`FREEPI_PLUGIN_PORT`, default 8473). No probing: opencode's provider block pins a
static `baseURL`, so a daemon on another port would leave the host talking to a stranger. A taken
port is a hard error naming the fix.

## Progress

### Core (`src/`)

- `config.ts` (env + paths + turn deadlines), `upstream.ts` (catalog, completions, ads, bounded
  account reads), `token.ts` (device login, token file), `state.ts` (session lifecycle, quota view,
  awaited ad cycle), `cache.ts` (exact-response cache: memory + shared disk tier), `gravity.ts` (ad
  pixel), `settings.ts`, `visibility.ts`, `server.ts` (`startServer`, HTTP routes, `/healthz`).
- `api.ts` — `DaemonClient` (`health`/`catalog`/`quota`/`applySettings`), `ServerState`,
  `assertOurServer`/`NotOurServer` (service-string match), `readServerState`, `clearServerState`.
- `runtime.ts` — `ensureDaemon` (connect-or-spawn under a 30 s lock), `resolveRuntime`
  (`FREEPI_PLUGIN_RUNTIME` → PATH bun → PATH node; never `process.execPath`; `OMP_*` env stripped
  from the child), `effectiveSettings`, `saveAndApply`, `writeServerState`, `removeServerState`.
- `format.ts`, `models.ts` (`providerModels` — single source for host registration and `/v1/models`).
- `index.ts` — extension entry: provider `freepi`, `/freepi`
  (`quota|models|config|settings|login|server|help`), `freepi_quota` tool, `session_start` notice.
- Default-visible models: 10 (4 free + 6 allowance-charged), via `visibility.ts`.

### Daemon lifecycle (`scripts/serve.mjs`)

Exit codes: **0** clean shutdown *or* a daemon of ours already answers (redundant copy, so a
supervisor restart is a no-op); **1** foreign listener or startup failure.

- `server.json` is probed before binding: a live daemon wins over the configured port (exit 0).
- Bind conflict is disambiguated by `/healthz`, not by the state file; a draining predecessor is
  retried for 2.5 s.
- `uncaughtException`/`unhandledRejection` remove state (pid-guarded) and exit 1; signals share one
  idempotent `stop()`.

### Passthrough contract

- `retry-after` from an upstream 429 travels `CacheSource.headers` → `CacheRun.headers` → miss
  `writeHead` (2026-11-26). Only `ok` responses are cached, so hits never need it.
- Client disconnect aborts the upstream turn through the shared `AbortSignal`; a session-rotation
  replay carries the same signal, so a gone client never leaves a billed send open.
- Turn deadlines: 10 min JSON / 60 min stream → 504; account reads 20 s.

### Scripts

- `serve.mjs` — the daemon. `quota.mjs` — `server.json` → `DaemonClient.quota`, or `quotaView` with
  no binding; no port probing. `login.mjs`, `opencode-provider.mjs`, `probe-context.mjs`,
  `probe-billing.mjs` — unchanged in intent.

### Hosts (verified)

- omp: linked via `omp plugin link`; `omp models` shows `freepi (10)`; completions through the
  daemon return 200 (ad cycle awaited, no `ads_required`).
- opencode: static provider block + runit service; `opencode models` lists 10 ids.
- pi / pi-bolt: `pi-bolt install <dir> --approve`; provider/tool registration verified.

### Tests

`npm test` → **55 pass, 0 fail** (`node --test test/*.test.mjs`, ~9 s, no network, no credits).

- `test/plugin.test.mjs` — fake host: provider shape, model list, commands, config actions,
  interactive menu, quota tool, oauth refresh, `session_start` nudge, provider-vs-API agreement,
  cold-catalog fallback, ad-before-completion ordering.
- `test/server-auth.test.mjs` / `server-guards.test.mjs` — bearer handling, foreign Origin/Host 403,
  drained 413, 400 bad JSON, 504 stalled upstream, 404 routing, 429 `retry-after` passthrough.
- `test/session.test.mjs`, `test/cache-*.test.mjs` (8 files), `test/server*.test.mjs`,
  `test/settings.test.mjs`.

Not covered by `npm test`: `scripts/*.mjs` (hand-smoked; `grep` them when renaming `src/` exports).

### Alignment audit — 2026-11-26

Probed against the mistral-vibe loopback contract: spawn safety, port ownership by service string,
healthz purity (40 ms with a hung catalog), failure classification (no token → 401 `no_token`, zero
upstream calls; 429/500 pass through uncached), retry-after passthrough, client-gone replay abort.
One defect found and fixed (see above). Live coexistence verified: freepi 8473, mistral-vibe 8790,
one state file each, no spawn chains from current code.

### Cache invariants (keep these)

- `drain()` returns `null` for `!src.cacheable`; followers re-fetch.
- `key(body, scope)` hashes the JWT; never embeds it.
- Index rewrites take `index.lock` (5 s **wall-clock** staleness); temp names carry pid + UUID.
- Trim happens before `writeDisk`; bodies are unlinked only by `writeIndex` for entries it drops.
- Tombstones are timestamped and cleared after the write that reflects them.
- `loadDisk()` unlinks expired bodies.

## Blockers

None.

## Next actions

- Regenerate the opencode provider block (`node scripts/opencode-provider.mjs`) after a free-pi
  catalog change or a `settings.port` change.
- After any `src/` change that affects served behaviour: `sv restart freepi-loopback`, then check a
  fresh pid in `server.json`.
