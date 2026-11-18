// Bandits kept and updated (API.md §5.59; `@plovent/flags`' `bandit.ts`),
// held to one set of cases twice: the project's FlagsDO, on Durable Object
// SQLite in workerd, and the in-memory store the API's own tests stand on.
// A draft takes its settings; launch writes the opening version to its
// rule; an update writes a version as the system's change, read by `/flags`
// and a site's own feed alike, each visitor kept on the version their id
// was made under; a cut variant is retired; a person pauses it; an end
// stops its updates, and a reset drops its versions.

import { env } from "cloudflare:workers";
import { idPrefixOf } from "@plovent/query";
import {
	type ActivityNote,
	answerFrom,
	answerLocally,
	BANDIT_PRINCIPAL,
	definitionsOf,
	type FlagStore,
	type FlagsAsk,
	forgetDefinitions,
	localFeed,
	MemoryFlagStore,
	objectFlagStore,
	type PointSteps,
	readLocalFeed,
	runPoints,
} from "@plovent/flags";
import { describe, expect, it } from "vitest";

let projects = 0;

const stores: [string, () => FlagStore][] = [
	["FlagsDO", () => objectFlagStore(env.FLAGS, `bandits${++projects}x${Math.random()}`)],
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

/** A UUIDv7 made at `ms`. */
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

/** The answer an update's question gets: each arm's matured units and mean by version. */
const answerWith = (arms: Record<string, [number, number]>) => ({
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
			})),
		},
	},
});

/** The deployment an update asks through: every question answered as given, priced at nothing. */
function kitOf(answer: unknown, asked: unknown[] = []) {
	return {
		ask: async (question: unknown) => {
			asked.push(question);
			return answer;
		},
		price: async () => 0,
		emit: async () => undefined,
		dailyBytes: 1e12,
		zone: "UTC",
	};
}

async function madeBandit(store: FlagStore, bandit: Record<string, unknown> = {}) {
	const made = await store.experiments({
		op: "create",
		fields: {
			name: "Hero",
			feature_flag_key: "hero",
			variants: [
				{ key: "control", rollout_percentage: 25 },
				{ key: "a", rollout_percentage: 25 },
				{ key: "b", rollout_percentage: 25 },
				{ key: "c", rollout_percentage: 25 },
			],
			metrics: [{ type: "funnel", steps: [{ event: "purchase" }] }],
			bandit,
		},
		by: "tok_a",
		now: START,
		note: PERSON,
	});
	if (!("read" in made)) throw new Error(JSON.stringify(made));
	return made.read.experiment.id;
}

for (const [name, open] of stores) {
	describe(`a bandit, in ${name}`, () => {
		it("takes its settings as a draft, refuses what it cannot be, and opens its split as it launches", async () => {
			const store = open();
			const refused = await store.experiments({
				op: "create",
				fields: {
					name: "Two",
					feature_flag_key: "two",
					variants: [
						{ key: "control", rollout_percentage: 50 },
						{ key: "test", rollout_percentage: 50 },
					],
					bandit: {},
				},
				by: "tok_a",
				now: START,
			});
			expect(refused).toMatchObject({ refused: { status: 400, problems: [{ attr: "bandit" }] } });
			const id = await madeBandit(store, { control_share: 10 });
			const launched = await store.experiments({
				op: "lifecycle",
				id,
				change: { action: "launch" },
				now: START + HOUR,
				note: PERSON,
			});
			if (!launched || !("read" in launched)) throw new Error(JSON.stringify(launched));
			const { experiment, flag } = launched.read;
			expect(experiment.bandit?.versions).toEqual([
				{ version: 1, from: null, at: START + HOUR, weights: [10, 30, 30, 30], reason: "opening" },
			]);
			expect(experiment.bandit?.next_at).toBe(START + 2 * HOUR);
			const rule = flag?.filters.rules[0];
			expect(rule?.rule_type === "experiment" && rule.variants.map((one) => one.weight)).toEqual([
				10, 30, 30, 30,
			]);
			expect(experiment.snapshot?.variants.map((one) => one.weight)).toEqual([10, 30, 30, 30]);
			// Once launched, its settings are a draft's; only `paused` changes.
			const changed = await store.experiments({
				op: "update",
				id,
				fields: { bandit: { control_share: 20 } },
				now: START + 2 * HOUR,
			});
			expect(changed).toMatchObject({ refused: { status: 400 } });
			const paused = await store.experiments({
				op: "update",
				id,
				fields: { bandit: { paused: true } },
				now: START + 2 * HOUR,
			});
			if (!paused || !("read" in paused)) throw new Error(JSON.stringify(paused));
			expect(paused.read.experiment.bandit?.paused).toBe(true);
			// Paused, no update is due.
			const due = await store.experiments({
				op: "bandits_due",
				now: START + 3 * HOUR,
				project: "p",
			});
			expect(due.due).toEqual([]);
		});

		it("refuses to launch where its first primary metric is no mean or conversion", async () => {
			const store = open();
			const made = await store.experiments({
				op: "create",
				fields: {
					name: "Ratio",
					feature_flag_key: "ratio",
					variants: [
						{ key: "control", rollout_percentage: 34 },
						{ key: "a", rollout_percentage: 33 },
						{ key: "b", rollout_percentage: 33 },
					],
					metrics: [
						{
							type: "ratio",
							numerator: { event: "purchase", math: "sum", property: "amount" },
							denominator: { event: "$pageview" },
						},
					],
					bandit: {},
				},
				by: "tok_a",
				now: START,
			});
			if (!("read" in made)) throw new Error(JSON.stringify(made));
			const launched = await store.experiments({
				op: "lifecycle",
				id: made.read.experiment.id,
				change: { action: "launch" },
				now: START + HOUR,
			});
			expect(launched).toMatchObject({ refused: { status: 400, problems: [{ attr: "metrics" }] } });
		});

		it("burns in, then writes a version as the system's, read by `/flags` and a site's feed alike, each visitor kept", async () => {
			const store = open();
			const id = await madeBandit(store);
			await store.experiments({
				op: "lifecycle",
				id,
				change: { action: "launch" },
				now: START,
				note: PERSON,
			});
			const project = `bandit-${Math.random()}`;
			const early = idAt(START + HOUR, 1);
			// Due an hour on, it burns in: under a day old.
			const due = await store.experiments({ op: "bandits_due", now: START + HOUR, project });
			expect(due.due.map((one) => one.experiment_id)).toEqual([id]);
			const asked: unknown[] = [];
			const strong = answerWith({
				control: [5_000, 0.1],
				a: [5_000, 0.1],
				b: [5_000, 0.14],
				c: [5_000, 0.09],
			});
			await runPoints(
				steps,
				store,
				kitOf(strong, asked),
				{ project, experimentId: id, day: "", as_of: START + HOUR, bandit: { at: START + HOUR } },
				"i1",
				() => START + HOUR,
			);
			let read = await store.experiments({ op: "get", id });
			expect(read?.experiment.bandit?.last?.outcome).toBe("burn_in");
			expect(read?.experiment.bandit?.versions).toHaveLength(1);
			// Its question: the first primary metric in its hour window, the matured alone, by version.
			expect(asked[0]).toMatchObject({
				kind: "experiment",
				only_matured: true,
				metric: { conversion_window: { value: 1, unit: "hour" } },
				bandit_epochs: [{ from: null, weights: [25, 25, 25, 25] }],
			});
			// A day on: Thompson's split, b capped at twice its share.
			const now = START + DAY + HOUR;
			await runPoints(
				steps,
				store,
				kitOf(strong),
				{ project, experimentId: id, day: "", as_of: now, bandit: { at: now } },
				"i2",
				() => now,
			);
			read = await store.experiments({ op: "get", id });
			const versions = read?.experiment.bandit?.versions ?? [];
			expect(versions).toHaveLength(2);
			expect(versions[1]).toMatchObject({ version: 2, from: now + 15 * 60_000, reason: "update" });
			expect(versions[1]?.weights[0]).toBe(25);
			expect(versions[1]?.weights[2]).toBe(50);
			const rule = read?.flag?.filters.rules[0];
			expect(rule?.rule_type === "experiment" && rule.variants[2]?.weight).toBe(50);
			// Recorded as the bandit's: the system's, never a guardrail's.
			const listed = await store.activity({
				op: "list",
				query: { scope: "Experiment", item_id: String(id), limit: 10 },
			});
			const entry = listed.entries.find((one) => one.activity === "reweighted");
			expect(entry?.principal).toEqual(BANDIT_PRINCIPAL);
			expect(entry?.template).toBe("system");
			// `/flags` and a site's feed split each id by its version: the early one as it was.
			await forgetDefinitions(project);
			const definitions = await definitionsOf(store, project, now + HOUR);
			expect(definitions.bandits?.[String(id)]?.versions.map((one) => one.version)).toEqual([1, 2]);
			const feed = readLocalFeed(
				JSON.parse(
					JSON.stringify(
						localFeed(definitions, {
							id: "p",
							timezone: "UTC",
							weekStart: "monday",
							consent: { required: false, unknown_country: false },
						}),
					),
				),
			);
			if (!feed) throw new Error("feed unread");
			const counts = { early: {} as Record<string, number>, late: {} as Record<string, number> };
			for (let i = 0; i < 400; i++) {
				for (const [when, made] of [
					["early", START + HOUR],
					["late", now + HOUR],
				] as const) {
					const ask = askOf(idAt(made, i));
					const served = (await answerFrom(ask, null, definitions, port, now + HOUR)).flags.get(
						"hero",
					);
					const local = (await answerLocally(feed, ask, null, {}, now + HOUR)).flags.get("hero");
					expect(local?.outcome).toEqual(served?.outcome);
					const outcome = served?.outcome;
					if (outcome?.reason !== "experiment_split") throw new Error(JSON.stringify(outcome));
					expect(outcome.weights_version).toBe(when === "early" ? 1 : 2);
					counts[when][outcome.variant_key] = (counts[when][outcome.variant_key] ?? 0) + 1;
				}
			}
			// The early ones even, the late ones by version 2's weights.
			expect(counts.early.b).toBeLessThan(140);
			expect(counts.late.b).toBeGreaterThan(160);
			const first = (await answerFrom(askOf(early), null, definitions, port, now + HOUR)).flags.get(
				"hero",
			)?.outcome;
			expect(first && "weights_version" in first ? first.weights_version : null).toBe(1);
		});

		it("writes nothing from a plan the experiment changed under while its question was asked", async () => {
			const store = open();
			const id = await madeBandit(store);
			await store.experiments({ op: "lifecycle", id, change: { action: "launch" }, now: START });
			const strong = answerWith({
				control: [5_000, 0.1],
				a: [5_000, 0.1],
				b: [5_000, 0.14],
				c: [5_000, 0.09],
			});
			// Burning in, an update writes no version, only what it came to: not where a cut came
			// while it asked.
			const early = START + HOUR;
			await runPoints(
				steps,
				store,
				{
					...kitOf(strong),
					ask: async () => {
						await store.experiments({
							op: "lifecycle",
							id,
							change: { action: "cut_variants", variant_keys: ["c"], reason: "Errors rose." },
							now: early,
						});
						return strong;
					},
				},
				{ project: "p", experimentId: id, day: "", as_of: early, bandit: { at: early } },
				"i0",
				() => early,
			);
			expect((await store.experiments({ op: "get", id }))?.experiment.bandit?.last).toBeNull();
			// Reset and launched again while the update's question ran: its plan was the old run's.
			const relaunch = {
				...kitOf(strong),
				ask: async () => {
					for (const action of ["end", "reset", "launch"] as const) {
						await store.experiments({ op: "lifecycle", id, change: { action }, now: START + DAY });
					}
					return strong;
				},
			};
			const now = START + DAY + HOUR;
			await runPoints(
				steps,
				store,
				relaunch,
				{ project: "p", experimentId: id, day: "", as_of: now, bandit: { at: now } },
				"i1",
				() => now,
			);
			let read = await store.experiments({ op: "get", id });
			expect(read?.experiment.bandit?.versions.map((one) => one.reason)).toEqual(["opening"]);
			expect(read?.experiment.bandit?.last).toBeNull();
			// A guardrail's cut while it ran: refused too, and the next update reads it.
			const cutting = {
				...kitOf(strong),
				ask: async () => {
					await store.experiments({
						op: "lifecycle",
						id,
						change: { action: "cut_variants", variant_keys: ["b"], reason: "Errors rose." },
						now: START + 3 * DAY,
					});
					return strong;
				},
			};
			const later = START + 3 * DAY + HOUR;
			await runPoints(
				steps,
				store,
				cutting,
				{ project: "p", experimentId: id, day: "", as_of: later, bandit: { at: later } },
				"i2",
				() => later,
			);
			read = await store.experiments({ op: "get", id });
			expect(read?.experiment.bandit?.versions).toHaveLength(1);
			const next = later + HOUR;
			await runPoints(
				steps,
				store,
				kitOf(strong),
				{ project: "p", experimentId: id, day: "", as_of: next, bandit: { at: next } },
				"i3",
				() => next,
			);
			read = await store.experiments({ op: "get", id });
			const last = read?.experiment.bandit?.versions.at(-1);
			expect(last).toMatchObject({ version: 2 });
			expect(last?.weights[2]).toBe(0);
		});

		it("retires a variant its guardrails cut from the next version, the control's share kept", async () => {
			const store = open();
			const id = await madeBandit(store);
			await store.experiments({ op: "lifecycle", id, change: { action: "launch" }, now: START });
			await store.experiments({
				op: "lifecycle",
				id,
				change: { action: "cut_variants", variant_keys: ["c"], reason: "Errors rose." },
				now: START + 2 * HOUR,
			});
			const answer = answerWith({ control: [50, 0.1], a: [50, 0.1], b: [50, 0.1] });
			await runPoints(
				steps,
				store,
				kitOf(answer),
				{ project: "p", experimentId: id, day: "", as_of: START + 3 * HOUR, bandit: { at: 0 } },
				"i",
				() => START + 3 * HOUR,
			);
			const read = await store.experiments({ op: "get", id });
			const last = read?.experiment.bandit?.versions.at(-1);
			expect(last).toMatchObject({ version: 2, reason: "retired" });
			expect(last?.weights).toEqual([25, 37.5, 37.5, 0]);
		});

		it("stops its updates as it ends, keeps its versions for its people, and drops them as it is reset", async () => {
			const store = open();
			const id = await madeBandit(store);
			await store.experiments({ op: "lifecycle", id, change: { action: "launch" }, now: START });
			const ended = await store.experiments({
				op: "lifecycle",
				id,
				change: { action: "end" },
				now: START + DAY,
			});
			if (!ended || !("read" in ended)) throw new Error(JSON.stringify(ended));
			expect(ended.read.experiment.bandit?.next_at).toBeNull();
			const due = await store.experiments({
				op: "bandits_due",
				now: START + 2 * DAY,
				project: "p",
			});
			expect(due.due).toEqual([]);
			const project = `ended-${Math.random()}`;
			expect(
				(await definitionsOf(store, project, START + 2 * DAY)).bandits?.[String(id)],
			).toBeDefined();
			const reset = await store.experiments({
				op: "lifecycle",
				id,
				change: { action: "reset" },
				now: START + 3 * DAY,
			});
			if (!reset || !("read" in reset)) throw new Error(JSON.stringify(reset));
			expect(reset.read.experiment.bandit?.versions).toEqual([]);
			await forgetDefinitions(project);
			expect((await definitionsOf(store, project, START + 4 * DAY)).bandits).toBeUndefined();
		});
	});
}
