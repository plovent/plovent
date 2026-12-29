/**
 * An experiment's results from its variants' sums, as PostHog's runner makes
 * them (`products/experiments/backend/hogql_queries/utils.py` at `6e7cc9f`):
 * the baseline and each test variant checked for enough data, then each test
 * variant compared with the baseline by `experiment-stats.ts`, Bayesian or
 * frequentist. A variant without enough data, or whose statistic cannot be
 * made, keeps its sums and has no statistics.
 *
 * Beside PostHog's fields, each test variant's `delta`: the middle of its
 * interval, the lift PostHog's interface shows (`getDelta`).
 *
 * `experimentAnswer` is its runner's `_calculate` over the query's rows:
 * the variants no one saw added, and with breakdowns each combination's
 * results beside the overall ones.
 *
 * Of a sampled project (API.md §3.10), the sums are of the people the kept
 * stand for, each kept person's values as many times as their weight, so
 * every mean, rate and lift is the whole population's. But the copies of a
 * person are one draw, not many: the statistics take each variant's sums
 * scaled to its effective sample, Kish's (Σw)² / Σw² (`drawnSums`), which is
 * the number kept where every one of them stands for as many, and their sums
 * then the kept people's own. Its means are unchanged by the scaling; its
 * variances, intervals, chances and p-values are those of what was kept,
 * and so are the minimums a variant needs before it has statistics. A
 * variant's sums are shown as they are, of the people they stand for.
 */

import {
	bayesianTest,
	type CupedCovariate,
	cupedAdjust,
	type DifferenceType,
	frequentistTest,
	proportion,
	ratio,
	sampleMean,
	type Statistic,
	StatisticError,
} from "./experiment-stats.ts";
import {
	BREAKDOWN_OTHER_LABEL,
	type BrokenDownSums,
	type ExperimentMetric,
	type ExperimentScope,
	isMatchedKey,
	matchedKey,
	maturityWindowOf,
	type MaturityWindow,
	type VariantSums,
} from "./experiments.ts";

/** Why a variant has no statistics: PostHog's `ExperimentStatsValidationFailure`. */
export type ValidationFailure =
	| "not-enough-exposures"
	| "not-enough-metric-data"
	| "baseline-mean-is-zero";

/** Fewer exposures than this, and a variant has no statistics. */
export const MINIMUM_EXPOSURES = 50;
/** A funnel's or retention's conversions, likewise. */
export const MINIMUM_CONVERSIONS = 5;

/**
 * What each of a variant's sums counts as in draws: Σw / Σw², so its
 * exposed count as (Σw)² / Σw², Kish's effective sample size; 1 where no
 * one was sampled, and `1 / n` where each stands for `n`.
 */
export function drawsPerWeight(
	sums: Pick<VariantSums, "number_of_samples" | "weight_sum_squares">,
): number {
	const squares = sums.weight_sum_squares;
	if (squares === undefined || !(squares > 0) || squares === sums.number_of_samples) return 1;
	return sums.number_of_samples / squares;
}

/** A variant's exposed as draws: the kept, where each stands for as many (`drawsPerWeight`). */
export function effectiveSamples(
	sums: Pick<VariantSums, "number_of_samples" | "weight_sum_squares">,
): number {
	return sums.number_of_samples * drawsPerWeight(sums);
}

/** A variant's sum of its weights squared: `number_of_samples` where none was sampled. */
export function weightSquaresOf(
	sums: Pick<VariantSums, "number_of_samples" | "weight_sum_squares">,
): number {
	return sums.weight_sum_squares ?? sums.number_of_samples;
}

/**
 * A variant's sums as draws: each scaled by `drawsPerWeight`, its mean
 * unchanged, so every statistic of them counts each kept person once. The
 * sums themselves where no one was sampled.
 */
export function drawnSums<T extends VariantSums>(sums: T): T {
	const f = drawsPerWeight(sums);
	if (f === 1) return sums;
	const { weight_sum_squares: _, ...rest } = sums;
	const drawn: VariantSums = {
		...rest,
		number_of_samples: sums.number_of_samples * f,
		sum: sums.sum * f,
		sum_squares: sums.sum_squares * f,
	};
	if (sums.step_counts !== undefined) drawn.step_counts = sums.step_counts.map((n) => n * f);
	for (const field of [
		"denominator_sum",
		"denominator_sum_squares",
		"numerator_denominator_sum_product",
		"covariate_sum",
		"covariate_sum_squares",
		"covariate_sum_product",
	] as const) {
		const value = sums[field];
		if (value !== undefined) drawn[field] = value * f;
	}
	return drawn as T;
}

/** What a metric is, as the statistics read it. */
export interface MetricKind {
	kind: "mean" | "funnel" | "ratio" | "retention";
	/** A mean with a threshold is a proportion. */
	threshold?: boolean;
	/** CUPED's covariate sums are in the rows, for a mean or a funnel. */
	cuped?: boolean;
}

/** A variant's sums, and why it has no statistics, if it has none. */
export interface ValidatedSums extends VariantSums {
	validation_failures: ValidationFailure[];
}

/**
 * Plovent's (API.md §5.45): a variant compared over matched windows, one
 * that was cut or whose baseline was, carries the baseline's sums over the
 * same windows as `matched_baseline`, what it was compared with; its own
 * sums are its own over them.
 */
interface Matched {
	matched_baseline?: ValidatedSums;
}

export interface BayesianVariant extends ValidatedSums, Matched {
	method: "bayesian";
	chance_to_win: number | null;
	credible_interval: [number, number] | null;
	significant: boolean | null;
	delta: number | null;
}

export interface FrequentistVariant extends ValidatedSums, Matched {
	method: "frequentist";
	p_value: number | null;
	confidence_interval: [number, number] | null;
	significant: boolean | null;
	delta: number | null;
}

export type VariantResult = BayesianVariant | FrequentistVariant;

/** How the statistics are run: PostHog's `stats_config`, checked. */
export interface StatsSettings {
	method: "bayesian" | "frequentist";
	/** Bayesian: the credible interval's level. */
	ci_level: number;
	/** Frequentist: the significance level. */
	alpha: number;
	difference_type: DifferenceType;
	sequential: boolean;
	tuning_parameter: number;
}

export interface ExperimentResults {
	baseline: ValidatedSums;
	variant_results: VariantResult[];
}

/** One combination of breakdown values' own results: PostHog's `ExperimentBreakdownResult`. */
export interface BreakdownResult {
	breakdown_value: string[];
	baseline: ValidatedSums;
	variants: VariantResult[];
}

export interface ExperimentAnswer extends ExperimentResults {
	/** With breakdowns, each combination's, in the order of their values. */
	breakdown_results?: BreakdownResult[];
	/** Where the experiment treats cookieless visitors apart: what its verdict counts of them. */
	cookieless?: CookielessSummary;
	/** Of a metric with a maturity window: how much of its sample's outcome is whole. */
	maturity?: MaturitySummary;
}

/**
 * How an answer reads its rows' maturity (API.md §5.18): its metric's
 * window (`maturityWindowOf`), whether only the matured were counted
 * (`only_matured`), and when it was asked, which they matured by.
 */
export interface MaturityReading {
	window: MaturityWindow;
	only_matured: boolean;
	/** ISO 8601: the scope's `now`. */
	as_of: string;
}

/** How a scope's answer of a metric reads its maturity; none for a metric without a window. */
export function maturityReadingOf(
	metric: ExperimentMetric,
	scope: Pick<ExperimentScope, "matured" | "now">,
): MaturityReading | undefined {
	const window = maturityWindowOf(metric);
	return window
		? { window, only_matured: scope.matured === true, as_of: scope.now.toISOString() }
		: undefined;
}

/** An arm's exposed, and those of them whose window had passed. */
export interface ArmMaturity {
	key: string;
	exposed: number;
	matured: number;
	/** `matured` over `exposed`; null with none exposed. */
	share: number | null;
}

/**
 * Plovent's (API.md §5.18): how much of a windowed metric's sample has
 * matured, its window passed since its anchor, by `as_of`; each arm's and
 * all of them, of the units the results count, its people by weight. Not
 * `only_matured`, the rest are counted with their outcomes so far; with it,
 * left out, so its `matured` are its `number_of_samples`.
 */
export interface MaturitySummary extends MaturityReading {
	exposed: number;
	matured: number;
	share: number | null;
	/** The baseline first, then each test variant, as the results. */
	arms: ArmMaturity[];
}

/** How an answer reads the rows of a scope treating cookieless visitors apart (API.md §5.46). */
export interface CookielessReading {
	/** The experiment's treatment: `control` held them in its control; `visit_days` and `visits` split them. */
	mode: "control" | "visit_days" | "visits";
	/** `visit_days`: whether the metric is reached within a visit's day, so visit days count. */
	counted: boolean;
}

/** What an answer says of cookieless visitors (API.md §5.46). */
export interface CookielessSummary {
	mode: "control" | "visit_days" | "visits";
	/**
	 * What the verdict counts: `stable`, the visitors with an identity of their
	 * own; or `stable_and_visit_days`, those and each cookieless visitor's day.
	 */
	units: "stable" | "stable_and_visit_days";
	/** `control`: the cookieless visit days the experiment held in its control, none of them counted. */
	held_out?: number;
	/** `visit_days`: how many of each segment were exposed. */
	exposed?: { stable: number; cookieless: number };
	/** `visit_days`, a metric spanning days: the visit days it could not count. */
	left_out?: number;
	/** `visit_days`, counted: each segment's own results, beside the verdict's, which is both. */
	segments?: { stable: ExperimentResults; cookieless: ExperimentResults };
}

/**
 * PostHog's `validate_variant_result`. A baseline of nothing is refused for a
 * relative lift, which divides by it, as PostHog refuses it; an absolute one
 * needs no baseline above zero, so Plovent judges it (PostHog refuses that too).
 * The exposures and conversions a variant needs are draws (`drawnSums`): of
 * a sampled project, the kept.
 */
export function validateVariant(
	sums: VariantSums,
	metric: MetricKind,
	isBaseline = false,
	differenceType: DifferenceType = "relative",
): ValidatedSums {
	const failures: ValidationFailure[] = [];
	const drawn = drawnSums(sums);
	if (drawn.number_of_samples < MINIMUM_EXPOSURES) failures.push("not-enough-exposures");
	if (
		(metric.kind === "funnel" || metric.kind === "retention") &&
		drawn.sum < MINIMUM_CONVERSIONS
	) {
		failures.push("not-enough-metric-data");
	}
	// A ratio is undefined without its denominator.
	if (metric.kind === "ratio" && !sums.denominator_sum) failures.push("not-enough-metric-data");
	if (isBaseline && sums.sum === 0 && differenceType === "relative") {
		failures.push("baseline-mean-is-zero");
	}
	return { ...sums, validation_failures: failures };
}

/**
 * PostHog's `metric_variant_to_statistic`: what the sums are, as a
 * statistic, of their draws (`drawnSums`). A conversion's count is whole
 * before it is scaled, as each kept one's weight is.
 */
export function statisticOf(metric: MetricKind, given: VariantSums): Statistic {
	const sums = drawnSums(given);
	const n = sums.number_of_samples;
	const conversions = Math.trunc(given.sum) * drawsPerWeight(given);
	if (metric.kind === "mean") {
		return metric.threshold
			? proportion(n, conversions)
			: sampleMean(n, sums.sum, sums.sum_squares);
	}
	if (metric.kind === "funnel") return proportion(n, conversions);
	// A ratio; and retention as one, so its variance holds both sides'.
	return ratio(
		n,
		sampleMean(n, sums.sum, sums.sum_squares),
		sampleMean(n, sums.denominator_sum ?? 0, sums.denominator_sum_squares ?? 0),
		sums.numerator_denominator_sum_product ?? 0,
	);
}

function covariateOf(given: ValidatedSums): CupedCovariate {
	const sums = drawnSums(given);
	return {
		pre: sampleMean(
			sums.number_of_samples,
			sums.covariate_sum ?? 0,
			sums.covariate_sum_squares ?? 0,
		),
		sum_of_cross_products: sums.covariate_sum_product ?? 0,
	};
}

/**
 * The test variant against the baseline, CUPED-adjusted where asked: the
 * statistics, or null where they cannot be made.
 */
function compare(
	metric: MetricKind,
	settings: StatsSettings,
	baseline: ValidatedSums,
	baselineStat: Statistic,
	variant: ValidatedSums,
): { value: number; interval: [number, number]; significant: boolean } | null {
	try {
		let treatment = statisticOf(metric, variant);
		let control = baselineStat;
		let unadjustedMean: number | undefined;
		if (
			metric.cuped &&
			(metric.kind === "mean" || metric.kind === "funnel") &&
			treatment.kind !== "ratio" &&
			control.kind !== "ratio"
		) {
			const adjusted = cupedAdjust(treatment, control, covariateOf(variant), covariateOf(baseline));
			treatment = adjusted.treatment_adjusted;
			control = adjusted.control_adjusted;
			unadjustedMean = adjusted.control_unadjusted_mean;
		}
		if (settings.method === "bayesian") {
			const result = bayesianTest(
				treatment,
				control,
				{
					ci_level: settings.ci_level,
					inverse: false,
					difference_type: settings.difference_type,
					prior: { mean: 0, variance: 1, proper: false },
				},
				unadjustedMean,
			);
			return {
				value: result.chance_to_win,
				interval: result.credible_interval,
				significant: result.is_decisive,
			};
		}
		const result = frequentistTest(
			treatment,
			control,
			{
				alpha: settings.alpha,
				difference_type: settings.difference_type,
				sequential: settings.sequential,
				tuning_parameter: settings.tuning_parameter,
			},
			unadjustedMean,
		);
		return {
			value: result.p_value,
			interval: result.confidence_interval,
			significant: result.is_significant,
		};
	} catch (error) {
		if (error instanceof StatisticError) return null;
		throw error;
	}
}

/** A number, or null where it is not finite, as PostHog's `sanitize_non_finite` stores it. */
const finite = (value: number) => (Number.isFinite(value) ? value : null);

function intervalOf(interval: [number, number]): [number, number] | null {
	const [low, high] = interval.map(finite);
	return low === null || high === null || low === undefined || high === undefined
		? null
		: [low, high];
}

/**
 * The results: `baseline` and each other variant compared with it, in the
 * order given, as PostHog's `get_bayesian_experiment_result` and
 * `get_frequentist_experiment_result` make them.
 */
export function experimentResults(
	metric: MetricKind,
	variants: readonly (VariantSums & Partial<ValidatedSums>)[],
	baselineKey: string,
	settings: StatsSettings,
	matched: readonly string[] = [],
): ExperimentResults {
	const baselineSums = variants.find((variant) => variant.key === baselineKey);
	if (!baselineSums) {
		throw new StatisticError(
			`No exposures for the '${baselineKey}' variant yet. Results can be calculated once it has data.`,
		);
	}
	const sided = (sums: VariantSums, isBaseline: boolean) => {
		const validated = validateVariant(sums, metric, isBaseline, settings.difference_type);
		let stat: Statistic | null = null;
		if (validated.validation_failures.length === 0) {
			try {
				stat = statisticOf(metric, validated);
			} catch (error) {
				if (!(error instanceof StatisticError)) throw error;
			}
		}
		return { validated, stat };
	};
	const { validated: baseline, stat: baselineStat } = sided(baselineSums, true);
	// Plovent's (§5.45): a variant cut, or compared with a baseline cut, is compared over the
	// windows both were live in: each side's sums of its matched plan, none where it has no row.
	const sidesOf = (key: string, own: VariantSums) => {
		if (!matched.includes(key)) return { against: null, own };
		const side = (which: "baseline" | "variant", as: string) => {
			const found = variants.find((one) => one.key === matchedKey(key, which));
			return found ? { ...found, key: as } : zeroSums(as);
		};
		return { against: sided(side("baseline", baselineKey), true), own: side("variant", key) };
	};
	const variant_results = variants
		.filter((variant) => variant.key !== baselineKey && !isMatchedKey(variant.key))
		.map((sums): VariantResult => {
			const { against, own } = sidesOf(sums.key, sums);
			const validated = validateVariant(own, metric);
			const base = against ? against.validated : baseline;
			const baseStat = against ? against.stat : baselineStat;
			const compared =
				baseStat && validated.validation_failures.length === 0
					? compare(metric, settings, base, baseStat, validated)
					: null;
			const interval = compared ? intervalOf(compared.interval) : null;
			const delta = interval ? (interval[0] + interval[1]) / 2 : null;
			const matchedBaseline = against ? { matched_baseline: against.validated } : {};
			if (settings.method === "bayesian") {
				return {
					...validated,
					method: "bayesian",
					chance_to_win: compared ? finite(compared.value) : null,
					credible_interval: interval,
					significant: compared ? compared.significant : null,
					delta,
					...matchedBaseline,
				};
			}
			return {
				...validated,
				method: "frequentist",
				p_value: compared ? finite(compared.value) : null,
				confidence_interval: interval,
				significant: compared ? compared.significant : null,
				delta,
				...matchedBaseline,
			};
		});
	return { baseline, variant_results };
}

/**
 * The baseline: the one asked; else `control` where the flag has it, else
 * its first variant. PostHog's `get_baseline_variant_key`.
 */
export function baselineOf(asked: string | undefined, keys: readonly string[]): string {
	if (asked) return asked;
	if (keys.length === 0 || keys.includes("control")) return "control";
	return keys[0] as string;
}

const zeroSums = (key: string): VariantSums => ({
	key,
	number_of_samples: 0,
	sum: 0,
	sum_squares: 0,
});

/**
 * PostHog's `_add_missing_variants`: a variant with no row at all gets one
 * of nothing, after the rest — in every combination of breakdown values
 * there is, or alone where there is none.
 */
export function addMissingVariants(
	rows: readonly BrokenDownSums[],
	keys: readonly string[],
): BrokenDownSums[] {
	const seen = new Set(rows.map((row) => row.sums.key));
	const combinations: string[][] = [];
	for (const row of rows) {
		if (row.breakdown === null) continue;
		const tuple = row.breakdown;
		if (!combinations.some((one) => sameTuple(one, tuple))) combinations.push(tuple);
	}
	const missing: BrokenDownSums[] = [];
	for (const key of keys) {
		if (seen.has(key)) continue;
		if (combinations.length === 0) missing.push({ breakdown: null, sums: zeroSums(key) });
		else for (const tuple of combinations) missing.push({ breakdown: tuple, sums: zeroSums(key) });
	}
	return [...rows, ...missing];
}

const sameTuple = (a: readonly string[], b: readonly string[]) =>
	a.length === b.length && a.every((value, i) => value === b[i]);

/** Python's order of strings: by code point. */
function compareText(a: string, b: string): number {
	const points = (text: string) => Array.from(text, (char) => char.codePointAt(0) ?? 0);
	const [x, y] = [points(a), points(b)];
	for (let i = 0; i < Math.min(x.length, y.length); i++) {
		const d = (x[i] as number) - (y[i] as number);
		if (d !== 0) return d;
	}
	return x.length - y.length;
}

/** Python's order of tuples of strings. */
function compareTuples(a: readonly string[], b: readonly string[]): number {
	for (let i = 0; i < Math.min(a.length, b.length); i++) {
		const d = compareText(a[i] as string, b[i] as string);
		if (d !== 0) return d;
	}
	return a.length - b.length;
}

/**
 * PostHog's `aggregate_variants_across_breakdowns`: each variant's sums over
 * every combination, in the order the variants first come. Step counts and
 * a ratio's or CUPED's sums only where the first of a variant's rows has
 * them, as PostHog's.
 */
export function aggregateAcrossBreakdowns(rows: readonly BrokenDownSums[]): VariantSums[] {
	const byKey = new Map<string, VariantSums[]>();
	for (const { sums } of rows) byKey.set(sums.key, [...(byKey.get(sums.key) ?? []), sums]);
	return [...byKey].map(([key, list]) => {
		const first = list[0] as VariantSums;
		const total = (pick: (sums: VariantSums) => number | undefined) =>
			list.reduce((sum, sums) => sum + (pick(sums) ?? 0), 0);
		const aggregated: VariantSums = {
			key,
			number_of_samples: total((sums) => sums.number_of_samples),
			sum: total((sums) => sums.sum),
			sum_squares: total((sums) => sums.sum_squares),
		};
		if (first.step_counts !== undefined) {
			const counted = list.flatMap((sums) => (sums.step_counts?.length ? [sums.step_counts] : []));
			// Python's `zip`: as long as the shortest.
			const length = Math.min(...counted.map((counts) => counts.length));
			aggregated.step_counts = Array.from({ length }, (_, i) =>
				counted.reduce((sum, counts) => sum + (counts[i] as number), 0),
			);
		}
		if (first.denominator_sum !== undefined) {
			aggregated.denominator_sum = total((sums) => sums.denominator_sum);
			aggregated.denominator_sum_squares = total((sums) => sums.denominator_sum_squares);
			aggregated.numerator_denominator_sum_product = total(
				(sums) => sums.numerator_denominator_sum_product,
			);
		}
		if (first.covariate_sum !== undefined) {
			aggregated.covariate_sum = total((sums) => sums.covariate_sum);
			aggregated.covariate_sum_squares = total((sums) => sums.covariate_sum_squares);
			aggregated.covariate_sum_product = total((sums) => sums.covariate_sum_product);
		}
		// Plovent's: a sampled one's weights, squared, wherever any row has them.
		if (list.some((sums) => sums.weight_sum_squares !== undefined)) {
			const squares = total(weightSquaresOf);
			if (squares !== aggregated.number_of_samples) aggregated.weight_sum_squares = squares;
		}
		// Plovent's: those still maturing, wherever any row counts them (§5.18).
		if (list.some((sums) => sums.pending_samples !== undefined)) {
			aggregated.pending_samples = total((sums) => sums.pending_samples);
		}
		return aggregated;
	});
}

/**
 * An experiment's answer from its rows, as PostHog's runner makes it
 * (`experiment_query_runner.py`'s `_calculate`): the variants no one saw
 * added; with breakdowns, each combination's own results, its missing
 * variants added after the rest, and the overall results from every
 * combination's sums. With a `maturity` reading, Plovent's: how much of
 * the sample the results count has matured (`maturitySummary`).
 */
export function experimentAnswer(
	metric: MetricKind,
	rows: readonly BrokenDownSums[],
	keys: readonly string[],
	baselineKey: string,
	settings: StatsSettings,
	cookieless?: CookielessReading,
	matched: readonly string[] = [],
	maturity?: MaturityReading,
	breakdownLimit?: number,
): ExperimentAnswer {
	const answer = segmentedAnswer(
		metric,
		rows,
		keys,
		baselineKey,
		settings,
		cookieless,
		matched,
		breakdownLimit,
	);
	return maturity ? { ...answer, maturity: maturitySummary(answer, maturity) } : answer;
}

/**
 * How much of the results' sample has matured (API.md §5.18): each arm's
 * exposed the results count, and those of them whose window had passed by
 * the reading's `as_of`, from their `pending_samples`.
 */
export function maturitySummary(
	results: ExperimentResults,
	reading: MaturityReading,
): MaturitySummary {
	const arm = (sums: VariantSums): ArmMaturity => {
		const n = sums.number_of_samples;
		const pending = sums.pending_samples ?? 0;
		// With `only_matured` the maturing are no samples; else among them.
		const exposed = reading.only_matured ? n + pending : n;
		const matured = reading.only_matured ? n : Math.max(0, n - pending);
		return { key: sums.key, exposed, matured, share: exposed > 0 ? matured / exposed : null };
	};
	const arms = [results.baseline, ...results.variant_results].map(arm);
	const exposed = arms.reduce((sum, one) => sum + one.exposed, 0);
	const matured = arms.reduce((sum, one) => sum + one.matured, 0);
	return {
		...reading,
		exposed,
		matured,
		share: exposed > 0 ? matured / exposed : null,
		arms,
	};
}

/** `experimentAnswer`'s results, each segment's where cookieless visitors are counted apart. */
function segmentedAnswer(
	metric: MetricKind,
	rows: readonly BrokenDownSums[],
	keys: readonly string[],
	baselineKey: string,
	settings: StatsSettings,
	cookieless: CookielessReading | undefined,
	matched: readonly string[],
	breakdownLimit?: number,
): ExperimentAnswer {
	const limited = (list: readonly BrokenDownSums[]) =>
		breakdownLimit === undefined ? list : topExperimentBreakdowns(list, breakdownLimit);
	if (!cookieless) return answerOf(metric, limited(rows), keys, baselineKey, settings, matched);
	const stable = rows.filter((row) => row.segment !== "cookieless");
	const visits = rows.filter((row) => row.segment === "cookieless");
	const units = (list: readonly BrokenDownSums[]) =>
		list.reduce((sum, row) => sum + (row.sums.number_of_samples ?? 0), 0);
	const counted = cookieless.mode !== "control" && cookieless.counted;
	const verdict = answerOf(
		metric,
		limited(bySegmentsAdded(counted ? rows : stable)),
		keys,
		baselineKey,
		settings,
		matched,
	);
	if (cookieless.mode === "control") {
		return {
			...verdict,
			cookieless: { mode: "control", units: "stable", held_out: units(visits) },
		};
	}
	const exposed = { stable: units(stable), cookieless: units(visits) };
	if (!counted) {
		return {
			...verdict,
			cookieless: { mode: cookieless.mode, units: "stable", exposed, left_out: exposed.cookieless },
		};
	}
	const segment = (list: readonly BrokenDownSums[]): ExperimentResults => {
		const sums = aggregateAcrossBreakdowns(list);
		for (const key of keys) if (!sums.some((one) => one.key === key)) sums.push(zeroSums(key));
		return experimentResults(metric, sums, baselineKey, settings, matched);
	};
	return {
		...verdict,
		cookieless: {
			mode: cookieless.mode,
			units: "stable_and_visit_days",
			exposed,
			segments: { stable: segment(stable), cookieless: segment(visits) },
		},
	};
}

export const EXPERIMENT_SUM_FIELDS = [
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

/**
 * Two variants' sums added: every field a sum, a funnel's step counts step
 * by step; a sampled one's weights squared, where either has them, each
 * one's `number_of_samples` where it has none (`weightSquaresOf`).
 */
function addSums(a: VariantSums, b: VariantSums): VariantSums {
	const added: Record<string, unknown> = { key: a.key };
	for (const field of EXPERIMENT_SUM_FIELDS) {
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
 * The rows of at most `limit` combinations: those with the
 * most units kept as they came, the rest's variants summed under one
 * combination, each value `$$_posthog_breakdown_other_$$`, after them.
 */
export function topExperimentBreakdowns(
	rows: readonly BrokenDownSums[],
	limit: number,
): BrokenDownSums[] {
	const units = new Map<string, { breakdown: string[]; units: number }>();
	for (const row of rows) {
		const breakdown = row.breakdown ?? [];
		// A historical point may already contain the live query's remainder.
		if (breakdown.length && breakdown.every((value) => value === BREAKDOWN_OTHER_LABEL)) continue;
		const id = JSON.stringify(breakdown);
		const one = units.get(id) ?? { breakdown, units: 0 };
		// A matched side's units are counted already, as its variant's or its baseline's.
		if (!isMatchedKey(row.sums.key)) one.units += row.sums.number_of_samples ?? 0;
		units.set(id, one);
	}
	if (units.size <= limit) return [...rows];
	const ranked = [...units.entries()].sort(([, a], [, b]) => {
		if (a.units !== b.units) return b.units - a.units;
		for (let i = 0; i < Math.max(a.breakdown.length, b.breakdown.length); i++) {
			const x = a.breakdown[i] ?? "";
			const y = b.breakdown[i] ?? "";
			if (x !== y) return x < y ? -1 : 1;
		}
		return 0;
	});
	const top = new Set(ranked.slice(0, limit).map(([id]) => id));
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

/** Each combination's variant once: its segments' sums added, the segment left behind. */
function bySegmentsAdded(rows: readonly BrokenDownSums[]): BrokenDownSums[] {
	const groups = new Map<string, BrokenDownSums[]>();
	for (const row of rows) {
		const id = JSON.stringify([row.breakdown, row.sums.key]);
		groups.set(id, [...(groups.get(id) ?? []), row]);
	}
	return [...groups.values()].map((list) => ({
		breakdown: (list[0] as BrokenDownSums).breakdown,
		sums: aggregateAcrossBreakdowns(list)[0] as VariantSums,
	}));
}

/** The answer of rows of one kind: PostHog's `_calculate`. */
function answerOf(
	metric: MetricKind,
	rows: readonly BrokenDownSums[],
	keys: readonly string[],
	baselineKey: string,
	settings: StatsSettings,
	matched: readonly string[],
): ExperimentAnswer {
	const all = addMissingVariants(rows, keys);
	if (!all.some((row) => row.breakdown !== null)) {
		return experimentResults(
			metric,
			all.map((row) => row.sums),
			baselineKey,
			settings,
			matched,
		);
	}
	const combinations: string[][] = [];
	for (const row of all) {
		const tuple = row.breakdown as string[];
		if (!combinations.some((one) => sameTuple(one, tuple))) combinations.push(tuple);
	}
	combinations.sort(compareTuples);
	const breakdown_results = combinations.map((tuple): BreakdownResult => {
		const variants = all
			.filter((row) => sameTuple(row.breakdown as string[], tuple))
			.map((row) => row.sums);
		const present = new Set(variants.map((sums) => sums.key));
		for (const key of keys) if (!present.has(key)) variants.push(zeroSums(key));
		const results = experimentResults(metric, variants, baselineKey, settings, matched);
		return {
			breakdown_value: tuple,
			baseline: results.baseline,
			variants: results.variant_results,
		};
	});
	return {
		...experimentResults(metric, aggregateAcrossBreakdowns(all), baselineKey, settings, matched),
		breakdown_results,
	};
}
