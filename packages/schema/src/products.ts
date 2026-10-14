/**
 * The products a deployment offers only when it says so: built and tested,
 * and parked by default since the refocus of 2026-10-08 on one workflow
 * (ROADMAP.md, "Refocus, 2026-10-08"; API.md §3.12).
 *
 * The loop is not named here, because it is always offered as far as its
 * bindings allow: capture, persons and groups, cohorts and actions, product
 * and web analytics, saved insights and dashboards, annotations, session
 * replay, error tracking, feature flags and experiments, insight alerts and
 * the destinations that deliver them, MCP and Skills.
 *
 * A deployment names the parked products it offers in `PRODUCTS`.
 */

/** Every parked product, by the name `PRODUCTS` takes. */
export const PRODUCTS = [
	"ai_observability",
	"batch_exports",
	"data_modeling",
	"early_access_features",
	"endpoints",
	"evaluations",
	"logs",
	"metrics",
	"notebooks",
	"prompts",
	"revenue_analytics",
	"subscriptions",
	"surveys",
	"tracing",
	"warehouse",
] as const;

export type Product = (typeof PRODUCTS)[number];

/** What `PRODUCTS` takes for every parked product at once. */
export const ALL_PRODUCTS = "all";

/** `PRODUCTS` naming something that is not a parked product. */
export class ProductsError extends Error {
	override name = "ProductsError";
}

const KNOWN: ReadonlySet<string> = new Set(PRODUCTS);

/**
 * The parked products a deployment offers: `PRODUCTS`, a comma-separated
 * list of their names, or `all`; none where it is unset or empty. Case and
 * spaces do not matter. A name that is no parked product is thrown, never
 * dropped: a misspelt product would otherwise stay parked without a word.
 */
export function productsOf(
	raw: string | readonly string[] | undefined | null,
): ReadonlySet<Product> {
	if (raw === undefined || raw === null) return new Set();
	const names = (typeof raw === "string" ? raw.split(",") : raw)
		.map((name) => String(name).trim().toLowerCase())
		.filter((name) => name !== "");
	if (names.includes(ALL_PRODUCTS)) return new Set(PRODUCTS);
	const unknown = names.filter((name) => !KNOWN.has(name));
	if (unknown.length > 0) {
		throw new ProductsError(
			`PRODUCTS names ${unknown.map((name) => `\`${name}\``).join(", ")}, which ${
				unknown.length === 1 ? "is no parked product" : "are no parked products"
			}: name any of ${PRODUCTS.join(", ")}, or \`${ALL_PRODUCTS}\`. The loop's products, such as flags, replay and error tracking, are always offered`,
		);
	}
	return new Set(names as Product[]);
}

/** Whether a product is offered: by every deployment that does not say which, else by those that name it. */
export function offers(products: ReadonlySet<Product> | undefined, product: Product): boolean {
	return products === undefined || products.has(product);
}

/** The parked products not offered, in `PRODUCTS`' order: what `GET /v0` lists as `parked`. */
export function parkedOf(products: ReadonlySet<Product> | undefined): Product[] {
	return products === undefined ? [] : PRODUCTS.filter((product) => !products.has(product));
}
