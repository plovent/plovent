// An experiment changed after it's made (API.md §5.39): its metrics read back
// into the form where it can say all of them and kept as they are where it
// can't; only what changed sent, with the version read; and its split the
// form's only while it's a draft.

import { describe, expect, it } from "vitest";

import type { Experiment } from "../../lib/api.ts";
import { changeOf, editOf, metricDraftOf, newSlot } from "./edit.ts";

const FUNNEL = {
	uuid: "m-1",
	type: "funnel",
	name: "Purchase",
	goal: "increase",
	steps: [{ event: "checkout started" }, { event: "purchase" }],
	fingerprint: "f1",
};
const MEAN = {
	uuid: "m-2",
	type: "mean",
	name: "Exceptions",
	goal: "decrease",
	source: { event: "$exception", math: "total" },
	fingerprint: null,
};
/** One with an action and filters: more than the form says. */
const RICH = {
	uuid: "m-3",
	type: "mean",
	name: "Revenue",
	source: { action: 4, math: "sum", math_property: "amount", properties: [] },
};

const experimentOf = (more: Partial<Record<string, unknown>> = {}) =>
	({
		id: 7,
		name: "Checkout v2",
		description: null,
		feature_flag_key: "checkout-v2",
		external: false,
		status: "draft",
		variants: [
			{ key: "control", rollout_percentage: 50 },
			{ key: "test", rollout_percentage: 50 },
		],
		rollout_percentage: 10,
		metrics: [FUNNEL],
		metrics_secondary: [MEAN, RICH],
		running_time_calculation: { minimum_detectable_effect: 30, recommended_sample_size: 4000 },
		max_duration_days: null,
		cookieless: "control",
		version: 3,
		...more,
	}) as unknown as Experiment;

describe("an experiment's metrics, read back", () => {
	it("says those the form can, each kind", () => {
		expect(metricDraftOf(FUNNEL)).toMatchObject({
			kind: "funnel",
			name: "Purchase",
			steps: ["checkout started", "purchase"],
		});
		expect(metricDraftOf(MEAN)).toMatchObject({
			kind: "mean",
			goal: "decrease",
			event: "$exception",
			math: "total",
		});
		expect(
			metricDraftOf({
				type: "retention",
				start: "exposure",
				completion: { event: "came back" },
				retention_window: { start: 0, end: 14, unit: "day" },
			}),
		).toMatchObject({ kind: "retention", event: null, completion: "came back", windowDays: "14" });
	});

	it("keeps as it is one it can't say all of", () => {
		for (const metric of [
			RICH,
			{ ...FUNNEL, steps: [{ event: "a", properties: [{ key: "x" }] }] },
			{ ...FUNNEL, breakdowns: [{ property: "$browser" }] },
			{ ...FUNNEL, conversion_window: 3 },
		]) {
			expect(metricDraftOf(metric), JSON.stringify(metric)).toBeNull();
		}
	});
});

describe("an experiment's change", () => {
	it("is nothing where nothing changed", () => {
		const experiment = experimentOf();
		expect(changeOf(editOf(experiment), experiment)).toEqual({ change: null, problems: {} });
	});

	it("sends only what changed, with the version read", () => {
		const experiment = experimentOf();
		const edit = editOf(experiment);
		edit.name = "Checkout v3";
		edit.maxDays = "42";
		edit.effect = "10";
		expect(changeOf(edit, experiment)).toEqual({
			change: {
				name: "Checkout v3",
				max_duration_days: 42,
				// Its estimate as launched is kept beside the effect.
				running_time_calculation: { minimum_detectable_effect: 10, recommended_sample_size: 4000 },
				version: 3,
			},
			problems: {},
		});
	});

	it("sends a metric changed with its uuid, and the ones it can't say as they were", () => {
		const experiment = experimentOf();
		const edit = editOf(experiment);
		const [mean, rich] = edit.secondary;
		if (!mean?.draft || !rich) throw new Error("no metrics");
		edit.secondary = [
			{ ...mean, draft: { ...mean.draft, event: "$rageclick" } },
			rich,
			newSlot("mean"),
		];
		const { change, problems } = changeOf(edit, experiment);
		// The new one has no event yet.
		expect(problems).toEqual({ "secondary.2.event": "Pick the event" });
		expect(change?.metrics).toBeUndefined();
		expect(change?.metrics_secondary?.slice(0, 2)).toEqual([
			{
				type: "mean",
				name: "Exceptions",
				goal: "decrease",
				source: { event: "$rageclick", math: "total" },
				uuid: "m-2",
			},
			RICH,
		]);
	});

	it("takes a metric out", () => {
		const experiment = experimentOf();
		const edit = editOf(experiment);
		edit.secondary = edit.secondary.slice(1);
		expect(changeOf(edit, experiment).change).toEqual({ metrics_secondary: [RICH], version: 3 });
	});

	it("changes a draft's split and its share of the traffic", () => {
		const experiment = experimentOf();
		const edit = editOf(experiment);
		edit.variants = [
			{ key: "control", share: "34" },
			{ key: "test", share: "33" },
			{ key: "test-2", share: "33" },
		];
		edit.rollout = "25";
		expect(changeOf(edit, experiment).change).toEqual({
			variants: [
				{ key: "control", rollout_percentage: 34 },
				{ key: "test", rollout_percentage: 33 },
				{ key: "test-2", rollout_percentage: 33 },
			],
			rollout_percentage: 25,
			version: 3,
		});
	});

	it("offers no split once it's launched, as the API refuses one", () => {
		const edit = editOf(experimentOf({ status: "running" }));
		expect(edit.variants).toBeNull();
		expect(edit.rollout).toBeNull();
		expect(editOf(experimentOf({ external: true })).rollout).toBeNull();
	});

	it("says what's wrong before anything is sent", () => {
		const experiment = experimentOf();
		const edit = { ...editOf(experiment), name: " ", maxDays: "400", rollout: "120" };
		expect(changeOf(edit, experiment).problems).toEqual({
			name: "Name it",
			maxDays: "1 to 365 days",
			rollout: "0 to 100",
		});
	});
});

describe("its shared metrics, holdout and statistics", () => {
	it("links a shared metric, its other links' breakdowns kept", () => {
		const experiment = experimentOf({
			saved_metrics: [
				{ id: 3, type: "secondary", breakdowns: [{ property: "$browser" }], name: "Purchases" },
			],
		});
		const edit = editOf(experiment);
		expect(edit.links).toEqual([
			{ id: 3, type: "secondary", breakdowns: [{ property: "$browser" }] },
		]);
		edit.links = [...edit.links, { id: 5, type: "primary" }];
		expect(changeOf(edit, experiment).change).toEqual({
			saved_metrics: [
				{ id: 3, type: "secondary", breakdowns: [{ property: "$browser" }] },
				{ id: 5, type: "primary" },
			],
			version: 3,
		});
	});

	it("names a draft's holdout, or none, and offers none once it's launched", () => {
		const experiment = experimentOf({ holdout_id: 2 });
		const edit = editOf(experiment);
		expect(edit.holdout).toBe("2");
		edit.holdout = "";
		expect(changeOf(edit, experiment).change).toEqual({ holdout_id: null, version: 3 });
		expect(editOf(experimentOf({ status: "running" })).holdout).toBeNull();
		expect(editOf(experimentOf({ external: true })).holdout).toBeNull();
	});

	it("reads the API's defaults where it keeps no settings", () => {
		expect(editOf(experimentOf()).stats).toEqual({
			method: "bayesian",
			ciLevel: "95",
			alpha: "0.05",
			difference: "relative",
			sequential: false,
			cuped: false,
			cupedDays: "14",
			baseline: "",
		});
	});

	it("sends the method's own settings alone, a sequential test's tuning kept", () => {
		const experiment = experimentOf({
			stats: { method: "bayesian", ci_level: 0.9, sequential_tuning_parameter: 8000 },
		});
		const edit = editOf(experiment);
		expect(edit.stats.ciLevel).toBe("90");
		edit.stats = { ...edit.stats, method: "frequentist", alpha: "0.1", sequential: true };
		expect(changeOf(edit, experiment).change).toEqual({
			stats: {
				method: "frequentist",
				alpha: 0.1,
				sequential: true,
				sequential_tuning_parameter: 8000,
			},
			version: 3,
		});
	});

	it("turns CUPED on, the lift absolute, and the baseline another variant", () => {
		const experiment = experimentOf();
		const edit = editOf(experiment);
		edit.stats = {
			...edit.stats,
			ciLevel: "97.5",
			cuped: true,
			cupedDays: "7",
			difference: "absolute",
			baseline: "test",
		};
		expect(changeOf(edit, experiment).change).toEqual({
			stats: {
				method: "bayesian",
				ci_level: 0.975,
				difference: "absolute",
				cuped: { enabled: true, lookback_days: 7 },
			},
			baseline: "test",
			version: 3,
		});
	});

	it("sends no statistics where only the baseline went back to the API's own", () => {
		const experiment = experimentOf({ baseline: "test" });
		const edit = editOf(experiment);
		edit.stats = { ...edit.stats, baseline: "" };
		expect(changeOf(edit, experiment).change).toEqual({ baseline: null, version: 3 });
	});

	it("says what's wrong with a level", () => {
		const experiment = experimentOf();
		const edit = editOf(experiment);
		edit.stats = { ...edit.stats, ciLevel: "100", cuped: true, cupedDays: "60" };
		expect(changeOf(edit, experiment).problems).toEqual({
			ciLevel: "Above 0 and below 100",
			cupedDays: "1 to 30 days",
		});
		edit.stats = { ...edit.stats, method: "frequentist", alpha: "5", cuped: false };
		expect(changeOf(edit, experiment).problems).toEqual({ alpha: "Above 0 and below 1" });
	});
});
