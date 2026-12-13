/**
 * The properties Google requires of a JSON-LD item for its rich result
 * (API.md §5.72), for the types the daily site audit checks: Article,
 * Product, BreadcrumbList, Organization, FAQPage and Event. Read on
 * 2026-12-13 from Google Search Central's structured-data pages
 * (developers.google.com/search/docs/appearance/structured-data/<type>):
 *
 * - **Article** (and NewsArticle, BlogPosting): no required property; all
 *   are recommended.
 * - **Product** (product snippets): `name`, and one of `review`,
 *   `aggregateRating` or `offers`; an Offer its `price` (or
 *   `priceSpecification.price`), an AggregateOffer its `lowPrice`.
 * - **BreadcrumbList**: `itemListElement`, at least two ListItems, each
 *   with `position`, a `name` (or an `item` with one) and an `item`, which
 *   the last may leave out.
 * - **Organization**: no required property; all are recommended.
 * - **FAQPage**: Google stopped showing FAQ rich results on 2026-05-07 and
 *   removed their documentation on 2026-06-15, so none is required and the
 *   markup earns none.
 * - **Event**: `name`, `startDate` and `location`, a Place with its
 *   `address`.
 *
 * Checked on read against each page's JSON-LD shape (`page.ts`), so a
 * change here applies to pages already fetched.
 */

import type { JsonLdShape, JsonLdValue } from "./page.ts";

/** When Google's pages were read. */
export const RICH_RESULTS_READ = "2026-12-13";

/** A type's rule: what Google requires of it, and what it says of the rich result. */
export interface RichResultRule {
	/** The rich result, as Google names it. */
	name: string;
	/** The `@type`s it covers. */
	types: readonly string[];
	/** Each required property, a path of keys; a list is one of them. */
	required: ReadonlyArray<string | readonly string[]>;
	/** Where Google says the rich result is no longer shown: when, and so nothing is required. */
	retired?: string;
	/** Google's page. */
	source: string;
}

const DOCS = "https://developers.google.com/search/docs/appearance/structured-data/";

export const RICH_RESULT_RULES: readonly RichResultRule[] = [
	{
		name: "Article",
		types: ["Article", "NewsArticle", "BlogPosting"],
		required: [],
		source: `${DOCS}article`,
	},
	{
		name: "Product snippet",
		types: ["Product"],
		required: ["name", ["review", "aggregateRating", "offers"]],
		source: `${DOCS}product-snippet`,
	},
	{
		name: "Breadcrumb",
		types: ["BreadcrumbList"],
		required: ["itemListElement"],
		source: `${DOCS}breadcrumb`,
	},
	{
		name: "Organization",
		types: ["Organization"],
		required: [],
		source: `${DOCS}organization`,
	},
	{
		name: "FAQ",
		types: ["FAQPage"],
		required: [],
		retired:
			"Google stopped showing FAQ rich results on 2026-05-07 and removed their documentation on 2026-06-15",
		source: `${DOCS}faqpage`,
	},
	{
		name: "Event",
		types: ["Event"],
		required: ["name", "startDate", "location", "location.address"],
		source: `${DOCS}event`,
	},
];

/** A `@type` as schema.org names it: `https://schema.org/Product` and `schema:Product` are `Product`. */
const typeName = (type: string) => type.replace(/^(?:https?:\/\/schema\.org\/|schema:)/u, "");

/** An item's `@type`s. */
export function typesOf(item: JsonLdShape): string[] {
	const type = item["@type"];
	if (typeof type === "string") return [typeName(type)];
	if (Array.isArray(type)) {
		const names: string[] = [];
		for (const one of type as unknown[]) if (typeof one === "string") names.push(typeName(one));
		return names;
	}
	return [];
}

/** Whether a path of keys holds a value: in any member, where a step is a list. */
function holds(value: JsonLdValue | undefined, path: readonly string[]): boolean {
	if (value === undefined) return false;
	if (Array.isArray(value)) return value.some((one) => holds(one as JsonLdValue, path));
	if (path.length === 0) return true;
	if (value === true || typeof value === "string") return false;
	const [key, ...rest] = path;
	return holds((value as JsonLdShape)[key as string], rest);
}

const members = (value: JsonLdValue | undefined): JsonLdValue[] =>
	value === undefined ? [] : Array.isArray(value) ? value : [value];

/** Where an item's offers lack a price, as Google requires of a product snippet's: the problem said. */
function offersMissing(item: JsonLdShape): string[] {
	const offers = members(item.offers).filter(
		(one): one is JsonLdShape => typeof one === "object" && !Array.isArray(one),
	);
	if (offers.length === 0) return [];
	const priced = offers.every((offer) =>
		typesOf(offer).includes("AggregateOffer")
			? holds(offer, ["lowPrice"])
			: holds(offer, ["price"]) || holds(offer, ["priceSpecification", "price"]),
	);
	return priced ? [] : ["offers.price"];
}

/** Where a breadcrumb's list falls short: fewer than two items, or an item without its position, name or page. */
function breadcrumbMissing(item: JsonLdShape): string[] {
	const list = members(item.itemListElement).filter(
		(one): one is JsonLdShape => typeof one === "object" && !Array.isArray(one),
	);
	if (list.length === 0) return [];
	const out = new Set<string>();
	if (list.length < 2) out.add("itemListElement (at least two)");
	list.forEach((one, i) => {
		if (!holds(one, ["position"])) out.add("itemListElement.position");
		if (!holds(one, ["name"]) && !holds(one, ["item", "name"])) out.add("itemListElement.name");
		// The last item may leave its page out: the page it is on is taken.
		if (i < list.length - 1 && !holds(one, ["item"])) out.add("itemListElement.item");
	});
	return [...out];
}

/** What one item lacks of its rich result's required properties, by rule; nothing where it lacks none. */
export function richResultGaps(
	item: JsonLdShape,
): Array<{ rule: RichResultRule; type: string; missing: string[] }> {
	const out: Array<{ rule: RichResultRule; type: string; missing: string[] }> = [];
	for (const type of typesOf(item)) {
		const rule = RICH_RESULT_RULES.find((one) => one.types.includes(type));
		if (!rule || rule.retired) continue;
		const missing: string[] = [];
		for (const required of rule.required) {
			if (typeof required === "string") {
				if (!holds(item, required.split("."))) missing.push(required);
			} else if (!required.some((one) => holds(item, one.split(".")))) {
				missing.push(`one of ${required.join(", ")}`);
			}
		}
		if (rule.types.includes("Product")) missing.push(...offersMissing(item));
		if (rule.types.includes("BreadcrumbList")) missing.push(...breadcrumbMissing(item));
		if (missing.length > 0) out.push({ rule, type, missing });
	}
	return out;
}

/** The retired rich results an item is marked up for. */
export function retiredOf(item: JsonLdShape): RichResultRule[] {
	return typesOf(item)
		.map((type) => RICH_RESULT_RULES.find((one) => one.types.includes(type)))
		.filter((rule): rule is RichResultRule => rule?.retired !== undefined);
}
