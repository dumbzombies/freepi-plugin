// Per-model limits published at https://freepi.ai/models/compare (captured
// 2026-12-07). Fetched live by upstream.ts; this snapshot only serves when
// the page is unreachable, so numbers may lag until the next successful fetch.

export interface ModelLimits {
  contextWindow: number;
  maxOutput: number;
}

/** Slug -> limits. Only models the compare table documents with numbers;
 * the rest fall back to the settings value. */
export const MODEL_LIMITS_SNAPSHOT: Record<string, ModelLimits> = {
  "amazon-ergo-1.0": { contextWindow: 1_048_576, maxOutput: 131_072 },
  "deepseek-v4.1-flash": { contextWindow: 1_048_576, maxOutput: 384_000 },
  "deepseek-v4-pro": { contextWindow: 1_048_576, maxOutput: 393_216 },
  "gemini-4-carbon": { contextWindow: 1_048_576, maxOutput: 943_718 },
  "gemini-4-hydrogen": { contextWindow: 1_048_576, maxOutput: 943_718 },
  "gemini-4-neon": { contextWindow: 1_048_576, maxOutput: 943_718 },
  "glm-5.3-flash": { contextWindow: 1_048_576, maxOutput: 131_072 },
  "glm-5.4": { contextWindow: 1_048_576, maxOutput: 943_718 },
  "gpt-6.2-astra": { contextWindow: 1_050_000, maxOutput: 128_000 },
  "gpt-oss-20b": { contextWindow: 131_072, maxOutput: 117_964 },
  "hy4-flash": { contextWindow: 1_048_576, maxOutput: 65_536 },
  "inkling-2-mini": { contextWindow: 1_048_576, maxOutput: 65_536 },
  "kimi-k3.1-pro": { contextWindow: 1_048_576, maxOutput: 943_718 },
  "ling-3.0-flash": { contextWindow: 262_144, maxOutput: 32_768 },
  "ling-3.1-flash": { contextWindow: 1_048_576, maxOutput: 262_144 },
  "mimo-v2.6-flash": { contextWindow: 1_048_576, maxOutput: 131_072 },
  "qwen-4-35b-a3b": { contextWindow: 1_048_576, maxOutput: 65_536 },
  "qwen3.7-flash": { contextWindow: 1_000_000, maxOutput: 65_536 },
  "solar-pro-4": { contextWindow: 524_288, maxOutput: 131_072 },
};

/** Parse the markdown table on /models/compare into slug-keyed limits.
 * Rows are matched by the table's Model column, slugified the way freepi.ai
 * names its pages; the two rows whose display name does not slugify to the
 * real id are pinned here (verified against the /models/<slug>.md pages). */
const NAME_SLUG_OVERRIDES: Record<string, string> = {
  "Amazon Ergo": "amazon-ergo-1.0",
  "MiMo V2.6 Flash (Xiaomi)": "mimo-v2.6-flash",
  "Qwen 3.7 Flash": "qwen3.7-flash",
};

/** Resolve limits for a catalog id: exact slug first, then a
 * punctuation-insensitive match. Covers future models whose display name
 * slugifies with dashes the id omits (e.g. "Qwen 3.6 Plus Uncensored" ->
 * qwen-3.6-plus-uncensored vs real id qwen3.6-plus-uncensored). Non-strings
 * (a hostile catalog row without an id) resolve to null, never throw. */
export function matchLimits(map: Record<string, ModelLimits>, id: string): ModelLimits | null {
  if (typeof id !== "string") return null;
  const exact = map[id];
  if (exact) return exact;
  const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const target = norm(id);
  for (const [slug, limits] of Object.entries(map)) {
    if (norm(slug) === target && target.length > 0) return limits;
  }
  return null;
}

export function parseLimitsTable(markdown: string): Record<string, ModelLimits> {
  const out: Record<string, ModelLimits> = {};
  for (const line of markdown.split("\n")) {
    // Row shape: | Model | Maker | Usage | ... | Context window | Max output | ...
    if (!line.startsWith("|")) continue;
    const cells = line.split("|").slice(1, -1).map((c) => c.trim());
    if (cells.length < 6) continue;
    if (cells[0] === "Model") continue; // header
    const slug = NAME_SLUG_OVERRIDES[cells[0]] ?? slugFromName(cells[0]);
    if (!slug) continue;
    // Columns: Model | Maker | Usage | Intelligence | Coding | Context | Max
    // output | Inputs | Tool calling | Reasoning effort | Structured | Released.
    // Usage is always one cell, even when it holds prose like "Free Unlimited".
    const context = parseTokens(cells[5]);
    const output = parseTokens(cells[6]);
    if (!context || !output) continue; // "—" rows: no published numbers
    out[slug] = { contextWindow: context, maxOutput: output };
  }
  if (Object.keys(out).length === 0) throw new Error("no parsable limit rows");
  return out;
}

/** "GLM 5.3 Flash" -> "glm-5.3-flash"; "DeepSeek V4.1 Flash 600tps" ->
 * its official slug. Mirrors the slugs freepi.ai uses for model pages. */
function slugFromName(name: string): string | null {
  const n = name.trim();
  if (!n) return null;
  return n
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** "1,048,576 tokens" -> 1048576; "(credits)"/"—" -> null. */
function parseTokens(cell: string): number | null {
  const m = /^([\d,]+)\s+tokens$/.exec(cell.trim());
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ""));
  return Number.isFinite(n) && n > 0 ? n : null;
}
