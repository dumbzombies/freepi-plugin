// Prints the opencode provider block for freepi, with models from the live
// free-pi catalog filtered exactly like the omp provider list. opencode reads
// provider settings only from config, so this is the wiring step:
//
//   node scripts/opencode-provider.mjs         # inspect
//   node scripts/opencode-provider.mjs --json  # machine-readable
//
// Paste the object under `provider.freepi` in ~/.config/opencode/opencode.jsonc.
// Canonical copy for opencode lives in ~/projects/freepi-opencode-plugin
// (opencode.jsonc.example there is kept in sync by its test suite).

import { loadSettings } from "../src/settings.ts";
import { providerModels } from "../src/models.ts";
import { Upstream } from "../src/upstream.ts";

const settings = await loadSettings();
const upstream = new Upstream(settings.baseUrl);
// Fetch the published docs first so a regenerated block carries the live
// context/output numbers and modalities instead of the offline snapshot.
await upstream.refreshDocs();
const catalog = await upstream.refreshCatalog();
const models = providerModels(catalog, settings);

const block = {
  name: "Free Pi",
  npm: "@ai-sdk/openai-compatible",
  options: { baseURL: `http://127.0.0.1:${settings.port}/v1`, apiKey: "freepi" },
  models: Object.fromEntries(models.map((m) => [m.id, {
    name: m.name,
    reasoning: m.reasoning,
    // opencode only distinguishes text from image attachment here.
    attachment: m.inputs.includes("image"),
    tool_call: m.tools,
    limit: { context: m.contextWindow, output: m.maxTokens },
    cost: { input: 0, output: 0 },
  }])),
};

process.stdout.write(JSON.stringify(block, null, 2) + "\n");
