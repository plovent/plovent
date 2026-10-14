/**
 * A cohort's event filters over one event as it is ingested, meaning what
 * the questions' SQL means over its row (`filters.ts` in
 * `@plovent/query`), so that an event counted live is one the events
 * table would count:
 *
 * - **A property is its text**: a string as it is, a number as JSON writes
 *   it, `true` or `false`, an object or a list as its JSON; a JSON null is
 *   missing. A property ingest promoted to a column is read there.
 * - **A missing property fails every positive operator and passes every
 *   negative one.**
 * - **Text operators** fold case on both sides; `regex` runs on RE2, as R2
 *   SQL's does.
 * - **Comparisons** read the text as a decimal number, and a text that is
 *   not one fails them all but `not_between`.
 *
 * Date comparisons read a text as a time as the engine does, which is not
 * repeated here: a filter with one is not run on events (`runnable`), and a
 * cohort asking it is not kept for flags.
 *
 * An action is any of its steps, as its SQL is (`actions.ts` in
 * `@plovent/query`), by the same patterns over the elements chain: its
 * event; for `$autocapture`, the selector, tag, first `href` and texts; the
 * page's URL, contained as LIKE contains it; its filters, as above.
 */

import {
	type ActionMatching,
	type ActionSpec,
	type ActionStep,
	cleanedPath,
	ELEMENT_HREF,
	ELEMENT_TEXT,
	elementTextPattern,
	type FilterNode,
	type PropertyFilter,
	selectorPatterns,
	tagPattern,
	textPattern,
	versionKey,
	versionOf,
} from "@plovent/query";
import { COLUMN_PROPERTIES, type Event, PROMOTED_PROPERTIES, personKeyFor } from "@plovent/schema";
import { pattern } from "./regex.ts";

/** An event as filters read it: its properties parsed, once. */
export interface EventRow {
	event: Event;
	properties: Readonly<Record<string, unknown>>;
}

export function eventRow(event: Event): EventRow {
	let properties: Record<string, unknown> = {};
	try {
		const parsed: unknown = JSON.parse(event.properties);
		if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
			properties = parsed as Record<string, unknown>;
		}
	} catch {
		// The table holds the same text, which no JSON function reads either.
	}
	return { event, properties };
}

/**
 * A question's pattern, as an event filter's runs in the questions that
 * seed a tally: ClickHouse's `.` matches a line break, as PostHog's regex runs
 * on it. A flag's own conditions are PostHog's flags service's, and do not.
 */
const dotAll = (value: string) => `(?s)${value}`;

/**
 * Whether a filter tree can run on one event here: event properties, and no
 * dates or cohorts; and actions whose steps are such, their patterns ones
 * RE2 compiles.
 */
export function runnable(node: FilterNode): boolean {
	if ("any" in node) return node.any.every(runnable);
	if ("all" in node) return node.all.every(runnable);
	if (node.type === "action") return node.action.steps.every(stepRunnable);
	if (node.type === "element") return elementRunnable(node);
	// The event's own fields, but its time, which dates compare.
	if (node.type === "event_metadata") return node.key !== "timestamp";
	if (node.type !== "event") return false;
	if (Object.hasOwn(COLUMN_PROPERTIES, node.key)) return false;
	switch (node.operator) {
		case "is_date_before":
		case "is_date_after":
		case "is_date_exact":
			return false;
		case "regex":
		case "not_regex":
			return node.value.every((value) => pattern(dotAll(value)) !== null);
		default:
			return true;
	}
}

/** Whether the filters hold for the event. Only for a tree that is `runnable`. */
export function matchEvent(node: FilterNode, row: EventRow): boolean {
	if ("any" in node) return node.any.some((child) => matchEvent(child, row));
	if ("all" in node) return node.all.every((child) => matchEvent(child, row));
	if (node.type === "cohort") throw new Error("a cohort filter does not run on one event");
	if (node.type === "sql") throw new Error("a SQL filter does not run on one event");
	if (node.type === "action") return actionMatches(node.action, row);
	return one(node, row);
}

function actionMatches(action: ActionSpec, row: EventRow): boolean {
	return action.steps.length === 0 || action.steps.some((step) => stepMatches(step, row));
}

/** PostHog's `steps_to_expr` for one step, over one event. */
function stepMatches(step: ActionStep, row: EventRow): boolean {
	if (step.event && row.event.event !== step.event) return false;
	if (step.event === "$autocapture") {
		const chain = row.event.elements_chain ?? "";
		const found = (p: string) => pattern(p)?.test(chain) ?? false;
		if (step.selector && !selectorPatterns(step.selector).every(found)) return false;
		if (step.tag_name != null && !found(tagPattern(step.tag_name))) return false;
		if (step.href != null) {
			const href = new RegExp(ELEMENT_HREF).exec(chain)?.[1] ?? "";
			if (!matchesText(href, step.href, step.href_matching ?? "exact", true)) return false;
		}
		if (step.text != null) {
			if (step.text_matching === "regex") {
				const each = pattern(`(?s)${step.text}`);
				const texts = [...chain.matchAll(new RegExp(ELEMENT_TEXT, "g"))].map((m) => m[1] ?? "");
				if (!each || !texts.some((text) => each.test(text))) return false;
			} else {
				const p = textPattern(step.text, step.text_matching === "contains" ? "contains" : "exact");
				if (p === null || !found(p)) return false;
			}
		}
	}
	if (step.url) {
		const url = textOf(CURRENT_URL, row);
		if (url === null || !matchesText(url, step.url, step.url_matching ?? "contains", false)) {
			return false;
		}
	}
	return !step.properties || matchEvent(step.properties, row);
}

const CURRENT_URL = { type: "event", key: "$current_url", operator: "is_set" } as PropertyFilter;

/** A step's URL or `href`: equal, by a pattern, or containing it as LIKE does — ILIKE for an `href`. */
function matchesText(
	x: string,
	value: string,
	matching: ActionMatching,
	ignoreCase: boolean,
): boolean {
	if (matching === "exact") return x === value;
	if (matching === "regex") return pattern(`(?s)${value}`)?.test(x) ?? false;
	return like(`%${value}%`, ignoreCase).test(x);
}

/** A LIKE pattern as a regular expression: `%` any run, `_` any one character, the rest itself. */
function like(text: string, ignoreCase: boolean): RegExp {
	const body = [...text]
		.map((c) => (c === "%" ? ".*" : c === "_" ? "." : c.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")))
		.join("");
	return new RegExp(`^${body}$`, ignoreCase ? "si" : "s");
}

/** Whether a step's patterns all compile here, and its filters run on one event. */
function stepRunnable(step: ActionStep): boolean {
	if (step.properties && !runnable(step.properties)) return false;
	const patterns: string[] = [];
	if (step.url && step.url_matching === "regex") patterns.push(`(?s)${step.url}`);
	if (step.event === "$autocapture") {
		if (step.selector) {
			try {
				patterns.push(...selectorPatterns(step.selector));
			} catch {
				return false;
			}
		}
		if (step.tag_name != null) patterns.push(tagPattern(step.tag_name));
		if (step.href != null && step.href_matching === "regex") patterns.push(`(?s)${step.href}`);
		if (step.text != null) {
			if (step.text_matching === "regex") patterns.push(`(?s)${step.text}`);
			else {
				const p = textPattern(step.text, step.text_matching === "contains" ? "contains" : "exact");
				if (p !== null) patterns.push(p);
			}
		}
	}
	return patterns.every((p) => pattern(p) !== null);
}

/** Whether an element filter's patterns all compile here. */
function elementRunnable(filter: PropertyFilter): boolean {
	const values = "value" in filter ? (filter.value as string[]) : [];
	const patterns = values.flatMap((value) => {
		if (filter.key === "selector") {
			try {
				return selectorPatterns(value);
			} catch {
				return ["("];
			}
		}
		if (filter.key === "tag_name") return [tagPattern(value)];
		if (filter.key === "text")
			return [dotAll(elementTextPattern(filter.operator as "exact", value))];
		return filter.operator === "regex" || filter.operator === "not_regex" ? [dotAll(value)] : [];
	});
	return patterns.every((p) => pattern(p) !== null);
}

/**
 * An element filter over one event, as its SQL reads the chain
 * (`elementSql` in `@plovent/query`'s `filters.ts`): a selector or tag found,
 * any of them, or none for `is_not`; or each element's text, any of which
 * holds, or for a negative operator does not.
 */
function elementMatches(filter: PropertyFilter, row: EventRow): boolean {
	const chain = row.event.elements_chain ?? "";
	const values = "value" in filter ? (filter.value as string[]) : [];
	const found = (p: string) => pattern(p)?.test(chain) ?? false;
	if (filter.key === "selector" || filter.key === "tag_name") {
		const there = (value: string) =>
			filter.key === "selector" ? selectorPatterns(value).every(found) : found(tagPattern(value));
		return filter.operator === "is_not"
			? values.every((value) => !there(value))
			: values.some(there);
	}
	const texts = [...chain.matchAll(new RegExp(ELEMENT_TEXT, "g"))].map((m) => m[1] ?? "");
	if (filter.operator === "is_set") return texts.length > 0;
	if (filter.operator === "is_not_set") return false;
	const operator = filter.operator as "exact";
	const negative = NEGATIVE.has(operator);
	const holds = (value: string) => {
		const each = pattern(dotAll(elementTextPattern(operator, value)));
		return texts.some((text) => (each?.test(text) ?? false) !== negative);
	};
	return negative ? values.every(holds) : values.some(holds);
}

const NEGATIVE = new Set([
	"is_not",
	"not_icontains",
	"not_starts_with",
	"not_ends_with",
	"not_regex",
]);

/** The event's key in a group type, as `$groups` sent it: '' where it is in none. */
function groupKeyOf(row: EventRow, type: string): string {
	try {
		const groups: unknown = JSON.parse(row.event.groups);
		const key = (groups as Record<string, unknown> | null)?.[type];
		return typeof key === "string" ? key : "";
	} catch {
		return "";
	}
}

/** A property's text, as the table's SQL reads it; null when missing. */
function textOf(filter: PropertyFilter, row: EventRow): string | null {
	// An element's `href`: the chain's first, or '' where it has none.
	if (filter.type === "element")
		return new RegExp(ELEMENT_HREF).exec(row.event.elements_chain ?? "")?.[1] ?? "";
	if (filter.type === "event_metadata") {
		// PostHog's `$group_N`: '' where the event is in no group of the type.
		if (filter.group_type !== undefined) return groupKeyOf(row, filter.group_type);
		const value = row.event[filter.key as "event" | "distinct_id" | "person_mode"];
		return value === undefined || value === null ? null : String(value);
	}
	const column = Object.hasOwn(PROMOTED_PROPERTIES, filter.key)
		? PROMOTED_PROPERTIES[filter.key]
		: undefined;
	if (column !== undefined) {
		const value = row.event[column];
		return value === null || value === undefined ? null : String(value);
	}
	const value = row.properties[filter.key];
	if (value === undefined || value === null) return null;
	if (typeof value === "string") return value;
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	return JSON.stringify(value);
}

/** A decimal number, as `try_cast(… AS DOUBLE)` reads text; null for any other text. */
const DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function numberOf(text: string | null): number | null {
	if (text === null || !DECIMAL.test(text)) return null;
	const n = Number(text);
	return Number.isFinite(n) ? n : null;
}

function one(filter: PropertyFilter, row: EventRow): boolean {
	if (filter.type === "element" && filter.key !== "href") return elementMatches(filter, row);
	if (filter.type === "event_metadata" && filter.key === "person_id") {
		// The person, by the key folded from its id, as the SQL compares it.
		if (filter.operator === "is_set" || filter.operator === "is_not_set") {
			return filter.operator === "is_set";
		}
		const ids = "value" in filter ? (filter.value as string[]) : [];
		const found = ids.some((id) => personKeyFor(id) === row.event.person_key);
		return filter.operator === "is_not" ? !found : found;
	}
	const x = textOf(filter, row);
	const lower = x?.toLowerCase() ?? null;
	// Any of the values; a negative operator holds where none does.
	const values = "value" in filter ? (filter.value as string[]) : [];
	const any = (test: (x: string, value: string) => boolean) =>
		x !== null && values.some((value) => test(x, value));
	const folded = (test: (x: string, value: string) => boolean) => (_: string, value: string) =>
		lower !== null && test(lower, value.toLowerCase());
	const contains = folded((x, value) => x.includes(value));
	const starts = folded((x, value) => x.startsWith(value));
	const ends = folded((x, value) => x.endsWith(value));
	const matches = (x: string, value: string) => pattern(dotAll(value))?.test(x) ?? false;
	switch (filter.operator) {
		case "exact":
			return x !== null && filter.value.includes(x);
		case "is_not":
			return x === null || !filter.value.includes(x);
		case "icontains":
			return any(contains);
		case "not_icontains":
			return !any(contains);
		case "starts_with":
			return any(starts);
		case "not_starts_with":
			return !any(starts);
		case "ends_with":
			return any(ends);
		case "not_ends_with":
			return !any(ends);
		case "regex":
			return any(matches);
		case "not_regex":
			return !any(matches);
		case "semver_eq":
		case "semver_neq":
		case "semver_gt":
		case "semver_gte":
		case "semver_lt":
		case "semver_lte":
		case "semver_tilde":
		case "semver_caret":
		case "semver_wildcard":
			return x !== null && versionMatches(filter, x);
		case "gt":
		case "gte":
		case "lt":
		case "lte": {
			const n = numberOf(x);
			if (n === null) return false;
			const v = filter.value;
			if (filter.operator === "gt") return n > v;
			if (filter.operator === "gte") return n >= v;
			if (filter.operator === "lt") return n < v;
			return n <= v;
		}
		case "between": {
			const n = numberOf(x);
			return n !== null && n >= filter.value[0] && n <= filter.value[1];
		}
		case "not_between": {
			const n = numberOf(x);
			return n === null || n < filter.value[0] || n > filter.value[1];
		}
		case "is_set":
			return x !== null;
		case "is_not_set":
			return x === null;
		case "is_cleaned_path_exact":
			return (
				x !== null && cleanedPath(x, filter.cleaning) === cleanedPath(filter.value, filter.cleaning)
			);
		case "is_date_before":
		case "is_date_after":
		case "is_date_exact":
			throw new Error("a date filter does not run on one event");
	}
}

/** A semver operator over a property's text, as its SQL compares (`filters.ts` in `@plovent/query`). */
function versionMatches(filter: PropertyFilter, x: string): boolean {
	const version = versionOf(x);
	if (version === null) return false;
	const key = versionKey(version);
	switch (filter.operator) {
		case "semver_eq":
			return key === versionKey(filter.value);
		case "semver_neq":
			return key !== versionKey(filter.value);
		case "semver_gt":
			return key > versionKey(filter.value);
		case "semver_gte":
			return key >= versionKey(filter.value);
		case "semver_lt":
			return key < versionKey(filter.value);
		case "semver_lte":
			return key <= versionKey(filter.value);
		case "semver_tilde":
		case "semver_caret":
		case "semver_wildcard":
			return key >= versionKey(filter.value[0]) && key < versionKey(filter.value[1]);
		default:
			return false;
	}
}
