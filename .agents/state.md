# State

## Goal

Provide free-pi (freepi.ai) as a native provider in pi, omp, pi-bolt (one extension, shared
`~/.pi/agent/settings.json`) and opencode (static provider + the shared daemon) — GitHub device
login, quota/status commands, credit-code redemption (`/redeem`), an OpenAI-compatible API that
preserves ad billing, session rotation and exact-response caching, and per-model published
context/output limits — running safely beside every other loopback plugin on the box
(mistral-vibe 8790-8799, minimax-plan 8897, purge-pro 8474). Last commit: `70d46b2`.

## Architecture

One daemon per user, as a runit service (`freepi-loopback` → `node scripts/serve.mjs`). It owns the
loopback port, the upstream session id, the response cache, the ad cycle and the per-model limits
map, and publishes `{port, pid, startedAt, service}` atomically to `~/.freepi-plugin/server.json`.
Every host — omp, pi, pi-bolt, opencode — is a client: it reads that file and adopts the daemon only
when `GET /healthz` reports `service: "freepi-plugin"`; with nothing there the first host spawns the
daemon under `server.json.lock` and waits for the handshake.

Port is exact (`FREEPI_PLUGIN_PORT`, default 8473). No probing: opencode's provider block pins a
static `baseURL`, so a daemon on another port would leave the host talking to a stranger. A taken
port is a hard error naming the fix.

## Progress

### Per-model limits (2026-11-29, verified live)

- `src/model-limits.ts` — `MODEL_LIMITS_SNAPSHOT` (captured from
  https://freepi.ai/models/compare, equal to the live page at capture time), `parseLimitsTable()`
  (parse-only; throws on a page with zero parsable rows so the old map survives), `matchLimits()`
  (exact slug, then punctuation-insensitive; non-string ids → null, never throws).
- `Upstream.refreshLimits()` fetches the compare page hourly (10 s bound, only when
  `baseUrl === "https://api.freepi.ai"` so tests stay network-free); `refreshCatalog()` adopts the
  map in the background and stamps each `CatalogModel` with `contextWindow`/`maxOutput` (null when
  the page prints "—").
- `providerModels()` resolution: settings override ?? per-model published ?? legacy 200k/32k;
  seeds resolve against the snapshot the same way.
- `models.contextWindow` / `models.maxTokens` are now global overrides, default **null**. The old
  settings.json had persisted `200000/32768` as literal values; cleared to null (would have
  silently defeated per-model limits otherwise). `none|auto|null|""` clears via
  `/freepi config set`.
- `/v1/models` includes `context_window` / `max_output_tokens`.
- Name→slug edge cases pinned in `NAME_SLUG_OVERRIDES`: "MiMo V2.6 Flash (Xiaomi)" →
  `mimo-v2.6-flash`, "Qwen 3.7 Flash" → `qwen3.7-flash`.
- opencode: generator block carries per-model `limit`; both
  `~/projects/freepi-opencode-plugin/opencode.jsonc.example` and `~/.config/opencode/opencode.jsonc`
  patched to the live numbers (sibling test checks ids only).

### Core (`src/`)

- `config.ts` (env + paths + LIMITS_URL + turn deadlines), `upstream.ts` (catalog, limits,
  completions, ads, bounded account reads), `token.ts` (device login), `state.ts`, `cache.ts`
  (memory + shared disk tier), `gravity.ts`, `settings.ts`, `visibility.ts`, `server.ts`
  (`startServer`, `/healthz`, `/v1/models` with limits, `/v1/redeem`), `model-limits.ts`.
- `api.ts` — `DaemonClient` (`health`/`catalog`/`quota`/`applySettings`), `assertOurServer`.
- `runtime.ts` — `ensureDaemon` (connect-or-spawn under a 30 s lock), `resolveRuntime`,
  `effectiveSettings`, `saveAndApply`.
- `format.ts`, `models.ts` (`providerModels` — single source for host registration and
  `/v1/models`), `repair.ts` (vibe-spec transport hardening), `index.ts` (extension entry:
  provider `freepi`, `/freepi` subcommands incl. redeem, `freepi_quota`/`freepi_redeem` tools).
- Default-visible models: 10 via `visibility.ts`.

### Daemon lifecycle (`scripts/serve.mjs`)

Exit codes: 0 clean shutdown or our daemon already answers; 1 foreign listener or startup failure.
`server.json` probed before binding; bind conflict disambiguated by `/healthz`; uncaught
exceptions remove state (pid-guarded) and exit 1.

### Passthrough contract (unchanged)

429 `retry-after` passthrough; client-disconnect aborts the upstream turn; 10 min JSON / 60 min
stream deadlines → 504; stream idle watchdog → SSE `stream_idle_timeout` frame + `[DONE]`;
`reasoning_effort` clamped upstream-only (cache key untouched); starvation retry one rung lower
(non-stream only); SSE-shaped misses through `StreamTransform`.

### Hosts (verified)

- omp: reinstalled 2026-11-29 via `omp plugin uninstall freepi-plugin` +
  `omp plugin install ~/projects/freepi-plugin` (dev link — `src/` edits need only a restart);
  `omp models freepi` shows `freepi (10)` with the published per-model limits; completions through
  the daemon return 200 (ad cycle awaited).
- opencode: static provider + runit service; `opencode models` lists the freepi ids from the
  patched config (re-verified 2026-11-29).
- hermes: `~/projects/freepi-hermes-plugin`; live registration unverified (no `hermes` binary).
- pi / pi-bolt: `pi-bolt install <dir> --approve`; registration verified.

### Tests

`npm test` → **77 pass, 0 fail** (`node --test test/*.test.mjs`, no network, no credits).
New: `test/models-limits.test.mjs` (parser cells 5/6, dash rows skipped, slug overrides,
snapshot-vs-page agreement, per-model vs override vs fallback resolution, null round-trip through
`mergeSettings`, `matchLimits` fuzz cases). Sibling repo suite: 3/3.

Not covered by `npm test`: `scripts/*.mjs` (hand-smoked).

### Cache invariants (keep these)

- `drain()` returns `null` for `!src.cacheable`; key hashes the JWT, never embeds it.
- Index writes take `index.lock` (5 s wall-clock staleness); temp names carry pid + UUID.
- Trim before `writeDisk`; bodies unlinked only by `writeIndex`; tombstones timestamped.

## Blockers

- **Completions still return `unauthorized` upstream** (carried); quota and redeem authenticate
  fine with the same token — completion-scoped rejection.
- **Promo code geo gate survives a US exit** (carried): `not_redeemable` despite verified US
  egress; eligibility likely stamped at signup. Remaining lever: redeem from the GitHub account
  the email addressed.
- **hermes live registration unverified** — no `hermes` binary on this host.
- **Upstream catalog dropped `deepseek-v4-flash`** (2026-11-29): only 3 free models remain
  (particle, deepseek-v4.1-flash, glm-5.3-flash). Seed fallback still lists it; harmless.

## Next actions

- Regenerate the opencode provider block after a catalog change that affects ids or published
  limits, then patch both opencode JSONC files (generator prints only).
- After any `src/` change that affects served behaviour: `sv restart freepi-loopback`, then check
  a fresh pid in `server.json`.
- If `MODEL_LIMITS_SNAPSHOT` drifts from the live page (new models with numbers), the fetch path
  self-heals; only the snapshot needs re-capture.
