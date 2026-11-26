/**
 * The job, run for real against a local dataset's million events through DuckDB.
 *
 * `job.test.ts` checks the loop's decisions against a fake engine. This checks
 * the thing those decisions are in service of: that what the job writes is a
 * faithful aggregate of what it read. A loop that slices and narrows correctly
 * but drops an event somewhere is still broken, and only real data shows it.
 *
 * Skipped where the dataset or DuckDB is absent: the first is read from
 * `query-lab/data`, a local directory the repository does not hold, and the
 * second is a `brew install duckdb` away.
 */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
// DuckDB spawns a subprocess, so it is behind its own export rather than in
// the package index a Worker imports.
import { LOCAL_CATALOG } from "@plovent/query";
import { DuckDbEngine } from "@plovent/query/duckdb";
import { describe, expect, it } from "vitest";
import { type RollupRecord, runRollup } from "./job.ts";
import { MemoryCursor } from "./memory.ts";

const LAB = join(import.meta.dirname, "../../../query-lab");
const EVENTS = join(LAB, "data/events/*/*.parquet");

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const ready = existsSync(join(LAB, "data/persons.parquet")) && hasDuckDb();

// The dataset was made before events had a weight.
const engine = new DuckDbEngine({
	tables: { events: EVENTS },
	predates: { events: { sample_interval: "INTEGER" } },
});
const build = { catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;

const DAY = 86_400_000;
/** The first day the lab's events were ingested on. */
const START = Date.parse("2026-06-01T00:00:00Z");

class Collector {
	readonly rows: RollupRecord[] = [];
	async send(records: RollupRecord[]): Promise<void> {
		this.rows.push(...records);
	}
}

/** What the events table says, asked directly, for the same range. */
function directly(from: number, to: number): Array<Record<string, string>> {
	const out = execFileSync(
		"duckdb",
		[
			"-csv",
			"-noheader",
			"-c",
			`CREATE OR REPLACE VIEW events AS SELECT * FROM read_parquet('${EVENTS}', hive_partitioning=true);
			 SELECT count(*), count(DISTINCT (CAST(timestamp AS DATE), person_key, event))
			 FROM events
			 WHERE __ingest_ts >= TIMESTAMP '${new Date(from).toISOString().slice(0, 19).replace("T", " ")}'
			   AND __ingest_ts <  TIMESTAMP '${new Date(to).toISOString().slice(0, 19).replace("T", " ")}';`,
		],
		{ encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
	).trim();
	const [events, groups] = out.split(",");
	return [{ events: events ?? "0", groups: groups ?? "0" }];
}

describe.skipIf(!ready)("the rollup job, over the local dataset's events", () => {
	it("writes exactly the events it read, and one row per person-day-event", async () => {
		const days = 5;
		const collector = new Collector();
		const cursor = new MemoryCursor(START);

		const report = await runRollup({
			engine,
			stream: collector,
			cursor,
			// Far enough past the data that `settle_ms` does not hold it back.
			now: () => START + 200 * DAY,
			build,
			options: { slice_ms: DAY, settle_ms: 0, max_slices: days, budget_ms: 600_000 },
		});

		expect(report.slices).toBe(days);
		expect(report.stopped).toBe("max_slices");

		const truth = directly(START, START + days * DAY)[0] as Record<string, string>;
		// Every event in the range is accounted for, once.
		expect(report.events).toBe(Number(truth.events));
		// And collapsed to exactly the distinct person-day-event triples it should be.
		expect(report.rows).toBe(Number(truth.groups));
		expect(report.rows).toBeGreaterThan(1000);
		// At most one row per event, never more. Not *fewer* on this range: the
		// lab's generator spreads a person's events across the window instead of
		// clustering them into sessions, so in a five-day slice almost every
		// person-day-event triple is unique and the rollup collapses nothing.
		// That is a property of the seed (DESIGN.md §5, third result), not of
		// the job — which is why the real assertion is the one above, that the
		// rows equal the distinct triples exactly.
		expect(report.rows).toBeLessThanOrEqual(report.events);
	}, 300_000);

	it("gives every row the day the events happened, not the day they arrived", async () => {
		const collector = new Collector();
		// The lab's ingest time trails event time by seconds, so a slice of one
		// ingest day carries events from the day before it across midnight.
		await runRollup({
			engine,
			stream: collector,
			cursor: new MemoryCursor(START + 10 * DAY),
			now: () => START + 200 * DAY,
			build,
			options: { slice_ms: DAY, settle_ms: 0, max_slices: 1, budget_ms: 600_000 },
		});

		expect(collector.rows.length).toBeGreaterThan(0);
		for (const row of collector.rows) {
			// The day is a real midnight, and the first event in it falls inside.
			expect(row.day).toMatch(/T00:00:00\.000Z$/);
			const day = Date.parse(row.day);
			expect(Date.parse(row.first_ts)).toBeGreaterThanOrEqual(day);
			expect(Date.parse(row.first_ts)).toBeLessThan(day + DAY);
			expect(Date.parse(row.last_ts)).toBeGreaterThanOrEqual(Date.parse(row.first_ts));
		}
	}, 300_000);

	it("stamps each row with the hour its events arrived in, so a resend is an exact copy", async () => {
		const run = async () => {
			const collector = new Collector();
			await runRollup({
				engine,
				stream: collector,
				cursor: new MemoryCursor(START),
				now: () => START + 200 * DAY,
				build,
				options: { slice_ms: DAY, settle_ms: 0, max_slices: 1, budget_ms: 600_000 },
			});
			return collector.rows;
		};
		const first = await run();
		const again = await run();

		// Every slice an hour boundary, on the arrival clock.
		expect(first.every((row) => Date.parse(row.slice) % 3_600_000 === 0)).toBe(true);
		// Read twice, the same rows exactly — which is what makes a resend a
		// duplicate that can be recognised rather than a second contribution.
		const key = (rows: typeof first) => rows.map((row) => JSON.stringify(row)).sort();
		expect(key(again)).toEqual(key(first));
	}, 300_000);

	it("covers the same events whatever width it slices them at", async () => {
		// Two days in one slice, or in eight: the aggregate has to be the same,
		// because a rollup row's day comes from the event and not from the slice.
		const wide = new Collector();
		await runRollup({
			engine,
			stream: wide,
			cursor: new MemoryCursor(START),
			now: () => START + 200 * DAY,
			build,
			options: { slice_ms: 2 * DAY, settle_ms: 0, max_slices: 1, budget_ms: 600_000 },
		});

		const narrow = new Collector();
		await runRollup({
			engine,
			stream: narrow,
			cursor: new MemoryCursor(START),
			now: () => START + 200 * DAY,
			build,
			options: { slice_ms: DAY / 4, settle_ms: 0, max_slices: 8, budget_ms: 600_000 },
		});

		const total = (rows: RollupRecord[]) => rows.reduce((sum, row) => sum + row.events, 0);
		expect(total(narrow.rows)).toBe(total(wide.rows));

		// The narrow run writes more rows for the same events — a person-day split
		// across slices gets a row per slice — and they add up to the same counts.
		expect(narrow.rows.length).toBeGreaterThanOrEqual(wide.rows.length);
		const key = (row: RollupRecord) => `${row.day}|${row.person_key}|${row.event}`;
		const fold = (rows: RollupRecord[]) => {
			const out = new Map<string, number>();
			for (const row of rows) out.set(key(row), (out.get(key(row)) ?? 0) + row.events);
			return out;
		};
		expect(fold(narrow.rows)).toEqual(fold(wide.rows));
	}, 300_000);
});
