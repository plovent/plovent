/**
 * A guardrail on a windowed metric (API.md §5.18, §5.45): its question reads
 * only the exposed whose window has passed (`only_matured`), whatever the
 * experiment's results read, so a variant that only hurries or slows its
 * outcomes is never rolled back as worse; a metric without one, and the
 * exceptions, as before. A ship's soak against the global holdout likewise.
 */

import { describe, expect, it } from "vitest";
import { changedHoldout } from "./globalholdout.ts";
import { GUARDRAIL_DEFAULTS, hasMaturityWindow, planGuardrails } from "./guardrails.ts";
import type { MetricDoc, StoredExperiment } from "./experiments.ts";
import type { StoredFlag } from "./store.ts";
import type { Experiment } from "./types.ts";

const DAY = 86_400_000;
const NOW = Date.parse("2026-11-14T12:00:00Z");
const RULE = "00000000-0000-4000-8000-000000000001";

const rule: Experiment = {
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
		{ key: "control", weight: 50, value: "control" },
		{ key: "test", weight: 50, value: "test" },
	],
};

const flag = {
	id: 1,
	key: "checkout",
	name: "",
	active: true,
	deleted: false,
	version: 2,
	evaluation_runtime: "all",
	evaluation_contexts: [],
	created_at: NOW - 3 * DAY,
	updated_at: NOW - 3 * DAY,
	created_by: "admin",
	filters: { version: 2, return_type: "string", default_value: null, rules: [rule] },
} as unknown as StoredFlag;

const PURCHASES_IN_A_WEEK: MetricDoc = {
	uuid: "purchases",
	name: "Purchases",
	type: "mean",
	source: { event: "purchase" },
	conversion_window: { value: 7, unit: "day" },
};
const PAGEVIEWS: MetricDoc = {
	uuid: "pageviews",
	name: "Page views",
	type: "mean",
	source: { event: "$pageview" },
};
const RETURNED: MetricDoc = {
	uuid: "returned",
	name: "Returned",
	type: "retention",
	start: "exposure",
	completion: { event: "$pageview" },
	retention_window: { start: 1, end: 7, unit: "day" },
};

function experiment(over: Partial<StoredExperiment> = {}): StoredExperiment {
	return {
		id: 7,
		type: "product",
		name: "Checkout",
		description: null,
		feature_flag_id: 1,
		feature_flag_key: "checkout",
		flag_rule_id: RULE,
		external: false,
		external_variants: null,
		aggregation_group_type_index: null,
		web_variants: null,
		holdout_id: null,
		start_date: NOW - 3 * DAY,
		end_date: null,
		archived: false,
		deleted: false,
		conclusion: null,
		conclusion_comment: null,
		metrics: [PURCHASES_IN_A_WEEK],
		metrics_secondary: [PAGEVIEWS, RETURNED],
		saved_metrics: [],
		primary_metrics_ordered_uuids: null,
		secondary_metrics_ordered_uuids: null,
		excluded_variants: null,
		exposure: null,
		activation: null,
		multiple_variants: "exclude",
		filter_test_accounts: false,
		stats: {},
		baseline: null,
		only_matured: false,
		exposure_cohort: null,
		tags: [],
		snapshot: {
			experiment_id: 7,
			variants: rule.variants,
			rollout_percentage: 100,
			holdout: null,
			aggregation_group_type_index: null,
		},
		version: 3,
		created_at: NOW - 4 * DAY,
		created_by: "admin",
		updated_at: NOW - 3 * DAY,
		...over,
	} as StoredExperiment;
}

const storeOf = (e: StoredExperiment) =>
	({
		experiments: async () => ({ experiment: e, flag, saved: [], holdout: null }),
		list: async () => ({ flags: [flag] }),
	}) as unknown as Parameters<typeof planGuardrails>[0];

const watch = (over: Record<string, unknown> = {}) =>
	({
		scope: "Experiment",
		item_id: "7",
		item_key: "Checkout",
		whole_run: true,
		metrics_at: null,
		last_increase_at: NOW - 3 * DAY,
		started_at: NOW - 3 * DAY,
		...over,
	}) as unknown as Parameters<typeof planGuardrails>[1];

describe("a guardrail on a windowed metric", () => {
	it("tells a metric with a window from one without", () => {
		expect(hasMaturityWindow(PURCHASES_IN_A_WEEK)).toBe(true);
		expect(hasMaturityWindow(PAGEVIEWS)).toBe(false);
		expect(hasMaturityWindow(RETURNED)).toBe(true);
		// A retention whose window ends where it starts has nothing to wait for; its conversion
		// window is its start's, which maturity ignores, as PostHog's does.
		expect(
			hasMaturityWindow({
				...RETURNED,
				retention_window: { start: 0, end: 0, unit: "day" },
				conversion_window: { value: 1, unit: "day" },
			}),
		).toBe(false);
	});

	it("asks it of the matured alone, and a metric without one, and the exceptions, of everyone", async () => {
		const plan = await planGuardrails(
			storeOf(experiment()),
			watch(),
			{ alerts: [], metrics: ["pageviews", "returned"] } as never,
			{ ...GUARDRAIL_DEFAULTS, primary: true },
			1,
			NOW,
			"UTC",
		);
		const asked = Object.fromEntries(
			(plan?.asks ?? []).map((ask) => [ask.id ?? ask.kind, ask.question.only_matured ?? false]),
		);
		expect(asked).toEqual({
			purchases: true,
			pageviews: false,
			returned: true,
			exceptions: false,
		});
	});

	it("asks it of the matured alone whatever the experiment's results read", async () => {
		const plan = await planGuardrails(
			storeOf(experiment({ only_matured: true })),
			watch(),
			{ alerts: [], metrics: ["pageviews"] } as never,
			{ ...GUARDRAIL_DEFAULTS, primary: true },
			1,
			NOW,
			"UTC",
		);
		const primary = plan?.asks.find((ask) => ask.kind === "primary");
		expect(primary?.question.only_matured).toBe(true);
		// The experiment's own setting carries to the rest, as its results read them.
		expect(plan?.asks.find((ask) => ask.id === "pageviews")?.question.only_matured).toBe(true);
	});

	it("asks a ship's soak of the matured alone, against the global holdout", async () => {
		const shippedAt = NOW - DAY;
		const holdout = changedHoldout(null, {}, NOW - 10 * DAY, "seed", "admin");
		const plan = await planGuardrails(
			storeOf(
				experiment({
					end_date: shippedAt,
					soak: { variant: "test", started_at: shippedAt, ends_at: shippedAt + 7 * DAY },
				}),
			),
			watch({ phase: "soak", last_increase_at: shippedAt }),
			{ alerts: [] } as never,
			{ ...GUARDRAIL_DEFAULTS, primary: true, holdout },
			1,
			NOW,
			"UTC",
		);
		expect(plan?.asks.map((ask) => [ask.kind, ask.question.only_matured ?? false])).toEqual([
			["primary", true],
			["exceptions", false],
		]);
	});
});

describe("a bandit's guardrails", () => {
	it("check its split by the exposures' versions at every check, each against its own weights (§5.59)", async () => {
		const bandit = {
			control_share: 50,
			attribution_hours: 1,
			cadence: "auto" as const,
			paused: false,
			priors: [],
			versions: [
				{
					version: 1,
					from: null,
					at: NOW - 3 * DAY,
					weights: [50, 50],
					reason: "opening" as const,
				},
			],
			next_at: null,
			last: null,
		};
		const plan = await planGuardrails(
			storeOf(experiment({ bandit })),
			watch(),
			{ alerts: [], metrics: [] } as never,
			{ ...GUARDRAIL_DEFAULTS, primary: true },
			1,
			NOW,
			"UTC",
		);
		expect(plan?.split).toMatchObject({
			kind: "experiment_exposures",
			bandit_epochs: [{ from: null, weights: [50, 50] }],
		});
		// A fixed split never cut asks none: its exposures are read from its answers.
		const fixed = await planGuardrails(
			storeOf(experiment()),
			watch(),
			{ alerts: [], metrics: [] } as never,
			{ ...GUARDRAIL_DEFAULTS, primary: true },
			1,
			NOW,
			"UTC",
		);
		expect(fixed?.split).toBeUndefined();
	});
});
