/**
 * A dynamic cohort's conditions (FLAGS.md §5) as the app edits them: all of
 * them or any, each a person property compared, or an event done, or not, in
 * the last so many days, weeks or months. A cohort the API holds in more
 * than that — nested groups, another cohort, the other behavioural kinds —
 * is said in words (`describe`) and edited by its name and description
 * alone, so the app never writes back less than it read.
 */

import type { CohortObject } from "../../lib/api.ts";

export type Match = "AND" | "OR";

/** The person property operators offered, and how a sentence says each. */
export const OPERATORS = {
	exact: "is",
	is_not: "is not",
	icontains: "contains",
	not_icontains: "doesn't contain",
	regex: "matches",
	gt: "is greater than",
	lt: "is less than",
	is_set: "is set",
	is_not_set: "is not set",
} as const;
export type Operator = keyof typeof OPERATORS;

/** Operators that take no value. */
export const VALUELESS: readonly Operator[] = ["is_set", "is_not_set"];

export const PERIODS = { day: "days", week: "weeks", month: "months" } as const;
export type Period = keyof typeof PERIODS;

export type Condition =
	| { kind: "property"; key: string; operator: Operator; value: string }
	| { kind: "event"; event: string; did: boolean; count: number; period: Period };

export interface Conditions {
	match: Match;
	conditions: Condition[];
}

export type Filters = NonNullable<CohortObject["filters"]>;

type Item = Record<string, unknown>;

const isItem = (value: unknown): value is Item =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** A value typed as the API compares it: a number where it's one and the operator compares numbers. */
function typedValue(operator: Operator, value: string): string | number {
	const trimmed = value.trim();
	if (
		(operator === "gt" || operator === "lt") &&
		trimmed !== "" &&
		Number.isFinite(Number(trimmed))
	)
		return Number(trimmed);
	return trimmed;
}

/** The conditions as the API takes a cohort's filters: one group of them. */
export function toFilters({ match, conditions }: Conditions): Filters {
	return {
		properties: {
			type: match,
			values: conditions.map((condition) =>
				condition.kind === "property"
					? {
							type: "person",
							key: condition.key.trim(),
							operator: condition.operator,
							...(VALUELESS.includes(condition.operator)
								? {}
								: { value: typedValue(condition.operator, condition.value) }),
						}
					: {
							type: "behavioral",
							key: condition.event,
							value: "performed_event",
							event_type: "events",
							time_value: condition.count,
							time_interval: condition.period,
							...(condition.did ? {} : { negation: true }),
						},
			),
		},
	};
}

function conditionOf(item: Item): Condition | null {
	if (item.type === "person") {
		const operator = (item.operator ?? "exact") as Operator;
		if (typeof item.key !== "string" || !(operator in OPERATORS) || item.negation) return null;
		const value = item.value;
		if (
			value !== undefined &&
			value !== null &&
			typeof value !== "string" &&
			typeof value !== "number"
		)
			return null;
		return { kind: "property", key: item.key, operator, value: value == null ? "" : String(value) };
	}
	if (item.type === "behavioral") {
		const period = item.time_interval as Period;
		if (
			item.value !== "performed_event" ||
			typeof item.key !== "string" ||
			(item.event_type !== undefined && item.event_type !== null && item.event_type !== "events") ||
			!(typeof item.time_value === "number" && item.time_value > 0) ||
			!(period in PERIODS) ||
			item.explicit_datetime ||
			(Array.isArray(item.event_filters) && item.event_filters.length > 0)
		)
			return null;
		return {
			kind: "event",
			event: item.key,
			did: !item.negation,
			count: item.time_value,
			period,
		};
	}
	return null;
}

/**
 * A cohort's filters as the app edits them, where they are no more than it
 * edits: one group of conditions, or one group holding one such group, as
 * PostHog writes them. Null where they are more.
 */
export function fromFilters(filters: Filters | null): Conditions | null {
	if (!filters) return null;
	let group = filters.properties as Item;
	const values = Array.isArray(group.values) ? (group.values as unknown[]) : null;
	if (!values) return null;
	if (values.length === 1 && isItem(values[0]) && Array.isArray(values[0].values)) {
		group = values[0];
	}
	const inner = group.values as unknown[];
	if (group.type !== "AND" && group.type !== "OR") return null;
	const conditions: Condition[] = [];
	for (const value of inner) {
		const condition = isItem(value) ? conditionOf(value) : null;
		if (!condition) return null;
		conditions.push(condition);
	}
	return { match: group.type, conditions };
}

/** Whether the conditions are whole: each names what it compares, and a value where it needs one. */
export function complete({ conditions }: Conditions): boolean {
	return (
		conditions.length > 0 &&
		conditions.every((condition) =>
			condition.kind === "property"
				? condition.key.trim() !== "" &&
					(VALUELESS.includes(condition.operator) || condition.value.trim() !== "")
				: condition.event !== "" && Number.isInteger(condition.count) && condition.count > 0,
		)
	);
}

const BEHAVIOURS: Record<string, string> = {
	performed_event: "did",
	performed_event_multiple: "did, several times,",
	performed_event_first_time: "did for the first time",
	performed_event_sequence: "did, then did another,",
	performed_event_regularly: "did regularly",
	stopped_performing_event: "stopped doing",
	restarted_performing_event: "started doing again",
};

const quoted = (value: unknown) =>
	Array.isArray(value) ? value.map((one) => `“${String(one)}”`).join(" or ") : `“${String(value)}”`;

/** One condition, or group, in words; a group's parts each a line under it. */
function describeItem(item: Item, depth: number): string[] {
	const indent = "  ".repeat(depth);
	const not = item.negation ? "not " : "";
	if (item.type === "AND" || item.type === "OR") {
		const values = Array.isArray(item.values) ? item.values.filter(isItem) : [];
		const head = `${indent}${item.type === "AND" ? "All of" : "Any of"}:`;
		return [head, ...values.flatMap((value) => describeItem(value, depth + 1))];
	}
	if (item.type === "person") {
		const operator = (item.operator ?? "exact") as string;
		const said = OPERATORS[operator as Operator] ?? operator.replaceAll("_", " ");
		const value = VALUELESS.includes(operator as Operator) ? "" : ` ${quoted(item.value)}`;
		return [`${indent}${not}${String(item.key)} ${said}${value}`];
	}
	if (item.type === "cohort") {
		const out = item.operator === "not_in";
		return [
			`${indent}${Boolean(item.negation) !== out ? "not " : ""}in cohort ${String(item.value)}`,
		];
	}
	if (item.type === "behavioral") {
		const did = BEHAVIOURS[String(item.value)] ?? String(item.value);
		const what = item.event_type === "actions" ? `action ${String(item.key)}` : String(item.key);
		const when =
			typeof item.time_value === "number" && typeof item.time_interval === "string"
				? ` in the last ${item.time_value} ${item.time_interval}${item.time_value === 1 ? "" : "s"}`
				: typeof item.explicit_datetime === "string" && item.explicit_datetime
					? ` since ${item.explicit_datetime}`
					: "";
		return [`${indent}${item.negation ? "didn't do" : did} ${what}${when}`];
	}
	return [`${indent}${JSON.stringify(item)}`];
}

/** A cohort's filters in words, a line each. */
export function describe(filters: Filters | null): string[] {
	if (!filters) return [];
	return describeItem(filters.properties as Item, 0);
}
