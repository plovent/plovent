/**
 * Logs (API.md §5.23), as PostHog's logs API answers them
 * (`products/logs/backend/presentation/views/api.py` and its runners at
 * `6e7cc9f`): the `logs` question, a page of records; `logs_count`,
 * `logs_sparkline` and `logs_count_ranges`, how many and when; and
 * `GET /v0/logs/attributes`, `/v0/logs/values` and `/v0/logs/has_logs`, what
 * the records hold. The SQL is `logs.ts` in `@plovent/query`.
 *
 * Windows are exact, to the microsecond, as PostHog's logs are read: `-1h`
 * is an hour before now, not the start of the hour, and a time keeps all six
 * of its decimals.
 */

import {
	countOf,
	type FilterNode,
	FilterProblem,
	hasLogsQuery,
	logAttributeKeysQuery,
	logAttributeValueMatchesQuery,
	logAttributeValuesQuery,
	logsCountQuery,
	logsCountRangesQuery,
	logsInterval,
	logsQuery,
	type LogsScope,
	logsSparklineQuery,
	type LogsWindow,
	microsAnswer,
	orderSuggestions,
	type PropertyFilter,
	readMicros,
	readPropertyFilter,
	sparklineBuckets,
	type SuggestionScope,
} from "@plovent/query";
import { invalid } from "./errors.ts";
import { decodeCursor, dryRun, fingerprint, type Page, streamed } from "./lists.ts";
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
	LogFilterQuestion,
	LogsCountQuestion,
	LogsCountRangesQuestion,
	LogsQuestion,
	LogsSparklineQuestion,
} from "./schema.ts";
import { instantOf } from "./time.ts";

const MICROS = 1000;
const DAY_MS = 86_400_000;

/** PostHog's relative dates, read exactly, as its logs read them (`exact_timerange`). */
const RELATIVE = /^-(\d{1,9})([sMhHdwmqy])$/;

const UNIT_MS: Readonly<Record<string, number>> = {
	s: 1000,
	M: 60_000,
	h: 3_600_000,
	H: 3_600_000,
	d: DAY_MS,
	w: 7 * DAY_MS,
};

const MONTHS: Readonly<Record<string, number>> = { m: 1, q: 3, y: 12 };

/** A month's arithmetic as `relativedelta` does it: the day kept, or the month's last. */
function monthsBefore(ms: number, months: number): number {
	const at = new Date(ms);
	const target = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() - months, 1));
	const last = new Date(
		Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
	).getUTCDate();
	target.setUTCDate(Math.min(at.getUTCDate(), last));
	target.setUTCHours(
		at.getUTCHours(),
		at.getUTCMinutes(),
		at.getUTCSeconds(),
		at.getUTCMilliseconds(),
	);
	return target.getTime();
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME =
	/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2})?$/;

/**
 * An instant to the microsecond: a date-time keeps its six decimals and is
 * UTC without an offset; a date is its midnight, or as `to` the next, so it
 * is included; `-1h` is exactly an hour before now; epoch milliseconds as
 * they are. Anything else as any question reads it.
 */
export function logsInstant(
	value: string | number,
	role: "from" | "to",
	now: number,
	attr: string,
): number {
	if (typeof value === "number") return Math.round(value * MICROS);
	const text = value.trim();
	const relative = RELATIVE.exec(text);
	if (relative) {
		const count = Number(relative[1]);
		const unit = relative[2] as string;
		const months = MONTHS[unit];
		const ms =
			months === undefined
				? now - count * (UNIT_MS[unit] as number)
				: monthsBefore(now, count * months);
		return ms * MICROS;
	}
	if (DATE.test(text)) {
		const midnight = Date.parse(`${text}T00:00:00Z`);
		if (Number.isNaN(midnight)) throw invalid("invalid_value", `\`${attr}\` is not a date`, attr);
		return (role === "to" ? midnight + DAY_MS : midnight) * MICROS;
	}
	const match = DATE_TIME.exec(text);
	if (match) {
		const offset = match[5] ?? "Z";
		const seconds = Date.parse(`${match[1]}T${match[2]}:${match[3] ?? "00"}${offset}`);
		if (Number.isNaN(seconds)) throw invalid("invalid_value", `\`${attr}\` is not a time`, attr);
		return seconds * MICROS + Number((match[4] ?? "").slice(0, 6).padEnd(6, "0"));
	}
	return instantOf(value, role, { now, weekStart: "sunday" }, attr) * MICROS;
}

/** A logs window: the last hour unless said; `from` after `to` refused. */
export function logsWindowOf(
	given: { from?: string | number | undefined; to?: string | number | undefined } | undefined,
	now: number,
	fallback: string = "-1h",
	attr = "window",
): LogsWindow {
	const from = logsInstant(given?.from ?? fallback, "from", now, `${attr}.from`);
	const to =
		given?.to === undefined ? now * MICROS : logsInstant(given.to, "to", now, `${attr}.to`);
	if (from > to) {
		throw invalid("invalid_value", `\`${attr}.from\` must not be after \`${attr}.to\``, attr);
	}
	return { from, to };
}

// ---------------------------------------------------------------------------
// Filters.

/** The record columns a `log` filter may name, and the column each reads. */
const LOG_COLUMNS: Readonly<Record<string, string>> = {
	message: "body",
	severity_level: "severity_text",
	service_name: "service_name",
	trace_id: "trace_id",
	span_id: "span_id",
	event_name: "event_name",
	instrumentation_scope: "instrumentation_scope",
};

/** Python's `float()` of a text, where it reads one: what PostHog types a log attribute's filter by. */
export function pythonFloat(text: string): number | null {
	const t = text.trim();
	if (
		!/^[+-]?(?:(?:\d(?:_?\d)*)(?:\.(?:\d(?:_?\d)*)?)?|\.\d(?:_?\d)*)(?:[eE][+-]?\d(?:_?\d)*)?$/.test(
			t,
		)
	) {
		return null;
	}
	const n = Number(t.replaceAll("_", ""));
	return Number.isFinite(n) ? n : null;
}

/**
 * A trace or span id as a filter compares it: hex, as the records keep it,
 * upper case; base64, which PostHog's records keep, read as its bytes.
 */
export function idValue(value: string): string {
	if (/^[0-9a-fA-F]+$/.test(value) && value.length % 2 === 0) return value.toUpperCase();
	try {
		const bytes = Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
		return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0"))
			.join("")
			.toUpperCase();
	} catch {
		return value;
	}
}

type LogFilterInputOf = Extract<LogFilterQuestion[number], { type: string }>;

const VALUELESS = new Set(["is_set", "is_not_set"]);

/**
 * One filter as PostHog's logs runner reads it, or null where it holds of
 * every record: one with no value yet (an unconfigured filter matches every
 * row, as PostHog's `property_to_expr` has it).
 */
function readLogFilter(input: LogFilterInputOf, attr: string, now: number): PropertyFilter | null {
	const operator = input.operator ?? "exact";
	const values =
		input.value === undefined ? [] : [input.value].flat().filter((value) => value !== null);
	if (!VALUELESS.has(operator) && values.length === 0) return null;
	let key = input.key;
	let value: typeof input.value = input.value;
	let chosen: string = operator;
	if (input.type === "log") {
		const column = LOG_COLUMNS[input.key];
		if (column === undefined) {
			throw invalid(
				"invalid_value",
				"a `log` filter reads a record's `message`, `severity_level`, `service_name`, `trace_id`, `span_id`, `event_name` or `instrumentation_scope`",
				`${attr}.key`,
			);
		}
		key = column;
		// A severity is one of a list, or none of it: PostHog's `_severity_level_to_expr`.
		if (input.key === "severity_level") chosen = operator === "is_not" ? "is_not" : "exact";
		if (input.key === "trace_id" || input.key === "span_id") {
			value = values.map((one) => idValue(String(one)));
		}
	}
	let read: PropertyFilter;
	try {
		read = readPropertyFilter(
			{ type: input.type, key, operator: chosen, value: value ?? null },
			attr,
			{ now, weekStart: "sunday" },
		);
	} catch (error) {
		if (error instanceof FilterProblem) throw invalid(error.code, error.message, error.attr);
		throw error;
	}
	// PostHog compares a log attribute whose every value reads as a number in its numbers' map.
	if (input.type === "log_attribute" && (read.operator === "exact" || read.operator === "is_not")) {
		const numbers = read.value.map(pythonFloat);
		if (numbers.every((n) => n !== null)) {
			return { ...read, value: numbers.map((n) => String(n)), numeric: true };
		}
	}
	return read;
}

/** A list of filters, all to hold, each an `any` of several or one. */
export function logFiltersOf(
	inputs: LogFilterQuestion | undefined,
	now: number,
	attr = "filters",
): FilterNode | undefined {
	const all: FilterNode[] = [];
	for (const [i, input] of (inputs ?? []).entries()) {
		if ("any" in input) {
			const any = input.any
				.map((one, j) => readLogFilter(one, `${attr}[${i}].any[${j}]`, now))
				.filter((one): one is PropertyFilter => one !== null);
			// An `any` of which one holds of every record holds of every record.
			if (any.length === input.any.length && any.length > 0) all.push({ any });
			continue;
		}
		const one = readLogFilter(input, `${attr}[${i}]`, now);
		if (one) all.push(one);
	}
	return all.length === 0 ? undefined : all.length === 1 ? all[0] : { all };
}

/** The negative operators, each the contrary of its positive, as PostHog turns them over. */
const CONTRARY: Readonly<Record<string, string>> = {
	is_not: "exact",
	not_icontains: "icontains",
	not_starts_with: "starts_with",
	not_ends_with: "ends_with",
	not_regex: "regex",
	is_not_set: "is_set",
};

/**
 * What suggestions keep of a question's filters: its severity and service
 * filters, the rollup's own columns; and its resource filters, positive and
 * the negatives' contraries. Attribute filters and the body search have no
 * column there, as in PostHog.
 */
function suggestionFilters(
	inputs: LogFilterQuestion | undefined,
	now: number,
): Pick<SuggestionScope, "columns" | "resource"> {
	const columns: FilterNode[] = [];
	const positive: PropertyFilter[] = [];
	const negative: PropertyFilter[] = [];
	for (const [i, input] of (inputs ?? []).entries()) {
		if ("any" in input) continue;
		const read = readLogFilter(input, `filters[${i}]`, now);
		if (!read) continue;
		if (input.type === "log" && (read.key === "severity_text" || read.key === "service_name")) {
			columns.push(read);
		} else if (input.type === "log_resource_attribute") {
			const contrary = CONTRARY[read.operator];
			if (contrary) negative.push({ ...read, operator: contrary } as PropertyFilter);
			else positive.push(read);
		}
	}
	return {
		...(columns.length > 0
			? { columns: columns.length === 1 ? (columns[0] as FilterNode) : { all: columns } }
			: {}),
		...(positive.length > 0 || negative.length > 0 ? { resource: { positive, negative } } : {}),
	};
}

// ---------------------------------------------------------------------------
// Questions.

type Asked = LogsQuestion | LogsCountQuestion | LogsSparklineQuestion | LogsCountRangesQuestion;

/** A question's scope: its window, exactly, and every filter. */
function scopeOf(question: Asked, now: number): LogsScope {
	const window = logsWindowOf(question.window, now);
	const filters = logFiltersOf(question.filters, now);
	return {
		window,
		...(question.service_names?.length ? { services: question.service_names } : {}),
		...(question.severity_levels?.length ? { severities: question.severity_levels } : {}),
		...(question.search ? { search: question.search } : {}),
		...(question.resource_fingerprint === undefined
			? {}
			: { resourceFingerprint: question.resource_fingerprint }),
		...(filters ? { filters } : {}),
	};
}

/** The window as a question's plumbing measures one, in milliseconds. */
const msWindow = (window: LogsWindow) => ({
	from: new Date(Math.floor(window.from / MICROS)),
	to: new Date(Math.ceil(window.to / MICROS)),
});

const answeredWindow = (window: LogsWindow) => ({
	from: microsAnswer(window.from),
	to: microsAnswer(window.to),
});

/** A JSON map's text as the map; a map that does not read, empty. */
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

/** `logs`: a page of records, as PostHog's `logs/query/` answers each (`LogMessage`). */
export async function askLogs(question: LogsQuestion, answering: Answering): Promise<Response> {
	const setting = settingOf({ max_bytes: question.max_bytes }, answering);
	const limit = question.limit ?? 100;
	const q = await fingerprint(question as unknown as Record<string, unknown>);
	const cursor = question.cursor ? decodeCursor(question.cursor, "logs", q) : null;
	const now = cursor?.n ?? answering.now();
	const scope = scopeOf(question, now);
	if (cursor?.w) scope.window = { from: cursor.w[0], to: cursor.w[1] };
	if (question.live_logs_checkpoint !== undefined) {
		scope.checkpoint = logsInstant(
			question.live_logs_checkpoint,
			"from",
			now,
			"live_logs_checkpoint",
		);
	}
	const order = question.order ?? "latest";
	const after = cursor ? { timestamp: Number(cursor.a[0]), uuid: String(cursor.a[1]) } : undefined;
	const plan = logsQuery(
		scope,
		{
			order,
			limit,
			...(after ? { after } : {}),
			...(question.exclude_attributes ? { excludeAttributes: true } : {}),
		},
		buildOf(answering),
	);
	const estimate = await priced(plan, question, setting, answering);
	const page: Page = {
		kind: "logs",
		field: "logs",
		pinned: now,
		head: {},
		plan,
		limit,
		window: null,
		exact: scope.window,
		question: q,
		setting,
		estimate,
		shown: (row) => {
			const at = readMicros(row.timestamp) ?? 0;
			const observed = readMicros(row.observed_timestamp) ?? 0;
			return {
				uuid: String(row.uuid),
				trace_id: String(row.trace_id),
				span_id: String(row.span_id),
				body: String(row.body ?? ""),
				attributes: mapOf(row.attributes),
				timestamp: microsAnswer(at),
				observed_timestamp: microsAnswer(observed),
				severity_text: String(row.severity_text),
				severity_number: countOf(row.severity_number),
				level: String(row.severity_text),
				resource_attributes: mapOf(row.resource_attributes),
				resource_fingerprint: String(row.resource_fingerprint),
				instrumentation_scope: String(row.instrumentation_scope ?? ""),
				event_name: String(row.event_name ?? ""),
			};
		},
		after: (row) => [readMicros(row.timestamp) ?? 0, String(row.uuid)],
	};
	return question.dry_run ? dryRun(page) : streamed(page, answering);
}

/** `logs_count`: the window's records, PostHog's `count/`. */
export async function askLogsCount(question: LogsCountQuestion, answering: Answering) {
	const setting = settingOf({ max_bytes: question.max_bytes }, answering);
	const scope = scopeOf(question, answering.now());
	const [outcome] = await answerAll(
		[{ build: (given) => logsCountQuery(scope, given), window: msWindow(scope.window) }],
		{ ...question, raw: true },
		setting,
		answering,
	);
	if (!outcome) throw new Error("a logs count's plan answered nothing");
	const meta = { ...outcomeMeta(outcome, setting.zone), window: answeredWindow(scope.window) };
	if (outcome.dry) return { kind: "logs_count", results: null, meta };
	const [row] = outcome.answered.result.rows;
	return { kind: "logs_count", results: { count: countOf(row?.count) }, meta };
}

/** PostHog's buckets a sparkline aims at: `BUCKET_TARGET`. */
const SPARKLINE_TARGET = 50;

/** PostHog's cap on a sparkline's rows. */
const SPARKLINE_ROWS = 1000;

/**
 * `logs_sparkline`: PostHog's `sparkline/`, each bucket's records by
 * severity or service, every bucket of the window shown: one with none as a
 * row of `(no value)` and zeros.
 */
export async function askLogsSparkline(question: LogsSparklineQuestion, answering: Answering) {
	const setting = settingOf({ max_bytes: question.max_bytes }, answering);
	const scope = scopeOf(question, answering.now());
	const interval = logsInterval(scope.window, SPARKLINE_TARGET);
	const breakdown = question.breakdown_by ?? "severity";
	const [outcome] = await answerAll(
		[
			{
				build: (given) =>
					logsSparklineQuery(
						scope,
						{ interval, breakdown, rankBy: question.rank_by ?? "count" },
						given,
					),
				window: msWindow(scope.window),
			},
		],
		{ ...question, raw: true },
		setting,
		answering,
	);
	if (!outcome) throw new Error("a sparkline's plan answered nothing");
	const meta = { ...outcomeMeta(outcome, setting.zone), window: answeredWindow(scope.window) };
	if (outcome.dry) return { kind: "logs_sparkline", results: null, meta };
	const byBucket = new Map<number, Array<{ value: string; records: number; bytes: number }>>();
	for (const row of outcome.answered.result.rows) {
		const bucket = countOf(row.bucket);
		const found = byBucket.get(bucket) ?? [];
		found.push({
			value: typeof row.value === "string" ? row.value : "",
			records: countOf(row.records),
			bytes: countOf(row.bytes),
		});
		byBucket.set(bucket, found);
	}
	const key = breakdown === "service" ? "service" : "severity";
	const results: Array<Record<string, unknown>> = [];
	for (const bucket of sparklineBuckets(scope.window, interval)) {
		const time = new Date(bucket * 1000).toISOString().replace(".000Z", "Z");
		const rows = (byBucket.get(bucket) ?? []).sort((a, b) =>
			a.value < b.value ? -1 : a.value > b.value ? 1 : 0,
		);
		if (rows.length === 0) {
			results.push({ time, [key]: "(no value)", count: 0, bytes_uncompressed: 0 });
			continue;
		}
		for (const row of rows) {
			results.push({
				time,
				[key]: row.value === "" ? "(no value)" : row.value,
				count: row.records,
				bytes_uncompressed: row.bytes,
			});
		}
	}
	return { kind: "logs_sparkline", results: results.slice(0, SPARKLINE_ROWS), meta };
}

/** PostHog's short form of an interval: `30s`, `5m`, `2h`, `1d`. */
function intervalShort(seconds: number): string {
	if (seconds < 60) return `${seconds}s`;
	const minutes = seconds / 60;
	if (minutes % 1440 === 0) return `${minutes / 1440}d`;
	if (minutes % 60 === 0) return `${minutes / 60}h`;
	return `${minutes}m`;
}

/** `logs_count_ranges`: PostHog's `count-ranges/`, each bucket with a record. */
export async function askLogsCountRanges(question: LogsCountRangesQuestion, answering: Answering) {
	const setting = settingOf({ max_bytes: question.max_bytes }, answering);
	const scope = scopeOf(question, answering.now());
	const interval = logsInterval(scope.window, question.target_buckets ?? 10);
	const [outcome] = await answerAll(
		[
			{
				build: (given) => logsCountRangesQuery(scope, interval, given),
				window: msWindow(scope.window),
			},
		],
		{ ...question, raw: true },
		setting,
		answering,
	);
	if (!outcome) throw new Error("count ranges' plan answered nothing");
	const meta = { ...outcomeMeta(outcome, setting.zone), window: answeredWindow(scope.window) };
	if (outcome.dry) return { kind: "logs_count_ranges", results: null, meta };
	const z = (seconds: number) => new Date(seconds * 1000).toISOString().replace(".000Z", "Z");
	return {
		kind: "logs_count_ranges",
		results: {
			ranges: outcome.answered.result.rows.map((row) => {
				const start = countOf(row.bucket);
				return { date_from: z(start), date_to: z(start + interval), count: countOf(row.records) };
			}),
			interval: intervalShort(interval),
		},
		meta,
	};
}

// ---------------------------------------------------------------------------
// What the records hold.

/** PostHog's cap on the keys asked for by name. */
const MAX_KEYS = 100;

/** The shortest search a value search runs: PostHog's `MIN_VALUE_SEARCH_LENGTH`. */
const MIN_VALUE_SEARCH = 4;

export function param(url: URL, name: string, max = 1000): string | undefined {
	const values = url.searchParams.getAll(name);
	if (values.length > 1) throw invalid("invalid_value", `\`${name}\` may be given once`, name);
	const value = values[0];
	if (value !== undefined && value.length > max) {
		throw invalid("invalid_value", `\`${name}\` is longer than ${max} characters`, name);
	}
	return value;
}

export function numberParam(
	url: URL,
	name: string,
	fallback: number,
	min: number,
	max: number,
): number {
	const value = param(url, name, 20);
	if (value === undefined) return fallback;
	const n = Number(value);
	if (!Number.isInteger(n) || n < min || n > max) {
		throw invalid("invalid_value", `\`${name}\` must be a whole number, ${min} to ${max}`, name);
	}
	return n;
}

/** The type of attribute a suggestion is of: `log` unless `resource`. */
function typeParam(url: URL): "log" | "resource" {
	const type = param(url, "type", 20) ?? "log";
	if (type !== "log" && type !== "resource") {
		throw invalid("invalid_value", "`type` must be `log` or `resource`", "type");
	}
	return type;
}

/**
 * A suggestion's scope: `from` and `to`, the 7 days to now unless said, as
 * PostHog's runners default an absent range; each `service`; and `filters`,
 * JSON, as a question's.
 */
function suggestionScope(url: URL, now: number): SuggestionScope {
	const window = logsWindowOf(
		{ from: param(url, "from", 64), to: param(url, "to", 64) },
		now,
		"-7d",
		"from",
	);
	// A day's start, as PostHog's absent range is its days.
	if (url.searchParams.get("from") === null) {
		window.from = (Math.floor(now / DAY_MS) * DAY_MS - 7 * DAY_MS) * MICROS;
	}
	const services = url.searchParams.getAll("service");
	if (services.length > 100)
		throw invalid("invalid_value", "`service` may be given 100 times", "service");
	let filters: LogFilterQuestion | undefined;
	const raw = param(url, "filters", 20_000);
	if (raw !== undefined) {
		try {
			filters = JSON.parse(raw) as LogFilterQuestion;
		} catch {
			throw invalid("invalid_value", "`filters` must be a JSON list of logs filters", "filters");
		}
		if (!Array.isArray(filters)) {
			throw invalid("invalid_value", "`filters` must be a JSON list of logs filters", "filters");
		}
	}
	return {
		window,
		...(services.length > 0 ? { services } : {}),
		...suggestionFilters(filters, now),
	};
}

/** `GET /v0/logs/attributes`: PostHog's `attributes/`, the keys records hold. */
export async function logAttributes(url: URL, answering: Answering) {
	const now = answering.now();
	const type = typeParam(url);
	const search = param(url, "search", 400) ?? "";
	const searchValues = param(url, "search_values", 5) === "true";
	const limit = numberParam(url, "limit", 100, 1, 1000);
	const offset = numberParam(url, "offset", 0, 0, 100_000);
	const keys = [
		...new Set(
			(param(url, "keys", 50_000) ?? "")
				.split(",")
				.map((key) => key.trim())
				.filter((key) => key !== ""),
		),
	];
	if (keys.length > MAX_KEYS) {
		throw invalid("invalid_value", `At most ${MAX_KEYS} keys are allowed.`, "keys");
	}
	const scope = suggestionScope(url, now);
	const window = msWindow(scope.window);
	const propertyFilterType = type === "resource" ? "log_resource_attribute" : "log_attribute";
	const byName = await run(
		(given) =>
			logAttributeKeysQuery(
				scope,
				{ type, ...(search ? { search } : {}), ...(keys.length > 0 ? { keys } : {}) },
				given,
			),
		window,
		{ raw: true },
		answering,
	);
	const named = orderSuggestions(
		byName.result.rows.map((row) => ({ name: String(row.name), records: countOf(row.records) })),
		search,
	).map((row) => ({ ...row, matched: "key" as const, value: "" }));
	if (!searchValues || search.length < MIN_VALUE_SEARCH) {
		return {
			results: named.slice(offset, offset + limit).map((row) => ({
				name: row.name,
				property_filter_type: propertyFilterType,
				matched_on: "key",
			})),
			count: named.length,
			meta: { ...metaOf(byName), window: answeredWindow(scope.window) },
		};
	}
	const byValue = await run(
		(given) =>
			logAttributeValueMatchesQuery(
				scope,
				{ type, search, ...(keys.length > 0 ? { keys } : {}) },
				given,
			),
		window,
		{ raw: true },
		answering,
	);
	// Each key's total over its matching values, and the value most of its records have.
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
	const valued = orderSuggestions(
		[...values].map(([name, found]) => ({
			name,
			records: found.records,
			matched: "value" as const,
			value: found.value,
		})),
		search,
	);
	const page = [...named, ...valued].slice(offset, offset + limit);
	return {
		results: page.map((row) => ({
			name: row.name,
			property_filter_type: propertyFilterType,
			matched_on: row.matched,
			...(row.matched === "value" && row.value !== "" ? { matched_value: row.value } : {}),
		})),
		count: page.length + offset,
		meta: { ...metaOf(byName), window: answeredWindow(scope.window) },
	};
}

/** `GET /v0/logs/values`: PostHog's `values/`, a key's values, the most frequent first. */
export async function logValues(url: URL, answering: Answering) {
	const now = answering.now();
	const key = param(url, "key", 400);
	if (!key) throw invalid("missing_field", "key is required", "key");
	const type = typeParam(url);
	const search = param(url, "value", 400) ?? "";
	const limit = numberParam(url, "limit", 100, 1, 1000);
	const offset = numberParam(url, "offset", 0, 0, 100_000);
	const scope = suggestionScope(url, now);
	const answered = await run(
		(given) => logAttributeValuesQuery(scope, { type, key, ...(search ? { search } : {}) }, given),
		msWindow(scope.window),
		{ raw: true },
		answering,
	);
	const ordered = orderSuggestions(
		answered.result.rows.map((row) => ({ name: String(row.name), records: countOf(row.records) })),
		search,
	);
	return {
		results: ordered
			.slice(offset, offset + limit)
			.map((row) => ({ id: row.name, name: row.name, count: row.records })),
		meta: { ...metaOf(answered), window: answeredWindow(scope.window) },
	};
}

/** `GET /v0/logs/has_logs`: whether the project has a log at all. */
export async function hasLogs(answering: Answering) {
	const now = answering.now();
	const answered = await run(
		(given) => hasLogsQuery(given),
		{ from: new Date(0), to: new Date(now) },
		{ raw: true, refresh: true },
		answering,
	);
	return { has_logs: answered.result.rows.length > 0 };
}
