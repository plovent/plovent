// A cut variant's results, end to end (API.md §5.45): a variant its
// guardrails cut shows its people the control, so its results count their
// outcomes up to the cut, and from a person's restore on, the span between
// left out; no one is exposed to it while cut, and those exposed before keep
// it. The saved experiment's results ask so, a `/v0/query` question on its
// flag takes the saved cuts where it names none, and each answer says where
// the variant's window ended and resumed.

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

const FLAG = "pricing";
const CUT_AT = "2020-01-12T00:00:00.000Z";
const RESTORED_AT = "2020-01-13T00:00:00.000Z";

const call = (person: string, variant: string, at: string, more: Json = {}): Made => ({
	person,
	event: "$feature_flag_called",
	at,
	properties: { $feature_flag: FLAG, $feature_flag_response: variant, ...more },
});
const buy = (person: string, at: string): Made => ({ person, event: "purchase", at });

/**
 * c1 of the control, buying before and while `b` is cut; b1 of `b`, shown the
 * control while it is cut (`arm_cut`), buying three times then and once on
 * each side; b2 shown `b` while cut by an edge still serving it, no exposure,
 * then exposed after the restore; x1 of `c`.
 */
const EVENTS: Made[] = [
	call("c1", "control", "2020-01-10T10:00:00Z"),
	buy("c1", "2020-01-10T11:00:00Z"),
	buy("c1", "2020-01-12T10:00:00Z"),
	call("b1", "b", "2020-01-10T10:00:00Z"),
	buy("b1", "2020-01-11T10:00:00Z"),
	call("b1", "control", "2020-01-12T09:00:00Z", {
		$feature_flag_reason: "Rule 1 shows its control in place of a cut variant",
		$feature_flag_reason_code: "arm_cut",
	}),
	buy("b1", "2020-01-12T10:00:00Z"),
	buy("b1", "2020-01-12T11:00:00Z"),
	buy("b1", "2020-01-12T12:00:00Z"),
	buy("b1", "2020-01-13T10:00:00Z"),
	call("b2", "b", "2020-01-12T06:00:00Z"),
	buy("b2", "2020-01-12T08:00:00Z"),
	call("b2", "b", "2020-01-13T09:00:00Z"),
	buy("b2", "2020-01-13T10:00:00Z"),
	call("x1", "c", "2020-01-10T10:00:00Z"),
	buy("x1", "2020-01-12T10:00:00Z"),
];

/** Each variant's exposed and purchases, as an `experiment` answer has them. */
function sumsOf(answer: Json): Record<string, [number, number]> {
	const results = answer.results as {
		baseline: Json;
		variant_results: Json[];
	};
	return Object.fromEntries(
		[results.baseline, ...results.variant_results].map((one) => [
			String(one.key),
			[Number(one.number_of_samples), Number(one.sum)],
		]),
	);
}

describe.skipIf(!hasDuckDb())("a cut variant's results, through the API", () => {
	it("counts a cut variant's outcomes to its cut and from its restore, and says so", async () => {
		const { engine, done } = madeEngine(EVENTS);
		cleanups.push(done);
		const p = project({
			now: "2020-01-10T00:00:00Z",
			options: {
				engine,
				cache: new MemoryQueryCache(),
				build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
			},
		});
		const made = await p.create({
			name: "Pricing page",
			feature_flag_key: FLAG,
			variants: [
				{ key: "control", rollout_percentage: 34 },
				{ key: "b", rollout_percentage: 33 },
				{ key: "c", rollout_percentage: 33 },
			],
			metrics: [{ type: "mean", source: { event: "purchase" }, name: "Purchases" }],
		});
		const launched = await p.action(made.id, "launch");
		expect(launched.status, JSON.stringify(launched.body)).toBe(200);
		const fingerprint = (await p.get(made.id)).metrics[0]?.fingerprint;

		// Its guardrails cut b on the 12th.
		p.clock.now = Date.parse(CUT_AT);
		const cut = await p.flags.experiments({
			op: "lifecycle",
			id: made.id,
			change: { action: "cut_variants", variant_keys: ["b"], reason: "Purchases fell." },
			now: p.clock.now,
		});
		expect(cut && "refused" in cut ? cut.refused : null).toBeNull();

		// Read while cut: b's window ended at the cut, b1's purchases since not counted.
		p.clock.now = Date.parse("2020-01-12T23:00:00Z");
		const whileCut = await p.call("GET", `/v0/experiments/${made.id}/results`);
		expect(whileCut.status, JSON.stringify(whileCut.body)).toBe(200);
		const [during] = whileCut.body.results as Json[];
		const duringAnswer = (during as Json).answer as Json;
		expect(sumsOf(duringAnswer)).toEqual({ control: [1, 2], b: [1, 1], c: [1, 1] });
		expect((duringAnswer.results as Json).cut_variants).toEqual([
			{ key: "b", window_ended_at: CUT_AT, window_resumed_at: null },
		]);
		const verdict = whileCut.body.verdict as Json;
		expect((verdict.variants as Json[]).find((one) => one.key === "b")).toMatchObject({
			cut: { at: CUT_AT, reason: "Purchases fell." },
		});
		expect(verdict.recommendation).toContain("their outcomes counted up to the cut");

		// A person restores it on the 13th: counted again from then.
		p.clock.now = Date.parse(RESTORED_AT);
		const restored = await p.call("POST", `/v0/experiments/${made.id}/guardrails`, {
			restore: ["b"],
		});
		expect(restored.status, JSON.stringify(restored.body)).toBe(200);
		p.clock.now = Date.parse("2020-01-15T00:00:00Z");
		const after = await p.call("GET", `/v0/experiments/${made.id}/results`);
		const [read] = after.body.results as Json[];
		const answer = (read as Json).answer as Json;
		// b1's purchases before the cut and after the restore; b2 from its exposure after the restore.
		expect(sumsOf(answer)).toEqual({ control: [1, 2], b: [2, 3], c: [1, 1] });
		expect((answer.results as Json).cut_variants).toEqual([
			{ key: "b", window_ended_at: CUT_AT, window_resumed_at: RESTORED_AT },
		]);
		// Its exposures by stretch between the cut and the restore, each one in the stretch they first
		// came to the flag in: b2, shown b while cut by an edge still serving it, came then, and is
		// none of the split's check, though exposed to b after the restore.
		const exposed = await p.call("GET", `/v0/experiments/${made.id}/results?exposures=true`);
		expect(exposed.status, JSON.stringify(exposed.body)).toBe(200);
		const split = (((exposed.body.exposures as Json).answer as Json).results as Json).split_periods;
		expect(split).toEqual([
			{
				from: null,
				to: CUT_AT,
				variants: ["control", "b", "c"],
				exposures: { control: 1, b: 1, c: 1 },
				draws: { control: 1, b: 1, c: 1 },
				left_out: 0,
			},
			{
				from: CUT_AT,
				to: RESTORED_AT,
				variants: ["control", "c"],
				exposures: { control: 0, c: 0 },
				draws: { control: 0, c: 0 },
				left_out: 1,
			},
			{
				from: RESTORED_AT,
				to: null,
				variants: ["control", "b", "c"],
				exposures: { control: 0, b: 0, c: 0 },
				draws: { control: 0, b: 0, c: 0 },
				left_out: 0,
			},
		]);

		// Its points keep their question's fingerprint: a cut drops only the days from it on.
		expect((await p.get(made.id)).metrics[0]?.fingerprint).toBe(fingerprint);

		// A question on its flag takes the saved cuts where it names none; `[]` reads none.
		const question = {
			kind: "experiment",
			flag: FLAG,
			window: { from: "2020-01-10T00:00:00Z", to: "2020-01-15T00:00:00Z" },
			metric: { type: "mean", source: { event: "purchase" } },
		};
		const asked = await p.call("POST", "/v0/query", question);
		expect(asked.status, JSON.stringify(asked.body)).toBe(200);
		expect(sumsOf(asked.body)).toEqual({ control: [1, 2], b: [2, 3], c: [1, 1] });
		const uncut = await p.call("POST", "/v0/query", { ...question, cut_variants: [] });
		expect(uncut.status, JSON.stringify(uncut.body)).toBe(200);
		// b2 first exposed while cut, its purchase then counted, and b1's three.
		expect(sumsOf(uncut.body)).toEqual({ control: [1, 2], b: [2, 7], c: [1, 1] });
		expect((uncut.body.results as Json).cut_variants).toBeUndefined();
		const unknown = await p.call("POST", "/v0/query", {
			...question,
			cut_variants: [{ key: "d", at: CUT_AT }],
		});
		expect(unknown.status).toBe(400);
		expect(unknown.body.attr).toBe("cut_variants[0].key");
		const backwards = await p.call("POST", "/v0/query", {
			...question,
			cut_variants: [{ key: "b", at: RESTORED_AT, restored_at: CUT_AT }],
		});
		expect(backwards.status).toBe(400);
		expect(backwards.body.attr).toBe("cut_variants[0].restored_at");
	});

	it("compares a cut variant with the control over the windows both were live in", async () => {
		// 60 a variant, each buying as often each day on the 10th to the 13th, whatever its variant:
		// no effect. b cut on the 12th and restored on the 13th, its people shown the control then.
		const days = ["10", "11", "12", "13"];
		const events: Made[] = ["control", "b", "c"].flatMap((variant) =>
			Array.from({ length: 60 }, (_, i): Made[] => {
				const person = `${variant}-${i}`;
				return [
					call(person, variant, "2020-01-10T09:00:00Z"),
					...days.flatMap((day) =>
						Array.from({ length: (i % 3) + 1 }, (_, n) =>
							buy(person, `2020-01-${day}T1${n}:00:00Z`),
						),
					),
				];
			}).flat(),
		);
		const { engine, done } = madeEngine(events);
		cleanups.push(done);
		const p = project({
			now: "2020-01-10T00:00:00Z",
			options: {
				engine,
				cache: new MemoryQueryCache(),
				build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
			},
		});
		const made = await p.create({
			name: "Pricing page",
			feature_flag_key: FLAG,
			variants: [
				{ key: "control", rollout_percentage: 34 },
				{ key: "b", rollout_percentage: 33 },
				{ key: "c", rollout_percentage: 33 },
			],
			metrics: [{ type: "mean", source: { event: "purchase" }, name: "Purchases" }],
		});
		expect((await p.action(made.id, "launch")).status).toBe(200);
		p.clock.now = Date.parse(CUT_AT);
		const cut = await p.flags.experiments({
			op: "lifecycle",
			id: made.id,
			change: { action: "cut_variants", variant_keys: ["b"], reason: "Purchases fell." },
			now: p.clock.now,
		});
		expect(cut && "refused" in cut ? cut.refused : null).toBeNull();
		p.clock.now = Date.parse(RESTORED_AT);
		expect(
			(await p.call("POST", `/v0/experiments/${made.id}/guardrails`, { restore: ["b"] })).status,
		).toBe(200);
		p.clock.now = Date.parse("2020-01-14T00:00:00Z");
		const read = await p.call("GET", `/v0/experiments/${made.id}/results`);
		expect(read.status, JSON.stringify(read.body)).toBe(200);
		const answer = ((read.body.results as Json[])[0] as Json).answer as Json;
		const results = answer.results as { baseline: Json; variant_results: Json[] };
		const [b, c] = results.variant_results as [Json, Json];
		// Each buys 2 a day on average: the control 8 a person over four days, b 6 over the three
		// it was live; read over b's windows the control is 6 too, so b moved nothing.
		expect([results.baseline.number_of_samples, results.baseline.sum]).toEqual([60, 480]);
		expect([b.number_of_samples, b.sum]).toEqual([60, 360]);
		expect(b.matched_baseline).toMatchObject({ key: "control", number_of_samples: 60, sum: 360 });
		expect(Math.abs(b.delta as number)).toBeLessThan(0.01);
		// c was never cut: against the control whole, as before.
		expect(c.matched_baseline).toBeUndefined();
		expect(Math.abs(c.delta as number)).toBeLessThan(0.01);
		expect((answer.meta as Json).matched_windows).toEqual([
			{ variant: "b", sql: expect.any(String) },
		]);
	});

	it("checks the split of a run with a variant cut and restored by stretch, each one where they first came", async () => {
		// 34, 33 and 33 a stretch of each live variant, as the split gives: before b's cut, while it
		// is cut (b's people shown the control, 20 of them back after the restore, exposed to b
		// then), and after its restore; and the same with b short from the restore.
		const at = (day: string, i: number) =>
			new Date(Date.parse(`2020-01-${day}T01:00:00Z`) + i * 60_000).toISOString();
		const stretch = (day: string, counts: Record<string, number>, tag: string): Made[] =>
			Object.entries(counts).flatMap(([variant, n]) =>
				Array.from({ length: n }, (_, i) => call(`${tag}-${variant}-${i}`, variant, at(day, i))),
			);
		const shown = { $feature_flag_reason_code: "arm_cut" };
		const back: Made[] = Array.from({ length: 20 }, (_, i) => [
			call(`back-${i}`, "control", at("12", i), shown),
			call(`back-${i}`, "b", at("13", 200 + i)),
		]).flat();
		// m first came on the 10th outside the rollout, and was exposed after the restore: of the first.
		const missed = [
			call("m", "false", at("10", 50), { $feature_flag_reason_code: "rollout_miss" }),
			call("m", "control", at("13", 300)),
		];
		const run = (after: Record<string, number>): Made[] => [
			...missed,
			...stretch("10", { control: 34, b: 33, c: 33 }, "s0"),
			...stretch("12", { control: 34, c: 33 }, "s1"),
			...back,
			...stretch("13", after, "s2"),
		];
		const asked = async (events: Made[]) => {
			const { engine, done } = madeEngine(events);
			cleanups.push(done);
			const p = project({
				now: "2020-01-10T00:00:00Z",
				options: {
					engine,
					cache: new MemoryQueryCache(),
					build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
				},
			});
			const made = await p.create({
				name: "Pricing page",
				feature_flag_key: FLAG,
				variants: [
					{ key: "control", rollout_percentage: 34 },
					{ key: "b", rollout_percentage: 33 },
					{ key: "c", rollout_percentage: 33 },
				],
			});
			expect((await p.action(made.id, "launch")).status).toBe(200);
			p.clock.now = Date.parse("2020-01-15T00:00:00Z");
			const answer = await p.call("POST", "/v0/query", {
				kind: "experiment_exposures",
				flag: FLAG,
				window: { from: "2020-01-10T00:00:00Z", to: "2020-01-15T00:00:00Z" },
				cut_variants: [{ key: "b", at: CUT_AT, restored_at: RESTORED_AT }],
			});
			expect(answer.status, JSON.stringify(answer.body)).toBe(200);
			return answer.body.results as Json;
		};

		const sound = await asked(run({ control: 34, b: 33, c: 33 }));
		// The whole run: b 66 and its 20 back, short of its third for the day it was cut.
		expect(sound.total_exposures).toEqual({ control: 103, b: 86, c: 99 });
		expect((sound.split_periods as Json[]).map((one) => [one.exposures, one.left_out])).toEqual([
			[{ control: 35, b: 33, c: 33 }, 0],
			[{ control: 34, c: 33 }, 20],
			[{ control: 34, b: 33, c: 33 }, 0],
		]);
		const srm = sound.sample_ratio_mismatch as {
			expected: Record<string, number>;
			p_value: number;
		};
		// Each variant expected its share of each stretch it was live in.
		expect(srm.expected.b).toBeCloseTo(0.33 * 101 + 0.33 * 100, 10);
		expect(srm.p_value).toBeGreaterThan(0.9);
		expect(
			((sound.bots as Json).sample_ratio_mismatch_with_bots as { p_value: number }).p_value,
		).toBe(srm.p_value);

		const short = await asked(run({ control: 34, b: 3, c: 33 }));
		expect((short.sample_ratio_mismatch as { p_value: number }).p_value).toBeLessThan(0.01);
	});
});
