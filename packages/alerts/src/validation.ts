/**
 * Whether an alert's configuration fits its insight, as PostHog checks it at
 * save and before every check (`validate_alert_config`,
 * `products/alerts/backend/evaluation/validation.py` at `6e7cc9f`): the
 * interval, the condition, then the config's own kind's rules, in PostHog's
 * order and words. What it reads of the insight is the facts PostHog's
 * rules read off its query (`insight.ts`), so a refusal names PostHog's
 * query kinds (`TrendsQuery`, `FunnelsQuery`).
 *
 * Its schemas are checked as PostHog's pydantic models check them, every
 * one forbidding fields it does not name, but as JSON: a number is a
 * number, an integer one without a fraction, and a boolean neither, where
 * pydantic's lax mode would turn `"0"` into one. Trends, funnels, SQL
 * (`HogQLAlertConfig`) and metrics (`MetricsAlertConfig`) configs are
 * checked here (PostHog's at `019dfc5109`); any other type is unsupported.
 * Trends and SQL take a detector, as PostHog's `DETECTOR_EXTRACTORS` has it.
 *
 * Whether the insight's question can be asked at all is the API's to say:
 * the question was read as `/v0/query` reads it when the insight was saved.
 */

import { AlertConfigError } from "./errors.ts";
import { strategyForViz } from "./funnels.ts";
import { parseMetricsAlertConfig } from "./metrics.ts";
import { parseHogQLAlertConfig } from "./sql.ts";
import {
	type FunnelsInsightFacts,
	type InsightFacts,
	isNonTimeSeriesTrend,
	type TrendsInsightFacts,
} from "./insight.ts";
import { pythonValueStr } from "./python.ts";
import {
	type AlertCondition,
	type FunnelsAlertConfig,
	type InsightThreshold,
	isAlertCalculationInterval,
	isAlertConditionType,
	type TrendsAlertConfig,
} from "./types.ts";

export const THRESHOLD_BOUNDS_REQUIRED_MESSAGE =
	"At least one threshold bound (lower or upper) must be provided.";

/** The insight kinds a detector can score: PostHog's `DETECTOR_EXTRACTORS`. */
export const DETECTOR_KINDS: ReadonlySet<string> = new Set(["TrendsQuery", "HogQLQuery"]);

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether an object names no field but these: pydantic's `extra="forbid"`. */
const only = (value: Record<string, unknown>, fields: readonly string[]): boolean =>
	Object.keys(value).every((key) => fields.includes(key));

const isInteger = (value: unknown): value is number =>
	typeof value === "number" && Number.isInteger(value);

const isNumber = (value: unknown): value is number =>
	typeof value === "number" && Number.isFinite(value);

const optional = (value: unknown, is: (value: unknown) => boolean): boolean =>
	value === undefined || value === null || is(value);

const isBoolean = (value: unknown): value is boolean => typeof value === "boolean";

/** PostHog's `AlertCondition`, or null where it would not validate. */
export function parseAlertCondition(raw: unknown): AlertCondition | null {
	if (!isObject(raw) || !only(raw, ["type"]) || !isAlertConditionType(raw.type)) return null;
	return { type: raw.type };
}

/** PostHog's `InsightThreshold`, or null where it would not validate. */
export function parseInsightThreshold(raw: unknown): InsightThreshold | null {
	if (!isObject(raw) || !only(raw, ["type", "bounds"])) return null;
	if (raw.type !== "absolute" && raw.type !== "percentage") return null;
	const bounds = raw.bounds;
	if (bounds === undefined || bounds === null) return { type: raw.type, bounds: null };
	if (!isObject(bounds) || !only(bounds, ["lower", "upper"])) return null;
	if (!optional(bounds.lower, isNumber) || !optional(bounds.upper, isNumber)) return null;
	return {
		type: raw.type,
		bounds: {
			lower: (bounds.lower as number | null) ?? null,
			upper: (bounds.upper as number | null) ?? null,
		},
	};
}

/** PostHog's `TrendsAlertConfig`, or null where it would not validate. */
export function parseTrendsAlertConfig(raw: unknown): TrendsAlertConfig | null {
	if (!isObject(raw) || !only(raw, ["type", "series_index", "check_ongoing_interval"])) return null;
	if (raw.type !== undefined && raw.type !== "TrendsAlertConfig") return null;
	if (!isInteger(raw.series_index)) return null;
	if (!optional(raw.check_ongoing_interval, isBoolean)) return null;
	return {
		type: "TrendsAlertConfig",
		series_index: raw.series_index,
		check_ongoing_interval: (raw.check_ongoing_interval as boolean | null | undefined) ?? null,
	};
}

/** PostHog's `FunnelsAlertConfig`, or null where it would not validate. */
export function parseFunnelsAlertConfig(raw: unknown): FunnelsAlertConfig | null {
	if (!isObject(raw) || !only(raw, ["type", "metric", "funnel_step", "check_ongoing_interval"])) {
		return null;
	}
	if (raw.type !== undefined && raw.type !== "FunnelsAlertConfig") return null;
	if (raw.metric !== "conversion_from_start" && raw.metric !== "conversion_from_previous") {
		return null;
	}
	if (!optional(raw.funnel_step, isInteger)) return null;
	if (!optional(raw.check_ongoing_interval, isBoolean)) return null;
	return {
		type: "FunnelsAlertConfig",
		metric: raw.metric,
		funnel_step: (raw.funnel_step as number | null | undefined) ?? null,
		check_ongoing_interval: (raw.check_ongoing_interval as boolean | null | undefined) ?? null,
	};
}

/** Whether a threshold, as given, validates and has a lower or an upper bound. */
export function insightThresholdHasBounds(threshold: unknown): boolean {
	const parsed = parseInsightThreshold(threshold);
	const bounds = parsed?.bounds;
	if (!bounds) return false;
	return (bounds.lower ?? null) !== null || (bounds.upper ?? null) !== null;
}

/** Refuses a threshold alert with neither bound: it would never breach. */
export function validateThresholdBoundsRequired(threshold: unknown): void {
	if (!insightThresholdHasBounds(threshold)) {
		throw new AlertConfigError(THRESHOLD_BOUNDS_REQUIRED_MESSAGE);
	}
}

/** The threshold parsed, and the condition's rule every kind shares: an absolute value needs an absolute threshold. */
function conditionThresholdCompatibility(
	condition: AlertCondition,
	threshold: unknown,
): InsightThreshold | null {
	if (threshold === null || threshold === undefined) return null;
	const parsed = parseInsightThreshold(threshold);
	if (!parsed) {
		throw new AlertConfigError(
			`Alert has invalid threshold configuration: ${pythonValueStr(threshold)}`,
		);
	}
	if (condition.type === "absolute_value" && parsed.type !== "absolute") {
		throw new AlertConfigError(
			"Absolute value alerts require an absolute threshold, but a percentage threshold was configured",
		);
	}
	return parsed;
}

/** What a kind's rules read, once the shared ones have passed. */
interface ValidationContext {
	config: unknown;
	insight: InsightFacts;
	condition: AlertCondition;
	threshold: unknown;
	requireThresholdBounds: boolean;
	detectorConfig: unknown;
}

function validateTrendsAlertConfig(context: ValidationContext): void {
	const config = parseTrendsAlertConfig(context.config);
	if (!config) {
		throw new AlertConfigError(
			`Alert has invalid TrendsAlertConfig: ${pythonValueStr(context.config)}`,
		);
	}
	const { insight, condition } = context;
	if (insight.kind !== "TrendsQuery") {
		throw new AlertConfigError(
			`Alert's insight query kind '${insight.kind}' is not supported (only TrendsQuery)`,
		);
	}
	const trends: TrendsInsightFacts = insight;
	const detector = context.detectorConfig !== null && context.detectorConfig !== undefined;
	if (detector && isNonTimeSeriesTrend(trends)) {
		throw new AlertConfigError("Anomaly detection isn't supported for non time series trends");
	}
	const relative = condition.type === "relative_increase" || condition.type === "relative_decrease";
	if (relative && isNonTimeSeriesTrend(trends)) {
		throw new AlertConfigError(
			`Relative alert condition '${condition.type}' is not compatible with non time series trends`,
		);
	}
	// A formula insight's results are its formulas, so the index counts those.
	const formulas = trends.formulaCount ?? 0;
	const results = formulas > 0 ? formulas : (trends.seriesCount ?? 0);
	if (config.series_index >= results) {
		throw new AlertConfigError(
			`series_index ${config.series_index} is out of range (query has ${results} series)`,
		);
	}
	const threshold = conditionThresholdCompatibility(condition, context.threshold);
	// An ongoing bucket only under-counts, so a lower bound would fire on every partial one.
	if (
		threshold !== null &&
		config.check_ongoing_interval &&
		(condition.type === "absolute_value" || condition.type === "relative_increase") &&
		(threshold.bounds?.upper ?? null) === null
	) {
		throw new AlertConfigError(
			`check_ongoing_interval is only supported for alert condition ${condition.type} when upper threshold is specified`,
		);
	}
	if (context.requireThresholdBounds && !detector) {
		validateThresholdBoundsRequired(context.threshold);
	}
}

function validateFunnelsAlertConfig(context: ValidationContext): void {
	const { insight, condition } = context;
	if (insight.kind !== "FunnelsQuery") {
		throw new AlertConfigError(
			`Funnel alert config requires a FunnelsQuery insight, got '${insight.kind}'`,
		);
	}
	const config = parseFunnelsAlertConfig(context.config);
	if (!config) {
		throw new AlertConfigError(
			`Alert has invalid FunnelsAlertConfig: ${pythonValueStr(context.config)}`,
		);
	}
	const funnels: FunnelsInsightFacts = insight;
	// The view's strategy first, refusing views without a rate; then its own rules, the
	// same strategy a check reads the answer with.
	const strategy = strategyForViz(funnels.funnelVizType);
	if (condition.type !== "absolute_value" && !strategy.supportsRelativeConditions) {
		throw new AlertConfigError("This funnel only supports absolute value conditions");
	}
	strategy.validateConfig(funnels, config);
	conditionThresholdCompatibility(condition, context.threshold);
	const detector = context.detectorConfig !== null && context.detectorConfig !== undefined;
	if (context.requireThresholdBounds && !detector) {
		validateThresholdBoundsRequired(context.threshold);
	}
}

/**
 * An SQL alert's rules (`_validate_hogql_alert_config`): an SQL insight owns
 * its window, so there is no series index and no ongoing interval; its
 * evaluation, the condition and threshold, and bounds.
 */
function validateHogQLAlertConfig(context: ValidationContext): void {
	const { insight, condition } = context;
	if (insight.kind !== "HogQLQuery") {
		throw new AlertConfigError(
			`SQL alert config requires a HogQLQuery insight, got '${insight.kind}'`,
		);
	}
	const config = parseHogQLAlertConfig(context.config);
	if (!config) {
		throw new AlertConfigError(
			`Alert has invalid HogQLAlertConfig: ${pythonValueStr(context.config)}`,
		);
	}
	// Any-row's rows are entities, not a time axis: a change between them means nothing.
	if (config.evaluation === "any_row" && condition.type !== "absolute_value") {
		throw new AlertConfigError("Any-row SQL alerts only support absolute value conditions");
	}
	const detector = context.detectorConfig !== null && context.detectorConfig !== undefined;
	if (detector && config.evaluation === "any_row") {
		throw new AlertConfigError(
			"Anomaly detection isn't supported for any-row SQL alerts — use last-row or first-row",
		);
	}
	conditionThresholdCompatibility(condition, context.threshold);
	if (context.requireThresholdBounds && !detector) {
		validateThresholdBoundsRequired(context.threshold);
	}
}

/**
 * A metrics alert's rules (`_validate_metrics_alert_config`): its config, the
 * condition and threshold, the ongoing bucket only with an upper bound, and
 * bounds. The question was read as `/v0/query` reads it when it was saved.
 */
function validateMetricsAlertConfig(context: ValidationContext): void {
	const { insight, condition } = context;
	if (insight.kind !== "MetricsQuery") {
		throw new AlertConfigError(
			`Metrics alert config requires a MetricsQuery insight, got '${insight.kind}'`,
		);
	}
	const config = parseMetricsAlertConfig(context.config);
	if (!config) {
		throw new AlertConfigError(
			`Alert has invalid MetricsAlertConfig: ${pythonValueStr(context.config)}`,
		);
	}
	const threshold = conditionThresholdCompatibility(condition, context.threshold);
	// An ongoing bucket only under-counts, so a lower bound would fire on every partial one.
	if (
		threshold !== null &&
		config.check_ongoing_interval &&
		(condition.type === "absolute_value" || condition.type === "relative_increase") &&
		(threshold.bounds?.upper ?? null) === null
	) {
		throw new AlertConfigError(
			`check_ongoing_interval is only supported for alert condition ${condition.type} when upper threshold is specified`,
		);
	}
	const detector = context.detectorConfig !== null && context.detectorConfig !== undefined;
	if (context.requireThresholdBounds && !detector) {
		validateThresholdBoundsRequired(context.threshold);
	}
}

/** A validator for each config type a check can evaluate here. */
const VALIDATORS: Record<string, (context: ValidationContext) => void> = {
	HogQLAlertConfig: validateHogQLAlertConfig,
	TrendsAlertConfig: validateTrendsAlertConfig,
	FunnelsAlertConfig: validateFunnelsAlertConfig,
	MetricsAlertConfig: validateMetricsAlertConfig,
};

export interface AlertConfigInput {
	/** What PostHog's rules read off the insight's query. */
	insight: InsightFacts;
	condition: unknown;
	config: unknown;
	/** The threshold's configuration (`InsightThreshold`), or null. */
	threshold: unknown;
	calculationInterval: unknown;
	/** Set for an anomaly detection alert: its config, already checked. */
	detectorConfig?: unknown;
	/**
	 * Whether a threshold alert must have a bound: at save, unless only its
	 * name or the like changes, and before every check. True unless given.
	 */
	requireThresholdBounds?: boolean;
}

/**
 * Refuses an alert configuration its insight cannot evaluate, with PostHog's
 * message, as an `AlertConfigError`: the interval, the condition, a detector
 * on a kind none scores, a config type with no validator, then that type's
 * own rules.
 */
export function validateAlertConfig(input: AlertConfigInput): void {
	const { calculationInterval, insight } = input;
	if (!calculationInterval || !isAlertCalculationInterval(calculationInterval)) {
		throw new AlertConfigError(
			`Invalid calculation interval: ${pythonValueStr(calculationInterval ?? null)}`,
		);
	}
	const condition = parseAlertCondition(input.condition);
	if (!condition) {
		throw new AlertConfigError(
			`Alert has invalid condition: ${pythonValueStr(input.condition ?? null)}`,
		);
	}
	const detectorConfig = input.detectorConfig ?? null;
	if (detectorConfig !== null && !DETECTOR_KINDS.has(insight.kind)) {
		throw new AlertConfigError(
			`Anomaly detection alerts aren't supported for ${insight.kind} insights`,
		);
	}
	const config = input.config;
	const type = isObject(config) && typeof config.type === "string" ? config.type : null;
	const validator = type !== null && Object.hasOwn(VALIDATORS, type) ? VALIDATORS[type] : undefined;
	if (!validator) {
		throw new AlertConfigError(`Unsupported alert config type: ${pythonValueStr(config ?? null)}`);
	}
	validator({
		config,
		insight,
		condition,
		threshold: input.threshold ?? null,
		requireThresholdBounds: input.requireThresholdBounds ?? true,
		detectorConfig,
	});
}
