/**
 * A router's results as Basin SQL takes them (API.md §5.62): its routed
 * variants pooled as one arm against its holdout (`merged`), and one
 * route's alone by the rule that decided each exposure (`rule_ids`); the
 * calls that are no exposure of it (a slot experiment's `routed` control, a
 * tagged visit landed off its pages, the global holdout's control) left
 * out. Run in DuckDB and DataFusion, every event under and past Basin SQL's
 * 2 KB JSON cap, with the same answers.
 */

import { afterAll, describe, expect, it } from "vitest";
import { inflated } from "./big.fixture.ts";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import { comparable, datafusionWith, hasDuckDb, hasUv } from "./engines.fixture.ts";
import {
	experimentExposuresQuery,
	type ExperimentMetric,
	experimentQuery,
	type ExperimentScope,
	readExperimentRows,
} from "./experiments.ts";
import { type Made, madeEngine, madeFusionTables } from "./made.fixture.ts";
import { unkept } from "./project.fixture.ts";
import type { BuildOptions, QueryPlan } from "./types.ts";

const FLAG = "router-hero";
const BRAND = "rule-brand";
const PRICE = "rule-price";
const START = Date.parse("2026-11-10T00:00:00Z");
const HOUR = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();

const BASE: Omit<ExperimentScope, "arms"> = {
	flag: FLAG,
	experiment_id: 40,
	from: new Date(START),
	to: new Date(START + 5 * 24 * HOUR),
	multiple_variants: "exclude",
	now: new Date(START + 10 * 24 * HOUR),
};

/** Routed against the holdout, every route pooled. */
const POOLED: ExperimentScope = {
	...BASE,
	arms: [
		{ key: "control", value: null },
		{ key: "routed", value: null },
	],
	merged: { routed: ["brand_hero", "price_hero"] },
};

/** One route's own: its rule's exposures alone. */
const BRAND_ONLY: ExperimentScope = {
	...BASE,
	arms: [
		{ key: "control", value: null },
		{ key: "brand_hero", value: null },
	],
	rule_ids: [BRAND],
};

/** A router's flag call: its route's rule, its variant, and the reason. */
const call = (
	person: string,
	variant: string,
	rule: string,
	at: number,
	reason = "router",
	more: Record<string, unknown> = {},
): Made => ({
	person,
	distinct_id: person,
	event: "$feature_flag_called",
	at: iso(at),
	properties: {
		$feature_flag: FLAG,
		$feature_flag_response: true,
		$feature_flag_variant: variant,
		$feature_flag_reason_code: reason,
		$feature_flag_rule_id: rule,
		$feature_flag_experiment_id: 40,
		...more,
	},
});
const buy = (person: string, at: number): Made => ({
	person,
	distinct_id: person,
	event: "purchase",
	at: iso(at),
	properties: { amount: 10 },
});

/**
 * h1, h2 held out of the brand route, h3 of the price route; b1–b3 routed
 * by brand, p1–p2 by price. x1 a slot experiment's control where the router
 * decides (`routed`), x2 tagged off its pages, x3 the global holdout's: none
 * of them exposed. Buyers: h1, b1, b2, p1.
 */
const EVENTS: Made[] = [
	call("h1", "control", BRAND, START + HOUR),
	buy("h1", START + 2 * HOUR),
	call("h2", "control", BRAND, START + HOUR),
	call("h3", "control", PRICE, START + HOUR),
	call("b1", "brand_hero", BRAND, START + HOUR),
	buy("b1", START + 2 * HOUR),
	call("b2", "brand_hero", BRAND, START + 2 * HOUR),
	buy("b2", START + 3 * HOUR),
	call("b3", "brand_hero", BRAND, START + 3 * HOUR),
	call("p1", "price_hero", PRICE, START + HOUR),
	buy("p1", START + 2 * HOUR),
	call("p2", "price_hero", PRICE, START + HOUR),
	call("x1", "control", "rule-slot", START + HOUR, "routed"),
	call("x2", "control", "", START + HOUR, "url_expanded"),
	call("x3", "control", BRAND, START + HOUR, "global_holdout"),
];

const CONVERTED: ExperimentMetric = {
	kind: "funnel",
	steps: [{ event: "purchase" }],
	order: "ordered",
	window_s: 86_400,
};

function plans(given: BuildOptions): Array<[string, QueryPlan]> {
	return [
		["pooled", experimentQuery(POOLED, CONVERTED, given)],
		["one route", experimentQuery(BRAND_ONLY, CONVERTED, given)],
		["pooled exposures", experimentExposuresQuery(POOLED, "UTC", given)],
	];
}

describe("a router's SQL, as Basin SQL takes it", () => {
	for (const [name, plan] of plans({ project: "test", dialect: "r2sql" })) {
		it(name, () => {
			expect(checkDialect(plan.sql)).toEqual([]);
			expect(unkept(plan)).toEqual([]);
		});
	}
	it("reads a route's rule and pools its variants", () => {
		const [, pooled] = plans({ project: "test", dialect: "r2sql" })[0] as [string, QueryPlan];
		expect(pooled.sql).toContain("'routed'");
		const [, route] = plans({ project: "test", dialect: "r2sql" })[1] as [string, QueryPlan];
		expect(route.sql).toContain("$feature_flag_rule_id");
	});
});

for (const [label, events] of [
	["", EVENTS],
	[", every event past the cap", inflated(EVENTS, "stored")],
] as const) {
	describe.skipIf(!hasDuckDb() || !hasUv())(`a router's results${label}, in both engines`, () => {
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
		const counts = (scope: ExperimentScope, rows: Array<Record<string, unknown>>) =>
			Object.fromEntries(
				readExperimentRows(scope, CONVERTED, rows).map((row) => [
					row.sums.key,
					[row.sums.number_of_samples, row.sums.step_counts?.[0] ?? 0],
				]),
			);

		it("pools every route's routed variants against the holdout, counting no one else", async () => {
			// Held: h1–h3, one bought; routed: b1–b3 and p1–p2, three bought.
			expect(counts(POOLED, await run("pooled"))).toEqual({
				control: [3, 1],
				routed: [5, 3],
			});
		});

		it("reads one route by the rule that decided each exposure", async () => {
			// The brand route's alone: h1, h2 held, b1–b3 routed.
			expect(counts(BRAND_ONLY, await run("one route"))).toEqual({
				control: [2, 1],
				brand_hero: [3, 2],
			});
		});

		it("counts the pooled exposures by arm", async () => {
			const rows = await run("pooled exposures");
			const counted: Record<string, number> = {};
			for (const row of rows) {
				counted[String(row.variant)] =
					(counted[String(row.variant)] ?? 0) + Number(row.exposed_count);
			}
			expect(counted).toEqual({ control: 3, routed: 5 });
		});
	});
}
