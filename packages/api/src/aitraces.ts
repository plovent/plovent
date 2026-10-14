/**
 * AI observability's traces (API.md §5.34): `ai_traces`, `ai_trace`,
 * `ai_sessions` and `ai_users`, as PostHog answers its `TracesQuery`,
 * `TraceQuery` and trace redesign's endpoint, `SessionQuery`, sessions list
 * and users view (posthog/hogql_queries/ai/ and products/ai_observability/
 * at 938cae8f0d). The SQL is `aitraces.ts` in `@plovent/query`, and a
 * trace is put together there, by `aitree.ts`, from its events.
 *
 * ## A page of traces, in two reads
 *
 * The page's ids are asked first, through the cache; then their events,
 * read a row at a time and put together a trace at a time, in the page's
 * order. Both are priced before either runs, the second over the whole
 * window it could read. What a page holds of its events' properties and its
 * traces' states is 32 MB at most: a page that would hold more ends early,
 * at a trace's end, its cursor from there; a trace that alone would hold
 * more answers its later events without their properties, and
 * `meta.truncated` says so.
 */

import {
	generationSentimentLimit,
	generationSentimentLookup,
	generationSentimentLookupIds,
	type LLMSentimentResult,
	type SentimentEvaluationLookup,
	sentimentForGeneration,
} from "@plovent/evaluations";
import {
	AiTrace,
	type AiDetail,
	type AiEventsShown,
	type AiRow,
	aiSentimentQuery,
	aiSessionsQuery,
	aiSessionToolsQuery,
	aiTraceQuery,
	aiTraceRowsQuery,
	aiTracesPageQuery,
	aiTracesRead,
	type AiTracesScope,
	aiUsersQuery,
	allOf,
	type Answered,
	type AnswerTail,
	type BuildOptions,
	CAPTURE_MS,
	choose,
	compareText,
	type Estimate,
	type FilterNode,
	HEAVY_PROPERTIES,
	lateBuilt,
	latencyMs,
	MAX_TRACE_EVENTS,
	preOrder,
	type QueryPlan,
	quantizeWindow,
	readAiRow,
	readTime,
	Rollups,
	runChosen,
	streamOf,
	type TimeWindow,
	timelineOf,
	TRACE_AFTER_MS,
	type TreeNode,
	type Zone,
} from "@plovent/query";
import { invalid } from "./errors.ts";
import { readFilters } from "./filters.ts";
import { decodeCursor, encodeCursor, fingerprint } from "./lists.ts";
import {
	type Answering,
	buildOf,
	engineError,
	priced,
	type Setting,
	settingOf,
} from "./question.ts";
import type {
	AiSessionsQuestion,
	AiTraceQuestion,
	AiTracesQuestion,
	AiUsersQuestion,
} from "./schema.ts";
import { uuidOf } from "./surveys.ts";
import { instantOf, windowOf } from "./time.ts";

/** What one answer holds of events' properties and traces' states and previews, in bytes of text. */
export const ANSWER_BUDGET_BYTES = 32 * 1024 * 1024;

/** How deep a trace's tree nests: deeper nodes are their ancestor's at this depth (§5.34). */
export const MAX_TREE_DEPTH = 256;

/** The earliest and latest instants a trace's reads may reach: Python's `datetime`'s, years 1 to 9999. */
const EARLIEST = Date.parse("0001-01-01T00:00:00Z");
const LATEST = Date.parse("9999-12-31T23:59:59.999Z");

const HEAVY: ReadonlySet<string> = new Set(HEAVY_PROPERTIES);

// ---------------------------------------------------------------------------
// What every question here shares.

/** The person a question names, as they are now: their id, a merge followed. */
async function personNow(
	raw: string | undefined,
	answering: Answering,
): Promise<string | undefined> {
	if (raw === undefined) return undefined;
	const id = uuidOf(raw);
	if (!id) throw invalid("invalid_value", "`person_id` must be a person's id, a UUID", "person_id");
	const now = answering.people ? await answering.people.byId(id) : null;
	return now?.id ?? id;
}

/**
 * PostHog's `personId` and `groupKey`, as filters on one event: the person
 * it is now, and its key in the group type.
 */
function scopedFilters(
	person: string | undefined,
	group: { group_type_index: number; key: string } | undefined,
	setting: Setting,
): FilterNode | undefined {
	return readFilters(
		[
			...(person
				? [{ type: "event_metadata", key: "person_id", operator: "exact", value: person }]
				: []),
			...(group
				? [
						{
							type: "event_metadata",
							key: `$group_${group.group_type_index}`,
							operator: "exact",
							value: group.key,
						},
					]
				: []),
		] as Parameters<typeof readFilters>[0],
		"group",
		setting.clock,
		setting.context,
	);
}

/** The project's test account filters, where the question leaves them out: every event read must match. */
function testsOf(
	question: {
		timezone?: string | undefined;
		max_bytes?: number | undefined;
		filter_test_accounts?: boolean | undefined;
		person_properties?: "at_event" | "current" | undefined;
	},
	answering: Answering,
): FilterNode | undefined {
	if (!question.filter_test_accounts) return undefined;
	return settingOf(
		{
			timezone: question.timezone,
			max_bytes: question.max_bytes,
			filter_test_accounts: true,
			person_properties: question.person_properties,
		},
		answering,
	).filters;
}

/** A plan run as every question's is, through the cache, what it read charged to the token's hour. */
export async function runCached(
	build: (given: BuildOptions) => QueryPlan,
	window: TimeWindow,
	refresh: boolean,
	answering: Answering,
): Promise<Answered> {
	const chosen = await choose(build, window, true, answering, buildOf(answering));
	let answered: Answered;
	try {
		answered = await runChosen(chosen, {
			engine: answering.engine,
			refresh,
			now: answering.now,
			...(answering.cache ? { cache: answering.cache } : {}),
			...(answering.verify_fraction === undefined
				? {}
				: { verify_fraction: answering.verify_fraction }),
			...(answering.random ? { random: answering.random } : {}),
			...(answering.waitUntil ? { waitUntil: answering.waitUntil } : {}),
		});
	} catch (error) {
		throw engineError(error);
	}
	const read = answered.result.cached ? 0 : (answered.result.scanned_bytes ?? 0);
	if (answering.meter && read > 0) answering.meter.charge(read);
	return answered;
}

/**
 * A plan's rows, a row at a time as they arrive, each handed to `take`;
 * then what it read, charged to the token's hour. Not cached: what it
 * answers can be more than a Worker holds.
 */
export async function eachRow(
	plan: QueryPlan,
	answering: Answering,
	take: (row: Record<string, unknown>) => void,
): Promise<AnswerTail> {
	let answer: Awaited<ReturnType<typeof streamOf>>;
	try {
		answer = await streamOf(answering.engine, plan);
		for await (const row of answer.rows) take(row);
	} catch (error) {
		throw engineError(error);
	}
	const tail = answer.tail();
	const read = tail.scanned_bytes ?? 0;
	if (answering.meter && read > 0) answering.meter.charge(read);
	return tail;
}

export interface Read {
	cached?: boolean;
	computed_at?: number;
	scanned_bytes?: number;
	files_scanned?: number;
}

/**
 * `meta`, as every question's: its window, what its reads read between them,
 * and its SQL. AI evaluations' results answer theirs so too (`aievaluations.ts`).
 */
export function aiMeta(
	zone: Zone,
	window: TimeWindow,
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
		window: { from: zone.iso(window.from.getTime()), to: zone.iso(window.to.getTime()) },
		timezone: zone.name,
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
// A trace, as an answer shows one.

/** What a row carries beside its fields, in bytes of text: what the budget counts. */
function contentSize(raw: Record<string, unknown>): number {
	let size = 0;
	for (const key of [
		"properties",
		"input_state",
		"output_state",
		"input_preview",
		"output_preview",
	]) {
		const value = raw[key];
		if (typeof value === "string") size += value.length;
	}
	return size;
}

/** A row without what it carries beside its fields: past the budget. */
function withoutContent(row: AiRow): AiRow {
	return {
		...row,
		properties: null,
		input_state: null,
		output_state: null,
		input_preview: null,
		output_preview: null,
	};
}

/** An event's properties as an answer shows them: without the conversation, for `summary`. */
function shownProperties(
	properties: Record<string, unknown> | null | undefined,
	detail: AiDetail,
): Record<string, unknown> | null {
	if (!properties) return null;
	if (detail === "full") return properties;
	return Object.fromEntries(Object.entries(properties).filter(([key]) => !HEAVY.has(key)));
}

/** Whether a listed trace lists an event: PostHog's list's, `SessionQuery`'s, or none. */
function listed(row: AiRow, traceId: string, events: AiEventsShown): boolean {
	if (events === "none") return false;
	if (events === "all") return row.event !== "$ai_trace";
	return row.event === "$ai_metric" || row.event === "$ai_feedback" || row.parent_id === traceId;
}

/**
 * What `include_sentiment` adds: each trace's sentiment, and, where
 * `events`, each listed event's, as PostHog's `TraceQuery` and
 * `SessionQuery` give them (its `TracesQuery` gives a trace's alone).
 */
interface Sentiments {
	lookup: SentimentEvaluationLookup;
	events: boolean;
}

/** An event's sentiment: its own uuid's, else, a generation's, its `$ai_generation_id`'s. */
function eventSentiment(row: AiRow, lookup: SentimentEvaluationLookup): LLMSentimentResult | null {
	const ids = generationSentimentLookupIds(
		row.uuid,
		row.event,
		row.generation_id === null ? null : { $ai_generation_id: row.generation_id },
	);
	return sentimentForGeneration(lookup, ids);
}

/**
 * The sentiment of `traces`' generations, and of each trace from them, as
 * PostHog's trace runners read and sum them (`sentiment_evaluations.py`,
 * `@plovent/evaluations`' `sentiment.ts`): the evaluations dated from the
 * traces' first event read to their last (and the lag and a run's start
 * after it, `aiSentimentQuery`), through the cache.
 */
async function sentimentOf(
	traces: readonly string[],
	between: { from: number; to: number },
	window: TimeWindow,
	refresh: boolean,
	answering: Answering,
): Promise<{ lookup: SentimentEvaluationLookup; answered: Answered }> {
	const answered = await runCached(
		(given) =>
			aiSentimentQuery({ traces, between, limit: generationSentimentLimit(traces) }, given),
		window,
		refresh,
		answering,
	);
	const lookup = generationSentimentLookup(
		answered.result.rows.map((row) => ({
			trace_id: row.trace_id,
			generation_id: row.generation_id,
			label: row.label,
			score: row.score,
			scores: row.scores,
			messages: row.messages,
			message_count: row.message_count,
		})),
	);
	return { lookup, answered };
}

/** A trace as the list shows it (§5.34): PostHog's `LLMTrace`'s fields, by the rules of `aitree.ts`. */
function traceJson(
	trace: AiTrace,
	events: AiEventsShown,
	detail: AiDetail,
	zone: Zone,
	sentiments?: Sentiments,
): Record<string, unknown> {
	const totals = trace.totals;
	const person = trace.person;
	const full = detail === "full";
	return {
		id: trace.id,
		name: trace.name,
		created_at: zone.iso(trace.createdAt),
		ai_session_id: trace.sessionId,
		distinct_id: person?.distinct_id ?? null,
		person_id: person?.person_id ?? null,
		total_latency: trace.totalLatencyS,
		input_tokens: totals.input_tokens,
		output_tokens: totals.output_tokens,
		input_cost: trace.cost((row) => row.input_cost_usd),
		output_cost: trace.cost((row) => row.output_cost_usd),
		request_cost: trace.cost((row) => row.request_cost_usd),
		web_search_cost: trace.cost((row) => row.web_search_cost_usd),
		total_cost: totals.cost_usd,
		error_count: trace.errorCount,
		tools: trace.tools,
		input_state: full ? trace.inputState : null,
		output_state: full ? trace.outputState : null,
		preview: full ? trace.preview : null,
		events: trace.events
			.filter((event) => listed(event.row, trace.id, events))
			.map(({ row }) => ({
				uuid: row.uuid,
				event: row.event,
				timestamp: zone.iso(row.timestamp),
				properties: shownProperties(row.properties, detail),
				...(sentiments?.events ? { sentiment: eventSentiment(row, sentiments.lookup) } : {}),
			})),
		...(sentiments ? { sentiment: sentiments.lookup.by_trace_id.get(trace.id) ?? null } : {}),
	};
}

/**
 * A trace's tree as an answer shows it, nested `MAX_TREE_DEPTH` deep at
 * most: a node deeper is listed among its ancestor's at that depth, in tree
 * order, as the timeline lists it.
 */
function treeJson(roots: readonly TreeNode[], rollups: Rollups): unknown[] {
	const shown = new Map<TreeNode, Record<string, unknown>>();
	const walked = preOrder(roots);
	const deepest = new Map<TreeNode, TreeNode[]>();
	// Each node at the deepest level shown takes every node below it, in tree order.
	for (const { node, depth } of walked) {
		if (depth !== MAX_TREE_DEPTH - 1 || node.children.length === 0) continue;
		deepest.set(
			node,
			preOrder(node.children).map(({ node: below }) => below),
		);
	}
	for (let i = walked.length - 1; i >= 0; i--) {
		const { node, depth } = walked[i] as { node: TreeNode; depth: number };
		if (depth >= MAX_TREE_DEPTH) continue;
		const stats = rollups.display(node);
		const children =
			depth === MAX_TREE_DEPTH - 1
				? (deepest.get(node) ?? []).map((below) => leafJson(below, rollups))
				: node.children.map((child) => shown.get(child));
		shown.set(node, {
			uuid: node.event.id,
			kind: node.event.kind,
			name: node.event.title,
			model: node.event.row.model,
			has_error: node.event.hasError,
			stats: {
				cost_usd: stats.cost_usd,
				input_tokens: stats.input_tokens,
				output_tokens: stats.output_tokens,
				cache_read_tokens: stats.cache_read_tokens,
				cache_write_tokens: stats.cache_write_tokens,
				latency_ms: latencyMs(stats),
			},
			children,
		});
	}
	return roots.map((root) => shown.get(root));
}

/** A node past the deepest level shown: its own stats, no children of its own. */
function leafJson(node: TreeNode, rollups: Rollups): Record<string, unknown> {
	const stats = rollups.display(node);
	return {
		uuid: node.event.id,
		kind: node.event.kind,
		name: node.event.title,
		model: node.event.row.model,
		has_error: node.event.hasError,
		stats: {
			cost_usd: stats.cost_usd,
			input_tokens: stats.input_tokens,
			output_tokens: stats.output_tokens,
			cache_read_tokens: stats.cache_read_tokens,
			cache_write_tokens: stats.cache_write_tokens,
			latency_ms: latencyMs(stats),
		},
		children: [],
	};
}

// ---------------------------------------------------------------------------
// `ai_traces`.

export async function askAiTraces(question: AiTracesQuestion, answering: Answering) {
	// The test account filters hold of every event read, the question's of one event of a trace.
	const setting = settingOf({ ...question, filter_test_accounts: false }, answering);
	const build = buildOf(answering);
	const q = await fingerprint(question as unknown as Record<string, unknown>);
	const cursor = question.cursor ? decodeCursor(question.cursor, "ai_traces", q) : null;
	const window = cursor?.w
		? { from: new Date(cursor.w[0]), to: new Date(cursor.w[1]) }
		: quantizeWindow(windowOf(question.window, "-7d", setting.clock), build);
	const person = await personNow(question.person_id, answering);
	const filters = allOf(setting.filters, scopedFilters(person, question.group, setting));
	const tests = testsOf(question, answering);
	const search = question.search?.trim();
	const limit = question.limit ?? 100;
	const events = question.events ?? "summary";
	const detail = question.detail ?? "full";
	const scope: AiTracesScope = {
		window,
		person_properties: setting.person_properties,
		...(filters ? { filters } : {}),
		...(tests ? { where: tests } : {}),
		...(search ? { search } : {}),
		...(question.ai_session_id === undefined ? {} : { session: question.ai_session_id }),
	};
	const after = cursor
		? { first_at: Number(cursor.a[0]), trace_id: String(cursor.a[1]) }
		: undefined;
	const pageOf = (given: BuildOptions) =>
		aiTracesPageQuery({ ...scope, limit, ...(after ? { after } : {}) }, given);
	// The page's rows are priced with it, as a read of the whole window they could be in.
	const { arrivals } = aiTracesRead(window, build);
	const bound = await lateBuilt(
		(given) =>
			aiTraceRowsQuery(
				{
					...scope,
					traces: [""],
					between: { from: arrivals.from.getTime(), to: arrivals.to.getTime() - 1 },
					events,
					detail,
				},
				given,
			),
		build,
		answering.late_index,
	);
	const first = await lateBuilt(pageOf, build, answering.late_index);
	// With `include_sentiment`, the sentiment of the page's traces is a third read, priced with them.
	const sentiment = question.include_sentiment === true;
	const sentimentBound = sentiment
		? await lateBuilt(
				(given) =>
					aiSentimentQuery(
						{
							traces: [""],
							between: { from: arrivals.from.getTime(), to: arrivals.to.getTime() - 1 },
							limit: generationSentimentLimit([""]),
						},
						given,
					),
				build,
				answering.late_index,
			)
		: null;
	const estimate = await priced(
		{
			...first,
			scans: [...(first.scans ?? []), ...(bound.scans ?? []), ...(sentimentBound?.scans ?? [])],
		},
		question,
		setting,
		answering,
	);
	if (question.dry_run) {
		return {
			kind: "ai_traces",
			results: null,
			meta: aiMeta(
				setting.zone,
				window,
				estimate,
				[],
				[first.sql, bound.sql, ...(sentimentBound ? [sentimentBound.sql] : [])],
			),
		};
	}
	const paged = await runCached(pageOf, window, question.refresh === true, answering);
	const found = paged.result.rows.map((row) => ({
		id: String(row.trace_id),
		first_at: readTime(row.first_at) ?? 0,
		last_at: readTime(row.last_at) ?? 0,
	}));
	const page = found.slice(0, limit);
	const reads: Read[] = [paged.result];
	if (page.length === 0) {
		return {
			kind: "ai_traces",
			results: { traces: [], next_cursor: null },
			meta: aiMeta(setting.zone, window, estimate, reads, [paged.plan.sql]),
		};
	}
	const between = {
		from: Math.min(...page.map((trace) => trace.first_at)),
		to: Math.max(...page.map((trace) => trace.last_at)),
	};
	const sentimentRead = sentiment
		? await sentimentOf(
				page.map((trace) => trace.id),
				between,
				window,
				question.refresh === true,
				answering,
			)
		: null;
	// A session's traces list their events' sentiment too, as PostHog's `SessionQuery` does.
	const sentiments = sentimentRead
		? { lookup: sentimentRead.lookup, events: question.ai_session_id !== undefined }
		: undefined;
	const rows = await lateBuilt(
		(given) =>
			aiTraceRowsQuery(
				{ ...scope, traces: page.map((trace) => trace.id), between, events, detail },
				given,
			),
		build,
		answering.late_index,
	);
	const shown = new Map<string, Record<string, unknown>>();
	let used = 0;
	let ended = false;
	let truncated = false;
	let current: { id: string; rows: AiRow[]; bytes: number; last: string | null } | null = null;
	const finish = () => {
		if (!current || ended) return;
		// A page ends before a trace that would take it past the budget, unless it is the first.
		if (shown.size > 0 && used + current.bytes > ANSWER_BUDGET_BYTES) {
			ended = true;
			return;
		}
		used += current.bytes;
		shown.set(
			current.id,
			traceJson(new AiTrace(current.id, current.rows), events, detail, setting.zone, sentiments),
		);
	};
	const tail = await eachRow(rows, answering, (raw) => {
		if (ended) return;
		const id = String(raw.trace_id);
		if (current?.id !== id) {
			finish();
			if (ended) return;
			current = { id, rows: [], bytes: 0, last: null };
		}
		// An event stored twice comes as two rows, one after the other.
		const uuid = String(raw.uuid);
		if (uuid === current.last) return;
		current.last = uuid;
		let row = readAiRow(raw);
		const size = contentSize(raw);
		if (current.bytes + size > ANSWER_BUDGET_BYTES) {
			row = withoutContent(row);
			truncated = true;
		} else {
			current.bytes += size;
		}
		current.rows.push(row);
	});
	finish();
	reads.push({ ...tail, computed_at: answering.now() });
	if (sentimentRead) reads.push(sentimentRead.answered.result);
	// The page's traces as far as they were shown, in its order.
	const listedTraces = page.filter((trace) => shown.has(trace.id));
	const last = listedTraces[listedTraces.length - 1];
	const more = ended || found.length > limit;
	const next =
		more && last
			? encodeCursor({
					k: "ai_traces",
					q,
					w: [window.from.getTime(), window.to.getTime()],
					a: [last.first_at, last.id],
				})
			: null;
	return {
		kind: "ai_traces",
		results: {
			traces: listedTraces.map((trace) => shown.get(trace.id)),
			next_cursor: next,
		},
		meta: aiMeta(
			setting.zone,
			window,
			estimate,
			reads,
			[paged.plan.sql, rows.sql, ...(sentimentRead ? [sentimentRead.answered.plan.sql] : [])],
			truncated && !ended,
		),
	};
}

// ---------------------------------------------------------------------------
// `ai_trace`.

export async function askAiTrace(question: AiTraceQuestion, answering: Answering) {
	if (question.at !== undefined && question.window !== undefined) {
		throw invalid(
			"invalid_value",
			"`at` and `window` each say when the trace is: give one",
			"window",
		);
	}
	// Its filters and the test accounts' narrow the events read, as `TraceQuery`'s properties do.
	const setting = settingOf(question, answering);
	const build = buildOf(answering);
	let read: TimeWindow;
	let window: TimeWindow | null = null;
	if (question.at === undefined) {
		window = quantizeWindow(windowOf(question.window, "-7d", setting.clock), build);
		read = { from: new Date(window.from.getTime() - CAPTURE_MS), to: window.to };
	} else {
		const at = instantOf(question.at, "from", setting.clock, "at");
		if (at - CAPTURE_MS < EARLIEST || at + TRACE_AFTER_MS > LATEST) {
			throw invalid(
				"invalid_value",
				"`at` is read from 10 minutes before it to 7 days after, which must fall between the years 1 and 9999",
				"at",
			);
		}
		read = { from: new Date(at - CAPTURE_MS), to: new Date(at + TRACE_AFTER_MS) };
	}
	const detail = question.detail ?? "full";
	const plan = await lateBuilt(
		(given) =>
			aiTraceQuery(
				{
					trace_id: question.trace_id,
					read,
					detail,
					limit: MAX_TRACE_EVENTS,
					person_properties: setting.person_properties,
					...(setting.filters ? { where: setting.filters } : {}),
				},
				given,
			),
		build,
		answering.late_index,
	);
	// With `include_sentiment`, the trace's sentiment is a second read, priced with it over all it could read.
	const sentiment = question.include_sentiment === true;
	const sentimentBound = sentiment
		? await lateBuilt(
				(given) =>
					aiSentimentQuery(
						{
							traces: [question.trace_id],
							between: { from: read.from.getTime(), to: read.to.getTime() - 1 },
							limit: generationSentimentLimit([question.trace_id]),
						},
						given,
					),
				build,
				answering.late_index,
			)
		: null;
	const estimate = await priced(
		sentimentBound
			? { ...plan, scans: [...(plan.scans ?? []), ...(sentimentBound.scans ?? [])] }
			: plan,
		question,
		setting,
		answering,
	);
	if (question.dry_run) {
		return {
			kind: "ai_trace",
			results: null,
			meta: aiMeta(
				setting.zone,
				read,
				estimate,
				[],
				[plan.sql, ...(sentimentBound ? [sentimentBound.sql] : [])],
			),
		};
	}
	const rows: AiRow[] = [];
	let bytes = 0;
	let truncated = false;
	const tail = await eachRow(plan, answering, (raw) => {
		if (rows.length === MAX_TRACE_EVENTS) {
			truncated = true;
			return;
		}
		let row = readAiRow(raw);
		const size = contentSize(raw);
		if (bytes + size > ANSWER_BUDGET_BYTES) {
			row = withoutContent(row);
			truncated = true;
		} else {
			bytes += size;
		}
		rows.push(row);
	});
	const reads: Read[] = [{ ...tail, computed_at: answering.now() }];
	const trace = rows.length > 0 ? new AiTrace(question.trace_id, rows) : null;
	// Without `at`, a trace is answered when one of its events falls inside the window.
	const missing = !trace || (window !== null && trace.lastAt < window.from.getTime());
	// Its sentiment and its events', from the evaluations dated from its first event on; with
	// filters, from all it could read, as PostHog's is of the whole trace whatever they read.
	const sentimentRead =
		sentiment && trace && !missing
			? await sentimentOf(
					[question.trace_id],
					setting.filters
						? { from: read.from.getTime(), to: read.to.getTime() - 1 }
						: { from: trace.createdAt, to: trace.lastAt },
					read,
					question.refresh === true,
					answering,
				)
			: null;
	if (sentimentRead) reads.push(sentimentRead.answered.result);
	const meta = aiMeta(
		setting.zone,
		read,
		estimate,
		reads,
		[plan.sql, ...(sentimentRead ? [sentimentRead.answered.plan.sql] : [])],
		truncated,
	);
	if (!trace || missing) {
		return { kind: "ai_trace", results: { trace: null }, meta };
	}
	const tree = trace.tree();
	const rollups = new Rollups(tree);
	const timeline = timelineOf(tree);
	return {
		kind: "ai_trace",
		results: {
			trace: {
				...traceJson(
					trace,
					"all",
					detail,
					setting.zone,
					sentimentRead ? { lookup: sentimentRead.lookup, events: true } : undefined,
				),
				tree: treeJson(tree, rollups),
				timeline: timeline.rows.map((row) => ({
					uuid: row.event.id,
					kind: row.event.kind,
					name: row.event.timelineLabel,
					depth: row.depth,
					start_ms: row.start_ms,
					duration_ms: row.duration_ms,
					has_error: row.event.hasError,
				})),
				total_ms: timeline.total_ms,
				thread: trace.thread,
			},
		},
		meta,
	};
}

// ---------------------------------------------------------------------------
// `ai_sessions` and `ai_users`.

/** A number the engine may give as text: DuckDB gives a sum as a HUGEINT's. */
const count = (value: unknown) => Number(value ?? 0);
const numberOrNull = (value: unknown) =>
	value === null || value === undefined ? null : Number(value);

/** An aggregate page's window, its cursor's, and the row it starts after. */
async function aggregatePage<Q extends AiSessionsQuestion | AiUsersQuestion>(
	question: Q,
	kind: "ai_sessions" | "ai_users",
	answering: Answering,
) {
	const setting = settingOf(question, answering);
	const q = await fingerprint(question as unknown as Record<string, unknown>);
	const cursor = question.cursor ? decodeCursor(question.cursor, kind, q) : null;
	const window = cursor?.w
		? { from: new Date(cursor.w[0]), to: new Date(cursor.w[1]) }
		: quantizeWindow(windowOf(question.window, "-7d", setting.clock), answering.build ?? {});
	return {
		setting,
		q,
		window,
		// `last_seen` is either's.
		order_by: (question.order_by ?? "last_seen") as NonNullable<Q["order_by"]>,
		direction: question.order ?? "desc",
		limit: question.limit ?? 50,
		...(cursor ? { after: { value: Number(cursor.a[0]), id: String(cursor.a[1]) } } : {}),
	};
}

/** The cursor after an aggregate's row: its value of the order, a time as epoch ms, and its id. */
function aggregateCursor(
	kind: "ai_sessions" | "ai_users",
	q: string,
	window: TimeWindow,
	orderBy: string,
	row: Record<string, unknown>,
	id: string,
): string {
	const raw = row[orderBy];
	const value =
		orderBy === "first_seen" || orderBy === "last_seen"
			? (readTime(raw) ?? 0)
			: orderBy === "total_cost" && (raw === null || raw === undefined)
				? -1
				: Number(raw);
	return encodeCursor({
		k: kind,
		q,
		w: [window.from.getTime(), window.to.getTime()],
		a: [value, String(row[id])],
	});
}

export async function askAiSessions(question: AiSessionsQuestion, answering: Answering) {
	const asked = await aggregatePage(question, "ai_sessions", answering);
	const { setting, window } = asked;
	// Its filters and the test accounts' hold of each event, as HogQL's `{filters}` does.
	const scope = {
		window,
		person_properties: setting.person_properties,
		...(setting.filters ? { where: setting.filters } : {}),
	};
	const pageOf = (given: BuildOptions) =>
		aiSessionsQuery(
			{
				...scope,
				order_by: asked.order_by,
				direction: asked.direction,
				limit: asked.limit,
				...(asked.after ? { after: asked.after } : {}),
			},
			given,
		);
	const build = buildOf(answering);
	// Their tools are a second read, priced with the first over the whole window.
	const bound = await lateBuilt(
		(given) =>
			aiSessionToolsQuery(
				{
					...scope,
					sessions: [""],
					between: { from: window.from.getTime(), to: window.to.getTime() - 1 },
				},
				given,
			),
		build,
		answering.late_index,
	);
	const first = await lateBuilt(pageOf, build, answering.late_index);
	const estimate = await priced(
		{ ...first, scans: [...(first.scans ?? []), ...(bound.scans ?? [])] },
		question,
		setting,
		answering,
	);
	if (question.dry_run) {
		return {
			kind: "ai_sessions",
			results: null,
			meta: aiMeta(setting.zone, window, estimate, [], [first.sql, bound.sql]),
		};
	}
	const paged = await runCached(pageOf, window, question.refresh === true, answering);
	const found = paged.result.rows;
	const page = found.slice(0, asked.limit);
	const reads: Read[] = [paged.result];
	const sql = [paged.plan.sql];
	const tools = new Map<string, Set<string>>();
	if (page.length > 0) {
		const between = {
			from: Math.min(...page.map((row) => readTime(row.first_seen) ?? 0)),
			to: Math.max(...page.map((row) => readTime(row.last_seen) ?? 0)),
		};
		const sessions = page.map((row) => String(row.ai_session_id));
		const told = await runCached(
			(given) => aiSessionToolsQuery({ ...scope, sessions, between }, given),
			window,
			question.refresh === true,
			answering,
		);
		reads.push(told.result);
		sql.push(told.plan.sql);
		for (const row of told.result.rows) {
			const session = String(row.ai_session_id);
			const own = tools.get(session) ?? new Set<string>();
			for (const tool of String(row.tools_called ?? "").split(",")) if (tool !== "") own.add(tool);
			tools.set(session, own);
		}
	}
	const last = page[page.length - 1];
	return {
		kind: "ai_sessions",
		results: {
			sessions: page.map((row) => ({
				ai_session_id: String(row.ai_session_id),
				distinct_id:
					row.distinct_id === null || row.distinct_id === undefined
						? null
						: String(row.distinct_id),
				traces: count(row.traces),
				spans: count(row.spans),
				generations: count(row.generations),
				embeddings: count(row.embeddings),
				errors: count(row.errors),
				tools: [...(tools.get(String(row.ai_session_id)) ?? [])].sort(compareText),
				total_cost: numberOrNull(row.total_cost),
				total_latency: count(row.total_latency),
				first_seen: setting.zone.iso(readTime(row.first_seen) ?? 0),
				last_seen: setting.zone.iso(readTime(row.last_seen) ?? 0),
			})),
			next_cursor:
				found.length > asked.limit && last
					? aggregateCursor("ai_sessions", asked.q, window, asked.order_by, last, "ai_session_id")
					: null,
		},
		meta: aiMeta(setting.zone, window, estimate, reads, sql),
	};
}

export async function askAiUsers(question: AiUsersQuestion, answering: Answering) {
	const asked = await aggregatePage(question, "ai_users", answering);
	const { setting, window } = asked;
	const pageOf = (given: BuildOptions) =>
		aiUsersQuery(
			{
				window,
				person_properties: setting.person_properties,
				...(setting.filters ? { where: setting.filters } : {}),
				order_by: asked.order_by,
				direction: asked.direction,
				limit: asked.limit,
				...(asked.after ? { after: asked.after } : {}),
			},
			given,
		);
	const first = await lateBuilt(pageOf, buildOf(answering), answering.late_index);
	const estimate = await priced(first, question, setting, answering);
	if (question.dry_run) {
		return {
			kind: "ai_users",
			results: null,
			meta: aiMeta(setting.zone, window, estimate, [], [first.sql]),
		};
	}
	const paged = await runCached(pageOf, window, question.refresh === true, answering);
	const found = paged.result.rows;
	const page = found.slice(0, asked.limit);
	const last = page[page.length - 1];
	return {
		kind: "ai_users",
		results: {
			users: page.map((row) => ({
				distinct_id: String(row.distinct_id),
				person_id:
					row.person_id === null || row.person_id === undefined ? null : String(row.person_id),
				traces: count(row.traces),
				generations: count(row.generations),
				errors: count(row.errors),
				total_cost: numberOrNull(row.total_cost),
				first_seen: setting.zone.iso(readTime(row.first_seen) ?? 0),
				last_seen: setting.zone.iso(readTime(row.last_seen) ?? 0),
			})),
			next_cursor:
				found.length > asked.limit && last
					? aggregateCursor("ai_users", asked.q, window, asked.order_by, last, "distinct_id")
					: null,
		},
		meta: aiMeta(setting.zone, window, estimate, [paged.result], [paged.plan.sql]),
	};
}
