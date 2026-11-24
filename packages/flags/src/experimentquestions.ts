/**
 * A saved experiment's metrics as `experiment` questions (API.md §5.18,
 * §5.39), and what is kept of their answers day by day.
 *
 * - **Its metrics** are PostHog's resolution of them
 *   (`metric_resolution.py`): inline primary, inline secondary, then each
 *   linked shared metric with the link's breakdowns, none where it has
 *   none; a uuid twice is read once, the inline metric winning.
 * - **A metric's question** is the experiment asked whole: its flag, the
 *   rule it read — once launched, as its snapshot split it — its start,
 *   and its settings.
 * - **Its fingerprint** is SHA-256 of that question less its end, the
 *   split's shares and the statistics' settings but CUPED, which change no
 *   sum: a point kept under one is the same question's, whatever day.
 * - **A point** keeps the variants' sums as the question read them, never
 *   statistics, which are worked out when read with the experiment's
 *   settings as they are then; so a change of method or level restates
 *   every day. With breakdowns, the 25 combinations with the most units,
 *   the rest as one (`POINT_BREAKDOWN_LIMIT`): unbounded, they would pass
 *   what the point's row holds.
 */

import {
	BREAKDOWN_OTHER_LABEL,
	type BrokenDownSums,
	type CookielessSummary,
	DEFAULT_SEQUENTIAL_TUNING_PARAMETER,
	type DifferenceType,
	type ExperimentAnswer,
	experimentAnswer,
	type MaturityReading,
	experimentResults,
	isMatchedKey,
	matchedKey,
	type MetricKind,
	pythonRound,
	type StatsSettings,
	type VariantSums,
	weightSquaresOf,
} from "@plovent/query";
import {
	baselineKeyOf,
	cutVariantsOf,
	isLaunched,
	type Json,
	type MetricDoc,
	ruleOf,
	type StoredExperiment,
	type StoredSavedMetric,
} from "./experiments.ts";
import { epochsOf } from "./bandit.ts";
import { POLICY_ALLOCATIONS } from "./contextual.ts";
import { sha256Hex } from "./sha256.ts";
import type { StoredFlag } from "./store.ts";

/** A metric as an experiment asks it: an inline one, or a linked shared one with the link's breakdowns. */
export interface ResolvedMetric {
	uuid: string;
	role: "primary" | "secondary";
	/** The shared metric it is, by id; null for an inline one. */
	saved_metric: number | null;
	name: string | null;
	goal: "increase" | "decrease";
	/** The question's `metric`. */
	metric: Json;
	breakdowns: Json[] | null;
}

const isObject = (value: unknown): value is Json =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** A metric kept, split into what names it and the question's metric. */
function asked(
	doc: MetricDoc,
): Pick<ResolvedMetric, "uuid" | "name" | "goal" | "metric" | "breakdowns"> {
	const { uuid, name, goal, breakdowns, ...metric } = doc;
	return {
		uuid,
		name: typeof name === "string" && name !== "" ? name : null,
		goal: goal === "decrease" ? "decrease" : "increase",
		metric,
		breakdowns: breakdowns && breakdowns.length > 0 ? breakdowns : null,
	};
}

/** Every metric the experiment asks, in PostHog's resolution order. */
export function resolvedMetrics(
	experiment: Pick<StoredExperiment, "metrics" | "metrics_secondary" | "saved_metrics">,
	saved: readonly StoredSavedMetric[],
): ResolvedMetric[] {
	const resolved: ResolvedMetric[] = [];
	const seen = new Set<string>();
	const add = (
		one: Omit<ResolvedMetric, "role" | "saved_metric">,
		role: ResolvedMetric["role"],
		id: number | null,
	) => {
		if (seen.has(one.uuid)) return;
		seen.add(one.uuid);
		resolved.push({ ...one, role, saved_metric: id });
	};
	for (const doc of experiment.metrics) add(asked(doc), "primary", null);
	for (const doc of experiment.metrics_secondary) add(asked(doc), "secondary", null);
	const byId = new Map(saved.map((metric) => [metric.id, metric]));
	for (const link of experiment.saved_metrics) {
		const metric = byId.get(link.id);
		if (!metric) continue;
		const one = asked(metric.metric);
		add(
			{
				...one,
				name: one.name ?? metric.name,
				// The link's breakdowns, whatever the shared metric holds: none where it has none.
				breakdowns: link.breakdowns && link.breakdowns.length > 0 ? link.breakdowns : null,
			},
			link.type === "secondary" ? "secondary" : "primary",
			metric.id,
		);
	}
	return resolved;
}

/** The split a question reads: the rule's, as last launched; or, on another service's flag, the experiment's own. */
export interface Arms {
	experiment_id: number | null;
	keys: string[];
	/** The split as people are given variants now: a cut variant's share none (`withoutCut`). */
	weights: number[];
	/**
	 * The split as launched, a cut variant's share kept: what the questions
	 * ask, whose split's check reads each stretch between cuts and restores
	 * against its live variants' shares (API.md §5.45).
	 */
	split: number[];
	group: number | null;
}

/** The split the experiment's questions read; null where there is none to read. */
export function armsOf(experiment: StoredExperiment, flag: StoredFlag | undefined): Arms | null {
	if (experiment.external) {
		const shares = experiment.external_variants ?? [];
		return {
			experiment_id: null,
			keys: shares.map((share) => share.key),
			weights: shares.map((share) => share.rollout_percentage),
			split: shares.map((share) => share.rollout_percentage),
			group: experiment.aggregation_group_type_index,
		};
	}
	const snapshot = isLaunched(experiment) ? experiment.snapshot : null;
	if (snapshot) {
		const keys = snapshot.variants.map((variant) => variant.key);
		const split = snapshot.variants.map((variant) => variant.weight);
		return {
			experiment_id: snapshot.experiment_id,
			keys,
			weights: withoutCut(keys, split, cutVariantsOf(experiment)),
			split,
			group: snapshot.aggregation_group_type_index,
		};
	}
	const rule = ruleOf(experiment, flag);
	if (!rule || !flag) return null;
	return {
		experiment_id: rule.experiment_id,
		keys: rule.variants.map((variant) => variant.key),
		weights: rule.variants.map((variant) => variant.weight),
		split: rule.variants.map((variant) => variant.weight),
		group: flag.filters.aggregation_group_type_index ?? null,
	};
}

/**
 * The split people are given variants by now, its guardrails' cut variants
 * left out (API.md §5.45): a cut one gains no one from its cut, so its share
 * is none, and the rest keep theirs to each other, to 100. What a running
 * estimate projects by; the split's check reads the split as launched, each
 * stretch between cuts and restores against its own live variants.
 */
export function withoutCut(
	keys: readonly string[],
	weights: readonly number[],
	cut: readonly string[],
): number[] {
	if (cut.length === 0) return [...weights];
	const kept = weights.map((weight, i) => (cut.includes(keys[i] ?? "") ? 0 : weight));
	const total = kept.reduce((sum, weight) => sum + weight, 0);
	if (!(total > 0)) return [...weights];
	return kept.map((weight) => (weight * 100) / total);
}

/** An instant as the question reads one. */
const instant = (ms: number) => new Date(ms).toISOString();

/**
 * A metric's question: the experiment asked whole, from its start to `to`,
 * an instant included; to now where there is none.
 */
export function experimentQuestion(
	experiment: StoredExperiment,
	metric: ResolvedMetric,
	arms: Arms,
	window: { from: number; to?: number | null },
	zone: string,
): Json {
	const stats = experiment.stats ?? {};
	return {
		kind: "experiment",
		flag: experiment.feature_flag_key,
		...(experiment.external ? { external: true } : {}),
		...(arms.experiment_id === null ? {} : { experiment_id: arms.experiment_id }),
		variants: arms.keys,
		// As launched: the split's check reads each stretch between cuts and restores apart.
		weights: arms.split,
		...(arms.group === null ? {} : { aggregation_group_type_index: arms.group }),
		...(experiment.excluded_variants && experiment.excluded_variants.length > 0
			? { excluded_variants: experiment.excluded_variants }
			: {}),
		window: {
			from: instant(window.from),
			...(window.to === undefined || window.to === null ? {} : { to: instant(window.to) }),
		},
		timezone: zone,
		...(experiment.exposure
			? { exposure: experiment.exposure }
			: experiment.bandit?.contextual
				? // A contextual policy's own split is read by its training (§5.59's contextual): the
					// variants are compared on those the plain bandit split, whose shares are its versions'.
					{
						exposure: {
							event: "$feature_flag_called",
							filters: [
								{
									type: "event",
									key: "$feature_flag_allocation",
									operator: "is_not",
									value: [...POLICY_ALLOCATIONS],
								},
							],
						},
					}
				: {}),
		...(experiment.activation ? { activation: experiment.activation } : {}),
		multiple_variants: experiment.multiple_variants,
		// A group experiment splits groups, whatever their visitors said.
		...(arms.group === null ? { cookieless: experiment.cookieless ?? "control" } : {}),
		filter_test_accounts: experiment.filter_test_accounts,
		...(metric.breakdowns ? { breakdowns: metric.breakdowns } : {}),
		...(experiment.baseline ? { baseline: experiment.baseline } : {}),
		metric: metric.metric,
		...(Object.keys(stats).length > 0 ? { stats } : {}),
		...(experiment.only_matured ? { only_matured: true } : {}),
		// Plovent's (§5.45): each span its guardrails had a variant cut, its window ended at the cut
		// and resumed at a restore; said even where none, so no question asks for the saved one's.
		cut_variants: (experiment.cut_variants ?? []).map((cut) => ({
			key: cut.key,
			at: instant(cut.at),
			restored_at: cut.restored_at === null ? null : instant(cut.restored_at),
		})),
		// Plovent's (§5.59): a bandit's weights versions, each its people's stratum.
		...(experiment.bandit && experiment.bandit.versions.length > 0 && arms.experiment_id !== null
			? { bandit_epochs: epochsOf(experiment.bandit, arms.keys) }
			: {}),
	};
}

/** JSON with every object's keys in order: the same question, the same text. */
export function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (isObject(value)) {
		const keys = Object.keys(value)
			.filter((key) => value[key] !== undefined)
			.sort();
		return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
	}
	return JSON.stringify(value ?? null);
}

/**
 * A question's fingerprint: SHA-256 of what decides its sums — all of it
 * but its end, the split's shares, the baseline and the statistics'
 * settings, CUPED aside, which do not change what is summed. And but the
 * variants cut, which, like its end, change only the days from a cut or a
 * restore on: those days' points are dropped as it is kept (`ExperimentDesk`).
 * And but a bandit's versions, which split each day's people as they came
 * and change no earlier day's sums.
 */
export function fingerprintOf(question: Json): string {
	const {
		window,
		cut_variants: _cut,
		bandit_epochs: _epochs,
		weights: _weights,
		stats,
		baseline: _baseline,
		dry_run: _dry,
		refresh: _refresh,
		max_bytes: _max,
		...rest
	} = question;
	const cuped = isObject(stats) ? stats.cuped : undefined;
	return sha256Hex(
		canonical({
			...rest,
			window: { from: isObject(window) ? window.from : null },
			...(cuped === undefined ? {} : { cuped }),
		}),
	);
}

/** Each metric's fingerprint, of a launched experiment's questions; none before it is launched. */
export function metricFingerprints(
	experiment: StoredExperiment,
	saved: readonly StoredSavedMetric[],
	flag: StoredFlag | undefined,
	zone: string,
): Map<string, string> {
	const fingerprints = new Map<string, string>();
	if (experiment.start_date === null) return fingerprints;
	const arms = armsOf(experiment, flag);
	if (!arms) return fingerprints;
	for (const metric of resolvedMetrics(experiment, saved)) {
		const question = experimentQuestion(
			experiment,
			metric,
			arms,
			{ from: experiment.start_date },
			zone,
		);
		fingerprints.set(metric.uuid, fingerprintOf(question));
	}
	return fingerprints;
}

// ---------------------------------------------------------------------------
// Points: the sums kept, the statistics worked out when read.

/** What a point keeps: the variants' sums, by breakdown, and how to read them. */
export interface PointSums {
	kind: MetricKind;
	/** The variants asked, less those excluded, in order. */
	keys: string[];
	/** The verdict's rows: a segment's own, where cookieless visitors are counted apart, under `cookieless`. */
	rows: BrokenDownSums[];
	/** What the answer said of cookieless visitors, each segment's sums where it showed them (API.md §5.46). */
	cookieless?: CookielessPoint;
	/**
	 * The variants compared with the baseline over matched windows (API.md
	 * §5.45), each side's sums among `rows` under its `matchedKey`.
	 */
	matched?: string[];
	/**
	 * Of a metric with a window (§5.18): how the answer read its maturity,
	 * as of when it was asked, so a point says how much of it had matured.
	 */
	maturity?: MaturityReading;
}

/** A point's `cookieless`: the answer's, each segment's results kept as sums. */
export interface CookielessPoint extends Omit<CookielessSummary, "segments"> {
	segments?: { stable: VariantSums[]; cookieless: VariantSums[] };
}

const SUM_FIELDS = [
	"number_of_samples",
	"sum",
	"sum_squares",
	"step_counts",
	"denominator_sum",
	"denominator_sum_squares",
	"numerator_denominator_sum_product",
	"covariate_sum",
	"covariate_sum_squares",
	"covariate_sum_product",
	"weight_sum_squares",
	"pending_samples",
] as const;

/** A variant's sums from its result, its statistics left behind. */
function sumsOf(result: Json): VariantSums {
	const sums: Record<string, unknown> = { key: String(result.key) };
	for (const field of SUM_FIELDS) if (result[field] !== undefined) sums[field] = result[field];
	return sums as unknown as VariantSums;
}

/**
 * A result's sums, and, where it was compared over matched windows (API.md
 * §5.45), each side's under its `matchedKey`, so a point compares them again.
 */
function sidesOf(result: Json): VariantSums[] {
	const own = sumsOf(result);
	if (!isObject(result.matched_baseline)) return [own];
	return [
		own,
		{ ...sumsOf(result.matched_baseline), key: matchedKey(own.key, "baseline") },
		{ ...own, key: matchedKey(own.key, "variant") },
	];
}

/** The variants an answer's results compared over matched windows. */
const matchedOf = (results: Json): string[] =>
	((results.variant_results as Json[] | undefined) ?? [])
		.filter((one) => isObject(one) && isObject(one.matched_baseline))
		.map((one) => String(one.key));

/** What the statistics read a metric as: a mean with a threshold is a proportion; CUPED's sums where they are. */
export function metricKindOf(metric: Json, rows: readonly BrokenDownSums[]): MetricKind {
	const kind = metric.type as MetricKind["kind"];
	return {
		kind,
		...(kind === "mean" && metric.threshold !== undefined ? { threshold: true } : {}),
		...(rows.some((row) => row.sums.covariate_sum !== undefined) ? { cuped: true } : {}),
	};
}

/**
 * The most combinations of breakdown values a point keeps: those with the
 * most units, every variant's together, ties by their values; the rest
 * summed as one, each value `$$_posthog_breakdown_other_$$`. It is PostHog's
 * top-N rule for an experiment's breakdowns, `breakdown_limit or
 * BREAKDOWN_VALUES_LIMIT`, 25 as insights' (`_top_breakdowns_subquery` in
 * `products/experiments/backend/hogql_queries/experiment_breakdown_attribution_query_builder.py`,
 * its context's `breakdown_limit`, and `posthog/hogql/constants.py`, at
 * `019dfc5109`), built there for funnels and not yet wired in: the query
 * PostHog runs (`BreakdownInjector`) keeps every combination. Here every
 * kind's point keeps 25, since every combination could pass its row; a
 * link's own `breakdown_limit` is not built (§5.39). A mean clamped to
 * percentiles is clamped per combination, so the rest's sums are their
 * clamped sums added, not the rest clamped as one.
 */
export const POINT_BREAKDOWN_LIMIT = 25;

/**
 * Two variants' sums added: every field a sum, a funnel's step counts step
 * by step; a sampled one's weights squared, where either has them, each
 * one's `number_of_samples` where it has none (`weightSquaresOf`).
 */
function addSums(a: VariantSums, b: VariantSums): VariantSums {
	const added: Record<string, unknown> = { key: a.key };
	for (const field of SUM_FIELDS) {
		const x = a[field];
		const y = b[field];
		if (x === undefined && y === undefined) continue;
		if (field === "weight_sum_squares") {
			added[field] = weightSquaresOf(a) + weightSquaresOf(b);
		} else if (field === "step_counts") {
			const left = (x as number[] | undefined) ?? [];
			const right = (y as number[] | undefined) ?? [];
			added[field] = Array.from(
				{ length: Math.max(left.length, right.length) },
				(_, i) => (left[i] ?? 0) + (right[i] ?? 0),
			);
		} else added[field] = ((x as number | undefined) ?? 0) + ((y as number | undefined) ?? 0);
	}
	return added as unknown as VariantSums;
}

/**
 * The rows of at most `POINT_BREAKDOWN_LIMIT` combinations: those with the
 * most units kept as they came, the rest's variants summed under one
 * combination, each value `$$_posthog_breakdown_other_$$`, after them.
 */
function topBreakdowns(rows: readonly BrokenDownSums[]): BrokenDownSums[] {
	const units = new Map<string, { breakdown: string[]; units: number }>();
	for (const row of rows) {
		const breakdown = row.breakdown ?? [];
		const id = JSON.stringify(breakdown);
		const one = units.get(id) ?? { breakdown, units: 0 };
		// A matched side's units are counted already, as its variant's or its baseline's.
		if (!isMatchedKey(row.sums.key)) one.units += row.sums.number_of_samples ?? 0;
		units.set(id, one);
	}
	if (units.size <= POINT_BREAKDOWN_LIMIT) return [...rows];
	const ranked = [...units.entries()].sort(([, a], [, b]) => {
		if (a.units !== b.units) return b.units - a.units;
		for (let i = 0; i < Math.max(a.breakdown.length, b.breakdown.length); i++) {
			const x = a.breakdown[i] ?? "";
			const y = b.breakdown[i] ?? "";
			if (x !== y) return x < y ? -1 : 1;
		}
		return 0;
	});
	const top = new Set(ranked.slice(0, POINT_BREAKDOWN_LIMIT).map(([id]) => id));
	const kept: BrokenDownSums[] = [];
	const other = new Map<string, VariantSums>();
	const width = rows[0]?.breakdown?.length ?? 1;
	for (const row of rows) {
		if (top.has(JSON.stringify(row.breakdown ?? []))) kept.push(row);
		else {
			const held = other.get(row.sums.key);
			other.set(row.sums.key, held ? addSums(held, row.sums) : row.sums);
		}
	}
	const label = Array.from({ length: width }, () => BREAKDOWN_OTHER_LABEL);
	for (const sums of other.values()) kept.push({ breakdown: label, sums });
	return kept;
}

/**
 * A point's sums from an `experiment` answer: each combination of breakdown
 * values' variants, at most `POINT_BREAKDOWN_LIMIT` of them, or the
 * variants alone. Null for a dry run's.
 */
export function pointSumsOf(
	answer: unknown,
	metric: Json,
	keys: readonly string[],
): PointSums | null {
	const results = isObject(answer) && isObject(answer.results) ? answer.results : null;
	if (!results) return null;
	let rows: BrokenDownSums[] = [];
	if (Array.isArray(results.breakdown_results) && results.breakdown_results.length > 0) {
		for (const one of results.breakdown_results as Json[]) {
			const breakdown = (one.breakdown_value as string[]).map(String);
			for (const variant of [one.baseline, ...((one.variants as Json[]) ?? [])] as Json[]) {
				for (const sums of sidesOf(variant)) rows.push({ breakdown, sums });
			}
		}
		rows = topBreakdowns(rows);
	} else {
		for (const variant of [
			results.baseline,
			...((results.variant_results as Json[]) ?? []),
		] as Json[]) {
			if (isObject(variant))
				for (const sums of sidesOf(variant)) rows.push({ breakdown: null, sums });
		}
	}
	const cookieless = cookielessPointOf(results.cookieless);
	const matched = matchedOf(results);
	const maturity = maturityPointOf(results.maturity);
	return {
		kind: metricKindOf(metric, rows),
		keys: [...keys],
		rows,
		...(cookieless ? { cookieless } : {}),
		...(matched.length > 0 ? { matched } : {}),
		...(maturity ? { maturity } : {}),
	};
}

/** An answer's `maturity`, down to how it was read: its counts are the rows'. */
function maturityPointOf(given: unknown): MaturityReading | undefined {
	if (!isObject(given) || !isObject(given.window) || typeof given.as_of !== "string") {
		return undefined;
	}
	const { anchor, amount, unit } = given.window;
	return {
		window: { anchor, amount, unit } as MaturityReading["window"],
		only_matured: given.only_matured === true,
		as_of: given.as_of,
	};
}

/** An answer's `cookieless`, each segment's results down to their sums. */
function cookielessPointOf(given: unknown): CookielessPoint | undefined {
	if (
		!isObject(given) ||
		(given.mode !== "control" && given.mode !== "visit_days" && given.mode !== "visits")
	)
		return undefined;
	const { segments, ...rest } = given as unknown as CookielessSummary;
	const sumsIn = (results: Json) =>
		[results.baseline, ...((results.variant_results as Json[]) ?? [])]
			.filter(isObject)
			.flatMap((variant) => sidesOf(variant));
	return {
		...rest,
		...(segments
			? {
					segments: {
						stable: sumsIn(segments.stable as unknown as Json),
						cookieless: sumsIn(segments.cookieless as unknown as Json),
					},
				}
			: {}),
	};
}

/** The experiment's statistics' settings, as the question defaults them. */
export function statsSettingsOf(stats: Json): StatsSettings {
	return {
		method: stats.method === "frequentist" ? "frequentist" : "bayesian",
		ci_level: typeof stats.ci_level === "number" ? stats.ci_level : 0.95,
		alpha: typeof stats.alpha === "number" ? stats.alpha : 0.05,
		difference_type: (stats.difference === "absolute" ? "absolute" : "relative") as DifferenceType,
		sequential: stats.sequential === true,
		tuning_parameter:
			typeof stats.sequential_tuning_parameter === "number"
				? stats.sequential_tuning_parameter
				: DEFAULT_SEQUENTIAL_TUNING_PARAMETER,
	};
}

/** A point's results, its statistics worked out with the experiment's settings now. Throws where they cannot be. */
export function pointAnswer(
	point: PointSums,
	experiment: Pick<StoredExperiment, "stats" | "baseline">,
): ExperimentAnswer {
	const baseline = baselineKeyOf(experiment.baseline, point.keys);
	const settings = statsSettingsOf(experiment.stats ?? {});
	const matched = point.matched ?? [];
	const answer = experimentAnswer(
		point.kind,
		point.rows,
		point.keys,
		baseline,
		settings,
		undefined,
		matched,
		point.maturity,
	);
	if (!point.cookieless) return answer;
	const { segments, ...rest } = point.cookieless;
	const results = (sums: VariantSums[]) => {
		const all = [...sums];
		for (const key of point.keys) {
			if (!all.some((one) => one.key === key))
				all.push({ key, number_of_samples: 0, sum: 0, sum_squares: 0 });
		}
		return experimentResults(point.kind, all, baseline, settings, matched);
	};
	return {
		...answer,
		cookieless: {
			...rest,
			...(segments
				? {
						segments: {
							stable: results(segments.stable),
							cookieless: results(segments.cookieless),
						},
					}
				: {}),
		},
	};
}

// ---------------------------------------------------------------------------
// Significance: PostHog's `check_significance_transition` (`posthog/temporal/experiments/utils.py`).

/** PostHog's `$experiment_metric_significant`. */
export const EXPERIMENT_METRIC_SIGNIFICANT = "$experiment_metric_significant";

const significantKeys = (answer: ExperimentAnswer | null) =>
	new Set(
		(answer?.variant_results ?? []).filter((one) => one.significant === true).map((one) => one.key),
	);

/** A node's name, PostHog's `_get_source_name`: its own name, or its event's, or `Action <id>`. */
function sourceName(source: unknown): string | null {
	if (!isObject(source)) return null;
	if (typeof source.name === "string" && source.name !== "") return source.name;
	if (typeof source.action === "number") return `Action ${source.action}`;
	return typeof source.event === "string" && source.event !== "" ? source.event : null;
}

/** A metric's name, PostHog's `_get_metric_name`: its own, else from what it counts. */
export function metricNameOf(metric: ResolvedMetric): string {
	if (metric.name) return metric.name;
	const m = metric.metric;
	switch (m.type) {
		case "mean":
			return sourceName(m.source) ?? "Untitled metric";
		case "funnel": {
			const steps = Array.isArray(m.steps) ? m.steps : [];
			return steps.length > 0 ? (sourceName(steps[0]) ?? "Untitled funnel") : "Untitled funnel";
		}
		case "ratio":
			return `${sourceName(m.numerator) ?? "Numerator"} / ${sourceName(m.denominator) ?? "Denominator"}`;
		case "retention":
			return `${m.start === "exposure" ? "Exposure" : (sourceName(m.start) ?? "Start event")} / ${sourceName(m.completion) ?? "Completion event"}`;
		default:
			return "Untitled metric";
	}
}

/**
 * The events a point that makes a variant newly significant emits, against
 * the last completed point before it: each variant's chance to win, as the
 * results page shows it — `N/A` without one, the frequentist method's —
 * turned for a `decrease` goal, and its change, the middle of its interval.
 */
export function significanceEvents(
	experiment: Pick<StoredExperiment, "id" | "name">,
	metric: ResolvedMetric,
	current: ExperimentAnswer,
	previous: ExperimentAnswer | null,
): Json[] {
	const before = significantKeys(previous);
	const newly = [...significantKeys(current)].filter((key) => !before.has(key));
	return newly.map((key) => {
		const variant = current.variant_results.find((one) => one.key === key) as Json | undefined;
		const raw = variant?.chance_to_win;
		let chance = "N/A";
		if (typeof raw === "number") {
			chance = `${pythonRound((metric.goal === "decrease" ? 1 - raw : raw) * 100)}%`;
		}
		const interval = (variant?.credible_interval ?? variant?.confidence_interval) as
			| [number | null, number | null]
			| null
			| undefined;
		let change = "";
		if (interval && interval.length === 2 && interval[0] !== null && interval[1] !== null) {
			const pct = pythonRound(((interval[0] + interval[1]) / 2) * 100);
			change = `(${pct >= 0 ? "+" : ""}${pct}%)`;
		}
		return {
			event: EXPERIMENT_METRIC_SIGNIFICANT,
			properties: {
				experiment_id: experiment.id,
				experiment_name: experiment.name,
				metric_uuid: metric.uuid,
				variant_key: key,
				metric_name: metricNameOf(metric),
				goal_direction: metric.goal,
				chance_to_win: chance,
				relative_change: change,
				experiment_url: `/v0/experiments/${experiment.id}`,
			},
		};
	});
}
