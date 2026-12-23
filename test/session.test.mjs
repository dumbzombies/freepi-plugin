// Session lifecycle: free-pi meters a *session* (one CLI run, keyed by
// x-session-id). Once it is spent, every later completion fails with
// "session is too long" even after compaction, so the plugin retires the
// session and replays once. Getting this wrong either breaks long agent runs
// or burns a second paid turn on errors that a retry cannot fix.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "freepi-plugin-session-"));
process.env.HOME = home;
process.env.FREEPI_PLUGIN_DATA_DIR = join(home, "data");

const { completeWithSessionRetry, createState, isSessionRejected, isSessionTooLong } = await import("../src/state.ts");

/** Upstream stub that records each turn and answers from a script. */
function fakeUpstream(replies) {
  const calls = [];
  return {
    calls,
    runAdCycle: async (_jwt, sessionId, turnId) => { calls.push({ kind: "ad", sessionId, turnId }); },
    completions: async (_jwt, _body, _signal, opts) => {
      calls.push({ kind: "chat", sessionId: opts.sessionId, turnId: opts.turnId });
      const reply = replies.shift() ?? { status: 200, body: "{}" };
      return new Response(reply.body, {
        status: reply.status,
        headers: { "content-type": "application/json", ...(reply.headers ?? {}) },
      });
    },
  };
}

function ctxWith(upstream) {
  return {
    upstream,
    state: { sessionId: "session-1", startedAt: 0 },
    settings: {},
    cache: null,
    promptCache: { record() {}, stats: () => ({}) },
  };
}

test("only a spent session is retried; every other error passes through", () => {
  assert.equal(isSessionTooLong(400, '{"error":"session is too long"}'), true);
  assert.equal(isSessionTooLong(400, '{"code":"session_too_long"}'), true);
  assert.equal(isSessionTooLong(400, '{"message":"session token budget exceeded"}'), true);
  assert.equal(isSessionTooLong(429, '{"error":"too many requests"}'), false);
  // The concurrent-session cap is a different remedy: rotating would make it worse.
  assert.equal(isSessionTooLong(409, '{"error":"concurrent session limit reached"}'), false);
  assert.equal(isSessionTooLong(200, "session is too long"), false);
});

test("only the session-refusal 426 rotates; the version gate's 426 does not", () => {
  const UNOFFICIAL =
    '{"code":"upgrade_required","message":"You are using an unofficial Freepi client, which is not supported. '
    + 'Switch to the real Freepi CLI (npx free-pi-cli@latest). To use Freepi from your own tool, get an API key '
    + 'at https://freepi.ai/dashboard/api and set the base URL to https://inference.freepi.ai/api/v1."}';
  const BELOW_MIN =
    '{"code":"upgrade_required","message":"your free-pi-cli 0.6.19 is below the required minimum (0.6.28); '
    + 'update with: npx free-pi-cli@latest"}';
  assert.equal(isSessionRejected(426, UNOFFICIAL), true);
  assert.equal(isSessionRejected(426, '{"message":"This request did not come from the Freepi CLI."}'), true);
  // A body that names a required version is the update gate: rotating cannot help.
  assert.equal(isSessionRejected(426, BELOW_MIN), false);
  // The session-expiry gate only ever speaks 426.
  assert.equal(isSessionRejected(400, UNOFFICIAL), false);
  assert.equal(isSessionRejected(200, UNOFFICIAL), false);
});

test("a session-refusal 426 is retired and the turn replayed once", async () => {
  const upstream = fakeUpstream([
    { status: 426, body: '{"code":"upgrade_required","message":"You are using an unofficial Freepi client, '
      + 'which is not supported. Switch to the real Freepi CLI."}' },
    { status: 200, body: '{"ok":true}' },
  ]);
  const ctx = ctxWith(upstream);
  const out = await completeWithSessionRetry(ctx, "jwt", "{}", new AbortController().signal);

  assert.equal(out.retried, true);
  assert.notEqual(ctx.state.sessionId, "session-1", "the refused session id was kept");
  const chats = upstream.calls.filter((c) => c.kind === "chat");
  assert.equal(chats.length, 2);
  assert.equal(chats[0].sessionId, "session-1");
  assert.equal(chats[1].sessionId, out.sessionId);
  // The rotation is persisted: a restarted plugin must not re-adopt the dead id.
  assert.equal((await readFile(join(home, "data", "session-id"), "utf8")).trim(), out.sessionId);
});

test("a spent session is retired and the turn replayed once", async () => {
  const upstream = fakeUpstream([
    { status: 400, body: '{"error":"session is too long"}' },
    { status: 200, body: '{"ok":true}' },
  ]);
  const ctx = ctxWith(upstream);
  const out = await completeWithSessionRetry(ctx, "jwt", "{}", new AbortController().signal);

  assert.equal(out.retried, true);
  assert.equal(out.sessionId, ctx.state.sessionId);
  assert.notEqual(out.sessionId, "session-1", "the spent session id was reused");
  assert.equal(upstream.calls.filter((c) => c.kind === "chat").length, 2);
  // The replay uses the new session, and each turn gets a fresh turn id with an
  // ad cycle that completed first.
  const chats = upstream.calls.filter((c) => c.kind === "chat");
  assert.equal(chats[0].sessionId, "session-1");
  assert.equal(chats[1].sessionId, out.sessionId);
  assert.notEqual(chats[0].turnId, chats[1].turnId);
  for (const chat of chats) {
    const adIndex = upstream.calls.findIndex((c) => c.kind === "ad" && c.turnId === chat.turnId);
    const chatIndex = upstream.calls.findIndex((c) => c.kind === "chat" && c.turnId === chat.turnId);
    assert.ok(adIndex >= 0 && adIndex < chatIndex, "the ad cycle did not precede its turn");
  }
  // The rotation is persisted: a restarted plugin must not re-adopt the dead id.
  assert.equal((await readFile(join(home, "data", "session-id"), "utf8")).trim(), out.sessionId);
});

test("a non-session error is returned once, with its retry hint intact", async () => {
  const upstream = fakeUpstream([
    { status: 429, body: '{"error":"slow down"}', headers: { "retry-after": "30" } },
    { status: 200, body: '{"ok":true}' },
  ]);
  const ctx = ctxWith(upstream);
  const out = await completeWithSessionRetry(ctx, "jwt", "{}", new AbortController().signal);

  assert.equal(out.retried, false);
  assert.equal(out.upstream.status, 429);
  assert.equal(ctx.state.sessionId, "session-1", "a non-session error rotated the session");
  assert.equal(upstream.calls.filter((c) => c.kind === "chat").length, 1, "a non-retryable error was retried");
  assert.equal(out.upstream.headers.get("retry-after"), "30");
  assert.equal(await out.upstream.text(), '{"error":"slow down"}');
});

test("the persisted session id survives a restart", async () => {
  const state = await createState();
  const again = await createState();
  assert.equal(again.sessionId, state.sessionId);
  assert.match(state.sessionId, /^[0-9a-f-]{36}$/);
});
