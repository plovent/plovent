// A flag's form read into the Rules v2 config the API takes (FLAGS.md §5):
// a new flag's rule, a kept rule's id going back with it, a split's weights,
// conditions by their operators, and what the form says is wrong.

import { describe, expect, it } from "vitest";

import type { FlagObject } from "../../lib/api.ts";
import { draftOf, flagChangeOf, flagRequestOf, newCondition, newFlag, newRule } from "./draft.ts";

const KEPT: FlagObject = {
	id: 7,
	key: "checkout-v2",
	name: "Checkout v2",
	active: true,
	version: 4,
	evaluation_runtime: "all",
	evaluation_contexts: [],
	created_at: "2026-11-01T09:00:00Z",
	updated_at: "2026-11-02T09:00:00Z",
	created_by: "oauth:u1",
	filters: {
		version: 2,
		return_type: "string",
		default_value: null,
		rules: [
			{
				id: "0190f3c4-5d6e-7f80-9a1b-2c3d4e5f6a7b",
				rule_type: "experiment",
				targeting: {
					properties: [{ type: "person", key: "email", operator: "icontains", value: "@acme.com" }],
				},
				rollout_percentage: 10,
				on_rollout_miss: "return_default",
				assignment_algorithm: "sha1_60_v1",
				seed: "seed-1",
				experiment_id: 3,
				paused: false,
				variants: [
					{ key: "control", weight: 50, value: "control" },
					{ key: "test", weight: 50, value: "blue" },
				],
			},
		],
	},
};

describe("a new flag", () => {
	it("is on/off, off for everyone until widened: one rule giving 0% true", () => {
		const { flag, problems } = flagRequestOf({
			...newFlag(),
			key: "checkout-v2",
			name: "Checkout",
		});
		expect(problems).toEqual({});
		expect(flag).toEqual({
			key: "checkout-v2",
			name: "Checkout",
			active: true,
			evaluation_runtime: "all",
			filters: {
				version: 2,
				return_type: "boolean",
				default_value: false,
				rules: [
					{
						rule_type: "percentage_rollout",
						targeting: { properties: [] },
						rollout_percentage: 0,
						on_rollout_miss: "return_default",
						value: true,
					},
				],
			},
		});
	});

	it("says what's wrong, by where, before the API is asked", () => {
		const draft = newFlag();
		draft.key = "no spaces";
		draft.rules = [
			{ ...newRule("boolean"), rollout: "101" },
			{
				...newRule("boolean", "targeted_release"),
				conditions: [{ ...newCondition(), key: "" }],
				value: "maybe",
			},
		];
		expect(flagRequestOf(draft).problems).toEqual({
			key: "Letters, digits, _ and -",
			"rules.0.rollout": "0 to 100, at most two decimals",
			"rules.1.value": "True or false",
			"rules.1.conditions.0.key": "A property",
			"rules.1.conditions.0.value": "A value",
		});
		expect(flagRequestOf({ ...newFlag(), key: "local" }).problems.key).toContain("local");
	});

	it("reads conditions by their operators: lists, numbers, sets, cohorts and other flags", () => {
		const draft = newFlag();
		draft.key = "k";
		draft.rules = [
			{
				...newRule("boolean", "targeted_release"),
				conditions: [
					{ ...newCondition(), key: "plan", value: "pro, team" },
					{ ...newCondition(), key: "age", operator: "gte", value: "18" },
					{ ...newCondition(), key: "email", operator: "is_set", negation: true },
					{ ...newCondition(), type: "cohort", operator: "is_not", value: "4" },
					{ ...newCondition(), type: "flag", key: "beta", value: "true" },
					{ ...newCondition(), type: "group", key: "tier", value: "gold", groupType: "1" },
				],
			},
		];
		const { flag, problems } = flagRequestOf(draft);
		expect(problems).toEqual({});
		const [rule] = (flag.filters?.rules ?? []) as Array<{ targeting: { properties: unknown[] } }>;
		expect(rule?.targeting.properties).toEqual([
			{ type: "person", key: "plan", operator: "exact", value: ["pro", "team"] },
			{ type: "person", key: "age", operator: "gte", value: 18 },
			{ type: "person", key: "email", operator: "is_set", value: "is_set", negation: true },
			{ type: "cohort", key: "id", value: 4, operator: "not_in" },
			{ type: "flag", key: "beta", operator: "flag_evaluates_to", value: true },
			{ type: "group", key: "tier", operator: "exact", value: "gold", group_type_index: 1 },
		]);
	});

	it("splits between variants whose weights add up to 100, a new split taking an experiment id", () => {
		const draft = { ...newFlag(), key: "color", returnType: "string" as const, defaultValue: "" };
		draft.rules = [{ ...newRule("string", "experiment") }];
		const { flag } = flagRequestOf(draft);
		expect(flag.filters?.default_value).toBeNull();
		expect(flag.filters?.rules[0]).toMatchObject({
			rule_type: "experiment",
			experiment_id: 1,
			paused: false,
			rollout_percentage: 100,
			variants: [
				{ key: "control", weight: 50, value: "control" },
				{ key: "test", weight: 50, value: "test" },
			],
		});
		const split = newRule("string", "experiment");
		split.variants = [
			{ key: "control", weight: "50", value: "" },
			{ key: "test", weight: "40", value: "" },
		];
		const uneven = { ...draft, rules: [split] };
		expect(flagRequestOf(uneven).problems["rules.0.variants"]).toBe(
			"The weights add up to 90, not 100",
		);
	});
});

describe("a kept flag changed", () => {
	/** KEPT with its one rule's conditions these. */
	const keptWith = (properties: unknown[]): FlagObject =>
		({
			...KEPT,
			filters: {
				...KEPT.filters,
				rules: [{ ...(KEPT.filters.rules[0] as object), targeting: { properties } }],
			},
		}) as FlagObject;
	const sentBack = (
		flag: FlagObject,
		edit: (draft: ReturnType<typeof draftOf>) => void = () => {},
	) => {
		const draft = draftOf(flag);
		edit(draft);
		const { change, problems } = flagChangeOf(draft, flag.version);
		expect(problems).toEqual({});
		const [rule] = (change.filters?.rules ?? []) as Array<{ targeting: { properties: unknown[] } }>;
		return rule?.targeting.properties ?? [];
	};

	it("keeps a cohort condition's sense: its negation said as the operator it makes", () => {
		// `in` negated is `not in` (packages/flags' evaluate.ts): shown so, and sent back so.
		const negated = keptWith([
			{ type: "cohort", key: "id", value: 4, operator: "in", negation: true },
		]);
		expect(draftOf(negated).rules[0]?.conditions[0]).toMatchObject({
			operator: "is_not",
			negation: false,
		});
		expect(sentBack(negated)).toEqual([
			{ type: "cohort", key: "id", value: 4, operator: "not_in" },
		]);
		const twice = keptWith([
			{ type: "cohort", key: "id", value: 4, operator: "not_in", negation: true },
		]);
		expect(sentBack(twice)).toEqual([{ type: "cohort", key: "id", value: 4, operator: "in" }]);
	});

	it("sends a kept condition's value back as it was, a comma in it or not, until it's edited", () => {
		const kept = keptWith([
			{ type: "person", key: "company", operator: "exact", value: "Acme, Inc." },
			{ type: "person", key: "plan", operator: "exact", value: ["pro", "team"] },
			{ type: "person", key: "seats", operator: "exact", value: 5 },
		]);
		expect(sentBack(kept)).toEqual([
			{ type: "person", key: "company", operator: "exact", value: "Acme, Inc." },
			{ type: "person", key: "plan", operator: "exact", value: ["pro", "team"] },
			{ type: "person", key: "seats", operator: "exact", value: 5 },
		]);
		// Typed anew, a comma makes a list, as in a new condition.
		const edited = sentBack(kept, (draft) => {
			const condition = draft.rules[0]?.conditions[0];
			if (condition) condition.value = "Acme, Initech";
		});
		expect(edited[0]).toEqual({
			type: "person",
			key: "company",
			operator: "exact",
			value: ["Acme", "Initech"],
		});
		// Another operator reads the text for itself.
		const contains = sentBack(kept, (draft) => {
			const condition = draft.rules[0]?.conditions[1];
			if (condition) condition.operator = "icontains";
		});
		expect(contains[1]).toEqual({
			type: "person",
			key: "plan",
			operator: "icontains",
			value: "pro, team",
		});
	});

	it("sends its rules back with their ids, as it was at its version", () => {
		const draft = draftOf(KEPT);
		expect(draft.rules[0]?.variants[0]?.value).toBe("");
		expect(draft.rules[0]?.variants[1]?.value).toBe("blue");
		draft.rules = draft.rules.map((rule) => ({ ...rule, rollout: "25" }));
		const { change, problems } = flagChangeOf(draft, KEPT.version);
		expect(problems).toEqual({});
		expect(change.expected_version).toBe(4);
		expect(change.filters?.rules[0]).toEqual({
			id: "0190f3c4-5d6e-7f80-9a1b-2c3d4e5f6a7b",
			rule_type: "experiment",
			targeting: {
				properties: [{ type: "person", key: "email", operator: "icontains", value: "@acme.com" }],
			},
			rollout_percentage: 25,
			on_rollout_miss: "return_default",
			experiment_id: 3,
			paused: false,
			variants: [
				{ key: "control", weight: 50, value: "control" },
				{ key: "test", weight: 50, value: "blue" },
			],
		});
	});

	it("makes a rule whose kind changed a new one, without its id", () => {
		const draft = draftOf(KEPT);
		draft.rules[0] = {
			...newRule("string", "targeted_release"),
			kept: KEPT.filters.rules[0] as never,
		};
		draft.rules[0].value = "blue";
		const rule = flagChangeOf(draft, 4).change.filters?.rules[0];
		expect(rule).toEqual({
			rule_type: "targeted_release",
			targeting: { properties: [] },
			value: "blue",
		});
	});
});
