// Guardrails kept with each write and checked (API.md §5.45; `@plovent/flags`'
// `guardrails.ts`), held to one set of cases twice: the project's FlagsDO, on
// Durable Object SQLite in workerd, and the in-memory store the API's own
// tests stand on. A widening starts a watch in the same write; a check's
// breach puts the change back through the store's own write, once.

import { env } from "cloudflare:workers";
import {
	type ActivityNote,
	answerFrom,
	answerLocally,
	definitionsOf,
	type FlagStore,
	forgetDefinitions,
	type FlagsAsk,
	GUARDRAIL_ROLLBACK_EVENT,
	type GuardrailRun,
	type Lifecycle,
	localFeed,
	MemoryFlagStore,
	objectFlagStore,
	type PointSteps,
	readLocalFeed,
	runGuardrailCheck,
} from "@plovent/flags";
import { describe, expect, it } from "vitest";

let projects = 0;

const stores: [string, () => FlagStore][] = [
	["FlagsDO", () => objectFlagStore(env.FLAGS, `guardrails${++projects}x${Math.random()}`)],
	["MemoryFlagStore", () => new MemoryFlagStore()],
];

const MINUTE = 60_000;

const askOf = (distinctId: string): FlagsAsk => ({
	token: null,
	distinctId,
	personProperties: {},
	groups: {},
	groupProperties: {},
	disableFlags: false,
	geoipDisable: true,
});
const START = Date.parse("2026-10-08T12:00:00Z");

const oneRule = (rollout: number) => ({
	version: 2,
	return_type: "boolean",
	default_value: false,
	rules: [
		{
			rule_type: "percentage_rollout",
			targeting: { properties: [] },
			rollout_percentage: rollout,
			on_rollout_miss: "return_default",
			value: true,
		},
	],
});

const PERSON: ActivityNote = {
	principal: { id: "tok_a", label: "a person" },
	template: "editor",
	limited: false,
	via: "api",
};
const AGENT: ActivityNote = {
	principal: { id: "oauth:u1", label: "an assistant" },
	template: "agent",
	limited: true,
	via: "mcp",
	tool: "create_flag",
};

const steps: PointSteps = {
	do: (_name, _config, run) => run(),
};

/** A breach: those served fail far more than those the rollout missed. */
const breaching = {
	kind: "experiment",
	results: {
		baseline: { key: "not_served", number_of_samples: 900, validation_failures: [] },
		variant_results: [
			{
				key: "true",
				number_of_samples: 900,
				significant: true,
				delta: 0.8,
				p_value: 0.0001,
				validation_failures: [],
			},
		],
	},
};

function kitOf() {
	const emitted: string[] = [];
	return {
		emitted,
		ask: async () => breaching,
		price: async () => 1,
		emit: async (event: { event: string }) => {
			emitted.push(event.event);
		},
		dailyBytes: 1_000_000_000,
		zone: "UTC",
	};
}

describe.each(stores)("%s", (_name, open) => {
	it("watches an agent's widening from its write, and puts it back on a breach, once", async () => {
		const store = open();
		const guardrails = store.guardrails?.bind(store);
		if (!guardrails) throw new Error("no guardrails");
		const made = await store.create("beta", { filters: oneRule(1) }, "oauth:u1", START, {
			note: AGENT,
		});
		if (!("flag" in made)) throw new Error(JSON.stringify(made));
		const item = String(made.flag.id);
		const status = await guardrails({ op: "status", scope: "FeatureFlag", item_id: item });
		expect(status.watch).toMatchObject({
			status: "watching",
			limited: true,
			next_check_at: START + 15 * MINUTE,
		});
		expect(await guardrails({ op: "due", now: START + 14 * MINUTE })).toEqual([]);
		const due = await guardrails({ op: "due", now: START + 15 * MINUTE });
		expect(due).toHaveLength(1);

		const kit = kitOf();
		const run = due[0] as GuardrailRun & { instance: string };
		const now = () => START + 16 * MINUTE;
		await runGuardrailCheck(steps, store as never, kit, run, run.instance, now);
		expect((await store.get("beta"))?.active).toBe(false);
		const { entries } = await store.activity({
			op: "list",
			query: { scope: "FeatureFlag", item_id: item, limit: 5 },
		});
		expect(entries.map((entry) => [entry.activity, entry.principal.id])).toEqual([
			["disabled", "system"],
			["created", "oauth:u1"],
		]);
		expect(kit.emitted).toEqual([GUARDRAIL_ROLLBACK_EVENT]);

		// Tried again: nothing more.
		await runGuardrailCheck(steps, store as never, kit, run, run.instance, now);
		const again = await store.activity({
			op: "list",
			query: { scope: "FeatureFlag", item_id: item, limit: 5 },
		});
		expect(again.entries).toHaveLength(2);
		expect(kit.emitted).toHaveLength(1);
		const ended = await guardrails({ op: "status", scope: "FeatureFlag", item_id: item });
		expect(ended.watch).toMatchObject({
			status: "rolled_back",
			rollback: { action: "turned_off", entry: entries[0]?.id },
		});
	});

	it("returns a person's flag opened to agents to where it was before an agent widened it, where the project watches agents' widenings alone", async () => {
		const store = open();
		// Every credential's widening is watched unless the project says (2026-11-14): here agents' alone.
		await store.changeProjectSettings({ guardrails: { full_access: false } }, START);
		const made = await store.create("gamma", { filters: oneRule(5) }, "tok_a", START, {
			note: PERSON,
		});
		if (!("flag" in made)) throw new Error(JSON.stringify(made));
		// As the narrow write sets a rollout: the same rule, its share alone changed.
		const rule = made.flag.filters.rules[0] as unknown as Record<string, unknown>;
		const widened = await store.update(
			"gamma",
			{ filters: { ...made.flag.filters, rules: [{ ...rule, rollout_percentage: 10 }] } as never },
			START + MINUTE,
			{ note: { ...AGENT, activity: "rolled_out" } },
		);
		expect(widened && "flag" in widened).toBe(true);
		const due = await store.guardrails?.({ op: "due", now: START + 16 * MINUTE });
		const run = (due ?? [])[0] as GuardrailRun & { instance: string };
		await runGuardrailCheck(
			steps,
			store as never,
			kitOf(),
			run,
			run.instance,
			() => START + 17 * MINUTE,
		);
		const flag = await store.get("gamma");
		if (!flag) throw new Error("the flag is gone");
		expect(flag.active).toBe(true);
		expect((flag.filters.rules[0] as { rollout_percentage: number }).rollout_percentage).toBe(5);
	});

	it("stops at a person's change, and puts nothing back over it", async () => {
		const store = open();
		const made = await store.create("delta", { filters: oneRule(1) }, "oauth:u1", START, {
			note: AGENT,
		});
		if (!("flag" in made)) throw new Error(JSON.stringify(made));
		const due = (await store.guardrails?.({ op: "due", now: START + 15 * MINUTE })) ?? [];
		await store.update("delta", { name: "Delta" }, START + 15 * MINUTE + 1, { note: PERSON });
		const kit = kitOf();
		const run = due[0] as GuardrailRun & { instance: string };
		await runGuardrailCheck(
			steps,
			store as never,
			kit,
			run,
			run.instance,
			() => START + 16 * MINUTE,
		);
		expect((await store.get("delta"))?.active).toBe(true);
		expect(kit.emitted).toEqual([]);
		const status = await store.guardrails?.({
			op: "status",
			scope: "FeatureFlag",
			item_id: String(made.flag.id),
		});
		expect(status?.watch?.status).toBe("stopped");
	});
});

/** Targeting for some people: Rules v2. */
const someone = {
	version: 2,
	return_type: "boolean",
	default_value: false,
	rules: [
		{
			rule_type: "targeted_release",
			value: true,
			targeting: {
				properties: [{ key: "email", type: "person", value: "a@b.com", operator: "exact" }],
			},
		},
	],
};

describe.each(stores)("%s, every flag's owner", (_name, open) => {
	it("stops a survey whose flag an agent's launch widened, its flags off with it", async () => {
		const store = open();
		const made = await store.createSurvey(
			{ name: "Pulse", type: "popover", targeting_flag_filters: someone },
			"oauth:u1",
			START,
			{ note: AGENT },
		);
		if (!("survey" in made)) throw new Error(JSON.stringify(made));
		await store.surveyLifecycle(made.survey.id, "launch", START + MINUTE, { note: AGENT });
		const due = (await store.guardrails?.({ op: "due", now: START + 16 * MINUTE })) ?? [];
		expect(due).toHaveLength(2);
		for (const run of due as (GuardrailRun & { instance: string })[]) {
			await runGuardrailCheck(
				steps,
				store as never,
				kitOf(),
				run,
				run.instance,
				() => START + 17 * MINUTE,
			);
		}
		expect((await store.getSurvey(made.survey.id))?.end_date).toBe(START + 17 * MINUTE);
		const flags = (await store.list()).flags.filter((flag) =>
			[made.survey.targeting_flag_id, made.survey.internal_targeting_flag_id].includes(flag.id),
		);
		expect(flags.map((flag) => flag.active)).toEqual([false, false]);
		const { entries } = await store.activity({
			op: "list",
			query: { scope: "FeatureFlag", item_id: String(made.survey.targeting_flag_id), limit: 1 },
		});
		expect(entries[0]).toMatchObject({
			activity: "disabled",
			principal: { id: "system", label: "Plovent guardrails" },
			links: { owner: `survey/${made.survey.id}` },
		});
	});

	it("turns off an early access feature's flag an agent's stage move widened, its stage kept", async () => {
		const store = open();
		const made = await store.createFeature(
			{ name: "Turbo", description: "Faster.", stage: "concept" },
			"oauth:u1",
			START,
			{ note: AGENT },
		);
		if (!("feature" in made)) throw new Error(JSON.stringify(made));
		await store.updateFeature(made.feature.id, { stage: "beta" }, "oauth:u1", START + MINUTE, {
			note: AGENT,
		});
		const due = (await store.guardrails?.({ op: "due", now: START + 16 * MINUTE })) ?? [];
		expect(due).toHaveLength(1);
		const run = due[0] as GuardrailRun & { instance: string };
		await runGuardrailCheck(
			steps,
			store as never,
			kitOf(),
			run,
			run.instance,
			() => START + 17 * MINUTE,
		);
		const flag = (await store.list()).flags.find((one) => one.id === made.feature.feature_flag_id);
		expect(flag?.active).toBe(false);
		expect((await store.getFeature(made.feature.id))?.stage).toBe("beta");
	});

	it("cuts a person's experiment's breaching variant alone, kept and read by evaluation, its run watched on", async () => {
		const store = open();
		const made = await store.experiments({
			op: "create",
			fields: {
				name: "Pricing",
				feature_flag_key: "pricing",
				variants: [
					{ key: "control", rollout_percentage: 34 },
					{ key: "b", rollout_percentage: 33 },
					{ key: "c", rollout_percentage: 33 },
				],
			},
			by: "tok_a",
			now: START,
			note: PERSON,
		});
		if (!("read" in made)) throw new Error(JSON.stringify(made));
		const id = made.read.experiment.id;
		await store.experiments({
			op: "lifecycle",
			id,
			change: { action: "launch" },
			now: START + MINUTE,
			note: PERSON,
		});
		const due = (await store.guardrails?.({ op: "due", now: START + 16 * MINUTE })) ?? [];
		expect(due).toHaveLength(1);
		const run = due[0] as GuardrailRun & { instance: string };
		const emitted: string[] = [];
		await runGuardrailCheck(
			steps,
			store as never,
			{
				...kitOf(),
				emit: async (event: { event: string }) => {
					emitted.push(event.event);
				},
				ask: async () => ({
					kind: "experiment",
					results: {
						baseline: { key: "control", number_of_samples: 900, validation_failures: [] },
						variant_results: [
							{
								key: "b",
								number_of_samples: 900,
								significant: true,
								delta: 0.8,
								p_value: 0.0001,
								validation_failures: [],
							},
							{
								key: "c",
								number_of_samples: 900,
								significant: false,
								delta: 0,
								p_value: 0.9,
								validation_failures: [],
							},
						],
					},
				}),
			},
			run,
			run.instance,
			() => START + 17 * MINUTE,
		);
		const read = await store.experiments({ op: "get", id });
		expect(read?.experiment.cut_variants?.map((one) => one.key)).toEqual(["b"]);
		expect(Object.values((await store.list()).cookielessExperiments ?? {})).toEqual([
			{ mode: "control", control: "control", cut: ["b"] },
		]);
		const status = await store.guardrails?.({
			op: "status",
			scope: "Experiment",
			item_id: String(id),
		});
		expect(status?.watch).toMatchObject({
			status: "watching",
			whole_run: true,
			cuts: [{ variant: "b" }],
			rollback: { action: "cut", variants: ["b"] },
		});
		expect(emitted).toEqual([GUARDRAIL_ROLLBACK_EVENT]);
	});

	it("keeps a cut variant shown the control once its experiment ends unshipped, to `/flags` and a site's own feed", async () => {
		const store = open();
		const made = await store.experiments({
			op: "create",
			fields: {
				name: "Pricing",
				feature_flag_key: "pricing",
				variants: [
					{ key: "control", rollout_percentage: 34 },
					{ key: "b", rollout_percentage: 33 },
					{ key: "c", rollout_percentage: 33 },
				],
			},
			by: "tok_a",
			now: START,
			note: PERSON,
		});
		if (!("read" in made)) throw new Error(JSON.stringify(made));
		const id = made.read.experiment.id;
		const life = (change: Lifecycle, at: number) =>
			store.experiments({ op: "lifecycle", id, change, now: at, note: PERSON });
		await life({ action: "launch" }, START + MINUTE);
		await life(
			{ action: "cut_variants", variant_keys: ["b"], reason: "Purchases fell." },
			START + 2 * MINUTE,
		);
		const ended = await life({ action: "end" }, START + 3 * MINUTE);
		if (!ended || !("read" in ended)) throw new Error(JSON.stringify(ended));
		// As `/flags`, the edge and a site's feed read them: the project's definitions.
		const project = `ended-cut-${Math.random()}`;
		const listed = await definitionsOf(store, project, START + 4 * MINUTE);
		// Its run's treatment is gone with its run, cookieless visitors split as after any end.
		expect(listed.cookielessExperiments ?? {}).toEqual({});
		const port = {
			person: async () => null,
			group: async () => null,
			timezone: "UTC",
			geoip: {},
		};
		const feed = readLocalFeed(
			JSON.parse(
				JSON.stringify(
					localFeed(listed, {
						id: "p",
						timezone: "UTC",
						weekStart: "monday",
						consent: { required: false, unknown_country: false },
					}),
				),
			),
		);
		if (!feed) throw new Error("feed unread");
		let seen = 0;
		for (let i = 0; i < 120; i++) {
			const ask = askOf(`visitor-${i}`);
			const served = (await answerFrom(ask, null, listed, port, START + 4 * MINUTE)).flags.get(
				"pricing",
			);
			const local = (await answerLocally(feed, ask, null, {}, START + 4 * MINUTE)).flags.get(
				"pricing",
			);
			expect(local?.outcome).toEqual(served?.outcome);
			const outcome = served?.outcome;
			// No one is shown b again: its share sees the control, unsplit, the rest as they were.
			expect(outcome && "variant_key" in outcome ? outcome.variant_key : null).not.toBe("b");
			if (outcome?.reason === "arm_cut") seen++;
		}
		expect(seen).toBeGreaterThan(20);
		// A person's restore puts it back, ended or not.
		await life(
			{ action: "restore_variants", variant_keys: ["b"], by: "a person" },
			START + 5 * MINUTE,
		);
		await forgetDefinitions(project);
		const restored = await definitionsOf(store, project, START + 6 * MINUTE);
		const back = await Promise.all(
			Array.from({ length: 120 }, (_, i) =>
				answerFrom(askOf(`visitor-${i}`), null, restored, port, START + 6 * MINUTE),
			),
		);
		expect(
			back.some((one) => {
				const outcome = one.flags.get("pricing")?.outcome;
				return outcome && "variant_key" in outcome && outcome.variant_key === "b";
			}),
		).toBe(true);
	});
});
