/**
 * Autocapture's element chain, PostHog's way.
 *
 * Current SDKs send the clicked element and its ancestors as `$elements_chain`,
 * a string. PostHog calls the older form, a `$elements` array, deprecated — but
 * posthog-js still sends it until remote config arrives, react-native
 * autocapture always does, and posthog-android sends both. So, as PostHog's
 * server does, the chain is taken when present and otherwise built from the
 * array, and neither stays in the event's properties.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f: `getElementsChain` in
 * nodejs/src/ingestion/common/steps/event-processing/create-event.ts, and
 * `elementsToString` and `extractElements` in
 * nodejs/src/common/utils/elements-chain.ts.
 */

/** One element, as PostHog's `Element` type holds it. */
export interface Element {
	text?: string;
	tag_name?: string;
	href?: string;
	attr_class?: string[];
	attr_id?: string;
	nth_child?: number;
	nth_of_type?: number;
	attributes?: Record<string, unknown>;
}

/**
 * The event's element chain, or null when it has none. Removes both
 * `$elements_chain` and `$elements` from `properties`.
 */
export function takeElementsChain(properties: Record<string, unknown>): string | null {
	let chain = "";
	const sent = properties.$elements_chain;
	const elements = properties.$elements;
	if (sent) {
		chain = typeof sent === "string" ? sent : String(sent);
	} else if (Array.isArray(elements) && elements.length > 0) {
		chain = elementsToString(extractElements(elements.filter(isRecord)));
	}
	delete properties.$elements_chain;
	delete properties.$elements;
	return chain === "" ? null : chain;
}

/** A `$elements` array as elements. Text and href are capped as PostHog caps them. */
export function extractElements(elements: Array<Record<string, unknown>>): Element[] {
	return elements.map((el) => ({
		text: typeof el.$el_text === "string" ? el.$el_text.slice(0, 400) : undefined,
		tag_name: el.tag_name as string | undefined,
		href: typeof el.attr__href === "string" ? el.attr__href.slice(0, 2048) : undefined,
		attr_class: extractAttrClass(el),
		attr_id: el.attr__id as string | undefined,
		nth_child: el.nth_child as number | undefined,
		nth_of_type: el.nth_of_type as number | undefined,
		attributes: Object.fromEntries(Object.entries(el).filter(([key]) => key.startsWith("attr__"))),
	}));
}

/** Elements as the chain string PostHog stores and queries. */
export function elementsToString(elements: Element[]): string {
	return elements
		.map((element) => {
			let out = element.tag_name ?? "";
			// A sorted copy: PostHog sorts in place, which would reorder the event's own array.
			for (const single of [...(element.attr_class ?? [])].sort()) {
				out += `.${single.replaceAll('"', "")}`;
			}
			const attributes: Record<string, unknown> = {
				...(element.text ? { text: element.text } : {}),
				"nth-child": element.nth_child ?? 0,
				"nth-of-type": element.nth_of_type ?? 0,
				...(element.href ? { href: element.href } : {}),
				...(element.attr_id ? { attr_id: element.attr_id } : {}),
				...element.attributes,
			};
			out += ":";
			out += Object.entries(attributes)
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([key, value]) => `${escapeQuotes(key)}="${escapeQuotes(String(value))}"`)
				.join("");
			return out;
		})
		.join(";");
}

function extractAttrClass(el: Record<string, unknown>): string[] | undefined {
	const attrClass = el.attr__class;
	if (!attrClass) return undefined;
	if (Array.isArray(attrClass)) return attrClass.map(String);
	return String(attrClass).split(" ");
}

function escapeQuotes(input: string): string {
	return input.replaceAll('"', '\\"');
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
