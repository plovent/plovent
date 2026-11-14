// Conversion windows, end to end (API.md §5.18): a metric's outcome read
// over each exposed one's window from their first exposure, after the
// experiment's end too, its exposures stopped there; how much of each arm
// has had its window said in the results; the verdict deciding nothing
// while under half of an arm has, and saying so, unless its results count
// only the matured (`only_matured`).

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { LOCAL_CATALOG, MemoryQueryCache } from "@plovent/query";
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

const FLAG = "checkout";
const ENDED_AT = "2020-01-12T00:00:00.000Z";

const call = (person: string, variant: string, at: string): Made => ({
	person,
	event: "$feature_flag_called",
	at,
	properties: { $feature_flag: FLAG, $feature_flag_response: variant },
});
const buy = (person: string, at: string): Made => ({ person, event: "purchase", at });

/**
 * 50 of each arm exposed on the 1st, 70 on the 10th: each of test's buying an
 * hour after, the late ones again on the 13th, after the end within their
 * week; one in five of the control's buying. And one of test's exposed after
 * the end, buying: none of its exposed.
 */
function events(): Made[] {
	const made: Made[] = [];
	for (const [cohort, size, day] of [
		["early", 50, "01"],
		["late", 70, "10"],
	] as const) {
		for (let i = 0; i < size; i++) {
			const control = `c-${cohort}-${i}`;
			const test = `t-${cohort}-${i}`;
			made.push(call(control, "control", `2020-01-${day}T10:00:00Z`));
			if (i % 5 === 0) made.push(buy(control, `2020-01-${day}T11:00:00Z`));
			made.push(call(test, "test", `2020-01-${day}T10:00:00Z`));
			made.push(buy(test, `2020-01-${day}T11:00:00Z`));
			if (cohort === "late") made.push(buy(test, "2020-01-13T10:00:00Z"));
		}
	}
	made.push(
		call("t-after", "test", "2020-01-14T10:00:00Z"),
		buy("t-after", "2020-01-14T11:00:00Z"),
	);
	return made;
}

interface Arm {
	key: string;
	exposed: number;
	matured: number;
	share: number | null;
}

describe.skipIf(!hasDuckDb())("conversion windows, through the API", () => {
	it("keeps maturing after the end, says how much has, and decides once half of each arm has", async () => {
		const { engine, done } = madeEngine(events());
		cleanups.push(done);
		const p = project({
			now: "2020-01-01T00:00:00Z",
			options: {
				engine,
				cache: new MemoryQueryCache(),
				build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
			},
		});
		const made = await p.create({
			name: "Checkout",
			feature_flag_key: FLAG,
			variants: [
				{ key: "control", rollout_percentage: 50 },
				{ key: "test", rollout_percentage: 50 },
			],
			metrics: [
				{
					type: "mean",
					source: { event: "purchase" },
					conversion_window: { value: 7, unit: "day" },
					name: "Purchases",
				},
			],
		});
		expect((await p.action(made.id, "launch")).status).toBe(200);
		p.clock.now = Date.parse(ENDED_AT);
		const ended = await p.action(made.id, "end");
		expect(ended.status, JSON.stringify(ended.body)).toBe(200);

		const read = async () => {
			const got = await p.call("GET", `/v0/experiments/${made.id}/results`);
			expect(got.status, JSON.stringify(got.body)).toBe(200);
			const [first] = got.body.results as Json[];
			const results = ((first as Json).answer as Json).results as Json;
			return { results, verdict: got.body.verdict as Json };
		};
		const arms = (results: Json) =>
			Object.fromEntries(
				((results.maturity as Json).arms as Arm[]).map((arm) => [
					arm.key,
					[arm.exposed, arm.matured],
				]),
			);

		// An hour after the end: the early 50 of each arm have had their week, the late 70 not.
		p.clock.now = Date.parse("2020-01-12T01:00:00Z");
		const early = await read();
		expect(early.results.maturity).toMatchObject({
			window: { anchor: "exposure", amount: 7, unit: "day" },
			only_matured: false,
			as_of: "2020-01-12T01:00:00.000Z",
			exposed: 240,
			matured: 100,
		});
		expect(arms(early.results)).toEqual({ control: [120, 50], test: [120, 50] });
		expect((early.results.baseline as Json).pending_samples).toBe(70);
		expect(early.verdict).toMatchObject({
			decision: "keep_running",
			final: false,
			reason: "maturing",
			variant: null,
			maturity: {
				least_share: 50 / 120,
				needed: 0.5,
				only_matured: false,
				complete_at: "2020-01-19T00:00:00.000Z",
			},
		});
		expect(early.verdict.recommendation).toMatch(
			/^Wait to decide on "Purchases": it has ended and exposes no one else, but only 41% of control's 120 exposed have had their 7-day window from their first exposure/,
		);

		// Of the matured alone: decided on them, and said so.
		const patched = await p.patch(made.id, { only_matured: true });
		expect(patched.status, JSON.stringify(patched.body)).toBe(200);
		const matured = await read();
		expect(arms(matured.results)).toEqual({ control: [120, 50], test: [120, 50] });
		expect(matured.results.baseline).toMatchObject({ number_of_samples: 50, pending_samples: 70 });
		expect(matured.verdict).toMatchObject({ decision: "ship", variant: "test" });
		expect(matured.verdict.recommendation).toContain(
			"It counts only the 100 of 240 exposed who have had their 7-day window from their first exposure (`only_matured`)",
		);
		expect((await p.patch(made.id, { only_matured: false })).status).toBe(200);

		// A week after the end: every window has passed, the late cohort's purchases after the end
		// counted, the exposure after it none; and a decision, which says how much has matured.
		p.clock.now = Date.parse("2020-01-20T00:00:00Z");
		const late = await read();
		expect(arms(late.results)).toEqual({ control: [120, 120], test: [120, 120] });
		const test = (late.results.variant_results as Json[])[0] as Json;
		expect([test.number_of_samples, test.sum, test.pending_samples]).toEqual([120, 190, 0]);
		expect(late.verdict).toMatchObject({
			decision: "ship",
			variant: "test",
			maturity: { least_share: 1 },
		});
		expect(late.verdict.recommendation).toContain(
			"100% of its 240 exposed have had their 7-day window from their first exposure",
		);
	});

	it("says nothing of maturity for a metric without a window, read to the end", async () => {
		const { engine, done } = madeEngine(events());
		cleanups.push(done);
		const p = project({
			now: "2020-01-12T01:00:00Z",
			options: { engine, build: { catalog: LOCAL_CATALOG, dialect: "duckdb" } },
		});
		const asked = await p.call("POST", "/v0/query", {
			kind: "experiment",
			flag: FLAG,
			variants: ["control", "test"],
			window: { from: "2020-01-01T00:00:00Z", to: ENDED_AT },
			metric: { type: "mean", source: { event: "purchase" } },
		});
		expect(asked.status, JSON.stringify(asked.body)).toBe(200);
		const results = asked.body.results as Json;
		expect(results.maturity).toBeUndefined();
		expect(results.baseline).not.toHaveProperty("pending_samples");
		// The late cohort's purchases after the end are none of it.
		expect(((results.variant_results as Json[])[0] as Json).sum).toBe(120);
	});
});
