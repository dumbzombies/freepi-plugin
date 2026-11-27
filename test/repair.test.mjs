// Ported vibe-spec proxy optimizations: SSE ASCII escaping, tool-call delta
// buffering + truncation repair, reasoning-effort clamping, starvation retry,
// stream idle timeout. Each test fails on the pre-port code.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "freepi-plugin-repair-"));
process.env.HOME = home;
process.env.FREEPI_PLUGIN_DATA_DIR = join(home, "data");
process.env.FREEPI_PLUGIN_PORT = "18503";
process.env.FREEPI_CACHE = "0"; // every case must reach upstream, not a cache
process.env.FREEPI_STREAM_IDLE_MS = "200";
// Must be set before src/config.ts is imported: the module reads it at load.
process.env.FREEPI_BASE_URL = "http://127.0.0.1:19998";

const { startServer } = await import("../src/server.ts");
const { saveToken } = await import("../src/token.ts");
const repair = await import("../src/repair.ts");

const SSE = "text/event-stream";

/** Start a mock upstream whose /v1/chat/completions handler is `onChat`. */
function mockUpstream(onChat) {
  const posts = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.url === "/client-version") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ min: "0.6.19", latest: "0.6.19", model: "m", models: [] }));
        return;
      }
      if (req.url === "/ads/next") {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.url === "/v1/chat/completions") {
        const body = Buffer.concat(chunks).toString("utf8");
        posts.push({ headers: req.headers, body: JSON.parse(body) });
        onChat(JSON.parse(body), res, posts.length);
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  return { server, posts };
}

/** POST a completion and collect the raw response text. */
function postCompletions(port, body) {
  return new Promise((resolve) => {
    const req = http.request(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: "Bearer jwt-test", "content-type": "application/json" },
    }, (res) => {
      const bufs = [];
      res.on("data", (c) => bufs.push(c));
      res.once("end", () => resolve({ status: res.statusCode, text: Buffer.concat(bufs).toString("utf8"), headers: res.headers }));
      res.once("close", () => resolve({ status: res.statusCode, text: Buffer.concat(bufs).toString("utf8"), headers: res.headers }));
    });
    req.on("error", () => resolve({ status: 0, text: "", headers: {} }));
    req.end(JSON.stringify(body));
  });
}

const sse = (evt) => `data: ${JSON.stringify(evt)}\n\n`;

test("sseJson escapes non-ASCII so multi-byte characters survive any chunking", () => {
  const encoded = repair.sseJson({ text: "東京 — ok 😀" });
  // Bytes on the wire are ASCII; the value decodes back to the original.
  assert.match(encoded, /^[\x00-\x7f]*$/);
  assert.equal(JSON.parse(encoded).text, "東京 — ok 😀");
});

test("fragmented tool-call deltas reach the client as one complete tool call", async () => {
  const { server } = mockUpstream((body, res) => {
    res.writeHead(200, { "content-type": SSE });
    // One logical tool call split into three argument fragments.
    res.write(sse({ object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] }));
    res.write(sse({ object: "chat.completion.chunk", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "lookup", arguments: '{"city":' } }] }, finish_reason: null }] }));
    res.write(sse({ object: "chat.completion.chunk", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"東京"' } }] }, finish_reason: null }] }));
    res.write(sse({ object: "chat.completion.chunk", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "}" } }] }, finish_reason: null }] }));
    res.write(sse({ object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }));
    res.end();
  });
  await new Promise((r) => server.listen(19998, "127.0.0.1", r));
  await saveToken("jwt-test");
  const running = await startServer();
  try {
    const out = await postCompletions(running.port, { model: "m", messages: [], stream: true });
    assert.equal(out.status, 200);
    // Wire bytes stay ASCII even though the arguments carry CJK.
    assert.match(out.text, /^[\x00-\x7f]*$/);
    const frames = out.text
      .split("\n\n")
      .filter((f) => f.startsWith("data: {"))
      .map((f) => JSON.parse(f.slice(6)));
    const calls = frames.flatMap((f) => f.choices?.[0]?.delta?.tool_calls ?? []);
    assert.equal(calls.length, 1, `expected one reassembled tool-call frame, got ${calls.length}`);
    assert.deepEqual(JSON.parse(calls[0].function.arguments), { city: "東京" });
    assert.equal(calls[0].function.name, "lookup");
    assert.equal(calls[0].id, "call_1");
    // The finish chunk arrives after the call, not interleaved with it.
    const finishAt = frames.findIndex((f) => f.choices?.[0]?.finish_reason === "tool_calls");
    const callAt = frames.findIndex((f) => f.choices?.[0]?.delta?.tool_calls);
    assert.ok(finishAt > callAt, "finish chunk must follow the tool call");
    assert.match(out.text.trimEnd(), /data: \[DONE\]$/);
  } finally {
    await running.close();
    server.close();
  }
});

test("truncated tool arguments are repaired into parseable JSON", async () => {
  const { server } = mockUpstream((body, res) => {
    res.writeHead(200, { "content-type": SSE });
    // Upstream ran out of output budget mid-arguments: unbalanced '{"path":'
    res.write(sse({ object: "chat.completion.chunk", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "write_file", arguments: '{"path":"src/a.ts","content":"export const a = 1;' } }] }, finish_reason: null }] }));
    res.write(sse({ object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "length" }] }));
    res.end();
  });
  await new Promise((r) => server.listen(19998, "127.0.0.1", r));
  await saveToken("jwt-test");
  const running = await startServer();
  try {
    const out = await postCompletions(running.port, { model: "m", messages: [], stream: true });
    const frames = out.text.split("\n\n").filter((f) => f.startsWith("data: {")).map((f) => JSON.parse(f.slice(6)));
    const call = frames.flatMap((f) => f.choices?.[0]?.delta?.tool_calls ?? [])[0];
    assert.ok(call, "tool call frame missing");
    const args = JSON.parse(call.function.arguments); // throws if the repair failed
    assert.equal(args.path, "src/a.ts");
    assert.equal(args.content, "export const a = 1;");
    // Upstream's own reason is preserved: the call was cut by its token cap.
    assert.ok(frames.some((f) => f.choices?.[0]?.finish_reason === "length"));
  } finally {
    await running.close();
    server.close();
  }
});

test("reasoning_effort is clamped on the upstream copy only", async () => {
  const { server, posts } = mockUpstream((body, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }));
  });
  await new Promise((r) => server.listen(19998, "127.0.0.1", r));
  await saveToken("jwt-test");
  const running = await startServer();
  try {
    const minimal = await postCompletions(running.port, { model: "m", messages: [], reasoning_effort: "minimal" });
    assert.equal(minimal.status, 200);
    assert.equal(posts.at(-1).body.reasoning_effort, "low", "minimal must map to the weakest supported level");

    await postCompletions(running.port, { model: "m", messages: [], reasoning_effort: "xhigh" });
    assert.equal(posts.at(-1).body.reasoning_effort, "low", "an out-of-range effort drops to the weakest level");

    await postCompletions(running.port, { model: "m", messages: [], reasoning_effort: "medium" });
    assert.equal(posts.at(-1).body.reasoning_effort, "medium", "an in-range effort stands");
  } finally {
    await running.close();
    server.close();
  }
});

test("a starved JSON turn is retried once at a lower effort with a fresh turn id", async () => {
  const { server, posts } = mockUpstream((body, res, n) => {
    res.writeHead(200, { "content-type": "application/json" });
    if (n === 1) {
      // finish_reason length + empty content: the budget went to reasoning.
      res.end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "" }, finish_reason: "length" }], usage: { completion_tokens: 64 } }));
      return;
    }
    res.end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "second answer" }, finish_reason: "stop" }] }));
  });
  await new Promise((r) => server.listen(19998, "127.0.0.1", r));
  await saveToken("jwt-test");
  const running = await startServer();
  try {
    const out = await postCompletions(running.port, { model: "m", messages: [], reasoning_effort: "high" });
    assert.equal(out.status, 200);
    assert.equal(posts.length, 2, `expected exactly 2 upstream POSTs, got ${posts.length}`);
    assert.equal(posts[1].body.reasoning_effort, "medium", "retry must lower the effort one rung");
    assert.notEqual(posts[0].headers["x-turn-id"], posts[1].headers["x-turn-id"], "retry must carry a fresh turn id");
    assert.match(out.text, /second answer/, "the client must receive the recovered answer");
  } finally {
    await running.close();
    server.close();
  }
});

test("a starved turn whose retry is unavailable stays a single POST", async () => {
  const { server, posts } = mockUpstream((body, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "" }, finish_reason: "length" }] }));
  });
  await new Promise((r) => server.listen(19998, "127.0.0.1", r));
  await saveToken("jwt-test");
  const running = await startServer();
  try {
    // "low" is already the floor: no lower rung exists, so no second spend.
    await postCompletions(running.port, { model: "m", messages: [], reasoning_effort: "low" });
    assert.equal(posts.length, 1, `expected 1 upstream POST, got ${posts.length}`);
  } finally {
    await running.close();
    server.close();
  }
});

test("a silently stalled stream is terminated by the idle watchdog", async () => {
  const { server } = mockUpstream((body, res) => {
    res.writeHead(200, { "content-type": SSE });
    res.write(sse({ object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "partial" }, finish_reason: null }] }));
    // …and then nothing at all: no further chunk, no end, no error.
  });
  await new Promise((r) => server.listen(19998, "127.0.0.1", r));
  await saveToken("jwt-test");
  const running = await startServer();
  try {
    const started = Date.now();
    const out = await postCompletions(running.port, { model: "m", messages: [], stream: true });
    const elapsed = Date.now() - started;
    // FREEPI_STREAM_IDLE_MS=200: the old code hangs to the 60-minute turn cap.
    assert.ok(elapsed < 4000, `stalled stream was not terminated in time (${elapsed} ms)`);
    assert.match(out.text, /stream_idle_timeout/, "the host must see a terminated turn, not silence");
    assert.match(out.text, /partial/, "bytes delivered before the stall must not be lost");
  } finally {
    await running.close();
    server.close();
  }
});
