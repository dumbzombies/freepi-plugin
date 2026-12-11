// Automatic model discovery from freepi.ai's published documentation.
//
// freepi.ai serves no JSON catalogue: every candidate (/models.json,
// /api/models, /v1/models on the site itself) is a 404. The authoritative
// source is the markdown mirror of the compare page,
// https://freepi.ai/models/compare.md — one 12-column table that carries the
// facts the API does not (context window, max output, modalities, tool
// calling, reasoning effort, structured output, usage multiplier).
//
// Rules that make the parser survive the real page:
//  - "—" means "not stated". Every unknown stays null; it must never be read
//    as false/0 and overwrite a known value (Particle-1 ships dashes only).
//  - usage and multipliers arrive escaped (`\~24x usage`) and free rows are
//    prose (`🔥 Free Unlimited: limited time`) with no number at all.
//  - token counts are formatted (`1,048,576 tokens`).
//  - "Reasoning effort" is either Yes/No or an explicit ladder
//    (`Low, medium, high`); both ladder and Yes mean reasoning-capable.

export interface ModelDoc {
  /** Site slug, also the published model-page id. */
  slug: string;
  name: string;
  maker: string | null;
  /** 0 when the page states no number (free-unlimited or unknown). */
  multiplier: number;
  freeUnlimited: boolean;
  intelligence: number | null;
  contextWindow: number | null;
  maxOutput: number | null;
  /** Lower-cased modalities ("text", "image", …); null when not stated. */
  inputs: string[] | null;
  tools: boolean | null;
  reasoning: boolean | null;
  structured: boolean | null;
  released: string | null;
}

/** True/false when the page states it, null when it does not. */
export function vision(doc: ModelDoc): boolean | null {
  if (!doc.inputs) return null;
  return doc.inputs.includes("image");
}

/** Lower-case, dots and underscores to dashes, collapse repeats.
 * Site slugs and API ids agree under this map, so it is the join key used
 * after the exact-slug lookup misses. */
export function normalizeModelId(id: string): string {
  return id
    .trim()
    .toLowerCase()
    .replace(/[._\s]+/g, "-")
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}

const UNKNOWN = new Set(["", "—", "–", "-", "n/a", "na", "unknown"]);
const SEPARATOR = /^:?-{3,}:?$/;

/** API ids the join cannot derive, keyed by their normalised form and pointing
 * at the doc slug: the API drops a suffix the page keeps (amazon-ergo-1.0 vs
 * "Amazon Ergo") or the doc label carries a maker suffix ("MiMo V2.6 Flash
 * (Xiaomi)"). Consulted before the display-name pass. */
const DOC_ALIASES: Record<string, string> = {
  "amazon-ergo-1-0": "amazon-ergo",
  "mimo-v2-6-flash": "mimo-v2-6-flash-xiaomi",
};

function cell(cells: string[], i: number | undefined): string {
  if (i === undefined) return "";
  return (cells[i] ?? "").trim();
}

function isUnknown(raw: string): boolean {
  return UNKNOWN.has(raw.toLowerCase());
}

function parseTokens(raw: string): number | null {
  const m = /^([\d,]+)\s*tokens?$/i.exec(raw.trim());
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ""));
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parseUsage(raw: string): { multiplier: number; freeUnlimited: boolean } {
  const text = raw.replace(/\\~/g, "~").trim();
  if (/free\s*unlimited/i.test(text)) return { multiplier: 0, freeUnlimited: true };
  const m = /~\s*([\d.]+)\s*x/i.exec(text);
  const n = m ? Number(m[1]) : NaN;
  return { multiplier: Number.isFinite(n) && n >= 0 ? n : 0, freeUnlimited: false };
}

function parseBool(raw: string): boolean | null {
  if (isUnknown(raw)) return null;
  if (/^(yes|true|✓|y)$/i.test(raw)) return true;
  if (/^(no|false|✗|n)$/i.test(raw)) return false;
  // A ladder ("Low, medium, high", "minimal … high") states support without
  // stating the yes/no cell; it is capability, not an unknown.
  if (/,/.test(raw)) return true;
  return null;
}

function parseInt10(raw: string): number | null {
  if (isUnknown(raw)) return null;
  const n = Number(raw.replace(/,/g, ""));
  return Number.isInteger(n) && n >= 0 ? n : null;
}

function parseInputs(raw: string): string[] | null {
  if (isUnknown(raw)) return null;
  const parts = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return parts.length > 0 ? parts : null;
}

/** Map header labels to column indexes so a new column cannot shift the rest. */
function headerIndex(cells: string[]): Record<string, number> {
  const key = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, "");
  const at: Record<string, number> = {};
  cells.forEach((c, i) => {
    const k = key(c);
    if (k) at[k] = i;
  });
  const find = (test: (k: string) => boolean): number | undefined => {
    for (const [k, i] of Object.entries(at)) if (test(k)) return i;
    return undefined;
  };
  return {
    model: at.model ?? 0,
    maker: find((k) => k === "maker" || k === "provider"),
    usage: find((k) => k.startsWith("usage")),
    intelligence: find((k) => k.startsWith("intelligence")),
    coding: find((k) => k.startsWith("coding")),
    context: find((k) => k.startsWith("context")),
    maxOut: find((k) => k.startsWith("maxoutput") || k.startsWith("maxcompletion")),
    inputs: find((k) => k.startsWith("input")),
    tools: find((k) => k.startsWith("tool")),
    reasoning: find((k) => k.startsWith("reasoning")),
    structured: find((k) => k.startsWith("structured") || k.startsWith("json")),
    released: find((k) => k.startsWith("released") || k.startsWith("release")),
  } as Record<string, number>;
}

/** Parse the compare table into slug-keyed docs. Throws on a page with no
 * parsable row so the caller keeps the previous snapshot instead of
 * publishing an empty catalogue. */
export function parseCompareTable(markdown: string): Record<string, ModelDoc> {
  const out: Record<string, ModelDoc> = {};
  let cols: Record<string, number> | null = null;
  for (const line of markdown.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|")) continue;
    const cells = trimmed.split("|").slice(1, -1).map((c) => c.trim());
    // Short rows are normal: a narrow table or a row that stopped early. The
    // header index decides which cells exist, and cell() yields "" for the
    // rest, so parsing continues. An all-separator line (``|---|``) still
    // skips via the empty-array case.
    if (cells.every((c) => SEPARATOR.test(c))) continue;
    if (!cols) {
      if (/^model$/i.test(cells[0])) cols = headerIndex(cells);
      continue;
    }
    const name = cell(cells, cols.model);
    if (!name || isUnknown(name)) continue;
    const slug = normalizeModelId(name);
    if (!slug) continue;
    const usage = parseUsage(cell(cells, cols.usage));
    out[slug] = {
      slug,
      name,
      maker: isUnknown(cell(cells, cols.maker)) ? null : cell(cells, cols.maker),
      multiplier: usage.multiplier,
      freeUnlimited: usage.freeUnlimited,
      intelligence: parseInt10(cell(cells, cols.intelligence)),
      contextWindow: parseTokens(cell(cells, cols.context)),
      maxOutput: parseTokens(cell(cells, cols.maxOut)),
      inputs: parseInputs(cell(cells, cols.inputs)),
      tools: parseBool(cell(cells, cols.tools)),
      reasoning: parseBool(cell(cells, cols.reasoning)),
      structured: parseBool(cell(cells, cols.structured)),
      released: isUnknown(cell(cells, cols.released)) ? null : cell(cells, cols.released),
    };
  }
  if (Object.keys(out).length === 0) throw new Error("no parsable rows in compare table");
  return out;
}

interface Index {
  docs: Record<string, ModelDoc>;
  bySlug: Map<string, ModelDoc>;
  byNorm: Map<string, ModelDoc>;
  byName: Map<string, ModelDoc>;
  byAlpha: Map<string, ModelDoc>;
}

function buildIndex(docs: Record<string, ModelDoc>): Index {
  const bySlug = new Map<string, ModelDoc>();
  const byNorm = new Map<string, ModelDoc>();
  const byName = new Map<string, ModelDoc>();
  const byAlpha = new Map<string, ModelDoc>();
  for (const doc of Object.values(docs)) {
    bySlug.set(doc.slug, doc);
    const norm = normalizeModelId(doc.slug);
    if (norm && !byNorm.has(norm)) byNorm.set(norm, doc);
    // Doc names carry decorations the API id never has ("✨ Qwen 4 35B A3B",
    // "DeepSeek V4.1 Flash 600tps"), so the alphanumeric key is only the last
    // resort, after exact/normalised/alias/display-name misses.
    for (const key of [doc.slug, doc.name]) {
      const alpha = key.toLowerCase().replace(/[^a-z0-9]+/g, "");
      if (alpha && !byAlpha.has(alpha)) byAlpha.set(alpha, doc);
    }
    const name = normalizeModelId(doc.name);
    if (name && !byName.has(name)) byName.set(name, doc);
  }
  return { docs, bySlug, byNorm, byName, byAlpha };
}

export interface ModelDocsOptions {
  url?: string;
  /** Refetch after this long. The page is static; 6 h is plenty. */
  ttlMs?: number;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  /** Called on every failed refresh; the previous snapshot keeps serving. */
  onError?: (err: unknown) => void;
  onRefresh?: (count: number) => void;
}

const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 10_000;

/** Snapshot holder with a TTL refresh, single-flight fetches and fail-open
 * semantics: a bad fetch keeps the last good table, and an empty one is
 * discarded rather than published. */
export class ModelDocs {
  private index: Index;
  private readonly opts: Required<Pick<ModelDocsOptions, "ttlMs" | "timeoutMs">> & ModelDocsOptions;
  private fetchedAtMs = 0;
  private lastError: unknown = null;
  private inFlight: Promise<boolean> | null = null;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(initial: Record<string, ModelDoc>, opts: ModelDocsOptions = {}) {
    this.index = buildIndex(initial);
    this.opts = {
      ...opts,
      ttlMs: opts.ttlMs ?? DEFAULT_TTL_MS,
      timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    };
  }

  /** Number of models in the current snapshot. */
  get size(): number {
    return this.index.bySlug.size;
  }

  /** Epoch ms of the last successful fetch; 0 means "never fetched". */
  get fetchedAt(): number {
    return this.fetchedAtMs;
  }

  get error(): unknown {
    return this.lastError;
  }

  snapshot(): Record<string, ModelDoc> {
    return this.index.docs;
  }

  /** Exact slug, normalised slug, pinned alias, display name, and finally the
   * alphanumeric-only key. The display-name pass exists because the compare
   * page's label and the API id can differ ("Qwen 4 35B A3B" vs
   * "qwen4-35b-a3b"); the aliases cover the pairs where neither normalisation
   * is enough. Unknown or non-string ids resolve to null, never throw. */
  lookup(modelId: string, displayName?: string): ModelDoc | null {
    if (typeof modelId !== "string" || !modelId) return null;
    const exact = this.index.bySlug.get(modelId);
    if (exact) return exact;
    const norm = normalizeModelId(modelId);
    if (norm) {
      if (this.index.byNorm.has(norm)) return this.index.byNorm.get(norm)!;
      // Aliases only rescue ids the normaliser cannot reach, so a doc that
      // later publishes the alias key itself still wins above.
      const aliased = DOC_ALIASES[norm];
      if (aliased && this.index.bySlug.has(aliased)) return this.index.bySlug.get(aliased)!;
    }
    for (const candidate of [displayName, modelId]) {
      if (typeof candidate !== "string" || !candidate) continue;
      const key = normalizeModelId(candidate);
      if (key && this.index.byName.has(key)) return this.index.byName.get(key)!;
    }
    const alpha = modelId.toLowerCase().replace(/[^a-z0-9]+/g, "");
    if (alpha && this.index.byAlpha.has(alpha)) return this.index.byAlpha.get(alpha)!;
    return null;
  }

  /** Fetch and adopt a new table unless the TTL has not elapsed.
   * Concurrent callers share one request. Returns true when the snapshot was
   * replaced by a successful fetch. */
  async refresh(force = false): Promise<boolean> {
    if (this.inFlight) return this.inFlight;
    const now = this.opts.now?.() ?? Date.now();
    if (!force && this.fetchedAtMs > 0 && now - this.fetchedAtMs < this.opts.ttlMs) return false;
    this.inFlight = this.fetchOnce().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async fetchOnce(): Promise<boolean> {
    const url = this.opts.url;
    if (!url) return false;
    const doFetch = this.opts.fetchImpl ?? fetch;
    try {
      const res = await doFetch(url, {
        headers: { "user-agent": "freepi-plugin/1.0" },
        signal: AbortSignal.timeout(this.opts.timeoutMs),
      });
      if (!res.ok) throw new Error(`compare page responded ${res.status}`);
      const docs = parseCompareTable(await res.text());
      // Swap only after a full parse: a truncated page can never empty the
      // catalogue or half-apply.
      this.index = buildIndex(docs);
      this.fetchedAtMs = this.opts.now?.() ?? Date.now();
      this.lastError = null;
      this.opts.onRefresh?.(this.index.bySlug.size);
      return true;
    } catch (e) {
      this.lastError = e;
      this.opts.onError?.(e);
      return false;
    }
  }

  /** Refreshing in the background: one fetch now, then every `everyMs`. */
  start(everyMs: number = this.opts.ttlMs): void {
    if (this.timer) return;
    void this.refresh(true);
    this.timer = setInterval(() => void this.refresh(), everyMs);
    this.timer.unref?.();
  }

  stop(): void {
    // Unconditional: clearInterval tolerates a missing handle, and a
    // truthiness guard would owe a leak audit every time start() changes.
    clearInterval(this.timer);
    this.timer = undefined;
  }
}
