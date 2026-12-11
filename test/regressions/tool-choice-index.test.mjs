// Regression: parallel tool calls corrupt `choices[].index`.
//
// BUG-3 (high). `StreamTransform.finish()` in src/repair.ts emits one
// synthesized tool-call frame per buffered call and uses the *tool-call* index
// as the *choice* index:
//
//     choices: [{ index, delta: { tool_calls: [toolCall] }, finish_reason: null }]
//
// `choices[].index` is the completion index (0 for a single choice); the tool
// call's position belongs in `choices[0].delta.tool_calls[].index` (which the
// code does set correctly). Reproduced against a stream carrying two parallel
// calls on one choice:
//
//   choice.index: 0 | tool.index: 0 | name: read
//   choice.index: 1 | tool.index: 1 | name: write      <-- second CHOICE invented
//   choice.index: 0 | finish: tool_calls
//
// An OpenAI-compatible client keys message accumulation by `choices[].index`,
// so it sees a second assistant message holding only a tool call, and the
// real choice never receives the second call. The `finish_reason` chunk also
// lands on choice 0, so the phantom choice 1 never finishes.
//
// Root cause: the accumulator is keyed by tool index but the emitter reuses
// that value for the choice. Fix: keep `choices[].index` at the finish chunk's
// choice index (`this.finishIndex`, default 0) for every synthesized frame.
//
// Run: node --test test/regressions/tool-choice-index.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { StreamTransform } from "../../src/repair.ts";

function framesOf(chunks) {
  const t = new StreamTransform();
  const enc = new TextEncoder();
  const out = [];
  for (const c of chunks) out.push(...t.chunk(enc.encode(c)));
  out.push(...t.finish());
  return out
    .filter((f) => f.startsWith("data: ") && !f.includes("[DONE]"))
    .map((f) => JSON.parse(f.slice(6)));
}

const TWO_PARALLEL_CALLS = [
  'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c0","type":"function","function":{"name":"read","arguments":"{}"}}]},"finish_reason":null}]}\n\n',
  'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"id":"c1","type":"function","function":{"name":"write","arguments":"{}"}}]},"finish_reason":null}]}\n\n',
  'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
];

test("parallel tool calls stay on one choice; only tool_calls[].index varies", () => {
  const frames = framesOf(TWO_PARALLEL_CALLS);
  const toolFrames = frames.filter((f) => f.choices?.[0]?.delta?.tool_calls);
  assert.equal(toolFrames.length, 2, "both buffered calls are emitted");

  const choiceIndexes = new Set(frames.map((f) => f.choices[0].index));
  assert.deepEqual([...choiceIndexes], [0], "one completion -> one choice index (0)");

  const toolIndexes = toolFrames.map((f) => f.choices[0].delta.tool_calls[0].index);
  assert.deepEqual(toolIndexes, [0, 1], "tool positions are carried by tool_calls[].index");

  const finish = frames.find((f) => f.choices?.[0]?.finish_reason);
  assert.equal(finish.choices[0].index, 0, "the finish chunk lands on the same choice");
});
