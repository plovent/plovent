/**
 * Metrics (API.md §5.24), as PostHog's metrics API answers them
 * (`products/metrics/backend/` at `6e7cc9f`, its open alpha): the `metrics`
 * question, a metric's series over time (`MetricQueryRunner` and the
 * facade's `run_metric_query`); `metric_samples`, its points as they are
 * (`MetricEventSamplesQueryRunner`); and `GET /v0/metrics/names`, `/values`,
 * `/attributes`, `/attribute_values`, `/overview` and `/has_metrics`, what
 * there is. The SQL is `metrics.ts` in `@plovent/query`.
 *
 * Windows are exact, to the microsecond, as the logs' are; a series' buckets
 * are cut in the question's time zone, the first from the bucket its start
 * falls in.
 */

import {
	countOf,
	hasMetricsQuery,
	type InstantAggregation,
	MAX_HISTOGRAM_BUCKETS,
	METRIC_INTERVALS,
	METRIC_ROW_LIMIT,
	metricAttributeKeysQuery,
	metricAttributeValuesQuery,
	metricCounterQuery,
	type MetricFilter,
	metricHistogramQuery,
	metricHistogramWidthQuery,
	metricInstantQuery,
	type MetricInterval,
	type MetricLabel,
	metricNameDetailsQuery,
	metricNamesCountQuery,
	metricNamesQuery,
	type MetricPoints,
	metricSamplesQuery,
	metricSeriesKeysQuery,
	metricsFreshnessQuery,
	metricsOverviewQuery,
	metricSparklinesQuery,
	type MetricsWindow,
	patternOf,
	FilterProblem,
	readMicros,
	type QueryPlan,
	type BuildOptions,
	Zone,
} from "@plovent/query";
import { invalid } from "./errors.ts";
import { logsInstant } from "./logs.ts";
import {
	type Answering,
	answerAll,
	metaOf,
	type Outcome,
	outcomeMeta,
	run,
	settingOf,
} from "./question.ts";
import type { MetricFilterQuestion, MetricSamplesQuestion, MetricsQuestion } from "./schema.ts";

const MICROS = 1000;
const MINUTE_MICROS = 60_000_000;
const HOUR_MICROS = 60 * MINUTE_MICROS;
const DAY_MICROS = 24 * HOUR_MICROS;

/** PostHog's `MAX_QUERY_SPAN`: 31 days. */
const MAX_SPAN_MICROS = 31 * DAY_MICROS;

/** PostHog's `_TARGET_BUCKET_COUNT`. */
const TARGET_BUCKETS = 60;

/** PostHog's `_MIN_COUNTER_LOOKBACK`: Prometheus's five minutes. */
const MIN_LOOKBACK_MICROS = 5 * MINUTE_MICROS;

/** PostHog's `MAX_SERIES_PER_CLAUSE`. */
export const MAX_SERIES_PER_CLAUSE = 100;

/** PostHog's `MAX_CLAUSES_PER_QUERY`. */
const MAX_CLAUSES = 10;

const INTERVALS = Object.keys(METRIC_INTERVALS) as MetricInterval[];

/** A metrics window: the day before its end unless said; its end now unless said. */
export function metricsWindowOf(
	given: { from?: string | number | undefined; to?: string | number | undefined } | undefined,
	now: number,
	attrs = { from: "window.from", to: "window.to" },
): MetricsWindow {
	const to = given?.to === undefined ? now * MICROS : logsInstant(given.to, "to", now, attrs.to);
	const from =
		given?.from === undefined ? to - DAY_MICROS : logsInstant(given.from, "from", now, attrs.from);
	return { from, to };
}

/** PostHog's `_pick_interval`: the finest giving at most 60 buckets. */
export function pickInterval(window: MetricsWindow): MetricInterval {
	const span = window.to - window.from;
	for (const name of INTERVALS) {
		if (span / (METRIC_INTERVALS[name] * 1_000_000) <= TARGET_BUCKETS) return name;
	}
	return "week";
}

/**
 * PostHog's `_align_to_interval`: an instant floored to the bucket grid in
 * the zone, a week to its Monday, a day to its start, anything shorter in
 * whole steps from the day's start.
 */
export function alignToInterval(micros: number, interval: MetricInterval, zone: Zone): number {
	const ms = Math.floor(micros / MICROS);
	if (interval === "week") return zone.startOf(ms, "week", "monday") * MICROS;
	const day = zone.startOf(ms, "day", "monday") * MICROS;
	if (interval === "day") return day;
	const step = METRIC_INTERVALS[interval] * 1_000_000;
	return day + Math.floor((micros - day) / step) * step;
}

/** PostHog's `counter_lookback`: a bucket, and at least five minutes. */
export function counterLookback(interval: MetricInterval): number {
	return Math.max(METRIC_INTERVALS[interval] * 1_000_000, MIN_LOOKBACK_MICROS);
}

// ---------------------------------------------------------------------------
// The formula (`formula.py`).

type FormulaNode =
	| { kind: "number"; value: number }
	| { kind: "ident"; name: string }
	| { kind: "neg"; operand: FormulaNode }
	| { kind: "binop"; op: "+" | "-" | "*" | "/"; left: FormulaNode; right: FormulaNode };

const TOKEN = /\s*(?:(?<ident>[A-Za-z_][A-Za-z0-9_]*)|(?<number>\d+(?:\.\d+)?)|(?<op>[()+\-*/]))/y;

/** PostHog's `_MAX_NESTING_DEPTH`. */
const MAX_NESTING = 32;

/** Python's `repr` of a short text, as PostHog's messages quote one. */
function pyRepr(text: string): string {
	return text.includes("'") && !text.includes('"')
		? `"${text}"`
		: `'${text.replaceAll("'", "\\'")}'`;
}

/** PostHog's `parse_formula`: a recursive descent over `+ - * /`, unary minus and parentheses. */
export function parseFormula(formula: string, known: ReadonlySet<string>): FormulaNode {
	const tokens: Array<[string, string]> = [];
	let position = 0;
	while (position < formula.length) {
		TOKEN.lastIndex = position;
		const match = TOKEN.exec(formula);
		if (!match?.groups) {
			const remainder = formula.slice(position).trim();
			if (remainder === "") break;
			throw new Error(`Unexpected character in formula: ${pyRepr(remainder[0] as string)}`);
		}
		const { ident, number, op } = match.groups;
		if (ident) tokens.push(["ident", ident]);
		else if (number) tokens.push(["number", number]);
		else tokens.push(["op", op as string]);
		position = TOKEN.lastIndex;
	}
	if (tokens.length === 0) throw new Error("Formula is empty");
	let at = 0;
	let depth = 0;
	const peek = () => tokens[at];
	const take = () => {
		const token = tokens[at];
		if (!token) throw new Error("Unexpected end of formula");
		at++;
		return token;
	};
	const expr = (): FormulaNode => {
		let node = term();
		for (let token = peek(); token?.[0] === "op" && "+-".includes(token[1]); token = peek()) {
			take();
			node = { kind: "binop", op: token[1] as "+" | "-", left: node, right: term() };
		}
		return node;
	};
	const term = (): FormulaNode => {
		let node = factor();
		for (let token = peek(); token?.[0] === "op" && "*/".includes(token[1]); token = peek()) {
			take();
			node = { kind: "binop", op: token[1] as "*" | "/", left: node, right: factor() };
		}
		return node;
	};
	const factor = (): FormulaNode => {
		if (depth >= MAX_NESTING) {
			throw new Error(`Formula nesting is too deep (maximum ${MAX_NESTING} levels)`);
		}
		depth++;
		try {
			const [kind, text] = take();
			if (kind === "op" && text === "-") return { kind: "neg", operand: factor() };
			if (kind === "op" && text === "(") {
				const node = expr();
				const [closingKind, closing] = take();
				if (closingKind !== "op" || closing !== ")")
					throw new Error("Unbalanced parentheses in formula");
				return node;
			}
			if (kind === "number") return { kind: "number", value: Number(text) };
			if (kind === "ident") {
				if (!known.has(text)) {
					const names = [...known].sort().map(pyRepr).join(", ");
					throw new Error(
						`Unknown clause ${pyRepr(text)} in formula; available clauses: [${names}]`,
					);
				}
				return { kind: "ident", name: text };
			}
			throw new Error(`Unexpected token in formula: ${pyRepr(text)}`);
		} finally {
			depth--;
		}
	};
	const node = expr();
	if (at < tokens.length) {
		throw new Error(`Unexpected token in formula: ${pyRepr((tokens[at] as [string, string])[1])}`);
	}
	return node;
}

/** PostHog's `evaluate`: a division by zero is 0, for charts and thresholds want a number. */
export function evaluateFormula(
	node: FormulaNode,
	values: Readonly<Record<string, number>>,
): number {
	switch (node.kind) {
		case "number":
			return node.value;
		case "ident":
			return values[node.name] as number;
		case "neg":
			return -evaluateFormula(node.operand, values);
		case "binop": {
			const left = evaluateFormula(node.left, values);
			const right = evaluateFormula(node.right, values);
			if (node.op === "+") return left + right;
			if (node.op === "-") return left - right;
			if (node.op === "*") return left * right;
			return right === 0 ? 0 : left / right;
		}
	}
}

// ---------------------------------------------------------------------------
// The question.

/** PostHog's `_histogram_quantile`: linear inside the bucket holding the rank, the overflow at the last bound. */
export function histogramQuantile(
	quantile: number,
	bounds: readonly number[],
	counts: readonly number[],
): number {
	const total = counts.reduce((sum, count) => sum + count, 0);
	if (total <= 0 || bounds.length === 0) return 0;
	const rank = quantile * total;
	let cumulative = 0;
	for (const [index, count] of counts.entries()) {
		cumulative += count;
		if (cumulative >= rank) {
			if (index >= bounds.length) return bounds[bounds.length - 1] as number;
			const upper = bounds[index] as number;
			const lower = index > 0 ? (bounds[index - 1] as number) : Math.min(0, bounds[0] as number);
			if (count === 0) return upper;
			return lower + ((upper - lower) * (rank - (cumulative - count))) / count;
		}
	}
	return bounds[bounds.length - 1] as number;
}

/** A clause as PostHog's runner takes it. */
interface Clause {
	name: string;
	metricName: string;
	aggregation: InstantAggregation | "rate" | "increase" | "histogram_quantile";
	quantile: number | null;
	metricType: string | undefined;
	filters: MetricFilter[];
	groupBy: MetricLabel[];
}

/** A bucket of a clause, as PostHog's `run` returns it. */
interface Row {
	time: number;
	labels: Record<string, string>;
	value: number | null;
	units: string[];
}

function readFilters(filters: MetricFilterQuestion[] | undefined, attr: string): MetricFilter[] {
	return (filters ?? []).map((filter, i) => {
		const op = filter.op ?? "eq";
		if (op === "regex" || op === "not_regex") {
			try {
				patternOf(filter.value, `${attr}[${i}].value`);
			} catch (error) {
				if (error instanceof FilterProblem) {
					throw invalid(
						"invalid_value",
						`Invalid regular expression for filter ${pyRepr(filter.key)}: ${error.message}`,
						`${attr}[${i}].value`,
					);
				}
				throw error;
			}
		}
		return { key: filter.key, op, value: filter.value, scope: filter.scope ?? "auto" };
	});
}

type ClauseInput = {
	metric_name: string;
	metric_type?: string | undefined;
	aggregation?: string | undefined;
	quantile?: number | undefined;
	filters?: MetricFilterQuestion[] | undefined;
	group_by?: Array<{ key: string; scope?: MetricLabel["scope"] | undefined }> | undefined;
};

/** PostHog's `_build_clause` and `MetricQueryClause`: `p95` is the quantile at 0.95. */
function clauseOf(input: ClauseInput, name: string, attr: string): Clause {
	const aggregation = (input.aggregation ?? "sum") as Clause["aggregation"];
	let quantile: number | null = null;
	if (aggregation === "p95") quantile = 0.95;
	if (aggregation === "histogram_quantile") {
		if (input.quantile === undefined) {
			throw invalid("invalid_value", "histogram_quantile requires a quantile", `${attr}.quantile`);
		}
		if (!(input.quantile > 0 && input.quantile < 1)) {
			throw invalid("invalid_value", "quantile must be in (0, 1)", `${attr}.quantile`);
		}
		quantile = input.quantile;
	}
	return {
		name,
		metricName: input.metric_name,
		aggregation,
		quantile,
		metricType: input.metric_type,
		filters: readFilters(input.filters, `${attr}.filters`),
		groupBy: (input.group_by ?? []).map((group) => ({
			key: group.key,
			scope: group.scope ?? "auto",
		})),
	};
}

/** The question's clauses, as PostHog's serializer and contract take them. */
function clausesOf(question: MetricsQuestion): Clause[] {
	const single = Boolean(question.metric_name);
	const several = Boolean(question.clauses?.length);
	if (single === several) {
		throw invalid(
			"invalid_value",
			"Provide exactly one of `metric_name` or `clauses`",
			"metric_name",
		);
	}
	if (question.formula !== undefined && !several) {
		throw invalid("invalid_value", "`formula` requires `clauses`", "formula");
	}
	if (several && question.metric_type !== undefined) {
		throw invalid(
			"invalid_value",
			"`metric_type` applies to the single-clause shorthand; set it per clause instead",
			"metric_type",
		);
	}
	if (!several) {
		return [clauseOf({ ...question, metric_name: question.metric_name as string }, "a", "")];
	}
	const clauses = (question.clauses ?? []).map((one, i) =>
		clauseOf(one, one.name, `clauses[${i}]`),
	);
	if (clauses.length > MAX_CLAUSES) {
		throw invalid(
			"invalid_value",
			`at most ${MAX_CLAUSES} clauses are allowed per query`,
			"clauses",
		);
	}
	if (new Set(clauses.map((one) => one.name)).size !== clauses.length) {
		throw invalid("invalid_value", "clause names must be unique", "clauses");
	}
	return clauses;
}

const tooMany = () =>
	invalid(
		"invalid_value",
		"query produced too many (time bucket, group) rows; use a coarser interval, a narrower range, or a lower-cardinality group_by",
	);

/** A row's labels, as its group-by keys name them. */
function labelsOf(clause: Clause, row: Record<string, unknown>): Record<string, string> {
	const labels: Record<string, string> = Object.create(null);
	clause.groupBy.forEach((group, i) => {
		labels[group.key] =
			row[`g${i}`] === null || row[`g${i}`] === undefined ? "" : String(row[`g${i}`]);
	});
	return labels;
}

const numberOf = (value: unknown): number | null =>
	value === null || value === undefined ? null : Number(value);

/** The units a row's series had: the least and greatest. */
const unitsOf = (row: Record<string, unknown>) => [
	String(row.unit_low ?? ""),
	String(row.unit_high ?? ""),
];

/** A clause's rows, as PostHog's runner makes them of its query's. */
function readClause(clause: Clause, rows: Array<Record<string, unknown>>): Row[] {
	if (rows.length >= METRIC_ROW_LIMIT) throw tooMany();
	if (clause.aggregation !== "histogram_quantile") {
		return rows.map((row) => ({
			time: countOf(row.bucket),
			labels: labelsOf(clause, row),
			value: numberOf(row.value),
			units: unitsOf(row),
		}));
	}
	// One bucket layout for all, empty ones aside, or none can be read.
	const layouts = new Set<string>();
	for (const row of rows) {
		for (const bounds of [row.bounds_low, row.bounds_high]) {
			if (typeof bounds === "string") layouts.add(bounds);
		}
	}
	if (layouts.size > 1) {
		throw invalid(
			"invalid_value",
			"histogram bounds differ across the selected series/time range; narrow the query with filters so all series share one bucket layout",
		);
	}
	const out: Row[] = [];
	for (const row of rows) {
		const counts: number[] = [];
		for (let i = 0; `c${i}` in row; i++) counts.push(numberOf(row[`c${i}`]) as number);
		// The sums run as long as the longest of the bucket's points: a sum of none, past it.
		while (counts.length > 0 && counts[counts.length - 1] === null) counts.pop();
		const filled = counts.map((count) => count ?? 0);
		if (filled.reduce((sum, count) => sum + count, 0) <= 0) continue;
		const bounds =
			typeof row.bounds_low === "string" ? (JSON.parse(row.bounds_low) as number[]) : [];
		const value = histogramQuantile(clause.quantile as number, bounds, filled);
		out.push({
			time: countOf(row.bucket),
			labels: labelsOf(clause, row),
			value: Number.isFinite(value) ? value : null,
			units: unitsOf(row),
		});
	}
	return out;
}

/** A label set's pairs, sorted by key: how PostHog keys one. */
const pairsOf = (labels: Record<string, string>): Array<[string, string]> =>
	Object.keys(labels)
		.sort()
		.map((key) => [key, labels[key] as string]);

const labelKey = (labels: Record<string, string>) => JSON.stringify(pairsOf(labels));

function comparePairs(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

/** Python's order of tuples of pairs of strings: element by element, a shorter one first. */
function compareLabelSets(
	a: ReadonlyArray<[string, string]>,
	b: ReadonlyArray<[string, string]>,
): number {
	for (let i = 0; i < Math.min(a.length, b.length); i++) {
		const [ka, va] = a[i] as [string, string];
		const [kb, vb] = b[i] as [string, string];
		const order = comparePairs(ka, kb) || comparePairs(va, vb);
		if (order !== 0) return order;
	}
	return a.length - b.length;
}

interface Series {
	labels: Record<string, string>;
	points: Array<{ time: number; value: number | null }>;
	metric_name: string | null;
	clause: string | null;
	unit: string | null;
}

/**
 * PostHog's `_assemble_series`: a series per label set on the shared grid,
 * a bucket it has no row for 0, the largest 100 by the sum of their values'
 * sizes kept; its unit, the one its series all had.
 */
function assemble(clause: Clause, rows: Row[], grid: number[], units: boolean): Series[] {
	const byLabels = new Map<
		string,
		{ labels: Record<string, string>; values: Map<number, number | null>; units: Set<string> }
	>();
	for (const row of rows) {
		const key = labelKey(row.labels);
		const found = byLabels.get(key) ?? { labels: row.labels, values: new Map(), units: new Set() };
		found.values.set(row.time, row.value);
		for (const unit of row.units) found.units.add(unit);
		byLabels.set(key, found);
	}
	const magnitude = (values: Map<number, number | null>) =>
		[...values.values()].reduce(
			(sum: number, value) => sum + (value === null ? 0 : Math.abs(value)),
			0,
		);
	const ranked = [...byLabels.entries()].sort(
		([, a], [, b]) =>
			magnitude(b.values) - magnitude(a.values) ||
			compareLabelSets(pairsOf(a.labels), pairsOf(b.labels)),
	);
	return ranked.slice(0, MAX_SERIES_PER_CLAUSE).map(([, one]) => {
		const [only] = one.units;
		return {
			labels: one.labels,
			points: grid.map((time) => ({
				time,
				value: one.values.has(time) ? (one.values.get(time) as number | null) : 0,
			})),
			metric_name: clause.metricName,
			clause: clause.name,
			unit: units && one.units.size === 1 && only !== "" ? (only as string) : null,
		};
	});
}

/**
 * PostHog's `_evaluate_formula`: the clauses' series matched by label set,
 * one of a single unlabelled series given to every set, point by point; a
 * point with a gap, or not finite, is a gap.
 */
function evaluateSeries(
	node: FormulaNode,
	byClause: Map<string, Series[]>,
	grid: number[],
): Series[] {
	const broadcasts = new Map<string, Series>();
	const grouped = new Map<string, Map<string, Series>>();
	for (const [name, list] of byClause) {
		if (list.length === 1 && Object.keys((list[0] as Series).labels).length === 0) {
			broadcasts.set(name, list[0] as Series);
		} else {
			grouped.set(name, new Map(list.map((series) => [labelKey(series.labels), series])));
		}
	}
	let keys: string[];
	if (grouped.size > 0) {
		const sets = [...grouped.values()].map((one) => new Set(one.keys()));
		keys = [...(sets[0] as Set<string>)].filter((key) => sets.every((set) => set.has(key)));
	} else {
		keys = [labelKey({})];
	}
	const parsed = (key: string) => JSON.parse(key) as Array<[string, string]>;
	return keys
		.sort((a, b) => compareLabelSets(parsed(a), parsed(b)))
		.map((key) => {
			const labels = Object.fromEntries(JSON.parse(key) as Array<[string, string]>);
			const points = grid.map((time, index) => {
				const values: Record<string, number> = {};
				for (const name of byClause.keys()) {
					const series = grouped.get(name)?.get(key) ?? broadcasts.get(name);
					const value = series?.points[index]?.value;
					if (value === null || value === undefined) return { time, value: null };
					values[name] = value;
				}
				const result = evaluateFormula(node, values);
				return { time, value: Number.isFinite(result) ? result : null };
			});
			return { labels, points, metric_name: null, clause: "formula", unit: null };
		});
}

/** A clause's plan: its aggregation's query over its points, read from `scanFrom`. */
function planOf(
	clause: Clause,
	window: MetricsWindow,
	interval: MetricInterval,
	zone: string,
	from: number,
	width: number,
	given: BuildOptions,
): QueryPlan {
	const points: MetricPoints = {
		window,
		metricNames: [clause.metricName],
		...(clause.metricType === undefined ? {} : { metricType: clause.metricType }),
		filters: clause.filters,
	};
	const shape = { interval, zone, groupBy: clause.groupBy };
	switch (clause.aggregation) {
		case "rate":
		case "increase":
			return metricCounterQuery(
				points,
				shape,
				{ rate: clause.aggregation === "rate", from },
				given,
			);
		case "histogram_quantile":
			return metricHistogramQuery(points, shape, { from, width }, given);
		default:
			return metricInstantQuery(points, shape, clause.aggregation, given);
	}
}

const LOOKBACK = new Set(["rate", "increase", "histogram_quantile"]);

/** `metrics`: PostHog's `query/`, one or several metrics over time. */
export async function askMetrics(question: MetricsQuestion, answering: Answering) {
	const setting = settingOf(
		{ timezone: question.timezone, max_bytes: question.max_bytes },
		answering,
	);
	const clauses = clausesOf(question);
	const window = metricsWindowOf(question.window, answering.now());
	if (window.to <= window.from)
		throw invalid("invalid_value", "date_to must be after date_from", "window");
	if (window.to - window.from > MAX_SPAN_MICROS) {
		throw invalid("invalid_value", "date range too wide; the maximum span is 31 days", "window");
	}
	if (question.interval !== undefined) {
		const step = METRIC_INTERVALS[question.interval] * 1_000_000;
		if ((window.to - window.from) / step > METRIC_ROW_LIMIT) {
			throw invalid(
				"invalid_value",
				`interval '${question.interval}' produces more than ${METRIC_ROW_LIMIT} buckets over this range; use a coarser interval or a narrower range`,
				"interval",
			);
		}
	}
	// A formula is checked before anything is read, so a bad one is refused even with no data.
	let formula: FormulaNode | null = null;
	if (question.formula !== undefined) {
		try {
			formula = parseFormula(question.formula, new Set(clauses.map((one) => one.name)));
		} catch (error) {
			throw invalid("invalid_value", (error as Error).message, "formula");
		}
	}
	const interval = question.interval ?? pickInterval(window);
	const zone = setting.zone.name;
	// The first bucket whole: from the start of the bucket the window's start is in.
	const from = alignToInterval(window.from, interval, setting.zone);
	const scans = clauses.map((clause) => ({
		window: {
			from: LOOKBACK.has(clause.aggregation) ? from - counterLookback(interval) : from,
			to: window.to,
		},
	}));
	const msOf = (w: MetricsWindow) => ({
		from: new Date(Math.floor(w.from / MICROS)),
		to: new Date(Math.ceil(w.to / MICROS)),
	});
	// A histogram's buckets are summed one by one: first, how many there are.
	const widths = new Map<number, number>();
	const histograms = clauses.flatMap((clause, i) =>
		clause.aggregation === "histogram_quantile" ? [i] : [],
	);
	if (histograms.length > 0 && !question.dry_run) {
		const counted = await answerAll(
			histograms.map((i) => ({
				build: (given: BuildOptions) =>
					metricHistogramWidthQuery(
						{
							window: (scans[i] as { window: MetricsWindow }).window,
							metricNames: [(clauses[i] as Clause).metricName],
							...((clauses[i] as Clause).metricType === undefined
								? {}
								: { metricType: (clauses[i] as Clause).metricType as string }),
							filters: (clauses[i] as Clause).filters,
						},
						given,
					),
				window: msOf((scans[i] as { window: MetricsWindow }).window),
			})),
			{ ...question, raw: true },
			setting,
			answering,
		);
		counted.forEach((outcome, j) => {
			const width = outcome.dry ? 1 : countOf(outcome.answered.result.rows[0]?.width);
			if (width > MAX_HISTOGRAM_BUCKETS) {
				throw invalid(
					"invalid_value",
					`a histogram here has ${width} buckets; at most ${MAX_HISTOGRAM_BUCKETS} are read`,
				);
			}
			widths.set(histograms[j] as number, width);
		});
	}
	const outcomes = await answerAll(
		clauses.map((clause, i) => ({
			build: (given: BuildOptions) =>
				planOf(
					clause,
					(scans[i] as { window: MetricsWindow }).window,
					interval,
					zone,
					from,
					Math.max(1, widths.get(i) ?? 1),
					given,
				),
			window: msOf((scans[i] as { window: MetricsWindow }).window),
		})),
		{ ...question, raw: true },
		setting,
		answering,
	);
	const [first] = outcomes as [Outcome];
	const meta = {
		...outcomeMeta(first, setting.zone),
		window: {
			from: setting.zone.iso(Math.floor(window.from / MICROS)),
			to: setting.zone.iso(Math.ceil(window.to / MICROS)),
		},
		interval,
	};
	if (outcomes.some((outcome) => outcome.dry)) return { kind: "metrics", results: null, meta };
	const rowsOf = clauses.map((clause, i) => {
		const outcome = outcomes[i] as Outcome;
		// A histogram with no buckets in the window has nothing to read.
		if (clause.aggregation === "histogram_quantile" && (widths.get(i) ?? 0) === 0) return [];
		return readClause(clause, outcome.dry ? [] : outcome.answered.result.rows);
	});
	const grid = [...new Set(rowsOf.flat().map((row) => row.time))].sort((a, b) => a - b);
	const iso = (seconds: number) => setting.zone.iso(seconds * 1000);
	const shown = (series: Series) => ({
		...series,
		points: series.points.map((point) => ({ time: iso(point.time), value: point.value })),
	});
	if (grid.length === 0) {
		const [one] = clauses as [Clause];
		return {
			kind: "metrics",
			results: [
				{
					labels: {},
					points: [],
					metric_name: formula ? null : one.metricName,
					clause: formula ? "formula" : one.name,
					unit: null,
				},
			],
			meta,
		};
	}
	const byClause = new Map(
		clauses.map((clause, i) => [clause.name, assemble(clause, rowsOf[i] as Row[], grid, !formula)]),
	);
	const results = formula
		? evaluateSeries(formula, byClause, grid)
		: clauses.flatMap((clause) => byClause.get(clause.name) ?? []);
	return { kind: "metrics", results: results.map(shown), meta };
}

// ---------------------------------------------------------------------------
// Points as they are.

/**
 * PostHog's `_normalise_to_base64`, the other way: a hex id as kept,
 * upper-case; one that is not hex, as base64, which PostHog keeps, read as
 * its bytes; else as given, which matches nothing.
 */
function idOf(value: string): string {
	if (/^[0-9a-fA-F]+$/.test(value) && value.length % 2 === 0) return value.toUpperCase();
	try {
		const bytes = Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
		if (bytes.length > 0) {
			return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0"))
				.join("")
				.toUpperCase();
		}
	} catch {
		// Neither.
	}
	return value;
}

/** An instant to the microsecond, in a zone, with its offset: Python's `isoformat`. */
export function microsIn(zone: Zone, micros: number): string {
	const ms = Math.floor(micros / MICROS);
	const text = zone.iso(Math.floor(ms / 1000) * 1000);
	const fraction = micros - Math.floor(ms / 1000) * 1_000_000;
	if (fraction === 0) return text;
	const at = text.length - (text.endsWith("Z") ? 1 : 6);
	return `${text.slice(0, at)}.${String(fraction).padStart(6, "0")}${text.slice(at)}`;
}

function mapOf(value: unknown): Record<string, string> {
	if (typeof value !== "string") return {};
	try {
		const parsed: unknown = JSON.parse(value);
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
			? (parsed as Record<string, string>)
			: {};
	} catch {
		return {};
	}
}

/** `metric_samples`: PostHog's `samples/`, a metric's points, or a trace's, the newest first. */
export async function askMetricSamples(question: MetricSamplesQuestion, answering: Answering) {
	const setting = settingOf(
		{ timezone: question.timezone, max_bytes: question.max_bytes },
		answering,
	);
	const metricName = question.metric_name ?? "";
	if (!metricName && !question.trace_id) {
		throw invalid("invalid_value", "metric_name or trace_id is required", "metric_name");
	}
	if (question.span_id && !question.trace_id) {
		throw invalid("invalid_value", "span_id requires trace_id", "span_id");
	}
	if (!metricName && ((question.filters?.length ?? 0) > 0 || question.metric_type !== undefined)) {
		throw invalid("invalid_value", "filters and metric_type require metric_name", "filters");
	}
	const window = metricsWindowOf(question.window, answering.now());
	if (window.to <= window.from)
		throw invalid("invalid_value", "date_to must be after date_from", "window");
	const traceId = (question.trace_id ?? "").trim();
	const spanId = (question.span_id ?? "").trim();
	const points: MetricPoints = {
		window,
		...(metricName ? { metricNames: [metricName] } : {}),
		...(question.metric_type === undefined ? {} : { metricType: question.metric_type }),
		filters: readFilters(question.filters, "filters"),
		...(traceId ? { traceId: idOf(traceId) } : {}),
		...(spanId ? { spanId: idOf(spanId) } : {}),
	};
	const [outcome] = await answerAll(
		[
			{
				build: (given) => metricSamplesQuery(points, question.limit ?? 100, given),
				window: {
					from: new Date(Math.floor(window.from / MICROS)),
					to: new Date(Math.ceil(window.to / MICROS)),
				},
			},
		],
		{ ...question, raw: true },
		setting,
		answering,
	);
	if (!outcome) throw new Error("a samples plan answered nothing");
	const meta = outcomeMeta(outcome, setting.zone);
	if (outcome.dry) return { kind: "metric_samples", results: null, meta };
	return {
		kind: "metric_samples",
		results: outcome.answered.result.rows.map((row) => {
			const count = countOf(row.count);
			return {
				timestamp: microsIn(setting.zone, readMicros(row.timestamp) ?? 0),
				metric_name: String(row.metric_name),
				metric_type: String(row.metric_type ?? ""),
				value: numberOf(row.value),
				// Kept as a signed 64-bit integer; PostHog's column is unsigned.
				count: count < 0 ? count + 2 ** 64 : count,
				unit: String(row.unit ?? ""),
				aggregation_temporality: String(row.aggregation_temporality ?? ""),
				is_monotonic:
					row.is_monotonic === true || row.is_monotonic === 1 || row.is_monotonic === "true",
				service_name: String(row.service_name ?? ""),
				trace_id: String(row.trace_id ?? ""),
				span_id: String(row.span_id ?? ""),
				attributes: mapOf(row.attributes),
				resource_attributes: mapOf(row.resource_attributes),
			};
		}),
		meta,
	};
}

// ---------------------------------------------------------------------------
// What there is.

function param(url: URL, name: string, max = 1000): string | undefined {
	const values = url.searchParams.getAll(name);
	if (values.length > 1) throw invalid("invalid_value", `\`${name}\` may be given once`, name);
	const value = values[0];
	if (value !== undefined && value.length > max) {
		throw invalid("invalid_value", `\`${name}\` is longer than ${max} characters`, name);
	}
	return value;
}

function limitParam(url: URL, fallback = 100): number {
	const value = param(url, "limit", 20);
	if (value === undefined) return fallback;
	const n = Number(value);
	if (!/^\d+$/.test(value.trim()) || !Number.isInteger(n) || n < 1 || n > 1000) {
		throw invalid("invalid_value", "`limit` must be a whole number, 1 to 1000", "limit");
	}
	return n;
}

/** PostHog's `MAX_PICKER_SERVICES`. */
const MAX_SERVICES = 50;

/** PostHog's `MAX_SPARKLINE_BATCH_SIZE`. */
const MAX_NAMES = 20;

/**
 * `service`: absent, every service; present, a comma-separated list, empty
 * meaning the senders with no `service.name`.
 */
function servicesOf(value: string | undefined): string[] {
	if (value === undefined) return [];
	const services = value.split(",").map((service) => service.trim());
	if (new Set(services).size > MAX_SERVICES) {
		throw invalid("invalid_value", `at most ${MAX_SERVICES} services may be selected`, "service");
	}
	return [...new Set(services)].sort();
}

const msWindow = (window: MetricsWindow) => ({
	from: new Date(Math.floor(window.from / MICROS)),
	to: new Date(Math.ceil(window.to / MICROS)),
});

/** The start of the hour a day before now: PostHog's names window, as its `metric_names` buckets. */
const lookbackStart = (now: number) =>
	Math.floor((now - 86_400_000) / 3_600_000) * 3_600_000 * MICROS;

/** PostHog's names order: the search exactly, its prefix, its suffix, then the most services, then by name. */
function orderNames(rows: Array<{ name: string; services: number }>, search: string) {
	const lowered = search.toLowerCase();
	const rank = (name: string) => {
		const lower = name.toLowerCase();
		return search
			? [
					lower === lowered ? 1 : 0,
					lower.startsWith(lowered) ? 1 : 0,
					lower.endsWith(lowered) ? 1 : 0,
				]
			: [0, 0, 0];
	};
	return [...rows].sort((a, b) => {
		const [ea, pa, sa] = rank(a.name) as [number, number, number];
		const [eb, pb, sb] = rank(b.name) as [number, number, number];
		return eb - ea || pb - pa || sb - sa || b.services - a.services || comparePairs(a.name, b.name);
	});
}

/** PostHog's `SPARKLINE_WINDOW` and `SPARKLINE_MAX_POINTS`: six hours, 24 points. */
const SPARKLINE_MICROS = 6 * HOUR_MICROS;
const SPARKLINE_POINTS = 24;

/**
 * PostHog's `MetricNamesQueryRunner`: the names with a point in the hours
 * since a day ago, ranked; each with its type, unit and last point, and,
 * for the catalog, a sparkline of its last six hours.
 */
async function metricNameRows(
	answering: Answering,
	ask: { search: string; limit: number; services: string[]; names: string[]; sparklines: boolean },
) {
	const now = answering.now();
	const since = lookbackStart(now);
	const named = await run(
		(given) =>
			metricNamesQuery(
				{
					since,
					now: now * MICROS,
					...(ask.search ? { search: ask.search } : {}),
					...(ask.names.length ? { names: ask.names } : {}),
					...(ask.services.length ? { services: ask.services } : {}),
				},
				given,
			),
		msWindow({ from: since, to: now * MICROS }),
		{ raw: true },
		answering,
	);
	const names = orderNames(
		named.result.rows.map((row) => ({ name: String(row.name), services: countOf(row.services) })),
		ask.search,
	)
		.slice(0, ask.limit)
		.map((row) => row.name);
	if (names.length === 0) return { rows: [], meta: metaOf(named) };
	const details = await run(
		(given) =>
			metricNameDetailsQuery(
				{
					since,
					now: now * MICROS,
					names,
					...(ask.services.length ? { services: ask.services } : {}),
				},
				given,
			),
		msWindow({ from: since, to: now * MICROS }),
		{ raw: true },
		answering,
	);
	const byName = new Map(details.result.rows.map((row) => [String(row.name), row]));
	const sparklines = new Map<string, number[]>();
	if (ask.sparklines) {
		const window = { from: now * MICROS - SPARKLINE_MICROS, to: now * MICROS };
		const drawn = await run(
			(given) =>
				metricSparklinesQuery(
					{
						window,
						bucketSeconds: Math.max(1, Math.floor(SPARKLINE_MICROS / 1_000_000 / SPARKLINE_POINTS)),
						names,
						...(ask.services.length ? { services: ask.services } : {}),
					},
					given,
				),
			msWindow(window),
			{ raw: true },
			answering,
		);
		for (const row of drawn.result.rows) {
			const found = sparklines.get(String(row.name)) ?? [];
			found.push(Number(row.value));
			sparklines.set(String(row.name), found);
		}
	}
	const zone = Zone.of(answering.zone);
	return {
		rows: names.map((name) => {
			const row = byName.get(name);
			const seen = row ? readMicros(row.last_seen) : null;
			return {
				name,
				metric_type: row ? String(row.metric_type) : "",
				unit: row ? String(row.unit) : "",
				last_seen: seen === null ? null : microsIn(zone, seen),
				sparkline: sparklines.get(name) ?? [],
			};
		}),
		meta: metaOf(named),
	};
}

/** `GET /v0/metrics/names`: PostHog's `names/`, the picker's names and types. */
export async function metricNames(url: URL, answering: Answering) {
	const search = (param(url, "value", 255) ?? "").trim();
	const limit = limitParam(url);
	const services = servicesOf(param(url, "service", 1024));
	const { rows, meta } = await metricNameRows(answering, {
		search,
		limit,
		services,
		names: [],
		sparklines: false,
	});
	return { results: rows.map((row) => ({ name: row.name, metric_type: row.metric_type })), meta };
}

/** `GET /v0/metrics/values`: PostHog's `values/`, the catalog's names with their units, last points and sparklines. */
export async function metricValues(url: URL, answering: Answering) {
	const search = (param(url, "value", 255) ?? "").trim();
	const limit = limitParam(url);
	const services = servicesOf(param(url, "service", 1024));
	const { rows, meta } = await metricNameRows(answering, {
		search,
		limit,
		services,
		names: [],
		sparklines: true,
	});
	return { results: rows, meta };
}

/** `POST /v0/metrics/values`: the catalog's rows for up to 20 names, exactly. */
export async function metricValuesBatch(
	body: { names: string[]; service?: string | undefined },
	answering: Answering,
) {
	const names = [...new Set(body.names)].sort();
	if (names.length > MAX_NAMES) {
		throw invalid("invalid_value", `at most ${MAX_NAMES} metric names may be selected`, "names");
	}
	const services = servicesOf(body.service);
	const { rows, meta } = await metricNameRows(answering, {
		search: "",
		limit: names.length,
		services,
		names,
		sparklines: true,
	});
	return { results: rows, meta };
}

/** PostHog's `_resolve_window`: the last day to now unless said; `to` after `from`. */
function suggestionWindow(url: URL, now: number): MetricsWindow {
	const window = metricsWindowOf({ from: param(url, "from", 64), to: param(url, "to", 64) }, now, {
		from: "from",
		to: "to",
	});
	if (window.to <= window.from)
		throw invalid("invalid_value", "date_to must be after date_from", "to");
	return window;
}

/**
 * `GET /v0/metrics/attributes`: PostHog's `attributes/`, the keys there are,
 * the most values first; one metric's, from its series since `from`, the
 * point's and the resource's merged, or every metric's, from the rollup an
 * hour before it on; `service_name` among them.
 */
export async function metricAttributes(url: URL, answering: Answering) {
	const now = answering.now();
	const metricName = (param(url, "metric_name", 255) ?? "").trim();
	const search = (param(url, "search", 255) ?? "").trim();
	const window = suggestionWindow(url, now);
	const limit = limitParam(url);
	const answered = await run(
		(given) =>
			metricName
				? metricSeriesKeysQuery(
						{ since: window.from, now: now * MICROS, metricName, search },
						given,
					)
				: metricAttributeKeysQuery(
						{ since: window.from - HOUR_MICROS, now: now * MICROS, search },
						given,
					),
		msWindow({ from: window.from - HOUR_MICROS, to: now * MICROS }),
		{ raw: true },
		answering,
	);
	const results = answered.result.rows
		.map((row) => ({ name: String(row.name), value_count: countOf(row.value_count) }))
		.sort((a, b) => b.value_count - a.value_count || comparePairs(a.name, b.name))
		.slice(0, limit);
	const lowered = search.toLowerCase();
	if (
		results.length === 0 &&
		("service_name".includes(lowered) || "service.name".includes(lowered))
	) {
		results.push({ name: "service_name", value_count: 0 });
	}
	return { results, count: results.length, meta: metaOf(answered) };
}

/**
 * `GET /v0/metrics/attribute_values`: PostHog's `attribute_values/`, a
 * key's values in the rollup's hours, the search exactly first, then the
 * most points.
 */
export async function metricAttributeValues(url: URL, answering: Answering) {
	const now = answering.now();
	const key = param(url, "key", 255);
	if (!key) throw invalid("missing_field", "key is required", "key");
	const search = (param(url, "value", 1024) ?? "").trim();
	const window = suggestionWindow(url, now);
	const limit = limitParam(url);
	const from = window.from - HOUR_MICROS;
	const answered = await run(
		(given) => metricAttributeValuesQuery({ from, to: window.to, key, search }, given),
		msWindow({ from, to: window.to }),
		{ raw: true },
		answering,
	);
	const lowered = search.toLowerCase();
	const results = answered.result.rows
		.map((row) => ({ name: String(row.name), total: countOf(row.total) }))
		.sort(
			(a, b) =>
				Number(b.name.toLowerCase() === lowered) - Number(a.name.toLowerCase() === lowered) ||
				b.total - a.total ||
				comparePairs(a.name, b.name),
		)
		.slice(0, limit)
		.map((row) => ({ id: row.name, name: row.name, count: row.total }));
	return { results, meta: metaOf(answered) };
}

/** PostHog's overview `MAX_SERVICES`. */
const MAX_OVERVIEW_SERVICES = 500;

/** PostHog's overview `DEFAULT_LOOKBACK`: a day. */
const OVERVIEW_LOOKBACK = 86_400;

/**
 * `GET /v0/metrics/overview`: PostHog's `overview/`, what arrived in the
 * last day by service, the most series first, and when the latest point
 * ever was.
 */
export async function metricsOverview(answering: Answering) {
	const now = answering.now();
	const since = (now - OVERVIEW_LOOKBACK * 1000) * MICROS;
	const zone = Zone.of(answering.zone);
	const services = await run(
		(given) => metricsOverviewQuery({ since, now: now * MICROS }, given),
		msWindow({ from: since, to: now * MICROS }),
		{ raw: true },
		answering,
	);
	const hour = Math.floor((now - OVERVIEW_LOOKBACK * 1000) / 3_600_000) * 3_600_000 * MICROS;
	const named = await run(
		(given) => metricNamesCountQuery({ since: hour, now: now * MICROS }, given),
		msWindow({ from: hour, to: now * MICROS }),
		{ raw: true },
		answering,
	);
	const rows = services.result.rows
		.map((row) => ({
			service_name: String(row.service_name ?? ""),
			metric_names: countOf(row.metric_names),
			series: countOf(row.series),
			last_seen: readMicros(row.last_seen) ?? 0,
		}))
		.sort((a, b) => b.series - a.series || comparePairs(a.service_name, b.service_name));
	let lastSeen: number | null = rows.length ? Math.max(...rows.map((row) => row.last_seen)) : null;
	if (lastSeen === null) {
		const fresh = await run(
			(given) => metricsFreshnessQuery(given),
			{ from: new Date(0), to: new Date(now) },
			{ raw: true, refresh: true },
			answering,
		);
		lastSeen = readMicros(fresh.result.rows[0]?.last_seen);
	}
	return {
		last_seen: lastSeen === null ? null : microsIn(zone, lastSeen),
		metric_names: countOf(named.result.rows[0]?.metric_names),
		series: rows.reduce((sum, row) => sum + row.series, 0),
		lookback_seconds: OVERVIEW_LOOKBACK,
		services: rows.slice(0, MAX_OVERVIEW_SERVICES).map((row) => ({
			...row,
			last_seen: microsIn(zone, row.last_seen),
		})),
		meta: metaOf(services),
	};
}

/** `GET /v0/metrics/has_metrics`: whether the project has a point at all. */
export async function hasMetrics(answering: Answering) {
	const now = answering.now();
	const answered = await run(
		(given) => hasMetricsQuery(given),
		{ from: new Date(0), to: new Date(now) },
		{ raw: true, refresh: true },
		answering,
	);
	return { has_metrics: answered.result.rows.length > 0 };
}
