/**
 * Whether the rollup built at ingest pays for itself.
 *
 * The rollup is aggregated per request: the Worker already holds the batch,
 * so it groups it before sending. How much that aggregates depends entirely on
 * what a request carries, and on a real deployment a request carrying 500
 * people's events produced one rollup row per event — nothing aggregated at
 * all. Real SDKs send one person per request: posthog-js a few events every
 * few seconds, a client that flushes on backgrounding a whole session.
 *
 * So this runs the same traffic through the real ingest pipeline three ways —
 * `stream`, `session` and `browser` batching (`TrafficProfile.batching`) —
 * keeps the events and the rollup rows exactly as ingest produces them, and
 * encodes both as the query layer's local measurements do: zstd Parquet, in the order they
 * arrived, as Pipelines writes them. Then it prices each dashboard shape in
 * compressed bytes per event, against raw events, and against the rollup
 * compacted once a day into one row per person, day, event and arrival hour —
 * the shape the backfill job writes, and what a daily pass could turn the
 * ingest rows into.
 *
 * Usage: node --experimental-strip-types bench/src/rollup-ingest.ts [--events 200000]
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemorySink, RecordingMeter } from "@plovent/adapters";
import { type IngestDeps, ingest } from "@plovent/ingest";
import { MemoryPersonObjects, PersonLayer } from "@plovent/person/portable";
import type { Event, RollupRow } from "@plovent/schema";
import type { WireEvent } from "@plovent/wire-posthog";
import { DEFAULT_PROFILE, generateBatches } from "./generate.ts";
import { PerfectCache } from "./simulate.ts";

const index = process.argv.indexOf("--events");
const EVENTS = index >= 0 ? Number(process.argv[index + 1]) : 200_000;
const DAY = 86_400_000;
const T0 = Date.parse("2026-09-01T00:00:00.000Z");

interface Tables {
	events: Event[];
	rollup: RollupRow[];
	requests: number;
}

/** mulberry32, as `generate.ts` uses: the same timeline every run. */
function rng(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

interface Request {
	arrival: number;
	events: WireEvent[];
}

/**
 * One day of traffic with a real timeline: each session starts at a random
 * moment and its events follow at intervals averaging twenty seconds, so
 * timestamps vary as they do in life — the thing a first version of this got
 * wrong, stamping a whole request with one instant, which made raw events look
 * almost free to read.
 */
function timeline(): WireEvent[][] {
	const random = rng(7);
	const sessions = [
		...generateBatches({
			...DEFAULT_PROFILE,
			events: EVENTS,
			batching: "session",
			person_profiles: "identified_only",
		}),
	].map((batch) => batch.events);
	for (const session of sessions) {
		let at = T0 + Math.floor(random() * (DAY - 3_600_000));
		for (const event of session) {
			at += Math.floor(-Math.log(1 - random()) * 20_000);
			event.timestamp = new Date(at).toISOString();
		}
	}
	return sessions;
}

const at = (event: WireEvent) => Date.parse(String(event.timestamp));

/** The same events, sent the way an SDK of each kind would send them. */
function requests(sessions: WireEvent[][], batching: "stream" | "session" | "browser"): Request[] {
	const random = rng(11);
	const out: Request[] = [];
	if (batching === "stream") {
		// A server SDK buffers what happens and flushes every 500 events: each
		// request is the next 500, in the order they happened.
		const all = sessions.flat().sort((a, b) => at(a) - at(b));
		for (let i = 0; i < all.length; i += 500) {
			const events = all.slice(i, i + 500);
			out.push({ arrival: at(events[events.length - 1] as WireEvent) + 1_000, events });
		}
	} else {
		for (const session of sessions) {
			if (batching === "session") {
				out.push({
					arrival: at(session[session.length - 1] as WireEvent) + 1_000,
					events: session,
				});
				continue;
			}
			// posthog-js: a flush every few seconds carries one or two events.
			for (let i = 0; i < session.length;) {
				const size = 1 + Math.floor(-Math.log(1 - random()));
				const events = session.slice(i, i + size);
				out.push({ arrival: at(events[events.length - 1] as WireEvent) + 100, events });
				i += size;
			}
		}
	}
	return out.sort((a, b) => a.arrival - b.arrival);
}

/** The requests, through the real pipeline, in the order they arrive. */
async function ingestAll(batching: "stream" | "session" | "browser"): Promise<Tables> {
	// Copied per run: ingest reads the events, and each run needs them intact.
	const sessions = timeline().map((session) => session.map((e) => structuredClone(e)));
	const sent = requests(sessions, batching);
	const objects = new MemoryPersonObjects({ overrides: () => {}, persons: () => {} });
	const sink = new MemorySink();
	const rollup: RollupRow[] = [];
	let now = T0;
	const deps: IngestDeps = {
		tenants: {
			byToken: async (t) =>
				t === "phc_bench" ? { project_id: "bench", enabled: true, quota: null } : null,
		},
		people: new PersonLayer({ objects: objects.get, cache: new PerfectCache() }),
		sink,
		rollup: { emit: async (rows) => void rollup.push(...rows) },
		meter: new RecordingMeter(),
		clock: { now: () => now },
	};
	for (const request of sent) {
		now = request.arrival;
		const sentAt = new Date(now).toISOString();
		await ingest({ token: "phc_bench", events: request.events, sent_at: sentAt, bytes: 1 }, deps);
	}
	return { events: sink.events, rollup, requests: sent.length };
}

const scratch = mkdtempSync(join(tmpdir(), "rollup-ingest-"));
const duck = (sql: string) =>
	execFileSync("duckdb", ["-csv", "-noheader", "-c", sql], {
		encoding: "utf8",
		maxBuffer: 256 * 1024 * 1024,
	});

/** Compressed bytes of each column, as DuckDB wrote the file. */
function columnBytes(file: string): Map<string, number> {
	return new Map(
		duck(
			`SELECT path_in_schema, sum(total_compressed_size) FROM parquet_metadata('${file}') GROUP BY 1`,
		)
			.trim()
			.split("\n")
			.map((line) => line.split(","))
			.map(([column, bytes]) => [String(column), Number(bytes)]),
	);
}

/** Writes rows as zstd Parquet, in the order given — arrival order, as Pipelines does. */
function parquet(
	name: string,
	rows: Array<Record<string, unknown>>,
	select: string,
	order: string,
): string {
	const json = join(scratch, `${name}.json`);
	writeFileSync(json, rows.map((row) => JSON.stringify(row)).join("\n"));
	const file = join(scratch, `${name}.parquet`);
	duck(
		`COPY (SELECT ${select} FROM read_json_auto('${json}') ORDER BY ${order})
		 TO '${file}' (FORMAT PARQUET, COMPRESSION ZSTD, ROW_GROUP_SIZE 200000)`,
	);
	return file;
}

const iso = (ms: number) => new Date(ms).toISOString();

/** What each shape reads, from each table — as `packages/query` builds them. */
const SHAPES = [
	{
		name: "trend",
		raw: ["event", "timestamp", "__ingest_ts"],
		rollup: ["day", "event", "events", "slice", "__ingest_ts"],
	},
	{
		name: "funnel",
		raw: ["person_key", "event", "timestamp", "__ingest_ts"],
		rollup: ["person_key", "event", "first_ts", "day", "slice", "__ingest_ts"],
	},
	{
		name: "retention",
		raw: ["person_key", "timestamp", "__ingest_ts"],
		rollup: ["person_key", "day", "first_ts", "slice", "__ingest_ts"],
	},
] as const;

const sum = (bytes: Map<string, number>, columns: readonly string[]) =>
	columns.reduce((total, column) => total + (bytes.get(column) ?? 0), 0);

console.log(`# Does the rollup built at ingest pay for itself?\n`);
console.log(
	`${EVENTS.toLocaleString("en-US")} events — one day's sessions, events ~20 s apart — sent three ways\n` +
		`through the real ingest pipeline; both tables zstd Parquet in arrival order. Bytes are\n` +
		`compressed bytes per event, which is what R2 SQL bills.\n`,
);

const results: string[] = [];
for (const batching of ["stream", "session", "browser"] as const) {
	const { events, rollup, requests } = await ingestAll(batching);
	const stored = events.length;
	const rolled = rollup.reduce((total, row) => total + row.events, 0);

	// Raw events, as Pipelines stamps them: `__ingest_ts` is when it received
	// them, which for a request is its arrival.
	const rawFile = parquet(
		`${batching}-events`,
		events.map((e) => ({
			event: e.event,
			timestamp: iso(e.timestamp),
			ingested: iso(e.ingested_at),
			person_key: e.person_key,
		})),
		"event, CAST(timestamp AS TIMESTAMP) AS timestamp, CAST(ingested AS TIMESTAMP) AS __ingest_ts, person_key",
		"__ingest_ts",
	);
	// The rollup as ingest writes it: a row per request, person, day and event.
	const ingestFile = parquet(
		`${batching}-rollup`,
		rollup.map((r) => ({
			day: iso(r.day),
			person_key: r.person_key,
			event: r.event,
			events: r.events,
			first_ts: iso(r.first_ts),
			last_ts: iso(r.last_ts),
			slice: iso(r.slice),
		})),
		`CAST(day AS TIMESTAMP) AS day, person_key, event, events, CAST(first_ts AS TIMESTAMP) AS first_ts,
		 CAST(last_ts AS TIMESTAMP) AS last_ts, CAST(slice AS TIMESTAMP) AS slice, CAST(slice AS TIMESTAMP) AS __ingest_ts`,
		"__ingest_ts",
	);
	// Compacted: a day's ingest rows regrouped by arrival hour, sorted as the
	// lab found smallest, written in one pass at the end of the day.
	const compactFile = join(scratch, `${batching}-compact.parquet`);
	duck(
		`COPY (SELECT day, person_key, event, CAST(sum(events) AS BIGINT) AS events, min(first_ts) AS first_ts,
		              max(last_ts) AS last_ts, date_trunc('hour', slice) AS slice,
		              TIMESTAMP '${iso(T0 + DAY)
										.replace("T", " ")
										.replace("Z", "")}' AS __ingest_ts
		       FROM read_parquet('${ingestFile}') GROUP BY day, person_key, event, date_trunc('hour', slice)
		       ORDER BY day, slice, person_key, event)
		 TO '${compactFile}' (FORMAT PARQUET, COMPRESSION ZSTD, ROW_GROUP_SIZE 200000)`,
	);
	const compactRows = Number(duck(`SELECT count(*) FROM read_parquet('${compactFile}')`).trim());

	const raw = columnBytes(rawFile);
	const ingested = columnBytes(ingestFile);
	const compacted = columnBytes(compactFile);
	results.push(
		`\n## ${batching}: ${requests.toLocaleString("en-US")} requests, ${(stored / requests).toFixed(1)} events each\n\n` +
			`Rollup rows at ingest: **${rollup.length.toLocaleString("en-US")}** for ${stored.toLocaleString("en-US")} events ` +
			`(**${(stored / rollup.length).toFixed(2)} events a row**); compacted: ${compactRows.toLocaleString("en-US")} ` +
			`(${(stored / compactRows).toFixed(2)} a row). Rows add up to ${rolled === stored ? "every stored event" : `${rolled} of ${stored} — MISMATCH`}.\n\n` +
			`| Shape | Raw | Rollup at ingest | Saving | Compacted daily | Saving |\n|---|---|---|---|---|---|\n` +
			SHAPES.map((shape) => {
				const r = sum(raw, shape.raw) / stored;
				const i = sum(ingested, shape.rollup) / stored;
				const c = sum(compacted, shape.rollup) / stored;
				return `| ${shape.name} | ${r.toFixed(2)} B | ${i.toFixed(2)} B | **${(r / i).toFixed(1)}x** | ${c.toFixed(2)} B | **${(r / c).toFixed(1)}x** |`;
			}).join("\n"),
	);
}
console.log(results.join("\n"));
console.log(
	`\nPerson queries also read \`person_overrides\` whole, which is the same on both sides and\n` +
		`not counted; a ratio including it is smaller.`,
);
rmSync(scratch, { recursive: true, force: true });
