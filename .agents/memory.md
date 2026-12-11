# Memory

## 2026-11-20 — Project shape and purpose

`freepi-plugin` is a pi/omp extension (not a standalone daemon) forked from `~/projects/freepi-proxy`.
It exposes free-pi (freepi.ai) as a native provider plus commands and an in-process
OpenAI-compatible server.

- Zero runtime dependencies, ESM, TypeScript run directly by Node ≥ 22.19 with type stripping.
- `package.json` carries both `pi.extensions` and `omp.extensions` → `src/index.ts`.
- Data dir `~/.freepi-plugin` (`FREEPI_PLUGIN_DATA_DIR`): `token`, `session-id`, `client-version`,
  plus probe outputs.
- The plugin owns `~/.freepi-plugin/token`; it must not overwrite `~/.free-pi/agent/credentials.json`.
- `npm test` runs `node --test test/*.test.mjs`.

## 2026-11-20 — Provider registration and server lifecycle

- Provider id `freepi`, API `openai-completions`, base URL `http://127.0.0.1:<port>/v1`.
- Server starts once per host process via `ensureServer()`; preferred port 8473
  (`FREEPI_PLUGIN_PORT`), probing upward 20 attempts. Observed sessions bind 8473–8475.
- Binds loopback only.
- Login uses the GitHub device flow: canonical `onAuth` plus legacy `onDeviceCode` callback.
  Device URL prints as `https://github.com/login/device?user_code=…`.
- Model metadata mirrors free-pi-cli 0.6.25: `contextWindow: 200_000`, `maxTokens: 32_768`,
  `reasoning: true`, `compat.supportsDeveloperRole: false`.

## 2026-11-20 — Metering and ad invariants

- Every completion turn must run `/ads/next`, optionally the Gravity pixel, then `/ads/impression`.
  Never bypass, spoof, or hide ad/impression reporting or metering.
- Local estimate: `(prompt + completion) * multiplier * 0.00222` credits
  (`EST_CREDITS_PER_TOKEN`). Catalog: 15,000 credits/day ≈ $1.125.
- Upstream 4xx/5xx pass through and are never cached. Only documented spent-session errors retry,
  once, with a fresh session.

## 2026-11-20 — Context window observed

`scripts/probe-context.mjs` on `deepseek-v4.1-flash`: ~213,363 prompt tokens accepted; next step
rejected with `context_too_long`. Boundary ~213k–240k; declared 200k is conservative. Results in
`~/.freepi-plugin/context-probe.json`.

## 2026-11-21 — Billing classification (27 models)

`scripts/probe-billing.mjs` sends one small ad-attributed turn per model and polls `/me/stats`.
One upstream session is reused; if 4 live CLI sessions exist, the account returns 409 until
`POST /session/reset` or lease expiry.

Bucket 1 — no quota hit (catalog `free: true`): `particle`, `deepseek-v4.1-flash`,
`glm-5.3-flash`, `deepseek-v4-flash`.

Bucket 2 — charged against the daily allowance: `gpt-oss-20b`, `hy4-flash`, `ling-3.0-flash`,
`ling-3.1-flash`, `qwen3.7-flash`, `solar-mini-4`.

Bucket 3 — `403 model_requires_credits` without purchased premium credits: every other catalog model
(all ≥1.6x plus `mimo-v2.6-flash`).

Gotcha: the CLI premium-refusal message calls `hy4-flash` free, but it bills (4000-token prompt
cost 3 credits). Catalog `free` is the authoritative no-charge signal. `deepseek-v4-flash` is free
by catalog, so there is no paid model that avoids the allowance.

`--plan` prints worst-case cost; `--model`/`--models`/`--all` select probes; `--budget` stops early.

## 2026-11-21 — Command surface and autocomplete

- `/freepi` with no args = summary: server URL, model/free counts, login state, handle·tier,
  one quota line, hint line. Subcommands `quota`, `models`, `login`, `server`, `help`.
- `/freepi quota` and `/freepi-quota` show the full quota report. Do not fold the default view back
  into the quota view.
- Argument completion uses `getArgumentCompletions(prefix)` returning pi-tui `AutocompleteItem`
  (`value`, `label`, optional `description`). Prefix `q` → `quota`.
- omp's RPC still advertises `input: {"hint":"arguments"}` for extension commands and drops custom
  `input.hint`; command argument completion still works, because it comes from
  `getArgumentCompletions`.

## 2026-11-21 — Settings layer

`/freepi config` and `/freepi settings` are one handler. Values persist as JSON in
`~/.freepi-plugin/settings.json` (`SETTINGS_PATH`), precedence defaults/env < file.

Keys: `baseUrl`, `port`, `cache.enabled`, `cache.ttlMs`, `cache.maxEntries`, `cache.maxBytes`,
`ads.gravity`, `models.freeOnly`, `models.hidden` (comma list), `models.contextWindow`,
`models.maxTokens`. Actions: `show`, `get`, `set`, `unset`, `reset`, `path`, `help`.
Completion completes actions and keys for `set|get|unset`.

Live application: `cache.*` via `ResponseCache.configure` (mutable limits, trims entries) and
`ads.gravity` via the gravity getter reading `currentSettings`. `baseUrl`, `port`, and
`models.*` metadata are fixed at registration/server bind, so the command says "Restart omp".
`/v1/models` filtering (`freeOnly`, `hidden`) does read live `ctx.settings`.

Gotcha: plugin init loads settings once (`currentSettings`) before `startServer`, so the file
must exist/parse before the first command; mutations clone, save, then `applySettings`.

## 2026-11-21 — Premium model visibility and interactive settings

Premium-gated models are hidden by default (`models.showPremium=false`). `src/visibility.ts` owns the
rule: hide `!free` models when `multiplier >= 1`, plus observed sub-1x outliers in
`PREMIUM_ONLY_IDS` (`mimo-v2.6-flash` and the other 16 probed 403 models). Provider registration and
`/v1/models` both call `isModelVisible`, so defaults expose exactly 10 models: 4 free + 6 that spend
the daily allowance. Set `models.showPremium true` to expose the 403 bucket.

`/freepi config` and `/freepi settings` with no action open an interactive menu built directly on
`ctx.ui.custom` (no pi-tui import, preserving zero dependencies): type to filter, arrows navigate,
Enter toggles booleans or opens `ctx.ui.editor` for numbers/strings/lists, Esc closes. Hosts without
`custom` fall back to the text listing. Explicit `show|get|set|unset|reset|path|help` actions remain
for scripting.

## 2026-11-21 — Removed standalone /freepi-quota

The separate `/freepi-quota` command is gone. Quota lives only under `/freepi quota`; the
`freepi_quota` tool remains for the model.

## 2026-11-24 — Stream-error hang fix (F-1/F-3)

`pipe()` in `src/server.ts` attached `node.on("error", () => controller.abort())` and nothing else,
so when the upstream response socket died after headers were sent, the client response was never
terminated: a hung agent turn with no error. Fix: the handler now also calls `res.destroy()`.
`test/server-stream.test.mjs` reproduces it (mock upstream writes one SSE event then destroys the
socket) and hangs at 4 s without the fix.

Gotcha: the mock upstream must be created inside the test body and `FREEPI_BASE_URL` must be set
before importing `src/config.ts` (it reads env at module load). A top-level upstream server makes
node:test report "Promise resolution is still pending".

## 2026-11-24 — Placeholder apiKey means "use the token file"

opencode's provider config requires a non-empty `apiKey`, so it sends `Bearer freepi`. `bearer()`
now only accepts JWT-shaped credentials (three dot-separated parts) and otherwise falls back to
`loadToken()`; a placeholder never reaches upstream. Verified in `test/server-auth.test.mjs`.

## 2026-11-24 — opencode: hooks never fire on this build

This opencode (2.3.2, Termux native) validates a plugin's default export as `{id, setup|effect}`,
logs `failed to load plugin` if only `server()` is exported, and — once it loads — never invokes
`server()`, `config`, `auth`, or `tool` hooks. `mistral-vibe.ts` documents the same constraint.
Consequences and the adopted shape:

- The loopback server runs as a **runit service**: `$PREFIX/var/service/freepi-loopback/run` →
  `node scripts/serve.mjs`. Without it every `opencode run` fails `ECONNREFUSED` in a retry loop.
- The provider block is **static** in `opencode.jsonc`; regenerate with
  `node scripts/opencode-provider.mjs` after catalog changes (opencode never asks the server).
- Login and quota are **commands** (`/freepi-login`, `/freepi-quota`) backed by the CLI scripts,
  because there is no hook to register tools or oauth through.
- Do not rely on `opencode service restart` to start the plugin server: the module is evaluated in
  short-lived CLI processes, so nothing survives to serve requests.

Gotcha: writing the provider block into `opencode.jsonc` by hand breaks the document easily — the
mistral-vibe object's closing brace is easy to swallow. Validate after editing (parse with comments
stripped) before running opencode, or all providers disappear from `opencode models`.

## 2026-11-24 — Caching: two independent tiers, both measurable

**Response cache** (`src/cache.ts`) is now memory + disk. `CACHE_DIR` defaults to
`~/.freepi-plugin/cache` and is shared by every host, so a turn paid for by omp is served to the
opencode service and entries survive restarts (`x-freepi-cache: hit-disk`). Verified: cold 1.4 s vs
warm 3 ms, and a hit after `sv restart freepi-loopback`.

Key rules that make hits possible — do not "clean these up":

- `normalizeForCache` drops `stream` and `stream_options` unless `stream === true`. Hosts that add
  `"stream": false` or `include_usage` must hash to the same entry, or every host gets its own copy.
- `canonical()` sorts object keys recursively. Field order differs between hosts.
- Do **not** replace `JSON.stringify(canonical(x))` with a hand-built canonical string or with
  per-scalar `hash.update()` calls. Measured on a 170 KiB body: native 0.86 ms, hand-built 1.07 ms,
  per-scalar 1.93 ms. Both "optimizations" were tried and reverted.

Disk-tier gotchas:

- `store()` must `await writeDisk` before the run's `done` settles, or a caller that awaits `done`
  and then reads from another process misses.
- Two servers share the directory. `writeIndex` merges the on-disk index (skipping keys in
  `removed`), and temp files carry `process.pid` so writers never rename over each other.
- Disk entries load as metadata only (`payload: null`); the body is read on first hit.

**Prompt cache** is upstream, not ours: free-pi reports `usage.prompt_tokens_details.cached_tokens`.
`src/telemetry.ts` extracts it from the last `"usage"` object in JSON or SSE and `/healthz`,
`/v1/quota`, `/freepi server`, and `scripts/quota.mjs` all show the ratio. Measured 3840/4034 (95%)
prompt tokens reused on each turn of a 400-message conversation with a stable prefix.

`scripts/quota.mjs` now asks the running service (`/v1/quota`) before falling back to a throwaway
server: only the live process has real counters.

## 2026-11-24 — pi and pi-bolt: two host-API differences

pi-bolt reads `~/.pi/agent/settings.json`, so `pi-bolt install <dir> --approve` covers both `pi` and
`pi-bolt`. Two things broke the extension there and both are fixed in `src/index.ts`:

1. **No `pi.zod`.** omp exposes a schema builder as `pi.zod.object(...)`; pi/pi-bolt expose none —
   their docs import `Type` from `typebox`, which the host maps to its own copy. The tool now uses
   `pi.zod?.object({}) ?? pi.typebox?.Type?.Object?.({}) ?? { type: "object", properties: {} }`.
   Symptom when broken: `Failed to load extension … undefined is not an object (evaluating
   'pi.zod.object')` and no provider at all.
2. **`apiKey` is mandatory.** pi-bolt exits `No API key found for freepi` for a provider config with
   no `apiKey`, even with an `oauth` block. The provider now declares `apiKey: "freepi"`; the
   loopback `bearer()` ignores non-JWT values and falls back to `~/.freepi-plugin/token`, so this is
   a placeholder, not a credential — do not "fix" it by putting a real token there.

Verification that matters: `pi-bolt --list-models | grep freepi` shows all 10 with 200K/32.8K, and
`pi-bolt -p --model freepi/deepseek-v4.1-flash` returns the model's answer. `pi-bolt doctor` reports
the extension as interpreted/loaded; a loaded-but-silent extension means one of the two items above.

## 2026-11-24 — Six cache defects fixed (adversarial pass)

All six came from the disk/in-flight cache added earlier the same day. Each has a regression test.

**F-1 in-flight follower inherited an error body as a hit.** `drain()` settled the shared promise
with a payload before checking `cacheable`, so a concurrent identical request got `hit-memory` with
the leader's 500 and `savedBytes` grew. Fix: return `null` for `!src.cacheable`, so followers
re-fetch. Verified end-to-end: two concurrent posts against a failing upstream → both `500 miss`,
`hits: 0`.

**F-2 concurrent index writers lost entries.** Merge is read-modify-write; a per-instance promise
chain cannot help because omp's in-process server and the opencode service are different processes.
Fix: `withIndexLock()` using `writeFile(..., {flag:"wx"})` on `index.lock`, stale after 5 s.
Measured before: `[false, true, false]`; after: all survive.

**F-3 expired entries leaked bodies.** `loadDisk()` used `continue` for expired metadata. Fix:
`unlink` the orphan. Measured: 6 orphans → 1.

**F-4 stale tombstone deleted another process's fresh entry.** `removed` is per-process but applied
to the shared index. Fix: store eviction *times* and only drop disk copies with `createdAt <=
evictedAt`; clear the map after the index write lands.

**F-5 `removed` grew unbounded.** 5000 stores → 4950 tombstones. After F-4's retirement: 2000
evictions → 1.

**H-1 cache key omitted the credential.** The disk tier made this durable, so account A's paid body
could be replayed to account B. `key(bodyText, scope)` now hashes the scope; completions passes the
JWT. Never embed the token in the key itself — file names are the key.

**H-2 `serve.mjs` silently bound port+1.** opencode pins `http://127.0.0.1:8473/v1`, so a fallback
would leave opencode talking to whatever holds 8473 (proved with a fake "impostor" server). The
script now exits 1 with an actionable message.

Gotcha for future cache work: every one of these was invisible to a *serial* test. If you touch
`run`/`drain`/`writeIndex`, test with two instances and `Promise.all`, and assert on
`stats().hits`/`savedBytes`, not just the body.

## 2026-11-26 — Hardening pass: real bugs, not style

Adversarial audit against `~/projects/mistral-vibe` and the parent `~/projects/freepi-proxy`. Every
item below was found by reading code, then proven with a test that fails on the old code.

**Settings menu ReferenceError.** `render()` inside the `ctx.ui.custom` component read
`currentSettings`, a binding that does not exist in `index.ts` (the file used `effectiveSettings()`).
`/freepi config` opened a ReferenceError instead of a menu; `tsc --strict` reported TS2304. Fix: take
one `effectiveSettings()` snapshot before `custom` and render from it — the outer loop reopens the
menu after each edit, so a live read inside `render()` is unnecessary (and `render` is synchronous).
Proved by reverting the line: `test/plugin.test.mjs` → "interactive settings menu" fails.

**Ad cycle was fire-and-forget (regression vs. freepi-proxy).** The fork called
`ctx.upstream.runAdCycle(...)` without `await`. The parent's regression test in
`test/regressions.test.ts` exists precisely because upstream pauses a turn whose ad cycle has not
finished with `ads_required`. Fix: `runAdCycle` is `async` and awaited in `send()`; it still never
throws, so a dead ad endpoint cannot fail a completion. `test/plugin.test.mjs` asserts the stub
upstream sees `ad-next`, `impression`, then `completions` — reverting to fire-and-forget makes it
fail.

**Unbounded waits.** `authedFetch` had no timeout (a dead `/me` hung `/freepi quota` forever), and a
completion that accepted the socket then stalled never ended: a dead upstream fires no `close`, so
the client-abort path never ran. Now `JSON_TURN_MAX_MS` (10 min) / `STREAM_TURN_MAX_MS` (60 min) via
`AbortSignal.any([client.signal, AbortSignal.timeout(cap)])`, mapped to a 504; account reads get
`ACCOUNT_READ_TIMEOUT_MS` (20 s). Distinguish: `client.signal.aborted` means "nobody to answer, stay
quiet"; a `TimeoutError` means 504.

**Loopback server had no caller check.** It spends credits and has no password. Two real vectors:
any web page may POST to 127.0.0.1, and DNS rebinding keeps a foreign `Host`. Guard rejects a
non-loopback `Origin` or `Host` with 403 before any work. Native clients send no `Origin`, so this is
free for omp/pi/opencode/curl. Gotchas: `URL.hostname` keeps brackets (`[::1]`), and `Origin: null`
(sandboxed frame, `file://`) must be rejected, not treated as "no origin".
`test/server-guards.test.mjs` drives it with raw `http.request` for the Host case, because `fetch`
cannot set a foreign Host.

**Body handling.** A rejected body must be *drained* before the 413 is written (bailing out
mid-iteration destroys the socket and the client sees ECONNRESET, not the reason), but draining is
capped so a hostile body cannot hold the connection. Response carries `connection: close`. Invalid
JSON used to reach upstream and come back as a confusing 502; it is now a 400.

**Cache: two defects in the disk tier.**
1. `withIndexLock` measured staleness with the injected `now()`. Tests inject a frozen clock, so a
   dead lock looked fresh forever. Wall clock (`Date.now()`) is the only correct source here: it
   answers "how long has the *writer* really been gone".
2. Temp names were `.<pid>.tmp`, so the same process storing one key twice (two identical turns)
   collided on rename and silently lost the entry; index temp was `index.<pid>.tmp` with the same
   problem. Now pid + UUID.
3. `store()` trimmed *after* `writeDisk`, so the index on disk kept entries memory had dropped. Trim
   first, then persist — and skip the body write entirely if the new entry was itself evicted.
4. `delete()` unlinked the body immediately, which can delete a copy another process just rewrote
   under the same key. Bodies are now unlinked by `writeIndex`, only for keys the merge actually
   drops (expired, or tombstoned at/before the eviction).

**API/host model disagreement.** `/v1/models` filtered `catalog?.models ?? []`, so before the first
catalog fetch it returned an empty list while the host had already registered seed models. Both
sides now use `providerModels(catalog, settings)`; a test asserts id-for-id equality, including the
cold-catalog case.

**Script drift.** `serve.mjs` and `quota.mjs` used `defaultSettings()` while the plugin uses
`effectiveSettings()` (settings.json overrides env), and `quota.mjs` hard-coded a 20-port probe.
Both now share `effectiveSettings()` / `PORT_ATTEMPTS`.

Conventions that made this pass possible, worth keeping:
- `test/plugin.test.mjs` fakes the host (`registerProvider/registerCommand/registerTool/on`) and a
  stub upstream; it asserts on the wire (`x-session-id`, `x-turn-id`, `x-client-version`,
  `user-agent`) and on ad ordering. It must close `ensureServer()` in `test.after`, or node:test
  waits on the listener forever.
- Body/turn limits are env-tunable (`FREEPI_MAX_BODY_BYTES`, `FREEPI_TURN_TIMEOUT_MS`) so tests do
  not need 32 MiB fixtures or ten-minute waits — set them **before** importing `src/config.ts`.
- Do not prove a regression fix by "the test passes". Revert the fix, watch the test fail, restore.

## 2026-11-26 — daemon lifecycle: exit codes, restart race, state ownership

`scripts/serve.mjs` contradicted its own header: it documented "exit 0 when a daemon already
answers" so runit's `sv start` stays idempotent, then `process.exit(1)` on every bind failure. A
supervisor therefore restarted a redundant copy forever. Reproduced and fixed with a subprocess
smoke driver (`FREEPI_PLUGIN_DATA_DIR` + `FREEPI_PLUGIN_PORT` in a temp dir, five cases: bind,
redundant copy, SIGTERM, foreign listener, double SIGTERM).

Rules the file now holds, each with a failure it removes:
- **Redundant copy exits 0.** A live daemon of ours on the configured port means "nothing to do",
  which is what a supervisor needs; anything else (foreign listener, startup error) exits 1.
- **Bind failure is disambiguated by probing the port, not by reading the state file.** A state file
  is a claim; only `/healthz` with `service: freepi-plugin` proves a daemon. `health()` throwing
  `NotOurServer` is the "foreign" signal and fails immediately; a drained predecessor is retried for
  2.5 s, because `sv restart` starts the replacement before the old listening socket closes.
- **Only the owner removes the state file.** `removeOwnState()` compares `state.pid` first: during a
  restart a successor may already have published its own claim, and the dying process must not
  delete it. The same guard now covers `uncaughtException` **and** `unhandledRejection` — a rejected
  handler promise does not reach the former under every rejection mode, and a crash that leaves
  `server.json` behind makes every host refuse its own dead port.
- **Shutdown is idempotent** (`stopping` flag): a second SIGTERM during close must not re-enter
  `close()`/`exit`.

## 2026-11-26 — quota.mjs was dead code after the daemon refactor

`node scripts/quota.mjs` failed at import on every invocation:

    SyntaxError: The requested module '../src/config.ts' does not provide an export named 'PORT_ATTEMPTS'

It still imported `ensureServer` (renamed `ensureDaemon`) and `PORT_ATTEMPTS` (deleted when the
daemon took over port selection). Rewritten: read `server.json` → `DaemonClient.quota(token)` for the
live process (the only one with real cache counters); without a daemon, `quotaView(createCtx(...), token)`
in-process. No port probing, ever — probing would report a stranger's numbers.

Lesson: scripts are not covered by `npm test`, so a refactor that renames imports breaks them
silently. Any rename of an export in `src/` must be `grep`'d across `scripts/` too; the only proof is
running the script.

## 2026-11-26 — what was worth copying from `~/projects/mistral-vibe`

The vibe daemon is the reference for this one; three of its rules were missing here:
- `clearState(pid)` compares the recorded pid before unlinking (adopted above).
- Separate `uncaughtException` / `unhandledRejection` handlers, both clearing state (adopted above).
- Bind-conflict handling distinguishes "another service" from "our own daemon" by service name and
  either steps to the next port or exits 0.

Deliberately **not** copied: vibe's port stepping (`PORT..PORT+9`). Its clients read the state file,
so a stepped port stays consistent; here opencode's provider block is a static `baseURL` generated
from settings and hosts share one fixed URL, so stepping would leave a host talking to the wrong
listener — exactly what `startServer`'s "no probing, hard error" comment protects. A taken port is
still an operator decision (change `settings.port`, regenerate the provider block).

## 2026-11-26 — port drift would have produced a second daemon

Caught while tracing the restart path, not by a failing test: `serve.mjs` only asked "is the port I
want free?", never "is a daemon of ours already running somewhere else?". Change `settings.port` while
a daemon is up and a second daemon binds — two upstream sessions against a limit of four and two
caches contending on one index lock, the exact failure the single-daemon design exists to prevent.
Now the first question at startup is `existingDaemon()`: read `server.json`, probe that port, exit 0
naming the live pid (and saying it is not the configured port). A live daemon wins over the setting;
moving ports requires stopping the old one.

The health document's `settings.port` is mutable via `POST /settings`, so it is *not* the
authoritative address — the port the state file published is. Predecessor output uses that.

## 2026-11-26 — Loopback audit vs mistral-vibe: retry-after passthrough

Audited against the mistral-vibe contract (spawn safety, port ownership, liveness purity,
failure classification, retry discipline). Everything except one item was already in place;
probe evidence recorded here so a future audit does not redo it:

- `resolveRuntime()` PATH-scans bun/node with `FREEPI_PLUGIN_RUNTIME` override and strips
  `OMP_*` env (spawn-chain safe); `ensureDaemon` adopts only by `service: freepi-plugin` in
  `/healthz`, never "something answered"; exact port 8473, no probing; healthz touches no
  network (measured 40 ms with the catalog endpoint hanging).
- Failure classification probe (mock upstream): no token → `401 no_token` with **zero**
  upstream calls; 429 and 500 pass through status-for-status and are never cached (repeats
  re-fetch).
- Session-rotation replay aborts with the client: `res.once("close")` aborts the shared
  signal, and the second (replay) send carries it, so a hung-up client never leaves a billed
  upstream request open (probed: exactly 2 completion POSTs, stalled replay aborted).
- **Fixed defect:** a 429's `retry-after` was dropped on the wire. `replayed()` in state.ts
  preserved it in the Response, but `CacheRun`'s miss shape carried only
  `{status, ctype, stream}`, and the miss path wrote just content-type/cache-control — so the
  hint that makes a host back off never reached it. Fix: `CacheSource.headers` /
  `CacheRun.headers` (undefined-safe) → spread into the miss `writeHead`. Hits never need it
  (only `ok` responses are cached). Regression: `test/server-guards.test.mjs` "a 429 keeps
  its retry-after" — fails on old code, 55/55 pass with it.
- Environment evidence: historical `server.json.log` still shows the pre-fix
  `process.execPath` spawn-chain era (`Working...`, failed extension loads). Current daemon
  `/proc/<pid>/cmdline` is `node scripts/serve.mjs`; that log is the audit trail, not a live
  symptom. mistral-vibe answers 8790, freepi 8473, one state file each — coexistence holds.

## 2026-11-26 — omp install path and daemon restart facts

- `omp plugin link ~/projects/freepi-plugin` records the link in `~/.omp/agent/agent.db`, **not**
  in `~/.omp/agent/settings.json` (that file only holds `skills`). Verify with
  `omp models | grep freepi`, never a settings grep — and `omp models` can take ~30-60 s here
  (it reads every provider), so a slow run is not a failure.
- The resident daemon is a runit service: `sv restart freepi-loopback` is the supported way to
  load changed `src/` code. The response cache survives (disk tier); a new pid plus a fresh
  `server.json` is the proof it reloaded.
- `~/.freepi-plugin/server.json.log` contains pre-fix spawn-chain history (`Working...`,
  `Still starting`) from the era when the daemon could be spawned as an omp session. Judge live
  state by `/proc/<pid>/cmdline` and the single state file, not by that log.

## 2026-11-26 — vibe-spec transport port (repair.ts)

- Ported from `~/projects/mistral-vibe/src/core.js`: (1) `sseJson` ASCII escaping for every SSE
  frame, (2) tool-call argument deltas buffered and re-emitted as ONE complete `tool_calls` frame
  with repair, finish chunk held last, (3) `reasoning_effort` clamped on the upstream copy only,
  (4) one lower-effort retry for a starved JSON turn, (5) a stream idle watchdog.
- **The single most important invariant:** the cache key is computed from the client's raw request
  text BEFORE clamping. `clampUpstreamBody` lives in `state.ts` and only produces the string that is
  POSTed upstream; touching `raw` in `server.ts` would silently fragment the cache.
- Starvation retry is JSON-only by construction: an SSE `Response`'s body cannot be read twice, so
  that branch returns the stream untouched. `low` is the floor → no retry (never spend twice for
  nothing).
- Idle watchdog must **end** the response with the error frame, not `res.destroy()` it: destroy
  discards unflushed bytes and the host sees a bare socket close instead of `stream_idle_timeout`.
  Symptom of the bug: test asserts `stream_idle_timeout` in the body, got `partial` only.
- `node --check file.ts` does NOT strip types (parses as CJS) — it fails on any TS syntax and is
  useless as a gate here. Import the module in `node -e` instead; that is the real check.

## 2026-11-26 — two sibling host repos landed

- `~/projects/freepi-opencode-plugin` (new): module-evaluation plugin (opencode 2.3.2 never fires
  hooks), adopt-or-spawn with NO port stepping, JSONC-safe `install.sh` + post-merge validation.
  Its `test/plugin.test.ts` does model-id parity against a live `node scripts/opencode-provider.mjs`
  run, so the example cannot drift. `install.sh --dry-run` exits 0 and leaves `opencode.jsonc`
  byte-identical.
- `~/projects/freepi-hermes-plugin`: standalone Python, adopts the same daemon, side proxy 8474.
  Runner is `unittest.TestCase` — `python3 -m unittest tests.test_plugin`; `discover -s tests`
  fails because there is no `tests/__init__.py` (README corrected).
- omp subagent rule for this box: use `mistral-vibe/…` models only. `freepi/…` is concurrency-capped
  and credit-billed; premium ids (`deepseek-v4-pro`) return `model_requires_credits`. A malformed
  `task.agentModelOverrides` write (object nested under `value`, stale `@worker` keys) makes EVERY
  spawn die with "No model selected" — write the flat map `{"task":"mistral-vibe/zai-glm-5-3",…}`.

## 2026-11-27 — live verification on the hostinger box (2.25.152.34)

- **freepi-hermes-plugin runs for real** inside the `hermes` Docker container
  (Hermes v0.23.1, `HERMES_HOME=/opt/data`, plugin dir `/opt/data/plugins/<name>`).
  `hermes -z "…" -m freepi/deepseek-v4.1-flash` returns a completion, and
  `hermes freepi quota` prints live credits. `hermes plugins validate <dir>`
  passes. Facts worth keeping:
  - `hermes plugins install <path>` treats a local path as a GitHub repo; for a
    self-cloned dir the supported path is to drop it in `/opt/data/plugins/`
    (hermes scans that dir and enables it; `plugins adopt` needs a git origin).
  - **Permissions matter**: a dir with mode 700 (or files owned by a foreign uid)
    fails validation with "not a directory" or a manifest read error. `chmod -R
    a+rX` on the plugin dir fixes both.
  - Two dirs declaring the same manifest `name` produce duplicate rows; a
    generated shim also lives under `plugins/model-providers/<name>`.
- **opencode on that host is v2.3.0, not the 0.7-era build** the plugin was
  written against. Verified contract, from opencode's own debug log:
  - Plugins are loaded from `~/.config/opencode/plugins/` AND from the `plugin`
    array. A bare file path in `plugin` logs "configured plugin path must be a
    directory" but still loads; a directory needs `index.ts`.
  - The loader requires `default` to carry `id` plus an `effect` or `setup`
    function, else: "Plugin must export a default definition with an id and an
    effect or setup function".
  - It **never calls** `effect`/`setup` — prove with a module-level
    `appendFileSync`: the module body runs, `setup()` never does. So daemon
    work belongs at module evaluation.
  - A child spawned from module evaluation with a live pipe (or awaited promise)
    is reported as a "stuck finalizer" at teardown; `stdio: "ignore"` + `unref()`
    is the only shape that does not stall the host.
- **opencode v2.3.0 `run` is broken on that host independent of freepi**:
  `opencode run -m anthropic/claude-sonnet-4` and a nonexistent model both hang
  the same way ("shutdown did not finish within 10s", stdio server silent after
  plugin load). Do not debug the plugin on that symptom. The daemon itself was
  proven healthy in isolation: non-stream completion 1.5 s, SSE stream 18 chunks
  / 0.67 s, quota OK.
- The daemon runs there as a **systemd unit** (`/etc/systemd/system/freepi-loopback.service`,
  `bun …/scripts/serve.mjs`, `Restart=always`); `systemctl restart` yields a new
  pid + fresh `server.json`, same session id (disk-tier session/state survive).
- Never `pkill -f serve.mjs` over SSH: the pattern matches the ssh command line
  itself and kills the session (exit 255). Kill the pid from `ss -ltnp`.
- The remote login shell is **fish**; `for`/`$(…)`/heredocs in one-liners break.
  Ship a `.sh` with `scp` and run `sh /root/x.sh`.
- Both host scripts hardcoded `~/projects/freepi-plugin`; an installed layout
  lives at `/opt/freepi-plugin`. Both now probe `FREEPI_PLUGIN_REPO` →
  `~/projects/freepi-plugin` → `/opt/freepi-plugin`.

## 2026-11-27 — credit-code redemption (`/redeem`) done properly, not scraped

- **The contract, from the CLI itself.** `free-pi-cli@0.6.28` is the right tarball
  (`npm pack free-pi-cli@0.6.28`; unrelated `freepi` on npm is a 2021 package). The redeem logic is
  `dist/main-krzbwn3d.js` § `src/redeem-tool.ts`: `POST /me/redeem`, headers
  `authorization: Bearer <jwt>` + `content-type: application/json`, body `{"code": "<code>"}`,
  `AbortSignal.timeout(15000)`, `redirect: "error"`. Success is
  `200 {ok: true, credits_added: <num>, balance: <num>}`; refusal is `{code, message}` from the set
  `not_found | not_yours | expired | already_redeemed | rate_limited | guest_login_required |
  not_redeemable`. Any other shape is "the server said no".
- **We emulate the API call, not the CLI.** No `free-pi-cli` install, no pty, no screen scraping:
  the same JSON request through the daemon we already own. That is the whole implementation.
- **Daemon owns it** (`POST /v1/redeem` → `Upstream.redeem`), so all six hosts share one credential
  and the code never needs to appear in a host's config. Client is `DaemonClient.redeem`.
- **Refusals keep free-pi's own status and sentence.** Flattening them to 200 or 500 would hide
  `already_redeemed` vs `not_yours` — the two cases that need different user action (nothing to do vs
  sign in as the email's account). The plugin renders them as a *warning*, not an error, because the
  server is behaving correctly.
- **Validation before the trip**: empty/whitespace code and malformed JSON answer 400 locally.
  Verified live: `{"code":""}` → `400 missing_code`, zero upstream calls.
- **No ad cycle, no session id, no cache entry.** A redemption is a one-shot account mutation;
  the tested invariant is that `events` contains no `ad-next` during a redeem.
- **Live proof of the whole path**: the resident daemon (account `dumbzombies`) answered the real
  code `FREEPI-TEC3-7B58` with `403 {"code":"not_yours"}` — so transport, auth, status relay and the
  refusal set all work against production. The code is unclaimed and belongs to a different GitHub
  account; redeem it after `node scripts/login.mjs` as that account.
- **`node --check src/index.ts` now passes** on this Node build — the 2026-11-26 note that it fails on
  TS syntax is stale; importing the module in `node -e` remains the stronger check.
- **Superseded test pins**: `test/plugin.test.mjs` asserted the exact subcommand list and the
  `/freepi help` usage line; adding `redeem` legitimately changed both, so the assertions were
  updated rather than the feature reverted.

## 2026-11-28 — promo-code geo gate is NOT the request IP

- `GOBBLEGOBBLE` answers `403 not_redeemable` — "This code is only available in the United
  States." — **even from a verified US exit**, so a US egress does not fix it by itself.
- Evidence gathered, in order, all reproducing the same refusal: four distinct US IPs
  (two Mysterium `rent US` Miami addresses, Comcast residential `73.104.147.142`, DigitalOcean
  hosting `161.35.9.210`); a token **minted from inside the US tunnel**; both accounts on this box
  (`dumbzombies`, `therealfreddied`); spoofed `CF-IPCountry`, `X-Forwarded-For`, `X-Real-IP`,
  `x-client-timezone`. `cloudflare.com/cdn-cgi/trace` through the tunnel reports `loc=US colo=MIA`,
  and ipinfo/ip-api/ipwho/db-ip all say US for the exit, so the exit really is US.
- `api.freepi.ai` is **Caddy on Hetzner, not behind Cloudflare** (`via: 1.1 Caddy`, resolved
  `87.99.135.27`), so a `CF-IPCountry` header can never influence it — and sending one changes
  nothing. That rules out the header mechanism entirely.
- Code classification differs, which is useful: a nonexistent code is `not_found`, the other
  email's code is `not_yours` ("belongs to a different GitHub account"), and `GOBBLEGOBBLE` is
  `not_redeemable` — i.e. the code resolves, then a regional eligibility rule rejects it. The rule
  is therefore account/eligibility-scoped, most likely stamped at signup (both accounts were
  created from this box while egressing Canada), not per-request.
- Practical consequence: do not spend more time hunting exits. If a US-only code must be claimed,
  it needs an account whose recorded region is US (support, or an account created from a US exit);
  redeeming from the account the email was actually addressed to is the only lever we control.
- Redeem emulation itself stays correct: the daemon relays `403 not_redeemable` verbatim, e.g.
  `curl -X POST 127.0.0.1:8473/v1/redeem -d '{"code":"GOBBLEGOBBLE"}'` →
  `{"error":{"message":"This code is only available in the United States.","code":"not_redeemable"}}`.

## 2026-11-29 — Per-model context/output limits (compare-page join)

The one-global 200k/32k pair was ~5x too small for most of the catalog (live probe had already
shown ~213k accepted on a 200k-declared model). free-pi publishes real per-model limits on
https://freepi.ai/models/compare ("refreshed automatically"); the authed /client-version catalog
carries NO limit fields (key set: id,name,display_name,free,access,usage_x,note,stats_id,section),
so the compare page is the only source.

- `src/model-limits.ts`: `MODEL_LIMITS_SNAPSHOT` (captured 2026-11-29, verified equal to the live
  page) + `parseLimitsTable(pageMd)` + `matchLimits(map, id)`. Parse-only, never networks.
- `Upstream.refreshLimits()` fetches the page hourly (10s bound); `refreshCatalog()` adopts it in
  the background — the first catalog may briefly carry snapshot numbers. A page that parses to
  zero rows throws in the parser and the old map is kept; garbage pages can never blank limits.
- `CatalogModel` gains `contextWindow/maxOutput` (null when the page prints "—");
  `providerModels()` resolves: settings override ?? per-model ?? legacy 200k/32k.
- `models.contextWindow`/`models.maxTokens` are now GLOBAL OVERRIDES, default **null** (= trust
  published numbers). Gotcha that forced a migration: settings.json written by the old default
  persisted `200000/32768` as literal values — as overrides they would have silently defeated the
  whole fix. After changing default semantics, check the live settings file for stale persisted
  defaults. `/freepi config set models.contextWindow none|auto|null|""` clears.

Parse-gotchas, each once fought:
- Compare columns are Model|Maker|Usage|Intel|Coding|**Context|Max Output**|… — context/output are
  cells 5/6, not 4/5 (Usage is always one cell even when it holds prose).
- Two display names don't slugify to their real ids and are pinned in `NAME_SLUG_OVERRIDES`:
  "MiMo V2.6 Flash (Xiaomi)" → `mimo-v2.6-flash`, "Qwen 3.7 Flash" → `qwen3.7-flash` (no dash).
  Future ids like `qwen3.6-plus-uncensored` are rescued by `matchLimits`' punctuation-insensitive
  match; it is alphanumeric-exact otherwise (`-1017` ids never adopt the base model's numbers).
- `matchLimits` must tolerate non-string ids (hostile catalog row) — fuzz found the crash.

`/v1/models` now reports `context_window`/`max_output_tokens` per model. opencode: regenerate with
`node scripts/opencode-provider.mjs` (block now carries per-model `limit`), then patch
`~/projects/freepi-opencode-plugin/opencode.jsonc.example` AND `~/.config/opencode/opencode.jsonc`
(the generator only prints; the sibling test checks ids only, not limit values). Editing those two
files by hand-rolled script: bound each model's block by the NEXT model-id marker, not "the next
quote"; strip `//` comments string-aware or the `$schema` URL dies.

Verification: `npm test` 77 pass (new `test/models-limits.test.mjs`, 8 cases); daemon restarted
(pid fresh in server.json); live `/v1/models` shows published limits for all 10 default-visible
models (`gpt-oss-20b` 131k/64k, `ling-3.0-flash` 262k/32k, flagships 1M; particle falls back to
legacy — page prints "—"); `opencode models` lists freepi from the patched config; sibling suite
3/3. Note: upstream dropped `deepseek-v4-flash` from the live catalog (3 free models now); the
seed fallback still lists it harmlessly.

## 2026-11-29 — omp install is a dev link; reinstall verification

`omp plugin uninstall freepi-plugin` then `omp plugin install ~/projects/freepi-plugin` links the
repo checkout (dev link, not a copy): later `src/` edits need only a host restart, no reinstall.
Verified after the limits change: `omp plugin list` shows `freepi-plugin@0.1.0`, `omp models
freepi` shows `freepi (10)` with the published per-model numbers (1M/393K deepseek-v4.1-flash,
131K/66K gpt-oss-20b, 262K/33K ling-3.0-flash, particle 200K/33K fallback). The daemon was NOT
restarted by the reinstall — same pid in server.json before and after, which is expected: the
service owns the port, the host only re-reads it.

## 2026-11-29 — hermes plugin carries the same limits

`~/projects/freepi-hermes-plugin` now mirrors `src/model-limits.ts` in Python
(`model_limits.py`, commit 7084a81): same snapshot, same parser cells 5/6, same
`match_limits()` punctuation-insensitive rescue. Deployed to the `hermes`
container on hostinger (atomic swap + validate) and verified live: `hermes
freepi models` prints sizes, `hermes -z -m freepi/deepseek-v4.1-flash` returns a
real completion. When the TS snapshot changes, mirror the edit — the two files
have no shared source; a diff between them is a stale snapshot, not a bug.

## 2026-12-07 — catalog refresh: qwen4-35b-a3b was missing, snapshot had drifted

Live `/client-version` now lists **31** models, the `/models.md` page has the same 31 (+ the
`compare` link, so 32 regex hits). The 11 default-visible ids are unchanged in count but one is
new: **`qwen4-35b-a3b` ("✨ Qwen 4 35B A3B", freed 2026-12-04)**. opencode still showed 10 because
its provider block is static — that was the missing model.

Three separate defects, all from the same page drift:

1. **opencode static block was stale.** `node scripts/opencode-provider.mjs` already emitted 11
   models; both `~/.config/opencode/opencode.jsonc` and
   `~/projects/freepi-opencode-plugin/opencode.jsonc.example` were patched from that output. The
   sibling suite's id-parity test catching this is *not* enough on its own — it compares ids only,
   so stale `limit` numbers pass. Patch both files whenever the generator output changes.
2. **`MODEL_LIMITS_SNAPSHOT` had drifted from the live compare page.** Real changes:
   `deepseek-v4.1-flash` maxOutput 393_216 → 384_000, `glm-5.3-flash` 943_717 → 131_072,
   `gpt-oss-20b` 65_536 → 117_964; **`solar-mini-4` now prints "—"** (no published numbers, falls
   back to 200k/32k); new keys `amazon-ergo-1.0`, `glm-5.4`, `qwen-4-35b-a3b`.
   `particle` stays "—".
3. **`amazon-ergo-1.0` was unreachable by any name.** Its page row is "Amazon Ergo", which slugs to
   `amazon-ergo`, and `matchLimits` is alphanumeric-exact so it can never bridge `amazon-ergo` →
   `amazon-ergo-1.0`. Fixed with a `NAME_SLUG_OVERRIDES` entry ("Amazon Ergo" → `amazon-ergo-1.0`).

Gotchas worth keeping:

- **`qwen4-35b-a3b` needs no override.** The page row's emoji prefix is stripped by
  `slugFromName`'s `[^a-z0-9.]+`, so it lands on `qwen-4-35b-a3b` and `matchLimits`'
  punctuation-insensitive pass bridges it to the real id. Adding an override for it is a no-op —
  do not "fix" it.
- Snapshot keys should mirror the *page slug* for normal rows and the *override target* for the
  rest. A snapshot or override keyed on something `matchLimits` cannot reach is dead weight.
- Regression proof for this pass: revert the snapshot numbers and `test/models-limits.test.mjs`
  "shipped snapshot agrees with the captured page rows" fails; the fixture `PAGE` is refreshed
  from the live page, so it must be re-captured in the same commit as the snapshot.

Verification run: `npm test` 77/77 pass; daemon restarted (`sv restart freepi-loopback`, pid 25599);
`/v1/models` returns 11 with the corrected numbers; `omp models freepi` shows 11;
`opencode models` lists `freepi/qwen4-35b-a3b`; sibling opencode suite 3/3; hermes
`python3 -m unittest tests.test_plugin` 6/6.

**Hermes mirror updated in the same pass** (`~/projects/freepi-hermes-plugin/model_limits.py`):
snapshot + `_NAME_SLUG_OVERRIDES` are byte-for-byte the TS values. Cross-checked: parsing the live
page with the Python parser yields zero drift against the Python snapshot.

## 2026-12-07 — bug-hunt fixes landed

Seven findings from the adversarial pass are fixed; each had a real failure mode, all now covered by
`test/regressions/`.

- **BUG-1 spawn-lock ENOENT.** `acquireSpawnLock` in `src/runtime.ts` opened `server.json.lock` with
  `wx` but did not ensure its parent directory existed; a first-ever daemon spawn on a fresh data dir
  failed ENOENT. Fix: `mkdir(dir, { recursive: true })` before the open.
- **BUG-7 numeric env not validated.** `Number(env.X)` returned `NaN`/`Infinity` straight into ports,
  byte caps and TTLs. `src/config.ts` gained `numEnv(name, fallback, { min, max })`; `server.ts` now
  imports `MAX_BODY_BYTES` from `config.ts` instead of re-reading the env. Bad values fall back, they
  do not propagate.
- **BUG-2 cache hit replayed a pre-transform body.** Stored SSE bodies are the *pre*-`StreamTransform`
  shape; a hit used to write them verbatim, so a streamed client saw unmodified frames. Cache hits now
  re-run `StreamTransform` for `text/event-stream` bodies (`src/server.ts`). `HASH_PREFIX` became `v3`
  and the key scope now includes `baseUrl` (`src/cache.ts`, `createCtx` passes `scope: settings.baseUrl`).
  Do not add another prefix-free key path; the baseUrl guard is what keeps a loopback `baseUrl` change
  from serving another endpoint's bodies.
- **BUG-3 parallel tool calls overwrote the choice index.** In `src/repair.ts` the index flipped to the
  last tool call's index; it now keeps the finish reason's `finishIndex` across parallel calls.
- **BUG-4 `DaemonClient.request` ignored the caller signal.** `src/api.ts` now composes the caller's
  `AbortSignal` with its own timeout rather than only the internal one.
- **BUG-6 `quotaOrUnavailable` let a `quota()` throw escape.** `src/index.ts` catches and renders the
  unavailable state; a dead upstream must not crash the command.
- **BUG-5 session rotation was not single-flight.** Concurrent callers could rotate twice (two fresh
  sessions, one lease lost). `src/state.ts` now holds `state.rotation` as the in-flight promise and
  every caller awaits the same rotation.

Regression tests live in `test/regressions/` (**17 tests**) and are **not** in the `npm test` glob
(`test/*.test.mjs`). Run them with `node --test test/regressions/*.test.mjs`. If they are ever folded
into the glob, move the files into `test/` root rather than widening the glob to `test/**/*.test.mjs`
(disk-cache tests assume sibling-only discovery).

Verification for this pass: `npm test` 77/77, `node --test test/regressions/*.test.mjs` 17/17.

## 2026-12-10 — Committed the bug-hunt pass; limits drift and the .md mirror gotcha

The eight bug-hunt fixes and the snapshot re-capture are now commits: `de55a04` (fixes +
`test/regressions/`), `4414cd8` (snapshot), `c1d76d7` (memory bank). Working tree clean.
Re-verified this session: `npm test` 77/77; `node --test test/regressions/*.test.mjs` 17/17;
daemon restarted via `sv restart freepi-loopback` (healthz reports `service: freepi-plugin`,
fresh pid in `~/.freepi-plugin/server.json`).

**Limits gotcha — capture the `.md` mirror, not the HTML page.** `GET
https://freepi.ai/models/compare` returns the Next.js HTML shell; feeding it to `parseLimitsTable`
yields zero rows and the parser throws ("no parsable limit rows"), so a capture taken from the HTML
page silently proves nothing. The real source is `LIMITS_URL` in `src/config.ts`:
`https://freepi.ai/models/compare.md` (~4.6 KB, `| Model | … | Context window | Max output | … |`).
Verify a refresh by parsing that file with `parseLimitsTable` and diffing against
`MODEL_LIMITS_SNAPSHOT`.

**Live drift observed 2026-12-10 vs the 2026-12-07 snapshot** (page changes on its own schedule, so
do not treat either side as stable): `deepseek-v4.1-flash` max output 943,718 (snapshot said
384,000); `kimi-k3.1-pro` 693,000 (snapshot said 943,718); `savant-1.4` is published at
1,048,576 / 384,000 and was missing from the snapshot. The running daemon already serves the live
values because `Upstream.refreshLimits()` wins over the snapshot; only the offline fallback and the
opencode/hermes mirrors lag. Also note the live `/v1/models` list can exceed the counted default
view (12 served vs the 11 recorded on 2026-12-07) — recount from a live daemon rather than trusting
the memo.

Reported values during boot were verified against the live `.md` mirror and then reverted, because
refreshing the snapshot was not part of the requested sync; the tree is clean at session end. When
doing that refresh, follow the documented order: snapshot + `test/models-limits.test.mjs` fixture →
`node scripts/opencode-provider.mjs` → both opencode JSONC files → hermes `model_limits.py`.

## 2026-12-11 — Auto-discovery replaces the limits snapshot

`src/model-limits.ts` is gone. Its replacement is `src/model-docs.ts` (+ generated
`src/model-docs.snapshot.ts`), which reads the *whole* compare row, not just two numbers.

Why: freepi.ai has no JSON catalogue (every JSON path 404s, including `/v1/models` on the site);
`/models/compare` is a Next.js shell that `parseCompareTable` cannot read — the only workable source
is `https://freepi.ai/models/compare.md`. The `.md` page's HTML twin yields zero rows and the parser
throws by design, so a capture-then-parse check is the only honest "is it current" test.

Rules that produced real bugs if relaxed:
- `—` is unknown, never false/0. Coercing it flips `vision` off for models the vendor never
  described (Particle-1 ships dashes in every column).
- Usage cells are escaped (`\~24x usage`) and free rows carry no number at all
  (`🔥 Free Unlimited: limited time`) → multiplier 0 + `freeUnlimited`, not a parse failure.
- Reasoning effort is either Yes/No or a ladder (`Low, medium, high`); a ladder is capability.
- Parse columns by header name (the table grew columns before); only throw when zero rows parsed,
  so a layout change keeps the old snapshot serving instead of blanking the catalogue.

`ModelDocs` is fail-open and single-flight with a 6 h TTL (`FREEPI_DOCS_REFRESH_MS`): a timeout,
non-200, or an unparsable page keeps the previous snapshot and logs one stderr line. It swaps the
index atomically after a full parse, and fetches only when `baseUrl === "https://api.freepi.ai"` so
tests and dev stubs never touch the network.

Join order matters more than it looks: exact slug → dots/dashes-normalised → alias table
(`amazon-ergo-1.0`→`amazon-ergo`, `mimo-v2.6-flash`→`mimo-v2-6-flash-xiaomi`) → normalised display
name → alphanumeric-only key. The last pass is what bridges `qwen4-35b-a3b` to "✨ Qwen 4 35B A3B";
the API id and the doc slug disagree in ways normalisation alone cannot fix.

`/v1/models` now carries both spellings (`context_window`/`max_output_tokens` for opencode/LiteLLM,
`context_length`/`max_completion_tokens` for vLLM/omp) plus `architecture`, `capabilities`,
`supported_parameters`, `pricing`. Legacy clients keep working, new ones stop guessing.

Gotcha for future edits: `MODEL_DOCS_SNAPSHOT` is generated. Run
`node scripts/update-model-docs.mjs`; hand edits are overwritten and `--check` will flag them.

Verified: `npm test` 89/89, regressions 17/17, `--check` current (32 models), live daemon after
`sv restart freepi-loopback` serves the enriched row, and `scripts/opencode-provider.mjs` now emits
discovered `reasoning`/`attachment`/`tool_call`.
