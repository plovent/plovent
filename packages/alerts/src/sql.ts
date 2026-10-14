/**
 * An SQL insight's rows as series, as PostHog reads them
 * (`products/alerts/backend/evaluation/hogql.py` at `019dfc5109`): one
 * numeric column of the rows the insight's query answers, read at its last
 * row (`last_row`, oldest first), its first (`first_row`, newest first), or
 * every row (`any_row`, each a series, every breach reported), into the
 * comparator every kind shares; or, for a detector, that column over every
 * row, oldest first, the latest window scored.
 *
 * The rows are `/v0/sql`'s `results` — rows as JSON arrays, the columns'
 * names and types — and `has_more`, the check's probe of the query's own
 * `LIMIT`: true where there were more rows than it, false where there were
 * not, null where the probe could not tell. Rules and words are PostHog's,
 * over JSON rather than its driver's Python values:
 *
 * - **A number** is a JSON number, not a boolean, or the text of a
 *   `decimal` or `float` column that reads as one: Basin SQL writes a
 *   decimal as its text. Anything else is not, and a column's kind is its
 *   latest cell that is not null.
 * - **A non-finite float**, however it arrives, is refused as PostHog
 *   refuses `nan` and `inf`, written as Python writes the float.
 * - **A label** is the cell as Python's `str` writes it — a float column's
 *   whole number `3.0`, a boolean `True` — and a timestamp its RFC 3339
 *   text, as the answer gives it.
 * - **A detector's dates** are the labels that read as ISO dates or
 *   date-times, written as Python's `isoformat` writes them, and only where
 *   every point has one.
 */

import {
	type ComparableSeries,
	type ExtractionResult,
	extractionResult,
	zeroSentinelSeries,
} from "./contract.ts";
import { computeMinSamplesForDetector, minPointsToEvaluate } from "./detection.ts";
import { AlertDataUnavailableError, AlertExtractionError } from "./errors.ts";
import { pythonFloat, pythonTypeName, pythonValueStr } from "./python.ts";
import type {
	AlertCondition,
	DetectorConfig,
	HogQLAlertConfig,
	HogQLAlertEvaluation,
} from "./types.ts";

/** `/v0/sql`'s `results`, as a check reads them. */
export interface SqlResults {
	columns: readonly string[] | null;
	/**
	 * `/v0/sql`'s `types`, one a column (`integer`, `float`, `decimal`,
	 * `string`, `boolean`, `timestamp`, `date`, …): a `decimal` cell is text
	 * holding a number.
	 */
	types?: readonly string[] | null;
	/** Checked: an array of arrays. */
	rows: unknown;
	/** True past the probed limit, false within it, null when the probe could not tell. */
	has_more: boolean | null;
}

/** How a breach of an SQL alert begins. */
export const SQL_SUBJECT = "The SQL insight value";

/**
 * Any-row alerts refuse more rows than this: a result cut short could skip
 * the breaching row, worse than asking for a `LIMIT` or an aggregate.
 */
export const ANY_ROW_MAX_ROWS = 50;

/**
 * Last-row alerts refuse a result this long, PostHog's hard cap on any
 * query's rows: the real last row may be past it. First-row reads the
 * head, which no cut reaches.
 */
export const LAST_ROW_MAX_ROWS = 50_000;

const EVALUATIONS: ReadonlySet<string> = new Set<HogQLAlertEvaluation>([
	"last_row",
	"first_row",
	"any_row",
]);

const CONFIG_FIELDS = new Set(["type", "evaluation", "column", "label_column"]);

const DEFAULT_CONFIG: HogQLAlertConfig = { type: "HogQLAlertConfig", evaluation: "last_row" };

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const optionalText = (value: unknown): value is string | null | undefined =>
	value === undefined || value === null || typeof value === "string";

/**
 * PostHog's `HogQLAlertConfig`, or null where its model would not validate
 * it: `evaluation` required, `column` and `label_column` text or null, no
 * other field (`extra="forbid"`).
 */
export function parseHogQLAlertConfig(raw: unknown): HogQLAlertConfig | null {
	if (!isObject(raw) || Object.keys(raw).some((key) => !CONFIG_FIELDS.has(key))) return null;
	if (raw.type !== undefined && raw.type !== "HogQLAlertConfig") return null;
	const evaluation = raw.evaluation;
	if (typeof evaluation !== "string" || !EVALUATIONS.has(evaluation)) return null;
	if (!optionalText(raw.column) || !optionalText(raw.label_column)) return null;
	return {
		type: "HogQLAlertConfig",
		evaluation: evaluation as HogQLAlertEvaluation,
		column: raw.column ?? null,
		label_column: raw.label_column ?? null,
	};
}

/** Python's truth of a JSON value: `None`, `False`, `0`, `""`, `[]` and `{}` are false. */
const pythonTruthy = (value: unknown): boolean => {
	if (value === null || value === undefined || value === false || value === 0 || value === "")
		return false;
	if (Array.isArray(value)) return value.length > 0;
	if (isObject(value)) return Object.keys(value).length > 0;
	return true;
};

/**
 * A stored config, last-row where none is (`hogql_config_or_default`). One
 * that does not validate is refused in the words a save refuses it with;
 * a save and every check validate it first, so a check never meets one.
 */
export function hogqlConfigOrDefault(raw: unknown): HogQLAlertConfig {
	const given = pythonTruthy(raw) ? raw : DEFAULT_CONFIG;
	const config = parseHogQLAlertConfig(given);
	if (!config) {
		throw new AlertExtractionError(`Alert has invalid HogQLAlertConfig: ${pythonValueStr(raw)}`);
	}
	return config;
}

// ---------------------------------------------------------------------------
// Cells.

/** Column types whose cells the answer writes as text holding a number. */
const NUMBER_TEXT_TYPES = new Set(["decimal", "float"]);

const NON_FINITE_TEXT = /^\s*([+-]?)(nan|inf|infinity)\s*$/i;
const NUMBER_TEXT = /^\s*[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?\s*$/;

/** A number column's text as Python's `float` reads it; undefined where it reads none. */
function numberOfText(text: string): number | undefined {
	const special = NON_FINITE_TEXT.exec(text);
	if (special) {
		if ((special[2] ?? "").toLowerCase() === "nan") return Number.NaN;
		return special[1] === "-" ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
	}
	return NUMBER_TEXT.test(text) ? Number(text) : undefined;
}

/**
 * A cell as PostHog's `float(raw)` reads an int, float or `Decimal`:
 * undefined where it is none of them. A boolean is not a number.
 */
function numberOf(cell: unknown, type: string | undefined): number | undefined {
	if (typeof cell === "number") return cell;
	if (typeof cell === "string" && type !== undefined && NUMBER_TEXT_TYPES.has(type)) {
		return numberOfText(cell);
	}
	return undefined;
}

/**
 * Python's name for the type of a cell, as PostHog's driver would hand it:
 * a timestamp a `datetime`, a date a `date`, anything else as JSON reads.
 */
function cellTypeName(cell: unknown, type: string | undefined): string {
	if (type === "timestamp" && typeof cell === "string") return "datetime";
	if (type === "date" && typeof cell === "string") return "date";
	return pythonTypeName(cell);
}

/** A row of the answer, and the types of its columns. */
interface Rows {
	rows: unknown[];
	types: readonly string[] | null;
}

const typeAt = (rows: Rows, index: number): string | undefined => rows.types?.[index] ?? undefined;

/** One cell as a float, PostHog's `_numeric_cell`: null reads 0, as trends' empty buckets do. */
function numericCell(row: unknown, index: number, position: string, rows: Rows): number {
	if (!Array.isArray(row)) {
		throw new AlertExtractionError(
			`SQL alert query must return rows as lists/tuples (got ${pythonTypeName(row)} for the ${position}).`,
		);
	}
	if (index >= row.length) {
		throw new AlertExtractionError(`SQL alert query returned a ${position} with too few columns.`);
	}
	const raw: unknown = row[index];
	if (raw === null || raw === undefined) return 0;
	const type = typeAt(rows, index);
	const value = numberOf(raw, type);
	if (value === undefined) {
		throw new AlertExtractionError(
			`SQL alert query must return a numeric value to evaluate (got ${cellTypeName(raw, type)} for the ${position}).`,
		);
	}
	if (!Number.isFinite(value)) {
		throw new AlertExtractionError(
			`SQL alert query must return a finite numeric value (got ${pythonFloat(value)} for the ${position}).`,
		);
	}
	return value;
}

/** How wide the rows are, by the last: a last row that is no row is refused. */
function rowWidth(rows: Rows): number {
	const last: unknown = rows.rows[rows.rows.length - 1];
	if (!Array.isArray(last)) {
		throw new AlertExtractionError(
			`SQL alert query must return rows as lists/tuples (got ${pythonTypeName(last)} for the last row).`,
		);
	}
	return last.length;
}

/** Whether a column holds numbers, by its latest cell that is not null: a column of nulls does not. */
function columnIsNumeric(rows: Rows, index: number): boolean {
	const type = typeAt(rows, index);
	for (let i = rows.rows.length - 1; i >= 0; i--) {
		const row: unknown = rows.rows[i];
		if (!Array.isArray(row) || index >= row.length) return false;
		const cell: unknown = row[index];
		if (cell === null || cell === undefined) continue;
		return numberOf(cell, type) !== undefined;
	}
	return false;
}

const described = (columns: readonly string[] | null): string =>
	columns ? ` (${columns.join(", ")})` : "";

function valueColumnIndex(
	configured: string | null | undefined,
	columns: readonly string[] | null,
	rows: Rows,
): number {
	if (configured !== null && configured !== undefined) {
		if (!columns) {
			throw new AlertExtractionError(
				`SQL alert is configured to evaluate column '${configured}' but the result has no column metadata.`,
			);
		}
		if (!columns.includes(configured)) {
			throw new AlertExtractionError(
				`SQL alert column '${configured}' is not in the result columns (${columns.join(", ")}).`,
			);
		}
		return columns.indexOf(configured);
	}
	const width = rowWidth(rows);
	if (width === 1) return 0;
	const numeric = Array.from({ length: width }, (_, i) => i).filter((i) =>
		columnIsNumeric(rows, i),
	);
	if (numeric.length === 1) return numeric[0] as number;
	throw new AlertExtractionError(
		`SQL alert query returns ${width} columns${described(columns)} and ` +
			`${numeric.length === 0 ? "none" : "more than one"} of them is numeric — ` +
			"pick the column to evaluate in the alert settings.",
	);
}

/**
 * The column an alert evaluates (`_resolve_value_column_index`): the one
 * named; else the only column; else the only numeric one. None or several
 * numeric is a configuration error, not a guess.
 */
export function resolveValueColumnIndex(
	configured: string | null | undefined,
	columns: readonly string[] | null,
	rows: unknown[],
	types?: readonly string[] | null,
): number {
	return valueColumnIndex(configured, columns, { rows, types: types ?? null });
}

/** The column that names the evaluated rows: the one named, else the first not evaluated, else none. */
function labelColumnIndex(
	configured: string | null | undefined,
	columns: readonly string[] | null,
	valueIndex: number,
	rows: Rows,
): number | null {
	if (configured !== null && configured !== undefined) {
		if (!columns || !columns.includes(configured)) {
			throw new AlertExtractionError(
				`SQL alert label column '${configured}' is not in the result columns${described(columns)}.`,
			);
		}
		return columns.indexOf(configured);
	}
	const width = rowWidth(rows);
	for (let i = 0; i < width; i++) if (i !== valueIndex) return i;
	return null;
}

/** A cell as Python's `str` writes it: a float column's whole number with its `.0`. */
function labelText(cell: unknown, type: string | undefined): string {
	if (typeof cell === "number" && type === "float") return pythonFloat(cell);
	return pythonValueStr(cell);
}

/** A row's label cell, or null where there is none to use: the caller picks the fallback. */
function labelCell(row: unknown, labelIndex: number | null, rows: Rows): string | null {
	if (labelIndex === null || !Array.isArray(row) || labelIndex >= row.length) return null;
	const cell: unknown = row[labelIndex];
	if (cell === null || cell === undefined) return null;
	return labelText(cell, typeAt(rows, labelIndex));
}

/** The value column's name, or "result" where the answer names no columns. */
const valueColumnLabel = (columns: readonly string[] | null, valueIndex: number): string =>
	columns && valueIndex < columns.length ? (columns[valueIndex] as string) : "result";

// ---------------------------------------------------------------------------
// The rows a check reads.

/** The rows of an answer, checked as PostHog's `_calculate_rows_and_columns` checks its result. */
function fetchedRows(
	results: SqlResults | null | undefined,
	evaluation: HogQLAlertEvaluation,
	insightId: number | undefined,
): { rows: Rows; columns: readonly string[] | null; truncated: boolean } {
	const rows: unknown = results?.rows;
	if (results === null || results === undefined || rows === null || rows === undefined) {
		// The query layer swallowed an error: a plain error, so the check errs rather than misfires.
		throw new Error(`No results found for insight with id = ${pythonValueStr(insightId ?? null)}`);
	}
	if (!Array.isArray(rows)) {
		throw new AlertExtractionError(
			`SQL alert query returned an unexpected result shape (${pythonTypeName(rows)}).`,
		);
	}
	const truncated = results.has_more === true;
	if (evaluation !== "first_row") {
		if (truncated) {
			// Rows cut from the end change what last-row and any-row read: the owner has to change the query.
			if (evaluation === "last_row") {
				throw new AlertExtractionError(
					"The query returns more rows than its row limit, so the newest rows are missing and the " +
						"alert would check the wrong row. Raise the SQL LIMIT to cover every row the alert needs, " +
						"or order newest first and use first-row evaluation.",
				);
			}
			throw new AlertExtractionError(
				"The query returns more rows than its row limit, so rows this alert should check are missing " +
					"and a breach could go unnoticed. Raise the SQL LIMIT to cover every row the alert needs, or " +
					"aggregate the query to return fewer rows.",
			);
		}
		if (results.has_more !== false) {
			throw new AlertDataUnavailableError(
				"The alert could not confirm the query returned every row. Use a plain SELECT with a constant " +
					`LIMIT under ${LAST_ROW_MAX_ROWS}, or use first-row evaluation if only the first rows matter.`,
			);
		}
	}
	const columns =
		results.columns && results.columns.length > 0 ? results.columns.map(String) : null;
	return { rows: { rows, types: results.types ?? null }, columns, truncated };
}

/** A result an evaluation cannot trust, refused: any-row past its cap, last-row at the hard cap. */
function checkRowCaps(rows: unknown[], evaluation: HogQLAlertEvaluation): void {
	if (evaluation === "any_row" && rows.length > ANY_ROW_MAX_ROWS) {
		throw new AlertExtractionError(
			`Any-row SQL alerts evaluate at most ${ANY_ROW_MAX_ROWS} rows, but the query returned ` +
				`${rows.length} — add a LIMIT or aggregate the query.`,
		);
	}
	if (evaluation === "last_row" && rows.length >= LAST_ROW_MAX_ROWS) {
		throw new AlertExtractionError(
			`Last-row SQL alerts can't trust a result of ${rows.length}+ rows — it may be truncated, so ` +
				"the last row might not be the real one. Add ORDER BY ... LIMIT, aggregate, or use first-row " +
				"evaluation with a newest-first ordering.",
		);
	}
}

/**
 * The previous and current values, current last: last-row's tail, or
 * first-row's head reversed. Nothing past the second row from the anchor
 * is read.
 */
function anchorValues(rows: Rows, valueIndex: number, fromHead: boolean): number[] {
	if (fromHead) {
		const head = rows.rows.slice(0, 2);
		const positions = ["first row", "second row"];
		return head
			.map((row, i) => numericCell(row, valueIndex, positions[i] as string, rows))
			.reverse();
	}
	const tail = rows.rows.slice(-2);
	const positions = tail.length === 2 ? ["second-to-last row", "last row"] : ["last row"];
	return tail.map((row, i) => numericCell(row, valueIndex, positions[i] as string, rows));
}

/**
 * An SQL insight's rows as series for the threshold check, PostHog's
 * `HogQLExtractor`: no rows is the zero sentinel; any-row a series a row,
 * labelled, every breach reported; last-row and first-row one series of the
 * previous and current values, named by its label cell where it has one.
 */
export function sqlExtraction(
	results: SqlResults | null | undefined,
	input: { condition: AlertCondition; config: HogQLAlertConfig; insightId?: number },
): ExtractionResult {
	const { condition, config } = input;
	const evaluation = config.evaluation;
	const fetched = fetchedRows(results, evaluation, input.insightId);
	const { rows, columns } = fetched;
	if (rows.rows.length === 0) {
		// No rows is a 0 this check, as trends', so a lower bound can still breach.
		return extractionResult([zeroSentinelSeries()], {
			subject: SQL_SUBJECT,
			framed: false,
			emptyQueryResult: true,
		});
	}
	// Before the columns, so a result too long is refused as that rather than as a column's fault.
	checkRowCaps(rows.rows, evaluation);
	const valueIndex = valueColumnIndex(config.column, columns, rows);

	if (evaluation === "any_row") {
		// Rows are entities, not a time axis: a change between unrelated rows means nothing.
		if (condition.type !== "absolute_value") {
			throw new AlertExtractionError("Any-row SQL alerts only support absolute value conditions.");
		}
		const labelIndex = labelColumnIndex(config.label_column, columns, valueIndex, rows);
		const series: ComparableSeries[] = rows.rows.map((row, i) => ({
			label: labelCell(row, labelIndex, rows) ?? `row ${i + 1}`,
			points: [{ date: null, value: numericCell(row, valueIndex, `row ${i + 1}`, rows) }],
			currentIndex: 0,
		}));
		return extractionResult(series, {
			isBreakdown: true,
			subject: SQL_SUBJECT,
			framed: false,
			aggregateBreaches: true,
		});
	}

	const fromHead = evaluation === "first_row";
	const values = anchorValues(rows, valueIndex, fromHead);
	const relative = condition.type === "relative_increase" || condition.type === "relative_decrease";
	if (relative && values.length < 2) {
		throw new AlertExtractionError(
			"Relative alerts on SQL insights need at least two rows (current and previous).",
		);
	}
	const labelIndex = labelColumnIndex(config.label_column, columns, valueIndex, rows);
	const anchor: unknown = fromHead ? rows.rows[0] : rows.rows[rows.rows.length - 1];
	const label = labelCell(anchor, labelIndex, rows);
	return extractionResult(
		[
			{
				label: label ?? valueColumnLabel(columns, valueIndex),
				points: values.map((value) => ({ date: null, value })),
				currentIndex: values.length - 1,
			},
		],
		{
			subject: SQL_SUBJECT,
			framed: false,
			// Only a real label names the row: "(value)" from the column's name would add nothing.
			includeSeriesLabel: label !== null,
		},
	);
}

// ---------------------------------------------------------------------------
// The detector path.

/**
 * What a detector on an SQL alert refuses before its query is asked: any-row,
 * whose rows are no time series; then a query whose own `LIMIT`, where it
 * has one, is below the rows the detector needs.
 */
export function sqlDetectorGuard(
	config: HogQLAlertConfig,
	detectorConfig: DetectorConfig,
	explicitLimit?: number | null,
): void {
	if (config.evaluation === "any_row") {
		throw new AlertExtractionError(
			"Anomaly detection isn't supported for any-row SQL alerts — its rows are unrelated " +
				"entities, not a time series. Use last-row or first-row evaluation.",
		);
	}
	computeMinSamplesForDetector(detectorConfig);
	const required = minPointsToEvaluate(detectorConfig);
	if (explicitLimit !== null && explicitLimit !== undefined && explicitLimit < required) {
		throw new AlertExtractionError(
			`The query's LIMIT of ${explicitLimit} rows is below the ${required} rows the detector ` +
				`needs. Raise the LIMIT to at least ${required}, or reduce the detector window.`,
		);
	}
}

/**
 * An SQL insight's history for a detector, PostHog's
 * `extract_hogql_detector_series`, after its guard: the value column over
 * every row, oldest first; too few rows refused — as a configuration error
 * where the row limit cut them, else as data not there yet, tried again
 * next check; then only the latest window the detector needs, the current
 * row last, dated where every label reads as a date. No rows is the empty
 * result, whose value is 0.
 */
export function sqlDetectorExtraction(
	results: SqlResults | null | undefined,
	input: {
		config: HogQLAlertConfig;
		detectorConfig: DetectorConfig;
		/** The query's own constant `LIMIT`, as the probe read it: checked before anything else. */
		explicitLimit?: number | null;
		insightId?: number;
	},
): ExtractionResult {
	const { config, detectorConfig } = input;
	sqlDetectorGuard(config, detectorConfig, input.explicitLimit);
	const minSamples = computeMinSamplesForDetector(detectorConfig);
	const required = minPointsToEvaluate(detectorConfig);
	const fetched = fetchedRows(results, config.evaluation, input.insightId);
	const { rows, columns } = fetched;
	if (rows.rows.length === 0) {
		return extractionResult([], { subject: SQL_SUBJECT, framed: false, emptyQueryResult: true });
	}
	// Last-row scores the tail: a tail cut at the hard cap would score the wrong current row.
	checkRowCaps(rows.rows, config.evaluation);
	const valueIndex = valueColumnIndex(config.column, columns, rows);
	// First-row results are newest first: reversed, so the detector scores the latest against its history.
	const fromHead = config.evaluation === "first_row";
	const ordered = fromHead ? [...rows.rows].reverse() : rows.rows;
	const n = rows.rows.length;
	// A position is the row's place in the answer, not in the reversed order.
	const values = ordered.map((row, i) =>
		numericCell(row, valueIndex, `row ${fromHead ? n - i : i + 1}`, rows),
	);
	// The rows are the series, so the detector's minimum is the exact cutoff.
	if (values.length < required) {
		if (fetched.truncated) {
			// The row limit cut it, not young data: waiting never heals it.
			throw new AlertExtractionError(
				`The detector needs at least ${required} rows, but the row limit cut the result to ` +
					`${values.length}. Raise the SQL LIMIT to cover the full history, or reduce the detector window.`,
			);
		}
		throw new AlertDataUnavailableError(
			`The anomaly alert needs at least ${required} rows, but the query returned ${values.length}. ` +
				"The alert retries as more data arrives. To evaluate sooner, expand the query history or reduce " +
				"the detector window.",
		);
	}
	// Only the latest window the detector needs is scored: a long result never becomes a long fit.
	const scored = values.slice(-minSamples);
	const labelIndex = labelColumnIndex(config.label_column, columns, valueIndex, rows);
	const anchor: unknown = fromHead ? rows.rows[0] : rows.rows[n - 1];
	const label = labelCell(anchor, labelIndex, rows) ?? valueColumnLabel(columns, valueIndex);
	const dates = ordered
		.slice(-minSamples)
		.map((row) => pythonIsoDate(labelCell(row, labelIndex, rows)));
	// Some dates and not others would move points on a simulation's chart.
	const dated = dates.every((date) => date !== null);
	return extractionResult(
		[
			{
				label,
				points: scored.map((value, i) => ({ date: dated ? (dates[i] ?? null) : null, value })),
				currentIndex: scored.length - 1,
			},
		],
		{ subject: SQL_SUBJECT, framed: false },
	);
}

// ---------------------------------------------------------------------------
// Dates, as Python reads and writes them.

const digits = (text: string): number | null => (/^[0-9]+$/.test(text) ? Number(text) : null);

const pad = (n: number, width = 2) => String(n).padStart(width, "0");

const daysIn = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).getUTCDate();

/** A calendar date, or null where Python's `date` would refuse it. */
function calendarDate(year: number, month: number, day: number): [number, number, number] | null {
	if (year < 1 || month < 1 || month > 12 || day < 1 || day > daysIn(year, month)) return null;
	return [year, month, day];
}

const DAY_MS = 86_400_000;

/** The Monday of a year's first ISO week: the week that holds its 4th of January. */
function weekOneMonday(year: number): number {
	const jan4 = Date.UTC(year, 0, 4);
	return jan4 - ((new Date(jan4).getUTCDay() + 6) % 7) * DAY_MS;
}

/** An ISO week date's calendar date (`_isoweek_to_gregorian`), or null for a week or day the year has not. */
function isoWeekDate(year: number, week: number, weekday: number): [number, number, number] | null {
	if (year < 1 || weekday < 1 || weekday > 7) return null;
	const monday = weekOneMonday(year);
	// A year has 53 weeks where the next one's first Monday is 53 weeks on.
	const weeks = Math.round((weekOneMonday(year + 1) - monday) / (7 * DAY_MS));
	if (week < 1 || week > weeks) return null;
	const at = new Date(monday + ((week - 1) * 7 + (weekday - 1)) * DAY_MS);
	return [at.getUTCFullYear(), at.getUTCMonth() + 1, at.getUTCDate()];
}

/** An extended ISO date, `YYYY-MM-DD` or `YYYY-Www-D`, as `date.fromisoformat` reads ten characters. */
function isoDatePart(text: string): [number, number, number] | null {
	const week = /^([0-9]{4})-W([0-9]{2})-([0-9])$/.exec(text);
	if (week) return isoWeekDate(Number(week[1]), Number(week[2]), Number(week[3]));
	const date = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(text);
	if (!date) return null;
	return calendarDate(Number(date[1]), Number(date[2]), Number(date[3]));
}

/** `HH[:MM[:SS[.f…]]]`, or without colons, as `_parse_hh_mm_ss_ff` reads it; null where it raises. */
function clockPart(text: string): [number, number, number, number] | null {
	const parts: [number, number, number, number] = [0, 0, 0, 0];
	let pos = 0;
	let separated = false;
	for (let component = 0; component < 3; component++) {
		if (text.length - pos < 2) return null;
		const value = digits(text.slice(pos, pos + 2));
		if (value === null) return null;
		parts[component] = value;
		pos += 2;
		const next = text.slice(pos, pos + 1);
		if (component === 0) separated = next === ":";
		if (!next || component >= 2) break;
		if (separated && next !== ":") return null;
		if (separated) pos += 1;
	}
	if (pos < text.length) {
		if (text[pos] !== "." && text[pos] !== ",") return null;
		pos += 1;
		const fraction = text.slice(pos);
		if (fraction.length === 0 || !/^[0-9]+$/.test(fraction)) return null;
		parts[3] = Number(fraction.slice(0, 6).padEnd(6, "0"));
	}
	return parts;
}

/** An offset as Python's `isoformat` writes one: `+HH:MM`, seconds and microseconds where there are any. */
function offsetText(micros: number): string {
	const sign = micros < 0 ? "-" : "+";
	const total = Math.abs(micros);
	const hours = Math.floor(total / 3_600_000_000);
	const minutes = Math.floor((total % 3_600_000_000) / 60_000_000);
	const rest = total % 60_000_000;
	let text = `${sign}${pad(hours)}:${pad(minutes)}`;
	if (rest > 0) {
		text += `:${pad(Math.floor(rest / 1_000_000))}`;
		if (rest % 1_000_000) text += `.${pad(rest % 1_000_000, 6)}`;
	}
	return text;
}

/** The time after an ISO date's separator, as `_parse_isoformat_time` reads it, written as `isoformat` writes it. */
function timeIsoformat(text: string): { clock: string; nextDay: boolean } | null {
	if (text.length < 2) return null;
	// Python looks for a minus, then a plus, then a `Z`.
	const minus = text.indexOf("-");
	const plus = text.indexOf("+");
	const zulu = text.indexOf("Z");
	const zone = minus >= 0 ? minus : plus >= 0 ? plus : zulu;
	const parts = clockPart(zone >= 0 ? text.slice(0, zone) : text);
	if (!parts) return null;
	let [hour, minute, second, micro] = parts;
	let nextDay = false;
	if (hour === 24) {
		if (minute !== 0 || second !== 0 || micro !== 0) return null;
		hour = 0;
		nextDay = true;
	}
	if (hour > 23 || minute > 59 || second > 59) return null;
	let offset = "";
	if (zone >= 0 && zone === text.length - 1 && text.endsWith("Z")) {
		offset = "+00:00";
	} else if (zone >= 0) {
		const zoneText = text.slice(zone + 1);
		if ([0, 1, 3].includes(zoneText.length) || text[zone] === "Z") return null;
		const zoneParts = clockPart(zoneText);
		if (!zoneParts) return null;
		// Not checked against the clock: Python adds them up as a `timedelta`.
		const [h, m, s, f] = zoneParts;
		const micros = (((h * 60 + m) * 60 + s) * 1_000_000 + f) * (text[zone] === "-" ? -1 : 1);
		// Python's `timezone` takes an offset strictly within a day.
		if (Math.abs(micros) >= 86_400_000_000) return null;
		offset = micros === 0 ? "+00:00" : offsetText(micros);
	}
	const fraction = micro ? `.${pad(micro, 6)}` : "";
	return {
		clock: `${pad(hour)}:${pad(minute)}:${pad(second)}${fraction}${offset}`,
		nextDay,
	};
}

/**
 * A label as a detector point's date, PostHog's `_point_date`: ten
 * characters read as `date.fromisoformat` reads them, longer ones with a
 * `T` or a space at the eleventh as `datetime.fromisoformat` does, each
 * written back as its `isoformat()` — a naive date-time without an offset,
 * an aware one with it, `Z` as `+00:00`, microseconds where there are any.
 * Null for anything else, or anything Python would refuse.
 */
export function pythonIsoDate(label: string | null): string | null {
	if (label === null) return null;
	if (label.length === 10) {
		const date = isoDatePart(label);
		return date ? `${pad(date[0], 4)}-${pad(date[1])}-${pad(date[2])}` : null;
	}
	if (label.length <= 10 || (label[10] !== "T" && label[10] !== " ")) return null;
	const date = isoDatePart(label.slice(0, 10));
	if (!date) return null;
	const rest = label.slice(11);
	const time = rest === "" ? { clock: "00:00:00", nextDay: false } : timeIsoformat(rest);
	if (!time) return null;
	let [year, month, day] = date;
	if (time.nextDay) {
		const next = new Date(Date.UTC(year, month - 1, day + 1));
		[year, month, day] = [next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate()];
	}
	return `${pad(year, 4)}-${pad(month)}-${pad(day)}T${time.clock}`;
}
