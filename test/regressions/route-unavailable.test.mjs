// Regression: an overloaded free route (`route_unavailable`) dead-ends a turn.
//
// free-pi balances the free tier across model routes. When one is overloaded it
// answers 502 {"reason":"route_unavailable","suggested_model":"particle",…}
// and the plugin relayed it verbatim, so the host saw a failed turn even
// though the gateway itself named a model that could take it.
//
// Expected: one bounded recovery — replay on the suggested model when it
// differs from the requested one; otherwise (same model, or none named) wait
// FREEPI_ROUTE_RETRY_MS and replay unchanged. The recovery never cascades: a
// failed replay relays the ORIGINAL route refusal, and a non-route 502 is
// untouched (single upstream hit).
//
// Run: node --test test/regressions/route-unavailable.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";

const home = mkdtempSync(join(process.env.HOME, "freepi-regress-route-"));
process.env.HOME = home;
process.env.FREEPI_PLUGIN_DATA_DIR = join(home, "data");
process.env.FREEPI_PLUGIN_PORT = "18896";
process.env.FREEPI_BASE_URL = "http://127.0.0.1:19986";
process.env.FREEPI_NO_GRAVITY_PIXEL = "1";
process.env.FREEPI_ROUTE_RETRY_MS = "150";

const upstreamPort = 19986;
const seen = []; // { model, session } per /v1/chat/completions hit
let respond = () => {}; // set per test: (model) => void (async response)

const ROUTE_502 = (suggested) => JSON.stringify({
  reason: "route_unavailable",
  suggested_model: suggested,
  message: "The free model is overloaded right now. Wait a moment and try again.",
  code: "upstream_error",
  type: "free_pi_error",
});

const upstream = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    if (req.url === "/client-version") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ min: "0.6.19", latest: "0.6.19", model: "m", models: [] }));
      return;
    }
    if (req.url === "/ads/next") { res.writeHead(204); res.end(); return; }
    if (req.url === "/v1/chat/completions") {
      const asked = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      seen.push({ model: asked.model, session: req.headers["x-session-id"] });
      respond(asked.model, res);
      return;
    }
    res.writeHead(204);
    res.end();
  });
});
await new Promise((r) => upstream.listen(upstreamPort, "127.0.0.1", r));

const okJson = (res, content) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }] }));
};

const { startServer } = await import("../../src/server.ts");
const { saveToken } = await import("../../src/token.ts");
const JWT = "s.eyJleHAiOjIwMDAwMDAwMDB9.s";
await saveToken(JWT);
const running = await startServer();

// Each turn sends distinct prompt text: the exact-response cache keys on the
// raw body, and a success from an earlier scenario must not answer a later one.
const send = (model, n) => fetch(`http://127.0.0.1:${running.port}/v1/chat/completions`, {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${JWT}` },
  body: JSON.stringify({ model, messages: [{ role: "user", content: `hi-${n}` }] }),
}).then(async (r) => ({ status: r.status, body: await r.text() }));

test("failover replays on the gateway's suggested model", { timeout: 20_000 }, async () => {
  seen.length = 0;
  respond = (model, res) => {
    if (model === "alpha") {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(ROUTE_502("particle"));
      return;
    }
    okJson(res, `answered by ${model}`);
  };
  const out = await send("alpha", 1);
  assert.equal(out.status, 200);
  assert.deepEqual(seen.map((s) => s.model), ["alpha", "particle"],
    `expected one replay on the suggested model; upstream saw ${JSON.stringify(seen)}`);
  assert.match(out.body, /answered by particle/);
});

test("same-model refusal waits, then replays once unchanged", { timeout: 20_000 }, async () => {
  seen.length = 0;
  let hits = 0;
  respond = (model, res) => {
    if (hits++ === 0) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(ROUTE_502(model));
      return;
    }
    okJson(res, "recovered");
  };
  const started = Date.now();
  const out = await send("particle", 2);
  assert.equal(out.status, 200);
  assert.equal(seen.length, 2, `expected exactly one pause-and-replay; upstream saw ${JSON.stringify(seen)}`);
  assert.ok(Date.now() - started >= 150, "the replay must wait out the route-retry delay");
});

test("a persistently overloaded route relays the refusal after one recovery", { timeout: 20_000 }, async () => {
  seen.length = 0;
  respond = (_model, res) => {
    res.writeHead(502, { "content-type": "application/json" });
    res.end(ROUTE_502("particle"));
  };
  const out = await send("alpha", 3);
  assert.equal(out.status, 502);
  assert.equal(seen.length, 2, `the recovery is bounded to one replay; upstream saw ${JSON.stringify(seen)}`);
  assert.match(out.body, /route_unavailable/);
  assert.match(out.body, /suggested_model/);
});

test("a failed recovery relays the original route refusal, not the replay's error", { timeout: 20_000 }, async () => {
  seen.length = 0;
  respond = (model, res) => {
    if (model === "alpha") {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(ROUTE_502("particle"));
      return;
    }
    // The suggested route rejects the account (e.g. premium without credits).
    res.writeHead(403, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "model requires premium credits", code: "model_requires_credits" } }));
  };
  const out = await send("alpha", 4);
  assert.equal(out.status, 502, "the original 502 is what reaches the client");
  assert.match(out.body, /route_unavailable/);
  assert.doesNotMatch(out.body, /model_requires_credits/);
});

test("a 502 that is not a route refusal passes through untouched", { timeout: 20_000 }, async () => {
  seen.length = 0;
  respond = (_model, res) => {
    res.writeHead(502, { "content-type": "application/json" });
    res.end(JSON.stringify({ reason: "upstream_crash", code: "upstream_error", type: "free_pi_error" }));
  };
  const out = await send("alpha", 5);
  assert.equal(out.status, 502);
  assert.equal(seen.length, 1, `no recovery for a non-route failure; upstream saw ${JSON.stringify(seen)}`);
  assert.match(out.body, /upstream_crash/);
});

test.after(async () => {
  await running.close();
  upstream.close();
});
