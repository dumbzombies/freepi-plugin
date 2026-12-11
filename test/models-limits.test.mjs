// Per-model context/output limits: compare-table parsing, catalog join,
// settings override semantics, and seed fallbacks. Network-free — the parser
// is fed a captured page body; the live page was verified to agree with the
// shipped snapshot when this file was written.
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.FREEPI_PLUGIN_DATA_DIR = new URL("../.tmp-limits-test/", import.meta.url).pathname;
process.env.FREEPI_BASE_URL = "http://127.0.0.1:1"; // keep every network path local

const { parseLimitsTable, MODEL_LIMITS_SNAPSHOT } = await import("../src/model-limits.ts");
const { defaultSettings, setSetting, mergeSettings } = await import("../src/settings.ts");
const { providerModels } = await import("../src/models.ts");

function catalogModel(overrides) {
  return { id: "m", name: "M · ~1x usage", display_name: "M", free: false, multiplier: 1, ...overrides };
}

// A captured row shape, exactly as the live page emits it (2026-12-07).
const PAGE = [
  "# Compare models",
  "",
  "| Model | Maker | Usage in free-pi | Intelligence index | Coding index | Context window | Max output | Inputs | Tool calling | Reasoning effort | Structured output | Released |",
  "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  "| Particle-1 | — | 🔥 Free Unlimited: limited time | — | — | — | — | — | — | — | — | — |",
  "| DeepSeek V4.1 Flash | DeepSeek | 🔥 Free Unlimited: limited time | 32 | — | 1,048,576 tokens | 384,000 tokens | Text, image | Yes | Yes | Yes | Oct 17, 2026 |",
  "| GLM 5.3 Flash | Z.ai | 🔥 Free Unlimited: limited time | 28 | — | 1,048,576 tokens | 131,072 tokens | Text, image, video | Yes | Yes | Yes | Aug 26, 2026 |",
  "| GPT-OSS 20B | OpenAI | \\~0.3x usage | — | — | 131,072 tokens | 117,964 tokens | Text | Yes | Yes | Yes | Aug 5, 2025 |",
  "| MiMo V2.6 Flash (Xiaomi) | Xiaomi | \\~0.8x usage | 26.8 | — | 1,048,576 tokens | 131,072 tokens | Text, image | Yes | No | Yes | Sep 21, 2026 |",
  "| Qwen 3.7 Flash | Qwen | \\~0.9x usage | — | — | 1,000,000 tokens | 65,536 tokens | Text, image | Yes | No | Yes | Jul 27, 2026 |",
  "| Ling 3.0 Flash | inclusionAI | \\~0.2x usage | — | — | 262,144 tokens | 32,768 tokens | Text | Yes | No | Yes | Jul 23, 2026 |",
  "| Amazon Ergo | — | \\~5.8x usage | 38 | — | 1,048,576 tokens | 131,072 tokens | Text | Yes | No | Yes | Dec 1, 2026 |",
  "| ✨ Qwen 4 35B A3B | Qwen | \\~0.4x usage | 25 | — | 1,048,576 tokens | 65,536 tokens | Text, image, video | Yes | Yes | Yes | Dec 4, 2026 |",
].join("\n");

test("parseLimitsTable: published rows keyed by catalog id, dash rows skipped", () => {
  const map = parseLimitsTable(PAGE);
  assert.equal(map["particle"], undefined, "dash rows publish no numbers");
  assert.deepEqual(map["deepseek-v4.1-flash"], { contextWindow: 1_048_576, maxOutput: 384_000 });
  assert.deepEqual(map["glm-5.3-flash"], { contextWindow: 1_048_576, maxOutput: 131_072 });
  assert.deepEqual(map["gpt-oss-20b"], { contextWindow: 131_072, maxOutput: 117_964 });
  // Display names that do not slugify naively still land on the real ids.
  assert.deepEqual(map["mimo-v2.6-flash"], { contextWindow: 1_048_576, maxOutput: 131_072 });
  assert.equal(map["mimo-v2.6-flash-xiaomi"], undefined);
  assert.deepEqual(map["qwen3.7-flash"], { contextWindow: 1_000_000, maxOutput: 65_536 });
  assert.equal(map["qwen-3.7-flash"], undefined);
  // "Amazon Ergo" slugs to amazon-ergo but the catalog id is amazon-ergo-1.0.
  assert.deepEqual(map["amazon-ergo-1.0"], { contextWindow: 1_048_576, maxOutput: 131_072 });
  assert.equal(map["amazon-ergo"], undefined);
  // The emoji-prefixed row loses the glyph in the slug; matchLimits rescues it.
  assert.deepEqual(map["qwen-4-35b-a3b"], { contextWindow: 1_048_576, maxOutput: 65_536 });
});

test("parseLimitsTable: empty/garbage page throws, so the caller keeps the old map", () => {
  assert.throws(() => parseLimitsTable("# no table here"));
  assert.throws(() => parseLimitsTable(""));
});

test("shipped snapshot agrees with the captured page rows", () => {
  const map = parseLimitsTable(PAGE);
  for (const [id, limits] of Object.entries(map)) {
    assert.deepEqual(MODEL_LIMITS_SNAPSHOT[id], limits, `snapshot drift for ${id}`);
  }
});

test("providerModels: per-model limits win over fallback; dash rows use legacy defaults", () => {
  const settings = defaultSettings();
  const catalog = {
    models: [
      catalogModel({ id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash · ·", display_name: "DeepSeek V4.1 Flash", free: true, multiplier: 0, contextWindow: 1_048_576, maxOutput: 384_000 }),
      catalogModel({ id: "particle", name: "Particle-1 · ·", display_name: "Particle-1", free: true, multiplier: 0, contextWindow: null, maxOutput: null }),
    ],
    latest: "0", min: "0", defaultModel: "deepseek-v4.1-flash", fetchedAt: 0,
  };
  const models = providerModels(catalog, settings);
  assert.deepEqual(
    models.map((m) => [m.id, m.contextWindow, m.maxTokens]),
    [
      ["deepseek-v4.1-flash", 1_048_576, 384_000],
      ["particle", 200_000, 32_768],
    ],
  );
});

test("providerModels: non-null settings values override every model", () => {
  const settings = setSetting(defaultSettings(), "models.contextWindow", "8192");
  setSetting(settings, "models.maxTokens", "128");
  const catalog = {
    models: [catalogModel({ id: "glm-5.3-flash", display_name: "GLM 5.3 Flash", free: true, multiplier: 0, contextWindow: 1_048_576, maxOutput: 131_072 })],
    latest: "0", min: "0", defaultModel: "glm-5.3-flash", fetchedAt: 0,
  };
  const [m] = providerModels(catalog, settings);
  assert.equal(m.contextWindow, 8192);
  assert.equal(m.maxTokens, 128);
});

test("settings: null/none/auto reset the override", () => {
  const settings = setSetting(defaultSettings(), "models.contextWindow", "8192");
  assert.equal(setSetting(settings, "models.contextWindow", "none").models.contextWindow, null);
  assert.equal(setSetting(settings, "models.maxTokens", "auto").models.maxTokens, null);
  // mergeSettings round-trips a stored null instead of resurrecting a number.
  const merged = mergeSettings({ models: { contextWindow: null, maxTokens: null } });
  assert.equal(merged.models.contextWindow, null);
  assert.equal(merged.models.maxTokens, null);
  // And a stored number still parses through the same path.
  assert.equal(mergeSettings({ models: { contextWindow: 12345 } }).models.contextWindow, 12345);
});

test("matchLimits: exact slug, punctuation-insensitive rescue, no false positive", async () => {
  const { matchLimits } = await import("../src/model-limits.ts");
  const map = parseLimitsTable(PAGE);
  assert.deepEqual(matchLimits(map, "deepseek-v4.1-flash"), { contextWindow: 1_048_576, maxOutput: 384_000 });
  // Punctuation-only differences still resolve; alphanumeric ones (a real
  // different slug like -1017-ultrafast) must not.
  assert.deepEqual(matchLimits(map, "DeepSeek_V4.1|Flash"), { contextWindow: 1_048_576, maxOutput: 384_000 });
  assert.equal(matchLimits(map, "deepseek-v4.1-flash-1017"), null);
  // Unknown ids resolve to null -> catalog join stores nulls, not a number.
  assert.equal(matchLimits(map, "particle"), null);
  assert.equal(matchLimits(map, ""), null);
  // A dash-insensitive match must not fire across different alphanumerics.
  assert.equal(matchLimits(map, "glm-4.7-flash-heretic"), null);
});

test("matchLimits: degenerate maps and ids never throw or collide", async () => {
  const { matchLimits } = await import("../src/model-limits.ts");
  assert.equal(matchLimits({}, "anything"), null);
  // A hostile catalog row without an id must resolve to null, not throw.
  assert.equal(matchLimits({}, undefined), null);
  assert.equal(matchLimits({ "x": { contextWindow: 1, maxOutput: 2 } }, null), null);
  // Suffix ids that share an alphanumeric prefix with a real model must NOT
  // adopt that model's limits (dot-normalizing is exact, not prefix).
  const map = { "ling-3.0-flash": { contextWindow: 1, maxOutput: 2 } };
  assert.equal(matchLimits(map, "ling-3.1-flash"), null);
  assert.deepEqual(matchLimits(map, "ling3.0FLASH"), { contextWindow: 1, maxOutput: 2 });
});

test("providerModels: seeds resolve from the snapshot when no catalog loaded", () => {
  const models = providerModels(null, defaultSettings());
  const byId = Object.fromEntries(models.map((m) => [m.id, m]));
  assert.equal(byId["deepseek-v4.1-flash"].contextWindow, 1_048_576);
  assert.equal(byId["glm-5.3-flash"].maxTokens, 131_072);
  // deepseek-v4-flash seed is not in the catalog snapshot -> legacy fallback.
  assert.equal(byId["deepseek-v4-flash"].contextWindow, 200_000);
});

test("providerModels: settings override beats even the snapshot on seeds", () => {
  const settings = setSetting(defaultSettings(), "models.contextWindow", "4096");
  assert.equal(providerModels(null, settings)[0].contextWindow, 4096);
});
