// Shared metrics and holdouts as their forms send them (API.md §5.39): a new
// one whole, a change only where something changed, and a metric the form
// can't say all of kept as it is.

import { describe, expect, it } from "vitest";

import type { Holdout, SharedMetric } from "../../lib/api.ts";
import { newMetric } from "./draft.ts";
import { holdoutDraftOf, holdoutOf, sharedMetricDraftOf, sharedMetricOf } from "./shared-draft.ts";

const sharedOf = (more: Partial<SharedMetric> = {}): SharedMetric => ({
	id: 3,
	name: "Purchases",
	description: null,
	metric: {
		uuid: "s-1",
		type: "funnel",
		name: "Purchases",
		goal: "increase",
		steps: [{ event: "purchase" }],
	},
	tags: [],
	linked_experiments: [],
	created_at: "2026-11-01T09:00:00Z",
	created_by: "oauth:me",
	updated_at: "2026-11-01T09:00:00Z",
	...more,
});

const holdout: Holdout = {
	id: 2,
	name: "Long-term",
	description: "Never sees a test",
	exclusion_percentage: 10,
	created_at: "2026-11-01T09:00:00Z",
	created_by: "oauth:me",
	updated_at: "2026-11-01T09:00:00Z",
};

describe("a shared metric", () => {
	it("is made whole, its metric named as it is where unnamed", () => {
		const draft = sharedMetricDraftOf();
		draft.name = " Purchases ";
		draft.metric = { ...newMetric(), steps: ["purchase"] };
		expect(sharedMetricOf(draft)).toEqual({
			sent: {
				name: "Purchases",
				metric: {
					type: "funnel",
					name: "Purchases",
					goal: "increase",
					steps: [{ event: "purchase" }],
				},
			},
			problems: {},
		});
	});

	it("says what's wrong before it's made", () => {
		expect(sharedMetricOf(sharedMetricDraftOf()).problems).toEqual({
			name: "Name it",
			"metric.steps": "At least one step after seeing it",
		});
	});

	it("sends only what changed: nothing, a name, then its metric", () => {
		const kept = sharedOf();
		const draft = sharedMetricDraftOf(kept);
		expect(sharedMetricOf(draft, kept)).toEqual({ sent: null, problems: {} });
		draft.name = "Paid";
		draft.description = "Checkout's end";
		expect(sharedMetricOf(draft, kept).sent).toEqual({
			name: "Paid",
			description: "Checkout's end",
		});
		draft.metric = { ...newMetric(), name: "Purchases", steps: ["checkout started", "purchase"] };
		expect(sharedMetricOf(draft, kept).sent?.metric).toEqual({
			type: "funnel",
			name: "Purchases",
			goal: "increase",
			steps: [{ event: "checkout started" }, { event: "purchase" }],
		});
	});

	it("keeps a metric it can't say all of, sending its name alone", () => {
		const kept = sharedOf({
			metric: { uuid: "s-2", type: "mean", source: { action: 4, math: "total" } },
		});
		const draft = sharedMetricDraftOf(kept);
		expect(draft.metric).toBeNull();
		draft.name = "Revenue";
		expect(sharedMetricOf(draft, kept)).toEqual({ sent: { name: "Revenue" }, problems: {} });
	});
});

describe("a holdout", () => {
	it("is made whole, 10% held out unless said", () => {
		const draft = { ...holdoutDraftOf(), name: "Long-term" };
		expect(holdoutOf(draft)).toEqual({
			sent: { name: "Long-term", exclusion_percentage: 10 },
			problems: {},
		});
	});

	it("sends only what changed, a description cleared as null", () => {
		const draft = holdoutDraftOf(holdout);
		expect(holdoutOf(draft, holdout).sent).toBeNull();
		expect(holdoutOf({ ...draft, share: "5", description: "" }, holdout).sent).toEqual({
			description: null,
			exclusion_percentage: 5,
		});
	});

	it("says what's wrong with its share", () => {
		expect(holdoutOf({ ...holdoutDraftOf(holdout), share: "120" }, holdout).problems).toEqual({
			share: "0 to 100",
		});
	});
});
