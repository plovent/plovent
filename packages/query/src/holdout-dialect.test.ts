/**
 * The global holdout in SQL (API.md §5.55): each distinct id read into the
 * cohort `@plovent/flags` draws it into, by the MD5 bucket worked out here
 * with Node's own MD5; its cohorts compared as arms, any event their
 * exposure, cookieless visitors and bots in neither; and an experiment's
 * results leaving out whom a round held, in every variant alike. Run in
 * DuckDB and in DataFusion, Basin SQL's engine, over documents under and
 * past Basin SQL's 2,000-byte JSON cap, with the same answers, and checked
 * against Basin SQL's dialect.
 */

import { createHash } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { inflated } from "./big.fixture.ts";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import { comparable, datafusionWith, hasDuckDb, hasUv } from "./engines.fixture.ts";
import { type ExperimentMetric, experimentQuery, type ExperimentScope } from "./experiments.ts";
import { HOLDOUT_ARM, MEASUREMENT_ARM } from "./holdout.ts";
import { type Made, madeEngine, madeFusionTables } from "./made.fixture.ts";
import { unkept } from "./project.fixture.ts";
import type { BuildOptions, QueryPlan } from "./types.ts";

const SALT = "seed-a:1";
const SIZE = 10;

/** A distinct id's bucket, by Node's MD5: as `@plovent/flags`' `holdoutBucket` draws it. */
const bucket = (salt: string, id: string) =>
	Number.parseInt(createHash("md5").update(`${salt}.${id}`).digest("hex").slice(0, 8), 16) % 10_000;

const cohortOf = (salt: string, size: number, id: string) => {
	const b = bucket(salt, id);
	const s = Math.round(size * 100);
	return b < s ? HOLDOUT_ARM : b < 2 * s ? MEASUREMENT_ARM : null;
};

/** The fixture writes each person's distinct id as `d-<person>`. */
const distinct = (person: string) => `d-${person}`;

const PEOPLE = Array.from({ length: 300 }, (_, i) => `p${i}`);

/**
 * Three hundred people, each viewing a page on the 10th and buying on the
 * 11th, an amount of their own; every seventh cookieless (`$cookieless_mode`
 * on each event), every eleventh's first event bot-marked; and every one a
 * call of the flag `f`, held people's said `global_holdout`, the rest split.
 */
const EVENTS: Made[] = PEOPLE.flatMap((person, i) => {
	const cookieless = i % 7 === 0 ? { $cookieless_mode: true } : {};
	const bot = i % 11 === 0 ? { $browser_type: "bot" } : {};
	// The evaluator holds no cookieless visitor out; a third of those it holds call it from a
	// client that sends no reason, so only their distinct id says they were held.
	const held = i % 7 !== 0 && cohortOf(SALT, SIZE, distinct(person)) === HOLDOUT_ARM;
	const told = held && i % 3 !== 0;
	return [
		{
			person,
			event: "$pageview",
			at: "2020-01-10T10:00:00Z",
			properties: { ...cookieless, ...bot },
		},
		{
			person,
			event: "$feature_flag_called",
			at: "2020-01-10T10:05:00Z",
			properties: {
				...cookieless,
				$feature_flag: "f",
				$feature_flag_response: held ? "control" : i % 2 === 0 ? "control" : "test",
				...(told ? { $feature_flag_reason: "global_holdout" } : {}),
			},
		},
		{
			person,
			event: "purchase",
			at: "2020-01-11T10:00:00Z",
			properties: { ...cookieless, amount: (i % 13) + 1 },
		},
	];
});

const LIFT: ExperimentScope = {
	flag: "$global_holdout",
	arms: [
		{ key: HOLDOUT_ARM, value: null },
		{ key: MEASUREMENT_ARM, value: null },
	],
	from: new Date("2020-01-10T00:00:00Z"),
	to: new Date("2020-01-15T00:00:00Z"),
	exposure: { event: null },
	multiple_variants: "first_seen",
	holdout_cohorts: { salt: SALT, size: SIZE },
	now: new Date("2020-01-15T12:00:00Z"),
};

/** The flag's own calls, whatever they answered: a shipped flag's soak against the holdout. */
const SOAK: ExperimentScope = { ...LIFT, flag: "f", exposure: undefined };

/** The flag's experiment, a round of the holdout over it. */
const EXPERIMENT: ExperimentScope = {
	flag: "f",
	arms: [
		{ key: "control", value: "control" },
		{ key: "test", value: "test" },
	],
	from: new Date("2020-01-10T00:00:00Z"),
	to: new Date("2020-01-15T00:00:00Z"),
	multiple_variants: "exclude",
	held_out: [{ salt: SALT, size: SIZE, from: new Date("2020-01-01T00:00:00Z"), to: null }],
	now: new Date("2020-01-15T12:00:00Z"),
};

const AMOUNT = {
	kind: "mean",
	source: { event: "purchase", math: "sum", property: "amount" },
	window_s: 0,
} satisfies ExperimentMetric;

function plans(given: BuildOptions): Array<[string, QueryPlan]> {
	return [
		["its lift, any event the exposure", experimentQuery(LIFT, AMOUNT, given)],
		["its lift, CUPED", experimentQuery(LIFT, { ...AMOUNT, cuped: { lookback_days: 7 } }, given)],
		["a soak against it, the flag's calls", experimentQuery(SOAK, AMOUNT, given)],
		["an experiment, its held people left out", experimentQuery(EXPERIMENT, AMOUNT, given)],
		[
			"an experiment, a round that ended before it",
			experimentQuery(
				{
					...EXPERIMENT,
					held_out: [
						{
							salt: SALT,
							size: SIZE,
							from: new Date("2020-01-01T00:00:00Z"),
							to: new Date("2020-01-09T00:00:00Z"),
						},
					],
				},
				AMOUNT,
				given,
			),
		],
	];
}

/** Each arm's people and sum, as the rows say. */
const sums = (rows: Array<Record<string, unknown>>) =>
	Object.fromEntries(
		rows
			.filter((row) => row.variant !== "$multiple")
			.map((row) => [String(row.variant), [Number(row.num_users), Number(row.total_sum)]]),
	);

/**
 * What each cohort should hold, worked out here: not cookieless, and not
 * first seen a bot where the first exposure is the bot-marked page view.
 */
function expected(keep: (i: number, cohort: string | null) => string | null, bots = true) {
	const out: Record<string, [number, number]> = {};
	for (const [i, person] of PEOPLE.entries()) {
		if (i % 7 === 0 || (bots && i % 11 === 0)) continue;
		const arm = keep(i, cohortOf(SALT, SIZE, distinct(person)));
		if (arm === null) continue;
		const now = out[arm] ?? [0, 0];
		out[arm] = [now[0] + 1, now[1] + (i % 13) + 1];
	}
	return out;
}

describe("the global holdout's cohorts, as Basin SQL takes them", () => {
	for (const [name, plan] of plans({ project: "test", dialect: "r2sql" })) {
		it(name, () => {
			expect(checkDialect(plan.sql)).toEqual([]);
			expect(unkept(plan)).toEqual([]);
		});
	}
});

for (const [label, events] of [
	["", EVENTS],
	[", every event past the cap", inflated(EVENTS, "stored")],
] as const) {
	describe.skipIf(!hasDuckDb() || !hasUv())(
		`the global holdout's cohorts${label}, in both engines`,
		() => {
			const { engine, done } = madeEngine(events, []);
			afterAll(done);
			const tables = madeFusionTables(events, []);
			const local = { project: "test", catalog: LOCAL_CATALOG } as const;
			const duckPlans = plans({ ...local, dialect: "duckdb" });
			const fusionPlans = plans({ ...local, dialect: "r2sql" });
			const answer = async (name: string) => {
				const i = duckPlans.findIndex(([one]) => one === name);
				const duck = (await engine.run((duckPlans[i] as [string, QueryPlan])[1])).rows as Array<
					Record<string, unknown>
				>;
				const fusion = datafusionWith((fusionPlans[i] as [string, QueryPlan])[1].sql, tables);
				expect(comparable(fusion)).toEqual(comparable(duck));
				return duck;
			};

			it("reads each person into the cohort their distinct id's MD5 bucket draws, cookieless visitors and bots in neither", async () => {
				const want = expected((_, cohort) => cohort);
				expect(Object.keys(want).sort()).toEqual([HOLDOUT_ARM, MEASUREMENT_ARM]);
				expect(sums(await answer("its lift, any event the exposure"))).toEqual(want);
				// CUPED's covariate changes no one's cohort.
				expect(sums(await answer("its lift, CUPED"))).toEqual(want);
			});

			it("compares a flag's callers by cohort, whatever the flag answered them", async () => {
				// Their first exposure is the flag's call, which no bot marked.
				expect(sums(await answer("a soak against it, the flag's calls"))).toEqual(
					expected((_, cohort) => cohort, false),
				);
			});

			it("leaves whom a round held out of every variant, its calls said or not, and no one else", async () => {
				// Bots are left out by their first exposure, which is no bot's here: only the flag call counts.
				const want: Record<string, [number, number]> = {};
				for (const [i, person] of PEOPLE.entries()) {
					const cookieless = i % 7 === 0;
					const held = !cookieless && cohortOf(SALT, SIZE, distinct(person)) === HOLDOUT_ARM;
					if (held) continue;
					const arm = i % 2 === 0 ? "control" : "test";
					const now = want[arm] ?? [0, 0];
					want[arm] = [now[0] + 1, now[1] + (i % 13) + 1];
				}
				const rows = await answer("an experiment, its held people left out");
				expect(sums(rows)).toEqual(want);
				// A round over before the experiment holds no one out of it: those held whose client sent no
				// reason read as the control, as they would without a holdout.
				const untold = PEOPLE.flatMap((person, i) =>
					i % 7 !== 0 && i % 3 === 0 && cohortOf(SALT, SIZE, distinct(person)) === HOLDOUT_ARM
						? [(i % 13) + 1]
						: [],
				);
				expect(untold.length).toBeGreaterThan(0);
				const control = want.control ?? [0, 0];
				expect(sums(await answer("an experiment, a round that ended before it"))).toEqual({
					...want,
					control: [control[0] + untold.length, control[1] + untold.reduce((a, b) => a + b, 0)],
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
