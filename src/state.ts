// Shared runtime state: one upstream session per process, spent-session
// replay, and quota lookups. Forked from freepi-proxy's src/state.ts; the
// dashboard loops, token polling and settle reconciliation are gone.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { ROUTE_RETRY_DELAY_MS, SESSION_ID_PATH } from "./config.ts";
import type { Upstream, MeStats } from "./upstream.ts";
import type { ResponseCache, CacheStats } from "./cache.ts";
import { clampReasoning, isStarved, nextLowerEffort } from "./repair.ts";

export interface PluginState {
  sessionId: string;
  startedAt: number;
  /** In-flight rotation shared by concurrent turns; never persisted. */
  rotation?: Promise<string>;
}

export interface Ctx {
  /** Provider-side prompt-cache accounting for /freepi server. */
  promptCache: PromptCacheMeter;
  upstream: Upstream;
  state: PluginState;
  cache: ResponseCache;
  /** Effective plugin settings for model filtering and live toggles. */
  settings: import("./settings.ts").Settings;
  /** Gravity context for the ad cycle, when the SDK is available. */
  gravityContext?: (jwt: string) => string | undefined;
}

/** Stable per-install session id: reuse across restarts so the server does not
 * count every plugin launch as a new concurrent session (account limit is 4). */
async function loadSessionId(): Promise<string> {
  try {
    const saved = (await readFile(SESSION_ID_PATH, "utf8")).trim();
    if (/^[0-9a-f-]{36}$/i.test(saved)) return saved;
  } catch { /* first run */ }
  return crypto.randomUUID();
}

export async function persistSessionId(id: string): Promise<void> {
  try {
    await mkdir(dirname(SESSION_ID_PATH), { recursive: true });
    await writeFile(SESSION_ID_PATH, id);
  } catch { /* in-memory id still works */ }
}

export async function createState(): Promise<PluginState> {
  const sessionId = await loadSessionId();
  await persistSessionId(sessionId);
  return { sessionId, startedAt: Date.now() };
}

// ---------- upstream sessions ----------
//
// free-pi meters a *session* (one CLI run, identified by x-session-id). Once a
// session has spent its token budget, every later completion fails with
// "session is too long" even after compaction. The CLI starts a new session
// each launch; this plugin retires a spent session and replays once, which is
// what keeps a long agent run working.

const SESSION_EXHAUSTED =
  /session[\s_-]*(?:is[\s_-]*)?too[\s_-]*long|session_too_long|session[\s_-]*(?:token[\s_-]*)?(?:limit|budget|quota|cap)\b|session[\s_-]*(?:exhausted|spent)/i;

export function isSessionTooLong(status: number, body: string): boolean {
  if (status < 400) return false;
  if (/concurrent[\s_-]*session/i.test(body)) return false;
  return SESSION_EXHAUSTED.test(body);
}

// free-pi expires sessions server-side, and a completion that carries an
// expired id comes back as 426 upgrade_required ("unofficial Freepi client…
// set the base URL to https://inference.freepi.ai/api/v1"). That body names no
// client version, so the forced-update replay in authedFetch cannot fix it —
// only a fresh session id can. The version gate's 426 (which does name a
// version) must not rotate: a new session would fail its replay all the same.
const SESSION_REJECTED =
  /unofficial|did not come from the (?:free-?pi )?cli|inference\.freepi\.ai/i;

/** 426 whose body refuses the client itself instead of naming a required
 * version: upstream rejected our session id, and rotating recovers. */
export function isSessionRejected(status: number, body: string): boolean {
  return status === 426
    && SESSION_REJECTED.test(body)
    && !/below the required minimum/i.test(body);
}

// free-pi balances the free tier across model routes, and an overloaded one
// comes back as a 502 whose body names `route_unavailable` plus — usually — a
// model the gateway says can take the turn instead:
//   {"reason":"route_unavailable","suggested_model":"particle",…,
//    "code":"upstream_error","type":"free_pi_error"}
// That suggestion is actionable, so the plugin acts on it: replay on the
// suggested model when it differs, or (same model) pause and replay once.
// Only 502/503 carry it: a 4xx route refusal is a request problem, and the
// session checks above must keep priority when a body could match both.

/** The gateway's suggested model for an overloaded route, or null when this
 * failure is not a recoverable route refusal (or names no suggestion). */
export function suggestedRouteModel(status: number, body: string): string | null {
  if (status !== 502 && status !== 503) return null;
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return null;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const rec = data as Record<string, unknown>;
  if (rec.reason !== "route_unavailable" && rec.code !== "route_unavailable") return null;
  return typeof rec.suggested_model === "string" && rec.suggested_model !== ""
    ? rec.suggested_model
    : null;
}

export async function rotateSession(state: PluginState, reason: string): Promise<string> {
  // Single-flight: concurrent turns that both saw a spent id must share one
  // rotation, or the second would retire the session the first just started.
  if (state.rotation) return state.rotation;
  const previous = state.sessionId;
  const rotation = (async () => {
    const id = crypto.randomUUID();
    state.sessionId = id;
    await persistSessionId(id);
    console.warn(`[freepi-plugin] upstream session rotated (${reason}); retired ${previous}`);
    return id;
  })();
  state.rotation = rotation;
  try {
    return await rotation;
  } finally {
    if (state.rotation === rotation) delete state.rotation;
  }
}

export interface SessionCompletion {
  upstream: Response;
  sessionId: string;
  retried: boolean;
}

function replayed(res: Response, body: string): Response {
  const headers = new Headers();
  const ctype = res.headers.get("content-type");
  if (ctype) headers.set("content-type", ctype);
  // A 429/503 passthrough must keep its hint, or the host retries immediately.
  const retry = res.headers.get("retry-after");
  if (retry) headers.set("retry-after", retry);
  return new Response(body, { status: res.status, statusText: res.statusText, headers });
}

/** One bounded recovery for an overloaded route (`route_unavailable`). When
 * the gateway names a different suggested model, replay on it immediately —
 * that is the route it says can take the turn. When it names the model we
 * already used (or none), the only cure is the one the message prescribes:
 * wait ROUTE_RETRY_DELAY_MS and replay unchanged, abort-aware so a gone
 * client never waits out the pause.
 *
 * Returns the successful replay, or null (the caller relays the original
 * refusal) when the failure names no recovery, the pause was aborted, or the
 * replay itself failed — the replay's own error is never more actionable
 * than the route refusal that triggered it. Only ever called before a byte
 * of the failed response has reached the client, so an SSE replay is safe. */
async function retryRoute(
  ctx: Ctx,
  jwt: string,
  body: string,
  signal: AbortSignal,
  status: number,
  errorBody: string,
): Promise<Response | null> {
  const suggested = suggestedRouteModel(status, errorBody);
  if (suggested === null) return null;
  let asked: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      asked = parsed as Record<string, unknown>;
    }
  } catch {
    return null; // the server layer rejects invalid JSON before this runs
  }
  if (!asked) return null; // valid JSON, but not a completion body
  let nextBody = body;
  if (asked.model !== suggested) {
    nextBody = JSON.stringify({ ...asked, model: suggested });
  } else {
    const waited = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(true), ROUTE_RETRY_DELAY_MS);
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        resolve(false);
      }, { once: true });
    });
    if (!waited || signal.aborted) return null;
  }
  try {
    const turnId = crypto.randomUUID();
    const gravity = ctx.gravityContext?.(jwt);
    // The replay is its own turn: ad cycle first, same as every send.
    await ctx.upstream.runAdCycle(jwt, ctx.state.sessionId, turnId, gravity);
    const second = await ctx.upstream.completions(jwt, nextBody, signal, {
      sessionId: ctx.state.sessionId,
      turnId,
      gravityContext: gravity,
    });
    if (!second.ok) {
      await second.text().catch(() => {}); // drain for connection reuse
      return null;
    }
    return second;
  } catch {
    return null;
  }
}

/** Send one completion as a CLI-style turn (ad cycle + turn id). If upstream
 * says the session itself is spent (or 426-rejects the id as an unofficial
 * client), rotate and replay once on a fresh one. An overloaded route
 * (`route_unavailable`) replays once too: on the gateway's suggested model
 * when it differs, otherwise after a short pause.
 *
 * The upstream copy carries `reasoning_effort` clamped onto a level the model
 * accepts; the client's request text is never touched, so cache keys stay on
 * what the caller actually sent. A NON-stream turn that burned its whole
 * budget on reasoning (`finish_reason: "length"`, no text, no tool calls) is
 * retried once at the next lower effort with a fresh turn id — free-pi bills
 * credits per turn, so one bounded retry is the spend-safe ladder. Streamed
 * turns are never retried: their bytes may already have left the socket. */
export async function completeWithSessionRetry(
  ctx: Ctx,
  jwt: string,
  body: string,
  signal: AbortSignal,
): Promise<SessionCompletion> {
  const clamped = clampUpstreamBody(body);
  const send = async (sessionId: string): Promise<Response> => {
    const turnId = crypto.randomUUID();
    const gravity = ctx.gravityContext?.(jwt);
    // The ad cycle must *finish* for this turn id before the completion goes
    // out: upstream links a completion to the turn whose ad cycle ran, and
    // pauses a turn without one with `ads_required`. Fire-and-forget raced
    // that check under any real network latency.
    await ctx.upstream.runAdCycle(jwt, sessionId, turnId, gravity);
    return ctx.upstream.completions(jwt, clamped, signal, { sessionId, turnId, gravityContext: gravity });
  };

  const sentId = ctx.state.sessionId;
  const first = await send(sentId);
  if (!first.ok) {
    const text = await first.text().catch(() => "");
    if (!isSessionTooLong(first.status, text) && !isSessionRejected(first.status, text)) {
      // An overloaded route recovers on the gateway's suggestion (or a short
      // pause when it re-names our own model); anything else passes through.
      const failover = await retryRoute(ctx, jwt, clamped, signal, first.status, text);
      if (failover) return { upstream: failover, sessionId: ctx.state.sessionId, retried: true };
      return { upstream: replayed(first, text), sessionId: ctx.state.sessionId, retried: false };
    }
    // A concurrent turn may already have rotated past the id this turn used;
    // rotating again would retire the fresh session for nothing.
    const sessionId = ctx.state.rotation || ctx.state.sessionId === sentId
      ? await rotateSession(ctx.state, `upstream ${first.status}: ${text.slice(0, 120)}`)
      : ctx.state.sessionId;
    return { upstream: await send(sessionId), sessionId, retried: true };
  }
  // Starvation recovery: only a NON-stream JSON turn can be retried — an SSE
  // response may have started delivering bytes and the body cannot be safely
  // consumed here. The first response is buffered and rebuilt below either
  // way, because an ok Response's body may only be read once.
  const ctype = first.headers.get("content-type") || "";
  const rebuild = (text: string): Response => new Response(text, {
    status: first.status,
    statusText: first.statusText,
    headers: { "content-type": ctype || "application/json" },
  });
  if (ctype.includes("event-stream")) {
    return { upstream: first, sessionId: ctx.state.sessionId, retried: false };
  }
  const buffered = await first.text().catch(() => "");
  let data: unknown;
  try {
    data = JSON.parse(buffered);
  } catch {
    data = null;
  }
  if (!data || !isStarved(data)) {
    return { upstream: rebuild(buffered), sessionId: ctx.state.sessionId, retried: false };
  }

  // Starved: retry once at the next lower effort with a fresh turn id. The
  // starved attempt produced no answer the host can use, so the spend is
  // bounded to this one recovery (free-pi bills credits per turn).
  const asked = JSON.parse(clamped) as Record<string, unknown>;
  const lowered = nextLowerEffort(typeof asked.reasoning_effort === "string" ? asked.reasoning_effort : undefined);
  if (lowered === null) {
    return { upstream: rebuild(buffered), sessionId: ctx.state.sessionId, retried: false };
  }
  const retryBody = JSON.stringify({ ...asked, reasoning_effort: lowered });
  let second: Response;
  try {
    const turnId = crypto.randomUUID();
    const gravity = ctx.gravityContext?.(jwt);
    await ctx.upstream.runAdCycle(jwt, ctx.state.sessionId, turnId, gravity);
    second = await ctx.upstream.completions(jwt, retryBody, signal, {
      sessionId: ctx.state.sessionId,
      turnId,
      gravityContext: gravity,
    });
  } catch {
    // The starved-but-valid first answer is better than a network error:
    // replay the original body so the client still sees a complete answer.
    return { upstream: rebuild(buffered), sessionId: ctx.state.sessionId, retried: true };
  }
  if (!second.ok) {
    await second.text().catch(() => {}); // drain for connection reuse
    return { upstream: rebuild(buffered), sessionId: ctx.state.sessionId, retried: true };
  }
  return { upstream: second, sessionId: ctx.state.sessionId, retried: true };
}

/** Clamp `reasoning_effort` onto the upstream copy of the request body. The
 * client's text (and therefore the cache key) is untouched; an invalid JSON
 * body passes through verbatim — the server layer has already rejected those
 * with a 400 before this runs. */
function clampUpstreamBody(body: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return body;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return body;
  const src = parsed as Record<string, unknown>;
  if (!("reasoning_effort" in src)) return body;
  const clamped = clampReasoning(src.reasoning_effort);
  if (clamped === undefined) return body;
  if (clamped === src.reasoning_effort) return body;
  return JSON.stringify({ ...src, reasoning_effort: clamped });
}

// ---------- quota ----------

export interface QuotaView {
  ok: boolean;
  error: string | null;
  handle: string | null;
  tier: string | null;
  lane: string | null;
  notice: string | null;
  quota: {
    allowance_credits: number | null;
    remaining_credits_today: number | null;
    used_credits_today: number | null;
    remaining_pct: number | null;
    spent_usd_today: number | null;
    cap_usd_today: number | null;
    refill_at: string | null;
    refill_in_ms: number | null;
  };
  usage: {
    requests_today: number | null;
    prompt_tokens_today: number | null;
    completion_tokens_today: number | null;
    lifetime_requests: number | null;
    streak_days: number | null;
  };
  cache: CacheStats;
  promptCache: PromptCacheStats;
}

/** Authoritative quota view: /me/stats plus /me notice. */
export async function quotaView(ctx: Ctx, jwt: string): Promise<QuotaView> {
  const [live, me] = await Promise.all([ctx.upstream.stats(jwt), ctx.upstream.me(jwt)]);
  const allowance = live?.allowance_credits ?? null;
  const remaining = live?.remaining_credits_today ?? null;
  const refillAt = live?.refill_at ?? null;
  const refillInMs = refillAt ? Math.max(0, Date.parse(refillAt) - Date.now()) : null;
  const used = allowance != null && remaining != null ? allowance - remaining : null;
  return {
    ok: live !== null,
    error: live ? null : "no_stats_yet",
    handle: me?.handle ?? null,
    tier: live?.tier ?? me?.tier ?? null,
    lane: live?.lane ?? me?.lane ?? null,
    notice: me?.notice ?? null,
    quota: {
      allowance_credits: allowance,
      remaining_credits_today: remaining,
      used_credits_today: used != null ? Math.round(used * 10) / 10 : null,
      remaining_pct: allowance != null && remaining != null && allowance > 0
        ? Math.round((remaining / allowance) * 1000) / 10
        : null,
      spent_usd_today: live?.spent_usd_today ?? null,
      cap_usd_today: live?.cap_usd_today ?? null,
      refill_at: refillAt,
      refill_in_ms: refillInMs,
    },
    usage: {
      requests_today: live?.request_count_today ?? null,
      prompt_tokens_today: live?.prompt_tokens_today ?? null,
      completion_tokens_today: live?.completion_tokens_today ?? null,
      lifetime_requests: live?.lifetime_requests ?? null,
      streak_days: live?.streak?.days ?? null,
    },
    cache: ctx.cache.stats(),
    promptCache: ctx.promptCache.stats(),
  };
}

export type { MeStats };
