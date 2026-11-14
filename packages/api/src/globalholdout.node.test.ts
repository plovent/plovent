// The global holdout (API.md §5.55, the internal plan's C2), end to
// end: made, changed and rotated with full access and refused to an agent;
// read into `/flags`' definitions, its held people shown every experiment's
// control; an experiment's results leaving them out of every variant alike,
// whatever their client said; its lift read over DuckDB on the project's
// conversion metric, both views, with its power and the round's ledger; a
// size suggested from traffic; and a shipped flag held from graduating, and
// from being archived, until its round ends.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { evaluateFlags, holdoutCohort, MemoryFlagStore } from "@plovent/flags";
import { LOCAL_CATALOG, MemoryQueryCache, sampleRatioMismatch } from "@plovent/query";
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

const DAY = 86_400_000;
const FLAG = "checkout";
const START = "2020-01-10T00:00:00Z";

function setup(events: Made[] = []) {
	const { engine, done } = madeEngine(events);
	cleanups.push(done);
	const store = new MemoryFlagStore();
	const p = project({
		now: START,
		store,
		options: {
			engine,
			cache: new MemoryQueryCache(),
			build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
		},
	});
	const token = async (scopes: string[], agent = false) => {
		const made = await p.call("POST", "/v0/tokens", {
			label: agent ? "an agent" : "a person",
			scopes,
			...(agent ? {} : { full_access: true }),
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		return made.body.token as string;
	};
	const set = async (body: Json, by?: string) => {
		const answered = await p.call("POST", "/v0/global_holdout", body, by);
		expect(answered.status, JSON.stringify(answered.body)).toBe(200);
		return answered.body.global_holdout as Json;
	};
	const launched = async () => {
		const made = await p.create({
			name: "Checkout",
			feature_flag_key: FLAG,
			variants: [
				{ key: "control", rollout_percentage: 50 },
				{ key: "test", rollout_percentage: 50 },
			],
			metrics: [{ type: "mean", source: { event: "purchase" }, name: "Purchases" }],
		});
		expect((await p.action(made.id, "launch")).status).toBe(200);
		return made.id;
	};
	const metric = async () => {
		const made = await p.call("POST", "/v0/experiment_saved_metrics", {
			name: "Purchases",
			metric: { type: "mean", source: { event: "purchase" } },
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		return made.body.id as number;
	};
	return { ...p, store, token, set, launched, metric };
}

describe.skipIf(!hasDuckDb())("the global holdout, through the API", () => {
	it("is made, changed and rotated with full access alone, and read by anyone who reads experiments", async () => {
		const p = setup();
		const agent = await p.token(["experiment:read", "experiment:write"], true);
		expect((await p.call("GET", "/v0/global_holdout")).body).toEqual({
			global_holdout: null,
			can_change: true,
		});
		const refused = await p.call("POST", "/v0/global_holdout", {}, agent);
		expect(refused.status).toBe(403);
		expect(refused.body).toMatchObject({ code: "agent_no_limits" });
		const made = await p.set({});
		expect(made).toMatchObject({
			enabled: true,
			size: 5,
			measurement_size: 5,
			rotate_days: 90,
			round: { number: 1, started_at: "2020-01-10T00:00:00Z", ends_at: "2020-04-09T00:00:00Z" },
			metrics: { conversion: null, revenue: null },
		});
		const read = await p.call("GET", "/v0/global_holdout", undefined, agent);
		expect(read.body).toMatchObject({ can_change: false, global_holdout: { size: 5 } });
		// Its metrics move no one; one that is no shared metric is refused.
		const id = await p.metric();
		expect(await p.set({ metrics: { conversion: id } })).toMatchObject({
			round: { number: 1 },
			metrics: { conversion: { id, name: "Purchases", missing: false } },
		});
		const missing = await p.call("POST", "/v0/global_holdout", { metrics: { revenue: 999 } });
		expect(missing.status).toBe(400);
		expect((await p.call("POST", "/v0/global_holdout", { size: 25 })).status).toBe(400);
		// Rotated: the next round, the last kept.
		p.clock.now += DAY;
		const rotated = await p.set({ rotate: true });
		expect(rotated.round).toMatchObject({ number: 2, started_at: "2020-01-11T00:00:00Z" });
		expect((rotated.rounds as Json[]).map((one) => [one.number, one.ended_by])).toEqual([
			[1, "rotated"],
			[2, null],
		]);
		const off = await p.set({ enabled: false });
		expect(off.round).toBeNull();
		expect((await p.call("POST", "/v0/global_holdout", { rotate: true })).status).toBe(400);
	});

	it("shows held people every experiment's control in /flags' definitions, and names what it holds", async () => {
		const p = setup();
		const id = await p.launched();
		await p.set({ size: 10 });
		// The memory store lists by the wall clock, so whichever round runs by it.
		const listed = await p.store.list();
		const seed = String(((await p.store.projectSettings()).global_holdout as Json).seed);
		const salt = String(listed.globalHoldout?.salt);
		expect(listed.globalHoldout).toMatchObject({ size: 10 });
		expect(salt).toBe(`${seed}:${listed.globalHoldout?.round}`);
		const flag = listed.flags.find((one) => one.key === FLAG);
		if (!flag) throw new Error("its flag");
		let held = 0;
		for (let i = 0; i < 300; i++) {
			const distinctId = `visitor-${i}`;
			const { flags } = await evaluateFlags(
				[flag],
				{ distinctId, personProperties: {}, complete: true },
				{
					timezone: "UTC",
					now: p.clock.now,
					explicitExactMatching: true,
					...(listed.globalHoldout ? { globalHoldout: listed.globalHoldout } : {}),
				},
			);
			const outcome = flags.get(FLAG)?.outcome;
			const cohort = holdoutCohort({ salt, size: 10 }, distinctId);
			if (cohort === "holdout") {
				held++;
				expect(outcome).toMatchObject({ reason: "global_holdout", value: "control" });
			} else expect(outcome?.reason).toBe("experiment_split");
		}
		expect(held).toBeGreaterThan(10);
		const read = (await p.call("GET", "/v0/global_holdout")).body.global_holdout as Json;
		expect(read.holds).toEqual([
			{ id, name: "Checkout", flag: FLAG, status: "running", shipped_at: null, control: "control" },
		]);
	});

	it("leaves held people out of an experiment's results in every variant, whatever their client said", async () => {
		const salt = "results-seed:1";
		const people = Array.from({ length: 600 }, (_, i) => `p${i}`);
		const cohortOf = (person: string) => holdoutCohort({ salt, size: 10 }, `d-${person}`);
		const events: Made[] = people.flatMap((person, i) => {
			const held = cohortOf(person) === "holdout";
			const variant = held ? "control" : i % 2 === 0 ? "control" : "test";
			return [
				{
					person,
					event: "$feature_flag_called",
					at: "2020-01-10T10:00:00Z",
					properties: {
						$feature_flag: FLAG,
						$feature_flag_response: variant,
						// Half of the held call from a client that says why; the rest say nothing.
						...(held && i % 2 === 0 ? { $feature_flag_reason_code: "global_holdout" } : {}),
					},
				},
				{ person, event: "purchase", at: "2020-01-11T10:00:00Z" },
			];
		});
		const p = setup(events);
		const id = await p.launched();
		// The round over the run, as the project keeps it.
		await p.store.changeProjectSettings(
			{
				global_holdout: {
					enabled: true,
					size: 10,
					rotate_days: 90,
					seed: "results-seed",
					round: 1,
					started_at: Date.parse("2020-01-01T00:00:00Z"),
					metrics: {},
					rounds: [],
				},
			},
			p.clock.now,
		);
		p.clock.now = Date.parse("2020-01-15T00:00:00Z");
		const results = await p.call("GET", `/v0/experiments/${id}/results?exposures=true`);
		expect(results.status, JSON.stringify(results.body)).toBe(200);
		const answer = ((results.body.results as Json[])[0] as Json).answer as Json;
		const sums = answer.results as { baseline: Json; variant_results: Json[] };
		const counted = Object.fromEntries(
			[sums.baseline, ...sums.variant_results].map((one) => [one.key, one.number_of_samples]),
		);
		const want = { control: 0, test: 0 };
		for (const [i, person] of people.entries()) {
			if (cohortOf(person) !== "holdout") want[i % 2 === 0 ? "control" : "test"]++;
		}
		expect(counted).toEqual(want);
		expect(sampleRatioMismatch(want, { control: 50, test: 50 })?.p_value).toBeGreaterThan(0.001);
		// Asked with no round, those who said nothing read as the control, as they would without it.
		const unheld = await p.call("POST", "/v0/query", {
			kind: "experiment",
			flag: FLAG,
			window: { from: START, to: "2020-01-15T00:00:00Z" },
			metric: { type: "mean", source: { event: "purchase" } },
			held_out: [],
		});
		expect(unheld.status, JSON.stringify(unheld.body)).toBe(200);
		const untold = people.filter(
			(person, i) => cohortOf(person) === "holdout" && i % 2 !== 0,
		).length;
		expect((unheld.body.results as { baseline: Json }).baseline.number_of_samples).toBe(
			want.control + untold,
		);
	});

	it("reads its lift on the conversion metric, both views, with its power, its ledger and what it leaves out", async () => {
		const seed = "lift-seed";
		const salt = `${seed}:1`;
		const people = Array.from({ length: 3_000 }, (_, i) => `p${i}`);
		const cohortOf = (person: string) => holdoutCohort({ salt, size: 20 }, `d-${person}`);
		// Measured people buy on two days in three, held people on one in three.
		const events: Made[] = people.flatMap((person, i) => {
			const measured = cohortOf(person) === "measurement";
			const buys = measured ? i % 3 !== 0 : i % 3 === 0;
			return [
				{ person, event: "$pageview", at: "2020-01-20T10:00:00Z" },
				...(buys ? [{ person, event: "purchase", at: "2020-01-21T10:00:00Z" }] : []),
			];
		});
		const p = setup(events);
		const id = await p.launched();
		const metric = await p.metric();
		await p.store.changeProjectSettings(
			{
				global_holdout: {
					enabled: true,
					size: 20,
					rotate_days: 90,
					seed,
					round: 1,
					started_at: Date.parse(START),
					metrics: { conversion: metric },
					rounds: [],
				},
			},
			p.clock.now,
		);
		p.clock.now = Date.parse("2020-01-20T00:00:00Z");
		const shipped = await p.action(id, "ship_variant", { variant_key: "test" });
		expect(shipped.status, JSON.stringify(shipped.body)).toBe(200);
		p.clock.now = Date.parse("2020-03-01T00:00:00Z");
		const lift = await p.call("GET", "/v0/global_holdout/lift");
		expect(lift.status, JSON.stringify(lift.body)).toBe(200);
		const conversion = (lift.body.metrics as Json).conversion as Json;
		const views = conversion.views as Record<string, Json>;
		const held = people.filter((person) => cohortOf(person) === "holdout");
		const measured = people.filter((person) => cohortOf(person) === "measurement");
		const since = views.since_start as Json;
		expect(since).toMatchObject({
			from: "2020-01-10T00:00:00Z",
			to: "2020-03-01T00:00:00Z",
			cuped: true,
			holdout: { people: held.length },
			measurement: { people: measured.length },
		});
		const lifted = since.lift as {
			delta: number;
			interval: [number, number];
			significant: boolean;
		};
		expect(lifted.delta).toBeGreaterThan(0.5);
		expect(lifted.interval[0]).toBeGreaterThan(0);
		expect(since.power).toMatchObject({ status: "measurable" });
		expect((since.power as Json).statement).toMatch(/^Can detect ±/u);
		// The last 28 days: from February 2nd, after everyone's events, so no one.
		expect(views["28d"]).toMatchObject({
			from: "2020-02-02T00:00:00Z",
			holdout: { people: 0 },
			power: { status: "not_measurable" },
		});
		expect((lift.body.metrics as Json).revenue).toMatchObject({ status: "not_measurable" });
		expect((lift.body.ledger as Json[]).map((one) => [one.activity, one.name])).toEqual([
			["launched", "Checkout"],
			["shipped", "Checkout"],
		]);
		expect(lift.body.left_out).toMatch(/^Cookieless visitors and bots are in neither cohort/u);

		// A size suggested from the last 28 days' traffic and the metric's spread.
		p.clock.now = Date.parse("2020-02-05T00:00:00Z");
		const suggested = await p.call("GET", `/v0/global_holdout/suggest?target=0.2`);
		expect(suggested.status, JSON.stringify(suggested.body)).toBe(200);
		expect(suggested.body).toMatchObject({ people_28d: 3_000, metric: { id: metric } });
		expect((suggested.body.suggestion as Json).statement).toMatch(
			/held out|No size|Not measurable/u,
		);
	});

	it("holds a flag shipped in its round from graduating and from being archived until the round ends", async () => {
		const p = setup();
		await p.set({});
		const id = await p.launched();
		p.clock.now += DAY;
		const shipped = await p.action(id, "ship_variant", {
			variant_key: "test",
			release_to_everyone: true,
		});
		expect(shipped.status, JSON.stringify(shipped.body)).toBe(200);
		p.clock.now += 8 * DAY;
		const plan = await p.call("GET", `/v0/flags/${FLAG}/graduation`);
		expect(plan.status, JSON.stringify(plan.body)).toBe(200);
		expect(plan.body.holdout).toEqual({
			status: "held",
			round: 1,
			until: "2020-04-09T00:00:00Z",
			size: 5,
			control: "control",
			experiment_id: id,
		});
		const check = (plan.body.checks as Json[]).find((one) => one.id === "holdout") as Json;
		expect(check).toMatchObject({ status: "fail" });
		expect(String(check.detail)).toMatch(/^Round 1 of the global holdout holds it/u);
		expect((await p.call("POST", `/v0/flags/${FLAG}/graduation`, { action: "mark" })).status).toBe(
			409,
		);
		// A person marks it past the plan; archiving still waits on the round.
		const marked = await p.call("POST", `/v0/flags/${FLAG}/graduation`, {
			action: "mark",
			override: true,
		});
		expect(marked.status, JSON.stringify(marked.body)).toBe(200);
		const archive = await p.call("POST", `/v0/flags/${FLAG}/graduation`, { action: "archive" });
		expect(archive.status).toBe(409);
		expect(archive.body).toMatchObject({
			code: "graduation_held",
			extra: { holdout: { status: "held" } },
		});
		// Rotated, its held people are released: nothing of it is held.
		await p.set({ rotate: true });
		const after = await p.call("GET", `/v0/flags/${FLAG}/graduation`);
		expect(after.body.holdout).toEqual({ status: "released" });
	});
});
