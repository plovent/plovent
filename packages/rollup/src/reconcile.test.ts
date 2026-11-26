/**
 * Reconciliation: whether it finds a rollup that disagrees with the events it
 * was built from, and whether it lets the rollup answer only where it agrees.
 *
 * Two halves. A fake engine checks the loop's decisions — where it starts, how
 * far it goes, what it does with an answer too big to read. A local dataset's
 * million events, through DuckDB, check the thing those decisions serve: that a
 * faithful rollup reconciles to zero, and an unfaithful one is caught — short
 * by a batch, or still holding a person the events table has erased.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCAL_CATALOG, MAX_LIMIT, type QueryEngine, type QueryPlan } from "@plovent/query";
import { DuckDbEngine } from "@plovent/query/duckdb";
import { afterAll, describe, expect, it } from "vitest";
import { MemoryReconcileStore } from "./memory.ts";
import {
	compare,
	epoch,
	reconcile,
	rememberedCoverage,
	rollupCoverage,
	UNREADABLE,
} from "./reconcile.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.parse("2026-09-21T00:00:00Z");

// ---------------------------------------------------------------------------
// compare

const row = (arrived: number, day: number, event: string, events: number, persons: number) => ({
	arrived: new Date(arrived).toISOString(),
	day: new Date(day).toISOString(),
	event,
	events,
	persons,
});

describe("compare", () => {
	it("finds nothing when both sides agree", () => {
		const rows = [row(T0, T0, "$pageview", 10, 4), row(T0, T0, "signup", 2, 2)];
		expect(compare(rows, rows)).toEqual([]);
	});

	it("finds a cell the rollup is short in", () => {
		const found = compare([row(T0, T0, "$pageview", 10, 4)], [row(T0, T0, "$pageview", 7, 4)]);
		expect(found).toHaveLength(1);
		expect(found[0]).toMatchObject({ arrived: T0, day: T0, raw_events: 10, rollup_events: 7 });
	});

	it("finds the right number of events credited to the wrong people", () => {
		// What a rollup still holding an erased person looks like when someone
		// else's events happen to make up the count.
		const found = compare([row(T0, T0, "$pageview", 10, 4)], [row(T0, T0, "$pageview", 10, 5)]);
		expect(found[0]?.names[0]).toMatchObject({ raw_persons: 4, rollup_persons: 5 });
	});

	it("finds a cell only one side has", () => {
		const found = compare([], [row(T0, T0 - DAY, "$ai_generation", 13_322, 1)]);
		expect(found[0]).toMatchObject({ raw_events: 0, rollup_events: 13_322, day: T0 - DAY });
	});

	it("names the worst disagreements first, and only a few", () => {
		const raw = Array.from({ length: 8 }, (_, i) => row(T0, T0, `e${i}`, 100, 10));
		const rolled = raw.map((r, i) => ({ ...r, events: 100 - i }));
		const found = compare(raw, rolled);
		expect(found[0]?.names.map((n) => n.event)).toEqual(["e7", "e6", "e5", "e4", "e3"]);
	});

	it("reads the timestamps both engines return", () => {
		expect(epoch("2026-09-21T19:00:00.000000Z")).toBe(Date.parse("2026-09-21T19:00:00Z"));
		expect(epoch("2026-09-21 19:00:00")).toBe(Date.parse("2026-09-21T19:00:00Z"));
	});
});

// ---------------------------------------------------------------------------
// The loop, against a fake engine

/** Answers reconciliation's three queries from a list of cells per side. */
class FakeEngine implements QueryEngine {
	readonly asked: Array<{ side: string; from: number; to: number }> = [];
	/** Where each table's first arrival is. */
	first: number | null = T0;
	eventsFirst: number | null = null;
	full = new Set<number>();
	events: Array<Record<string, unknown>> = [];
	rollup: Array<Record<string, unknown>> = [];

	async run(plan: QueryPlan) {
		if (plan.sql.includes("min(slice)")) return { rows: [{ first: this.first }] };
		if (plan.sql.includes("min(ingested_at)")) return { rows: [{ first: this.eventsFirst }] };
		const side = plan.sql.includes("ingested_at >=") ? "events" : "rollup";
		const bound = side === "events" ? "ingested_at" : "slice";
		const at = (op: string) =>
			epoch(new RegExp(`${bound} ${op} TIMESTAMP '([^']+)'`).exec(plan.sql)?.[1] ?? "");
		const from = at(">=");
		const to = at("<");
		this.asked.push({ side, from, to });
		if ([...this.full].some((hour) => hour >= from && hour < to)) {
			return { rows: Array.from({ length: MAX_LIMIT }, () => ({})) };
		}
		const rows = (side === "events" ? this.events : this.rollup).filter((r) => {
			const arrived = epoch(r.arrived);
			return arrived >= from && arrived < to;
		});
		return { rows };
	}
}

describe("reconcile", () => {
	const settledAt = (hours: number) => T0 + hours * HOUR + 15 * 60_000;

	it("starts where the rollup starts, and checks only hours both tables have landed", async () => {
		const engine = new FakeEngine();
		engine.first = T0 + 3 * HOUR + 42_000;
		const store = new MemoryReconcileStore();

		const report = await reconcile(engine, store, { now: () => settledAt(10) + 60_000 });

		expect(report).toMatchObject({
			since: T0 + 3 * HOUR,
			horizon: T0 + 10 * HOUR,
			stopped: "caught_up",
		});
		expect(report.hours_checked).toBe(7);
		// The hour still landing is left for the next run.
		expect(engine.asked.every((q) => q.to <= T0 + 10 * HOUR)).toBe(true);
	});

	it("carries on from where it stopped", async () => {
		const engine = new FakeEngine();
		const store = new MemoryReconcileStore();
		await reconcile(engine, store, { now: () => settledAt(5) });
		engine.asked.length = 0;

		const report = await reconcile(engine, store, { now: () => settledAt(8) });
		expect(engine.asked[0]?.from).toBe(T0 + 5 * HOUR);
		expect(report.horizon).toBe(T0 + 8 * HOUR);
	});

	it("does nothing, and says so, while both tables are empty", async () => {
		const engine = new FakeEngine();
		engine.first = null;
		const report = await reconcile(engine, new MemoryReconcileStore(), { now: () => settledAt(5) });
		expect(report.stopped).toBe("empty");
		expect(report.queries).toBe(2);
	});

	it("starts where the events table starts, when the rollup was switched on later", async () => {
		// Hours of events the rollup never saw are found short, as they are,
		// until someone rebuilds them — rather than never looked at.
		const engine = new FakeEngine();
		engine.eventsFirst = T0 + HOUR + 5_000;
		engine.first = T0 + 4 * HOUR;
		const report = await reconcile(engine, new MemoryReconcileStore(), { now: () => settledAt(6) });
		expect(report.since).toBe(T0 + HOUR);
	});

	it("spreads a long history across runs", async () => {
		const engine = new FakeEngine();
		const store = new MemoryReconcileStore();
		const report = await reconcile(engine, store, { now: () => settledAt(24 * 30), max_hours: 48 });
		expect(report).toMatchObject({ hours_checked: 48, stopped: "max_hours" });
	});

	it("asks for less rather than compare an answer that came back full", async () => {
		// A truncated answer would read as missing events.
		const engine = new FakeEngine();
		engine.full.add(T0 + 13 * HOUR);
		const store = new MemoryReconcileStore();
		await reconcile(engine, store, { now: () => settledAt(24) });

		// Halved around the dense hour, down to the hour itself, and wide again
		// past it: 0–24 full, 0–12 fine, 12–24 full, 12–18, 12–15 full, 12–13
		// fine, then 13 onwards.
		const events = engine.asked.filter((q) => q.side === "events");
		expect(events.map((q) => (q.to - q.from) / HOUR).slice(0, 7)).toEqual([
			24, 12, 12, 6, 3, 1, 11,
		]);
		expect(store.state?.horizon).toBe(T0 + 24 * HOUR);
	});

	it("records an hour it cannot read whole as disagreeing, for every day", async () => {
		const engine = new FakeEngine();
		engine.full.add(T0 + 13 * HOUR);
		const store = new MemoryReconcileStore();
		await reconcile(engine, store, { now: () => settledAt(24) });

		expect(store.mismatches).toEqual([
			expect.objectContaining({ arrived: T0 + 13 * HOUR, day: UNREADABLE }),
		]);
		const everyDay = { from: 0, to: Number.MAX_SAFE_INTEGER };
		// Arrivals that do not reach that hour are not blocked by it…
		const clear = await store.covers({ from: T0 + 15 * HOUR, to: T0 + 20 * HOUR }, everyDay);
		expect(clear).toEqual({ covered: true });
		// …and arrivals that do are, whatever days they are asked about.
		const blocked = await store.covers(
			{ from: T0 + 12 * HOUR, to: T0 + 14 * HOUR },
			{ from: 0, to: 1 },
		);
		expect(blocked.covered).toBe(false);
		expect(blocked.reason).toContain("too many to compare");
	});

	it("replaces what it found before when a range is checked again", async () => {
		const engine = new FakeEngine();
		engine.events = [row(T0 + HOUR, T0, "$pageview", 10, 4)];
		engine.rollup = [row(T0 + HOUR, T0, "$pageview", 7, 4)];
		const store = new MemoryReconcileStore();
		await reconcile(engine, store, { now: () => settledAt(4) });
		expect(store.mismatches).toHaveLength(1);

		// Repaired, rewound, checked again: the finding goes.
		engine.rollup = [row(T0 + HOUR, T0, "$pageview", 10, 4)];
		await store.rewindReconciliation(T0 + HOUR);
		await reconcile(engine, store, { now: () => settledAt(4) });
		expect(store.mismatches).toEqual([]);
		expect(store.state?.horizon).toBe(T0 + 4 * HOUR);
	});
});

// ---------------------------------------------------------------------------
// What the route is told

describe("coverage", () => {
	async function checked(mismatches: Parameters<MemoryReconcileStore["recordReconciliation"]>[1]) {
		const store = new MemoryReconcileStore();
		await store.recordReconciliation({ from: T0, to: T0 + 3 * DAY }, mismatches, T0 + 3 * DAY);
		return store;
	}
	const window = (from: number, to: number) => ({ from: new Date(from), to: new Date(to) });

	it("lets the rollup answer a window whose every arrival was checked and agreed", async () => {
		const covers = rollupCoverage(await checked([]));
		expect(await covers(window(T0 + DAY, T0 + 2 * DAY))).toEqual({ covered: true });
	});

	it("reads its arrivals as the raw query does: the window, widened by the lag", async () => {
		// The first day's window reads an hour of arrivals before anything
		// arrived at all, which both tables agree on by being empty.
		const covers = rollupCoverage(await checked([]));
		expect(await covers(window(T0, T0 + DAY))).toEqual({ covered: true });
		// And a window ending at the horizon reads an hour past it — which the
		// rollup can answer up to the horizon, and raw events after.
		const last = await covers(window(T0 + 2 * DAY, T0 + 3 * DAY));
		expect(last.covered).toBe(false);
		expect(last.up_to).toBe(T0 + 3 * DAY);
		expect(last.reason).toContain("checked up to 2026-09-24T00:00:00.000Z");
	});

	it("offers no split when what was checked disagreed", async () => {
		const store = await checked([
			{ arrived: T0 + 60 * HOUR, day: T0 + 2 * DAY, raw_events: 5, rollup_events: 4, names: [] },
		]);
		const coverage = await rollupCoverage(store)(window(T0 + 2 * DAY, T0 + 3 * DAY));
		expect(coverage.up_to).toBeUndefined();
		expect(coverage.reason).toContain("disagrees");
	});

	it("offers no split for a window nothing of which was checked", async () => {
		const coverage = await rollupCoverage(await checked([]))(window(T0 + 5 * DAY, T0 + 6 * DAY));
		expect(coverage).toEqual({
			covered: false,
			reason: expect.stringContaining("checked up to"),
		});
	});

	it("refuses a window a disagreement touches, and says where", async () => {
		const store = await checked([
			{ arrived: T0 + 30 * HOUR, day: T0 + DAY, raw_events: 0, rollup_events: 52_690, names: [] },
		]);
		const coverage = await rollupCoverage(store)(window(T0 + DAY, T0 + 2 * DAY));
		expect(coverage.covered).toBe(false);
		expect(coverage.reason).toContain("2026-09-22T06:00:00.000Z");
		expect(coverage.reason).toContain("52690 events for 2026-09-22 against the events table's 0");
	});

	it("reads every UTC day a window touches, whole, where it starts or ends inside one", async () => {
		// New York's day starts at 04:00 UTC: a short hour at 10:00 on that UTC
		// day's rows is in the window, whatever hour the window starts at.
		const store = await checked([
			{ arrived: T0 + 34 * HOUR, day: T0 + DAY, raw_events: 5, rollup_events: 4, names: [] },
		]);
		const covers = rollupCoverage(store);
		expect((await covers(window(T0 + DAY + 4 * HOUR, T0 + 2 * DAY + 4 * HOUR))).covered).toBe(
			false,
		);
		expect((await covers(window(T0 + 4 * HOUR, T0 + DAY + 12 * HOUR))).covered).toBe(false);
	});

	it("does not let a disagreement about one day block a window over another", async () => {
		// Late arrivals for day one, in an hour day two's window also reads.
		const store = await checked([
			{ arrived: T0 + 47 * HOUR, day: T0, raw_events: 3, rollup_events: 1, names: [] },
		]);
		expect((await rollupCoverage(store)(window(T0 + DAY, T0 + 2 * DAY))).covered).toBe(true);
	});

	it("is asked of the object once a minute per window, not once per question", async () => {
		let asked = 0;
		const store = {
			covers: async () => {
				asked++;
				return { covered: true };
			},
		};
		let now = T0;
		const covers = rememberedCoverage(store, { now: () => now, memory: new Map() });
		const day = window(T0, T0 + DAY);
		await covers(day);
		await covers(day);
		expect(asked).toBe(1);
		await covers(window(T0 + DAY, T0 + 2 * DAY));
		expect(asked).toBe(2);
		now += 60_000;
		expect(await covers(day)).toEqual({ covered: true });
		expect(asked).toBe(3);
	});

	it("shares what it was told through the location's cache, which every isolate reads", async () => {
		let asked = 0;
		const store = {
			covers: async () => {
				asked++;
				return { covered: false, up_to: T0 + DAY, reason: "checked up to a day" };
			},
		};
		const entries = new Map<string, Response>();
		const cache = {
			match: async (request: Request) => entries.get(request.url)?.clone(),
			put: async (request: Request, response: Response) => {
				entries.set(request.url, response.clone());
			},
		} as unknown as Cache;
		// Two isolates: two memories, one location.
		const first = rememberedCoverage(store, { memory: new Map(), cache });
		const second = rememberedCoverage(store, { memory: new Map(), cache });
		const day = window(T0, T0 + DAY);
		expect(await first(day)).toEqual({
			covered: false,
			up_to: T0 + DAY,
			reason: "checked up to a day",
		});
		expect(await second(day)).toEqual({
			covered: false,
			up_to: T0 + DAY,
			reason: "checked up to a day",
		});
		expect(asked).toBe(1);
	});

	it("keeps nothing from an ask that failed", async () => {
		let asked = 0;
		const store = {
			covers: async () => {
				asked++;
				if (asked === 1) throw new Error("the object is unreachable");
				return { covered: true };
			},
		};
		const covers = rememberedCoverage(store, { memory: new Map() });
		await expect(covers(window(T0, T0 + DAY))).rejects.toThrow("unreachable");
		expect(await covers(window(T0, T0 + DAY))).toEqual({ covered: true });
	});

	it("says it has not checked anything yet, before the first run", async () => {
		const coverage = await rollupCoverage(new MemoryReconcileStore())(window(T0, T0 + DAY));
		expect(coverage).toEqual({
			covered: false,
			reason: "the rollup has not been checked against the events table yet",
		});
	});
});

// ---------------------------------------------------------------------------
// For real, over a local dataset's million events: `query-lab/data`, which the
// repository does not hold. Skipped without it.

const LAB = join(import.meta.dirname, "../../../query-lab");
const EVENTS = join(LAB, "data/events/*/*.parquet");
const ROLLUP = join(LAB, "data/rollup/*/*.parquet");

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const ready = existsSync(join(LAB, "data/rollup")) && hasDuckDb();
/** The dataset was made before events and rollup rows had a weight. */
const PREDATES = {
	events: { sample_interval: "INTEGER" },
	person_event_daily: { sample_interval: "INTEGER" },
};
const build = { catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;
/** A week of the lab's arrivals: enough to be real, few enough to be quick. */
const WEEK = { from: Date.parse("2026-07-01T00:00:00Z"), to: Date.parse("2026-07-08T00:00:00Z") };

describe.skipIf(!ready)("against the local dataset", () => {
	const scratch = mkdtempSync(join(tmpdir(), "reconcile-"));
	afterAll(() => rmSync(scratch, { recursive: true, force: true }));

	/** A store that has checked everything before the week, so a run checks the week. */
	async function atWeek() {
		const store = new MemoryReconcileStore();
		await store.recordReconciliation({ from: WEEK.from - HOUR, to: WEEK.from }, [], WEEK.from);
		return store;
	}
	const run = (engine: QueryEngine, store: MemoryReconcileStore) =>
		reconcile(engine, store, { now: () => WEEK.to + 15 * 60_000, build, max_hours: 24 * 7 });

	/** The lab's rollup, rewritten by a query: how a broken one is made. */
	function rollupWhere(name: string, select: string): string {
		const out = join(scratch, `${name}.parquet`);
		execFileSync("duckdb", [
			"-c",
			`COPY (${select.replace("ROLLUP", `read_parquet('${ROLLUP}', hive_partitioning=true)`)}) TO '${out}' (FORMAT PARQUET)`,
		]);
		return out;
	}

	it("finds nothing wrong with a rollup built faithfully from the events", async () => {
		const engine = new DuckDbEngine({
			tables: { events: EVENTS, person_event_daily: ROLLUP },
			predates: PREDATES,
		});
		const store = await atWeek();
		const report = await run(engine, store);

		expect(report.hours_checked).toBe(7 * 24);
		expect(report.mismatched).toBe(0);
		expect(store.mismatches).toEqual([]);
	}, 300_000);

	it("finds the hour a rollup is missing a batch from", async () => {
		// One arrival hour's rows lost — a rollup send that never landed.
		const lost = Date.parse("2026-07-03T14:00:00Z");
		const short = rollupWhere(
			"short",
			`SELECT * FROM ROLLUP WHERE slice <> TIMESTAMP '2026-07-03 14:00:00'`,
		);
		const engine = new DuckDbEngine({
			tables: { events: EVENTS, person_event_daily: short },
			predates: PREDATES,
		});
		const store = await atWeek();
		await run(engine, store);

		expect(new Set(store.mismatches.map((m) => m.arrived))).toEqual(new Set([lost]));
		expect(store.mismatches.every((m) => m.rollup_events === 0 && m.raw_events > 0)).toBe(true);
	}, 300_000);

	it("finds a person the events table no longer has", async () => {
		// Erased from events, left in the rollup: the finding on a real deployment.
		const person = execFileSync("duckdb", [
			"-noheader",
			"-list",
			"-c",
			`SELECT person_key FROM read_parquet('${EVENTS}', hive_partitioning=true)
			 WHERE ingested_at >= TIMESTAMP '2026-07-02 00:00:00' AND ingested_at < TIMESTAMP '2026-07-03 00:00:00'
			 GROUP BY 1 ORDER BY count(*) DESC, 1 LIMIT 1`,
		])
			.toString()
			.trim();
		const erased = join(scratch, "erased.parquet");
		execFileSync("duckdb", [
			"-c",
			`COPY (SELECT * FROM read_parquet('${EVENTS}', hive_partitioning=true) WHERE person_key <> '${person}') TO '${erased}' (FORMAT PARQUET)`,
		]);
		const engine = new DuckDbEngine({
			tables: { events: erased, person_event_daily: ROLLUP },
			predates: PREDATES,
		});
		const store = await atWeek();
		await run(engine, store);

		expect(store.mismatches.length).toBeGreaterThan(0);
		expect(store.mismatches.every((m) => m.rollup_events > m.raw_events)).toBe(true);
	}, 300_000);
});
