/**
 * How flags treat a bot (API.md §5.46): every experiment its targeting
 * reaches gives it its control, unsplit and uncounted, as a visitor that
 * cannot be told apart is given; a release decides for it as for anyone.
 */

import { describe, expect, it } from "vitest";
import { evaluateFlags } from "./evaluate.ts";
import type {
	CookielessTreatmentOf,
	Experiment,
	FlagDefinition,
	Outcome,
	PercentageRollout,
	Rule,
	Subject,
	TargetedRelease,
} from "./types.ts";

const RULE = "00000000-0000-4000-8000-000000000001";
const NEXT = "00000000-0000-4000-8000-000000000002";

const experimentRule = (fields: Partial<Experiment> = {}): Experiment => ({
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
		{ key: "control", weight: 50, value: "standard" },
		{ key: "test", weight: 50, value: "compact" },
	],
	...fields,
});

const flag = (rules: Rule[], fields: Partial<FlagDefinition> = {}): FlagDefinition => ({
	id: 1,
	key: "checkout",
	active: true,
	filters: { version: 2, return_type: "string", default_value: null, rules },
	...fields,
});

async function outcomeOf(
	subject: Partial<Subject> & { distinctId: string },
	definition: FlagDefinition = flag([experimentRule()]),
	treatments?: Record<string, CookielessTreatmentOf>,
	groupTypes?: Record<string, string>,
): Promise<Outcome | undefined> {
	const { flags } = await evaluateFlags(
		[definition],
		{ personProperties: {}, complete: true, ...subject },
		{
			timezone: "UTC",
			now: 0,
			explicitExactMatching: true,
			...(treatments ? { cookielessExperiments: treatments } : {}),
			...(groupTypes ? { groupTypes } : {}),
		},
	);
	return flags.get(definition.key)?.outcome;
}

/** A visitor the experiment splits into its test variant. */
async function testVisitor(definition: FlagDefinition = flag([experimentRule()])): Promise<string> {
	for (let i = 0; i < 200; i++) {
		const outcome = await outcomeOf({ distinctId: `visitor-${i}` }, definition);
		if (outcome?.reason === "experiment_split" && outcome.variant_key === "test") {
			return `visitor-${i}`;
		}
	}
	throw new Error("no visitor in the test variant");
}

const running: Record<string, CookielessTreatmentOf> = {
	"7": { mode: "visit_days", control: "control" },
};

describe("a bot", () => {
	it("is shown a running experiment's control, unsplit, whoever its id would split into", async () => {
		const id = await testVisitor();
		const outcome = await outcomeOf({ distinctId: id, bot: true }, undefined, running);
		expect(outcome).toEqual({
			reason: "bot_control",
			value: "standard",
			rule: { id: RULE, rule_type: "experiment", index: 0 },
			experiment_id: 7,
			variant_key: "control",
		});
	});

	it("is shown the baseline a running experiment names, where it is another variant", async () => {
		const outcome = await outcomeOf({ distinctId: "anyone", bot: true }, undefined, {
			"7": { mode: "control", control: "test" },
		});
		expect(outcome).toMatchObject({ reason: "bot_control", value: "compact", variant_key: "test" });
	});

	it("is shown the variant keyed control by an experiment not running, else the first", async () => {
		const id = await testVisitor();
		expect(await outcomeOf({ distinctId: id, bot: true })).toMatchObject({
			reason: "bot_control",
			variant_key: "control",
		});
		const unnamed = flag([
			experimentRule({
				variants: [
					{ key: "old", weight: 50, value: "standard" },
					{ key: "new", weight: 50, value: "compact" },
				],
			}),
		]);
		expect(await outcomeOf({ distinctId: id, bot: true }, unnamed)).toMatchObject({
			reason: "bot_control",
			variant_key: "old",
		});
	});

	it("is shown the control by an experiment that would leave it out of its rollout or hold it out", async () => {
		const outcome = await outcomeOf(
			{ distinctId: "anyone", bot: true },
			flag([
				experimentRule({
					rollout_percentage: 0,
					holdout: { id: 3, seed: "holdout-seed", exclusion_percentage: 100 },
				}),
			]),
		);
		expect(outcome).toMatchObject({ reason: "bot_control", variant_key: "control" });
	});

	it("is shown the control before a cookieless visitor's treatment", async () => {
		const outcome = await outcomeOf(
			{ distinctId: "anyone", bot: true, cookieless: true },
			undefined,
			running,
		);
		expect(outcome).toMatchObject({ reason: "bot_control", variant_key: "control" });
	});

	it("is targeted as anyone: a rule it does not match passes it on", async () => {
		const definition = flag([
			experimentRule({
				targeting: {
					properties: [{ type: "person", key: "plan", operator: "exact", value: ["pro"] }],
				},
			}),
		]);
		expect(await outcomeOf({ distinctId: "anyone", bot: true }, definition)).toEqual({
			reason: "no_rule_match",
			value: null,
		});
		expect(
			await outcomeOf(
				{ distinctId: "anyone", bot: true, personProperties: { plan: "pro" } },
				definition,
			),
		).toMatchObject({ reason: "bot_control" });
	});

	it("is given a paused experiment's default, as anyone", async () => {
		const outcome = await outcomeOf(
			{ distinctId: "anyone", bot: true },
			flag([experimentRule({ paused: true })]),
		);
		expect(outcome).toMatchObject({ reason: "experiment_paused", value: null });
	});

	it("is shown a group experiment's control, whatever group it names", async () => {
		const definition = flag([experimentRule()], {
			filters: {
				version: 2,
				return_type: "string",
				default_value: null,
				rules: [experimentRule()],
				aggregation_group_type_index: 0,
			},
		});
		const types = { "0": "company" };
		let split: string | undefined;
		for (let i = 0; i < 200 && split === undefined; i++) {
			const outcome = await outcomeOf(
				{ distinctId: "anyone", groups: { company: `company-${i}` } },
				definition,
				undefined,
				types,
			);
			if (outcome?.reason === "experiment_split" && outcome.variant_key === "test") {
				split = `company-${i}`;
			}
		}
		const outcome = await outcomeOf(
			{ distinctId: "anyone", bot: true, groups: { company: split as string } },
			definition,
			undefined,
			types,
		);
		expect(outcome).toMatchObject({ reason: "bot_control", variant_key: "control" });
	});

	it("is given a release as anyone with its id is: a rollout is no test", async () => {
		const rollout: PercentageRollout = {
			id: RULE,
			rule_type: "percentage_rollout",
			targeting: { properties: [] },
			rollout_percentage: 50,
			on_rollout_miss: "return_default",
			assignment_algorithm: "sha1_60_v1",
			seed: "release-seed",
			value: "on",
		};
		const release: TargetedRelease = {
			id: NEXT,
			rule_type: "targeted_release",
			targeting: { properties: [] },
			value: "everyone",
		};
		for (const definition of [flag([rollout]), flag([release])]) {
			for (let i = 0; i < 20; i++) {
				const person = await outcomeOf({ distinctId: `visitor-${i}` }, definition);
				const bot = await outcomeOf({ distinctId: `visitor-${i}`, bot: true }, definition);
				expect(bot).toEqual(person);
			}
		}
	});

	it("is split as anyone where nothing says it is a bot", async () => {
		const id = await testVisitor();
		expect(await outcomeOf({ distinctId: id }, undefined, running)).toMatchObject({
			reason: "experiment_split",
			variant_key: "test",
		});
	});
});
