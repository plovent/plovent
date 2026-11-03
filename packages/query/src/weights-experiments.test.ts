/**
 * Experiments over a weighted project (`weights.fixture.ts`): each metric's
 * sums per variant, and the exposures by day, are the ones its people
 * copied give — `num_users` each copy one, `sum` and `sum_squares` each
 * copy's value and its square — for people and for groups, with
 * breakdowns, clamping, CUPED and activation.
 *
 * Its statistics are not the copies': a kept person is one draw, however
 * many they stand for (`drawnSums`, `experiment-results.ts`). Over a project
 * keeping one in four, its lifts are the copies', and its intervals,
 * chances, p-values and significance are those of the kept alone, wider
 * than the copies'; so a lift only the copies made significant is not.
 */

import { describe, expect, it } from "vitest";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect, DIALECTS } from "./dialect.ts";
import { DuckDbEngine } from "./duckdb.ts";
import {
	comparable,
	datafusionWith,
	type FusionTable,
	hasDuckDb,
	hasUv,
} from "./engines.fixture.ts";
import {
	type ExperimentAnswer,
	experimentAnswer,
	type MetricKind,
	type StatsSettings,
	type VariantResult,
} from "./experiment-results.ts";
import { DEFAULT_SEQUENTIAL_TUNING_PARAMETER } from "./experiment-stats.ts";
import { EXPRESSION_ROW } from "./filters.ts";
import {
	type BrokenDownSums,
	experimentExposuresQuery,
	type ExperimentMetric,
	experimentQuery,
	type ExperimentScope,
	type ExperimentSource,
	readExperimentRows,
} from "./experiments.ts";
import {
	type Fixture,
	FIXTURE_FROM,
	FIXTURE_TO,
	type FixtureEvent,
	makeFixture,
	writeFixture,
} from "./questions.fixture.ts";
import { type Made, madeEngine, madeFixture, madeFusionTables, sessionId } from "./made.fixture.ts";
import type { QueryPlan } from "./types.ts";
import { cloned, finalKey, scratchDir, weighted } from "./weights.fixture.ts";
import { uuidOf, weightedAndClonedSessions } from "./weights-sessions.fixture.ts";

const DAY_MS = 86_400_000;
const given = { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;

/** A person's variant of the person experiment's flag, by a hash of their key. */
function variantOf(key: string): "control" | "test" {
	let hash = 0;
	for (const char of key) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
	return hash % 2 === 0 ? "control" : "test";
}

/**
 * The fixture with each person exposed a third of the way through their
 * events, as the key, session and groups of the event there: to `f`, by
 * their key's hash, and some of them again later to the other variant
 * (`$multiple`); and to `g`, a group experiment's flag, by their company;
 * and activated halfway through.
 */
function withExposures(fixture: Fixture): Fixture {
	const byPerson = new Map<string, FixtureEvent[]>();
	for (const event of fixture.events) {
		const person = finalKey(fixture, event.person_key);
		byPerson.set(person, [...(byPerson.get(person) ?? []), event]);
	}
	const added: FixtureEvent[] = [];
	let n = 0;
	for (const [person, events] of byPerson) {
		const at = events[Math.floor(events.length / 3)] as FixtureEvent;
		const later = events[Math.floor((2 * events.length) / 3)] as FixtureEvent;
		const half = events[Math.floor(events.length / 2)] as FixtureEvent;
		const variant = variantOf(person);
		const call = (base: FixtureEvent, flag: string, response: string): FixtureEvent => ({
			...base,
			event_id: `x-${n++}`,
			event: "$feature_flag_called",
			properties: {
				...base.properties,
				$feature_flag: flag,
				$feature_flag_response: response,
			},
		});
		added.push(call(at, "f", variant));
		if (n % 9 === 4) added.push(call(later, "f", variant === "control" ? "test" : "control"));
		const company = at.groups?.company;
		if (company)
			added.push(call(at, "g", ["c0", "c2", "c4"].includes(company) ? "control" : "test"));
		added.push({ ...half, event_id: `a-${n++}`, event: "activated", properties: {} });
	}
	return {
		...fixture,
		events: [...fixture.events, ...added].sort((a, b) => a.timestamp - b.timestamp),
	};
}

const SCOPE: ExperimentScope = {
	flag: "f",
	arms: [
		{ key: "control", value: "control" },
		{ key: "test", value: "test" },
	],
	from: new Date(FIXTURE_FROM - 3 * DAY_MS),
	to: new Date(FIXTURE_TO),
	multiple_variants: "exclude",
	now: new Date(FIXTURE_TO + DAY_MS),
};

const GROUPS: Partial<ExperimentScope> = { flag: "g", group: "company" };
const BY_CLIENT: Partial<ExperimentScope> = { breakdowns: [{ type: "event", key: "client" }] };

const PRICE: ExperimentSource = { event: "purchase", math: "sum", property: "price" };
const STEPS = [{ event: "signup" }, { event: "purchase" }];
const SQL_SUM: ExperimentSource = {
	event: "purchase",
	math: "sql",
	sql: {
		sql: {
			duckdb: `sum(try_cast(${DIALECTS.duckdb.jsonText(`${EXPRESSION_ROW}properties`, "'price'")} AS DOUBLE))`,
			r2sql: `sum(try_cast(${DIALECTS.r2sql.jsonText(`${EXPRESSION_ROW}properties`, "'price'")} AS DOUBLE))`,
		},
		columns: ["properties"],
	},
};

/** Each metric, of people and, where it is one, of groups. */
const METRICS: Array<[string, ExperimentMetric, boolean]> = [
	["a count", { kind: "mean", source: { event: "purchase", math: "total" }, window_s: 0 }, true],
	["a sum", { kind: "mean", source: PRICE, window_s: 0 }, true],
	["an average", { kind: "mean", source: { ...PRICE, math: "avg" }, window_s: 0 }, true],
	["the least", { kind: "mean", source: { ...PRICE, math: "min" }, window_s: 0 }, true],
	[
		"the most in a day",
		{ kind: "mean", source: { ...PRICE, math: "max" }, window_s: DAY_MS / 1000 },
		true,
	],
	[
		"sessions",
		{ kind: "mean", source: { event: "$pageview", math: "unique_session" }, window_s: 0 },
		true,
	],
	["people", { kind: "mean", source: { event: "click", math: "dau" }, window_s: 0 }, true],
	[
		"companies",
		{
			kind: "mean",
			source: { event: "click", math: "unique_group", group: "company" },
			window_s: 0,
		},
		true,
	],
	["a sum in SQL", { kind: "mean", source: SQL_SUM, window_s: 0 }, true],
	[
		"sessions' durations",
		{
			kind: "mean",
			source: { event: "$pageview", math: "sum", property: "$session_duration", session: true },
			window_s: 0,
		},
		true,
	],
	[
		"sessions' mean durations",
		{
			kind: "mean",
			source: { event: "$pageview", math: "avg", property: "$session_duration", session: true },
			window_s: 0,
		},
		true,
	],
	["a threshold", { kind: "mean", source: PRICE, window_s: 0, threshold: 50 }, true],
	[
		"clamped",
		{ kind: "mean", source: PRICE, window_s: 0, outliers: { lower: 0.1, upper: 0.9 } },
		true,
	],
	[
		"clamped above, zeros aside",
		{ kind: "mean", source: PRICE, window_s: 0, outliers: { upper: 0.7, ignore_zeros: true } },
		false,
	],
	["CUPED", { kind: "mean", source: PRICE, window_s: 0, cuped: { lookback_days: 7 } }, true],
	[
		"CUPED, of sessions, clamped",
		{
			kind: "mean",
			source: { event: "$pageview", math: "unique_session" },
			window_s: 0,
			cuped: { lookback_days: 3 },
			outliers: { upper: 0.8 },
		},
		true,
	],
	[
		"CUPED in SQL",
		{ kind: "mean", source: SQL_SUM, window_s: 0, cuped: { lookback_days: 5 } },
		false,
	],
	["a funnel", { kind: "funnel", steps: STEPS, order: "ordered", window_s: 0 }, true],
	[
		"a funnel in a day",
		{ kind: "funnel", steps: STEPS, order: "ordered", window_s: DAY_MS / 1000 },
		false,
	],
	["an unordered funnel", { kind: "funnel", steps: STEPS, order: "unordered", window_s: 0 }, true],
	[
		"a funnel, CUPED",
		{ kind: "funnel", steps: STEPS, order: "ordered", window_s: 0, cuped: { lookback_days: 7 } },
		false,
	],
	[
		"a ratio, clamped",
		{
			kind: "ratio",
			numerator: PRICE,
			denominator: { event: "$pageview", math: "total" },
			window_s: 0,
			numerator_outliers: { upper: 0.9 },
			denominator_outliers: { lower: 0.2 },
		},
		true,
	],
	[
		"retention",
		{
			kind: "retention",
			start: { event: "signup" },
			completion: { event: "purchase" },
			retention: { start: 0, end: 3, unit: "day" },
			start_handling: "first_seen",
			window_s: 0,
			zone: "Europe/Paris",
		},
		true,
	],
	[
		"retention from the exposure",
		{
			kind: "retention",
			start: "exposure",
			completion: { event: "click" },
			retention: { start: 1, end: 7, unit: "day" },
			start_handling: "first_seen",
			window_s: 0,
			zone: "UTC",
		},
		false,
	],
];

/** The scopes each metric is asked over: people's, and groups' where it is one of theirs. */
function cases(): Array<[string, ExperimentScope, ExperimentMetric]> {
	return METRICS.flatMap(
		([name, metric, grouped]): Array<[string, ExperimentScope, ExperimentMetric]> => [
			[name, SCOPE, metric],
			[`${name}, by client`, { ...SCOPE, ...BY_CLIENT }, metric],
			[`${name}, the first variant seen`, { ...SCOPE, multiple_variants: "first_seen" }, metric],
			...(metric.kind === "retention" || (metric.kind === "funnel" && metric.cuped)
				? []
				: ([
						[`${name}, activated`, { ...SCOPE, activation: { event: "activated" } }, metric],
					] as Array<[string, ExperimentScope, ExperimentMetric]>)),
			...(grouped
				? ([[`${name}, of companies`, { ...SCOPE, ...GROUPS }, metric]] as Array<
						[string, ExperimentScope, ExperimentMetric]
					>)
				: []),
		],
	);
}

/** A row or sums without some of its fields. */
const without = (value: object, ...keys: string[]): Record<string, unknown> =>
	Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));

/** The rows' sums, the weights' squares left out: the copies, each weighing 1, have none. */
const unsquared = (rows: readonly BrokenDownSums[]) =>
	rows.map((row) => ({ ...row, sums: without(row.sums, "weight_sum_squares") }));

/** Rows as numbers to 9 digits, in one order: each engine sums in its own. */
function settled(rows: ReadonlyArray<unknown>): string[] {
	const round = (value: unknown): unknown =>
		typeof value === "number"
			? Number(value.toPrecision(9))
			: Array.isArray(value)
				? value.map(round)
				: value && typeof value === "object"
					? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, round(v)]))
					: value;
	return rows.map((row) => JSON.stringify(round(row))).sort();
}

describe.skipIf(!hasDuckDb())("experiments over a weighted project", () => {
	const { weighted, cloned } = weightedAndClonedSessions(withExposures(makeFixture()));
	const both = async (plan: QueryPlan) => [
		(await weighted.run(plan)).rows,
		(await cloned.run(plan)).rows,
	];

	for (const [name, scope, metric] of cases()) {
		it(`sums ${name} as the copies do`, async () => {
			const [w, c] = await both(experimentQuery(scope, metric, given));
			const read = (rows: typeof w) => readExperimentRows(scope, metric, rows ?? []);
			const copies = read(c);
			expect(copies.length).toBeGreaterThan(0);
			// Something to sum: no metric of these is nothing for everyone, but a company's
			// least price, which some event of each has none of, so 0.
			if (!name.startsWith("the least, of companies")) {
				expect(copies.some((one) => one.sums.sum !== 0)).toBe(true);
			}
			const sampled = read(w);
			expect(settled(unsquared(sampled))).toEqual(settled(copies));
			// And the weights' squares, where some person weighs more than 1; a group weighs 1.
			const squared = sampled.filter((one) => one.sums.weight_sum_squares !== undefined);
			if (scope.group === undefined) expect(squared.length).toBeGreaterThan(0);
			else expect(squared).toEqual([]);
			for (const { sums } of squared) {
				expect(sums.weight_sum_squares).toBeGreaterThan(sums.number_of_samples);
			}
		});
	}

	it("counts the exposed by day as the copies do, of people and of groups", async () => {
		const exposed = (rows: ReadonlyArray<Record<string, unknown>> | undefined) =>
			(rows ?? []).map((row) => without(row, "weight_sum_squares"));
		for (const scope of [SCOPE, { ...SCOPE, ...GROUPS }]) {
			const [w, c] = await both(experimentExposuresQuery(scope, "Europe/Paris", given));
			expect((c ?? []).length).toBeGreaterThan(0);
			expect(settled(exposed(w))).toEqual(settled(exposed(c)));
		}
	});
});

const BAYESIAN: StatsSettings = {
	method: "bayesian",
	ci_level: 0.95,
	alpha: 0.05,
	difference_type: "relative",
	sequential: false,
	tuning_parameter: DEFAULT_SEQUENTIAL_TUNING_PARAMETER,
};
const FREQUENTIST: StatsSettings = { ...BAYESIAN, method: "frequentist" };

/** Each method the statistics run, and either lift. */
const METHODS: StatsSettings[] = [
	BAYESIAN,
	FREQUENTIST,
	{ ...FREQUENTIST, sequential: true },
	{ ...BAYESIAN, difference_type: "absolute" },
	{ ...FREQUENTIST, difference_type: "absolute" },
];

/** What the statistics read a metric as, as the API's question has them. */
function kindOf(metric: ExperimentMetric): MetricKind {
	return {
		kind: metric.kind,
		...(metric.kind === "mean" && metric.threshold !== undefined ? { threshold: true } : {}),
		...((metric.kind === "mean" || metric.kind === "funnel") && metric.cuped
			? { cuped: true }
			: {}),
	};
}

/** Every test variant's results: the overall ones, and each combination of breakdown values'. */
const variantsOf = (answer: ExperimentAnswer): VariantResult[] => [
	...answer.variant_results,
	...(answer.breakdown_results ?? []).flatMap((one) => one.variants),
];

/** A variant's interval, credible or confidence. */
const intervalOf = (variant: VariantResult) =>
	variant.method === "bayesian" ? variant.credible_interval : variant.confidence_interval;

/** A variant's sums alone: its weights' squares and its statistics left out. */
const sumsOf = (sums: ExperimentAnswer["baseline"]) =>
	without(sums, "weight_sum_squares", "validation_failures");

/** What a variant's statistics say: its interval, how sure, and whether it is significant. */
const statisticsOf = (variant: VariantResult) => ({
	interval: intervalOf(variant),
	chance: variant.method === "bayesian" ? variant.chance_to_win : variant.p_value,
	significant: variant.significant,
	failures: variant.validation_failures,
});

/** Each session id a UUIDv7, as `weightedAndClonedSessions` gives them, so sessions are counted. */
const uuidSessions = (fixture: Fixture): Fixture => ({
	...fixture,
	events: fixture.events.map((event) => ({ ...event, session_id: uuidOf(event.session_id) })),
});

/**
 * Three projects of one fixture's people: one keeping each at 1 in `rate`,
 * their events weighted `rate`; the kept alone, unweighted; and the people
 * the kept stand for, each copied `rate` times.
 */
function sampledProjects(fixture: Fixture, rate: number) {
	const engine = (made: Fixture, name: string) =>
		new DuckDbEngine({ tables: writeFixture(uuidSessions(made), scratchDir(name)) });
	return {
		sampled: engine(
			weighted(fixture, () => rate),
			"sampled",
		),
		kept: engine(
			weighted(fixture, () => 1),
			"kept",
		),
		copies: engine(
			cloned(fixture, () => rate),
			"copies",
		),
	};
}

/** An experiment's answer from an engine, the control its baseline. */
async function answerOf(
	engine: DuckDbEngine,
	scope: ExperimentScope,
	metric: ExperimentMetric,
	settings: StatsSettings,
): Promise<ExperimentAnswer> {
	const { rows } = await engine.run(experimentQuery(scope, metric, given));
	const keys = scope.arms.map((arm) => arm.key);
	return experimentAnswer(
		kindOf(metric),
		readExperimentRows(scope, metric, rows),
		keys,
		"control",
		settings,
	);
}

describe.skipIf(!hasDuckDb())("experiments' statistics over a sampled project", () => {
	// Enough people that the kept alone, some 100 a variant, have statistics.
	const { sampled, kept, copies } = sampledProjects(withExposures(makeFixture(7, 220)), 4);
	let widened = 0;

	for (const [name, scope, metric] of cases()) {
		// A group is one draw, weighted 1, its value its people's copies': its statistics are the copies'.
		if (scope.group !== undefined) continue;
		it(`takes ${name}'s intervals from the kept, its lifts from the copies`, async () => {
			for (const settings of METHODS) {
				const w = await answerOf(sampled, scope, metric, settings);
				const k = await answerOf(kept, scope, metric, settings);
				const c = await answerOf(copies, scope, metric, settings);
				// Its sums are the copies', its statistics the kept's.
				expect(settled([sumsOf(w.baseline)])).toEqual(settled([sumsOf(c.baseline)]));
				expect(settled(variantsOf(w).map(statisticsOf))).toEqual(
					settled(variantsOf(k).map(statisticsOf)),
				);
				for (const [i, variant] of variantsOf(w).entries()) {
					const copied = variantsOf(c)[i] as VariantResult;
					if (variant.delta === null || copied.delta === null) continue;
					// The copies' lift, wider either side of it.
					expect(variant.delta).toBeCloseTo(copied.delta, 9);
					const [low, high] = intervalOf(variant) as [number, number];
					const [copiedLow, copiedHigh] = intervalOf(copied) as [number, number];
					expect(high - low).toBeGreaterThan(copiedHigh - copiedLow);
					widened++;
				}
			}
		});
	}

	it("widened intervals: every metric's, by every method", () => {
		expect(widened).toBeGreaterThan(100);
	});
});

/**
 * An experiment of 100 people a variant, 30 of the control's buying once
 * and 40 of the test's: a lift of a third, which 100 a variant cannot tell
 * from none at 95%, by either method, and their eight copies each can.
 */
function aLiftOnlyCopiesShow(): Fixture {
	const day = "2026-10-21";
	const events: Made[] = [];
	for (let i = 0; i < 200; i++) {
		const person = `p${String(i).padStart(3, "0")}`;
		const variant = i < 100 ? "control" : "test";
		events.push({
			person,
			event: "$feature_flag_called",
			at: `${day}T09:00:00Z`,
			properties: { $feature_flag: "f", $feature_flag_response: variant },
		});
		if (i % 100 < (variant === "control" ? 30 : 40)) {
			events.push({ person, event: "purchase", at: `${day}T10:00:00Z`, properties: { price: 7 } });
		}
	}
	return madeFixture(events);
}

describe.skipIf(!hasDuckDb())("a sampled experiment's significance", () => {
	const { sampled, kept, copies } = sampledProjects(aLiftOnlyCopiesShow(), 8);
	const purchases: ExperimentMetric = {
		kind: "mean",
		source: { event: "purchase", math: "total" },
		window_s: 0,
	};
	const bought: ExperimentMetric = {
		kind: "funnel",
		steps: [{ event: "purchase" }],
		order: "ordered",
		window_s: 0,
	};

	for (const [name, metric] of [
		["a count", purchases],
		["a funnel", bought],
	] as const) {
		it(`is not reached on ${name} only the copies made significant`, async () => {
			for (const settings of METHODS) {
				const testOf = async (engine: DuckDbEngine) =>
					(await answerOf(engine, SCOPE, metric, settings)).variant_results[0] as VariantResult;
				const [w, k, c] = [await testOf(sampled), await testOf(kept), await testOf(copies)];
				// 800 a variant, as copies: significant.
				expect(c.significant).toBe(true);
				// 100 a variant, standing for 800: not, as the 100 alone are not.
				expect(w.significant).toBe(false);
				expect(settled([statisticsOf(w)])).toEqual(settled([statisticsOf(k)]));
				expect(w.delta).toBeCloseTo(c.delta as number, 9);
				expect([w.number_of_samples, w.weight_sum_squares]).toEqual([800, 6400]);
			}
		});
	}
});

/**
 * The clamping percentiles' and a group's copies' SQL, as Basin SQL's engine
 * runs it: a value at a place in order found by its weights' running sum,
 * ties apart, and rows unnested by their weights, as DuckDB finds them.
 */
describe.skipIf(!hasUv() || !hasDuckDb())("weighted experiments' SQL in Basin SQL's engine", () => {
	const r2 = { project: "test", dialect: "r2sql" } as const;
	for (const [name, scope, metric] of cases()) {
		it(`takes ${name}`, () => {
			expect(checkDialect(experimentQuery(scope, metric, r2).sql)).toEqual([]);
		});
	}

	it("answers a group's metrics of copied rows as DuckDB does", async () => {
		const day = "2026-10-21";
		const at = (hour: number) => `${day}T${String(hour).padStart(2, "0")}:00:00Z`;
		const event = (person: string, name: string, hour: number, more: Partial<Made> = {}): Made => ({
			person,
			event: name,
			at: at(hour),
			session: sessionId(Number(person.slice(1)) * 10 + (hour > 12 ? 1 : 0), day),
			groups: { company: person < "p3" ? "c0" : "c1" },
			...more,
		});
		const events: Made[] = ["p1", "p2", "p3", "p4"].flatMap((person) => [
			event(person, "$feature_flag_called", 9, {
				properties: {
					$feature_flag: "g",
					$feature_flag_response: person < "p3" ? "control" : "test",
				},
			}),
			event(person, "$pageview", 10, { properties: { $current_url: "https://ex.com/a" } }),
			event(person, "$pageview", 14, { properties: { $current_url: "https://ex.com/b" } }),
			event(person, "click", 15),
			event(person, "purchase", 16, { properties: { price: Number(person.slice(1)) * 7 } }),
		]);
		const { engine, done } = madeEngine(events);
		try {
			const tables = madeFusionTables(events);
			const local = { project: "test", catalog: LOCAL_CATALOG } as const;
			for (const [, metric, grouped] of METRICS) {
				// Retention copies no rows: a group is retained or not, its copies alike.
				if (!grouped || metric.kind === "retention") continue;
				const scope = { ...SCOPE, ...GROUPS };
				const duck = (
					await engine.run(experimentQuery(scope, metric, { ...local, dialect: "duckdb" }))
				).rows;
				const fusion = datafusionWith(
					experimentQuery(scope, metric, { ...local, dialect: "r2sql" }).sql,
					tables,
				);
				expect(duck.length).toBeGreaterThan(0);
				expect(comparable(fusion)).toEqual(comparable(duck));
			}
		} finally {
			done();
		}
	});

	it("finds a weighted percentile and unnests copies alike", async () => {
		const values: FusionTable = {
			columns: { v: "double", weight: "int", k: "string" },
			rows: [
				{ v: 0, weight: 3, k: "a" },
				{ v: 5, weight: 1, k: "b" },
				{ v: 5, weight: 2, k: "c" },
				{ v: 2, weight: 2, k: "d" },
				{ v: 9, weight: 1, k: "e" },
			],
		};
		const sql = `WITH r AS (
    SELECT v, weight AS w,
        sum(weight) OVER (ORDER BY v ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS upto,
        sum(weight) OVER () AS n
    FROM values_t
), c AS (SELECT t.k, unnest(range(0, t.weight)) AS copy FROM values_t t)
SELECT (SELECT max(CASE WHEN upto - w < 5 AND 5 <= upto THEN v END) FROM r) AS fifth,
    (SELECT count(*) FROM c) AS copies,
    (SELECT count(DISTINCT k || '~' || CAST(copy AS VARCHAR)) FROM c) AS distinct_copies`;
		const fusion = datafusionWith(sql.replaceAll("values_t", "x"), { x: values });
		expect(fusion).toEqual([{ fifth: 2, copies: 9, distinct_copies: 9 }]);
	});
});
