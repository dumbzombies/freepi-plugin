// Regression: concurrent session rotation retires a live session.
//
// BUG-5 (medium). `completeWithSessionRetry()` in src/state.ts reads
// `ctx.state.sessionId`, finds it spent, and calls `rotateSession()` — which
// unconditionally mints a NEW id and overwrites the shared state. Two turns in
// flight both see the old id, both rotate, and the second rotation retires the
// session the first turn just started using. Upstream allows 4 concurrent
// sessions; this wastes them and, with three parallel turns, can leave a
// turn retried onto a session that is already retired.
//
// Measured (FREEPI upstream stub answering "session is too long" for the old id):
//   sessions seen upstream: ["old-session","old-session", <rotated-1>, <rotated-2>]
//   rotations logged: 2, second says "retired <rotated-1>" — a session that was
//   alive and in use 400 ms earlier.
//
// Expected: one rotation per spent session; the other in-flight turn replays on
// the SAME fresh id (a shared promise / single-flight), not a second one.
//
// Run: node --test test/regressions/session-rotation.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";

const home = mkdtempSync(join(process.env.HOME, "freepi-regress-session-"));
process.env.HOME = home;
process.env.FREEPI_PLUGIN_DATA_DIR = join(home, "data");
process.env.FREEPI_PLUGIN_PORT = "18893";
process.env.FREEPI_BASE_URL = "http://127.0.0.1:19983";
process.env.FREEPI_NO_GRAVITY_PIXEL = "1";

const spent = "old-session";
const seen = [];
const upstream = http.createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    if (req.url === "/client-version") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ min: "0.6.19", latest: "0.6.19", model: "m", models: [] }));
      return;
    }
    if (req.url === "/ads/next") { res.writeHead(204); res.end(); return; }
    if (req.url === "/v1/chat/completions") {
      const session = req.headers["x-session-id"];
      seen.push(session);
      if (session === spent) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "session is too long", code: "session_too_long" } }));
        return;
      }
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }));
      }, 400);
      return;
    }
    res.writeHead(204);
    res.end();
  });
});
await new Promise((r) => upstream.listen(19983, "127.0.0.1", r));

const { startServer } = await import("../../src/server.ts");
const { saveToken } = await import("../../src/token.ts");
const JWT = "s.eyJleHAiOjIwMDAwMDAwMDB9.s";
await saveToken(JWT);
const running = await startServer();
running.ctx.state.sessionId = spent;

test("two concurrent turns on a spent session rotate exactly once", { timeout: 20_000 }, async () => {
  const send = (n) => fetch(`http://127.0.0.1:${running.port}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${JWT}` },
    body: JSON.stringify({ model: "m", messages: [{ role: "user", content: `p${n}` }] }),
  }).then(async (r) => ({ status: r.status, body: await r.text() }));

  const out = await Promise.all([send(1), send(2)]);
  assert.deepEqual(out.map((o) => o.status), [200, 200]);

  const afterSpent = seen.filter((s) => s !== spent);
  assert.equal(new Set(afterSpent).size, 1,
    `one rotation should serve both replays; upstream saw ${JSON.stringify(seen)}`);
});

test.after(async () => {
  await running.close();
  upstream.close();
});
