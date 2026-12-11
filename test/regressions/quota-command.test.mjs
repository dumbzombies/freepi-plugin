// Regression: `/freepi quota` rejects instead of reporting "unavailable" when
// the daemon legitimately takes longer than 3 s to answer.
//
// BUG-6 (medium). `DaemonClient.request()` defaults to `timeoutMs = 3000`, and
// `quota()` passes no signal. The daemon itself bounds /me and /me/stats at
// ACCOUNT_READ_TIMEOUT_MS = 20 s (src/config.ts), so a legitimate slow account
// read is 3 s…20 s — and the client gives up at 3 s. `DaemonClient.quota()`
// also does not catch, so the TimeoutError escapes into the command handler:
//
//   /freepi quota      -> THREW TimeoutError after 3038 ms
//   /freepi (status)   -> THREW TimeoutError after 3037 ms
//
// The command has an explicit degraded path (`quotaOrUnavailable` renders
// "Quota unavailable: daemon unavailable"), but it only handles a null return,
// never a throw, so the user gets a rejected handler instead.
//
// Expected: quota/status resolve; a slow or unreachable daemon renders the
// degraded sentence.
//
// Run: node --test test/regressions/quota-command.test.mjs   (~7 s)
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const home = mkdtempSync(join(process.env.HOME, "freepi-regress-quota-"));
const dataDir = join(home, "data");
mkdirSync(dataDir, { recursive: true });
process.env.HOME = home;
process.env.FREEPI_PLUGIN_DATA_DIR = dataDir;
process.env.FREEPI_PLUGIN_PORT = "18894";
process.env.FREEPI_NO_SPAWN = "1";
process.env.FREEPI_NO_GRAVITY_PIXEL = "1";

const SLOW_MS = 5_000;
const daemon = http.createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    const json = (body) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (req.url === "/healthz") {
      json({
        service: "freepi-plugin", ok: true, pid: process.pid, sessionId: "s", startedAt: Date.now(),
        uptime_ms: 1, catalog: null, settings: {},
        cache: { hits: 0, misses: 0, savedBytes: 0, entries: 0, bytes: 0, hitRate: 0 },
        promptCache: { requests: 0, promptTokens: 0, cachedTokens: 0, hitRate: 0 },
      });
      return;
    }
    if (req.url === "/catalog") { json(null); return; }
    if (req.url === "/quota") {
      // A real account read that takes a few seconds: within the daemon's own
      // 20 s bound, well past the client's 3 s default.
      setTimeout(() => json({ ok: true, handle: "h", tier: "t", quota: {}, usage: {}, cache: {}, promptCache: {} }), SLOW_MS);
      return;
    }
    res.writeHead(404); res.end("{}");
  });
});
await new Promise((r) => daemon.listen(18894, "127.0.0.1", r));

const { writeServerState } = await import("../../src/runtime.ts");
await writeServerState(18894);
const { saveToken } = await import("../../src/token.ts");
await saveToken("q.eyJleHAiOjIwMDAwMDAwMDB9.s");

const registered = {};
const pi = {
  registerProvider() {},
  registerCommand(name, opts) { registered[name] = opts; },
  registerTool() {},
  on() {},
};
const mod = await import("../../src/index.ts");
await mod.default(pi);

const notices = [];
const ui = { notify: (m, t) => notices.push({ text: String(m), type: t }) };

for (const [label, args] of [["quota", "quota"], ["status", ""]]) {
  test(`/freepi ${label} resolves when the daemon answers slowly`, { timeout: 20_000 }, async () => {
    notices.length = 0;
    let threw = null;
    try { await registered.freepi.handler(args, { ui }); }
    catch (e) { threw = e; }
    assert.equal(threw, null, `handler rejected instead of reporting: ${threw?.name}: ${threw?.message}`);
    assert.ok(notices.length > 0, "the command must tell the user something");
  });
}

test.after(() => daemon.close());
