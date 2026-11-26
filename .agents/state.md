# State

## Goal

Provide free-pi (freepi.ai) as a native provider in pi, omp, pi-bolt (one extension, shared
`~/.pi/agent/settings.json`) and opencode (static provider + the shared daemon) — with GitHub device
login, quota/status commands, and an OpenAI-compatible API that preserves ad billing, session
rotation, and exact-response caching. Hardened to the standard of `~/projects/mistral-vibe`.

## Architecture

One daemon per user. `scripts/serve.mjs` owns the loopback port, the upstream session id, the
response cache and the ad cycle; it publishes `{port, pid, startedAt, service}` to
`~/.freepi-plugin/server.json`. Every host — omp, pi, pi-bolt, opencode — is a client: it reads that
file, verifies `GET /healthz` reports `service: "freepi-plugin"`, and reuses the daemon; with nothing
there the first host spawns the daemon under `server.json.lock` and waits for the handshake.

Port is exact (`FREEPI_PLUGIN_PORT`, default 8473). No probing: opencode's provider block pins a
static `baseURL`, so a daemon that drifted onto another port would leave the host talking to a
stranger. A taken port is a hard error naming the fix (change `settings.port`, regenerate the block).

## Progress

### Core (`src/`)

- `config.ts` (env + paths + turn deadlines), `upstream.ts` (catalog, completions, ads, bounded
  account reads), `token.ts` (device login, token file), `state.ts` (session lifecycle, quota view,
  awaited ad cycle), `cache.ts` (exact-response cache: memory + shared disk tier), `gravity.ts` (ad
  pixel), `settings.ts`, `visibility.ts`, `server.ts` (`startServer`, HTTP, `/healthz`).
- `api.ts` — `DaemonClient` (`health`/`catalog`/`quota`/`applySettings`), `ServerState`,
  `assertOurServer`/`NotOurServer`, `readServerState`, `clearServerState`.
- `runtime.ts` — `ensureDaemon` (connect-or-spawn under a lock), `effectiveSettings`,
  `saveAndApply`, `writeServerState`, `removeServerState`, `Daemon`.
- `format.ts`, `models.ts` (`providerModels` — single source for host registration and `/v1/models`).
- `index.ts` — pi/omp extension entry: provider `freepi`, `/freepi`
  (`quota|models|config|settings|login|server|help`), `freepi_quota` tool, `session_start` notice.
- Default-visible models: 10 (4 free + 6 allowance-charged), via `visibility.ts`.

### Daemon lifecycle (`scripts/serve.mjs`) — 2026-11-26

Exit codes: **0** clean shutdown *or* a daemon of ours already answers (this copy is redundant, so a
supervisor restart is a no-op rather than a crash loop); **1** foreign listener on the port, or
startup failure.

- Before binding, `server.json` is probed for a live daemon anywhere: a running daemon wins over the
  configured port (exit 0, naming its pid), so changing `settings.port` cannot start a second daemon.
- Bind conflict is disambiguated by probing `/healthz`, not by trusting `server.json`: our daemon →
  exit 0 naming its pid; anything else → hard error; a predecessor still draining after `sv restart`
  → retried for 2.5 s before giving up.
- `uncaughtException` and `unhandledRejection` both remove state (pid-guarded) and exit 1.
- `SIGINT`/`SIGTERM`/`SIGHUP` share one idempotent `stop()`; the state file is removed only when its
  recorded pid is ours, so a successor's claim survives a restart.

### Scripts

- `serve.mjs` — the daemon (above); runs as runit service `freepi-loopback`.
- `quota.mjs` — reads `server.json` → `DaemonClient.quota` for the live process; without a daemon it
  computes `quotaView(createCtx(...))` in-process, binding nothing. No port probing. Fixed
  2026-11-26: it still imported `ensureServer`/`PORT_ATTEMPTS` and died at import.
- `login.mjs`, `opencode-provider.mjs`, `probe-context.mjs`, `probe-billing.mjs` — unchanged in intent.

### Hosts (verified)

- omp: linked; `omp models` shows `freepi (10)` at 200K/33K; `omp -p --model
  freepi/deepseek-v4.1-flash` answers through the daemon (ad cycle awaited, no `ads_required`).
- opencode: static provider block + runit service; `opencode models` lists 10 ids.
- pi / pi-bolt: `pi-bolt install <dir> --approve`; provider/tool registration verified.

### Tests

`npm test` → **55 pass, 0 fail** (`node --test test/*.test.mjs`, ~9 s, no network, no credits).

- `test/plugin.test.mjs` — fake host: provider shape and model list, `/freepi *` commands, config
  get/set/unset/reset/path/help, interactive menu, completions, `freepi_quota` tool, oauth refresh,
  `session_start` nudge, provider-vs-API model agreement, cold-catalog fallback, ad-before-completion
  ordering. `test.after` kills the spawned daemon and removes `server.json`.
- `test/server-auth.test.mjs` / `server-guards.test.mjs` — bearer handling, foreign Origin/Host 403,
  413 with drained body, 400 bad JSON, 504 on a stalled upstream, 404 routing, 429 retry-after
  passthrough (added 2026-11-26).
- `test/session.test.mjs`, `test/cache-*.test.mjs` (8 files), `test/server*.test.mjs`,
  `test/settings.test.mjs`.

Not covered by `npm test`: `scripts/*.mjs`. Each was smoke-run by hand; any export rename in `src/`
must be `grep`'d across `scripts/` too.

### Mistral-vibe alignment audit — 2026-11-26

Probed against the loopback coexistence contract: spawn safety, port ownership by service
string, healthz purity, failure classification, retry-after passthrough, client-gone replay
abort. One defect found and fixed (429 `retry-after` dropped on the miss path — see
memory.md); regression test added. Live coexistence verified: freepi daemon answers 8473
(`node scripts/serve.mjs`), mistral-vibe 8790, no spawn chains from current code.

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
- Commit the working tree (daemon refactor, hardening pass, this lifecycle fix) when asked.
