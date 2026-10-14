/**
 * Which log records a rule applies to: its `filters`, in this API's shape
 * (API.md §5.23), matched as PostHog's ingest worker matches a drop rule's
 * `filter_group` (`nodejs/src/logs/sampling/filter-group-match.ts`,
 * `property-filter-match.ts` and the group checks of `compile-rules.ts` at
 * `019dfc5109`, MIT, (c) PostHog Inc.; `LICENSES/posthog`).
 *
 * - **The shape is this API's**: a list, every one of which must hold, of
 *   filters and groups, `{"any": […]}` for one of them and `{"all": […]}` for
 *   every one. It is read as PostHog's `{"type": "AND" | "OR", "values"}`.
 * - **Groups**: an empty one holds of nothing, so a rule written with one
 *   never applies; past 16 deep, 256 groups and filters, or 256 values, a
 *   rule's filters hold of nothing either. Dropping is for ever.
 * - **Operators** fold case where they compare text; `true` and `false`
 *   are booleans; `is_set` and `is_not_set` read an empty value as none;
 *   `regex` is RE2, any case, `.` matching newlines, and one RE2 cannot
 *   compile holds of nothing; `gt`…`lte` compare numbers where both read as
 *   one, else text. A value a record lacks fails every operator but
 *   `is_not_set`, the negative ones too; an operator not known fails.
 * - **What a filter reads**: a `log` filter, its column (`message` the body,
 *   `severity_level` the severity, and `service_name`, `trace_id`, `span_id`,
 *   `event_name`, `instrumentation_scope`), where PostHog's reads the body for
 *   every `log` key but the service and severity ones. Any other filter on
 *   `service_name` or `service.name`, on `severity_text`, `level` or
 *   `severity_level`, or on `message`, reads the record's service, severity
 *   or body, as PostHog's does; else a `log_attribute` reads the record's
 *   attributes and a `log_resource_attribute` its resource's. Attribute
 *   values are kept as text (`@plovent/schema`'s `LogRow`), what PostHog's
 *   matcher decodes its wire values to.
 */

import type { LogRow } from "@plovent/schema";
import { type Pattern, pattern } from "./regex.ts";

export type FilterValue = string | number | boolean;

/** PostHog's `LogPropertyFilter`, as this API writes it. */
export interface LogFilter {
	type: "log" | "log_attribute" | "log_resource_attribute";
	key: string;
	operator?: string;
	value?: FilterValue | FilterValue[] | null;
}

/** A filter, or a group of them: one of `any`, every one of `all`. */
export type LogFilterNode = LogFilter | { any: LogFilterNode[] } | { all: LogFilterNode[] };

/**
 * How deep groups nest, and how many groups, filters and values a rule's
 * filters hold: PostHog's caps (`filter_group_validation.py`,
 * `compile-rules.ts`), which bound what each record costs to match.
 */
export const MAX_FILTER_DEPTH = 16;
export const MAX_FILTER_NODES = 256;
export const MAX_FILTER_VALUES = 256;
/** The longest text a filter compares with. */
export const MAX_FILTER_VALUE_LENGTH = 1024;

/** What a filter reads of a record. */
export type FilteredRecord = Pick<
	LogRow,
	| "body"
	| "severity_text"
	| "service_name"
	| "trace_id"
	| "span_id"
	| "event_name"
	| "instrumentation_scope"
	| "attributes"
	| "resource_attributes"
>;

/** A filter as matched: PostHog's `PropertyFilterLeaf`. */
export interface FilterLeaf {
	type?: string;
	key: string;
	operator?: string;
	value?: FilterValue | FilterValue[] | null;
	/** `regex` and `not_regex`'s pattern, compiled: null where RE2 cannot compile it. */
	compiledRegex?: Pattern | null;
}

/** A group as matched: PostHog's `FilterGroupNode`. */
export interface FilterGroup {
	type: "AND" | "OR";
	values: Array<FilterLeaf | FilterGroup>;
}

/** The record columns a `log` filter names, and the column each reads. */
export const LOG_COLUMNS = {
	message: "body",
	severity_level: "severity_text",
	service_name: "service_name",
	trace_id: "trace_id",
	span_id: "span_id",
	event_name: "event_name",
	instrumentation_scope: "instrumentation_scope",
} as const satisfies Record<string, keyof FilteredRecord>;

function isGroup(node: FilterLeaf | FilterGroup): node is FilterGroup {
	const maybe = node as FilterGroup;
	return Array.isArray(maybe.values) && (maybe.type === "AND" || maybe.type === "OR");
}

/**
 * Filters in this API's shape as PostHog's group: a list or `all` an AND,
 * `any` an OR. Null for anything else, which no rule the API wrote holds.
 */
export function asGroup(filters: unknown): FilterGroup | null {
	const node = (value: unknown, depth: number): FilterLeaf | FilterGroup | null => {
		// Past the cap the group holds of nothing anyway; stop reading it.
		if (depth > MAX_FILTER_DEPTH + 1) return null;
		if (Array.isArray(value)) return group("AND", value, depth);
		if (typeof value !== "object" || value === null) return null;
		const record = value as Record<string, unknown>;
		if (Array.isArray(record.any)) return group("OR", record.any, depth);
		if (Array.isArray(record.all)) return group("AND", record.all, depth);
		if (typeof record.key !== "string") return null;
		return { ...(record as unknown as FilterLeaf) };
	};
	const group = (type: "AND" | "OR", values: unknown[], depth: number): FilterGroup | null => {
		const children: Array<FilterLeaf | FilterGroup> = [];
		for (const value of values) {
			const child = node(value, depth + 1);
			if (child === null) return null;
			children.push(child);
		}
		return { type, values: children };
	};
	return Array.isArray(filters) ? group("AND", filters, 0) : null;
}

/**
 * How deep a request's filters nest, as `filterGroupDepth` counts them, read
 * before anything else checks them: past the cap it stops, so no request
 * makes a check recurse further.
 */
export function filtersDepth(value: unknown, depth = 0): number {
	if (depth > MAX_FILTER_DEPTH) return depth;
	let children: unknown[] | null = null;
	if (Array.isArray(value)) children = value;
	else if (typeof value === "object" && value !== null) {
		const record = value as Record<string, unknown>;
		if (Array.isArray(record.any)) children = record.any;
		else if (Array.isArray(record.all)) children = record.all;
	}
	if (children === null) return depth;
	let deepest = depth;
	for (const child of children) {
		deepest = Math.max(deepest, filtersDepth(child, depth + 1));
		if (deepest > MAX_FILTER_DEPTH) break;
	}
	return deepest;
}

/** How deep groups nest: a list of filters is 1, a group within it 2. PostHog's `filter_group_depth`. */
export function filterGroupDepth(node: FilterLeaf | FilterGroup, depth = 0): number {
	if (depth > MAX_FILTER_DEPTH) return depth;
	if (!isGroup(node)) return depth;
	let maxChild = depth;
	for (const child of node.values) {
		const d = filterGroupDepth(child, depth + 1);
		if (d > maxChild) maxChild = d;
	}
	return maxChild;
}

/** Groups and filters, together. PostHog's `filter_group_node_count`. */
export function filterGroupNodeCount(node: FilterLeaf | FilterGroup): number {
	if (!isGroup(node)) return 1;
	let total = 1;
	for (const child of node.values) {
		total += filterGroupNodeCount(child);
		if (total > MAX_FILTER_NODES) return total;
	}
	return total;
}

/** Filters' values: a list counts its length. PostHog's `filter_group_leaf_value_count`. */
export function filterGroupValueCount(node: FilterLeaf | FilterGroup): number {
	if (!isGroup(node)) {
		if (Array.isArray(node.value)) return node.value.length;
		return node.value === undefined || node.value === null ? 0 : 1;
	}
	let total = 0;
	for (const child of node.values) {
		total += filterGroupValueCount(child);
		if (total > MAX_FILTER_VALUES) return total;
	}
	return total;
}

/** Whether a filter compares with a text longer than the cap. PostHog's `filter_group_has_oversized_value`. */
export function filterGroupHasOversizedValue(node: FilterLeaf | FilterGroup): boolean {
	if (!isGroup(node)) {
		const candidates = Array.isArray(node.value) ? node.value : [node.value];
		return candidates.some(
			(value) => typeof value === "string" && value.length > MAX_FILTER_VALUE_LENGTH,
		);
	}
	return node.values.some(filterGroupHasOversizedValue);
}

/**
 * Whether a group holds no filter: one that holds of nothing, so a rule with
 * it never applies. PostHog's `filter_group_has_empty_group`; the depth is
 * checked first.
 */
export function filterGroupHasEmptyGroup(node: FilterLeaf | FilterGroup): boolean {
	if (!isGroup(node)) return false;
	if (node.values.length === 0) return true;
	return node.values.some(filterGroupHasEmptyGroup);
}

/**
 * A rule's filters, ready to match each record: null where there are none to
 * read, or past a cap, which holds of nothing. Each `regex` compiled once
 * here, not once a record. PostHog's `parseFilterGroup`, but for its
 * unwrapping of the envelope its UI writes, which this shape has not.
 */
export function compileFilters(filters: unknown): FilterGroup | null {
	const group = asGroup(filters);
	if (group === null) return null;
	if (filterGroupDepth(group) > MAX_FILTER_DEPTH) return null;
	if (filterGroupNodeCount(group) > MAX_FILTER_NODES) return null;
	if (filterGroupValueCount(group) > MAX_FILTER_VALUES) return null;
	compileLeaves(group);
	return group;
}

function compileLeaves(node: FilterLeaf | FilterGroup): void {
	if (isGroup(node)) {
		for (const child of node.values) compileLeaves(child);
		return;
	}
	if (node.type === "log" && (node.key === "trace_id" || node.key === "span_id")) {
		node.value = Array.isArray(node.value)
			? node.value.map((one) => idValue(String(one)))
			: node.value === undefined || node.value === null
				? node.value
				: idValue(String(node.value));
	}
	if (node.operator === "regex" || node.operator === "not_regex") {
		node.compiledRegex =
			node.value === undefined || node.value === null ? null : compileLeafRegex(node.value);
	}
}

/**
 * A trace or span id as a filter compares it, as a question reads one
 * (`@plovent/api`'s `idValue`): hex as it is, base64 as its bytes' hex.
 */
function idValue(value: string): string {
	if (/^[0-9a-fA-F]+$/.test(value) && value.length % 2 === 0) return value;
	try {
		const bytes = Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
		return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
	} catch {
		return value;
	}
}

/** A filter's pattern compiled as PostHog's are: any case, `.` matching newlines. */
export function compileLeafRegex(value: unknown): Pattern | null {
	return pattern(String(value), "is");
}

/** Whether a record holds of a group: none of an empty one, nor past 16 deep. */
export function matchFilterGroup(group: FilterGroup, record: FilteredRecord, depth = 0): boolean {
	if (depth >= MAX_FILTER_DEPTH) return false;
	if (!group.values || group.values.length === 0) return false;
	if (group.type === "OR") return group.values.some((child) => matchOne(child, record, depth + 1));
	// Default to AND for any unrecognised operator.
	return group.values.every((child) => matchOne(child, record, depth + 1));
}

function matchOne(node: FilterLeaf | FilterGroup, record: FilteredRecord, depth: number): boolean {
	if (isGroup(node)) return matchFilterGroup(node, record, depth);
	return matchPropertyFilter(node, lookupRecordValue(node, record));
}

function own(map: Readonly<Record<string, string>>, key: string): string | undefined {
	return Object.hasOwn(map, key) ? map[key] : undefined;
}

/** The value of a record a filter reads; undefined where the record has none. */
export function lookupRecordValue(filter: FilterLeaf, record: FilteredRecord): string | undefined {
	const key = filter.key;
	if (filter.type === "log") {
		const column = (LOG_COLUMNS as Record<string, keyof FilteredRecord>)[key];
		const value = column === undefined ? undefined : record[column];
		return typeof value === "string" ? value : undefined;
	}
	if (key === "service_name" || key === "service.name") return record.service_name;
	if (key === "severity_text" || key === "level" || key === "severity_level") {
		return record.severity_text;
	}
	if (key === "message") return record.body;
	if (filter.type === "log_resource_attribute") return own(record.resource_attributes, key);
	return own(record.attributes, key);
}

/** Whether a value holds of one filter. PostHog's `matchPropertyFilter`. */
export function matchPropertyFilter(
	filter: FilterLeaf,
	overrideValue: FilterValue | null | undefined,
): boolean {
	const operator = filter.operator ?? "exact";
	const value = filter.value;

	if (operator === "is_set") {
		return overrideValue !== undefined && overrideValue !== null && overrideValue !== "";
	}
	if (operator === "is_not_set") {
		return overrideValue === undefined || overrideValue === null || overrideValue === "";
	}

	// For every remaining operator, a missing override never matches.
	if (overrideValue === undefined || overrideValue === null) return false;

	// Nor does a filter with no value: the operators below would compare with "undefined".
	if (value === undefined || value === null) return false;

	if (operator === "exact" || operator === "in") return matchExact(value, overrideValue);
	if (operator === "is_not" || operator === "not_in") return !matchExact(value, overrideValue);

	if (operator === "icontains") {
		return String(overrideValue).toLowerCase().includes(String(value).toLowerCase());
	}
	if (operator === "not_icontains") {
		return !String(overrideValue).toLowerCase().includes(String(value).toLowerCase());
	}

	if (operator === "starts_with" || operator === "not_starts_with") {
		const matches = String(overrideValue).toLowerCase().startsWith(String(value).toLowerCase());
		return operator === "starts_with" ? matches : !matches;
	}
	if (operator === "ends_with" || operator === "not_ends_with") {
		const matches = String(overrideValue).toLowerCase().endsWith(String(value).toLowerCase());
		return operator === "ends_with" ? matches : !matches;
	}

	if (operator === "regex" || operator === "not_regex") {
		// The pattern compiled with the rule; null where RE2 could not compile it.
		let rx = filter.compiledRegex;
		if (rx === undefined) rx = compileLeafRegex(value);
		if (rx === null) return false;
		const matches = rx.test(String(overrideValue));
		return operator === "regex" ? matches : !matches;
	}

	if (operator === "gt" || operator === "gte" || operator === "lt" || operator === "lte") {
		return compareNumeric(value, overrideValue, operator);
	}

	return false;
}

function matchExact(value: FilterValue | FilterValue[], overrideValue: FilterValue): boolean {
	if (isTruthyOrFalsyValue(value)) {
		const truthy = isTrueValue(value);
		return String(overrideValue).toLowerCase() === String(truthy).toLowerCase();
	}
	if (Array.isArray(value)) {
		const overrideStr = String(overrideValue).toLowerCase();
		return value.some((v) => String(v).toLowerCase() === overrideStr);
	}
	return String(value).toLowerCase() === String(overrideValue).toLowerCase();
}

const TRUTHY_OR_FALSY = new Set(["true", "True", "false", "False"]);

// PostHog's `is_truthy_or_falsy_property_value` (posthog/queries/base.py).
function isTruthyOrFalsyValue(v: unknown): boolean {
	if (v === true || v === false) return true;
	if (typeof v === "string") return TRUTHY_OR_FALSY.has(v);
	if (Array.isArray(v) && v.length === 1) {
		const inner: unknown = v[0];
		if (inner === true || inner === false) return true;
		if (typeof inner === "string") return TRUTHY_OR_FALSY.has(inner);
	}
	return false;
}

function isTrueValue(v: unknown): boolean {
	if (v === true) return true;
	if (typeof v === "string") return v === "true" || v === "True";
	if (Array.isArray(v) && v.length === 1) return isTrueValue(v[0]);
	return false;
}

function compareNumeric(
	value: FilterValue | FilterValue[],
	overrideValue: FilterValue,
	operator: "gt" | "gte" | "lt" | "lte",
): boolean {
	// Numbers where the filter's value parses as one and the record's does too; else text.
	const parsedValue = typeof value === "number" ? value : Number.parseFloat(String(value));
	if (Number.isFinite(parsedValue)) {
		const overrideNum =
			typeof overrideValue === "number" ? overrideValue : Number.parseFloat(String(overrideValue));
		if (Number.isFinite(overrideNum)) return cmp(overrideNum, parsedValue, operator);
	}
	return cmp(String(overrideValue), String(value), operator);
}

function cmp<T extends number | string>(
	lhs: T,
	rhs: T,
	operator: "gt" | "gte" | "lt" | "lte",
): boolean {
	switch (operator) {
		case "gt":
			return lhs > rhs;
		case "gte":
			return lhs >= rhs;
		case "lt":
			return lhs < rhs;
		case "lte":
			return lhs <= rhs;
	}
}
