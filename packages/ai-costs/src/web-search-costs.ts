/**
 * What the searches a call made cost, where the provider reported a count.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f:
 * nodejs/src/ingestion/pipelines/ai/costs/web-search-costs.ts.
 */

import { finiteNumberOrUndefined, type Properties } from "./cost-utils.ts";
import { multiply } from "./decimal.ts";
import type { ResolvedModelCost } from "./providers/types.ts";

export const calculateWebSearchCost = (properties: Properties, cost: ResolvedModelCost): string => {
	// If the model doesn't have a web search cost component, return 0
	if (cost.cost.web_search === undefined) {
		return "0";
	}

	// Only calculate if web search count is explicitly provided (no default)
	const webSearchCount = finiteNumberOrUndefined(properties.$ai_web_search_count);

	if (webSearchCount === undefined) {
		return "0";
	}

	return multiply(cost.cost.web_search, webSearchCount);
};
