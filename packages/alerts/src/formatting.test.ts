/**
 * PostHog's tests of how a breach's value is written
 * (`products/alerts/backend/evaluation/test/test_formatting.py` at
 * `6e7cc9f`): the numeric rows of `test_format_aggregation_value` —
 * separators and trimmed zeros, decimal places either way, infinity, a
 * prefix and a postfix — and `test_make_trends_value_formatter_handles_none_filter`.
 *
 * Left out: the currency, duration, percentage and compact rows and
 * `test_make_trends_value_formatter_reads_filter_and_currency`. A saved
 * insight's display is kept as written and never read here, so a breach is
 * written as PostHog writes one for an insight with no axis format.
 */

import { describe, expect, it } from "vitest";
import {
	type AggregationValueOptions,
	formatAggregationValue,
	trendsValueFormatter,
} from "./formatting.ts";

describe("test_formatting", () => {
	it.each([
		// Numeric: thousands separators and trailing zeros trimmed (the raw float's leak fixed).
		[803.7740196999998, {}, "803.77"],
		[2.0, {}, "2"],
		[1234.5, {}, "1,234.5"],
		[1000.0, {}, "1,000"],
		[803.77, { decimalPlaces: 0 }, "804"],
		[5.0, { minDecimalPlaces: 2 }, "5.00"],
		[Number.POSITIVE_INFINITY, {}, "∞"],
		[Number.NEGATIVE_INFINITY, {}, "-∞"],
		// A prefix and a postfix wrap the value as written: they carry their own spacing.
		[1234.0, { prefix: "$", postfix: " reqs" }, "$1,234 reqs"],
		// A prefix sharing the value's first character is kept, not dropped.
		[1000.0, { prefix: "1" }, "11,000"],
	] as [number, AggregationValueOptions, string][])(
		"test_format_aggregation_value %s %o",
		(value, options, expected) => {
			expect(formatAggregationValue(value, options)).toBe(expected);
		},
	);

	it("test_make_trends_value_formatter_handles_none_filter", () => {
		expect(trendsValueFormatter(803.7740196999998)).toBe("803.77");
	});
});
