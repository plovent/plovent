/**
 * A property filter as PostHog states one, read into what `filters.ts` makes
 * SQL of, and what `match.ts` runs over one event: each operator's value of
 * the kind it compares, a regular expression one R2 SQL can run, a date read
 * on the asker's clock. The API reads a question's filters with it, naming
 * the field when one cannot be read (`FilterProblem`); flags read a cohort's
 * event filters with it, as the cohort's questions do.
 */

import { RE2JS } from "re2js";
import { selectorPatterns, tagPattern } from "./actions.ts";
import type { PropertyFilter, PropertyType } from "./filters.ts";
import { type InstantClock, instantAt, wallTimeAt } from "./instant.ts";
import { perLine } from "./lines.ts";
import { rangeOf, versionOf } from "./semver.ts";

/** Why a filter cannot be read, and which of its fields says so. */
export class FilterProblem extends Error {
	readonly code: "invalid_value" | "missing_field";
	readonly attr: string;

	constructor(code: FilterProblem["code"], message: string, attr: string) {
		super(message);
		this.name = "FilterProblem";
		this.code = code;
		this.attr = attr;
	}
}

type Scalar = string | number | boolean;

/** A property filter, as sent: PostHog's fields. */
export interface PropertyFilterInput {
	type: PropertyType;
	key: string;
	operator?: string | null | undefined;
	value?: Scalar | Scalar[] | null | undefined;
	/** A group property's type, by name. */
	group_type?: string | undefined;
}

const TEXT_OPERATORS = new Set([
	"icontains",
	"not_icontains",
	"starts_with",
	"not_starts_with",
	"ends_with",
	"not_ends_with",
]);

/** A value as the text a property is compared as: `13`, `true`. */
function textOf(value: Scalar): string {
	return typeof value === "string" ? value : String(value);
}

function numberOf(value: unknown, attr: string, operator: string): number {
	const n =
		typeof value === "number"
			? value
			: typeof value === "string" && value.trim() !== ""
				? Number(value)
				: Number.NaN;
	if (!Number.isFinite(n)) {
		throw new FilterProblem(
			"invalid_value",
			`\`${operator}\` compares numbers: \`${attr}\` must be one`,
			attr,
		);
	}
	return n;
}

/**
 * A regular expression R2 SQL and DuckDB both run: RE2's syntax, inline
 * flags such as `(?i)` included, which has no lookaround and no
 * backreferences. RE2 itself (re2js, a port of it) says what else is
 * malformed.
 */
export function patternOf(value: unknown, attr: string): string {
	if (typeof value !== "string") {
		throw new FilterProblem("invalid_value", `\`${attr}\` must be a regular expression`, attr);
	}
	if (/\(\?<?[=!]|\\[1-9]/.test(value)) {
		throw new FilterProblem(
			"invalid_value",
			`\`${attr}\` uses lookaround or a backreference, which RE2 syntax has not`,
			attr,
		);
	}
	try {
		RE2JS.compile(value);
	} catch {
		throw new FilterProblem("invalid_value", `\`${attr}\` is not a regular expression`, attr);
	}
	return value;
}

/**
 * A text cleaned by path cleaning rules in turn, in JavaScript, as the SQL's
 * `replaceAll` and ClickHouse's `replaceRegexpAll` clean it: `\1` a group,
 * `\0` the match, and one there is not, nothing. For what matches events
 * one at a time.
 */
export function cleanedPath(
	text: string,
	cleaning: ReadonlyArray<{ regex: string; alias: string }>,
): string {
	return cleaning.reduce((cleaned, rule) => {
		const groups = (new RegExp(`${rule.regex}|`).exec("") as RegExpExecArray).length - 1;
		return cleaned.replace(new RegExp(rule.regex, "gs"), (...match: unknown[]) =>
			rule.alias.replace(/\\(\d)/g, (_, n: string) => {
				const group = Number(n) <= groups ? match[Number(n)] : undefined;
				return typeof group === "string" ? group : "";
			}),
		);
	}, text);
}

/** One property filter, read. `attr` is where it was sent, for the problem's. */
export function readPropertyFilter(
	filter: PropertyFilterInput,
	attr: string,
	clock: InstantClock,
): PropertyFilter {
	// PostHog's own default.
	const operator = filter.operator ?? "exact";
	if (filter.type === "event_metadata") checkEventMetadata(filter, operator, attr);
	if (filter.type === "person_metadata") checkPersonMetadata(filter.key, operator, attr);
	if (filter.type === "log_entry") checkLogEntry(filter.key, operator, attr);
	if (filter.type !== "element") return readValue(filter, operator, attr, clock);
	const key = elementKey(filter.key, operator, attr);
	const read = readValue({ ...filter, key }, operator, attr, clock);
	if ("value" in read)
		checkElement(key, read.value as string[], `${attr}.value`, Array.isArray(filter.value));
	return read;
}

/** PostHog's event metadata: the event's own columns, and `$group_N`, its key in a group type. */
const EVENT_METADATA = new Set(["event", "timestamp", "distinct_id", "person_id", "person_mode"]);
export const GROUP_KEY_COLUMN = /^\$group_([0-4])$/;

/** What a time is compared by: PostHog's `dateTimeOperatorMap`. */
const TIME_OPERATORS = new Set([
	"is_date_exact",
	"is_date_before",
	"is_date_after",
	"is_set",
	"is_not_set",
]);

function checkEventMetadata(filter: PropertyFilterInput, operator: string, attr: string): void {
	const { key } = filter;
	if (GROUP_KEY_COLUMN.test(key)) {
		if (filter.group_type === undefined) {
			throw new FilterProblem("invalid_value", `\`${key}\` names no group type`, `${attr}.key`);
		}
		return;
	}
	if (!EVENT_METADATA.has(key)) {
		throw new FilterProblem(
			"invalid_value",
			"event metadata is `event`, `timestamp`, `distinct_id`, `person_id`, `person_mode`, or `$group_0` to `$group_4`",
			`${attr}.key`,
		);
	}
	if (key === "timestamp" && !TIME_OPERATORS.has(operator)) {
		throw new FilterProblem(
			"invalid_value",
			"`timestamp` is compared as a time: `is_date_exact`, `is_date_before`, `is_date_after`, `is_set` or `is_not_set`",
			`${attr}.operator`,
		);
	}
	if (key === "person_id" && !["exact", "is_not", "is_set", "is_not_set"].includes(operator)) {
		throw new FilterProblem(
			"invalid_value",
			"`person_id` is a person's id: `exact`, `is_not`, `is_set` or `is_not_set`",
			`${attr}.operator`,
		);
	}
}

/** PostHog's `PERSON_METADATA_FIELDS`: `created_at`, when the person was first seen. */
function checkPersonMetadata(key: string, operator: string, attr: string): void {
	if (key !== "created_at") {
		throw new FilterProblem(
			"invalid_value",
			`Unsupported person_metadata field: '${key}'`,
			`${attr}.key`,
		);
	}
	if (!TIME_OPERATORS.has(operator)) {
		throw new FilterProblem(
			"invalid_value",
			"`created_at` is compared as a time: `is_date_exact`, `is_date_before`, `is_date_after`, `is_set` or `is_not_set`",
			`${attr}.operator`,
		);
	}
}

/** What a console line is compared by, as text: PostHog's string operators. */
const LOG_ENTRY_OPERATORS = new Set([
	"exact",
	"is_not",
	"icontains",
	"not_icontains",
	"icontains_multi",
	"not_icontains_multi",
	"starts_with",
	"not_starts_with",
	"ends_with",
	"not_ends_with",
	"regex",
	"not_regex",
	"is_set",
	"is_not_set",
]);

/** A console line's `level` or `message`, the columns PostHog's `log_entry` filters read. */
function checkLogEntry(key: string, operator: string, attr: string): void {
	if (key !== "level" && key !== "message") {
		throw new FilterProblem(
			"invalid_value",
			"a console log filter reads a line's `level` or its `message`",
			`${attr}.key`,
		);
	}
	if (!LOG_ENTRY_OPERATORS.has(operator)) {
		throw new FilterProblem(
			"invalid_value",
			`a console line's \`${key}\` is text, compared as text: not by \`${operator}\``,
			`${attr}.operator`,
		);
	}
}

/** What an element filter may read, by PostHog's keys: `$el_text` is the event property for `text`. */
const ELEMENT_KEYS = new Set(["selector", "tag_name", "href", "text", "$el_text"]);

/** What an element's `href` or text may be compared by: as text. */
const ELEMENT_OPERATORS = new Set([
	"exact",
	"is_not",
	"icontains",
	"not_icontains",
	"starts_with",
	"not_starts_with",
	"ends_with",
	"not_ends_with",
	"regex",
	"not_regex",
	"is_set",
	"is_not_set",
]);

/**
 * An element filter's key, `text` for `$el_text`, if its operator is one
 * PostHog reads for it: a selector or tag is found or not, an `href` or text
 * compared as text.
 */
function elementKey(given: string, operator: string, attr: string): string {
	if (!ELEMENT_KEYS.has(given)) {
		throw new FilterProblem(
			"invalid_value",
			"an element filter reads `selector`, `tag_name`, `href` or `text`",
			`${attr}.key`,
		);
	}
	const key = given === "$el_text" ? "text" : given;
	if (key === "selector" || key === "tag_name") {
		if (operator !== "exact" && operator !== "is_not") {
			throw new FilterProblem(
				"invalid_value",
				`an element's \`${key}\` is there or not: \`exact\` or \`is_not\``,
				`${attr}.operator`,
			);
		}
	} else if (!ELEMENT_OPERATORS.has(operator)) {
		throw new FilterProblem(
			"invalid_value",
			`an element's \`${key}\` compares as text, by \`exact\`, \`is_not\`, \`icontains\`, \`starts_with\`, \`ends_with\`, \`regex\`, their negations, \`is_set\` or \`is_not_set\``,
			`${attr}.operator`,
		);
	}
	return key;
}

/** Each selector read, each tag a pattern R2 SQL runs, and each text pattern one a text at a time. */
function checkElement(key: string, values: string[], at: string, listed: boolean): void {
	values.forEach((value, i) => {
		const attr = listed ? `${at}[${i}]` : at;
		if (key === "selector") checkSelector(value, attr);
		// PostHog puts the tag in its regular expression as it is.
		if (key === "tag_name") patternOf(tagPattern(value), attr);
		if (key === "text") {
			try {
				perLine(value);
			} catch (error) {
				throw new FilterProblem(
					"invalid_value",
					`\`${attr}\` cannot be matched text by text here: ${(error as Error).message}`,
					attr,
				);
			}
		}
	});
}

/** A CSS selector PostHog reads, each of whose patterns RE2 compiles. */
export function checkSelector(selector: string, attr: string): void {
	try {
		for (const p of selectorPatterns(selector)) RE2JS.compile(p);
	} catch {
		throw new FilterProblem("invalid_value", `\`${attr}\` is not a CSS selector`, attr);
	}
}

/** A property filter's operator and value, read. */
function readValue(
	filter: PropertyFilterInput,
	operator: string,
	attr: string,
	clock: InstantClock,
): PropertyFilter {
	const at = `${attr}.value`;
	const value = filter.value ?? undefined;
	const property = {
		type: filter.type,
		key: filter.key,
		...(filter.group_type === undefined ? {} : { group_type: filter.group_type }),
	};
	if (operator === "is_set" || operator === "is_not_set") {
		// PostHog's web app sends `"value": "is_set"`; the value means nothing.
		return { ...property, operator };
	}
	if (value === undefined) {
		throw new FilterProblem("missing_field", `\`${operator}\` needs a \`value\``, at);
	}
	const values = Array.isArray(value) ? value : [value];
	if (values.length === 0) {
		throw new FilterProblem(
			"invalid_value",
			`\`${operator}\` needs a value: \`${at}\` lists none`,
			at,
		);
	}
	const each = (i: number) => (Array.isArray(value) ? `${at}[${i}]` : at);
	switch (operator) {
		case "exact":
		case "is_not":
			return { ...property, operator, value: values.map(textOf) };
		// PostHog's own: `icontains` with more than one value is any of them, as this is.
		case "icontains_multi":
			return { ...property, operator: "icontains", value: values.map(textOf) };
		case "not_icontains_multi":
			return { ...property, operator: "not_icontains", value: values.map(textOf) };
		case "regex":
		case "not_regex":
			return { ...property, operator, value: values.map((v, i) => patternOf(v, each(i))) };
		// The project's path cleaning is who reads it's to give: none, until then.
		case "is_cleaned_path_exact":
			if (values.length !== 1) {
				throw new FilterProblem("invalid_value", "`is_cleaned_path_exact` takes one path", at);
			}
			return { ...property, operator, value: textOf(values[0] as Scalar), cleaning: [] };
		case "semver_eq":
		case "semver_neq":
		case "semver_gt":
		case "semver_gte":
		case "semver_lt":
		case "semver_lte": {
			const version = versionOf(oneText(values, operator, at));
			if (version === null) {
				throw new FilterProblem(
					"invalid_value",
					`\`${operator}\` compares versions: \`${at}\` must be one, three numbers such as \`1.2.3\``,
					at,
				);
			}
			return { ...property, operator, value: version };
		}
		case "semver_tilde":
		case "semver_caret":
		case "semver_wildcard": {
			let bounds: [string, string];
			try {
				bounds = rangeOf(operator, oneText(values, operator, at));
			} catch (refused) {
				if (typeof refused !== "string") throw refused;
				throw new FilterProblem("invalid_value", refused, at);
			}
			const [from, to] = bounds.map(versionOf);
			if (!from || !to) {
				// PostHog compares with a bound that is no version, which matches nothing.
				throw new FilterProblem(
					"invalid_value",
					`\`${at}\` makes the range from \`${bounds[0]}\` up to \`${bounds[1]}\`, which are not both versions: up to three numbers, as in \`${operator === "semver_wildcard" ? "1.2.*" : "1.2.3"}\``,
					at,
				);
			}
			return { ...property, operator, value: [from, to] };
		}
		case "gt":
		case "gte":
		case "lt":
		case "lte":
			if (Array.isArray(value)) {
				throw new FilterProblem("invalid_value", `\`${operator}\` takes one number`, at);
			}
			return { ...property, operator, value: numberOf(value, at, operator) };
		case "between":
		case "not_between": {
			if (!Array.isArray(value) || value.length !== 2) {
				throw new FilterProblem("invalid_value", `\`${operator}\` takes \`[min, max]\``, at);
			}
			const low = numberOf(value[0], `${at}[0]`, operator);
			const high = numberOf(value[1], `${at}[1]`, operator);
			if (low > high)
				throw new FilterProblem("invalid_value", `\`${at}\`'s min is over its max`, at);
			return { ...property, operator, value: [low, high] };
		}
		case "is_date_before":
		case "is_date_after":
		case "is_date_exact": {
			if (Array.isArray(value) || typeof value === "boolean") {
				throw new FilterProblem("invalid_value", `\`${operator}\` takes one date`, at);
			}
			// A date-time without an offset is a wall time in the clock's zone,
			// as PostHog's `toDateTime(value, <team time zone>)` reads one.
			const instant =
				instantAt(value, "from", clock) ??
				(typeof value === "string" ? wallTimeAt(value, clock) : null);
			if (instant === null) {
				throw new FilterProblem("invalid_value", `\`${at}\` must be ${INSTANT_FORMS}`, at);
			}
			// To the second, as PostHog's `toDateTime` compares.
			return { ...property, operator, value: Math.floor(instant / 1000) * 1000 };
		}
		default: {
			if (!TEXT_OPERATORS.has(operator)) {
				throw new FilterProblem(
					"invalid_value",
					`\`${operator}\` is not an operator`,
					`${attr}.operator`,
				);
			}
			return { ...property, operator: operator as "icontains", value: values.map(textOf) };
		}
	}
}

/** The one text a semver operator compares with. */
function oneText(values: Scalar[], operator: string, at: string): string {
	if (values.length !== 1 || typeof values[0] !== "string") {
		throw new FilterProblem("invalid_value", `\`${operator}\` takes one version, as text`, at);
	}
	return values[0];
}

/** The forms an instant may take, for a problem that says it is none of them. */
export const INSTANT_FORMS =
	"an ISO 8601 date, a date-time with an offset, epoch milliseconds, or a relative date such as `-7d`, `-24h` or `mStart`";
