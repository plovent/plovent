// An experiment's form read into what it asks (API.md §5.39): the estimate
// first, from the same fields, then the experiment, on a new flag, one of
// the project's, or another service's.

import { describe, expect, it } from "vitest";

import {
	estimateOf,
	evenShares,
	experimentOf,
	newExperiment,
	newMetric,
	type Problems,
	variantsOf,
} from "./draft.ts";

const filled = () => {
	const draft = newExperiment(1);
	draft.name = "Checkout v2";
	draft.flagKey = "checkout-v2-test";
	draft.primary = { ...newMetric("funnel"), steps: ["checkout started", "purchase"] };
	draft.secondary = [{ ...newMetric("mean"), event: "$exception", goal: "decrease" }];
	draft.traffic = "/pricing";
	return draft;
};

describe("an experiment's estimate", () => {
	it("asks for its primary metric over views of the page, at its split and first rung", () => {
		const { asked, problems } = estimateOf(filled());
		expect(problems).toEqual({});
		expect(asked).toEqual({
			metric: {
				type: "funnel",
				name: "checkout started → purchase",
				goal: "increase",
				steps: [{ event: "checkout started" }, { event: "purchase" }],
			},
			traffic: {
				event: "$pageview",
				properties: [{ type: "event", key: "$pathname", operator: "exact", value: "/pricing" }],
			},
			variants: [
				{ key: "control", rollout_percentage: 50 },
				{ key: "test", rollout_percentage: 50 },
			],
			rollout_percentage: 1,
			minimum_detectable_effect: 30,
			max_duration_days: 28,
			cookieless: "control",
		});
	});

	it("needs no name, and names a flag of the project's whose calls are its traffic", () => {
		const draft = { ...filled(), name: "", flagMode: "existing" as const, traffic: "" };
		const { asked, problems } = estimateOf(draft);
		expect(problems).toEqual({});
		expect(asked.feature_flag_key).toBe("checkout-v2-test");
		expect(asked.variants).toBeUndefined();
		expect(asked.traffic).toBeUndefined();
	});
});

describe("an experiment made", () => {
	it("is a draft with its goal, its guardrail metrics and what it's sized for", () => {
		const { experiment, problems } = experimentOf(filled());
		expect(problems).toEqual({});
		expect(experiment).toMatchObject({
			name: "Checkout v2",
			feature_flag_key: "checkout-v2-test",
			rollout_percentage: 1,
			metrics_secondary: [
				{ type: "mean", goal: "decrease", source: { event: "$exception", math: "total" } },
			],
			running_time_calculation: { minimum_detectable_effect: 30 },
			max_duration_days: 28,
		});
		expect(experiment.external).toBeUndefined();
	});

	it("on another service's flag, names its variants and shares, and no rollout", () => {
		const draft = { ...filled(), flagMode: "external" as const };
		draft.variants = [
			{ key: "control", share: "80" },
			{ key: "treatment", share: "20" },
		];
		const { experiment } = experimentOf(draft);
		expect(experiment.external).toBe(true);
		expect(experiment.variants).toEqual([
			{ key: "control", rollout_percentage: 80 },
			{ key: "treatment", rollout_percentage: 20 },
		]);
		expect(experiment.rollout_percentage).toBeUndefined();
	});

	it("links shared metrics, and names a holdout only on a flag it makes", () => {
		const draft = { ...filled(), links: [{ id: 3, type: "secondary" as const }], holdout: "2" };
		const { experiment } = experimentOf(draft);
		expect(experiment.saved_metrics).toEqual([{ id: 3, type: "secondary" }]);
		expect(experiment.holdout_id).toBe(2);
		// A flag adopted keeps its own: the API refuses a holdout for it.
		const adopted = experimentOf({ ...draft, flagMode: "existing" }).experiment;
		expect(adopted.holdout_id).toBeUndefined();
		expect(experimentOf(filled()).experiment).not.toHaveProperty("saved_metrics");
	});

	it("says what's wrong, by where", () => {
		const draft = newExperiment();
		draft.variants = [
			{ key: "control", share: "50" },
			{ key: "control", share: "40" },
		];
		draft.primary = { ...newMetric("mean"), math: "sum" };
		draft.secondary = [newMetric("retention")];
		draft.maxDays = "0";
		expect(experimentOf(draft).problems).toEqual({
			name: "Name it",
			flagKey: "Letters, digits, _ and -",
			"primary.event": "Pick the event",
			"primary.property": "The property it adds up",
			"secondary.0.completion": "Pick what they come back to do",
			"variants.1.key": "Each variant once",
			variants: "The shares add up to 90, not 100",
			maxDays: "1 to 365 days",
		});
	});
});

describe("a variant added", () => {
	it("splits them all as evenly as two decimals go, adding up to 100, as the form then asks", () => {
		expect(evenShares(2)).toEqual(["50", "50"]);
		expect(evenShares(3)).toEqual(["33.34", "33.33", "33.33"]);
		expect(evenShares(7).slice(0, 2)).toEqual(["14.32", "14.28"]);
		// Every count the form takes passes its own check: none adds up to 99.99.
		for (let count = 2; count <= 20; count++) {
			const problems: Problems = {};
			variantsOf(
				evenShares(count).map((share, i) => ({ key: `v${i}`, share })),
				problems,
			);
			expect(problems, `${count} variants`).toEqual({});
		}
	});
});
