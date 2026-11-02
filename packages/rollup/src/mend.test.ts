/**
 * Mending the rollup, through DuckDB: an hour reconciliation finds short — a
 * send lost — or long — a send landed twice — is mended by rows of the
 * difference, checked again once they have landed, and answers questions
 * again. What rows cannot mend — a person the events table does not have, an
 * hour too old for readers to see a new row of — is left, declined.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCAL_CATALOG, type QueryEngine, type QueryPlan } from "@plovent/query";
import { DuckDbEngine } from "@plovent/query/duckdb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RollupRecord } from "./job.ts";
import { MemoryReconcileStore } from "./memory.ts";
import { differences, reconcile, rollupCoverage } from "./reconcile.ts";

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
const iso = (ms: number) => new Date(ms).toISOString();

describe("differences", () => {
	const cell = (person: string, events: number, first = "2026-09-20T10:00:00Z") => ({
		project_id: "p",
		day: "2026-09-20T00:00:00Z",
		person_key: person,
		event: "click",
		events,
		first_ts: first,
		last_ts: "2026-09-20T10:30:00Z",
	});

	it("sends each cell's difference, with the events table's times", () => {
		const { records, unmendable } = differences(
			[cell("a", 5), cell("b", 2), cell("c", 1, "2026-09-20T10:05:00Z")],
			[cell("a", 5), cell("b", 4)],
			at("2026-09-20T10:00:00Z"),
		);
		expect(records).toEqual([
			{
				...cell("b", -2),
				day: "2026-09-20T00:00:00.000Z",
				first_ts: "2026-09-20T10:00:00.000Z",
				last_ts: "2026-09-20T10:30:00.000Z",
				slice: "2026-09-20T10:00:00.000Z",
				sample_interval: null,
			},
			{
				...cell("c", 1),
				day: "2026-09-20T00:00:00.000Z",
				first_ts: "2026-09-20T10:05:00.000Z",
				last_ts: "2026-09-20T10:30:00.000Z",
				slice: "2026-09-20T10:00:00.000Z",
				sample_interval: null,
			},
		]);
		expect(unmendable).toBe(0);
	});

	it("mends an event dated past the hour it arrived in as a row of its own, at its time", () => {
		const ahead = "2026-09-20T15:00:00Z";
		// In either order: an engine returns cells in none.
		const events = [
			{ ...cell("a", 1, ahead), last_ts: ahead, ahead },
			{ ...cell("a", 3), ahead: null },
		];
		// The rollup holds the three, and not the one; and, from before rows
		// were kept apart, one row of all four.
		const { records } = differences(
			events,
			[{ ...cell("a", 3), ahead: null }],
			at("2026-09-20T10:00:00Z"),
		);
		expect(records).toEqual([
			{
				...cell("a", 1),
				day: "2026-09-20T00:00:00.000Z",
				first_ts: "2026-09-20T15:00:00.000Z",
				last_ts: "2026-09-20T15:00:00.000Z",
				slice: "2026-09-20T10:00:00.000Z",
				sample_interval: null,
			},
		]);
		const mixed = differences(
			events,
			[{ ...cell("a", 4), last_ts: ahead, ahead: null }],
			at("2026-09-20T10:00:00Z"),
		);
		// Less one where they were together, and the one apart: the same four.
		expect(mixed.records.map((r) => [r.events, r.first_ts])).toEqual([
			[1, "2026-09-20T15:00:00.000Z"],
			[-1, "2026-09-20T10:00:00.000Z"],
		]);
	});

	it("sends a sampled person's difference weighted, with their least weight", () => {
		// Two events of a person sampled one in three stand for six; the rollup holds one's three.
		const { records } = differences(
			[{ ...cell("s", 6), sample_interval: 3 }],
			[{ ...cell("s", 3), sample_interval: 3 }],
			at("2026-09-20T10:00:00Z"),
		);
		expect(records.map((r) => [r.events, r.sample_interval])).toEqual([[3, 3]]);
	});

	it("counts a person the events table does not have as unmendable, and sends nothing for them", () => {
		const { records, unmendable } = differences([cell("a", 5)], [cell("a", 5), cell("z", 3)], 0);
		expect(records).toEqual([]);
		expect(unmendable).toBe(1);
	});
});

describe.skipIf(!hasDuckDb())("mending the rollup", () => {
	let dir = "";
	const events = () => join(dir, "events.parquet");
	const base = () => join(dir, "rollup-base.parquet");

	/** 600 events from 10:00, one every 37 s, twenty people, three names, a few minutes late. */
	function writeEvents(): void {
		execFileSync("duckdb", [
			"-c",
			`COPY (SELECT 'p' AS project_id,
			              CASE i % 3 WHEN 0 THEN '$pageview' WHEN 1 THEN 'click' ELSE 'signup' END AS event,
			              TIMESTAMP '2026-09-20 10:00:00' + to_seconds(i * 37) AS timestamp,
			              TIMESTAMP '2026-09-20 10:00:00' + to_seconds(i * 37 + (i % 4) * 60) AS ingested_at,
			              TIMESTAMP '2026-09-20 10:00:00' + to_seconds(i * 37 + (i % 4) * 60 + 30) AS __ingest_ts,
			              printf('%016x', i % 20) AS person_key, CAST(NULL AS INTEGER) AS sample_interval
			       FROM range(0, 600) t(i))
			 TO '${events()}' (FORMAT PARQUET);`,
		]);
	}

	/** The rollup as ingest builds it, then broken by `where`: rows kept, and rows doubled. */
	function writeRollup(keep: string, doubled = "false"): void {
		execFileSync("duckdb", [
			"-c",
			`CREATE TABLE r AS SELECT project_id, date_trunc('day', timestamp) AS day, person_key, event,
			        count(*) AS events, min(timestamp) AS first_ts, max(timestamp) AS last_ts,
			        date_trunc('hour', ingested_at) AS slice, min(__ingest_ts) AS __ingest_ts
			 FROM read_parquet('${events()}') GROUP BY ALL;
			 COPY (SELECT * FROM r WHERE ${keep} UNION ALL SELECT * FROM r WHERE ${doubled})
			 TO '${base()}' (FORMAT PARQUET);`,
		]);
	}

	/** A stream whose rows land in the rollup at once, stamped with when they were sent. */
	class Stream {
		readonly records: Array<RollupRecord & { sent: number }> = [];
		now = 0;
		async send(records: RollupRecord[]): Promise<void> {
			this.records.push(...records.map((r) => ({ ...r, sent: this.now })));
		}
	}

	function engineOver(stream: Stream): QueryEngine {
		return {
			run: async (plan: QueryPlan) => {
				const lines = join(dir, "mends.jsonl");
				const rollup = join(dir, "rollup.parquet");
				writeFileSync(
					lines,
					stream.records.map((r) => JSON.stringify({ ...r, __ingest_ts: iso(r.sent) })).join("\n"),
				);
				execFileSync("duckdb", [
					"-c",
					`COPY (SELECT * FROM read_parquet('${base()}')
					       UNION ALL
					       SELECT project_id, CAST(day AS TIMESTAMP), person_key, event, CAST(events AS BIGINT),
					              CAST(first_ts AS TIMESTAMP), CAST(last_ts AS TIMESTAMP), CAST(slice AS TIMESTAMP),
					              CAST(__ingest_ts AS TIMESTAMP)
					       FROM read_json('${lines}', format = 'newline_delimited',
					            columns = {project_id: 'VARCHAR', day: 'VARCHAR', person_key: 'VARCHAR', event: 'VARCHAR',
					                       events: 'BIGINT', first_ts: 'VARCHAR', last_ts: 'VARCHAR', slice: 'VARCHAR',
					                       __ingest_ts: 'VARCHAR'}))
					 TO '${rollup}' (FORMAT PARQUET);`,
				]);
				return new DuckDbEngine({ tables: { events: events(), person_event_daily: rollup } }).run(
					plan,
				);
			},
		};
	}

	const window = {
		from: new Date(at("2026-09-20T10:00:00Z")),
		to: new Date(at("2026-09-20T16:00:00Z")),
	};
	const pass = (engine: QueryEngine, store: MemoryReconcileStore, stream: Stream, now: number) => {
		stream.now = now;
		return reconcile(engine, store, { build, stream, now: () => now });
	};

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "rollup-mend-"));
		writeEvents();
	});
	afterAll(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	it("mends an hour a send was lost from, and one a send landed twice in, until they agree", async () => {
		// Person 3's rows for the 11:00 arrivals never landed; the 12:00 hour's
		// `click` rows landed twice.
		writeRollup(
			`NOT (person_key = '0000000000000003' AND slice = TIMESTAMP '2026-09-20 11:00:00')`,
			`slice = TIMESTAMP '2026-09-20 12:00:00' AND event = 'click'`,
		);
		const stream = new Stream();
		const store = new MemoryReconcileStore();
		const engine = engineOver(stream);

		const found = await pass(engine, store, stream, at("2026-09-20T17:00:00Z"));
		expect(found.mismatched).toBeGreaterThan(0);
		expect(await store.mismatchedHours()).toEqual([
			at("2026-09-20T11:00:00Z"),
			at("2026-09-20T12:00:00Z"),
		]);
		expect(found.hours_mended).toBe(2);
		expect(found.unmendable).toBe(0);
		// Positive for the lost rows, negative for the doubled ones.
		expect(stream.records.some((r) => r.events > 0)).toBe(true);
		expect(stream.records.some((r) => r.events < 0)).toBe(true);
		expect((await rollupCoverage(store)(window)).covered).toBe(false);

		// Not checked again until its rows have landed.
		const early = await pass(engine, store, stream, at("2026-09-20T17:05:00Z"));
		expect(early).toMatchObject({ hours_rechecked: 0, hours_mended: 0 });

		const later = await pass(engine, store, stream, at("2026-09-20T17:30:00Z"));
		expect(later).toMatchObject({ hours_rechecked: 2, hours_repaired: 2, hours_mended: 0 });
		expect(await store.mismatchedHours()).toEqual([]);
		expect(await store.mends()).toEqual([]);
		expect(await rollupCoverage(store)(window)).toEqual({ covered: true });
	});

	it("leaves a person the events table does not have, and stops after the most mends", async () => {
		// An erased person's rows, still in the rollup; and a lost send besides.
		writeRollup(
			`NOT (person_key = '0000000000000005' AND slice = TIMESTAMP '2026-09-20 13:00:00')`,
		);
		execFileSync("duckdb", [
			"-c",
			`COPY (SELECT * FROM read_parquet('${base()}')
			       UNION ALL
			       SELECT 'p', TIMESTAMP '2026-09-20 00:00:00', 'ffffffffffffffff', 'click', 4,
			              TIMESTAMP '2026-09-20 13:10:00', TIMESTAMP '2026-09-20 13:20:00',
			              TIMESTAMP '2026-09-20 13:00:00', TIMESTAMP '2026-09-20 13:30:00')
			 TO '${join(dir, "with-ghost.parquet")}' (FORMAT PARQUET);`,
		]);
		execFileSync("cp", [join(dir, "with-ghost.parquet"), base()]);
		const stream = new Stream();
		const store = new MemoryReconcileStore();
		const engine = engineOver(stream);

		const first = await pass(engine, store, stream, at("2026-09-20T17:00:00Z"));
		expect(first).toMatchObject({ hours_mended: 1, unmendable: 1 });
		let now = at("2026-09-20T17:00:00Z");
		for (let i = 0; i < 4; i++) {
			now += 20 * 60_000;
			await pass(engine, store, stream, now);
		}
		// The lost send is mended; the person no row can take away is not, and
		// after three mends the hour is left to a rebuild.
		expect(await store.mismatchedHours()).toEqual([at("2026-09-20T13:00:00Z")]);
		expect((await store.mends())[0]?.attempts).toBe(3);
		expect((await rollupCoverage(store)(window)).covered).toBe(false);
	});

	it("does not mend an hour too old for a reader to see a row sent now", async () => {
		writeRollup(
			`NOT (person_key = '0000000000000003' AND slice = TIMESTAMP '2026-09-20 11:00:00')`,
		);
		const stream = new Stream();
		const store = new MemoryReconcileStore();
		const report = await pass(engineOver(stream), store, stream, at("2026-09-22T12:00:00Z"));
		expect(report.mismatched).toBeGreaterThan(0);
		expect(report.hours_mended).toBe(0);
		expect(stream.records).toEqual([]);
	});
});
