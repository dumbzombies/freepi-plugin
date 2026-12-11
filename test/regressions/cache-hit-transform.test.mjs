// Regression: a cache HIT replays raw upstream bytes instead of the
// transformed stream a MISS produces.
//
// BUG-2 (high). src/server.ts `completions()` caches the *upstream* body
// (`ctx.cache.run` stores the teed drain) and only runs `StreamTransform` on
// the miss path (`pipe(res, run.stream, client, { transform })`). A later hit
// writes the stored bytes straight through. Three observable consequences, all
// reproduced here on one 200-OK upstream stream:
//
//  a) tool-call arguments arrive in fragments, not one complete frame;
//  b) truncated tool arguments that a miss repairs into valid JSON are
//     replayed broken (JSON.parse fails) on a hit;
//  c) a stream that ended without finish_reason gets the miss-side
//     `incomplete_stream` error frame + `[DONE]`, while the hit serves the
//     truncated body silently — a host sees a "successful" incomplete turn.
//
// Also: the ASCII-escaping invariant (`every body this server emits on the
// wire is ASCII`) holds only on misses.
//
// Root cause: the cache sits *before* the transform. Store the post-transform
// bytes, or re-run the transform on hit; either way hit and miss must produce
// the same frames.
//
// Run: node --test test/regressions/cache-hit-transform.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";

const home = mkdtempSync(join(process.env.HOME, "freepi-regress-cachehit-"));
process.env.HOME = home;
process.env.FREEPI_PLUGIN_DATA_DIR = join(home, "data");
process.env.FREEPI_PLUGIN_PORT = "18892";
process.env.FREEPI_BASE_URL = "http://127.0.0.1:19981";
process.env.FREEPI_NO_GRAVITY_PIXEL = "1";

const JWT = "r.eyJleHAiOjIwMDAwMDAwMDB9.s";
let upstreamBody = "";

const upstream = http.createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    if (req.url === "/client-version") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ min: "0.6.19", latest: "0.6.19", model: "m", models: [] }));
      return;
    }
    if (req.url === "/v1/chat/completions") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(upstreamBody);
      return;
    }
    res.writeHead(204);
    res.end();
  });
});
await new Promise((r) => upstream.listen(19981, "127.0.0.1", r));

const { startServer } = await import("../../src/server.ts");
const { saveToken } = await import("../../src/token.ts");
await saveToken(JWT);
const running = await startServer();
const url = `http://127.0.0.1:${running.port}/v1/chat/completions`;

/** POST twice with the SAME body: first is a miss, second a hit. */
async function missAndHit(bodyText) {
  const post = async () => {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${JWT}` },
      body: bodyText,
    });
    return { layer: res.headers.get("x-freepi-cache"), text: await res.text() };
  };
  const miss = await post();
  const hit = await post();
  return { miss, hit };
}

function toolArgs(text) {
  for (const frame of text.split("\n\n")) {
    if (!frame.startsWith("data: ") || frame.includes("[DONE]")) continue;
    const evt = JSON.parse(frame.slice(6));
    const call = evt.choices?.[0]?.delta?.tool_calls?.[0];
    if (call?.function?.arguments) return call.function.arguments;
  }
  return null;
}

test("cache hit: truncated tool arguments are repaired exactly like a miss", async () => {
  upstreamBody = [
    'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","type":"function","function":{"name":"read","arguments":"{\\"path\\":\\"a.txt"}}]},"finish_reason":null}]}',
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}',
    "data: [DONE]", "",
  ].join("\n\n");

  const { miss, hit } = await missAndHit(JSON.stringify({
    model: "m", stream: true, messages: [{ role: "user", content: "read a.txt" }],
  }));

  assert.equal(miss.layer, "miss");
  assert.equal(hit.layer, "hit-memory");
  const missArgs = toolArgs(miss.text);
  const hitArgs = toolArgs(hit.text);
  assert.equal(missArgs, '{"path":"a.txt"}', "miss must repair the truncated arguments");
  assert.equal(hitArgs, missArgs, "a hit must deliver the same repaired arguments as a miss");
});

test("cache hit: an unfinished stream still ends in incomplete_stream + [DONE]", async () => {
  upstreamBody = 'data: {"choices":[{"index":0,"delta":{"content":"partial"},"finish_reason":null}]}\n\n';

  const { miss, hit } = await missAndHit(JSON.stringify({
    model: "m", stream: true, messages: [{ role: "user", content: "hi" }],
  }));

  assert.equal(miss.layer, "miss");
  assert.equal(hit.layer, "hit-memory");
  assert.match(miss.text, /incomplete_stream/, "miss reports the truncation");
  assert.match(miss.text, /\[DONE\]/, "miss terminates the SSE stream");
  assert.match(hit.text, /incomplete_stream/, "a hit must report the truncation too, not serve it silently");
  assert.match(hit.text, /\[DONE\]/, "a hit must terminate the SSE stream");
});

test("cache hit: bodies stay ASCII-escaped on the wire", async () => {
  upstreamBody = [
    'data: {"choices":[{"index":0,"delta":{"content":"東京"},"finish_reason":null}]}',
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
    "data: [DONE]", "",
  ].join("\n\n");

  const { miss, hit } = await missAndHit(JSON.stringify({
    model: "m", stream: true, messages: [{ role: "user", content: "utf8" }],
  }));

  const ascii = (s) => [...s].every((ch) => ch.charCodeAt(0) < 128);
  assert.equal(miss.layer, "miss");
  assert.equal(hit.layer, "hit-memory");
  assert.ok(ascii(miss.text), "miss body is ASCII-escaped");
  assert.ok(ascii(hit.text), "hit body must be ASCII-escaped too");
});

test.after(async () => {
  await running.close();
  upstream.close();
});
