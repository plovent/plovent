/**
 * A bandit's results as Basin SQL takes them (API.md §5.59): each exposed
 * one in the version their first exposure reported
 * (`$feature_flag_weights_version`), else the one its distinct id was split
 * by (`bandit-epochs.ts`), as the evaluator tells it — a UUIDv7's time, in
 * any case; any other id, and one made before the second version, the first —
 * every metric's rows by version, and the exposures' by version for the
 * split's check; run in DuckDB and DataFusion, every event under and past
 * Basin SQL's 2 KB JSON cap, with the same answers.
 */

import { afterAll, describe, expect, it } from "vitest";
import { inflated } from "./big.fixture.ts";
import { epochIndexOf, epochSql, idPrefixOf, madeAtOf, UUID_V7_PATTERN } from "./bandit-epochs.ts";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect, DIALECTS } from "./dialect.ts";
import { comparable, datafusionWith, hasDuckDb, hasUv } from "./engines.fixture.ts";
import {
	BANDIT_EPOCH,
	epochStarts,
	experimentExposuresQuery,
	type ExperimentMetric,
	experimentQuery,
	type ExperimentScope,
	readExperimentRows,
} from "./experiments.ts";
import { type Made, madeEngine, madeFusionTables } from "./made.fixture.ts";
import { unkept } from "./project.fixture.ts";
import type { BuildOptions, QueryPlan } from "./types.ts";

const FLAG = "hero";
const HOUR = 3_600_000;
const START = Date.parse("2020-01-10T00:00:00Z");
const V2 = START + 24 * HOUR;
const V3 = START + 48 * HOUR;

/** A UUIDv7 made at `ms`. */
const idAt = (ms: number, n: number) =>
	`${idPrefixOf(ms)}-7000-8000-${n.toString(16).padStart(12, "0")}`;

const SCOPE: ExperimentScope = {
	flag: FLAG,
	arms: [
		{ key: "control", value: "control" },
		{ key: "a", value: "a" },
		{ key: "b", value: "b" },
	],
	from: new Date(START),
	to: new Date("2020-01-14T00:00:00Z"),
	multiple_variants: "exclude",
	bandit_epochs: [
		{ from: null, weights: { control: 20, a: 40, b: 40 } },
		{ from: new Date(V2), weights: { control: 20, a: 20, b: 60 } },
		{ from: new Date(V3), weights: { control: 20, a: 4, b: 76 } },
	],
	now: new Date("2020-01-15T00:00:00Z"),
};

const iso = (ms: number) => new Date(ms).toISOString();

/** An exposure of `id`, its person `person`, at `at`. */
const expo = (person: string, id: string, variant: string, at: number): Made => ({
	person,
	distinct_id: id,
	event: "$feature_flag_called",
	at: iso(at),
	properties: { $feature_flag: FLAG, $feature_flag_response: variant },
});
/** An exposure that reported the version it was split by, as Plovent's client does. */
const reported = (person: string, id: string, variant: string, at: number, version: number) => {
	const made = expo(person, id, variant, at);
	return { ...made, properties: { ...made.properties, $feature_flag_weights_version: version } };
};
const buy = (person: string, id: string, at: number, amount: number): Made => ({
	person,
	distinct_id: id,
	event: "purchase",
	at: iso(at),
	properties: { amount },
});

/**
 * Made before the run (p1), and an id that says no time (p2): the first
 * version; p3 made in the first, exposed in the third: still the first.
 * p4, p5 made in the second; p6, p7 in the third, p7's id upper case. p8's
 * id is a version 4 UUID, the first's. p3 buys within its hour, p4 after it.
 * p9 was carried from a cookieless visit: its id made in the third, its
 * exposure reporting the first, which split its visit; p10's id says no
 * time and reported the second; p11 reported a version the run never wrote,
 * read by its id.
 */
const EVENTS: Made[] = [
	expo("p1", idAt(START - 5 * 24 * HOUR, 1), "control", START + HOUR),
	buy("p1", idAt(START - 5 * 24 * HOUR, 1), START + HOUR + 60_000, 10),
	expo("p2", "user-42@example.com", "a", START + 2 * HOUR),
	expo("p3", idAt(START + 3 * HOUR, 3), "b", V3 + HOUR),
	buy("p3", idAt(START + 3 * HOUR, 3), V3 + HOUR + 30 * 60_000, 5),
	expo("p4", idAt(V2 + HOUR, 4), "b", V2 + 2 * HOUR),
	buy("p4", idAt(V2 + HOUR, 4), V2 + 4 * HOUR, 7),
	expo("p5", idAt(V2 + 2 * HOUR, 5), "control", V2 + 2 * HOUR),
	expo("p6", idAt(V3 + 2 * HOUR, 6), "a", V3 + 3 * HOUR),
	buy("p6", idAt(V3 + 2 * HOUR, 6), V3 + 3 * HOUR + 60_000, 3),
	expo("p7", idAt(V3 + 3 * HOUR, 7).toUpperCase(), "b", V3 + 4 * HOUR),
	expo("p8", "0198a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a2b", "a", V3 + 5 * HOUR),
	reported("p9", idAt(V3 + 6 * HOUR, 9), "a", V3 + 6 * HOUR, 1),
	buy("p9", idAt(V3 + 6 * HOUR, 9), V3 + 6 * HOUR + 60_000, 2),
	reported("p10", "user-10@example.com", "b", V2 + 3 * HOUR, 2),
	reported("p11", idAt(V3 + 7 * HOUR, 11), "control", V3 + 7 * HOUR, 9),
];

/** Each person's version by their id alone, as the evaluator tells it. */
const EXPECTED: Record<string, number> = {
	p1: 0,
	p2: 0,
	p3: 0,
	p4: 1,
	p5: 1,
	p6: 2,
	p7: 2,
	p8: 0,
	p9: 2,
	p10: 0,
	p11: 2,
};

describe("a bandit's version of an id", () => {
	it("is the evaluator's, to the id: a UUIDv7's time against each version's start", () => {
		const starts = epochStarts(SCOPE.bandit_epochs ?? []);
		for (const event of EVENTS) {
			const at = madeAtOf(event.distinct_id as string);
			expect(epochIndexOf(at, starts), event.person).toBe(EXPECTED[event.person]);
		}
		expect(madeAtOf(idAt(V2, 1))).toBe(V2);
		expect(madeAtOf(idAt(V2, 1).toUpperCase())).toBe(V2);
		expect(madeAtOf("not-a-uuid")).toBeNull();
		expect(idPrefixOf(V2)).toBe(idAt(V2, 0).slice(0, 13));
		expect(new RegExp(UUID_V7_PATTERN).test(idAt(V3, 9))).toBe(true);
	});

	it("is a constant where there is one version, and Basin SQL takes it", () => {
		expect(epochSql(DIALECTS.r2sql, "e.distinct_id", [null])).toBe("0");
		const sql = epochSql(DIALECTS.r2sql, "e.distinct_id", epochStarts(SCOPE.bandit_epochs ?? []));
		expect(sql).toContain(`'${idPrefixOf(V3)}'`);
		expect(checkDialect(`SELECT ${sql} FROM t e`)).toEqual([]);
	});
});

const SUM: Extract<ExperimentMetric, { kind: "mean" }> = {
	kind: "mean",
	source: { event: "purchase", math: "sum", property: "amount" },
	window_s: 3_600,
};
const CONVERTED: ExperimentMetric = {
	kind: "funnel",
	steps: [{ event: "purchase" }],
	order: "ordered",
	window_s: 3_600,
};

function plans(given: BuildOptions): Array<[string, QueryPlan]> {
	return [
		["a sum in its hour", experimentQuery(SCOPE, SUM, given)],
		["a sum in its hour, matured", experimentQuery({ ...SCOPE, matured: true }, SUM, given)],
		["a conversion in its hour", experimentQuery(SCOPE, CONVERTED, given)],
		[
			"a sum, clamped over every version",
			experimentQuery(SCOPE, { ...SUM, outliers: { upper: 0.9 } }, given),
		],
		["CUPED", experimentQuery(SCOPE, { ...SUM, cuped: { lookback_days: 7 } }, given)],
		["the exposures", experimentExposuresQuery(SCOPE, "UTC", given)],
		[
			"the exposures, a variant cut",
			experimentExposuresQuery(
				{ ...SCOPE, cut: { a: [{ from: new Date(V3), to: null }] } },
				"UTC",
				given,
			),
		],
	];
}

describe("a bandit's SQL, as Basin SQL takes it", () => {
	for (const [name, plan] of plans({ project: "test", dialect: "r2sql" })) {
		it(name, () => {
			expect(checkDialect(plan.sql)).toEqual([]);
			expect(unkept(plan)).toEqual([]);
			expect(plan.sql).toContain(BANDIT_EPOCH);
		});
	}
});

for (const [label, events] of [
	["", EVENTS],
	[", every event past the cap", inflated(EVENTS, "stored")],
] as const) {
	describe.skipIf(!hasDuckDb() || !hasUv())(`a bandit's results${label}, in both engines`, () => {
		const { engine, done } = madeEngine(events, []);
		afterAll(done);
		const tables = madeFusionTables(events, []);
		const local = { project: "test", catalog: LOCAL_CATALOG } as const;
		const duckPlans = plans({ ...local, dialect: "duckdb" });
		const fusionPlans = plans({ ...local, dialect: "r2sql" });
		const run = async (name: string) => {
			const i = duckPlans.findIndex(([one]) => one === name);
			const duck = (await engine.run((duckPlans[i] as [string, QueryPlan])[1])).rows as Array<
				Record<string, unknown>
			>;
			const fusion = datafusionWith((fusionPlans[i] as [string, QueryPlan])[1].sql, tables);
			expect(comparable(fusion)).toEqual(comparable(duck));
			return duck;
		};
		/** Each variant's rows by version: `[num_users, total_sum]`. */
		const byEpoch = (rows: Array<Record<string, unknown>>, metric: ExperimentMetric) =>
			Object.fromEntries(
				readExperimentRows(SCOPE, metric, rows).map((row) => [
					`${row.sums.key}@${row.epoch}`,
					[row.sums.number_of_samples, row.sums.sum],
				]),
			);

		it("puts each exposed one in the version their id was split by, and sums each apart", async () => {
			expect(byEpoch(await run("a sum in its hour"), SUM)).toEqual({
				"control@0": [1, 10],
				"control@1": [1, 0],
				// p11 reported a version never written: by its id, the third's.
				"control@2": [1, 0],
				// p2's id says no time, p8's is a version 4 UUID: the first; p6 the third's. p9 the
				// first, as it reported, though its id was made in the third.
				"a@0": [3, 2],
				"a@2": [1, 3],
				// p3 made in the first and exposed in the third: the first's. p4 bought past its hour.
				"b@0": [1, 5],
				// p10's id says no time, and it reported the second.
				"b@1": [2, 0],
				// p7's id upper case: the third's all the same.
				"b@2": [1, 0],
			});
			expect(byEpoch(await run("a conversion in its hour"), CONVERTED)).toEqual({
				"control@0": [1, 1],
				"control@1": [1, 0],
				"control@2": [1, 0],
				"a@0": [3, 1],
				"a@2": [1, 1],
				"b@0": [1, 1],
				"b@1": [2, 0],
				"b@2": [1, 0],
			});
		});

		it("clamps over every version together, as one split's people", async () => {
			const rows = await run("a sum, clamped over every version");
			expect(rows.length).toBeGreaterThan(0);
		});

		it("counts the exposures by version, for each version's own split", async () => {
			const rows = await run("the exposures");
			const counted: Record<string, number> = {};
			for (const row of rows) {
				const key = `${row.variant}@${row[BANDIT_EPOCH]}`;
				counted[key] = (counted[key] ?? 0) + Number(row.exposed_count);
			}
			expect(counted).toEqual({
				"control@0": 1,
				"control@1": 1,
				"control@2": 1,
				"a@0": 3,
				"a@2": 1,
				"b@0": 1,
				"b@1": 2,
				"b@2": 1,
			});
			const cut = await run("the exposures, a variant cut");
			// a's exposure in its cut, p6's and p8's, none; each stretch by version.
			const stretches = new Set(cut.map((row) => `${row.period}:${row[BANDIT_EPOCH]}`));
			expect(stretches.has("0:0")).toBe(true);
			expect(cut.some((row) => row.variant === "a" && Number(row.period) === 1)).toBe(false);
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
