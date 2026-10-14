/**
 * The products a deployment parks (API.md §3.12): which of the API's paths,
 * and which questions, each of them answers, and how one is refused while
 * parked — as a product the deployment has not bound is, `not_configured`,
 * saying how to offer it.
 */

import { offers, type Product } from "@plovent/schema";
import { notConfigured } from "./errors.ts";
import type { Scope } from "./scopes.ts";

/**
 * Each parked product's paths, by their first segment under `/v0`. A path
 * whose segment is not here is the loop's, always offered.
 */
export const PATH_PRODUCTS: Readonly<Record<string, Product>> = {
	logs: "logs",
	metrics: "metrics",
	traces: "tracing",
	subscriptions: "subscriptions",
	notebooks: "notebooks",
	endpoints: "endpoints",
	endpoint_usage: "endpoints",
	prompts: "prompts",
	surveys: "surveys",
	early_access_features: "early_access_features",
	batch_exports: "batch_exports",
	batch_export_runs: "batch_exports",
	batch_export_backfills: "batch_exports",
	// Kept in the batch exports object: the credentials exports write with.
	integrations: "batch_exports",
	external_data_sources: "warehouse",
	external_data_schemas: "warehouse",
	// Stripe's webhooks, which keep a source's tables fresh (§5.27).
	webhooks: "warehouse",
	warehouse_saved_queries: "data_modeling",
	data_modeling_jobs: "data_modeling",
	data_modeling_nodes: "data_modeling",
	evaluations: "evaluations",
	evaluation_runs: "evaluations",
	evaluation_directories: "evaluations",
	evaluation_config: "evaluations",
	evaluation_templates: "evaluations",
	llm_models: "evaluations",
	llm_provider_keys: "evaluations",
	llm_provider_key_validations: "evaluations",
	score_definitions: "evaluations",
};

/** The product an operation's path is, by its first segment under `/v0`; none for the loop's. */
export function pathProduct(path: string): Product | undefined {
	const segment = path.split("/")[2];
	return segment === undefined ? undefined : PATH_PRODUCTS[segment];
}

/** The questions a parked product answers, by kind. Every other kind is the loop's. */
export const KIND_PRODUCTS: Readonly<Record<string, Product>> = {
	logs: "logs",
	logs_count: "logs",
	logs_sparkline: "logs",
	logs_count_ranges: "logs",
	metrics: "metrics",
	metric_samples: "metrics",
	traces: "tracing",
	spans: "tracing",
	trace: "tracing",
	spans_count: "tracing",
	spans_sparkline: "tracing",
	spans_duration_histogram: "tracing",
	ai_traces: "ai_observability",
	ai_trace: "ai_observability",
	ai_sessions: "ai_observability",
	ai_users: "ai_observability",
	ai_evaluation_runs: "evaluations",
	ai_evaluation_summary: "evaluations",
};

/** The product a question's kind is; none for the loop's. */
export function kindProduct(kind: string): Product | undefined {
	return Object.hasOwn(KIND_PRODUCTS, kind) ? KIND_PRODUCTS[kind] : undefined;
}

/** What a parked product is refused with: `not_configured`, as a product the deployment has not bound. */
export function parked(product: Product) {
	return notConfigured(
		`\`${product}\` is parked on this deployment: add \`${product}\` to its PRODUCTS to offer it (API.md §3.12)`,
	);
}

/** Throws where the deployment parks the product: nothing where it offers it, or names none. */
export function refuseParked(
	products: ReadonlySet<Product> | undefined,
	product: Product | undefined,
): void {
	if (product !== undefined && !offers(products, product)) throw parked(product);
}

/**
 * The scopes only a parked product's own routes ask for, each with its
 * product (`products.node.test.ts` holds each to the routes): while the
 * deployment parks it, the scope opens nothing, so OAuth offers it no more
 * (API.md §9). The resource's metadata and its challenge leave it out, and
 * the consent page with them. `survey:write` and `early_access_feature:write`
 * are also what deciding the product's own change requests needs. Reads a
 * product's questions take through `/v0/query`, which chooses them by kind
 * (logs', metrics', traces' and AI's), stay offered.
 */
export const PARKED_SCOPES: Readonly<Partial<Record<Scope, Product>>> = {
	"survey:read": "surveys",
	"survey:write": "surveys",
	"early_access_feature:read": "early_access_features",
	"early_access_feature:write": "early_access_features",
	"logs:write": "logs",
	"subscription:read": "subscriptions",
	"subscription:write": "subscriptions",
	"notebook:read": "notebooks",
	"notebook:write": "notebooks",
	"endpoint:read": "endpoints",
	"endpoint:write": "endpoints",
	"llm_prompt:read": "prompts",
	"llm_prompt:write": "prompts",
	"evaluation:read": "evaluations",
	"evaluation:write": "evaluations",
	"llm_provider_key:read": "evaluations",
	"llm_provider_key:write": "evaluations",
	"llm_analytics:write": "evaluations",
	"batch_export:read": "batch_exports",
	"batch_export:write": "batch_exports",
	"integration:read": "batch_exports",
	"integration:write": "batch_exports",
	"external_data_source:read": "warehouse",
	"external_data_source:write": "warehouse",
	"warehouse_view:read": "data_modeling",
	"warehouse_view:write": "data_modeling",
};

/** The scopes offered of these, less those of a product the deployment parks: every one where it names none. */
export function offeredScopes<S extends string>(
	scopes: readonly S[],
	products: ReadonlySet<Product> | undefined,
): S[] {
	return scopes.filter((scope) => {
		if (!Object.hasOwn(PARKED_SCOPES, scope)) return true;
		return offers(products, PARKED_SCOPES[scope as Scope] as Product);
	});
}
