/**
 * A destination's filters compiled to Hog, as PostHog compiles them
 * (`posthog/cdp/filters.py` at `6e7cc9f`): the project's test-account
 * filters AND the global property filters AND (event₁ OR event₂ OR action₁
 * …), each event or action AND its own properties. Property filters become
 * expressions as HogQL's `property_to_expr` makes them
 * (`posthog/hogql/property.py`), actions as `action_to_expr` does; the result
 * is checked against what the filter runtime provides
 * (`filter-globals.json`, PostHog's own) and compiled.
 *
 * An internal destination's filters compile as events' do: the internal
 * event's name, and its properties. What plovent has no use for is left out:
 * data warehouse sources, the nested properties of PostHog's own internal
 * events (an activity log entry's), and property types that only exist in
 * ClickHouse (sessions, recordings, logs, spans, revenue). Those fail as
 * they would there, or say they are not supported here.
 */

import { type Bytecode, createBytecode, type Expr, HogContext, parseExpr } from "@plovent/hog";
import { parseSelector, selectorRegex } from "@plovent/query";
import RUNTIME from "./filter-globals.json" with { type: "json" };
import type { HogFunctionFilters } from "./types.ts";

/** What the filter runtime provides: its globals, and its functions' arities. */
export const FILTER_GLOBALS = new Set<string>([...RUNTIME.roots, ...RUNTIME.callables]);
export const FILTER_FUNCTIONS: Record<string, [number, number | null]> = Object.fromEntries(
	Object.entries(RUNTIME.functions).map(([name, arity]) => [
		name,
		[arity[0] as number, (arity[1] ?? null) as number | null],
	]),
);
/** What an input template may read, and call. */
export const TEMPLATE_GLOBALS = new Set<string>(RUNTIME.template_roots);
export const TEMPLATE_CALLABLES = new Set<string>(RUNTIME.callables);
export const RUNTIME_CONTRACT: string = RUNTIME.contract;

export type PropertyDefinitionType = "Numeric" | "String" | "Boolean" | "DateTime";

/** A step of an action, as PostHog stores it. */
export interface ActionStep {
	event?: string | null;
	url?: string | null;
	url_matching?: "contains" | "regex" | "exact" | null;
	tag_name?: string | null;
	text?: string | null;
	text_matching?: "contains" | "regex" | "exact" | null;
	href?: string | null;
	href_matching?: "contains" | "regex" | "exact" | null;
	selector?: string | null;
	properties?: unknown[] | null;
}

export interface CohortDefinition {
	id: number;
	name: string;
	is_static: boolean;
	filters: { properties?: unknown } | null;
}

/** What compiling a project's filters reads of it. */
export interface FilterContext {
	actions: Map<number, { steps: ActionStep[] }>;
	/** The project's `test_account_filters`. */
	testAccountFilters?: unknown[];
	cohort?: (id: number) => CohortDefinition | null;
	/** A property's known type, which decides how a value compares; undefined for none. */
	propertyType?: (
		type: "event" | "person" | "group",
		key: string,
		groupTypeIndex?: number,
	) => PropertyDefinitionType | undefined;
	/** Where an `IS_DATE_*` filter's relative date is resolved, e.g. `-7d`. */
	timezone?: string;
	now?: number;
}

export class FilterError extends Error {
	override name = "FilterError";
}

// ---- AST helpers -----------------------------------------------------------

const constant = (value: unknown): Expr => {
	if (typeof value === "number" && !Number.isInteger(value))
		return { node: "Constant", value, float: true };
	return { node: "Constant", value: value as string | number | boolean | null };
};
const field = (...chain: (string | number)[]): Expr => ({ node: "Field", chain });
const call = (name: string, ...args: Expr[]): Expr => ({ node: "Call", name, args });
const compare = (
	op: Extract<Expr, { node: "CompareOperation" }>["op"],
	left: Expr,
	right: Expr,
): Expr => ({
	node: "CompareOperation",
	op,
	left,
	right,
});
const and = (exprs: Expr[]): Expr => ({ node: "And", exprs });
const or = (exprs: Expr[]): Expr => ({ node: "Or", exprs });
const not = (expr: Expr): Expr => ({ node: "Not", expr });

function combine(exprs: Expr[]): Expr {
	if (exprs.length === 0) return constant(true);
	if (exprs.length === 1) return exprs[0] as Expr;
	return and(exprs);
}

/** `parse_expr(source, {name: expr})`: placeholders replaced. */
function template(source: string, placeholders: Record<string, Expr>): Expr {
	const replace = (node: unknown): unknown => {
		if (Array.isArray(node)) return node.map(replace);
		if (node === null || typeof node !== "object") return node;
		const record = node as Record<string, unknown>;
		if (record.node === "Placeholder") {
			const inner = record.expr as Expr;
			if (
				inner.node === "Field" &&
				inner.chain.length === 1 &&
				String(inner.chain[0]) in placeholders
			) {
				return placeholders[String(inner.chain[0])];
			}
		}
		return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, replace(value)]));
	};
	return replace(parseExpr(source)) as Expr;
}

// ---- Values ----------------------------------------------------------------

const GROUP_KEY_PATTERN = /^\$group_[0-4]$/;
const GROUP_KEY_PROPERTY = "$group_key";
const PERSON_METADATA_FIELDS = new Set(["created_at"]);
const STRICT_SEMVER_REGEX = String.raw`^\s*v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:[-+][^\s]*)?\s*$`;

/** A property filter, checked as PostHog's `Property` checks one. */
interface Property {
	key: string;
	value: unknown;
	operator: string | undefined;
	type: string;
	group_type_index?: number;
	negation?: boolean;
}

const REQUIRED: Record<string, string[]> = {
	event: ["key", "value"],
	event_metadata: ["key", "value"],
	person: ["key", "value"],
	person_metadata: ["key", "value"],
	cohort: ["key", "value"],
	element: ["key", "value"],
	"static-cohort": ["key", "value"],
	"dynamic-cohort": ["key", "value"],
	"precalculated-cohort": ["key", "value"],
	group: ["key", "value", "group_type_index"],
	behavioral: ["key", "value"],
	session: ["key", "value"],
	hogql: ["key"],
	flag: ["key", "value"],
	recording: ["key", "value"],
	data_warehouse: ["key", "value"],
	data_warehouse_person_property: ["key", "value"],
	error_tracking_issue: ["key", "value"],
	log_entry: ["key", "value"],
	log: ["key", "value"],
	log_attribute: ["key", "value"],
	log_resource_attribute: ["key", "value"],
	metric_attribute: ["key", "value"],
	span: ["key", "value"],
	span_attribute: ["key", "value"],
	span_resource_attribute: ["key", "value"],
	revenue_analytics: ["key", "value"],
	account_custom_property: ["key", "value"],
	workflow_variable: ["key", "value"],
};

/** A filter as a `Property`, or null where PostHog's would fail to construct (and the filter is dropped). */
function asProperty(raw: Record<string, unknown>): Property | null {
	if (!("key" in raw)) return null;
	const type = typeof raw.type === "string" && raw.type ? raw.type : "event";
	const operator = typeof raw.operator === "string" ? raw.operator : undefined;
	let value = raw.value;
	if (
		(value === null || value === undefined) &&
		(operator === "is_set" || operator === "is_not_set")
	) {
		value = operator;
	} else if (type !== "hogql" && (value === null || value === undefined)) {
		return null;
	}
	const required = REQUIRED[type];
	if (required === undefined) return null;
	let groupTypeIndex: number | undefined;
	if (raw.group_type_index !== null && raw.group_type_index !== undefined) {
		const index = Number(raw.group_type_index);
		if (!Number.isInteger(index) || index < 0 || index > 4) return null;
		groupTypeIndex = index;
	}
	if (required.includes("group_type_index") && groupTypeIndex === undefined) return null;
	if (raw.key === null || raw.key === undefined) return null;
	const property: Property = { key: String(raw.key), value, operator, type };
	if (groupTypeIndex !== undefined) property.group_type_index = groupTypeIndex;
	if (raw.negation !== undefined && raw.negation !== null) {
		property.negation = raw.negation === true || raw.negation === "true" || raw.negation === "True";
	}
	return property;
}

function definitionType(
	property: Property,
	ctx: FilterContext,
): PropertyDefinitionType | undefined {
	if (property.type !== "event" && property.type !== "person" && property.type !== "group")
		return undefined;
	return ctx.propertyType?.(property.type, property.key, property.group_type_index);
}

/** `true`/`false` stay strings unless the property is known to be Boolean (`_handle_bool_values`). */
function boolValue(value: unknown, property: Property, ctx: FilterContext): unknown {
	let given = value;
	if (given === true) given = "true";
	else if (given === false) given = "false";
	if (given !== "true" && given !== "false") return given;
	if (property.key.startsWith("$virt_")) return given;
	return definitionType(property, ctx) === "Boolean" ? given === "true" : given;
}

const isNumeric = (value: unknown) => typeof value === "number";

/** A number compared with a property not known to be numeric is compared as text (`_coerce_numeric_value_for_string_property`). */
function numericAsText<T>(value: T, property: Property, ctx: FilterContext): T {
	const values = Array.isArray(value) ? value : [value];
	if (!values.some(isNumeric)) return value;
	if (property.key.startsWith("$virt_")) return value;
	if (property.type !== "person" && property.type !== "group" && property.type !== "event")
		return value;
	const known = definitionType(property, ctx);
	if (known === "Numeric" || known === "Boolean" || known === "DateTime") return value;
	const text = (v: unknown) => (isNumeric(v) ? String(v) : v);
	return (Array.isArray(value) ? value.map(text) : text(value)) as T;
}

function groupKeyText(value: unknown): unknown {
	const scalar = (v: unknown) => (typeof v === "number" ? String(v) : String(v));
	return Array.isArray(value) ? value.map(scalar) : scalar(value);
}

/** A relative date, `-7d`, as the project's wall clock reads it, `YYYY-MM-DD HH:MM:SS` (`_resolve_date_value`). */
function resolveDate(value: unknown, ctx: FilterContext): unknown {
	if (typeof value !== "string") return value;
	const match = /^-?([0-9]+)([hdwmqysHDWMQY])/.exec(value);
	if (!match) return value;
	const n = Number(match[1]);
	const kind = match[2] as string;
	const zone = ctx.timezone ?? "UTC";
	const now = new Date(ctx.now ?? Date.now());
	// The wall clock, as UTC fields.
	const parts = Object.fromEntries(
		new Intl.DateTimeFormat("en-US", {
			timeZone: zone,
			hourCycle: "h23",
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
		})
			.formatToParts(now)
			.map((part) => [part.type, part.value]),
	);
	const wall = new Date(
		Date.UTC(
			Number(parts.year),
			Number(parts.month) - 1,
			Number(parts.day),
			Number(parts.hour),
			Number(parts.minute),
			Number(parts.second),
		),
	);
	const months = (count: number) => {
		const day = wall.getUTCDate();
		wall.setUTCDate(1);
		wall.setUTCMonth(wall.getUTCMonth() - count);
		const last = new Date(Date.UTC(wall.getUTCFullYear(), wall.getUTCMonth() + 1, 0)).getUTCDate();
		wall.setUTCDate(Math.min(day, last));
	};
	switch (kind) {
		case "h":
			wall.setUTCHours(wall.getUTCHours() - n);
			break;
		case "d":
			wall.setUTCDate(wall.getUTCDate() - n);
			break;
		case "w":
			wall.setUTCDate(wall.getUTCDate() - 7 * n);
			break;
		case "m":
			months(n);
			break;
		case "q":
			months(3 * n);
			break;
		case "y":
			months(12 * n);
			break;
		case "M":
			wall.setUTCMinutes(wall.getUTCMinutes() - n);
			break;
		case "s":
			wall.setUTCSeconds(wall.getUTCSeconds() - n);
			break;
	}
	return wall.toISOString().slice(0, 19).replace("T", " ");
}

function forceDateTime(expr: Expr): Expr {
	if (expr.node === "Constant" && typeof expr.value === "string") return call("toDateTime", expr);
	return call("toDateTime", call("toString", expr));
}

function betweenBounds(value: unknown, operator: string): [unknown, unknown] {
	if (!Array.isArray(value) || value.length !== 2) {
		throw new FilterError(`${operator} operator requires a two-element array [min, max]`);
	}
	const bound = (given: unknown): number => {
		if (typeof given === "boolean" || !["string", "number"].includes(typeof given)) {
			throw new FilterError(`${operator} operator requires numeric values`);
		}
		const parsed = Number(given);
		if (Number.isNaN(parsed) || (typeof given === "string" && given.trim() === "")) {
			throw new FilterError(`${operator} operator requires numeric values`);
		}
		return parsed;
	};
	if (bound(value[0]) > bound(value[1])) {
		throw new FilterError(
			`${operator} operator requires min value to be less than or equal to max value`,
		);
	}
	return [value[0], value[1]];
}

const MULTI_SEARCH_NEEDLE_LIMIT = 255;

function multiSearchFound(expr: Expr, values: unknown[]): Expr {
	const found: Expr[] = [];
	for (let i = 0; i < values.length; i += MULTI_SEARCH_NEEDLE_LIMIT) {
		const chunk = values.slice(i, i + MULTI_SEARCH_NEEDLE_LIMIT);
		found.push(
			compare(
				">",
				call("multiSearchAnyCaseInsensitive", call("toString", expr), {
					node: "Array",
					exprs: chunk.map((v) => constant(String(v))),
				}),
				constant(0),
			),
		);
	}
	return found.length === 1 ? (found[0] as Expr) : or(found);
}

function semverParts(value: string): [string, string, string] {
	const parts = (value.split("-")[0] as string).split(".");
	if (parts.length < 1 || !parts[0]) throw new Error("Invalid semver format");
	const major = parts[0];
	const minor = parts[1] ?? "0";
	const patch = parts[2] ?? "0";
	for (const part of [major, minor, patch])
		if (!/^[+-]?\d+$/.test(part.trim())) throw new Error("Invalid semver");
	return [major, minor, patch];
}

function semverBounds(value: string, kind: "Tilde" | "Caret" | "Wildcard"): [string, string] {
	if (kind === "Tilde") {
		const [major, minor, patch] = semverParts(value);
		const parts = (value.split("-")[0] as string).split(".");
		if (parts.length < 2) return [`${major}.0.0`, `${Number(major) + 1}.0.0`];
		return [`${major}.${minor}.${patch}`, `${major}.${Number(minor) + 1}.0`];
	}
	if (kind === "Caret") {
		const [major, minor, patch] = semverParts(value);
		const lower = `${major}.${minor}.${patch}`;
		if (Number(major) > 0) return [lower, `${Number(major) + 1}.0.0`];
		if (Number(minor) > 0) return [lower, `0.${Number(minor) + 1}.0`];
		return [lower, `0.0.${Number(patch) + 1}`];
	}
	const trimmed = value.replace(/[.*]+$/, "");
	if (!trimmed) throw new Error("Invalid wildcard pattern");
	const parts = (trimmed.split("-")[0] as string).split(".");
	const checked = parts.slice(0, 3).map((part) => {
		if (!/^[+-]?\d+$/.test(part.trim())) throw new Error("Invalid wildcard");
		return part;
	});
	if (checked.length === 1) return [`${checked[0]}.0.0`, `${Number(checked[0]) + 1}.0.0`];
	if (checked.length === 2)
		return [`${checked[0]}.${checked[1]}.0`, `${checked[0]}.${Number(checked[1]) + 1}.0`];
	return [
		`${checked[0]}.${checked[1]}.${checked[2]}.0`,
		`${checked[0]}.${checked[1]}.${Number(checked[2]) + 1}.0`,
	];
}

function semverCompare(
	op: Extract<Expr, { node: "CompareOperation" }>["op"],
	expr: Expr,
	value: unknown,
): Expr {
	return and([
		call("match", expr, constant(STRICT_SEMVER_REGEX)),
		compare(op, call("sortableSemver", expr), call("sortableSemver", constant(value))),
	]);
}

function semverRange(expr: Expr, value: unknown, kind: "Tilde" | "Caret" | "Wildcard"): Expr {
	if (typeof value !== "string")
		throw new FilterError(`${kind} operator requires a semver string value`);
	let bounds: [string, string];
	try {
		bounds = semverBounds(value, kind);
	} catch {
		throw new FilterError(`${kind} operator requires a valid semver string (e.g., '1.2.3')`);
	}
	return and([
		call("match", expr, constant(STRICT_SEMVER_REGEX)),
		compare(">=", call("sortableSemver", expr), call("sortableSemver", constant(bounds[0]))),
		compare("<", call("sortableSemver", expr), call("sortableSemver", constant(bounds[1]))),
	]);
}

/** One operator and value against `expr` (`_expr_to_compare_op`). */
function compareOp(
	expr: Expr,
	value: unknown,
	operator: string,
	property: Property,
	ctx: FilterContext,
): Expr {
	const single = Array.isArray(value) && value.length === 1 ? value[0] : value;
	switch (operator) {
		case "is_set":
			return compare("!=", expr, constant(null));
		case "is_not_set":
			return compare("==", expr, constant(null));
		case "icontains":
			if (Array.isArray(value) && value.length > 1) return multiSearchFound(expr, value);
			return compare("ilike", call("toString", expr), constant(`%${single}%`));
		case "not_icontains":
			if (Array.isArray(value) && value.length > 1) return not(multiSearchFound(expr, value));
			return compare("not ilike", call("toString", expr), constant(`%${single}%`));
		case "starts_with":
		case "not_starts_with":
			return compare(
				operator === "starts_with" ? "ilike" : "not ilike",
				call("toString", expr),
				constant(`${single}%`),
			);
		case "ends_with":
		case "not_ends_with":
			return compare(
				operator === "ends_with" ? "ilike" : "not ilike",
				call("toString", expr),
				constant(`%${single}`),
			);
		case "icontains_multi":
			return multiSearchFound(expr, Array.isArray(value) ? value : [value]);
		case "not_icontains_multi":
			return not(multiSearchFound(expr, Array.isArray(value) ? value : [value]));
		case "regex":
			return call("ifNull", call("match", call("toString", expr), constant(value)), constant(0));
		case "not_regex":
			return call(
				"ifNull",
				call("not", call("match", call("toString", expr), constant(value))),
				constant(1),
			);
		case "exact":
			return compare(
				"==",
				expr,
				constant(numericAsText(boolValue(value, property, ctx), property, ctx)),
			);
		case "is_not":
			return compare(
				"!=",
				expr,
				constant(numericAsText(boolValue(value, property, ctx), property, ctx)),
			);
		case "is_date_exact":
			return compare("==", forceDateTime(expr), forceDateTime(constant(resolveDate(value, ctx))));
		case "is_date_before":
			return compare("<", forceDateTime(expr), forceDateTime(constant(resolveDate(value, ctx))));
		case "is_date_after":
			return compare(">", forceDateTime(expr), forceDateTime(constant(resolveDate(value, ctx))));
		case "lt":
			return compare("<", expr, constant(value));
		case "gt":
			return compare(">", expr, constant(value));
		case "lte":
		case "max":
			return compare("<=", expr, constant(value));
		case "gte":
		case "min":
			return compare(">=", expr, constant(value));
		case "between": {
			const [low, high] = betweenBounds(value, operator);
			return and([compare(">=", expr, constant(low)), compare("<=", expr, constant(high))]);
		}
		case "not_between": {
			const [low, high] = betweenBounds(value, operator);
			return or([
				compare("<", expr, constant(low)),
				compare(">", expr, constant(high)),
				call("isNull", expr),
			]);
		}
		case "in":
		case "not_in": {
			let values: unknown[];
			if (Array.isArray(value)) values = value;
			else if (typeof value === "string" || typeof value === "number") values = [value];
			else throw new FilterError("IN and NOT IN operators require a list of values");
			const coerced = numericAsText(values, property, ctx);
			return compare(operator === "not_in" ? "not in" : "in", expr, {
				node: "Array",
				exprs: coerced.map(constant),
			});
		}
		case "semver_eq":
			return semverCompare("==", expr, value);
		case "semver_neq":
			return semverCompare("!=", expr, value);
		case "semver_gt":
			return semverCompare(">", expr, value);
		case "semver_gte":
			return semverCompare(">=", expr, value);
		case "semver_lt":
			return semverCompare("<", expr, value);
		case "semver_lte":
			return semverCompare("<=", expr, value);
		case "semver_tilde":
			return semverRange(expr, value, "Tilde");
		case "semver_caret":
			return semverRange(expr, value, "Caret");
		case "semver_wildcard":
			return semverRange(expr, value, "Wildcard");
	}
	throw new FilterError(`PropertyOperator ${operator} not implemented`);
}

const NEGATIVE_OPERATORS = new Set([
	"is_not",
	"not_in",
	"is_not_set",
	"not_icontains",
	"not_icontains_multi",
	"not_regex",
	"not_starts_with",
	"not_ends_with",
	"not_between",
]);

/** Negative operators' per-value expressions AND together; the rest OR. */
const ANDED_NEGATIVES = new Set([
	"not_icontains",
	"not_regex",
	"is_not",
	"not_starts_with",
	"not_ends_with",
]);

// ---- Properties ------------------------------------------------------------

/** A property filter, a list of them (ANDed), or a group, as an expression (`property_to_expr`, event scope). */
export function propertyToExpr(property: unknown, ctx: FilterContext): Expr {
	if (Array.isArray(property)) {
		const exprs = property.map((p) => propertyToExpr(p, ctx));
		if (exprs.length === 0) return constant(1);
		if (exprs.length === 1) return exprs[0] as Expr;
		return and(exprs);
	}
	if (property === null || typeof property !== "object") {
		throw new FilterError(
			`property_to_expr with property of type ${typeof property} not implemented`,
		);
	}
	const raw = property as Record<string, unknown>;
	if ((raw.type === "AND" || raw.type === "OR") && Array.isArray(raw.values)) {
		const values = raw.values;
		if (values.length === 0) return constant(1);
		if (values.length === 1) return propertyToExpr(values[0], ctx);
		const exprs = values.map((value) => propertyToExpr(value, ctx));
		return raw.type === "AND" ? and(exprs) : or(exprs);
	}
	if (raw.type === "behavioral") {
		throw new FilterError("Behavioral property filters can't be used in real-time filters");
	}
	if (raw.type === "empty") return constant(1);
	const prop = asProperty(raw);
	if (prop === null) return constant(1);
	const operator = prop.operator ?? "exact";

	switch (prop.type) {
		case "flag":
			return constant(1);
		case "hogql":
			return parseExpr(prop.key);
		case "element":
			return elementToExpr(prop, ctx);
		case "cohort":
		case "static-cohort":
		case "precalculated-cohort": {
			const id =
				typeof prop.value === "string" || typeof prop.value === "number"
					? Number(prop.value)
					: Number.NaN;
			if (Number.isNaN(id)) throw new FilterError("Cohort property value must be a cohort ID");
			const cohort = ctx.cohort?.(id) ?? null;
			if (cohort === null) throw new FilterError(`Cohort ${prop.value} does not exist`);
			return compare(
				prop.negation || operator === "not_in" ? "not in cohort" : "in cohort",
				field("person_id"),
				constant(cohort.id),
			);
		}
		case "event":
		case "event_metadata":
		case "person":
		case "person_metadata":
		case "group":
			break;
		case "session":
			// A session's properties are a ClickHouse table: the root reads as unknown and fails compiling, as PostHog's does.
			return valueFilter(prop, operator, ["session"], ctx);
		default:
			throw new FilterError(
				`The '${prop.type}' property filter can't be used in real-time filters`,
			);
	}

	if (prop.type === "person_metadata" && !PERSON_METADATA_FIELDS.has(prop.key)) {
		throw new FilterError(`Unsupported person_metadata field: '${prop.key}'`);
	}
	const isGroupKeyColumn = prop.type === "group" && prop.key === GROUP_KEY_PROPERTY;
	if (isGroupKeyColumn || GROUP_KEY_PATTERN.test(prop.key)) prop.value = groupKeyText(prop.value);

	let chain: (string | number)[];
	if (prop.type === "person" && prop.key === "distinct_id") chain = [];
	else if (prop.type === "person") chain = ["person", "properties"];
	else if (prop.type === "person_metadata") chain = ["person"];
	else if (isGroupKeyColumn) chain = [`group_${prop.group_type_index}`, "key"];
	else if (prop.type === "group") chain = [`group_${prop.group_type_index}`, "properties"];
	else if (prop.type === "event_metadata") chain = [];
	else chain = ["properties"];
	return valueFilter(prop, operator, chain, ctx, isGroupKeyColumn);
}

function valueFilter(
	prop: Property,
	operator: string,
	chain: (string | number)[],
	ctx: FilterContext,
	isGroupKeyColumn = false,
): Expr {
	let target: Expr;
	if (chain.length === 1 && chain[0] === "properties" && prop.key === "$elements_chain")
		target = field("elements_chain");
	else if (prop.key === "" || isGroupKeyColumn) target = field(...chain);
	else target = field(...chain, prop.key);
	// A virtual property is a field of its own beside the properties.
	if (
		target.node === "Field" &&
		target.chain.length >= 2 &&
		target.chain.at(-2) === "properties" &&
		String(target.chain.at(-1)).startsWith("$virt")
	) {
		target = field(...target.chain.slice(0, -2), target.chain.at(-1) as string);
	}

	let value = prop.value;
	if (
		Array.isArray(value) &&
		!["between", "not_between", "icontains", "not_icontains"].includes(operator)
	) {
		if (value.length === 0) return constant(1);
		if (value.length === 1) {
			value = value[0];
		} else if (operator !== "icontains_multi" && operator !== "not_icontains_multi") {
			if (["exact", "is_not", "in", "not_in"].includes(operator)) {
				const coerced = numericAsText(value, prop, ctx);
				return compare(NEGATIVE_OPERATORS.has(operator) ? "not in" : "in", target, {
					node: "Tuple",
					exprs: coerced.map(constant),
				});
			}
			const exprs = value.map((v) => propertyToExpr({ ...prop, value: v }, ctx));
			return ANDED_NEGATIVES.has(operator) ? and(exprs) : or(exprs);
		}
	}
	return compareOp(target, value, operator, prop, ctx);
}

/** Autocapture element filters: href, text, selector, tag name. */
function elementToExpr(prop: Property, ctx: FilterContext): Expr {
	const operator = prop.operator ?? "exact";
	let value = prop.value;
	if (Array.isArray(value)) {
		if (value.length === 1) value = value[0];
		else {
			const exprs = value.map((v) => propertyToExpr({ ...prop, value: v }, ctx));
			return ANDED_NEGATIVES.has(operator) ? and(exprs) : or(exprs);
		}
	}
	if (prop.key === "selector" || prop.key === "tag_name") {
		if (operator !== "exact" && operator !== "is_not") {
			throw new FilterError(
				`property_to_expr for element ${prop.key} only supports exact and is_not operators, not ${operator}`,
			);
		}
		const expr =
			prop.key === "selector" ? selectorToExpr(String(value)) : tagNameToExpr(String(value));
		return operator === "is_not" ? call("not", expr) : expr;
	}
	if (prop.key === "href")
		return compareOp(field("elements_chain_href"), value, operator, prop, ctx);
	if (prop.key === "text" || prop.key === "$el_text") {
		return template("arrayExists(text -> {compare}, elements_chain_texts)", {
			compare: compareOp(field("text"), value, operator, prop, ctx),
		});
	}
	throw new FilterError(`property_to_expr for type element not implemented for key ${prop.key}`);
}

const USEFUL_ELEMENTS = new Set(["a", "button", "form", "input", "select", "textarea", "label"]);

export function tagNameToExpr(tagName: string): Expr {
	return template("elements_chain =~ {regex}", { regex: constant(`(^|;)${tagName}(\\.|$|;|:)`) });
}

export function selectorToExpr(selector: string): Expr {
	const parts = parseSelector(selector, false);
	const exprs: Expr[] = [
		template("elements_chain =~ {regex}", { regex: constant(selectorRegex(parts)) }),
	];
	const useful: Expr[] = [];
	for (const part of parts) {
		const tag = part.data.tag_name;
		if (typeof tag === "string" && USEFUL_ELEMENTS.has(tag)) useful.push(constant(tag));
		if ("attr_id" in part.data) {
			const idExpr = template("indexOf(elements_chain_ids, {value}) > 0", {
				value: constant(part.data.attr_id),
			});
			if (parts.length === 1 && Object.keys(part.data).length === 1) return idExpr;
			exprs.push(idExpr);
		}
	}
	if (useful.length > 0) {
		exprs.push(
			template("arrayCount(x -> x IN {value}, elements_chain_elements) > 0", {
				value: { node: "Array", exprs: useful },
			}),
		);
	}
	return exprs.length === 1 ? (exprs[0] as Expr) : and(exprs);
}

/** An action's steps, ORed, each step's conditions ANDed (`steps_to_expr`). */
export function actionToExpr(steps: readonly ActionStep[], ctx: FilterContext): Expr {
	if (steps.length === 0) return constant(true);
	const anyOf: Expr[] = [];
	for (const step of steps) {
		const exprs: Expr[] = [];
		if (step.event) exprs.push(template("event = {event}", { event: constant(step.event) }));
		if (step.event === "$autocapture") {
			if (step.selector) exprs.push(selectorToExpr(step.selector));
			if (step.tag_name !== null && step.tag_name !== undefined)
				exprs.push(tagNameToExpr(step.tag_name));
			if (step.href !== null && step.href !== undefined) {
				if (step.href_matching === "regex")
					exprs.push(compare("=~", field("elements_chain_href"), constant(step.href)));
				else if (step.href_matching === "contains") {
					exprs.push(compare("ilike", field("elements_chain_href"), constant(`%${step.href}%`)));
				} else exprs.push(compare("==", field("elements_chain_href"), constant(step.href)));
			}
			if (step.text !== null && step.text !== undefined) {
				if (step.text_matching === "regex") {
					exprs.push(
						template("arrayExists(x -> x =~ {value}, elements_chain_texts)", {
							value: constant(step.text),
						}),
					);
				} else if (step.text_matching === "contains") {
					exprs.push(
						template("arrayExists(x -> x ilike {value}, elements_chain_texts)", {
							value: constant(`%${step.text}%`),
						}),
					);
				} else {
					exprs.push(
						template("arrayExists(x -> x = {value}, elements_chain_texts)", {
							value: constant(step.text),
						}),
					);
				}
			}
		}
		if (step.url) {
			const url = field("properties", "$current_url");
			if (step.url_matching === "exact") exprs.push(compare("==", url, constant(step.url)));
			else if (step.url_matching === "regex") exprs.push(compare("=~", url, constant(step.url)));
			else exprs.push(compare("like", url, constant(`%${step.url}%`)));
		}
		if (step.properties?.length) {
			if (step.properties.some((p) => (p as { type?: unknown } | null)?.type === "behavioral")) {
				throw new FilterError("Action steps can't filter on behavioral properties");
			}
			exprs.push(propertyToExpr(step.properties, ctx));
		}
		anyOf.push(
			exprs.length === 1 ? (exprs[0] as Expr) : exprs.length > 1 ? and(exprs) : constant(true),
		);
	}
	return anyOf.length === 1 ? (anyOf[0] as Expr) : or(anyOf);
}

// ---- Filters -----------------------------------------------------------------

class CohortInlineError extends Error {
	readonly reasons: string[];

	constructor(reasons: string[]) {
		super("Can't use cohorts in real-time filters");
		this.reasons = reasons;
	}
}

const COHORT_TYPES = new Set(["cohort", "static-cohort", "precalculated-cohort", "dynamic-cohort"]);

function nonPersonTypes(properties: unknown, found = new Set<string>()): Set<string> {
	if (Array.isArray(properties)) {
		for (const item of properties) nonPersonTypes(item, found);
		return found;
	}
	if (properties === null || typeof properties !== "object") return found;
	const node = properties as { type?: unknown; values?: unknown };
	if (node.type === "AND" || node.type === "OR") {
		if (Array.isArray(node.values)) for (const value of node.values) nonPersonTypes(value, found);
		return found;
	}
	if (node.type !== "person")
		found.add(typeof node.type === "string" && node.type ? node.type : "<unknown>");
	return found;
}

/** A cohort's person-property tree as one expression (`cohort_filters_to_expr`). */
function cohortFiltersToExpr(properties: unknown, ctx: FilterContext): Expr {
	const toExpr = (node: unknown): Expr => {
		if (Array.isArray(node)) return combine(node.map(toExpr));
		if (node === null || typeof node !== "object") return constant(true);
		const group = node as { type?: unknown; values?: unknown };
		if ((group.type === "AND" || group.type === "OR") && Array.isArray(group.values)) {
			const exprs = group.values.map(toExpr);
			return group.type === "AND" ? and(exprs) : or(exprs);
		}
		return propertyToExpr(node, ctx);
	};
	if (!properties) return constant(true);
	return toExpr(properties);
}

/** A test-account cohort filter, inlined where it is made only of person properties. */
function inlineCohort(
	prop: Record<string, unknown>,
	ctx: FilterContext,
): { exprs: Expr[] } | { reason: string } {
	const id = prop.value;
	if (id === null || id === undefined) return { reason: "cohort filter has no value" };
	const cohort = ctx.cohort?.(Number(id)) ?? null;
	if (cohort === null) return { reason: `cohort id=${id} not found` };
	if (cohort.is_static) {
		return {
			reason: `cohort '${cohort.name}' (id=${id}) is a static cohort — static cohort membership can't be evaluated in real-time filters`,
		};
	}
	const properties = cohort.filters?.properties;
	const empty =
		!properties ||
		(Array.isArray(properties) && properties.length === 0) ||
		(typeof properties === "object" && Object.keys(properties).length === 0);
	if (empty) return { reason: `cohort '${cohort.name}' (id=${id}) has no properties defined` };
	const others = nonPersonTypes(properties);
	if (others.size > 0) {
		return {
			reason: `cohort '${cohort.name}' (id=${id}) contains ${[...others].sort().join(", ")} filters — only cohorts with exclusively person property filters can be used in real-time filters`,
		};
	}
	const expr = cohortFiltersToExpr(properties, ctx);
	if (expr.node === "Constant" && expr.value === true) {
		return { reason: `cohort '${cohort.name}' (id=${id}) has no person property filters` };
	}
	return { exprs: [prop.negation || prop.operator === "not_in" ? not(expr) : expr] };
}

function testAccountFilters(filters: HogFunctionFilters, ctx: FilterContext): Expr[] {
	if (!filters.filter_test_accounts) return [];
	const exprs: Expr[] = [];
	const failures: string[] = [];
	for (const prop of ctx.testAccountFilters ?? []) {
		const record = prop as Record<string, unknown>;
		if (record && typeof record === "object" && COHORT_TYPES.has(String(record.type))) {
			const inlined = inlineCohort(record, ctx);
			if ("exprs" in inlined) exprs.push(...inlined.exprs);
			else failures.push(inlined.reason);
			continue;
		}
		exprs.push(propertyToExpr(prop, ctx));
	}
	if (failures.length > 0) throw new CohortInlineError(failures);
	return exprs;
}

/** The filters as one expression (`hog_function_filters_to_expr`). */
export function filtersToExpr(filters: HogFunctionFilters, ctx: FilterContext): Expr {
	const accounts = testAccountFilters(filters, ctx);
	const globals = filters.properties?.length
		? filters.properties.map((p) => propertyToExpr(p, ctx))
		: [];
	const all = [
		...(filters.events ?? []).map((f) => ({ ...f, type: "events" as const })),
		...(filters.actions ?? []).map((f) => ({ ...f, type: "actions" as const })),
	];
	if (all.length === 0) return combine([...accounts, ...globals]);
	const branches = all.map((filter) => {
		const exprs: Expr[] = [];
		if (filter.type === "events") {
			exprs.push(
				filter.id === null || filter.id === undefined
					? constant(true)
					: template("event = {event}", { event: constant(filter.id) }),
			);
		} else {
			const id = Number(filter.id);
			const action = Number.isNaN(id) ? undefined : ctx.actions.get(id);
			if (action === undefined) {
				if (filter.id === undefined) exprs.push(parseExpr("1 = 2"));
				else throw new FilterError(`Action ${filter.id} does not exist`);
			} else {
				exprs.push(actionToExpr(action.steps, ctx));
			}
		}
		if (filter.properties?.length) exprs.push(propertyToExpr(filter.properties, ctx));
		return exprs.length === 0
			? constant(true)
			: exprs.length === 1
				? (exprs[0] as Expr)
				: and(exprs);
	});
	const events = branches.length > 1 ? or(branches) : (branches[0] as Expr);
	return combine([...accounts, ...globals, events]);
}

/** The filters' bytecode as their expression compiles, unchecked (PostHog's tests' `filters_to_bytecode`). */
export function createFiltersBytecode(filters: HogFunctionFilters, ctx: FilterContext): Bytecode {
	return createBytecode(filtersToExpr(filters, ctx)).bytecode;
}

/**
 * `x IN (constants)` as an OR of `=`, `NOT IN` as an AND of `!=`: the VM's
 * IN is strict, its `=` coerces, so a number property meets string values
 * (`_LowerConstantMembership`).
 */
export function lowerConstantMembership(expr: Expr): Expr {
	const visit = (node: unknown): unknown => {
		if (Array.isArray(node)) return node.map(visit);
		if (node === null || typeof node !== "object") return node;
		const record = node as Record<string, unknown>;
		if (
			record.node === "CompareOperation" &&
			(record.op === "in" || record.op === "not in") &&
			((record.right as Expr).node === "Tuple" || (record.right as Expr).node === "Array")
		) {
			const elements = (record.right as { exprs: Expr[] }).exprs;
			if (elements.length > 0 && elements.every((element) => element.node === "Constant")) {
				const op = record.op === "in" ? "==" : "!=";
				const comparisons = elements.map((element) =>
					compare(op, visit(record.left) as Expr, visit(element) as Expr),
				);
				if (comparisons.length === 1) return comparisons[0];
				return record.op === "in" ? or(comparisons) : and(comparisons);
			}
		}
		return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, visit(value)]));
	};
	return visit(expr) as Expr;
}

const UNKNOWN_GLOBAL = "Unknown global variable: ";

/** Compiled with the runtime's globals declared: the bytecode, and every root the runtime will not have. */
export function compileAgainstRuntime(expr: Expr): {
	bytecode: Bytecode;
	unknown: string[];
	context: HogContext;
} {
	const context = new HogContext({
		globals: Object.fromEntries([...FILTER_GLOBALS].map((name) => [name, null])),
		allowedFunctions: FILTER_FUNCTIONS,
	});
	const bytecode = createBytecode(expr, { context }).bytecode;
	const unknown = [
		...new Set(
			context.warnings
				.filter((warning) => warning.message.startsWith(UNKNOWN_GLOBAL))
				.map((warning) => warning.message.slice(UNKNOWN_GLOBAL.length)),
		),
	].sort();
	return { bytecode, unknown, context };
}

function containsSelect(expr: Expr): boolean {
	return JSON.stringify(expr).includes('"node":"SelectQuery"');
}

/**
 * The filters with their compiled bytecode, or null bytecode and the reason
 * in `bytecode_error` (`compile_filters_bytecode`).
 */
export function compileFilters(
	given: HogFunctionFilters | null | undefined,
	ctx: FilterContext,
): HogFunctionFilters {
	const filters: HogFunctionFilters = { ...given };
	try {
		let expr = filtersToExpr(filters, ctx);
		if (containsSelect(expr)) throw new Error("Select queries are not allowed in filters");
		expr = lowerConstantMembership(expr);
		const compiled = compileAgainstRuntime(expr);
		filters.bytecode = compiled.bytecode;
		if (compiled.unknown.length > 0) {
			const team = filters.filter_test_accounts ? testAccountFilters(filters, ctx) : [];
			const fromTeam = team.length ? compileAgainstRuntime(combine(team)).unknown : [];
			if (fromTeam.length > 0) {
				const own = compileAgainstRuntime(
					lowerConstantMembership(filtersToExpr({ ...filters, filter_test_accounts: false }, ctx)),
				).unknown;
				throw new Error(
					`Your internal/test user filters read ${fromTeam.join(", ")}, which real-time filters cannot read. Check the spelling, or use a field or function that real-time filters support. ` +
						(own.length ? `This destination's own filters also read ${own.join(", ")}. ` : "") +
						"Update them in the project's settings.",
				);
			}
			throw new Error(
				`Real-time filters cannot read ${compiled.unknown.join(", ")}. Check the spelling, or use a field or function that real-time filters support.`,
			);
		}
		if (compiled.context.errors.length > 0) {
			throw new Error(
				`Filter compilation errors: ${compiled.context.errors
					.map((error) => error.message)
					.filter(Boolean)
					.join("; ")}`,
			);
		}
		filters.bytecode_contract = RUNTIME_CONTRACT;
		delete filters.bytecode_error;
	} catch (error) {
		filters.bytecode = null;
		delete filters.bytecode_contract;
		if (error instanceof CohortInlineError) {
			filters.bytecode_error = `Your internal/test user filters include cohorts that can't be used in real-time filters: ${error.reasons.join("; ")}. Either switch to a cohort that only uses person properties, or replace the cohort with inline person property filters. Update them in the project's settings.`;
		} else {
			let message = error instanceof Error ? error.message : String(error);
			if (message.includes("Can't use cohorts in real-time filters")) {
				message =
					"Cohort membership can't be evaluated in real-time filters. Replace cohorts with equivalent inline person property filters. Update them in the project's settings.";
			}
			filters.bytecode_error = message;
		}
	}
	return filters;
}
