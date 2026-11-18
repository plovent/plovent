// A bandit's results, end to end (API.md §5.59): a saved bandit's versions
// read as its questions' strata — each exposed one in the version their
// distinct id was made under — its variants compared with the fixed
// control by version, where pooled they read a loser that is none; its
// exposures' split checked version by version against each one's weights;
// its verdict saying it is approximate and naming no winner before a week.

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
/** The second version, as its update wrote it, from when it applies to ids made. */
const V2 = START + 2 * 24 * HOUR;

const idAt = (ms: number, n: number) =>
	`${idPrefixOf(ms)}-7000-8000-${n.toString(16).padStart(12, "0")}`;

/**
 * The opening version split control, a and b 20/40/40 and the second
 * 20/10/70, while the base rate fell from 20% to 5%; a and b convert as the
 * control does in each. 50 control, 100 a and 100 b in the first; 50, 25
 * and 175 in the second.
 */
function events(): Made[] {
	const made: Made[] = [];
	let n = 0;
	const people = (variant: string, count: number, born: number, rate: number) => {
		for (let i = 0; i < count; i++) {
			const id = idAt(born + i * 1000, ++n);
			const person = `p${n}`;
			const at = new Date(born + i * 1000 + 60_000).toISOString();
			made.push({
				person,
				distinct_id: id,
				event: "$feature_flag_called",
				at,
				properties: { $feature_flag: FLAG, $feature_flag_response: variant },
			});
			if (i < count * rate) {
				made.push({
					person,
					distinct_id: id,
					event: "purchase",
					at: new Date(born + i * 1000 + 120_000).toISOString(),
				});
			}
		}
	};
	people("control", 50, START + HOUR, 0.2);
	people("a", 100, START + HOUR, 0.2);
	people("b", 100, START + HOUR, 0.2);
	people("control", 50, V2 + HOUR, 0.04);
	people("a", 25, V2 + HOUR, 0.04);
	people("b", 175, V2 + HOUR, 0.04);
	return made;
}

describe.skipIf(!hasDuckDb())("a bandit's results, through the API", () => {
	it("compares each variant with the fixed control by version, checks its split by version, and says so", async () => {
		const { engine, done } = madeEngine(events());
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
				{ key: "control", rollout_percentage: 20 },
				{ key: "a", rollout_percentage: 40 },
				{ key: "b", rollout_percentage: 40 },
			],
			metrics: [{ type: "funnel", steps: [{ event: "purchase" }], name: "Purchases" }],
			stats: { method: "frequentist", difference: "absolute" },
			bandit: { control_share: 20 },
		});
		expect((await p.action(made.id, "launch")).status).toBe(200);
		const launched = await p.get(made.id);
		expect(launched.bandit).toMatchObject({
			control_share: 20,
			version: 1,
			weights: { control: 20, a: 40, b: 40 },
			version_count: 1,
		});
		// The second version, as an update writes it (`banditrun.ts`), from two days in.
		const written = await p.flags.experiments({
			op: "lifecycle",
			id: made.id,
			change: {
				action: "bandit_version",
				weights: [20, 10, 70],
				reason: "update",
				step: { at: V2 - 15 * 60_000, outcome: "written", detail: "b ahead." },
				next_at: V2 + HOUR,
			},
			now: V2 - 15 * 60_000,
		});
		if (!written || !("read" in written)) throw new Error(JSON.stringify(written));
		expect(written.read.experiment.bandit?.versions[1]?.from).toBe(V2);
		p.clock.now = START + 4 * 24 * HOUR;
		const got = await p.call("GET", `/v0/experiments/${made.id}/results?exposures=true`);
		expect(got.status, JSON.stringify(got.body)).toBe(200);
		const [first] = got.body.results as Json[];
		const results = ((first as Json).answer as Json).results as Json;
		const bandit = results.bandit as Json;
		expect(bandit).toMatchObject({ estimate: "epoch_stratified", epochs: 2 });
		const arms = Object.fromEntries(
			(bandit.arms as Json[]).map((arm) => [arm.key, [arm.units, arm.pooled, arm.stratified]]),
		);
		// Pooled, b reads 13.5% against the control's 12%; by version both 12%.
		expect(arms.control?.slice(0, 2)).toEqual([100, 0.12]);
		expect(arms.b?.[0]).toBe(275);
		expect(arms.b?.[1]).toBeCloseTo(27 / 275, 12);
		expect(arms.b?.[2]).toBeCloseTo(0.12, 12);
		const b = (results.variant_results as Json[]).find((one) => one.key === "b") as Json;
		expect(b.number_of_samples).toBe(275);
		expect(b.delta as number).toBeCloseTo(0, 12);
		// Its split, version by version, each against its own weights: sound.
		const exposures = (((got.body.exposures as Json).answer as Json) ?? {}).results as Json;
		expect(exposures, JSON.stringify(got.body.exposures)).toBeDefined();
		const periods = exposures.split_periods as Json[];
		expect(periods.map((one) => [one.version, one.shares, one.exposures])).toEqual([
			[0, { control: 20, a: 40, b: 40 }, { control: 50, a: 100, b: 100 }],
			[1, { control: 20, a: 10, b: 70 }, { control: 50, a: 25, b: 175 }],
		]);
		expect((exposures.sample_ratio_mismatch as Json).p_value as number).toBeGreaterThan(0.5);
		// Its verdict: approximate, by the fixed control.
		expect((got.body.verdict as Json).bandit).toContain("bandit: effect sizes approximate");
		// The same question asked with its versions said, as `/v0/query` asks it.
		const asked = await p.call("POST", "/v0/query", {
			kind: "experiment",
			flag: FLAG,
			variants: ["control", "a", "b"],
			window: { from: new Date(START).toISOString() },
			metric: { type: "funnel", steps: [{ event: "purchase" }] },
			bandit_epochs: [
				{ from: null, weights: [20, 40, 40] },
				{ from: new Date(V2).toISOString(), weights: [20, 10, 70] },
			],
		});
		expect(asked.status, JSON.stringify(asked.body)).toBe(200);
		expect(((asked.body.results as Json).bandit as Json).epochs).toBe(2);
		// Of another service's flag, no saved experiment's treatment of cookieless visitors adds the
		// versions up: the answer adds them itself, each variant once with all its people.
		const external = await p.call("POST", "/v0/query", {
			kind: "experiment",
			flag: FLAG,
			external: true,
			variants: ["control", "a", "b"],
			window: { from: new Date(START).toISOString() },
			metric: { type: "funnel", steps: [{ event: "purchase" }] },
			bandit_epochs: [
				{ from: null, weights: [20, 40, 40] },
				{ from: new Date(V2).toISOString(), weights: [20, 10, 70] },
			],
		});
		expect(external.status, JSON.stringify(external.body)).toBe(200);
		const outer = external.body.results as Json;
		expect((outer.baseline as Json).number_of_samples).toBe(100);
		expect(
			(outer.variant_results as Json[]).map((one) => [one.key, one.number_of_samples]),
		).toEqual([
			["a", 125],
			["b", 275],
		]);
		const refused = await p.call("POST", "/v0/query", {
			kind: "experiment",
			flag: FLAG,
			variants: ["control", "a", "b"],
			window: { from: new Date(START).toISOString() },
			metric: { type: "funnel", steps: [{ event: "purchase" }] },
			bandit_epochs: [{ from: null, weights: [50, 50] }],
		});
		expect(refused.status).toBe(400);
	});
});
