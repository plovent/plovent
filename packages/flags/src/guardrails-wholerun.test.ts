/**
 * Whole-run guardrails (API.md §5.45; the owner's decision of 2026-11-14):
 * an experiment watched from its launch to its end, every test variant
 * against its control, whoever launched it; a variant that breaches cut
 * alone, its share shown the control unsplit and no one else moved; a
 * person's override never acted on again; a ship's soak told, not put back.
 */

import { describe, expect, it } from "vitest";
import type { ActivityEntry } from "./activity.ts";
import { evaluateFlags } from "./evaluate.ts";
import { armsOf, withoutCut } from "./experimentquestions.ts";
import {
	cookielessTreatments,
	cutVariantsOf,
	endedCuts,
	type ExperimentContext,
	planLifecycle,
	type StoredExperiment,
} from "./experiments.ts";
import {
	breachKeys,
	GUARDRAIL_DEFAULTS,
	GuardrailDesk,
	type GuardrailVerdict,
	judgeAnswer,
	judgeSplit,
	MemoryGuardrailRows,
	SOAK_UNWATCHED,
	verdictOf,
} from "./guardrails.ts";
import type { StoredFlag } from "./store.ts";
import type { CookielessTreatmentOf, Experiment, FlagDefinition } from "./types.ts";

const RULE = "00000000-0000-4000-8000-000000000001";

const rule = (): Experiment => ({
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
		{ key: "control", weight: 34, value: "control" },
		{ key: "b", weight: 33, value: "b" },
		{ key: "c", weight: 33, value: "c" },
	],
});

const definition: FlagDefinition = {
	id: 1,
	key: "checkout",
	active: true,
	filters: { version: 2, return_type: "string", default_value: null, rules: [rule()] },
};

async function variantOf(id: string, treatments?: Record<string, CookielessTreatmentOf>) {
	const { flags } = await evaluateFlags(
		[definition],
		{ distinctId: id, personProperties: {}, complete: true },
		{
			timezone: "UTC",
			now: 0,
			explicitExactMatching: true,
			...(treatments ? { cookielessExperiments: treatments } : {}),
		},
	);
	return flags.get("checkout")?.outcome;
}

describe("a cut variant, as evaluation shows it", () => {
	it("shows its share the control, unsplit and uncounted, and moves no one else", async () => {
		const cut = { "7": { mode: "control" as const, control: "control", cut: ["b"] } };
		let moved = 0;
		let seen = 0;
		for (let i = 0; i < 300; i++) {
			const before = await variantOf(`visitor-${i}`);
			const after = await variantOf(`visitor-${i}`, cut);
			if (before?.reason !== "experiment_split") throw new Error("split expected");
			if (before.variant_key === "b") {
				seen++;
				expect(after).toEqual({
					reason: "arm_cut",
					value: "control",
					rule: { id: RULE, rule_type: "experiment", index: 0 },
					experiment_id: 7,
					variant_key: "control",
					cut: "b",
				});
			} else if (JSON.stringify(after) !== JSON.stringify(before)) moved++;
		}
		expect(seen).toBeGreaterThan(50);
		// Control's and c's people keep their variant: their analysis is as it was.
		expect(moved).toBe(0);
	});
});

const now = Date.parse("2026-11-14T12:00:00Z");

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
		start_date: now - 86_400_000,
		end_date: null,
		archived: false,
		deleted: false,
		conclusion: null,
		conclusion_comment: null,
		metrics: [],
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
		snapshot: {
			experiment_id: 7,
			variants: rule().variants,
			rollout_percentage: 100,
			holdout: null,
			aggregation_group_type_index: null,
		},
		version: 3,
		created_at: now - 2 * 86_400_000,
		created_by: "admin",
		updated_at: now - 86_400_000,
		...over,
	};
}

const flagOf = (over: Partial<StoredFlag["filters"]> = {}): StoredFlag =>
	({
		id: 1,
		key: "checkout",
		name: "",
		active: true,
		deleted: false,
		version: 2,
		evaluation_runtime: "all",
		evaluation_contexts: [],
		created_at: now,
		updated_at: now,
		created_by: "admin",
		filters: { ...definition.filters, ...over },
	}) as unknown as StoredFlag;

const context = (e: StoredExperiment, flag = flagOf()): ExperimentContext => ({
	now,
	by: "system",
	flags: [flag],
	experiments: [e],
	savedMetrics: [],
	holdouts: [],
	owners: new Map(),
	nextId: 8,
	uuid: () => "u",
});

describe("cutting a variant", () => {
	it("keeps when and why, writes no flag, and is read by evaluation and the split's check", () => {
		const e = experiment();
		const planned = planLifecycle(
			e,
			{ action: "cut_variants", variant_keys: ["b"], reason: "Exceptions went up." },
			context(e),
		);
		if (!("plan" in planned)) throw new Error(JSON.stringify(planned.refused));
		expect(planned.plan.flags).toEqual([]);
		const cut = planned.plan.experiment;
		expect(cut.cut_variants).toEqual([
			{ key: "b", at: now, reason: "Exceptions went up.", restored_at: null, restored_by: null },
		]);
		expect(cutVariantsOf(cut)).toEqual(["b"]);
		expect(cookielessTreatments([cut], [flagOf()])["7"]).toEqual({
			mode: "control",
			control: "control",
			cut: ["b"],
		});
		// The split's check leaves it out, the rest keep theirs to each other.
		const arms = armsOf(cut, flagOf());
		expect(arms?.weights[1]).toBe(0);
		expect(arms?.weights[0]).toBeCloseTo((34 * 100) / 67);
		expect(arms?.weights[2]).toBeCloseTo((33 * 100) / 67);
		const restored = planLifecycle(
			cut,
			{ action: "restore_variants", variant_keys: ["b"], by: "A person" },
			context(cut),
		);
		if (!("plan" in restored)) throw new Error("restore refused");
		expect(cutVariantsOf(restored.plan.experiment)).toEqual([]);
		expect(restored.plan.experiment.cut_variants?.[0]).toMatchObject({
			restored_at: now,
			restored_by: "A person",
		});
	});

	it("never cuts the control, the last test variant, a group experiment's or an ended one's", () => {
		const e = experiment();
		const refusedFor = (one: StoredExperiment, keys: string[], flag = flagOf()) => {
			const planned = planLifecycle(
				one,
				{ action: "cut_variants", variant_keys: keys, reason: "r" },
				context(one, flag),
			);
			return "refused" in planned ? planned.refused : null;
		};
		expect(refusedFor(e, ["control"])).not.toBeNull();
		expect(refusedFor(e, ["b", "c"])).not.toBeNull();
		expect(refusedFor(e, ["nope"])).not.toBeNull();
		expect(refusedFor(e, ["b"], flagOf({ aggregation_group_type_index: 0 }))).not.toBeNull();
		expect(refusedFor(experiment({ end_date: now }), ["b"])).not.toBeNull();
		expect(refusedFor(e, ["b"])).toBeNull();
	});

	it("keeps an ended run's cut variants cut, apart from the running ones' treatments, until a ship or a restore", () => {
		const cutAt = { key: "b", at: now, reason: "r", restored_at: null, restored_by: null };
		const ended = experiment({ end_date: now, cut_variants: [cutAt] });
		expect(endedCuts([ended], [flagOf()])).toEqual({ "7": ["b"] });
		expect(cookielessTreatments([ended], [flagOf()])).toEqual({});
		// Running, its cut is its treatment's; restored, shipped, deleted or a group's, none.
		expect(endedCuts([experiment({ cut_variants: [cutAt] })], [flagOf()])).toEqual({});
		const restored = { ...cutAt, restored_at: now, restored_by: "a person" };
		expect(
			endedCuts([experiment({ end_date: now, cut_variants: [restored] })], [flagOf()]),
		).toEqual({});
		const soak = { variant: "c", started_at: now, ends_at: now + 7 * 86_400_000 };
		expect(endedCuts([{ ...ended, soak }], [flagOf()])).toEqual({});
		expect(endedCuts([{ ...ended, deleted: true }], [flagOf()])).toEqual({});
		expect(endedCuts([ended], [flagOf({ aggregation_group_type_index: 0 })])).toEqual({});
	});

	it("weighs the split's check without the cut variants, to 100", () => {
		expect(withoutCut(["a", "b", "c"], [50, 25, 25], ["c"])).toEqual([
			(50 * 100) / 75,
			(25 * 100) / 75,
			0,
		]);
		expect(withoutCut(["a", "b"], [50, 50], [])).toEqual([50, 50]);
	});
});

const verdict = (over: Partial<GuardrailVerdict>): GuardrailVerdict => ({
	name: "Exceptions per exposed one",
	kind: "exceptions",
	id: null,
	verdict: "breach",
	detail: "Exceptions went up.",
	severity: "rollback",
	...over,
});

describe("a breach's variants", () => {
	const answer = (variants: { key: string; delta: number; significant: boolean }[]) => ({
		kind: "experiment",
		results: {
			baseline: { key: "control", number_of_samples: 500, sum: 10, sum_squares: 10 },
			variant_results: variants.map((one) => ({
				key: one.key,
				number_of_samples: 500,
				sum: 20,
				sum_squares: 20,
				significant: one.significant,
				delta: one.delta,
				p_value: one.significant ? 0.001 : 0.5,
				confidence_interval: [one.delta - 0.01, one.delta + 0.01],
				validation_failures: [],
			})),
		},
	});
	const exceptions = {
		name: "Exceptions per exposed one",
		kind: "exceptions" as const,
		id: null,
		goal: "decrease" as const,
		difference: "absolute" as const,
	};

	it("are every one that breached, the worst first; a cut one is judged no more", () => {
		const both = answer([
			{ key: "b", delta: 0.02, significant: true },
			{ key: "c", delta: 0.05, significant: true },
		]);
		expect(judgeAnswer(exceptions, both, 100)).toMatchObject({
			verdict: "breach",
			variant: "c",
			arms: ["c", "b"],
		});
		expect(judgeAnswer(exceptions, both, 100, { alpha: 0.05 }, ["c"])).toMatchObject({
			verdict: "breach",
			arms: ["b"],
		});
		expect(judgeAnswer(exceptions, both, 100, { alpha: 0.05 }, ["b", "c"]).verdict).toBe(
			"insufficient",
		);
	});

	it("of the primary metric, past its margin only: surely worse by more than it, not merely worse", () => {
		const primary = {
			name: "Purchases",
			kind: "primary" as const,
			id: "m1",
			goal: "increase" as const,
			margin: 0.1,
		};
		// Significantly 5% down, its interval inside the margin: a loss, not a clear loser.
		expect(
			judgeAnswer(primary, answer([{ key: "b", delta: -0.05, significant: true }]), 100).verdict,
		).toBe("clear");
		// 20% down, its whole interval past 10%: cut.
		expect(
			judgeAnswer(primary, answer([{ key: "b", delta: -0.2, significant: true }]), 100),
		).toMatchObject({ verdict: "breach", arms: ["b"], margin: 0.1 });
		// 20% up: never a breach, whatever its interval.
		expect(
			judgeAnswer(primary, answer([{ key: "b", delta: 0.2, significant: true }]), 100).verdict,
		).toBe("clear");
	});

	it("are acknowledged one by one: a person's override of one variant leaves the others acted on", () => {
		const breach = verdict({ arms: ["b", "c"], variant: "b" });
		expect(breachKeys(breach)).toEqual([
			"exceptions:Exceptions per exposed one:b",
			"exceptions:Exceptions per exposed one:c",
		]);
		expect(breachKeys(verdict({ kind: "srm", name: "Sample ratio", severity: "pause" }))).toEqual([
			"srm:Sample ratio",
		]);
		expect(verdictOf([verdict({ acknowledged: true })])).toBe("clear");
		expect(verdictOf([verdict({})])).toBe("breach");
	});

	it("of the split pause, never cut, and wait for the exposures", () => {
		const of = (control: number, test: number) => ({
			kind: "experiment",
			results: {
				baseline: { key: "control", number_of_samples: control },
				variant_results: [{ key: "test", number_of_samples: test }],
			},
		});
		const shares = { control: 50, test: 50 };
		expect(judgeSplit(of(5_000, 5_050), shares, 100).verdict).toBe("clear");
		expect(judgeSplit(of(5_600, 4_400), shares, 100)).toMatchObject({
			verdict: "breach",
			kind: "srm",
			severity: "pause",
		});
		expect(judgeSplit(of(60, 20), shares, 100).verdict).toBe("insufficient");
		// A cut variant's share is none: left out of the check.
		expect(judgeSplit(of(5_000, 9), { control: 50, test: 0 }, 100).verdict).toBe("insufficient");
	});
});

describe("a whole run's watch", () => {
	let id = 0;
	const entry = (over: Partial<ActivityEntry>): ActivityEntry => ({
		id: ++id,
		at: now,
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
	const settings = GUARDRAIL_DEFAULTS;

	it("starts at a person's launch, and is watched through a person's every change until it ends", () => {
		const rows = new MemoryGuardrailRows();
		const desk = new GuardrailDesk(rows);
		desk.note(entry({}), settings);
		expect(rows.watch("Experiment", "7")).toMatchObject({
			status: "watching",
			whole_run: true,
			phase: "run",
			limited: false,
		});
		desk.note(entry({ activity: "updated", exposure: "none" }), settings);
		desk.note(entry({ activity: "paused", exposure: "decrease" }), settings);
		expect(rows.watch("Experiment", "7")?.status).toBe("watching");
		desk.note(entry({ activity: "ended", exposure: "none" }), settings);
		expect(rows.watch("Experiment", "7")).toMatchObject({ status: "stopped" });
		// Off for the project: a person's launch is a widening as before, watched as its settings say.
		const off = new MemoryGuardrailRows();
		new GuardrailDesk(off).note(entry({}), { ...settings, whole_run: false, full_access: false });
		expect(off.watch("Experiment", "7")).toBeNull();
	});

	it("never ends by the hours watched: a whole run is checked until it ends", () => {
		const rows = new MemoryGuardrailRows();
		const desk = new GuardrailDesk(rows);
		desk.note(entry({}), settings);
		const later = now + 30 * 86_400_000;
		const due = desk.due(later, settings);
		expect(due).toHaveLength(1);
		const recorded = desk.record("Experiment", "7", 1, [], later, settings);
		expect(recorded.kind).toBe("answered");
		expect(rows.watch("Experiment", "7")?.status).toBe("watching");
	});

	it("cuts a breaching variant and watches on; a person's restore overrides that breach alone", () => {
		const rows = new MemoryGuardrailRows();
		const desk = new GuardrailDesk(rows);
		desk.note(entry({}), settings);
		desk.due(now + 15 * 60_000, settings);
		const breach = verdict({ arms: ["b"], variant: "b" });
		const decided = desk.record("Experiment", "7", 1, [breach], now + 15 * 60_000, settings);
		if (decided.kind !== "rollback") throw new Error("a breach rolls back");
		expect(decided.breaches).toEqual([breach]);
		expect(rows.watch("Experiment", "7")).toMatchObject({ status: "rolling_back" });
		const told = desk.rolledBack(
			decided.watch,
			{ entry: 12, action: "cut", at: now, breach, breaches: [breach], variants: ["b"] },
			now + 15 * 60_000,
			settings,
		);
		expect(told.status).toBe("watching");
		expect(told.events[0]?.properties).toMatchObject({ action: "cut", variants: ["b"] });
		expect(rows.watch("Experiment", "7")?.cuts).toEqual([
			{ variant: "b", at: now, entry: 12, breaches: [breach], restored_at: null },
		]);
		desk.restored("Experiment", "7", ["b"], now + 20 * 60_000);
		expect(rows.watch("Experiment", "7")?.acknowledged).toEqual([
			"exceptions:Exceptions per exposed one:b",
		]);
		// The same breach again: said, never acted on; c's is.
		desk.due(now + 30 * 60_000, settings);
		const again = desk.record(
			"Experiment",
			"7",
			2,
			[verdict({ arms: ["b"], variant: "b" })],
			now + 30 * 60_000,
			settings,
		);
		expect(again.kind).toBe("answered");
		desk.due(now + 45 * 60_000, settings);
		const other = desk.record(
			"Experiment",
			"7",
			3,
			[verdict({ arms: ["b", "c"], variant: "b" })],
			now + 45 * 60_000,
			settings,
		);
		if (other.kind !== "rollback") throw new Error("c's breach is acted on");
		expect(other.breaches[0]?.arms).toEqual(["c"]);
	});

	it("overrides what paused it where a person resumes it, and nothing else", () => {
		const rows = new MemoryGuardrailRows();
		const desk = new GuardrailDesk(rows);
		desk.note(entry({}), settings);
		desk.due(now + 15 * 60_000, settings);
		const split = verdict({ kind: "srm", name: "Sample ratio", severity: "pause" });
		const decided = desk.record("Experiment", "7", 1, [split], now + 15 * 60_000, settings);
		if (decided.kind !== "rollback") throw new Error("a breach rolls back");
		desk.rolledBack(
			decided.watch,
			{ entry: 13, action: "paused", at: now, breach: split, breaches: [split] },
			now,
			settings,
		);
		expect(rows.watch("Experiment", "7")?.status).toBe("rolled_back");
		desk.note(entry({ activity: "resumed", at: now + 3_600_000 }), settings);
		expect(rows.watch("Experiment", "7")).toMatchObject({
			status: "watching",
			acknowledged: ["srm:Sample ratio"],
		});
	});

	it("watches a ship's soak by its alerts, and says so where nothing can watch it", () => {
		const rows = new MemoryGuardrailRows();
		const desk = new GuardrailDesk(rows);
		desk.note(entry({}), settings);
		desk.note(entry({ activity: "shipped" }), settings);
		expect(rows.watch("Experiment", "7")).toMatchObject({
			status: "stopped",
			phase: "soak",
			reason: SOAK_UNWATCHED,
		});
		const alerted = new MemoryGuardrailRows();
		const soaking = new GuardrailDesk(alerted);
		soaking.configure("Experiment", "7", { alerts: ["a1"] });
		soaking.note(entry({}), settings);
		soaking.note(entry({ activity: "shipped" }), settings);
		expect(alerted.watch("Experiment", "7")).toMatchObject({ status: "watching", phase: "soak" });
		soaking.due(now + 15 * 60_000, settings);
		const fired = verdict({ kind: "alert", name: "the alert a1", id: "a1", severity: "pause" });
		const told = soaking.record("Experiment", "7", 1, [fired], now + 15 * 60_000, settings);
		// Told, never put back: no holdout to read the soak against.
		if (told.kind !== "answered") throw new Error("a soak puts nothing back");
		expect(told.answer.events[0]?.properties).toMatchObject({ action: "alerted", soak: true });
		expect(alerted.watch("Experiment", "7")?.status).toBe("watching");
	});

	it("adopts a running experiment launched before whole runs were watched, its check due at once", () => {
		const rows = new MemoryGuardrailRows();
		const desk = new GuardrailDesk(rows);
		desk.adopt([{ id: 7, name: "Checkout" }], now, settings);
		expect(rows.watch("Experiment", "7")).toMatchObject({
			status: "watching",
			whole_run: true,
			next_check_at: now,
		});
		expect(desk.due(now, settings)).toHaveLength(1);
		desk.configure("Experiment", "8", { enabled: false });
		desk.adopt([{ id: 8, name: "Off" }], now, settings);
		expect(rows.watch("Experiment", "8")).toBeNull();
	});
});
