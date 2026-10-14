/**
 * A per-call charge, for models that have one.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f:
 * nodejs/src/ingestion/pipelines/ai/costs/request-costs.ts.
 */

import { finiteNumberOrUndefined, type Properties } from "./cost-utils.ts";
import { multiply } from "./decimal.ts";
import type { ResolvedModelCost } from "./providers/types.ts";

export const calculateRequestCost = (properties: Properties, cost: ResolvedModelCost): string => {
	// If the model doesn't have a request cost component, return 0
	if (cost.cost.request === undefined) {
		return "0";
	}

	// An unusable count is treated like an absent one — the model bills per
	// request, so still charge for the single request we know happened.
	const requestCount = finiteNumberOrUndefined(properties.$ai_request_count) ?? 1;

	return multiply(cost.cost.request, requestCount);
};
