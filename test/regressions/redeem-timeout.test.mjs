// Regression: the 3 s DaemonClient timeout overrides the 20 s redeem budget.
//
// BUG-4 (medium). `DaemonClient.request()` in src/api.ts builds its init as
//
//     fetch(url, { ...init, signal: AbortSignal.timeout(this.timeoutMs) })
//
// `signal` is spread *last*, so a per-call signal from the caller is always
// discarded: `redeem()` sets `AbortSignal.timeout(20_000)` (the daemon bounds
// its own upstream call at 15 s, so the hop needs headroom) and then gets the
// default 3 s cap. Any daemon whose account read takes 3–15 s is reported to
// the user as "Couldn't reach the free-pi daemon", which is a lie and invites a
// duplicate redeem of a one-shot code.
//
// Measured: redeem against a daemon answering after 5 s gives
//   elapsed: 3036 ms  result: {ok:false, code:"daemon_unavailable", message:"…aborted due to timeout"}
// while the same /v1/redeem through the daemon (Upstream.redeem) is allowed 15 s.
//
// Fix: honour the caller's signal — `signal: init?.signal ?? AbortSignal.timeout(this.timeoutMs)`.
//
// Run: node --test test/regressions/redeem-timeout.test.mjs   (~6 s)
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

const DELAY_MS = 5_000;
const daemon = http.createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    setTimeout(() => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, credits_added: 100, balance: 500 }));
    }, DELAY_MS);
  });
});
await new Promise((r) => daemon.listen(19982, "127.0.0.1", r));

const { DaemonClient } = await import("../../src/api.ts");

test("redeem waits for the daemon rather than aborting at the default 3 s", { timeout: 20_000 }, async () => {
  const started = Date.now();
  const result = await new DaemonClient(19982).redeem("a.eyJleHAiOjIwMDAwMDAwMDB9.s", "FREEPI-AAAA-BBBB");
  const elapsed = Date.now() - started;
  assert.equal(result.ok, true, `expected the daemon's answer, got ${JSON.stringify(result)}`);
  assert.ok(elapsed >= DELAY_MS - 500, `aborted early after ${elapsed} ms instead of waiting ~${DELAY_MS}`);
});

test("a caller-supplied signal is honoured (request keeps it)", async () => {
  const started = Date.now();
  const client = new DaemonClient(19982, 200); // short default
  const result = await client.redeem("a.eyJleHAiOjIwMDAwMDAwMDB9.s", "FREEPI-AAAA-BBBB");
  assert.equal(result.ok, true, "the 20 s call budget must win over the short default");
  assert.ok(Date.now() - started > 500, "the request was cut at the client default");
});

test.after(() => daemon.close());
