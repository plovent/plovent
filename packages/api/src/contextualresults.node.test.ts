// A bandit's contextual policy, end to end (API.md §5.59's contextual): a
// saved experiment's results read its variants on those the plain bandit
// split, never the policy's own holdout, uniform slice or picks, whose
// assignment followed their context; `/v0/query`'s `contextual` answers
// the policy's cells over DuckDB, a funnel of one step alone; and the
// experiment shows the policy's state, said plainly.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { idPrefixOf, LOCAL_CATALOG, MemoryQueryCache } from "@plovent/query";
import { type Made, madeEngine } from "@plovent/query/made";
import { useParser } from "@plovent/sql";
import { afterAll, describe, expect, it } from "vitest";
import { type Json, project } from "./savedexperiments.fixture.ts";

useParser(
	readFileSync(
		createRequire(import.meta.url).resolve(
			"@guanmingchiu/sqlparser-ts/wasm/sqlparser_rs_wasm_bg.wasm",
		),
	),
);

const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const done of cleanups) done();
});

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const FLAG = "hero";
const HOUR = 3_600_000;
const START = Date.parse("2020-01-06T00:00:00Z");

const idAt = (ms: number, n: number) =>
	`${idPrefixOf(ms)}-7000-8000-${n.toString(16).padStart(12, "0")}`;

/** Six visitors, each exposed once an hour after the start, logged as the policy logs them. */
function events(experiment: number): Made[] {
	const visitors: Array<[string, Record<string, unknown> | null, boolean]> = [
		["a", { allocation: "policy", context: "110000001", propensity: 0.6 }, true],
		["b", { allocation: "uniform", context: "110000001", propensity: 0.1 }, false],
		["control", { allocation: "holdout", context: "310000001" }, true],
		["control", { allocation: "plain", context: "310000001", propensity: 0.34 }, true],
		// Not scored nor logged: a strict-consent country's.
		["a", null, true],
		["b", { allocation: "policy", context: "310000001", propensity: 0.8 }, true],
	];
	return visitors.flatMap(([variant, logged, converted], i) => {
		const at = START + HOUR + i * 60_000;
		const person = `p${i}`;
		const distinct_id = idAt(at - 30_000, i);
		return [
			{
				person,
				distinct_id,
				event: "$feature_flag_called",
				at: new Date(at).toISOString(),
				properties: {
					$feature_flag: FLAG,
					$feature_flag_response: variant,
					$feature_flag_variant: variant,
					$feature_flag_experiment_id: experiment,
					...(logged
						? {
								$feature_flag_allocation: logged.allocation,
								$feature_flag_context: logged.context,
								$feature_flag_policy_version: logged.allocation === "plain" ? 0 : 1,
								...(logged.propensity === undefined
									? {}
									: { $feature_flag_propensity: logged.propensity }),
							}
						: {}),
				},
			},
			...(converted
				? [
						{
							person,
							distinct_id,
							event: "purchase",
							at: new Date(at + 10 * 60_000).toISOString(),
						},
					]
				: []),
		];
	});
}

describe.skipIf(!hasDuckDb())("a contextual policy, through the API", () => {
	it("reads its variants without the policy's own split, answers its cells, and shows its state", async () => {
		// The experiment the project makes first is 1: its calls name it.
		const { engine, done } = madeEngine(events(1));
		cleanups.push(done);
		const p = project({
			now: new Date(START).toISOString(),
			options: {
				engine,
				cache: new MemoryQueryCache(),
				build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
			},
		});
		const made = await p.create({
			name: "Hero",
			feature_flag_key: FLAG,
			variants: [
				{ key: "control", rollout_percentage: 34 },
				{ key: "a", rollout_percentage: 33 },
				{ key: "b", rollout_percentage: 33 },
			],
			metrics: [
				{
					type: "funnel",
					steps: [{ event: "purchase" }],
					conversion_window: { value: 1, unit: "hour" },
					name: "Purchases",
				},
			],
			stats: { method: "frequentist", difference: "absolute" },
			bandit: { contextual: { min_conversions: 100 } },
		});
		expect(made.id).toBe(1);
		expect((await p.action(made.id, "launch")).status).toBe(200);
		const shown = await p.get(made.id);
		expect((shown.bandit as Json).contextual).toMatchObject({
			holdout_share: 5,
			uniform_share: 10,
			lookback_days: 14,
			min_conversions: 100,
			features: 33,
			status: "learning",
			scoring: false,
			version: null,
		});
		expect(((shown.bandit as Json).contextual as Json).said).toMatch(
			/^Plain bandit until every arm has 100 conversions/u,
		);
		p.clock.now = START + 2 * 24 * HOUR;
		// Its saved results: the plain split's p3 (control) and the unlogged p4 (a) alone.
		const got = await p.call("GET", `/v0/experiments/${made.id}/results`);
		expect(got.status, JSON.stringify(got.body)).toBe(200);
		const results = (((got.body.results as Json[])[0] as Json).answer as Json).results as Json;
		expect((results.baseline as Json).number_of_samples).toBe(1);
		expect(
			(results.variant_results as Json[]).map((one) => [one.key, one.number_of_samples]),
		).toEqual([
			["a", 1],
			["b", 0],
		]);
		// Its cells, as its update asks them.
		const question = {
			kind: "experiment",
			flag: FLAG,
			experiment_id: made.id,
			variants: ["control", "a", "b"],
			window: { from: new Date(START).toISOString() },
			metric: {
				type: "funnel",
				steps: [{ event: "purchase" }],
				conversion_window: { value: 1, unit: "hour" },
			},
			contextual: { lookback_days: 14 },
		};
		const asked = await p.call("POST", "/v0/query", question);
		expect(asked.status, JSON.stringify(asked.body)).toBe(200);
		const contextual = (asked.body.results as Json).contextual as Json;
		expect(contextual).toMatchObject({ most: 20_000, truncated: false });
		const cells = Object.fromEntries(
			(contextual.cells as Json[]).map((cell) => [
				`${cell.allocation}/${cell.variant}`,
				[cell.n, cell.y, cell.sw],
			]),
		);
		expect(cells).toEqual({
			"policy/a": [1, 1, 1 / 0.6],
			"uniform/b": [1, 0, 10],
			"holdout/control": [1, 1, 0],
			"plain/control": [1, 1, 1 / 0.34],
			"policy/b": [1, 1, 1.25],
		});
		// One conversion of a funnel of one step: a mean, or two steps, is refused.
		const mean = await p.call("POST", "/v0/query", {
			...question,
			metric: { type: "mean", source: { event: "purchase" } },
		});
		expect(mean.status).toBe(400);
		const steps = await p.call("POST", "/v0/query", {
			...question,
			metric: { ...question.metric, steps: [{ event: "cart" }, { event: "purchase" }] },
		});
		expect(steps.status).toBe(400);
	});
});
