// The plugin's view of the daemon. Every host (omp, pi, pi-bolt, opencode) is a
// *client*: exactly one `freepi-loopback` process owns the loopback port, the
// upstream session id, the response cache and the ad cycle. That is the whole
// point — six hosts must not mean six sessions against an account limit of four,
// six caches contending on one index lock, or six ports that may disagree with a
// host's fixed baseURL.

import { readFile, rm } from "node:fs/promises";
import type { Catalog, RedeemResult } from "./upstream.ts";
import type { QuotaView } from "./state.ts";
import type { Settings } from "./settings.ts";

/** Written by the daemon at startup, removed on clean shutdown. */
export interface ServerState {
  port: number;
  pid: number;
  startedAt: number;
  /** Matches SERVICE; a stale file from another tool must never be trusted. */
  service: string;
}

export interface Health {
  service: string;
  ok: true;
  pid: number;
  sessionId: string;
  startedAt: number;
  uptime_ms: number;
  /** Raw catalog as last fetched by the daemon (null before the first fetch). */
  catalog: Catalog | null;
  settings: Settings;
  cache: { hits: number; misses: number; savedBytes: number; entries: number; bytes: number; hitRate: number };
  promptCache: { requests: number; promptTokens: number; cachedTokens: number; hitRate: number };
}

export class NotOurServer extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotOurServer";
  }
}

/** Read a health document, refusing anything that is not this daemon. */
export function assertOurServer(body: unknown, port: number): Health {
  const h = body as Partial<Health> | null;
  if (!h || typeof h !== "object" || h.service !== "freepi-plugin" || h.ok !== true) {
    throw new NotOurServer(`port ${port} is held by something that is not freepi-plugin`);
  }
  return h as Health;
}

export class DaemonClient {
  readonly baseUrl: string;
  readonly port: number;
  private readonly timeoutMs: number;

  constructor(port: number, timeoutMs = 3_000) {
    this.port = port;
    this.baseUrl = `http://127.0.0.1:${port}/v1`;
    this.timeoutMs = timeoutMs;
  }

  private async request(path: string, init?: RequestInit): Promise<Response> {
    return fetch(`http://127.0.0.1:${this.port}${path}`, {
      ...init,
      signal: init?.signal ?? AbortSignal.timeout(this.timeoutMs),
    });
  }

  /** Health, or null when nothing is listening. */
  async health(): Promise<Health | null> {
    try {
      const res = await this.request("/healthz");
      if (!res.ok) return null;
      return assertOurServer(await res.json(), this.port);
    } catch (e) {
      if (e instanceof NotOurServer) throw e;
      return null;
    }
  }

  /** Wait for the daemon to answer its handshake. */
  async waitUntilReady(deadlineMs: number): Promise<Health> {
    const deadline = Date.now() + deadlineMs;
    let last: unknown;
    while (Date.now() < deadline) {
      try {
        const health = await this.health();
        if (health) return health;
      } catch (e) {
        last = e;
      }
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 100);
      await promise;
    }
    throw new Error(
      `freepi daemon did not answer on port ${this.port} within ${deadlineMs}ms${last ? `: ${String(last)}` : ""}`,
    );
  }

  async catalog(): Promise<Catalog | null> {
    const res = await this.request("/catalog");
    if (!res.ok) return null;
    return (await res.json()) as Catalog | null;
  }

  async quota(jwt: string): Promise<QuotaView | null> {
    const res = await this.request("/quota", { headers: { authorization: `Bearer ${jwt}` } });
    if (!res.ok) return null;
    return (await res.json()) as QuotaView;
  }

  /** Redeem a credit code through the daemon. `ok: false` carries free-pi's sentence. */
  async redeem(jwt: string, code: string): Promise<RedeemResult> {
    let res: Response;
    try {
      res = await this.request("/v1/redeem", {
        method: "POST",
        headers: { authorization: `Bearer ${jwt}`, "content-type": "application/json" },
        body: JSON.stringify({ code }),
        // The daemon bounds the upstream call at 15 s; leave room for the hop.
        signal: AbortSignal.timeout(20_000),
      });
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      return { ok: false, status: 502, code: "daemon_unavailable", message: `Couldn't reach the free-pi daemon (${reason}).` };
    }
    const body = (await res.json().catch(() => null)) as
      | { ok?: boolean; credits_added?: number; balance?: number; error?: { message?: string; code?: string } }
      | null;
    if (res.ok && body?.ok === true && typeof body.credits_added === "number" && typeof body.balance === "number") {
      return { ok: true, status: 200, credits_added: body.credits_added, balance: body.balance };
    }
    return {
      ok: false,
      status: res.status,
      code: body?.error?.code ?? "unexpected_response",
      message: body?.error?.message ?? "Couldn't redeem your code (the daemon said no).",
    };
  }

  /** Push settings the daemon applies live (cache limits, model filters). */
  async applySettings(settings: Settings): Promise<boolean> {
    const res = await this.request("/settings", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(settings),
    });
    return res.ok;
  }
}

/** Read the state file; null when absent or unparseable. */
export async function readServerState(path: string): Promise<ServerState | null> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as Partial<ServerState>;
    if (
      typeof parsed.port === "number"
      && Number.isInteger(parsed.port)
      && parsed.port > 0
      && parsed.port <= 65535
      && typeof parsed.pid === "number"
      && parsed.service === "freepi-plugin"
    ) {
      return parsed as ServerState;
    }
    return null;
  } catch {
    return null;
  }
}

export async function clearServerState(path: string): Promise<void> {
  await rm(path, { force: true });
}
