/**
 * How long an experiment needs (API.md §5.39): `POST /v0/experiments/estimate`,
 * and `POST /v0/experiments/{id}/estimate` for one kept. PostHog's
 * running-time calculator (its `calculate_running_time` view and
 * `RunningTimeCalculationInputSerializer`, in
 * `products/experiments/backend/presentation/` at `7010e51`: its inputs,
 * derivations and refusals; its math ported in `@plovent/query`'s
 * `experiment-estimate.ts`), fed from the project's events where it is not
 * told:
 *
 * - **Its eligible traffic:** everyone the experiment would expose over the
 *   last `days` (14 unless said): a proxy, `traffic`, such as views of the
 *   pages it changes; its custom exposure's event or action; or its flag's
 *   every call, whatever the flag answered; or, where none of those has
 *   anyone, every page viewed, the most it could be. Each one once, as the
 *   experiment counts them, the test accounts and the cookieless visitors its
 *   verdict would leave out left out.
 * - **Its metric's baseline:** the metric over those people from their first
 *   eligible event, as the experiment would read it: a conversion rate, or a
 *   mean and its variance. Or PostHog's inputs: `baseline_value` and
 *   `variance`, or `baseline_stats`.
 * - **What it answers:** PostHog's `recommended_sample_size` and
 *   `recommended_running_time_days`, and Plovent's: the sample a variant
 *   needs at the experiment's level and power, the days that takes at its
 *   rollout and split and at full rollout, the guardrails' days to
 *   `min_exposures` and what they could see then, a guarded rollout's days
 *   rung by rung; and which to run — an experiment, or a guarded rollout
 *   where an experiment cannot conclude within its limit — with a warning
 *   that says why.
 * - **One running** is sized from its own control's sums and its exposures
 *   so far, as PostHog's automatic mode; until its control gives a
 *   statistic, from the traffic before it started.
 * - **Of a sampled project** (API.md §3.10), as its verdict sizes it
 *   (`experiment-verdict.ts`): the sample a variant needs is of draws, each
 *   kept person one, since that is what its statistics count
 *   (`effectiveSamples`); its traffic and exposures are of the people the
 *   kept stand for. So the draws are counted in people, as many as each
 *   kept one stands for — its traffic's, or for one running its exposures',
 *   every variant's together — and its days are those people over its
 *   people a day: as long as an unsampled project with only its kept
 *   traffic would take, at one in 8 eight times an unsampled one's with as
 *   many people. Its `recommended_sample_size`, and so what a launch keeps,
 *   is in people, as PostHog's is of exposures, and its verdict reads it so.
 *   A guardrail's `min_exposures` are draws too: its days are to the people
 *   they stand for.
 */

import {
	armsOf,
	type ExperimentRead,
	experimentQuestion,
	type GuardrailSettings,
	guardrailSettingsOf,
	metricNameOf,
	type ResolvedMetric,
	resolvedMetrics,
	ruleOf,
	statsSettingsOf,
	type StoredExperiment,
} from "@plovent/flags";
import {
	type Allocation,
	type Baseline,
	baselineOfSums,
	type BaselineStats,
	calculateBaselineValue,
	calculateExposureRate,
	calculateRunningTimeDays,
	calculateVariance,
	calculateVarianceFromStats,
	type CalculatorMetricType,
	calculatorMetricType,
	DEFAULT_MAX_DURATION_DAYS,
	DEFAULT_MINIMUM_DETECTABLE_EFFECT,
	DEFAULT_POWER,
	daysToSample,
	detectableShift,
	effectiveSamples,
	type ExperimentResults,
	rolloutDays,
	samplePerVariant,
	type Sizing,
	sizingOf,
	slowestArmPerDay,
	type VariantSums,
} from "@plovent/query";
import * as v from "valibot";
import { agentWritesOf } from "./agentpolicy.ts";
import { ApiError, invalid, json, notFound } from "./errors.ts";
import type { EligibleAnswer } from "./experiments.ts";
import { ExperimentEstimateRequest, SavedExperimentEstimateRequest } from "./experimentschema.ts";
import { problemOf } from "./issues.ts";
import { refuseNul } from "./nul.ts";
import { readQuestion, type WholeQuestion } from "./question.ts";
import type { ExperimentsAsked } from "./savedexperiments.ts";
import { settingsOf } from "./settings.ts";
import { iso } from "./time.ts";

type Json = Record<string, unknown>;

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/** How far back eligible traffic is read, unless said: two whole weeks. */
export const DEFAULT_ESTIMATE_DAYS = 14;

/** Where the traffic counted came from. */
export type TrafficSource = "proxy" | "exposure" | "flag" | "pageviews" | "experiment" | "given";

/** What was counted of the traffic. */
export interface Traffic {
	source: TrafficSource;
	/** The window read, ISO 8601; null for traffic given. */
	from: string | null;
	to: string | null;
	days: number | null;
	/** The eligible in the window, each once; null for traffic given. */
	units: number | null;
	/** The eligible a day, before any rollout: units over days. */
	per_day: number;
}

/** An estimate, as both routes answer it. */
export interface Estimate {
	metric: { uuid: string | null; name: string | null } | null;
	/** PostHog's calculator's four. */
	metric_type: CalculatorMetricType;
	baseline_value: number | null;
	variance: number | null;
	recommended_sample_size: number | null;
	recommended_running_time_days: number | null;
	/** Plovent's. */
	minimum_detectable_effect: number;
	alpha: number;
	power: number;
	sequential: boolean;
	sample_size_per_variant: number | null;
	baseline_source: "given" | "measured" | "results" | null;
	traffic: Traffic | null;
	/** Exposed a day, every variant, at its rollout. */
	exposure_rate_per_day: number | null;
	rollout_percentage: number;
	weights: number[];
	/** Days until every variant has its sample: from now, or for one running, from its start. */
	days: number | null;
	days_at_full_rollout: number | null;
	/** For one running: its days so far, and those left. */
	days_elapsed?: number;
	days_remaining?: number | null;
	max_duration_days: number;
	/** Whether it concludes within its limit at its rollout; null where nothing sizes it. */
	concludes: boolean | null;
	guardrails: {
		min_exposures: number;
		/** Days until its smallest variant has them, at its rollout and split; at full rollout. */
		days: number | null;
		days_at_full_rollout: number | null;
		/** Then: the least rise in exceptions per exposed one they would breach on, over a clean control. */
		detectable_exceptions: number | null;
		/** A guarded rollout of a flag instead, rung by rung: days until those served and those missed each have them. */
		rollout: Array<{ rollout_percentage: number; days: number | null }>;
	};
	recommendation: "experiment" | "guarded_rollout" | null;
	warning: string | null;
	/**
	 * Of a sampled project only: the people each kept one stands for, and the
	 * draws a variant needs, the kept, which `sample_size_per_variant` counts
	 * in those people.
	 */
	sampled?: { people_per_kept: number; kept_per_variant: number | null };
}

/** What a measurement of eligible traffic is asked with. */
interface Measuring {
	metric: Json;
	flag: string | null;
	exposure: Json | null;
	traffic: Json | null;
	cookieless: "control" | "visit_days" | "visits";
	filter_test_accounts: boolean;
	group?: number | null;
	days: number;
	/** Where the window ends: now, or a running experiment's start. */
	until: number;
	run: Json;
}

/** The window read: whole hours, so the same estimate within the hour is one cached question. */
function windowOf(until: number, days: number): { from: number; to: number } {
	const to = Math.floor(until / HOUR_MS) * HOUR_MS;
	return { from: to - days * DAY_MS, to };
}

/** An eligible-traffic question, read as `/v0/query` reads one. */
function eligibleQuestion(m: Measuring, exposure: Json | null, zone: string): WholeQuestion {
	const { from, to } = windowOf(m.until, m.days);
	return readQuestion({
		kind: "experiment",
		flag: m.flag ?? "$estimate",
		external: true,
		variants: ["eligible"],
		...(m.group === null || m.group === undefined ? {} : { aggregation_group_type_index: m.group }),
		window: { from: iso(from), to: iso(to - 1) },
		timezone: zone,
		...(exposure ? { exposure } : {}),
		...(m.group === null || m.group === undefined ? { cookieless: m.cookieless } : {}),
		multiple_variants: "exclude",
		filter_test_accounts: m.filter_test_accounts,
		metric: m.metric,
		...m.run,
	}) as WholeQuestion;
}

/**
 * The eligible traffic and the metric over it: the first of a proxy, the
 * experiment's exposure, or its flag's calls that has anyone, then every
 * page viewed. Null for a dry run, whose price is in `meta`.
 */
async function measure(
	a: ExperimentsAsked,
	m: Measuring,
): Promise<{ traffic: Traffic; sums: VariantSums } | { dry: EligibleAnswer["meta"] }> {
	const eligible = a.eligible;
	if (!eligible) {
		throw new ApiError(404, {
			type: "invalid_request",
			code: "not_configured",
			detail:
				"an estimate reads the project's events, which this deployment cannot: give `exposure_rate_per_day` and a baseline instead",
		});
	}
	const tries: Array<[TrafficSource, Json | null]> = [];
	if (m.traffic) tries.push(["proxy", m.traffic]);
	else if (m.exposure) tries.push(["exposure", m.exposure]);
	else if (m.flag) tries.push(["flag", null]);
	tries.push(["pageviews", { event: "$pageview" }]);
	const { from, to } = windowOf(m.until, m.days);
	let last: { traffic: Traffic; sums: VariantSums } | null = null;
	for (const [source, exposure] of tries) {
		const answer = await eligible(eligibleQuestion(m, exposure, a.zone));
		if (!answer.sums) return { dry: answer.meta };
		const units = answer.sums.number_of_samples;
		last = {
			traffic: {
				source,
				from: iso(from),
				to: iso(to),
				days: m.days,
				units,
				per_day: Number((units / m.days).toPrecision(4)),
			},
			sums: answer.sums,
		};
		// A proxy or an exposure named is what was asked, anyone or not; a flag no one called yet is not.
		if (units > 0 || source !== "flag") return last;
	}
	return last as { traffic: Traffic; sums: VariantSums };
}

/** PostHog's inputs, as the calculator's view reads them: its baseline and variance, or both from its stats. */
function givenBaseline(
	type: CalculatorMetricType,
	body: { baseline_value?: number | null; variance?: number | null; baseline_stats?: unknown },
): Baseline | null {
	const stats = (body.baseline_stats ?? null) as BaselineStats | null;
	const value = body.baseline_value ?? (stats ? calculateBaselineValue(stats, type) : null);
	if (value === null || value === undefined) return null;
	const variance =
		body.variance ??
		(stats ? calculateVarianceFromStats(value, type, stats) : calculateVariance(type, value));
	return { metric_type: type, value, variance };
}

/** What sizes it, and what it has so far where it runs. */
interface Sized {
	metric: Estimate["metric"];
	type: CalculatorMetricType;
	baseline: Baseline | null;
	baselineSource: Estimate["baseline_source"];
	traffic: Traffic | null;
	sizing: Sizing;
	allocation: Allocation;
	max: number;
	guardrails: GuardrailSettings;
	ladder: readonly number[];
	/** One running: its exposures so far by variant, in the split's order, and its days. */
	running?: { exposures: number[]; elapsed: number };
	/** The people each kept one stands for, of a sampled project (`peoplePerKept`); 1 of one not. */
	perKept: number;
	/** The metric's name, for the warning's words. */
	name: string;
}

/** The days until each variant has `target`, each at its share of `perDay` exposed a day. */
function daysLeft(
	target: number,
	exposures: readonly number[],
	perDay: number | null,
	weights: readonly number[],
) {
	if (perDay === null || !(perDay > 0)) return null;
	const total = weights.reduce((sum, weight) => sum + weight, 0);
	let most = 0;
	for (const [i, n] of exposures.entries()) {
		const left = target - n;
		// A variant given no one, as a cut one is, gains no one: nothing waits on it.
		if (left <= 0 || !((weights[i] ?? 0) > 0)) continue;
		const rate = (perDay * (weights[i] ?? 0)) / total;
		if (!(rate > 0)) return null;
		most = Math.max(most, left / rate);
	}
	return Math.ceil(most);
}

/**
 * The people each kept one stands for, of sums some sampled people are in:
 * their people over their draws, every side's together, as a verdict counts
 * them (`experiment-verdict.ts`). 1 where none was sampled, or none is there.
 */
function peoplePerKept(
	sides: ReadonlyArray<Pick<VariantSums, "number_of_samples" | "weight_sum_squares">>,
): number {
	const people = sides.reduce((sum, side) => sum + side.number_of_samples, 0);
	const kept = sides.reduce((sum, side) => sum + effectiveSamples(side), 0);
	const per = people / kept;
	return Number.isFinite(per) && per > 0 ? per : 1;
}

const count = (value: number) => Math.round(value).toLocaleString("en-US");
const daysWords = (value: number) => (value === 1 ? "1 day" : `${count(value)} days`);

/** The estimate, from what sizes it. */
function estimated(s: Sized): Estimate {
	const { sizing, allocation, traffic, baseline } = s;
	const k = allocation.weights.length;
	// Draws as people: as many as each kept one stands for, of a sampled project; its traffic is of them.
	const people = (draws: number) => (s.perKept === 1 ? draws : Math.ceil(draws * s.perKept));
	const kept = baseline ? samplePerVariant(baseline, sizing) : null;
	const perVariant = kept === null ? null : people(kept);
	const perDay = traffic?.per_day ?? null;
	const rate = perDay === null ? null : perDay * (allocation.rollout_percentage / 100);
	const full = { ...allocation, rollout_percentage: 100 };
	let days: number | null;
	let remaining: number | null = null;
	if (s.running) {
		remaining =
			perVariant === null
				? null
				: daysLeft(perVariant, s.running.exposures, rate, allocation.weights);
		days = remaining === null ? null : Math.ceil(s.running.elapsed + remaining);
	} else days = daysToSample(perVariant, perDay, allocation);
	const daysFull = daysToSample(perVariant, perDay, full);
	const total = perVariant === null ? null : perVariant * k;
	const m = s.guardrails.min_exposures;
	// Its guardrails' draws, as the people they stand for.
	const exposed = people(m);
	const guardDays = s.running
		? daysLeft(exposed, s.running.exposures, rate, allocation.weights)
		: daysToSample(exposed, perDay, allocation);
	const slowest = slowestArmPerDay(perDay, full);
	const concludes = days === null ? null : days <= s.max;
	const recommendation =
		perVariant === null || daysFull === null
			? null
			: daysFull <= s.max || (days !== null && days <= s.max)
				? "experiment"
				: "guarded_rollout";
	return {
		metric: s.metric,
		metric_type: s.type,
		baseline_value: baseline?.value ?? null,
		variance: baseline ? (s.type === "funnel" ? null : baseline.variance) : null,
		recommended_sample_size: total,
		recommended_running_time_days: calculateRunningTimeDays(total, rate),
		minimum_detectable_effect: sizing.minimum_detectable_effect,
		alpha: sizing.alpha,
		power: sizing.power,
		sequential: sizing.sequential !== null && sizing.sequential !== undefined,
		sample_size_per_variant: perVariant,
		baseline_source: s.baselineSource,
		traffic,
		exposure_rate_per_day: rate === null ? null : Number(rate.toPrecision(4)),
		rollout_percentage: allocation.rollout_percentage,
		weights: [...allocation.weights],
		days,
		days_at_full_rollout: daysFull,
		...(s.running
			? { days_elapsed: Number(s.running.elapsed.toFixed(2)), days_remaining: remaining }
			: {}),
		max_duration_days: s.max,
		concludes,
		guardrails: {
			min_exposures: m,
			days: guardDays,
			days_at_full_rollout: slowest === null ? null : Math.ceil(exposed / slowest),
			detectable_exceptions: detectableShift({
				mean: 0,
				variance: 0,
				treated: m,
				control: m,
				alpha: s.guardrails.alpha,
				way: "up",
				difference: "absolute",
				shape: "count",
			}),
			rollout: s.ladder
				.filter((rung) => rung > 0 && rung < 100)
				.map((rung) => ({ rollout_percentage: rung, days: rolloutDays(exposed, perDay, rung) })),
		},
		recommendation,
		warning: warningOf(s, { perVariant, days, daysFull, guardDays, perDay, exposed }),
		...(s.perKept === 1
			? {}
			: {
					sampled: {
						people_per_kept: Number(s.perKept.toPrecision(4)),
						kept_per_variant: kept,
					},
				}),
	};
}

/** What the estimate warns of, plainly, where it cannot conclude or its guardrails would see nothing for long. */
function warningOf(
	s: Sized,
	got: {
		perVariant: number | null;
		days: number | null;
		daysFull: number | null;
		guardDays: number | null;
		perDay: number | null;
		/** Its guardrails' `min_exposures` as the people they stand for. */
		exposed: number;
	},
): string | null {
	const sentences: string[] = [];
	const effect = `a ${s.sizing.minimum_detectable_effect}% change in ${s.name}`;
	if (s.traffic && s.traffic.units === 0) {
		sentences.push(
			`Nobody eligible in the last ${daysWords(s.traffic.days ?? 0)}: it cannot be sized on traffic it has not had. Name its pages with \`traffic\`, or wait for visitors.`,
		);
	} else if (got.perVariant === null) {
		sentences.push(
			`Nothing to size ${effect} by: its baseline is ${s.baseline ? (s.baseline.value === 0 ? "none" : "without spread") : "unknown"}. Give \`baseline_value\`, or a metric its eligible visitors reach.`,
		);
	} else if (
		got.daysFull !== null &&
		got.daysFull > s.max &&
		(got.days === null || got.days > s.max)
	) {
		sentences.push(
			`On this traffic it cannot conclude within ${daysWords(s.max)}: at ${count(got.perDay ?? 0)} eligible a day it needs about ${daysWords(got.days ?? got.daysFull)} at its ${s.allocation.rollout_percentage}% rollout${s.allocation.rollout_percentage < 100 ? `, ${daysWords(got.daysFull)} at full rollout,` : ""} to reach the ${count(got.perVariant)} a variant that ${effect} needs. Ship the change as a guarded rollout instead — a flag widened rung by rung while guardrails watch it for errors — or size it for a larger effect.`,
		);
	} else if (got.days !== null && got.days > s.max) {
		sentences.push(
			`At its ${s.allocation.rollout_percentage}% rollout it needs about ${daysWords(got.days)} to reach ${count(got.perVariant)} a variant, past ${daysWords(s.max)}; at full rollout about ${daysWords(got.daysFull ?? 0)}. Widen its rollout as far as the ladder allows.`,
		);
	}
	if (got.guardDays !== null && got.guardDays > Math.min(s.max, 7)) {
		sentences.push(
			`Its guardrails judge nothing until each variant has ${s.perKept === 1 ? `${s.guardrails.min_exposures} exposed` : `${s.guardrails.min_exposures} kept, about ${count(got.exposed)} exposed`}: about ${daysWords(got.guardDays)} at this rollout. Until then their checks are \`insufficient\`, which holds nothing up and rolls nothing back.`,
		);
	}
	return sentences.length > 0 ? sentences.join(" ") : null;
}

/** The project's guardrails and ladder, and its default for test accounts. */
async function projectOf(a: ExperimentsAsked) {
	const kept = settingsOf(await a.store.projectSettings());
	return {
		guardrails: guardrailSettingsOf(kept.guardrails),
		ladder: agentWritesOf(kept.agent_writes).ladder,
		testAccounts: kept.test_account_filters_default_checked,
	};
}

/** The question's run fields a body sends: `dry_run`, `refresh`, `max_bytes`. */
function runOf(body: { dry_run?: boolean; refresh?: boolean; max_bytes?: number }): Json {
	return {
		...(body.dry_run ? { dry_run: true } : {}),
		...(body.refresh ? { refresh: true } : {}),
		...(body.max_bytes === undefined ? {} : { max_bytes: body.max_bytes }),
	};
}

/** An even split of `n`: PostHog's `[50, 50]`, `[34, 33, 33]`. */
function evenWeights(n: number): number[] {
	const base = Math.floor(100 / n);
	return Array.from({ length: n }, (_, i) => base + (i < 100 - base * n ? 1 : 0));
}

const dryAnswer = (meta: unknown) => ({ dry_run: true, estimate: null, meta });

export type EstimateBody = v.InferOutput<typeof ExperimentEstimateRequest>;

/** An estimate's body, read and checked. */
export async function readEstimate(request: Request): Promise<EstimateBody> {
	const parsed = v.safeParse(ExperimentEstimateRequest, await bodyOf(request));
	if (!parsed.success) throw problemOf(parsed.issues, "an estimate");
	return parsed.output;
}

/**
 * Whether an estimate reads the project's events, and so needs `query:read`:
 * a metric with no baseline given, or traffic to count with no rate given.
 * PostHog's inputs alone read none.
 */
export function estimateReads(body: EstimateBody): boolean {
	const given = (body.baseline_value ?? null) !== null || (body.baseline_stats ?? null) !== null;
	if (body.metric && !given) return true;
	const rate = (body.exposure_rate_per_day ?? null) !== null;
	return !rate && Boolean(body.metric || body.traffic || body.exposure || body.feature_flag_key);
}

/** `POST /v0/experiments/estimate`: an experiment not kept, or PostHog's calculator's inputs. */
export async function estimateExperiment(
	a: ExperimentsAsked,
	body: EstimateBody,
): Promise<Response> {
	return json(await estimateOfBody(a, body));
}

/** An estimate of an experiment written as a body: the estimate route's, and a create's dry run's. */
export async function estimateOfBody(a: ExperimentsAsked, body: EstimateBody): Promise<Json> {
	const metricDoc = (body.metric ?? null) as Json | null;
	const given = body.baseline_value !== undefined && body.baseline_value !== null;
	const stats = body.baseline_stats !== undefined && body.baseline_stats !== null;
	if (!metricDoc && !given && !stats) {
		throw invalid(
			"missing_field",
			"Provide either baseline_value or baseline_stats, or a `metric` to measure over the eligible traffic.",
			"metric",
		);
	}
	const type = body.metric_type ?? (metricDoc ? calculatorMetricType(metricDoc) : null);
	if (!type) {
		throw invalid("missing_field", "`metric_type` says what `baseline_value` is of", "metric_type");
	}
	if ((type === "ratio" || type === "retention") && (given || stats) && !metricDoc) {
		const sent = body.baseline_stats as { denominator_sum?: number | null } | null | undefined;
		if (
			!(given && body.variance !== undefined && body.variance !== null) &&
			!sent?.denominator_sum
		) {
			throw invalid(
				"invalid_value",
				"Ratio and retention metrics require baseline_stats, or both baseline_value and variance.",
				sent ? "baseline_stats.denominator_sum" : "baseline_stats",
			);
		}
	}
	const project = await projectOf(a);
	const weights = body.variants
		? body.variants.map((one) => one.split_percent ?? one.rollout_percentage ?? 0)
		: evenWeights(body.number_of_variants ?? 2);
	const sizing = sizingOf(
		statsSettingsOf((body.stats ?? {}) as Json),
		body.minimum_detectable_effect ?? DEFAULT_MINIMUM_DETECTABLE_EFFECT,
		body.power ?? DEFAULT_POWER,
	);
	let baseline: Baseline | null = given || stats ? givenBaseline(type, body) : null;
	// What the project's events say each kept one stands for; PostHog's inputs alone, as given.
	let perKept = 1;
	let baselineSource: Estimate["baseline_source"] = baseline ? "given" : null;
	let traffic: Traffic | null =
		body.exposure_rate_per_day === undefined || body.exposure_rate_per_day === null
			? null
			: {
					source: "given",
					from: null,
					to: null,
					days: null,
					units: null,
					// Exposures a day as given are of everyone enrolled: before the rollout, as many again.
					per_day: body.exposure_rate_per_day / ((body.rollout_percentage ?? 100) / 100 || 1),
				};
	if (estimateReads(body)) {
		const measured = await measure(a, {
			metric: metricDoc
				? questionMetric(metricDoc)
				: { type: "mean", source: { event: "$pageview" } },
			flag: body.feature_flag_key ?? null,
			exposure: (body.exposure ?? null) as Json | null,
			traffic: (body.traffic ?? null) as Json | null,
			cookieless: body.cookieless ?? "control",
			filter_test_accounts: body.filter_test_accounts ?? project.testAccounts,
			days: body.days ?? DEFAULT_ESTIMATE_DAYS,
			until: a.now(),
			run: runOf(body),
		});
		if ("dry" in measured) return dryAnswer(measured.dry);
		traffic ??= measured.traffic;
		perKept = peoplePerKept([measured.sums]);
		if (!baseline && metricDoc) {
			baseline = baselineOfSums(type, measured.sums);
			baselineSource = "measured";
		}
	}
	return {
		estimate: estimated({
			metric: metricDoc
				? {
						uuid: typeof metricDoc.uuid === "string" ? metricDoc.uuid : null,
						name: typeof metricDoc.name === "string" ? metricDoc.name : null,
					}
				: null,
			type,
			baseline,
			baselineSource,
			traffic,
			sizing,
			allocation: { rollout_percentage: body.rollout_percentage ?? 100, weights },
			max: body.max_duration_days ?? DEFAULT_MAX_DURATION_DAYS,
			guardrails: project.guardrails,
			ladder: project.ladder,
			name: metricDoc ? metricName(metricDoc) : "the metric",
			perKept,
		}),
	};
}

/** A metric as the question reads it: what names it left out. */
function questionMetric(doc: Json): Json {
	const { uuid: _uuid, name: _name, goal: _goal, fingerprint: _f, breakdowns: _b, ...metric } = doc;
	return metric;
}

/** A metric doc's name, or what it counts. */
function metricName(doc: Json): string {
	return metricNameOf({
		uuid: "",
		role: "primary",
		saved_metric: null,
		name: typeof doc.name === "string" && doc.name !== "" ? doc.name : null,
		goal: "increase",
		metric: questionMetric(doc),
		breakdowns: null,
	});
}

async function bodyOf(request: Request): Promise<Json> {
	const text = await request.text();
	if (text.length > 256 * 1024) {
		throw new ApiError(413, {
			type: "invalid_request",
			code: "too_large",
			detail: "the body is over 262144 bytes",
		});
	}
	if (text.trim() === "") return {};
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		throw invalid("invalid_json", "the body is not JSON");
	}
	// A NUL refused, as `noteBody` refuses one for every other body (`nul.ts`, §3.6): this
	// reader hands its body to nothing that would.
	refuseNul(body);
	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		throw invalid("invalid_value", "the body must be a JSON object");
	}
	return body as Json;
}

// ---------------------------------------------------------------------------
// One kept.

type SavedBody = v.InferOutput<typeof SavedExperimentEstimateRequest>;

/** The metric an estimate of one kept sizes: the one named, else its first primary metric. */
function decidingMetric(
	experiment: StoredExperiment,
	metrics: readonly ResolvedMetric[],
	uuid: string | undefined,
): ResolvedMetric | null {
	if (uuid !== undefined) {
		const named = metrics.find((metric) => metric.uuid === uuid);
		if (!named) {
			throw invalid(
				"invalid_value",
				`the experiment has no metric with the uuid ${uuid}`,
				"metric",
			);
		}
		return named;
	}
	const order = experiment.primary_metrics_ordered_uuids ?? [];
	const primary = metrics.filter((metric) => metric.role === "primary");
	const ordered = [...primary].sort((x, y) => {
		const i = order.indexOf(x.uuid);
		const j = order.indexOf(y.uuid);
		return (i === -1 ? Number.MAX_SAFE_INTEGER : i) - (j === -1 ? Number.MAX_SAFE_INTEGER : j);
	});
	return ordered[0] ?? null;
}

/** Its minimum detectable effect: PostHog's `running_time_calculation` keeps it, 30 unless set. */
export function effectOf(experiment: Pick<StoredExperiment, "running_time_calculation">): number {
	const kept = (experiment.running_time_calculation ?? {}).minimum_detectable_effect;
	return typeof kept === "number" && kept > 0 ? kept : DEFAULT_MINIMUM_DETECTABLE_EFFECT;
}

/**
 * An estimate of a kept experiment, by its id: a draft's from the traffic
 * before now; one running from its own control and exposures, as PostHog's
 * automatic mode, else from the traffic before it started. Its split, its
 * rollout, its statistics and its limit are its own. What `launch` keeps.
 */
export async function estimateOfSaved(
	a: ExperimentsAsked,
	body: SavedBody,
	read?: ExperimentRead,
): Promise<Json> {
	const found =
		read ??
		(/^[1-9][0-9]{0,14}$/.test(a.id)
			? await a.store.experiments({ op: "get", id: Number(a.id) })
			: null);
	if (!found) throw notFound(`there is no experiment with the id ${a.id}`);
	const e = found.experiment;
	const metrics = resolvedMetrics(e, found.saved);
	const metric = decidingMetric(e, metrics, body.metric);
	if (!metric) {
		throw invalid(
			"missing_field",
			"the experiment has no primary metric to size: add one, or name a metric by its uuid",
			"metric",
		);
	}
	const project = await projectOf(a);
	const arms = armsOf(e, found.flag ?? undefined);
	const weights = arms && arms.weights.length > 0 ? arms.weights : evenWeights(2);
	// The share it enrolls now: its rule's, which widens rung by rung; another service's, all.
	const rollout = e.external
		? 100
		: (ruleOf(e, found.flag ?? undefined)?.rollout_percentage ??
			e.snapshot?.rollout_percentage ??
			100);
	const type = calculatorMetricType(metric.metric);
	const sizing = sizingOf(
		statsSettingsOf(e.stats ?? {}),
		body.minimum_detectable_effect ?? effectOf(e),
		body.power ?? DEFAULT_POWER,
	);
	const days = body.days ?? DEFAULT_ESTIMATE_DAYS;
	const measuring = (until: number): Measuring => ({
		metric: metric.metric,
		flag: e.feature_flag_key,
		exposure: (e.exposure ?? null) as Json | null,
		traffic: (body.traffic ?? null) as Json | null,
		// A router carrying its routes in links counts cookieless visitors as visits are (§5.62).
		cookieless: e.cookieless === "links" ? "visits" : (e.cookieless ?? "control"),
		filter_test_accounts: e.filter_test_accounts,
		group: arms?.group ?? null,
		days,
		until,
		run: runOf(body),
	});
	const common = {
		metric: { uuid: metric.uuid, name: metric.name ?? metricNameOf(metric) },
		type,
		sizing,
		allocation: { rollout_percentage: rollout, weights },
		max: e.max_duration_days ?? DEFAULT_MAX_DURATION_DAYS,
		guardrails: project.guardrails,
		ladder: project.ladder,
		name: metricNameOf(metric),
	};
	if (e.start_date === null || !arms) {
		const measured = await measure(a, measuring(a.now()));
		if ("dry" in measured) return dryAnswer(measured.dry);
		return {
			estimate: estimated({
				...common,
				baseline: baselineOfSums(type, measured.sums),
				baselineSource: "measured",
				traffic: measured.traffic,
				perKept: peoplePerKept([measured.sums]),
			}),
		};
	}
	// Running: its own results, as PostHog's automatic mode reads them.
	const start = e.start_date as number;
	const until = Math.min(a.now(), e.end_date ?? a.now());
	const question = experimentQuestion(
		e,
		{ ...metric, breakdowns: null },
		arms,
		{ from: start, to: until },
		a.zone,
	);
	const answer = (await a.ask(readQuestion({ ...question, ...runOf(body) }) as WholeQuestion)) as {
		results: ExperimentResults | null;
		meta: unknown;
	};
	if (!answer.results) return dryAnswer(answer.meta);
	const { baseline: control, variant_results: tested } = answer.results;
	const exposures = arms.keys.map((key) =>
		key === control.key
			? control.number_of_samples
			: (tested.find((one) => one.key === key)?.number_of_samples ?? 0),
	);
	const elapsed = Math.max(0, (until - start) / DAY_MS);
	const total = exposures.reduce((sum, n) => sum + n, 0);
	const rate = calculateExposureRate(total, elapsed);
	let baseline = baselineOfSums(type, control);
	let baselineSource: Estimate["baseline_source"] = baseline ? "results" : null;
	// Each kept one's people as its verdict counts them: its exposures', every variant's together.
	let perKept = peoplePerKept([control, ...tested]);
	if (!baseline) {
		// Its control gives no statistic yet: its metric over the traffic before it started.
		const before = await measure(a, measuring(start));
		if ("dry" in before) return dryAnswer(before.dry);
		baseline = baselineOfSums(type, before.sums);
		baselineSource = baseline ? "measured" : null;
		// No one exposed yet: what the traffic before it says.
		if (total === 0) perKept = peoplePerKept([before.sums]);
	}
	return {
		estimate: estimated({
			...common,
			baseline,
			baselineSource,
			traffic:
				rate === null
					? null
					: {
							source: "experiment",
							from: iso(start),
							to: iso(until),
							days: Number(elapsed.toFixed(2)),
							units: total,
							// Its exposures a day, before its rollout: as many eligible again.
							per_day: Number((rate / (rollout / 100 || 1)).toPrecision(4)),
						},
			running: { exposures, elapsed },
			perKept,
		}),
	};
}

/** `POST /v0/experiments/{id}/estimate`. */
export async function estimateSavedExperiment(a: ExperimentsAsked): Promise<Response> {
	const parsed = v.safeParse(SavedExperimentEstimateRequest, await bodyOf(a.request));
	if (!parsed.success) throw problemOf(parsed.issues, "an estimate");
	return json(await estimateOfSaved(a, parsed.output));
}

/**
 * PostHog's `running_time_calculation`, as a launch keeps it from its
 * estimate: its effect, the total sample, and the days at its rollout. The
 * sample is in people, as the estimate's is — of a sampled project, the
 * draws it needs counted in the people each kept one stood for then — so
 * its verdict reads it as exposures, unconverted.
 */
export function runningTimeOf(estimate: Estimate): Json {
	return {
		minimum_detectable_effect: estimate.minimum_detectable_effect,
		...(estimate.recommended_sample_size === null
			? {}
			: { recommended_sample_size: estimate.recommended_sample_size }),
		...(estimate.days === null ? {} : { recommended_running_time: estimate.days }),
	};
}
