/**
 * Traces (API.md §5.38), as PostHog's tracing API answers them
 * (`products/tracing/backend/presentation/views.py` and its runners at
 * `0567622`): `traces`, a page of traces with their first spans, and
 * `spans`, the matching spans themselves (its `query/`, and with
 * `flatSpans`); `trace`, one trace's spans with their self time, as a tree
 * and a timeline (`trace/`); `spans_count`, `spans_sparkline` and
 * `spans_duration_histogram`, how many, when and how long (`count/`,
 * `sparkline/`, `duration-histogram/`); and `GET /v0/traces/attributes`,
 * `/v0/traces/values`, `/v0/traces/services` and `/v0/traces/has_spans`,
 * what the spans hold. The SQL is `traces.ts` in `@plovent/query`.
 *
 * Windows are logs' (`logsWindowOf`), exact to the microsecond, but for a
 * bare `m`, which is minutes, as PostHog's tracing reads `-30m`
 * (`presentation/date_window.py`).
 */

import {
	CAPTURE_MS,
	compareText,
	countOf,
	type Estimate,
	type FilterNode,
	FilterProblem,
	hasSpansQuery,
	lateBuilt,
	logAttributeKeysQuery,
	logAttributeValueMatchesQuery,
	logAttributeValuesQuery,
	logsInterval,
	type LogsWindow,
	MAX_WHOLE_ROWS,
	microsAnswer,
	preOrder,
	type PropertyFilter,
	readMicros,
	readPropertyFilter,
	selfTimes,
	spanNamesQuery,
	spanServicesQuery,
	type SpansScope,
	type SpanTiming,
	spansCountQuery,
	spansDurationHistogramQuery,
	spansQuery,
	spansSparklineQuery,
	spanTimeline,
	spanTree,
	sparklineBuckets,
	type TimeWindow,
	traceAiEventsQuery,
	tracesPageQuery,
	tracesSpansQuery,
	traceSpansQuery,
	type TreeOf,
} from "@plovent/query";
import { NO_SPAN_ID } from "@plovent/schema";
import { ANSWER_BUDGET_BYTES, eachRow, MAX_TREE_DEPTH, runCached } from "./aitraces.ts";
import { invalid } from "./errors.ts";
import { decodeCursor, dryRun, encodeCursor, fingerprint, type Page, streamed } from "./lists.ts";
import { idValue, logsWindowOf, numberParam, param } from "./logs.ts";
import {
	type Answering,
	answerAll,
	buildOf,
	metaOf,
	outcomeMeta,
	priced,
	run,
	settingOf,
} from "./question.ts";
import type {
	SpanFilterQuestion,
	SpansCountQuestion,
	SpansDurationHistogramQuestion,
	SpansQuestion,
	SpansSparklineQuestion,
	TraceQuestion,
	TracesQuestion,
} from "./schema.ts";

const MICROS = 1000;

// ---------------------------------------------------------------------------
// Windows and ids.

/**
 * PostHog's tracing shorthand (`normalize_tracing_window`): a number and one
 * of `s`, `m`, `h`, `d` or `w`, any case, its minus optional, `m` minutes;
 * written as logs' grammar reads it, where `M` is minutes. Anything else is
 * as logs read it.
 */
const SHORTHAND = /^-?(\d{1,9})([smhdw])$/i;

export function tracingInstant(value: string | number): string | number {
	if (typeof value !== "string") return value;
	const match = SHORTHAND.exec(value.trim());
	if (!match) return value;
	const unit = (match[2] as string).toLowerCase();
	return `-${match[1]}${unit === "m" ? "M" : unit}`;
}

/** A traces window, as logs read one: the last hour unless said. */
export function tracesWindowOf(
	given: { from?: string | number | undefined; to?: string | number | undefined } | undefined,
	now: number,
	fallback = "-1h",
	attr = "window",
): LogsWindow {
	return logsWindowOf(
		{
			from: given?.from === undefined ? undefined : tracingInstant(given.from),
			to: given?.to === undefined ? undefined : tracingInstant(given.to),
		},
		now,
		String(tracingInstant(fallback)),
		attr,
	);
}

/** The window as a question's plumbing measures one, in milliseconds. */
const msWindow = (window: LogsWindow): TimeWindow => ({
	from: new Date(Math.floor(window.from / MICROS)),
	to: new Date(Math.ceil(window.to / MICROS)),
});

const answeredWindow = (window: LogsWindow) => ({
	from: microsAnswer(window.from),
	to: microsAnswer(window.to),
});

const UUID_FORM = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A trace id as spans keep it, upper-case hex: from its hex, any case; its
 * UUID form, as LLM analytics' gateway writes it; or base64 of its 16 bytes,
 * as PostHog keeps it. Null where it is none of them.
 */
export function traceIdOf(text: string): string | null {
	const trimmed = text.trim();
	if (/^[0-9a-f]{32}$/i.test(trimmed)) return trimmed.toUpperCase();
	if (UUID_FORM.test(trimmed)) return trimmed.replaceAll("-", "").toUpperCase();
	const hex = idValue(trimmed);
	return /^[0-9A-F]{32}$/.test(hex) ? hex : null;
}

function traceIdParam(text: string, attr = "trace_id"): string {
	const id = traceIdOf(text);
	if (!id) {
		throw invalid(
			"invalid_value",
			`\`${attr}\` must be a trace id: 32 hex digits, its UUID form, or base64 of its 16 bytes`,
			attr,
		);
	}
	return id;
}

/** A trace's id in the forms LLM analytics writes `$ai_trace_id` in: lower-case hex, and as a UUID. */
export function aiTraceIds(traceId: string): [string, string] {
	const hex = traceId.toLowerCase();
	return [
		hex,
		`${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
	];
}

// ---------------------------------------------------------------------------
// Filters.

/**
 * The fields a `span` filter may name, and the column each reads: PostHog's
 * (`trace_id`, `span_id`, `duration`, `name`, `kind`, `status_code`, and
 * `is_root_span`, apart), its other columns, and the person and session a
 * span names.
 */
const SPAN_KEYS: Readonly<Record<string, string>> = {
	trace_id: "trace_id",
	span_id: "span_id",
	parent_span_id: "parent_span_id",
	name: "name",
	service_name: "service_name",
	kind: "kind",
	status_code: "status_code",
	status_message: "status_message",
	duration: "duration_nanos",
	duration_nano: "duration_nanos",
	instrumentation_scope: "instrumentation_scope",
	distinct_id: "distinct_id",
	session_id: "session_id",
};

const ID_KEYS = new Set(["trace_id", "span_id", "parent_span_id"]);

/** OpenTelemetry's span kinds by PostHog's labels: `_SPAN_KIND_LABEL_TO_INT`. */
const KIND_LABELS: Readonly<Record<string, readonly number[]>> = {
	Unspecified: [0],
	Internal: [1],
	Server: [2],
	Client: [3],
	Producer: [4],
	Consumer: [5],
};

/** Its status codes by label, `OK` unset and ok both: `_STATUS_CODE_LABEL_TO_INTS`. */
const STATUS_LABELS: Readonly<Record<string, readonly number[]>> = { OK: [0, 1], Error: [2] };

/**
 * A `kind`'s or `status_code`'s values as the digits of their codes: a
 * number, its digits, or PostHog's label (`_normalise_kind_values`,
 * `_normalise_status_code_values`); anything else refused, where PostHog
 * drops it.
 */
function codesOf(
	values: readonly unknown[],
	labels: Readonly<Record<string, readonly number[]>>,
	key: string,
	attr: string,
): string[] {
	const codes: string[] = [];
	for (const value of values) {
		if (typeof value === "number" && Number.isFinite(value)) codes.push(String(Math.trunc(value)));
		else if (typeof value === "string" && /^\d{1,9}$/.test(value.trim())) {
			codes.push(String(Number(value.trim())));
		} else if (typeof value === "string" && Object.hasOwn(labels, value)) {
			codes.push(...(labels[value] as readonly number[]).map(String));
		} else {
			throw invalid(
				"invalid_value",
				`\`${key}\` is a code or one of ${Object.keys(labels)
					.map((label) => `\`${label}\``)
					.join(", ")}`,
				`${attr}.value`,
			);
		}
	}
	return codes;
}

/**
 * Milliseconds as whole nanoseconds, as PostHog's `translate_span_filter`
 * reads a `duration`: its decimal times a million, truncated.
 */
function nanosOf(value: unknown, attr: string): string {
	const text =
		typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : "";
	const decimal = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(text);
	if (decimal && (decimal[2] || decimal[3])) {
		const nanos = BigInt(`${decimal[2] || "0"}${(decimal[3] ?? "").padEnd(6, "0").slice(0, 6)}`);
		return `${decimal[1] === "-" && nanos !== 0n ? "-" : ""}${nanos}`;
	}
	const n = Number(text);
	if (text === "" || !Number.isFinite(n)) {
		throw invalid("invalid_value", "`duration` is milliseconds: a number", `${attr}.value`);
	}
	return String(Math.trunc(n * 1e6));
}

/**
 * PostHog's `is_root_span`, as a filter on the parent: zeros, a root. `exact`
 * with both is every span; `is_not` with both, none.
 */
function rootFilter(
	operator: string,
	values: readonly unknown[],
	attr: string,
): PropertyFilter | null {
	if (operator !== "exact" && operator !== "is_not") {
		throw invalid(
			"invalid_value",
			"`is_root_span` is `true` or `false`, compared by `exact` or `is_not`",
			`${attr}.operator`,
		);
	}
	const flags = new Set(
		values.map((value) => {
			if (value === true || value === 1 || value === "true" || value === "1") return true;
			if (value === false || value === 0 || value === "false" || value === "0") return false;
			throw invalid("invalid_value", "`is_root_span` is `true` or `false`", `${attr}.value`);
		}),
	);
	// A parent is never missing: `is_not_set` holds of no span.
	if (flags.size === 2) {
		return operator === "exact"
			? null
			: { type: "span", key: "parent_span_id", operator: "is_not_set" };
	}
	const roots = flags.has(true) === (operator === "exact");
	return {
		type: "span",
		key: "parent_span_id",
		operator: roots ? "exact" : "is_not",
		value: [NO_SPAN_ID],
	};
}

type SpanFilterInputOf = Extract<SpanFilterQuestion[number], { type: string }>;

const VALUELESS = new Set(["is_set", "is_not_set"]);

/**
 * One filter as PostHog's tracing reads it (`translate_span_filter`,
 * `with_span_attribute_type_suffix`), or null where it holds of every span:
 * one with no value yet, as PostHog's `property_to_expr` has it. A span's
 * kind, status and duration compare as numbers; its ids as hex, upper case,
 * where PostHog's are base64; an attribute as its text, but by the numeric
 * operators, as a number.
 */
function readSpanFilter(
	input: SpanFilterInputOf,
	attr: string,
	now: number,
): PropertyFilter | null {
	const operator = input.operator ?? "exact";
	const values =
		input.value === undefined ? [] : [input.value].flat().filter((value) => value !== null);
	if (!VALUELESS.has(operator) && values.length === 0) return null;
	let key = input.key;
	let value: typeof input.value = input.value;
	let numeric = false;
	if (input.type === "span") {
		if (input.key === "is_root_span") return rootFilter(operator, values, attr);
		const column = Object.hasOwn(SPAN_KEYS, input.key) ? SPAN_KEYS[input.key] : undefined;
		if (column === undefined) {
			throw invalid(
				"invalid_value",
				`a \`span\` filter reads a span's ${Object.keys(SPAN_KEYS)
					.map((one) => `\`${one}\``)
					.join(", ")} or \`is_root_span\``,
				`${attr}.key`,
			);
		}
		key = column;
		const exactly = operator === "exact" || operator === "is_not";
		if (ID_KEYS.has(input.key) && exactly) value = values.map((one) => idValue(String(one)));
		if (input.key === "kind" && exactly) {
			value = codesOf(values, KIND_LABELS, "kind", attr);
			numeric = true;
		}
		if (input.key === "status_code" && exactly) {
			value = codesOf(values, STATUS_LABELS, "status_code", attr);
			numeric = true;
		}
		if (column === "duration_nanos") {
			if (input.key === "duration" && !VALUELESS.has(operator)) {
				value = Array.isArray(input.value)
					? values.map((one) => nanosOf(one, attr))
					: nanosOf(input.value, attr);
			}
			numeric = exactly;
		}
	}
	let read: PropertyFilter;
	try {
		read = readPropertyFilter({ type: input.type, key, operator, value: value ?? null }, attr, {
			now,
			weekStart: "sunday",
		});
	} catch (error) {
		if (error instanceof FilterProblem) throw invalid(error.code, error.message, error.attr);
		throw error;
	}
	if (numeric && (read.operator === "exact" || read.operator === "is_not")) {
		return { ...read, numeric: true };
	}
	return read;
}

/** A list of filters, all to hold, each an `any` of several or one. */
export function spanFiltersOf(
	inputs: SpanFilterQuestion | undefined,
	now: number,
	attr = "filters",
): FilterNode | undefined {
	const all: FilterNode[] = [];
	for (const [i, input] of (inputs ?? []).entries()) {
		if ("any" in input) {
			const any = input.any
				.map((one, j) => readSpanFilter(one, `${attr}[${i}].any[${j}]`, now))
				.filter((one): one is PropertyFilter => one !== null);
			// An `any` of which one holds of every span holds of every span.
			if (any.length === input.any.length && any.length > 0) all.push({ any });
			continue;
		}
		const one = readSpanFilter(input, `${attr}[${i}]`, now);
		if (one) all.push(one);
	}
	return all.length === 0 ? undefined : all.length === 1 ? all[0] : { all };
}

// ---------------------------------------------------------------------------
// What every question here shares.

type Asked =
	| TracesQuestion
	| SpansQuestion
	| SpansCountQuestion
	| SpansSparklineQuestion
	| SpansDurationHistogramQuestion;

/** A question's scope: its window, exactly, and every filter. */
function scopeOf(question: Asked, now: number): SpansScope {
	const window = tracesWindowOf(question.window, now);
	const filters = spanFiltersOf(question.filters, now);
	const traceId =
		"trace_id" in question && question.trace_id !== undefined
			? traceIdParam(question.trace_id)
			: undefined;
	return {
		window,
		...(question.service_names?.length ? { services: question.service_names } : {}),
		...(question.status_codes?.length ? { statusCodes: question.status_codes } : {}),
		...(filters ? { filters } : {}),
		...(traceId === undefined ? {} : { traceId }),
	};
}

/** A JSON map's text as the map; one that does not read, empty. */
function mapOf(value: unknown): Record<string, string> {
	const parsed = jsonOf(value);
	return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
		? (parsed as Record<string, string>)
		: {};
}

/** A JSON list's text as the list; one that does not read, empty. */
function listOf(value: unknown): unknown[] {
	const parsed = jsonOf(value);
	return Array.isArray(parsed) ? parsed : [];
}

function jsonOf(value: unknown): unknown {
	if (typeof value !== "string") return null;
	try {
		return JSON.parse(value) as unknown;
	} catch {
		return null;
	}
}

const textOrNull = (value: unknown) => (typeof value === "string" && value !== "" ? value : null);

/** A span as an answer shows it: PostHog's span list's fields, and the person and session it names. */
function spanJson(row: Record<string, unknown>): Record<string, unknown> {
	return {
		uuid: String(row.uuid),
		trace_id: String(row.trace_id),
		span_id: String(row.span_id),
		parent_span_id: String(row.parent_span_id),
		name: String(row.name ?? ""),
		kind: countOf(row.kind),
		service_name: String(row.service_name ?? ""),
		status_code: countOf(row.status_code),
		status_message: String(row.status_message ?? ""),
		timestamp: microsAnswer(readMicros(row.timestamp) ?? 0),
		end_time: microsAnswer(readMicros(row.end_time) ?? 0),
		duration_nano: countOf(row.duration_nanos),
		is_root_span: String(row.parent_span_id) === NO_SPAN_ID,
		attributes: mapOf(row.attributes),
		resource_attributes: mapOf(row.resource_attributes),
		distinct_id: textOrNull(row.distinct_id),
		session_id: textOrNull(row.session_id),
	};
}

/** What a row carries beside its fields, in bytes of text: what one answer's budget counts. */
function contentSize(row: Record<string, unknown>): number {
	let size = 0;
	for (const key of ["attributes", "resource_attributes", "events", "links"]) {
		const value = row[key];
		if (typeof value === "string") size += value.length;
	}
	return size;
}

/** A row past the budget: its maps, events and links empty. */
const withoutContent = (row: Record<string, unknown>): Record<string, unknown> => ({
	...row,
	attributes: "{}",
	resource_attributes: "{}",
	...("events" in row ? { events: "[]", links: "[]" } : {}),
});

interface Read {
	cached?: boolean;
	computed_at?: number;
	scanned_bytes?: number;
	files_scanned?: number;
}

/** `meta`, for the questions that read more than once: the window, what they read between them, and their SQL. */
function readsMeta(
	window: LogsWindow | null,
	timezone: string,
	estimate: Estimate | null,
	reads: readonly Read[],
	sql: readonly string[],
	truncated = false,
): Record<string, unknown> {
	const sum = (pick: (read: Read) => number | undefined) =>
		reads.some((read) => pick(read) !== undefined)
			? reads.reduce((total, read) => total + (pick(read) ?? 0), 0)
			: undefined;
	const scanned = sum((read) => read.scanned_bytes);
	const files = sum((read) => read.files_scanned);
	const computed = reads.reduce<number | undefined>(
		(latest, read) =>
			read.computed_at === undefined ? latest : Math.max(latest ?? 0, read.computed_at),
		undefined,
	);
	return {
		...(window ? { window: answeredWindow(window) } : {}),
		timezone,
		source: "raw",
		cached: reads.length > 0 && reads.every((read) => read.cached === true),
		...(computed === undefined
			? {}
			: { computed_at: new Date(computed).toISOString().replace(".000Z", "Z") }),
		...(scanned === undefined ? {} : { scanned_bytes: scanned }),
		...(files === undefined ? {} : { files_scanned: files }),
		...(estimate
			? {
					estimate: {
						bytes: estimate.bytes,
						billed_bytes: estimate.billed_bytes,
						cost_usd: estimate.cost_usd,
						files: estimate.files,
					},
				}
			: {}),
		...(truncated ? { truncated: true } : {}),
		sql: sql.join(";\n"),
	};
}

// ---------------------------------------------------------------------------
// `traces` and `spans`: a page at a time.

/**
 * `traces`: PostHog's trace list (`query/`), a page of traces, each with
 * `prefetch_spans` of its spans, its root first. Two reads, as PostHog's: the
 * page's traces, and their spans, priced together before either runs. What a
 * page holds of its spans' maps is 32 MB at most: past it, they are answered
 * empty, and `meta.truncated` says so.
 */
export async function askTraces(question: TracesQuestion, answering: Answering) {
	const setting = settingOf({ max_bytes: question.max_bytes }, answering);
	const limit = question.limit ?? 100;
	const prefetch = question.prefetch_spans ?? 1;
	if (limit * prefetch > MAX_WHOLE_ROWS) {
		throw invalid(
			"invalid_value",
			`a page holds ${MAX_WHOLE_ROWS} spans at most, and \`limit\` × \`prefetch_spans\` is ${limit * prefetch}: ask for fewer traces a page, or fewer spans each`,
			"prefetch_spans",
		);
	}
	const q = await fingerprint(question as unknown as Record<string, unknown>);
	const cursor = question.cursor ? decodeCursor(question.cursor, "traces", q) : null;
	const now = cursor?.n ?? answering.now();
	const scope = scopeOf(question, now);
	if (cursor?.w) scope.window = { from: cursor.w[0], to: cursor.w[1] };
	const order = {
		orderBy: question.order_by ?? "timestamp",
		order: question.order ?? "desc",
	} as const;
	const rootSpans = question.root_spans ?? true;
	const exclude = question.exclude_attributes === true;
	const after = cursor ? { value: Number(cursor.a[0]), traceId: String(cursor.a[1]) } : undefined;
	const build = buildOf(answering);
	const pageOf = (given: Parameters<typeof tracesPageQuery>[2]) =>
		tracesPageQuery(scope, { ...order, limit, rootSpans, ...(after ? { after } : {}) }, given);
	const spansOf = (traces: readonly string[]) =>
		tracesSpansQuery(
			scope,
			{ ...order, rootSpans, traces, prefetch, excludeAttributes: exclude },
			build,
		);
	// The page's spans are priced with it, as a read of the whole window they could be in.
	const first = pageOf(build);
	const bound = spansOf([""]);
	const estimate = await priced(
		{ ...first, scans: [...(first.scans ?? []), ...(bound.scans ?? [])] },
		question,
		setting,
		answering,
	);
	const timezone = setting.zone.name;
	if (question.dry_run) {
		return {
			kind: "traces",
			results: null,
			meta: readsMeta(scope.window, timezone, estimate, [], [first.sql, bound.sql]),
		};
	}
	const paged = await runCached(
		pageOf,
		msWindow(scope.window),
		question.refresh === true,
		answering,
	);
	const found = paged.result.rows.map((row) => ({
		id: String(row.trace_id),
		start: readMicros(row.trace_start) ?? 0,
		duration: countOf(row.trace_duration),
	}));
	const page = found.slice(0, limit);
	const reads: Read[] = [paged.result];
	if (page.length === 0) {
		return {
			kind: "traces",
			results: { traces: [], next_cursor: null },
			meta: readsMeta(scope.window, timezone, estimate, reads, [paged.plan.sql]),
		};
	}
	const shown = new Map(
		page.map((trace) => [
			trace.id,
			{
				trace_id: trace.id,
				ai_trace_id: trace.id.toLowerCase(),
				trace_start: microsAnswer(trace.start),
				trace_duration: trace.duration,
				spans: [] as Array<Record<string, unknown>>,
			},
		]),
	);
	const plan = spansOf(page.map((trace) => trace.id));
	let used = 0;
	let truncated = false;
	const tail = await eachRow(plan, answering, (raw) => {
		const trace = shown.get(String(raw.trace_id));
		if (!trace) return;
		let row = raw;
		const size = contentSize(raw);
		if (used + size > ANSWER_BUDGET_BYTES) {
			row = withoutContent(raw);
			truncated = true;
		} else {
			used += size;
		}
		trace.spans.push({ ...spanJson(row), matched_filter: countOf(row.matched_filter) === 1 });
	});
	reads.push({ ...tail, computed_at: answering.now() });
	const last = page[page.length - 1] as (typeof page)[number];
	const next =
		found.length > limit
			? encodeCursor({
					k: "traces",
					q,
					n: now,
					w: [scope.window.from, scope.window.to],
					a: [order.orderBy === "duration" ? last.duration : last.start, last.id],
				})
			: null;
	return {
		kind: "traces",
		results: { traces: [...shown.values()], next_cursor: next },
		meta: readsMeta(scope.window, timezone, estimate, reads, [paged.plan.sql, plan.sql], truncated),
	};
}

/**
 * `spans`: PostHog's flat span list (`query/` with `flatSpans`), a page of
 * the matching spans themselves, newest first unless said, or by duration;
 * a span stored twice, once. Streamed, as logs' pages are.
 */
export async function askSpans(question: SpansQuestion, answering: Answering): Promise<Response> {
	const setting = settingOf({ max_bytes: question.max_bytes }, answering);
	const limit = question.limit ?? 100;
	const q = await fingerprint(question as unknown as Record<string, unknown>);
	const cursor = question.cursor ? decodeCursor(question.cursor, "spans", q) : null;
	const now = cursor?.n ?? answering.now();
	const scope = scopeOf(question, now);
	if (cursor?.w) scope.window = { from: cursor.w[0], to: cursor.w[1] };
	const orderBy = question.order_by ?? "timestamp";
	const after = cursor ? { value: Number(cursor.a[0]), uuid: String(cursor.a[1]) } : undefined;
	const plan = spansQuery(
		scope,
		{
			orderBy,
			order: question.order ?? "desc",
			limit,
			...(after ? { after } : {}),
			...(question.exclude_attributes ? { excludeAttributes: true } : {}),
		},
		buildOf(answering),
	);
	const estimate = await priced(plan, question, setting, answering);
	const page: Page = {
		kind: "spans",
		field: "spans",
		pinned: now,
		head: {},
		plan,
		limit,
		window: null,
		exact: scope.window,
		question: q,
		setting,
		estimate,
		shown: spanJson,
		after: (row) => [
			orderBy === "duration" ? countOf(row.duration_nanos) : (readMicros(row.timestamp) ?? 0),
			String(row.uuid),
		],
		same: (shown, next) => shown.uuid === next.uuid,
	};
	return question.dry_run ? dryRun(page) : streamed(page, answering);
}

// ---------------------------------------------------------------------------
// `trace`.

/** The most spans one trace answers: past them, `meta.truncated`, as PostHog's pages of 2,000 go on. */
export const MAX_TRACE_SPANS = 10_000;

/** A span of one trace, with what its tree, timeline and self time need. */
interface TracedSpan extends SpanTiming {
	json: Record<string, unknown>;
}

/** A node of the tree as an answer shows it. */
function nodeJson(node: TreeOf<TracedSpan>, children: unknown[]): Record<string, unknown> {
	const { json } = node.event;
	return {
		uuid: json.uuid,
		span_id: json.span_id,
		name: json.name,
		service_name: json.service_name,
		status_code: json.status_code,
		duration_nano: json.duration_nano,
		self_time_nano: json.self_time_nano,
		children,
	};
}

/**
 * The tree as an answer shows it, nested `MAX_TREE_DEPTH` deep at most: a
 * span deeper is listed among its ancestor's at that depth, in tree order,
 * as `ai_trace`'s is.
 */
function treeJson(roots: readonly TreeOf<TracedSpan>[]): unknown[] {
	const walked = preOrder(roots);
	const shown = new Map<TreeOf<TracedSpan>, Record<string, unknown>>();
	const deepest = new Map<TreeOf<TracedSpan>, TreeOf<TracedSpan>[]>();
	for (const { node, depth } of walked) {
		if (depth !== MAX_TREE_DEPTH - 1 || node.children.length === 0) continue;
		deepest.set(
			node,
			preOrder(node.children).map(({ node: below }) => below),
		);
	}
	for (let i = walked.length - 1; i >= 0; i--) {
		const { node, depth } = walked[i] as { node: TreeOf<TracedSpan>; depth: number };
		if (depth >= MAX_TREE_DEPTH) continue;
		const children =
			depth === MAX_TREE_DEPTH - 1
				? (deepest.get(node) ?? []).map((below) => nodeJson(below, []))
				: node.children.map((child) => shown.get(child));
		shown.set(node, nodeJson(node, children));
	}
	return roots.map((root) => shown.get(root));
}

/**
 * `trace`: one trace's spans, as PostHog's `trace/` view answers them, each
 * with its self time (`annotate_self_time`); and plovent's: the tree they
 * make and its timeline, the trace's totals, and with `include_ai` how many
 * LLM analytics events carry its id. Read in its window, or in every
 * retained span without one, as PostHog finds a trace without a date range.
 */
export async function askTrace(question: TraceQuestion, answering: Answering) {
	const setting = settingOf({ max_bytes: question.max_bytes }, answering);
	const traceId = traceIdParam(question.trace_id);
	const now = answering.now();
	const window = question.window ? tracesWindowOf(question.window, now, "-24h") : null;
	const build = buildOf(answering);
	const plan = traceSpansQuery(
		{
			traceId,
			window,
			limit: MAX_TRACE_SPANS,
			...(question.exclude_attributes ? { excludeAttributes: true } : {}),
		},
		build,
	);
	const aiIds = aiTraceIds(traceId);
	const aiPlanOf = (read: TimeWindow) => (given: Parameters<typeof traceAiEventsQuery>[1]) =>
		traceAiEventsQuery({ traceIds: aiIds, window: read }, given);
	// With a window, its AI events' read is priced with its spans', 10 minutes either side of it.
	const aiBound =
		question.include_ai && window
			? await lateBuilt(
					aiPlanOf({
						from: new Date(Math.floor(window.from / MICROS) - CAPTURE_MS),
						to: new Date(Math.ceil(window.to / MICROS) + CAPTURE_MS),
					}),
					build,
					answering.late_index,
				)
			: null;
	const estimate = await priced(
		aiBound ? { ...plan, scans: [...(plan.scans ?? []), ...(aiBound.scans ?? [])] } : plan,
		question,
		setting,
		answering,
	);
	const timezone = setting.zone.name;
	if (question.dry_run) {
		return {
			kind: "trace",
			results: null,
			meta: readsMeta(
				window,
				timezone,
				estimate,
				[],
				[plan.sql, ...(aiBound ? [aiBound.sql] : [])],
			),
		};
	}
	const rows: Array<Record<string, unknown>> = [];
	const seen = new Set<string>();
	let bytes = 0;
	let truncated = false;
	const tail = await eachRow(plan, answering, (raw) => {
		// A span stored twice, as an exporter resends one, is one span.
		const uuid = String(raw.uuid);
		if (seen.has(uuid)) return;
		if (rows.length === MAX_TRACE_SPANS) {
			truncated = true;
			return;
		}
		seen.add(uuid);
		const size = contentSize(raw);
		if (bytes + size > ANSWER_BUDGET_BYTES) {
			rows.push(withoutContent(raw));
			truncated = true;
		} else {
			bytes += size;
			rows.push(raw);
		}
	});
	const reads: Read[] = [{ ...tail, computed_at: answering.now() }];
	const sql = [plan.sql];
	if (rows.length === 0) {
		return {
			kind: "trace",
			results: { trace: null },
			meta: readsMeta(window, timezone, estimate, reads, sql, truncated),
		};
	}
	const spans: TracedSpan[] = rows.map((row) => {
		const start = readMicros(row.timestamp) ?? 0;
		return {
			uuid: String(row.uuid),
			span_id: String(row.span_id),
			parent_span_id: String(row.parent_span_id),
			start,
			end: readMicros(row.end_time) ?? start,
			duration_nanos: countOf(row.duration_nanos),
			json: {
				...spanJson(row),
				trace_state: String(row.trace_state ?? ""),
				instrumentation_scope: String(row.instrumentation_scope ?? ""),
				events: listOf(row.events),
				links: listOf(row.links),
			},
		};
	});
	const self = selfTimes(spans);
	for (const [i, span] of spans.entries()) span.json.self_time_nano = self[i];
	const tree = spanTree(spans);
	const timeline = spanTimeline(tree);
	const first = spans.reduce(
		(least, span) => Math.min(least, span.start),
		Number.POSITIVE_INFINITY,
	);
	const last = spans.reduce((most, span) => Math.max(most, span.end), Number.NEGATIVE_INFINITY);
	let aiEvents: number | null = null;
	if (question.include_ai) {
		// Its AI events are stamped at a call's start or its end: 10 minutes either side of its spans.
		const read = {
			from: new Date(Math.floor(first / MICROS) - CAPTURE_MS),
			to: new Date(Math.ceil(last / MICROS) + 1 + CAPTURE_MS),
		};
		// Without a window, its read is known, and priced, only now.
		if (!aiBound) {
			await priced(
				await lateBuilt(aiPlanOf(read), build, answering.late_index),
				question,
				setting,
				answering,
			);
		}
		const counted = await runCached(aiPlanOf(read), read, question.refresh === true, answering);
		aiEvents = countOf(counted.result.rows[0]?.ai_events);
		reads.push(counted.result);
		sql.push(counted.plan.sql);
	}
	const named = (key: "distinct_id" | "session_id") =>
		(spans.find((span) => span.json[key] !== null)?.json[key] as string | undefined) ?? null;
	return {
		kind: "trace",
		results: {
			trace: {
				trace_id: traceId,
				ai_trace_id: aiIds[0],
				ai_events: aiEvents,
				trace_start: microsAnswer(first),
				trace_end: microsAnswer(last),
				trace_duration: Math.max(0, last - first) * 1000,
				span_count: spans.length,
				error_count: spans.filter((span) => span.json.status_code === 2).length,
				services: [
					...new Set(spans.map((span) => String(span.json.service_name)).filter((name) => name)),
				].sort(compareText),
				distinct_id: named("distinct_id"),
				session_id: named("session_id"),
				spans: spans.map((span) => span.json),
				tree: treeJson(tree),
				timeline: timeline.rows.map((row) => ({
					uuid: row.span.uuid,
					span_id: row.span.span_id,
					name: row.span.json.name,
					service_name: row.span.json.service_name,
					status_code: row.span.json.status_code,
					depth: row.depth,
					start_ms: row.start_ms,
					duration_ms: row.duration_ms,
				})),
				total_ms: timeline.total_ms,
			},
		},
		meta: readsMeta(window, timezone, estimate, reads, sql, truncated),
	};
}

// ---------------------------------------------------------------------------
// How many, when, and how long.

/** `spans_count`: PostHog's `count/`, the spans that match and the traces whose root does. */
export async function askSpansCount(question: SpansCountQuestion, answering: Answering) {
	const setting = settingOf({ max_bytes: question.max_bytes }, answering);
	const scope = scopeOf(question, answering.now());
	const [outcome] = await answerAll(
		[{ build: (given) => spansCountQuery(scope, given), window: msWindow(scope.window) }],
		{ ...question, raw: true },
		setting,
		answering,
	);
	if (!outcome) throw new Error("a spans count's plan answered nothing");
	const meta = { ...outcomeMeta(outcome, setting.zone), window: answeredWindow(scope.window) };
	if (outcome.dry) return { kind: "spans_count", results: null, meta };
	const [row] = outcome.answered.result.rows;
	return {
		kind: "spans_count",
		results: { count: countOf(row?.count), trace_count: countOf(row?.trace_count) },
		meta,
	};
}

/** PostHog's buckets a sparkline aims at: `query_date_range`'s 50. */
const SPARKLINE_TARGET = 50;

/** The services a bucket shows: PostHog's `LIMIT 10 BY time`. */
const TOP_SERVICES = 10;

/** PostHog's cap on a series' rows: `LIMIT 10000`. */
const SERIES_ROWS = 10_000;

/** Rows by their count, the most first, ties by service. */
const busiestFirst = (
	a: { service: string; count: number },
	b: { service: string; count: number },
) => b.count - a.count || compareText(a.service, b.service);

/**
 * `spans_sparkline`: PostHog's `sparkline/`, each bucket's spans by service,
 * or with `root_spans` its traces by their roots, its ten busiest services,
 * every bucket of the window shown: one with none as a row of `""` and 0.
 */
export async function askSpansSparkline(question: SpansSparklineQuestion, answering: Answering) {
	const setting = settingOf({ max_bytes: question.max_bytes }, answering);
	const scope = scopeOf(question, answering.now());
	const interval = logsInterval(scope.window, SPARKLINE_TARGET);
	const rootSpans = question.root_spans === true;
	const [outcome] = await answerAll(
		[
			{
				build: (given) => spansSparklineQuery(scope, { interval, rootSpans }, given),
				window: msWindow(scope.window),
			},
		],
		{ ...question, raw: true },
		setting,
		answering,
	);
	if (!outcome) throw new Error("a sparkline's plan answered nothing");
	const meta = { ...outcomeMeta(outcome, setting.zone), window: answeredWindow(scope.window) };
	if (outcome.dry) return { kind: "spans_sparkline", results: null, meta };
	const byBucket = new Map<number, Array<{ service: string; count: number }>>();
	for (const row of outcome.answered.result.rows) {
		const bucket = countOf(row.bucket);
		const found = byBucket.get(bucket) ?? [];
		found.push({
			service: typeof row.service === "string" ? row.service : "",
			count: countOf(row.count),
		});
		byBucket.set(bucket, found);
	}
	const results: Array<{ time: string; service: string; count: number }> = [];
	for (const bucket of sparklineBuckets(scope.window, interval)) {
		const time = new Date(bucket * 1000).toISOString().replace(".000Z", "Z");
		const rows = (byBucket.get(bucket) ?? []).sort(busiestFirst).slice(0, TOP_SERVICES);
		if (rows.length === 0) {
			results.push({ time, service: "", count: 0 });
			continue;
		}
		for (const row of rows) results.push({ time, ...row });
	}
	return { kind: "spans_sparkline", results: results.slice(0, SERIES_ROWS), meta };
}

/**
 * `spans_duration_histogram`: PostHog's `duration-histogram/`, the roots
 * (or with `root_spans: false` every span) by their duration's bucket on the
 * 1-2-5 series and their service, each bucket's ten busiest services.
 */
export async function askSpansDurationHistogram(
	question: SpansDurationHistogramQuestion,
	answering: Answering,
) {
	const setting = settingOf({ max_bytes: question.max_bytes }, answering);
	const scope = scopeOf(question, answering.now());
	const rootSpans = question.root_spans !== false;
	const [outcome] = await answerAll(
		[
			{
				build: (given) => spansDurationHistogramQuery(scope, { rootSpans }, given),
				window: msWindow(scope.window),
			},
		],
		{ ...question, raw: true },
		setting,
		answering,
	);
	if (!outcome) throw new Error("a duration histogram's plan answered nothing");
	const meta = { ...outcomeMeta(outcome, setting.zone), window: answeredWindow(scope.window) };
	if (outcome.dry) return { kind: "spans_duration_histogram", results: null, meta };
	const byBucket = new Map<number, Array<{ service: string; count: number }>>();
	for (const row of outcome.answered.result.rows) {
		const bucket = countOf(row.bucket_ns);
		const found = byBucket.get(bucket) ?? [];
		found.push({
			service: typeof row.service === "string" ? row.service : "",
			count: countOf(row.count),
		});
		byBucket.set(bucket, found);
	}
	const results = [...byBucket.entries()]
		.sort(([a], [b]) => a - b)
		.flatMap(([bucket, rows]) =>
			rows
				.sort(busiestFirst)
				.slice(0, TOP_SERVICES)
				.map((row) => ({ bucket_ns: bucket, ...row })),
		);
	return { kind: "spans_duration_histogram", results: results.slice(0, SERIES_ROWS), meta };
}

// ---------------------------------------------------------------------------
// What the spans hold.

/** The shortest search a value search runs: PostHog's `MIN_VALUE_SEARCH_LENGTH`. */
const MIN_VALUE_SEARCH = 4;

/** PostHog's attribute types, and the type the rollup counts each under. */
const ROLLUP_TYPES = {
	span_attribute: "span",
	span_resource_attribute: "span_resource",
} as const;

type AttributeType = keyof typeof ROLLUP_TYPES;

/** What a suggestion is of: `span_attribute` unless said; for values, `span` too, a span's name. */
function attributeTypeParam(url: URL, spans: boolean): AttributeType | "span" {
	const type = param(url, "attribute_type", 40) ?? "span_attribute";
	if (type === "span_attribute" || type === "span_resource_attribute") return type;
	if (spans && type === "span") return type;
	throw invalid(
		"invalid_value",
		`\`attribute_type\` must be \`span_attribute\`, \`span_resource_attribute\`${spans ? " or `span`" : ""}`,
		"attribute_type",
	);
}

/** A suggestion's window: `from` and `to`, the last hour unless said, as PostHog's tracing defaults one. */
function suggestionWindow(url: URL, now: number): LogsWindow {
	return tracesWindowOf(
		{ from: param(url, "from", 64), to: param(url, "to", 64) },
		now,
		"-1h",
		"from",
	);
}

/** PostHog's order of suggestions: the most spans first, then by name. */
function byCount<T extends { name: string; records: number }>(rows: readonly T[]): T[] {
	return [...rows].sort((a, b) => b.records - a.records || compareText(a.name, b.name));
}

/**
 * `GET /v0/traces/attributes`: PostHog's `attributes/`, the keys spans hold
 * (`span_attribute`) or their resources do (`span_resource_attribute`), the
 * most spans first, those holding `search`; with `search_values` and a search
 * of 4 characters or more, keys whose values hold it after them.
 */
export async function traceAttributes(url: URL, answering: Answering) {
	const now = answering.now();
	const type = attributeTypeParam(url, false) as AttributeType;
	const search = param(url, "search", 400) ?? "";
	const searchValues = param(url, "search_values", 5) === "true";
	const limit = numberParam(url, "limit", 100, 1, 1000);
	const offset = numberParam(url, "offset", 0, 0, 100_000);
	const window = suggestionWindow(url, now);
	const rollup = ROLLUP_TYPES[type];
	const byName = await run(
		(given) =>
			logAttributeKeysQuery({ window }, { type: rollup, ...(search ? { search } : {}) }, given),
		msWindow(window),
		{ raw: true },
		answering,
	);
	const named = byCount(
		byName.result.rows.map((row) => ({ name: String(row.name), records: countOf(row.records) })),
	);
	const meta = { ...metaOf(byName), window: answeredWindow(window) };
	if (!searchValues || search.length < MIN_VALUE_SEARCH) {
		return {
			results: named.slice(offset, offset + limit).map((row) => ({
				name: row.name,
				property_filter_type: type,
				matched_on: "key",
			})),
			count: named.length,
			meta,
		};
	}
	const byValue = await run(
		(given) => logAttributeValueMatchesQuery({ window }, { type: rollup, search }, given),
		msWindow(window),
		{ raw: true },
		answering,
	);
	// Each key's spans over its matching values, and the value most of them have: `argMax`.
	const values = new Map<string, { records: number; value: string; best: number }>();
	for (const row of byValue.result.rows) {
		const name = String(row.name);
		const records = countOf(row.records);
		const value = String(row.value);
		const found = values.get(name) ?? { records: 0, value, best: -1 };
		found.records += records;
		if (records > found.best || (records === found.best && value < found.value)) {
			found.best = records;
			found.value = value;
		}
		values.set(name, found);
	}
	const valued = byCount(
		[...values].map(([name, found]) => ({ name, records: found.records, value: found.value })),
	);
	const page = [
		...named.map((row) => ({ name: row.name, matched_on: "key" as const })),
		...valued.map((row) => ({ name: row.name, matched_on: "value" as const, value: row.value })),
	].slice(offset, offset + limit);
	return {
		results: page.map((row) => ({
			name: row.name,
			property_filter_type: type,
			matched_on: row.matched_on,
			...("value" in row && row.value !== "" ? { matched_value: row.value } : {}),
		})),
		count: page.length + offset,
		meta,
	};
}

/**
 * `GET /v0/traces/values`: PostHog's `values/`, a key's values, the most
 * spans first, those holding `value`; of `attribute_type=span`, its `name`,
 * the operations.
 */
export async function traceValues(url: URL, answering: Answering) {
	const now = answering.now();
	const key = param(url, "key", 400);
	if (!key) throw invalid("missing_field", "key is required", "key");
	const type = attributeTypeParam(url, true);
	if (type === "span" && key !== "name") {
		throw invalid(
			"invalid_value",
			"a span's own values suggested are its `name`s: `key=name`; filter its other fields as they are",
			"key",
		);
	}
	const search = param(url, "value", 400) ?? "";
	const limit = numberParam(url, "limit", 100, 1, 1000);
	const offset = numberParam(url, "offset", 0, 0, 100_000);
	const window = suggestionWindow(url, now);
	const answered = await run(
		(given) =>
			type === "span"
				? spanNamesQuery(window, search || undefined, given)
				: logAttributeValuesQuery(
						{ window },
						{ type: ROLLUP_TYPES[type], key, ...(search ? { search } : {}) },
						given,
					),
		msWindow(window),
		{ raw: true },
		answering,
	);
	const ordered = byCount(
		answered.result.rows.map((row) => ({ name: String(row.name), records: countOf(row.records) })),
	);
	return {
		results: ordered
			.slice(offset, offset + limit)
			.map((row) => ({ id: row.name, name: row.name, count: row.records })),
		meta: { ...metaOf(answered), window: answeredWindow(window) },
	};
}

/** `GET /v0/traces/services`: PostHog's `service-names/`, the services that sent spans, by name. */
export async function traceServices(url: URL, answering: Answering) {
	const window = suggestionWindow(url, answering.now());
	const search = param(url, "search", 400) ?? "";
	const answered = await run(
		(given) => spanServicesQuery(window, search || undefined, given),
		msWindow(window),
		{ raw: true },
		answering,
	);
	return {
		results: answered.result.rows
			.map((row) => (typeof row.name === "string" ? row.name : ""))
			.filter((name) => name !== "")
			.map((name) => ({ name })),
		meta: { ...metaOf(answered), window: answeredWindow(window) },
	};
}

/** `GET /v0/traces/has_spans`: whether the project has a span at all, PostHog's `has_spans/`. */
export async function hasSpans(answering: Answering) {
	const now = answering.now();
	const answered = await run(
		(given) => hasSpansQuery(given),
		{ from: new Date(0), to: new Date(now) },
		{ raw: true, refresh: true },
		answering,
	);
	return { has_spans: answered.result.rows.length > 0 };
}
