// Regression: the ad cycle must mirror free-pi-cli's /ads/next headers.
//
// Upstream flags a session whose ad fetch lacks the CLI's ad headers, and
// every later completion on that session comes back 426 "unofficial Freepi
// client" — which, because runAdCycle() runs before every turn, used to mean
// every session the daemon minted was poisoned before its first chat (live:
// 2026-12-22, api.freepi.ai). The CLI always sends x-ad-context (payload or
// the "none" opt-out), x-ad-layout "2" and the underscore x-ad_trigger; the
// plugin sent a hyphenated x-ad-trigger and neither of the other two.
//
// Expected: every /ads/next the daemon sends carries the CLI-mirror headers,
// and a 426 unofficial-client refusal rotates the session instead of
// surfacing (isSessionRejected).
//
// Run: node --test test/regressions/ads-session-headers.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";

const home = mkdtempSync(join(process.env.HOME, "freepi-regress-ads-"));
process.env.HOME = home;
process.env.FREEPI_PLUGIN_DATA_DIR = join(home, "data");
process.env.FREEPI_PLUGIN_PORT = "18897"; // was 18894: quota-command.test.mjs claims it, and parallel node --test runs collide
process.env.FREEPI_BASE_URL = "http://127.0.0.1:19987";
process.env.FREEPI_NO_GRAVITY_PIXEL = "1";

const UNOFFICIAL = JSON.stringify({
  code: "upgrade_required",
  message: "You are using an unofficial Freepi client, which is not supported. "
    + "Switch to the real Freepi CLI (npx free-pi-cli@latest). To use Freepi from your own tool, get an API key "
    + "at https://freepi.ai/dashboard/api and set the base URL to https://inference.freepi.ai/api/v1.",
});
const refused = new Set();
const seen = [];
const adHeaders = [];
const upstream = http.createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    if (req.url === "/client-version") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ min: "0.6.28", latest: "0.6.45", model: "m", models: [] }));
      return;
    }
    if (req.url.startsWith("/ads/next")) {
      adHeaders.push(req.headers);
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.url === "/v1/chat/completions") {
      const session = req.headers["x-session-id"];
      seen.push(session);
      // The first session the daemon ever sends is refused with the unofficial
      // gate; sessions minted later pass. The gate is per-session upstream.
      if (refused.has(session)) {
        res.writeHead(426, { "content-type": "application/json" });
        res.end(UNOFFICIAL);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }));
      return;
    }
    res.writeHead(204);
    res.end();
  });
});

await new Promise((r) => upstream.listen(19987, "127.0.0.1", r));

const { startServer } = await import("../../src/server.ts");
const { saveToken } = await import("../../src/token.ts");
const JWT = "s.eyJleHAiOjIwMDAwMDAwMDB9.s";
await saveToken(JWT);
const running = await startServer();
refused.add(running.ctx.state.sessionId);

const send = () => fetch(`http://127.0.0.1:${running.port}/v1/chat/completions`, {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${JWT}` },
  body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }),
}).then(async (r) => ({ status: r.status, body: await r.text() }));

test("an unofficial-client 426 rotates the session and the turn still succeeds", { timeout: 20_000 }, async () => {
  const out = await send();
  assert.equal(out.status, 200, `expected the replay to succeed, got ${out.status} ${out.body}`);

  const sessions = [...new Set(seen)];
  assert.ok(sessions.length >= 2, `the refused session should have been rotated; upstream saw ${JSON.stringify(seen)}`);
  // The rotated id is the one now in state, and it must not be the refused one.
  assert.notEqual(running.ctx.state.sessionId, sessions[0]);
});

test("every /ads/next mirrors the CLI's headers", () => {
  assert.ok(adHeaders.length >= 2, `an ad cycle should have run per turn attempt; saw ${adHeaders.length}`);
  for (const [i, h] of adHeaders.entries()) {
    assert.equal(h["x-ad-context"], "none", `ad fetch ${i} missing the x-ad-context opt-out`);
    assert.equal(h["x-ad-layout"], "2", `ad fetch ${i} missing the CLI layout version`);
    assert.equal(h["x-ad_trigger"], "user_message", `ad fetch ${i} must use the underscore trigger header`);
    assert.ok(!("x-ad-trigger" in h), `ad fetch ${i} sent the hyphenated trigger the server does not know`);
    assert.ok(h["x-session-id"], `ad fetch ${i} missing its session id`);
    assert.ok(h["x-client-version"], `ad fetch ${i} missing the client version`);
    assert.ok(h["x-client-os"] && h["x-client-arch"], `ad fetch ${i} missing the platform headers`);
  }
});

test.after(async () => {
  await running.close();
  upstream.close();
});
