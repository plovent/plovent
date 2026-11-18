// Optimizers kept and run (API.md §5.59's optimizer; `@plovent/flags`'
// `optimizer.ts`, internal-plan E2), held to one set of cases twice: the
// project's FlagsDO, on Durable Object SQLite in workerd, and the in-memory
// store the API's own tests stand on. A slot experiment's draft takes its
// settings; launch makes its variants its arms; a candidate waits in its
// rule at no one's share; an arm added opens a version, only new visitors
// split into it; an update past an arm's protection strikes a loser and
// drops it at three, cut as the guardrails cut, the system's change; and a
// reset forgets its arms.

import { env } from "cloudflare:workers";
import { idPrefixOf } from "@plovent/query";
import {
	type ActivityNote,
	answerFrom,
	BANDIT_PRINCIPAL,
	definitionsOf,
	type FlagStore,
	type FlagsAsk,
	forgetDefinitions,
	MemoryFlagStore,
	objectFlagStore,
	OPTIMIZER,
	type PointSteps,
	runPoints,
} from "@plovent/flags";
import { describe, expect, it } from "vitest";

let projects = 0;

const stores: [string, () => FlagStore][] = [
	["FlagsDO", () => objectFlagStore(env.FLAGS, `optimizers${++projects}x${Math.random()}`)],
	["MemoryFlagStore", () => new MemoryFlagStore()],
];

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const START = Date.parse("2026-11-02T00:00:00Z");

const PERSON: ActivityNote = {
	principal: { id: "tok_a", label: "a person" },
	template: "editor",
	limited: false,
	via: "api",
};

const steps: PointSteps = { do: (_name, _config, run) => run() };

const idAt = (ms: number, n: number) =>
	`${idPrefixOf(ms)}-7000-8000-${n.toString(16).padStart(12, "0")}`;

const askOf = (distinctId: string): FlagsAsk => ({
	token: null,
	distinctId,
	personProperties: {},
	groups: {},
	groupProperties: {},
	disableFlags: false,
	geoipDisable: true,
});

const port = { person: async () => null, group: async () => null, timezone: "UTC", geoip: {} };

const props = (headline: string) => ({ slot: "hero", v: 1, schema: "s", props: { headline } });

/** An update's answer: each arm's matured units and mean, and each test arm's lifetime against the control. */
const answerWith = (arms: Record<string, [number, number]>) => {
	const control = arms.control as [number, number];
	return {
		kind: "experiment",
		results: {
			bandit: {
				arms: Object.entries(arms).map(([key, [draws, mean]]) => ({
					key,
					units: draws,
					draws,
					stratified: mean,
					variance: (mean * (1 - mean)) / draws,
					pooled: mean,
					vs_control:
						key === "control"
							? null
							: {
									control: control[1],
									arm: mean,
									variance:
										(mean * (1 - mean)) / draws + (control[1] * (1 - control[1])) / control[0],
									strata: 1,
								},
				})),
			},
		},
	};
};

const kitOf = (answer: unknown) => ({
	ask: async () => answer,
	price: async () => 0,
	emit: async () => undefined,
	dailyBytes: 1e12,
	zone: "UTC",
});

async function madeOptimizer(store: FlagStore, optimizer: Record<string, unknown> = {}) {
	const made = await store.experiments({
		op: "create",
		fields: {
			name: "Hero",
			type: "slot",
			slot: "hero",
			feature_flag_key: "slot-hero",
			variants: [
				{ key: "control", rollout_percentage: 34, value: { slot: "hero" } },
				{ key: "a", rollout_percentage: 33, value: props("Ship today") },
				{ key: "b", rollout_percentage: 33, value: props("Ship now") },
			],
			metrics: [{ type: "funnel", steps: [{ event: "purchase" }] }],
			bandit: { control_share: 10, cadence: "daily", optimizer },
		},
		by: "tok_a",
		now: START,
		note: PERSON,
	});
	if (!("read" in made)) throw new Error(JSON.stringify(made));
	return made.read.experiment.id;
}

for (const [name, open] of stores) {
	describe(`an optimizer, in ${name}`, () => {
		it("is a slot experiment's, held to its arms' most, and launches its variants as its arms", async () => {
			const store = open();
			const product = await store.experiments({
				op: "create",
				fields: {
					name: "Product",
					feature_flag_key: "product",
					variants: [
						{ key: "control", rollout_percentage: 34 },
						{ key: "a", rollout_percentage: 33 },
						{ key: "b", rollout_percentage: 33 },
					],
					bandit: { optimizer: {} },
				},
				by: "tok_a",
				now: START,
			});
			expect(product).toMatchObject({
				refused: { status: 400, problems: [{ attr: "bandit.optimizer" }] },
			});
			const id = await madeOptimizer(store, { max_arms: 4 });
			// A draft's variants past its most are refused, however they come.
			const crowded = await store.experiments({
				op: "update",
				id,
				fields: {
					variants: [
						{ key: "control", rollout_percentage: 25, value: { slot: "hero" } },
						{ key: "a", rollout_percentage: 25, value: props("Ship today") },
						{ key: "b", rollout_percentage: 25, value: props("Ship now") },
						{ key: "c", rollout_percentage: 25, value: props("Ship") },
						{ key: "d", rollout_percentage: 0, value: props("Go") },
					],
				},
				now: START,
			});
			expect(crowded).toMatchObject({
				refused: { status: 400, problems: [{ attr: "bandit.optimizer.max_arms" }] },
			});
			const launched = await store.experiments({
				op: "lifecycle",
				id,
				change: { action: "launch" },
				now: START,
				note: PERSON,
			});
			if (!launched || !("read" in launched)) throw new Error(JSON.stringify(launched));
			const optimizer = launched.read.experiment.bandit?.optimizer;
			expect(optimizer?.max_arms).toBe(4);
			expect(optimizer?.arms.map((arm) => [arm.key, arm.state, arm.entered_version])).toEqual([
				["a", "live", 1],
				["b", "live", 1],
			]);
		});

		it("keeps a candidate at no one's share, adds it as a version only new visitors reach, one a week", async () => {
			const store = open();
			const id = await madeOptimizer(store);
			await store.experiments({ op: "lifecycle", id, change: { action: "launch" }, now: START });
			// A live arm's key is never a candidate's.
			const reused = await store.experiments({
				op: "lifecycle",
				id,
				change: { action: "optimizer_candidate", variant_key: "a", value: props("Again") },
				now: START + HOUR,
			});
			expect(reused).toMatchObject({ refused: { status: 400, problems: [{ attr: "variant" }] } });
			const proposed = await store.experiments({
				op: "lifecycle",
				id,
				change: { action: "optimizer_candidate", variant_key: "c", value: props("Ship it") },
				now: START + HOUR,
				note: PERSON,
			});
			if (!proposed || !("read" in proposed)) throw new Error(JSON.stringify(proposed));
			let rule = proposed.read.flag?.filters.rules[0];
			expect(
				rule?.rule_type === "experiment" && rule.variants.map((one) => [one.key, one.weight]),
			).toEqual([
				["control", 10],
				["a", 45],
				["b", 45],
				["c", 0],
			]);
			expect(proposed.read.experiment.bandit?.versions).toHaveLength(1);
			expect(proposed.read.experiment.bandit?.optimizer?.arms.at(-1)).toMatchObject({
				key: "c",
				state: "candidate",
			});
			const added = await store.experiments({
				op: "lifecycle",
				id,
				change: { action: "add_arm", variant_key: "c", prior: { key: "c", lift: 0.1, n: 5 } },
				now: START + 2 * HOUR,
				note: PERSON,
			});
			if (!added || !("read" in added)) throw new Error(JSON.stringify(added));
			const bandit = added.read.experiment.bandit;
			expect(bandit?.versions.at(-1)).toMatchObject({
				version: 2,
				reason: "added",
				added: "c",
				from: START + 2 * HOUR + 15 * 60_000,
				weights: [10, 30, 30, 30],
			});
			expect(bandit?.priors).toEqual([{ key: "c", lift: 0.1, n: 5 }]);
			expect(bandit?.optimizer).toMatchObject({ last_added_at: START + 2 * HOUR });
			rule = added.read.flag?.filters.rules[0];
			expect(rule?.rule_type === "experiment" && rule.variants.map((one) => one.weight)).toEqual([
				10, 30, 30, 30,
			]);
			// One a week: the next candidate waits.
			await store.experiments({
				op: "lifecycle",
				id,
				change: { action: "optimizer_candidate", variant_key: "d", value: props("Go") },
				now: START + 3 * HOUR,
			});
			const soon = await store.experiments({
				op: "lifecycle",
				id,
				change: { action: "add_arm", variant_key: "d" },
				now: START + 3 * HOUR,
			});
			expect(soon).toMatchObject({
				refused: { problems: [{ detail: expect.stringMatching(/One arm enters a week/u) }] },
			});
			// Those made before version 2 never see c; those after, its share.
			const project = `optimizer-${Math.random()}`;
			await forgetDefinitions(project);
			const at = START + DAY;
			const definitions = await definitionsOf(store, project, at);
			const counts = { early: 0, late: 0 };
			for (let i = 0; i < 300; i++) {
				for (const [when, made] of [
					["early", START + HOUR],
					["late", START + 3 * HOUR],
				] as const) {
					const outcome = (
						await answerFrom(askOf(idAt(made, i)), null, definitions, port, at)
					).flags.get("slot-hero")?.outcome;
					if (outcome?.reason !== "experiment_split") throw new Error(JSON.stringify(outcome));
					if (outcome.variant_key === "c") counts[when]++;
					expect(outcome.variant_key).not.toBe("d");
				}
			}
			expect(counts.early).toBe(0);
			expect(counts.late).toBeGreaterThan(60);
		});

		it("turns triage's priors to its metric's direction where less is better, at launch and as an arm enters", async () => {
			const store = open();
			const id = await madeOptimizer(store);
			const lowered = await store.experiments({
				op: "update",
				id,
				fields: {
					metrics: [{ type: "funnel", steps: [{ event: "refund_requested" }], goal: "decrease" }],
				} as never,
				now: START,
			});
			if (!lowered || !("read" in lowered)) throw new Error(JSON.stringify(lowered));
			// Triage says `a` is likely better: fewer refunds, so its rate's prior sits below the control's.
			const launched = await store.experiments({
				op: "lifecycle",
				id,
				change: { action: "launch", triage_priors: { a: { lift: 0.05, n: 4 } } },
				now: START,
			});
			if (!launched || !("read" in launched)) throw new Error(JSON.stringify(launched));
			expect(launched.read.experiment.bandit?.priors).toEqual([{ key: "a", lift: -0.05, n: 4 }]);
			await store.experiments({
				op: "lifecycle",
				id,
				change: { action: "optimizer_candidate", variant_key: "c", value: props("Ship it") },
				now: START + HOUR,
			});
			const added = await store.experiments({
				op: "lifecycle",
				id,
				change: { action: "add_arm", variant_key: "c", prior: { key: "c", lift: -0.05, n: 3 } },
				now: START + 2 * HOUR,
			});
			if (!added || !("read" in added)) throw new Error(JSON.stringify(added));
			expect(added.read.experiment.bandit?.priors).toEqual([
				{ key: "a", lift: -0.05, n: 4 },
				{ key: "c", lift: 0.05, n: 3 },
			]);
		});

		it("strikes a loser past its protection at each update and drops it at three, cut as the system's change", async () => {
			const store = open();
			const id = await madeOptimizer(store);
			await store.experiments({ op: "lifecycle", id, change: { action: "launch" }, now: START });
			// Both under the control, as close to each other as to leave each a chance of being the best:
			// only its lifetime against the control strikes them; b, the worse, drops, a stays.
			const losing = answerWith({ control: [4_000, 0.1], a: [4_000, 0.075], b: [4_000, 0.072] });
			const strikes: number[] = [];
			for (const day of [4, 6, 7, 8]) {
				const now = START + day * DAY;
				await runPoints(
					steps,
					store,
					kitOf(losing),
					{ project: "p", experimentId: id, day: "", as_of: now, bandit: { at: now } },
					`i${day}`,
					() => now,
				);
				const read = await store.experiments({ op: "get", id });
				const b = read?.experiment.bandit?.optimizer?.arms.find((arm) => arm.key === "b");
				strikes.push(b?.strikes ?? -1);
			}
			// Day 4 inside its protection; days 6, 7 and 8 three strikes, the third dropping it.
			expect(strikes).toEqual([0, 1, 2, OPTIMIZER.strikes]);
			const read = await store.experiments({ op: "get", id });
			const experiment = read?.experiment;
			expect(experiment?.bandit?.optimizer?.arms.find((arm) => arm.key === "b")).toMatchObject({
				state: "dropped",
				dropped_at: START + 8 * DAY,
				reason: expect.stringMatching(/Dropped by its optimizer/u),
			});
			expect(experiment?.bandit?.versions.at(-1)).toMatchObject({
				reason: "dropped",
				dropped: ["b"],
				weights: [10, 90, 0],
			});
			expect(experiment?.bandit?.optimizer?.arms.find((arm) => arm.key === "a")).toMatchObject({
				state: "live",
				strikes: OPTIMIZER.strikes,
			});
			expect(experiment?.cut_variants).toEqual([
				expect.objectContaining({ key: "b", at: START + 8 * DAY, restored_at: null }),
			]);
			const listed = await store.activity({
				op: "list",
				query: { scope: "Experiment", item_id: String(id), limit: 20 },
			});
			const entries = listed.entries.filter((one) => one.principal?.id === BANDIT_PRINCIPAL.id);
			expect(entries.length).toBeGreaterThan(0);
			// Its people see the control now, as a cut variant's do.
			const project = `dropped-${Math.random()}`;
			await forgetDefinitions(project);
			const definitions = await definitionsOf(store, project, START + 9 * DAY);
			for (let i = 0; i < 100; i++) {
				const outcome = (
					await answerFrom(askOf(idAt(START + HOUR, i)), null, definitions, port, START + 9 * DAY)
				).flags.get("slot-hero")?.outcome;
				expect(outcome && "variant_key" in outcome ? outcome.variant_key : null).not.toBe("b");
			}
		});

		it("keeps an update's strikes where it writes no version", async () => {
			const store = open();
			const id = await madeOptimizer(store);
			await store.experiments({ op: "lifecycle", id, change: { action: "launch" }, now: START });
			const kept = await store.experiments({
				op: "bandit_step",
				id,
				step: { at: START + 6 * DAY, outcome: "unchanged", detail: "No weight would move." },
				next_at: START + 7 * DAY,
				stats: { b: { strikes: 2, p_control: 0.01, p_best: 0.2, units: 900 } },
			});
			expect(kept).toBe(true);
			const read = await store.experiments({ op: "get", id });
			expect(read?.experiment.bandit?.optimizer?.arms.find((arm) => arm.key === "b")).toMatchObject(
				{
					strikes: 2,
					p_control: 0.01,
					units: 900,
				},
			);
			expect(read?.experiment.bandit?.versions).toHaveLength(1);
		});

		it("forgets its arms as it is reset", async () => {
			const store = open();
			const id = await madeOptimizer(store);
			await store.experiments({ op: "lifecycle", id, change: { action: "launch" }, now: START });
			const reset = await store.experiments({
				op: "lifecycle",
				id,
				change: { action: "reset" },
				now: START + DAY,
			});
			if (!reset || !("read" in reset)) throw new Error(JSON.stringify(reset));
			expect(reset.read.experiment.bandit?.optimizer).toEqual({
				max_arms: 6,
				arms: [],
				last_added_at: null,
			});
		});
	});
}
