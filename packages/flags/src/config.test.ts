/**
 * An experiment rule as the writer checks it: the Rules v2 registry's
 * semantic constraints, with its own examples where it gives them, and what
 * the config schema says of an experiment (FLAGS.md §5). The contract's
 * config fixtures, in `corpus.test.ts`, cover the rest.
 */

import { describe, expect, it } from "vitest";
import { checkConfig } from "./config.ts";

const experiment = (fields: Record<string, unknown> = {}) => ({
	id: "44444444-4444-4444-8444-444444444444",
	rule_type: "experiment",
	targeting: { properties: [] },
	experiment_id: 42,
	paused: false,
	rollout_percentage: 100,
	on_rollout_miss: "continue",
	assignment_algorithm: "sha1_60_v1",
	seed: "experiment-preview",
	variants: [
		{ key: "control", weight: 50, value: "standard" },
		{ key: "test", weight: 50, value: "compact" },
	],
	...fields,
});

const problems = (rule: Record<string, unknown>) =>
	checkConfig({
		version: 2,
		return_type: "string",
		default_value: null,
		rules: [rule],
	}).problems.map(({ code, attr }) => ({ code, attr }));

const weights = (...values: number[]) =>
	experiment({
		variants: values.map((weight, i) => ({ key: `arm_${i}`, weight, value: `v${i}` })),
	});

describe("an experiment rule, as written", () => {
	it("is accepted as the contract has it", () => {
		expect(problems(experiment())).toEqual([]);
		expect(
			problems(
				experiment({
					assign_by: "person",
					holdout: { id: 7, seed: "holdout-", exclusion_percentage: 5 },
				}),
			),
		).toEqual([]);
	});

	it("keeps its variant keys unique", () => {
		const twice = experiment({
			variants: [
				{ key: "control", weight: 50, value: "standard" },
				{ key: "control", weight: 50, value: "compact" },
			],
		});
		expect(problems(twice)).toEqual([
			{ code: "not_unique", attr: "filters.rules[0].variants[1].key" },
		]);
	});

	it("weights its variants to exactly 100, in hundredths: the registry's own examples", () => {
		expect(problems(weights(33.33, 33.33, 33.34))).toEqual([]);
		expect(problems(weights(33.33, 33.33, 33.33))).toEqual([
			{ code: "invalid", attr: "filters.rules[0].variants" },
		]);
		// Weights that add up to 100 in hundredths, though not in binary64.
		expect(problems(weights(1.01, 10.02, 88.97))).toEqual([]);
	});

	it("writes a weight and a holdout's share with at most two decimal places", () => {
		expect(problems(weights(33.333, 66.667))).toEqual([
			{ code: "invalid", attr: "filters.rules[0].variants[0].weight" },
			{ code: "invalid", attr: "filters.rules[0].variants[1].weight" },
		]);
		const holdout = (exclusion_percentage: number) =>
			problems(experiment({ holdout: { id: 7, seed: "holdout-", exclusion_percentage } }));
		expect(holdout(12.5)).toEqual([]);
		expect(holdout(12.345)).toEqual([
			{ code: "invalid", attr: "filters.rules[0].holdout.exclusion_percentage" },
		]);
		expect(holdout(101)).toEqual([
			{ code: "invalid", attr: "filters.rules[0].holdout.exclusion_percentage" },
		]);
	});

	it("names its experiment and its holdout by integers", () => {
		for (const experiment_id of [1.5, "42", null]) {
			expect(problems(experiment({ experiment_id }))).toEqual([
				{ code: "invalid", attr: "filters.rules[0].experiment_id" },
			]);
		}
		expect(
			problems(experiment({ holdout: { id: "7", seed: "holdout-", exclusion_percentage: 5 } })),
		).toEqual([{ code: "invalid", attr: "filters.rules[0].holdout.id" }]);
	});

	it("has no value of its own: its variants carry the values, of the flag's type", () => {
		expect(problems(experiment({ value: "compact" }))).toEqual([
			{ code: "unknown_field", attr: "filters.rules[0].value" },
		]);
		const empty = experiment({
			variants: [
				{ key: "control", weight: 50, value: "" },
				{ key: "test", weight: 50, value: true },
			],
		});
		expect(problems(empty)).toEqual([
			{ code: "invalid", attr: "filters.rules[0].variants[0].value" },
			{ code: "invalid", attr: "filters.rules[0].variants[1].value" },
		]);
	});

	it("keeps its holdout to the contract's three fields", () => {
		const holdout = { id: 7, seed: "holdout-", exclusion_percentage: 5, name: "Q3" };
		expect(problems(experiment({ holdout }))).toEqual([
			{ code: "unknown_field", attr: "filters.rules[0].holdout.name" },
		]);
	});

	it("assigns people, and nothing else", () => {
		expect(problems(experiment({ assign_by: "device" }))).toEqual([
			{ code: "invalid", attr: "filters.rules[0].assign_by" },
		]);
	});
});
