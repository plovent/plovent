/**
 * What an experiment's results say to do: Plovent's verdict over the
 * statistics `experiment-results.ts` runs, PostHog's, read as they are — a
 * variant is significant only as they say, at the experiment's own level.
 *
 * - **`ship`:** a variant significantly better on the first primary metric,
 *   once that significance can be acted on: a sequential test's at any
 *   time; a fixed-horizon test's — Bayesian or frequentist — only once each
 *   variant has the sample it was sized for, or the experiment is over, so a
 *   significance reached early, which can turn back as people arrive, is
 *   never shipped on (PostHog's "Significance reached ... is not a green
 *   light"). A guardrail the winner significantly harmed makes it a
 *   trade-off for a person: `keep_control`.
 * - **`keep_control`, `harmed`:** short of a winner it can act on, a test
 *   variant significantly against a guardrail's goal — a secondary metric,
 *   or one its guardrails name — whenever that is known, early or not: pause
 *   it, as a guardrail's breach would. Read early, a harm is judged as
 *   Plovent's guardrail checks judge a breach (`@plovent/flags`'
 *   `guardrails.ts`): a frequentist sequential test from its sums, always
 *   valid however early or often it is read, at their `alpha`, each side
 *   past their `min_exposures`; so an early harm is never hidden, nor a
 *   peek's noise read as one. Once significance can be acted on, as its own
 *   statistics say, as a winner's is. PostHog's guidance flags the
 *   trade-off for a person and warns against ending on early results
 *   (`products/experiments/skills/configuring-experiment-analytics/references/interpreting-results.md`
 *   at `c91dc0dd1d`); Plovent stops early only on a test built to be read
 *   early, since no person may be watching, and tells the agent to say so.
 *   Where the project leaves stopping an experiment to a person
 *   (`agent_writes.stop_experiments: false`), an agent is told to ask one
 *   instead, as PostHog leaves it.
 * - **`keep_control`:** every variant significantly worse, or ruled out from
 *   moving the metric by the effect it was sized for — its interval short of
 *   the minimum detectable effect in the goal's direction — or a mix.
 * - **`keep_running`:** neither yet, and time enough: with the days until
 *   it can conclude, at its exposures a day so far — until each variant has
 *   the sample it was sized for, or, past that, until its interval would
 *   narrow enough to decide, its estimate holding.
 * - **`keep_running`, `maturing`:** Plovent's (API.md §5.18), before any of
 *   those, harms aside: the first primary metric has a maturity window and
 *   some arm it rests on has under `MATURED_SHARE_TO_DECIDE` of its exposed
 *   past it, its results not `only_matured`; with the days until half have
 *   had it, arrivals even. Ended, it says so: its results keep maturing. A
 *   guardrail's metric so immature is judged no harm here either, as the
 *   guardrail checks read it of the matured alone. Every verdict on such a
 *   metric says how much of its sample has matured.
 * - **`inconclusive`:** neither, and not enough traffic to conclude within
 *   its `max_duration_days` (28 unless set); final once past a limit it set,
 *   or once ended. It says why, and the effects the data still allow: each
 *   variant's interval.
 *
 * The sample a variant needs is sized from the control's own sums where they
 * give a statistic; else from PostHog's `recommended_sample_size`, kept with
 * the experiment when it launched (`experiment-estimate.ts`).
 *
 * Of a sampled project, that sample is of draws, each kept person one
 * (`effectiveSamples`, `experiment-results.ts`), and its exposures stand
 * for more people than were kept: a variant needs as many more exposed as
 * each kept one stands for, every variant's exposures together by their
 * weights' squares, so it is sized, counted and projected in the people its
 * exposures count, the draws it needs among them. The launch's
 * `recommended_sample_size` is in people already — its estimate counted the
 * draws in the people each kept one stood for then — so it is read as it
 * is, not counted again. An early harm's `min_exposures` are draws too.
 */

import {
	type Baseline,
	calculateBaselineValue,
	calculateExposureRate,
	type CalculatorMetricType,
	calculateVarianceFromStats,
	DEFAULT_POWER,
	samplePerVariant,
	type Sizing,
} from "./experiment-estimate.ts";
import {
	drawnSums,
	effectiveSamples,
	experimentResults,
	MINIMUM_EXPOSURES,
	type ExperimentResults,
	type MaturityReading,
	type MaturitySummary,
	type MetricKind,
	type StatsSettings,
	type ValidatedSums,
	type VariantResult,
} from "./experiment-results.ts";
import {
	DEFAULT_SEQUENTIAL_TUNING_PARAMETER,
	varianceOf as statisticVariance,
} from "./experiment-stats.ts";
import { matchedKey, UNIT_SECONDS } from "./experiments.ts";

/** What to do. */
export type Decision = "ship" | "keep_control" | "keep_running" | "inconclusive";

/** How a test variant stands against the control. */
export type Outcome = "wins" | "loses" | "flat" | "open" | "insufficient";

/** Why it was decided so, where its decision alone does not say. */
export type VerdictReason =
	| "trade_off"
	| "not_enough_traffic"
	| "past_max_duration"
	| "ended"
	| "early_significance"
	| "harmed"
	| "unsized"
	| "maturing"
	| "bandit_early";

/**
 * Plovent's (API.md §5.59): no bandit's variant is called the winner before
 * this many days, however its chances read: a week holds every weekday, so
 * an arm the bandit starved over a weekend dip is read over one too.
 */
export const BANDIT_WINNER_DAYS = 7;

/** An experiment's limit, where it sets none: four whole weeks. */
export const DEFAULT_MAX_DURATION_DAYS = 28;

/** Exposed each side needs before an early harm is judged, where none is given: the guardrails' default `min_exposures`. */
export const HARM_MIN_EXPOSURES = 100;

/**
 * Plovent's (API.md §5.18): the share of each arm's exposed whose metric's
 * window has passed before a windowed metric decides anything, unless its
 * results count only those (`only_matured`). Under it, more of the sample
 * has counted part of its window than all of it, so a lift is mostly of the
 * outcomes that come soonest: a variant that only hurries them looks like a
 * winner, one that slows them like a loser. Half, so the whole windows are
 * the most of what it reads.
 */
export const MATURED_SHARE_TO_DECIDE = 0.5;

/** One of an experiment's metrics, as the verdict reads it. */
export interface VerdictMetric {
	uuid: string;
	name: string;
	role: "primary" | "secondary";
	goal: "increase" | "decrease";
	/** What its control sizes it as (`calculatorMetricType`). */
	metric_type: CalculatorMetricType;
	/** What its statistics read it as, to judge a harm again; else as `metric_type` says. */
	kind?: MetricKind;
	/** Its answer's results, and how much of them has matured where it has a window; null where it failed. */
	results: (ExperimentResults & { maturity?: MaturitySummary }) | null;
}

export interface VerdictInput {
	/** In the order they are read: the first primary metric decides. */
	metrics: readonly VerdictMetric[];
	settings: StatsSettings;
	/** A percentage of the baseline, as PostHog's. */
	minimum_detectable_effect: number;
	power?: number;
	/** Epoch ms. */
	start: number;
	now: number;
	end: number | null;
	/** Its own limit; null for none set. */
	max_duration_days: number | null;
	/**
	 * PostHog's `recommended_sample_size` as kept: the total it was sized for
	 * at launch, in people, a sampled project's draws counted in those they
	 * stood for then (`@plovent/api`'s `runningTimeOf`).
	 */
	recommended_sample_size: number | null;
	/** Each variant's share of the split, by key: an even split where not given. */
	weights?: Readonly<Record<string, number>>;
	/**
	 * How its guardrails judge a breach (`@plovent/flags`' `guardrails.ts`):
	 * their sequential test's `alpha`, the `min_exposures` each side needs,
	 * and the metrics it names as guardrails beside its secondary ones. Where
	 * not given: its own level, 100, and its secondary metrics.
	 */
	guardrails?: { alpha: number; min_exposures: number; metrics: readonly string[] | null };
	/**
	 * Whether whoever reads it may pause or end it on their own: false for a
	 * limited credential where the project leaves that to a person
	 * (`agent_writes.stop_experiments`). True where not given.
	 */
	may_stop?: boolean;
	/**
	 * The test variants its guardrails cut while it ran (`@plovent/flags`'
	 * `guardrails.ts`), by key: when, as ISO 8601, and why. A cut one keeps
	 * those exposed to it before, their outcomes counted to the cut, its
	 * window ending there (`ExperimentScope.cut`), so it is reported as cut,
	 * never shipped, and waited on for nothing.
	 */
	cut?: Readonly<Record<string, { at: string; reason: string }>>;
	/**
	 * A bandit (API.md §5.59): its results' statistics are its means by
	 * version against the fixed control's (`banditAnswer`), approximate,
	 * said so; and nothing ships before `BANDIT_WINNER_DAYS`.
	 */
	bandit?: boolean;
}

/** A test variant against the control: how it stands, and what the data still allow. */
export interface VariantStanding {
	key: string;
	outcome: Outcome;
	/** The middle of its interval: the lift. */
	delta: number | null;
	/** Its interval, credible or confidence: the effects the data still allow; null without a statistic. */
	interval: [number, number] | null;
	exposures: number;
	/** Where its guardrails cut it: when and why. Its results are of its exposed ones up to the cut. */
	cut?: { at: string; reason: string };
}

export interface Verdict {
	decision: Decision;
	/** Whether it stands: a decision made, or an undecided one past its limit or its end. */
	final: boolean;
	reason: VerdictReason | null;
	/** `ship`: the variant to ship. */
	variant: string | null;
	/** What decides: the first primary metric. */
	metric: { uuid: string; name: string; goal: "increase" | "decrease" };
	/** How its lift is taken: relative unless the experiment says. */
	difference: "relative" | "absolute";
	/** `keep_running` and `inconclusive`: days until it could conclude, at its rate so far; null where it cannot be told. */
	projected_days: number | null;
	/** What it was sized for, and what it has. */
	sized_for: {
		/** A percentage of the baseline. */
		minimum_detectable_effect: number;
		/** The sample a variant needs; null where nothing sizes it yet. */
		sample_per_variant: number | null;
		/** Where that came from: the control's sums now, or the estimate kept at launch. */
		source: "results" | "launch" | null;
		/** Days since it started, to its end or now. */
		days: number;
		/** Exposures a day so far; null under a tenth of a day. */
		exposures_per_day: number | null;
		/** The limit it is held to: its own, or 28 days. */
		max_duration_days: number;
	};
	variants: VariantStanding[];
	/** The guardrails a test variant significantly harmed: a secondary metric, or one its guardrails name. */
	harmed: Array<{ uuid: string; name: string; variant: string; delta: number | null }>;
	/**
	 * Of a deciding metric with a maturity window (§5.18): the least share
	 * of an arm it rests on — the baseline and each test variant not cut —
	 * whose window has passed, and the share it needs before it decides
	 * (`MATURED_SHARE_TO_DECIDE`), which `only_matured` results need not;
	 * and, once it ended, when every one of its exposed has had their window
	 * from the exposure. Null for a metric without one.
	 */
	maturity: {
		least_share: number | null;
		needed: number;
		only_matured: boolean;
		complete_at: string | null;
	} | null;
	/** A bandit's (§5.59): that its effect sizes are approximate, and what decides. */
	bandit?: string;
	/** What to do, in words. */
	recommendation: string;
}

const DAY_MS = 86_400_000;

/** What a bandit's verdict says of itself (§5.59). */
export const BANDIT_VERDICT_NOTE =
	"bandit: effect sizes approximate — each variant is read by the version its people were split by, and ship or keep rests on its fixed control.";

/** The level a sample is sized at: the frequentist method's alpha; the Bayesian's, the share outside its credible interval. */
export function sizingAlphaOf(settings: StatsSettings): number {
	return settings.method === "frequentist" ? settings.alpha : 1 - settings.ci_level;
}

/** How an experiment's samples are sized, from its statistics' settings. */
export function sizingOf(
	settings: StatsSettings,
	minimumDetectableEffect: number,
	power = DEFAULT_POWER,
): Sizing {
	return {
		minimum_detectable_effect: minimumDetectableEffect,
		alpha: sizingAlphaOf(settings),
		power,
		sequential:
			settings.method === "frequentist" && settings.sequential
				? { tuning_parameter: settings.tuning_parameter }
				: null,
	};
}

/**
 * What a control's sums give to size by, where they give a statistic: its
 * value, and its variance per exposed one — a mean's as measured, s² over its
 * sums (Plovent's, where PostHog guesses it from the mean), a ratio's or a
 * retention's by the delta method (PostHog's).
 */
export function baselineOfSums(
	metricType: CalculatorMetricType,
	sums: Omit<ValidatedSums, "validation_failures"> & { validation_failures?: readonly string[] },
): Baseline | null {
	if ((sums.validation_failures ?? []).length > 0) return null;
	const value = calculateBaselineValue(sums, metricType);
	// Its variance from its draws: of a sampled project, the kept, its mean theirs.
	const drawn = drawnSums(sums);
	if (value === null || !Number.isFinite(value)) return null;
	if (metricType === "funnel") return { metric_type: metricType, value, variance: null };
	if (metricType === "ratio" || metricType === "retention") {
		return {
			metric_type: metricType,
			value,
			variance: calculateVarianceFromStats(value, metricType, sums),
		};
	}
	const n = drawn.number_of_samples;
	const variance =
		n > 1
			? statisticVariance({ kind: "mean", n, sum: drawn.sum, sum_squares: drawn.sum_squares })
			: null;
	return { metric_type: metricType, value, variance };
}

/** A variant's interval: credible or confidence. */
const intervalOf = (variant: VariantResult): [number, number] | null =>
	variant.method === "bayesian" ? variant.credible_interval : variant.confidence_interval;

/**
 * How a variant stands: significant, better or worse for the goal; else
 * flat where its interval falls short of `flat` in the goal's direction, the
 * effect it was sized for; else still open. Without a statistic, unclear.
 */
function outcomeOf(
	variant: VariantResult,
	goal: "increase" | "decrease",
	flat: number | null,
): Outcome {
	if (variant.validation_failures.length > 0 || variant.significant === null) {
		return "insufficient";
	}
	const toward = goal === "decrease" ? -1 : 1;
	if (variant.significant) return (variant.delta ?? 0) * toward > 0 ? "wins" : "loses";
	const interval = intervalOf(variant);
	if (interval && flat !== null && flat > 0) {
		// The most the data still allow it to have moved toward the goal.
		const most = goal === "decrease" ? -interval[0] : interval[1];
		if (most < flat) return "flat";
	}
	return "open";
}

/** A lift as people read it: `+12%`, or an amount where it is absolute. */
function lift(value: number, difference: "relative" | "absolute"): string {
	if (difference === "absolute") {
		const shown =
			Math.abs(value) >= 0.01 || value === 0
				? Number(value.toPrecision(2)).toString()
				: value.toExponential(1);
		return `${value > 0 ? "+" : ""}${shown}`;
	}
	const pct = value * 100;
	const shown = Math.abs(pct) >= 10 ? Math.round(pct).toString() : Number(pct.toPrecision(2));
	return `${pct > 0 ? "+" : ""}${shown}%`;
}

const range = (interval: [number, number], difference: "relative" | "absolute") =>
	`${lift(interval[0], difference)} to ${lift(interval[1], difference)}`;

/** A count as people read it: `1,300`. */
const count = (value: number) => Math.round(value).toLocaleString("en-US");

/** Days as people read them. */
const days = (value: number) => (value === 1 ? "1 day" : `${count(value)} days`);

/** A share as people read it, rounded down, so one short of a bar never reads as at it: `49%`. */
function percent(share: number): string {
	const pct = Math.floor(share * 100);
	return pct === 0 && share > 0 ? "under 1%" : `${pct}%`;
}

/** A metric's window in words: `their 7-day window from their first exposure`. */
function windowWords(reading: MaturityReading): string {
	const { amount, unit, anchor } = reading.window;
	return anchor === "exposure"
		? `their ${amount}-${unit} window from their first exposure`
		: `their ${amount}-${unit} retention window from their start event`;
}

/** A window in ms: a month as 30 days, for a projection. */
const windowMs = (reading: MaturityReading) =>
	reading.window.amount * UNIT_SECONDS[reading.window.unit] * 1000;

/**
 * The least matured share among the arms `keys` names, of those with any
 * exposed; null where none has.
 */
function leastShare(maturity: MaturitySummary, keys: ReadonlySet<string>): number | null {
	const shares = maturity.arms
		.filter((arm) => keys.has(arm.key) && arm.share !== null)
		.map((arm) => arm.share as number);
	return shares.length > 0 ? Math.min(...shares) : null;
}

/**
 * Whether a windowed metric's results are too immature to read a decision
 * or a harm from: some arm they rest on under `MATURED_SHARE_TO_DECIDE`,
 * and the results not of the matured alone.
 */
function immature(maturity: MaturitySummary | undefined, keys: ReadonlySet<string>): boolean {
	if (!maturity || maturity.only_matured) return false;
	const least = leastShare(maturity, keys);
	return least !== null && least < MATURED_SHARE_TO_DECIDE;
}

/**
 * The verdict on an experiment's results, or null where its first primary
 * metric has no answer to read: none failing, or no primary metric at all.
 */
export function verdictOf(input: VerdictInput): Verdict | null {
	const decides = input.metrics.find((metric) => metric.role === "primary");
	if (!decides?.results) return null;
	const { baseline, variant_results: tested } = decides.results;
	const { settings } = input;
	const difference = settings.difference_type;
	const until = input.end === null ? input.now : Math.min(input.now, input.end);
	const elapsed = Math.max(0, (until - input.start) / DAY_MS);
	const ended = input.end !== null && input.end <= input.now;
	const limit = input.max_duration_days ?? DEFAULT_MAX_DURATION_DAYS;
	const pastLimit = input.max_duration_days !== null && elapsed >= input.max_duration_days;
	const over = ended || pastLimit;

	// What it was sized for: the control's sums now, else the estimate kept at launch.
	const sizing = sizingOf(settings, input.minimum_detectable_effect, input.power);
	const control = baselineOfSums(decides.metric_type, baseline);
	// Draws as the exposed count: as many people as each kept one stands for, of a sampled project.
	const sides = [baseline, ...tested];
	const perDraw =
		sides.reduce((sum, side) => sum + side.number_of_samples, 0) /
		sides.reduce((sum, side) => sum + effectiveSamples(side), 0);
	const people = (draws: number) =>
		perDraw === 1 || !Number.isFinite(perDraw) ? draws : Math.ceil(draws * perDraw);
	const sized = control ? samplePerVariant(control, sizing) : null;
	let perVariant = sized === null ? null : people(sized);
	let source: Verdict["sized_for"]["source"] = perVariant === null ? null : "results";
	const arms = 1 + tested.length;
	// The launch's is in people already, its estimate's draws counted in those it stood for then.
	if (perVariant === null && input.recommended_sample_size && input.recommended_sample_size > 0) {
		perVariant = Math.ceil(input.recommended_sample_size / arms);
		source = "launch";
	}
	const leastExposed = people(MINIMUM_EXPOSURES);

	// Exposures a day so far, and each variant's at its share of the split.
	const exposures: Record<string, number> = { [baseline.key]: baseline.number_of_samples };
	for (const variant of tested) exposures[variant.key] = variant.number_of_samples;
	const total = Object.values(exposures).reduce((sum, n) => sum + n, 0);
	const rate = calculateExposureRate(total, elapsed);
	// A cut variant gains no one: nothing waits on it.
	const keys = Object.keys(exposures).filter((key) => !input.cut?.[key]);
	const weights = keys.map((key) => input.weights?.[key] ?? 1);
	const weightTotal = weights.reduce((sum, weight) => sum + weight, 0);
	const armRate = (key: string) => {
		const share = (input.weights?.[key] ?? 1) / weightTotal;
		return rate === null ? null : rate * share;
	};
	/** Days until every variant has `target`, each at its share of the rate so far. */
	const daysTo = (target: number): number | null => {
		let most = 0;
		for (const key of keys) {
			const left = target - (exposures[key] ?? 0);
			if (left <= 0) continue;
			const r = armRate(key);
			if (r === null || !(r > 0)) return null;
			most = Math.max(most, left / r);
		}
		return Math.ceil(most);
	};

	// The effect it was sized for, as its lift is taken: an absolute one is of the control's mean.
	const effect = input.minimum_detectable_effect / 100;
	const flat =
		difference === "relative"
			? effect
			: control && control.value > 0
				? effect * control.value
				: null;
	const cutOf = (key: string) => input.cut?.[key];
	const standings: VariantStanding[] = tested.map((variant) => {
		const cut = cutOf(variant.key);
		return {
			key: variant.key,
			outcome: outcomeOf(variant, decides.goal, flat),
			delta: variant.delta,
			interval: intervalOf(variant),
			exposures: variant.number_of_samples,
			...(cut ? { cut: { at: cut.at, reason: cut.reason } } : {}),
		};
	});
	// What its guardrails cut, said with whatever is decided of the rest.
	const cutWords = standings
		.filter((one) => one.cut)
		.map(
			(one) =>
				` ${one.key} was cut by its guardrails at ${one.cut?.at} (${one.cut?.reason.replace(/\.$/, "")}): those exposed to it before stay its own, their outcomes counted up to the cut, and it is never shipped.`,
		)
		.join("");
	const live = standings.filter((one) => !one.cut);
	// How much of its sample has had the deciding metric's window, of the arms it rests on (§5.18).
	const maturity = decides.results.maturity;
	const restsOn = new Set([baseline.key, ...live.map((one) => one.key)]);
	const least = maturity ? leastShare(maturity, restsOn) : null;
	const maturing = live.length > 0 && immature(maturity, restsOn);
	const completeAt =
		maturity && maturity.window.anchor === "exposure" && ended
			? (input.end as number) + windowMs(maturity)
			: null;
	const maturityWords =
		!maturity || maturity.exposed === 0
			? ""
			: maturity.only_matured
				? ` It counts only the ${count(maturity.matured)} of ${count(maturity.exposed)} exposed who have had ${windowWords(maturity)} (\`only_matured\`); the rest join as theirs passes.`
				: ` ${percent(maturity.share ?? 0)} of its ${count(maturity.exposed)} exposed have had ${windowWords(maturity)}; the rest count what they did so far.`;
	const reached = perVariant !== null && keys.every((key) => (exposures[key] ?? 0) >= perVariant);
	const sequential = sizing.sequential !== null && sizing.sequential !== undefined;
	// Whether a significance can be acted on now: a sequential test's at any time; else once sized, or over.
	const actable = sequential || reached || over;
	// A cut variant's harm is acted on already: said as its cut, never asked to be paused again.
	const harmed = harmsOf(input, decides, !actable).filter((one) => !input.cut?.[one.variant]);

	const name = decides.name;
	// In the words, quoted, as every name a person gave is in Plovent's messages (agentpolicy's `quoted`).
	const named = JSON.stringify(name);
	const sizedFor = {
		minimum_detectable_effect: input.minimum_detectable_effect,
		sample_per_variant: perVariant,
		source,
		days: Number(elapsed.toFixed(2)),
		exposures_per_day: rate === null ? null : Number(rate.toPrecision(4)),
		max_duration_days: limit,
	};
	const made = (
		decision: Decision,
		fields: Partial<Verdict> & { recommendation: string },
	): Verdict => ({
		decision,
		final: false,
		reason: null,
		variant: null,
		metric: { uuid: decides.uuid, name, goal: decides.goal },
		difference,
		projected_days: null,
		sized_for: sizedFor,
		variants: standings,
		harmed,
		maturity: maturity
			? {
					least_share: least,
					needed: MATURED_SHARE_TO_DECIDE,
					only_matured: maturity.only_matured,
					complete_at: completeAt === null ? null : new Date(completeAt).toISOString(),
				}
			: null,
		...(input.bandit ? { bandit: BANDIT_VERDICT_NOTE } : {}),
		...fields,
		// How much has matured, said wherever it is not what is decided on.
		recommendation: `${fields.recommendation}${cutWords}${fields.reason === "maturing" ? "" : maturityWords}${input.bandit ? ` ${BANDIT_VERDICT_NOTE}` : ""}`,
	});
	const sizedWords = `the ${input.minimum_detectable_effect}% change in ${named} it was sized for`;

	// A winner, once its significance can be acted on.
	const toward = decides.goal === "decrease" ? -1 : 1;
	const winners = live
		.filter((one) => one.outcome === "wins")
		.sort((a, b) => (b.delta ?? 0) * toward - (a.delta ?? 0) * toward);
	const best = winners[0];
	const moved = (one: VariantStanding) =>
		`${one.key} moved ${named} ${lift(one.delta ?? 0, difference)}${one.interval ? ` (${range(one.interval, difference)})` : ""} against ${baseline.key}, significantly`;
	// A bandit's winner waits a week: an arm starved over a weekend has not been read over one.
	const young = input.bandit === true && !ended && elapsed < BANDIT_WINNER_DAYS;
	if (best && !maturing && young && harmed.length === 0) {
		const left = Math.max(1, Math.ceil(BANDIT_WINNER_DAYS - elapsed));
		return made("keep_running", {
			reason: "bandit_early",
			projected_days: left,
			recommendation: `Keep it running: ${moved(best)}, but a bandit names no winner before ${days(BANDIT_WINNER_DAYS)}, so every weekday has been read, an arm it gave little to over a dip among them. Read it again in about ${days(left)}.`,
		});
	}
	if (best && actable && !maturing && !young) {
		const own = harmed.filter((one) => one.variant === best.key);
		if (own.length > 0) {
			return made("keep_control", {
				final: true,
				reason: "trade_off",
				recommendation: `Keep ${baseline.key} unless a person decides otherwise: ${moved(best)}, but it also harmed ${own.map((one) => JSON.stringify(one.name)).join(", ")}, significantly. A trade-off between them is a person's to decide, not an agent's to ship over.`,
			});
		}
		return made("ship", {
			final: true,
			variant: best.key,
			recommendation: `Ship ${best.key}: ${moved(best)}${reached ? `, with the ${count(perVariant as number)} exposed a variant it was sized for` : ""}. Ship it with \`update_experiment\`, \`action: "ship"\`, where the project's ceiling allows, or ask a person to.`,
		});
	}

	// A guardrail harmed, whatever its goal says yet: stop it, as a guardrail's breach would.
	if (harmed.length > 0) {
		const words = harmed
			.map(
				(one) =>
					`${one.variant} moved ${JSON.stringify(one.name)} ${lift(one.delta ?? 0, difference)} against ${baseline.key}`,
			)
			.join("; ");
		const how = actable
			? "significantly the wrong way"
			: "significantly the wrong way, by a sequential test, which holds however early it is read";
		const wait = best
			? `Don't wait for ${named}, where ${best.key} leads early:`
			: "Don't wait to read it again:";
		const ask = input.may_stop === false;
		return made("keep_control", {
			final: true,
			reason: "harmed",
			recommendation: ended
				? `Keep ${baseline.key}: ${words}, ${how}.`
				: ask
					? `Tell a person now, and ask them to pause it, as this project leaves pausing an experiment to a person (\`stop_experiments\`): ${words}, ${how}. ${wait} whether it goes on, and at what cost, is theirs to decide.`
					: `Pause it now with \`update_experiment\`, \`action: "pause"\`, as a guardrail's breach would, and tell the person you did and why: ${words}, ${how}. ${wait} whether it goes on, and at what cost, is a person's to decide.`,
		});
	}

	// Too little of its sample has had its window: nothing is decided on it yet, either way.
	if (maturing && maturity) {
		const arm = maturity.arms
			.filter((one) => restsOn.has(one.key) && one.share !== null)
			.sort((a, b) => (a.share as number) - (b.share as number))[0] as (typeof maturity.arms)[0];
		// When half have had it, arrivals even: the run's middle plus the window once it ended,
		// else twice the window from its start.
		const half = ended
			? (input.start + (input.end as number)) / 2 + windowMs(maturity)
			: input.start + 2 * windowMs(maturity);
		const projected = Math.max(1, Math.ceil((half - Date.parse(maturity.as_of)) / DAY_MS));
		const why = `only ${percent(least as number)} of ${arm.key}'s ${count(arm.exposed)} exposed have had ${windowWords(maturity)}, under the ${percent(MATURED_SHARE_TO_DECIDE)} it needs to decide: the rest have counted only part of theirs, so a lift now is mostly of the outcomes that come soonest`;
		const instead =
			"Or read only those whose window has passed, with `only_matured`, before deciding.";
		return made("keep_running", {
			reason: "maturing",
			projected_days: projected,
			recommendation: ended
				? `Wait to decide on ${named}: it has ended and exposes no one else, but ${why}. Read it again in about ${days(projected)}${completeAt === null ? "" : `; every window has passed by ${new Date(completeAt).toISOString()}`}. ${instead}`
				: `Keep it running, and wait to decide on ${named}: ${why}. At an even pace, half have had theirs in about ${days(projected)}; read it again then. ${instead}`,
		});
	}

	if (best) {
		const projected = perVariant === null ? null : daysTo(perVariant);
		const before =
			perVariant === null
				? "before anything could size what it needs"
				: `before the ${count(perVariant)} exposed a variant it was sized for`;
		return made("keep_running", {
			reason: "early_significance",
			projected_days: projected,
			recommendation: `Keep it running: ${moved(best)}, but ${before}, and a significance reached early can turn back as people arrive.${projected === null ? "" : ` At its rate so far that is about ${days(projected)} more.`} Read it again then; don't ship on it now.`,
		});
	}

	// Every variant cut by its guardrails: nothing is left to test.
	if (standings.length > 0 && live.length === 0) {
		return made("keep_control", {
			final: true,
			recommendation: `Keep ${baseline.key}: its guardrails cut every test variant. End it with \`update_experiment\`, \`action: "end"\`, conclusion \`lost\`, and turn its flag off.`,
		});
	}
	// Every variant worse, or ruled out from the effect it was sized for.
	if (live.length > 0 && live.every((one) => one.outcome === "loses" || one.outcome === "flat")) {
		const lost = live.filter((one) => one.outcome === "loses");
		const words = live
			.map((one) =>
				one.outcome === "loses"
					? `${one.key} moved ${named} ${lift(one.delta ?? 0, difference)}, significantly the wrong way`
					: `${one.key} moved it ${lift(one.delta ?? 0, difference)}${one.interval ? ` (${range(one.interval, difference)})` : ""}, short of ${sizedWords}`,
			)
			.join("; ");
		return made("keep_control", {
			final: true,
			recommendation: `Keep ${baseline.key}: ${words}. End it with \`update_experiment\`, \`action: "end"\`, conclusion \`${lost.length > 0 ? "lost" : "inconclusive"}\`, and turn its flag off.`,
		});
	}

	// Undecided: how long it would take, and whether it has that long.
	const statistic = live.filter((one) => one.outcome === "open" && one.interval);
	let projected: number | null = null;
	if (perVariant !== null && !reached) projected = daysTo(perVariant);
	else if (reached && statistic.length > 0)
		projected = settleDays(statistic, flat, exposures, armRate, toward);
	const allowed = live
		.map((one) =>
			one.interval
				? `${one.key} from ${range(one.interval, difference)}`
				: `${one.key} anything yet (${count(one.exposures)} exposed, under the ${count(leastExposed)} a variant any statistic needs, or no statistic)`,
		)
		.join("; ");
	const instead =
		'End it (`update_experiment`, `action: "end"`, conclusion `inconclusive`) and ship the change as a guarded rollout instead: a flag widened rung by rung, watched by guardrails for errors (the `running-measured-changes` skill); or widen its rollout, or size it for a larger effect.';
	if (over) {
		return made("inconclusive", {
			final: true,
			reason: ended ? "ended" : "past_max_duration",
			projected_days: projected,
			recommendation: `Inconclusive: ${ended ? "it ended" : `its ${days(limit)} passed`} without a conclusion on ${named}. The data still allow ${allowed}. ${ended ? "Keep the control unless a person decides otherwise." : instead}`,
		});
	}
	if (projected !== null && elapsed + projected > limit) {
		const has = keys.map((key) => count(exposures[key] ?? 0)).join(" and ");
		const needs =
			perVariant === null
				? ""
				: reached
					? ` It has the ${count(perVariant)} exposed a variant it was sized for (${has}), but its estimate sits between no change and that effect: telling them apart takes more.`
					: ` It needs about ${count(perVariant)} exposed a variant for ${sizedWords}, and has ${has}.`;
		return made("inconclusive", {
			reason: "not_enough_traffic",
			projected_days: projected,
			recommendation: `Inconclusive: not enough traffic for ${sizedWords}.${needs} At ${count(rate ?? 0)} exposed a day so far, that is about ${days(projected)} more, past its limit of ${days(limit)}${input.max_duration_days === null ? " (`max_duration_days`, unless set)" : ""}. The data still allow ${allowed}. ${instead}`,
		});
	}
	if (perVariant === null) {
		const first = daysTo(leastExposed);
		return made("keep_running", {
			reason: "unsized",
			recommendation: `Keep it running, but it cannot be sized yet: nobody in ${baseline.key} counts toward ${named} so far, so a ${input.minimum_detectable_effect}% change has no baseline to measure from.${first === null || first === 0 ? "" : ` At its rate so far, its variants reach the ${count(leastExposed)} exposed any statistic needs in about ${days(first)}.`} Ask \`estimate_experiment\` how long it needs, from the traffic before it started.`,
		});
	}
	return made("keep_running", {
		projected_days: projected,
		recommendation: `Keep it running${projected === null ? "" : `: about ${days(projected)} more`}${rate === null ? "" : ` at ${count(rate)} exposed a day`}, until ${reached ? "its interval narrows enough to decide" : `each variant has the ${count(perVariant)} exposed it was sized for`} on ${named}. Read the results again then, not before.`,
	});
}

/** What the statistics read a metric as, where it does not say: a threshold's mean as a funnel's proportion. */
function kindOf(metric: VerdictMetric): MetricKind {
	if (metric.kind) return metric.kind;
	const type = metric.metric_type;
	return { kind: type === "mean_count" || type === "mean_sum_or_avg" ? "mean" : type };
}

/**
 * The guardrails a test variant went significantly against the goal of: its
 * secondary metrics and those its guardrails name, the deciding one aside.
 * Read `early`, each is judged again as a guardrail check judges a breach —
 * a frequentist sequential test from its sums, at the guardrails' `alpha`,
 * each side past their `min_exposures` in draws — since a fixed-horizon or
 * Bayesian significance read early is a peek; else as its own statistics say.
 */
function harmsOf(input: VerdictInput, decides: VerdictMetric, early: boolean): Verdict["harmed"] {
	const guard = input.guardrails;
	const least = guard?.min_exposures ?? HARM_MIN_EXPOSURES;
	const test: StatsSettings = {
		...input.settings,
		method: "frequentist",
		sequential: true,
		alpha: guard?.alpha ?? sizingAlphaOf(input.settings),
		// As a guardrail check asks: the default, not the experiment's.
		tuning_parameter: DEFAULT_SEQUENTIAL_TUNING_PARAMETER,
	};
	const harmed: Verdict["harmed"] = [];
	for (const metric of input.metrics) {
		if (metric === decides || !metric.results) continue;
		if (metric.role !== "secondary" && !guard?.metrics?.includes(metric.uuid)) continue;
		const { baseline, variant_results: tested } = metric.results;
		// A windowed metric too immature to read either way (§5.18): its guardrails, which read
		// only the matured, judge it instead.
		const rests = new Set([
			baseline.key,
			...tested.filter((one) => !input.cut?.[one.key]).map((one) => one.key),
		]);
		if (immature(metric.results.maturity, rests)) continue;
		let read: readonly VariantResult[] = tested;
		if (early) {
			const judged = tested.filter(
				(one) =>
					Math.min(effectiveSamples(one), effectiveSamples(one.matched_baseline ?? baseline)) >=
					least,
			);
			if (judged.length === 0) continue;
			const kind = kindOf(metric);
			// CUPED's sums are there where it was asked, as a guardrail check keeps it.
			const cuped = baseline.covariate_sum !== undefined;
			// A cut variant against the baseline over the same windows, as its results were (§5.45).
			const matched = judged.filter((one) => one.matched_baseline !== undefined);
			read = experimentResults(
				cuped ? { ...kind, cuped } : kind,
				[
					baseline,
					...judged,
					...matched.flatMap((one) => [
						{ ...(one.matched_baseline as ValidatedSums), key: matchedKey(one.key, "baseline") },
						{ ...one, key: matchedKey(one.key, "variant") },
					]),
				],
				baseline.key,
				test,
				matched.map((one) => one.key),
			).variant_results;
		}
		const toward = metric.goal === "decrease" ? -1 : 1;
		for (const result of read) {
			if (!result.significant || result.validation_failures.length > 0) continue;
			if ((result.delta ?? 0) * toward < 0) {
				harmed.push({
					uuid: metric.uuid,
					name: metric.name,
					variant: result.key,
					delta: result.delta,
				});
			}
		}
	}
	return harmed;
}

/**
 * Days until an open variant's interval, its estimate holding, narrows enough
 * to decide: to exclude no change, or the effect it was sized for, whichever
 * is nearer. An interval narrows as one over √n.
 */
function settleDays(
	open: readonly VariantStanding[],
	flat: number | null,
	exposures: Readonly<Record<string, number>>,
	armRate: (key: string) => number | null,
	toward: number,
): number | null {
	let most = 0;
	for (const one of open) {
		const interval = one.interval as [number, number];
		const half = (interval[1] - interval[0]) / 2;
		const estimate = one.delta ?? (interval[0] + interval[1]) / 2;
		const target = Math.max(Math.abs(estimate), flat === null ? 0 : flat - estimate * toward);
		if (!(target > 0) || !(half > 0)) return null;
		const n = Math.min(...Object.values(exposures));
		const needed = n * (half / target) ** 2;
		const r = Math.min(
			...Object.keys(exposures).map((key) => armRate(key) ?? Number.POSITIVE_INFINITY),
		);
		if (!Number.isFinite(r) || !(r > 0)) return null;
		most = Math.max(most, Math.max(0, needed - n) / r);
	}
	return Math.ceil(most);
}
