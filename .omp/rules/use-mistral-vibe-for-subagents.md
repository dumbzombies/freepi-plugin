---
name: use-mistral-vibe-for-subagents
description: "Point subagents at the mistral-vibe provider id, never freepi or a hand-rolled workaround"
condition: ["(?i)agentModelOverrides", "(?i)(task|scout|sonic|reviewer)\\W{0,4}(model|role)\\W{0,4}[:=]\\W{0,4}[\"']?freepi/"]
scope: ["text", "tool", "tool:write(*)", "tool:edit(*)"]
---

When subagents need a model, use the provider that is already registered in omp as `mistral-vibe` — e.g. `mistral-vibe/zai-glm-5-3` or any id `omp models` reports under `mistral-vibe`. Never route subagents through `freepi/…` (its concurrency is hard-capped and it bills credits), and never invent a workaround (`cfg://` rewrites, inline model lists, reading `~/.mistral-vibe/keys.json`, curl probes) when the provider is already available to omp.

If a spawn fails with *No model selected*, first confirm which providers `omp models` lists and point the agent at a `mistral-vibe/…` id. One config line, then re-spawn. Straightforward, no archaeology.