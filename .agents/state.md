# State

## Goal

Provide free-pi (freepi.ai) as a native provider in pi, omp, pi-bolt (one extension, shared
`~/.pi/agent/settings.json`) and opencode (static provider + the shared daemon) — GitHub device
login, quota/status commands, credit-code redemption (`/redeem`), an OpenAI-compatible API that
preserves ad billing, session rotation and exact-response caching, and per-model published
context/output limits — running safely beside every other loopback plugin on the box
(mistral-vibe 8790-8799, minimax-plan 8897, purge-pro 8474). Last commit: `b7b46b8`
(fix/ads-session-headers, pushed to `pageton/freepi-plugin`); working tree clean.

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

### Model auto-discovery (2026-12-11, verified)

`src/model-docs.ts` + `src/model-docs.snapshot.ts` replace `src/model-limits.ts`: the daemon now
reads the full compare table (limits, modalities, tools, reasoning, structured output, multiplier)
on startup and every 6 h, fail-open, and `/v1/models` publishes the facts in both legacy and
gateway-standard spellings. Verified: `npm test` 89/89, regressions 17/17,
`node scripts/update-model-docs.mjs --check` → current (32 models), and a live daemon restart
served `deepseek-v4.1-flash` with 1,048,576 / 943,718, text+image, all capabilities true.

### Bug-hunt fixes (2026-12-07, verified)

All 8 bug-hunt findings are fixed and verified: `npm test` **77/77**,
`node --test test/regressions/*.test.mjs` **17/17**.

- **BUG-1** `acquireSpawnLock` creates the data dir (`mkdir` recursive) before opening the lock —
  no more ENOENT on a fresh data dir (`src/runtime.ts`).
- **BUG-7** numeric env goes through `numEnv()` with range clamps (`src/config.ts`); `server.ts`
  imports `MAX_BODY_BYTES` from config instead of re-reading env.
- **BUG-2** cache hits re-run `StreamTransform` for SSE bodies (`src/server.ts`); `HASH_PREFIX`
  bumped to `v3` and the key scope now includes `baseUrl` (`src/cache.ts`, `createCtx` passes
  `scope: settings.baseUrl`).
- **BUG-3** parallel tool calls keep the finish reason's choice index (`src/repair.ts`).
- **BUG-4** `DaemonClient.request` honors the caller's `AbortSignal` (`src/api.ts`).
- **BUG-6** `quotaOrUnavailable` catches `quota()` throws (`src/index.ts`).
- **BUG-5** session rotation is single-flight via the `state.rotation` promise (`src/state.ts`).

Regression tests live in `test/regressions/` (17 tests) and are **not** in the `npm test` glob
(`test/*.test.mjs`); run them separately.

### Catalog refresh (2026-12-07, verified live)

- Live catalog: **31 models**; `/v1/models` and both hosts expose **11** by default
  (`showPremium=false`). The newly visible one is **`qwen4-35b-a3b`** (1M / 65,536).
- `src/model-limits.ts` — `MODEL_LIMITS_SNAPSHOT` re-captured from https://freepi.ai/models/compare:
  `deepseek-v4.1-flash` 384_000 output, `glm-5.3-flash` 131_072, `gpt-oss-20b` 117_964;
  added `amazon-ergo-1.0`, `glm-5.4`, `qwen-4-35b-a3b`; dropped `solar-mini-4` (page now prints
  "—", so it uses the 200k/32k legacy fallback).
- `NAME_SLUG_OVERRIDES` gained `"Amazon Ergo" → "amazon-ergo-1.0"`; `matchLimits` cannot bridge
  those two slugs (alphanumeric-exact). `Qwen 4 35B A3B` needs no override — the emoji is stripped
  and the punctuation-insensitive pass bridges `qwen-4-35b-a3b` to the real id.
- opencode: `node scripts/opencode-provider.mjs` now emits 11 models; both
  `~/.config/opencode/opencode.jsonc` and
  `~/projects/freepi-opencode-plugin/opencode.jsonc.example` patched from it (per-model `limit`
  refreshed; sibling test compares ids only, so numbers need the patch).
- hermes mirror: `~/projects/freepi-hermes-plugin/model_limits.py` snapshot and overrides match the
  TS values; parsing the live page with the Python parser shows zero drift.

### Model discovery (mechanism, 2026-12-11)

freepi.ai publishes **no JSON catalogue**; the authoritative source is the markdown mirror
`https://freepi.ai/models/compare.md` (the HTML page is an empty Next.js shell and parses to zero
rows). `src/model-docs.ts` owns it:

- `parseCompareTable()` (header-name keyed, not positional) yields `ModelDoc` rows with *tri-state*
  facts: `—` stays `null`, never `false`/`0`. Handles escaped `\~24x usage`, `🔥 Free Unlimited`
  (multiplier 0 + `freeUnlimited`), `1,048,576 tokens`, comma modality lists, and reasoning ladders
  (`Low, medium, high` = true).
- `ModelDocs` holds the snapshot with a 6 h TTL (`FREEPI_DOCS_REFRESH_MS`, clamped 60 s – 7 d),
  single-flight fetches, atomic swap only after a full parse, and fail-open semantics: a timeout,
  HTTP error or zero-row page keeps the previous snapshot and logs one stderr line.
- `lookup(id, displayName)` order: exact slug → dots/dashes-normalised → `DOC_ALIASES`
  (`amazon-ergo-1.0` → `amazon-ergo`, `mimo-v2.6-flash` → `mimo-v2-6-flash-xiaomi`) → normalised
  display name → alphanumeric-only key (rescues `qwen4-35b-a3b` vs "✨ Qwen 4 35B A3B").
- `Upstream` joins every `/client-version` row through `docs.lookup(...)`; `CatalogModel` carries
  `inputs/vision/tools/reasoning/structured` plus `contextWindow/maxOutput` (always present, null
  when unstated). The fetch is skipped unless `baseUrl === https://api.freepi.ai`, so tests and dev
  stubs stay network-free.
- `providerModels()` resolves facts as settings override → catalog/doc → legacy defaults
  (200_000 / 32_768 / `["text"]` / tools+reasoning+structured true / vision false).
- `/v1/models` adds `context_length`, `max_completion_tokens`, `architecture`, `capabilities`,
  `supported_parameters`, `pricing` next to the legacy `context_window`/`max_output_tokens`.
- `src/model-docs.snapshot.ts` is generated: `node scripts/update-model-docs.mjs` rewrites it from
  the live page; `--check` exits 1 when the page moved on. Never hand-edit the snapshot.
- `scripts/opencode-provider.mjs` fetches docs first and emits discovered `reasoning`,
  `attachment` (image input) and `tool_call`.

### Core (`src/`)

- `config.ts` (`numEnv`-validated env), `upstream.ts` (catalog, limits, completions, ads, bounded
  account reads), `token.ts`, `state.ts` (single-flight `rotation` promise), `cache.ts` (memory +
  shared disk tier, `HASH_PREFIX` v3, `baseUrl` in scope), `gravity.ts`, `settings.ts`,
  `visibility.ts`, `server.ts` (`/healthz`, `/v1/models`, `/v1/redeem`, SSE cache hits
  re-transformed), `model-limits.ts`, `api.ts` (`DaemonClient`, caller-signal-aware `request`,
  `assertOurServer`), `runtime.ts` (`ensureDaemon`, `resolveRuntime`, `effectiveSettings`,
  `saveAndApply`, lock dir creation), `format.ts`, `models.ts`, `repair.ts` (parallel tool calls
  keep `finishIndex`), `index.ts` (provider `freepi`, `/freepi` subcommands incl. redeem,
  `freepi_quota`/`freepi_redeem` tools, `quotaOrUnavailable` catches throws).
- Default-visible models: 11 via `visibility.ts` (4 free-flag + 7 allowance-spending).

### Daemon lifecycle (`scripts/serve.mjs`)

Exit codes: 0 clean shutdown or our daemon already answers; 1 foreign listener or startup failure.
`server.json` probed before binding; bind conflict disambiguated by `/healthz`; uncaught
exceptions/rejections remove state (pid-guarded) and exit 1. A live daemon on another port wins over
`settings.port`.

### Passthrough contract

429 `retry-after` passthrough; client-disconnect aborts the upstream turn; 10 min JSON / 60 min
stream deadlines → 504; stream idle watchdog → SSE `stream_idle_timeout` frame + `[DONE]`;
`reasoning_effort` clamped upstream-only (cache key untouched); starvation retry one rung lower
(non-stream only); SSE-shaped misses through `StreamTransform` (and hits too, since BUG-2).
An overloaded free route (`502/503 route_unavailable`) recovers once via `retryRoute()`
(src/state.ts): replay on the body's `suggested_model` when it differs from the requested model,
else pause `FREEPI_ROUTE_RETRY_MS` (default 2 s, 0–30 s) and replay unchanged; a failed replay
relays the ORIGINAL refusal. Session checks keep priority when a body could match both.

### Route failover (2026-12-25, verified)

Upstream's free-tier balancer answers `502 {"reason":"route_unavailable",
"suggested_model":"particle",…}` on an overloaded route; the plugin relayed it verbatim and the
host saw a dead turn. `suggestedRouteModel()` + `retryRoute()` in src/state.ts now spend one
bounded recovery (ad cycle + fresh turn id, spend-safe like the other single retries). A success
from the replay is cached under the ORIGINAL request key — same precedent as the starvation
retry. Verified: `npm test` 91/91; regression suite per-file plus
`test/regressions/route-unavailable.test.mjs` 5/5 (failover, pause-and-replay, bounded,
failed-replay relays original, non-route 502 untouched).

### Hosts (verified 2026-12-07)

- omp: dev link to this checkout; `omp models freepi` → `freepi (11)` with the refreshed numbers.
- opencode: static provider + runit service; `opencode models` lists all 11 freepi ids including
  `freepi/qwen4-35b-a3b`.
- hermes: `~/projects/freepi-hermes-plugin`; Python suite 6/6; live registration proven on the
  hostinger box earlier, not re-probed today.
- pi / pi-bolt: `pi-bolt install <dir> --approve`; registration verified earlier.

### Tests

`npm test` → **77 pass, 0 fail**. Regression suite `node --test test/regressions/*.test.mjs` →
**17 pass**. `test/models-limits.test.mjs`'s `PAGE` fixture is a capture of the live compare page; it
must be re-captured whenever the snapshot changes, or "shipped snapshot agrees with the captured page
rows" fails by design. Sibling suites: opencode 3/3, hermes 6/6. `scripts/*.mjs` are not covered by
`npm test` (hand-smoked).

## Blockers

- **Completions still return `unauthorized` upstream** — RESOLVED 2026-12-25: the ads-header
  mirror (`5ab49f5`) fixed it; a live `particle` turn through the restarted daemon returned 200.
- **Promo code geo gate survives a US exit** (carried): `not_redeemable`; eligibility likely stamped
  at signup. Remaining lever: redeem from the GitHub account the email addressed.
- **hermes registration unverified on this host** (carried): the Python plugin registers, but the
  live hermes binary has not been re-probed here since the limits mirror.
- **Upstream catalog dropped `deepseek-v4-flash`** (2026-11-29): seed fallback still lists it;
  harmless.

## Next actions

- Mirror the new facts into the sibling hosts when their config is regenerated:
  `node scripts/opencode-provider.mjs` → both opencode JSONC files (they now also carry
  `reasoning`/`attachment`/`tool_call`), and the hermes `model_limits.py` snapshot (still only
  context/output; it must be regenerated from `compare.md` separately).
- The regression suite in `test/regressions/` can be folded into the `test/` glob later if wanted;
  move the files rather than widening the glob.
- After a catalog or docs change: `node scripts/update-model-docs.mjs`, then
  `node scripts/update-model-docs.mjs --check` must print "snapshot is current".
- After any `src/` change that affects served behaviour: `sv restart freepi-loopback`, then check a
  fresh pid in `server.json` and a sample row from `GET /v1/models`.
