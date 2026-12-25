// Regression: the shared disk cache ignores which upstream produced a body.
//
// BUG-8 (medium). `ResponseCache.key()` (src/cache.ts) hashes the request body
// plus the credential scope only. The disk tier is shared by every daemon on the
// box (`CACHE_DIR`, default `~/.freepi-plugin/cache`), and `baseUrl` is a
// restart-scoped setting — so pointing a daemon at a different upstream (dev
// proxy, staging, a stubbed BASE_URL) keeps serving bodies the *previous*
// upstream produced, because the key is identical.
//
// Measured: daemon A (baseUrl = stub A) stores a turn; daemon B started later on
// the same CACHE_DIR but baseUrl = stub B replays A's body —
//   A: miss  content=A
//   B: hit-disk content=A (WRONG)
//
// Same root cause family as the credential scope (H-1 in memory.md): the key
// covers what the client sent, not where it was sent. Expected: a body produced
// by another upstream is not a hit.
//
// Fix: fold `settings.baseUrl` into the scope (`key(raw, `${baseUrl}|${jwt}`)`)
// or into CACHE_DIR per upstream.
//
// Run: node --test test/regressions/cache-upstream-scope.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";

const dir = mkdtempSync(join(process.env.HOME, "freepi-regress-xbase-"));
process.env.HOME = dir;
process.env.FREEPI_PLUGIN_DATA_DIR = join(dir, "data");
process.env.FREEPI_CACHE_DIR = join(dir, "cache"); // one disk tier for both daemons
process.env.FREEPI_NO_GRAVITY_PIXEL = "1";

const JWT = "x.eyJleHAiOjIwMDAwMDAwMDB9.s";

function stub(label) {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.url === "/client-version") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ min: "0.6.19", latest: "0.6.19", model: "m", models: [] }));
        return;
      }
      if (req.url === "/ads/next") { res.writeHead(204); res.end(); return; }
      if (req.url === "/v1/chat/completions") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: label }, finish_reason: "stop" }] }));
        return;
      }
      res.writeHead(204); res.end();
    });
  });
  // Ephemeral ports: hard-coded ones collide with whatever else lives on the
  // box (a local proxy held 18901 and this file could not even bind).
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r(server)));
}

/** A port that is free right now, for a daemon bound a moment later. */
async function freePort() {
  const { createServer } = await import("node:net");
  const s = createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const port = s.address().port;
  await new Promise((r) => s.close(r));
  return port;
}

const upA = await stub("FROM-UPSTREAM-A");
const upB = await stub("FROM-UPSTREAM-B");

const { startServer } = await import("../../src/server.ts");
const { defaultSettings } = await import("../../src/settings.ts");
const { saveToken } = await import("../../src/token.ts");
await saveToken(JWT);

const settingsA = { ...defaultSettings(), baseUrl: `http://127.0.0.1:${upA.address().port}`, port: await freePort() };
const settingsB = { ...defaultSettings(), baseUrl: `http://127.0.0.1:${upB.address().port}`, port: await freePort() };

const body = JSON.stringify({ model: "m", messages: [{ role: "user", content: "same question" }] });
const post = async (port) => {
  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${JWT}` },
    body,
  });
  return { layer: res.headers.get("x-freepi-cache"), text: await res.text() };
};

test("a body stored by one upstream is not replayed by another", { timeout: 20_000 }, async () => {
  const daemonA = await startServer(settingsA);
  let daemonB = null;
  try {
    const a = await post(settingsA.port);
    assert.equal(a.layer, "miss");
    assert.match(a.text, /FROM-UPSTREAM-A/);

    // Wait for the disk tier to hold A's entry: `store()` persists after the
    // response body has been read, so starting B immediately can race it.
    const index = join(dir, "cache", "index.json");
    for (let i = 0; i < 100; i++) {
      const exists = await import("node:fs/promises").then((fs) => fs.readFile(index, "utf8")).then(
        (t) => Object.keys(JSON.parse(t).entries ?? {}).length > 0,
        () => false,
      );
      if (exists) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    // B comes up afterwards, so it loads A's disk entry.
    daemonB = await startServer(settingsB);
    const b = await post(settingsB.port);
    assert.match(b.text, /FROM-UPSTREAM-B/, `daemon on ${settingsB.baseUrl} served "${b.text.slice(0, 120)}" (layer ${b.layer})`);
  } finally {
    await daemonA.close();
    await daemonB?.close();
    upA.close();
    upB.close();
  }
});
