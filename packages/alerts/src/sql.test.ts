/**
 * PostHog's tests of how an SQL insight's rows become series
 * (`products/alerts/backend/evaluation/test/test_hogql_extractor.py` and
 * `test_hogql_detector.py` at `019dfc5109`), test by test, a parameterized
 * row as pytest names it. PostHog mocks its query runner's result — rows,
 * columns and `has_more`; here each is the `results` `/v0/sql` answers:
 * rows as JSON arrays, the columns' names and types, and `has_more` as the
 * check's probe of the query's own `LIMIT` gives it. A `Decimal` is a
 * `decimal` column's text; the non-finite floats are the numbers the engine
 * hands; a native date or date-time label is a `date` or `timestamp`
 * column's text as Basin SQL writes it. Where PostHog's detector extractor
 * reads the saved query's `LIMIT` before asking, the explicit limit is given
 * as the probe reads it.
 *
 * Left out: `test_evaluation_uses_saved_variable_values_not_session_overrides`,
 * a check's question, which the API's alert tests ask;
 * `test_a_short_sql_series_still_reaches_the_ai_judge`, as the `llm`
 * detector is refused here; and `test_saved_query_explicit_limit`, which
 * reads the `LIMIT` from the query's text, `@plovent/sql`'s probe here.
 */

import { describe, expect, it } from "vitest";
import { evaluateThreshold, MAX_BREACH_MESSAGES } from "./comparator.ts";
import { computeMinSamplesForDetector, evaluateWithDetector } from "./detection.ts";
import { AlertDataUnavailableError, AlertExtractionError } from "./errors.ts";
import { pythonIsoformat } from "./python.ts";
import {
	ANY_ROW_MAX_ROWS,
	hogqlConfigOrDefault,
	LAST_ROW_MAX_ROWS,
	parseHogQLAlertConfig,
	pythonIsoDate,
	resolveValueColumnIndex,
	SQL_SUBJECT,
	type SqlResults,
	sqlDetectorExtraction,
	sqlExtraction,
} from "./sql.ts";
import type {
	AlertCondition,
	AlertConditionType,
	DetectorConfig,
	InsightThreshold,
	InsightThresholdType,
} from "./types.ts";

type Json = Record<string, unknown>;

const ABSOLUTE: AlertCondition = { type: "absolute_value" };

/** PostHog's `_alert().config`: last-row unless a case says otherwise. */
const configOf = (config: Json = {}) =>
	hogqlConfigOrDefault({ type: "HogQLAlertConfig", evaluation: "last_row", ...config });

/** PostHog's `_threshold()`. */
const threshold = (
	bounds: { lower?: number; upper?: number },
	type: InsightThresholdType = "absolute",
): InsightThreshold => ({
	type,
	bounds: { lower: bounds.lower ?? null, upper: bounds.upper ?? null },
});

interface ExtractOptions {
	columns?: string[] | null;
	types?: string[] | null;
	conditionType?: AlertConditionType;
	config?: Json;
	hasMore?: boolean | null;
}

const resultsOf = (rows: unknown, options: ExtractOptions): SqlResults => ({
	columns: options.columns ?? null,
	types: options.types ?? null,
	rows,
	has_more: options.hasMore === undefined ? false : options.hasMore,
});

/** PostHog's `_extract`: the rows as answered, `has_more` false unless a case says. */
const extract = (rows: unknown, options: ExtractOptions = {}) =>
	sqlExtraction(resultsOf(rows, options), {
		condition: { type: options.conditionType ?? "absolute_value" },
		config: configOf(options.config),
		insightId: 1,
	});

/** What a function threw. */
function thrown(run: () => unknown): Error {
	try {
		run();
	} catch (error) {
		return error as Error;
	}
	throw new Error("expected it to throw");
}

describe("test_hogql_extractor.py", () => {
	it.each([
		// No result means the query layer swallowed an error: a plain error, not an
		// extraction error, so the check errs rather than misfires.
		[null, Error, "No results found"],
		[{ not: "a list" }, AlertExtractionError, "unexpected result shape"],
		[[{ a: 1 }], AlertExtractionError, "rows as lists/tuples"],
	] as const)("test_bad_result_shape_raises %#", (rows, type, match) => {
		const error = thrown(() => extract(rows));
		expect(error).toBeInstanceOf(type);
		if (type === Error) expect(error).not.toBeInstanceOf(AlertExtractionError);
		expect(error.message).toContain(match);
	});

	it.each([
		["text", "numeric value"],
		[true, "numeric value"],
		[Number.NaN, "finite numeric value"],
		[Number.POSITIVE_INFINITY, "finite numeric value"],
		[Number.NEGATIVE_INFINITY, "finite numeric value"],
	] as const)("test_non_numeric_or_non_finite_value_raises %#", (bad, match) => {
		const error = thrown(() => extract([[bad]]));
		expect(error).toBeInstanceOf(AlertExtractionError);
		expect(error.message).toContain(match);
	});

	it("test_none_bucket_becomes_zero", () => {
		const result = extract([[null]]);
		expect(result.series[0]?.points.map((p) => p.value)).toEqual([0]);
	});

	it("test_accepts_decimal_columns", () => {
		// A `decimal` column's cells are its text: valid numeric values.
		const result = extract([["41.5"], ["42.0"]], { types: ["decimal"] });
		expect(result.series[0]?.points.map((p) => p.value)).toEqual([41.5, 42.0]);
	});

	it.each([["absolute_value"], ["relative_increase"]] as const)(
		"test_empty_result_evaluates_as_zero_and_can_breach_lower_bound %s",
		(conditionType) => {
			const result = extract([], { conditionType });
			expect(result.emptyQueryResult).toBe(true);
			const breach = evaluateThreshold(result, { type: conditionType }, threshold({ lower: 5 }));
			expect(breach.value).toBe(0);
			expect(breach.breaches).toHaveLength(1);
			const none = evaluateThreshold(result, { type: conditionType }, threshold({ lower: -5 }));
			expect(none.value).toBe(0);
			expect(none.breaches).toEqual([]);
		},
	);

	it("test_single_column_needs_no_metadata", () => {
		const result = extract([[10], [42]]);
		expect(result.series[0]?.points.map((p) => p.value)).toEqual([10, 42]);
		expect(result.series[0]?.label).toBe("result");
	});

	it("test_single_numeric_column_heuristic_skips_date_column", () => {
		// The charted shape: SELECT day, value ORDER BY day — the numeric column is evaluated.
		const rows = [
			["2024-01-01", 10],
			["2024-01-02", 42],
		];
		const result = extract(rows, { columns: ["day", "value"] });
		expect(result.series[0]?.points.map((p) => p.value)).toEqual([10, 42]);
		// The first column not evaluated labels the evaluated (last) row: the day.
		expect(result.series[0]?.label).toBe("2024-01-02");
	});

	it.each([
		[[[1, 2]]], // two numeric columns: ambiguous
		[[["x", "y"]]], // no numeric column
	])("test_ambiguous_columns_require_explicit_pick %#", (rows) => {
		const error = thrown(() => extract(rows, { columns: ["a", "b"] }));
		expect(error).toBeInstanceOf(AlertExtractionError);
		expect(error.message).toContain("pick the column");
	});

	it("test_explicit_column_pick", () => {
		const rows = [
			["2024-01-01", 1, 10],
			["2024-01-02", 2, 42],
		];
		const result = extract(rows, {
			columns: ["day", "errors", "total"],
			config: { type: "HogQLAlertConfig", column: "total" },
		});
		expect(result.series[0]?.points.map((p) => p.value)).toEqual([10, 42]);
		// "total" is evaluated; the label is the first column not evaluated, "day".
		expect(result.series[0]?.label).toBe("2024-01-02");
	});

	it("test_explicit_column_not_in_result_raises", () => {
		const error = thrown(() =>
			extract([[1]], {
				columns: ["count"],
				config: { type: "HogQLAlertConfig", column: "missing" },
			}),
		);
		expect(error).toBeInstanceOf(AlertExtractionError);
		expect(error.message).toContain("not in the result columns");
	});

	it("test_explicit_column_without_metadata_raises", () => {
		const error = thrown(() =>
			extract([[1]], { config: { type: "HogQLAlertConfig", column: "count" } }),
		);
		expect(error).toBeInstanceOf(AlertExtractionError);
		expect(error.message).toContain("no column metadata");
	});

	it("test_heuristic_classifies_by_most_recent_non_none_value", () => {
		// A column whose latest value is null is classified by its latest that is not.
		expect(
			resolveValueColumnIndex(
				null,
				["a", "b"],
				[
					["x", 1],
					["y", null],
				],
			),
		).toBe(1);
	});

	it("test_all_none_column_is_not_numeric", () => {
		// A column of nulls cannot be classified, so the other, numeric, column is evaluated.
		expect(
			resolveValueColumnIndex(
				null,
				["a", "b"],
				[
					[null, 1],
					[null, 2],
				],
			),
		).toBe(1);
	});

	it("test_builds_unframed_single_series", () => {
		const result = extract([[10], [42]]);
		expect(result.framed).toBe(false);
		expect(result.isBreakdown).toBe(false);
		expect(result.subject).toBe("The SQL insight value");
		expect(result.series[0]?.currentIndex).toBe(1); // the last row is the anchor
	});

	it("test_absolute_alert_breaches_on_last_row", () => {
		const evaluation = evaluateThreshold(
			extract([[10], [200]]),
			ABSOLUTE,
			threshold({ upper: 100 }),
		);
		expect(evaluation.value).toBe(200);
		expect(evaluation.breaches?.[0]).toBe(
			"The SQL insight value (200.0) is more than upper threshold (100.0)",
		);
	});

	it("test_single_row_breach_message_names_the_label", () => {
		// A label column names the row in the breach, as any-row's do.
		const result = extract(
			[
				["Burn rate 1h", 10],
				["Burn rate 24h", 200],
			],
			{ columns: ["metric", "value"] },
		);
		expect(evaluateThreshold(result, ABSOLUTE, threshold({ upper: 100 })).breaches).toEqual([
			"The SQL insight value (Burn rate 24h) (200.0) is more than upper threshold (100.0)",
		]);
	});

	it("test_single_row_breach_message_omits_label_without_a_label_column", () => {
		// No label column: the value column's name would add nothing to the breach.
		const result = extract([[10], [200]], { columns: ["value"] });
		expect(evaluateThreshold(result, ABSOLUTE, threshold({ upper: 100 })).breaches).toEqual([
			"The SQL insight value (200.0) is more than upper threshold (100.0)",
		]);
	});

	it("test_relative_alert_needs_two_rows", () => {
		const error = thrown(() => extract([[5]], { conditionType: "relative_increase" }));
		expect(error).toBeInstanceOf(AlertExtractionError);
		expect(error.message).toContain("at least two rows");
	});

	it("test_last_row_fails_loud_when_result_hits_the_cap", () => {
		// A result at the hard cap may have been cut, so its last row cannot be trusted.
		const rows = Array.from({ length: LAST_ROW_MAX_ROWS }, (_, i) => [i]);
		const error = thrown(() => extract(rows));
		expect(error).toBeInstanceOf(AlertExtractionError);
		expect(error.message).toContain("may be truncated");
	});

	it("test_first_row_evaluates_the_head_newest_first", () => {
		// First-row reads the head: row 0 is the current, newest, value.
		const result = extract([[200], [10]], { config: { evaluation: "first_row" } });
		expect(result.series[0]?.currentIndex).toBe((result.series[0]?.points.length ?? 0) - 1);
		expect(evaluateThreshold(result, ABSOLUTE, threshold({ upper: 100 })).value).toBe(200);
	});

	it("test_first_row_relative_compares_the_first_two_rows", () => {
		// Newest first: row 0 is current, row 1 previous, so 200 against 100.
		const result = extract([[200], [100]], {
			conditionType: "relative_increase",
			config: { evaluation: "first_row" },
		});
		const evaluation = evaluateThreshold(
			result,
			{ type: "relative_increase" },
			threshold({ upper: 50 }),
		);
		expect(evaluation.value).toBe(100);
	});

	it("test_first_row_has_no_cap", () => {
		// The head is never cut, so first-row takes a result past last-row's cap.
		const rows = Array.from({ length: LAST_ROW_MAX_ROWS }, (_, i) => [i]);
		const result = extract(rows, { config: { evaluation: "first_row" } });
		const series = result.series[0];
		expect(series?.points[series.currentIndex]?.value).toBe(0); // row 0
	});

	it.each([
		["last_row", "Burn rate 24h"], // the tail row is the one evaluated
		["first_row", "Burn rate 1h"], // the head row is
	] as const)("test_single_row_labels_evaluated_row_by_label_column %s", (evaluation, label) => {
		const rows = [
			["Burn rate 1h", 0.93],
			["Burn rate 24h", 1.03],
		];
		const result = extract(rows, {
			columns: ["metric", "value"],
			config: { type: "HogQLAlertConfig", evaluation, label_column: "metric" },
		});
		expect(result.series[0]?.label).toBe(label);
	});

	it("test_single_row_label_falls_back_to_value_column_when_single_column", () => {
		// No other column to label it: the value column's name, not "row N".
		expect(extract([[10], [42]], { columns: ["value"] }).series[0]?.label).toBe("value");
	});

	it("test_single_row_missing_label_column_raises", () => {
		const error = thrown(() =>
			extract([["a", 1]], {
				columns: ["metric", "value"],
				config: { type: "HogQLAlertConfig", label_column: "gone" },
			}),
		);
		expect(error).toBeInstanceOf(AlertExtractionError);
		expect(error.message).toContain("label column");
	});

	const anyRow = { type: "HogQLAlertConfig", evaluation: "any_row" };

	it("test_any_row_breaches_on_any_value_with_row_label", () => {
		const rows = [
			["US", 0.1],
			["DE", 0.4],
			["FR", 0.2],
		];
		const result = extract(rows, { columns: ["country", "error_rate"], config: anyRow });
		expect(result.isBreakdown).toBe(true);
		expect(result.series.map((s) => s.label)).toEqual(["US", "DE", "FR"]);
		const evaluation = evaluateThreshold(result, ABSOLUTE, threshold({ upper: 0.25 }));
		expect(evaluation.value).toBe(0.4);
		expect(evaluation.breaches?.[0]).toBe(
			"The SQL insight value (DE) (0.4) is more than upper threshold (0.25)",
		);
	});

	it("test_any_row_no_breach_reports_no_value", () => {
		const rows = [
			["US", 0.1],
			["DE", 0.2],
		];
		const result = extract(rows, { columns: ["country", "error_rate"], config: anyRow });
		const evaluation = evaluateThreshold(result, ABSOLUTE, threshold({ upper: 0.5 }));
		expect(evaluation.breaches).toEqual([]);
		expect(evaluation.value).toBeNull(); // several rows, no one value
	});

	it("test_any_row_explicit_label_column", () => {
		const rows = [
			["US", "prod", 5],
			["DE", "dev", 50],
		];
		const result = extract(rows, {
			columns: ["country", "env", "errors"],
			config: { ...anyRow, column: "errors", label_column: "env" },
		});
		expect(result.series.map((s) => s.label)).toEqual(["prod", "dev"]);
	});

	it("test_any_row_label_falls_back_to_row_number", () => {
		const result = extract([[5], [50]], { config: anyRow });
		expect(result.series.map((s) => s.label)).toEqual(["row 1", "row 2"]);
	});

	it("test_any_row_missing_label_column_raises", () => {
		const error = thrown(() =>
			extract([[1]], { columns: ["count"], config: { ...anyRow, label_column: "missing" } }),
		);
		expect(error).toBeInstanceOf(AlertExtractionError);
		expect(error.message).toContain("label column");
	});

	it("test_any_row_reports_every_breaching_row", () => {
		const rows = [
			["US", 0.1],
			["DE", 0.4],
			["FR", 0.3],
			["BR", 0.5],
		];
		const result = extract(rows, { columns: ["country", "error_rate"], config: anyRow });
		const evaluation = evaluateThreshold(result, ABSOLUTE, threshold({ upper: 0.25 }));
		expect(evaluation.value).toBe(0.4); // the first breaching value
		expect(evaluation.breaches).toEqual([
			"The SQL insight value (DE) (0.4) is more than upper threshold (0.25)",
			"The SQL insight value (FR) (0.3) is more than upper threshold (0.25)",
			"The SQL insight value (BR) (0.5) is more than upper threshold (0.25)",
		]);
		// Which rows breached is kept on the check: notifications pass.
		expect(evaluation.triggeredMetadata).toEqual({
			breaching_rows: [
				{ label: "DE", value: 0.4 },
				{ label: "FR", value: 0.3 },
				{ label: "BR", value: 0.5 },
			],
			breaching_row_count: 3,
		});
	});

	it("test_any_row_breach_list_is_capped", () => {
		const overflow = 3;
		const rows = Array.from({ length: MAX_BREACH_MESSAGES + overflow }, (_, i) => [`r${i}`, 10]);
		const result = extract(rows, { columns: ["name", "value"], config: anyRow });
		const breaches = evaluateThreshold(result, ABSOLUTE, threshold({ upper: 5 })).breaches;
		expect(breaches).toHaveLength(MAX_BREACH_MESSAGES + 1); // the rows, and the overflow's note
		expect(breaches?.at(-1)).toBe(`...and ${overflow} more rows breach`);
	});

	it("test_any_row_accepts_exactly_the_row_cap", () => {
		const rows = Array.from({ length: ANY_ROW_MAX_ROWS }, (_, i) => [i]);
		expect(extract(rows, { config: anyRow }).series).toHaveLength(ANY_ROW_MAX_ROWS);
	});

	it("test_any_row_rejects_too_many_rows", () => {
		const rows = Array.from({ length: ANY_ROW_MAX_ROWS + 1 }, (_, i) => [i]);
		const error = thrown(() => extract(rows, { config: anyRow }));
		expect(error).toBeInstanceOf(AlertExtractionError);
		expect(error.message).toContain(`at most ${ANY_ROW_MAX_ROWS} rows`);
	});

	it("test_any_row_rejects_relative_conditions", () => {
		const error = thrown(() =>
			extract([["US", 1]], {
				columns: ["country", "count"],
				conditionType: "relative_increase",
				config: anyRow,
			}),
		);
		expect(error).toBeInstanceOf(AlertExtractionError);
		expect(error.message).toContain("absolute value conditions");
	});

	it.each([
		["last_row", true, true],
		["any_row", true, true],
		["first_row", true, false],
		["last_row", false, false],
		["any_row", false, false],
		["first_row", false, false],
	] as const)(
		"test_completeness_uses_the_extra_row_evidence %s %s",
		(evaluation, hasMore, raises) => {
			const run = () =>
				extract([[1], [2], [3]], {
					columns: ["value"],
					hasMore,
					config: { evaluation, column: "value" },
				});
			if (raises) {
				const error = thrown(run);
				expect(error.message).toContain("more rows than its row limit");
				// Exactly an extraction error, never the retried kind: the owner has to change the query.
				expect(error.constructor).toBe(AlertExtractionError);
			} else {
				expect(run().series.length).toBeGreaterThan(0);
			}
		},
	);

	it("test_unproven_completeness_stays_retryable", () => {
		const error = thrown(() => extract([[1]], { columns: ["value"], hasMore: null }));
		expect(error).toBeInstanceOf(AlertDataUnavailableError);
		expect(error.message).toContain("could not confirm the query returned every row");
	});
});

describe("test_hogql_detector.py", () => {
	const ZSCORE: DetectorConfig = { type: "zscore", threshold: 0.9, window: 5 };

	// The z-score's minimum is 31, so this is exactly it; its spread gives a spike a baseline.
	const STABLE_HISTORY = Array.from(
		{ length: 31 },
		(_, i) => Math.round((1 + (i % 3) * 0.1) * 100) / 100,
	);
	// Where the appended, evaluated, row is in [...STABLE_HISTORY, latest].
	const LATEST = STABLE_HISTORY.length;

	interface DetectorOptions {
		columns?: string[] | null;
		types?: string[] | null;
		rowsConfig?: Json;
		detectorConfig?: DetectorConfig;
		explicitLimit?: number | null;
		hasMore?: boolean | null;
	}

	/** PostHog's `_extract`: one value a row unless columns are given, the rows then as written. */
	const detect = (values: unknown[], options: DetectorOptions = {}) => {
		const rows = options.columns === undefined ? values.map((value) => [value]) : values;
		return sqlDetectorExtraction(
			{
				columns: options.columns ?? null,
				types: options.types ?? null,
				rows,
				has_more: options.hasMore === undefined ? false : options.hasMore,
			},
			{
				config: configOf(options.rowsConfig),
				detectorConfig: options.detectorConfig ?? ZSCORE,
				explicitLimit: options.explicitLimit ?? null,
				insightId: 1,
			},
		);
	};

	it.each([
		[100, true], // a spike far outside the stable baseline fires
		[1.1, false], // a value within it does not
	])("test_scores_the_latest_value %s", (latest, anomaly) => {
		const evaluation = evaluateWithDetector(detect([...STABLE_HISTORY, latest]), ZSCORE);
		expect(evaluation.value).toBe(latest);
		expect(Boolean(evaluation.breaches?.length)).toBe(anomaly);
		if (anomaly) expect(evaluation.breaches?.[0]).toContain("Anomaly detected");
	});

	const LABEL_TYPES = [
		"date",
		"datetime",
		"native_date",
		"native_datetime",
		"invalid",
		"missing",
	] as const;

	describe.each([["first_row"], ["last_row"]] as const)(
		"test_large_result_is_bounded_to_the_detector_window %s",
		(evaluation) => {
			it.each(LABEL_TYPES.map((type) => [type]))("%s", (labelType) => {
				// A big result must not train the detector on every point: only the latest window
				// it needs, the latest point kept as the current one.
				const expected = computeMinSamplesForDetector(ZSCORE);
				const rowCount = 501;
				expect(expected).toBeLessThan(rowCount);
				const day = (i: number) => Date.UTC(2025, 0, 1 + i);
				const dateText = (i: number) => new Date(day(i)).toISOString().slice(0, 10);
				const labels = Array.from({ length: rowCount }, (_, i): string | null => {
					switch (labelType) {
						case "date":
							return dateText(i);
						case "datetime":
							// Python's `isoformat()` of an aware date-time, as PostHog writes it.
							return pythonIsoformat(day(i));
						case "native_date":
							// A `date` column, as Basin SQL writes one.
							return dateText(i);
						case "native_datetime":
							// A `timestamp` column, as Basin SQL writes one.
							return `${dateText(i)}T00:00:00.000000Z`;
						case "invalid":
							return i === rowCount - 2 ? "not a date" : dateText(i);
						case "missing":
							return null;
					}
				});
				const values = [...Array.from({ length: rowCount - 1 }, (_, i) => i % 5), 999];
				const rows = labels.map((label, i) => [label, values[i]]);
				if (evaluation === "first_row") rows.reverse();
				const types =
					labelType === "native_date"
						? ["date", "float"]
						: labelType === "native_datetime"
							? ["timestamp", "float"]
							: ["string", "float"];
				const result = detect(rows, {
					columns: ["day", "value"],
					types,
					rowsConfig: { evaluation },
				});
				const points = result.series[0]?.points ?? [];
				expect(points).toHaveLength(expected); // the window, not the whole result
				expect(points.at(-1)?.value).toBe(999); // the latest row kept as current
				if (labelType === "invalid" || labelType === "missing") {
					expect(points.every((point) => point.date === null)).toBe(true);
				} else {
					// A date's own `isoformat()`, as PostHog expects of a `date` or `datetime` label.
					const written = (i: number) =>
						labelType === "native_datetime" || labelType === "datetime"
							? pythonIsoformat(day(i))
							: dateText(i);
					const last = Array.from({ length: expected }, (_, k) => written(rowCount - expected + k));
					expect(points.map((point) => point.date)).toEqual(last);
				}
			});
		},
	);

	it("test_last_row_truncation_guard_rejects_a_capped_result", () => {
		// Last-row scores the tail: a result at the cap may have been cut, and the detector path
		// refuses it as the threshold path does rather than score a wrong current row.
		const rows = Array.from({ length: LAST_ROW_MAX_ROWS }, () => [1]);
		const error = thrown(() => detect(rows, { columns: ["value"] }));
		expect(error).toBeInstanceOf(AlertExtractionError);
		expect(error.message).toContain("may be truncated");
	});

	it("test_first_row_reverses_so_the_head_is_current", () => {
		// First-row results are newest first: the spike at the head is the current value.
		const result = detect([100, ...STABLE_HISTORY], { rowsConfig: { evaluation: "first_row" } });
		const evaluation = evaluateWithDetector(result, ZSCORE);
		expect(evaluation.value).toBe(100);
		expect(evaluation.breaches?.[0]).toContain("Anomaly detected");
	});

	it("test_exactly_the_detector_minimum_is_scored", () => {
		// Exactly the detector's minimum is scored, not refused as too little.
		const minimum = computeMinSamplesForDetector(ZSCORE);
		const rows = [...STABLE_HISTORY.slice(0, minimum - 1), 100];
		expect(rows).toHaveLength(minimum);
		const evaluation = evaluateWithDetector(detect(rows), ZSCORE);
		expect(evaluation.value).toBe(100);
		expect(evaluation.breaches?.[0]).toContain("Anomaly detected");
	});

	it("test_one_row_below_the_detector_minimum_reports_insufficient_history", () => {
		const minimum = computeMinSamplesForDetector(ZSCORE);
		const error = thrown(() => detect(STABLE_HISTORY.slice(0, minimum - 1)));
		expect(error).toBeInstanceOf(AlertDataUnavailableError);
		expect(error.message).toContain(`at least ${minimum} rows`);
	});

	it("test_threshold_detector_scores_a_single_row", () => {
		// The threshold detector needs one point: one row is scored, and can fire.
		const config: DetectorConfig = { type: "threshold", upper_bound: 10 };
		const result = detect([[500]], { columns: ["value"], detectorConfig: config });
		expect(result.series[0]?.points).toHaveLength(1);
		const evaluation = evaluateWithDetector(result, config);
		expect(evaluation.value).toBe(500);
		expect(evaluation.breaches?.[0]).toContain("Anomaly detected");
	});

	it("test_empty_result_is_zero", () => {
		const result = detect([]);
		expect(result.emptyQueryResult).toBe(true);
		expect(evaluateWithDetector(result, ZSCORE).value).toBe(0);
	});

	it("test_any_row_not_supported", () => {
		const error = thrown(() =>
			detect([...STABLE_HISTORY, 100], { rowsConfig: { evaluation: "any_row" } }),
		);
		expect(error).toBeInstanceOf(AlertExtractionError);
		expect(error.message).toContain("any-row");
	});

	// The evaluated, latest, row's label, as the threshold path's: the label column given, else
	// the first column not evaluated, else the value column's name — never "row N".
	it.each([
		[["metric", "value"], undefined, (i: number, v: number) => [`m${i}`, v], `m${LATEST}`],
		[
			["id", "note", "value"],
			{ label_column: "id" },
			(i: number, v: number) => [`r${i}`, "x", v],
			`r${LATEST}`,
		],
		[["value"], undefined, (_i: number, v: number) => [v], "value"],
	] as const)("test_labels_evaluated_row %#", (columns, rowsConfig, row, label) => {
		const rows = [...STABLE_HISTORY, 100].map((value, i) => row(i, value));
		const result = detect(rows, { columns: [...columns], rowsConfig: rowsConfig ?? {} });
		expect(result.series[0]?.label).toBe(label);
	});

	it("test_extract_hogql_detector_series_is_alert_less", () => {
		// The simulation reads rows with no alert: the config and the detector alone.
		const result = sqlDetectorExtraction(
			{ columns: null, rows: [...STABLE_HISTORY, 100].map((value) => [value]), has_more: false },
			{ config: configOf({ evaluation: "last_row" }), detectorConfig: ZSCORE },
		);
		expect(result.series[0]?.points).toHaveLength(computeMinSamplesForDetector(ZSCORE));
		expect(evaluateWithDetector(result, ZSCORE).value).toBe(100);
	});

	describe.each([["last_row"], ["first_row"]] as const)(
		"test_explicit_limit_below_detector_minimum_is_a_configuration_error %s",
		(evaluation) => {
			it.each([[0], [5], [25]])("%s rows", (rowCount) => {
				// `SELECT 1 AS value LIMIT 25`: refused before any row is read.
				const error = thrown(() =>
					detect(
						Array.from({ length: rowCount }, () => [1]),
						{ columns: ["value"], rowsConfig: { evaluation }, explicitLimit: 25 },
					),
				);
				expect(error.message).toMatch(/LIMIT.*25.*at least 31/);
				expect(error.constructor).toBe(AlertExtractionError);
			});
		},
	);
});

// plovent's own: what JSON answers bring that PostHog's Python values do not.
describe("an SQL answer's JSON", () => {
	it("reads a config as PostHog's model validates one, every other field refused", () => {
		expect(parseHogQLAlertConfig({ evaluation: "any_row" })).toEqual({
			type: "HogQLAlertConfig",
			evaluation: "any_row",
			column: null,
			label_column: null,
		});
		expect(parseHogQLAlertConfig({ type: "HogQLAlertConfig" })).toBeNull();
		expect(parseHogQLAlertConfig({ evaluation: "every_row" })).toBeNull();
		expect(parseHogQLAlertConfig({ evaluation: "last_row", column: 5 })).toBeNull();
		expect(parseHogQLAlertConfig({ evaluation: "last_row", series_index: 0 })).toBeNull();
		expect(parseHogQLAlertConfig({ type: "TrendsAlertConfig", evaluation: "last_row" })).toBeNull();
		// PostHog's default where none is stored, and its words where one does not validate.
		expect(hogqlConfigOrDefault(null).evaluation).toBe("last_row");
		expect(hogqlConfigOrDefault({}).evaluation).toBe("last_row");
		expect(() => hogqlConfigOrDefault({ evaluation: "bogus" })).toThrow(
			"Alert has invalid HogQLAlertConfig: {'evaluation': 'bogus'}",
		);
	});

	it("classifies a column by its latest cell, not its first", () => {
		// PostHog's case above agrees either way; here the first and the latest cells disagree.
		expect(
			resolveValueColumnIndex(
				null,
				["a", "b"],
				[
					[1, "a"],
					["x", 2],
				],
			),
		).toBe(1);
	});

	it("classifies a decimal column by its text, and refuses a non-finite one however written", () => {
		expect(
			resolveValueColumnIndex(null, ["n", "rate"], [["x", "0.25"]], ["string", "decimal"]),
		).toBe(1);
		// The same text in a string column is not a number.
		const error = thrown(() =>
			extract([["x", "0.25"]], { columns: ["n", "rate"], types: ["string", "string"] }),
		);
		expect(error.message).toContain("none of them is numeric");
		for (const [text, written] of [
			["NaN", "nan"],
			["Infinity", "inf"],
			["-inf", "-inf"],
		]) {
			expect(() => extract([[text]], { types: ["float"] })).toThrow(
				`SQL alert query must return a finite numeric value (got ${written} for the last row).`,
			);
		}
	});

	it("names a cell's type as Python's driver would hand it", () => {
		expect(() => extract([["2026-09-25T12:00:00.000000Z"]], { types: ["timestamp"] })).toThrow(
			"SQL alert query must return a numeric value to evaluate (got datetime for the last row).",
		);
		expect(() => extract([[[1, 2]]], { types: ["list"] })).toThrow("(got list for the last row)");
	});

	it("labels a row as Python's `str` writes its cell", () => {
		const labelled = (cell: unknown, type: string) =>
			extract([[cell, 1]], {
				columns: ["label", "value"],
				types: [type, "integer"],
				config: { column: "value" },
			}).series[0]?.label;
		expect(labelled(true, "boolean")).toBe("True");
		expect(labelled(3, "float")).toBe("3.0");
		expect(labelled(3, "integer")).toBe("3");
		expect(labelled("41.50", "decimal")).toBe("41.50");
		expect(labelled("2026-09-25T12:00:00.000000Z", "timestamp")).toBe(
			"2026-09-25T12:00:00.000000Z",
		);
	});

	it.each([
		["2025-01-01", "2025-01-01"],
		["2025-W01-1", "2024-12-30"],
		["2025-02-30", null],
		["2025-01-01T00:00:00.000000Z", "2025-01-01T00:00:00+00:00"],
		["2025-01-01 12:34:56", "2025-01-01T12:34:56"],
		["2025-01-01 12:34:56.123456789", "2025-01-01T12:34:56.123456"],
		["2024-12-31 19:00:00-05", "2024-12-31T19:00:00-05:00"],
		["2025-01-01T12:30+05:30", "2025-01-01T12:30:00+05:30"],
		["2025-01-01T24:00:00", "2025-01-02T00:00:00"],
		["2025-01-01T25:00:00", null],
		["2025-01-01Tnoon", null],
		["Jan 1, 2025", null],
	] as const)("dates a detector point %s as Python's isoformat writes it", (label, date) => {
		expect(pythonIsoDate(label)).toBe(date);
	});

	it("keeps the subject PostHog's", () => {
		expect(SQL_SUBJECT).toBe("The SQL insight value");
	});
});
