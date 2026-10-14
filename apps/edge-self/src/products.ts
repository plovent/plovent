/**
 * What this deployment offers (API.md §3.12): the parked products its
 * `PRODUCTS` names, beside the loop, which is always offered as far as its
 * bindings allow.
 *
 * A parked product's own bindings are taken out of the env the Worker wires
 * itself from, so nothing of it is reached even where they are bound: its
 * intake answers as if unbound, its queue is fed nothing, its Workflows are
 * never started, and the API, told which products are offered, refuses its
 * routes and questions.
 */

import { offers, type Product, productsOf } from "@plovent/schema";

/** Each parked product's own bindings, none of them read while it is parked. */
export const PRODUCT_BINDINGS: Readonly<Record<Product, readonly string[]>> = {
	ai_observability: [],
	// Its runs' Workflow, its object, and the table its persons model reads.
	batch_exports: ["BATCH_EXPORTS", "BATCH_EXPORT_RUNS", "PERSON_DISTINCT_IDS"],
	data_modeling: ["MODEL_RUNS"],
	early_access_features: [],
	endpoints: [],
	evaluations: ["EVALUATIONS_QUEUE", "EVALUATION_UNITS", "EVALUATION_BACKFILLS"],
	logs: ["LOGS", "LOGS_LIMITER", "LOGS_ALERT_CHECKS"],
	metrics: ["METRICS", "METRIC_ATTRIBUTES"],
	notebooks: [],
	prompts: [],
	revenue_analytics: ["REVENUE_EVENTS"],
	subscriptions: ["SUBSCRIPTION_DELIVERIES"],
	surveys: [],
	tracing: ["TRACES"],
	warehouse: ["WAREHOUSE_SYNCS"],
};

/** Bindings parked products share: kept while any of them is offered. */
export const SHARED_BINDINGS: Readonly<Record<string, readonly Product[]>> = {
	// The imports object keeps imports, the views, and revenue analytics' exchange rates.
	WAREHOUSE: ["warehouse", "data_modeling", "revenue_analytics"],
	// Logs' attributes counted, and spans' beside them.
	LOG_ATTRIBUTES: ["logs", "tracing"],
};

/** What `PRODUCTS` may be set to in `vars`: a comma-separated list, or an array. */
export interface ProductsVar {
	PRODUCTS?: string | readonly string[];
}

const read = new WeakMap<object, ReadonlySet<Product>>();

/**
 * The parked products the deployment offers, read once an isolate: workerd
 * hands every request the same `env`. A name that is no product is thrown on
 * the first request, before anything is wired, as a mistake in `PROJECTS` is.
 */
export function productsFor(env: ProductsVar): ReadonlySet<Product> {
	let products = read.get(env);
	if (!products) {
		products = productsOf(env.PRODUCTS);
		read.set(env, products);
	}
	return products;
}

/** The bindings a deployment's parked products leave out of its env. */
export function parkedBindings(products: ReadonlySet<Product>): Set<string> {
	const out = new Set<string>();
	for (const [product, bindings] of Object.entries(PRODUCT_BINDINGS) as [
		Product,
		readonly string[],
	][]) {
		if (!offers(products, product)) for (const binding of bindings) out.add(binding);
	}
	for (const [binding, users] of Object.entries(SHARED_BINDINGS)) {
		if (!users.some((product) => offers(products, product))) out.add(binding);
	}
	return out;
}

const wired = new WeakMap<object, object>();

/**
 * The env the Worker wires itself from: the deployment's, its parked
 * products' own bindings taken out. The same object for the same env, so
 * what is kept by env, its projects among them, is kept once.
 */
export function offeredEnv<E extends ProductsVar>(env: E): E {
	const kept = wired.get(env);
	if (kept) return kept as E;
	const out = parkedBindings(productsFor(env));
	const offered =
		out.size === 0
			? env
			: (Object.fromEntries(Object.entries(env).filter(([key]) => !out.has(key))) as E);
	wired.set(env, offered);
	// Asked again with what it gave, the same: nothing is filtered twice.
	wired.set(offered, offered);
	read.set(offered, productsFor(env));
	return offered;
}

/**
 * What a project's definitions tell the SDKs, less what parked products
 * publish: its surveys, which remote config, `/api/surveys` and posthog-js's
 * survey flags read, and its early access features (API.md §3.12).
 */
export function publishedDefinitions<
	D extends {
		surveys: Record<string, unknown>[];
		surveysOptIn: boolean;
		earlyAccessFeatures?: Record<string, unknown>[];
	},
>(definitions: D, products: ReadonlySet<Product>): D {
	const surveys = offers(products, "surveys");
	const early = offers(products, "early_access_features");
	if (surveys && early) return definitions;
	return {
		...definitions,
		...(surveys ? {} : { surveys: [], surveysOptIn: false }),
		...(early ? {} : { earlyAccessFeatures: [] }),
	};
}
