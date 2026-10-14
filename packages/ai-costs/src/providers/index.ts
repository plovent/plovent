/**
 * The cost table, indexed by model.
 *
 * `llm-costs.json` is PostHog's, copied byte for byte from
 * nodejs/src/ingestion/pipelines/ai/costs/providers/llm-costs.json at commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f, so that a later version of it can
 * be diffed against theirs. PostHog generates it from OpenRouter's pricing
 * API; the prices are OpenRouter's, dated in `canonical-providers.ts`.
 */

import openRouterCostsRaw from "./llm-costs.json" with { type: "json" };
import { manualCosts } from "./manual-providers.ts";
import type { ModelCostRow } from "./types.ts";

const openRouterCosts = openRouterCostsRaw as ModelCostRow[];

export const openRouterCostsByModel: Record<string, ModelCostRow> = {};

for (const cost of openRouterCosts) {
	openRouterCostsByModel[cost.model.toLowerCase()] = cost;
}

export const manualCostsByModel: Record<string, ModelCostRow | undefined> = {};

for (const cost of manualCosts) {
	manualCostsByModel[cost.model.toLowerCase()] = cost;
}
