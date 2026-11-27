# State

## Goal

Provide free-pi (freepi.ai) as a native provider in pi, omp, pi-bolt (one extension, shared
`~/.pi/agent/settings.json`) and opencode (static provider + the shared daemon) — GitHub device
login, quota/status commands, an OpenAI-compatible API that preserves ad billing, session rotation
and exact-response caching — and run safely beside every other loopback plugin on the box
(mistral-vibe 8790-8799, minimax-plan 8897, purge-pro 8474). Last commit: `098af71`.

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
- `repair.ts` — the vibe-spec transport hardening, ported and dependency-free: `sseJson`/`sseFrame`
  (every SSE frame ASCII-escaped so a transport that decodes each chunk alone cannot split a
  multi-byte character), `ToolAccumulator` + `StreamTransform` (tool-call argument deltas buffered
  and re-emitted as ONE complete `tool_calls` frame, finish chunk held to the end, upstream's
  `finish_reason` preserved), `isCompleteJson`/`repairJson` (a truncated argument string is closed
  with the pending quote + owed closers, adopted only when it parses), `REASONING_EFFORTS`/
  `clampReasoning`/`nextLowerEffort` (`minimal` and out-of-range values map onto the weakest
  supported level), `isStarved` (`length` + no text + no tool call).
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
- Stream idle watchdog (`STREAM_IDLE_MAX_MS`, `FREEPI_STREAM_IDLE_MS`, default 300 s): the timer
  resets on every upstream chunk; on expiry the upstream signal aborts and the client response is
  ended WITH an SSE `error` frame (`code: "stream_idle_timeout"`) plus `[DONE]` — `res.destroy()`
  would discard the unflushed frame, so the host must see a terminated turn, not a bare close.
- `reasoning_effort` is clamped on the UPSTREAM copy only (`state.ts` `clampUpstreamBody`); the
  client's request text and therefore the cache key are untouched. `minimal` → weakest level.
- Starvation recovery: a NON-stream reply with `finish_reason: "length"`, empty content and no tool
  call is retried ONCE at `nextLowerEffort` with a fresh turn id (own awaited ad cycle). An SSE
  reply is never retried — its bytes may already have left. No lower rung (`low`) → no second
  spend. If the retry errors, the first starved-but-valid body is replayed.
- A miss whose upstream content-type is `event-stream` goes through `StreamTransform`; cached
  responses and JSON misses stream through unchanged.

### Scripts

- `serve.mjs` — the daemon. `quota.mjs` — `server.json` → `DaemonClient.quota`, or `quotaView` with
  no binding; no port probing. `login.mjs`, `opencode-provider.mjs`, `probe-context.mjs`,
  `probe-billing.mjs` — unchanged in intent.

### Hosts (verified)

- omp: linked via `omp plugin link`; `omp models` shows `freepi (10)`; completions through the
  daemon return 200 (ad cycle awaited, no `ads_required`).
- opencode: static provider block + runit service; `opencode models` lists 10 ids. The canonical
  opencode integration now lives in `~/projects/freepi-opencode-plugin` (module-evaluation plugin,
  adopt-or-spawn, JSONC-safe `install.sh` with post-merge validation, `/freepi-quota`); its
  `opencode.jsonc.example` is kept in sync by its own test suite, and `scripts/opencode-provider.mjs`
  here only generates the block.
- hermes: `~/projects/freepi-hermes-plugin` (standalone Python, adopts the same daemon, side proxy
  8474). Packaged and documented; live registration unverified — no `hermes` binary on this box.
- pi / pi-bolt: `pi-bolt install <dir> --approve`; provider/tool registration verified.

### Tests

`npm test` → **62 pass, 0 fail** (`node --test test/*.test.mjs`, no network, no credits).

- `test/repair.test.mjs` (new, 7 cases — vibe-spec transport): ASCII-encoded frames round-trip CJK;
  fragmented tool-call deltas reassemble into one complete call before the finish chunk; truncated
  arguments are repaired into parseable JSON with upstream's `length` preserved; `reasoning_effort`
  clamping (`minimal`/out-of-range → `low`, in-range stands) proven on the upstream POST body;
  starved turn retried exactly once at one rung lower with a fresh `x-turn-id`; starved at the floor
  stays ONE POST; a silently stalled stream is terminated with `stream_idle_timeout` and keeps the
  bytes delivered before the stall.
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

- **Live credential expired upstream.** The stored JWT (`~/.freepi-plugin/token`, structurally valid,
  `exp` 2027) is rejected by `api.freepi.ai` with `{"code":"unauthorized"}` on completions, so no
  end-to-end turn or real stream could be smoke-tested after this change. Everything else is verified
  by `test/repair.test.mjs` over real HTTP against a mock upstream. Fix: `node scripts/login.mjs`
  (interactive GitHub device flow), then re-run the smoke.
- **hermes live registration unverified** — no `hermes` binary on this host.

## Next actions

- Regenerate the opencode provider block (`node scripts/opencode-provider.mjs`) after a free-pi
  catalog change or a `settings.port` change.
- After any `src/` change that affects served behaviour: `sv restart freepi-loopback`, then check a
  fresh pid in `server.json`.
