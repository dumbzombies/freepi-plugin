// free-pi upstream client: catalog, account stats, completions, ads.
// Forked from freepi-proxy's src/upstream.ts; tools and MCP helpers dropped.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  ACCOUNT_READ_TIMEOUT_MS,
  BASE_URL,
  CLIENT_VERSION_PATH,
  DOCS_REFRESH_MS,
  DOCS_URL,
  FALLBACK_CLIENT_VERSION,
  UA,
} from "./config.ts";
import { ModelDocs, vision } from "./model-docs.ts";
import { MODEL_DOCS_SNAPSHOT } from "./model-docs.snapshot.ts";

/** The one URL that publishes the compare table. Tests/dev point BASE_URL at
 * stubs, so the docs scrape must compare against this literal. */
const CANONICAL_URL = "https://api.freepi.ai";

/** Compare dotted versions: negative when a < b. */
function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((x) => Number(x) || 0);
  const pb = b.split(".").map((x) => Number(x) || 0);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

const VERSION_RE = /\b(\d+\.\d+\.\d+)\b/;

export interface CatalogModel {
  id: string;
  name: string;
  display_name?: string;
  free?: boolean;
  usage_x?: string | null;
  note?: string | null;
  unavailable?: boolean;
  section?: string;
  multiplier: number;
  /** Facts joined from freepi.ai/models/compare (or the shipped snapshot).
   * Always present; null means the page does not state it. */
  contextWindow: number | null;
  maxOutput: number | null;
  /** Lower-cased modalities ("text", "image", …). */
  inputs: string[] | null;
  vision: boolean | null;
  tools: boolean | null;
  reasoning: boolean | null;
  structured: boolean | null;
}

export interface Catalog {
  models: CatalogModel[];
  latest: string;
  min: string;
  defaultModel: string;
  fetchedAt: number;
}

export interface MeStats {
  tier: string;
  cap_usd_today: number;
  spent_usd_today: number;
  remaining_usd_today: number;
  credit_credits?: number;
  allowance_credits?: number;
  remaining_credits_today?: number;
  refill_at?: string;
  lane?: string;
  request_count_today?: number;
  prompt_tokens_today?: number;
  completion_tokens_today?: number;
  streak?: { days: number };
  lifetime_requests?: number;
}

/** Refusal codes free-pi-cli 0.6.28 surfaces verbatim (src/redeem-tool.ts). */
const REDEEM_REFUSALS: Record<string, true> = {
  not_found: true,
  not_yours: true,
  expired: true,
  already_redeemed: true,
  rate_limited: true,
  guest_login_required: true,
  not_redeemable: true,
};

/** True when a refusal is free-pi telling the user something they can act on. */
export function isRedeemRefusal(code: string): boolean {
  return REDEEM_REFUSALS[code] === true;
}

/** POST /me/redeem outcome. `status` is what the daemon relays to its client. */
export type RedeemResult = { ok: true; status: 200; credits_added: number; balance: number }
  | { ok: false; status: number; code: string; message: string };

export class Upstream {
  catalog: Catalog | null = null;
  private clientVersion = FALLBACK_CLIENT_VERSION;
  private readonly baseUrl: string;
  /** Published model docs: exact facts (context, output, modalities, tools,
   * reasoning, structured output) the API catalog does not carry. Seeded from
   * the shipped snapshot; only the canonical backend touches the network. */
  private readonly docs: ModelDocs;

  constructor(baseUrl: string = BASE_URL) {
    this.baseUrl = baseUrl;
    this.docs = new ModelDocs(MODEL_DOCS_SNAPSHOT, {
      url: baseUrl === CANONICAL_URL ? DOCS_URL : "",
      ttlMs: DOCS_REFRESH_MS,
      onError: (err) => {
        const reason = err instanceof Error ? err.message : String(err);
        console.warn(`[freepi-plugin] model docs refresh failed: ${reason}`);
      },
    });
    try {
      const saved = readFileSync(CLIENT_VERSION_PATH, "utf8").trim();
      if (VERSION_RE.test(saved) && compareVersions(saved, this.clientVersion) > 0) this.clientVersion = saved;
    } catch { /* first run */ }
  }

  get modelDocs(): ModelDocs {
    return this.docs;
  }

  /** Force a docs refetch, but only against the real backend: a dev or stub
   * BASE_URL has no compare page, so the request would just time out. */
  async refreshDocs(): Promise<boolean> {
    if (this.baseUrl !== CANONICAL_URL) return false;
    return this.docs.refresh(true);
  }

  startDocs(): void {
    this.docs.start(DOCS_REFRESH_MS);
  }

  stopDocs(): void {
    this.docs.stop();
  }

  get version(): string { return this.clientVersion; }

  adoptVersion(v: string | null | undefined): void {
    if (!v || !VERSION_RE.test(v) || compareVersions(v, this.clientVersion) <= 0) return;
    this.clientVersion = v;
    try {
      mkdirSync(dirname(CLIENT_VERSION_PATH), { recursive: true });
      writeFileSync(CLIENT_VERSION_PATH, v);
    } catch { /* in-memory adoption still fixes this run */ }
  }

  noteRequiredVersion(body: string): void {
    const m = VERSION_RE.exec(body);
    if (m) this.adoptVersion(m[1]);
  }

  /** Survive the forced-update gate: learn the required version, replay once —
   * but only when the body actually named one. The session gate's 426 carries
   * no version, and replaying the identical request cannot help; the caller
   * that owns the session decides whether a retry can.
   * Every call is bounded: a caller that passes no signal gets the account-read
   * timeout, so a dead upstream cannot park a quota command forever. */
  private async authedFetch(url: URL, init: () => RequestInit): Promise<Response> {
    const first = init();
    const signal = first.signal ?? AbortSignal.timeout(ACCOUNT_READ_TIMEOUT_MS);
    const res = await fetch(url, { ...first, signal });
    if (res.status !== 426) return res;
    const text = await res.text().catch(() => "");
    const before = this.clientVersion;
    this.noteRequiredVersion(text);
    if (this.clientVersion === before) {
      return new Response(text, { status: res.status, statusText: res.statusText, headers: res.headers });
    }
    await this.refreshCatalog();
    return fetch(url, { ...init(), signal });
  }

  authHeaders(jwt: string): Record<string, string> {
    return {
      authorization: `Bearer ${jwt}`,
      "x-client-version": this.clientVersion,
      "user-agent": UA,
    };
  }

  /** GET /client-version — public; parses usage multipliers out of names.
   * Each row is joined against the published docs (live table or shipped
   * snapshot) so the catalog carries the facts the API omits. */
  async refreshCatalog(): Promise<Catalog | null> {
    try {
      const res = await fetch(new URL("/client-version", this.baseUrl), {
        headers: { "user-agent": UA },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return this.catalog;
      const d = (await res.json()) as {
        min: string; latest: string; model: string;
        models: Array<{
          id: string; name: string; display_name?: string; free?: boolean;
          usage_x?: string | null; note?: string | null;
          unavailable?: boolean; section?: string;
        }>;
      };
      this.adoptVersion(d.latest);
      this.adoptVersion(d.min);
      const models = (d.models || []).map((m) => {
        const doc = this.docs.lookup(m.id, m.display_name ?? m.name);
        return {
          ...m,
          multiplier: Number(m.usage_x ?? /~([\d.]+)x/.exec(m.name)?.[1] ?? 1),
          // null (not undefined) when a doc does not state the fact, so the
          // settings-override path in providerModels can tell the two apart.
          contextWindow: doc?.contextWindow ?? null,
          maxOutput: doc?.maxOutput ?? null,
          inputs: doc?.inputs ?? null,
          vision: doc ? vision(doc) : null,
          tools: doc?.tools ?? null,
          reasoning: doc?.reasoning ?? null,
          structured: doc?.structured ?? null,
        };
      });
      this.catalog = {
        latest: d.latest,
        min: d.min,
        defaultModel: d.model,
        fetchedAt: Date.now(),
        models,
      };
      return this.catalog;
    } catch {
      return this.catalog;
    }
  }

  async me(jwt: string): Promise<{ handle?: string; tier?: string; lane?: string; notice?: string } | null> {
    try {
      const res = await this.authedFetch(new URL("/me", this.baseUrl), () => ({ headers: this.authHeaders(jwt) }));
      if (!res.ok) return null;
      return (await res.json()) as { handle?: string; tier?: string; lane?: string; notice?: string };
    } catch { return null; }
  }

  /** GET /me/stats with the JWT. */
  async stats(jwt: string): Promise<MeStats | null> {
    try {
      const res = await this.authedFetch(new URL("/me/stats", this.baseUrl), () => ({ headers: this.authHeaders(jwt) }));
      if (!res.ok) return null;
      return (await res.json()) as MeStats;
    } catch {
      return null;
    }
  }

  /**
   * POST /me/redeem — the same call free-pi-cli makes for `/redeem <code>`
   * (src/redeem-tool.ts): bearer auth, `{code}`, 15 s bound, `redirect: "error"`
   * so a hijacked redirect can never carry the bearer elsewhere.
   *
   * Never throws: a network failure becomes a typed result, because the caller
   * is a user command that must render a sentence either way.
   */
  async redeem(jwt: string, rawCode: string): Promise<RedeemResult> {
    const code = rawCode.trim();
    let res: Response;
    try {
      res = await this.authedFetch(new URL("/me/redeem", this.baseUrl), () => ({
        method: "POST",
        headers: { ...this.authHeaders(jwt), "content-type": "application/json" },
        body: JSON.stringify({ code }),
        signal: AbortSignal.timeout(15_000),
        redirect: "error",
      }));
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      return { ok: false, status: 502, code: "unreachable", message: `Couldn't reach free-pi to redeem your code (${reason}).` };
    }
    const body = (await res.json().catch(() => null)) as
      | { ok?: boolean; credits_added?: number; balance?: number; code?: string; message?: string }
      | null;
    if (res.ok && body?.ok === true && typeof body.credits_added === "number" && typeof body.balance === "number") {
      return { ok: true, status: 200, credits_added: body.credits_added, balance: body.balance };
    }
    // A known refusal carries free-pi's own sentence; anything else is opaque.
    if (typeof body?.code === "string" && REDEEM_REFUSALS[body.code] === true && typeof body.message === "string") {
      return { ok: false, status: res.status === 200 ? 400 : res.status, code: body.code, message: body.message };
    }
    return {
      ok: false,
      status: res.ok ? 400 : res.status,
      code: typeof body?.code === "string" ? body.code : "unexpected_response",
      message: "Couldn't redeem your code (the server said no). Try again in a moment.",
    };
  }

  /** POST /v1/chat/completions — raw upstream Response for streaming. */
  completions(
    jwt: string,
    body: string,
    signal: AbortSignal,
    opts?: { sessionId?: string; turnId?: string; gravityContext?: string },
  ): Promise<Response> {
    const extra: Record<string, string> = {};
    if (opts?.sessionId) extra["x-session-id"] = opts.sessionId;
    if (opts?.turnId) extra["x-turn-id"] = opts.turnId;
    if (opts?.gravityContext) extra["x-gravity-context"] = opts.gravityContext;
    return this.authedFetch(new URL("/v1/chat/completions", this.baseUrl), () => ({
      method: "POST",
      signal,
      headers: {
        ...this.authHeaders(jwt),
        "content-type": "application/json",
        ...extra,
      },
      body,
    }));
  }

  /** GET /ads/next?slot=... — 204/!ok => null.
   *
   * Headers must mirror free-pi-cli's authedFetch: upstream flags a session
   * whose ad fetch lacks the CLI's ad headers, and every later completion on
   * that session comes back 426 "unofficial Freepi client". The ad cycle runs
   * before every turn, so one deviant fetch here poisons the whole session.
   * The plugin carries no ad-targeting payload, so x-ad-context always takes
   * the CLI's opt-out value ("none") — the header itself must be present. */
  async fetchAdNext(
    jwt: string,
    slot: string,
    sessionId: string,
    opts?: { turnId?: string; trigger?: string; gravityContext?: string },
  ): Promise<any | null> {
    try {
      const extra: Record<string, string> = {
        "x-session-id": sessionId,
        ...clientEnvHeaders(),
        "x-ad-layout": "2",
        "x-ad-context": "none",
      };
      if (opts?.turnId) extra["x-turn-id"] = opts.turnId;
      if (opts?.trigger) extra["x-ad_trigger"] = opts.trigger;
      if (opts?.gravityContext) extra["x-gravity-context"] = opts.gravityContext;
      const res = await fetch(new URL(`/ads/next?slot=${encodeURIComponent(slot)}`, this.baseUrl), {
        headers: { ...this.authHeaders(jwt), ...extra },
        signal: AbortSignal.timeout(5_000),
      });
      if (res.status === 204 || !res.ok) return null;
      return await res.json();
    } catch { return null; }
  }

  /** POST /ads/impression (best-effort). */
  async postImpression(
    jwt: string,
    adId: string,
    clickToken: string,
    sessionId: string,
    impFired = false,
    turnId?: string,
  ): Promise<void> {
    try {
      const extra: Record<string, string> = { "x-session-id": sessionId };
      if (turnId) extra["x-turn-id"] = turnId;
      await fetch(new URL("/ads/impression", this.baseUrl), {
        method: "POST",
        headers: { ...this.authHeaders(jwt), "content-type": "application/json", ...extra },
        body: JSON.stringify({ ad_id: adId, click_token: clickToken, ...(impFired ? { imp_fired: true } : {}) }),
        signal: AbortSignal.timeout(3_000),
      });
    } catch { /* best-effort */ }
  }

  /**
   * CLI-shaped ad cycle for one turn: fetch the banner ad, fire the Gravity
   * impression pixel from this machine, report the impression with imp_fired.
   * The caller awaits it (upstream pauses an unadvertised turn with
   * `ads_required`) and it never throws: a dead ad endpoint must not fail the
   * completion.
   */
  async runAdCycle(jwt: string, sessionId: string, turnId: string, gravityContext?: string): Promise<void> {
    try {
      const ad = await this.fetchAdNext(jwt, "banner", sessionId, { turnId, trigger: "user_message", gravityContext });
      if (!ad || !ad.ad_id || !ad.click_token) return;
      const isGravityImp = ad.source === "gravity" && typeof ad.imp_url === "string"
        && /^https:\/\/[^/]*trygravity\.(ai|com)\//.test(ad.imp_url);
      if (isGravityImp) await fetch(ad.imp_url, { signal: AbortSignal.timeout(3_000) }).catch(() => {});
      await this.postImpression(jwt, ad.ad_id, ad.click_token, sessionId, isGravityImp, turnId);
    } catch { /* best-effort */ }
  }
}

/** Locale/os headers the 0.6.19 CLI attaches to ad calls. */
export function clientEnvHeaders(): Record<string, string> {
  const out: Record<string, string> = {
    "x-client-os": process.platform,
    "x-client-arch": process.arch,
  };
  try {
    const o = new Intl.DateTimeFormat().resolvedOptions();
    if (o.timeZone) out["x-client-timezone"] = o.timeZone;
    if (o.locale) out["x-client-locale"] = o.locale;
  } catch { /* ignore */ }
  return out;
}
