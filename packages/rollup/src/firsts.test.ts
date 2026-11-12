/**
 * The first-seen table's ledger, through DuckDB: what it writes is each
 * person and name's first events exactly, what it checks it finds whole, and
 * what goes wrong — a send lost, a send landing twice, an earlier event
 * arriving late, an hour with more firsts than an answer holds — it mends,
 * until the table holds every first. And a first-time trend read from it
 * then answers as one read from every event.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	LOCAL_CATALOG,
	type QueryEngine,
	type QueryPlan,
	readTrend,
	type TrendQuery,
	trendQuery,
} from "@plovent/query";
import { DuckDbEngine } from "@plovent/query/duckdb";
import { EVENTS_SCHEMA } from "@plovent/schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type FirstsRecord, maintainFirsts, MemoryFirstsStore } from "./firsts.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const at = (text: string) => Date.parse(text);
const build = { catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;

/** A stream that can land a send twice, or lose it, or hold it until told to land it. */
class Stream {
	readonly records: FirstsRecord[] = [];
	readonly held: FirstsRecord[] = [];
	mode: "once" | "twice" | "lost" | "held" = "once";
	async send(records: FirstsRecord[]): Promise<void> {
		if (this.mode === "lost") return;
		if (this.mode === "held") {
			this.held.push(...records);
			return;
		}
		this.records.push(...records);
		if (this.mode === "twice") this.records.push(...records);
	}
	land(): void {
		this.records.push(...this.held.splice(0));
	}
}

/** The stream's JSON, read back as the table: text, and times cast from RFC 3339. */
const COLUMNS = EVENTS_SCHEMA.map((c) => `${c.name}: 'VARCHAR'`).join(", ");
// Each column as its type: a weight (`sample_interval`) a whole number, as the table keeps it.
const AS_TABLE = EVENTS_SCHEMA.map((c) =>
	c.type === "timestamp"
		? `CAST(${c.name} AS TIMESTAMP) AS ${c.name}`
		: c.type === "int32"
			? `CAST(${c.name} AS INTEGER) AS ${c.name}`
			: c.name,
).join(", ");

describe.skipIf(!hasDuckDb())("the first-seen table's ledger", () => {
	let dir = "";
	let events = "";

	/**
	 * 1,000 events from 10:00, one every 37 s, twenty people and three names,
	 * arriving up to four minutes later; one pair's first twice in a
	 * millisecond; and `late` earlier events, arriving after 15:00.
	 */
	function writeEvents(options: { late?: number; crowd?: number } = {}) {
		const nulls = [
			"session_id",
			"window_id",
			"elements_chain",
			"lib",
			"lib_version",
			"url",
			"host",
			"pathname",
			"referrer",
			"country",
			"region",
			"city",
			"os",
			"device_type",
			"referring_domain",
			"utm_source",
			"utm_medium",
			"utm_campaign",
			"utm_term",
			"utm_content",
			"decision_id",
		]
			.map((c) => `CAST(NULL AS VARCHAR) AS ${c}`)
			.join(", ");
		// A person's key is `a` and fifteen hex digits: sixteen zeros are no one's (NO_PERSON_KEY).
		const row = (id: string, name: string, ts: string, arrived: string, key: string) =>
			`SELECT ${id} AS event_id, 'p' AS project_id, ${name} AS event, ${ts} AS timestamp,
			        ${arrived} AS ingested_at, 'd-' || ${key} AS distinct_id, 'person-' || ${key} AS person_id,
			        ${key} AS person_key, ${nulls},
			        CASE WHEN hash(${id}) % 2 = 0 THEN 'Chrome' ELSE 'Safari' END AS browser, '{}' AS properties,
			        '{}' AS person_properties, CAST(NULL AS TIMESTAMP) AS person_created_at,
			        'full' AS person_mode, '{}' AS groups, CAST(NULL AS INTEGER) AS sample_interval,
			        ${arrived} + INTERVAL 30 SECOND AS __ingest_ts`;
		const parts = [
			`${row(
				"printf('e%05d', i)",
				"CASE i % 3 WHEN 0 THEN '$pageview' WHEN 1 THEN 'click' ELSE 'signup' END",
				"TIMESTAMP '2026-09-20 10:00:00' + to_seconds(i * 37)",
				"TIMESTAMP '2026-09-20 10:00:00' + to_seconds(i * 37 + (i % 5) * 60)",
				"printf('a%015x', i % 20)",
			)} FROM range(0, 1000) t(i)`,
			// Person 1's first click, twice in its millisecond, arriving together.
			`${row(
				"'tie'",
				"'click'",
				"TIMESTAMP '2026-09-20 10:00:00' + to_seconds(1 * 37)",
				"TIMESTAMP '2026-09-20 10:00:00' + to_seconds(1 * 37 + 60)",
				"printf('a%015x', 1)",
			)}`,
		];
		if (options.late) {
			// Earlier than everything, and arriving at 15:10: each the new first of its pair.
			parts.push(
				`${row(
					"printf('late%03d', i)",
					"CASE i % 3 WHEN 0 THEN '$pageview' WHEN 1 THEN 'click' ELSE 'signup' END",
					"TIMESTAMP '2026-09-20 09:00:00' + to_seconds(i * 60)",
					"TIMESTAMP '2026-09-20 15:10:00' + to_seconds(i)",
					"printf('a%015x', i % 20)",
				)} FROM range(0, ${options.late}) t(i)`,
			);
		}
		if (options.crowd) {
			// A crowd of new people in the 13:00 hour: one first each.
			parts.push(
				`${row(
					"printf('c%06d', i)",
					"'$pageview'",
					"TIMESTAMP '2026-09-20 13:00:00' + to_milliseconds(i)",
					"TIMESTAMP '2026-09-20 13:00:00' + to_milliseconds(i)",
					"printf('%016x', hash(i + 1000))",
				)} FROM range(0, ${options.crowd}) t(i)`,
			);
		}
		execFileSync("duckdb", [
			"-c",
			`COPY (${parts.join("\nUNION ALL\n")}) TO '${events}' (FORMAT PARQUET);`,
		]);
	}

	/** DuckDB, with the first-seen table as the stream has written it so far. */
	function engineOver(stream: Stream): QueryEngine {
		return {
			run: async (plan: QueryPlan) => {
				const firsts = join(dir, "firsts.parquet");
				const lines = join(dir, "firsts.jsonl");
				writeFileSync(lines, stream.records.map((r) => JSON.stringify(r)).join("\n"));
				execFileSync("duckdb", [
					"-c",
					`COPY (SELECT *, ingested_at + INTERVAL 1 HOUR AS __ingest_ts FROM (
					         SELECT ${AS_TABLE}
					         FROM read_json('${lines}', format = 'newline_delimited', columns = {${COLUMNS}})))
					 TO '${firsts}' (FORMAT PARQUET);`,
				]);
				return new DuckDbEngine({
					tables: {
						events,
						person_event_first: firsts,
						person_overrides: join(dir, "overrides.parquet"),
					},
				}).run(plan);
			},
		};
	}

	/** Each pair's first events, by id, in the events table and in what the stream holds. */
	async function firsts(stream: Stream): Promise<{ want: string[]; got: string[] }> {
		const firstsOf = (table: string) =>
			`SELECT DISTINCT event_id FROM (
			   SELECT event_id, timestamp, min(timestamp) OVER (PARTITION BY person_key, event) AS m FROM ${table})
			 WHERE timestamp = m ORDER BY event_id`;
		const engine = engineOver(stream);
		const run = async (sql: string) =>
			(await engine.run({ sql, reads: [], tables: [], source: "raw" })).rows.map((row) =>
				String(row.event_id),
			);
		return { want: await run(firstsOf("events")), got: await run(firstsOf("person_event_first")) };
	}

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "firsts-ledger-"));
		events = join(dir, "events.parquet");
		execFileSync("duckdb", [
			"-c",
			`COPY (SELECT 'p' AS project_id, 'x' AS from_person_key, 'y' AS person_key, CAST(1 AS BIGINT) AS version WHERE false)
			 TO '${join(dir, "overrides.parquet")}' (FORMAT PARQUET);`,
		]);
	});
	afterAll(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	it("writes each pair's first events, checks them once landed, and answers up to what it checked", async () => {
		writeEvents();
		const stream = new Stream();
		const store = new MemoryFirstsStore();
		const engine = engineOver(stream);
		const written = await maintainFirsts(engine, store, stream, {
			build,
			now: () => at("2026-09-20T22:00:00Z"),
		});
		// From the first arrival's hour to the last settled one.
		expect(written.hours_written).toBe(11);
		// Sixty pairs, one of them with two firsts in a millisecond.
		expect(written.rows_written).toBe(61);
		const { want, got } = await firsts(stream);
		expect(want).toContain("tie");
		expect(got).toEqual(want);
		expect((await store.firstsCover()).up_to).toBeUndefined();

		const checked = await maintainFirsts(engine, store, stream, {
			build,
			now: () => at("2026-09-20T22:20:00Z"),
		});
		expect(checked).toMatchObject({ hours_checked: 11, hours_mended: 0, rows_mended: 0 });
		// Every hour it wrote is checked: it answers arrivals before 21:00, and events after.
		expect(await store.firstsCover()).toEqual({
			covered: false,
			up_to: at("2026-09-20T21:00:00Z"),
		});
	});

	it("sends again what never landed, and finds a send that landed twice whole", async () => {
		for (const mode of ["lost", "twice"] as const) {
			writeEvents();
			const stream = new Stream();
			const store = new MemoryFirstsStore();
			const engine = engineOver(stream);
			stream.mode = mode;
			await maintainFirsts(engine, store, stream, { build, now: () => at("2026-09-20T22:00:00Z") });
			stream.mode = "once";
			const checked = await maintainFirsts(engine, store, stream, {
				build,
				now: () => at("2026-09-20T22:20:00Z"),
			});
			expect(checked.rows_mended, mode).toBe(mode === "lost" ? 61 : 0);
			const again = await maintainFirsts(engine, store, stream, {
				build,
				now: () => at("2026-09-20T22:40:00Z"),
			});
			expect(again.rows_mended, mode).toBe(0);
			const { want, got } = await firsts(stream);
			expect(got, mode).toEqual(want);
			expect((await store.firstsCover()).up_to, mode).toBe(at("2026-09-20T22:00:00Z"));
		}
	});

	it("counts what a run wrote an hour before as written, though it has not landed", async () => {
		writeEvents();
		const stream = new Stream();
		const store = new MemoryFirstsStore();
		const engine = engineOver(stream);
		stream.mode = "held";
		// An hour at a time, as a run catching up writes when its answers are full.
		const report = await maintainFirsts(engine, store, stream, {
			build,
			hours_per_query: 1,
			now: () => at("2026-09-20T22:00:00Z"),
		});
		expect(report.hours_written).toBe(11);
		// Each pair once: no hour wrote again what an earlier one had.
		expect(report.rows_written).toBe(61);
		stream.mode = "once";
		stream.land();
		const checked = await maintainFirsts(engine, store, stream, {
			build,
			now: () => at("2026-09-20T22:20:00Z"),
		});
		expect(checked).toMatchObject({ hours_checked: 11, rows_mended: 0 });
		const { want, got } = await firsts(stream);
		expect(got).toEqual(want);
	});

	it("writes an earlier event that arrives late as its pair's first, and keeps the one it supersedes", async () => {
		writeEvents({ late: 12 });
		const stream = new Stream();
		const store = new MemoryFirstsStore();
		const engine = engineOver(stream);
		// An hour at a time, so the late events come after the firsts they supersede.
		const report = await maintainFirsts(engine, store, stream, {
			build,
			hours_per_query: 1,
			now: () => at("2026-09-20T22:00:00Z"),
		});
		expect(report.rows_written).toBe(61 + 12);
		const { want, got } = await firsts(stream);
		expect(got).toEqual(want);
		expect(want.filter((id) => id.startsWith("late"))).toHaveLength(12);
	});

	it("asks an hour with more firsts than an answer holds a sixteenth of its people at a time", async () => {
		writeEvents({ crowd: 12_000 });
		const stream = new Stream();
		const store = new MemoryFirstsStore();
		const engine = engineOver(stream);
		const report = await maintainFirsts(engine, store, stream, {
			build,
			now: () => at("2026-09-20T22:00:00Z"),
		});
		expect(report.rows_written).toBe(61 + 12_000);
		expect(report.crowded).toBe(0);
		const checked = await maintainFirsts(engine, store, stream, {
			build,
			now: () => at("2026-09-20T22:20:00Z"),
		});
		expect(checked.rows_mended).toBe(0);
		const { want, got } = await firsts(stream);
		expect(got).toEqual(want);
	}, 60_000);

	it("answers a first-time trend from what it wrote as from every event", async () => {
		writeEvents({ late: 12 });
		const stream = new Stream();
		const store = new MemoryFirstsStore();
		const engine = engineOver(stream);
		await maintainFirsts(engine, store, stream, { build, now: () => at("2026-09-20T22:00:00Z") });
		await maintainFirsts(engine, store, stream, { build, now: () => at("2026-09-20T22:20:00Z") });
		const query: TrendQuery = {
			window: {
				from: new Date(at("2026-09-20T00:00:00Z")),
				to: new Date(at("2026-09-21T00:00:00Z")),
			},
			interval: "hour",
			zone: "UTC",
			week_start: "sunday",
			series: [
				{ event: "click", math: "first_time_for_user" },
				{
					event: null,
					math: "first_time_for_user",
					filters: { type: "event", key: "$browser", operator: "exact", value: ["Chrome"] },
				},
			],
		};
		const raw = readTrend(
			query,
			(await engine.run(trendQuery(query, { ...build, project: "p", source: "raw" }))).rows,
		);
		const until = (await store.firstsCover()).up_to as number;
		const table = trendQuery(query, { ...build, project: "p", rollup_until: new Date(until) });
		expect(table.derived?.map((read) => read.table)).toEqual(["firsts"]);
		expect(readTrend(query, (await engine.run(table)).rows)).toEqual(raw);
		// Four of the twenty people's first clicks are late ones, at 09:00.
		expect(raw.lines[0]?.values[9]).toBe(4);
		expect(raw.lines[0]?.total).toBe(20);
	});
});
