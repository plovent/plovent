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
 * nodejs/src/common/utils/elements-chain.ts; and from the same file at
 * 7010e51660030249f57b81af64b48e408be9fff5, `chainToElements`, which reads a
 * chain back for what a recording's timeline says was clicked.
 */

/**
 * A value JSON gave, as text: what `String` makes of it. JSON can hold an
 * object whose own `toString` is no function (`{"toString": 1}`), alone or in
 * a list, which `String` throws on; it, or the list, is written as any other
 * object is, `[object Object]`, so that no event is failed, and sent again
 * and again, for a value of its own.
 */
export function asText(value: unknown): string {
	try {
		return String(value);
	} catch {
		return "[object Object]";
	}
}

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
		chain = typeof sent === "string" ? sent : asText(sent);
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
			// As text from the start: an array's `tag_name` is whatever JSON held.
			let out = asText(element.tag_name ?? "");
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
				.map(([key, value]) => `${escapeQuotes(key)}="${escapeQuotes(asText(value))}"`)
				.join("");
			return out;
		})
		.join(";");
}

/** An element read back from a chain: its place in it, from 0, the clicked element first. */
export interface ChainElement extends Element {
	order: number;
	attributes: Record<string, string>;
}

/** Each element of a chain: `;` between them, never one inside a quoted value. */
const SPLIT_CHAIN = /(?:[^\s;"]|"(?:[^"\\]|\\.)*")+/g;
/** An element's tag and classes, then its attributes: a class may hold a `:` too. */
const SPLIT_CLASS_ATTRIBUTES = /(.*?)($|:([a-zA-Z\-_0-9]*=.*))/g;
const PARSE_ATTRIBUTES = /((.*?)="((?:\\"|[^"])*)")/gm;

/**
 * A chain as its elements, as PostHog's `chainToElements` reads one: the tag
 * and classes, `href`, `nth-child`, `nth-of-type`, `text` and `attr_id` in
 * fields of their own, every other attribute as written. A value's escaped
 * quote stays escaped, as PostHog keeps it. Where a chain stops reading, the
 * elements read before it, as PostHog's are when not asked to throw.
 */
export function chainToElements(chain: string): ChainElement[] {
	const elements: ChainElement[] = [];
	try {
		for (const [index, match] of [...chain.replaceAll("\n", "").matchAll(SPLIT_CHAIN)].entries()) {
			const split = [...match[0].matchAll(SPLIT_CLASS_ATTRIBUTES)][0];
			const attributes =
				split?.[3] === undefined
					? []
					: [...split[3].matchAll(PARSE_ATTRIBUTES)].map((a) => [a[2] ?? "", a[3] ?? ""] as const);
			const element: ChainElement = { attributes: {}, order: index };
			if (split?.[1]) {
				const tagAndClass = split[1].split(".");
				element.tag_name = tagAndClass[0];
				if (tagAndClass.length > 1) element.attr_class = tagAndClass.slice(1).filter(Boolean);
			}
			for (const [key, value] of attributes) {
				if (key === "href") element.href = value;
				else if (key === "nth-child") element.nth_child = Number.parseInt(value, 10);
				else if (key === "nth-of-type") element.nth_of_type = Number.parseInt(value, 10);
				else if (key === "text") element.text = value;
				else if (key === "attr_id") element.attr_id = value;
				else if (key) element.attributes[key] = value;
			}
			elements.push(element);
		}
	} catch {
		// PostHog's reports it; what was read stands.
	}
	return elements;
}

function extractAttrClass(el: Record<string, unknown>): string[] | undefined {
	const attrClass = el.attr__class;
	if (!attrClass) return undefined;
	if (Array.isArray(attrClass)) return attrClass.map(asText);
	return asText(attrClass).split(" ");
}

function escapeQuotes(input: string): string {
	return input.replaceAll('"', '\\"');
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
