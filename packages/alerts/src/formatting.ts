/**
 * Breach values written the way a trends insight writes them, as PostHog
 * writes them (`products/alerts/backend/evaluation/formatting.py` at
 * `6e7cc9f`, its port of the frontend's `formatAggregationAxisValue`): a
 * number to two places at most, thousands separated, trailing zeros
 * trimmed, so a breach reads "(803.77)" rather than "(803.7740196999998)".
 *
 * Only the numeric path: a saved insight keeps how it is drawn but never
 * has it read here, so a value is written as PostHog writes it for an
 * insight with no axis format — no currency, duration, percentage or
 * compact number.
 */

import { pythonFixed } from "./python.ts";

/** The decimal places a value is written to unless the insight says. */
export const DEFAULT_DECIMAL_PLACES = 2;

/** A whole number of places from 0 to 100, else the fallback, as the frontend's `validateFractionDigits` takes one. */
function clampDecimalPlaces(value: number | null | undefined, fallback: number): number {
	if (value === null || value === undefined) return fallback;
	const whole = Math.trunc(value);
	if (whole !== value || whole < 0 || whole > 100) return fallback;
	return whole;
}

/** The digits before a point, a comma between each three: Python's `,` option. */
function withSeparators(text: string): string {
	const sign = text.startsWith("-") ? "-" : "";
	const digits = sign ? text.slice(1) : text;
	if (!/^\d+$/.test(digits)) return text;
	return `${sign}${digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}`;
}

/**
 * A number thousands separated, to `maxDecimalPlaces` places (two unless
 * given), its trailing zeros trimmed down to `minDecimalPlaces` (none unless
 * given): the frontend's `humanFriendlyNumber`, as PostHog writes it with
 * Python's `f"{value:,.{n}f}"`, which rounds an exact tie to even.
 */
export function humanFriendlyNumber(
	value: number,
	maxDecimalPlaces?: number | null,
	minDecimalPlaces?: number | null,
): string {
	const maxPlaces = clampDecimalPlaces(maxDecimalPlaces, DEFAULT_DECIMAL_PLACES);
	const minPlaces = Math.min(clampDecimalPlaces(minDecimalPlaces, 0), maxPlaces);
	const fixed = pythonFixed(value, maxPlaces);
	const point = fixed.indexOf(".");
	if (point === -1) return withSeparators(fixed);
	const integerPart = withSeparators(fixed.slice(0, point));
	let fraction = fixed.slice(point + 1).replace(/0+$/, "");
	if (fraction.length < minPlaces) fraction = fraction.padEnd(minPlaces, "0");
	return fraction ? `${integerPart}.${fraction}` : integerPart;
}

/** What wraps and rounds a value: the insight's axis settings, of which only the numeric ones exist here. */
export interface AggregationValueOptions {
	prefix?: string | null;
	postfix?: string | null;
	decimalPlaces?: number | null;
	minDecimalPlaces?: number | null;
}

/** A value as the insight's axis writes it, in its prefix and postfix; infinity as "∞". */
export function formatAggregationValue(
	value: number,
	options: AggregationValueOptions = {},
): string {
	const prefix = options.prefix ?? "";
	const postfix = options.postfix ?? "";
	if (!Number.isFinite(value)) {
		const written = value > 0 ? "∞" : value < 0 ? "-∞" : "NaN";
		return `${prefix}${written}${postfix}`;
	}
	return `${prefix}${humanFriendlyNumber(value, options.decimalPlaces, options.minDecimalPlaces)}${postfix}`;
}

/** How a trends insight with no axis settings writes a breach's value (`make_trends_value_formatter(None, None)`). */
export const trendsValueFormatter = (value: number): string => formatAggregationValue(value);
