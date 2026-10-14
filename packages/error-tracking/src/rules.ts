/**
 * Error tracking's rules (`rust/cymbal/src/modes/processing/rules` and
 * `products/error_tracking/backend/logic/rules.py` at PostHog `6e7cc9f`):
 * filters over an exception event, tried in order, the first match
 * deciding. A grouping rule gives every exception it matches one issue; a
 * suppression rule drops them, or a share of them; a severity rule sets a
 * new issue's severity.
 *
 * A rule's filters mean what a question's do (API.md §5.2) over the event
 * as the rule sees it, and `$exception_types`, `$exception_values`,
 * `$exception_sources` and `$exception_functions` are lists, as PostHog's
 * `property_to_expr` reads them: a positive operator holds when an element
 * matches, a negative one when none does, `is_set` when there is one.
 * PostHog runs its rules compiled to HogVM, whose comparisons of a number
 * property to text differ from its own questions'; here there is one
 * meaning, the questions'.
 */

import { pattern } from "@plovent/flags";
import { type FilterNode, type PropertyFilter, versionKey, versionOf } from "@plovent/query";
import type { Severity } from "./exceptions.ts";
import type { Json } from "./serde.ts";

export type RuleKind = "suppression" | "grouping" | "severity";

export const RULE_KINDS: readonly RuleKind[] = ["suppression", "grouping", "severity"];

export interface StoredRule {
	id: string;
	kind: RuleKind;
	/** The filters as sent, which the API answers with. */
	filters: unknown;
	/** The filters as checked, which events are matched by. */
	tree: FilterNode[];
	order_key: number;
	/** A suppression rule's share of matches dropped, 0 to 1. */
	sampling_rate?: number;
	/** A severity rule's severity. */
	severity?: Severity;
	/** A grouping rule's note. */
	description?: string;
	created_at: number;
	updated_at: number;
}

/** The exception properties that are lists of text. */
export const EXCEPTION_ARRAYS = new Set([
	"$exception_types",
	"$exception_values",
	"$exception_sources",
	"$exception_functions",
]);

const NEGATIVE: Readonly<Record<string, PropertyFilter["operator"]>> = {
	is_not: "exact",
	not_icontains: "icontains",
	not_starts_with: "starts_with",
	not_ends_with: "ends_with",
	not_regex: "regex",
	not_between: "between",
};

/** A property's text, as the events table's SQL reads it; null when missing. */
function textOf(value: unknown): string | null {
	if (value === undefined || value === null) return null;
	if (typeof value === "string") return value;
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	return JSON.stringify(value);
}

const DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function numberOf(text: string | null): number | null {
	if (text === null || !DECIMAL.test(text)) return null;
	const n = Number(text);
	return Number.isFinite(n) ? n : null;
}

/** ClickHouse's `.` matches a line break, as PostHog's regex runs on it. */
const dotAll = (value: string) => `(?s)${value}`;

/** Whether a positive operator holds for one text: the questions' meaning (`match.ts` in `@plovent/flags`). */
function holds(filter: PropertyFilter, x: string | null): boolean {
	const values = "value" in filter && Array.isArray(filter.value) ? (filter.value as string[]) : [];
	const lower = x?.toLowerCase() ?? null;
	const anyValue = (test: (x: string, value: string) => boolean) =>
		x !== null && values.some((value) => test(x, value));
	switch (filter.operator) {
		case "exact":
			return x !== null && filter.value.includes(x);
		case "icontains":
			return lower !== null && values.some((value) => lower.includes(value.toLowerCase()));
		case "starts_with":
			return lower !== null && values.some((value) => lower.startsWith(value.toLowerCase()));
		case "ends_with":
			return lower !== null && values.some((value) => lower.endsWith(value.toLowerCase()));
		case "regex":
			return anyValue((x, value) => pattern(dotAll(value))?.test(x) ?? false);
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
		case "is_set":
			return x !== null;
		case "semver_eq":
		case "semver_neq":
		case "semver_gt":
		case "semver_gte":
		case "semver_lt":
		case "semver_lte":
		case "semver_tilde":
		case "semver_caret":
		case "semver_wildcard": {
			const version = x === null ? null : versionOf(x);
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
				default:
					return key >= versionKey(filter.value[0]) && key < versionKey(filter.value[1]);
			}
		}
		default:
			return false;
	}
}

/** Whether one event filter holds for the properties. */
function leaf(filter: PropertyFilter, properties: Json): boolean {
	const value = properties[filter.key];
	if (EXCEPTION_ARRAYS.has(filter.key)) {
		const elements = Array.isArray(value)
			? value.map((element) => (typeof element === "string" ? element : JSON.stringify(element)))
			: [];
		if (filter.operator === "is_set") return elements.length > 0;
		if (filter.operator === "is_not_set") return elements.length === 0;
		const positive = NEGATIVE[filter.operator];
		const asPositive = (positive ? { ...filter, operator: positive } : filter) as PropertyFilter;
		const found = elements.some((element) => holds(asPositive, element));
		return positive ? !found : found;
	}
	const x = textOf(value);
	if (filter.operator === "is_not_set") return x === null;
	const positive = NEGATIVE[filter.operator];
	if (positive) return !holds({ ...filter, operator: positive } as PropertyFilter, x);
	return holds(filter, x);
}

/** Whether the filters hold for the event as a rule sees it: a list of filters must all. */
export function matchesRule(tree: readonly FilterNode[], properties: Json): boolean {
	return tree.every((node) => matchesNode(node, properties));
}

function matchesNode(node: FilterNode, properties: Json): boolean {
	if ("any" in node) return node.any.some((child) => matchesNode(child, properties));
	if ("all" in node) return node.all.every((child) => matchesNode(child, properties));
	if (node.type !== "event") return false;
	return leaf(node as PropertyFilter, properties);
}

/** The order rules are tried in: `order_key`, then made first, then by id. */
export const ruleOrder = (a: StoredRule, b: StoredRule) =>
	a.order_key - b.order_key ||
	a.created_at - b.created_at ||
	(a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** The first rule of a kind whose filters hold. */
export function firstMatch(
	rules: readonly StoredRule[],
	kind: RuleKind,
	properties: Json,
): StoredRule | undefined {
	return rules
		.filter((rule) => rule.kind === kind)
		.sort(ruleOrder)
		.find((rule) => matchesRule(rule.tree, properties));
}

/**
 * Whether a suppression rule that matched drops this event: always at a rate
 * of 1, never at 0, otherwise the event's uuid as a 128-bit number modulo
 * 10,000 under the rate's share of it, so each event is decided the same
 * way every time (`suppression.rs`).
 */
export function sampledOut(rate: number, uuid: string): boolean {
	if (rate >= 1) return true;
	if (rate <= 0) return false;
	const hex = uuid.replaceAll("-", "");
	if (!/^[0-9a-fA-F]{32}$/.test(hex)) return true;
	return BigInt(`0x${hex}`) % 10_000n < BigInt(Math.floor(rate * 10_000));
}

/** The first suppression rule that drops the event, if any. */
export function suppressingRule(
	rules: readonly StoredRule[],
	properties: Json,
	uuid: string,
): StoredRule | undefined {
	return rules
		.filter((rule) => rule.kind === "suppression")
		.sort(ruleOrder)
		.find(
			(rule) => matchesRule(rule.tree, properties) && sampledOut(rule.sampling_rate ?? 1, uuid),
		);
}

const CLIENT_KEYS = new Set(["$exception_types", "$exception_values"]);
const CLIENT_OPERATORS = new Set(["exact", "is_not", "icontains", "not_icontains"]);

/**
 * The suppression rules posthog-js applies itself, in PostHog's shape, for
 * remote config's `errorTracking.suppressionRules` (`get_client_safe_suppression_rules`):
 * every match dropped, and one flat group of the exception's types or
 * messages compared as posthog-js compares them.
 */
export function clientSuppressionRules(rules: readonly StoredRule[]): Json[] {
	return rules
		.filter((rule) => rule.kind === "suppression" && (rule.sampling_rate ?? 1) === 1)
		.sort(ruleOrder)
		.flatMap((rule) => {
			const group = flatGroup(rule.tree);
			if (!group) return [];
			const leaves = group.leaves;
			if (
				leaves.length === 0 ||
				!leaves.every(
					(one) =>
						one.type === "event" &&
						CLIENT_KEYS.has(one.key) &&
						CLIENT_OPERATORS.has(one.operator) &&
						"value" in one &&
						Array.isArray(one.value),
				)
			) {
				return [];
			}
			return [
				{
					type: group.type,
					values: leaves.map((one) => ({
						key: one.key,
						type: "event",
						operator: one.operator,
						value: (one as { value: string[] }).value,
					})),
				},
			];
		});
}

/** A rule's filters as one flat group of leaves, if they are one. */
function flatGroup(
	tree: readonly FilterNode[],
): { type: "AND" | "OR"; leaves: PropertyFilter[] } | null {
	const isLeaf = (node: FilterNode): node is PropertyFilter => !("any" in node) && !("all" in node);
	if (tree.length === 1) {
		const only = tree[0] as FilterNode;
		if ("any" in only && only.any.every(isLeaf)) return { type: "OR", leaves: only.any };
		if ("all" in only && only.all.every(isLeaf)) return { type: "AND", leaves: only.all };
	}
	return tree.every(isLeaf) ? { type: "AND", leaves: [...tree] } : null;
}
