// Host-neutral model view. Both the pi/omp extension and the opencode plugin
// map free-pi's live catalog to their own provider shapes from this.

import type { Catalog, CatalogModel } from "./upstream.ts";
import { isModelVisible } from "./visibility.ts";
import type { Settings } from "./settings.ts";
import { ModelDocs, vision } from "./model-docs.ts";
import { MODEL_DOCS_SNAPSHOT } from "./model-docs.snapshot.ts";

export interface NeutralModel {
  id: string;
  name: string;
  free: boolean;
  multiplier: number | undefined;
  contextWindow: number;
  maxTokens: number;
  /** Lower-cased input modalities; ["text"] when the docs do not say. */
  inputs: string[];
  vision: boolean;
  tools: boolean;
  reasoning: boolean;
  structured: boolean;
}

/** Last-resort list when the public catalog cannot be fetched at load time. */
const FALLBACK_IDS: Array<[string, string]> = [
  ["deepseek-v4.1-flash", "DeepSeek V4.1 Flash"],
  ["deepseek-v4-flash", "DeepSeek V4 Flash"],
  ["glm-5.3-flash", "GLM 5.3 Flash"],
  ["particle", "Particle"],
];

export function visibleCatalogModels(catalog: Catalog | null, settings: Settings): CatalogModel[] {
  return (catalog?.models ?? []).filter((m) => isModelVisible(m, settings));
}

/** Offline docs index for the seed list. Built once; the join rules are the
 * same ones the live catalog uses, so a seed id that differs from the doc slug
 * (`deepseek-v4.1-flash` vs `deepseek-v4-1-flash`) still resolves. */
const SNAPSHOT_DOCS = new ModelDocs(MODEL_DOCS_SNAPSHOT);

/** Catalog order, filtered by settings; free models sorted first.
 * Limits: published per-model numbers win; `models.contextWindow` /
 * `models.maxTokens` act as global overrides when set (non-null); models the
 * compare page documents with "—" fall back to the legacy defaults. The same
 * precedence applies to the capability facts, with unknown -> permissive
 * defaults so a model the docs do not describe still advertises tools,
 * reasoning and structured output (the API accepts them). */
export function providerModels(catalog: Catalog | null, settings: Settings): NeutralModel[] {
  const available = visibleCatalogModels(catalog, settings);
  const LIMIT_FALLBACK_CONTEXT = 200_000;
  const LIMIT_FALLBACK_OUTPUT = 32_768;
  const map = (m: CatalogModel): NeutralModel => ({
    id: m.id,
    name: (m.display_name || m.name.split(" · ")[0]?.trim() || m.id) + (m.free ? " (free)" : ""),
    free: m.free === true,
    multiplier: m.multiplier,
    contextWindow: settings.models.contextWindow ?? m.contextWindow ?? LIMIT_FALLBACK_CONTEXT,
    maxTokens: settings.models.maxTokens ?? m.maxOutput ?? LIMIT_FALLBACK_OUTPUT,
    inputs: m.inputs ?? ["text"],
    vision: m.vision ?? false,
    tools: m.tools ?? true,
    reasoning: m.reasoning ?? true,
    structured: m.structured ?? true,
  });
  if (available.length > 0) return available.map(map);
  // A catalog that loaded but filtered down to nothing means the user asked for
  // exactly that (every model hidden, or freeOnly against a paid catalog).
  // Substituting the seed list here silently resurrected models the settings
  // excluded, which made `models.hidden` look broken.
  if (catalog && catalog.models.length > 0) return [];
  // No catalog at all: the seeds are the only information available. They are
  // still subject to `hidden`, for the same reason. Facts resolve the same way
  // as catalog models, against the shipped snapshot, so an offline start
  // advertises the same numbers and capabilities as a live one.
  return FALLBACK_IDS
    .filter(([id]) => !settings.models.hidden.includes(id))
    .map(([id, name]) => {
      const doc = SNAPSHOT_DOCS.lookup(id, name);
      return {
        id,
        name,
        free: true,
        multiplier: undefined,
        contextWindow: settings.models.contextWindow ?? doc?.contextWindow ?? LIMIT_FALLBACK_CONTEXT,
        maxTokens: settings.models.maxTokens ?? doc?.maxOutput ?? LIMIT_FALLBACK_OUTPUT,
        inputs: doc?.inputs ?? ["text"],
        vision: doc ? (vision(doc) ?? false) : false,
        tools: doc?.tools ?? true,
        reasoning: doc?.reasoning ?? true,
        structured: doc?.structured ?? true,
      };
    });
}
