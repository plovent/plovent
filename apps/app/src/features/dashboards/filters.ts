/**
 * A dashboard's own filters (API.md §5.28), laid over every insight on it,
 * and a tile's (`filters_overrides`), laid over the dashboard's for that
 * tile alone: the window, property filters, a breakdown, the interval and
 * whether test accounts are left out, as a form edits them, and said in a
 * few words each. What the form can't say (a cohort's filter, a group of
 * them, several breakdowns) is kept as it was saved, shown, and taken out
 * whole.
 */

import * as v from "valibot";

import { RANGES, rangeOf, TYPED_RANGE } from "../../lib/search.ts";

/**
 * A dashboard's URL: `over`, a window a viewer looks at it over in place
 * of its own, for this view alone, nothing saved.
 */
export const DashboardSearch = v.object({
	over: v.fallback(
		v.optional(
			v.pipe(
				v.string(),
				v.check((value) => value in RANGES || TYPED_RANGE.test(value)),
			),
		),
		undefined,
	),
});
export type DashboardSearch = v.InferOutput<typeof DashboardSearch>;

/** The operators the form offers a property filter. */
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

export type PropertyType = "event" | "person";

export interface PropertyDraft {
	kind: "property";
	type: PropertyType;
	key: string;
	operator: Operator;
	value: string;
}

/** A filter the form can't say, kept as it was saved. */
export interface KeptFilter {
	kind: "kept";
	filter: unknown;
}

export type FilterDraft = PropertyDraft | KeptFilter;

/**
 * The breakdown laid over every insight: each insight's own (`undefined`),
 * none (`[]`, which clears theirs), one property, or several kept as saved.
 */
export type BreakdownDraft =
	| undefined
	| "none"
	| { type: PropertyType; property: string }
	| { kept: unknown[] };

export interface WindowShape {
	from?: string | number;
	to?: string | number;
}

/** The intervals a layer may lay over a trend's, a funnel's, a stickiness' or a lifecycle's. */
export const INTERVALS = ["hour", "day", "week", "month"] as const;
export type Interval = (typeof INTERVALS)[number];

export const INTERVAL_LABELS: Record<Interval, string> = {
	hour: "Hourly",
	day: "Daily",
	week: "Weekly",
	month: "Monthly",
};

/** Test accounts left out (`true`), kept in (`false`), or as the layer below says (`""`). */
export type TestAccountsDraft = "" | "out" | "in";

export interface FiltersDraft {
	/** A range (`30d`); "" for the layer below's window; or a window the choices can't say, kept. */
	range: string | { kept: WindowShape };
	filters: FilterDraft[];
	breakdown: BreakdownDraft;
	/** An interval, or "" for the layer below's. */
	interval: Interval | "";
	testAccounts: TestAccountsDraft;
	/** The rest of what was saved, sent back as it was: a breakdown's limit, say. */
	rest: Record<string, unknown>;
}

/** The windows offered, beside each insight's own. */
export const WINDOW_CHOICES = ["24h", "7d", "30d", "90d", "6m", "12m"] as const;

export const NEW_FILTER: PropertyDraft = {
	kind: "property",
	type: "event",
	key: "",
	operator: "exact",
	value: "",
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** A range a window is, where it is one: from so long ago until now. */
export function rangeOfWindow(window: unknown): string | null {
	if (!isRecord(window) || window.to !== undefined || typeof window.from !== "string") return null;
	const range = /^-(.+)$/.exec(window.from)?.[1];
	return range !== undefined && (range in RANGES || TYPED_RANGE.test(range)) ? range : null;
}

const scalarText = (value: unknown) =>
	typeof value === "string" || typeof value === "number" || typeof value === "boolean"
		? String(value)
		: null;

function filterDraftOf(filter: unknown): FilterDraft {
	if (
		isRecord(filter) &&
		(filter.type === "event" || filter.type === "person") &&
		typeof filter.key === "string" &&
		Object.keys(filter).every((key) => ["type", "key", "operator", "value"].includes(key))
	) {
		const operator = (filter.operator ?? "exact") as string;
		const value = filter.value === undefined ? "" : scalarText(filter.value);
		if (operator in OPERATORS && value !== null) {
			return {
				kind: "property",
				type: filter.type,
				key: filter.key,
				operator: operator as Operator,
				value,
			};
		}
	}
	return { kind: "kept", filter };
}

function breakdownDraftOf(breakdowns: unknown): BreakdownDraft {
	if (breakdowns === undefined) return undefined;
	if (Array.isArray(breakdowns) && breakdowns.length === 0) return "none";
	if (Array.isArray(breakdowns) && breakdowns.length === 1) {
		const one = breakdowns[0];
		if (
			isRecord(one) &&
			(one.type === "event" || one.type === "person") &&
			typeof one.property === "string" &&
			Object.keys(one).every((key) => key === "type" || key === "property")
		)
			return { type: one.type, property: one.property };
	}
	return { kept: Array.isArray(breakdowns) ? breakdowns : [breakdowns] };
}

/** A dashboard's saved filters, as the form edits them. */
export function draftOf(saved: Record<string, unknown>): FiltersDraft {
	const { window, filters, breakdowns, interval, filter_test_accounts, ...rest } = saved;
	const known = (INTERVALS as readonly unknown[]).includes(interval);
	return {
		range:
			window === undefined
				? ""
				: (rangeOfWindow(window) ?? { kept: (isRecord(window) ? window : {}) as WindowShape }),
		filters: Array.isArray(filters) ? filters.map(filterDraftOf) : [],
		breakdown: breakdownDraftOf(breakdowns),
		interval: known ? (interval as Interval) : "",
		testAccounts:
			filter_test_accounts === true ? "out" : filter_test_accounts === false ? "in" : "",
		rest: {
			...rest,
			...(interval === undefined || known ? {} : { interval }),
			...(typeof filter_test_accounts === "boolean" || filter_test_accounts === undefined
				? {}
				: { filter_test_accounts }),
		},
	};
}

/** A value typed as the API compares it: a number where the operator compares numbers. */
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

/** Whether every filter the form edits names its property. */
export const complete = (draft: FiltersDraft) =>
	draft.filters.every((filter) => filter.kind === "kept" || filter.key.trim() !== "") &&
	(typeof draft.breakdown !== "object" ||
		"kept" in draft.breakdown ||
		draft.breakdown.property.trim() !== "");

/** The filters as a dashboard's `PATCH` sends them: replaced whole. */
export function filtersOf(draft: FiltersDraft): Record<string, unknown> {
	const { range, breakdown } = draft;
	const breakdowns =
		breakdown === undefined
			? undefined
			: breakdown === "none"
				? []
				: "kept" in breakdown
					? breakdown.kept
					: [{ type: breakdown.type, property: breakdown.property.trim() }];
	const filters = draft.filters.map((filter) =>
		filter.kind === "kept"
			? filter.filter
			: {
					type: filter.type,
					key: filter.key.trim(),
					operator: filter.operator,
					...(VALUELESS.includes(filter.operator)
						? {}
						: { value: typedValue(filter.operator, filter.value) }),
				},
	);
	return {
		...draft.rest,
		...(range === ""
			? {}
			: { window: typeof range === "string" ? { from: `-${range}` } : range.kept }),
		...(filters.length ? { filters } : {}),
		...(breakdowns === undefined ? {} : { breakdowns }),
		...(draft.interval === "" ? {} : { interval: draft.interval }),
		...(draft.testAccounts === "" ? {} : { filter_test_accounts: draft.testAccounts === "out" }),
	};
}

/** A tile's own filters said as its note: "Last 7 days · By $os · this tile"; null for none. */
export function tileNote(overrides: Record<string, unknown>): string | null {
	const said = describe(overrides).map((one) => one.replace(/^The last /, "Last "));
	if (overrides.ignore_dashboard_filters === true) said.push("Dashboard's filters left out");
	return said.length ? [...said, "this tile"].join(" · ") : null;
}

/** A range said as a window: "the last 30 days". */
export const rangeLabel = (range: string) => `the last ${rangeOf(range).long}`;

const instant = (value: string | number | undefined) =>
	typeof value === "number" ? new Date(value).toISOString().slice(0, 10) : value;

/** A window said in words. */
export function windowLabel(window: unknown): string {
	const range = rangeOfWindow(window);
	if (range) return rangeLabel(range);
	const { from, to } = (isRecord(window) ? window : {}) as WindowShape;
	if (from !== undefined && to !== undefined) return `${instant(from)} to ${instant(to)}`;
	if (from !== undefined) return `since ${instant(from)}`;
	return `until ${instant(to)}`;
}

/** A property filter said in words: "$browser is Chrome". */
export function filterLabel(filter: unknown): string {
	const draft = filterDraftOf(filter);
	if (draft.kind === "property") {
		const said = OPERATORS[draft.operator];
		return VALUELESS.includes(draft.operator)
			? `${draft.key} ${said}`
			: `${draft.key} ${said} ${draft.value}`;
	}
	if (isRecord(filter) && filter.type === "cohort") {
		return `${filter.operator === "not_in" ? "Not in" : "In"} cohort ${String(filter.value)}`;
	}
	if (isRecord(filter) && Array.isArray(filter.all)) return `All of ${filter.all.length} filters`;
	if (isRecord(filter) && typeof filter.key === "string") {
		const value = scalarText(filter.value);
		return value === null ? filter.key : `${filter.key}: ${value}`;
	}
	return "A filter";
}

const breakdownName = (one: unknown) =>
	isRecord(one) && typeof one.property === "string"
		? one.property
		: isRecord(one) && typeof one.type === "string"
			? one.type
			: "a breakdown";

/** Each filter in force, said in a few words, as the dashboard shows what's on. */
export function describe(saved: Record<string, unknown>): string[] {
	const said: string[] = [];
	if (saved.window !== undefined) {
		const window = windowLabel(saved.window);
		said.push(window.charAt(0).toUpperCase() + window.slice(1));
	}
	if (Array.isArray(saved.filters)) said.push(...saved.filters.map(filterLabel));
	if (Array.isArray(saved.breakdowns)) {
		said.push(
			saved.breakdowns.length === 0
				? "No breakdown"
				: `By ${saved.breakdowns.map(breakdownName).join(", ")}`,
		);
	}
	if (typeof saved.interval === "string")
		said.push(
			(INTERVALS as readonly string[]).includes(saved.interval)
				? INTERVAL_LABELS[saved.interval as Interval]
				: `By ${saved.interval}`,
		);
	if (saved.filter_test_accounts === true) said.push("Test accounts left out");
	if (saved.filter_test_accounts === false) said.push("Test accounts kept in");
	return said;
}
