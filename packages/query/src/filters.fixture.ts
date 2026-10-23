/**
 * Property filters PostHog answers by the property's definition, as data:
 * events, a filter as PostHog states one, and the rows PostHog keeps. A
 * definition's type makes HogQL cast the property on every read
 * (`posthog/hogql/transforms/property_types.py`) and read a filter's value
 * to match it (`posthog/hogql/property.py`: `_handle_bool_values`,
 * `_coerce_numeric_value_for_string_property`, `_resolve_date_value`).
 * Ported from `posthog/hogql/test/test_property.py` at `019dfc5109`; where
 * PostHog's test prints an expression rather than running it, the rows are
 * those its expression keeps over events made to tell them apart.
 *
 * Here no property has a definition, and none needs one: a property is its
 * text, `gt`, `lt` and `between` read numbers, and the date operators
 * instants (`filters.ts`). Each filter is read as the API reads one
 * (`readPropertyFilter`), on the project's clock, and asked of an events
 * list (`lists.ts`): of DuckDB in `filters.test.ts`, of DataFusion in
 * `filters-dialect.test.ts`.
 */

import type { Made, MadeGroup } from "./made.fixture.ts";
import { eventsList } from "./lists.ts";
import { type PropertyFilterInput, readPropertyFilter } from "./property.ts";
import type { BuildOptions, QueryPlan } from "./types.ts";
import { Zone } from "./zone.ts";

/** One of PostHog's cases: the events it reads, by name, and each filter with the rows kept. */
export interface FilterCase {
	/** Which of PostHog's rules it holds to. */
	rule: string;
	/** PostHog's test, with its parameters' name where it has them. */
	name: string;
	/** The events it reads. */
	event: string;
	/** The project's time zone: what a date in a filter is read in. */
	zone: string;
	/** Each filter as PostHog states it, and the events kept, by person: as PostHog's typed read keeps them. */
	asks: Array<[PropertyFilterInput, string[]]>;
}

/** When every event happened: the filters read their properties, not their time. */
const AT = "2026-03-20 12:00:00";
const WINDOW = { from: new Date("2026-03-01T00:00:00Z"), to: new Date("2026-04-01T00:00:00Z") };
/** When the filters are asked: no case's dates are relative to it. */
const NOW = Date.parse("2026-04-09T12:00:00Z");

/**
 * Values of a Boolean property: JSON booleans, their text, and what PostHog's
 * cast reads as neither, `toBool(transform(toString(x), ['true', 'false'],
 * [1, 0], NULL))`, which takes `true` and `false` to the letter.
 */
const BOOLEANS: Array<[string, unknown]> = [
	["bool_true", true],
	["bool_false", false],
	["text_true", "true"],
	["text_false", "false"],
	["text_True", "True"],
	["number_1", 1],
	["null", null],
	["missing", undefined],
];

/** Values of a property a number is asked of as text. `"0.0"` is not `'0'`: PostHog compares text. */
const NUMBERS: Array<[string, unknown]> = [
	["zero", 0],
	["text_zero", "0"],
	["one", 1],
	["text_one", "1"],
	["a", "a"],
	["text_zero_point_zero", "0.0"],
	["half", 0.5],
	["false", false],
	["empty", ""],
	["null", null],
	["missing", undefined],
];

/** `test_between_operators_treat_uncoercible_value_as_out_of_range`'s scores. */
const SCORES: Array<[string, unknown]> = [
	["score_50", 50],
	["score_500", 500],
	["score_abc", "abc"],
	["score_null", null],
	["score_str50", "50"],
	["score_nan", "NaN"],
	["score_missing", undefined],
];

const holding = (key: string, value: unknown): Record<string, unknown> =>
	value === undefined ? {} : { [key]: value };

/** Each value in an event's properties, its person's, and its group's, one event apiece. */
export const FILTER_EVENTS: Made[] = [
	...BOOLEANS.map(([person, value]) => ({
		person,
		event: "booleans",
		at: AT,
		properties: {
			...holding("boolean_prop", value),
			...holding("string_prop", value),
			...holding("unknown_prop", value),
		},
	})),
	...[...BOOLEANS, ["ungrouped"] as const].map(([person]) => ({
		person,
		event: "group_booleans",
		at: AT,
		...(person === "ungrouped" ? {} : { groups: { company: `b_${person}` } }),
	})),
	...NUMBERS.map(([person, value]) => ({
		person,
		event: "event_numbers",
		at: AT,
		properties: holding("prop", value),
	})),
	...NUMBERS.map(([person, value]) => ({
		person,
		event: "person_numbers",
		at: AT,
		person_properties: holding("prop", value),
	})),
	...[...NUMBERS, ["ungrouped"] as const].map(([person]) => ({
		person,
		event: "group_numbers",
		at: AT,
		...(person === "ungrouped" ? {} : { groups: { company: `n_${person}` } }),
	})),
	...(
		[
			["u1", "2026-03-19T10:00:00Z"],
			["u2", "2026-03-19T18:00:00Z"],
		] as const
	).map(([person, signedUp]) => ({
		person,
		event: "signup",
		at: AT,
		properties: { signup_dt: signedUp },
	})),
	...SCORES.map(([person, value]) => ({
		person,
		event: "scored",
		at: AT,
		properties: holding("score", value),
	})),
];

/** The groups the group cases' events are in, each of type `company`: PostHog's `group_type_index` 0. */
export const FILTER_GROUPS: MadeGroup[] = [
	...BOOLEANS.map(([person, value]) => ({
		type: "company",
		key: `b_${person}`,
		at: "2026-03-01",
		properties: holding("boolean_prop", value),
	})),
	...NUMBERS.map(([person, value]) => ({
		type: "company",
		key: `n_${person}`,
		at: "2026-03-01",
		properties: holding("prop", value),
	})),
];

const TRUE = ["bool_true", "text_true"];
const FALSE = ["bool_false", "text_false"];

/** A number asked of a property of each kind, with what PostHog's coercion compares it as. */
function numbersAsText(name: string, property: Omit<PropertyFilterInput, "value">): FilterCase {
	const ids = NUMBERS.map(([id]) => id);
	const zeros = ["zero", "text_zero"];
	return {
		rule: "a number asked of a String or untyped property is its text",
		name: `test_property_to_expr_numeric_value_on_string_property: ${name}`,
		event: `${name}_numbers`,
		zone: "UTC",
		asks: [
			// `prop = '0'`.
			[{ ...property, operator: "exact", value: 0 }, zeros],
			// `prop != '0'`, a missing property kept, as by every negative operator.
			[
				{ ...property, operator: "is_not", value: 0 },
				[...ids.filter((id) => !zeros.includes(id)), ...(name === "group" ? ["ungrouped"] : [])],
			],
			// `prop in ('0', '1')`.
			[{ ...property, operator: "exact", value: [0, 1] }, [...zeros, "one", "text_one"]],
			// `prop in ('0', 'a')`.
			[{ ...property, operator: "exact", value: [0, "a"] }, [...zeros, "a"]],
			// PostHog's `0.0` is `'0'`; sent as JSON, `0.0` is JavaScript's `0`.
			[{ ...property, operator: "exact", value: JSON.parse("0.0") as number }, zeros],
		],
	};
}

/** `test_is_date_operator_on_datetime_event_property` and `…_non_utc_team`: one filter apiece. */
function dates(
	zone: string,
	prefix: string,
	cases: Array<[string, string, "is_date_before" | "is_date_after", string[]]>,
): FilterCase[] {
	return cases.map(([name, value, operator, kept]) => ({
		rule: `a date asked of a date-time property, in ${zone}`,
		name: `${prefix}: ${name}`,
		event: "signup",
		zone,
		asks: [[{ type: "event", key: "signup_dt", operator, value }, kept]],
	}));
}

/** PostHog's cases, as Plovent asks them: each one's filters and the rows PostHog keeps. */
export const FILTER_CASES: FilterCase[] = [
	{
		rule: "a boolean asked of a Boolean property is its text",
		name: "test_property_to_expr_boolean",
		event: "booleans",
		zone: "UTC",
		asks: [
			// `properties.boolean_prop = true`, the property cast to a boolean.
			[{ type: "event", key: "boolean_prop", value: "true" }, TRUE],
			// `properties.string_prop = 'true'`.
			[{ type: "event", key: "string_prop", value: "true" }, TRUE],
			// `properties.boolean_prop = false`.
			[{ type: "event", key: "boolean_prop", value: "false" }, FALSE],
			// `properties.unknown_prop = 'true'`: no definition, so text.
			[{ type: "event", key: "unknown_prop", value: "true" }, TRUE],
			// A JSON `true` or `false`, not their text.
			[{ type: "event", key: "boolean_prop", value: true }, TRUE],
			[{ type: "event", key: "string_prop", value: true }, TRUE],
			[{ type: "event", key: "boolean_prop", value: false }, FALSE],
			[{ type: "event", key: "unknown_prop", value: true }, TRUE],
		],
	},
	{
		rule: "a boolean asked of a Boolean property is its text",
		name: "test_property_to_expr_group_booleans",
		event: "group_booleans",
		zone: "UTC",
		asks: [
			// `group_0.properties.boolean_prop = true`.
			[{ type: "group", group_type: "company", key: "boolean_prop", value: ["true"] }, TRUE],
		],
	},
	numbersAsText("person", { type: "person", key: "prop" }),
	numbersAsText("event", { type: "event", key: "prop" }),
	numbersAsText("group", { type: "group", group_type: "company", key: "prop" }),
	// u1 signed up at 2026-03-19T10:00:00Z, u2 at 18:00Z.
	...dates("UTC", "test_is_date_operator_on_datetime_event_property", [
		["is_date_before_iso_z", "2026-03-19T14:00:00Z", "is_date_before", ["u1"]],
		["is_date_before_mysql", "2026-03-19 14:00:00", "is_date_before", ["u1"]],
		["is_date_after_iso_z", "2026-03-19T14:00:00Z", "is_date_after", ["u2"]],
		["is_date_after_mysql", "2026-03-19 14:00:00", "is_date_after", ["u2"]],
		["is_date_before_date_only", "2026-03-20", "is_date_before", ["u1", "u2"]],
		["is_date_after_date_only", "2026-03-18", "is_date_after", ["u1", "u2"]],
	]),
	// In Los Angeles u1 signed up at 03:00 PDT, u2 at 11:00. An offset is its
	// own; a date-time without one is the project's wall clock, and a date its
	// midnight there.
	...dates("America/Los_Angeles", "test_is_date_operator_on_datetime_event_property_non_utc_team", [
		["la_is_date_before_iso_z", "2026-03-19T14:00:00Z", "is_date_before", ["u1"]],
		["la_is_date_after_iso_z", "2026-03-19T14:00:00Z", "is_date_after", ["u2"]],
		["la_is_date_before_mysql_local", "2026-03-19 07:00:00", "is_date_before", ["u1"]],
		["la_is_date_after_mysql_local", "2026-03-19 07:00:00", "is_date_after", ["u2"]],
		["la_is_date_before_mysql_late", "2026-03-19 14:00:00", "is_date_before", ["u1", "u2"]],
		["la_is_date_after_mysql_late", "2026-03-19 14:00:00", "is_date_after", []],
		["la_is_date_before_date_only", "2026-03-20", "is_date_before", ["u1", "u2"]],
		["la_is_date_after_date_only", "2026-03-18", "is_date_after", ["u1", "u2"]],
	]),
	// A score that is no number is out of range, as missing is; NaN is in
	// neither: its comparisons are false, and it is not missing.
	...(["not_between", "between"] as const).map((operator): FilterCase => ({
		rule: "a score that is no number is out of range, and NaN in neither",
		name: `test_between_operators_treat_uncoercible_value_as_out_of_range: ${operator}`,
		event: "scored",
		zone: "UTC",
		asks: [
			[
				{ type: "event", key: "score", operator, value: [0, 100] },
				operator === "between"
					? ["score_50", "score_str50"]
					: ["score_500", "score_missing", "score_abc", "score_null"],
			],
		],
	})),
];

/**
 * A case's filter, read as the API reads one on the project's clock, and
 * asked of an events list of the case's events: their distinct ids.
 */
export function filterPlan(
	c: FilterCase,
	filter: PropertyFilterInput,
	given: BuildOptions,
): QueryPlan {
	const clock = { now: NOW, weekStart: "sunday" as const, zone: Zone.of(c.zone) };
	return eventsList(
		{
			window: WINDOW,
			events: [c.event],
			filters: readPropertyFilter(filter, "filters[0]", clock),
			columns: [{ kind: "column", name: "distinct_id" }],
			order: "asc",
			limit: 100,
		},
		given,
	);
}

/** The persons of the events a list kept, in order: each distinct id is `d-` and its person. */
export function keptOf(rows: Array<Record<string, unknown>>): string[] {
	return rows.map((row) => String(row.c0).replace(/^d-/, "")).sort();
}
