/**
 * The recordings list, through DuckDB. The worked cases are ported from
 * PostHog (MIT, (c) PostHog Inc.), commit
 * 6e7cc9fffbd5e1ec4e3aa947adea9de46aa962c2:
 * `posthog/session_recordings/queries/test/listing_recordings/test_session_recording_list_from_query.py`
 * (`test_basic_query`, `test_duration_metrics_stay_in_valid_range`), and
 * PostHog's deletion row from `nodejs/src/session-replay/shared/metadata/
 * session-block-metadata.ts`.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import { DuckDbEngine } from "./duckdb.ts";
import { datafusionWith, type FusionTable, hasUv, projectTable } from "./engines.fixture.ts";
import type { PropertyFilter } from "./filters.ts";
import { type RecordingsList, recordingsList } from "./recordings.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const NOW = Date.parse("2026-10-01T12:00:00Z");
const HOUR_AGO = NOW - 3_600_000;
const s = (seconds: number) => HOUR_AGO + seconds * 1000;
const iso = (at: number) => new Date(at).toISOString().replace("T", " ").replace("Z", "");

interface Row {
	session_id: string;
	block_key: string | null;
	distinct_id?: string;
	first: number;
	last: number;
	first_url?: string | null;
	click_count?: number;
	keypress_count?: number;
	mouse_activity_count?: number;
	active_milliseconds?: number;
	console_error_count?: number;
	retention_period_days?: number;
	snapshot_source?: string;
	is_deleted?: 0 | 1;
	arrived?: number;
}

const ROWS: Row[] = [
	// PostHog's test_basic_query: session one in two blocks, session two in one.
	{
		session_id: "one",
		block_key: "b1",
		first: s(0),
		last: s(20),
		first_url: "https://example.io/home",
		click_count: 2,
		keypress_count: 2,
		mouse_activity_count: 2,
		active_milliseconds: 25_000,
	},
	{
		session_id: "one",
		block_key: "b2",
		first: s(10),
		last: s(50),
		first_url: "https://a-different-url.com",
		click_count: 2,
		keypress_count: 2,
		mouse_activity_count: 2,
		active_milliseconds: 0,
	},
	{
		session_id: "two",
		block_key: "b3",
		first: s(20),
		last: s(2000),
		first_url: "https://another-url.com",
		click_count: 2,
		keypress_count: 2,
		mouse_activity_count: 2,
		active_milliseconds: 792_000,
	},
	// Block b1's row again, as a request sent twice writes it: counted once.
	{
		session_id: "one",
		block_key: "b1",
		first: s(0),
		last: s(20),
		first_url: "https://example.io/home",
		click_count: 2,
		keypress_count: 2,
		mouse_activity_count: 2,
		active_milliseconds: 25_000,
	},
	// Started 40 days ago, kept 30: expired.
	{
		session_id: "old",
		block_key: "b4",
		first: NOW - 40 * 86_400_000,
		last: NOW - 40 * 86_400_000 + 1000,
		arrived: NOW - 40 * 86_400_000,
	},
	// PostHog's test_duration_metrics_stay_in_valid_range, a day before the rest.
	{
		session_id: "overlap",
		block_key: "b5",
		first: s(-86_400),
		last: s(-86_400 + 20),
		mouse_activity_count: 1,
		active_milliseconds: 100_000,
	},
	{
		session_id: "nothing",
		block_key: "b6",
		distinct_id: "other",
		first: s(-86_400 + 5),
		last: s(-86_400 + 5),
	},
	// Deleted while it was recording: a block, and the deletion's row after it.
	{ session_id: "gone", block_key: "b7", first: s(100), last: s(200) },
	{ session_id: "gone", block_key: null, first: s(300), last: s(300), is_deleted: 1 },
];

const EVENTS = [
	{ session_id: "two", event: "$pageview", person_key: "k1", at: s(30) },
	{ session_id: "one", event: "signed_up", person_key: "k2", at: s(5) },
	{ session_id: "one", event: "$pageview", person_key: "k2", at: s(6) },
];

/** Console lines, as `/s/` keeps them: posthog-js's in their JSON quotes. */
const CONSOLE = [
	{ session_id: "one", level: "info", message: '"a log line"', at: s(1) },
	{ session_id: "one", level: "error", message: '"TypeError: x is undefined"', at: s(2) },
	{ session_id: "two", level: "warn", message: '"deprecated"', at: s(30) },
	// Dated two days ahead, by a clock no skew corrected: past a day after the window.
	{ session_id: "two", level: "info", message: '"from the future"', at: NOW + 2 * 86_400_000 },
	// Dated long before the window, and arrived in it: before the day lines are searched from.
	{ session_id: "nothing", level: "error", message: '"old"', at: NOW - 10 * 86_400_000 },
].map((line) => ({ ...line, arrived: s(40) }));

let dir: string;
let engine: DuckDbEngine;
const ok = hasDuckDb();

beforeAll(() => {
	if (!ok) return;
	dir = mkdtempSync(join(tmpdir(), "recordings-"));
	const lines = ROWS.map((r) =>
		JSON.stringify({
			session_id: r.session_id,
			project_id: "test",
			distinct_id: r.distinct_id ?? "user",
			first_timestamp: iso(r.first),
			last_timestamp: iso(r.last),
			block_key: r.block_key,
			first_url: r.first_url ?? null,
			urls: "[]",
			click_count: r.click_count ?? 0,
			keypress_count: r.keypress_count ?? 0,
			mouse_activity_count: r.mouse_activity_count ?? 0,
			active_milliseconds: r.active_milliseconds ?? 0,
			console_log_count: 0,
			console_warn_count: 0,
			console_error_count: r.console_error_count ?? 0,
			size: 100,
			event_count: 10,
			message_count: 1,
			snapshot_source: r.snapshot_source ?? "web",
			snapshot_library: "web",
			snapshot_mode: null,
			retention_period_days: r.retention_period_days ?? 30,
			is_deleted: r.is_deleted ?? 0,
			__ingest_ts: iso(r.arrived ?? r.last + 2000),
		}),
	);
	// Another project's blocks of the same sessions, sharing the table: none is ever this project's.
	const others = lines.map((line) =>
		JSON.stringify({
			...(JSON.parse(line) as Record<string, unknown>),
			project_id: "other",
			first_url: "https://other.example/",
			click_count: 999,
			retention_period_days: 365,
			is_deleted: 0,
		}),
	);
	writeFileSync(join(dir, "rows.jsonl"), [...lines, ...others].join("\n"));
	const events = EVENTS.flatMap((e) =>
		["test", "other"].map((project) =>
			JSON.stringify({
				project_id: project,
				session_id: e.session_id,
				event: e.event,
				person_key: e.person_key,
				timestamp: iso(e.at),
				__ingest_ts: iso(e.at + 1000),
			}),
		),
	);
	writeFileSync(join(dir, "events.jsonl"), events.join("\n"));
	const consoleLines = CONSOLE.flatMap((line) =>
		["test", "other"].map((project) =>
			JSON.stringify({
				project_id: project,
				session_id: line.session_id,
				level: line.level,
				message: project === "test" ? line.message : '"leaked"',
				timestamp: iso(line.at),
				__ingest_ts: iso(line.arrived),
			}),
		),
	);
	writeFileSync(join(dir, "console.jsonl"), consoleLines.join("\n"));
	execFileSync("duckdb", [
		"-c",
		`COPY (SELECT * REPLACE (CAST(first_timestamp AS TIMESTAMP) AS first_timestamp,
		                         CAST(last_timestamp AS TIMESTAMP) AS last_timestamp,
		                         CAST(__ingest_ts AS TIMESTAMP) AS __ingest_ts)
		       FROM read_json('${join(dir, "rows.jsonl")}', format = 'newline_delimited'))
		 TO '${join(dir, "recordings.parquet")}' (FORMAT PARQUET);
		 COPY (SELECT project_id, session_id, event, person_key, CAST(timestamp AS TIMESTAMP) AS timestamp,
		              CAST(__ingest_ts AS TIMESTAMP) AS __ingest_ts
		       FROM read_json('${join(dir, "events.jsonl")}', format = 'newline_delimited'))
		 TO '${join(dir, "events.parquet")}' (FORMAT PARQUET);
		 COPY (SELECT project_id, session_id, level, message, CAST(timestamp AS TIMESTAMP) AS timestamp,
		              CAST(__ingest_ts AS TIMESTAMP) AS __ingest_ts
		       FROM read_json('${join(dir, "console.jsonl")}', format = 'newline_delimited'))
		 TO '${join(dir, "console.parquet")}' (FORMAT PARQUET);
		 COPY (SELECT 'test' AS project_id, '' AS from_person_key, '' AS person_key, 0 AS version,
		              TIMESTAMP '2026-01-01 00:00:00' AS __ingest_ts WHERE false)
		 TO '${join(dir, "overrides.parquet")}' (FORMAT PARQUET);`,
	]);
	engine = new DuckDbEngine({
		tables: {
			session_replay_events: join(dir, "recordings.parquet"),
			events: join(dir, "events.parquet"),
			console_logs: join(dir, "console.parquet"),
			person_overrides: join(dir, "overrides.parquet"),
		},
	});
});

afterAll(() => {
	if (dir) rmSync(dir, { recursive: true, force: true });
});

const local = { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;
const TODAY = { from: new Date(NOW - 3 * 86_400_000), to: new Date(NOW) };

function list(fields: Partial<RecordingsList> = {}): RecordingsList {
	return { window: TODAY, now: NOW, order: "start_time", direction: "desc", limit: 50, ...fields };
}

/** DuckDB gives a sum of BIGINTs as text, as a HUGEINT: numbers, as the API answers them. */
const NUMBERS = new Set([
	"click_count",
	"keypress_count",
	"mouse_activity_count",
	"console_log_count",
	"console_warn_count",
	"console_error_count",
	"size",
	"event_count",
	"active_milliseconds",
]);

const run = async (fields: Partial<RecordingsList> = {}) =>
	(
		(await engine.run(recordingsList(list(fields), local))).rows as Array<Record<string, unknown>>
	).map((row) =>
		Object.fromEntries(
			Object.entries(row).map(([key, value]) => [key, NUMBERS.has(key) ? Number(value) : value]),
		),
	);

describe.skipIf(!ok)("recordingsList", () => {
	it("sums each session's blocks as PostHog does, a block once however often its row came", async () => {
		const rows = await run();
		expect(rows.map((r) => r.session_id)).toEqual(["two", "one", "nothing", "overlap"]);
		const [two, one] = rows;
		expect(two).toMatchObject({
			distinct_id: "user",
			click_count: 2,
			keypress_count: 2,
			mouse_activity_count: 2,
			duration: 1980,
			active_seconds: 792,
			inactive_seconds: 1188,
			first_url: "https://another-url.com",
			activity_score: 40.16,
			retention_period_days: 30,
		});
		expect(one).toMatchObject({
			click_count: 4,
			keypress_count: 4,
			mouse_activity_count: 4,
			duration: 50,
			active_seconds: 25,
			inactive_seconds: 25,
			first_url: "https://example.io/home",
			activity_score: 61.11,
		});
	});

	it("keeps inactive time and the score in range", async () => {
		const rows = await run({ session_ids: ["overlap", "nothing"] });
		const by = Object.fromEntries(rows.map((r) => [r.session_id, r]));
		// Concurrent tabs: active time past the span.
		expect(by.overlap).toMatchObject({ inactive_seconds: 0, activity_score: 100 });
		// Nothing to divide by.
		expect(by.nothing).toMatchObject({ inactive_seconds: 0, activity_score: 0 });
	});

	it("leaves out a session expired by its retention", async () => {
		const rows = await run({
			window: { from: new Date(NOW - 60 * 86_400_000), to: new Date(NOW) },
		});
		expect(rows.map((r) => r.session_id)).not.toContain("old");
	});

	it("filters on a session's sums, and orders by them", async () => {
		expect(
			(await run({ filters: [{ key: "duration", operator: "gt", value: 60 }] })).map(
				(r) => r.session_id,
			),
		).toEqual(["two"]);
		expect(
			(
				await run({
					filters: [{ key: "snapshot_source", operator: "exact", value: "web" }],
					order: "activity_score",
					direction: "asc",
				})
			).map((r) => r.session_id),
		).toEqual(["nothing", "two", "one", "overlap"]);
	});

	it("pages past the last session of a page, and asks one more to say there is another", async () => {
		const first = await run({ limit: 1 });
		expect(first.map((r) => r.session_id)).toEqual(["two", "one"]);
		const after = {
			value: Date.parse(`${String(first[0]?.start_time).replace(" ", "T")}Z`),
			session_id: "two",
		};
		const second = await run({ limit: 1, after });
		expect(second.map((r) => r.session_id)).toEqual(["one", "nothing"]);
	});

	it("finds sessions by the events in them, and by the person who did them", async () => {
		expect((await run({ events: ["signed_up"] })).map((r) => r.session_id)).toEqual(["one"]);
		expect((await run({ person_key: "k1" })).map((r) => r.session_id)).toEqual(["two"]);
	});

	it("wants every event named, as PostHog's AND does, or any of them", async () => {
		const both = ["signed_up", "$pageview"];
		expect((await run({ events: both })).map((r) => r.session_id)).toEqual(["one"]);
		expect((await run({ events: both, operand: "or" })).map((r) => r.session_id)).toEqual([
			"two",
			"one",
		]);
	});

	it("ORs distinct ids with a person, as PostHog does", async () => {
		expect((await run({ distinct_ids: ["other"] })).map((r) => r.session_id)).toEqual(["nothing"]);
		expect(
			(await run({ distinct_ids: ["other"], person_key: "k1" })).map((r) => r.session_id),
		).toEqual(["two", "nothing"]);
	});

	it("leaves out a session with a deletion's row, as PostHog's tombstone does", async () => {
		expect((await run()).map((r) => r.session_id)).not.toContain("gone");
		expect(await run({ session_ids: ["gone"] })).toEqual([]);
	});

	it("writes SQL R2 SQL takes", () => {
		const plan = recordingsList(
			list({
				events: ["x", "y"],
				person_key: "k",
				distinct_ids: ["d"],
				filters: [{ key: "duration", operator: "gt", value: 1 }],
				after: { value: NOW, session_id: "s" },
			}),
			{ project: "test" },
		);
		expect(checkDialect(plan.sql)).toEqual([]);
	});
});

const level = (value: string[]): PropertyFilter => ({
	type: "log_entry",
	key: "level",
	operator: "exact",
	value,
});
const message = (operator: "exact" | "icontains" | "regex", value: string[]): PropertyFilter => ({
	type: "log_entry",
	key: "message",
	operator,
	value,
});
const lines = (filters: PropertyFilter[], bounded = false): Partial<RecordingsList> => ({
	console_logs: { filters, bounded },
});

describe.skipIf(!ok)("recordingsList, by console lines: PostHog's console_log_filters", () => {
	const ids = async (fields: Partial<RecordingsList>) =>
		(await run(fields)).map((r) => r.session_id);

	it("finds the sessions with a line at a level, or of a message", async () => {
		expect(await ids(lines([level(["error"])]))).toEqual(["one"]);
		expect(await ids(lines([level(["warn", "error"])]))).toEqual(["two", "one"]);
		expect(await ids(lines([message("icontains", ["LOG LINE"])]))).toEqual(["one"]);
		// A message as posthog-js sends it: its JSON, quotes and all.
		expect(await ids(lines([message("exact", ['"deprecated"'])]))).toEqual(["two"]);
		expect(await ids(lines([message("exact", ["deprecated"])]))).toEqual([]);
		expect(await ids(lines([message("regex", ['^"TypeError'])]))).toEqual(["one"]);
	});

	it("wants one line to hold every filter, as PostHog's AND does; with OR, any line any", async () => {
		// `one` has a line at info, and another of the error: no one line is both.
		expect(await ids(lines([level(["info"]), message("icontains", ["TypeError"])]))).toEqual([]);
		expect(await ids(lines([level(["error"]), message("icontains", ["TypeError"])]))).toEqual([
			"one",
		]);
		expect(
			await ids({
				...lines([level(["warn"]), message("icontains", ["TypeError"])]),
				operand: "or",
			}),
		).toEqual(["two", "one"]);
	});

	it("joins its match with the events' by the operand, as PostHog joins every match", async () => {
		const both = { events: ["signed_up"], ...lines([level(["warn"])]) };
		expect(await ids(both)).toEqual([]);
		expect(await ids({ ...both, operand: "or" })).toEqual(["two", "one"]);
	});

	it("searches lines from a day before the window, and to a day after its end where one was asked", async () => {
		expect(await ids(lines([message("icontains", ["old"])]))).toEqual([]);
		expect(await ids(lines([message("icontains", ["future"])]))).toEqual(["two"]);
		expect(await ids(lines([message("icontains", ["future"])], true))).toEqual([]);
	});

	it("writes SQL R2 SQL takes", () => {
		const plan = recordingsList(
			list({
				events: ["x"],
				...lines([
					level(["warn", "error"]),
					message("icontains", ["a", "b"]),
					message("regex", ["^x"]),
					{ type: "log_entry", key: "message", operator: "not_icontains", value: ["c"] },
					{ type: "log_entry", key: "message", operator: "is_set" },
				]),
				operand: "or",
			}),
			{ project: "test" },
		);
		expect(checkDialect(plan.sql)).toEqual([]);
		expect(plan.scans?.find((scan) => scan.table === "console_logs")).toMatchObject({
			columns: ["project_id", "session_id", "timestamp", "level", "message", "__ingest_ts"],
		});
	});
});

describe.skipIf(!ok || !hasUv())("recordingsList, as Basin SQL's engine runs it", () => {
	const at = (ms: number) => new Date(ms).toISOString().replace("T", " ").replace("Z", "");
	const tables = (): Record<string, FusionTable> => ({
		session_replay_events: projectTable({
			columns: {
				session_id: "string",
				block_key: "string",
				distinct_id: "string",
				first_timestamp: "timestamp",
				last_timestamp: "timestamp",
				first_url: "string",
				click_count: "int",
				keypress_count: "int",
				mouse_activity_count: "int",
				active_milliseconds: "int",
				console_log_count: "int",
				console_warn_count: "int",
				console_error_count: "int",
				size: "int",
				event_count: "int",
				snapshot_source: "string",
				snapshot_library: "string",
				retention_period_days: "int",
				is_deleted: "int",
				__ingest_ts: "timestamp",
			},
			rows: ROWS.map((r) => ({
				session_id: r.session_id,
				block_key: r.block_key,
				distinct_id: r.distinct_id ?? "user",
				first_timestamp: at(r.first),
				last_timestamp: at(r.last),
				first_url: r.first_url ?? null,
				click_count: r.click_count ?? 0,
				keypress_count: r.keypress_count ?? 0,
				mouse_activity_count: r.mouse_activity_count ?? 0,
				active_milliseconds: r.active_milliseconds ?? 0,
				console_log_count: 0,
				console_warn_count: 0,
				console_error_count: r.console_error_count ?? 0,
				size: 100,
				event_count: 10,
				snapshot_source: r.snapshot_source ?? "web",
				snapshot_library: "web",
				retention_period_days: r.retention_period_days ?? 30,
				is_deleted: r.is_deleted ?? 0,
				__ingest_ts: at(r.arrived ?? r.last + 2000),
			})),
		}),
		events: projectTable({
			columns: {
				session_id: "string",
				event: "string",
				timestamp: "timestamp",
				__ingest_ts: "timestamp",
			},
			rows: EVENTS.map((e) => ({
				session_id: e.session_id,
				event: e.event,
				timestamp: at(e.at),
				__ingest_ts: at(e.at + 1000),
			})),
		}),
		console_logs: projectTable({
			columns: {
				session_id: "string",
				level: "string",
				message: "string",
				timestamp: "timestamp",
				__ingest_ts: "timestamp",
			},
			rows: CONSOLE.map((line) => ({
				session_id: line.session_id,
				level: line.level,
				message: line.message,
				timestamp: at(line.at),
				__ingest_ts: at(line.arrived),
			})),
		}),
	});

	it.each<[string, Partial<RecordingsList>]>([
		["the list", {}],
		[
			"by a level and a message, any",
			{ ...lines([level(["warn"]), message("icontains", ["TypeError"])]), operand: "or" },
		],
		[
			"by a line and an event, both",
			{ events: ["signed_up"], ...lines([message("regex", ['^"TypeError'])]) },
		],
		["by a line, bounded", lines([message("icontains", ["future"])], true)],
	])("answers %s as DuckDB does", async (_name, fields) => {
		const duck = (await run(fields)).map((r) => r.session_id);
		const plan = recordingsList(list(fields), {
			project: "test",
			catalog: LOCAL_CATALOG,
			dialect: "r2sql",
		});
		const fusion = datafusionWith(plan.sql, tables()).map((r) => r.session_id);
		expect(fusion).toEqual(duck);
	});
});

// ---------------------------------------------------------------------------
// PostHog's other filters: events and actions with filters of their own,
// properties by their kind, the test account filters, and the pages a
// recording visited. The PostHog cases are ported through the API
// (`packages/api/src/recordingfilters.node.test.ts`); these hold the SQL to
// what it reads, and Basin SQL's engine to DuckDB's answers.

/** A block of a recording, its distinct id and pages; a deletion's row where said. */
interface PageRow {
	session_id: string;
	distinct_id: string;
	urls: string[];
	is_deleted?: 1;
}

const PAGE_ROWS: PageRow[] = [
	{
		session_id: "pages-a",
		distinct_id: "d1",
		urls: ["https://example.com/pricing", 'https://example.com/a"quote'],
	},
	{
		session_id: "pages-b",
		distinct_id: "d2",
		urls: ["https://example.com/billing", "https://example.com/Home/"],
	},
	{ session_id: "pages-none", distinct_id: "d3", urls: [] },
	// Deleted: its block by d1, and the deletion's row, of no one.
	{ session_id: "deleted", distinct_id: "d1", urls: ["https://example.com/pricing"] },
	{ session_id: "deleted", distinct_id: "", urls: [], is_deleted: 1 },
];

/** The events of the sessions: d1's person `k1`, d2's `k2`; `pages-none` has none. */
const PAGE_EVENTS = [
	{ session_id: "pages-a", event: "$pageview", person_key: "k1", properties: { vip: "true" } },
	{ session_id: "pages-b", event: "$pageview", person_key: "k2", properties: { vip: "false" } },
	{ session_id: "pages-b", event: "purchase", person_key: "k2", properties: {} },
];

/** People now: `p1` on a pro plan, `p2` free. */
const PAGE_PERSONS = [
	{ id: "p1", key: "k1", properties: { plan: "pro" }, is_deleted: false, version: 1 },
	{ id: "p2", key: "k2", properties: { plan: "free" }, is_deleted: false, version: 1 },
];

/** Whose each distinct id is: d2 was p1's, then moved to p2; d3 is no one's. */
const PAGE_DISTINCT_IDS = [
	{ distinct_id: "d1", person_id: "p1", version: 0 },
	{ distinct_id: "d2", person_id: "p1", version: 0 },
	{ distinct_id: "d2", person_id: "p2", version: 1 },
];

describe.skipIf(!ok)("recordingsList, by PostHog's filters of its recordings list", () => {
	let pagesDir: string;
	let pages: DuckDbEngine;
	const at = (ms: number) => new Date(ms).toISOString().replace("T", " ").replace("Z", "");

	beforeAll(() => {
		pagesDir = mkdtempSync(join(tmpdir(), "recording-pages-"));
		const write = (name: string, rows: unknown[]) =>
			writeFileSync(join(pagesDir, `${name}.jsonl`), rows.map((r) => JSON.stringify(r)).join("\n"));
		write(
			"rows",
			PAGE_ROWS.map((r, i) => ({
				session_id: r.session_id,
				block_key: r.is_deleted ? null : `p${i}`,
				distinct_id: r.distinct_id,
				first_timestamp: at(s(i)),
				last_timestamp: at(s(i + 30)),
				first_url: r.urls[0] ?? null,
				urls: JSON.stringify(r.urls),
				click_count: 0,
				keypress_count: 0,
				mouse_activity_count: 0,
				active_milliseconds: 0,
				console_log_count: 0,
				console_warn_count: 0,
				console_error_count: 0,
				size: 100,
				event_count: 10,
				snapshot_source: "web",
				snapshot_library: "web",
				retention_period_days: 30,
				is_deleted: r.is_deleted ?? 0,
				__ingest_ts: at(s(i + 32)),
			})),
		);
		write(
			"events",
			PAGE_EVENTS.map((e, i) => ({
				...e,
				properties: JSON.stringify(e.properties),
				person_properties: "{}",
				timestamp: at(s(i)),
				__ingest_ts: at(s(i + 1)),
			})),
		);
		write(
			"persons",
			PAGE_PERSONS.map((p) => ({ ...p, properties: JSON.stringify(p.properties) })),
		);
		write("distinct_ids", PAGE_DISTINCT_IDS);
		const file = (name: string) => join(pagesDir, `${name}.jsonl`);
		execFileSync("duckdb", [
			"-c",
			`COPY (SELECT 'test' AS project_id,
			              * REPLACE (CAST(first_timestamp AS TIMESTAMP) AS first_timestamp,
			                         CAST(last_timestamp AS TIMESTAMP) AS last_timestamp,
			                         CAST(__ingest_ts AS TIMESTAMP) AS __ingest_ts)
			       FROM read_json('${file("rows")}', format = 'newline_delimited',
			            columns = {session_id: 'VARCHAR', block_key: 'VARCHAR', distinct_id: 'VARCHAR',
			                       first_timestamp: 'VARCHAR', last_timestamp: 'VARCHAR', first_url: 'VARCHAR',
			                       urls: 'VARCHAR', click_count: 'BIGINT', keypress_count: 'BIGINT',
			                       mouse_activity_count: 'BIGINT', active_milliseconds: 'BIGINT',
			                       console_log_count: 'BIGINT', console_warn_count: 'BIGINT',
			                       console_error_count: 'BIGINT', size: 'BIGINT', event_count: 'BIGINT',
			                       snapshot_source: 'VARCHAR', snapshot_library: 'VARCHAR',
			                       retention_period_days: 'INTEGER', is_deleted: 'INTEGER', __ingest_ts: 'VARCHAR'}))
			 TO '${join(pagesDir, "recordings.parquet")}' (FORMAT PARQUET);
			 COPY (SELECT 'test' AS project_id, session_id, event, person_key, properties, person_properties,
			              CAST(timestamp AS TIMESTAMP) AS timestamp, CAST(__ingest_ts AS TIMESTAMP) AS __ingest_ts
			       FROM read_json('${file("events")}', format = 'newline_delimited',
			            columns = {session_id: 'VARCHAR', event: 'VARCHAR', person_key: 'VARCHAR',
			                       properties: 'VARCHAR', person_properties: 'VARCHAR', timestamp: 'VARCHAR',
			                       __ingest_ts: 'VARCHAR'}))
			 TO '${join(pagesDir, "events.parquet")}' (FORMAT PARQUET);
			 -- The project's people, and another project's newer versions of the same ids.
			 COPY (SELECT 'test' AS project_id, * FROM read_json('${file("persons")}', format = 'newline_delimited',
			            columns = {id: 'VARCHAR', key: 'VARCHAR', properties: 'VARCHAR', is_deleted: 'BOOLEAN',
			                       version: 'BIGINT'})
			       UNION ALL
			       SELECT 'other' AS project_id, * REPLACE ('{"leaked":true}' AS properties, version + 99 AS version)
			       FROM read_json('${file("persons")}', format = 'newline_delimited',
			            columns = {id: 'VARCHAR', key: 'VARCHAR', properties: 'VARCHAR', is_deleted: 'BOOLEAN',
			                       version: 'BIGINT'}))
			 TO '${join(pagesDir, "persons.parquet")}' (FORMAT PARQUET);
			 COPY (SELECT 'test' AS project_id, * FROM read_json('${file("distinct_ids")}', format = 'newline_delimited',
			            columns = {distinct_id: 'VARCHAR', person_id: 'VARCHAR', version: 'BIGINT'})
			       UNION ALL
			       SELECT 'other' AS project_id, * REPLACE ('other-' || person_id AS person_id, version + 99 AS version)
			       FROM read_json('${file("distinct_ids")}', format = 'newline_delimited',
			            columns = {distinct_id: 'VARCHAR', person_id: 'VARCHAR', version: 'BIGINT'}))
			 TO '${join(pagesDir, "person_distinct_ids.parquet")}' (FORMAT PARQUET);
			 COPY (SELECT 'test' AS project_id, '' AS from_person_key, '' AS person_key, 0 AS version,
			              TIMESTAMP '2026-01-01 00:00:00' AS __ingest_ts WHERE false)
			 TO '${join(pagesDir, "overrides.parquet")}' (FORMAT PARQUET);`,
		]);
		pages = new DuckDbEngine({
			tables: {
				session_replay_events: join(pagesDir, "recordings.parquet"),
				events: join(pagesDir, "events.parquet"),
				persons: join(pagesDir, "persons.parquet"),
				person_distinct_ids: join(pagesDir, "person_distinct_ids.parquet"),
				person_overrides: join(pagesDir, "overrides.parquet"),
			},
		});
	});

	afterAll(() => {
		if (pagesDir) rmSync(pagesDir, { recursive: true, force: true });
	});

	/** The same tables, as Basin SQL's engine is handed them. */
	const fusionTables = (): Record<string, FusionTable> => ({
		session_replay_events: projectTable({
			columns: {
				session_id: "string",
				block_key: "string",
				distinct_id: "string",
				first_timestamp: "timestamp",
				last_timestamp: "timestamp",
				first_url: "string",
				urls: "string",
				click_count: "int",
				keypress_count: "int",
				mouse_activity_count: "int",
				active_milliseconds: "int",
				console_log_count: "int",
				console_warn_count: "int",
				console_error_count: "int",
				size: "int",
				event_count: "int",
				snapshot_source: "string",
				snapshot_library: "string",
				retention_period_days: "int",
				is_deleted: "int",
				__ingest_ts: "timestamp",
			},
			rows: PAGE_ROWS.map((r, i) => ({
				session_id: r.session_id,
				block_key: r.is_deleted ? null : `p${i}`,
				distinct_id: r.distinct_id,
				first_timestamp: at(s(i)),
				last_timestamp: at(s(i + 30)),
				first_url: r.urls[0] ?? null,
				urls: JSON.stringify(r.urls),
				click_count: 0,
				keypress_count: 0,
				mouse_activity_count: 0,
				active_milliseconds: 0,
				console_log_count: 0,
				console_warn_count: 0,
				console_error_count: 0,
				size: 100,
				event_count: 10,
				snapshot_source: "web",
				snapshot_library: "web",
				retention_period_days: 30,
				is_deleted: r.is_deleted ?? 0,
				__ingest_ts: at(s(i + 32)),
			})),
		}),
		events: projectTable({
			columns: {
				session_id: "string",
				event: "string",
				person_key: "string",
				properties: "string",
				person_properties: "string",
				timestamp: "timestamp",
				__ingest_ts: "timestamp",
			},
			rows: PAGE_EVENTS.map((e, i) => ({
				...e,
				properties: JSON.stringify(e.properties),
				person_properties: "{}",
				timestamp: at(s(i)),
				__ingest_ts: at(s(i + 1)),
			})),
		}),
		persons: projectTable({
			columns: {
				id: "string",
				key: "string",
				properties: "string",
				is_deleted: "bool",
				version: "int",
			},
			rows: PAGE_PERSONS.map((p) => ({ ...p, properties: JSON.stringify(p.properties) })),
		}),
		person_distinct_ids: projectTable({
			columns: { distinct_id: "string", person_id: "string", version: "int" },
			rows: PAGE_DISTINCT_IDS,
		}),
		person_overrides: projectTable({
			columns: {
				from_person_key: "string",
				person_key: "string",
				version: "int",
				__ingest_ts: "timestamp",
			},
			rows: [],
		}),
	});

	/** The sessions DuckDB lists; and Basin SQL's engine the same, where it can be run. */
	const listed = async (fields: Partial<RecordingsList>) => {
		const duck = (
			(await pages.run(recordingsList(list(fields), local))).rows as Array<{ session_id: string }>
		)
			.map((r) => r.session_id)
			.sort();
		if (hasUv()) {
			const plan = recordingsList(list(fields), {
				project: "test",
				catalog: LOCAL_CATALOG,
				dialect: "r2sql",
			});
			expect(checkDialect(plan.sql)).toEqual([]);
			const fusion = datafusionWith(plan.sql, fusionTables())
				.map((r) => String(r.session_id))
				.sort();
			expect(fusion).toEqual(duck);
		}
		return duck;
	};

	const page = (
		operator: PropertyFilter["operator"],
		value?: string[],
	): Partial<RecordingsList> => ({
		conditions: [
			{
				kind: "visited_page",
				page: (value === undefined ? { operator } : { operator, value }) as never,
			},
		],
	});

	it("finds the pages a recording visited, a page at a time, as JSON writes them", async () => {
		expect(await listed(page("exact", ["https://example.com/pricing"]))).toEqual(["pages-a"]);
		// A quote in a page, escaped as JSON escapes it, and the value too.
		expect(await listed(page("exact", ['https://example.com/a"quote']))).toEqual(["pages-a"]);
		expect(await listed(page("icontains", ['"QUOTE']))).toEqual(["pages-a"]);
		expect(await listed(page("icontains", ["BILLING"]))).toEqual(["pages-b"]);
		expect(await listed(page("icontains", ["pricing", "billing"]))).toEqual(["pages-a", "pages-b"]);
		expect(await listed(page("starts_with", ["https://EXAMPLE.com/home"]))).toEqual(["pages-b"]);
		expect(await listed(page("ends_with", ["/home/"]))).toEqual(["pages-b"]);
		// Never across two pages, nor into JSON's own `[`, `,` and `"`.
		expect(await listed(page("icontains", ["pricing\nhttps"]))).toEqual([]);
		expect(await listed(page("icontains", ["["]))).toEqual([]);
		expect(await listed(page("exact", ["https://example.com/pricing,"]))).toEqual([]);
		// A regular expression, case and all, anchored to each page.
		expect(await listed(page("regex", ["/(pricing|billing)$"]))).toEqual(["pages-a", "pages-b"]);
		expect(await listed(page("regex", ["^https://example\\.com/H"]))).toEqual(["pages-b"]);
		expect(await listed(page("regex", ["pricing.*billing"]))).toEqual([]);
	});

	it("asks of a negative filter that no page match its positive form, as PostHog's", async () => {
		expect(await listed(page("not_icontains", ["billing"]))).toEqual(["pages-a", "pages-none"]);
		expect(await listed(page("is_not", ["https://example.com/pricing"]))).toEqual([
			"pages-b",
			"pages-none",
		]);
		expect(await listed(page("not_regex", ["^https"]))).toEqual(["pages-none"]);
		expect(await listed(page("is_set"))).toEqual(["pages-a", "pages-b"]);
		expect(await listed(page("is_not_set"))).toEqual(["pages-none"]);
	});

	it("keeps a deletion's row whatever else is asked, so a deleted session stays out", async () => {
		expect(await listed({ distinct_ids: ["d1"] })).toEqual(["pages-a"]);
		expect(await listed({ ...page("is_set"), distinct_ids: ["d1"] })).toEqual(["pages-a"]);
	});

	const plan = (value: string, operator: "exact" | "is_not" = "exact"): PropertyFilter => ({
		type: "person",
		key: "plan",
		operator,
		value: [value],
	});

	it("matches a person by whom a distinct id belongs to now, as they are now", async () => {
		// d2 was p1's, a pro: it is p2's now, and free.
		expect(await listed({ properties: [plan("free")] })).toEqual(["pages-b"]);
		expect(await listed({ properties: [plan("pro")] })).toEqual(["pages-a"]);
		expect(await listed({ properties: [plan("pro"), plan("free")] })).toEqual([]);
		expect(await listed({ properties: [plan("pro"), plan("free")], operand: "or" })).toEqual([
			"pages-a",
			"pages-b",
		]);
		// A distinct id that is no one's has no properties, and so no person to pass a filter.
		expect(await listed({ properties: [plan("pro", "is_not")] })).toEqual(["pages-b"]);
		expect(await listed({ test_accounts: [plan("pro", "is_not")] })).toEqual(["pages-b"]);
	});

	const vip = (operator: "exact" | "is_not"): PropertyFilter => ({
		type: "event",
		key: "vip",
		operator,
		value: ["true"],
	});

	it("blocks, under and, a session with an event that holds a negative filter's positive form", async () => {
		// `pages-none` has no events: none of them holds it.
		expect(await listed({ properties: [vip("is_not")] })).toEqual(["pages-b", "pages-none"]);
		expect(await listed({ test_accounts: [vip("is_not")] })).toEqual(["pages-b", "pages-none"]);
		// Under or, a match of its own: an event with it.
		expect(await listed({ properties: [vip("is_not")], operand: "or" })).toEqual(["pages-b"]);
		// The test account filters' block holds under or too.
		expect(
			await listed({ events: ["$pageview"], test_accounts: [vip("is_not")], operand: "or" }),
		).toEqual(["pages-b"]);
	});

	it("matches events and actions with filters of their own, any of them under or", async () => {
		const purchase = { event: "purchase", filters: vip("is_not") };
		const pageviewVip = { event: "$pageview", filters: vip("exact") };
		expect(await listed({ entities: [pageviewVip] })).toEqual(["pages-a"]);
		expect(await listed({ entities: [purchase] })).toEqual(["pages-b"]);
		expect(await listed({ entities: [pageviewVip, purchase], operand: "or" })).toEqual([
			"pages-a",
			"pages-b",
		]);
		const action = {
			event: null,
			action: { id: 1, steps: [{ event: "purchase" }] },
		};
		expect(await listed({ entities: [action] })).toEqual(["pages-b"]);
	});

	it("writes SQL R2 SQL takes, and counts what each subquery reads", () => {
		const built = recordingsList(
			list({
				events: ["$pageview"],
				entities: [{ event: "purchase", filters: vip("exact") }],
				properties: [
					plan("pro"),
					vip("is_not"),
					{ type: "session", key: "$channel_type", operator: "exact", value: ["Direct"] },
				],
				conditions: [
					{ kind: "visited_page", page: { operator: "regex", value: ["^https"] } },
					{ kind: "sum", filter: { key: "duration", operator: "gt", value: 5 } },
				],
				test_accounts: [plan("free", "is_not"), vip("exact")],
			}),
			{ project: "test" },
		);
		expect(checkDialect(built.sql)).toEqual([]);
		expect(built.reads).toContain("urls");
		const tables = (built.scans ?? []).map((scan) => scan.table);
		// The events once for each event match, the test accounts' one, the sessions and the block.
		expect(tables.filter((table) => table === "events")).toHaveLength(5);
		expect(tables.filter((table) => table === "person_distinct_ids")).toHaveLength(2);
	});
});
