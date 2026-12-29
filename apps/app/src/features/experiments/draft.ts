/**
 * An experiment as its form holds it, and what it asks of the API (§5.18,
 * §5.39): the estimate first, from the same fields, then the experiment, a
 * draft. Its metrics are the question's four — a funnel of steps after the
 * exposure, a mean of an event, a ratio of two, a retention — each with the
 * way it should move. Its flag is a new one the experiment makes, one of
 * the project's whose split it adopts as it is, or another service's
 * (Cloudflare Flagship, with `@plovent/openfeature`), whose variants and
 * shares the form names, as no flag here says them.
 */

import type { EstimateInput, ExperimentInput, MetricInput } from "../../lib/api.ts";

export type MetricKind = "funnel" | "mean" | "ratio" | "retention";
export type MeanMath = "total" | "unique_session" | "dau" | "sum" | "avg";
export type FlagMode = "new" | "existing" | "external";

export interface MetricDraft {
	kind: MetricKind;
	name: string;
	goal: "increase" | "decrease";
	/** A funnel's steps after the exposure, in order. */
	steps: string[];
	/** A mean's event; a ratio's numerator; a retention's start, null for the exposure itself. */
	event: string | null;
	math: MeanMath;
	/** What a sum or average adds up. */
	property: string;
	/** A ratio's denominator. */
	denominator: string | null;
	/** A retention's completion, within `windowDays` of its start. */
	completion: string | null;
	windowDays: string;
}

export interface VariantShare {
	key: string;
	share: string;
}

/**
 * A shared metric an experiment links (`saved_metrics`), read as it is now:
 * a goal or a guardrail; the breakdowns its link set, where the API's did,
 * kept as they were.
 */
export interface SharedLink {
	id: number;
	type: "primary" | "secondary";
	breakdowns?: unknown[];
	breakdown_limit?: number;
	breakdown_attribution?: "first_touch" | "last_touch" | "step";
	breakdown_attribution_step?: number;
}

export interface ExperimentDraft {
	name: string;
	description: string;
	flagMode: FlagMode;
	flagKey: string;
	variants: VariantShare[];
	rollout: string;
	primary: MetricDraft;
	secondary: MetricDraft[];
	/** A page path whose views are who'd see it, as the estimate's traffic: empty for its flag's calls. */
	traffic: string;
	trafficMatch: "exact" | "icontains";
	effect: string;
	maxDays: string;
	cookieless: "control" | "visits";
	/** The shared metrics it links. */
	links: SharedLink[];
	/** The holdout its new flag's rule names, by id: empty for none. Only a flag it makes takes one. */
	holdout: string;
}

export const newMetric = (kind: MetricKind = "funnel"): MetricDraft => ({
	kind,
	name: "",
	goal: "increase",
	steps: [],
	event: null,
	math: "total",
	property: "",
	denominator: null,
	completion: null,
	windowDays: "7",
});

/** A new experiment: an equal split of control and test, on a flag it makes. */
export const newExperiment = (rollout = 100): ExperimentDraft => ({
	name: "",
	description: "",
	flagMode: "new",
	flagKey: "",
	variants: [
		{ key: "control", share: "50" },
		{ key: "test", share: "50" },
	],
	rollout: String(rollout),
	primary: newMetric(),
	secondary: [],
	traffic: "",
	trafficMatch: "exact",
	effect: "30",
	maxDays: "28",
	cookieless: "visits",
	links: [],
	holdout: "",
});

/** What was wrong, by where: `name`, `primary.steps`, `secondary.0.event`, `variants.1.key`… */
export type Problems = Record<string, string>;

export const PERCENT = /^(100(\.0{1,2})?|\d{1,2}(\.\d{1,2})?)$/;
const KEY = /^[A-Za-z0-9_-]{1,400}$/;

/** What a metric counts, said for its name where the person gave none. */
function nameOf(metric: MetricDraft): string {
	switch (metric.kind) {
		case "funnel":
			return metric.steps.join(" → ") || "Funnel";
		case "mean":
			return metric.math === "sum" || metric.math === "avg"
				? `${metric.math === "sum" ? "Sum" : "Average"} of ${metric.property} on ${metric.event ?? "any event"}`
				: (metric.event ?? "Any event");
		case "ratio":
			return `${metric.event ?? "?"} per ${metric.denominator ?? "?"}`;
		case "retention":
			return `${metric.completion ?? "?"} within ${metric.windowDays} days`;
	}
}

/** A metric as an experiment writes it, and what's wrong with it, at `at`. */
export function metricOf(metric: MetricDraft, at: string, problems: Problems): MetricInput {
	const name = metric.name.trim() || nameOf(metric);
	const goal = metric.goal;
	switch (metric.kind) {
		case "funnel":
			if (metric.steps.length === 0) problems[`${at}.steps`] = "At least one step after seeing it";
			return { type: "funnel", name, goal, steps: metric.steps.map((event) => ({ event })) };
		case "mean": {
			if (!metric.event) problems[`${at}.event`] = "Pick the event";
			const adds = metric.math === "sum" || metric.math === "avg";
			if (adds && !metric.property.trim()) problems[`${at}.property`] = "The property it adds up";
			return {
				type: "mean",
				name,
				goal,
				source: {
					event: metric.event ?? "",
					math: metric.math,
					...(adds ? { math_property: metric.property.trim() } : {}),
				},
			};
		}
		case "ratio":
			if (!metric.event) problems[`${at}.event`] = "Pick what's counted";
			if (!metric.denominator) problems[`${at}.denominator`] = "Pick what it's per";
			return {
				type: "ratio",
				name,
				goal,
				numerator: { event: metric.event ?? "" },
				denominator: { event: metric.denominator ?? "" },
			};
		case "retention": {
			if (!metric.completion) problems[`${at}.completion`] = "Pick what they come back to do";
			const days = Number(metric.windowDays.trim());
			if (!Number.isInteger(days) || days < 1 || days > 365) {
				problems[`${at}.windowDays`] = "1 to 365 days";
			}
			return {
				type: "retention",
				name,
				goal,
				start: metric.event ? { event: metric.event } : "exposure",
				completion: { event: metric.completion ?? "" },
				retention_window: { start: 0, end: days, unit: "day" },
			};
		}
	}
}

/**
 * Shares for so many variants, as near equal as two decimals go and adding
 * up to exactly 100, as `variantsOf` asks: what an even split leaves over
 * goes to the first, 33.34, 33.33 and 33.33 for three.
 */
export function evenShares(count: number): string[] {
	const each = Math.floor(10_000 / count);
	const first = 10_000 - each * (count - 1);
	return Array.from({ length: count }, (_, i) => String((i === 0 ? first : each) / 100));
}

/** The variants and their shares, checked: 2 to 20, each key once, adding up to 100. */
export function variantsOf(shares: readonly VariantShare[], problems: Problems) {
	if (shares.length < 2 || shares.length > 20) {
		problems.variants = "2 to 20 variants";
	}
	const keys = new Set<string>();
	let total = 0;
	const variants = shares.map((variant, i) => {
		const key = variant.key.trim();
		if (!/^[A-Za-z0-9_-]+$/.test(key)) problems[`variants.${i}.key`] = "Letters, digits, _ and -";
		else if (keys.has(key.toLowerCase())) problems[`variants.${i}.key`] = "Each variant once";
		keys.add(key.toLowerCase());
		const share = Number(variant.share.trim());
		if (!PERCENT.test(variant.share.trim())) problems[`variants.${i}.share`] = "0 to 100";
		else total += Math.round(share * 100);
		return { key, rollout_percentage: share };
	});
	if (!problems.variants && total !== 10_000) {
		problems.variants = `The shares add up to ${total / 100}, not 100`;
	}
	return variants;
}

/** Who'd see it, for the estimate: views of a page, where the person names one. */
function trafficOf(draft: ExperimentDraft) {
	const path = draft.traffic.trim();
	if (!path) return undefined;
	return {
		event: "$pageview",
		properties: [
			{ type: "event" as const, key: "$pathname", operator: draft.trafficMatch, value: path },
		],
	};
}

/** Everything the form can check, read once for both what it asks. */
function read(draft: ExperimentDraft) {
	const problems: Problems = {};
	if (!draft.name.trim()) problems.name = "Name it";
	const key = draft.flagKey.trim();
	if (!KEY.test(key)) problems.flagKey = "Letters, digits, _ and -";
	else if (draft.flagMode === "new" && key === "local") problems.flagKey = "`local` is taken";
	const primary = metricOf(draft.primary, "primary", problems);
	const secondary = draft.secondary.map((metric, i) =>
		metricOf(metric, `secondary.${i}`, problems),
	);
	const variants = draft.flagMode === "existing" ? undefined : variantsOf(draft.variants, problems);
	const rollout = Number(draft.rollout.trim());
	if (draft.flagMode === "new" && !PERCENT.test(draft.rollout.trim())) {
		problems.rollout = "0 to 100";
	}
	const effect = Number(draft.effect.trim());
	if (!Number.isFinite(effect) || effect <= 0 || effect > 10_000) {
		problems.effect = "A percentage above 0";
	}
	const maxDays = Number(draft.maxDays.trim());
	if (!Number.isInteger(maxDays) || maxDays < 1 || maxDays > 365) {
		problems.maxDays = "1 to 365 days";
	}
	return { problems, key, primary, secondary, variants, rollout, effect, maxDays };
}

/**
 * The estimate's question (§5.39): the primary metric over who'd see it —
 * the page's views where one is named, else the flag's calls where it has
 * any yet, else every page viewed — at its split and rollout.
 */
export function estimateOf(draft: ExperimentDraft): { asked: EstimateInput; problems: Problems } {
	const { problems, key, primary, variants, rollout, effect, maxDays } = read(draft);
	// What only the experiment needs isn't the estimate's to refuse.
	delete problems.name;
	if (draft.flagMode === "new") delete problems.flagKey;
	const traffic = trafficOf(draft);
	return {
		asked: {
			metric: primary,
			...(draft.flagMode === "new" ? {} : { feature_flag_key: key }),
			...(traffic ? { traffic } : {}),
			...(variants ? { variants } : {}),
			...(draft.flagMode === "new" ? { rollout_percentage: rollout } : {}),
			minimum_detectable_effect: effect,
			max_duration_days: maxDays,
			cookieless: draft.cookieless,
		},
		problems,
	};
}

/** The links as an experiment writes them: each one's breakdowns only where it has any. */
export const linksOf = (links: readonly SharedLink[]) =>
	links.map(({ breakdowns, ...link }) => ({
		...link,
		...(breakdowns?.length ? { breakdowns: breakdowns as never } : {}),
	}));

/** The experiment as the API makes it, a draft. */
export function experimentOf(draft: ExperimentDraft): {
	experiment: ExperimentInput;
	problems: Problems;
} {
	const { problems, key, primary, secondary, variants, rollout, effect, maxDays } = read(draft);
	return {
		experiment: {
			name: draft.name.trim(),
			...(draft.description.trim() ? { description: draft.description.trim() } : {}),
			feature_flag_key: key,
			...(draft.flagMode === "external" ? { external: true } : {}),
			...(variants ? { variants } : {}),
			...(draft.flagMode === "new" ? { rollout_percentage: rollout } : {}),
			metrics: [primary],
			metrics_secondary: secondary,
			cookieless: draft.cookieless,
			max_duration_days: maxDays,
			running_time_calculation: { minimum_detectable_effect: effect },
			...(draft.links.length ? { saved_metrics: linksOf(draft.links) } : {}),
			// Only the rule of a flag it makes names a holdout: one it adopts is taken as it is.
			...(draft.flagMode === "new" && draft.holdout ? { holdout_id: Number(draft.holdout) } : {}),
		},
		problems,
	};
}
