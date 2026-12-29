/**
 * Experiments' SQL as Basin SQL takes it: every metric's shape checked
 * against the dialect, and run in DataFusion, Basin SQL's engine, over the
 * rows DuckDB answers from, with the same answers. PostHog's own cases are
 * the API's (`experiments.node.test.ts`).
 */

import { afterAll, describe, expect, it } from "vitest";
import { stageInput, stageOutput } from "./basin-funnel.ts";
import { inflated, inflatedGroups } from "./big.fixture.ts";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect, DIALECTS } from "./dialect.ts";
import { EXPRESSION_ROW } from "./filters.ts";
import { comparable, datafusionWith, hasDuckDb, hasUv } from "./engines.fixture.ts";
import {
	cutPeriods,
	experimentExposuresQuery,
	type ExperimentMetric,
	experimentQuery,
	type ExperimentScope,
	type ExperimentSource,
	matchedScope,
	matchedVariants,
} from "./experiments.ts";
import {
	type Made,
	type MadeGroup,
	madeEngine,
	madeFusionTables,
	sessionId,
} from "./made.fixture.ts";
import type { BuildOptions, QueryPlan } from "./types.ts";
import { unkept } from "./project.fixture.ts";

const FLAG = "f";
/** A plain flag rolled out to some: its misses are its control where guardrails ask. */
const ROLLOUT_FLAG = "g";
/** An experiment's flag whose variants only their keys tell: numbers, an object, a shared value. */
const TYPED_FLAG = "v";
/** An experiment's flag with cookieless visitors among its exposures (API.md §5.46). */
const COOKIELESS_FLAG = "k";

const SCOPE: ExperimentScope = {
	flag: FLAG,
	arms: [
		{ key: "control", value: "control" },
		{ key: "test", value: "test" },
	],
	from: new Date("2020-01-10T00:00:00Z"),
	to: new Date("2020-01-15T00:00:00Z"),
	multiple_variants: "exclude",
	tests: {
		type: "person",
		key: "email",
		operator: "not_icontains",
		value: ["@posthog.com"],
	},
	now: new Date("2020-01-15T12:00:00Z"),
};

const AMOUNT: ExperimentSource = { event: "purchase", math: "sum", property: "amount" };
const STEPS = [{ event: "signup" }, { event: "purchase" }];

const SHAPES: Array<[string, ExperimentMetric, Partial<ExperimentScope>?]> = [
	["a sum", { kind: "mean", source: AMOUNT, window_s: 0 }],
	[
		"a count in a day's window",
		{ kind: "mean", source: { event: "purchase", math: "total" }, window_s: 86_400 },
	],
	["an average", { kind: "mean", source: { ...AMOUNT, math: "avg" }, window_s: 0 }],
	["the least and the most", { kind: "mean", source: { ...AMOUNT, math: "min" }, window_s: 0 }],
	[
		"sessions",
		{ kind: "mean", source: { event: "$pageview", math: "unique_session" }, window_s: 0 },
	],
	["people", { kind: "mean", source: { event: "purchase", math: "dau" }, window_s: 0 }],
	[
		"sessions' durations",
		{
			kind: "mean",
			source: { event: "$pageview", math: "sum", property: "$session_duration", session: true },
			window_s: 0,
		},
	],
	[
		"sessions' page views, in a day's window, clamped",
		{
			kind: "mean",
			source: { event: "$pageview", math: "avg", property: "$pageview_count", session: true },
			window_s: 86_400,
			outliers: { upper: 0.5 },
		},
	],
	[
		"a sum in SQL",
		{
			kind: "mean",
			source: {
				event: "purchase",
				math: "sql",
				sql: {
					// As `sum(try_cast(properties.amount AS DOUBLE))` compiles: within Basin
					// SQL's cap on JSON (`json.ts`), as every read is.
					sql: {
						duckdb: `sum(try_cast(${DIALECTS.duckdb.jsonText(`${EXPRESSION_ROW}properties`, "'amount'")} AS DOUBLE))`,
						r2sql: `sum(try_cast(${DIALECTS.r2sql.jsonText(`${EXPRESSION_ROW}properties`, "'amount'")} AS DOUBLE))`,
					},
					columns: ["properties"],
				},
			},
			window_s: 0,
		},
	],
	["clamped", { kind: "mean", source: AMOUNT, window_s: 0, outliers: { lower: 0.2, upper: 0.8 } }],
	["a threshold", { kind: "mean", source: AMOUNT, window_s: 0, threshold: 10 }],
	["CUPED", { kind: "mean", source: AMOUNT, window_s: 0, cuped: { lookback_days: 7 } }],
	[
		"CUPED, of sessions in a window",
		{
			kind: "mean",
			source: { event: "$pageview", math: "unique_session" },
			window_s: 86_400,
			cuped: { lookback_days: 3 },
		},
	],
	[
		"CUPED, clamped",
		{
			kind: "mean",
			source: AMOUNT,
			window_s: 0,
			outliers: { upper: 0.75 },
			cuped: { lookback_days: 7 },
		},
	],
	[
		"the first variant, matured",
		{ kind: "mean", source: AMOUNT, window_s: 86_400 },
		{ multiple_variants: "first_seen", matured: true },
	],
	[
		"a custom exposure",
		{ kind: "mean", source: AMOUNT, window_s: 0 },
		{ exposure: { event: "$pageview" } },
	],
	[
		"groups",
		{
			kind: "mean",
			source: { event: "purchase", math: "unique_group", group: "organization" },
			window_s: 0,
		},
		{ group: "organization" },
	],
	[
		"activated",
		{ kind: "mean", source: AMOUNT, window_s: 0 },
		{ activation: { event: "activated" } },
	],
	[
		"activated, a funnel",
		{ kind: "funnel", steps: STEPS, order: "ordered", window_s: 0 },
		{ activation: { event: "activated" } },
	],
	[
		"activated, an unordered funnel, matured",
		{ kind: "funnel", steps: STEPS, order: "unordered", window_s: 86_400 },
		{ activation: { event: "activated" }, matured: true },
	],
	[
		"by browser",
		{ kind: "mean", source: AMOUNT, window_s: 0 },
		{ breakdowns: [{ type: "event", key: "$browser" }] },
	],
	[
		"by browser and country, clamped, CUPED",
		{
			kind: "mean",
			source: AMOUNT,
			window_s: 0,
			outliers: { lower: 0.1, upper: 0.6 },
			cuped: { lookback_days: 7 },
		},
		{
			breakdowns: [
				{ type: "event", key: "$browser" },
				{ type: "person", key: "country" },
			],
		},
	],
	[
		"by organization, a count",
		{ kind: "mean", source: { event: "purchase", math: "total" }, window_s: 0 },
		{ breakdowns: [{ type: "group", key: "name", group_type: "organization" }] },
	],
	...(["ordered", "unordered"] as const).flatMap((order) =>
		([1, "last_touch"] as const).map(
			(attribution): [string, ExperimentMetric, Partial<ExperimentScope>] => [
				`attributed ${order} funnel, ${attribution}`,
				{ kind: "funnel", steps: STEPS, order, window_s: 0, attribution },
				{
					breakdowns: [{ type: "event", key: "$browser" }],
					...(order === "unordered" ? { activation: { event: "activated" } } : {}),
				},
			],
		),
	),
	[
		"by browser, a funnel",
		{ kind: "funnel", steps: STEPS, order: "ordered", window_s: 0 },
		{ breakdowns: [{ type: "event", key: "$browser" }] },
	],
	[
		"by browser, an unordered funnel, activated",
		{ kind: "funnel", steps: STEPS, order: "unordered", window_s: 0 },
		{ breakdowns: [{ type: "event", key: "$browser" }], activation: { event: "activated" } },
	],
	[
		"by browser, a ratio, clamped",
		{
			kind: "ratio",
			numerator: AMOUNT,
			denominator: { event: "$pageview", math: "total" },
			window_s: 0,
			numerator_outliers: { upper: 0.5 },
			denominator_outliers: { lower: 0.5 },
		},
		{ breakdowns: [{ type: "event", key: "$browser" }] },
	],
	[
		"by country, retention",
		{
			kind: "retention",
			start: { event: "signup" },
			completion: { event: "purchase" },
			retention: { start: 0, end: 2, unit: "day" },
			start_handling: "first_seen",
			window_s: 0,
			zone: "UTC",
		},
		{ breakdowns: [{ type: "person", key: "country" }] },
	],
	["a funnel", { kind: "funnel", steps: STEPS, order: "ordered", window_s: 0 }],
	["a funnel in a day", { kind: "funnel", steps: STEPS, order: "ordered", window_s: 86_400 }],
	[
		"overlapping unordered funnel by second purchase",
		{
			kind: "funnel",
			steps: [{ event: "purchase" }, { event: "purchase" }],
			order: "unordered",
			window_s: 0,
			attribution: 2,
		},
		{ breakdowns: [{ type: "event", key: "$browser" }] },
	],
	["an unordered funnel", { kind: "funnel", steps: STEPS, order: "unordered", window_s: 0 }],
	[
		"an unordered funnel in a day",
		{ kind: "funnel", steps: STEPS, order: "unordered", window_s: 86_400 },
	],
	[
		"a funnel, CUPED",
		{ kind: "funnel", steps: STEPS, order: "ordered", window_s: 0, cuped: { lookback_days: 7 } },
	],
	[
		"a ratio",
		{
			kind: "ratio",
			numerator: AMOUNT,
			denominator: { event: "$pageview", math: "total" },
			window_s: 0,
			numerator_outliers: { upper: 0.9 },
		},
	],
	[
		"retention by days",
		{
			kind: "retention",
			start: { event: "signup" },
			completion: { event: "purchase" },
			retention: { start: 0, end: 2, unit: "day" },
			start_handling: "first_seen",
			window_s: 0,
			zone: "Europe/Paris",
		},
	],
	[
		"retention from the exposure, by months",
		{
			kind: "retention",
			start: "exposure",
			completion: { event: "purchase" },
			retention: { start: 0, end: 1, unit: "month" },
			start_handling: "first_seen",
			window_s: 0,
			zone: "UTC",
		},
	],
	[
		"retention from the last start, by hours",
		{
			kind: "retention",
			start: { event: "signup" },
			completion: { event: "purchase" },
			retention: { start: 1, end: 30, unit: "hour" },
			start_handling: "last_seen",
			window_s: 86_400 * 2,
			zone: "Asia/Kolkata",
		},
	],
	// Conversion windows (API.md §5.18): each kind's maturity, of the exposed and of the matured alone.
	[
		"a ratio in a day's window",
		{
			kind: "ratio",
			numerator: AMOUNT,
			denominator: { event: "$pageview", math: "total" },
			window_s: 86_400,
		},
	],
	[
		"a ratio in a day's window, clamped, matured",
		{
			kind: "ratio",
			numerator: AMOUNT,
			denominator: { event: "$pageview", math: "total" },
			window_s: 86_400,
			numerator_outliers: { upper: 0.5 },
		},
		{ matured: true },
	],
	[
		"a sum in a day's window by browser, clamped, matured",
		{ kind: "mean", source: AMOUNT, window_s: 86_400, outliers: { lower: 0.1, upper: 0.9 } },
		{ breakdowns: [{ type: "event", key: "$browser" }], matured: true },
	],
	[
		"CUPED in a day's window, matured",
		{ kind: "mean", source: AMOUNT, window_s: 86_400, cuped: { lookback_days: 7 } },
		{ matured: true },
	],
	[
		"a threshold in a day's window, matured",
		{ kind: "mean", source: AMOUNT, window_s: 86_400, threshold: 10 },
		{ matured: true },
	],
	[
		"a sum in SQL in a day's window, matured",
		{
			kind: "mean",
			source: {
				event: "purchase",
				math: "sql",
				sql: {
					sql: {
						duckdb: `sum(try_cast(${DIALECTS.duckdb.jsonText(`${EXPRESSION_ROW}properties`, "'amount'")} AS DOUBLE))`,
						r2sql: `sum(try_cast(${DIALECTS.r2sql.jsonText(`${EXPRESSION_ROW}properties`, "'amount'")} AS DOUBLE))`,
					},
					columns: ["properties"],
				},
			},
			window_s: 86_400,
		},
		{ matured: true },
	],
	[
		"sessions' durations in a day's window, matured",
		{
			kind: "mean",
			source: { event: "$pageview", math: "sum", property: "$session_duration", session: true },
			window_s: 86_400,
		},
		{ matured: true },
	],
	[
		"a funnel in a day, CUPED, matured",
		{
			kind: "funnel",
			steps: STEPS,
			order: "ordered",
			window_s: 86_400,
			cuped: { lookback_days: 7 },
		},
		{ matured: true },
	],
	[
		"retention from the exposure, by days, matured",
		{
			kind: "retention",
			start: "exposure",
			completion: { event: "purchase" },
			retention: { start: 0, end: 2, unit: "day" },
			start_handling: "first_seen",
			window_s: 0,
			zone: "UTC",
		},
		{ matured: true },
	],
	[
		"retention from the last start, by hours, matured",
		{
			kind: "retention",
			start: { event: "signup" },
			completion: { event: "purchase" },
			retention: { start: 1, end: 30, unit: "hour" },
			start_handling: "last_seen",
			window_s: 86_400 * 2,
			zone: "Asia/Kolkata",
		},
		{ matured: true },
	],
	[
		"a count in a day's window, every window passed",
		{ kind: "mean", source: { event: "purchase", math: "total" }, window_s: 86_400 },
		{ now: new Date("2020-02-01T00:00:00Z") },
	],
];

/** A plain flag's rollout against its own misses: guardrails' exceptions per exposed one (§5.45). */
const MISSES: Partial<ExperimentScope> = {
	flag: ROLLOUT_FLAG,
	arms: [
		{ key: "not_served", value: "not_served" },
		{ key: "true", value: "true" },
	],
	rollout_misses: "not_served",
};
/** The same of a flag whose last rule passes its misses on: those no rule matched are its misses, its value a string. */
const UNMATCHED: Partial<ExperimentScope> = {
	flag: "gc",
	arms: [
		{ key: "not_served", value: "not_served" },
		{ key: "blue", value: "blue" },
	],
	rollout_misses: "not_served",
	rollout_misses_unmatched: true,
};
const EXCEPTIONS: ExperimentMetric = {
	kind: "mean",
	source: { event: "$exception", math: "total" },
	window_s: 0,
};
/** Guardrails' since a Cloudflare connection: the server's errors, as its Workers' Issues read them, too. */
const SERVER_EXCEPTIONS: ExperimentMetric = {
	kind: "mean",
	source: {
		event: null,
		filters: {
			type: "event_metadata",
			key: "event",
			operator: "exact",
			value: ["$exception", "$cloudflare_issue_occurrence"],
		},
		math: "total",
	},
	window_s: 0,
};

/**
 * An experiment of the typed flag (API.md §5.18): `three` and `five` numbers,
 * `panel` an object, `copy-a` and `copy-b` sharing a value, none of them told
 * by a response; `blue`, a string reported as `navy`; and `off`, a boolean.
 */
const TYPED: Partial<ExperimentScope> = {
	flag: TYPED_FLAG,
	arms: [
		{ key: "three", value: null },
		{ key: "five", value: null },
		{ key: "panel", value: null },
		{ key: "copy-a", value: null },
		{ key: "copy-b", value: null },
		{ key: "blue", value: "navy" },
		{ key: "off", value: "false" },
	],
	experiment_id: 7,
};
const PURCHASES: ExperimentMetric = {
	kind: "mean",
	source: { event: "purchase", math: "total" },
	window_s: 0,
};

/** An estimate's eligible traffic (API.md §5.39): everyone the flag was asked for, as one arm. */
const ELIGIBLE: Partial<ExperimentScope> = {
	flag: ROLLOUT_FLAG,
	arms: [{ key: "eligible", value: "eligible" }],
	everyone: "eligible",
};
/** Or everyone who viewed a page, before any flag is asked. */
const VIEWERS: Partial<ExperimentScope> = {
	...ELIGIBLE,
	flag: FLAG,
	exposure: { event: "$pageview" },
};

/** The cookieless flag's experiment, as each treatment of cookieless visitors reads it. */
const COOKIELESS: Partial<ExperimentScope> = { flag: COOKIELESS_FLAG, tests: undefined };
const SAME_DAY: ExperimentMetric = { kind: "mean", source: AMOUNT, window_s: 86_400 };
const SAME_DAY_FUNNEL: ExperimentMetric = {
	kind: "funnel",
	steps: [{ event: "purchase" }],
	order: "ordered",
	window_s: 86_400,
};

function plans(given: BuildOptions): Array<[string, QueryPlan]> {
	return [
		[
			"cookieless visitors held in the control",
			experimentQuery({ ...SCOPE, ...COOKIELESS, cookieless: "control" }, SAME_DAY, given),
		],
		[
			"cookieless visit days, those carried over left out",
			experimentQuery({ ...SCOPE, ...COOKIELESS, cookieless: "visit_days" }, SAME_DAY, given),
		],
		[
			"cookieless visit days in a funnel, those carried over left out",
			experimentQuery(
				{ ...SCOPE, ...COOKIELESS, cookieless: "visit_days" },
				SAME_DAY_FUNNEL,
				given,
			),
		],
		[
			"cookieless visit days, by day and segment",
			experimentExposuresQuery({ ...SCOPE, ...COOKIELESS, cookieless: "visit_days" }, "UTC", given),
		],
		[
			"cookieless visits, those carried over left out",
			experimentQuery({ ...SCOPE, ...COOKIELESS, cookieless: "visits" }, SAME_DAY, given),
		],
		[
			"cookieless visits in a funnel, those carried over left out",
			experimentQuery({ ...SCOPE, ...COOKIELESS, cookieless: "visits" }, SAME_DAY_FUNNEL, given),
		],
		[
			"cookieless visits, by day and segment",
			experimentExposuresQuery({ ...SCOPE, ...COOKIELESS, cookieless: "visits" }, "UTC", given),
		],
		["a rollout against its misses", experimentQuery({ ...SCOPE, ...MISSES }, EXCEPTIONS, given)],
		[
			"a rollout against its misses, those no rule matched among them",
			experimentQuery({ ...SCOPE, ...UNMATCHED }, EXCEPTIONS, given),
		],
		[
			"a rollout against its misses, the server's errors too",
			experimentQuery({ ...SCOPE, ...MISSES }, SERVER_EXCEPTIONS, given),
		],
		[
			"eligible traffic: a flag's every call",
			experimentQuery({ ...SCOPE, ...ELIGIBLE }, EXCEPTIONS, given),
		],
		[
			"eligible traffic: a page's viewers",
			experimentQuery({ ...SCOPE, ...VIEWERS }, PURCHASES, given),
		],
		["variants told by their keys", experimentQuery({ ...SCOPE, ...TYPED }, PURCHASES, given)],
		[
			"variants told by their keys, by day",
			experimentExposuresQuery({ ...SCOPE, ...TYPED }, "UTC", given),
		],
		...SHAPES.map(([name, metric, more]): [string, QueryPlan] => [
			name,
			experimentQuery({ ...SCOPE, ...more }, metric, given),
		]),
		["the exposures, by day", experimentExposuresQuery(SCOPE, "Europe/Paris", given)],
		[
			"the activated, by day",
			experimentExposuresQuery(
				{ ...SCOPE, activation: { event: "activated" } },
				"Asia/Kolkata",
				given,
			),
		],
	];
}

describe("experiments' SQL, as Basin SQL takes it", () => {
	for (const [name, plan] of plans({ project: "test", dialect: "r2sql" })) {
		it(name, () => {
			expect(checkDialect(plan.sql)).toEqual([]);
			// And keeps every read to its project, as the tables hold every project's.
			expect(unkept(plan)).toEqual([]);
		});
	}
});

/** Sessions PostHog makes sessions of: UUIDv7s. */
const SESSION = [1, 2, 3, 4, 5].map((n) => sessionId(n, "2020-01-09"));

/** An exposure to the flag: `$feature_flag_called`, the variant its response. */
const expo = (
	person: string,
	variant: string,
	at: string,
	more: Record<string, unknown> = {},
): Made => ({
	person,
	event: "$feature_flag_called",
	at,
	properties: {
		$feature_flag: FLAG,
		$feature_flag_response: variant,
		[`$feature/${FLAG}`]: variant,
		...more,
	},
	groups: { organization: `org-${person}` },
});

const made = (person: string, event: string, at: string, more: Partial<Made> = {}): Made => ({
	person,
	event,
	at,
	groups: { organization: `org-${person.slice(0, 3)}` },
	...more,
});

const buy = (person: string, at: string, amount: number) =>
	made(person, "purchase", at, { properties: { amount, [`$feature/${FLAG}`]: "ignored" } });

/** A call to the rolled-out flag: served `true`, or missed by its rollout, as each client says so. */
const rolled = (person: string, at: string, more: Record<string, unknown>): Made => ({
	person,
	event: "$feature_flag_called",
	at,
	properties: { $feature_flag: ROLLOUT_FLAG, ...more },
	groups: { organization: `org-${person}` },
});

const exception = (person: string, at: string) => made(person, "$exception", at);

/** A call to the typed flag, as each client says it. */
const typed = (person: string, at: string, more: Record<string, unknown>): Made => ({
	person,
	event: "$feature_flag_called",
	at,
	properties: { $feature_flag: TYPED_FLAG, $feature_flag_reason_code: "experiment_split", ...more },
	groups: { organization: `org-${person}` },
});

/** A call to the cookieless flag: split, or held in its control; from a cookieless visitor where `cookieless`. */
const kcall = (
	person: string,
	variant: string,
	at: string,
	reason: "experiment_split" | "cookieless_control",
	cookieless: boolean,
): Made => ({
	person,
	event: "$feature_flag_called",
	at,
	properties: {
		$feature_flag: COOKIELESS_FLAG,
		$feature_flag_response: variant,
		$feature_flag_variant: variant,
		$feature_flag_reason_code: reason,
		$feature_flag_reason:
			reason === "cookieless_control"
				? "Rule 1 holds cookieless visitors in its control"
				: `Assigned variant ${variant} by rule 1`,
		...(cookieless ? { $cookieless_mode: true } : {}),
	},
});

/** Stable visitors, cookieless ones held or split, one carried over, and a carried one held. */
const COOKIELESS_EVENTS: Made[] = [
	kcall("s1", "control", "2020-01-11T10:00:00Z", "experiment_split", false),
	buy("s1", "2020-01-11T11:00:00Z", 10),
	kcall("s2", "test", "2020-01-11T10:00:00Z", "experiment_split", false),
	buy("s2", "2020-01-11T12:00:00Z", 20),
	// A stable visitor carried over while held: never an exposure.
	kcall("s3", "control", "2020-01-11T10:00:00Z", "cookieless_control", false),
	buy("s3", "2020-01-11T12:00:00Z", 99),
	// Cookieless, held in the control.
	kcall("q1", "control", "2020-01-11T10:00:00Z", "cookieless_control", true),
	made("q1", "purchase", "2020-01-11T10:30:00Z", {
		properties: { amount: 7, $cookieless_mode: true },
	}),
	kcall("q4", "control", "2020-01-12T10:00:00Z", "cookieless_control", true),
	// Cookieless, split.
	kcall("q2", "test", "2020-01-11T10:00:00Z", "experiment_split", true),
	made("q2", "purchase", "2020-01-11T10:40:00Z", {
		properties: { amount: 5, $cookieless_mode: true },
	}),
	kcall("q3", "control", "2020-01-12T10:00:00Z", "experiment_split", true),
	made("q3", "purchase", "2020-01-12T10:10:00Z", {
		properties: { amount: 3, $cookieless_mode: true },
	}),
	// q3 said yes: carried over to an identity of its own, which counts in its place.
	made("q3", "$cookieless_carried", "2020-01-12T10:20:00Z", {
		properties: { $cookieless_mode: true },
	}),
];

/** Every shape's ground: before and after exposures, both variants, and those left out. */
const EVENTS: Made[] = [
	...COOKIELESS_EVENTS,
	// c1: bought before, signed up and bought after, twice in a session.
	buy("c1", "2020-01-08T12:00:00Z", 4),
	made("c1", "$pageview", "2020-01-09T09:00:00Z", { session: SESSION[0] }),
	expo("c1", "control", "2020-01-10T12:00:00Z", { $browser: "Chrome" }),
	made("c1", "$pageview", "2020-01-10T12:30:00Z", {
		session: SESSION[1],
		properties: { [`$feature/${FLAG}`]: "control" },
	}),
	made("c1", "signup", "2020-01-10T13:00:00Z"),
	buy("c1", "2020-01-10T14:00:00Z", 10),
	buy("c1", "2020-01-12T14:00:00Z", 25.5),
	// Activations: c1's after its exposure, t1's before and after, c3's after its first.
	made("c1", "activated", "2020-01-10T12:20:00Z"),
	made("t1", "activated", "2020-01-10T08:00:00Z"),
	made("t1", "activated", "2020-01-10T09:15:00Z"),
	made("c3", "activated", "2020-01-12T00:10:00Z"),
	made("m1", "activated", "2020-01-11T10:30:00Z"),
	// c2: a purchase only, a day and more after.
	expo("c2", "control", "2020-01-11T08:00:00Z", { $browser: "Safari" }),
	buy("c2", "2020-01-12T09:00:00Z", 3),
	// c3: exposed twice, the second time later; a signup before.
	made("c3", "signup", "2020-01-09T10:00:00Z"),
	buy("c3", "2020-01-09T11:00:00Z", 7),
	expo("c3", "control", "2020-01-11T23:30:00Z", { $browser: "Safari" }),
	made("c3", "signup", "2020-01-12T00:30:00Z"),
	expo("c3", "control", "2020-01-13T10:00:00Z", { $browser: "Chrome" }),
	buy("c3", "2020-01-13T11:00:00Z", 12),
	// t1: signed up, bought within the hour.
	buy("t1", "2020-01-05T12:00:00Z", 1),
	expo("t1", "test", "2020-01-10T09:00:00Z", { $browser: "Chrome" }),
	made("t1", "signup", "2020-01-10T09:10:00Z"),
	buy("t1", "2020-01-10T09:20:00Z", 30),
	made("t1", "$pageview", "2020-01-10T09:30:00Z", {
		session: SESSION[2],
		properties: { [`$feature/${FLAG}`]: "test" },
	}),
	// t2: bought first, then signed up: the ordered funnel's miss.
	expo("t2", "test", "2020-01-12T15:00:00Z"),
	buy("t2", "2020-01-12T15:30:00Z", 8),
	made("t2", "signup", "2020-01-12T16:00:00Z"),
	made("t2", "$pageview", "2020-01-12T16:30:00Z", { session: SESSION[3] }),
	made("t2", "$pageview", "2020-01-13T16:30:00Z", { session: SESSION[4] }),
	// t3: nothing after.
	buy("t3", "2020-01-09T12:00:00Z", 5),
	expo("t3", "test", "2020-01-14T23:59:00Z"),
	// m1: both variants.
	expo("m1", "control", "2020-01-10T10:00:00Z"),
	expo("m1", "test", "2020-01-11T10:00:00Z"),
	buy("m1", "2020-01-11T11:00:00Z", 50),
	// x1: a test account; x2: held out; x3: after the end; x4: another flag.
	expo("x1", "test", "2020-01-10T10:00:00Z"),
	buy("x1", "2020-01-10T11:00:00Z", 100),
	expo("x2", "control", "2020-01-10T10:00:00Z", {
		$feature_flag_reason: "Holdout condition value",
	}),
	expo("x3", "test", "2020-01-15T00:00:01Z"),
	{
		...expo("x4", "test", "2020-01-10T10:00:00Z"),
		properties: { $feature_flag: "other", $feature_flag_response: "test" },
	},
	// The rolled-out flag: r1 and r2 served, r1 failing twice; n1 to n3 missed, as Plovent's
	// client, posthog-js and a description say it, n1 failing once; d1 off, which is no miss.
	rolled("r1", "2020-01-10T10:00:00Z", { $feature_flag_response: true }),
	exception("r1", "2020-01-10T10:05:00Z"),
	exception("r1", "2020-01-11T10:05:00Z"),
	rolled("r2", "2020-01-10T11:00:00Z", { $feature_flag_response: true }),
	rolled("n1", "2020-01-10T10:00:00Z", {
		$feature_flag_response: false,
		$feature_flag_reason_code: "rollout_miss",
	}),
	exception("n1", "2020-01-10T12:00:00Z"),
	rolled("n2", "2020-01-10T10:00:00Z", {
		$feature_flag_response: false,
		$feature_flag_reason: "Out of rollout bound",
	}),
	// n2's request failing at the server: a Worker's error, as a Cloudflare connection records it.
	made("n2", "$cloudflare_issue_occurrence", "2020-01-10T10:30:00Z"),
	rolled("n3", "2020-01-11T10:00:00Z", {
		$feature_flag_response: false,
		$feature_flag_reason: "Rule 1 rollout miss",
	}),
	rolled("d1", "2020-01-11T10:00:00Z", {
		$feature_flag_response: false,
		$feature_flag_reason_code: "flag_disabled",
	}),
	exception("d1", "2020-01-11T11:00:00Z"),
	// The flag whose last rule passes its misses on, its value a string: b1 served; m1 to m3 matched
	// by no rule, as Plovent's client, posthog-js and a description say it, m1 failing once; o1 off.
	rolled("b1", "2020-01-10T10:00:00Z", { $feature_flag: "gc", $feature_flag_response: "blue" }),
	exception("b1", "2020-01-10T10:05:00Z"),
	rolled("m1", "2020-01-10T10:00:00Z", {
		$feature_flag: "gc",
		$feature_flag_response: false,
		$feature_flag_reason_code: "no_rule_match",
	}),
	exception("m1", "2020-01-10T12:00:00Z"),
	rolled("m2", "2020-01-10T10:00:00Z", {
		$feature_flag: "gc",
		$feature_flag_response: false,
		$feature_flag_reason: "No matching condition set",
	}),
	rolled("m3", "2020-01-11T10:00:00Z", {
		$feature_flag: "gc",
		$feature_flag_response: false,
		$feature_flag_reason: "No rule matched",
	}),
	rolled("o1", "2020-01-11T10:00:00Z", {
		$feature_flag: "gc",
		$feature_flag_response: false,
		$feature_flag_reason_code: "flag_disabled",
	}),
	// The typed flag. k1: the contract's key, its response `true`; k2: the key with a
	// response the number itself; k3: an object's key; k4 and k5: a shared value's keys;
	// k6: a string reported by its value alone; k7: a boolean by its value alone.
	typed("k1", "2020-01-10T10:00:00Z", {
		$feature_flag_variant: "three",
		$feature_flag_response: true,
		$feature_flag_experiment_id: 7,
	}),
	buy("k1", "2020-01-10T11:00:00Z", 2),
	buy("k1", "2020-01-11T11:00:00Z", 2),
	typed("k2", "2020-01-10T10:00:00Z", {
		$feature_flag_variant: "five",
		$feature_flag_response: 5,
		$feature_flag_experiment_id: 7,
	}),
	buy("k2", "2020-01-10T12:00:00Z", 9),
	typed("k3", "2020-01-11T10:00:00Z", {
		$feature_flag_variant: "panel",
		$feature_flag_response: true,
		$feature_flag_experiment_id: 7,
	}),
	typed("k4", "2020-01-11T10:00:00Z", {
		$feature_flag_variant: "copy-a",
		$feature_flag_response: "Buy",
		$feature_flag_experiment_id: 7,
	}),
	typed("k5", "2020-01-11T10:00:00Z", {
		$feature_flag_variant: "copy-b",
		$feature_flag_response: "Buy",
		$feature_flag_experiment_id: 7,
	}),
	typed("k6", "2020-01-12T10:00:00Z", { $feature_flag_response: "navy" }),
	typed("k7", "2020-01-12T10:00:00Z", { $feature_flag_response: false }),
	// None of theirs: a v1 client's `true` for a number, under a key by a name the contract
	// does not give it; its shared value; another experiment's call; a key of no variant
	// here; and a holdout's.
	typed("u1", "2020-01-10T10:00:00Z", {
		$feature_flag_variant_key: "three",
		$feature_flag_response: true,
	}),
	typed("u2", "2020-01-10T10:00:00Z", { $feature_flag_response: "Buy" }),
	typed("u3", "2020-01-10T10:00:00Z", {
		$feature_flag_variant: "three",
		$feature_flag_response: true,
		$feature_flag_experiment_id: 8,
	}),
	typed("u4", "2020-01-10T10:00:00Z", {
		$feature_flag_variant: "gone",
		$feature_flag_response: true,
		$feature_flag_experiment_id: 7,
	}),
	typed("u5", "2020-01-10T10:00:00Z", {
		$feature_flag_response: "navy",
		$feature_flag_reason_code: "holdout",
		$feature_flag_experiment_id: 7,
	}),
	buy("u1", "2020-01-10T11:00:00Z", 1),
].map((event) =>
	event.person === "x1"
		? { ...event, person_properties: { email: "x1@posthog.com" } }
		: ["c1", "t1", "t2"].includes(event.person)
			? { ...event, person_properties: { country: event.person === "t2" ? "UK" : "US" } }
			: event,
);

/** Organizations, some named: what a group breakdown reads. */
const GROUPS: MadeGroup[] = [
	{ type: "organization", key: "org-c1", properties: { name: "Acme" }, at: "2020-01-01" },
	{ type: "organization", key: "org-t1", properties: { name: "Beta" }, at: "2020-01-01" },
	{ type: "organization", key: "org-c3", properties: { name: "Acme" }, at: "2020-01-01" },
];

describe.skipIf(!hasDuckDb() || !hasUv())("experiments' SQL, in both engines", () => {
	const { engine, done } = madeEngine(EVENTS, GROUPS);
	afterAll(done);
	const local = { project: "test", catalog: LOCAL_CATALOG } as const;
	const duckPlans = plans({ ...local, dialect: "duckdb" });
	const fusionPlans = plans({ ...local, dialect: "r2sql" });
	const tables = madeFusionTables(EVENTS, GROUPS);

	it("tells variants by their keys, the contract's and Plovent's browser library's, and the rest by their responses", async () => {
		const plan = experimentQuery({ ...SCOPE, ...TYPED }, PURCHASES, {
			...local,
			dialect: "duckdb",
		});
		const rows = (await engine.run(plan)).rows as Array<Record<string, unknown>>;
		const by = Object.fromEntries(rows.map((row) => [String(row.variant), row]));
		const users = Object.fromEntries(
			Object.entries(by).map(([key, row]) => [key, Number(row.num_users)]),
		);
		expect(users).toEqual({
			three: 1,
			five: 1,
			panel: 1,
			"copy-a": 1,
			"copy-b": 1,
			blue: 1,
			off: 1,
		});
		expect(Number(by.three?.total_sum)).toBe(2);
		expect(Number(by.five?.total_sum)).toBe(1);
	});

	it("counts a rollout's misses as its control, each one once, and a flag turned off as nobody", async () => {
		const plan = experimentQuery({ ...SCOPE, ...MISSES }, EXCEPTIONS, {
			...local,
			dialect: "duckdb",
		});
		const rows = (await engine.run(plan)).rows as Array<Record<string, unknown>>;
		const by = Object.fromEntries(rows.map((row) => [String(row.variant), row]));
		expect(Number(by.not_served?.num_users)).toBe(3);
		expect(Number(by.not_served?.total_sum)).toBe(1);
		expect(Number(by.true?.num_users)).toBe(2);
		expect(Number(by.true?.total_sum)).toBe(2);
	});

	it("counts those no rule matched as a rollout's misses only where the scope says its last rule passes them on", async () => {
		const read = async (scope: Partial<ExperimentScope>) => {
			const plan = experimentQuery({ ...SCOPE, ...scope }, EXCEPTIONS, {
				...local,
				dialect: "duckdb",
			});
			const rows = (await engine.run(plan)).rows as Array<Record<string, unknown>>;
			return Object.fromEntries(
				rows.map((row) => [String(row.variant), [Number(row.num_users), Number(row.total_sum)]]),
			);
		};
		// b1 served the string, failing once; m1 to m3 its misses, m1 failing once; o1, off, nobody.
		expect(await read(UNMATCHED)).toEqual({ not_served: [3, 1], blue: [1, 1] });
		// Without it they are no exposures, as a flag with a rule after is asked: only those served.
		expect(await read({ ...UNMATCHED, rollout_misses_unmatched: false })).toEqual({ blue: [1, 1] });
		// And the flag whose misses read as misses counts none of another's unmatched.
		expect(await read(MISSES)).toEqual({ not_served: [3, 1], true: [2, 2] });
	});

	it("counts an estimate's eligible traffic as one arm: a flag's every call, whatever it answered, or a page's viewers", async () => {
		const read = async (scope: Partial<ExperimentScope>, metric: ExperimentMetric) => {
			const plan = experimentQuery({ ...SCOPE, ...scope }, metric, { ...local, dialect: "duckdb" });
			const rows = (await engine.run(plan)).rows as Array<Record<string, unknown>>;
			return rows.map((row) => [String(row.variant), Number(row.num_users), Number(row.total_sum)]);
		};
		// r1 and r2 served, n1 to n3 missed, d1 off: six asked, four of their errors after it.
		expect(await read(ELIGIBLE, EXCEPTIONS)).toEqual([["eligible", 6, 4]]);
		// c1, t1 and t2 viewed a page in the window; only c1 bought after, twice.
		expect(await read(VIEWERS, PURCHASES)).toEqual([["eligible", 3, 2]]);
	});

	it("counts the server's errors beside the client's where the metric names both, and reads no other", async () => {
		const plan = experimentQuery({ ...SCOPE, ...MISSES }, SERVER_EXCEPTIONS, {
			...local,
			dialect: "duckdb",
		});
		// The exposures' scan kept to the flag's calls, and the metric's to the two errors' names.
		const names = (plan.scans ?? [])
			.filter((scan) => scan.table === "events")
			.map((scan) => scan.names);
		expect(names).toEqual([
			["$feature_flag_called"],
			["$exception", "$cloudflare_issue_occurrence"],
		]);
		const rows = (await engine.run(plan)).rows as Array<Record<string, unknown>>;
		const by = Object.fromEntries(rows.map((row) => [String(row.variant), row]));
		expect(Number(by.not_served?.num_users)).toBe(3);
		expect(Number(by.not_served?.total_sum)).toBe(2);
		expect(Number(by.true?.num_users)).toBe(2);
		expect(Number(by.true?.total_sum)).toBe(2);
	});

	const segmentsOf = async (plan: QueryPlan) => {
		const rows = (await engine.run(plan)).rows as Array<Record<string, unknown>>;
		return Object.fromEntries(
			rows.map((row) => [
				`${String(row.cookieless_segment)}:${String(row.variant)}`,
				[Number(row.num_users), Number(row.total_sum)],
			]),
		);
	};

	it("counts cookieless visitors held in the control in a segment of their own, and a carried one held as no one", async () => {
		const plan = experimentQuery({ ...SCOPE, ...COOKIELESS, cookieless: "control" }, SAME_DAY, {
			...local,
			dialect: "duckdb",
		});
		expect(await segmentsOf(plan)).toEqual({
			"stable:control": [1, 10],
			"stable:test": [1, 20],
			"cookieless:control": [3, 10],
			"cookieless:test": [1, 5],
		});
	});

	// `visits` (the default, and a `links` router's results) counts as the retired `visit_days` did.
	for (const mode of ["visit_days", "visits"] as const) {
		it(`counts cookieless visit days split by the experiment (${mode}), those held and those carried over left out`, async () => {
			for (const metric of [SAME_DAY, SAME_DAY_FUNNEL]) {
				const plan = experimentQuery({ ...SCOPE, ...COOKIELESS, cookieless: mode }, metric, {
					...local,
					dialect: "duckdb",
				});
				const segments = await segmentsOf(plan);
				// q3 said yes during its visit: the identity it became counts, its visit day does not.
				expect(Object.keys(segments).sort()).toEqual([
					"cookieless:test",
					"stable:control",
					"stable:test",
				]);
				expect(segments["cookieless:test"]?.[0]).toBe(1);
				const names = (plan.scans ?? []).flatMap((scan) => scan.names ?? []);
				expect(names).toContain("$cookieless_carried");
			}
		});
	}

	it("reads no segment where the scope says nothing of cookieless visitors", async () => {
		const plan = experimentQuery({ ...SCOPE, ...COOKIELESS }, SAME_DAY, {
			...local,
			dialect: "duckdb",
		});
		const rows = (await engine.run(plan)).rows as Array<Record<string, unknown>>;
		expect(rows.every((row) => !("cookieless_segment" in row))).toBe(true);
		const users = Object.fromEntries(
			rows.map((row) => [String(row.variant), Number(row.num_users)]),
		);
		// Split ones as they come, cookieless or not; the held never.
		expect(users).toEqual({ control: 2, test: 2 });
	});

	for (const [i, [name, plan]] of duckPlans.entries()) {
		it(name, async () => {
			const duck = comparable((await engine.run(plan)).rows);
			const remote = (fusionPlans[i] as [string, QueryPlan])[1];
			const fusion = comparable(datafusionWith(remote.sql, tables));
			if (remote.sql.includes("WITH RECURSIVE")) {
				const stage = remote.funnelStage;
				if (!stage) throw new Error("Missing experiment funnel stage");
				const inputs = datafusionWith(stageInput(remote.sql, stage), tables);
				const output = await stageOutput(stage, inputs);
				const sql = remote.sql.replace(stage.cte, () => output);
				expect(sql).not.toContain("WITH RECURSIVE");
				expect(comparable(datafusionWith(sql, tables))).toEqual(duck);
			}
			expect(duck.length, "rows").toBeGreaterThan(0);
			expect(fusion).toEqual(duck);
		});
	}
});

// Every event's properties past Basin SQL's cap on JSON (`json.ts`), as
// posthog-js's often are and every `$exception` is: the same questions, the
// guardrails' among them, as ingest stored properties before it put nested
// members last and as it stores them now, the groups' too.
for (const order of ["nested first", "stored"] as const) {
	describe.skipIf(!hasDuckDb() || !hasUv())(
		`experiments' SQL, in both engines, every event past the cap, ${order}`,
		() => {
			const events = inflated(EVENTS, order);
			const groups = inflatedGroups(GROUPS, order);
			const { engine, done } = madeEngine(events, groups);
			afterAll(done);
			const local = { project: "test", catalog: LOCAL_CATALOG } as const;
			const duckPlans = plans({ ...local, dialect: "duckdb" });
			const fusionPlans = plans({ ...local, dialect: "r2sql" });
			const tables = madeFusionTables(events, groups);
			for (const [i, [name, plan]] of duckPlans.entries()) {
				it(name, async () => {
					const duck = comparable((await engine.run(plan)).rows);
					const fusion = comparable(
						datafusionWith((fusionPlans[i] as [string, QueryPlan])[1].sql, tables),
					);
					expect(duck.length, "rows").toBeGreaterThan(0);
					expect(fusion).toEqual(duck);
				});
			}
		},
	);
}

describe.skipIf(!hasDuckDb() || !hasUv())("an event stored twice, in both engines", () => {
	const twice: Made = { ...buy("c1", "2020-01-11T10:00:00Z", 5), id: "bought" };
	const events = [
		expo("c1", "control", "2020-01-10T10:00:00Z"),
		expo("t1", "test", "2020-01-10T10:00:00Z"),
		twice,
		twice,
		buy("c1", "2020-01-12T10:00:00Z", 1),
		buy("t1", "2020-01-11T10:00:00Z", 7),
		buy("t1", "2020-01-12T10:00:00Z", 3),
	];
	const { engine, done } = madeEngine(events, []);
	afterAll(done);
	const tables = madeFusionTables(events, []);
	const local = { project: "test", catalog: LOCAL_CATALOG } as const;
	const sums = (rows: Array<Record<string, unknown>>) =>
		Object.fromEntries(rows.map((row) => [String(row.variant), Number(row.total_sum)]));

	it.each([
		["counted", "total", { control: 2, test: 2 }],
		["summed", "sum", { control: 6, test: 10 }],
		["averaged", "avg", { control: 3, test: 5 }],
	] as const)("is %s once", async (_, math, expected) => {
		const metric: ExperimentMetric = { kind: "mean", source: { ...AMOUNT, math }, window_s: 0 };
		const duck = await engine.run(experimentQuery(SCOPE, metric, { ...local, dialect: "duckdb" }));
		expect(sums(duck.rows as Array<Record<string, unknown>>)).toEqual(expected);
		const fusion = datafusionWith(
			experimentQuery(SCOPE, metric, { ...local, dialect: "r2sql" }).sql,
			tables,
		);
		expect(comparable(fusion)).toEqual(comparable(duck.rows));
	});

	it("is read once by a ratio's both sides", async () => {
		const metric: ExperimentMetric = {
			kind: "ratio",
			numerator: AMOUNT,
			denominator: { event: "purchase", math: "total" },
			window_s: 0,
		};
		const rows = (await engine.run(experimentQuery(SCOPE, metric, { ...local, dialect: "duckdb" })))
			.rows as Array<Record<string, unknown>>;
		const control = rows.find((row) => row.variant === "control");
		expect([Number(control?.total_sum), Number(control?.denominator_sum)]).toEqual([6, 2]);
	});

	it("reads no event once where a copy changes nothing: the least, the most, people", () => {
		for (const math of ["min", "max", "dau"] as const) {
			const metric: ExperimentMetric = { kind: "mean", source: { ...AMOUNT, math }, window_s: 0 };
			expect(experimentQuery(SCOPE, metric, { ...local, dialect: "r2sql" }).sql).not.toContain(
				"QUALIFY",
			);
		}
	});
});

/** What capture sets on an event it kept from a bot (`markedEvent`, `@plovent/edge`). */
const BOT = { $browser_type: "bot", $bot_reason: "ua_crawler" };

/**
 * Bots among the exposed, both arms: b1 and b2 first exposed bot-marked, b1
 * then as a person and buying, b2 buying bot-marked; h3 exposed as a person,
 * then bot-marked, a bot-marked signup and purchase beside a person's
 * purchase; h4 activated bot-marked alone; posthog-js's own mark,
 * `$browser_type` `browser`, on h2's, no bot's.
 */
const BOT_EVENTS: Made[] = [
	expo("h1", "control", "2020-01-10T10:00:00Z"),
	made("h1", "activated", "2020-01-10T10:05:00Z"),
	made("h1", "signup", "2020-01-10T10:10:00Z"),
	buy("h1", "2020-01-10T11:00:00Z", 10),
	expo("h2", "test", "2020-01-10T10:00:00Z", { $browser_type: "browser" }),
	made("h2", "activated", "2020-01-10T10:05:00Z"),
	made("h2", "signup", "2020-01-10T10:10:00Z", { properties: { $browser_type: "browser" } }),
	buy("h2", "2020-01-10T11:00:00Z", 20),
	expo("b1", "control", "2020-01-10T09:00:00Z", BOT),
	expo("b1", "control", "2020-01-10T09:30:00Z"),
	made("b1", "activated", "2020-01-10T09:40:00Z"),
	made("b1", "signup", "2020-01-10T09:50:00Z"),
	buy("b1", "2020-01-10T10:00:00Z", 30),
	expo("b2", "test", "2020-01-11T09:00:00Z", BOT),
	made("b2", "activated", "2020-01-11T09:10:00Z", { properties: BOT }),
	made("b2", "purchase", "2020-01-11T10:00:00Z", { properties: { amount: 40, ...BOT } }),
	expo("h3", "test", "2020-01-11T10:00:00Z"),
	made("h3", "activated", "2020-01-11T10:05:00Z"),
	expo("h3", "test", "2020-01-11T10:30:00Z", BOT),
	made("h3", "signup", "2020-01-11T10:40:00Z", { properties: BOT }),
	made("h3", "purchase", "2020-01-11T11:00:00Z", { properties: { amount: 50, ...BOT } }),
	buy("h3", "2020-01-11T12:00:00Z", 5),
	expo("h4", "control", "2020-01-12T10:00:00Z"),
	made("h4", "activated", "2020-01-12T10:05:00Z", { properties: BOT }),
	buy("h4", "2020-01-12T11:00:00Z", 1),
];

const BOT_SCOPE: ExperimentScope = { ...SCOPE, tests: undefined };
const SIGNUP_FUNNEL: Extract<ExperimentMetric, { kind: "funnel" }> = {
	kind: "funnel",
	steps: [{ event: "signup" }, { event: "purchase" }],
	order: "ordered",
	window_s: 0,
};
const BOUGHT_AFTER_SIGNUP: ExperimentMetric = {
	kind: "retention",
	start: { event: "signup" },
	completion: { event: "purchase" },
	retention: { start: 0, end: 1, unit: "day" },
	start_handling: "first_seen",
	window_s: 0,
	zone: "UTC",
};

function botPlans(given: BuildOptions): Array<[string, QueryPlan]> {
	const activated = { ...BOT_SCOPE, activation: { event: "activated" } };
	return [
		["a sum", experimentQuery(BOT_SCOPE, { kind: "mean", source: AMOUNT, window_s: 0 }, given)],
		[
			"a sum, CUPED",
			experimentQuery(
				BOT_SCOPE,
				{ kind: "mean", source: AMOUNT, window_s: 0, cuped: { lookback_days: 7 } },
				given,
			),
		],
		[
			"a ratio",
			experimentQuery(
				BOT_SCOPE,
				{
					kind: "ratio",
					numerator: AMOUNT,
					denominator: { event: "signup", math: "total" },
					window_s: 0,
				},
				given,
			),
		],
		["a funnel", experimentQuery(BOT_SCOPE, SIGNUP_FUNNEL, given)],
		[
			"an unordered funnel",
			experimentQuery(BOT_SCOPE, { ...SIGNUP_FUNNEL, order: "unordered" }, given),
		],
		["retention", experimentQuery(BOT_SCOPE, BOUGHT_AFTER_SIGNUP, given)],
		[
			"activated, a sum",
			experimentQuery(activated, { kind: "mean", source: AMOUNT, window_s: 0 }, given),
		],
		["activated, a funnel", experimentQuery(activated, SIGNUP_FUNNEL, given)],
		[
			"eligible traffic",
			experimentQuery({ ...BOT_SCOPE, ...ELIGIBLE, flag: FLAG }, PURCHASES, given),
		],
		["the exposures, by day", experimentExposuresQuery(BOT_SCOPE, "UTC", given)],
		["the activated, by day", experimentExposuresQuery(activated, "UTC", given)],
	];
}

for (const [label, events] of [
	["", BOT_EVENTS],
	[", every event past the cap", inflated(BOT_EVENTS, "stored")],
] as const) {
	describe.skipIf(!hasDuckDb() || !hasUv())(
		`bot-marked exposures and events${label}, in both engines`,
		() => {
			const { engine, done } = madeEngine(events, []);
			afterAll(done);
			const tables = madeFusionTables(events, []);
			const local = { project: "test", catalog: LOCAL_CATALOG } as const;
			const duckPlans = botPlans({ ...local, dialect: "duckdb" });
			const fusionPlans = botPlans({ ...local, dialect: "r2sql" });
			const answer = async (name: string) => {
				const i = duckPlans.findIndex(([one]) => one === name);
				const duck = (await engine.run((duckPlans[i] as [string, QueryPlan])[1])).rows as Array<
					Record<string, unknown>
				>;
				const fusion = datafusionWith((fusionPlans[i] as [string, QueryPlan])[1].sql, tables);
				expect(comparable(fusion)).toEqual(comparable(duck));
				return duck;
			};
			const sums = (rows: Array<Record<string, unknown>>) =>
				Object.fromEntries(
					rows.map((row) => [String(row.variant), [Number(row.num_users), Number(row.total_sum)]]),
				);

			it("counts no one first exposed bot-marked, and no bot-marked event of anyone else", async () => {
				// h1 and h4 of the control, b1 not; h2 and h3 of the test, b2 not, h3's bot-marked purchase none.
				expect(sums(await answer("a sum"))).toEqual({ control: [2, 11], test: [2, 25] });
				const ratio = await answer("a ratio");
				const test = ratio.find((row) => row.variant === "test");
				// h2's signup alone: h3's was bot-marked.
				expect([Number(test?.total_sum), Number(test?.denominator_sum)]).toEqual([25, 1]);
			});

			it("takes no bot-marked event as a funnel's step, or a retention's start", async () => {
				// h1 and h2 signed up and bought; h3's signup was bot-marked, so no conversion; h4 never signed up.
				expect(sums(await answer("a funnel"))).toEqual({ control: [2, 1], test: [2, 1] });
				expect(sums(await answer("an unordered funnel"))).toEqual({
					control: [2, 1],
					test: [2, 1],
				});
				// Nor a start: h3 none, as h4.
				expect(sums(await answer("retention"))).toEqual({ control: [1, 1], test: [1, 1] });
			});

			it("exposes no one at a bot-marked activation, nor anyone first flag-exposed bot-marked", async () => {
				// h4 activated bot-marked alone; b1 and b2 were first exposed bot-marked.
				expect(sums(await answer("activated, a sum"))).toEqual({ control: [1, 10], test: [2, 25] });
				expect(sums(await answer("activated, a funnel"))).toEqual({
					control: [1, 1],
					test: [2, 1],
				});
			});

			it("leaves bots out of an estimate's eligible traffic", async () => {
				// h1 to h4; of their purchases, h1's, h2's, h3's own and h4's.
				expect(sums(await answer("eligible traffic"))).toEqual({ eligible: [4, 4] });
			});

			it("counts the bots apart among the exposures, by variant", async () => {
				const count = (rows: Array<Record<string, unknown>>) => {
					const counted: Record<string, number> = {};
					for (const row of rows) {
						const key = `${String(row.variant)}:${Number(row.bot)}`;
						counted[key] = (counted[key] ?? 0) + Number(row.exposed_count);
					}
					return counted;
				};
				expect(count(await answer("the exposures, by day"))).toEqual({
					"control:0": 2,
					"control:1": 1,
					"test:0": 2,
					"test:1": 1,
				});
				// h4's bot-marked activation is none; b1 activated, as a person, but was first exposed
				// bot-marked; b2 never activated but bot-marked, so is not exposed to be left out.
				expect(count(await answer("the activated, by day"))).toEqual({
					"control:0": 1,
					"control:1": 1,
					"test:0": 2,
				});
			});

			for (const [i, [name, plan]] of duckPlans.entries()) {
				it(`${name}, the same in both`, async () => {
					const duck = comparable((await engine.run(plan)).rows);
					const fusion = comparable(
						datafusionWith((fusionPlans[i] as [string, QueryPlan])[1].sql, tables),
					);
					expect(duck.length, "rows").toBeGreaterThan(0);
					expect(fusion).toEqual(duck);
				});
			}
		},
	);
}

describe("bot-marked exposures and events, as Basin SQL takes them", () => {
	for (const [name, plan] of botPlans({ project: "test", dialect: "r2sql" })) {
		it(name, () => {
			expect(checkDialect(plan.sql)).toEqual([]);
			expect(unkept(plan)).toEqual([]);
		});
	}
});

/** The control shown in place of a cut variant, as Plovent's flags report it (`arm_cut`, API.md §5.45). */
const ARM_CUT = {
	$feature_flag_reason: "Rule 1 shows its control in place of a cut variant",
	$feature_flag_reason_code: "arm_cut",
};

/** A purchase in a session. */
const buyIn = (person: string, at: string, amount: number, session: string) =>
	made(person, "purchase", at, { properties: { amount }, session });
const viewIn = (person: string, at: string, session: string) =>
	made(person, "$pageview", at, { session });

/** Sessions of the cut variant's people, and of the control's. */
const CUT_SESSION = [1, 2, 3, 4].map((n) => sessionId(n, "2020-01-10"));

/**
 * Three variants, `test` cut on the 12th and restored on the 13th, `other`
 * cut at noon on the 12th and never restored (`CUT_SCOPE`):
 * - c1 and c2 of the control, c2 first exposed while `test` is cut, both
 *   buying then, which counts: the control is no cut variant.
 * - t1 of `test`, shown the control while it is cut (`arm_cut`, no
 *   exposure), buying 100 then, in a session of its own, which is not
 *   counted, and 7 after the restore, which is; activated while cut, and
 *   after.
 * - t2 of `test`, its client sending no reason, so the control it was shown
 *   reads as a call of the control: still `test`'s; its signup and purchase
 *   while cut not counted, its purchase after the restore counted.
 * - t3 shown `test` while it is cut, by an edge still serving it: no
 *   exposure; first exposed after the restore, its purchase while cut
 *   before its exposure, CUPED's covariate alone.
 * - t4 of `test`, its signup before the cut and its purchase in it: no
 *   conversion, and no retention.
 * - t5 of `test`, shown the control after the restore: `$multiple`, as
 *   without a cut, or `test` where the first is kept.
 * - o1 of `other`: its purchase before its cut counted; its later purchases,
 *   signup and activation not.
 */
const CUT_EVENTS: Made[] = [
	expo("c1", "control", "2020-01-10T10:00:00Z"),
	made("c1", "activated", "2020-01-10T10:15:00Z"),
	made("c1", "signup", "2020-01-10T10:30:00Z"),
	viewIn("c1", "2020-01-10T10:50:00Z", CUT_SESSION[0] as string),
	buyIn("c1", "2020-01-10T11:00:00Z", 10, CUT_SESSION[0] as string),
	buy("c1", "2020-01-12T10:00:00Z", 5),
	expo("c2", "control", "2020-01-12T10:00:00Z"),
	buy("c2", "2020-01-12T11:00:00Z", 3),
	expo("t1", "test", "2020-01-10T10:00:00Z"),
	made("t1", "signup", "2020-01-10T10:30:00Z"),
	viewIn("t1", "2020-01-11T08:50:00Z", CUT_SESSION[1] as string),
	buyIn("t1", "2020-01-11T09:00:00Z", 20, CUT_SESSION[1] as string),
	expo("t1", "control", "2020-01-12T09:00:00Z", ARM_CUT),
	made("t1", "activated", "2020-01-12T09:30:00Z"),
	viewIn("t1", "2020-01-12T09:40:00Z", CUT_SESSION[2] as string),
	viewIn("t1", "2020-01-12T09:45:00Z", CUT_SESSION[2] as string),
	buyIn("t1", "2020-01-12T10:00:00Z", 100, CUT_SESSION[2] as string),
	made("t1", "activated", "2020-01-13T09:30:00Z"),
	viewIn("t1", "2020-01-13T09:50:00Z", CUT_SESSION[3] as string),
	buyIn("t1", "2020-01-13T10:00:00Z", 7, CUT_SESSION[3] as string),
	expo("t2", "test", "2020-01-11T10:00:00Z"),
	made("t2", "activated", "2020-01-11T11:00:00Z"),
	expo("t2", "control", "2020-01-12T08:00:00Z"),
	made("t2", "signup", "2020-01-12T09:00:00Z"),
	buy("t2", "2020-01-12T11:00:00Z", 50),
	buy("t2", "2020-01-13T12:00:00Z", 2),
	expo("t3", "test", "2020-01-12T06:00:00Z"),
	expo("t3", "control", "2020-01-12T07:00:00Z", ARM_CUT),
	buy("t3", "2020-01-12T08:00:00Z", 30),
	expo("t3", "test", "2020-01-13T09:00:00Z"),
	buy("t3", "2020-01-13T10:00:00Z", 4),
	expo("t4", "test", "2020-01-11T20:00:00Z"),
	made("t4", "signup", "2020-01-11T21:00:00Z"),
	buy("t4", "2020-01-12T05:00:00Z", 6),
	expo("t5", "test", "2020-01-10T15:00:00Z"),
	buy("t5", "2020-01-10T16:00:00Z", 1000),
	expo("t5", "control", "2020-01-14T10:00:00Z"),
	expo("o1", "other", "2020-01-10T12:00:00Z"),
	buy("o1", "2020-01-11T11:00:00Z", 9),
	buy("o1", "2020-01-12T13:00:00Z", 40),
	made("o1", "activated", "2020-01-12T13:30:00Z"),
	made("o1", "signup", "2020-01-12T14:00:00Z"),
	buy("o1", "2020-01-12T15:00:00Z", 8),
];

const CUT_SCOPE: ExperimentScope = {
	...SCOPE,
	tests: undefined,
	arms: [
		{ key: "control", value: "control" },
		{ key: "test", value: "test" },
		{ key: "other", value: "other" },
	],
	cut: {
		test: [{ from: new Date("2020-01-12T00:00:00Z"), to: new Date("2020-01-13T00:00:00Z") }],
		other: [{ from: new Date("2020-01-12T12:00:00Z"), to: null }],
	},
};

function cutPlans(given: BuildOptions): Array<[string, QueryPlan]> {
	const activated = { ...CUT_SCOPE, activation: { event: "activated" } };
	const sum: ExperimentMetric = { kind: "mean", source: AMOUNT, window_s: 0 };
	return [
		["a sum", experimentQuery(CUT_SCOPE, sum, given)],
		[
			"a sum, the first variant kept",
			experimentQuery({ ...CUT_SCOPE, multiple_variants: "first_seen" }, sum, given),
		],
		["a sum, CUPED", experimentQuery(CUT_SCOPE, { ...sum, cuped: { lookback_days: 7 } }, given)],
		["a sum in a day's window", experimentQuery(CUT_SCOPE, { ...sum, window_s: 86_400 }, given)],
		[
			"sessions",
			experimentQuery(
				CUT_SCOPE,
				{ kind: "mean", source: { event: "purchase", math: "unique_session" }, window_s: 0 },
				given,
			),
		],
		[
			"sessions' page views",
			experimentQuery(
				CUT_SCOPE,
				{
					kind: "mean",
					source: { event: "purchase", math: "sum", property: "$pageview_count", session: true },
					window_s: 0,
				},
				given,
			),
		],
		[
			"a ratio",
			experimentQuery(
				CUT_SCOPE,
				{
					kind: "ratio",
					numerator: AMOUNT,
					denominator: { event: "signup", math: "total" },
					window_s: 0,
				},
				given,
			),
		],
		["a funnel", experimentQuery(CUT_SCOPE, SIGNUP_FUNNEL, given)],
		[
			"an unordered funnel",
			experimentQuery(CUT_SCOPE, { ...SIGNUP_FUNNEL, order: "unordered" }, given),
		],
		[
			"a funnel, CUPED",
			experimentQuery(CUT_SCOPE, { ...SIGNUP_FUNNEL, cuped: { lookback_days: 7 } }, given),
		],
		["retention", experimentQuery(CUT_SCOPE, BOUGHT_AFTER_SIGNUP, given)],
		["activated, a sum", experimentQuery(activated, sum, given)],
		["activated, a funnel", experimentQuery(activated, SIGNUP_FUNNEL, given)],
		["the exposures, by day", experimentExposuresQuery(CUT_SCOPE, "UTC", given)],
		// The control over each cut variant's windows, as its comparison with it reads both (§5.45).
		["a sum, matched to test", experimentQuery(toTest(CUT_SCOPE), sum, given)],
		[
			"a sum, matched to other",
			experimentQuery(matchedScope(CUT_SCOPE, "control", "other"), sum, given),
		],
		[
			"a sum in a day's window, matched to test",
			experimentQuery(toTest(CUT_SCOPE), { ...sum, window_s: 86_400 }, given),
		],
		[
			"a ratio, matched to test",
			experimentQuery(
				toTest(CUT_SCOPE),
				{
					kind: "ratio",
					numerator: AMOUNT,
					denominator: { event: "signup", math: "total" },
					window_s: 0,
				},
				given,
			),
		],
		["a funnel, matched to test", experimentQuery(toTest(CUT_SCOPE), SIGNUP_FUNNEL, given)],
		["retention, matched to test", experimentQuery(toTest(CUT_SCOPE), BOUGHT_AFTER_SIGNUP, given)],
		["activated, a sum, matched to test", experimentQuery(toTest(activated), sum, given)],
	];
}

/** A scope as a comparison of `test` with the control reads it. */
const toTest = (scope: ExperimentScope) => matchedScope(scope, "control", "test");

for (const [label, events] of [
	["", CUT_EVENTS],
	[", every event past the cap", inflated(CUT_EVENTS, "stored")],
] as const) {
	describe.skipIf(!hasDuckDb() || !hasUv())(
		`a cut variant's window${label}, in both engines`,
		() => {
			const { engine, done } = madeEngine(events, []);
			afterAll(done);
			const tables = madeFusionTables(events, []);
			const local = { project: "test", catalog: LOCAL_CATALOG } as const;
			const duckPlans = cutPlans({ ...local, dialect: "duckdb" });
			const fusionPlans = cutPlans({ ...local, dialect: "r2sql" });
			const answer = async (name: string) => {
				const i = duckPlans.findIndex(([one]) => one === name);
				const duck = (await engine.run((duckPlans[i] as [string, QueryPlan])[1])).rows as Array<
					Record<string, unknown>
				>;
				const fusion = datafusionWith((fusionPlans[i] as [string, QueryPlan])[1].sql, tables);
				expect(comparable(fusion)).toEqual(comparable(duck));
				return duck;
			};
			const column = (rows: Array<Record<string, unknown>>, name: string) =>
				Object.fromEntries(
					rows
						.filter((row) => row.variant !== "$multiple")
						.map((row) => [String(row.variant), Number(row[name])]),
				);
			const sums = (rows: Array<Record<string, unknown>>) =>
				Object.fromEntries(
					rows
						.filter((row) => row.variant !== "$multiple")
						.map((row) => [String(row.variant), [Number(row.num_users), Number(row.total_sum)]]),
				);

			it("counts a cut variant's outcomes up to its cut and from its restore, and no one exposed to it while cut", async () => {
				// t1 20 and 7, not 100; t2 2, not 50; t3 4 from the restore; t4 none; o1 9 before its cut.
				expect(sums(await answer("a sum"))).toEqual({
					control: [2, 18],
					test: [4, 33],
					other: [1, 9],
				});
				// A day's window from each first exposure, the cut still ending it: t1's 20 and t3's 4;
				// t2's purchase after the restore past its day, t4's in the cut.
				expect(sums(await answer("a sum in a day's window"))).toEqual({
					control: [2, 13],
					test: [4, 24],
					other: [1, 9],
				});
			});

			it("keeps the variant of one exposed to it before its cut, and of no one else", async () => {
				// t5 is `test`'s where the first is kept, its purchase before the cut counted.
				expect(sums(await answer("a sum, the first variant kept"))).toEqual({
					control: [2, 18],
					test: [5, 1033],
					other: [1, 9],
				});
			});

			it("leaves CUPED's covariate, before the first exposure, as it was", async () => {
				const rows = await answer("a sum, CUPED");
				expect(sums(rows)).toEqual({ control: [2, 18], test: [4, 33], other: [1, 9] });
				// t3's purchase while `test` was cut, before its first exposure.
				expect(column(rows, "covariate_sum")).toEqual({ control: 0, test: 30, other: 0 });
			});

			it("counts no session started while cut", async () => {
				expect(sums(await answer("sessions"))).toEqual({
					control: [2, 1],
					test: [4, 2],
					other: [1, 0],
				});
				// t1's sessions before the cut and after the restore, a page view each.
				expect(sums(await answer("sessions' page views"))).toEqual({
					control: [1, 1],
					test: [1, 2],
				});
			});

			it("counts neither side of a ratio while cut", async () => {
				const rows = await answer("a ratio");
				expect(column(rows, "total_sum")).toEqual({ control: 18, test: 33, other: 9 });
				// t1's and t4's signups; t2's and o1's while cut, none.
				expect(column(rows, "denominator_sum")).toEqual({ control: 1, test: 2, other: 0 });
			});

			it("takes no step while cut", async () => {
				const funnel = { control: [2, 1], test: [4, 1], other: [1, 0] };
				expect(sums(await answer("a funnel"))).toEqual(funnel);
				expect(sums(await answer("an unordered funnel"))).toEqual(funnel);
				const cuped = await answer("a funnel, CUPED");
				expect(sums(cuped)).toEqual(funnel);
				expect(column(cuped, "covariate_sum")).toEqual({ control: 0, test: 1, other: 0 });
				// t4 signed up before the cut and bought in it: two of three steps.
				expect(column(await answer("a funnel"), "step_2")).toEqual({
					control: 1,
					test: 1,
					other: 0,
				});
				expect(column(await answer("a funnel"), "step_1")).toEqual({
					control: 1,
					test: 2,
					other: 0,
				});
			});

			it("starts and completes no retention while cut", async () => {
				// t4's purchase in the cut completes nothing; t2's and o1's signups start nothing.
				expect(sums(await answer("retention"))).toEqual({ control: [1, 1], test: [2, 1] });
			});

			it("exposes no one at an activation while cut", async () => {
				// t1 from its activation after the restore; t2 from its before the cut; o1 never.
				expect(sums(await answer("activated, a sum"))).toEqual({ control: [1, 15], test: [2, 9] });
			});

			it("reads the control over a cut variant's windows for their comparison", async () => {
				// c1's purchase while `test` was cut not counted; c2, first exposed then, no one's.
				const matched = sums(await answer("a sum, matched to test"));
				expect({ control: matched.control, test: matched.test }).toEqual({
					control: [1, 10],
					test: [4, 33],
				});
				// `other` cut at noon for good: c1's and c2's purchases before it counted, none after.
				const other = sums(await answer("a sum, matched to other"));
				expect({ control: other.control, other: other.other }).toEqual({
					control: [2, 18],
					other: [1, 9],
				});
				const day = sums(await answer("a sum in a day's window, matched to test"));
				expect({ control: day.control, test: day.test }).toEqual({
					control: [1, 10],
					test: [4, 24],
				});
				const ratio = await answer("a ratio, matched to test");
				expect(column(ratio, "total_sum").control).toBe(10);
				expect(column(ratio, "denominator_sum").control).toBe(1);
				const funnel = sums(await answer("a funnel, matched to test"));
				expect({ control: funnel.control, test: funnel.test }).toEqual({
					control: [1, 1],
					test: [4, 1],
				});
				const retention = sums(await answer("retention, matched to test"));
				expect({ control: retention.control, test: retention.test }).toEqual({
					control: [1, 1],
					test: [2, 1],
				});
				const activated = sums(await answer("activated, a sum, matched to test"));
				expect({ control: activated.control, test: activated.test }).toEqual({
					control: [1, 10],
					test: [2, 9],
				});
			});

			it("counts no exposure of a cut variant while cut among the exposures", async () => {
				const counted: Record<string, number> = {};
				for (const row of await answer("the exposures, by day")) {
					const key = String(row.variant);
					counted[key] = (counted[key] ?? 0) + Number(row.exposed_count);
				}
				// t3 on the 13th, not the 12th; t5 `$multiple`.
				expect(counted).toEqual({ control: 2, test: 4, other: 1, $multiple: 1 });
			});

			it("puts each exposed one in the stretch they first came to the flag in, for the split's check", async () => {
				const periods: Record<string, number> = {};
				for (const row of await answer("the exposures, by day")) {
					const key = `${String(row.variant)}@${Number(row.period)}`;
					periods[key] = (periods[key] ?? 0) + Number(row.exposed_count);
				}
				// Stretches: before the 12th, every variant; to noon, `test` cut; to the 13th, `other`
				// too; then `test` back. c2 came while `test` was cut; t3 came then too, shown `test` by
				// an edge still serving it, so it is of that stretch, not the one it was exposed in.
				expect(periods).toEqual({
					"control@0": 1,
					"control@1": 1,
					"test@0": 3,
					"test@1": 1,
					"other@0": 1,
					"$multiple@0": 1,
				});
			});

			for (const [i, [name, plan]] of duckPlans.entries()) {
				it(`${name}, the same in both`, async () => {
					const duck = comparable((await engine.run(plan)).rows);
					const fusion = comparable(
						datafusionWith((fusionPlans[i] as [string, QueryPlan])[1].sql, tables),
					);
					expect(duck.length, "rows").toBeGreaterThan(0);
					expect(fusion).toEqual(duck);
				});
			}
		},
	);
}

describe("a run's stretches between its cuts and restores", () => {
	it("splits it at every cut and restore, each with the variants live through it", () => {
		expect(cutPeriods(CUT_SCOPE)).toEqual([
			{ from: null, to: new Date("2020-01-12T00:00:00Z"), live: ["control", "test", "other"] },
			{
				from: new Date("2020-01-12T00:00:00Z"),
				to: new Date("2020-01-12T12:00:00Z"),
				live: ["control", "other"],
			},
			{
				from: new Date("2020-01-12T12:00:00Z"),
				to: new Date("2020-01-13T00:00:00Z"),
				live: ["control"],
			},
			{ from: new Date("2020-01-13T00:00:00Z"), to: null, live: ["control", "test"] },
		]);
		// Nothing cut: one stretch, every variant live; and the exposures' plan as it was.
		expect(cutPeriods({ ...CUT_SCOPE, cut: undefined })).toEqual([
			{ from: null, to: null, live: ["control", "test", "other"] },
		]);
		const plain = experimentExposuresQuery({ ...CUT_SCOPE, cut: undefined }, "UTC", {
			project: "test",
			dialect: "duckdb",
		}).sql;
		expect(plain).not.toContain("split_arrivals");
		expect(plain).not.toContain("period");
	});
});

describe("the comparisons a run's cuts match", () => {
	it("matches each cut variant with the baseline, and every variant with a cut baseline", () => {
		expect(matchedVariants(CUT_SCOPE, "control")).toEqual(["test", "other"]);
		expect(matchedVariants(CUT_SCOPE, "test")).toEqual(["control", "other"]);
		expect(matchedVariants({ ...CUT_SCOPE, cut: undefined }, "control")).toEqual([]);
		// Both cut in the spans either was, the other variants as they were.
		expect(matchedScope(CUT_SCOPE, "control", "test").cut).toEqual({
			...CUT_SCOPE.cut,
			control: CUT_SCOPE.cut?.test,
		});
	});
});

describe("a cut variant's window, as Basin SQL takes it", () => {
	for (const [name, plan] of cutPlans({ project: "test", dialect: "r2sql" })) {
		it(name, () => {
			expect(checkDialect(plan.sql)).toEqual([]);
			expect(unkept(plan)).toEqual([]);
		});
	}
});

// ---------------------------------------------------------------------------
// Conversion windows (API.md §5.18): each exposed one's outcome read over
// their window from its anchor, after the run's end too, exposures stopping
// at it; those whose window has not passed by `now` counted apart as
// `pending_users`, and with `matured` weighing nothing else.

/** Two days, every maturing window's here. */
const TWO_DAYS = 2 * 86_400;

const MATURE_SCOPE: ExperimentScope = {
	flag: FLAG,
	arms: [
		{ key: "control", value: "control" },
		{ key: "test", value: "test" },
	],
	from: new Date("2020-01-10T00:00:00Z"),
	to: new Date("2020-01-15T00:00:00Z"),
	multiple_variants: "exclude",
	now: new Date("2020-01-16T12:00:00Z"),
};

/**
 * c1 and t1 exposed early, their two days long passed; c2 and t2 exposed
 * late, t2 at the end itself, theirs passing after `now`, each buying after
 * the end within it; c3 exposed early, its exposure's two days passed but
 * its signup's not; t1 buying past its window; x1 exposed after the end.
 */
const MATURE_EVENTS: Made[] = [
	buy("c1", "2020-01-08T12:00:00Z", 4),
	expo("c1", "control", "2020-01-10T10:00:00Z", { $browser: "Chrome" }),
	made("c1", "signup", "2020-01-10T10:20:00Z"),
	made("c1", "$pageview", "2020-01-10T10:30:00Z", { session: SESSION[0] }),
	buy("c1", "2020-01-10T11:00:00Z", 10),
	expo("c2", "control", "2020-01-14T13:00:00Z", { $browser: "Safari" }),
	made("c2", "signup", "2020-01-14T13:30:00Z"),
	made("c2", "$pageview", "2020-01-14T14:00:00Z", { session: SESSION[1] }),
	buy("c2", "2020-01-15T06:00:00Z", 5),
	expo("c3", "control", "2020-01-13T00:00:00Z", { $browser: "Chrome" }),
	made("c3", "signup", "2020-01-14T13:00:00Z"),
	expo("t1", "test", "2020-01-11T09:00:00Z", { $browser: "Chrome" }),
	made("t1", "signup", "2020-01-11T09:30:00Z"),
	made("t1", "$pageview", "2020-01-11T10:00:00Z", { session: SESSION[2] }),
	buy("t1", "2020-01-14T09:00:00Z", 7),
	expo("t2", "test", "2020-01-15T00:00:00Z", { $browser: "Safari" }),
	made("t2", "signup", "2020-01-15T00:30:00Z"),
	made("t2", "$pageview", "2020-01-15T01:00:00Z", { session: SESSION[3] }),
	buy("t2", "2020-01-16T06:00:00Z", 20),
	expo("x1", "test", "2020-01-15T01:00:00Z"),
	buy("x1", "2020-01-15T02:00:00Z", 100),
];

const MATURE_SUM: Extract<ExperimentMetric, { kind: "mean" }> = {
	kind: "mean",
	source: AMOUNT,
	window_s: TWO_DAYS,
};
const MATURE_RATIO: ExperimentMetric = {
	kind: "ratio",
	numerator: AMOUNT,
	denominator: { event: "$pageview", math: "total" },
	window_s: TWO_DAYS,
};
const MATURE_FUNNEL: ExperimentMetric = {
	kind: "funnel",
	steps: STEPS,
	order: "ordered",
	window_s: TWO_DAYS,
};
const RETAINED_FROM_EXPOSURE: ExperimentMetric = {
	kind: "retention",
	start: "exposure",
	completion: { event: "purchase" },
	retention: { start: 0, end: 2, unit: "day" },
	start_handling: "first_seen",
	window_s: 0,
	zone: "UTC",
};
const RETAINED_FROM_SIGNUP: ExperimentMetric = {
	kind: "retention",
	start: { event: "signup" },
	completion: { event: "purchase" },
	retention: { start: 0, end: 2, unit: "day" },
	start_handling: "first_seen",
	window_s: TWO_DAYS,
	zone: "UTC",
};

function maturityPlans(given: BuildOptions): Array<[string, QueryPlan]> {
	const matured = { ...MATURE_SCOPE, matured: true };
	return [
		["a sum", experimentQuery(MATURE_SCOPE, MATURE_SUM, given)],
		["a sum, matured", experimentQuery(matured, MATURE_SUM, given)],
		["a ratio", experimentQuery(MATURE_SCOPE, MATURE_RATIO, given)],
		["a ratio, matured", experimentQuery(matured, MATURE_RATIO, given)],
		["a funnel", experimentQuery(MATURE_SCOPE, MATURE_FUNNEL, given)],
		["a funnel, matured", experimentQuery(matured, MATURE_FUNNEL, given)],
		[
			"a funnel, activated, matured",
			experimentQuery({ ...matured, activation: { event: "signup" } }, MATURE_FUNNEL, given),
		],
		["retention from the exposure", experimentQuery(MATURE_SCOPE, RETAINED_FROM_EXPOSURE, given)],
		[
			"retention from the exposure, matured",
			experimentQuery(matured, RETAINED_FROM_EXPOSURE, given),
		],
		["retention from a signup", experimentQuery(MATURE_SCOPE, RETAINED_FROM_SIGNUP, given)],
		["retention from a signup, matured", experimentQuery(matured, RETAINED_FROM_SIGNUP, given)],
		[
			"CUPED, matured",
			experimentQuery(matured, { ...MATURE_SUM, cuped: { lookback_days: 7 } }, given),
		],
		[
			"clamped by browser, matured",
			experimentQuery(
				{ ...matured, breakdowns: [{ type: "event", key: "$browser" }] },
				{ ...MATURE_SUM, outliers: { upper: 0.5 } },
				given,
			),
		],
		[
			"sessions' durations, matured",
			experimentQuery(
				matured,
				{
					kind: "mean",
					source: { event: "$pageview", math: "sum", property: "$session_duration", session: true },
					window_s: TWO_DAYS,
				},
				given,
			),
		],
		[
			"a sum, as c2's window ends",
			experimentQuery(
				{ ...MATURE_SCOPE, now: new Date("2020-01-16T13:00:00Z") },
				MATURE_SUM,
				given,
			),
		],
		[
			"a sum, every window passed",
			experimentQuery({ ...matured, now: new Date("2020-02-01T00:00:00Z") }, MATURE_SUM, given),
		],
	];
}

describe("conversion windows, as Basin SQL takes them", () => {
	for (const [name, plan] of maturityPlans({ project: "test", dialect: "r2sql" })) {
		it(name, () => {
			expect(checkDialect(plan.sql)).toEqual([]);
			expect(unkept(plan)).toEqual([]);
		});
	}

	it("reads no `now` where every window has passed, so the answer caches as before", () => {
		const given = { project: "test", dialect: "r2sql" } as const;
		const passed = (scope: Partial<ExperimentScope>, metric: ExperimentMetric) =>
			experimentQuery({ ...MATURE_SCOPE, matured: true, ...scope }, metric, given).sql;
		// The latest exposure's two days end on the 17th.
		expect(passed({ now: new Date("2020-01-17T05:00:00Z") }, MATURE_SUM)).not.toContain(
			"2020-01-17 05:00:00",
		);
		expect(passed({ now: new Date("2020-01-16T23:59:59Z") }, MATURE_SUM)).toContain(
			"2020-01-16 23:59:59",
		);
		// A retention's start can come its conversion window after the end: two days, then two more.
		expect(passed({ now: new Date("2020-01-18T06:00:00Z") }, RETAINED_FROM_SIGNUP)).toContain(
			"2020-01-18 06:00:00",
		);
		expect(passed({ now: new Date("2020-01-19T06:00:00Z") }, RETAINED_FROM_SIGNUP)).not.toContain(
			"2020-01-19 06:00:00",
		);
		// A metric without a window reads no maturity at all.
		const plain = experimentQuery(MATURE_SCOPE, { ...MATURE_SUM, window_s: 0 }, given).sql;
		expect(plain).not.toContain("pending");
	});
});

for (const [label, events] of [
	["", MATURE_EVENTS],
	[", every event past the cap", inflated(MATURE_EVENTS, "stored")],
] as const) {
	describe.skipIf(!hasDuckDb() || !hasUv())(`conversion windows${label}, in both engines`, () => {
		const { engine, done } = madeEngine(events, []);
		afterAll(done);
		const tables = madeFusionTables(events, []);
		const local = { project: "test", catalog: LOCAL_CATALOG } as const;
		const duckPlans = maturityPlans({ ...local, dialect: "duckdb" });
		const fusionPlans = maturityPlans({ ...local, dialect: "r2sql" });
		/** Each variant's `[num_users, pending_users, total_sum]`, the same in both engines. */
		const answer = async (name: string) => {
			const i = duckPlans.findIndex(([one]) => one === name);
			const duck = (await engine.run((duckPlans[i] as [string, QueryPlan])[1])).rows as Array<
				Record<string, unknown>
			>;
			const fusion = datafusionWith((fusionPlans[i] as [string, QueryPlan])[1].sql, tables);
			expect(comparable(fusion)).toEqual(comparable(duck));
			return Object.fromEntries(
				duck.map((row) => [
					String(row.variant),
					[Number(row.num_users), Number(row.pending_users), Number(row.total_sum)],
				]),
			);
		};

		it("reads a mean's outcomes over each one's window, after the end too, and counts the maturing apart", async () => {
			// c2's 5 and t2's 20 came after the end, within their windows; t1's 7 after its own; x1 none.
			expect(await answer("a sum")).toEqual({ control: [3, 1, 15], test: [2, 1, 20] });
			// Only the matured: c1 and c3, t1; c2 and t2 maturing, none of their outcomes.
			expect(await answer("a sum, matured")).toEqual({ control: [2, 1, 10], test: [1, 1, 0] });
			expect(await answer("CUPED, matured")).toEqual({ control: [2, 1, 10], test: [1, 1, 0] });
		});

		it("reads a ratio's two sides over the same windows, and the maturing apart", async () => {
			expect(await answer("a ratio")).toEqual({ control: [3, 1, 15], test: [2, 1, 20] });
			expect(await answer("a ratio, matured")).toEqual({ control: [2, 1, 10], test: [1, 1, 0] });
		});

		it("reads a funnel within each one's window, matured from the exposure", async () => {
			// c1 and c2 signed up and bought within two days; t2 too, after the end; t1 bought too late.
			expect(await answer("a funnel")).toEqual({ control: [3, 1, 2], test: [2, 1, 1] });
			expect(await answer("a funnel, matured")).toEqual({ control: [2, 1, 1], test: [1, 1, 0] });
		});

		it("matures a retention from its start: the exposure, or its start event", async () => {
			expect(await answer("retention from the exposure")).toEqual({
				control: [3, 1, 2],
				test: [2, 1, 1],
			});
			expect(await answer("retention from the exposure, matured")).toEqual({
				control: [2, 1, 1],
				test: [1, 1, 0],
			});
			// c3's exposure's two days have passed, but not its signup's.
			expect(await answer("retention from a signup")).toEqual({
				control: [3, 2, 2],
				test: [2, 1, 1],
			});
			expect(await answer("retention from a signup, matured")).toEqual({
				control: [1, 2, 1],
				test: [1, 1, 0],
			});
		});

		it("counts one matured at the instant their window ends, as PostHog's gate does", async () => {
			expect(await answer("a sum, as c2's window ends")).toEqual({
				control: [3, 0, 15],
				test: [2, 1, 20],
			});
		});

		it("counts no one maturing once every window has passed", async () => {
			expect(await answer("a sum, every window passed")).toEqual({
				control: [3, 0, 15],
				test: [2, 0, 20],
			});
		});

		for (const [i, [name, plan]] of duckPlans.entries()) {
			it(`${name}, the same in both`, async () => {
				const duck = comparable((await engine.run(plan)).rows);
				const fusion = comparable(
					datafusionWith((fusionPlans[i] as [string, QueryPlan])[1].sql, tables),
				);
				expect(duck.length, "rows").toBeGreaterThan(0);
				expect(fusion).toEqual(duck);
			});
		}
	});
}
