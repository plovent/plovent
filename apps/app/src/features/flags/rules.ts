/**
 * A flag's rules said as a person reads them (FLAGS.md): who each rule is
 * for, and what they get. Rules are tried in order; the first whose
 * conditions match decides.
 */

import type { FlagRule } from "@plovent/api/schema";
import type * as v from "valibot";

import type { FlagObject } from "../../lib/api.ts";

export type Rule = v.InferOutput<typeof FlagRule>;
type Condition = Rule["targeting"]["properties"][number];

const OPERATORS: Record<string, string> = {
	exact: "is",
	is_not: "is not",
	icontains: "contains",
	not_icontains: "doesn't contain",
	regex: "matches",
	not_regex: "doesn't match",
	gt: ">",
	gte: "≥",
	lt: "<",
	lte: "≤",
	is_set: "is set",
	is_not_set: "is not set",
	is_date_before: "is before",
	is_date_after: "is after",
	semver_eq: "is version",
	semver_gt: "is a version above",
	semver_lt: "is a version below",
};

/** A value as a rule says it: a list joined with "or", text quoted. */
export function valueOf(value: unknown): string {
	if (Array.isArray(value)) return value.map(valueOf).join(" or ");
	if (typeof value === "string") return `"${value}"`;
	if (value === null || value === undefined) return "nothing";
	if (typeof value === "object") return JSON.stringify(value);
	return String(value);
}

/** One condition: email contains "@acme.com", in cohort 4, the flag beta is true. */
export function conditionOf(condition: Condition): string {
	const not = condition.negation ? "not " : "";
	if (condition.type === "cohort") {
		const out = (condition.operator === "not_in") !== Boolean(condition.negation);
		return `${out ? "not in" : "in"} cohort ${condition.value}`;
	}
	if (condition.type === "flag") {
		return `${not}the flag ${condition.key} is ${valueOf(condition.value).replaceAll('"', "")}`;
	}
	const operator = OPERATORS[condition.operator ?? "exact"] ?? condition.operator ?? "is";
	const subject = condition.type === "group" ? `the group's ${condition.key}` : condition.key;
	const unary = condition.operator === "is_set" || condition.operator === "is_not_set";
	return `${not}${subject} ${operator}${unary ? "" : ` ${valueOf(condition.value)}`}`;
}

/** Whom a rule is for: everyone, or its conditions, all of which must hold. */
export const whoOf = (rule: Rule) =>
	rule.targeting.properties.length === 0
		? "Everyone"
		: rule.targeting.properties.map(conditionOf).join(", and ");

/** What a rule gives those it's for. */
export function whatOf(rule: Rule): string {
	if (rule.rule_type === "targeted_release") return `get ${valueOf(rule.value)}`;
	if (rule.rule_type === "percentage_rollout") {
		return `${rule.rollout_percentage}% get ${valueOf(rule.value)}`;
	}
	const split = rule.variants.map((variant) => `${variant.key} ${variant.weight}%`).join(", ");
	return `${rule.rollout_percentage}% in the experiment${rule.paused ? ", paused" : ""}: ${split}`;
}

/** A flag in a few words, as its list row says it: what its first rule serves, and how many more. */
export function summaryOf(flag: FlagObject): string {
	const [first, ...rest] = flag.filters.rules as Rule[];
	if (!first) return "No rules: everyone gets the default";
	const said = `${whoOf(first)}: ${whatOf(first)}`;
	return rest.length
		? `${said}, and ${rest.length} more ${rest.length === 1 ? "rule" : "rules"}`
		: said;
}
