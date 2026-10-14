/**
 * The shape of the cost table.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f:
 * nodejs/src/ingestion/pipelines/ai/costs/providers/types.ts.
 */

/** Dollars per token, per unit, for one model on one provider. */
export interface ModelCost {
	prompt_token: number;
	completion_token: number;
	cache_read_token?: number;
	cache_write_token?: number;
	cache_write_1h_token?: number;
	request?: number;
	web_search?: number;
	image?: number;
	image_output?: number;
	audio?: number;
	audio_output?: number;
	input_audio_cache?: number;
	internal_reasoning?: number;
}

/** One model's prices, by provider. `default` is what an unknown provider pays. */
export type ModelCostByProvider = {
	default: ModelCost;
} & Record<string, ModelCost | undefined>;

export interface ModelCostRow {
	model: string;
	cost: ModelCostByProvider;
}

/** One model on one provider, chosen for an event. */
export interface ResolvedModelCost {
	model: string;
	provider: string;
	cost: ModelCost;
}
