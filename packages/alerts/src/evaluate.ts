/**
 * One check's evaluation, as PostHog's check runs one (`prepare_alert`'s
 * validation and `evaluate_alert`'s outcomes in
 * `posthog/temporal/alerts/activities.py`, `check_alert_for_insight` and
 * `run_extractor` in `products/alerts/backend/evaluation/dispatcher.py`, at
 * `6e7cc9f`): the alert's config checked against its insight, the insight's
 * question asked as `POST /v0/query` answers it (through `ask`), the answer
 * read as series and compared with the threshold, or scored by the
 * detector, and every way that can end sorted as PostHog sorts it:
 *
 * - a config the insight no longer fits disables the alert, its reason kept
 *   for its owner, as one the question cannot be asked as configured (400,
 *   422, 501) or whose answer is not as expected does, the reason then
 *   coded `invalid_configuration`;
 * - an answer the deployment cannot give (404, a stream it lacks) errs, and
 *   the alert stays enabled;
 * - a question that may answer on another try (429, 5xx, no answer at all)
 *   throws, for the caller to retry: PostHog's transient ClickHouse errors;
 * - one over what is left of the project's daily budget for alert checks
 *   (`ALERTS_DAILY_BYTES`) errs, the alert staying enabled and due again as
 *   scheduled;
 * - anything else errs, its stack kept, as PostHog keeps a traceback;
 * - too little data after an evaluation delay skips the check.
 *
 * An SQL insight's question is its SQL, asked as `POST /v0/sql` answers it,
 * its own `LIMIT` probed one row more (`sql.ts`); a metrics insight's, its
 * trailing buckets (`metrics.ts`). Every check that asks records what it
 * read and what that cost.
 */

import { MIN_BILLED_BYTES, PRICE_PER_BYTE } from "@plovent/query";
import type { CheckError } from "./checks.ts";
import { evaluateThreshold } from "./comparator.ts";
import type { AlertEvaluationResult } from "./contract.ts";
import { describeDelayedEvaluation, skippedEvaluation, validateEvaluationDelay } from "./delay.ts";
import { detectorWindow, evaluateWithDetector } from "./detection.ts";
import {
	AlertConfigError,
	AlertDataUnavailableError,
	AlertExtractionError,
	DelayedEvaluationUnavailable,
} from "./errors.ts";
import { funnelsExtraction } from "./funnels.ts";
import { LATE_DATA_MS } from "./late.ts";
import {
	metricsAnchor,
	metricsCheckQuestion,
	metricsExtraction,
	metricsInterval,
	metricsZone,
	parseMetricsAlertConfig,
} from "./metrics.ts";
import {
	hogqlConfigOrDefault,
	type SqlResults,
	sqlDetectorExtraction,
	sqlDetectorGuard,
	sqlExtraction,
} from "./sql.ts";
import { type InsightFacts, isNonTimeSeriesTrend } from "./insight.ts";
import { ALERTS_NOT_SUPPORTED, checkQuestion, insightFacts, thresholdWindow } from "./question.ts";
import { trendsDetectorExtraction, trendsExtraction } from "./trends.ts";
import type {
	AlertCondition,
	DetectorConfig,
	FunnelsAlertConfig,
	InsightThreshold,
	TrendsAlertConfig,
} from "./types.ts";
import { parseAlertCondition, validateAlertConfig } from "./validation.ts";

/** What a check reads of an alert, as stored. */
export interface EvaluatedAlert {
	id: string;
	condition: unknown;
	config: unknown;
	/** Its threshold's configuration (`InsightThreshold`), or null without one. */
	threshold: unknown;
	detector_config: unknown;
	evaluation_delay_intervals: number;
	calculation_interval: string;
}

/** What a check reads of the alert's insight. */
export interface EvaluatedInsight {
	id: number;
	/** The question as saved. */
	question: Record<string, unknown>;
}

/** The project's daily budget for alert checks, as a check is held to it. Epoch ms, bytes. */
export interface CheckBudget {
	/** `ALERTS_DAILY_BYTES`. */
	daily: number;
	/** What the project's alert checks have read since the UTC day began. */
	spent: number;
	/** When the day ends. */
	resets: number;
}

/** How a check asks: held to the day's budget, each read it makes told as it is made. */
export interface AskOptions {
	budget?: CheckBudget;
	read?: (bytes: number) => void;
}

/**
 * A question asked as `POST /v0/query` answers it: its answer, or what the
 * API refused it with, an error with the HTTP `status` and a `body` of
 * `{code, detail}`.
 */
export type AskQuestion = (
	question: Record<string, unknown>,
	options?: AskOptions,
) => Promise<unknown>;

/** What the SQL probe read of a query's own `LIMIT`: the rows it shows (null unproven) and the `LIMIT` as written. */
export interface SqlProbeRead {
	limit: number | null;
	explicit: number | null;
}

/**
 * An insight's SQL asked as an alert's check asks it: its variables'
 * defaults spliced in, its own `LIMIT` probed one row more; `{results:
 * {columns, types, rows, has_more}, meta}`, or refused as `ask` is. `probed`
 * is told what the probe read before anything is priced or read.
 */
export type AskSql = (
	question: Record<string, unknown>,
	options?: AskOptions & { probed?: (probe: SqlProbeRead) => void },
) => Promise<unknown>;

/** What a check read, and what Basin SQL bills for it. */
export interface CheckCost {
	scanned_bytes: number;
	cost_usd: number;
}

/** How a check ended: a result to record, an error to record, or the alert to disable; with what it read. */
export type CheckOutcome = (
	| { kind: "result"; result: AlertEvaluationResult }
	| { kind: "error"; error: CheckError }
	| { kind: "disable"; reason: string; code?: "invalid_configuration" }
) & { cost?: CheckCost };

/** What a check is evaluated with besides its alert, its insight and `ask`. */
export interface EvaluateOptions {
	/** The project's time zone. */
	timezone: string;
	/** Now, epoch ms: the buckets a metrics check reads. The clock's unless given. */
	now?: number;
	/** How an SQL insight is asked; without it, its alerts cannot be checked here. */
	askSql?: AskSql;
	/** The project's daily budget for alert checks. */
	budget?: CheckBudget;
}

/** The question could not be answered now, but may be on another try: the caller retries. */
export class QuestionUnanswered extends Error {
	override name = "QuestionUnanswered";
}

/** What `ask` threw, read as the API's error. */
interface Refused {
	status: number;
	code: string;
	detail: string;
}

function refusedBy(error: unknown): Refused | null {
	if (typeof error !== "object" || error === null) return null;
	const { status, body } = error as { status?: unknown; body?: unknown };
	if (typeof status !== "number" || typeof body !== "object" || body === null) return null;
	const { code, detail } = body as { code?: unknown; detail?: unknown };
	return {
		status,
		code: typeof code === "string" ? code : "",
		detail: typeof detail === "string" ? detail : `The question was refused (${status}).`,
	};
}

/** A question's failure, carried out of the evaluation to be sorted. */
class AskFailed extends Error {
	override name = "AskFailed";
	readonly failure: unknown;
	constructor(failure: unknown) {
		super(failure instanceof Error ? failure.message : String(failure));
		this.failure = failure;
	}
}

async function asked(
	ask: AskQuestion,
	question: Record<string, unknown>,
	options: AskOptions,
): Promise<unknown> {
	try {
		const answer = await ask(question, options);
		return typeof answer === "object" && answer !== null
			? ((answer as { results?: unknown }).results ?? null)
			: null;
	} catch (error) {
		throw new AskFailed(error);
	}
}

/** An insight's SQL asked: its rows; a guard the probe ran thrown as it was, so it is sorted as PostHog's. */
async function askedSql(
	askSql: AskSql | undefined,
	question: Record<string, unknown>,
	options: AskOptions & { probed?: (probe: SqlProbeRead) => void },
): Promise<SqlResults | null> {
	if (!askSql) {
		throw new AskFailed({
			status: 501,
			body: {
				code: "not_configured",
				detail: "SQL needs its parser, which this deployment has not been given",
			},
		});
	}
	try {
		const answer = await askSql(question, options);
		return typeof answer === "object" && answer !== null
			? ((answer as { results?: SqlResults | null }).results ?? null)
			: null;
	} catch (error) {
		if (error instanceof AlertExtractionError || error instanceof AlertConfigError) throw error;
		throw new AskFailed(error);
	}
}

/** Basin SQL's bill for a read: $2.50 a TB, and at least 10 MB a query. */
export const basinBill = (bytes: number): number =>
	Math.max(bytes, MIN_BILLED_BYTES) * PRICE_PER_BYTE;

/** A value JSON can carry: a change from 0 is infinite, and is recorded as no value, its breach saying "inf%". */
const finite = (result: AlertEvaluationResult): AlertEvaluationResult =>
	result.value === null || Number.isFinite(result.value) ? result : { ...result, value: null };

/**
 * The alert checked now: its config against its insight (PostHog's
 * `prepare_alert`), then its question asked and evaluated. Throws
 * `QuestionUnanswered` when another try may answer it.
 */
export async function evaluateAlert(
	alert: EvaluatedAlert,
	insight: EvaluatedInsight,
	ask: AskQuestion,
	options: EvaluateOptions,
): Promise<CheckOutcome> {
	const facts = insightFacts(insight.question);
	if (!facts) return { kind: "disable", reason: ALERTS_NOT_SUPPORTED };
	// What every read of this check took, and its bill; none where it asked nothing.
	let cost: CheckCost | null = null;
	const asking: AskOptions = {
		...(options.budget ? { budget: options.budget } : {}),
		read: (bytes) => {
			cost ??= { scanned_bytes: 0, cost_usd: 0 };
			cost.scanned_bytes += bytes;
			cost.cost_usd += basinBill(bytes);
		},
	};
	const outcome = await evaluated(alert, insight, facts, ask, options, asking);
	const spent = cost as CheckCost | null;
	return spent ? { ...outcome, cost: spent } : outcome;
}

async function evaluated(
	alert: EvaluatedAlert,
	insight: EvaluatedInsight,
	facts: InsightFacts,
	ask: AskQuestion,
	options: EvaluateOptions,
	asking: AskOptions,
): Promise<CheckOutcome> {
	try {
		validateAlertConfig({
			insight: facts,
			condition: alert.condition,
			config: alert.config,
			threshold: alert.threshold,
			calculationInterval: alert.calculation_interval,
			detectorConfig: alert.detector_config ?? null,
		});
	} catch (error) {
		if (error instanceof AlertConfigError) return { kind: "disable", reason: error.message };
		throw error;
	}
	try {
		return {
			kind: "result",
			result: finite(await checkAlertForInsight(alert, insight, facts, ask, options, asking)),
		};
	} catch (error) {
		if (error instanceof AskFailed) return answerFailed(error.failure);
		if (error instanceof AlertDataUnavailableError) {
			return { kind: "error", error: { message: error.message } };
		}
		if (error instanceof AlertExtractionError || error instanceof AlertConfigError) {
			return { kind: "disable", reason: error.message, code: "invalid_configuration" };
		}
		const failed = error instanceof Error ? error : new Error(String(error));
		return {
			kind: "error",
			error: { message: failed.message, ...(failed.stack ? { traceback: failed.stack } : {}) },
		};
	}
}

/** A question the API refused, sorted: never asked as configured, not answered here, or not yet. */
function answerFailed(failure: unknown): CheckOutcome {
	const refused = refusedBy(failure);
	if (!refused) {
		throw new QuestionUnanswered(failure instanceof Error ? failure.message : String(failure));
	}
	// Over what is left of the day's budget for alert checks: errs, and is due again as scheduled.
	if (refused.code === "daily_budget") {
		return { kind: "error", error: { message: refused.detail, code: "daily_budget" } };
	}
	if (refused.status === 400 || refused.status === 422 || refused.status === 501) {
		return { kind: "disable", reason: refused.detail, code: "invalid_configuration" };
	}
	if (refused.status === 404) return { kind: "error", error: { message: refused.detail } };
	if (refused.status === 429 || refused.status >= 500) throw new QuestionUnanswered(refused.detail);
	return { kind: "error", error: { message: refused.detail } };
}

/**
 * PostHog's `check_alert_for_insight`: the delay checked, then the detector
 * path, or the threshold path — which asks nothing where there is no
 * threshold or it has no bounds — each through its kind's extractor; a delay
 * that leaves too little to evaluate skips the check.
 */
async function checkAlertForInsight(
	alert: EvaluatedAlert,
	insight: EvaluatedInsight,
	facts: InsightFacts,
	ask: AskQuestion,
	options: EvaluateOptions,
	asking: AskOptions,
): Promise<AlertEvaluationResult> {
	const delay = alert.evaluation_delay_intervals;
	try {
		validateEvaluationDelay(facts, alert.config, delay);
	} catch (error) {
		if (error instanceof AlertConfigError) throw new AlertExtractionError(error.message);
		throw error;
	}
	if (facts.kind === "HogQLQuery") return checkSqlAlert(alert, insight, options, asking);
	if (facts.kind === "MetricsQuery") return checkMetricsAlert(alert, insight, ask, options, asking);
	return checkSeriesAlert(alert, insight, facts, ask, options, asking);
}

/**
 * An SQL alert's check (`HogQLExtractor`, `HogQLDetectorExtractor`): with a
 * detector, any-row refused before anything is asked and a `LIMIT` below the
 * detector's minimum as soon as the probe reads it, then the value column
 * over every row scored; else its rows read as its evaluation reads them and
 * compared, nothing asked where there are no bounds.
 */
async function checkSqlAlert(
	alert: EvaluatedAlert,
	insight: EvaluatedInsight,
	options: EvaluateOptions,
	asking: AskOptions,
): Promise<AlertEvaluationResult> {
	const config = hogqlConfigOrDefault(alert.config);
	if (alert.detector_config) {
		const detectorConfig = alert.detector_config as DetectorConfig;
		sqlDetectorGuard(config, detectorConfig);
		let explicitLimit: number | null = null;
		const results = await askedSql(options.askSql, insight.question, {
			...asking,
			probed: (probe) => {
				explicitLimit = probe.explicit;
				sqlDetectorGuard(config, detectorConfig, probe.explicit);
			},
		});
		const extraction = sqlDetectorExtraction(results, {
			config,
			detectorConfig,
			explicitLimit,
			insightId: insight.id,
		});
		return evaluateWithDetector(extraction, detectorConfig, { insightId: insight.id });
	}
	const threshold = alert.threshold as InsightThreshold | null;
	if (!threshold || !threshold.bounds) return { value: 0, breaches: [] };
	const condition = alert.condition as AlertCondition;
	const results = await askedSql(options.askSql, insight.question, asking);
	return evaluateThreshold(
		sqlExtraction(results, { condition, config, insightId: insight.id }),
		condition,
		threshold,
	);
}

/**
 * A metrics alert's check (`MetricsExtractor`): its trailing buckets asked,
 * the interval pinned, and the bucket settled 15 minutes (or the ongoing
 * one) read across every series; nothing asked where there are no bounds.
 * Detectors are refused before it, as PostHog refuses them.
 */
async function checkMetricsAlert(
	alert: EvaluatedAlert,
	insight: EvaluatedInsight,
	ask: AskQuestion,
	options: EvaluateOptions,
	asking: AskOptions,
): Promise<AlertEvaluationResult> {
	const threshold = alert.threshold as InsightThreshold | null;
	if (!threshold || !threshold.bounds) return { value: 0, breaches: [] };
	const condition = alert.condition as AlertCondition;
	const config = parseMetricsAlertConfig(alert.config);
	const now = options.now ?? Date.now();
	const interval = metricsInterval(insight.question, now);
	const anchor = metricsAnchor(
		now,
		interval,
		metricsZone(insight.question, options.timezone),
		config?.check_ongoing_interval === true,
		LATE_DATA_MS,
	);
	const results = await asked(
		ask,
		metricsCheckQuestion(insight.question, anchor, interval, condition),
		asking,
	);
	return evaluateThreshold(metricsExtraction(results, anchor), condition, threshold);
}

/**
 * The question an SQL or metrics alert's check would ask now: what its write
 * is priced on (§3.9). An SQL insight's SQL as saved; a metrics insight's
 * trailing buckets; null for any other kind, which is not priced at writes.
 */
export function checkQuestionAt(
	question: Record<string, unknown>,
	alert: { condition: unknown; config: unknown },
	now: number,
	timezone: string,
): Record<string, unknown> | null {
	if (question.kind === "sql") return question;
	if (question.kind !== "metrics") return null;
	const config = parseMetricsAlertConfig(alert.config);
	const condition = parseAlertCondition(alert.condition) ?? { type: "absolute_value" };
	const interval = metricsInterval(question, now);
	const anchor = metricsAnchor(
		now,
		interval,
		metricsZone(question, timezone),
		config?.check_ongoing_interval === true,
		LATE_DATA_MS,
	);
	return metricsCheckQuestion(question, anchor, interval, condition);
}

/** A trend's or a funnel's check, PostHog's dispatcher for its two series kinds. */
async function checkSeriesAlert(
	alert: EvaluatedAlert,
	insight: EvaluatedInsight,
	facts: InsightFacts,
	ask: AskQuestion,
	options: EvaluateOptions,
	asking: AskOptions,
): Promise<AlertEvaluationResult> {
	if (facts.kind !== "TrendsQuery" && facts.kind !== "FunnelsQuery") {
		throw new Error(`AlertCheckError: Alerts for ${facts.kind} are not supported yet`);
	}
	const delay = alert.evaluation_delay_intervals;
	try {
		if (alert.detector_config) {
			if (facts.kind !== "TrendsQuery") {
				throw new Error(`AlertCheckError: Detector alerts for ${facts.kind} are not supported yet`);
			}
			const detectorConfig = alert.detector_config as DetectorConfig;
			const config = alert.config as TrendsAlertConfig;
			const window = isNonTimeSeriesTrend(facts)
				? null
				: detectorWindow(facts.interval ?? "day", detectorConfig, delay);
			const results = await asked(ask, checkQuestion(insight.question, window), asking);
			const extraction = trendsDetectorExtraction(results, {
				alertId: alert.id,
				config,
				detectorConfig,
				insight: facts,
				delay,
				timezone: options.timezone,
			});
			return describeDelayedEvaluation(
				evaluateWithDetector(extraction, detectorConfig, {
					seriesIndex: config.series_index,
					insightId: insight.id,
				}),
				extraction,
			);
		}
		const threshold = alert.threshold as InsightThreshold | null;
		if (!threshold || !threshold.bounds) return { value: 0, breaches: [] };
		const condition = alert.condition as AlertCondition;
		const window = thresholdWindow(facts, condition, delay);
		const results = await asked(ask, checkQuestion(insight.question, window), asking);
		const extraction =
			facts.kind === "TrendsQuery"
				? trendsExtraction(results, {
						alertId: alert.id,
						condition,
						config: alert.config as TrendsAlertConfig,
						threshold,
						insight: facts,
						delay,
						timezone: options.timezone,
					})
				: funnelsExtraction(results, {
						alertId: alert.id,
						condition,
						config: alert.config as FunnelsAlertConfig,
						insight: facts,
					});
		return describeDelayedEvaluation(
			evaluateThreshold(extraction, condition, threshold),
			extraction,
		);
	} catch (error) {
		if (error instanceof DelayedEvaluationUnavailable)
			return skippedEvaluation(delay, error.message);
		throw error;
	}
}
