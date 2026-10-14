/**
 * What PostHog's corpus does not cover yet, held to the contract's written
 * rules (FLAGS.md §4): experiments, holdouts, dependencies, and the ids and
 * seeds a writer keeps.
 */

import { Zone } from "@plovent/query";
import { describe, expect, it } from "vitest";
import { evaluateFlags, evaluateRules, type RuleContext } from "./evaluate.ts";
import { hash01, selectVariant } from "./hash.ts";
import { resolveIdentity } from "./identity.ts";
import type { Config, Experiment, FlagDefinition, Rule } from "./types.ts";

const ruleId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const context = (identifier: string, properties: Record<string, unknown> = {}): RuleContext => ({
	identifier,
	properties,
	complete: true,
	matching: { zone: Zone.of("UTC"), now: Date.UTC(2026, 8, 28), explicit: true },
});

const config = (rules: Rule[], fields: Partial<Config> = {}): Config => ({
	version: 2,
	return_type: "string",
	default_value: "standard",
	rules,
	...fields,
});

const experiment = (fields: Partial<Experiment> = {}): Experiment => ({
	id: ruleId(1),
	rule_type: "experiment",
	targeting: { properties: [] },
	experiment_id: 42,
	paused: false,
	rollout_percentage: 100,
	on_rollout_miss: "return_default",
	assignment_algorithm: "sha1_60_v1",
	seed: "checkout-layout",
	variants: [
		{ key: "control", weight: 50, value: "standard" },
		{ key: "compact", weight: 50, value: "compact" },
	],
	...fields,
});

const fallback: Rule = {
	id: ruleId(2),
	rule_type: "targeted_release",
	targeting: { properties: [] },
	value: "last",
};

/**
 * A stand-in for `sha1_60_v1` that answers each of an experiment's three
 * hashes as told, and notes which were asked for: the contract's white-box
 * seam. The holdout's prefix is its seed as it is; the rule's ends in a dot.
 */
function hashes(values: { holdout?: number; rollout?: number; variant?: number }) {
	const asked: string[] = [];
	const hash = async (prefix: string, _identifier: string, salt: string) => {
		const kind = salt === "variant" ? "variant" : prefix.endsWith(".") ? "rollout" : "holdout";
		asked.push(kind);
		const value = values[kind];
		if (value === undefined) throw new Error(`the ${kind} hash was not expected`);
		return value;
	};
	return { hash, asked };
}

const decided = { rule: { id: ruleId(1), rule_type: "experiment", index: 0 }, experiment_id: 42 };

describe("an experiment rule", () => {
	describe("targeting, first", () => {
		const pro = { type: "person" as const, key: "plan", operator: "exact" as const, value: "pro" };

		it("applies only to the people it targets, paused or not: others go on", async () => {
			for (const paused of [false, true]) {
				const rules = [experiment({ paused, targeting: { properties: [pro] } }), fallback];
				expect(await evaluateRules(config(rules), context("ada", { plan: "free" }))).toEqual({
					reason: "targeting_match",
					value: "last",
					rule: { id: ruleId(2), rule_type: "targeted_release", index: 1 },
				});
			}
			const paused = experiment({ paused: true, targeting: { properties: [pro] } });
			expect(
				await evaluateRules(config([paused, fallback]), context("ada", { plan: "pro" })),
			).toMatchObject({
				reason: "experiment_paused",
			});
		});

		it("fails the flag on a targeting error, before a pause is looked at", async () => {
			const broken = {
				type: "person" as const,
				key: "email",
				operator: "regex" as const,
				value: "[",
			};
			const paused = experiment({ paused: true, targeting: { properties: [broken] } });
			expect(
				await evaluateRules(config([paused, fallback]), context("ada", { email: "a@b.c" })),
			).toEqual({
				reason: "error",
				error: "invalid_regex",
			});
		});
	});

	describe("a pause", () => {
		it("gives everyone it targets the default, held out or not", async () => {
			const paused = experiment({
				paused: true,
				holdout: { id: 7, seed: "holdout-", exclusion_percentage: 100 },
			});
			expect(await evaluateRules(config([paused, fallback]), context("ada"))).toEqual({
				reason: "experiment_paused",
				value: "standard",
				...decided,
			});
		});

		it("needs no identifier, and hashes nothing", async () => {
			const { hash, asked } = hashes({});
			expect(
				await evaluateRules(config([experiment({ paused: true })]), context(""), hash),
			).toEqual({
				reason: "experiment_paused",
				value: "standard",
				...decided,
			});
			expect(asked).toEqual([]);
		});

		it("leaves a null default to the SDK caller, as a holdout and a miss do", async () => {
			const unset = (rule: Experiment) => config([rule], { default_value: null });
			const held = { holdout: { id: 7, seed: "holdout-", exclusion_percentage: 100 } };
			expect(
				await evaluateRules(unset(experiment({ paused: true })), context("ada")),
			).toMatchObject({
				reason: "experiment_paused",
				value: null,
			});
			expect(await evaluateRules(unset(experiment(held)), context("ada"))).toMatchObject({
				reason: "holdout",
				value: null,
			});
			expect(
				await evaluateRules(
					unset(experiment({ rollout_percentage: 0 })),
					context("ada"),
					hashes({ rollout: 0.5 }).hash,
				),
			).toMatchObject({ reason: "rollout_miss", value: null });
		});
	});

	describe("a holdout", () => {
		it("holds out by its seed, as it is, the same people v1's holdouts did", async () => {
			// The corpus's parity row: `holdout-` + user-31 hashes to 0.0194745413007599.
			const held = (percentage: number) =>
				experiment({ holdout: { id: 7, seed: "holdout-", exclusion_percentage: percentage } });
			expect(await evaluateRules(config([held(2)]), context("user-31"))).toEqual({
				reason: "holdout",
				value: "standard",
				...decided,
				holdout_id: 7,
			});
			expect(await evaluateRules(config([held(1)]), context("user-31"))).toMatchObject({
				reason: "experiment_split",
			});
		});

		it("comes before enrolling: someone held out and outside the rollout is held out", async () => {
			const rule = experiment({
				rollout_percentage: 0,
				holdout: { id: 7, seed: "holdout-", exclusion_percentage: 50 },
			});
			const { hash, asked } = hashes({ holdout: 0.25 });
			expect(await evaluateRules(config([rule]), context("ada"), hash)).toMatchObject({
				reason: "holdout",
				holdout_id: 7,
			});
			expect(asked).toEqual(["holdout"]);
		});

		it("decides, whatever the rule does with a miss", async () => {
			const rule = experiment({
				on_rollout_miss: "continue",
				holdout: { id: 7, seed: "holdout-", exclusion_percentage: 100 },
			});
			expect(await evaluateRules(config([rule, fallback]), context("ada"))).toMatchObject({
				reason: "holdout",
			});
		});

		it("takes everyone at 100% without hashing, and at 0% only a hash of 0", async () => {
			const held = (percentage: number) =>
				experiment({ holdout: { id: 7, seed: "holdout-", exclusion_percentage: percentage } });
			const all = hashes({});
			expect(await evaluateRules(config([held(100)]), context("ada"), all.hash)).toMatchObject({
				reason: "holdout",
			});
			expect(all.asked).toEqual([]);
			const zero = (hash: number) =>
				evaluateRules(
					config([held(0)]),
					context("ada"),
					hashes({ holdout: hash, variant: 0 }).hash,
				);
			expect(await zero(0)).toMatchObject({ reason: "holdout" });
			expect(await zero(Number.MIN_VALUE)).toMatchObject({ reason: "experiment_split" });
		});

		it("holds out a hash equal to its threshold", async () => {
			const rule = experiment({
				holdout: { id: 7, seed: "holdout-", exclusion_percentage: 33.33 },
			});
			const at = (hash: number) =>
				evaluateRules(config([rule]), context("ada"), hashes({ holdout: hash, variant: 0 }).hash);
			expect(await at(33.33 / 100)).toMatchObject({ reason: "holdout" });
			expect(await at(0.33330000000000004)).toMatchObject({ reason: "experiment_split" });
		});
	});

	describe("enrolling", () => {
		it("never assigns an empty identifier: a rollout miss, before any holdout", async () => {
			const held = experiment({ holdout: { id: 7, seed: "holdout-", exclusion_percentage: 100 } });
			const { hash, asked } = hashes({});
			expect(await evaluateRules(config([held]), context(""), hash)).toEqual({
				reason: "rollout_miss",
				value: "standard",
				...decided,
			});
			expect(asked).toEqual([]);
		});

		it("enrolls its rollout's share, the same people as a rollout on the seed", async () => {
			for (const id of ["a", "b", "c", "d", "e", "f"]) {
				const enrolled = (await hash01("checkout-layout.", id, "")) <= 0.3;
				const outcome = await evaluateRules(
					config([experiment({ rollout_percentage: 30 })]),
					context(id),
				);
				expect(outcome.reason, id).toBe(enrolled ? "experiment_split" : "rollout_miss");
			}
		});

		it("takes everyone at 100% without the rollout's hash, and at 0% only a hash of 0", async () => {
			const all = hashes({ variant: 0 });
			await evaluateRules(config([experiment()]), context("ada"), all.hash);
			expect(all.asked).toEqual(["variant"]);
			const zero = (hash: number) =>
				evaluateRules(
					config([experiment({ rollout_percentage: 0 })]),
					context("ada"),
					hashes({ rollout: hash, variant: 0 }).hash,
				);
			expect(await zero(0)).toMatchObject({ reason: "experiment_split" });
			expect(await zero(Number.MIN_VALUE)).toMatchObject({ reason: "rollout_miss" });
		});

		it("leaves no trace when a miss goes on: the next rule decides, or none does", async () => {
			const missing = experiment({ rollout_percentage: 0, on_rollout_miss: "continue" });
			const { hash } = hashes({ rollout: 0.5 });
			expect(await evaluateRules(config([missing, fallback]), context("ada"), hash)).toEqual({
				reason: "targeting_match",
				value: "last",
				rule: { id: ruleId(2), rule_type: "targeted_release", index: 1 },
			});
			expect(await evaluateRules(config([missing]), context("ada"), hash)).toEqual({
				reason: "no_rule_match",
				value: "standard",
			});
		});

		it("gives the default and says why when a miss returns it", async () => {
			const missing = experiment({ rollout_percentage: 10 });
			expect(
				await evaluateRules(
					config([missing, fallback]),
					context("ada"),
					hashes({ rollout: 0.5 }).hash,
				),
			).toEqual({ reason: "rollout_miss", value: "standard", ...decided });
		});
	});

	describe("splitting", () => {
		it("splits by the seed's variant hash, as v1 split by the flag key's", async () => {
			// The corpus's parity row: seed = flag key hashes as v1 did.
			const outcome = await evaluateRules(config([experiment()]), context("user-61"));
			const hash = await hash01("checkout-layout.", "user-61", "variant");
			expect(hash).toBe(0.5698252224547713);
			expect(outcome).toEqual({
				reason: "experiment_split",
				value: "compact",
				...decided,
				variant_key: "compact",
			});
		});

		it("splits only the people it enrolls, each by the variant hash", async () => {
			const half = experiment({ rollout_percentage: 50 });
			let enrolled = 0;
			for (const id of ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"]) {
				const outcome = await evaluateRules(config([half]), context(id));
				if ((await hash01("checkout-layout.", id, "")) > 0.5) {
					expect(outcome.reason, id).toBe("rollout_miss");
					continue;
				}
				enrolled++;
				const variant = selectVariant(
					await hash01("checkout-layout.", id, "variant"),
					half.variants,
				);
				expect(outcome, id).toMatchObject({ variant_key: variant.key, value: variant.value });
			}
			expect(enrolled).toBeGreaterThan(0);
		});

		it("adds the weights up in binary64, and takes a hash on a boundary into the next", async () => {
			const quarters = experiment({
				variants: [
					{ key: "ten", weight: 10, value: "10" },
					{ key: "twenty", weight: 20, value: "20" },
					{ key: "thirty", weight: 30, value: "30" },
					{ key: "forty", weight: 40, value: "40" },
				],
			});
			const at = async (rule: Experiment, hash: number) => {
				const outcome = await evaluateRules(
					config([rule]),
					context("ada"),
					hashes({ variant: hash }).hash,
				);
				return outcome.reason === "experiment_split" ? outcome.variant_key : outcome.reason;
			};
			// The corpus's variant vectors, through the rule: 0.1 + 0.2 is 0.30000000000000004.
			expect(await at(quarters, 0.3)).toBe("twenty");
			expect(await at(quarters, 0.6)).toBe("thirty");
			expect(await at(experiment(), 0.5)).toBe("compact");
			expect(await at(experiment(), 0.49999999999999994)).toBe("control");
		});

		it("takes the last variant when the running shares fall short of the hash", async () => {
			const short = experiment({
				variants: [
					{ key: "a", weight: 1.01, value: "a" },
					{ key: "b", weight: 10.02, value: "b" },
					{ key: "c", weight: 88.97, value: "c" },
				],
			});
			for (const [rule, hash, key] of [
				[short, 0.9999999999999999, "c"],
				[experiment(), 1, "compact"],
			] as const) {
				expect(
					await evaluateRules(config([rule]), context("ada"), hashes({ variant: hash }).hash),
				).toMatchObject({ reason: "experiment_split", variant_key: key });
			}
		});

		it("gives equal-valued arms their own keys", async () => {
			const twins = experiment({
				variants: [
					{ key: "control", weight: 50, value: "same" },
					{ key: "test", weight: 50, value: "same" },
				],
			});
			const keys = new Set<string>();
			for (const id of ["a", "b", "c", "d", "e", "f", "g", "h"]) {
				const outcome = await evaluateRules(config([twins]), context(id));
				expect(outcome).toMatchObject({ reason: "experiment_split", value: "same" });
				if (outcome.reason === "experiment_split") keys.add(outcome.variant_key);
			}
			expect([...keys].sort()).toEqual(["control", "test"]);
		});

		it("gives a boolean flag's arms their booleans", async () => {
			const rule = experiment({
				variants: [
					{ key: "control", weight: 50, value: false },
					{ key: "test", weight: 50, value: true },
				],
			});
			const boolean = config([rule], { return_type: "boolean", default_value: false });
			for (const [hash, key, value] of [
				[0.25, "control", false],
				[0.75, "test", true],
			] as const) {
				expect(
					await evaluateRules(boolean, context("ada"), hashes({ variant: hash }).hash),
				).toEqual({ reason: "experiment_split", value, ...decided, variant_key: key });
			}
		});
	});
});

describe("dependencies", () => {
	const flag = (
		key: string,
		rules: Rule[],
		fields: Partial<FlagDefinition> = {},
	): FlagDefinition => ({
		id: key.length,
		key,
		active: true,
		filters: config(rules, { return_type: "boolean", default_value: false }),
		...fields,
	});
	const on = (value: boolean): Rule => ({
		id: ruleId(9),
		rule_type: "targeted_release",
		targeting: { properties: [] },
		value,
	});
	const needs = (key: string, value: boolean | string, negation = false): Rule => ({
		id: ruleId(8),
		rule_type: "targeted_release",
		targeting: {
			properties: [{ type: "flag", key, operator: "flag_evaluates_to", value, negation }],
		},
		value: true,
	});
	const evaluate = async (flags: FlagDefinition[]) => {
		const { flags: results, errors } = await evaluateFlags(
			flags,
			{ distinctId: "ada", personProperties: {}, complete: true },
			{ timezone: "UTC", now: 0, explicitExactMatching: true },
		);
		return { outcome: (key: string) => results.get(key)?.outcome, errors };
	};

	it("reads another flag's value: true, false, a string, and negated", async () => {
		const compact: Rule = { ...fallback, value: "compact" };
		const layout = flag("layout", [compact], { filters: config([compact]) });
		const { outcome } = await evaluate([
			flag("base", [on(true)]),
			layout,
			flag("if-base", [needs("base", true)]),
			flag("if-not-base", [needs("base", false)]),
			flag("if-compact", [needs("layout", "compact")]),
			flag("unless-compact", [needs("layout", "compact", true)]),
		]);
		expect(outcome("if-base")).toMatchObject({ value: true });
		expect(outcome("if-not-base")).toMatchObject({ reason: "no_rule_match" });
		expect(outcome("if-compact")).toMatchObject({ value: true });
		expect(outcome("unless-compact")).toMatchObject({ reason: "no_rule_match" });
	});

	it("reads an experiment's value, not its variant's key, and a holdout's default", async () => {
		const arms = [
			{ key: "control", weight: 0, value: "standard" },
			{ key: "test", weight: 100, value: "compact" },
		];
		const holdout = { id: 7, seed: "holdout-", exclusion_percentage: 100 };
		const { outcome } = await evaluate([
			flag("split", [experiment({ variants: arms })], {
				filters: config([experiment({ variants: arms })]),
			}),
			flag("held", [], { filters: config([experiment({ variants: arms, holdout })]) }),
			flag("if-split-compact", [needs("split", "compact")]),
			flag("if-split-test", [needs("split", "test")]),
			flag("if-held-compact", [needs("held", "compact")]),
			flag("if-held-standard", [needs("held", "standard")]),
		]);
		expect(outcome("split")).toMatchObject({ reason: "experiment_split", variant_key: "test" });
		expect(outcome("if-split-compact")).toMatchObject({ value: true });
		expect(outcome("if-split-test")).toMatchObject({ reason: "no_rule_match" });
		expect(outcome("held")).toMatchObject({ reason: "holdout", value: "standard" });
		expect(outcome("if-held-compact")).toMatchObject({ reason: "no_rule_match" });
		expect(outcome("if-held-standard")).toMatchObject({ value: true });
	});

	it("reads a flag given its caller's default as off, and an inactive one too", async () => {
		const { outcome } = await evaluate([
			flag("unset", [], { filters: config([], { return_type: "boolean", default_value: null }) }),
			flag("retired", [on(true)], { active: false }),
			flag("if-not-unset", [needs("unset", false)]),
			flag("if-not-retired", [needs("retired", false)]),
		]);
		expect(outcome("if-not-unset")).toMatchObject({ value: true });
		expect(outcome("if-not-retired")).toMatchObject({ value: true });
	});

	it("fails a flag whose dependency is missing, failed, or in a cycle, when a rule reaches it", async () => {
		const broken: Rule = {
			id: ruleId(7),
			rule_type: "targeted_release",
			targeting: { properties: [{ type: "person", key: "email", operator: "regex", value: "[" }] },
			value: true,
		};
		const { outcome, errors } = await evaluate([
			flag("orphan", [needs("gone", true)]),
			flag("broken", [broken]),
			flag("after-broken", [needs("broken", true)]),
			flag("a", [needs("b", true)]),
			flag("b", [needs("a", true)]),
			flag("decided-first", [on(true), needs("gone", true)]),
		]);
		expect(errors).toBe(true);
		expect(outcome("orphan")).toEqual({ reason: "dependency_error", dependency: "gone" });
		expect(outcome("broken")).toEqual({ reason: "error", error: "invalid_regex" });
		expect(outcome("after-broken")).toEqual({ reason: "dependency_error", dependency: "broken" });
		expect(outcome("a")).toMatchObject({ reason: "dependency_error" });
		expect(outcome("b")).toMatchObject({ reason: "dependency_error" });
		// Never reached, the missing dependency does not matter.
		expect(outcome("decided-first")).toMatchObject({ reason: "targeting_match", value: true });
	});
});

describe("a written flag's ids and seeds", () => {
	let n = 0;
	const allocate = () => `allocated-${++n}`;
	const stored: Config = config([
		experiment({ holdout: { id: 7, seed: "holdout-seed", exclusion_percentage: 5 } }),
	]);

	it("starts a rule's assignment afresh when its type changes", () => {
		const {
			rule_type: _,
			variants: __,
			experiment_id: ___,
			paused: ____,
			holdout: _____,
			...rest
		} = experiment();
		const resolved = resolveIdentity(
			config([{ ...rest, rule_type: "percentage_rollout", value: "compact" } as Rule]),
			stored,
			new Map(),
			allocate,
		);
		expect(resolved.problems).toEqual([
			expect.objectContaining({ attr: "filters.rules[0].seed", code: "invalid" }),
		]);
		const { seed: _seed, ...unseeded } = rest;
		const fresh = resolveIdentity(
			config([
				{ ...unseeded, rule_type: "percentage_rollout", value: "compact" } as unknown as Rule,
			]),
			stored,
			new Map(),
			allocate,
		);
		expect(fresh.problems).toEqual([]);
		expect((fresh.filters as Config).rules[0]).toMatchObject({
			id: ruleId(1),
			seed: /^allocated-/,
		});
	});

	it("gives a new holdout one seed, however many of the flag's rules hold it", () => {
		const { id: _, seed: __, holdout: ___, ...rule } = experiment();
		const fresh = (n: number) => ({ ...rule, holdout: { id: 9, exclusion_percentage: n } });
		const submitted = config([fresh(5), fresh(10)] as unknown as Rule[]);
		const resolved = resolveIdentity(submitted, null, new Map(), allocate);
		expect(resolved.problems).toEqual([]);
		const [first, second] = (resolved.filters as Config).rules as Experiment[];
		expect(first?.holdout?.seed).toMatch(/^allocated-/);
		expect(second?.holdout?.seed).toBe(first?.holdout?.seed);
		expect(second?.seed).not.toBe(first?.seed);
	});

	it("keeps a holdout's seed with its id, and takes the project's for another", () => {
		const moved = (holdout: Record<string, unknown>) => {
			const { seed: _, holdout: __, ...rule } = experiment();
			return resolveIdentity(
				config([{ ...rule, holdout } as unknown as Rule]),
				stored,
				new Map([[8, "project-seed"]]),
				allocate,
			);
		};
		expect((moved({ id: 7, exclusion_percentage: 10 }).filters as Config).rules[0]).toMatchObject({
			seed: "checkout-layout",
			holdout: { id: 7, seed: "holdout-seed", exclusion_percentage: 10 },
		});
		expect((moved({ id: 8, exclusion_percentage: 10 }).filters as Config).rules[0]).toMatchObject({
			holdout: { id: 8, seed: "project-seed" },
		});
		expect(moved({ id: 7, seed: "mine", exclusion_percentage: 10 }).problems).toEqual([
			expect.objectContaining({ attr: "filters.rules[0].holdout.seed" }),
		]);
	});
});
