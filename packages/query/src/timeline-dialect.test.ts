/**
 * A recording's timeline's reads (`timeline.ts`) as Basin SQL takes them,
 * and run in DataFusion, its engine, over the rows DuckDB answers from,
 * with the same answers: one session's events, PostHog's that a timeline
 * shows and the site's own, over a window, none of another session's or
 * another project's, an exception's large properties read as text; and its
 * console warnings and errors, over its blocks' arrivals. What the API makes
 * of them is `timeline.node.test.ts`'s (`@plovent/api`).
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import { DuckDbEngine } from "./duckdb.ts";
import {
	datafusionWith,
	type FusionTable,
	hasDuckDb,
	hasUv,
	projectTable,
} from "./engines.fixture.ts";
import { readTime } from "./instant.ts";
import { type Made, madeFixture, madeFusionTables, sessionId } from "./made.fixture.ts";
import { unkept } from "./project.fixture.ts";
import { writeFixture } from "./questions.fixture.ts";
import {
	type SessionConsoleRead,
	sessionConsolePlan,
	type SessionEventsRead,
	sessionEventsPlan,
} from "./timeline.ts";
import type { BuildOptions } from "./types.ts";

const ONE = sessionId(1, "2026-10-01");
const TWO = sessionId(2, "2026-10-01");
const at = (time: string) => `2026-10-01 ${time}`;

/** A stack of an exception, as ingest keeps one resolved: over the 2,000 bytes Basin SQL's JSON functions take. */
const FRAMES = Array.from({ length: 30 }, (_, i) => ({
	raw_id: `frame-${i}`,
	source: `src/components/checkout/step-${i}.tsx`,
	resolved_name: `handleStep${i}`,
	line: i,
	column: 7,
	in_app: true,
	resolved: true,
	lang: "javascript",
}));

const CHAIN =
	'button.primary:attr__id="buy"nth-child="1"nth-of-type="1"text="Buy now";body:nth-child="2"nth-of-type="1"';

const EVENTS: Made[] = [
	{
		person: "u1",
		event: "$pageview",
		at: at("10:00:00"),
		session: ONE,
		properties: { $current_url: "https://shop.example/", title: "Shop" },
	},
	{
		person: "u1",
		event: "$feature_flag_called",
		at: at("10:00:01"),
		session: ONE,
		properties: { $feature_flag: "checkout-v2", $feature_flag_response: "test" },
	},
	{
		person: "u1",
		event: "$autocapture",
		at: at("10:00:05"),
		session: ONE,
		properties: {
			$event_type: "click",
			$el_text: "Buy now",
			$current_url: "https://shop.example/",
		},
		elements_chain: CHAIN,
	},
	// Points behind a heatmap, a person's properties, a vital: none a timeline's.
	{ person: "u1", event: "$$heatmap", at: at("10:00:06"), session: ONE },
	{ person: "u1", event: "$set", at: at("10:00:07"), session: ONE },
	{ person: "u1", event: "$web_vitals", at: at("10:00:08"), session: ONE },
	{ person: "u1", event: "signed_up", at: at("10:00:10"), session: ONE },
	{
		person: "u1",
		event: "$exception",
		at: at("10:00:12"),
		session: ONE,
		properties: {
			$exception_issue_id: "0199a1b2-0000-7000-8000-00000000e001",
			$exception_list: [
				{
					type: "TypeError",
					value: "Cannot read properties of undefined (reading 'total')",
					stacktrace: { type: "resolved", frames: FRAMES },
				},
			],
		},
	},
	// Before the window, another session's, and none at all.
	{ person: "u1", event: "$pageview", at: at("09:40:00"), session: ONE },
	{ person: "u2", event: "$pageview", at: at("10:00:03"), session: TWO },
	{ person: "u2", event: "signed_up", at: at("10:00:04"), session: null },
];

const WINDOW = { from: new Date("2026-10-01T09:55:00Z"), to: new Date("2026-10-01T10:30:00Z") };
const ARRIVALS = { from: new Date("2026-10-01T09:00:00Z"), to: new Date("2026-10-01T12:00:00Z") };

/** Console lines as `/s/` keeps them: posthog-js's in their JSON quotes. */
const LINES = [
	{ session: ONE, level: "info", message: '"loaded"', at: "10:00:02", arrived: "10:01:00" },
	{ session: ONE, level: "warn", message: '"deprecated API"', at: "10:00:04", arrived: "10:01:00" },
	{
		session: ONE,
		level: "error",
		message: '"TypeError: total"',
		at: "10:00:12",
		arrived: "10:01:00",
	},
	{ session: TWO, level: "error", message: '"not this one"', at: "10:00:12", arrived: "10:01:00" },
	// Its block arrived long after the blocks read: not one of theirs.
	{ session: ONE, level: "error", message: '"late"', at: "10:00:13", arrived: "13:00:00" },
];

const events = (limit = 50): SessionEventsRead => ({ session_id: ONE, window: WINDOW, limit });
const lines = (limit = 50): SessionConsoleRead => ({ session_id: ONE, arrivals: ARRIVALS, limit });

describe("a timeline's reads, as Basin SQL takes them", () => {
	const basin: BuildOptions = { project: "test", dialect: "r2sql" };
	for (const [name, plan] of [
		["the events", sessionEventsPlan(events(), basin)],
		["the console lines", sessionConsolePlan(lines(), basin)],
	] as const) {
		it(name, () => {
			expect(checkDialect(plan.sql)).toEqual([]);
			// And keeps every read to its project, as the tables hold every project's.
			expect(unkept(plan)).toEqual([]);
			// Properties are read as their text: no JSON function, whatever their size.
			expect(plan.sql).not.toMatch(/json_/i);
		});
	}
});

/** Rows to compare across the engines: each time as epoch ms, in the order asked. */
const timed = (rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> =>
	rows.map((row) => ({ ...row, timestamp: readTime(row.timestamp) }));

describe.skipIf(!hasDuckDb() || !hasUv())("a timeline's reads, in both engines", () => {
	let dir = "";
	let engine: DuckDbEngine;
	const local = { project: "test", catalog: LOCAL_CATALOG } as const;
	const iso = (time: string) => `2026-10-01 ${time}`;

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "timeline-"));
		const tables = writeFixture(madeFixture(EVENTS), dir);
		const consoleRows = ["test", "other"].flatMap((project) =>
			LINES.map((line) =>
				JSON.stringify({
					project_id: project,
					session_id: line.session,
					level: line.level,
					message: project === "test" ? line.message : '"leaked"',
					timestamp: iso(line.at),
					__ingest_ts: iso(line.arrived),
				}),
			),
		);
		writeFileSync(join(dir, "console.jsonl"), consoleRows.join("\n"));
		execFileSync("duckdb", [
			"-c",
			`COPY (SELECT project_id, session_id, level, message, CAST(timestamp AS TIMESTAMP) AS timestamp,
			              CAST(__ingest_ts AS TIMESTAMP) AS __ingest_ts
			       FROM read_json('${join(dir, "console.jsonl")}', format = 'newline_delimited'))
			 TO '${join(dir, "console.parquet")}' (FORMAT PARQUET);`,
		]);
		engine = new DuckDbEngine({
			tables: { ...tables, console_logs: join(dir, "console.parquet") },
		});
	});

	afterAll(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	/** The events as DataFusion takes them, their element chains among their columns. */
	function fusionTables(): Record<string, FusionTable> {
		const made = madeFusionTables(EVENTS);
		const table = made.events as FusionTable;
		const chains = new Map(
			EVENTS.map((event, i) => [`e${String(i).padStart(6, "0")}`, event.elements_chain ?? null]),
		);
		return {
			...made,
			events: {
				columns: { ...table.columns, elements_chain: "string" },
				rows: table.rows.map((row) => ({
					...row,
					elements_chain: chains.get(String(row.event_id).replace(/^other-(own-)?/, "")) ?? null,
				})),
			},
			console_logs: projectTable({
				columns: {
					session_id: "string",
					level: "string",
					message: "string",
					timestamp: "timestamp",
					__ingest_ts: "timestamp",
				},
				rows: LINES.map((line) => ({
					session_id: line.session,
					level: line.level,
					message: line.message,
					timestamp: iso(line.at),
					__ingest_ts: iso(line.arrived),
				})),
			}),
		};
	}

	it("reads the session's events in order: PostHog's a timeline shows, and the site's own", async () => {
		const duck = timed(
			(await engine.run(sessionEventsPlan(events(), { ...local, dialect: "duckdb" }))).rows,
		);
		expect(duck.map((row) => row.event)).toEqual([
			"$pageview",
			"$feature_flag_called",
			"$autocapture",
			"signed_up",
			"$exception",
		]);
		const click = duck[2] as Record<string, unknown>;
		expect(click).toMatchObject({ url: "https://shop.example/", elements_chain: CHAIN });
		const exception = duck[4] as Record<string, unknown>;
		expect(String(exception.properties).length).toBeGreaterThan(2000);
		expect(JSON.parse(String(exception.properties))).toMatchObject({
			$exception_issue_id: "0199a1b2-0000-7000-8000-00000000e001",
		});
		const fusion = timed(
			datafusionWith(
				sessionEventsPlan(events(), { ...local, dialect: "r2sql" }).sql,
				fusionTables(),
			),
		);
		expect(fusion).toEqual(duck);
	});

	it("asks one row more than it keeps, which says there were more", async () => {
		const duck = (await engine.run(sessionEventsPlan(events(2), { ...local, dialect: "duckdb" })))
			.rows;
		expect(duck.map((row) => row.event)).toEqual([
			"$pageview",
			"$feature_flag_called",
			"$autocapture",
		]);
		const fusion = datafusionWith(
			sessionEventsPlan(events(2), { ...local, dialect: "r2sql" }).sql,
			fusionTables(),
		);
		expect(fusion.map((row) => row.event)).toEqual(duck.map((row) => row.event));
	});

	it("reads its console warnings and errors over its blocks' arrivals, none of another's", async () => {
		const duck = timed(
			(await engine.run(sessionConsolePlan(lines(), { ...local, dialect: "duckdb" }))).rows,
		);
		expect(duck).toEqual([
			{ timestamp: Date.parse("2026-10-01T10:00:04Z"), level: "warn", message: '"deprecated API"' },
			{
				timestamp: Date.parse("2026-10-01T10:00:12Z"),
				level: "error",
				message: '"TypeError: total"',
			},
		]);
		const fusion = timed(
			datafusionWith(
				sessionConsolePlan(lines(), { ...local, dialect: "r2sql" }).sql,
				fusionTables(),
			),
		);
		expect(fusion).toEqual(duck);
	});
});
