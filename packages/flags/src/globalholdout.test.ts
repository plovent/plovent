/**
 * The global holdout (API.md §5.55, internal-plan C2): its cohorts drawn by
 * MD5 bucket, equal, deterministic and apart from every split; its rounds,
 * rotated by the clock and by a change; what evaluation shows held people,
 * first among an experiment rule's outcomes and nowhere else, the same in a
 * site's own feed as `/flags`; and what it holds of a ship's soak and of a
 * flag's graduation.
 */

import { createHash } from "node:crypto";
import { sampleRatioMismatch } from "@plovent/query";
import { describe, expect, it } from "vitest";
import type { ActivityEntry } from "./activity.ts";
import type { Definitions } from "./definitions.ts";
import { evaluateFlags } from "./evaluate.ts";
import type { StoredExperiment } from "./experiments.ts";
import {
	changedHoldout,
	currentRound,
	globalHoldoutFor,
	globalHoldoutSettingsOf,
	type GlobalHoldoutSettings,
	holdoutBucket,
	holdoutCohort,
	holdoutHoldOf,
	roundsOf,
} from "./globalholdout.ts";
import { graduationChecks, staleFlags } from "./graduation.ts";
import {
	GUARDRAIL_DEFAULTS,
	GuardrailDesk,
	MemoryGuardrailRows,
	planGuardrails,
	SOAK_UNWATCHED,
} from "./guardrails.ts";
import { answerLocally, localFeed, readLocalFeed } from "./local.ts";
import { md5Hex } from "./md5.ts";
import { answerFrom, type FlagsAsk } from "./serve.ts";
import type { StoredFlag } from "./store.ts";
import type {
	EvaluationContext,
	Experiment,
	FlagDefinition,
	GlobalHoldoutOf,
	Outcome,
} from "./types.ts";

const DAY = 86_400_000;
const T0 = Date.parse("2026-11-01T00:00:00Z");

describe("MD5, as the holdout's buckets are drawn", () => {
	it("is Node's MD5 for every length and any text", () => {
		const texts = [
			"",
			"a",
			"abc",
			"x".repeat(55),
			"y".repeat(56),
			"z".repeat(64),
			"é漢字😀".repeat(30),
		];
		for (let i = 0; i < 200; i++) texts.push(`seed:${i}.visitor-${i * 7919}`);
		for (const text of texts) {
			expect(md5Hex(text)).toBe(createHash("md5").update(text).digest("hex"));
		}
	});
});

describe("the holdout's cohorts", () => {
	const ids = Array.from({ length: 100_000 }, (_, i) => `visitor-${i}`);
	const round = { salt: "s:1", size: 5 };
	const drawn = ids.map((id) => holdoutCohort(round, id));
	const count = (cohort: string) => drawn.filter((one) => one === cohort).length;

	it("holds out the size and measures as many beside them, apart", () => {
		const held = count("holdout");
		const measured = count("measurement");
		// 5% of 100,000 is 5,000, give or take 3 standard deviations (about 205).
		expect(Math.abs(held - 5_000)).toBeLessThan(250);
		expect(Math.abs(measured - 5_000)).toBeLessThan(250);
		// The two are the buckets below the size and the as many after: disjoint by construction.
		for (const [i, id] of ids.slice(0, 2_000).entries()) {
			const bucket = holdoutBucket(round.salt, id);
			expect(drawn[i]).toBe(bucket < 500 ? "holdout" : bucket < 1_000 ? "measurement" : null);
		}
	});

	it("draws everyone the same way every time, by Node's MD5 of the salt and the distinct id", () => {
		for (const id of ids.slice(0, 500)) {
			const bucket =
				Number.parseInt(createHash("md5").update(`s:1.${id}`).digest("hex").slice(0, 8), 16) %
				10_000;
			expect(holdoutBucket("s:1", id)).toBe(bucket);
			expect(holdoutCohort(round, id)).toBe(holdoutCohort({ ...round }, id));
		}
		expect(holdoutCohort(round, "")).toBeNull();
	});

	it("draws a new round's salt independently of the last's", () => {
		const next = ids.map((id) => holdoutCohort({ salt: "s:2", size: 5 }, id));
		const both = drawn.filter((one, i) => one === "holdout" && next[i] === "holdout").length;
		// Independent draws overlap by 5% of 5%: 250 of 100,000, give or take about 47.
		expect(Math.abs(both - 250)).toBeLessThan(80);
	});
});

const RULE = "00000000-0000-4000-8000-0000000000aa";

const rule = (over: Partial<Experiment> = {}): Experiment => ({
	id: RULE,
	rule_type: "experiment",
	targeting: { properties: [] },
	experiment_id: 7,
	paused: false,
	rollout_percentage: 100,
	on_rollout_miss: "return_default",
	assignment_algorithm: "sha1_60_v1",
	seed: "checkout-seed",
	variants: [
		{ key: "control", weight: 50, value: "control" },
		{ key: "test", weight: 50, value: "test" },
	],
	...over,
});

const flagDef = (
	key: string,
	id: number,
	rules: FlagDefinition["filters"]["rules"],
): FlagDefinition => ({
	id,
	key,
	active: true,
	filters: { version: 2, return_type: "string", default_value: null, rules },
});

const HOLDOUT: GlobalHoldoutOf = {
	round: 3,
	salt: "seed:3",
	size: 5,
	controls: { "7": "control" },
};

const context = (
	holdout?: GlobalHoldoutOf,
	more: Partial<EvaluationContext> = {},
): EvaluationContext => ({
	timezone: "UTC",
	now: T0,
	explicitExactMatching: true,
	...(holdout ? { globalHoldout: holdout } : {}),
	...more,
});

async function outcomeOf(
	flags: FlagDefinition[],
	key: string,
	id: string,
	ctx: EvaluationContext,
	subject: Partial<Parameters<typeof evaluateFlags>[1]> = {},
): Promise<Outcome | undefined> {
	const { flags: answered } = await evaluateFlags(
		flags,
		{ distinctId: id, personProperties: {}, complete: true, ...subject },
		ctx,
	);
	return answered.get(key)?.outcome;
}

/** The first visitors the holdout's round draws into each cohort. */
function some(cohort: "holdout" | "measurement" | null, n: number, round = HOLDOUT): string[] {
	const found: string[] = [];
	for (let i = 0; found.length < n; i++) {
		if (holdoutCohort(round, `visitor-${i}`) === cohort) found.push(`visitor-${i}`);
	}
	return found;
}

describe("what evaluation shows held people", () => {
	const checkout = flagDef("checkout", 1, [rule()]);
	const held = some("holdout", 40);
	const measured = some("measurement", 40);

	it("shows a held person every experiment's control, unsplit and uncounted, and the rest their split", async () => {
		let tested = 0;
		for (const id of held) {
			const split = await outcomeOf([checkout], "checkout", id, context());
			expect(split?.reason).toBe("experiment_split");
			if (split?.reason === "experiment_split" && split.variant_key === "test") tested++;
			expect(await outcomeOf([checkout], "checkout", id, context(HOLDOUT))).toEqual({
				reason: "global_holdout",
				value: "control",
				rule: { id: RULE, rule_type: "experiment", index: 0 },
				experiment_id: 7,
				variant_key: "control",
				round: 3,
			});
		}
		// Some of them the split would have shown the test variant: they are kept from it.
		expect(tested).toBeGreaterThan(5);
		// The measurement cohort, and everyone else, are split as without it.
		for (const id of [...measured, ...some(null, 40)]) {
			expect(await outcomeOf([checkout], "checkout", id, context(HOLDOUT))).toEqual(
				await outcomeOf([checkout], "checkout", id, context()),
			);
		}
	});

	it("comes after a rule's targeting, pause, bot, cookieless, own holdout and rollout, which decide as before", async () => {
		const id = held[0] as string;
		const paused = flagDef("checkout", 1, [rule({ paused: true })]);
		expect((await outcomeOf([paused], "checkout", id, context(HOLDOUT)))?.reason).toBe(
			"experiment_paused",
		);
		expect(
			(await outcomeOf([checkout], "checkout", id, context(HOLDOUT), { bot: true }))?.reason,
		).toBe("bot_control");
		// A cookieless visitor is in neither cohort: held in the control by the experiment, or split.
		const cookieless = { "7": { mode: "control" as const, control: "control" } };
		expect(
			(
				await outcomeOf(
					[checkout],
					"checkout",
					id,
					context(HOLDOUT, { cookielessExperiments: cookieless }),
					{
						cookieless: true,
					},
				)
			)?.reason,
		).toBe("cookieless_control");
		const visitDays = { "7": { mode: "visit_days" as const, control: "control" } };
		expect(
			(
				await outcomeOf(
					[checkout],
					"checkout",
					id,
					context(HOLDOUT, { cookielessExperiments: visitDays }),
					{
						cookieless: true,
					},
				)
			)?.reason,
		).toBe("experiment_split");
		const own = flagDef("checkout", 1, [
			rule({ holdout: { id: 1, seed: "own-holdout", exclusion_percentage: 100 } }),
		]);
		expect((await outcomeOf([own], "checkout", id, context(HOLDOUT)))?.reason).toBe("holdout");
		const none = flagDef("checkout", 1, [rule({ rollout_percentage: 0 })]);
		expect((await outcomeOf([none], "checkout", id, context(HOLDOUT)))?.reason).toBe(
			"rollout_miss",
		);
		const targeted = flagDef("checkout", 1, [
			rule({ targeting: { properties: [{ type: "person", key: "plan", value: "pro" }] } }),
		]);
		expect((await outcomeOf([targeted], "checkout", id, context(HOLDOUT)))?.reason).toBe(
			"no_rule_match",
		);
	});

	it("leaves releases alone, and shows an experiment shipped before the round its winner", async () => {
		const id = held[1] as string;
		const release = flagDef("banner", 2, [
			{
				id: "00000000-0000-4000-8000-0000000000bb",
				rule_type: "targeted_release",
				targeting: { properties: [] },
				value: "on",
			},
		]);
		expect(await outcomeOf([release], "banner", id, context(HOLDOUT))).toEqual(
			await outcomeOf([release], "banner", id, context()),
		);
		const shipped = flagDef("checkout", 1, [
			rule({
				variants: [
					{ key: "control", weight: 0, value: "control" },
					{ key: "test", weight: 100, value: "test" },
				],
			}),
		]);
		// Shipped in the round: held people keep the control until it ends.
		expect(await outcomeOf([shipped], "checkout", id, context(HOLDOUT))).toMatchObject({
			reason: "global_holdout",
			value: "control",
		});
		// Shipped before it: everyone's.
		const released = { ...HOLDOUT, released: [7] };
		expect(await outcomeOf([shipped], "checkout", id, context(released))).toMatchObject({
			reason: "experiment_split",
			value: "test",
		});
	});

	it("holds a group experiment's held person too, by their own distinct id", async () => {
		const group = {
			...flagDef("seats", 3, [rule({ experiment_id: 9 })]),
			filters: {
				...flagDef("seats", 3, [rule({ experiment_id: 9 })]).filters,
				aggregation_group_type_index: 0,
			},
		};
		const ctx = context({ ...HOLDOUT, controls: {} }, { groupTypes: { "0": "company" } });
		expect(
			await outcomeOf([group], "seats", held[2] as string, ctx, { groups: { company: "acme" } }),
		).toMatchObject({ reason: "global_holdout", variant_key: "control" });
	});

	it("leaves each variant its share of everyone else: no sample ratio mismatch", async () => {
		const counts: Record<string, number> = { control: 0, test: 0 };
		let heldOut = 0;
		for (let i = 0; i < 20_000; i++) {
			const outcome = await outcomeOf([checkout], "checkout", `person-${i}`, context(HOLDOUT));
			if (outcome?.reason === "experiment_split")
				counts[outcome.variant_key] = (counts[outcome.variant_key] ?? 0) + 1;
			else if (outcome?.reason === "global_holdout") heldOut++;
		}
		expect(Math.abs(heldOut - 1_000)).toBeLessThan(100);
		const srm = sampleRatioMismatch(counts, { control: 50, test: 50 });
		expect(srm?.p_value).toBeGreaterThan(0.001);
	});
});

describe("a site's own feed, against /flags", () => {
	const checkout = flagDef("checkout", 1, [rule()]) as StoredFlag;
	const definitions: Pick<
		Definitions,
		"flags" | "groupTypes" | "cookielessExperiments" | "endedCuts" | "globalHoldout"
	> = {
		flags: [checkout],
		groupTypes: {},
		cookielessExperiments: { "7": { mode: "control", control: "control" } },
		globalHoldout: HOLDOUT,
	};
	const project = {
		id: "p",
		timezone: "UTC",
		weekStart: "sunday" as const,
		consent: { required: false, unknown_country: false },
	};
	const ask = (id: string): FlagsAsk => ({
		token: "t",
		distinctId: id,
		personProperties: {},
		groups: {},
		groupProperties: {},
		disableFlags: false,
		geoipDisable: true,
	});
	const port = { person: async () => null, timezone: "UTC", geoip: {} };

	it("answers every visitor as /flags does, the held ones their control, after a JSON round trip", async () => {
		const feed = readLocalFeed(JSON.parse(JSON.stringify(localFeed(definitions, project))));
		if (!feed) throw new Error("the feed reads");
		let heldOut = 0;
		for (let i = 0; i < 400; i++) {
			const id = `visitor-${i}`;
			const own = await answerLocally(feed, ask(id), null, {}, T0);
			const asked = await answerFrom(
				ask(id),
				null,
				{ ...definitions, cohorts: [], tallies: [], tallyZone: "UTC" },
				port,
				T0,
			);
			expect(own.flags.get("checkout")?.outcome).toEqual(asked.flags.get("checkout")?.outcome);
			if (own.flags.get("checkout")?.outcome.reason === "global_holdout") heldOut++;
		}
		expect(heldOut).toBeGreaterThan(5);
	});

	it("holds no one out where the feed has no holdout, or one it cannot read", async () => {
		const { globalHoldout: _held, ...without } = definitions;
		const id = some("holdout", 1)[0] as string;
		const plain = readLocalFeed(JSON.parse(JSON.stringify(localFeed(without, project))));
		const garbled = readLocalFeed({
			...JSON.parse(JSON.stringify(localFeed(definitions, project))),
			globalHoldout: { salt: 7 },
		});
		for (const feed of [plain, garbled]) {
			if (!feed) throw new Error("the feed reads");
			const own = await answerLocally(feed, ask(id), null, {}, T0);
			expect(own.flags.get("checkout")?.outcome.reason).toBe("experiment_split");
		}
	});
});

function experiment(over: Partial<StoredExperiment> = {}): StoredExperiment {
	return {
		id: 7,
		type: "product",
		name: "Checkout",
		description: null,
		feature_flag_id: 1,
		feature_flag_key: "checkout",
		flag_rule_id: RULE,
		external: false,
		external_variants: null,
		aggregation_group_type_index: null,
		web_variants: null,
		holdout_id: null,
		start_date: T0 - 10 * DAY,
		end_date: null,
		archived: false,
		deleted: false,
		conclusion: null,
		conclusion_comment: null,
		metrics: [
			{
				uuid: "m-primary",
				kind: "ExperimentMetric",
				metric_type: "mean",
				source: { kind: "EventsNode", event: "purchase", math: "sum", math_property: "amount" },
			},
		],
		metrics_secondary: [],
		saved_metrics: [],
		primary_metrics_ordered_uuids: null,
		secondary_metrics_ordered_uuids: null,
		excluded_variants: null,
		exposure: null,
		activation: null,
		multiple_variants: "exclude",
		filter_test_accounts: false,
		stats: {},
		baseline: null,
		only_matured: false,
		exposure_cohort: null,
		tags: [],
		snapshot: null,
		version: 3,
		created_at: T0 - 11 * DAY,
		created_by: "admin",
		updated_at: T0 - 10 * DAY,
		...over,
	} as StoredExperiment;
}

const storedFlag = (
	id: number,
	rules: FlagDefinition["filters"]["rules"],
	updated = T0,
): StoredFlag =>
	({
		...flagDef(id === 1 ? "checkout" : `flag-${id}`, id, rules),
		name: "",
		deleted: false,
		version: 2,
		evaluation_runtime: "all",
		evaluation_contexts: [],
		created_at: T0 - 20 * DAY,
		updated_at: updated,
		created_by: "admin",
	}) as unknown as StoredFlag;

const shippedRule = (experimentId: number, id = RULE) =>
	rule({
		id,
		experiment_id: experimentId,
		variants: [
			{ key: "control", weight: 0, value: "control" },
			{ key: "test", weight: 100, value: "test" },
		],
	});

describe("the holdout's rounds", () => {
	const made = changedHoldout(null, {}, T0, "seed-a", "admin");

	it("is made on, at 5% for 90-day rounds, its first round drawn by its seed", () => {
		expect(made).toMatchObject({ enabled: true, size: 5, rotate_days: 90, round: 1, rounds: [] });
		expect(currentRound(made, T0 + DAY)).toMatchObject({
			number: 1,
			salt: "seed-a:1",
			ended_at: null,
		});
		// Read back from the settings as kept.
		expect(globalHoldoutSettingsOf(JSON.parse(JSON.stringify(made)))).toEqual(made);
		expect(globalHoldoutSettingsOf({ size: 5 })).toBeNull();
	});

	it("releases its held people at 90 days and draws the next round with a new salt, nothing written", () => {
		const late = T0 + 90 * DAY + 1;
		expect(currentRound(made, T0 + 90 * DAY - 1)?.number).toBe(1);
		expect(currentRound(made, late)).toMatchObject({
			number: 2,
			salt: "seed-a:2",
			started_at: T0 + 90 * DAY,
		});
		expect(roundsOf(made, late).map((one) => [one.number, one.ended_by])).toEqual([
			[1, "rotation"],
			[2, null],
		]);
	});

	it("ends the round where a change moves who is held, keeping it readable, and nowhere else", () => {
		const at = T0 + 100 * DAY;
		const metrics = changedHoldout(made, { metrics: { conversion: 4 } }, at, "seed-b", "admin");
		expect(currentRound(metrics, at)).toEqual(currentRound(made, at));
		expect(metrics.metrics).toEqual({ conversion: 4, revenue: null });
		const resized = changedHoldout(made, { size: 2 }, at, "seed-b", "admin");
		expect(
			roundsOf(resized, at).map((one) => [one.number, one.size, one.ended_by, one.salt]),
		).toEqual([
			[1, 5, "rotation", "seed-a:1"],
			[2, 5, "resized", "seed-a:2"],
			[3, 2, null, "seed-b:3"],
		]);
		const rotated = changedHoldout(resized, { rotate: true }, at + DAY, "seed-c", "admin");
		expect(currentRound(rotated, at + DAY)).toMatchObject({ number: 4, salt: "seed-c:4", size: 2 });
		expect(rotated.rounds.at(-1)).toMatchObject({
			number: 3,
			ended_by: "rotated",
			ended_at: at + DAY,
		});
		const off = changedHoldout(rotated, { enabled: false }, at + 2 * DAY, "seed-d", "admin");
		expect(currentRound(off, at + 2 * DAY)).toBeNull();
		expect(off.rounds.at(-1)).toMatchObject({ number: 4, ended_by: "off" });
		const on = changedHoldout(off, { enabled: true }, at + 3 * DAY, "seed-e", "admin");
		expect(currentRound(on, at + 3 * DAY)).toMatchObject({ number: 5, salt: "seed-e:5" });
		expect(roundsOf(on, at + 3 * DAY).map((one) => one.number)).toEqual([1, 2, 3, 4, 5]);
	});
});

describe("whom a round holds, as evaluation and graduation read it", () => {
	const holdout = changedHoldout(null, {}, T0, "seed", "admin");
	const flags = [
		storedFlag(1, [rule()]),
		storedFlag(2, [shippedRule(8, "00000000-0000-4000-8000-0000000000b2")]),
		storedFlag(3, [shippedRule(9, "00000000-0000-4000-8000-0000000000b3")]),
		storedFlag(4, [rule({ id: "00000000-0000-4000-8000-0000000000b4", experiment_id: 10 })]),
	];
	const soak = (at: number) => ({ variant: "test", started_at: at, ends_at: at + 7 * DAY });
	const experiments = [
		experiment(),
		experiment({
			id: 8,
			feature_flag_id: 2,
			feature_flag_key: "flag-2",
			flag_rule_id: "00000000-0000-4000-8000-0000000000b2",
			end_date: T0 - DAY,
			soak: soak(T0 - DAY),
		}),
		experiment({
			id: 9,
			feature_flag_id: 3,
			feature_flag_key: "flag-3",
			flag_rule_id: "00000000-0000-4000-8000-0000000000b3",
			end_date: T0 + 2 * DAY,
			soak: soak(T0 + 2 * DAY),
		}),
		experiment({
			id: 10,
			feature_flag_id: 4,
			feature_flag_key: "flag-4",
			flag_rule_id: "00000000-0000-4000-8000-0000000000b4",
			end_date: T0 + DAY,
		}),
	];

	it("releases a ship from before the round, and holds the running, the ended and the shipped in it", () => {
		expect(globalHoldoutFor(holdout, experiments, flags, T0 + 3 * DAY)).toEqual({
			round: 1,
			salt: "seed:1",
			size: 5,
			released: [8],
			controls: { "7": "control", "9": "control", "10": "control" },
		});
		expect(
			globalHoldoutFor({ ...holdout, enabled: false }, experiments, flags, T0),
		).toBeUndefined();
		expect(globalHoldoutFor(null, experiments, flags, T0)).toBeUndefined();
	});

	it("holds a flag shipped in the round from graduating until the round ends, and from the stale list", () => {
		const now = T0 + 40 * DAY;
		const flag = flags[2] as StoredFlag;
		const hold = holdoutHoldOf(holdout, flag, experiments, now);
		expect(hold).toEqual({
			round: 1,
			until: T0 + 90 * DAY,
			experiment_id: 9,
			control: "control",
			size: 5,
		});
		const input = {
			flag,
			flags,
			experiment: experiments[2] as StoredExperiment,
			watch: null,
			pending: 0,
			now,
		};
		const holding = graduationChecks({ ...input, holdout: hold });
		expect(holding.eligible).toBe(false);
		expect(holding.checks.find((one) => one.id === "holdout")).toMatchObject({ status: "fail" });
		expect(holding.checks.find((one) => one.id === "holdout")?.detail).toContain("2027-01-30");
		// Once the round rotates it is released, and graduates as any flag does.
		expect(holdoutHoldOf(holdout, flag, experiments, T0 + 91 * DAY)).toBeNull();
		expect(graduationChecks(input).checks.find((one) => one.id === "holdout")?.status).toBe("pass");
		// The ship before the round holds nothing.
		expect(holdoutHoldOf(holdout, flags[1] as StoredFlag, experiments, now)).toBeNull();
		const stale = staleFlags({
			flags: flags.map((one) => ({ ...one, updated_at: T0 - 40 * DAY })),
			experiments,
			pending: new Map(),
			manifests: [],
			graduations: [],
			holdout,
			now,
		});
		expect(stale.held.find((one) => one.key === "flag-3")?.why).toBe("global_holdout");
		expect(stale.stale.map((one) => one.key)).toContain("flag-2");
	});
});

describe("a ship's soak, against the holdout", () => {
	let id = 0;
	const entry = (over: Partial<ActivityEntry>): ActivityEntry => ({
		id: ++id,
		at: T0 + DAY,
		scope: "Experiment",
		item_id: "7",
		item_key: "Checkout",
		activity: "launched",
		principal: { id: "admin", label: "a person" },
		template: "admin",
		limited: false,
		via: "api",
		tool: null,
		client: null,
		reason: null,
		links: {},
		experiment_id: 7,
		request: null,
		exposure: "increase",
		before_version: 1,
		after_version: 2,
		reverts: null,
		reverted_by: null,
		reversible: true,
		irreversible: null,
		...over,
	});
	const holdout: GlobalHoldoutSettings = changedHoldout(null, {}, T0, "seed", "admin");
	const settings = { ...GUARDRAIL_DEFAULTS, holdout };

	it("is watched against a running round, alerts or none, and unwatched without one", () => {
		const rows = new MemoryGuardrailRows();
		const desk = new GuardrailDesk(rows);
		desk.note(entry({}), settings);
		desk.note(entry({ activity: "shipped" }), settings);
		expect(rows.watch("Experiment", "7")).toMatchObject({ status: "watching", phase: "soak" });
		const without = new MemoryGuardrailRows();
		const plain = new GuardrailDesk(without);
		plain.note(entry({}), GUARDRAIL_DEFAULTS);
		plain.note(entry({ activity: "shipped" }), GUARDRAIL_DEFAULTS);
		expect(without.watch("Experiment", "7")).toMatchObject({
			status: "stopped",
			reason: SOAK_UNWATCHED,
		});
	});

	it("asks its primary metric and exceptions of the round's two cohorts, from the ship", async () => {
		const shippedAt = T0 + 5 * DAY;
		const shipped = experiment({
			end_date: shippedAt,
			soak: { variant: "test", started_at: shippedAt, ends_at: shippedAt + 7 * DAY },
		});
		const flag = storedFlag(1, [shippedRule(7)]);
		const store = {
			experiments: async () => ({ experiment: shipped, flag, saved: [], holdout: null }),
			list: async () => ({ flags: [flag] }),
		} as unknown as Parameters<typeof planGuardrails>[0];
		const watch = {
			scope: "Experiment",
			item_id: "7",
			item_key: "Checkout",
			phase: "soak",
			whole_run: true,
			last_increase_at: shippedAt,
			started_at: T0,
		} as unknown as Parameters<typeof planGuardrails>[1];
		const plan = await planGuardrails(
			store,
			watch,
			{ alerts: [] } as never,
			settings,
			1,
			shippedAt + DAY,
			"UTC",
		);
		expect(plan?.asks.map((ask) => ask.kind)).toEqual(["primary", "exceptions"]);
		for (const ask of plan?.asks ?? []) {
			expect(ask.question).toMatchObject({
				kind: "experiment",
				flag: "checkout",
				variants: ["holdout", "measurement"],
				baseline: "holdout",
				global_holdout: { salt: "seed:1", size: 5 },
				multiple_variants: "first_seen",
				window: { from: new Date(shippedAt).toISOString() },
			});
			expect(ask.question).not.toHaveProperty("cut_variants");
			// α shared by the two, one-sided.
			expect(ask.alpha).toBeCloseTo(0.025);
		}
		// A ship from before the round is not the round's to read.
		const old = await planGuardrails(
			store,
			watch,
			{ alerts: [] } as never,
			{ ...settings, holdout: { ...holdout, started_at: shippedAt + 1 } },
			1,
			shippedAt + DAY,
			"UTC",
		);
		expect(old?.asks).toEqual([]);
	});
});
