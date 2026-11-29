// Host-neutral model view. Both the pi/omp extension and the opencode plugin
// map free-pi's live catalog to their own provider shapes from this.

import type { Catalog, CatalogModel } from "./upstream.ts";
import { isModelVisible } from "./visibility.ts";
import type { Settings } from "./settings.ts";
import { MODEL_LIMITS_SNAPSHOT } from "./model-limits.ts";

export interface NeutralModel {
  id: string;
  name: string;
  free: boolean;
  multiplier: number | undefined;
  contextWindow: number;
  maxTokens: number;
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

/** Catalog order, filtered by settings; free models sorted first.
 * Limits: published per-model numbers win; `models.contextWindow` /
 * `models.maxTokens` act as global overrides when set (non-null); models the
 * compare page documents with "—" fall back to the legacy defaults. */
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
  });
  if (available.length > 0) return available.map(map);
  // A catalog that loaded but filtered down to nothing means the user asked for
  // exactly that (every model hidden, or freeOnly against a paid catalog).
  // Substituting the seed list here silently resurrected models the settings
  // excluded, which made `models.hidden` look broken.
  if (catalog && catalog.models.length > 0) return [];
  // No catalog at all: the seeds are the only information available. They are
  // still subject to `hidden`, for the same reason. Limits resolve the same
  // way as catalog models, against the shipped snapshot.
  const context = (id: string) =>
    settings.models.contextWindow ?? MODEL_LIMITS_SNAPSHOT[id]?.contextWindow ?? LIMIT_FALLBACK_CONTEXT;
  const output = (id: string) =>
    settings.models.maxTokens ?? MODEL_LIMITS_SNAPSHOT[id]?.maxOutput ?? LIMIT_FALLBACK_OUTPUT;
  return FALLBACK_IDS
    .filter(([id]) => !settings.models.hidden.includes(id))
    .map(([id, name]) => ({
      id,
      name,
      free: true,
      multiplier: undefined,
      contextWindow: context(id),
      maxTokens: output(id),
    }));
}
