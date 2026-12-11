// Ported mistral-vibe proxy optimizations: SSE ASCII escaping, tool-call
// delta buffering, truncation repair, reasoning-effort clamping, starvation
// detection. Zero dependencies, like every sibling module.

/** Narrow to a plain object, or undefined. Arrays and null are not objects here. */
function rec(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Narrow to an array of plain objects (wire chunks). */
function recs(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter((v): v is Record<string, unknown> => !!v && typeof v === "object") : [];
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

// ---------- SSE ASCII escaping ----------

/** SSE payloads stay ASCII: a transport that decodes each network chunk on its
 * own (no streaming TextDecoder) mangles a multi-byte character split across
 * chunks, so non-ASCII is emitted as \uXXXX escapes. */
export function sseJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /[\u007f-\uffff]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/** One wire frame: `data: <sseJson(evt)>\n\n`. */
export function sseFrame(evt: unknown): string {
  return `data: ${sseJson(evt)}\n\n`;
}

// ---------- reasoning-effort clamping ----------

/** Wire levels free-pi models accept. The catalog carries no per-model effort
 * list, so this static ladder is the clamp table (weakest first). */
export const REASONING_EFFORTS = ["low", "medium", "high"] as const;

/** The model's supported efforts, weakest first. An empty or unrecognized
 * `supports` list falls back to the static ladder. */
export function efforts(supports?: readonly string[] | null): string[] {
  if (supports && supports.length) {
    const known = supports.filter((e) => (REASONING_EFFORTS as readonly string[]).includes(e));
    if (known.length) return known;
  }
  return [...REASONING_EFFORTS];
}

/** Map an incoming `reasoning_effort` onto a level the model accepts:
 * `minimal` → weakest, in-range values stand, anything else drops to the
 * weakest level (reasoning tokens are billed, so cheapest is the safe
 * direction; an unsupported string is a 422 for the whole turn). */
export function clampReasoning(
  effort: unknown,
  supports?: readonly string[] | null,
): string | undefined {
  const e = str(effort);
  if (e === undefined || e === "") return undefined;
  const ladder = efforts(supports);
  if (e === "minimal") return ladder[0];
  return ladder.includes(e) ? e : ladder[0];
}

/** Next weaker level after `current` (weakest-first ladder semantics: an
 * absent/unknown current resolves to the weakest level, the bottom rung has
 * none). Null means no retry is possible. */
export function nextLowerEffort(
  effort: string | undefined | null,
  supports?: readonly string[] | null,
): string | null {
  const ladder = efforts(supports);
  if (ladder.length < 2) return null;
  const idx = ladder.indexOf(String(effort ?? ""));
  if (idx === 0) return null;
  return idx === -1 ? ladder[0] : ladder[idx - 1];
}

// ---------- JSON completeness + truncation repair ----------

/** Complete JSON? Depth walk, not `JSON.parse`: arguments stream in fragments
 * and the value may be huge. */
export function isCompleteJson(args: unknown): boolean {
  const s = String(args ?? "").trim();
  if (!s || (s[0] !== "{" && s[0] !== "[")) return true;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (const ch of s) {
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") depth++;
    else if (ch === "}" || ch === "]") depth--;
  }
  return depth === 0 && !inString;
}

/** Close a truncated tool-arguments string: append the pending string quote
 * and the closers the walk still owes, dropping a dangling separator. Returns
 * the repaired string only when it parses; null means keep the partial. */
export function repairJson(args: unknown): string | null {
  const s = String(args ?? "").trim();
  if (!s || (s[0] !== "{" && s[0] !== "[")) return null;
  const closers: string[] = [];
  let inString = false;
  let escaped = false;
  for (const ch of s) {
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") closers.push("}");
    else if (ch === "[") closers.push("]");
    else if (ch === "}" || ch === "]") closers.pop();
  }
  let fixed = s;
  if (inString) {
    if (escaped) fixed = fixed.slice(0, -1); // trailing backslash would eat the quote
    fixed += '"';
  }
  fixed = fixed.replace(/,\s*$/, "");
  fixed += closers.reverse().join("");
  if (!isCompleteJson(fixed)) return null;
  try {
    JSON.parse(fixed);
    return fixed;
  } catch {
    return null;
  }
}

// ---------- tool-call delta buffering ----------

/** Per-`index` accumulated tool-call state, exactly the shape of vibe's
 * `toolArgs`: the id/name arrive in the first fragment, arguments append. */
export class ToolAccumulator {
  readonly calls = new Map<number, { id?: string; name?: string; args: string }>();

  /** Fold one wire delta's `tool_calls` array into the buffers. */
  feed(toolCalls: readonly unknown[]): void {
    for (const tc of toolCalls) {
      const t = rec(tc);
      if (!t) continue;
      const index = typeof t.index === "number" ? t.index : 0;
      const call = this.calls.get(index) ?? { args: "" };
      const id = str(t.id);
      if (id) call.id = id;
      const fn = rec(t.function);
      const name = fn ? str(fn.name) : undefined;
      if (name) call.name = name;
      const frag = fn ? str(fn.arguments) : undefined;
      if (frag !== undefined) call.args += frag;
      this.calls.set(index, call);
    }
  }

  /** The first buffered call whose arguments are not complete JSON, if any. */
  truncated(): { index: number; args: string } | null {
    for (const [index, call] of this.calls) {
      if (call.args.trim() !== "" && !isCompleteJson(call.args)) return { index, args: call.args };
    }
    return null;
  }
}

// ---------- starvation detection ----------

/** A `length` finish with no visible content: pure reasoning, no answer, no
 * tool call. Only such a turn is worth one lower-effort retry. */
export function isStarved(data: unknown): boolean {
  const d = rec(data);
  const choice = rec(recs(d?.choices)[0]);
  if (choice?.finish_reason !== "length") return false;
  const message = rec(choice.message);
  const calls = recs(message?.tool_calls);
  if (calls.length) return false;
  const content = message?.content;
  if (typeof content === "string") return content.length === 0;
  if (Array.isArray(content)) {
    return recs(content)
      .filter((p) => p.type === "text")
      .map((p) => String(p.text ?? ""))
      .join("").length === 0;
  }
  return true;
}

// ---------- streaming transform ----------

/**
 * Re-emit an upstream SSE chat-completions stream with well-formed frames:
 * tool-call deltas are buffered and delivered as one complete `tool_calls`
 * frame (repaired when upstream cut the arguments mid-string), the finish
 * chunk is held until the end, and every frame is ASCII-escaped via `sseJson`.
 *
 * Feed with `chunk()` per upstream byte block, then read `finish()` once.
 */
export class StreamTransform {
  private readonly decoder = new TextDecoder();
  private readonly acc = new ToolAccumulator();
  private sse = "";
  private sawFinish = false;
  private finishReason: string | null = null;
  private finishIndex = 0;
  private usage: Record<string, unknown> | null = null;

  /** Feed one upstream byte block; returns the frames that may leave now. */
  chunk(buf: Uint8Array): string[] {
    this.sse += this.decoder.decode(buf, { stream: true });
    const out: string[] = [];
    let at: number;
    while ((at = this.sse.indexOf("\n\n")) !== -1) {
      const block = this.sse.slice(0, at);
      this.sse = this.sse.slice(at + 2);
      for (const frame of this.event(block)) out.push(frame);
    }
    return out;
  }

  /** Final frames: leftover events, complete/repaired tool calls, the held
   * finish chunk, and `[DONE]`. Emits an SSE `error` event when upstream ended
   * without a finish_reason. */
  finish(): string[] {
    const tail = this.decoder.decode();
    if (tail) this.sse += tail;
    const out: string[] = [];
    let at: number;
    while ((at = this.sse.indexOf("\n\n")) !== -1) {
      const block = this.sse.slice(0, at);
      this.sse = this.sse.slice(at + 2);
      for (const frame of this.event(block)) out.push(frame);
    }
    if (!this.sawFinish) {
      out.push(sseFrame({
        error: {
          message: "upstream ended the stream without a finish_reason; the reply is incomplete",
          type: "freepi_plugin_error",
          code: "incomplete_stream",
        },
      }));
      out.push("data: [DONE]\n\n");
      return out;
    }
    // Buffered tool calls: one complete frame per index (repaired when upstream
    // cut the arguments mid-string and the repair parses; the partial as-is
    // when it does not — the client sees a syntactically inspectable call it
    // can reject, and upstream's own finish_reason explains why).
    for (const [index, call] of this.acc.calls) {
      let args = call.args;
      if (args.trim() !== "" && !isCompleteJson(args)) {
        const repaired = repairJson(args);
        if (repaired !== null) args = repaired;
      }
      const fn: Record<string, unknown> = { arguments: args };
      if (call.name) fn.name = call.name;
      const toolCall: Record<string, unknown> = { index, type: "function", function: fn };
      if (call.id) toolCall.id = call.id;
      out.push(sseFrame({
        object: "chat.completion.chunk",
        choices: [{ index: this.finishIndex, delta: { tool_calls: [toolCall] }, finish_reason: null }],
      }));
    }
    const finish: Record<string, unknown> = {
      object: "chat.completion.chunk",
      choices: [{ index: this.finishIndex, delta: {}, finish_reason: this.finishReason }],
    };
    if (this.usage) finish.usage = this.usage;
    out.push(sseFrame(finish));
    out.push("data: [DONE]\n\n");
    return out;
  }

  /** Parse one SSE block and classify its normalized chunks. */
  private event(block: string): string[] {
    const data = block
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trimStart())
      .join("\n");
    if (!data || data === "[DONE]") return [];
    let evt: unknown;
    try {
      evt = JSON.parse(data);
    } catch {
      return [];
    }
    const out: string[] = [];
    for (const one of this.normalize(evt)) {
      const choice = rec(recs(rec(one)?.choices)[0]);
      const delta = rec(choice?.delta);
      const calls = recs(delta?.tool_calls);
      if (calls.length) {
        this.acc.feed(calls);
        continue; // buffered, never streamed live
      }
      const finishReason = str(choice?.finish_reason);
      if (choice && finishReason !== undefined) {
        this.sawFinish = true;
        this.finishReason = finishReason;
        this.finishIndex = typeof choice.index === "number" ? choice.index : 0;
        const usage = rec(rec(one)?.usage);
        if (usage) this.usage = usage;
        continue; // held, emitted by finish()
      }
      const usage = rec(rec(one)?.usage);
      if (usage && !choice) {
        this.usage = usage; // usage-only tail event; re-emitted on the finish frame
        continue;
      }
      out.push(sseFrame(one));
    }
    return out;
  }

  /** Mistral- and free-pi-style streams can coalesce a payload delta with
   * finish_reason into one chunk; OpenAI SDKs flush tool-call state only on a
   * dedicated finish chunk. Split such chunks; plain chunks pass through. */
  private normalize(evt: unknown): unknown[] {
    const e = rec(evt);
    if (!e) return [evt];
    const choices = recs(e.choices);
    if (!choices.length) return [e];
    const out: unknown[] = [];
    for (const choice of choices) {
      const delta = rec(choice.delta);
      const calls = recs(delta?.tool_calls);
      const content = delta?.content;
      if (!str(choice.finish_reason)) {
        out.push({ ...e, choices: [choice] });
        continue;
      }
      const hasPayload =
        calls.length > 0 ||
        (typeof content === "string" ? content.length > 0 : Array.isArray(content) && content.length > 0);
      if (!hasPayload) {
        out.push({ ...e, choices: [choice] });
        continue;
      }
      const { usage, ...rest } = e;
      out.push({ ...rest, choices: [{ ...choice, delta, finish_reason: null }] });
      out.push({ ...rest, choices: [{ ...choice, delta: {}, finish_reason: choice.finish_reason }], usage });
    }
    return out;
  }
}
