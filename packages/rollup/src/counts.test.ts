/**
 * The count table's ledger, through DuckDB: what it writes is the events
 * table's counts exactly, what it checks it verifies, and what goes wrong —
 * a send landing twice, one never landing, an erasure — it mends, until the
 * two tables agree again.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCAL_CATALOG, type QueryEngine, type QueryPlan } from "@plovent/query";
import { DuckDbEngine } from "@plovent/query/duckdb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type CountsRecord, maintainCounts, MemoryCountsStore } from "./counts.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const HOUR = 3_600_000;
const at = (text: string) => Date.parse(text);
const build = { catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;

/** A stream that can land a send twice, or lose it. */
class Stream {
	readonly records: CountsRecord[] = [];
	mode: "once" | "twice" | "lost" = "once";
	async send(records: CountsRecord[]): Promise<void> {
		if (this.mode === "lost") return;
		this.records.push(...records);
		if (this.mode === "twice") this.records.push(...records);
	}
}

describe.skipIf(!hasDuckDb())("the count table's ledger", () => {
	let dir = "";
	let events = "";

	/** 1,000 events, one every 37 s from 10:00, arriving up to four minutes later. */
	function writeEvents(without?: string) {
		execFileSync("duckdb", [
			"-c",
			`COPY (SELECT * FROM (
			   SELECT 'p' AS project_id,
			          CASE i % 3 WHEN 0 THEN '$pageview' WHEN 1 THEN 'click' ELSE 'signup' END AS event,
			          TIMESTAMP '2026-09-20 10:00:00' + to_seconds(i * 37) AS timestamp,
			          TIMESTAMP '2026-09-20 10:00:00' + to_seconds(i * 37 + (i % 5) * 60) AS ingested_at,
			          TIMESTAMP '2026-09-20 10:00:00' + to_seconds(i * 37 + (i % 5) * 60 + 30) AS __ingest_ts,
			          printf('%016x', i % 20) AS person_key, CAST(NULL AS INTEGER) AS sample_interval
			   FROM range(0, 1000) t(i))
			   ${without ? `WHERE person_key <> '${without}'` : ""})
			 TO '${events}' (FORMAT PARQUET);`,
		]);
	}

	/** DuckDB, with the count table as the stream has written it so far. */
	function engineOver(stream: Stream): QueryEngine {
		return {
			run: async (plan: QueryPlan) => {
				const counts = join(dir, "counts.parquet");
				const lines = join(dir, "counts.jsonl");
				writeFileSync(lines, stream.records.map((r) => JSON.stringify(r)).join("\n"));
				execFileSync("duckdb", [
					"-c",
					`COPY (SELECT project_id, CAST(bucket AS TIMESTAMP) AS bucket, event, CAST(events AS BIGINT) AS events,
					              CAST(slice AS TIMESTAMP) AS slice
					       FROM read_json('${lines}', format = 'newline_delimited',
					            columns = {project_id: 'VARCHAR', bucket: 'VARCHAR', event: 'VARCHAR', events: 'BIGINT', slice: 'VARCHAR'}))
					 TO '${counts}' (FORMAT PARQUET);`,
				]);
				return new DuckDbEngine({ tables: { events, event_counts_15m: counts } }).run(plan);
			},
		};
	}

	const sum = (records: CountsRecord[]) => records.reduce((n, r) => n + r.events, 0);

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "counts-ledger-"));
		events = join(dir, "events.parquet");
	});
	afterAll(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	it("writes every settled hour's counts, checks them once landed, and only then answers", async () => {
		writeEvents();
		const stream = new Stream();
		const store = new MemoryCountsStore();
		const engine = engineOver(stream);
		const written = await maintainCounts(engine, store, stream, {
			build,
			now: () => at("2026-09-20T22:00:00Z"),
		});
		// From the first arrival's hour to the last settled one.
		expect(written.hours_written).toBe(11);
		expect(sum(stream.records)).toBe(1000);
		expect(written.hours_checked).toBe(0);
		const window = { from: at("2026-09-20T10:00:00Z"), to: at("2026-09-20T21:00:00Z") };
		expect((await store.countsCover(window)).covered).toBe(false);

		const checked = await maintainCounts(engine, store, stream, {
			build,
			now: () => at("2026-09-20T22:20:00Z"),
		});
		// And the hour that has settled since: 21:00, when nothing arrived.
		expect(checked).toMatchObject({ hours_checked: 11, hours_mended: 0, hours_written: 1 });
		expect(await store.countsCover(window)).toEqual({ covered: true });
		// Arrivals past what was written: answered up to it, and events after.
		const later = await store.countsCover({ from: window.from, to: at("2026-09-20T23:00:00Z") });
		expect(later).toMatchObject({ covered: false, up_to: at("2026-09-20T21:00:00Z") });
	});

	it("mends a send that landed twice, and one that never landed, until they agree", async () => {
		for (const mode of ["twice", "lost"] as const) {
			writeEvents();
			const stream = new Stream();
			const store = new MemoryCountsStore();
			const engine = engineOver(stream);
			stream.mode = mode;
			await maintainCounts(engine, store, stream, { build, now: () => at("2026-09-20T22:00:00Z") });
			stream.mode = "once";
			const mended = await maintainCounts(engine, store, stream, {
				build,
				now: () => at("2026-09-20T22:20:00Z"),
			});
			expect(mended.hours_mended, mode).toBe(11);
			expect(sum(stream.records), mode).toBe(1000);
			const window = { from: at("2026-09-20T10:00:00Z"), to: at("2026-09-20T21:00:00Z") };
			expect((await store.countsCover(window)).covered, mode).toBe(false);
			const agreed = await maintainCounts(engine, store, stream, {
				build,
				now: () => at("2026-09-20T22:40:00Z"),
			});
			expect(agreed, mode).toMatchObject({ hours_mended: 0 });
			expect(agreed.hours_checked, mode).toBeGreaterThanOrEqual(11);
			expect(await store.countsCover(window), mode).toEqual({ covered: true });
		}
	});

	it("takes an erased person's events back out of the hours an erasure marks", async () => {
		writeEvents();
		const stream = new Stream();
		const store = new MemoryCountsStore();
		const engine = engineOver(stream);
		await maintainCounts(engine, store, stream, { build, now: () => at("2026-09-20T22:00:00Z") });
		await maintainCounts(engine, store, stream, { build, now: () => at("2026-09-20T22:20:00Z") });
		// Person 3's events leave the events table, and the hours they arrived in are marked.
		writeEvents("0000000000000003");
		const hours = Array.from({ length: 11 }, (_, i) => at("2026-09-20T10:00:00Z") + i * HOUR);
		await store.markCountsDirty(hours);
		const window = { from: hours[0] as number, to: (hours.at(-1) as number) + HOUR };
		expect((await store.countsCover(window)).covered).toBe(false);
		const mended = await maintainCounts(engine, store, stream, {
			build,
			now: () => at("2026-09-20T22:25:00Z"),
		});
		expect(mended.rows_mended).toBeGreaterThan(0);
		expect(sum(stream.records)).toBe(950);
		await maintainCounts(engine, store, stream, { build, now: () => at("2026-09-20T22:45:00Z") });
		expect(await store.countsCover(window)).toEqual({ covered: true });
	});

	it("counts events stored after their hours were verified, once the hours are marked", async () => {
		// One visitor's 50 events wait in a queue while the rest are counted and verified.
		writeEvents("0000000000000003");
		const stream = new Stream();
		const store = new MemoryCountsStore();
		const engine = engineOver(stream);
		await maintainCounts(engine, store, stream, { build, now: () => at("2026-09-20T22:00:00Z") });
		await maintainCounts(engine, store, stream, { build, now: () => at("2026-09-20T22:20:00Z") });
		const hours = Array.from({ length: 11 }, (_, i) => at("2026-09-20T10:00:00Z") + i * HOUR);
		const window = { from: hours[0] as number, to: (hours.at(-1) as number) + HOUR };
		expect(await store.countsCover(window)).toEqual({ covered: true });
		expect(sum(stream.records)).toBe(950);

		// A day on they are stored, under the hours they arrived in: unmarked, never counted.
		writeEvents();
		const unmarked = await maintainCounts(engine, store, stream, {
			build,
			now: () => at("2026-09-21T22:00:00Z"),
		});
		expect(unmarked.hours_mended).toBe(0);
		expect(sum(stream.records)).toBe(950);

		// Marked as the consumer stores them: checked once they have landed, and mended.
		const stored = at("2026-09-21T22:00:00Z");
		await store.markStoredLate(hours, stored);
		expect((await store.countsCover(window)).covered).toBe(false);
		const early = await maintainCounts(engine, store, stream, {
			build,
			now: () => stored + 60_000,
		});
		expect(early).toMatchObject({ hours_checked: 0 });
		const mended = await maintainCounts(engine, store, stream, {
			build,
			now: () => stored + 20 * 60_000,
		});
		expect(mended.rows_mended).toBeGreaterThan(0);
		expect(sum(stream.records)).toBe(1000);
		await maintainCounts(engine, store, stream, { build, now: () => stored + 40 * 60_000 });
		expect(await store.countsCover(window)).toEqual({ covered: true });
	});
});
