/**
 * A contextual policy's training cells as Basin SQL takes them (API.md
 * §5.59's contextual): each one by their first call of the experiment,
 * only where it logged the policy's allocation, in the lookback, their
 * attribution window closed, converted within it or not, summed by
 * allocation, context, arm and half with their inverse propensities; run in
 * DuckDB and DataFusion, every event under and past Basin SQL's 2 KB JSON
 * cap, with the same answers.
 */

import { afterAll, describe, expect, it } from "vitest";
import { inflated } from "./big.fixture.ts";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import { comparable, datafusionWith, hasDuckDb, hasUv } from "./engines.fixture.ts";
import {
	type ContextualCellsQuery,
	contextualCellsQuery,
	POLICY_PROPERTIES,
	readContextualCells,
} from "./experiment-contextual.ts";
import { type Made, madeEngine, madeFusionTables } from "./made.fixture.ts";
import { unkept } from "./project.fixture.ts";
import type { BuildOptions } from "./types.ts";

const HOUR = 3_600_000;
const START = Date.parse("2020-01-01T00:00:00Z");
const NOW = Date.parse("2020-01-20T00:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();

const QUERY: ContextualCellsQuery = {
	flag: "hero",
	experiment_id: 7,
	arms: ["control", "a", "b"],
	goal: { event: "purchase", filters: undefined } as ContextualCellsQuery["goal"],
	window_s: 3_600,
	started: new Date(START),
	from: new Date(Date.parse("2020-01-06T00:00:00Z")),
	now: new Date(NOW),
	most: 100,
};

/** An event id whose last digit puts its exposure in half 0 (`0`–`7`) or 1. */
const idFor = (n: number, half: 0 | 1) =>
	`0170a000-0000-7000-8000-${n.toString(16).padStart(11, "0")}${half === 0 ? "3" : "c"}`;

/** A call of the flag, logging the policy's allocation where given. */
function call(
	person: string,
	at: number,
	variant: string,
	logged?: { allocation: string; context: string; propensity?: number },
	half: 0 | 1 = 0,
	n = Number.parseInt(person.slice(1), 10),
): Made {
	return {
		person,
		event: "$feature_flag_called",
		at: iso(at),
		id: idFor(n, half),
		properties: {
			$feature_flag: "hero",
			$feature_flag_response: variant,
			$feature_flag_variant: variant,
			$feature_flag_experiment_id: 7,
			...(logged
				? {
						[POLICY_PROPERTIES.allocation]: logged.allocation,
						[POLICY_PROPERTIES.context]: logged.context,
						[POLICY_PROPERTIES.version]: logged.allocation === "plain" ? 0 : 3,
						...(logged.propensity === undefined
							? {}
							: { [POLICY_PROPERTIES.propensity]: logged.propensity }),
					}
				: {}),
		},
	};
}
const buy = (person: string, at: number): Made => ({
	person,
	event: "purchase",
	at: iso(at),
	properties: { amount: 1 },
});

const T = Date.parse("2020-01-10T00:00:00Z");
const CTX = "130110013";
const OTHER = "310220023";

/**
 * p1 policy a, bought in its hour; p2 policy a, bought after it; p3 uniform
 * b in half 1, bought; p4 the holdout's control, no propensity; p5 plain
 * control, bought; p6 first called before the lookback; p7 first called
 * unlogged then logged; p8 exposed too late to have matured; p9 another
 * experiment's call; p10 an arm none of these; p11 sampled one in four.
 */
const EVENTS: Made[] = [
	call("p1", T, "a", { allocation: "policy", context: CTX, propensity: 0.5 }),
	buy("p1", T + 30 * 60_000),
	call("p2", T + HOUR, "a", { allocation: "policy", context: CTX, propensity: 0.5 }),
	buy("p2", T + 3 * HOUR),
	call("p3", T + 2 * HOUR, "b", { allocation: "uniform", context: CTX, propensity: 0.25 }, 1),
	buy("p3", T + 2 * HOUR + 60_000),
	call("p4", T + 3 * HOUR, "control", { allocation: "holdout", context: OTHER }),
	call("p5", T + 4 * HOUR, "control", { allocation: "plain", context: OTHER, propensity: 0.2 }),
	buy("p5", T + 4 * HOUR + 60_000),
	call("p6", Date.parse("2020-01-03T00:00:00Z"), "a", {
		allocation: "policy",
		context: CTX,
		propensity: 0.5,
	}),
	call("p7", T, "a"),
	call("p7", T + HOUR, "a", { allocation: "policy", context: CTX, propensity: 0.5 }, 0, 70),
	call("p8", NOW - 10 * 60_000, "a", { allocation: "policy", context: CTX, propensity: 0.5 }),
	{
		...call("p9", T, "a", { allocation: "policy", context: CTX, propensity: 0.5 }),
		properties: {
			...call("p9", T, "a", { allocation: "policy", context: CTX, propensity: 0.5 }).properties,
			$feature_flag_experiment_id: 8,
		},
	},
	call("p10", T, "z", { allocation: "policy", context: CTX, propensity: 0.5 }),
	{
		...call("p11", T + 5 * HOUR, "a", { allocation: "policy", context: CTX, propensity: 0.4 }),
		sample_interval: 4,
	},
	buy("p11", T + 5 * HOUR + 60_000),
];

describe("a policy's cells, as Basin SQL takes them", () => {
	it("checks, keeps to the project, and reads each logged property", () => {
		const plan = contextualCellsQuery(QUERY, { project: "test", dialect: "r2sql" });
		expect(checkDialect(plan.sql)).toEqual([]);
		expect(unkept(plan)).toEqual([]);
		for (const property of Object.values(POLICY_PROPERTIES).filter(
			(one) => !one.endsWith("version"),
		)) {
			expect(plan.sql).toContain(property);
		}
		expect(plan.sql).toContain("LIMIT 100");
	});
});

for (const [label, events] of [
	["", EVENTS],
	[", every event past the cap", inflated(EVENTS, "stored")],
] as const) {
	describe.skipIf(!hasDuckDb() || !hasUv())(`a policy's cells${label}, in both engines`, () => {
		const { engine, done } = madeEngine(events, []);
		afterAll(done);
		const tables = madeFusionTables(events, []);
		const local = { project: "test", catalog: LOCAL_CATALOG } as const;
		const run = async (query: ContextualCellsQuery) => {
			const duck = (
				await engine.run(
					contextualCellsQuery(query, { ...local, dialect: "duckdb" } as BuildOptions),
				)
			).rows as Array<Record<string, unknown>>;
			const fusion = datafusionWith(
				contextualCellsQuery(query, { ...local, dialect: "r2sql" } as BuildOptions).sql,
				tables,
			);
			expect(comparable(fusion)).toEqual(comparable(duck));
			return readContextualCells(duck);
		};

		it("sums each allocation, context, arm and half over the first calls it may read", async () => {
			const cells = await run(QUERY);
			const byKey = Object.fromEntries(
				cells.map((cell) => [
					`${cell.allocation}/${cell.context}/${cell.variant}/${cell.fold}`,
					cell,
				]),
			);
			// p1 and p2 (bought past its hour), and p11 standing for four: 6 exposed, 5 converted.
			expect(byKey[`policy/${CTX}/a/0`]).toEqual({
				allocation: "policy",
				context: CTX,
				variant: "a",
				fold: 0,
				n: 6,
				y: 5,
				sw: 2 + 2 + 4 / 0.4,
				swy: 2 + 4 / 0.4,
				sww: 4 + 4 + 4 / 0.16,
				swwy: 4 + 4 / 0.16,
			});
			expect(byKey[`uniform/${CTX}/b/1`]).toMatchObject({
				n: 1,
				y: 1,
				sw: 4,
				swy: 4,
				sww: 16,
				swwy: 16,
			});
			// The holdout logs no propensity: its weighted sums are none.
			expect(byKey[`holdout/${OTHER}/control/0`]).toMatchObject({ n: 1, y: 0, sw: 0, sww: 0 });
			expect(byKey[`plain/${OTHER}/control/0`]).toMatchObject({ n: 1, y: 1, sw: 5, swy: 5 });
			// p6 before the lookback, p7 first called unlogged, p8 unmatured, p9 another's, p10 no arm.
			expect(cells).toHaveLength(4);
		});

		it("keeps the busiest cells where it may answer fewer", async () => {
			const cells = await run({ ...QUERY, most: 1 });
			expect(cells.map((cell) => cell.allocation)).toEqual(["policy"]);
		});
	});
}
