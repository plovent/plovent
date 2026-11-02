/**
 * The revenue table's ledger, through DuckDB: what it writes is each revenue
 * event once, what it checks it finds whole, and what goes wrong — a send
 * lost, a send landing twice, an event the events table holds twice, an
 * event arriving late — it mends, until the table holds every revenue event.
 * Naming another revenue event starts it again, adding that event's history
 * and nothing it held. And a person's revenue read from it, and from the
 * events since, is the same as one read from every event.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DIALECTS,
	LOCAL_CATALOG,
	personRevenueSql,
	type QueryEngine,
	type QueryPlan,
	type RevenueReads,
} from "@plovent/query";
import { DuckDbEngine } from "@plovent/query/duckdb";
import { EVENTS_SCHEMA } from "@plovent/schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { maintainRevenueEvents, MemoryRevenueStore, type RevenueRecord } from "./revenue.ts";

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

/** A stream that can land a send twice, or lose it. */
class Stream {
	readonly records: RevenueRecord[] = [];
	mode: "once" | "twice" | "lost" = "once";
	async send(records: RevenueRecord[]): Promise<void> {
		if (this.mode === "lost") return;
		this.records.push(...records);
		if (this.mode === "twice") this.records.push(...records);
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

describe.skipIf(!hasDuckDb())("the revenue table's ledger", () => {
	let dir = "";
	let events = "";

	/**
	 * 1,000 events from 10:00, one every 37 s, twenty people and three names,
	 * every third a `purchase` of 1 to 7 dollars, arriving up to four minutes
	 * later; one purchase stored twice; and `late` more, arriving after 15:00.
	 */
	function writeEvents(options: { late?: number } = {}) {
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
			"browser",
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
		const row = (
			id: string,
			name: string,
			ts: string,
			arrived: string,
			key: string,
			revenue: string,
		) =>
			`SELECT ${id} AS event_id, 'p' AS project_id, ${name} AS event, ${ts} AS timestamp,
			        ${arrived} AS ingested_at, 'd-' || ${key} AS distinct_id, 'person-' || ${key} AS person_id,
			        ${key} AS person_key, ${nulls},
			        '{"revenue": ' || ${revenue} || '}' AS properties,
			        '{}' AS person_properties, CAST(NULL AS TIMESTAMP) AS person_created_at,
			        'full' AS person_mode, '{}' AS groups, CAST(NULL AS INTEGER) AS sample_interval,
			        ${arrived} + INTERVAL 30 SECOND AS __ingest_ts`;
		const names = "CASE i % 3 WHEN 0 THEN '$pageview' WHEN 1 THEN 'click' ELSE 'purchase' END";
		const parts = [
			`${row(
				"printf('e%05d', i)",
				names,
				"TIMESTAMP '2026-09-20 10:00:00' + to_seconds(i * 37)",
				"TIMESTAMP '2026-09-20 10:00:00' + to_seconds(i * 37 + (i % 5) * 60)",
				"printf('%016x', i % 20)",
				"(i % 7 + 1) * 100",
			)} FROM range(0, 1000) t(i)`,
			// A purchase stored twice, as Pipelines may deliver one.
			`${row(
				"'e00002'",
				"'purchase'",
				"TIMESTAMP '2026-09-20 10:00:00' + to_seconds(2 * 37)",
				"TIMESTAMP '2026-09-20 10:00:00' + to_seconds(2 * 37 + 2 * 60)",
				"printf('%016x', 2)",
				"300",
			)}`,
		];
		if (options.late) {
			parts.push(
				`${row(
					"printf('late%03d', i)",
					"'purchase'",
					"TIMESTAMP '2026-09-20 09:00:00' + to_seconds(i * 60)",
					"TIMESTAMP '2026-09-20 15:10:00' + to_seconds(i)",
					"printf('%016x', i % 20)",
					"1000",
				)} FROM range(0, ${options.late}) t(i)`,
			);
		}
		execFileSync("duckdb", [
			"-c",
			`COPY (${parts.join("\nUNION ALL\n")}) TO '${events}' (FORMAT PARQUET);`,
		]);
	}

	/** DuckDB, with the revenue table as the stream has written it so far. */
	function engineOver(stream: Stream): QueryEngine {
		return {
			run: async (plan: QueryPlan) => {
				const table = join(dir, "revenue.parquet");
				const lines = join(dir, "revenue.jsonl");
				writeFileSync(lines, stream.records.map((r) => JSON.stringify(r)).join("\n"));
				execFileSync("duckdb", [
					"-c",
					`COPY (SELECT *, ingested_at + INTERVAL 1 HOUR AS __ingest_ts FROM (
					         SELECT ${AS_TABLE}
					         FROM read_json('${lines}', format = 'newline_delimited', columns = {${COLUMNS}})))
					 TO '${table}' (FORMAT PARQUET);`,
				]);
				return new DuckDbEngine({
					tables: {
						events,
						person_event_revenue: table,
						person_overrides: join(dir, "overrides.parquet"),
					},
				}).run(plan);
			},
		};
	}

	/** The revenue events' ids, each once: in the events table, and in what the stream holds. */
	async function held(stream: Stream, names: string[]): Promise<{ want: string[]; got: string[] }> {
		const engine = engineOver(stream);
		const ids = async (table: string) =>
			(
				await engine.run({
					sql: `SELECT DISTINCT event_id FROM ${table} WHERE event IN (${names.map((n) => `'${n}'`).join(", ")}) ORDER BY event_id`,
					reads: [],
					tables: [],
					source: "raw",
				})
			).rows.map((row) => String(row.event_id));
		return { want: await ids("events"), got: await ids("person_event_revenue") };
	}

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "revenue-ledger-"));
		events = join(dir, "events.parquet");
		execFileSync("duckdb", [
			"-c",
			`COPY (SELECT 'p' AS project_id, 'x' AS from_person_key, 'y' AS person_key, 'z' AS person_id, CAST(1 AS BIGINT) AS version WHERE false)
			 TO '${join(dir, "overrides.parquet")}' (FORMAT PARQUET);`,
		]);
	});
	afterAll(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	it("writes each revenue event once, checks it once landed, and answers up to what it checked, for its names", async () => {
		writeEvents();
		const stream = new Stream();
		const store = new MemoryRevenueStore();
		const engine = engineOver(stream);
		const written = await maintainRevenueEvents(engine, store, stream, ["purchase"], {
			build,
			now: () => at("2026-09-20T22:00:00Z"),
		});
		expect(written.hours_written).toBe(11);
		// Every third of a thousand, the one stored twice once.
		expect(written.rows_written).toBe(333);
		const { want, got } = await held(stream, ["purchase"]);
		expect(got).toEqual(want);
		expect(stream.records.filter((row) => row.event_id === "e00002")).toHaveLength(1);

		const checked = await maintainRevenueEvents(engine, store, stream, ["purchase"], {
			build,
			now: () => at("2026-09-20T22:20:00Z"),
		});
		expect(checked).toMatchObject({ hours_checked: 11, hours_mended: 0, rows_mended: 0 });
		expect(await store.revenueCover()).toEqual({
			covered: false,
			up_to: at("2026-09-20T21:00:00Z"),
			names: ["purchase"],
		});
	});

	it("sends again what never landed, and finds a send that landed twice whole", async () => {
		for (const mode of ["lost", "twice"] as const) {
			writeEvents();
			const stream = new Stream();
			const store = new MemoryRevenueStore();
			const engine = engineOver(stream);
			stream.mode = mode;
			await maintainRevenueEvents(engine, store, stream, ["purchase"], {
				build,
				now: () => at("2026-09-20T22:00:00Z"),
			});
			stream.mode = "once";
			const checked = await maintainRevenueEvents(engine, store, stream, ["purchase"], {
				build,
				now: () => at("2026-09-20T22:20:00Z"),
			});
			expect(checked.rows_mended, mode).toBe(mode === "lost" ? 333 : 0);
			const again = await maintainRevenueEvents(engine, store, stream, ["purchase"], {
				build,
				now: () => at("2026-09-20T22:40:00Z"),
			});
			expect(again.rows_mended, mode).toBe(0);
			const { want, got } = await held(stream, ["purchase"]);
			expect([...new Set(got)], mode).toEqual(want);
		}
	});

	it("mends an hour its late events landed in after it was written", async () => {
		writeEvents();
		const stream = new Stream();
		const store = new MemoryRevenueStore();
		const engine = engineOver(stream);
		await maintainRevenueEvents(engine, store, stream, ["purchase"], {
			build,
			now: () => at("2026-09-20T16:30:00Z"),
		});
		// Purchases arriving at 15:10, in an hour already written: landed after it was.
		writeEvents({ late: 30 });
		const checked = await maintainRevenueEvents(engine, store, stream, ["purchase"], {
			build,
			now: () => at("2026-09-20T16:50:00Z"),
		});
		expect(checked.rows_mended).toBe(30);
		// And the hours after, once they settle.
		await maintainRevenueEvents(engine, store, stream, ["purchase"], {
			build,
			now: () => at("2026-09-20T22:00:00Z"),
		});
		const { want, got } = await held(stream, ["purchase"]);
		expect(got).toEqual(want);
	});

	it("starts again from the first hour for a revenue event it was not written for, adding its history alone", async () => {
		writeEvents();
		const stream = new Stream();
		const store = new MemoryRevenueStore();
		const engine = engineOver(stream);
		const options = { build, now: () => at("2026-09-20T22:00:00Z") };
		await maintainRevenueEvents(engine, store, stream, ["purchase"], options);
		const again = await maintainRevenueEvents(engine, store, stream, ["purchase", "click"], {
			build,
			now: () => at("2026-09-20T22:20:00Z"),
		});
		expect(again.restarted).toBe(true);
		// Every click; no purchase twice.
		expect(again.rows_written).toBe(333);
		const { want, got } = await held(stream, ["purchase", "click"]);
		expect(got).toEqual(want);
		expect(stream.records).toHaveLength(666);
		// One fewer is no new name.
		const fewer = await maintainRevenueEvents(engine, store, stream, ["click"], {
			build,
			now: () => at("2026-09-20T22:40:00Z"),
		});
		expect(fewer.restarted).toBe(false);
	});

	it("gives each person's revenue, from the table and the events since, as from every event", async () => {
		writeEvents({ late: 30 });
		const stream = new Stream();
		const store = new MemoryRevenueStore();
		const engine = engineOver(stream);
		await maintainRevenueEvents(engine, store, stream, ["purchase"], {
			build,
			now: () => at("2026-09-20T12:30:00Z"),
		});
		await maintainRevenueEvents(engine, store, stream, ["purchase"], {
			build,
			now: () => at("2026-09-20T12:50:00Z"),
		});
		const until = (await store.revenueCover()).up_to as number;
		expect(until).toBe(at("2026-09-20T12:00:00Z"));
		const reads = (from: number | null): RevenueReads => ({
			events: [
				{
					event: "purchase",
					revenue_property: "revenue",
					currency: { static: "USD" },
					currency_aware_decimal: true,
					product_property: null,
					coupon_property: null,
					subscription_property: null,
					subscription_dropoff_days: 45,
					subscription_dropoff_mode: "last_event",
				},
			],
			options: {
				base: "USD",
				zone: "UTC",
				now: new Date("2026-09-21T00:00:00Z"),
				rates: null,
				test: null,
				groupTypes: [],
			},
			until: from,
			sources: [],
			views: [],
		});
		const read = { project: "p", catalog: LOCAL_CATALOG, dialect: DIALECTS.duckdb, lag: 3_600_000 };
		const sums = async (from: number | null) =>
			(
				await engine.run({
					sql: `SELECT key, CAST(revenue AS VARCHAR) AS revenue FROM (${personRevenueSql(reads(from), read).sql}) r ORDER BY key`,
					reads: [],
					tables: [],
					source: "raw",
				})
			).rows;
		const split = await sums(until);
		expect(split).toHaveLength(20);
		expect(split).toEqual(await sums(null));
		// Person 2's purchases, the one stored twice counted once.
		const two = await engine.run({
			sql: `SELECT CAST(sum(TRY_CAST(json_extract_string(properties, '$.revenue') AS DECIMAL(38,10)) / 100) AS VARCHAR) AS revenue
			      FROM (SELECT DISTINCT event_id, properties FROM events WHERE event = 'purchase' AND person_key = printf('%016x', 2))`,
			reads: [],
			tables: [],
			source: "raw",
		});
		expect(Number(split.find((row) => row.key === "0000000000000002")?.revenue)).toBe(
			Number(two.rows[0]?.revenue),
		);
	});
});
