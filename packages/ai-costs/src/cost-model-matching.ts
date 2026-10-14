/**
 * Which model's price an event pays: PostHog's hand-kept prices first, then
 * OpenRouter's, each tried exact, then by longest contained name, then by
 * containment the other way.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f:
 * nodejs/src/ingestion/pipelines/ai/costs/cost-model-matching.ts.
 */

import type { Properties } from "./cost-utils.ts";
import { resolveModelCostForProvider, resolveProviderAliases } from "./provider-matching.ts";
import { manualCostsByModel, openRouterCostsByModel } from "./providers/index.ts";
import type { ModelCostRow, ResolvedModelCost } from "./providers/types.ts";

// Work around for new gemini models that require special cost calculations
const SPECIAL_COST_MODELS = ["gemini-2.5-pro-preview"];

/**
 * PostHog writes this as a TypeScript `enum`. A const object instead, with the
 * same name and the same members, so every call site reads identically and the
 * values on the wire are unchanged — an `enum` is the one piece of TypeScript
 * that is not erasable, and `bench`, `trace` and the scripts all run their
 * TypeScript through Node's type stripping.
 */
export const CostModelSource = {
	OpenRouter: "openrouter",
	Manual: "manual",
	Custom: "custom",
	Passthrough: "passthrough",
} as const;

export type CostModelSource = (typeof CostModelSource)[keyof typeof CostModelSource];

export interface CostModelResult {
	cost: ResolvedModelCost;
	source: CostModelSource;
}

const findManualCost = (model: string): ModelCostRow | undefined => {
	const lowerCaseModel: string = model.toLowerCase();

	const exactMatch: ModelCostRow | undefined = manualCostsByModel[lowerCaseModel];

	if (exactMatch) {
		return exactMatch;
	}

	if (lowerCaseModel.includes("/")) {
		const withoutProvider: string = lowerCaseModel.split("/").pop() ?? lowerCaseModel;

		return manualCostsByModel[withoutProvider];
	}

	return undefined;
};

const resolveBedrockInferenceProfileProvider = (
	model: string,
	providerCosts: ModelCostRow["cost"],
	provider: string | undefined,
): string | undefined => {
	if (!provider || resolveProviderAliases(provider) !== "amazon-bedrock") {
		return provider;
	}

	const lowerCaseModel = model.toLowerCase();
	const inferenceProfileArn =
		/^arn:(?:aws|aws-cn|aws-us-gov):bedrock:([a-z0-9-]+):\d{12}:inference-profile\/[^/]+$/.exec(
			lowerCaseModel,
		);
	const arnProvider = inferenceProfileArn ? `amazon-bedrock-${inferenceProfileArn[1]}` : undefined;

	if (arnProvider && providerCosts[arnProvider]) {
		return arnProvider;
	}

	const modelId: string = lowerCaseModel.split("/").pop() ?? lowerCaseModel;
	// `split` always yields at least one part; this repo's TypeScript checks index access.
	const profilePrefix: string = modelId.split(".")[0] ?? modelId;
	const profileProviderPrefix = `amazon-bedrock-${profilePrefix}`;

	if (providerCosts[profileProviderPrefix]) {
		return profileProviderPrefix;
	}

	const regionalProviders = Object.keys(providerCosts).filter(
		(providerKey) =>
			providerKey.startsWith(`${profileProviderPrefix}-`) && providerCosts[providerKey],
	);

	return regionalProviders.length === 1 ? regionalProviders[0] : provider;
};

const getAiProvider = (properties: Properties): string | undefined => {
	const provider: unknown = properties.$ai_provider;

	return provider ? String(provider).toLowerCase() : undefined;
};

// $ai_service_tier is the explicit served-tier signal: its writers (the ai-gateway, SDK
// versions that adopted it) assert the tier the provider reported serving, on success and
// error events alike. $ai_model_parameters.service_tier never prices: released SDKs wrote
// the requested tier there, and a request can be refused.
const getServedServiceTier = (properties: Properties): unknown => properties.$ai_service_tier;

export const findCostFromModel = (
	model: string,
	properties: Properties,
): CostModelResult | undefined => {
	const provider = getAiProvider(properties);
	const serviceTier = getServedServiceTier(properties);

	const manualMatch: ModelCostRow | undefined = findManualCost(model);

	const resolvedManualMatch: ResolvedModelCost | undefined = manualMatch
		? resolveModelCostForProvider(
				manualMatch.cost,
				resolveBedrockInferenceProfileProvider(model, manualMatch.cost, provider),
				manualMatch.model,
				serviceTier,
			)
		: undefined;

	if (resolvedManualMatch) {
		return { cost: resolvedManualMatch, source: CostModelSource.Manual };
	}

	const openRouterMatch: ModelCostRow | undefined = searchModelInCosts(
		model,
		openRouterCostsByModel,
	);

	const resolvedOpenRouterMatch: ResolvedModelCost | undefined = openRouterMatch
		? resolveModelCostForProvider(
				openRouterMatch.cost,
				resolveBedrockInferenceProfileProvider(model, openRouterMatch.cost, provider),
				openRouterMatch.model,
				serviceTier,
			)
		: undefined;

	if (resolvedOpenRouterMatch) {
		return { cost: resolvedOpenRouterMatch, source: CostModelSource.OpenRouter };
	}

	// PostHog logs a warning here. An event that matched nothing says so by
	// carrying no `$ai_model_cost_used`, which is visible in the table.
	return undefined;
};

const normalizeModelForMatching = (model: string): string =>
	model
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");

const getModelMatchVariants = (model: string): string[] => {
	const lowerCaseModel = model.toLowerCase();
	const withoutProvider = lowerCaseModel.includes("/")
		? (lowerCaseModel.split("/").pop() ?? lowerCaseModel)
		: lowerCaseModel;

	const variants = new Set<string>([
		lowerCaseModel,
		normalizeModelForMatching(lowerCaseModel),
		withoutProvider,
		normalizeModelForMatching(withoutProvider),
	]);

	return Array.from(variants).filter((variant) => variant.length > 0);
};

/** A row with its match variants worked out once. */
interface IndexedRow {
	row: ModelCostRow;
	variants: string[];
}

/**
 * The variants of every row in a table, in `Object.values` order — which the
 * search depends on, since a tie on length keeps the first row seen.
 *
 * Steps 2 and 3 below scan the whole table, and the OpenRouter table has
 * thousands of rows; deriving four variants of each row's name on every event
 * means two regexes, a Set and several strings per row per event. Measured at
 * 371 µs per call for `gpt-4o-mini`, which is not an unusual model name but the
 * ordinary one an OpenAI SDK sends — the table is keyed `openai/gpt-4o-mini`,
 * so a bare name misses the exact match and takes the scan. That was the whole
 * cost of ingesting an AI event.
 *
 * Keyed by the table object. Both tables are module constants built once and
 * never mutated; a table that changed under this would serve a stale index.
 */
const rowIndexes = new WeakMap<Record<string, ModelCostRow>, IndexedRow[]>();

function indexed(costsDict: Record<string, ModelCostRow>): IndexedRow[] {
	let index = rowIndexes.get(costsDict);
	if (!index) {
		index = Object.values(costsDict).map((row) => ({
			row,
			variants: getModelMatchVariants(row.model),
		}));
		rowIndexes.set(costsDict, index);
	}
	return index;
}

/**
 * What the scan concluded for a model name, so the second event naming it does
 * no work. A project sends a handful of distinct model names, but `$ai_model`
 * is whatever the caller put there, so the cache is capped and cleared rather
 * than grown without limit.
 */
const MAX_MEMOIZED_MODELS = 4_096;
const searchMemos = new WeakMap<
	Record<string, ModelCostRow>,
	Map<string, ModelCostRow | undefined>
>();

const searchModelInCosts = (
	model: string,
	costsDict: Record<string, ModelCostRow>,
): ModelCostRow | undefined => {
	const lowerCaseModel: string = model.toLowerCase();

	// 1. Exact match keeps the model as-is (for example, `gpt-4` stays `gpt-4`)
	const exact: ModelCostRow | undefined = costsDict[lowerCaseModel];

	if (exact) {
		return exact;
	}

	let memo = searchMemos.get(costsDict);
	if (!memo) {
		memo = new Map();
		searchMemos.set(costsDict, memo);
	}
	if (memo.has(lowerCaseModel)) {
		return memo.get(lowerCaseModel);
	}

	const found = scanModelInCosts(model, costsDict);

	if (memo.size >= MAX_MEMOIZED_MODELS) memo.clear();
	memo.set(lowerCaseModel, found);

	return found;
};

/** Steps 2 and 3, exactly as PostHog orders them. */
const scanModelInCosts = (
	model: string,
	costsDict: Record<string, ModelCostRow>,
): ModelCostRow | undefined => {
	const rows = indexed(costsDict);

	// 2. Longest contained name handles extra suffixes (for example, `gpt-4.1-mini-2025` matches `gpt-4.1-mini`)
	let bestSubMatch: ModelCostRow | undefined;

	let longestMatchLength: number = 0;

	const modelVariants: string[] = getModelMatchVariants(model);

	for (const entry of rows) {
		for (const entryVariant of entry.variants) {
			for (const modelVariant of modelVariants) {
				if (modelVariant.includes(entryVariant)) {
					if (entryVariant.length > longestMatchLength) {
						longestMatchLength = entryVariant.length;

						bestSubMatch = entry.row;
					}

					break;
				}
			}
		}
	}

	if (bestSubMatch) {
		return bestSubMatch;
	}

	// 3. Model inside a known name covers shortened inputs (for example, `gpt-4` matches `gpt-4-turbo`)
	return rows.find((entry) =>
		entry.variants.some((entryVariant) =>
			modelVariants.some((modelVariant) => entryVariant.includes(modelVariant)),
		),
	)?.row;
};

export const requireSpecialCost = (aiModel: string): boolean => {
	const lowerAiModel = aiModel.toLowerCase();

	return SPECIAL_COST_MODELS.some((model) => lowerAiModel.includes(model.toLowerCase()));
};

export function getNewModelName(model: string, inputTokens: unknown): string {
	// Gemini 2.5 Pro Preview has a limit of 200k input tokens before the price changes, we store the other price in the :large suffix
	if (model.toLowerCase().includes("gemini-2.5-pro-preview")) {
		const tokenCountExceeded = inputTokens ? Number(inputTokens) > 200000 : false;

		return tokenCountExceeded ? "gemini-2.5-pro-preview:large" : "gemini-2.5-pro-preview";
	}

	return model;
}
