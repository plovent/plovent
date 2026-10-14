/**
 * PostHog's property filters, as SQL. API.md §5.2 says what each operator
 * means; this is where it is made to.
 *
 * What holds for every one, as in PostHog (`posthog/hogql/property.py`):
 *
 * - **A property is its text.** A number is its digits and a boolean `true` or
 *   `false`, so `exact` with `13` matches `"13"` and `13` alike. The API turns
 *   every value into text before it arrives here.
 * - **A missing property fails every positive operator and passes every
 *   negative one**, and a JSON `null` is missing. The negative operators say
 *   so outright (`x IS NULL OR …`) rather than trusting NULL to fall the right
 *   way through an `OR`.
 * - **An empty string is set.**
 *
 * Where this differs from PostHog, deliberately:
 *
 * - `gt`, `gte`, `lt`, `lte` and `between` compare numbers, whatever the
 *   property's definition says: PostHog compares text unless it is told the
 *   property is numeric, and then `"10" > "9"` is false.
 * - The text operators match literally. PostHog hands `%` and `_` to `ILIKE`,
 *   where they are wildcards. Case is folded by the engine's `lower`, on both
 *   sides, so the two agree on what a letter's lower case is.
 *
 * A property ingest promoted to a column (`PROMOTED_PROPERTIES`) is read from
 * that column: the JSON holds nothing for it.
 */

import { PROMOTED_PROPERTIES, personKeyFor } from "@plovent/schema";
import {
	type ActionSpec,
	actionColumns,
	actionNames,
	actionProperties,
	CURRENT_URL,
	elementTextPattern,
	hrefSql,
	selectorSql,
	stepParts,
	tagPattern,
} from "./actions.ts";
import {
	type CohortFilter,
	type CohortPlan,
	type CohortReads,
	type CohortTables,
	cohortFilterSql,
	cohortScans,
	membersSql,
} from "./cohorts.ts";
import { type Dialect, type DialectName, literal, timestamp } from "./dialect.ts";
import { isVirtualRevenue, virtualColumn } from "./virtual-revenue.ts";
import { type SemverRange, SEMVER, VERSION_WIDTH, versionKey } from "./semver.ts";
import { SESSION_PROPERTIES } from "./session-properties.ts";
import type { Scan } from "./types.ts";

/**
 * `session`: one of PostHog's session properties, where a question joins
 * `sessions`. `group`: a property of the group the event is in, of a type,
 * as the group is now (`groups.ts`). `element`: what was clicked, read from
 * the elements chain: its `selector`, `tag_name`, `href` or each element's
 * `text` (`elementSql`). `event_metadata`: one of the event's own columns,
 * as PostHog's: `event`, `timestamp`, `distinct_id`, `person_id`,
 * `person_mode`, or `$group_N`, its key in a group type (`group_type`
 * naming the type). `person_metadata`: `created_at`, when the event's person
 * was first seen. `log_entry`: a recording's console line, its `level` or
 * `message`, read from the console lines row `RowContext.events` names
 * (`recordings.ts`). `log`, `log_attribute` and `log_resource_attribute`:
 * an OpenTelemetry log record's column, attribute or resource attribute,
 * read from the logs row `RowContext.events` names (`logs.ts`). `span`,
 * `span_attribute` and `span_resource_attribute`: a span's, the same way,
 * from the spans row it names (`traces.ts`).
 */
export type PropertyType =
	| "event"
	| "person"
	| "session"
	| "group"
	| "element"
	| "event_metadata"
	| "person_metadata"
	| "log_entry"
	| "log"
	| "log_attribute"
	| "log_resource_attribute"
	| "span"
	| "span_attribute"
	| "span_resource_attribute";

export interface Property {
	type: PropertyType;
	key: string;
	/** A group property's type, by name: what the events' `groups` and the groups table call it. */
	group_type?: string;
}

/** The operators that compare text, each with one value or more. */
export type TextOperator =
	| "icontains"
	| "not_icontains"
	| "starts_with"
	| "not_starts_with"
	| "ends_with"
	| "not_ends_with"
	| "regex"
	| "not_regex";

/** The semver operators that compare with one version. */
export type SemverOperator =
	| "semver_eq"
	| "semver_neq"
	| "semver_gt"
	| "semver_gte"
	| "semver_lt"
	| "semver_lte";

export type PropertyFilter = Property &
	/**
	 * `numeric`: compared as numbers, every value being one, as PostHog
	 * compares a log attribute whose filter values all read as floats.
	 */
	(
		| { operator: "exact" | "is_not"; value: string[]; numeric?: boolean }
		/** Any of the values holds; for a negative operator, none of them. */
		| { operator: TextOperator; value: string[] }
		| { operator: "gt" | "gte" | "lt" | "lte"; value: number }
		| { operator: "between" | "not_between"; value: [number, number] }
		| { operator: "is_set" | "is_not_set" }
		/** `value` is epoch milliseconds on a whole second: PostHog compares to the second. */
		| { operator: "is_date_before" | "is_date_after" | "is_date_exact"; value: number }
		/** `value` is a version's three numbers (`semver.ts`). */
		| { operator: SemverOperator; value: [string, string, string] }
		/** From the first version, up to and not including the second. */
		| { operator: SemverRange; value: [[string, string, string], [string, string, string]] }
		/**
		 * PostHog's: the property and `value` each cleaned by `cleaning`, the
		 * project's path cleaning filters in turn, then equal.
		 */
		| {
				operator: "is_cleaned_path_exact";
				value: string;
				cleaning: ReadonlyArray<{ regex: string; alias: string }>;
		  }
	);

/**
 * An event that is the action (`actions.ts`): what a series, step or entity
 * names an action by, as a filter on every event.
 */
export interface ActionFilter {
	type: "action";
	action: ActionSpec;
}

/**
 * Where an expression's events row stands in its SQL (`SqlExpression`):
 * replaced with the row's alias, such as `e.`, where it is used.
 */
export const EXPRESSION_ROW = "\u0000e.";

/**
 * An expression in this API's SQL, made SQL over one events row by
 * `@plovent/sql`'s `compileExpression`: its columns read through
 * `EXPRESSION_ROW`.
 */
export interface SqlExpression {
	/** Its SQL in each dialect, whose JSON functions differ. */
	sql: Record<DialectName, string>;
	/** The events table's columns it reads. */
	columns: string[];
}

/** PostHog's `hogql` filter, in this API's SQL: a boolean over the event. */
export interface SqlFilter {
	type: "sql";
	expression: SqlExpression;
}

export type FilterNode =
	| PropertyFilter
	| CohortFilter
	| ActionFilter
	| SqlFilter
	| { any: FilterNode[] }
	| { all: FilterNode[] };

/** An expression's SQL over the events row `events`, an alias with its dot or none. */
export function expressionSql(expression: SqlExpression, events: string, dialect: Dialect): string {
	return expression.sql[dialect.name].replaceAll(EXPRESSION_ROW, events);
}

/** Where an events row's columns are, for SQL that reads one. */
export interface RowContext {
	dialect: Dialect;
	/** The events table's alias with its dot, such as `e.`; empty for none. */
	events: string;
	/**
	 * Person properties as the persons table holds them now, such as
	 * `p.properties`. Absent: as the event saw them, from its snapshot.
	 */
	current?: string;
	/** The key of the person a row is now, such as `PERSON`: what a cohort filter tests. */
	person?: string;
	/**
	 * The person's revenue and MRR now, PostHog's `$virt_revenue` and
	 * `$virt_mrr`, as SQL decimals, where the row has them joined. Absent: a
	 * filter on one tests whether the person is among those it holds for.
	 */
	revenue?: { revenue: string; mrr: string };
	/** The tables a cohort filter reads its people from. */
	tables?: CohortTables;
	/** The joined sessions row's alias with its dot, such as `s.`: for session properties. */
	session?: string;
	/** Each joined group type's alias with its dot, by name: for group properties (`groups.ts`). */
	groups?: ReadonlyMap<string, string>;
	/**
	 * Where filters stand in a select list, as a funnel's steps do: R2 SQL
	 * runs `IN (SELECT …)` only in a WHERE, so each cohort is joined instead,
	 * and tested by its column. Absent: tested by `IN`.
	 */
	joins?: CohortJoins;
}

/**
 * The cohorts a query's filters test by joining them: each cohort once, as a
 * derived table of its people's keys, left joined on the person a row is.
 * One row per person at most, so a join adds no rows.
 */
export class CohortJoins {
	private readonly person: string;
	private readonly tables: CohortTables;
	private readonly joined: Array<{ alias: string; members: string; plan: CohortPlan }> = [];

	constructor(person: string, tables: CohortTables) {
		this.person = person;
		this.tables = tables;
	}

	/** A cohort filter, as a test of its join's column. */
	test(filter: CohortFilter): string {
		const members = membersSql(filter.plan, this.tables, filterSql);
		let join = this.joined.find((j) => j.members === members);
		if (!join) {
			join = { alias: `c${this.joined.length}`, members, plan: filter.plan };
			this.joined.push(join);
		}
		return `${join.alias}.key IS ${filter.not_in ? "" : "NOT "}NULL`;
	}

	/** The joins, to follow the one that gives the person. */
	sql(): string {
		return this.joined
			.map(
				(j) => `
    LEFT JOIN (${j.members}) ${j.alias} ON ${j.alias}.key = ${this.person}`,
			)
			.join("");
	}

	/** What one reading of the joins scans. */
	scans(): Scan[] {
		return this.joined.flatMap((j) => cohortScans(j.plan, this.tables, COHORT_READS));
	}
}

/** The column a promoted event property lives in, if it is one. */
export function promotedColumnOf(property: Property): string | null {
	// Only the map's own keys: a property may be named `toString`.
	if (property.type !== "event" || !Object.hasOwn(PROMOTED_PROPERTIES, property.key)) return null;
	return PROMOTED_PROPERTIES[property.key] ?? null;
}

/**
 * A revenue amount as text, as PostHog's decimals read: `350.42`, its
 * trailing zeros dropped, and `0` for none.
 */
export function revenueText(amount: string): string {
	return `rtrim(rtrim(CAST(${amount} AS VARCHAR), '0'), '.')`;
}

/**
 * A filter on a person's `$virt_revenue` or `$virt_mrr`, as a cohort of
 * those it holds for: their revenue is joined where people are listed, as a
 * cohort's people are (`cohorts.ts`), and a row's person tested by it.
 */
function revenueCohort(filter: PropertyFilter): CohortFilter {
	return {
		type: "cohort",
		not_in: false,
		plan: { conditions: { person: filter, negated: false } },
	};
}

/** Whether a filter is on a person's revenue or MRR now. */
const personRevenueFilter = (node: FilterNode): node is PropertyFilter =>
	"type" in node && node.type === "person" && "key" in node && isVirtualRevenue(node.key);

/** A property's value as text, null when it is missing. */
export function propertyText(property: Property, row: RowContext): string {
	if (property.type === "person" && isVirtualRevenue(property.key)) {
		if (!row.revenue) throw new Error(`${property.key} needs the person's revenue joined`);
		return revenueText(row.revenue[virtualColumn(property.key)]);
	}
	const time = timeColumnOf(property, row);
	if (time !== null) return `CAST(${time} AS VARCHAR)`;
	if (property.type === "log_entry") return `${row.events}${property.key}`;
	if (property.type === "log") return `${row.events}${property.key}`;
	if (property.type === "log_attribute") {
		return row.dialect.jsonText(`${row.events}attributes`, literal(property.key));
	}
	if (property.type === "log_resource_attribute") {
		return row.dialect.jsonText(`${row.events}resource_attributes`, literal(property.key));
	}
	if (property.type === "span") {
		const column = `${row.events}${property.key}`;
		return SPAN_NUMBERS.has(property.key) ? `CAST(${column} AS VARCHAR)` : column;
	}
	if (property.type === "span_attribute") {
		return row.dialect.jsonText(`${row.events}attributes`, literal(property.key));
	}
	if (property.type === "span_resource_attribute") {
		return row.dialect.jsonText(`${row.events}resource_attributes`, literal(property.key));
	}
	if (property.type === "event_metadata") {
		// PostHog's `$group_N`: '' where the event is in no group of the type.
		if (property.group_type !== undefined) {
			return `coalesce(${row.dialect.jsonText(`${row.events}groups`, literal(property.group_type))}, '')`;
		}
		return `${row.events}${property.key}`;
	}
	if (property.type === "element") {
		if (property.key !== "href") throw new Error(`An element's ${property.key} is no one text`);
		return hrefSql(`coalesce(${row.events}elements_chain, '')`, row.dialect);
	}
	if (property.type === "session") {
		if (row.session === undefined) throw new Error("A session property needs the sessions joined");
		const field = Object.hasOwn(SESSION_PROPERTIES, property.key)
			? SESSION_PROPERTIES[property.key]
			: undefined;
		if (!field) return "CAST(NULL AS VARCHAR)";
		const column = `${row.session}${field.column}`;
		if (field.kind === "text") return column;
		if (field.kind === "flag") return `CASE ${column} WHEN 1 THEN 'true' WHEN 0 THEN 'false' END`;
		return `CAST(${column} AS VARCHAR)`;
	}
	if (property.type === "group") {
		const alias = row.groups?.get(property.group_type ?? "");
		if (alias === undefined) throw new Error(`The group type ${property.group_type} is not joined`);
		// PostHog's `$group_key`: the group's own key, from its row.
		if (property.key === GROUP_KEY) return `${alias}key`;
		// PostHog's `$virt_revenue` and `$virt_mrr`: the group's, joined with it (`groups.ts`).
		if (isVirtualRevenue(property.key))
			return revenueText(`${alias}${virtualColumn(property.key)}`);
		return row.dialect.jsonText(`${alias}properties`, literal(property.key));
	}
	const column = promotedColumnOf(property);
	if (column) return `${row.events}${column}`;
	const json =
		property.type === "event"
			? `${row.events}properties`
			: (row.current ?? `${row.events}person_properties`);
	return row.dialect.jsonText(json, literal(property.key));
}

/** PostHog's `$group_key`: the key of the group a group property is of. */
export const GROUP_KEY = "$group_key";

/** A span's columns that are numbers: read as their digits, as every property is its text. */
const SPAN_NUMBERS: ReadonlySet<string> = new Set([
	"kind",
	"status_code",
	"duration_nanos",
	"trace_flags",
]);

/** A property's value as a number: null when missing or not a number. */
export function propertyNumber(property: Property, row: RowContext): string {
	return `try_cast(${propertyText(property, row)} AS DOUBLE)`;
}

/** The events table's columns a property is read from. */
export function propertyColumns(property: Property, row: Pick<RowContext, "current">): string[] {
	if (property.type === "session") return [];
	if (property.type === "log_entry" || property.type === "log" || property.type === "span") {
		return [property.key];
	}
	if (property.type === "log_attribute" || property.type === "span_attribute")
		return ["attributes"];
	if (property.type === "log_resource_attribute" || property.type === "span_resource_attribute") {
		return ["resource_attributes"];
	}
	if (property.type === "element") return ["elements_chain"];
	if (property.type === "person_metadata") return ["person_created_at"];
	if (property.type === "event_metadata") {
		if (property.group_type !== undefined) return ["groups"];
		// The person, by its key: read whatever else is.
		return property.key === "person_id" ? [] : [property.key];
	}
	// The event's key in the group type, which its group is joined on.
	if (property.type === "group") return ["groups"];
	const column = promotedColumnOf(property);
	if (column) return [column];
	if (property.type === "event") return ["properties"];
	// The person's revenue is joined by their key, which every row reads.
	if (isVirtualRevenue(property.key)) return [];
	return row.current ? [] : ["person_properties"];
}

const NUMBER_OPS = { gt: ">", gte: ">=", lt: "<", lte: "<=" } as const;

const SEMVER_OPS = {
	semver_eq: "=",
	semver_neq: "<>",
	semver_gt: ">",
	semver_gte: ">=",
	semver_lt: "<",
	semver_lte: "<=",
} as const;

/** One filter, as a SQL boolean over an events row. */
function one(filter: PropertyFilter, row: RowContext): string {
	if (filter.type === "element" && filter.key !== "href") return elementSql(filter, row);
	if (filter.type === "event_metadata" && filter.key === "person_id")
		return personIdSql(filter, row);
	const x = propertyText(filter, row);
	const lower = (text: string) => `lower(${literal(text)})`;
	const missingOr = (condition: string) => `(${x} IS NULL OR ${condition})`;
	// Any value holds; for a negative operator, each value's negation does.
	const each = (values: string[], test: (value: string) => string, negative = false) =>
		values.length === 1
			? test(values[0] as string)
			: `(${values.map(test).join(negative ? " AND " : " OR ")})`;
	if ((filter.operator === "exact" || filter.operator === "is_not") && filter.numeric) {
		const n = `try_cast(${x} AS DOUBLE)`;
		const values = filter.value.map((value) => number(Number(value)));
		const among = values.length === 1 ? `= ${values[0]}` : `IN (${values.join(", ")})`;
		const apart = values.length === 1 ? `<> ${values[0]}` : `NOT IN (${values.join(", ")})`;
		// Not a number is missing: no match, and no exclusion.
		return filter.operator === "exact" ? `${n} ${among}` : `(${n} IS NULL OR ${n} ${apart})`;
	}
	switch (filter.operator) {
		case "exact":
			return filter.value.length === 1
				? `${x} = ${literal(filter.value[0] as string)}`
				: `${x} IN (${filter.value.map(literal).join(", ")})`;
		case "is_not":
			return missingOr(
				filter.value.length === 1
					? `${x} <> ${literal(filter.value[0] as string)}`
					: `${x} NOT IN (${filter.value.map(literal).join(", ")})`,
			);
		case "icontains":
			return each(filter.value, (v) => `strpos(lower(${x}), ${lower(v)}) > 0`);
		case "not_icontains":
			return missingOr(each(filter.value, (v) => `strpos(lower(${x}), ${lower(v)}) = 0`, true));
		case "starts_with":
			return each(filter.value, (v) => `starts_with(lower(${x}), ${lower(v)})`);
		case "not_starts_with":
			return missingOr(
				each(filter.value, (v) => `NOT starts_with(lower(${x}), ${lower(v)})`, true),
			);
		case "ends_with":
			return each(filter.value, (v) => `ends_with(lower(${x}), ${lower(v)})`);
		case "not_ends_with":
			return missingOr(each(filter.value, (v) => `NOT ends_with(lower(${x}), ${lower(v)})`, true));
		// ClickHouse's `.` matches a line break, as PostHog's regex runs on it.
		case "regex":
			return each(filter.value, (v) => row.dialect.regex(x, literal(`(?s)${v}`)));
		case "not_regex":
			return missingOr(
				each(filter.value, (v) => `NOT ${row.dialect.regex(x, literal(`(?s)${v}`))}`, true),
			);
		// Only a version compares: PostHog gates each comparison on one.
		case "semver_eq":
		case "semver_neq":
		case "semver_gt":
		case "semver_gte":
		case "semver_lt":
		case "semver_lte":
			return `(${versionGate(x, row)} AND ${versionKeySql(x)} ${SEMVER_OPS[filter.operator]} ${literal(versionKey(filter.value))})`;
		case "semver_tilde":
		case "semver_caret":
		case "semver_wildcard": {
			const key = versionKeySql(x);
			const [from, to] = filter.value;
			return `(${versionGate(x, row)} AND ${key} >= ${literal(versionKey(from))} AND ${key} < ${literal(versionKey(to))})`;
		}
		case "gt":
		case "gte":
		case "lt":
		case "lte":
			return `${propertyNumber(filter, row)} ${NUMBER_OPS[filter.operator]} ${number(filter.value)}`;
		case "between": {
			const [low, high] = filter.value;
			return `${propertyNumber(filter, row)} BETWEEN ${number(low)} AND ${number(high)}`;
		}
		case "not_between": {
			// Not a number is not between, as missing is: both pass. `NaN` is
			// in neither, as in PostHog, where every comparison with it is
			// false; DuckDB and DataFusion order it above every number.
			const n = propertyNumber(filter, row);
			const [low, high] = filter.value;
			return `(${n} IS NULL OR (NOT isnan(${n}) AND ${n} NOT BETWEEN ${number(low)} AND ${number(high)}))`;
		}
		case "is_set":
			return `${x} IS NOT NULL`;
		case "is_not_set":
			return `${x} IS NULL`;
		case "is_cleaned_path_exact": {
			const clean = (text: string) =>
				filter.cleaning.reduce(
					(cleaned, rule) => row.dialect.replaceAll(cleaned, rule.regex, rule.alias),
					text,
				);
			return `${clean(x)} = ${clean(literal(filter.value))}`;
		}
		case "is_date_before":
		case "is_date_after":
		case "is_date_exact": {
			// PostHog compares at DateTime's precision, the second: before T is
			// below T, after T is from T's next second, exact is within T's.
			const at = timeColumnOf(filter, row) ?? row.dialect.parseTime(x);
			const second = new Date(filter.value);
			const next = new Date(filter.value + 1000);
			if (filter.operator === "is_date_before") return `${at} < ${timestamp(second)}`;
			if (filter.operator === "is_date_after") return `${at} >= ${timestamp(next)}`;
			return `(${at} >= ${timestamp(second)} AND ${at} < ${timestamp(next)})`;
		}
	}
}

/**
 * The event's person, by `person_id`: PostHog's is the person each event is
 * now, through its overrides, as `RowContext.person` is, by the key folded
 * from the id (`personKeyFor`). A person's id is always set.
 */
function personIdSql(filter: PropertyFilter, row: RowContext): string {
	if (filter.operator === "is_set") return "TRUE";
	if (filter.operator === "is_not_set") return "FALSE";
	const ids = "value" in filter ? (filter.value as string[]) : [];
	const keys = ids.map((id) => literal(personKeyFor(id)));
	const person = row.person ?? `${row.events}person_key`;
	const among = keys.length === 1 ? `= ${keys[0]}` : `IN (${keys.join(", ")})`;
	const apart = keys.length === 1 ? `<> ${keys[0]}` : `NOT IN (${keys.join(", ")})`;
	return `${person} ${filter.operator === "is_not" ? apart : among}`;
}

/**
 * A column that is a time, where a date filter reads one: the event's
 * `timestamp`, and when its person was first seen — as PostHog stamps a
 * personless event's, 1970-01-01T00:00:05Z. Null for a property, which is
 * text.
 */
function timeColumnOf(property: Property, row: RowContext): string | null {
	if (property.type === "event_metadata" && property.key === "timestamp") {
		return `${row.events}timestamp`;
	}
	if (property.type === "person_metadata") {
		return `coalesce(${row.events}person_created_at, ${timestamp(new Date(5000))})`;
	}
	return null;
}

/** The negative text operators: each asks that a text not be so. */
const NEGATIVE = new Set([
	"is_not",
	"not_icontains",
	"not_starts_with",
	"not_ends_with",
	"not_regex",
]);

/**
 * An element filter, as PostHog's `property_to_expr` reads one over the
 * elements chain: a selector or tag the chain has (`exact`, any of the
 * values) or has not (`is_not`, none of them); or each element's text, any
 * of which must hold — for a negative operator, any of which must not, so a
 * chain with no text passes none. `is_set` asks for a text. An `href` is the
 * chain's first, compared as any property is (`propertyText`).
 */
function elementSql(filter: PropertyFilter, row: RowContext): string {
	const chain = `coalesce(${row.events}elements_chain, '')`;
	const values = "value" in filter ? (filter.value as string[]) : [];
	const joined = (tests: string[], by: "AND" | "OR") =>
		tests.length === 1 ? (tests[0] as string) : `(${tests.join(` ${by} `)})`;
	if (filter.key === "selector" || filter.key === "tag_name") {
		const found = (value: string) =>
			filter.key === "selector"
				? selectorSql(value, chain, row.dialect)
				: row.dialect.regex(chain, literal(tagPattern(value)));
		return filter.operator === "is_not"
			? joined(
					values.map((value) => `NOT ${found(value)}`),
					"AND",
				)
			: joined(values.map(found), "OR");
	}
	if (filter.operator === "is_set") return row.dialect.anyText(chain, "");
	if (filter.operator === "is_not_set") return "FALSE";
	const operator = filter.operator as TextOperator | "exact" | "is_not";
	const negative = NEGATIVE.has(operator);
	const tests = values.map((value) =>
		row.dialect.anyText(chain, elementTextPattern(operator, value), negative),
	);
	return joined(tests, negative ? "AND" : "OR");
}

/** Whether a text is a version, as PostHog's semver operators require: false when missing. */
function versionGate(x: string, row: RowContext): string {
	return `${x} IS NOT NULL AND ${row.dialect.regex(x, literal(SEMVER))}`;
}

/**
 * A version's key, from its text (`semver.ts`): its three numbers, each
 * padded to the same width, so keys compare as PostHog's `sortableSemver`
 * arrays do. Only a version's means anything.
 */
function versionKeySql(x: string): string {
	const number = (n: number) =>
		`lpad(regexp_replace(${x}, ${literal(SEMVER)}, ${literal(`\\${n}`)}), ${VERSION_WIDTH}, '0')`;
	return `concat(${number(1)}, ${number(2)}, ${number(3)})`;
}

/** A number as SQL: never exponent notation, which not every engine reads. */
function number(value: number): string {
	if (!Number.isFinite(value)) throw new Error(`not a finite number: ${value}`);
	if (Number.isInteger(value) && Math.abs(value) < 1e15) return String(value);
	return `CAST(${literal(String(value))} AS DOUBLE)`;
}

/** A filter tree, as one SQL boolean over an events row. */
export function filterSql(node: FilterNode, row: RowContext): string {
	if ("any" in node) {
		if (node.any.length === 1) return filterSql(node.any[0] as FilterNode, row);
		return `(${node.any.map((child) => filterSql(child, row)).join(" OR ")})`;
	}
	if ("all" in node) {
		if (node.all.length === 1) return filterSql(node.all[0] as FilterNode, row);
		return `(${node.all.map((child) => filterSql(child, row)).join(" AND ")})`;
	}
	if (node.type === "cohort") {
		return row.joins ? row.joins.test(node) : cohortFilterSql(node, row, filterSql);
	}
	// A person's revenue now, where the row has it joined; a cohort of those it holds for where not.
	if (personRevenueFilter(node) && !row.revenue) {
		const cohort = revenueCohort(node);
		return row.joins ? row.joins.test(cohort) : cohortFilterSql(cohort, row, filterSql);
	}
	if (node.type === "action") return actionSql(node.action, row);
	// Missing, or not comparable, is no match.
	if (node.type === "sql")
		return `coalesce((${expressionSql(node.expression, row.events, row.dialect)}), FALSE)`;
	return one(node, row);
}

/** PostHog's `action_to_expr`: any of the action's steps, each all it holds; no steps, every event. */
function actionSql(action: ActionSpec, row: RowContext): string {
	if (action.steps.length === 0) return "TRUE";
	const url = propertyText(CURRENT_URL, row);
	const steps = action.steps.map((step) => {
		const parts = stepParts(step, row.events, url, row.dialect);
		if (step.properties) parts.push(filterSql(step.properties, row));
		if (parts.length === 0) return "TRUE";
		return parts.length === 1 ? (parts[0] as string) : `(${parts.join(" AND ")})`;
	});
	return steps.length === 1 ? (steps[0] as string) : `(${steps.join(" OR ")})`;
}

/** Every property a filter tree reads of a row: a cohort filter reads none but the person. */
export function filterProperties(node: FilterNode | undefined): Property[] {
	if (!node) return [];
	if ("any" in node) return node.any.flatMap(filterProperties);
	if ("all" in node) return node.all.flatMap(filterProperties);
	if (node.type === "cohort" || node.type === "sql") return [];
	if (node.type === "action") {
		const { action } = node;
		return [
			...actionProperties(action),
			...action.steps.flatMap((step) => filterProperties(step.properties)),
		];
	}
	return [
		{
			type: node.type,
			key: node.key,
			...(node.group_type === undefined ? {} : { group_type: node.group_type }),
		},
	];
}

/**
 * The events table's columns a filter tree reads: its properties', and an
 * action's own, its event and the element clicked.
 */
export function filterColumns(
	node: FilterNode | undefined,
	row: Pick<RowContext, "current">,
): string[] {
	const columns = new Set(
		filterProperties(node).flatMap((property) => propertyColumns(property, row)),
	);
	for (const action of filterActions(node))
		for (const column of actionColumns(action)) columns.add(column);
	for (const expression of filterExpressions(node))
		for (const column of expression.columns) columns.add(column);
	return [...columns];
}

/**
 * The cohort filters in a filter tree, an action's steps' among them; and a
 * filter on a person's revenue now, which is one of the people it holds for.
 */
export function filterCohorts(node: FilterNode | undefined): CohortFilter[] {
	if (!node) return [];
	if ("any" in node) return node.any.flatMap(filterCohorts);
	if ("all" in node) return node.all.flatMap(filterCohorts);
	if (node.type === "action")
		return node.action.steps.flatMap((step) => filterCohorts(step.properties));
	if (personRevenueFilter(node)) return [revenueCohort(node)];
	return node.type === "cohort" ? [node] : [];
}

/**
 * Whether a filter tree tests the person each row is now: a cohort filter,
 * or the event's `person_id`. A builder joins the person where one does.
 */
export function filterReadsPerson(node: FilterNode | undefined): boolean {
	if (filterCohorts(node).length > 0) return true;
	const tested = (n: FilterNode | undefined): boolean => {
		if (!n) return false;
		if ("any" in n) return n.any.some(tested);
		if ("all" in n) return n.all.some(tested);
		if (n.type === "action") return n.action.steps.some((step) => tested(step.properties));
		return (
			n.type === "event_metadata" &&
			n.key === "person_id" &&
			n.operator !== "is_set" &&
			n.operator !== "is_not_set"
		);
	};
	return tested(node);
}

/** The SQL expressions in a filter tree, an action's steps' among them. */
export function filterExpressions(node: FilterNode | undefined): SqlExpression[] {
	if (!node) return [];
	if ("any" in node) return node.any.flatMap(filterExpressions);
	if ("all" in node) return node.all.flatMap(filterExpressions);
	if (node.type === "action")
		return node.action.steps.flatMap((step) => filterExpressions(step.properties));
	return node.type === "sql" ? [node.expression] : [];
}

/** The actions in a filter tree. */
export function filterActions(node: FilterNode | undefined): ActionSpec[] {
	if (!node) return [];
	if ("any" in node) return node.any.flatMap(filterActions);
	if ("all" in node) return node.all.flatMap(filterActions);
	return node.type === "action" ? [node.action] : [];
}

/**
 * A scan's `names`: the event's, or, for any event, those its filters keep
 * to; none where any event can be read.
 */
export function namedScan(
	event: string | null,
	filters: FilterNode | undefined,
): { names?: string[] } {
	const names = event === null ? filterNames(filters) : [event];
	return names ? { names } : {};
}

/**
 * A series' or entity's filters, its actions apart from the rest. Its action
 * is what its event is: a first-time math takes the first of it, as PostHog
 * takes the first of its `event_or_action_filter`, where it would an event
 * name's. Only an action that must hold, alone or among all that must, is.
 */
export function actionsApart(node: FilterNode | undefined): {
	actions?: FilterNode;
	rest?: FilterNode;
} {
	if (!node) return {};
	if ("type" in node && node.type === "action") return { actions: node };
	if (!("all" in node)) return { rest: node };
	const isAction = (child: FilterNode) => "type" in child && child.type === "action";
	const actions = allOf(...node.all.filter(isAction));
	const rest = allOf(...node.all.filter((child) => !isAction(child)));
	return { ...(actions ? { actions } : {}), ...(rest ? { rest } : {}) };
}

/**
 * The event names a filter tree keeps rows to, for a scan to prune by; null
 * when any event can pass. An action keeps to its steps' names, and the
 * event's own name, `exact`, to its values.
 */
export function filterNames(node: FilterNode | undefined): string[] | null {
	if (!node) return null;
	if ("any" in node) {
		const each = node.any.map(filterNames);
		if (each.some((names) => names === null)) return null;
		return [...new Set(each.flatMap((names) => names ?? []))];
	}
	if ("all" in node) {
		let kept: string[] | null = null;
		for (const names of node.all.map(filterNames)) {
			if (names === null) continue;
			kept = kept === null ? names : kept.filter((name) => names.includes(name));
		}
		return kept;
	}
	if (node.type === "action") return actionNames(node.action);
	if (
		node.type === "event_metadata" &&
		node.key === "event" &&
		node.operator === "exact" &&
		!node.numeric
	) {
		return [...new Set(node.value)];
	}
	return null;
}

/**
 * What one reading of a filter tree's cohorts scans, beside its rows: none
 * without a cohort filter. A builder adds it wherever it counts a reading of
 * the rows the filter is on.
 */
export function filterScans(node: FilterNode | undefined, tables: CohortTables): Scan[] {
	return filterCohorts(node).flatMap((filter) => cohortScans(filter.plan, tables, COHORT_READS));
}

/** What a cohort's behaviours read of their events: by the same rules as any filter. */
const COHORT_READS: CohortReads = {
	columns: (node) => filterColumns(node, {}),
	names: (node) => filterNames(node),
};

/** Filters that must all hold, as one node: none is `undefined`. */
export function allOf(...nodes: Array<FilterNode | undefined>): FilterNode | undefined {
	const present = nodes.filter((node): node is FilterNode => node !== undefined);
	if (present.length === 0) return undefined;
	if (present.length === 1) return present[0];
	return { all: present };
}
