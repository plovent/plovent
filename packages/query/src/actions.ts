/**
 * PostHog's actions: a named set of steps, an event matching any of which is
 * the action (`posthog/hogql/property.py`'s `steps_to_expr` at 6e7cc9f). A
 * step holds all it names:
 *
 * - its event, if it names one;
 * - for `$autocapture`, the element clicked and those it is in, from
 *   `elements_chain`: a CSS selector, a tag, the link's `href`, a text;
 * - the page's URL, `$current_url`: containing it, the default, as LIKE does,
 *   exactly, or matching a regular expression;
 * - property filters.
 *
 * PostHog reads `href` from its first in the chain and texts from all of
 * them, in columns it keeps; here they are read from the chain itself. A
 * text matched by a regular expression is tested against each text apart,
 * as PostHog's `arrayExists` does: by a lambda in DuckDB, and in Basin SQL,
 * which has none, over the texts on lines of their own (`lines.ts`).
 */

import { type Dialect, literal } from "./dialect.ts";
import type { FilterNode, Property, TextOperator } from "./filters.ts";

export type ActionMatching = "contains" | "regex" | "exact";

export interface ActionStep {
	event?: string | null;
	url?: string | null;
	url_matching?: ActionMatching | null;
	tag_name?: string | null;
	text?: string | null;
	text_matching?: ActionMatching | null;
	href?: string | null;
	href_matching?: ActionMatching | null;
	selector?: string | null;
	properties?: FilterNode;
}

export interface ActionSpec {
	id: number;
	steps: ActionStep[];
}

/** The elements PostHog's `elements_chain_elements` lists: `Element.USEFUL_ELEMENTS`. */
const USEFUL_ELEMENTS = ["a", "button", "input", "select", "textarea", "label"];

/**
 * Python's `re.escape` since 3.7: only what can mean something in a regular
 * expression, which RE2 and Rust's regex both accept escaped.
 */
export function reEscape(text: string): string {
	return text.replace(/[()[\]{}?*+\-|^$\\.&~# \t\n\r\v\f]/g, (c) => {
		const named: Record<string, string> = {
			"\t": "\\t",
			"\n": "\\n",
			"\r": "\\r",
			"\v": "\\v",
			"\f": "\\f",
		};
		return named[c] ?? `\\${c}`;
	});
}

// ---------------------------------------------------------------------------
// PostHog's CSS selector (`posthog/models/event/event.py`'s `Selector`), and
// the regular expression it makes of one over the chain
// (`posthog/models/property/util.py`'s `build_selector_regex`).

const SELECTOR_ATTRIBUTE_REGEX = /([a-zA-Z]*)\[(.*)=['|"](.*)['|"]\]/;
const ATTRIBUTE_PAIR = /\[\s*([^\]\s="']+)\s*=\s*(['"])((?:\\.|(?!\\|\2).)*)\2\s*\]/g;

export interface SelectorPart {
	data: Record<string, string | string[]>;
	/** Attributes as the chain names them. */
	attributes: Record<string, string>;
	direct_descendant: boolean;
	confine_to_element: boolean;
	unique_order: number;
}

function unescapeClass(name: string): string {
	return name
		.split("\\\\")
		.map((part) => part.replaceAll("\\", ""))
		.join("\\");
}

function attributePairs(tag: string, result: RegExpExecArray | null): Record<string, string> {
	if (!result) return {};
	const start = result.index + 0;
	// A prefix before the tag letters, an id, or no quote in the key: not parsed again.
	if (tag.slice(0, start) || tag.includes("[id=") || !/["']/.test(result[2] as string)) return {};
	const brackets = tag.slice(start + (result[1] as string).length);
	const matches = [...brackets.matchAll(ATTRIBUTE_PAIR)];
	const pairs: Record<string, string> = {};
	for (const match of matches)
		pairs[match[1] as string] = (match[3] as string).replace(/\\(.)/g, "$1");
	if (brackets.replace(ATTRIBUTE_PAIR, "") || Object.keys(pairs).length !== matches.length)
		return {};
	return pairs;
}

function selectorPart(given: string, direct: boolean, escapeSlashes: boolean): SelectorPart {
	let tag = given;
	const data: Record<string, string | string[]> = {};
	const attributes: Record<string, string> = {};
	const result = SELECTOR_ATTRIBUTE_REGEX.exec(tag);
	const pairs = attributePairs(tag, result);
	const confine = Object.keys(pairs).length > 0;
	if (result && confine) {
		for (const [key, value] of Object.entries(pairs)) {
			data[`attributes__attr__${key}`] = value;
			attributes[key] = value;
		}
		tag = result[1] as string;
	}
	if (result && tag.includes("[id=")) {
		data.attr_id = result[3] as string;
		attributes.attr_id = result[3] as string;
		tag = result[1] as string;
	}
	if (result && tag.includes("[")) {
		data[`attributes__attr__${result[2]}`] = result[3] as string;
		attributes[result[2] as string] = result[3] as string;
		tag = result[1] as string;
	}
	if (tag.includes(":nth-child(")) {
		const parts = tag.split(":nth-child(");
		data.nth_child = (parts[1] as string).replaceAll(")", "");
		attributes["nth-child"] = data.nth_child;
		tag = parts[0] as string;
	}
	if (tag.includes(".")) {
		// Dots outside square brackets: Tailwind's `shadow-[0_4px_6px_rgba(0,0,0,0.1)]` is one class.
		const parts = tag.split(/\.(?![^[]*\])/);
		data.attr_class__contains = parts.slice(1).map((p) => (escapeSlashes ? unescapeClass(p) : p));
		tag = parts[0] as string;
	}
	if (tag.includes("#")) {
		const parts = tag.split("#");
		if (parts.length > 1) {
			const id = escapeSlashes ? unescapeClass(parts[1] as string) : (parts[1] as string);
			data.attr_id = id;
			attributes.attr_id = id;
		}
		tag = parts[0] as string;
	}
	if (tag) data.tag_name = tag;
	return {
		data,
		attributes,
		direct_descendant: direct,
		confine_to_element: confine,
		unique_order: 0,
	};
}

function* splitSelector(selector: string): Generator<string> {
	let inAttribute = false;
	let quote: string | null = null;
	let part = "";
	for (const char of selector) {
		if (char === "[" && quote === null) inAttribute = true;
		if (char === "]" && quote === null) inAttribute = false;
		if (char === '"' || char === "'") {
			if (quote !== null) {
				if (quote === char) quote = null;
			} else quote = char;
		}
		if (char === " " && !inAttribute) {
			yield part;
			part = "";
		} else part += char;
	}
	yield part;
}

/** PostHog's `Selector`: its parts, innermost first. */
export function parseSelector(given: string, escapeSlashes = true): SelectorPart[] {
	const selector = given
		.replaceAll("> * > ", "")
		.replaceAll("> *", "")
		.replaceAll("\\:", ":")
		.trim();
	const tags = [...splitSelector(selector)].reverse();
	const parts: SelectorPart[] = [];
	tags.forEach((tag, index) => {
		if (tag === ">" || tag === "") return;
		const direct = index > 0 && tags[index - 1] === ">";
		const part = selectorPart(tag, direct, escapeSlashes);
		// Python compares the dicts whatever their order.
		const canon = (data: SelectorPart["data"]) => JSON.stringify(Object.entries(data).sort());
		const same = (a: SelectorPart["data"], b: SelectorPart["data"]) => canon(a) === canon(b);
		part.unique_order = parts.filter((p) => same(p.data, part.data)).length;
		parts.push(part);
	});
	return parts;
}

const UNPREFIXED = new Set(["attr_id", "href", "text", "nth-child", "nth-of-type"]);
/** A `;` inside a quoted value, like `style="a: b; c: d"`, does not end the element. */
const WITHIN_ELEMENT = '(?:[^;"]|"(?:\\\\.|[^"\\\\])*")*?';

const chainOrder = (key: string) => (UNPREFIXED.has(key) ? key : `attr__${key}`);
/** A quoted value as the chain writes it: `"` escaped as `\"`, whichever way the selector wrote it. */
const chainEscaped = (value: string) => value.replaceAll('\\"', '"').replaceAll('"', '\\"');

/** PostHog's `build_selector_regex`: the selector as a regular expression over the chain. */
export function selectorRegex(parts: SelectorPart[]): string {
	let regex = "";
	for (const part of parts) {
		const tag = part.data.tag_name;
		if (typeof tag === "string" && tag !== "*") regex += reEscape(tag);
		const classes = part.data.attr_class__contains;
		if (Array.isArray(classes) && classes.length > 0) {
			regex += `.*?\\.${[...classes].sort().map(reEscape).join("\\..*?")}`;
		}
		const keys = Object.keys(part.attributes);
		if (keys.length > 0) {
			const separator = part.confine_to_element ? WITHIN_ELEMENT : ".*?";
			regex += separator;
			const sorted = Object.entries(part.attributes).sort(([a], [b]) => {
				const x = chainOrder(a);
				const y = chainOrder(b);
				return x < y ? -1 : x > y ? 1 : 0;
			});
			for (const [key, value] of sorted) {
				const name = part.confine_to_element ? chainOrder(key) : key;
				regex += `${reEscape(name)}="${reEscape(chainEscaped(String(value)))}"${separator}`;
			}
		}
		regex += "[^;]*?($|;|:([^;^\\s]*(;|$|\\s)))";
		if (part.direct_descendant) regex += ".*";
	}
	return regex ? `(^|;)${regex}` : "";
}

// ---------------------------------------------------------------------------
// A step, and an action, as SQL over an events row.

function matchSql(
	dialect: Dialect,
	x: string,
	value: string,
	matching: ActionMatching | null | undefined,
	like: "LIKE" | "ILIKE",
): string {
	// ClickHouse's `.` matches a line break, as PostHog's `=~` runs on it.
	if (matching === "regex") return dialect.regex(x, literal(`(?s)${value}`));
	if (matching === "exact") return `${x} = ${literal(value)}`;
	return like === "ILIKE"
		? `lower(${x}) LIKE lower(${literal(`%${value}%`)})`
		: `${x} LIKE ${literal(`%${value}%`)}`;
}

/** The page's URL, which a step's `url` is matched against. */
export const CURRENT_URL: Property = { type: "event", key: "$current_url" };

/** Whether a step reads the element clicked: only `$autocapture`'s are. */
function readsChain(step: ActionStep): boolean {
	return (
		step.event === "$autocapture" &&
		Boolean(step.selector || step.tag_name != null || step.href != null || step.text != null)
	);
}

/**
 * PostHog's `steps_to_expr` for one step, but its property filters, which
 * `filters.ts` adds: what it holds, all of which must. `events` is the
 * events table's alias with its dot; `url`, the page's URL as text.
 */
export function stepParts(
	step: ActionStep,
	events: string,
	url: string,
	dialect: Dialect,
): string[] {
	const chain = `coalesce(${events}elements_chain, '')`;
	const parts: string[] = [];
	if (step.event) parts.push(`${events}event = ${literal(step.event)}`);
	if (step.event === "$autocapture") {
		if (step.selector) parts.push(selectorSql(step.selector, chain, dialect));
		if (step.tag_name != null) parts.push(dialect.regex(chain, literal(tagPattern(step.tag_name))));
		if (step.href != null) {
			const href = hrefSql(chain, dialect);
			parts.push(matchSql(dialect, href, step.href, step.href_matching ?? "exact", "ILIKE"));
		}
		if (step.text != null) {
			// PostHog's `elements_chain_texts`: each element's text, `=`, `ilike` or `=~`.
			if (step.text_matching === "regex") parts.push(dialect.anyText(chain, step.text));
			else {
				const p = textPattern(step.text, step.text_matching === "contains" ? "contains" : "exact");
				parts.push(p === null ? "FALSE" : dialect.regex(chain, literal(p)));
			}
		}
	}
	if (step.url)
		parts.push(matchSql(dialect, url, step.url, step.url_matching ?? "contains", "LIKE"));
	return parts;
}

/**
 * PostHog's `elements_chain_href`: the first `href` in the chain, or ''.
 * ClickHouse's `.` takes line breaks, so these do too.
 */
export function hrefSql(chain: string, dialect: Dialect): string {
	return `CASE WHEN ${dialect.regex(chain, "'(?::|\")href=\"'")} THEN regexp_replace(${chain}, '(?s)^.*?(?::|")href="(.*?)".*$', '\\1') ELSE '' END`;
}

/** PostHog's `selector_to_expr` over a chain: each of its patterns found. */
export function selectorSql(selector: string, chain: string, dialect: Dialect): string {
	const each = selectorPatterns(selector).map((p) => dialect.regex(chain, literal(p)));
	return each.length === 1 ? (each[0] as string) : `(${each.join(" AND ")})`;
}

/**
 * What an element filter's operator asks of one element's text, as a
 * pattern over the text (PostHog's `_expr_to_compare_op` on each of
 * `elements_chain_texts`): equal to the value, holding it, starting or
 * ending with it, each ignoring case as ILIKE does, or matching it. A
 * negative operator asks for a text the pattern does not match.
 */
export function elementTextPattern(
	operator: TextOperator | "exact" | "is_not",
	value: string,
): string {
	switch (operator) {
		case "exact":
		case "is_not":
			return `^${reEscape(value)}$`;
		case "icontains":
		case "not_icontains":
			return `(?i)${reEscape(value)}`;
		case "starts_with":
		case "not_starts_with":
			return `(?i)^${reEscape(value)}`;
		case "ends_with":
		case "not_ends_with":
			return `(?i)${reEscape(value)}$`;
		case "regex":
		case "not_regex":
			return value;
	}
}

/** An ILIKE pattern's `%` and `_` as a regular expression within one text: the rest literal. */
function likeRegex(pattern: string): string {
	return [...pattern].map((c) => (c === "%" ? '[^"]*' : c === "_" ? '[^"]' : reEscape(c))).join("");
}

/**
 * PostHog's `selector_to_expr`, as the patterns over the chain that must all
 * match: the selector's, its ids, and the elements it names. Questions run
 * them as SQL, and flags' tallies over each event (`@plovent/flags`'s
 * `match.ts`), so the two count alike.
 */
export function selectorPatterns(selector: string): string[] {
	const parts = parseSelector(selector, false);
	// ClickHouse's `.` takes line breaks: so does this one's.
	const patterns = [`(?s)${selectorRegex(parts)}`];
	const useful: string[] = [];
	for (const part of parts) {
		const tag = part.data.tag_name;
		if (typeof tag === "string" && USEFUL_ELEMENTS.includes(tag)) useful.push(tag);
		if (typeof part.data.attr_id === "string") {
			const id = `(?::|")attr_id="${reEscape(part.data.attr_id)}"`;
			// One part naming only an id: PostHog tests the id alone.
			if (parts.length === 1 && Object.keys(part.data).length === 1) return [id];
			patterns.push(id);
		}
	}
	// PostHog's `elements_chain_elements`: a tag ends at a `.`, a `:` or the chain's end.
	if (useful.length > 0) patterns.push(`(?:^|;)(?:${useful.join("|")})(?:\\.|$|:)`);
	return patterns;
}

/** PostHog's `tag_name_to_expr`: the tag as it is, in a pattern over the chain. */
export const tagPattern = (tag: string) => `(^|;)${tag}(\\.|$|;|:)`;

/**
 * A text an element's must be, or hold as ILIKE does, as a pattern over the
 * chain; null where none can be, as no text PostHog reads holds a `"`.
 */
export function textPattern(text: string, matching: "exact" | "contains"): string | null {
	if (text.includes('"')) return null;
	return matching === "contains"
		? `(?i)(?::|")text="[^"]*${likeRegex(text)}[^"]*"`
		: `(?::|")text="${reEscape(text)}"`;
}

/** The first `href` in a chain, as PostHog's `elements_chain_href` reads it: up to the next `"`. */
export const ELEMENT_HREF = '(?::|")href="([^"]*)"';

/** The event names an action can be, or null when a step names none: any event can be it. */
export function actionNames(action: ActionSpec): string[] | null {
	if (action.steps.length === 0 || action.steps.some((step) => !step.event)) return null;
	return [...new Set(action.steps.map((step) => step.event as string))];
}

/** The events table's own columns an action reads, beside its properties': `actionProperties`. */
export function actionColumns(action: ActionSpec): string[] {
	const columns = new Set<string>();
	for (const step of action.steps) {
		if (step.event) columns.add("event");
		if (readsChain(step)) columns.add("elements_chain");
	}
	return [...columns];
}

/** The properties an action's steps match beside their filters: the page's URL. */
export function actionProperties(action: ActionSpec): Property[] {
	return action.steps.some((step) => step.url) ? [CURRENT_URL] : [];
}
