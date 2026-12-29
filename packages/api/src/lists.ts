/**
 * The lists, a page at a time: `events`, `persons` and `recordings` (API.md
 * §5.6, §5.7, §5.8, §3.7).
 *
 * ## Pages
 *
 * A page is `limit` rows, 100 unless asked, 50,000 at most, and a cursor on
 * its last row for the next: R2 SQL refuses `OFFSET`, and a page read after
 * the last row reads only its window, which rows arriving meanwhile cannot
 * shift. A cursor holds the window
 * the first page read, so the pages after it read the same one, and a
 * fingerprint of the question, so it serves no other.
 *
 * ## Streamed
 *
 * A page of whole events can be tens of megabytes — 1.2 KB each, measured —
 * and a Worker has 128 MB. So a page is never held: R2 SQL's answer is read
 * a row at a time (`RowReader`) and each row written straight into the
 * response. What it read is known only at the end, so `meta` comes after
 * `results`; and a page that fails part way can no longer change its status,
 * so it ends with `error` in place of `meta`.
 */

import {
	type FilterNode,
	type ActorRows,
	actorsPlan,
	AnswerError,
	CachedEngine,
	type MatchedEvent,
	matchedEvents,
	QUANTIZE_MS,
	type QueryCache,
	breakdownValue,
	type BuildOptions,
	AUTOCAPTURE,
	type CorrelationCell,
	correlationActorRows,
	funnelActorRows,
	type FunnelCell,
	funnelPeriods,
	LIFECYCLE_STATUSES,
	lifecycleActorRows,
	lifecyclePeriods,
	journeysActorRows,
	pathsActorRows,
	bracketSpans,
	retentionActorRows,
	type RetentionCell,
	retentionPeriods,
	stickinessActorRows,
	stickinessPeriods,
	trendActorRows,
	type TrendCell,
	trendPeriods,
	DEFAULT_EVENT_COLUMNS,
	type EventColumn,
	eventColumnOf,
	eventsList,
	type Estimate,
	filterProperties,
	lateBuilt,
	microsAnswer,
	personsList,
	type QueryPlan,
	perLine,
	readPropertyFilter,
	type RecordingCondition,
	type RecordingEntity,
	type RecordingFilter,
	recordingsList,
	streamOf,
	type TimeWindow,
	VISITED_PAGE_OPERATORS,
	type VisitedPage,
} from "@plovent/query";
import { EVENTS_VIEW, personKeyFor } from "@plovent/schema";
import { actionNamed, withAction } from "./actions.ts";
import { invalid, notConfigured, notImplemented } from "./errors.ts";
import { nulIn } from "./nul.ts";
import { uuidOf } from "./surveys.ts";
import { readable, readFilters, readOwnFilters } from "./filters.ts";
import {
	type Answering,
	buildOf,
	engineError,
	funnelCorrelationOf,
	funnelOf,
	lifecycleOf,
	pathsOf,
	priced,
	retentionOf,
	type Setting,
	settingOf,
	stickinessOf,
	trendOf,
} from "./question.ts";
import {
	type ActorsQuestion,
	type EventsQuestion,
	type FunnelQuestion,
	type FunnelCorrelationQuestion,
	type LifecycleQuestion,
	PAGE,
	type PathsQuestion,
	type PathsV1Question,
	type PersonsQuestion,
	type RecordingsQuestion,
	type RetentionQuestion,
	type StickinessQuestion,
	type TrendQuestion,
} from "./schema.ts";
import { journeyElementOf, journeysOf } from "./journeys.ts";
import { readTime, windowOf } from "./time.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What a cursor holds: whose it is, the window the pages read, and the last row. */
export interface Cursor {
	k:
		| "events"
		| "persons"
		| "recordings"
		| "actors"
		| "logs"
		| "spans"
		| "traces"
		| "ai_traces"
		| "ai_sessions"
		| "ai_users"
		| "ai_evaluation_runs";
	/** When the first page was asked, epoch ms: the pages after it open the number it did. */
	n?: number;
	/** The question's fingerprint: a cursor is good only for the question that made it. */
	q: string;
	/** The window the first page read, epoch ms, which every page after reads too. */
	w: [number, number] | null;
	/**
	 * The last row: events' time, id and arrival; persons' time, or null, and
	 * id; recordings' value of their order, and session id.
	 */
	a: Array<string | number | null>;
}

export function encodeCursor(cursor: Cursor): string {
	const bytes = new TextEncoder().encode(JSON.stringify(cursor));
	let text = "";
	for (const byte of bytes) text += String.fromCharCode(byte);
	return btoa(text).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function decodeCursor(text: string, kind: Cursor["k"], question: string): Cursor {
	let cursor: Cursor;
	try {
		const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
		const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
		cursor = JSON.parse(new TextDecoder().decode(bytes)) as Cursor;
	} catch {
		throw invalid("invalid_value", "`cursor` is not one this API made", "cursor");
	}
	if (cursor?.k !== kind || cursor.q !== question || !Array.isArray(cursor.a)) {
		throw invalid(
			"invalid_value",
			"`cursor` belongs to another question: ask the next page with the same question as the first",
			"cursor",
		);
	}
	// Its last row's values go into the next page's SQL: none with a NUL, as nothing sent does (§3.6).
	if (nulIn(cursor.a) !== null) {
		throw invalid(
			"invalid_value",
			"`cursor` holds a NUL character (U+0000), which nothing sent here may hold",
			"cursor",
		);
	}
	return cursor;
}

/** Keys in order, at every depth: the same question written twice is the same text. */
function canonical(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonical);
	if (value !== null && typeof value === "object") {
		return Object.fromEntries(
			Object.keys(value)
				.sort()
				.map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
		);
	}
	return value;
}

/** The question, less what may differ from page to page. */
export async function fingerprint(question: Record<string, unknown>): Promise<string> {
	const { cursor: _c, limit: _l, dry_run: _d, max_bytes: _m, ...rest } = question;
	const bytes = new TextEncoder().encode(JSON.stringify(canonical(rest)));
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
	return Array.from(digest.slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** A time from the engine, as RFC 3339 to the millisecond; null for none. */
function iso(value: unknown): string | null {
	const at = readTime(value);
	return at === null ? null : new Date(at).toISOString();
}

function epoch(value: unknown): number {
	const at = readTime(value);
	if (at === null) throw new Error(`not a time: ${String(value).slice(0, 40)}`);
	return at;
}

/** A JSON column's text as the object it holds; what is not JSON, as it is. */
/** The events columns that hold JSON text, answered as the JSON. */
const JSON_COLUMNS = new Set<string>(
	EVENTS_VIEW.filter((column) => column.type === "json").map((column) => column.name),
);

function parsed(value: unknown): unknown {
	if (typeof value !== "string") return value ?? null;
	try {
		return JSON.parse(value) as unknown;
	} catch {
		return value;
	}
}

export interface Page {
	kind: Cursor["k"];
	/** Where the rows go in the answer: `results.rows`, `.persons`, `.recordings`, `.actors`, `.logs` or `.spans`. */
	field: "rows" | "persons" | "recordings" | "actors" | "logs" | "spans";
	/** The first page's now, which a cursor keeps. */
	pinned?: number;
	/** `results`' other fields, written before the rows. */
	head: Record<string, unknown>;
	plan: QueryPlan;
	limit: number;
	window: TimeWindow | null;
	/** A window to the microsecond, epoch microseconds, as logs read one: in `meta` and the cursor. */
	exact?: { from: number; to: number };
	/** One row as the answer shows it. */
	shown(row: Record<string, unknown>): unknown;
	/**
	 * Read what a batch of rows needs before they are shown, such as which
	 * of their sessions were recorded: a few hundred rows at a time.
	 */
	prepare?(rows: readonly Record<string, unknown>[]): Promise<void>;
	/** The next page's cursor, from this one's last row. */
	after(row: Record<string, unknown>): Cursor["a"];
	/** Whether a row is the one shown before it again, stored twice: shown once. */
	same?(shown: Record<string, unknown>, next: Record<string, unknown>): boolean;
	question: string;
	setting: Setting;
	estimate: Estimate | null;
	/**
	 * Answered from the location's cache where the deployment keeps one, as
	 * questions' answers are (`CachedEngine`): the page held whole, so only
	 * one of at most `CACHED_PAGE` rows. `refresh` asks the engine again.
	 */
	cache?: { refresh: boolean; ttl_seconds: number };
}

/** The most rows a page may have to be kept in the location's cache: it is held whole. */
const CACHED_PAGE = 1_000;

/** Rows taken from the engine for each write, and each `prepare`. */
const BATCH = 256;

/** An engine that answers from the location's cache, as `runChosen`'s does. */
function cachedEngine(
	answering: Answering,
	cache: QueryCache,
	options: { refresh: boolean; ttl_seconds?: number },
): CachedEngine {
	return new CachedEngine(answering.engine, cache, {
		bypass: options.refresh,
		verify_fraction: answering.verify_fraction ?? 0,
		...(answering.random ? { random: answering.random } : {}),
		...(answering.waitUntil ? { waitUntil: answering.waitUntil } : {}),
		...(options.ttl_seconds === undefined
			? {}
			: {
					settled_ttl_seconds: options.ttl_seconds,
					live_ttl_seconds: Math.min(options.ttl_seconds, 300),
				}),
		now: answering.now,
	});
}

/** `meta`, as the questions answer it. */
function metaOf(
	page: Page,
	read: { scanned_bytes?: number; files_scanned?: number; cached?: boolean },
) {
	return {
		...(page.exact
			? { window: { from: microsAnswer(page.exact.from), to: microsAnswer(page.exact.to) } }
			: page.window
				? {
						window: {
							from: page.setting.zone.iso(page.window.from.getTime()),
							to: page.setting.zone.iso(page.window.to.getTime()),
						},
					}
				: {}),
		timezone: page.setting.zone.name,
		source: "raw",
		cached: read.cached === true,
		...(read.scanned_bytes === undefined ? {} : { scanned_bytes: read.scanned_bytes }),
		...(read.files_scanned === undefined ? {} : { files_scanned: read.files_scanned }),
		...(page.estimate
			? {
					estimate: {
						bytes: page.estimate.bytes,
						billed_bytes: page.estimate.billed_bytes,
						cost_usd: page.estimate.cost_usd,
						files: page.estimate.files,
					},
				}
			: {}),
		sql: page.plan.sql,
	};
}

/**
 * A page, written as R2 SQL answers it: the head, each row as it comes, and
 * the cursor and `meta` once the rows are done. The plan asks one row more
 * than the page, which says there is a next page and is not shown.
 */
export async function streamed(page: Page, answering: Answering): Promise<Response> {
	let answer: Awaited<ReturnType<typeof streamOf>>;
	// A page from the cache read nothing, and is charged nothing.
	let cached = false;
	try {
		if (page.cache && answering.cache && page.limit <= CACHED_PAGE) {
			const result = await cachedEngine(answering, answering.cache, page.cache).run(page.plan);
			cached = result.cached === true;
			answer = {
				rows: (async function* () {
					yield* result.rows;
				})(),
				tail: () =>
					cached
						? {}
						: {
								...(result.scanned_bytes === undefined
									? {}
									: { scanned_bytes: result.scanned_bytes }),
								...(result.files_scanned === undefined
									? {}
									: { files_scanned: result.files_scanned }),
							},
			};
		} else answer = await streamOf(answering.engine, page.plan);
	} catch (error) {
		throw engineError(error);
	}
	const rows = answer.rows[Symbol.asyncIterator]();
	const encoder = new TextEncoder();
	const head = JSON.stringify({ kind: page.kind, results: { ...page.head, [page.field]: [] } });
	// Everything before the rows' closing bracket.
	const open = head.slice(0, head.lastIndexOf("]}}"));
	// Rows taken for the page, and written out.
	let shown = 0;
	let written = 0;
	let last: Record<string, unknown> | null = null;
	let more = false;
	let started = false;
	const body = new ReadableStream<Uint8Array>({
		async pull(controller) {
			// Rows written since the last enqueue, sent before the error if one comes.
			let out = "";
			try {
				if (!started) {
					started = true;
					controller.enqueue(encoder.encode(open));
					return;
				}
				// A few hundred rows a write: one each would spend the page on writes.
				const batch: Record<string, unknown>[] = [];
				let done = false;
				for (let i = 0; i < BATCH; i++) {
					const next = await rows.next();
					if (next.done) {
						done = true;
						break;
					}
					if (last && page.same?.(last, next.value)) continue;
					if (shown === page.limit) {
						more = true;
						continue;
					}
					// Written as it comes, unless the batch is read for first.
					if (page.prepare) batch.push(next.value);
					else {
						out += (written > 0 ? "," : "") + JSON.stringify(page.shown(next.value));
						written++;
					}
					last = next.value;
					shown++;
				}
				if (page.prepare && batch.length > 0) {
					await page.prepare(batch);
					for (const row of batch) {
						out += (written > 0 ? "," : "") + JSON.stringify(page.shown(row));
						written++;
					}
				}
				if (done) {
					const read = answer.tail();
					const charged = read.scanned_bytes ?? 0;
					if (answering.meter && charged > 0) answering.meter.charge(charged);
					const cursor =
						more && last
							? encodeCursor({
									k: page.kind,
									q: page.question,
									...(page.pinned === undefined ? {} : { n: page.pinned }),
									w: page.exact
										? [page.exact.from, page.exact.to]
										: page.window
											? [page.window.from.getTime(), page.window.to.getTime()]
											: null,
									a: page.after(last),
								})
							: null;
					out += `],"next_cursor":${JSON.stringify(cursor)}},"meta":${JSON.stringify(metaOf(page, { ...read, cached }))}}`;
					controller.enqueue(encoder.encode(out));
					controller.close();
					return;
				}
				controller.enqueue(encoder.encode(out));
			} catch (error) {
				// Too late for a status: the page says it stopped, and why.
				console.error("a page failed part way", error instanceof Error ? error.name : "error");
				const detail = error instanceof Error ? error.message.slice(0, 300) : "the engine failed";
				controller.enqueue(
					encoder.encode(
						`${out}],"next_cursor":null},"error":${JSON.stringify({ type: "server_error", code: "engine_failed", detail })}}`,
					),
				);
				controller.close();
			}
		},
		async cancel() {
			await rows.return?.();
		},
	});
	return new Response(body, { headers: { "content-type": "application/json" } });
}

export function dryRun(page: Page): Response {
	return new Response(JSON.stringify({ kind: page.kind, results: null, meta: metaOf(page, {}) }), {
		headers: { "content-type": "application/json" },
	});
}

/**
 * An issue's occurrences as a filter (§5.22): the events whose fingerprint
 * a merge or a split moved into it, and those ingestion linked to it whose
 * fingerprint no move took away.
 */
export function issueFilter(raw: string, answering: Answering): FilterNode {
	const issue = uuidOf(raw);
	if (!issue) throw invalid("invalid_value", "`issue` must be an issue's id, a UUID", "issue");
	const state = answering.issueState;
	if (!state) {
		throw notConfigured(
			"error tracking needs the ISSUES Durable Object, which this deployment has not bound",
		);
	}
	const movedIn = state.moved.filter((one) => one.issue_id === issue).map((one) => one.fingerprint);
	const moved = state.moved.map((one) => one.fingerprint);
	const linked: FilterNode = {
		all: [
			{ type: "event", key: "$exception_issue_id", operator: "exact", value: [issue] },
			...(moved.length > 0
				? [
						{
							type: "event",
							key: "$exception_fingerprint",
							operator: "is_not",
							value: moved,
						} as FilterNode,
					]
				: []),
		] as FilterNode[],
	};
	if (movedIn.length === 0) return linked;
	return {
		any: [
			linked,
			{
				type: "event",
				key: "$exception_fingerprint",
				operator: "exact",
				value: movedIn,
			} as FilterNode,
		],
	};
}

/** `events`: rows of the events table, newest first unless asked. */
export async function askEvents(question: EventsQuestion, answering: Answering): Promise<Response> {
	const setting = settingOf(question, answering);
	const limit = question.limit ?? PAGE.default;
	const q = await fingerprint(question as unknown as Record<string, unknown>);
	const cursor = question.cursor ? decodeCursor(question.cursor, "events", q) : null;
	const window = cursor?.w
		? { from: new Date(cursor.w[0]), to: new Date(cursor.w[1]) }
		: windowOf(question.window, "-24h", setting.clock);
	const names = question.columns ?? DEFAULT_EVENT_COLUMNS;
	const columns = names.map((text, i): EventColumn => {
		const column = eventColumnOf(text);
		if (!column) {
			throw invalid(
				"invalid_value",
				`\`${text}\` is not a column of \`events\`: name one, such as \`timestamp\`, or a property, such as \`properties.$browser\``,
				`columns[${i}]`,
			);
		}
		return column;
	});
	let personKey: string | undefined;
	if (question.person_id !== undefined) {
		if (!UUID.test(question.person_id)) {
			throw invalid("invalid_value", "`person_id` must be a person's id, a UUID", "person_id");
		}
		// Merged away, their events are the person's they were merged into.
		const now = answering.people ? await answering.people.byId(question.person_id) : null;
		personKey = personKeyFor(now?.id ?? question.person_id.toLowerCase());
	}
	// An action is a filter on every event; with no `event`, its steps' events are the names read.
	const named =
		question.action === undefined
			? undefined
			: actionNamed(question.action, "action", setting.clock, setting.actions, setting.context);
	const { filters: asked } = named
		? withAction(named, setting.filters)
		: { filters: setting.filters };
	const inIssue = question.issue === undefined ? undefined : issueFilter(question.issue, answering);
	const filters = inIssue ? (asked ? { all: [asked, inIssue] } : inIssue) : asked;
	const events =
		question.event === undefined
			? (named?.names ?? (inIssue ? ["$exception"] : undefined))
			: [question.event].flat();
	const order = question.order ?? "desc";
	const after = cursor
		? {
				timestamp: Number(cursor.a[0]),
				event_id: String(cursor.a[1]),
				ingested_at: Number(cursor.a[2]),
			}
		: undefined;
	const plan = await lateBuilt(
		(given) =>
			eventsList(
				{
					window,
					columns,
					order,
					limit,
					...(events ? { events } : {}),
					...(personKey ? { person_key: personKey } : {}),
					...(question.distinct_id === undefined ? {} : { distinct_id: question.distinct_id }),
					...(filters ? { filters } : {}),
					...(after ? { after } : {}),
					person_properties: setting.person_properties,
				},
				given,
			),
		buildOf(answering),
		answering.late_index,
	);
	const estimate = await priced(plan, question, setting, answering);
	const page: Page = {
		kind: "events",
		field: "rows",
		head: { columns: names },
		plan,
		limit,
		window,
		question: q,
		setting,
		estimate,
		shown: (row) =>
			columns.map((column, i) => {
				const value = row[`c${i}`];
				if (value === null || value === undefined) return null;
				if (column.kind === "column") {
					if (column.name === "timestamp" || column.name === "created_at") return iso(value);
					if (JSON_COLUMNS.has(column.name)) return parsed(value);
				}
				return value;
			}),
		after: (row) => [epoch(row.__ts), String(row.__id), epoch(row.__at)],
	};
	return question.dry_run ? dryRun(page) : streamed(page, answering);
}

/** `persons`: people as they are now, newest first. */
export async function askPersons(
	question: PersonsQuestion,
	answering: Answering,
): Promise<Response> {
	// PostHog's persons list takes the project's person and cohort test account filters alone.
	const setting = settingOf({ ...question, person_properties: "current" }, answering, false, [
		"person",
		"cohort",
	]);
	if (setting.filters && filterProperties(setting.filters).some((p) => p.type !== "person")) {
		throw invalid(
			"invalid_value",
			"a persons list filters on person properties, as people are now",
			"filters",
		);
	}
	const limit = question.limit ?? PAGE.default;
	const q = await fingerprint(question as unknown as Record<string, unknown>);
	const cursor = question.cursor ? decodeCursor(question.cursor, "persons", q) : null;
	const window = cursor
		? cursor.w
			? { from: new Date(cursor.w[0]), to: new Date(cursor.w[1]) }
			: null
		: question.window
			? windowOf(question.window, "-7d", setting.clock)
			: null;
	const order = question.order ?? "created_at";
	const plan = await lateBuilt(
		(given) =>
			personsList(
				{
					order,
					limit,
					...(setting.filters ? { filters: setting.filters } : {}),
					...(question.search ? { search: question.search } : {}),
					...(window ? { window } : {}),
					...(cursor
						? {
								after: {
									at: cursor.a[0] === null ? null : Number(cursor.a[0]),
									id: String(cursor.a[1]),
								},
							}
						: {}),
				},
				given,
			),
		buildOf(answering),
		answering.late_index,
	);
	const estimate = await priced(plan, question, setting, answering);
	const page: Page = {
		kind: "persons",
		field: "persons",
		head: {},
		plan,
		limit,
		window,
		question: q,
		setting,
		estimate,
		shown: (row) => ({
			id: row.id,
			properties: parsed(row.properties),
			created_at: iso(row.created_at),
			is_identified: row.is_identified === true || row.is_identified === "true",
			last_seen_at: iso(row.last_seen_at),
		}),
		after: (row) => {
			const at = readTime(row[order]);
			return [at, String(row.id)];
		},
	};
	return question.dry_run ? dryRun(page) : streamed(page, answering);
}

const DAY_MS = 86_400_000;

/** A recording is ongoing while a block arrived in the last five minutes, as in PostHog. */
const ONGOING_MS = 5 * 60_000;

/** A number the engine may give as text: DuckDB gives a sum as a HUGEINT's. */
const count = (value: unknown) => Number(value ?? 0);

/**
 * A recording as the API shows one: PostHog's fields, from its list's row,
 * and where the deployment has a player, `player_url`, where a person
 * watches it. Shared by the list and `GET /v0/recordings/{id}`.
 */
export function recordingJson(
	row: Record<string, unknown>,
	now: number,
	player?: (session: string) => string,
): Record<string, unknown> {
	const start = epoch(row.start_time);
	const retention = count(row.retention_period_days);
	const expiry = Math.floor(start / DAY_MS) * DAY_MS + retention * DAY_MS;
	const url = row.first_url === null || row.first_url === undefined ? null : String(row.first_url);
	return {
		id: row.session_id,
		distinct_id: row.distinct_id,
		start_time: iso(row.start_time),
		end_time: iso(row.end_time),
		recording_duration: count(row.duration),
		active_seconds: count(row.active_seconds),
		inactive_seconds: count(row.inactive_seconds),
		click_count: count(row.click_count),
		keypress_count: count(row.keypress_count),
		mouse_activity_count: count(row.mouse_activity_count),
		console_log_count: count(row.console_log_count),
		console_warn_count: count(row.console_warn_count),
		console_error_count: count(row.console_error_count),
		start_url: url === null ? null : url.slice(0, 512),
		activity_score: count(row.activity_score),
		snapshot_source: row.snapshot_source ?? "web",
		snapshot_library: row.snapshot_library ?? null,
		total_size: count(row.size),
		event_count: count(row.event_count),
		retention_period_days: retention,
		expiry_time: new Date(expiry).toISOString(),
		// Days crossed, as ClickHouse's dateDiff('DAY', …) counts them.
		recording_ttl: Math.floor(expiry / DAY_MS) - Math.floor(now / DAY_MS),
		ongoing: epoch(row.arrived) >= now - ONGOING_MS,
		...(player ? { player_url: player(String(row.session_id)) } : {}),
	};
}

/** A recording filter on a session's sums or source, checked: its value of the kind it compares. */
function checkRecordingFilter(filter: RecordingFilter, attr: string): RecordingFilter {
	const text = filter.key === "snapshot_source";
	if (
		text !== (typeof filter.value === "string") ||
		(text && !["exact", "is_not"].includes(filter.operator))
	) {
		throw invalid(
			"invalid_value",
			text
				? "`snapshot_source` is compared with `exact` or `is_not` to `web` or `mobile`"
				: `\`${filter.key}\` is compared to a number`,
			attr,
		);
	}
	return filter;
}

type RecordingsFilter = NonNullable<RecordingsQuestion["filters"]>[number];
type RecordingInput = Extract<RecordingsFilter, { type: "recording" }>;

/**
 * A `recording` filter among `filters`, read: `visited_page` by the text
 * operators, a page compared a page at a time; or a session's sums or
 * source, as `having_predicates` takes them, with one value.
 */
function recordingConditionOf(
	filter: RecordingInput,
	attr: string,
	clock: Setting["clock"],
): RecordingCondition {
	const operator = filter.operator ?? "exact";
	if (filter.key === "visited_page") {
		if (!(VISITED_PAGE_OPERATORS as readonly string[]).includes(operator)) {
			throw invalid(
				"invalid_value",
				`\`visited_page\` compares a page's URL as text: by ${VISITED_PAGE_OPERATORS.map((one) => `\`${one}\``).join(", ")}`,
				`${attr}.operator`,
			);
		}
		const read = readable(() =>
			readPropertyFilter(
				{ type: "event", key: "visited_page", operator, value: filter.value ?? null },
				attr,
				clock,
			),
		);
		if (!("value" in read))
			return { kind: "visited_page", page: { operator: read.operator } as VisitedPage };
		const value = read.value as string[];
		if (read.operator === "regex" || read.operator === "not_regex") {
			for (const [i, pattern] of value.entries()) {
				try {
					// As Basin SQL tests it, a page at a time (`@plovent/query`'s `lines.ts`).
					perLine(pattern);
				} catch (error) {
					const at = Array.isArray(filter.value) ? `${attr}.value[${i}]` : `${attr}.value`;
					throw invalid(
						"invalid_value",
						`\`${at}\` cannot be matched page by page here: ${(error as Error).message}`,
						at,
					);
				}
			}
		}
		return { kind: "visited_page", page: { operator: read.operator, value } as VisitedPage };
	}
	const value = Array.isArray(filter.value)
		? filter.value.length === 1
			? filter.value[0]
			: undefined
		: filter.value;
	if (value === undefined || typeof value === "boolean") {
		throw invalid("invalid_value", `\`${filter.key}\` takes one value`, `${attr}.value`);
	}
	if (!["gt", "gte", "lt", "lte", "exact", "is_not"].includes(operator)) {
		throw invalid(
			"invalid_value",
			`\`${filter.key}\` is compared by \`gt\`, \`gte\`, \`lt\`, \`lte\`, \`exact\` or \`is_not\``,
			`${attr}.operator`,
		);
	}
	return {
		kind: "sum",
		filter: checkRecordingFilter(
			{
				key: filter.key as RecordingFilter["key"],
				operator: operator as RecordingFilter["operator"],
				value,
			},
			attr,
		),
	};
}

/** Stands in for a `recording` filter while the rest are read: it is read apart. */
const RECORDING_PLACE = { type: "event" as const, key: "$recording", operator: "is_set" as const };

/**
 * A recordings question's `filters`, each read as a question's filters are,
 * a session property among them, and the recording's own apart: by their
 * place in the list, so an error names theirs.
 */
function recordingsFiltersOf(
	filters: readonly RecordingsFilter[] | undefined,
	setting: Setting,
): { properties: FilterNode[]; conditions: RecordingCondition[] } {
	if (!filters?.length) return { properties: [], conditions: [] };
	const read = readFilters(
		filters.map((filter) => (filter.type === "recording" ? RECORDING_PLACE : filter)) as Parameters<
			typeof readFilters
		>[0],
		"filters",
		setting.clock,
		{ ...setting.context, sessions: true },
	) as FilterNode;
	const nodes = filters.length === 1 ? [read] : (read as { all: FilterNode[] }).all;
	const properties: FilterNode[] = [];
	const conditions: RecordingCondition[] = [];
	for (const [i, filter] of filters.entries()) {
		if (filter.type === "recording") {
			conditions.push(recordingConditionOf(filter, `filters[${i}]`, setting.clock));
		} else properties.push(nodes[i] as FilterNode);
	}
	return { properties, conditions };
}

/**
 * The project's test account filters, each as it is matched: as PostHog's
 * `filter_test_accounts` reads them for its recordings list, its session
 * properties among them.
 */
function testAccountFilters(question: RecordingsQuestion, answering: Answering): FilterNode[] {
	const tests = settingOf(
		{
			timezone: question.timezone,
			max_bytes: question.max_bytes,
			filter_test_accounts: true,
			person_properties: "current",
		},
		answering,
		true,
	).filters;
	if (tests === undefined) return [];
	return "all" in tests ? tests.all : [tests];
}

/** `recordings`: sessions recorded, a row each, newest first unless asked (REPLAY.md §5). */
export async function askRecordings(
	question: RecordingsQuestion,
	answering: Answering,
): Promise<Response> {
	// Its filters are read below, each matched as its kind is.
	const { filters: asked, filter_test_accounts: tested, ...rest } = question;
	const setting = settingOf({ ...rest, person_properties: "current" }, answering);
	const limit = question.limit ?? PAGE.default;
	const q = await fingerprint(question as unknown as Record<string, unknown>);
	const cursor = question.cursor ? decodeCursor(question.cursor, "recordings", q) : null;
	const window = cursor?.w
		? { from: new Date(cursor.w[0]), to: new Date(cursor.w[1]) }
		: windowOf(question.window, "-3d", setting.clock);
	let personKey: string | undefined;
	if (question.person_id !== undefined) {
		if (!UUID.test(question.person_id)) {
			throw invalid("invalid_value", "`person_id` must be a person's id, a UUID", "person_id");
		}
		const now = answering.people ? await answering.people.byId(question.person_id) : null;
		personKey = personKeyFor(now?.id ?? question.person_id.toLowerCase());
	}
	for (const [i, filter] of (question.having_predicates ?? []).entries()) {
		checkRecordingFilter(filter, `having_predicates[${i}]`);
	}
	// PostHog's events and actions entities, each with its own filters.
	const names = (question.events ?? []).filter((event) => typeof event === "string");
	const entities: RecordingEntity[] = [
		...(question.events ?? []).flatMap((event, i) => {
			if (typeof event === "string") return [];
			const own = readOwnFilters(event, `events[${i}]`, setting.clock, setting.context);
			return [{ event: event.event, ...(own ? { filters: own } : {}) }];
		}),
		...(question.actions ?? []).map((entity, i) => {
			const { action } = actionNamed(
				entity.action,
				`actions[${i}].action`,
				setting.clock,
				setting.actions,
				setting.context,
			);
			const own = readOwnFilters(entity, `actions[${i}]`, setting.clock, setting.context);
			return { event: null, ...(action ? { action } : {}), ...(own ? { filters: own } : {}) };
		}),
	];
	const { properties, conditions } = recordingsFiltersOf(asked, setting);
	const testAccounts = tested ? testAccountFilters(question, answering) : [];
	// PostHog's `log_entry` filters, on a console line's level and message.
	const consoleLogs = (question.console_log_filters ?? []).map((filter, i) =>
		readable(() =>
			readPropertyFilter(
				{ ...filter, type: "log_entry" },
				`console_log_filters[${i}]`,
				setting.clock,
			),
		),
	);
	const order = question.order ?? "start_time";
	const direction = question.order_direction ?? "desc";
	const now = answering.now();
	const plan = await lateBuilt(
		(given) =>
			recordingsList(
				{
					window,
					now,
					order,
					direction,
					limit,
					...(question.session_ids ? { session_ids: question.session_ids } : {}),
					...(question.distinct_ids ? { distinct_ids: question.distinct_ids } : {}),
					...(personKey ? { person_key: personKey } : {}),
					...(names.length ? { events: names } : {}),
					...(entities.length ? { entities } : {}),
					...(properties.length ? { properties } : {}),
					...(conditions.length ? { conditions } : {}),
					...(testAccounts.length ? { test_accounts: testAccounts } : {}),
					...(consoleLogs.length
						? {
								console_logs: {
									filters: consoleLogs,
									bounded: question.window?.to !== undefined,
								},
							}
						: {}),
					...(question.operand ? { operand: question.operand } : {}),
					...(question.having_predicates ? { filters: question.having_predicates } : {}),
					...(question.exposure ? { exposure: question.exposure } : {}),
					...(cursor
						? { after: { value: Number(cursor.a[0]), session_id: String(cursor.a[1]) } }
						: {}),
				},
				given,
			),
		buildOf(answering),
		answering.late_index,
	);
	const estimate = await priced(plan, question, setting, answering);
	const page: Page = {
		kind: "recordings",
		field: "recordings",
		head: {},
		plan,
		limit,
		window,
		question: q,
		setting,
		estimate,
		shown: (row) => recordingJson(row, now, answering.player),
		after: (row) => [
			order === "start_time" ? epoch(row.start_time) : count(row[order]),
			String(row.session_id),
		],
	};
	return question.dry_run ? dryRun(page) : streamed(page, answering);
}

// ---------------------------------------------------------------------------
// `actors`: who is behind one of an insight's numbers (API.md §5.15).

/** A number opened: whose rows it counts, and over what. */
interface Opened {
	setting: Setting;
	window: TimeWindow;
	/** The group type its actors are, where they are groups. */
	group?: string;
	/** Where its actors are an expression's values: sessions, with their person, or other values. */
	by?: "session" | "value";
	/**
	 * The rows its number counts; with `include_recordings`, each actor's
	 * events with them (`ActorRows.matched`), listed by the page's one query.
	 */
	rows(given: BuildOptions): ActorRows;
}

/** The selectors each kind of question takes; any other given is refused, naming it. */
const SELECTORS: Record<string, ReadonlyArray<keyof ActorsQuestion>> = {
	trend: ["series", "period", "breakdown", "other", "previous"],
	stickiness: ["series", "intervals", "previous"],
	lifecycle: ["period", "status"],
	retention: ["cohort", "interval", "breakdown", "other"],
	funnel: ["step", "dropped", "period", "breakdown", "other", "previous"],
	funnel_correlation: ["correlation", "converted"],
	paths: ["element"],
	paths_v1: ["source", "target"],
};
const ALL_SELECTORS: ReadonlyArray<keyof ActorsQuestion> = [
	"series",
	"period",
	"breakdown",
	"other",
	"previous",
	"status",
	"intervals",
	"step",
	"dropped",
	"cohort",
	"interval",
	"source",
	"target",
	"element",
	"correlation",
	"converted",
];

export async function askActors(question: ActorsQuestion, answering: Answering): Promise<Response> {
	const limit = question.limit ?? PAGE.default;
	const q = await fingerprint(question as unknown as Record<string, unknown>);
	const cursor = question.cursor ? decodeCursor(question.cursor, "actors", q) : null;
	// A page after the first opens the number the first did, as of its now.
	const pinned = cursor?.n;
	const asking: Answering = pinned === undefined ? answering : { ...answering, now: () => pinned };
	const kind = question.question.kind;
	const takes = SELECTORS[kind] ?? [];
	for (const field of ALL_SELECTORS) {
		if (question[field] !== undefined && !takes.includes(field)) {
			throw invalid("invalid_value", `a ${kind}'s number is not opened by \`${field}\``, field);
		}
	}
	const recorded = question.include_recordings === true;
	if (
		recorded &&
		kind !== "trend" &&
		kind !== "funnel" &&
		kind !== "funnel_correlation" &&
		kind !== "paths" &&
		kind !== "paths_v1" &&
		kind !== "stickiness" &&
		kind !== "lifecycle"
	) {
		throw notImplemented(
			"Recordings are available for trends, stickiness, lifecycle, funnels, funnel correlations and paths.",
			"include_recordings",
		);
	}
	const source = question.question;
	const opened =
		source.kind === "trend"
			? await trendNumber(question, source, asking)
			: source.kind === "stickiness"
				? await stickinessNumber(question, source, asking)
				: source.kind === "lifecycle"
					? await lifecycleNumber(question, source, asking)
					: source.kind === "retention"
						? await retentionNumber(question, source, asking)
						: source.kind === "funnel"
							? await funnelNumber(question, source, asking)
							: source.kind === "funnel_correlation"
								? await correlationNumber(question, source, asking)
								: source.kind === "paths"
									? await journeysNumber(question, source, asking)
									: await pathsNumber(question, source, asking);
	const plan = await lateBuilt(
		(given) =>
			actorsPlan(
				opened.rows(given),
				{
					limit,
					...(cursor ? { after: { events: Number(cursor.a[0]), actor: String(cursor.a[1]) } } : {}),
				},
				given,
			),
		buildOf(asking),
		asking.late_index,
	);
	// With recordings, the lookup of which sessions were recorded, once for each
	// batch of rows the page shows, priced with it: over the recordings that
	// began from a day before the events the page reads to a day after.
	const lookups = recorded ? Math.ceil(limit / BATCH) : 0;
	const lookup =
		lookups > 0 ? await recordingsLookup(["-"], readWindow(plan, opened.window), asking) : null;
	const estimate = await priced(
		lookup && plan.scans && lookup.scans
			? {
					...plan,
					scans: [
						...plan.scans,
						...Array.from({ length: lookups }, () => lookup.scans ?? []).flat(),
					],
				}
			: plan,
		question,
		opened.setting,
		asking,
	);
	const group = opened.group;
	const by = opened.by;
	const person = (row: Record<string, unknown>) => ({
		id: row.id ?? null,
		properties: parsed(row.properties) ?? {},
		created_at: iso(row.created_at),
		is_identified: row.is_identified === true || row.is_identified === "true",
	});
	// With `include_recordings`, each batch's actors' matched events, as their rows
	// carry them, and which of their sessions were recorded, as PostHog's
	// `RecordingsHelper` keeps those with a recording not expired or deleted.
	let listed = new Map<string, MatchedEvent[]>();
	let recordedSessions = new Set<string>();
	const recordings = (row: Record<string, unknown>) =>
		recorded
			? {
					matched_recordings: matchedRecordings(
						listed.get(String(row.actor)) ?? [],
						recordedSessions,
						asking.player,
					),
				}
			: {};
	const page: Page = {
		kind: "actors",
		field: "actors",
		head: {},
		plan,
		limit,
		window: opened.window,
		question: q,
		setting: opened.setting,
		estimate,
		pinned: asking.now(),
		// Kept five minutes at most, so a person changed or deleted shows within them.
		cache: { refresh: source.refresh === true, ttl_seconds: 300 },
		...(recorded
			? {
					prepare: async (rows: readonly Record<string, unknown>[]) => {
						listed = new Map(rows.map((row) => [String(row.actor), matchedEvents(row)]));
						recordedSessions = await recordedOf(
							[...listed.values()].flat(),
							question,
							opened.setting,
							asking,
						);
					},
				}
			: {}),
		shown: (row) =>
			by === "session"
				? {
						type: "session",
						session_id: row.actor,
						person: row.id === null || row.id === undefined ? null : person(row),
						events: count(row.events),
						last_seen: iso(row.last_seen),
						...recordings(row),
					}
				: by === "value"
					? {
							type: "value",
							key: row.actor,
							events: count(row.events),
							last_seen: iso(row.last_seen),
							...recordings(row),
						}
					: group === undefined
						? {
								type: "person",
								id: row.id ?? null,
								properties: parsed(row.properties) ?? {},
								created_at: iso(row.created_at),
								is_identified: row.is_identified === true || row.is_identified === "true",
								events: count(row.events),
								last_seen: iso(row.last_seen),
								...recordings(row),
							}
						: {
								type: "group",
								group_type: group,
								key: row.actor,
								properties: parsed(row.properties) ?? {},
								created_at: iso(row.created_at),
								events: count(row.events),
								last_seen: iso(row.last_seen),
								...recordings(row),
							},
		after: (row) => [count(row.events), String(row.actor)],
	};
	return question.dry_run ? dryRun(page) : streamed(page, asking);
}

/**
 * The window a plan's events are read over, by when they arrived, where it
 * says: what its rows' matched events can fall in. Else the number's own.
 */
function readWindow(plan: QueryPlan, window: TimeWindow): TimeWindow {
	const read = (plan.scans ?? []).flatMap((scan) =>
		scan.table === "events" && scan.ingest ? [scan.ingest] : [],
	);
	if (read.length === 0) return window;
	return {
		from: new Date(Math.min(...read.map((one) => one.from.getTime()))),
		to: new Date(Math.max(...read.map((one) => one.to.getTime()))),
	};
}

/**
 * Which of some sessions have a recording neither expired nor deleted,
 * read as the recordings list reads them, among those that began from a day
 * before `around` to a day after. As of now to the next five minutes, as an
 * answer's window is quantized, so the same page asked again is the same
 * SQL and the location's cache can answer it: a recording that expires
 * within those minutes is left out.
 */
function recordingsLookup(
	sessions: readonly string[],
	around: TimeWindow,
	answering: Answering,
): Promise<QueryPlan> {
	const now = Math.ceil(answering.now() / QUANTIZE_MS) * QUANTIZE_MS;
	return lateBuilt(
		(given) =>
			recordingsList(
				{
					window: {
						from: new Date(around.from.getTime() - DAY_MS),
						to: new Date(around.to.getTime() + DAY_MS),
					},
					now,
					session_ids: [...sessions],
					order: "start_time",
					direction: "desc",
					limit: sessions.length,
				},
				given,
			),
		buildOf(answering),
		answering.late_index,
	);
}

/**
 * Which of some matched events' sessions were recorded: PostHog's
 * `RecordingsHelper` (`recordingsLookup`), around the events' times. Priced
 * and metered as the page is, and answered from the location's cache where
 * the deployment keeps one.
 */
async function recordedOf(
	events: readonly MatchedEvent[],
	question: ActorsQuestion,
	setting: Setting,
	answering: Answering,
): Promise<Set<string>> {
	const sessions = [...new Set(events.map((event) => event.session))];
	const times = events.map((event) => event.at);
	if (sessions.length === 0) return new Set();
	const plan = await recordingsLookup(
		sessions,
		{ from: new Date(Math.min(...times)), to: new Date(Math.max(...times)) },
		answering,
	);
	await priced(plan, question, setting, answering);
	try {
		const answer = answering.cache
			? await cachedEngine(answering, answering.cache, {
					refresh: question.question.refresh === true,
				}).run(plan)
			: await answering.engine.run(plan);
		if (answering.meter && answer.scanned_bytes && !answer.cached) {
			answering.meter.charge(answer.scanned_bytes);
		}
		return new Set(answer.rows.map((row) => String(row.session_id)));
	} catch (error) {
		throw engineError(new AnswerError(plan, error));
	}
}

/**
 * An actor's `matched_recordings`, as PostHog's `ActorsQueryRunner` lists
 * them: each recorded session of their matched events, with those events;
 * the latest session first, and its events latest first.
 */
function matchedRecordings(
	events: readonly MatchedEvent[],
	recorded: ReadonlySet<string>,
	player: Answering["player"],
) {
	const sessions = new Map<string, MatchedEvent[]>();
	const latest = [...events].sort(
		(a, b) => b.at - a.at || (a.uuid < b.uuid ? -1 : a.uuid > b.uuid ? 1 : 0),
	);
	for (const event of latest) {
		if (!recorded.has(event.session)) continue;
		sessions.set(event.session, [...(sessions.get(event.session) ?? []), event]);
	}
	return [...sessions].map(([session, of]) => ({
		session_id: session,
		events: of.map((event) => ({
			uuid: event.uuid,
			timestamp: new Date(event.at).toISOString(),
			window_id: event.window,
		})),
		...(player ? { player_url: player(session) } : {}),
	}));
}

/** A trend's number: a series, a period's — or the window's, for a total — and a breakdown's line. */
async function trendNumber(
	question: ActorsQuestion,
	source: TrendQuestion,
	answering: Answering,
): Promise<Opened> {
	const { setting, query, previous } = await trendOf(source, answering);
	if (question.previous && !previous) {
		throw invalid(
			"invalid_value",
			"`previous` opens the period before's number: the question compares with none",
			"previous",
		);
	}
	const asked = question.previous && previous ? previous : query;
	const series = question.series ?? 0;
	const spec = asked.series[series];
	if (!spec) {
		throw invalid("invalid_value", `the trend has ${asked.series.length} series, from 0`, "series");
	}
	const cell: TrendCell = { series };
	if (asked.interval === "total") {
		if (question.period !== undefined) {
			throw invalid(
				"invalid_value",
				"a window's total has no periods: leave `period` out",
				"period",
			);
		}
	} else {
		if (question.period === undefined) {
			throw invalid(
				"missing_field",
				"`period` names the number's period, as the answer's `periods` give it",
				"period",
			);
		}
		const at = Date.parse(question.period);
		const index = trendPeriods(asked).indexOf(at);
		if (index < 0) {
			throw invalid(
				"invalid_value",
				`\`${question.period}\` is not one of the trend's periods, as its answer's \`periods\` give them`,
				"period",
			);
		}
		cell.period = index;
	}
	if (question.breakdown !== undefined || question.other) {
		if (!asked.breakdown) {
			throw invalid(
				"invalid_value",
				"the trend has no breakdown",
				question.other ? "other" : "breakdown",
			);
		}
		if (question.other) {
			if (question.breakdown !== undefined) {
				throw invalid("invalid_value", 'a line is a value or "other", not both', "other");
			}
			cell.kind = 2;
		} else {
			const values = question.breakdown as Array<string | null>;
			// A cohort's line is its id, `all` for everyone.
			const parts = asked.breakdown.cohorts ? 1 : asked.breakdown.parts.length;
			if (values.length !== parts) {
				throw invalid(
					"invalid_value",
					`a trend's breakdown line has a value for each of its ${parts} breakdowns, as its answer lists them`,
					"breakdown",
				);
			}
			const value = breakdownValue(values);
			if (value === null) cell.kind = 1;
			else {
				cell.kind = 0;
				cell.bucket = value;
			}
		}
	}
	return {
		setting,
		window: asked.window,
		...(spec.group === undefined ? {} : { group: spec.group }),
		rows: (given) =>
			trendActorRows(asked, question.include_recordings ? { ...cell, matched: true } : cell, given),
	};
}

/** `previous`, where the question compares: the period before's query, or the window's. */
function chosen<T>(question: ActorsQuestion, query: T, previous: T | undefined): T {
	if (!question.previous) return query;
	if (!previous) {
		throw invalid(
			"invalid_value",
			"`previous` opens the period before's number: the question compares with none",
			"previous",
		);
	}
	return previous;
}

/** A period, as an answer gives one, among those a question lists: its index. */
function periodIn(
	text: string | undefined,
	periods: readonly number[],
	field: string,
	what: string,
): number {
	if (text === undefined) {
		throw invalid("missing_field", `\`${field}\` names the ${what}, as the answer gives it`, field);
	}
	const index = periods.indexOf(Date.parse(text));
	if (index < 0) {
		throw invalid("invalid_value", `\`${text}\` is not one of the question's ${what}s`, field);
	}
	return index;
}

/** Stickiness' number: a series' people active in exactly so many periods, or as many or more. */
async function stickinessNumber(
	question: ActorsQuestion,
	source: StickinessQuestion,
	answering: Answering,
): Promise<Opened> {
	const { setting, query, previous } = await stickinessOf(source, answering);
	const asked = chosen(question, query, previous);
	const series = question.series ?? 0;
	const spec = asked.series[series];
	if (!spec)
		throw invalid("invalid_value", `there are ${asked.series.length} series, from 0`, "series");
	const most = stickinessPeriods(asked);
	if (question.intervals === undefined || question.intervals > most) {
		throw invalid(
			question.intervals === undefined ? "missing_field" : "invalid_value",
			`\`intervals\` names how many periods, 1 to ${most}, as the answer's \`intervals\``,
			"intervals",
		);
	}
	const cell = {
		series,
		intervals: question.intervals,
		matched: question.include_recordings === true,
		...(source.computed_as === "cumulative" ? { cumulative: true } : {}),
	};
	return {
		setting,
		window: asked.window,
		...(spec.group === undefined ? {} : { group: spec.group }),
		...(spec.sql ? { by: "value" as const } : {}),
		rows: (given) => stickinessActorRows(asked, cell, given),
	};
}

/** Lifecycle's number: those of a status in a period. */
async function lifecycleNumber(
	question: ActorsQuestion,
	source: LifecycleQuestion,
	answering: Answering,
): Promise<Opened> {
	const { setting, query } = await lifecycleOf(source, answering);
	const period = periodIn(question.period, lifecyclePeriods(query), "period", "period");
	if (question.status === undefined) {
		throw invalid(
			"missing_field",
			`\`status\` names one of ${LIFECYCLE_STATUSES.map((status) => `\`${status}\``).join(", ")}`,
			"status",
		);
	}
	const cell = { period, status: question.status, matched: question.include_recordings === true };
	return {
		setting,
		window: query.window,
		...(query.aggregation === undefined ? {} : { group: query.aggregation }),
		rows: (given) => lifecycleActorRows(query, cell, given),
	};
}

/** Retention's number: a cohort's people, or those of it who came back an interval later. */
async function retentionNumber(
	question: ActorsQuestion,
	source: RetentionQuestion,
	answering: Answering,
): Promise<Opened> {
	const { setting, query } = await retentionOf(source, answering);
	const periods = retentionPeriods(query);
	const cohort = periodIn(question.cohort, periods, "cohort", "cohort");
	const interval = question.interval ?? 0;
	// The columns it has had, as its answer's `retained` lists them.
	const begun = query.brackets?.length
		? 1 + bracketSpans(query.brackets).filter(([from]) => from < periods.length - cohort).length
		: Math.min(query.total_intervals, periods.length - cohort);
	if (interval >= begun) {
		throw invalid(
			"invalid_value",
			`the cohort has intervals 0 to ${begun - 1}, as its answer's \`retained\``,
			"interval",
		);
	}
	const cell: RetentionCell = { cohort, interval };
	if (question.breakdown !== undefined || question.other) {
		if (!query.breakdown) {
			throw invalid(
				"invalid_value",
				"the retention has no breakdown",
				question.other ? "other" : "breakdown",
			);
		}
		if (question.other) cell.kind = 2;
		else {
			const values = question.breakdown as Array<string | null>;
			if (values.length !== 1) {
				throw invalid(
					"invalid_value",
					"a retention's breakdown line has one value: `[value]`",
					"breakdown",
				);
			}
			const value = values[0];
			if (value === null || value === undefined) cell.kind = 1;
			else {
				cell.kind = 0;
				cell.bucket = value;
			}
		}
	}
	return {
		setting,
		window: query.window,
		...(query.aggregation === undefined ? {} : { group: query.aggregation }),
		rows: (given) => retentionActorRows(query, cell, given),
	};
}

/**
 * A funnel's number: a step reached or dropped before, by a breakdown's
 * line; in its trends, a period's entrants, converted or not. A time to
 * convert's are its steps'.
 */
async function funnelNumber(
	question: ActorsQuestion,
	source: FunnelQuestion,
	answering: Answering,
): Promise<Opened> {
	const { setting, query, previous } = await funnelOf(source, answering);
	let asked = chosen(question, query, previous);
	const cell: FunnelCell = question.include_recordings ? { matched: true } : {};
	const n = asked.steps.length;
	if (asked.view?.kind === "trends") {
		if (question.step !== undefined) {
			throw invalid("invalid_value", "a funnel's trends open a period: leave `step` out", "step");
		}
		cell.period = periodIn(question.period, funnelPeriods(asked), "period", "period");
		if (question.other) {
			throw invalid("invalid_value", 'a funnel\'s trends have no "other" line', "other");
		}
	} else {
		if (question.period !== undefined) {
			throw invalid(
				"invalid_value",
				"a funnel's steps have no periods: leave `period` out",
				"period",
			);
		}
		if (question.step === undefined || question.step > n) {
			throw invalid(
				question.step === undefined ? "missing_field" : "invalid_value",
				`\`step\` names one of the funnel's ${n} steps, from 1`,
				"step",
			);
		}
		if (question.dropped && question.step === 1) {
			throw invalid("invalid_value", "no one drops before the first step", "dropped");
		}
		cell.step = question.step;
		// A time to convert's people are its steps'.
		if (asked.view?.kind === "time_to_convert") {
			const { view: _, ...steps } = asked;
			asked = steps;
		}
	}
	if (question.dropped) cell.dropped = true;
	if (question.breakdown !== undefined || question.other) {
		if (!asked.breakdown) {
			throw invalid(
				"invalid_value",
				"the funnel has no breakdown",
				question.other ? "other" : "breakdown",
			);
		}
		if (question.other) cell.kind = 2;
		else {
			const values = question.breakdown as Array<string | null>;
			const width = asked.breakdown.parts?.length ?? 1;
			if (values.length !== width) {
				throw invalid(
					"invalid_value",
					`a funnel's breakdown line has ${width === 1 ? "one value: `[value]`" : `${width} values, one a property`}`,
					"breakdown",
				);
			}
			const value = breakdownValue(values);
			if (value === null) cell.kind = 1;
			else {
				cell.kind = 0;
				cell.bucket = value;
			}
		}
	}
	const final = asked;
	return {
		setting,
		window: final.window,
		...(final.aggregation === undefined ? {} : { group: final.aggregation }),
		...(final.aggregation === undefined && final.aggregation_sql
			? { by: final.aggregation_sql.session ? "session" : "value" }
			: {}),
		rows: (given) => funnelActorRows(final, cell, given),
	};
}

/**
 * A funnel correlation's number (§5.33): one of its answer's rows, by its
 * fields, or everyone who entered; those who converted, or not, or both.
 * Read as the count reads it, as PostHog's `FunnelCorrelationActorsQuery`
 * opens it: an event's or an event property's actors with their events in
 * their stretch, a property's with their profile now.
 */
async function correlationNumber(
	question: ActorsQuestion,
	source: FunnelCorrelationQuestion,
	answering: Answering,
): Promise<Opened> {
	const { setting, query } = await funnelCorrelationOf(source, answering);
	const cell: CorrelationCell = { matched: question.include_recordings === true };
	if (question.converted !== undefined) cell.converted = question.converted;
	const row = question.correlation;
	if (row) {
		// The fields its kind of row has, and only those.
		const chain = query.correlate === "event_properties" && row.event === AUTOCAPTURE;
		const fields =
			query.correlate === "events"
				? ["event"]
				: query.correlate === "properties"
					? ["property", "value"]
					: chain
						? ["event", "event_type", "elements_chain"]
						: ["event", "property", "value"];
		for (const field of Object.keys(row)) {
			if (!fields.includes(field)) {
				throw invalid(
					"invalid_value",
					`a \`${query.correlate}\` row has ${fields.map((name) => `\`${name}\``).join(", ")}: not \`${field}\``,
					`correlation.${field}`,
				);
			}
		}
		for (const field of fields) {
			if (!(field in row)) {
				throw invalid(
					"missing_field",
					`a \`${query.correlate}\` row is named by ${fields.map((name) => `\`${name}\``).join(", ")}, as the answer gives them`,
					`correlation.${field}`,
				);
			}
		}
		cell.row = row;
	}
	return {
		setting,
		window: query.funnel.window,
		...(query.funnel.aggregation === undefined ? {} : { group: query.funnel.aggregation }),
		...(query.funnel.aggregation === undefined && query.funnel.aggregation_sql
			? { by: query.funnel.aggregation_sql.session ? "session" : "value" }
			: {}),
		rows: (given) => correlationActorRows(query, cell, given),
	};
}

/** A journeys' number: one of its grid's elements. */
async function journeysNumber(
	question: ActorsQuestion,
	source: PathsQuestion,
	answering: Answering,
): Promise<Opened> {
	const { setting, query } = await journeysOf(source, answering);
	if (!question.element) {
		throw invalid("missing_field", "`element` names one of the grid's numbers", "element");
	}
	const element = journeyElementOf(question.element, query);
	return {
		setting,
		window: query.window,
		rows: (given) => journeysActorRows(query, element, given, question.include_recordings),
	};
}

/** A path's number: who took an edge, or every edge from a source, or into a target. */
async function pathsNumber(
	question: ActorsQuestion,
	source: PathsV1Question,
	answering: Answering,
): Promise<Opened> {
	const { setting, query } = await pathsOf(source, answering);
	if (question.source === undefined && question.target === undefined) {
		throw invalid(
			"missing_field",
			"`source` or `target` names an edge's ends, as the answer's `edges` give them",
			"source",
		);
	}
	const cell = {
		matched: question.include_recordings,
		...(question.source === undefined ? {} : { source: question.source }),
		...(question.target === undefined ? {} : { target: question.target }),
	};
	return { setting, window: query.window, rows: (given) => pathsActorRows(query, cell, given) };
}
