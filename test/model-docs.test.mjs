// Model auto-discovery: compare-table parsing, id join rules, the ModelDocs
// snapshot holder (TTL, single-flight, fail-open), and how the catalog view
// exposes the discovered facts. Network-free — every fetch is a stub; the
// shipped snapshot is checked by `node scripts/update-model-docs.mjs --check`.
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.FREEPI_PLUGIN_DATA_DIR = new URL("../.tmp-model-docs-test/", import.meta.url).pathname;
process.env.FREEPI_BASE_URL = "http://127.0.0.1:1"; // keep every network path local

const { ModelDocs, normalizeModelId, parseCompareTable, vision } = await import("../src/model-docs.ts");
const { MODEL_DOCS_SNAPSHOT } = await import("../src/model-docs.snapshot.ts");
const { defaultSettings, setSetting, mergeSettings } = await import("../src/settings.ts");
const { providerModels, visibleCatalogModels } = await import("../src/models.ts");

/** A doc-shaped record for constructing ModelDocs by hand. */
function doc(overrides = {}) {
  return {
    slug: "x",
    name: "X",
    maker: null,
    multiplier: 1,
    freeUnlimited: false,
    intelligence: null,
    contextWindow: null,
    maxOutput: null,
    inputs: null,
    tools: null,
    reasoning: null,
    structured: null,
    released: null,
    ...overrides,
  };
}

function catalogModel(overrides) {
  return {
    id: "m",
    name: "M · ~1x usage",
    display_name: "M",
    free: false,
    multiplier: 1,
    contextWindow: null,
    maxOutput: null,
    inputs: null,
    vision: null,
    tools: null,
    reasoning: null,
    structured: null,
    ...overrides,
  };
}

function catalogOf(models) {
  return { models, latest: "0", min: "0", defaultModel: models[0]?.id ?? "", fetchedAt: 0 };
}

// A page shaped exactly like the live one (2026-12-11), including the quirks
// that break naive parsers: em-dash cells, escaped tildes, prose free rows,
// comma-grouped token counts, and a row that stopped early.
const PAGE = [
  "# Compare models",
  "",
  "| Model | Maker | Usage in Freepi | Intelligence index | Coding index | Context window | Max output | Inputs | Tool calling | Reasoning effort | Structured output | Released |",
  "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  "| Particle-1 | — | 🔥 Free Unlimited: limited time | — | — | — | — | — | — | — | — | — |",
  "| DeepSeek V4.1 Flash | DeepSeek | 🔥 Free Unlimited: limited time | 32 | — | 1,048,576 tokens | 943,718 tokens | Text, image | Yes | Yes | Yes | Oct 17, 2026 |",
  "| GLM 5.3 Flash | Z.ai | 🔥 Free Unlimited: limited time | 28 | — | 1,048,576 tokens | 131,072 tokens | Text, image, video | Yes | Yes | Yes | Aug 26, 2026 |",
  "| GPT-OSS 20B | OpenAI | \\~0.3x usage | — | — | 131,072 tokens | 117,964 tokens | Text | Yes | Yes | Yes | Aug 5, 2025 |",
  "| Amazon Ergo | — | \\~4.3x usage | 38 | — | 1,048,576 tokens | 131,072 tokens | Text | Yes | No | Yes | Dec 1, 2026 |",
  "| MiMo V2.6 Flash (Xiaomi) | Xiaomi | \\~0.6x usage | 27 | — | 1,048,576 tokens | 131,072 tokens | Text, image, audio, video | Yes | No | Yes | Sep 21, 2026 |",
  "| ✨ Qwen 4 35B A3B | Qwen | \\~0.3x usage | 25 | — | 1,048,576 tokens | 65,536 tokens | Text, image, video | Yes | Yes | Yes | Dec 4, 2026 |",
  "| Ling 3.0 Flash | inclusionAI | \\~0.1x usage | — | — | 262,144 tokens | 32,768 tokens | Text | Yes | No | Yes | Jul 23, 2026 |",
  "| Reason Ladder | — | \\~2x usage | — | — | 200,000 tokens | 8,192 tokens | Text | Yes | Low, medium, high | Yes | — |",
  // A row that lost its trailing cells: the header index says what is missing,
  // and the missing cells must parse as unknown rather than abort the page.
  "| Short Row | — | \\~2x usage |",
  // A model cell that is only a dash is not a model.
  "| — | — | \\~9x usage | — | — | — | — | — | — | — | — | — |",
].join("\n");

test("parseCompareTable: em-dash rows keep every fact null", () => {
  const docs = parseCompareTable(PAGE);
  const particle = docs["particle-1"];
  assert.ok(particle, "Particle-1 row missing");
  assert.equal(particle.contextWindow, null);
  assert.equal(particle.maxOutput, null);
  assert.equal(particle.inputs, null);
  assert.equal(particle.tools, null);
  assert.equal(particle.reasoning, null);
  assert.equal(particle.structured, null);
  assert.equal(particle.maker, null);
  assert.equal(vision(particle), null, "unknown modalities must not read as text-only");
});

test("parseCompareTable: escaped tildes, free-unlimited prose, token commas", () => {
  const docs = parseCompareTable(PAGE);
  // "\\~0.3x usage" -> 0.3, and NOT free-unlimited.
  assert.equal(docs["gpt-oss-20b"].multiplier, 0.3);
  assert.equal(docs["gpt-oss-20b"].freeUnlimited, false);
  // "🔥 Free Unlimited: limited time" -> multiplier 0 + the flag.
  assert.equal(docs["deepseek-v4-1-flash"].multiplier, 0);
  assert.equal(docs["deepseek-v4-1-flash"].freeUnlimited, true);
  // "1,048,576 tokens" groups thousands.
  assert.equal(docs["deepseek-v4-1-flash"].contextWindow, 1_048_576);
  assert.equal(docs["deepseek-v4-1-flash"].maxOutput, 943_718);
  assert.equal(docs["gpt-oss-20b"].maxOutput, 117_964);
  // Modalities are lower-cased and split on commas.
  assert.deepEqual(docs["mimo-v2-6-flash-xiaomi"].inputs, ["text", "image", "audio", "video"]);
  assert.equal(docs["mimo-v2-6-flash-xiaomi"].tools, true);
  assert.equal(docs["mimo-v2-6-flash-xiaomi"].reasoning, false);
  assert.equal(vision(docs["mimo-v2-6-flash-xiaomi"]), true);
  assert.equal(vision(docs["gpt-oss-20b"]), false);
});

test("parseCompareTable: a reasoning ladder means reasoning-capable", () => {
  const docs = parseCompareTable(PAGE);
  assert.equal(docs["reason-ladder"].reasoning, true, "`Low, medium, high` is support, not an unknown");
});

test("parseCompareTable: dash-only model rows and separator rows are skipped", () => {
  const docs = parseCompareTable(PAGE);
  assert.equal(Object.keys(docs).every((slug) => normalizeModelId(slug) === slug), true);
  assert.equal(docs[""], undefined, "a dash-only Model cell must not become a doc");
  assert.equal(Object.values(docs).every((d) => d.name.trim() !== "—" && d.name.trim() !== ""), true);
  assert.deepEqual(Object.keys(docs).sort(), [
    "amazon-ergo",
    "deepseek-v4-1-flash",
    "glm-5-3-flash",
    "gpt-oss-20b",
    "ling-3-0-flash",
    "mimo-v2-6-flash-xiaomi",
    "particle-1",
    "qwen-4-35b-a3b",
    "reason-ladder",
    "short-row",
  ]);
});

test("parseCompareTable: short rows keep parsing, a page with no rows throws", () => {
  const docs = parseCompareTable(PAGE);
  const short = docs["short-row"];
  assert.ok(short, "a row with fewer than 12 cells must still parse");
  assert.equal(short.multiplier, 2);
  assert.equal(short.contextWindow, null);
  assert.equal(short.maker, null);
  // Zero rows means the page changed shape; the caller keeps its old snapshot.
  assert.throws(() => parseCompareTable("# no table here"), /no parsable rows/);
  assert.throws(() => parseCompareTable(""), /no parsable rows/);
  assert.throws(() => parseCompareTable("| Model | Maker |\n| --- | --- |\n"), /no parsable rows/);
});

test("normalizeModelId: dots, underscores, spaces, and case collapse to dashes", () => {
  assert.equal(normalizeModelId("DeepSeek V4.1 Flash"), "deepseek-v4-1-flash");
  assert.equal(normalizeModelId("mimo_v2.6-flash"), "mimo-v2-6-flash");
  assert.equal(normalizeModelId("  GPT-OSS 20B  "), "gpt-oss-20b");
  assert.equal(normalizeModelId("---"), "");
});

test("lookup: exact slug, dotted/dashed normalisation, and display names", () => {
  const docs = new ModelDocs(parseCompareTable(PAGE));
  assert.equal(docs.lookup("deepseek-v4-1-flash").name, "DeepSeek V4.1 Flash");
  // The API id keeps the dot; the doc slug uses a dash.
  assert.equal(docs.lookup("deepseek-v4.1-flash").name, "DeepSeek V4.1 Flash");
  assert.equal(docs.lookup("DeepSeek_V4.1|Flash").name, "DeepSeek V4.1 Flash");
  // Display-name pass: an id that shares nothing with the slug still resolves
  // through the label the catalog carries.
  assert.equal(docs.lookup("glm-fast-api", "GLM 5.3 Flash").name, "GLM 5.3 Flash");
});

test("lookup: pinned aliases bridge ids the join cannot derive", () => {
  const docs = new ModelDocs(parseCompareTable(PAGE));
  // API id keeps -1.0; the page calls the model "Amazon Ergo".
  assert.equal(docs.lookup("amazon-ergo-1.0").name, "Amazon Ergo");
  // API id drops the "(Xiaomi)" maker suffix the doc label carries.
  assert.equal(docs.lookup("mimo-v2.6-flash").name, "MiMo V2.6 Flash (Xiaomi)");
  // Aliased ids still resolve through their own name when the catalog sends it.
  assert.equal(docs.lookup("amazon-ergo-1.0", "Amazon Ergo").slug, "amazon-ergo");
});

test("lookup: alphanumeric fallback, unknown ids, hostile inputs", () => {
  const docs = new ModelDocs(parseCompareTable(PAGE));
  // Dash placement differs: qwen4-35b-a3b vs "Qwen 4 35B A3B".
  assert.equal(docs.lookup("qwen4-35b-a3b").name, "✨ Qwen 4 35B A3B");
  // Suffix ids that share an alphanumeric prefix must NOT adopt a doc.
  assert.equal(docs.lookup("deepseek-v4.1-flash-1017"), null);
  assert.equal(docs.lookup("ling-3.1-flash"), null);
  assert.equal(docs.lookup("glm-4.7-flash-heretic"), null);
  // Unknown and non-string ids resolve to null, never throw.
  assert.equal(docs.lookup("not-a-model"), null);
  assert.equal(docs.lookup(""), null);
  assert.equal(docs.lookup(undefined), null);
  assert.equal(docs.lookup(null), null);
  assert.equal(docs.lookup(42), null);
});

test("ModelDocs: TTL prevents refetch; refresh(true) bypasses it", async () => {
  let clock = 1_000_000;
  let calls = 0;
  const docs = new ModelDocs({}, {
    url: "https://docs.example/compare.md",
    ttlMs: 60_000,
    now: () => clock,
    fetchImpl: async () => {
      calls++;
      return { ok: true, text: async () => PAGE };
    },
  });
  assert.equal(await docs.refresh(), true);
  assert.equal(calls, 1);
  assert.equal(await docs.refresh(), false, "inside the TTL, no fetch");
  assert.equal(calls, 1);
  clock += 60_000;
  assert.equal(await docs.refresh(), true, "at the TTL boundary, refetch");
  assert.equal(calls, 2);
  assert.equal(await docs.refresh(true), true, "force ignores the TTL");
  assert.equal(calls, 3);
  assert.equal(docs.size, 10);
});

test("ModelDocs: a failing fetch keeps the previous snapshot and records the error", async () => {
  const initial = { ping: doc({ slug: "ping", name: "Ping", contextWindow: 1234 }) };
  const docs = new ModelDocs(initial, {
    url: "https://docs.example/compare.md",
    fetchImpl: async () => {
      throw new Error("network down");
    },
  });
  assert.equal(await docs.refresh(true), false);
  assert.equal(docs.size, 1);
  assert.equal(docs.lookup("ping").contextWindow, 1234);
  assert.ok(docs.error instanceof Error);
  assert.equal(docs.error.message, "network down");
  assert.equal(docs.fetchedAt, 0, "a failed fetch never stamps freshness");
  // A non-ok status is the same failure path.
  const bad = new ModelDocs(initial, {
    url: "https://docs.example/compare.md",
    fetchImpl: async () => ({ ok: false, status: 503, text: async () => "unavailable" }),
  });
  assert.equal(await bad.refresh(true), false);
  assert.match(String(bad.error), /503/);
  assert.equal(bad.size, 1);
});

test("ModelDocs: a page with no rows keeps the old snapshot", async () => {
  const initial = { ping: doc({ slug: "ping", name: "Ping", maxOutput: 99 }) };
  const docs = new ModelDocs(initial, {
    url: "https://docs.example/compare.md",
    fetchImpl: async () => ({ ok: true, text: async () => "# Compare models\n\nNo table today." }),
  });
  assert.equal(await docs.refresh(true), false);
  assert.equal(docs.size, 1, "a shape change must not empty the catalogue");
  assert.equal(docs.lookup("ping").maxOutput, 99);
  assert.match(String(docs.error), /no parsable rows/);
});

test("ModelDocs: concurrent refreshes share one fetch", async () => {
  let calls = 0;
  let release;
  const gate = new Promise((r) => { release = r; });
  const docs = new ModelDocs({}, {
    url: "https://docs.example/compare.md",
    fetchImpl: async () => {
      calls++;
      await gate;
      return { ok: true, text: async () => PAGE };
    },
  });
  const first = docs.refresh(true);
  const second = docs.refresh(true);
  release();
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.equal(calls, 1, "two callers must not open two requests");
  assert.ok(docs.lookup("deepseek-v4.1-flash"));
});

test("ModelDocs: a successful fetch swaps the snapshot atomically", async () => {
  const docs = new ModelDocs({ old: doc({ slug: "old", name: "Old" }) }, {
    url: "https://docs.example/compare.md",
    fetchImpl: async () => ({ ok: true, text: async () => PAGE }),
  });
  assert.equal(await docs.refresh(true), true);
  assert.equal(docs.lookup("old"), null, "stale rows are gone, not merged");
  assert.equal(docs.lookup("deepseek-v4.1-flash").contextWindow, 1_048_576);
  assert.ok(docs.fetchedAt > 0);
  assert.equal(docs.error, null);
  assert.equal(docs.snapshot()["old"], undefined);
});

test("ModelDocs: no url means offline; start/stop are safe to repeat", async () => {
  let calls = 0;
  const docs = new ModelDocs({ ping: doc({ slug: "ping", name: "Ping" }) }, {
    fetchImpl: async () => {
      calls++;
      return { ok: true, text: async () => PAGE };
    },
  });
  assert.equal(await docs.refresh(true), false);
  assert.equal(calls, 0, "an empty url must never hit the network");
  docs.start(60_000);
  docs.stop();
  docs.stop();
  assert.equal(docs.size, 1);
});

test("shipped snapshot: covers the catalog and answers the alias ids", () => {
  const docs = new ModelDocs(MODEL_DOCS_SNAPSHOT);
  assert.ok(docs.size >= 20, `snapshot only has ${docs.size} models`);
  const ds = docs.lookup("deepseek-v4.1-flash", "DeepSeek V4.1 Flash");
  assert.ok(ds, "snapshot must carry deepseek-v4.1-flash");
  assert.equal(ds.contextWindow, 1_048_576);
  assert.deepEqual(ds.inputs, ["text", "image"]);
  assert.equal(vision(ds), true);
  // Both aliases resolve against the real snapshot keys.
  assert.equal(docs.lookup("amazon-ergo-1.0").name, "Amazon Ergo");
  assert.equal(docs.lookup("mimo-v2.6-flash").name, "MiMo V2.6 Flash (Xiaomi)");
  assert.equal(docs.lookup("qwen4-35b-a3b").slug, "qwen-4-35b-a3b");
  for (const [slug, entry] of Object.entries(MODEL_DOCS_SNAPSHOT)) {
    assert.equal(entry.slug, slug, `snapshot key ${slug} disagrees with its slug`);
    assert.ok(entry.name.length > 0);
  }
});

test("providerModels: doc facts win over the legacy fallback", () => {
  const catalog = catalogOf([
    catalogModel({
      id: "deepseek-v4.1-flash",
      display_name: "DeepSeek V4.1 Flash",
      free: true,
      multiplier: 0,
      contextWindow: 1_048_576,
      maxOutput: 943_718,
      inputs: ["text", "image"],
      vision: true,
      tools: true,
      reasoning: true,
      structured: true,
    }),
    catalogModel({
      id: "particle",
      display_name: "Particle-1",
      free: true,
      multiplier: 0,
    }),
  ]);
  const models = providerModels(catalog, defaultSettings());
  const byId = Object.fromEntries(models.map((m) => [m.id, m]));
  assert.equal(byId["deepseek-v4.1-flash"].contextWindow, 1_048_576);
  assert.equal(byId["deepseek-v4.1-flash"].maxTokens, 943_718);
  assert.deepEqual(byId["deepseek-v4.1-flash"].inputs, ["text", "image"]);
  assert.equal(byId["deepseek-v4.1-flash"].vision, true);
  assert.equal(byId["deepseek-v4.1-flash"].tools, true);
  assert.equal(byId["deepseek-v4.1-flash"].reasoning, true);
  assert.equal(byId["deepseek-v4.1-flash"].structured, true);
  // Unknown facts: legacy numbers, permissive capabilities, text-only input.
  assert.equal(byId["particle"].contextWindow, 200_000);
  assert.equal(byId["particle"].maxTokens, 32_768);
  assert.deepEqual(byId["particle"].inputs, ["text"]);
  assert.equal(byId["particle"].vision, false);
  assert.equal(byId["particle"].tools, true);
  assert.equal(byId["particle"].reasoning, true);
  assert.equal(byId["particle"].structured, true);
});

test("providerModels: non-null settings values override every model", () => {
  const settings = setSetting(defaultSettings(), "models.contextWindow", "8192");
  setSetting(settings, "models.maxTokens", "128");
  const catalog = catalogOf([
    catalogModel({
      id: "glm-5.3-flash",
      display_name: "GLM 5.3 Flash",
      free: true,
      multiplier: 0,
      contextWindow: 1_048_576,
      maxOutput: 131_072,
      inputs: ["text", "image", "video"],
      vision: true,
      tools: true,
      reasoning: true,
      structured: true,
    }),
  ]);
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

test("providerModels: seeds resolve facts from the snapshot when no catalog loaded", () => {
  const models = providerModels(null, defaultSettings());
  const byId = Object.fromEntries(models.map((m) => [m.id, m]));
  assert.equal(byId["deepseek-v4.1-flash"].contextWindow, 1_048_576);
  assert.equal(byId["deepseek-v4.1-flash"].maxTokens, 943_718);
  assert.deepEqual(byId["deepseek-v4.1-flash"].inputs, ["text", "image"]);
  assert.equal(byId["deepseek-v4.1-flash"].vision, true);
  assert.equal(byId["deepseek-v4.1-flash"].tools, true);
  assert.equal(byId["deepseek-v4.1-flash"].reasoning, true);
  assert.equal(byId["deepseek-v4.1-flash"].structured, true);
  assert.equal(byId["glm-5.3-flash"].maxTokens, 131_072);
  // deepseek-v4-flash is not in the snapshot -> legacy fallback throughout.
  assert.equal(byId["deepseek-v4-flash"].contextWindow, 200_000);
  assert.equal(byId["deepseek-v4-flash"].maxTokens, 32_768);
  assert.deepEqual(byId["deepseek-v4-flash"].inputs, ["text"]);
  assert.equal(byId["deepseek-v4-flash"].vision, false);
  assert.equal(byId["deepseek-v4-flash"].tools, true);
});

test("providerModels: settings override beats even the snapshot on seeds", () => {
  const settings = setSetting(defaultSettings(), "models.contextWindow", "4096");
  assert.equal(providerModels(null, settings)[0].contextWindow, 4096);
});

test("visibleCatalogModels: hidden, freeOnly, and showPremium still filter", () => {
  const models = [
    catalogModel({ id: "free-a", free: true, multiplier: 0 }),
    catalogModel({ id: "charged-b", free: false, multiplier: 0.8 }),
    catalogModel({ id: "premium-c", free: false, multiplier: 1.6 }),
    catalogModel({ id: "gone-d", free: true, multiplier: 0, unavailable: true }),
  ];
  const catalog = catalogOf(models);
  const ids = (settings) => visibleCatalogModels(catalog, settings).map((m) => m.id);
  assert.deepEqual(ids(defaultSettings()), ["free-a", "charged-b"]);
  assert.deepEqual(ids(setSetting(defaultSettings(), "models.freeOnly", "true")), ["free-a"]);
  assert.deepEqual(ids(setSetting(defaultSettings(), "models.showPremium", "true")), ["free-a", "charged-b", "premium-c"]);
  const hidden = setSetting(defaultSettings(), "models.hidden", "charged-b,gone-d");
  assert.deepEqual(ids(hidden), ["free-a"]);
  // A catalog that filters to nothing stays empty: seeds must not resurrect it.
  const hideAll = setSetting(defaultSettings(), "models.hidden", "free-a,charged-b,premium-c");
  assert.deepEqual(providerModels(catalog, hideAll), []);
});
