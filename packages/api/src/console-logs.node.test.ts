/**
 * Recordings found by their console lines (REPLAY.md §5): the `recordings`
 * question's `console_log_filters`, through `handleApi`, over summary rows
 * and console lines in DuckDB.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 6e7cc9fffbd5e1ec4e3aa947adea9de46aa962c2:
 * `posthog/session_recordings/queries/test/listing_recordings/test_session_recording_list_from_query.py`
 * (`test_operand_or_filters`, `test_filter_for_recordings_with_console_logs`,
 * `…_and_explicit_date_range`, `…_with_console_warns`, `…_with_console_errors`,
 * `…_with_mixed_console_counts`, `test_filter_for_recordings_by_console_text`).
 * PostHog's helper writes a session's summary row and a line per message at
 * its start, each message as given, without posthog-js's quotes; so do these.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCAL_CATALOG } from "@plovent/query";
import { DuckDbEngine } from "@plovent/query/duckdb";
import { afterAll, describe, expect, it } from "vitest";
import { type ApiEnv, handleApi } from "./api.ts";
import type { Recordings } from "./recordings.ts";
import { MemoryTokenStore } from "./tokens.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const ADMIN = "admin-secret-for-tests";
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "p1" };

/** PostHog's class clock, and the one most of its console tests travel to. */
const CLASS_NOW = Date.parse("2021-01-01T13:46:23Z");
const TRAVELLED = Date.parse("2021-01-21T20:00:00Z");
/** PostHog's `an_hour_ago`: an hour before now, its seconds zeroed. */
const anHourAgo = (now: number) => Math.floor((now - 3_600_000) / 60_000) * 60_000;

type Level = "info" | "warn" | "error";

/** PostHog's `produce_replay_summary`: a session's row, and a line per message at its start. */
interface Summary {
	session: string;
	at: number;
	log?: number;
	warn?: number;
	error?: number;
	lines?: Partial<Record<Level, string[]>>;
}

const dirs: string[] = [];
afterAll(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function engineOf(summaries: Summary[]): DuckDbEngine {
	const dir = mkdtempSync(join(tmpdir(), "api-console-"));
	dirs.push(dir);
	const iso = (at: number) => new Date(at).toISOString().replace("T", " ").replace("Z", "");
	const rows = summaries.map((s) =>
		JSON.stringify({
			session_id: s.session,
			project_id: "p1",
			distinct_id: "user",
			person_id: "",
			first_timestamp: iso(s.at),
			last_timestamp: iso(s.at + 1000),
			block_key: `block-${s.session}`,
			first_url: null,
			urls: "[]",
			click_count: 0,
			keypress_count: 0,
			mouse_activity_count: 0,
			active_milliseconds: 0,
			console_log_count: s.log ?? 0,
			console_warn_count: s.warn ?? 0,
			console_error_count: s.error ?? 0,
			size: 0,
			event_count: 0,
			message_count: 1,
			snapshot_source: "web",
			snapshot_library: "web",
			snapshot_mode: null,
			retention_period_days: 30,
			is_deleted: 0,
			__ingest_ts: iso(s.at + 2000),
		}),
	);
	const lines = summaries.flatMap((s) =>
		Object.entries(s.lines ?? {}).flatMap(([level, messages]) =>
			messages.map((message) =>
				JSON.stringify({
					session_id: s.session,
					level,
					message,
					timestamp: iso(s.at),
					__ingest_ts: iso(s.at + 2000),
				}),
			),
		),
	);
	writeFileSync(join(dir, "rows.jsonl"), rows.join("\n"));
	// DuckDB reads no columns from an empty file: one line no query finds keeps them.
	const none = JSON.stringify({
		session_id: "none",
		level: "none",
		message: "",
		timestamp: "1970-01-01 00:00:00",
		__ingest_ts: "1970-01-01 00:00:00",
	});
	writeFileSync(join(dir, "console.jsonl"), [none, ...lines].join("\n"));
	execFileSync("duckdb", [
		"-c",
		`COPY (SELECT * REPLACE (CAST(first_timestamp AS TIMESTAMP) AS first_timestamp,
		                         CAST(last_timestamp AS TIMESTAMP) AS last_timestamp,
		                         CAST(__ingest_ts AS TIMESTAMP) AS __ingest_ts)
		       FROM read_json('${join(dir, "rows.jsonl")}', format = 'newline_delimited'))
		 TO '${join(dir, "recordings.parquet")}' (FORMAT PARQUET);
		 COPY (SELECT 'p1' AS project_id, session_id, level, message, CAST(timestamp AS TIMESTAMP) AS timestamp,
		              CAST(__ingest_ts AS TIMESTAMP) AS __ingest_ts
		       FROM read_json('${join(dir, "console.jsonl")}', format = 'newline_delimited'))
		 TO '${join(dir, "console.parquet")}' (FORMAT PARQUET);`,
	]);
	return new DuckDbEngine({
		tables: {
			session_replay_events: join(dir, "recordings.parquet"),
			console_logs: join(dir, "console.parquet"),
		},
	});
}

const recordings: Recordings = {
	store: {
		put: async () => {},
		get: async () => null,
		list: async () => [],
		delete: async () => {},
	},
	rows: { emit: async () => {} },
	hide: async () => ({}),
};

async function ask(
	summaries: Summary[],
	now: number,
	question: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
	const response = await handleApi(
		new Request("https://example.com/v0/query", {
			method: "POST",
			headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
			body: JSON.stringify({ kind: "recordings", ...question }),
		}),
		ENV,
		{
			tokens: new MemoryTokenStore(),
			now: () => now,
			engine: engineOf(summaries),
			build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
			recordings,
		},
	);
	if (!response) throw new Error("not an API path");
	const text = await response.text();
	return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
}

type Recording = { id: string } & Record<string, unknown>;

async function found(
	summaries: Summary[],
	now: number,
	question: Record<string, unknown>,
): Promise<Recording[]> {
	const answer = await ask(summaries, now, question);
	expect(answer.status, JSON.stringify(answer.body)).toBe(200);
	return (answer.body.results as { recordings: Recording[] }).recordings;
}

/** PostHog's `_assert_query_matches_session_ids`: the ids, sorted. */
async function ids(summaries: Summary[], now: number, question: Record<string, unknown>) {
	return (await found(summaries, now, question)).map((r) => r.id).sort();
}

const level = (value: string[]) => ({ key: "level", value, operator: "exact", type: "log_entry" });
const message = (value: string, operator = "exact") => ({
	key: "message",
	value,
	operator,
	type: "log_entry",
});

describe.skipIf(!hasDuckDb())("recordings, by their console lines, as PostHog lists them", () => {
	describe("test_operand_or_filters", () => {
		const at = anHourAgo(CLASS_NOW);
		const sessions: Summary[] = [
			{ session: "both_log_filters", at, log: 1, lines: { info: ["random"] } },
			{ session: "one_log_filter", at, warn: 1, lines: { warn: ["warn"] } },
		];
		it.each([
			["neither has a warning that says random", [level(["warn"]), message("random")], "and", []],
			["AND matches one", [level(["info"]), message("random")], "and", ["both_log_filters"]],
			["only one warns", [level(["warn"])], "and", ["one_log_filter"]],
			["only one says random", [message("random")], "and", ["both_log_filters"]],
			[
				"OR matches both",
				[level(["warn"]), message("random")],
				"or",
				["both_log_filters", "one_log_filter"],
			],
		])("%s", async (_case, console_log_filters, operand, want) => {
			expect(await ids(sessions, CLASS_NOW, { console_log_filters, operand })).toEqual(want);
		});
	});

	it.each<[string, Level, "console_log_count" | "console_warn_count" | "console_error_count"]>([
		["test_filter_for_recordings_with_console_logs", "info", "console_log_count"],
		["test_filter_for_recordings_with_console_warns", "warn", "console_warn_count"],
		["test_filter_for_recordings_with_console_errors", "error", "console_error_count"],
	])("%s", async (_test, wanted, count) => {
		const at = anHourAgo(TRAVELLED);
		const sessions: Summary[] = [
			{
				session: "with-logs-session-0199",
				at,
				[wanted === "info" ? "log" : wanted]: 4,
				lines: { [wanted]: [wanted, wanted, wanted] },
			},
			{ session: "no-logs-session-0199", at },
		];
		const rows = await found(sessions, TRAVELLED, {
			console_log_filters: [level([wanted])],
			operand: "and",
		});
		expect(rows.map((r) => [r.id, r[count]])).toEqual([["with-logs-session-0199", 4]]);
		const other = wanted === "info" ? "warn" : "info";
		expect(
			await ids(sessions, TRAVELLED, { console_log_filters: [level([other])], operand: "and" }),
		).toEqual([]);
	});

	it("test_filter_for_recordings_with_console_logs_and_explicit_date_range", async () => {
		const sessions: Summary[] = [
			{
				session: "with-logs-session-0199",
				at: anHourAgo(CLASS_NOW),
				log: 4,
				lines: { info: ["info", "info", "info"] },
			},
		];
		expect(
			await ids(sessions, CLASS_NOW, {
				console_log_filters: [level(["info"])],
				operand: "and",
				window: { from: "-3d", to: "2021-01-01" },
			}),
		).toEqual(["with-logs-session-0199"]);
	});

	it("test_filter_for_recordings_with_mixed_console_counts", async () => {
		const at = anHourAgo(TRAVELLED);
		const four = (text: string) => [text, text, text, text];
		const sessions: Summary[] = [
			{ session: "with-logs-session", at, log: 4, lines: { info: four("info") } },
			{ session: "with-warns-session", at, warn: 4, lines: { warn: four("warn") } },
			{ session: "with-errors-session", at, error: 4, lines: { error: four("error") } },
			{
				session: "with-two-session",
				at,
				error: 4,
				log: 3,
				lines: { error: four("error"), info: ["info", "info", "info"] },
			},
		];
		expect(
			await ids(sessions, TRAVELLED, {
				console_log_filters: [level(["warn", "error"])],
				operand: "and",
			}),
		).toEqual(["with-errors-session", "with-two-session", "with-warns-session"]);
		expect(
			await ids(sessions, TRAVELLED, { console_log_filters: [level(["info"])], operand: "and" }),
		).toEqual(["with-logs-session", "with-two-session"]);
	});

	describe("test_filter_for_recordings_by_console_text", () => {
		const at = anHourAgo(TRAVELLED);
		const numbered = (text: string, n: number) =>
			Array.from({ length: n }, (_, i) => `${text} message ${i + 1}`);
		const sessions: Summary[] = [
			{ session: "with-logs-session", at, log: 4, lines: { info: numbered("log", 4) } },
			{ session: "with-warns-session", at, warn: 5, lines: { warn: numbered("warn", 5) } },
			{ session: "with-errors-session", at, error: 4, lines: { error: numbered("error", 4) } },
			{
				session: "with-two-session",
				at,
				error: 4,
				log: 3,
				lines: { error: numbered("error", 4), info: numbered("log", 3) },
			},
			{
				session: "with-no-matches-session",
				at,
				error: 4,
				log: 3,
				lines: { info: numbered("log", 3) },
			},
		];
		it.each([
			[
				"OR: message 4 in a warning or an error, or anywhere",
				[level(["warn", "error"]), message("message 4", "icontains")],
				"or",
				["with-errors-session", "with-logs-session", "with-two-session", "with-warns-session"],
			],
			[
				"AND: message 4 in a warning or an error",
				[level(["warn", "error"]), message("message 4", "icontains")],
				"and",
				["with-errors-session", "with-two-session", "with-warns-session"],
			],
			[
				"AND: message 5 only in a warning",
				[level(["warn", "error"]), message("message 5", "icontains")],
				"and",
				["with-warns-session"],
			],
			[
				"AND: message 5 at no info",
				[level(["info"]), message("message 5", "icontains")],
				"and",
				[],
			],
		])("%s", async (_case, console_log_filters, operand, want) => {
			expect(await ids(sessions, TRAVELLED, { console_log_filters, operand })).toEqual(want);
		});
	});
});

describe.skipIf(!hasDuckDb())("console log filters, as this API reads them", () => {
	const at = anHourAgo(CLASS_NOW);
	const sessions: Summary[] = [
		{ session: "s1", at, error: 1, lines: { error: ['"TypeError: x is undefined"'] } },
	];

	it("take posthog-js's messages as it sends them, quotes and all", async () => {
		const asked = (filter: Record<string, unknown>) =>
			ids(sessions, CLASS_NOW, { console_log_filters: [filter] });
		expect(await asked(message('"TypeError: x is undefined"'))).toEqual(["s1"]);
		expect(await asked(message("TypeError: x is undefined"))).toEqual([]);
		expect(await asked(message("typeerror", "icontains"))).toEqual(["s1"]);
		expect(await asked(message('^"TypeError', "regex"))).toEqual(["s1"]);
		expect(await asked({ key: "message", operator: "is_set" })).toEqual(["s1"]);
		// `type` may be left out: these are console filters, whatever it says.
		expect(await asked({ key: "level", value: "error" })).toEqual(["s1"]);
	});

	it.each([
		[{ key: "url", value: "x" }, "console_log_filters[0].key"],
		[{ key: "level", operator: "gt", value: 1 }, "console_log_filters[0].operator"],
		[{ key: "message", operator: "regex", value: "(?<=a)b" }, "console_log_filters[0].value"],
		[{ key: "level", value: [] }, "console_log_filters[0].value"],
		[{ key: "level", type: "event", value: "error" }, "console_log_filters[0].type"],
	])("refuses %j", async (filter, attr) => {
		const refused = await ask(sessions, CLASS_NOW, { console_log_filters: [filter] });
		expect(refused.status).toBe(400);
		expect(refused.body).toMatchObject({ attr });
	});
});
