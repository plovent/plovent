/**
 * A bandit's rules (API.md §5.59; `bandit.ts`): its settings, its opening
 * split, how an update floors, caps and decides, which version an id is
 * split by, and that `/flags`' evaluation keeps each visitor's variant
 * across versions while new visitors take the newest.
 */

import { idPrefixOf } from "@plovent/query";
import { describe, expect, it } from "vitest";
import {
	BANDIT,
	type BanditDoc,
	type BanditInput,
	banditDocOf,
	cadenceOf,
	capped,
	chanceOfBest,
	decideUpdate,
	defaultControlShare,
	inHundredths,
	nextUpdateAt,
	openingWeights,
	posteriorOf,
	seeded,
	versionIndexFor,
	versionOf,
} from "./bandit.ts";
import { evaluateFlags } from "./evaluate.ts";
import { fingerprintOf } from "./experimentquestions.ts";
import { judgeSplit } from "./guardrails.ts";
import type { BanditScheduleOf } from "./bandit.ts";
import type { FlagDefinition } from "./types.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const START = Date.parse("2026-11-01T00:00:00Z");
const KEYS = ["control", "a", "b", "c"];

/** A UUIDv7 made at `ms`, its random part from `n`. */
const idAt = (ms: number, n: number) =>
	`${idPrefixOf(ms)}-7${(n % 4096).toString(16).padStart(3, "0")}-8${(n % 4096).toString(16).padStart(3, "0")}-${n.toString(16).padStart(12, "0")}`;

const doc = (over: Partial<BanditDoc> = {}): BanditDoc => ({
	control_share: 25,
	attribution_hours: 1,
	cadence: "auto",
	paused: false,
	priors: [],
	versions: [{ version: 1, from: null, at: START, weights: [25, 25, 25, 25], reason: "opening" }],
	next_at: START + HOUR,
	last: null,
	...over,
});

const input = (over: Partial<BanditInput> = {}): BanditInput => ({
	keys: KEYS,
	control: "control",
	doc: doc(),
	retired: [],
	arms: [
		{ key: "control", units: 4_000, mean: 0.1, variance: (0.1 * 0.9) / 4_000 },
		{ key: "a", units: 4_000, mean: 0.1, variance: (0.1 * 0.9) / 4_000 },
		{ key: "b", units: 4_000, mean: 0.14, variance: (0.14 * 0.86) / 4_000 },
		{ key: "c", units: 4_000, mean: 0.09, variance: (0.09 * 0.91) / 4_000 },
	],
	binary: true,
	lower: false,
	launched_at: START,
	now: START + 2 * DAY,
	seed: "7:1:0",
	...over,
});

describe("a bandit's settings", () => {
	it("defaults its control to the even share, within 5% and 50%", () => {
		expect(defaultControlShare(4)).toBe(25);
		expect(defaultControlShare(3)).toBe(33.33);
		expect(defaultControlShare(20)).toBe(5);
		expect(defaultControlShare(2)).toBe(50);
	});

	it("takes `{}` for the defaults, and refuses what a bandit cannot be", () => {
		const made = banditDocOf({}, KEYS, "control");
		expect(made).toEqual({
			doc: {
				control_share: 25,
				attribution_hours: 1,
				cadence: "auto",
				paused: false,
				priors: [],
				versions: [],
				next_at: null,
				last: null,
			},
		});
		const refused = (sent: unknown, keys = KEYS) => {
			const out = banditDocOf(sent, keys, "control");
			return "attr" in out ? out.attr : null;
		};
		expect(refused({}, ["control", "a"])).toBe("bandit");
		expect(refused({ control_share: 4 })).toBe("bandit.control_share");
		expect(refused({ control_share: 51 })).toBe("bandit.control_share");
		expect(refused({ control_share: 25.001 })).toBe("bandit.control_share");
		expect(refused({ attribution_hours: 0 })).toBe("bandit.attribution_hours");
		expect(refused({ attribution_hours: 1.5 })).toBe("bandit.attribution_hours");
		expect(refused({ cadence: "weekly" })).toBe("bandit.cadence");
		expect(refused({ priors: [{ key: "control", lift: 0.05, n: 3 }] })).toBe(
			"bandit.priors[0].key",
		);
		expect(refused({ priors: [{ key: "a", lift: 0.05, n: 11 }] })).toBe("bandit.priors[0].n");
		expect(refused({ priors: [{ key: "a", lift: 0.6, n: 5 }] })).toBe("bandit.priors[0].lift");
		expect(refused({ floor: 1 })).toBe("bandit.floor");
		expect(refused({ priors: [{ key: "a", lift: -0.05, n: 7.5 }], paused: true })).toBeNull();
		// Twenty arms: 50% for the control leaves each test variant under its 2% floor.
		const many = ["control", ...Array.from({ length: 30 }, (_, i) => `v${i}`)];
		expect(refused({ control_share: 50 }, many)).toBe("bandit.control_share");
	});
});

describe("a bandit's split", () => {
	it("opens with the control at its share and the test variants even, to 100 in hundredths", () => {
		expect(openingWeights(KEYS, "control", 25)).toEqual([25, 25, 25, 25]);
		expect(openingWeights(["control", "a", "b"], "control", 10)).toEqual([10, 45, 45]);
		const three = openingWeights(["control", "a", "b", "c"], "control", 10);
		expect(three).toEqual([10, 30, 30, 30]);
		const odd = openingWeights(["a", "control", "b", "c", "d"], "control", 5);
		expect(odd.reduce((sum, one) => sum + Math.round(one * 100), 0)).toBe(10_000);
		expect(odd[1]).toBe(5);
		// A retired variant none, its share the live ones'.
		expect(openingWeights(KEYS, "control", 25, ["b"])).toEqual([25, 37.5, 0, 37.5]);
	});

	it("rounds shares to hundredths adding up exactly, the largest remainders up", () => {
		expect(inHundredths([100 / 3, 100 / 3, 100 / 3], 100)).toEqual([33.34, 33.33, 33.33]);
		expect(inHundredths([12.345, 12.345, 50.31], 75)).toEqual([12.35, 12.34, 50.31]);
	});

	it("floors each live test variant at 2% and never more than doubles one", () => {
		// Thompson would give everything to the first: it is capped at twice its share.
		const out = capped([75, 0, 0], [25, 25, 25], 75, BANDIT.floor);
		expect(out[0]).toBeCloseTo(50, 9);
		expect(out[1]).toBeCloseTo(12.5, 9);
		expect(out[2]).toBeCloseTo(12.5, 9);
		// Starved: at the floor, however little its chance.
		const starved = capped([74, 1, 0], [50, 12.5, 12.5], 75, BANDIT.floor);
		expect(starved[2]).toBeCloseTo(BANDIT.floor, 9);
		expect(starved[0]).toBeLessThanOrEqual(100);
		expect(starved.reduce((a, b) => a + b, 0)).toBeCloseTo(75, 9);
		// From the floor it can only double.
		const back = capped([0, 0, 75], [71, 2, 2], 75, BANDIT.floor);
		expect(back[2]).toBeCloseTo(4, 9);
		// A retirement's share passes the caps: no adaptation, so no cap holds it.
		const passed = capped([50, 25], [20, 5], 75, BANDIT.floor);
		expect((passed[0] ?? 0) + (passed[1] ?? 0)).toBeCloseTo(75, 9);
	});

	it("burns in until every live arm has its matured units and the run its day", () => {
		const young = decideUpdate(input({ now: START + 23 * HOUR }));
		expect(young.step.outcome).toBe("burn_in");
		expect(young.weights).toBeUndefined();
		expect(young.step.detail).toContain("under a day old");
		const short = decideUpdate(
			input({
				arms: [
					{ key: "control", units: 99, mean: 0.1, variance: 0.001 },
					{ key: "a", units: 4_000, mean: 0.1, variance: 0.0001 },
					{ key: "b", units: 4_000, mean: 0.2, variance: 0.0001 },
					{ key: "c", units: 4_000, mean: 0.1, variance: 0.0001 },
				],
			}),
		);
		expect(short.step.outcome).toBe("burn_in");
		expect(short.step.detail).toContain("control has fewer than 100 matured units");
		// A cut variant counts for nothing, and needs nothing.
		const cut = decideUpdate(
			input({
				retired: ["c"],
				arms: input().arms.map((one) => (one.key === "c" ? { ...one, units: 0 } : one)),
				doc: doc({ versions: [{ ...doc().versions[0], weights: [25, 37.5, 37.5, 0] } as never] }),
			}),
		);
		expect(cut.step.outcome).toBe("written");
	});

	it("retires a cut variant even while it burns in, its share split evenly", () => {
		const out = decideUpdate(input({ now: START + HOUR, retired: ["a"] }));
		expect(out.step.outcome).toBe("written");
		expect(out.reason).toBe("retired");
		expect(out.weights).toEqual([25, 0, 37.5, 37.5]);
	});

	it("splits the test variants by their chance of being the best, the control's share fixed", () => {
		const out = decideUpdate(input());
		expect(out.step.outcome).toBe("written");
		expect(out.reason).toBe("update");
		const [control, a, b, c] = out.weights as number[];
		expect(control).toBe(25);
		// b is far ahead: capped at twice its 25, the rest at the floor or near it.
		expect(b).toBe(50);
		expect(a).toBeGreaterThanOrEqual(BANDIT.floor);
		expect(c).toBeGreaterThanOrEqual(BANDIT.floor);
		expect(Math.round((a as number) * 100 + (b as number) * 100 + (c as number) * 100)).toBe(7_500);
		expect(out.p_best?.[2]).toBeGreaterThan(0.99);
		expect(out.p_best?.[0]).toBe(0);
		// The same update draws the same.
		expect(decideUpdate(input()).weights).toEqual(out.weights);
	});

	it("reads less as better where its goal is to lower the metric", () => {
		const out = decideUpdate(input({ lower: true }));
		const p = out.p_best as number[];
		expect(p[3]).toBeGreaterThan(p[2] as number);
	});

	it("writes no version where no weight would move a point, nor while paused", () => {
		const settled = doc({
			versions: [
				...doc().versions,
				{
					version: 2,
					from: START + DAY,
					at: START + DAY,
					weights: [25, 12.5, 50, 12.5],
					reason: "update",
				},
			],
		});
		const flat = decideUpdate(
			input({
				doc: settled,
				arms: KEYS.map((key) => ({ key, units: 400, mean: 0.1, variance: (0.1 * 0.9) / 400 })),
			}),
		);
		// Even chances want 25 each: a and c may double from 12.5, so they move.
		expect(flat.step.outcome).toBe("written");
		for (const weight of flat.weights as number[]) expect(Math.abs(weight - 25)).toBeLessThan(1);
		// Updated again and again on the same reading, it settles: then nothing is written.
		const versions = [...doc().versions];
		let same = decideUpdate(input());
		for (let i = 0; i < 6 && same.weights; i++) {
			versions.push({
				version: versions.length + 1,
				from: START + i,
				at: START + i,
				weights: same.weights,
				reason: "update",
			});
			same = decideUpdate(input({ doc: doc({ versions: [...versions] }) }));
		}
		expect(same.step.outcome).toBe("unchanged");
		// b at all but the floors' share, a and c at the floor.
		expect(versions.at(-1)?.weights).toEqual([25, 2, 71, 2]);
		expect(same.weights).toBeUndefined();
		const paused = decideUpdate(input({ doc: { ...doc(), paused: true } }));
		expect(paused.step.outcome).toBe("paused");
		expect(paused.weights).toBeUndefined();
	});

	it("stops at its last version once it has written as many as it keeps", () => {
		const full = doc({
			versions: Array.from({ length: BANDIT.max_versions }, (_, i) => ({
				version: i + 1,
				from: i === 0 ? null : START + i,
				at: START + i,
				weights: [25, 25, 25, 25],
				reason: "update" as const,
			})),
		});
		expect(decideUpdate(input({ doc: full })).step.outcome).toBe("full");
	});

	it("starts a version 15 minutes after it is written, past every copy's staleness", () => {
		const version = versionOf(doc(), { weights: [25, 10, 55, 10], reason: "update" }, START + DAY);
		expect(version).toEqual({
			version: 2,
			from: START + DAY + 15 * 60_000,
			at: START + DAY,
			weights: [25, 10, 55, 10],
			reason: "update",
		});
	});

	it("updates hourly from 2,400 exposed a day, else daily, unless set", () => {
		expect(cadenceOf("auto", 2_400)).toBe("hourly");
		expect(cadenceOf("auto", 2_399)).toBe("daily");
		expect(cadenceOf("daily", 10_000)).toBe("daily");
		expect(cadenceOf("hourly", 1)).toBe("hourly");
		const busy = { at: START + DAY, outcome: "unchanged" as const, detail: "", units: 5_000 };
		expect(nextUpdateAt(doc(), busy, START, START + DAY)).toBe(START + DAY + HOUR);
		const quiet = { ...busy, units: 500 };
		expect(nextUpdateAt(doc(), quiet, START, START + DAY)).toBe(START + 2 * DAY);
		// By the growth since the last update, not since the start.
		const since = doc({
			last: { at: START + DAY, outcome: "unchanged", detail: "", units: 4_900 },
		});
		expect(
			nextUpdateAt(
				since,
				{ ...busy, at: START + DAY + HOUR, units: 5_000 },
				START,
				START + DAY + HOUR,
			),
		).toBe(START + DAY + HOUR + HOUR);
		expect(nextUpdateAt(since, { ...busy, units: 4_950 }, START, START + DAY + HOUR)).toBe(
			START + 2 * DAY + HOUR,
		);
	});

	it("keeps its cadence through a read that failed, which counted no one", () => {
		const failed = { at: START + DAY + HOUR, outcome: "failed" as const, detail: "Timed out." };
		// Hourly before it: due an hour after the last, and again an hour on.
		const hourly = doc({
			last: { at: START + DAY, outcome: "unchanged", detail: "", units: 5_000 },
			next_at: START + DAY + HOUR,
		});
		expect(nextUpdateAt(hourly, failed, START, START + DAY + HOUR)).toBe(START + DAY + 2 * HOUR);
		// Daily before it, daily after.
		const daily = doc({
			last: { at: START + DAY, outcome: "unchanged", detail: "", units: 500 },
			next_at: START + 2 * DAY,
		});
		expect(nextUpdateAt(daily, { ...failed, at: START + 2 * DAY }, START, START + 2 * DAY)).toBe(
			START + 3 * DAY,
		);
		// Its first update failing: launch's hour.
		expect(nextUpdateAt(doc(), { ...failed, at: START + HOUR }, START, START + HOUR)).toBe(
			START + 2 * HOUR,
		);
		// A cadence set is kept as it is.
		expect(nextUpdateAt({ ...hourly, cadence: "daily" }, failed, START, START + DAY + HOUR)).toBe(
			START + 2 * DAY + HOUR,
		);
	});
});

describe("Thompson's posteriors", () => {
	it("takes a conversion's rate over as many observations as its variance is worth, and a prior's", () => {
		const plain = posteriorOf(
			{ key: "a", units: 1_000, mean: 0.1, variance: 0.09 / 1_000 },
			true,
			0.1,
		);
		expect(plain).toEqual({ kind: "beta", a: 101, b: 901 });
		// A stratified variance twice the binomial's is worth half the units.
		const wide = posteriorOf(
			{ key: "a", units: 1_000, mean: 0.1, variance: 0.18 / 1_000 },
			true,
			0.1,
		);
		expect(wide.kind === "beta" && wide.a + wide.b).toBeCloseTo(502, 6);
		// Triage's prior: 10 pseudo-observations at the control's rate times its lift, as `priorFromTriage`.
		const prior = posteriorOf({ key: "a", units: 0, mean: null, variance: null }, true, 0.1, {
			key: "a",
			lift: 0.5,
			n: 10,
		});
		expect(prior).toEqual({ kind: "beta", a: 1 + 10 * 0.15, b: 1 + 10 * 0.85 });
		const capped10 = posteriorOf({ key: "a", units: 0, mean: null, variance: null }, true, 0.1, {
			key: "a",
			lift: 0,
			n: 50,
		});
		expect(capped10.kind === "beta" && capped10.a + capped10.b).toBeCloseTo(12, 9);
		// A mean's Normal, shrunk toward its prior by its weight.
		const mean = posteriorOf({ key: "a", units: 90, mean: 10, variance: 4 / 90 }, false, 8, {
			key: "a",
			lift: 0.25,
			n: 10,
		});
		expect(mean).toEqual({
			kind: "normal",
			mean: (90 * 10 + 10 * 10) / 100,
			sd: Math.sqrt(4 / 100),
		});
	});

	it("draws each arm's chance of being the best, the same for the same seed", () => {
		const posteriors = [
			{ kind: "beta" as const, a: 101, b: 901 },
			{ kind: "beta" as const, a: 131, b: 871 },
		];
		const one = chanceOfBest(posteriors, seeded("x"));
		expect(one).toEqual(chanceOfBest(posteriors, seeded("x")));
		expect(one[1]).toBeGreaterThan(0.95);
		expect((one[0] as number) + (one[1] as number)).toBeCloseTo(1, 12);
		const even = chanceOfBest(
			[
				{ kind: "normal" as const, mean: 1, sd: 1 },
				{ kind: "normal" as const, mean: 1, sd: 1 },
			],
			seeded("y"),
		);
		expect(even[0]).toBeGreaterThan(0.47);
		expect(even[0]).toBeLessThan(0.53);
	});
});

// ---------------------------------------------------------------------------
// Stickiness: `/flags`' evaluation of the same ids across versions.

const RULE = "00000000-0000-4000-8000-0000000000b1";
const FLAG: FlagDefinition = {
	id: 1,
	key: "hero",
	active: true,
	filters: {
		version: 2,
		return_type: "string",
		default_value: null,
		rules: [
			{
				id: RULE,
				rule_type: "experiment",
				targeting: { properties: [] },
				experiment_id: 9,
				paused: false,
				rollout_percentage: 100,
				on_rollout_miss: "return_default",
				assignment_algorithm: "sha1_60_v1",
				seed: "hero-seed",
				// The newest version's, as the rule keeps them.
				variants: [
					{ key: "control", weight: 25, value: "control" },
					{ key: "a", weight: 2, value: "a" },
					{ key: "b", weight: 71, value: "b" },
					{ key: "c", weight: 2, value: "c" },
				],
			},
		],
	},
};

const SCHEDULE: BanditScheduleOf = {
	keys: KEYS,
	versions: [
		{ version: 1, from: null, weights: [25, 25, 25, 25] },
		{ version: 2, from: START + DAY, weights: [25, 12.5, 50, 12.5] },
		{ version: 3, from: START + 2 * DAY, weights: [25, 2, 71, 2] },
	],
};

async function outcomeOf(id: string, schedule?: BanditScheduleOf, extra: object = {}) {
	const { flags } = await evaluateFlags(
		[FLAG],
		{ distinctId: id, personProperties: {}, complete: true, ...extra },
		{
			timezone: "UTC",
			now: START + 3 * DAY,
			explicitExactMatching: true,
			...(schedule ? { bandits: { "9": schedule } } : {}),
			cookielessExperiments: { "9": { mode: "control", control: "control" } },
		},
	);
	return flags.get("hero")?.outcome;
}

describe("a visitor under a bandit", () => {
	it("is split by the version current when their id was made: an id that says no time by the opening", () => {
		expect(versionIndexFor(idAt(START - DAY, 1), SCHEDULE)).toBe(0);
		expect(versionIndexFor(idAt(START + DAY - 1, 1), SCHEDULE)).toBe(0);
		expect(versionIndexFor(idAt(START + DAY, 1), SCHEDULE)).toBe(1);
		expect(versionIndexFor(idAt(START + 5 * DAY, 1).toUpperCase(), SCHEDULE)).toBe(2);
		expect(versionIndexFor("user@example.com", SCHEDULE)).toBe(0);
		expect(versionIndexFor("cookieless_abcdef", SCHEDULE)).toBe(0);
		// A version 4 UUID says no time.
		expect(versionIndexFor("0198a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a2b", SCHEDULE)).toBe(0);
	});

	it("keeps the variant their version gave them whatever versions come after", async () => {
		const before = { ...SCHEDULE, versions: SCHEDULE.versions.slice(0, 1) };
		let kept = 0;
		for (let i = 0; i < 400; i++) {
			const id = idAt(START + HOUR, i);
			const first = await outcomeOf(id, before);
			const later = await outcomeOf(id, SCHEDULE);
			if (first?.reason !== "experiment_split" || later?.reason !== "experiment_split") {
				throw new Error("a split expected");
			}
			expect(later.variant_key).toBe(first.variant_key);
			expect(later.weights_version).toBe(1);
			kept++;
		}
		expect(kept).toBe(400);
	});

	it("splits ids made under each version by its weights, the rule's newest only for the newest", async () => {
		const counts = async (made: number, schedule?: BanditScheduleOf) => {
			const seen: Record<string, number> = {};
			for (let i = 0; i < 2_000; i++) {
				const outcome = await outcomeOf(idAt(made, i), schedule);
				if (outcome?.reason !== "experiment_split") throw new Error("a split expected");
				seen[outcome.variant_key] = (seen[outcome.variant_key] ?? 0) + 1;
			}
			return seen;
		};
		const opening = await counts(START + HOUR, SCHEDULE);
		for (const key of KEYS) expect(opening[key]).toBeGreaterThan(420);
		const newest = await counts(START + 2 * DAY + HOUR, SCHEDULE);
		expect(newest.b).toBeGreaterThan(1_330);
		expect(newest.a ?? 0).toBeLessThan(90);
		// Without the schedule, a copy from before: the rule's weights, the newest, for everyone.
		const unscheduled = await counts(START + HOUR);
		expect(unscheduled.b).toBeGreaterThan(1_330);
	});

	it("is a bot, held by the global holdout, or cookieless: the control, unsplit, whatever its version", async () => {
		const id = idAt(START + 2 * DAY + HOUR, 3);
		expect((await outcomeOf(id, SCHEDULE, { bot: true }))?.reason).toBe("bot_control");
		expect((await outcomeOf("cookieless_x", SCHEDULE, { cookieless: true }))?.reason).toBe(
			"cookieless_control",
		);
		const held = await evaluateFlags(
			[FLAG],
			{ distinctId: id, personProperties: {}, complete: true },
			{
				timezone: "UTC",
				now: START + 3 * DAY,
				explicitExactMatching: true,
				bandits: { "9": SCHEDULE },
				// Everyone held: a 50% holdout's buckets below 5,000, its measured the rest.
				globalHoldout: { round: 1, salt: "s", size: 50 },
			},
		);
		const outcome = held.flags.get("hero")?.outcome;
		// Held, the control; measured, split by its version as anyone.
		expect(["global_holdout", "experiment_split"]).toContain(outcome?.reason);
		let heldSeen = 0;
		for (let i = 0; i < 200; i++) {
			const one = await evaluateFlags(
				[FLAG],
				{ distinctId: idAt(START + 2 * DAY + HOUR, i), personProperties: {}, complete: true },
				{
					timezone: "UTC",
					now: START + 3 * DAY,
					explicitExactMatching: true,
					bandits: { "9": SCHEDULE },
					globalHoldout: { round: 1, salt: "s", size: 50 },
				},
			);
			const got = one.flags.get("hero")?.outcome;
			if (got?.reason === "global_holdout") {
				heldSeen++;
				expect(got.variant_key).toBe("control");
			}
		}
		expect(heldSeen).toBeGreaterThan(60);
	});

	it("keeps a cookieless visitor's variant when they say yes: carried, split by their visit's version", async () => {
		// Split by visit days, so a cookieless visitor is split as anyone; the newest version far
		// from the opening one, so a visit read against it would move.
		const evaluate = async (subject: object) =>
			(
				await evaluateFlags([FLAG], { personProperties: {}, complete: true, ...subject } as never, {
					timezone: "UTC",
					now: START + 3 * DAY,
					explicitExactMatching: true,
					bandits: { "9": SCHEDULE },
					cookielessExperiments: { "9": { mode: "visit_days", control: "control" } },
				})
			).flags.get("hero")?.outcome;
		let moved = 0;
		for (let i = 0; i < 600; i++) {
			const daily = `cookieless-day-${i}`;
			const during = await evaluate({ distinctId: daily, cookieless: true });
			// After the yes, a new id made now, its hash the visit's.
			const after = await evaluate({ distinctId: idAt(START + 3 * DAY, i), hashKey: daily });
			if (during?.reason !== "experiment_split" || after?.reason !== "experiment_split") {
				throw new Error("a split expected");
			}
			if (during.variant_key !== after.variant_key) moved++;
			// The version their visit was split by, which the exposure reports for the results.
			expect(after.weights_version).toBe(1);
		}
		expect(moved).toBe(0);
	});

	it("splits an id stamped ahead of the clock by the opening version, until its time comes", async () => {
		// A visitor whose clock runs two days fast: their id names a time no version has reached.
		const ahead = idAt(START + 5 * DAY, 7);
		const now = START + 3 * DAY;
		expect(versionIndexFor(ahead, SCHEDULE, now)).toBe(0);
		// Within the lead, the clock's own skew: its time's version, as any.
		expect(versionIndexFor(idAt(now + BANDIT.lead_ms, 7), SCHEDULE, now)).toBe(2);
		// Every update after leaves them where they were while their id is ahead.
		const later: BanditScheduleOf = {
			...SCHEDULE,
			versions: [
				...SCHEDULE.versions,
				{ version: 4, from: now + HOUR, weights: [25, 71, 2, 2] },
				{ version: 5, from: now + DAY, weights: [25, 2, 2, 71] },
			],
		};
		expect(versionIndexFor(ahead, later, now + HOUR)).toBe(0);
		expect(versionIndexFor(ahead, later, now + DAY)).toBe(0);
		const outcome = await outcomeOf(ahead, later);
		expect(outcome).toMatchObject({ reason: "experiment_split", weights_version: 1 });
	});

	it("shows a cut variant's share of an earlier version the control, as any cut", async () => {
		let cut = 0;
		for (let i = 0; i < 300; i++) {
			const { flags } = await evaluateFlags(
				[FLAG],
				{ distinctId: idAt(START + HOUR, i), personProperties: {}, complete: true },
				{
					timezone: "UTC",
					now: START + 3 * DAY,
					explicitExactMatching: true,
					bandits: { "9": SCHEDULE },
					cookielessExperiments: { "9": { mode: "control", control: "control", cut: ["a"] } },
				},
			);
			const outcome = flags.get("hero")?.outcome;
			if (outcome?.reason === "arm_cut") cut++;
			expect(outcome && "variant_key" in outcome ? outcome.variant_key : null).not.toBe("a");
		}
		expect(cut).toBeGreaterThan(40);
	});
});

describe("a bandit's split, as its guardrails check it", () => {
	it("holds each version's exposed to that version's own weights, not the split as launched", () => {
		const answer = {
			results: {
				split_periods: [
					{
						variants: ["control", "a", "b"],
						draws: { control: 400, a: 800, b: 800 },
						shares: { control: 20, a: 40, b: 40 },
					},
					{
						variants: ["control", "a", "b"],
						draws: { control: 400, a: 200, b: 1_400 },
						shares: { control: 20, a: 10, b: 70 },
					},
				],
			},
		};
		const launched = { control: 20, a: 40, b: 40 };
		expect(judgeSplit(answer, launched, 100).verdict).toBe("clear");
		// Read against the split as launched, the second version's would be a mismatch.
		const unshared = {
			results: {
				split_periods: answer.results.split_periods.map(({ shares: _shares, ...rest }) => rest),
			},
		};
		expect(judgeSplit(unshared, launched, 100).verdict).toBe("breach");
	});
});

describe("a bandit's question", () => {
	it("leaves its versions out of its fingerprint: each version splits its own day's people, no earlier day's sums", () => {
		const question = {
			kind: "experiment",
			flag: "hero",
			window: { from: "2026-11-01" },
			metric: {},
		};
		expect(fingerprintOf({ ...question, bandit_epochs: [{ from: null, weights: [50, 50] }] })).toBe(
			fingerprintOf(question),
		);
	});
});
