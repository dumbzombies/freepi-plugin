// Guards on the loopback API. This server spends the account's credits and has
// no password, so the ways a non-local caller reaches it are the security
// surface: a web page (any origin may POST to 127.0.0.1) and DNS rebinding (a
// public name resolving to 127.0.0.1 keeps its own Host header).
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "freepi-plugin-guards-"));
process.env.HOME = home;
process.env.FREEPI_PLUGIN_DATA_DIR = join(home, "data");
process.env.FREEPI_PLUGIN_PORT = "18710";
// Read at module load: a tiny body cap and a short turn deadline keep the test
// fast without shipping a 32 MiB fixture or waiting ten minutes.
process.env.FREEPI_MAX_BODY_BYTES = "2048";
process.env.FREEPI_TURN_TIMEOUT_MS = "400";
process.env.FREEPI_BASE_URL = "http://127.0.0.1:19931";

const JWT = `g.${Buffer.from(JSON.stringify({ exp: 2_000_000_000 })).toString("base64url")}.s`;

/** Upstream mode: "stall" hangs every completion (turn-deadline test);
 * "rate-limit" answers 429 with a retry-after hint. */
let upstreamMode = "stall";
const upstream = http.createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    if (req.url === "/client-version") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ min: "0.6.19", latest: "0.6.19", model: "m", models: [] }));
      return;
    }
    if (upstreamMode === "rate-limit") {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "30" });
      res.end(JSON.stringify({ error: { message: "no capacity", code: "rate_limited" } }));
      return;
    }
    // /ads/next and the completion both hang: the turn deadline must fire.
  });
});
await new Promise((r) => upstream.listen(19931, "127.0.0.1", r));

const { startServer } = await import("../src/server.ts");
const { saveToken } = await import("../src/token.ts");

await saveToken(JWT);
const running = await startServer();
const base = `http://127.0.0.1:${running.port}`;

function request(path, options = {}) {
  return fetch(`${base}${path}`, options);
}

test("health reports the service name so a host can tell it is talking to us", async () => {
  const health = await (await request("/healthz")).json();
  assert.equal(health.service, "freepi-plugin");
  assert.equal(health.ok, true);
});

test("a foreign Origin is refused before any work is done", async () => {
  const res = await request("/v1/models", { headers: { origin: "https://evil.example" } });
  assert.equal(res.status, 403);
  const body = await res.json();
  assert.equal(body.error.code, "foreign_origin");

  // "null" comes from sandboxed frames and file:// pages: not local either.
  const sandboxed = await request("/v1/models", { headers: { origin: "null" } });
  assert.equal(sandboxed.status, 403);

  // A completion attempt from a page is refused before the token is read.
  const completion = await request("/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://evil.example" },
    body: JSON.stringify({ model: "m", messages: [] }),
  });
  assert.equal(completion.status, 403);
});

test("loopback origins and origin-less native clients are served", async () => {
  for (const origin of ["http://127.0.0.1:8473", "http://localhost:5173", "http://[::1]:3000"]) {
    const res = await request("/v1/models", { headers: { origin } });
    assert.equal(res.status, 200, `origin ${origin} was rejected`);
  }
  assert.equal((await request("/v1/models")).status, 200);
});

test("a rebinding Host header is refused", async () => {
  // A page on attacker.example resolving to 127.0.0.1 reaches the socket with
  // its own Host: the port must not answer it.
  const res = await new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: running.port, path: "/v1/models", headers: { host: "attacker.example" } },
      (r) => {
        let body = "";
        r.on("data", (c) => (body += c));
        r.on("end", () => resolve({ status: r.statusCode, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
  assert.equal(res.status, 403);
  assert.equal(JSON.parse(res.body).error.code, "foreign_host");
});

test("oversized bodies get a readable 413 instead of a destroyed socket", async () => {
  const res = await request("/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "x".repeat(4096),
  });
  assert.equal(res.status, 413);
  assert.equal((await res.json()).error.code, "body_too_large");
  // The connection must not be reusable: its request was never parsed.
  assert.equal(res.headers.get("connection"), "close");
});

test("invalid JSON is a 400, not a 502 from upstream", async () => {
  const res = await request("/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{not json",
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, "invalid_json");
});

test("a stalled upstream becomes a 504 instead of a hung request", async () => {
  const started = Date.now();
  const res = await request("/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${JWT}` },
    body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hello" }] }),
  });
  assert.equal(res.status, 504);
  assert.equal((await res.json()).error.code, "upstream_timeout");
  assert.ok(Date.now() - started < 15_000, "the turn deadline did not fire");
});

test("a 429 keeps its retry-after so the host backs off instead of hammering", async () => {
  upstreamMode = "rate-limit";
  try {
    const res = await request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${JWT}` },
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hello" }] }),
    });
    assert.equal(res.status, 429);
    assert.equal(res.headers.get("retry-after"), "30");
    assert.equal((await res.json()).error.code, "rate_limited");
    // The error was not cached: a retry must reach upstream again.
    const again = await request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${JWT}` },
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hello" }] }),
    });
    assert.equal(again.status, 429);
    assert.equal(again.headers.get("x-freepi-cache"), "miss");
  } finally {
    upstreamMode = "stall";
  }
});
test("unknown routes are 404, wrong methods are not silently accepted", async () => {
  assert.equal((await request("/nope")).status, 404);
  // GET on a POST-only route: no route matched, and nothing was spent upstream.
  assert.equal((await request("/v1/chat/completions")).status, 404);
});

test.after(async () => {
  await running.close();
  upstream.close();
});
