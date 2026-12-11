// In-process OpenAI-compatible server. This is the "self-contained API" the
// pi/omp provider points at: streaming chat completions straight from free-pi,
// the live model catalog, quota JSON, and the exact-response cache.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import {
  CATALOG_REFRESH_MS,
  JSON_TURN_MAX_MS,
  MAX_BODY_BYTES,
  SERVICE,
  STREAM_IDLE_MAX_MS,
  STREAM_TURN_MAX_MS,
} from "./config.ts";
import { ResponseCache } from "./cache.ts";
import { StreamTransform, sseFrame, sseJson } from "./repair.ts";
import { PromptCacheMeter } from "./telemetry.ts";
import { completeWithSessionRetry, createState, quotaView, type Ctx } from "./state.ts";
import { loadToken } from "./token.ts";
import { Upstream } from "./upstream.ts";
import { defaultSettings, mergeSettings, type Settings } from "./settings.ts";
import { providerModels } from "./models.ts";

/** Request bodies larger than MAX_BODY_BYTES are rejected: huge prompts should
 * not occupy process memory indefinitely.
 * Hard cap on bytes drained after a body was rejected. Draining lets the 413
 * reach the client (returning mid-iteration destroys the socket); the cap keeps
 * a hostile body from holding the connection open forever. */
const MAX_DRAIN_BYTES = Math.max(MAX_BODY_BYTES * 2, 1 << 20);

export function createCtx(settings: Settings = defaultSettings()): Ctx {
  return {
    settings,
    upstream: new Upstream(settings.baseUrl),
    state: { sessionId: crypto.randomUUID(), startedAt: Date.now() },
    cache: new ResponseCache({ ...settings.cache, scope: settings.baseUrl }),
    promptCache: new PromptCacheMeter(),
  };
}

/** Bearer token from the request. Hosts that configure a static apiKey (e.g.
 * opencode's provider block) send a placeholder string; only JWT-shaped values
 * are treated as credentials, so the stored token file stays authoritative. */
function bearer(req: IncomingMessage): string | null {
  const auth = req.headers.authorization;
  const raw = typeof auth === "string" && /^Bearer\s+/i.test(auth)
    ? auth.replace(/^Bearer\s+/i, "").trim()
    : typeof req.headers["x-api-key"] === "string"
      ? (req.headers["x-api-key"] as string).trim()
      : "";
  if (!raw) return null;
  return raw.split(".").length === 3 ? raw : null;
}

// ---------- loopback-only guard ----------
//
// The server has no password: it spends the account's credits. Two ways a
// non-local caller reaches it are a web page (any site may POST to
// 127.0.0.1) and DNS rebinding (a public name resolving to 127.0.0.1 keeps its
// own Host header). Native clients — omp, pi, opencode, curl, SDKs — send no
// Origin at all, so rejecting foreign origins costs them nothing.

const LOOPBACK_NAMES: Record<string, true> = {
  "127.0.0.1": true,
  "localhost": true,
  "::1": true,
  // `URL.hostname` keeps the brackets on an IPv6 literal.
  "[::1]": true,
  "0:0:0:0:0:0:0:1": true,
  "[0:0:0:0:0:0:0:1]": true,
};

function isLoopbackName(value: string | null): boolean {
  return value !== null && LOOPBACK_NAMES[value.toLowerCase()] === true;
}

function stripPort(authority: string): string {
  if (authority.startsWith("[")) {
    const end = authority.indexOf("]");
    return end > 0 ? authority.slice(1, end) : authority;
  }
  return authority.split(":")[0] ?? "";
}

/** True when the request must be refused before any work is done. */
function rejectForeign(req: IncomingMessage, res: ServerResponse): boolean {
  const host = req.headers.host;
  if (host && !isLoopbackName(stripPort(host))) {
    json(res, 403, {
      error: {
        message: `host "${host}" is not a loopback name; this server is for local agents only`,
        type: "freepi_plugin_error",
        code: "foreign_host",
      },
    });
    return true;
  }
  const origin = req.headers.origin;
  if (origin === undefined) return false;
  let hostname: string | null = null;
  try {
    hostname = new URL(origin).hostname;
  } catch {
    // "null" (sandboxed frame, file://) and other non-URLs are not local.
    hostname = null;
  }
  if (isLoopbackName(hostname)) return false;
  json(res, 403, {
    error: {
      message: "cross-origin requests are not allowed; this server is for local agents only",
      type: "freepi_plugin_error",
      code: "foreign_origin",
    },
  });
  return true;
}

async function readBody(req: IncomingMessage): Promise<{ text: string } | { tooLarge: true }> {
  const chunks: Buffer[] = [];
  let size = 0;
  let tooLarge = false;
  let drained = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    if (tooLarge) {
      // Keep reading so the 413 can be written; abandon at the hard cap.
      drained += buf.byteLength;
      if (drained > MAX_DRAIN_BYTES) break;
      continue;
    }
    size += buf.byteLength;
    if (size > MAX_BODY_BYTES) {
      tooLarge = true;
      chunks.length = 0; // release what was buffered
      continue;
    }
    chunks.push(buf);
  }
  return tooLarge ? { tooLarge: true } : { text: Buffer.concat(chunks).toString("utf8") };
}

/** JSON response writer. SSE-adjacent payloads and health bodies are ASCII-
 * escaped: a transport that decodes each network chunk on its own mangles a
 * multi-byte character split across chunks, so every body this server emits
 * on the wire is ASCII (`sseJson`). */
function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = sseJson(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
    ...headers,
  });
  res.end(text);
}

/** Stream a Web ReadableStream to a node response, aborting upstream when the
 * client disconnects. When `transform` is set (SSE completions), frames are
 * re-emitted well-formed and ASCII-escaped; otherwise bytes pass through. */
async function pipe(
  res: ServerResponse,
  stream: ReadableStream<Uint8Array>,
  controller: AbortController,
  opts?: { transform?: StreamTransform },
): Promise<void> {
  const onClose = () => controller.abort();
  res.once("close", onClose);
  // Idle watchdog: upstream silence for STREAM_IDLE_MAX_MS is a dead turn.
  // Reset on every chunk; on expiry abort the upstream signal (never the
  // client deadline), then terminate the client response after emitting an
  // SSE error event so the host sees a failed turn instead of a hang.
  let idle: NodeJS.Timeout | undefined;
  const kick = () => {
    clearTimeout(idle);
    idle = setTimeout(() => {
      // Abort the upstream read first so no further bytes arrive, then end the
      // client response WITH the error frame: res.end flushes what res.destroy
      // would throw away, so the host decodes a terminated turn, not a bare
      // socket close.
      controller.abort();
      if (opts?.transform && !res.writableEnded) {
        res.end(`${sseFrame({
          error: {
            message: `upstream stream idle for over ${STREAM_IDLE_MAX_MS} ms; the turn was terminated`,
            type: "freepi_plugin_error",
            code: "stream_idle_timeout",
          },
        })}data: [DONE]\n\n`);
      } else {
        res.destroy();
      }
    }, STREAM_IDLE_MAX_MS);
  };
  try {
    const node = Readable.fromWeb(stream as unknown as NodeReadableStream<Uint8Array>);
    node.on("error", () => {
      controller.abort();
      res.destroy();
    });
    if (opts?.transform) {
      const out = new Readable({ read() {} });
      kick();
      node.on("data", (buf: Buffer) => {
        for (const frame of opts.transform!.chunk(buf)) out.push(frame);
        kick();
      });
      node.on("end", () => {
        clearTimeout(idle);
        for (const frame of opts.transform!.finish()) out.push(frame);
        out.push(null);
      });
      node.on("close", () => {
        clearTimeout(idle);
        out.push(null);
      });
      out.pipe(res);
    } else {
      kick();
      node.on("data", () => kick());
      node.pipe(res);
    }
  } catch {
    controller.abort();
    res.destroy();
  } finally {
    // The disconnect listener runs for every path; the idle watchdog dies
    // with the connection (or the response end) so a torn-down turn never
    // holds a live timer.
    res.once("close", () => {
      clearTimeout(idle);
      res.off("close", onClose);
    });
  }
}

/** Static list of request parameters these models accept. The values are the
 * same for every model on free-pi (the API clamps rather than rejects), so
 * clients reading this per model get the truth without a second endpoint. */
const SUPPORTED_PARAMETERS = [
  "tools",
  "tool_choice",
  "reasoning_effort",
  "temperature",
  "top_p",
  "max_tokens",
  "stream",
] as const;

function modelsPayload(ctx: Ctx): unknown {
  const created = Math.floor((ctx.upstream.catalog?.fetchedAt ?? Date.now()) / 1000);
  // Built from the same view the host registers as its provider: when the
  // catalog has not loaded yet both sides fall back to the same seed models,
  // instead of the host offering models the API claims do not exist.
  const data = providerModels(ctx.upstream.catalog, ctx.settings).map((m) => ({
    id: m.id,
    object: "model",
    created,
    owned_by: "freepi",
    name: m.name,
    free: m.free,
    multiplier: m.multiplier,
    // Two spellings of the same numbers: opencode and LiteLLM read
    // context_window/max_output_tokens; vLLM, omp and most OpenAI-compatible
    // clients read context_length/max_completion_tokens.
    context_window: m.contextWindow,
    max_output_tokens: m.maxTokens,
    context_length: m.contextWindow,
    max_completion_tokens: m.maxTokens,
    architecture: {
      input_modalities: m.inputs,
      output_modalities: ["text"],
    },
    capabilities: {
      vision: m.vision,
      tools: m.tools,
      reasoning: m.reasoning,
      structured_output: m.structured,
    },
    supported_parameters: SUPPORTED_PARAMETERS,
    pricing: { prompt: "0", completion: "0" },
  }));
  return { object: "list", data };
}

async function completions(req: IncomingMessage, res: ServerResponse, ctx: Ctx): Promise<void> {
  const read = await readBody(req);
  if ("tooLarge" in read) {
    // The body was drained, so this response is readable; closing stops the
    // client from reusing a connection whose request was never parsed.
    json(res, 413, { error: { message: "request body too large", type: "freepi_plugin_error", code: "body_too_large" } }, { connection: "close" });
    return;
  }
  const raw = read.text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    json(res, 400, { error: { message: "request body is not valid JSON", type: "invalid_request_error", code: "invalid_json" } });
    return;
  }
  const wantsStream = !!parsed && typeof parsed === "object" && "stream" in parsed && parsed.stream === true;

  const jwt = bearer(req) ?? (await loadToken());
  if (!jwt) {
    json(res, 401, {
      error: { message: "Not logged in to free-pi. Run /login freepi.", type: "freepi_plugin_error", code: "no_token" },
    });
    return;
  }

  // Scoped by credential: never replay one account's turn to another.
  const cacheKey = ctx.cache.key(raw, jwt);
  const client = new AbortController();
  res.once("close", () => client.abort());
  // An upstream that accepts the connection and then stalls would park the
  // request forever: a dead socket is not a client disconnect, so no close
  // event ever fires. Cap the whole turn; long generations still fit.
  const cap = AbortSignal.timeout(wantsStream ? STREAM_TURN_MAX_MS : JSON_TURN_MAX_MS);
  const signal = AbortSignal.any([client.signal, cap]);

  let run;
  try {
    run = await ctx.cache.run(
      // Only mint a throwaway key when the body is uncacheable; the cache skips
      // storage for it, and a UUID per request would be wasted work.
      cacheKey ?? "",
      async () => {
        const out = await completeWithSessionRetry(ctx, jwt, raw, signal);
        // Errors are never cached but still pass through to the client; a
        // 429's retry-after is the hint that makes a host back off instead of
        // hammering, and the miss path is the only wire it can travel on.
        const retryAfter = out.upstream.headers.get("retry-after");
        return {
          status: out.upstream.status,
          ctype: out.upstream.headers.get("content-type") || "application/json",
          upstream: out.upstream,
          cacheable: out.upstream.ok,
          headers: retryAfter ? { "retry-after": retryAfter } : undefined,
        };
      },
      {
        store: cacheKey !== null,
        // Every completed turn feeds the prompt-cache meter, hit or miss.
        onPayload: (payload) => ctx.promptCache.record(payload.body),
      },
    );
  } catch (e) {
    if (client.signal.aborted) return; // client is gone; nobody to answer
    if (e instanceof Error && e.name === "TimeoutError") {
      json(res, 504, {
        error: { message: "free-pi did not answer before the turn deadline", type: "freepi_plugin_error", code: "upstream_timeout" },
      });
      return;
    }
    json(res, 502, {
      error: { message: `Upstream connection failed: ${e instanceof Error ? e.message : String(e)}`, type: "freepi_plugin_error", code: "network" },
    });
    return;
  }

  if (run.hit) {
    const headers = {
      "content-type": run.payload.ctype,
      "cache-control": "no-cache",
      "x-freepi-cache": `hit-${run.layer}`,
    };
    if (run.payload.ctype.includes("event-stream")) {
      // The stored body is raw upstream bytes. Re-emit it through a fresh
      // transform so a hit delivers exactly the frames a miss does: buffered/
      // repaired tool calls, an incomplete_stream frame when upstream never
      // finished, ASCII-escaped JSON, and the terminating [DONE].
      const transform = new StreamTransform();
      const frames = [...transform.chunk(run.payload.body), ...transform.finish()];
      res.writeHead(run.payload.status, headers);
      res.end(frames.join(""));
      return;
    }
    res.writeHead(run.payload.status, { ...headers, "content-length": run.payload.body.byteLength });
    // Zero-copy view: the payload is already a Buffer-backed Uint8Array.
    const { buffer, byteOffset, byteLength } = run.payload.body;
    res.end(Buffer.from(buffer, byteOffset, byteLength));
    return;
  }

  res.writeHead(run.status, {
    "content-type": run.ctype,
    "cache-control": "no-cache",
    "x-freepi-cache": "miss",
    // nginx-style proxies must not buffer SSE
    "x-accel-buffering": "no",
    ...run.headers,
  });
  // An SSE miss is re-emitted through the transform: buffered/repaired tool
  // calls, held finish chunk, ASCII-escaped frames, plus the idle watchdog.
  // A cached (or JSON) miss streams through unchanged.
  const transform = run.ctype.includes("event-stream") ? new StreamTransform() : undefined;
  await pipe(res, run.stream, client, { transform });
}

export function createHandler(ctx: Ctx) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    try {
      if (rejectForeign(req, res)) return;
      if (req.method === "GET" && url.pathname === "/healthz") {
        // The handshake a client uses to decide "this is our daemon, reuse it".
        // It carries the owned session id and settings so a host can render
        // status without a second round trip, and so a stale process can be told
        // apart from a live one.
        json(res, 200, {
          service: SERVICE,
          ok: true,
          pid: process.pid,
          sessionId: ctx.state.sessionId,
          startedAt: ctx.state.startedAt,
          uptime_ms: Date.now() - ctx.state.startedAt,
          catalog: ctx.upstream.catalog,
          settings: ctx.settings,
          cache: ctx.cache.stats(),
          promptCache: ctx.promptCache.stats(),
        });
        return;
      }
      if (req.method === "GET" && (url.pathname === "/v1/catalog" || url.pathname === "/catalog")) {
        // A cold daemon starts its refresh in the background; a host registering
        // models must not see `null` and fall back to seed ids, then disagree with
        // /v1/models a second later. This route waits for that first fetch.
        if (!ctx.upstream.catalog) await ctx.upstream.refreshCatalog();
        json(res, 200, ctx.upstream.catalog);
        return;
      }
      if (req.method === "POST" && (url.pathname === "/v1/settings" || url.pathname === "/settings")) {
        const read = await readBody(req);
        if ("tooLarge" in read) {
          json(res, 413, { error: { message: "request body too large", code: "body_too_large" } }, { connection: "close" });
          return;
        }
        let next: Settings;
        try {
          next = mergeSettings(JSON.parse(read.text));
        } catch {
          json(res, 400, { error: { message: "invalid settings JSON", code: "invalid_settings" } });
          return;
        }
        // Settings are validated by the shared parser, so a bad value can never
        // reach the cache or model filter. Only live fields change here; port,
        // baseUrl and model lists take effect when the daemon restarts.
        ctx.settings = next;
        ctx.cache.configure(next.cache);
        json(res, 200, { ok: true, settings: ctx.settings });
        return;
      }
      if (req.method === "GET" && url.pathname === "/v1/models") {
        json(res, 200, modelsPayload(ctx));
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
        await completions(req, res, ctx);
        return;
      }
      if (req.method === "GET" && (url.pathname === "/v1/quota" || url.pathname === "/quota")) {
        const jwt = bearer(req) ?? (await loadToken());
        if (!jwt) {
          json(res, 401, { error: { message: "Not logged in to free-pi. Run /login freepi.", code: "no_token" } });
          return;
        }
        json(res, 200, await quotaView(ctx, jwt));
        return;
      }
      if (req.method === "POST" && (url.pathname === "/v1/redeem" || url.pathname === "/redeem")) {
        // Credit codes are account-scoped and one-shot: the body is the code
        // and nothing else, so an oversized body is a bug, not a big prompt.
        const read = await readBody(req);
        if ("tooLarge" in read) {
          json(res, 413, { error: { message: "request body too large", code: "body_too_large" } }, { connection: "close" });
          return;
        }
        let code: unknown;
        try {
          code = (JSON.parse(read.text) as { code?: unknown } | null)?.code;
        } catch {
          json(res, 400, { error: { message: "request body is not valid JSON", code: "invalid_json" } });
          return;
        }
        if (typeof code !== "string" || code.trim() === "") {
          json(res, 400, { error: { message: "Usage: /redeem FREEPI-XXXX-XXXX (the code from your email)", code: "missing_code" } });
          return;
        }
        const jwt = bearer(req) ?? (await loadToken());
        if (!jwt) {
          json(res, 401, { error: { message: "Sign in with GitHub to redeem a code. Run /login freepi.", code: "no_token" } });
          return;
        }
        const result = await ctx.upstream.redeem(jwt, code);
        // A refusal is free-pi's own sentence; relay it verbatim so the user
        // sees "already redeemed" rather than a paraphrased guess.
        json(res, result.ok ? 200 : result.status, result.ok
          ? { ok: true, credits_added: result.credits_added, balance: result.balance }
          : { error: { message: result.message, code: result.code } });
        return;
      }
      json(res, 404, { error: { message: `no route for ${req.method} ${url.pathname}`, type: "freepi_plugin_error" } });
    } catch (e) {
      if (!res.headersSent) {
        json(res, 500, { error: { message: e instanceof Error ? e.message : String(e), type: "freepi_plugin_error" } });
      } else {
        res.destroy();
      }
    }
  };
}

export interface RunningServer {
  ctx: Ctx;
  port: number;
  url: string;
  close(): Promise<void>;
}

/** Bind one loopback port. A port outside 0..65535 throws synchronously inside
 * `listen`, which is neither an "error" event nor a rejection. */
function listenOnce(server: Server, port: number): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const onError = () => {
    server.removeListener("listening", onListening);
    resolve(false);
  };
  const onListening = () => {
    server.removeListener("error", onError);
    resolve(true);
  };
  server.once("error", onError);
  server.once("listening", onListening);
  try {
    server.listen(port, "127.0.0.1");
  } catch {
    server.removeListener("error", onError);
    server.removeListener("listening", onListening);
    resolve(false);
  }
  return promise;
}

/** Bind loopback at the exact configured port.
 *
 * No upward probing: the daemon's port is written to server.json and baked into
 * hosts with a fixed baseURL (opencode). Probing would leave those hosts talking
 * to whatever else took the port, so a taken port is a hard error instead. */
export async function startServer(settings: Settings = defaultSettings()): Promise<RunningServer> {
  const ctx = createCtx(settings);
  ctx.state = await createState();
  const handler = createHandler(ctx);
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => void handler(req, res));

  if (!(await listenOnce(server, settings.port))) {
    server.removeAllListeners();
    try {
      server.close();
    } catch { /* never bound */ }
    throw new Error(
      `freepi daemon cannot bind 127.0.0.1:${settings.port} — ` +
        `another process holds it. Stop that process or change settings.port ` +
        `(and regenerate any host config that pins the URL).`,
    );
  }
  // Refreshing the catalog is public and cheap; the first /v1/models call
  // must not be the thing that pays for it, and a long-lived host must not
  // keep serving a catalog that upstream has moved on from. The docs refresher
  // runs alongside it: one fetch now, then per DOCS_REFRESH_MS, and every
  // catalog rebuild joins the freshest table.
  ctx.upstream.startDocs();
  void ctx.upstream.refreshCatalog();
  const refresh = setInterval(() => void ctx.upstream.refreshCatalog(), CATALOG_REFRESH_MS);
  refresh.unref?.();
  return {
    ctx,
    port: settings.port,
    url: `http://127.0.0.1:${settings.port}/v1`,
    close: () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      clearInterval(refresh);
      ctx.upstream.stopDocs();
      // Keep-alive sockets from a host that only stopped asking would
      // otherwise hold close() open indefinitely.
      server.closeAllConnections?.();
      server.close(() => resolve());
      return promise;
    },
  };
}
