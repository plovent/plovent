/**
 * A funnel insight's answer as series the comparator reads, as PostHog's
 * funnel extractor makes them (`products/alerts/backend/evaluation/funnels.py`
 * and `funnel_strategies.py` at `6e7cc9f`): a conversion rate, 0 to 100,
 * written with a `%`. The funnel's view picks how it is read:
 * - **steps**: one point a breakdown value, the rate at `funnel_step` (the
 *   last step when null) from the people at each step, of the first step's
 *   (`conversion_from_start`) or the step before's (`conversion_from_previous`);
 *   a base of no one is a rate of 0. A single snapshot, so absolute only.
 * - **trends**: each breakdown value's rate a period, the last complete
 *   period compared, or with `check_ongoing_interval` the one under way.
 * Time-to-convert funnels have no rate and cannot carry an alert.
 *
 * Read from the answer `POST /v0/query` gives a funnel question: its steps
 * one line after another, each line's every step (`persons`), or its
 * periods and each line's `conversion_rate` a period, already a percentage.
 * A check asks without a comparison, so only the current period is read,
 * as PostHog's extractor keeps only the current period's rows. Nobody in
 * the funnel is no data, a missing point the comparator passes over: not
 * an error.
 */

import {
	type ComparableSeries,
	type ExtractionResult,
	extractionResult,
	type SeriesPoint,
} from "./contract.ts";
import { AlertConfigError, AlertExtractionError } from "./errors.ts";
import type { FunnelsInsightFacts } from "./insight.ts";
import { pythonTypeName, pythonValueRepr, pythonValueStr } from "./python.ts";
import type { AlertCondition, FunnelsAlertConfig } from "./types.ts";

const CONVERSION_RATE_SUBJECT = "The funnel conversion rate";
const CONVERSION_RATE_UNIT = "%";

/** How a breakdown's sentinels read, as PostHog's `humanize_breakdown_label` writes them. */
export const BREAKDOWN_OTHER_DISPLAY = "Other (i.e. all remaining values)";
export const BREAKDOWN_NULL_DISPLAY = "None (i.e. no value)";

/** What a funnel's view decides: how its config is checked and its answer read. */
export interface FunnelVizStrategy {
	/** How a breach begins. */
	subject: string;
	/** Written after a value. */
	unit: string;
	/** Whether a relative condition has an interval before to compare with: only a series of periods does. */
	supportsRelativeConditions: boolean;
	/** Refuses, at save, a config this view cannot evaluate. */
	validateConfig(insight: FunnelsInsightFacts, config: FunnelsAlertConfig): void;
	/**
	 * The answer's `results` as one series a breakdown value. A steps
	 * funnel's lines are cut at the insight's step count, or where its steps
	 * start again from the first when that is not given.
	 */
	toSeries(
		results: unknown,
		config: FunnelsAlertConfig,
		insight?: FunnelsInsightFacts,
	): ComparableSeries[];
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const isNumber = (value: unknown): value is number =>
	typeof value === "number" && Number.isFinite(value);

/** A missing anchor the comparator passes over: a funnel nobody entered, no data and no error. */
const noDataSeries = (): ComparableSeries[] => [
	{ label: "conversion", points: [{ date: null, value: null }], currentIndex: 0 },
];

/** A line's label: "conversion", or its breakdown's values joined, as the frontend's `_breakdownLabel`. */
function breakdownLabel(line: unknown): string {
	if (!isObject(line)) return "conversion";
	if (line.other === true) return BREAKDOWN_OTHER_DISPLAY;
	const breakdown = line.breakdown;
	if (breakdown === undefined || breakdown === null) return "conversion";
	if (!Array.isArray(breakdown)) return pythonValueStr(breakdown);
	return breakdown
		.map((value: unknown) => (value === null ? BREAKDOWN_NULL_DISPLAY : pythonValueStr(value)))
		.join(", ");
}

/** The answer's list a view reads: anything else is a real failure, not no data. */
function requireList(results: unknown, key: "steps" | "series", vizLabel: string): unknown[] {
	const list = isObject(results) ? results[key] : results;
	if (!Array.isArray(list)) {
		throw new AlertExtractionError(
			`Funnel ${vizLabel} alert query returned an unexpected result shape (${pythonTypeName(list)}).`,
		);
	}
	return list;
}

/** The people at a step, refused when the step is not one. */
function stepCount(steps: readonly unknown[], index: number): number {
	const step = steps[index];
	if (!isObject(step)) {
		throw new AlertExtractionError(
			`Funnel step ${index} is malformed (expected an object, got ${pythonTypeName(step)}).`,
		);
	}
	const count = step.persons;
	if (!isNumber(count)) {
		throw new AlertExtractionError(
			`Funnel step ${index} has a non-numeric count: ${pythonValueRepr(count ?? null)}.`,
		);
	}
	return count;
}

/** The rate, 0 to 100, at the configured step, of the first step or the step before. */
function conversionRate(steps: readonly unknown[], config: FunnelsAlertConfig): number {
	const count = steps.length;
	const stepIndex = config.funnel_step ?? count - 1;
	if (stepIndex < 0 || stepIndex >= count) {
		throw new AlertExtractionError(
			`funnel_step ${stepIndex} is out of range (funnel has ${count} steps).`,
		);
	}
	let baseIndex = 0;
	if (config.metric === "conversion_from_previous") {
		if (stepIndex === 0) {
			throw new AlertExtractionError(
				"conversion_from_previous is undefined at the first step (there is no prior step); " +
					"use conversion_from_start instead.",
			);
		}
		baseIndex = stepIndex - 1;
	}
	const base = stepCount(steps, baseIndex);
	if (base === 0) return 0;
	return (stepCount(steps, stepIndex) / base) * 100;
}

/**
 * The answer's steps, a line's after another, as each line's steps: cut
 * every `width` steps where the funnel's step count is known, else where
 * the step numbers start again.
 */
function stepsPerLine(rows: readonly unknown[], width: number | undefined): unknown[][] {
	const lines: unknown[][] = [];
	if (width !== undefined) {
		if (!Number.isInteger(width) || width <= 0 || rows.length % width !== 0) {
			throw new AlertExtractionError(
				`Funnel steps alert query returned an unexpected result shape (${rows.length} steps for a funnel of ${width}).`,
			);
		}
		for (let at = 0; at < rows.length; at += width) lines.push(rows.slice(at, at + width));
		return lines;
	}
	let previous = Number.POSITIVE_INFINITY;
	for (const row of rows) {
		const step = isObject(row) && isNumber(row.step) ? row.step : null;
		if (lines.length === 0 || (step !== null && step <= previous)) lines.push([]);
		(lines[lines.length - 1] as unknown[]).push(row);
		if (step !== null) previous = step;
	}
	return lines;
}

/** A steps funnel: one rate a breakdown value, at the configured step. */
const STEPS: FunnelVizStrategy = {
	subject: CONVERSION_RATE_SUBJECT,
	unit: CONVERSION_RATE_UNIT,
	supportsRelativeConditions: false,
	validateConfig(insight, config) {
		const step = config.funnel_step;
		if (step !== null && step !== undefined) {
			if (step < 0) throw new AlertConfigError(`funnel_step must be >= 0, got ${step}`);
			const steps = insight.stepCount ?? 0;
			if (step >= steps) {
				throw new AlertConfigError(
					`funnel_step ${step} is out of range (funnel has ${steps} steps)`,
				);
			}
		}
		if (config.metric === "conversion_from_previous" && step === 0) {
			throw new AlertConfigError(
				"conversion_from_previous is undefined at the first step; use conversion_from_start instead",
			);
		}
	},
	toSeries(results, config, insight) {
		// A snapshot: the condition is always absolute, and there are no periods to go ongoing in.
		const rows = requireList(results, "steps", "steps");
		if (rows.length === 0) return noDataSeries();
		return stepsPerLine(rows, insight?.stepCount).map((steps) => ({
			label: breakdownLabel(steps[0]),
			points: [{ date: null, value: conversionRate(steps, config) }],
			currentIndex: 0,
		}));
	},
};

/**
 * A historical-trend funnel: the whole funnel's rate a period. `funnel_step`
 * and `metric` do not apply, so nothing is refused at save; being a series,
 * it takes relative conditions too.
 */
const TRENDS: FunnelVizStrategy = {
	subject: CONVERSION_RATE_SUBJECT,
	unit: CONVERSION_RATE_UNIT,
	supportsRelativeConditions: true,
	validateConfig() {},
	toSeries(results, config) {
		const lines = requireList(results, "series", "trends");
		// No one entered the funnel: no data, not a misconfiguration.
		if (lines.length === 0) return noDataSeries();
		const periods = isObject(results) && Array.isArray(results.periods) ? results.periods : [];
		// The last complete period unless asked for the one under way; a relative condition
		// compares the same period with the one before it.
		const anchorLast = config.check_ongoing_interval === true;
		return lines.map((line): ComparableSeries => {
			if (!isObject(line)) {
				throw new AlertExtractionError(
					`Funnel trends series is malformed (expected an object, got ${pythonTypeName(line)}).`,
				);
			}
			const rates = Array.isArray(line.conversion_rate) ? line.conversion_rate : [];
			const count = periods.length > 0 ? Math.min(periods.length, rates.length) : rates.length;
			let points: SeriesPoint[] = rates.slice(0, count).map((rate, i) => ({
				date: typeof periods[i] === "string" ? (periods[i] as string) : null,
				value: isNumber(rate) ? rate : null,
			}));
			// No periods in range: one missing point, which the comparator passes over.
			if (points.length === 0) points = [{ date: null, value: null }];
			const currentIndex = Math.max(anchorLast ? points.length - 1 : points.length - 2, 0);
			return { label: breakdownLabel(line), points, currentIndex };
		});
	},
};

const STRATEGIES: Record<string, FunnelVizStrategy> = { steps: STEPS, trends: TRENDS };

/** The strategy a funnel's view takes; a funnel with none is a steps funnel. */
export function strategyForViz(viz: string | null | undefined): FunnelVizStrategy {
	const name = viz || "steps";
	const strategy = Object.hasOwn(STRATEGIES, name) ? STRATEGIES[name] : undefined;
	if (!strategy) {
		throw new AlertConfigError(`Funnel alerts aren't supported for the '${viz}' visualization.`);
	}
	return strategy;
}

export interface FunnelsExtractionInput {
	alertId: string;
	condition: AlertCondition;
	config: FunnelsAlertConfig;
	insight: FunnelsInsightFacts;
}

/**
 * A funnel's answer as series, one a breakdown value; the alert fires if
 * any breaches. Breaches are unframed ("The funnel conversion rate (40.0%)"),
 * the rate written with its unit. An unsupported view is refused as at save
 * (`AlertConfigError`); a config or condition the view cannot evaluate, or
 * an answer not shaped as one, is an `AlertExtractionError`; no answer at
 * all is an ordinary error, as PostHog's `RuntimeError`.
 */
export function funnelsExtraction(
	results: unknown,
	input: FunnelsExtractionInput,
): ExtractionResult {
	const { alertId, condition, config, insight } = input;
	const strategy = strategyForViz(insight.funnelVizType);
	if (!isObject(config) || config.type !== "FunnelsAlertConfig") {
		throw new AlertExtractionError(`Unsupported alert config type: ${pythonValueStr(config)}`);
	}
	// A relative condition needs a period before, which only a series of periods has.
	if (condition.type !== "absolute_value" && !strategy.supportsRelativeConditions) {
		throw new AlertExtractionError("This funnel only supports absolute value conditions.");
	}
	if (results === null || results === undefined) {
		throw new Error(`No results found for insight with alert id = ${alertId}`);
	}
	const series = strategy.toSeries(results, config, insight);
	return extractionResult(series, {
		isBreakdown: series.length > 1,
		subject: strategy.subject,
		framed: false,
		unit: strategy.unit,
	});
}
