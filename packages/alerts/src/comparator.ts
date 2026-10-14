/**
 * The threshold comparison every insight kind shares, and its breach
 * messages, as PostHog's (`products/alerts/backend/evaluation/comparator.py`
 * at `6e7cc9f`). The first breaching series ends the check with its value;
 * any-row SQL alerts instead collect every breaching row, five messages at
 * most. A relative change divides by the earlier interval, so a change from
 * 0 is infinite and breaches an upper bound, a decrease too.
 */

import type { AlertEvaluationResult, ExtractionResult } from "./contract.ts";
import { pyIndex, pythonFloat, pythonPercent } from "./python.ts";
import type {
	AlertCondition,
	AlertConditionType,
	InsightsThresholdBounds,
	InsightThreshold,
	InsightThresholdType,
} from "./types.ts";

/** At most this many breach messages, and breaching rows kept, for an any-row alert. */
export const MAX_BREACH_MESSAGES = 5;

const CONDITION_TEXT: Record<AlertConditionType, string> = {
	absolute_value: "is",
	relative_increase: "increased",
	relative_decrease: "decreased",
};

function breachMessages(
	bounds: InsightsThresholdBounds,
	value: number,
	thresholdType: InsightThresholdType,
	conditionType: AlertConditionType,
	result: ExtractionResult,
	series: { label: string; isCurrentInterval?: boolean },
): string[] {
	// A percentage threshold writes the change as its own percentage, before
	// any formatter; then the insight's axis format; then Python's float, and
	// the unit ("40.0%" for a funnel's conversion rate).
	const format = (v: number): string => {
		if (thresholdType === "percentage") return pythonPercent(v, 2);
		if (result.valueFormatter) return result.valueFormatter(v);
		return `${pythonFloat(v)}${result.unit}`;
	};
	const conditionText = CONDITION_TEXT[conditionType];
	if (conditionText === undefined) {
		throw new Error(`Unsupported alert condition type: ${String(conditionType)}`);
	}
	let context = "";
	if (result.framed) {
		const which = series.isCurrentInterval ? "current" : "previous";
		context = ` (${series.label}) for ${which} ${result.intervalType ?? "interval"}`;
	} else if (result.isBreakdown || result.includeSeriesLabel) {
		context = ` (${series.label})`;
	}
	const subject = `${result.subject}${context} (${format(value)}) ${conditionText}`;
	if (bounds.lower != null && value < bounds.lower) {
		return [`${subject} less than lower threshold (${format(bounds.lower)})`];
	}
	if (bounds.upper != null && value > bounds.upper) {
		return [`${subject} more than upper threshold (${format(bounds.upper)})`];
	}
	return [];
}

/** The change from the interval before: by how much, or as a fraction of it, signed so a decrease is positive. */
function relativeValue(
	conditionType: AlertConditionType,
	thresholdType: InsightThresholdType,
	anchor: number,
	previous: number,
): number {
	const numerator = conditionType === "relative_increase" ? anchor - previous : previous - anchor;
	if (thresholdType === "absolute") return numerator;
	if (thresholdType !== "percentage") {
		throw new Error(
			`Neither relative nor absolute threshold configured for alert condition ${conditionType}`,
		);
	}
	if (previous === 0 && anchor === 0) return 0;
	if (previous === 0) return Infinity;
	return numerator / previous;
}

/**
 * Compare an extraction with a threshold: a breach if any series breaches.
 * No threshold, or one without bounds, reports 0 and never breaches; bounds
 * with neither end evaluate and never breach. A series whose compared point
 * (or, for a relative condition, the point before it) has no value is passed
 * over. With nothing breached, an empty query reports 0, a breakdown null
 * (it has no single value), and anything else the last value computed.
 */
export function evaluateThreshold(
	result: ExtractionResult,
	condition: AlertCondition,
	threshold: InsightThreshold | null,
): AlertEvaluationResult {
	const bounds = threshold?.bounds;
	if (!threshold || !bounds) return { value: 0, breaches: [] };

	let calculated: number | null = null;
	const allBreaches: string[] = [];
	const breachingRows: { label: string; value: number }[] = [];
	let firstBreachValue: number | null = null;
	for (const series of result.series) {
		const anchor = pyIndex(series.points, series.currentIndex).value;
		if (anchor === null) continue;
		if (condition.type === "absolute_value") {
			calculated = anchor;
		} else {
			const previous =
				series.currentIndex - 1 >= 0 ? pyIndex(series.points, series.currentIndex - 1).value : null;
			if (previous === null) continue;
			calculated = relativeValue(condition.type, threshold.type, anchor, previous);
		}
		const breaches = breachMessages(
			bounds,
			calculated,
			threshold.type,
			condition.type,
			result,
			series,
		);
		if (breaches.length === 0) continue;
		if (!result.aggregateBreaches) return { value: calculated, breaches };
		// The first breaching row, in result order, stands for the rest.
		firstBreachValue ??= calculated;
		allBreaches.push(...breaches);
		breachingRows.push({ label: series.label, value: calculated });
	}

	if (allBreaches.length > 0) {
		const capped = allBreaches.slice(0, MAX_BREACH_MESSAGES);
		if (allBreaches.length > MAX_BREACH_MESSAGES) {
			capped.push(`...and ${allBreaches.length - MAX_BREACH_MESSAGES} more rows breach`);
		}
		// The rows are kept on the check: notifications pass, and nothing else records them.
		return {
			value: firstBreachValue,
			breaches: capped,
			triggeredMetadata: {
				breaching_rows: breachingRows.slice(0, MAX_BREACH_MESSAGES),
				breaching_row_count: breachingRows.length,
			},
		};
	}

	if (result.emptyQueryResult) return { value: 0, breaches: [] };
	return { value: result.isBreakdown ? null : calculated, breaches: [] };
}
