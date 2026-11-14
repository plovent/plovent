/**
 * Guardrails' judging and watches (`guardrails.ts`): each verdict a check can
 * reach, and how each change to the record bears on a watch. The checks run
 * end to end, through the API and the store, in the API's
 * `guardrails.node.test.ts`.
 */

import { describe, expect, it } from "vitest";
import type { ActivityEntry } from "./activity.ts";
import {
	GUARDRAIL_DEFAULTS,
	GUARDRAIL_PRINCIPAL,
	GuardrailDesk,
	guardrailSettingsOf,
	flagArms,
	judgeAlert,
	judgeAnswer,
	MemoryGuardrailRows,
	verdictOf,
	watched,
} from "./guardrails.ts";

const MINUTE = 60_000;

/** An `experiment` question's answer: the baseline's samples, and one test variant's. */
function answer(
	baseline: number,
	test: {
		n: number;
		delta: number | null;
		significant: boolean | null;
		failures?: string[];
		p?: number;
	},
	keys: [string, string] = ["control", "test"],
) {
	return {
		kind: "experiment",
		results: {
			baseline: { key: keys[0], number_of_samples: baseline, validation_failures: [] },
			variant_results: [
				{
					key: keys[1],
					number_of_samples: test.n,
					significant: test.significant,
					delta: test.delta,
					p_value: test.p ?? null,
					confidence_interval: test.delta === null ? null : [test.delta - 0.1, test.delta + 0.1],
					validation_failures: test.failures ?? [],
				},
			],
		},
	};
}

const metric = (goal: "increase" | "decrease") => ({
	name: "Purchases",
	kind: "metric" as const,
	id: "m1",
	goal,
});

describe("a metric judged", () => {
	it("breaches where a variant goes significantly against its goal, each side past the minimum", () => {
		const down = judgeAnswer(
			metric("increase"),
			answer(500, { n: 480, delta: -0.12, significant: true, p: 0.003 }),
			100,
		);
		expect(down).toMatchObject({
			verdict: "breach",
			variant: "test",
			delta: -0.12,
			p_value: 0.003,
			exposures: { control: 500, test: 480 },
		});
		expect(down.detail).toContain("went down -12.0% for test against control, significantly");
		// Less is better: up is against it.
		const up = judgeAnswer(
			metric("decrease"),
			answer(500, { n: 480, delta: 0.3, significant: true }),
			100,
		);
		expect(up.verdict).toBe("breach");
		expect(up.detail).toContain("went up +30.0%");
	});

	it("is clear where the difference is not significant, or goes the goal's way", () => {
		expect(
			judgeAnswer(metric("increase"), answer(500, { n: 500, delta: -0.4, significant: false }), 100)
				.verdict,
		).toBe("clear");
		expect(
			judgeAnswer(metric("increase"), answer(500, { n: 500, delta: 0.2, significant: true }), 100)
				.verdict,
		).toBe("clear");
	});

	it("counts a cut variant's exposures against the control's over the same windows", () => {
		// 500 in the control in all, 60 of them over the windows the cut variant was live in (§5.45).
		const cut = answer(500, { n: 480, delta: -0.12, significant: true });
		const [variant] = cut.results.variant_results as Array<Record<string, unknown>>;
		(variant as Record<string, unknown>).matched_baseline = {
			key: "control",
			number_of_samples: 60,
			validation_failures: [],
		};
		const judged = judgeAnswer(metric("increase"), cut, 100);
		expect(judged).toMatchObject({ verdict: "insufficient" });
		expect(judged.detail).toContain("60 exposed on the smaller side, of the 100 needed");
	});

	it("is unclear, never a breach, with too few exposed or no statistic", () => {
		const few = judgeAnswer(
			metric("increase"),
			answer(500, { n: 60, delta: -0.9, significant: true }),
			100,
		);
		expect(few).toMatchObject({ verdict: "insufficient" });
		expect(few.detail).toContain("60 exposed on the smaller side, of the 100 needed");
		expect(
			judgeAnswer(
				metric("increase"),
				answer(500, {
					n: 500,
					delta: null,
					significant: null,
					failures: ["not-enough-metric-data"],
				}),
				100,
			),
		).toMatchObject({ verdict: "insufficient" });
		expect(
			judgeAnswer(metric("increase"), { kind: "experiment", results: null }, 100),
		).toMatchObject({ verdict: "insufficient", detail: "No results yet: nobody exposed." });
	});

	it("names the worst variant where more than one breaches", () => {
		const many = {
			kind: "experiment",
			results: {
				baseline: { key: "control", number_of_samples: 900 },
				variant_results: [
					{ key: "a", number_of_samples: 900, significant: true, delta: -0.1 },
					{ key: "b", number_of_samples: 900, significant: true, delta: -0.4 },
				],
			},
		};
		expect(judgeAnswer(metric("increase"), many, 100)).toMatchObject({ variant: "b", delta: -0.4 });
	});
});

describe("a plain flag's arms", () => {
	const rule = (more: Record<string, unknown> = {}) => ({
		rule_type: "percentage_rollout",
		targeting: { properties: [] },
		rollout_percentage: 5,
		on_rollout_miss: "return_default",
		value: true,
		...more,
	});
	const some = { properties: [{ type: "person", key: "plan", operator: "exact", value: "pro" }] };
	const release = (more: Record<string, unknown> = {}) => ({
		rule_type: "targeted_release",
		targeting: some,
		value: true,
		...more,
	});
	const everyone = { rule_type: "targeted_release", targeting: { properties: [] }, value: true };
	const armsOf = (...rules: unknown[]) => flagArms({ filters: { rules } });

	it("are the value each serving rule reports, against calls that read as not served", () => {
		// A rollout giving its misses the default: its own misses, as before, whomever it targets.
		expect(armsOf(rule())).toEqual({ served: ["true"], unmatched: false });
		expect(armsOf(rule({ targeting: some }))).toEqual({ served: ["true"], unmatched: false });
		expect(armsOf(rule({ value: "blue" }))).toEqual({ served: ["blue"], unmatched: false });
		expect(armsOf(rule({ value: false }))).toEqual({ served: ["false"], unmatched: false });
		// A number or an object is reported as `true`.
		expect(armsOf(rule({ value: 3 }), rule({ value: { a: 1 } }))).toEqual({
			served: ["true"],
			unmatched: false,
		});
		expect(armsOf(rule({ value: "b" }), everyone)).toEqual({
			served: ["b", "true"],
			unmatched: false,
		});
		// Passing its misses on, where no rule takes everyone: those no rule matched are not served.
		for (const rules of [
			[rule({ on_rollout_miss: "continue" })],
			[rule({ on_rollout_miss: "continue", targeting: some })],
			[rule({ on_rollout_miss: "continue" }), release()],
		]) {
			expect(armsOf(...rules), JSON.stringify(rules)).toEqual({
				served: ["true"],
				unmatched: true,
			});
		}
	});

	it("are every owner's flag's as it makes one: a survey's and an early access feature's", () => {
		const arms = { served: ["true"], unmatched: true };
		// A survey's targeting flag, and its own that leaves out whoever answered: releases to some.
		expect(armsOf(release())).toEqual(arms);
		expect(armsOf(release(), release())).toEqual(arms);
		// Its sampling flag, once narrowed: a rollout of everyone that passes its misses on.
		expect(armsOf(rule({ on_rollout_miss: "continue", rollout_percentage: 50 }))).toEqual(arms);
		// A feature's: who opted in, who opted out, then its own rollout.
		expect(
			armsOf(
				release(),
				release({ value: false }),
				rule({ on_rollout_miss: "continue", rollout_percentage: 0 }),
			),
		).toEqual(arms);
	});

	it("are none where no call can read as not served, or no rule serves: said, not guessed", () => {
		const split = { rule_type: "experiment", targeting: { properties: [] }, rollout_percentage: 5 };
		// Released to everyone, as a feature for all; or sampled at 100%, no one left over.
		expect(armsOf(everyone)).toHaveProperty("blind");
		expect(armsOf(release(), everyone)).toHaveProperty("blind");
		expect(armsOf(rule({ on_rollout_miss: "continue", rollout_percentage: 100 }))).toHaveProperty(
			"blind",
		);
		// Its misses caught by a rule that takes everyone, whatever that gives them.
		expect(
			armsOf(rule({ on_rollout_miss: "continue" }), { ...everyone, value: false }),
		).toHaveProperty("blind");
		for (const rules of [[], [split], [release({ value: false })], [null, "x"]]) {
			expect(armsOf(...rules), JSON.stringify(rules)).toHaveProperty("blind");
		}
		expect(flagArms({})).toHaveProperty("blind");
	});
});

describe("an alert judged", () => {
	const since = Date.parse("2026-10-08T12:00:00Z");
	it("breaches where its firing began since the widening began", () => {
		expect(
			judgeAlert(
				"a1",
				{ name: "Errors up", state: "Firing", firing_started_at: "2026-10-08T12:30:00Z" },
				since,
			),
		).toMatchObject({ verdict: "breach", kind: "alert", id: "a1", name: "the alert Errors up" });
	});

	it("is clear where its firing began before, or it does not fire; and failed where there is none", () => {
		expect(
			judgeAlert("a1", { state: "Firing", firing_started_at: since - MINUTE }, since).verdict,
		).toBe("clear");
		// A firing begun before its start was kept is not put on a widening made since.
		expect(judgeAlert("a1", { state: "Firing", firing_started_at: null }, since).verdict).toBe(
			"clear",
		);
		expect(
			judgeAlert("a1", { state: "Not firing", firing_started_at: since + 1 }, since).verdict,
		).toBe("clear");
		expect(judgeAlert("a9", null, since).verdict).toBe("failed");
	});
});

describe("a check's verdict", () => {
	const one = (verdict: "breach" | "clear" | "insufficient" | "failed") => ({
		name: "x",
		kind: "metric" as const,
		id: null,
		verdict,
		detail: "",
	});
	it("is a breach anywhere; clear only where every guardrail is", () => {
		expect(verdictOf([one("clear"), one("breach"), one("insufficient")])).toBe("breach");
		expect(verdictOf([one("clear"), one("clear")])).toBe("clear");
		expect(verdictOf([one("clear"), one("insufficient")])).toBe("insufficient");
		expect(verdictOf([one("clear"), one("failed")])).toBe("insufficient");
		expect(verdictOf([])).toBe("clear");
	});
});

describe("the settings", () => {
	it("default to watching every credential's widenings and every experiment's whole run, every 15 minutes, at 5%", () => {
		expect(guardrailSettingsOf(undefined)).toEqual(GUARDRAIL_DEFAULTS);
		// The owner's decision of 2026-11-14: whole runs, every credential.
		expect(GUARDRAIL_DEFAULTS).toMatchObject({
			limited: true,
			full_access: true,
			whole_run: true,
			alpha: 0.05,
			min_exposures: 100,
			check_minutes: 15,
			watch_hours: 24,
			primary: true,
			primary_margin: 0.1,
			web_vitals: false,
			srm: true,
			ab_action: "pause",
		});
	});

	it("keep what is in range, and default the rest", () => {
		expect(
			guardrailSettingsOf({ alpha: 0.01, check_minutes: 2, min_exposures: 10, full_access: true }),
		).toMatchObject({ alpha: 0.01, check_minutes: 15, min_exposures: 100, full_access: true });
	});

	it("watch as an object says over the project", () => {
		const none = { enabled: null, metrics: null, exceptions: null, alerts: [] };
		expect(watched(GUARDRAIL_DEFAULTS, none, true)).toBe(true);
		expect(watched(GUARDRAIL_DEFAULTS, none, false)).toBe(true);
		expect(watched({ ...GUARDRAIL_DEFAULTS, full_access: false }, none, false)).toBe(false);
		expect(watched(GUARDRAIL_DEFAULTS, { ...none, enabled: true }, false)).toBe(true);
		expect(watched(GUARDRAIL_DEFAULTS, { ...none, enabled: false }, true)).toBe(false);
		expect(
			watched({ ...GUARDRAIL_DEFAULTS, enabled: false }, { ...none, enabled: true }, true),
		).toBe(false);
	});
});

describe("a watch", () => {
	const at = Date.parse("2026-10-08T12:00:00Z");
	let id = 0;
	const entry = (over: Partial<ActivityEntry>): ActivityEntry => ({
		id: ++id,
		at,
		scope: "FeatureFlag",
		item_id: "7",
		item_key: "checkout",
		activity: "rolled_out",
		principal: { id: "tok_agent", label: "an agent" },
		template: "agent",
		limited: true,
		via: "mcp",
		tool: null,
		client: null,
		reason: null,
		links: {},
		experiment_id: null,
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

	it("starts with an agent's widening, its first check one interval on, and checks again after each", () => {
		const rows = new MemoryGuardrailRows();
		const desk = new GuardrailDesk(rows);
		const first = entry({});
		desk.note(first, GUARDRAIL_DEFAULTS);
		expect(rows.watch("FeatureFlag", "7")).toMatchObject({
			status: "watching",
			first_entry: first.id,
			started_at: at,
			next_check_at: at + 15 * MINUTE,
		});
		desk.note(entry({ at: at + 40 * MINUTE }), GUARDRAIL_DEFAULTS);
		expect(rows.watch("FeatureFlag", "7")).toMatchObject({
			first_entry: first.id,
			last_increase_at: at + 40 * MINUTE,
			next_check_at: at + 55 * MINUTE,
		});
		expect(desk.due(at + 55 * MINUTE, GUARDRAIL_DEFAULTS)).toEqual([
			expect.objectContaining({ scope: "FeatureFlag", item_id: "7", check: 1 }),
		]);
		// Started, it is not due again until its next interval.
		expect(desk.due(at + 56 * MINUTE, GUARDRAIL_DEFAULTS)).toEqual([]);
	});

	it("watches an experiment's rollout set through it as the experiment's", () => {
		const rows = new MemoryGuardrailRows();
		new GuardrailDesk(rows).note(entry({ experiment_id: 3 }), GUARDRAIL_DEFAULTS);
		expect(rows.watch("Experiment", "3")?.status).toBe("watching");
		expect(rows.watch("FeatureFlag", "7")).toBeNull();
	});

	it("stops at a person's change, not at an agent's narrowing; and takes no note of its own rollback", () => {
		const rows = new MemoryGuardrailRows();
		const desk = new GuardrailDesk(rows);
		desk.note(entry({}), GUARDRAIL_DEFAULTS);
		desk.note(
			entry({
				principal: { ...GUARDRAIL_PRINCIPAL },
				template: "system",
				limited: false,
				exposure: "decrease",
			}),
			GUARDRAIL_DEFAULTS,
		);
		expect(rows.watch("FeatureFlag", "7")?.status).toBe("watching");
		desk.note(
			entry({
				principal: { id: "admin", label: "a person" },
				template: "admin",
				limited: false,
				exposure: "none",
			}),
			GUARDRAIL_DEFAULTS,
		);
		expect(rows.watch("FeatureFlag", "7")).toMatchObject({
			status: "stopped",
			next_check_at: null,
		});
		expect(rows.watch("FeatureFlag", "7")?.reason).toContain("a person changed it");

		// An agent's narrowing leaves it watched, from the widening it began with, its next check as it was.
		desk.note(entry({ item_id: "8" }), GUARDRAIL_DEFAULTS);
		const begun = rows.watch("FeatureFlag", "8");
		desk.note(
			entry({ item_id: "8", id: 99, exposure: "decrease", activity: "disabled" }),
			GUARDRAIL_DEFAULTS,
		);
		expect(rows.watch("FeatureFlag", "8")).toEqual(begun);
		expect(begun?.status).toBe("watching");
	});

	it("watches a person's widening unless the project or the object says not to", () => {
		const rows = new MemoryGuardrailRows();
		const desk = new GuardrailDesk(rows);
		const person = {
			principal: { id: "admin", label: "a person" },
			template: "admin",
			limited: false,
		};
		const agentsOnly = { ...GUARDRAIL_DEFAULTS, full_access: false };
		desk.note(entry(person), agentsOnly);
		expect(rows.watch("FeatureFlag", "7")).toBeNull();
		desk.note(entry(person), GUARDRAIL_DEFAULTS);
		expect(rows.watch("FeatureFlag", "7")?.status).toBe("watching");
		desk.configure("FeatureFlag", "9", { enabled: true });
		desk.note(entry({ ...person, item_id: "9" }), agentsOnly);
		expect(rows.watch("FeatureFlag", "9")?.status).toBe("watching");
	});

	it("stops a watch no check could be recorded for in its whole watch, rather than start checks for ever", () => {
		const rows = new MemoryGuardrailRows();
		const desk = new GuardrailDesk(rows);
		desk.note(entry({ item_id: "11" }), GUARDRAIL_DEFAULTS);
		expect(desk.due(at + 25 * 60 * MINUTE, GUARDRAIL_DEFAULTS)).toEqual([]);
		expect(rows.watch("FeatureFlag", "11")).toMatchObject({
			status: "stopped",
			next_check_at: null,
		});
		expect(rows.watch("FeatureFlag", "11")?.reason).toContain("No check was recorded");
	});

	it("keeps a check recorded once, whatever tries it again, and clears once the watch is over", () => {
		const rows = new MemoryGuardrailRows();
		const desk = new GuardrailDesk(rows);
		desk.note(entry({}), GUARDRAIL_DEFAULTS);
		const [due] = desk.due(at + 15 * MINUTE, GUARDRAIL_DEFAULTS);
		const clear = [
			{ name: "x", kind: "exceptions" as const, id: null, verdict: "clear" as const, detail: "" },
		];
		const first = desk.record(
			"FeatureFlag",
			"7",
			due?.check ?? 0,
			clear,
			at + 16 * MINUTE,
			GUARDRAIL_DEFAULTS,
		);
		expect(first).toMatchObject({ kind: "answered", answer: { status: "watching" } });
		const again = desk.record(
			"FeatureFlag",
			"7",
			due?.check ?? 0,
			[],
			at + 17 * MINUTE,
			GUARDRAIL_DEFAULTS,
		);
		expect(again).toMatchObject({
			kind: "answered",
			answer: { check: { check: 1, verdict: "clear" } },
		});
		// A day on, the next check is the last.
		const [last] = desk.due(at + 25 * 60 * MINUTE, GUARDRAIL_DEFAULTS);
		const ended = desk.record(
			"FeatureFlag",
			"7",
			last?.check ?? 0,
			clear,
			at + 25 * 60 * MINUTE,
			GUARDRAIL_DEFAULTS,
		);
		expect(ended).toMatchObject({ answer: { status: "cleared" } });
		expect(desk.next()).toBeNull();
	});
});
