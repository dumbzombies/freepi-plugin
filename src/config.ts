// Constants for the free-pi pi/omp plugin. Zero dependencies.

import { homedir } from "node:os";
import { join } from "node:path";

/** free-pi backend, overridable for dev. */
export const BASE_URL = process.env.FREEPI_BASE_URL || "https://api.freepi.ai";

/** Plugin data dir: token copy, session id, client version, cache settings. */
export const DATA_DIR = process.env.FREEPI_PLUGIN_DATA_DIR || join(homedir(), ".freepi-plugin");
export const TOKEN_PATH = join(DATA_DIR, "token");
export const SESSION_ID_PATH = join(DATA_DIR, "session-id");
export const CLIENT_VERSION_PATH = join(DATA_DIR, "client-version");

/** Consent version free-pi-cli 0.6.x submits during login (src/consent.ts). */
export const CONSENT_VERSION = "4";

/** Header the server's forced-update gate reads. */
export const FALLBACK_CLIENT_VERSION = "0.6.19";

/** Catalog refresh cadence while the plugin server is alive. */
export const CATALOG_REFRESH_MS = 10 * 60 * 1000;

/** freepi.ai serves no JSON catalogue: its compare page (markdown mirror) is
 * the authoritative source for per-model context/output limits, modalities,
 * tool calling, reasoning support and structured output. Scraped into the
 * catalog; the static snapshot in src/model-docs.snapshot.ts is the offline
 * fallback. */
export const DOCS_URL = "https://freepi.ai/models/compare.md";

/** Read a numeric env override, keeping `fallback` unless the value is a finite
 * integer inside [min, max]. A human-style value (`16MiB`, `5m`, `abc`, `0`)
 * parses to NaN or zero, and a NaN bound silently disarms the check it guards. */
function numEnv(
  name: string,
  fallback: number,
  { min = 1, max = Number.MAX_SAFE_INTEGER }: { min?: number; max?: number } = {},
): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

/** Refetch cadence for the docs page. The page is static; six hours is plenty.
 * Bounded to [1 min, 7 days] so a typo cannot pin the refresher at 0 ms. */
export const DOCS_REFRESH_MS = numEnv("FREEPI_DOCS_REFRESH_MS", 6 * 3600_000, {
  min: 60_000,
  max: 7 * 24 * 3600_000,
});

/** A completion turn that never produces a byte must not park a host forever.
 * Streaming turns legitimately run long, so the two caps differ. */
export const JSON_TURN_MAX_MS = numEnv("FREEPI_TURN_TIMEOUT_MS", 600_000);
export const STREAM_TURN_MAX_MS = numEnv("FREEPI_STREAM_TIMEOUT_MS", 3_600_000);
/** A streaming turn that goes silent mid-stream for this long is dead: emit
 * an SSE error frame, abort the upstream read and destroy the client
 * response, so a host sees a terminated turn instead of a hang. */
export const STREAM_IDLE_MAX_MS = numEnv("FREEPI_STREAM_IDLE_MS", 300_000);
/** Bounds the cheap account reads (/me, /me/stats) used by quota. */
export const ACCOUNT_READ_TIMEOUT_MS = numEnv("FREEPI_ACCOUNT_READ_TIMEOUT_MS", 20_000);
/** An overloaded free route (`route_unavailable`) tells the client to "wait a
 * moment and try again"; this is that moment, before the one bounded replay. */
export const ROUTE_RETRY_DELAY_MS = numEnv("FREEPI_ROUTE_RETRY_MS", 2_000, { min: 0, max: 30_000 });

/** Local instant estimate: credits per token at 1x multiplier. */
export const EST_CREDITS_PER_TOKEN = 0.00222;

export const UA = "freepi-plugin/1.0";

/** Exact-response cache: on by default; FREEPI_CACHE=0 disables. */
export const CACHE_ENABLED = process.env.FREEPI_CACHE !== "0";
// Exact repeats of a paid turn are safe to serve for a day; the byte cap, not
// the clock, is what bounds this tier.
export const CACHE_TTL_MS = numEnv("FREEPI_CACHE_TTL_MS", 24 * 3_600_000);
export const CACHE_MAX_ENTRIES = numEnv("FREEPI_CACHE_MAX_ENTRIES", 300);
export const CACHE_MAX_BYTES = numEnv("FREEPI_CACHE_MAX_BYTES", 32 * 1024 * 1024);
/** Disk tier shared by every host; FREEPI_CACHE_DIR=off keeps memory only. */
export const CACHE_DIR =
  process.env.FREEPI_CACHE_DIR === "off" ? null : process.env.FREEPI_CACHE_DIR || join(DATA_DIR, "cache");

/** Preferred port; the daemon owns exactly this port (no upward probing, or a
 * host with a fixed baseURL would be pointed at the wrong server). */
export const PREFERRED_PORT = numEnv("FREEPI_PLUGIN_PORT", 8473, { min: 1, max: 65535 });

/** Written by the daemon on startup: `{port, pid, startedAt, service}`. Every
 * plugin reads it to find the one running server instead of probing ports. */
export const SERVER_STATE_PATH = join(DATA_DIR, "server.json");

/** How long a client waits for a freshly spawned daemon to answer /healthz. */
export const SPAWN_TIMEOUT_MS = numEnv("FREEPI_SPAWN_TIMEOUT_MS", 15_000);

/** Request bodies larger than this are rejected: huge prompts should not
 * occupy process memory indefinitely. */
export const MAX_BODY_BYTES = numEnv("FREEPI_MAX_BODY_BYTES", 32 * 1024 * 1024);

/** How many concurrent-session slots free-pi allows; surfaced in diagnostics. */
export const SERVICE = "freepi-plugin";
