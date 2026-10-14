/**
 * Answering one question: which table answers it, what the cache does, and
 * what a failure carries. The engine is a fake that records the plans it is
 * given, so these check the decisions rather than R2 SQL's arithmetic —
 * `run.test.ts` runs the builders over real Parquet.
 */

import { describe, expect, it, vi } from "vitest";
import { answer, AnswerError, type AnswerOptions, choose, lateBuilt } from "./answer.ts";
import { MemoryQueryCache } from "./cache.ts";
import { QueryError } from "./r2-sql.ts";
import { type TrendQuery, trendQuery } from "./trends.ts";
import type { BuildOptions, QueryEngine, QueryPlan } from "./types.ts";

const NOW = Date.parse("2026-09-22T20:00:00.000Z");

/** Day-aligned, and settled: the rollup could answer it, if allowed to. */
const AUGUST = { from: new Date("2026-08-01T00:00:00Z"), to: new Date("2026-09-01T00:00:00Z") };

// Unique persons: what the rollup answers and the count table does not.
const trendOf = (overrides: Partial<TrendQuery> = {}): TrendQuery => ({
	window: AUGUST,
	interval: "day",
	zone: "UTC",
	week_start: "sunday",
	series: [{ event: null, math: "dau" }],
	...overrides,
});
const build =
	(query: TrendQuery = trendOf()) =>
	(given: BuildOptions) =>
		trendQuery(query, given);

function recorder(rows: Array<Record<string, unknown>> = [{ n: 1 }]) {
	const plans: QueryPlan[] = [];
	const engine: QueryEngine = {
		run: async (plan) => {
			plans.push(plan);
			return { rows, scanned_bytes: 14_061, files_scanned: 7 };
		},
	};
	return { engine, plans };
}

const ask = (query: TrendQuery, options: Partial<AnswerOptions> = {}, raw = false) =>
	answer(
		build(query),
		query.window,
		raw,
		{
			engine: recorder().engine,
			now: () => NOW,
			...options,
		},
		{ project: "test" },
	);

describe("which table answers", () => {
	const asked: Array<{ from: string; to: string }> = [];
	const vouching = (covered: boolean, reason?: string): Partial<AnswerOptions> => ({
		rollup_covers: async (window) => {
			asked.push({ from: window.from.toISOString(), to: window.to.toISOString() });
			return reason ? { covered, reason } : { covered };
		},
	});

	it("asks about all the rollup a plan reads: a look-back's days too", async () => {
		asked.length = 0;
		const query = trendOf({ series: [{ event: null, math: "weekly_active" }] });
		const answered = await ask(query, vouching(true));
		expect(answered.plan.source).toBe("rollup");
		// Six days before the window, for the first day's week.
		expect(asked.at(-1)?.from).toBe(
			new Date(query.window.from.getTime() - 6 * 86_400_000).toISOString(),
		);
	});

	it("reads raw events when nothing checks the rollup, and says so", async () => {
		// A day-aligned window is what the rollup can answer, and `auto` would
		// take it — but nothing says the rollup holds these days at all.
		const answered = await ask(trendOf());
		expect(answered.plan.source).toBe("raw");
		expect(answered.declined).toBe(
			"nothing checks the derived tables against the events table here",
		);
	});

	it("reads the rollup for a window reconciliation checked and found to agree", async () => {
		asked.length = 0;
		const answered = await ask(trendOf(), vouching(true));
		expect(answered.plan.source).toBe("rollup");
		expect(answered.plan.sql).toContain("person_event_daily");
		expect(answered.declined).toBeUndefined();
		// Asked about the window as the query asks it.
		expect(asked).toEqual([{ from: "2026-08-01T00:00:00.000Z", to: "2026-09-01T00:00:00.000Z" }]);
	});

	it("reads raw events for a window it did not, and passes on why", async () => {
		const why =
			"the rollup disagrees with the events table in one hour of arrivals this window reads";
		const answered = await ask(trendOf(), vouching(false, why));
		expect(answered.plan.source).toBe("raw");
		expect(answered.declined).toBe(why);
		expect(answered.plan.sql).not.toContain("person_event_daily");
	});

	it("reads the rollup up to where it was checked, and raw events after", async () => {
		const until = Date.parse("2026-08-20T13:00:00Z");
		const answered = await ask(trendOf(), {
			rollup_covers: async () => ({ covered: false, up_to: until, reason: "checked up to" }),
		});
		expect(answered.plan.source).toBe("rollup");
		expect(answered.until).toEqual(new Date(until));
		expect(answered.declined).toBeUndefined();
		expect(answered.plan.sql).toContain("UNION ALL");
		expect(answered.plan.sql).toContain("slice < TIMESTAMP '2026-08-20 13:00:00.000'");
		expect(answered.plan.sql).toContain("ingested_at >= TIMESTAMP '2026-08-20 13:00:00.000'");
	});

	it("reads raw events when it cannot ask, rather than trusting", async () => {
		const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
		const answered = await ask(trendOf(), {
			rollup_covers: async () => Promise.reject(new Error("object unreachable")),
		});
		expect(answered.plan.source).toBe("raw");
		expect(answered.declined).toBe("could not ask whether the rollup was checked");
		quiet.mockRestore();
	});

	it("does not ask when the question could not use the rollup anyway", async () => {
		asked.length = 0;
		const cut = { from: new Date("2026-08-01T06:00:00Z"), to: AUGUST.to };
		for (const [query, raw] of [
			[trendOf(), true],
			[trendOf({ window: cut }), false],
			[trendOf({ series: [{ event: null, math: "unique_session" }] }), false],
			[trendOf({ filters: { type: "event", key: "$browser", operator: "is_set" } }), false],
		] as const) {
			const answered = await ask(query, vouching(true), raw);
			expect(answered.plan.source).toBe("raw");
			expect(answered.declined).toBeUndefined();
		}
		expect(asked).toEqual([]);
	});

	it("chooses a plan without an engine, which is what a dry run prices", async () => {
		const chosen = await choose(
			build(),
			AUGUST,
			false,
			{
				rollup_covers: async () => ({ covered: true }),
			},
			{ project: "test" },
		);
		expect(chosen.plan.source).toBe("rollup");
		expect(chosen.window).toEqual(AUGUST);
		expect(chosen.plan.scans?.map((scan) => scan.table)).toEqual(["rollup", "person_overrides"]);
	});

	it("counts events from the count table where it was checked, in any zone and by the hour", async () => {
		asked.length = 0;
		const total = trendOf({
			interval: "hour",
			zone: "Asia/Kolkata",
			window: { from: new Date("2026-08-01T00:30:00Z"), to: new Date("2026-08-02T00:30:00Z") },
			series: [{ event: null, math: "total" }],
		});
		const answered = await ask(total, vouching(true));
		expect(answered.plan.derived?.map((read) => read.table)).toEqual(["counts"]);
		expect(answered.plan.sql).toContain("event_counts_15m");
		expect(answered.plan.sql).not.toContain("person_event_daily");
	});

	it("never asks for ever: a refused table is not read again, whatever the builder", async () => {
		const refused = { rollup_covers: async () => ({ covered: false, reason: "short" }) };
		// A builder that ignores which tables it may read.
		const stubborn = (given: BuildOptions) =>
			given.source === "raw"
				? trendQuery(trendOf(), given)
				: trendQuery(trendOf(), { ...given, derived: {} });
		const chosen = await choose(stubborn, AUGUST, false, refused, { project: "test" });
		expect(chosen.plan.source).toBe("raw");
		expect(chosen.declined).toBe("short");
	});

	it("falls back from the count table to the rollup, and from both to events", async () => {
		const total = trendOf({ series: [{ event: null, math: "total" }] });
		const refuse = (...tables: string[]): Partial<AnswerOptions> => ({
			rollup_covers: async (_, table) =>
				tables.includes(table ?? "rollup")
					? { covered: false, reason: `${table} short` }
					: { covered: true },
		});
		const rolled = await ask(total, refuse("counts"));
		expect(rolled.plan.derived?.map((read) => read.table)).toEqual(["rollup"]);
		expect(rolled.declined).toBe("counts short");
		const raw = await ask(total, refuse("counts", "rollup"));
		expect(raw.plan.source).toBe("raw");
		expect(raw.declined).toBe("counts short; rollup short");
	});
});

describe("the cache", () => {
	it("serves a repeat from the cache, with what the scan read when it ran", async () => {
		const { engine, plans } = recorder();
		const cache = new MemoryQueryCache(() => NOW);

		const first = await ask(trendOf(), { engine, cache });
		const second = await ask(trendOf(), { engine, cache });

		expect(plans).toHaveLength(1);
		expect(first.result.cached).toBe(false);
		expect(second.result.cached).toBe(true);
		expect(second.result.rows).toEqual(first.result.rows);
		expect(second.result.scanned_bytes).toBe(14_061);
		// When the engine computed it, the same for the cached copy.
		expect(first.result.computed_at).toBe(NOW);
		expect(second.result.computed_at).toBe(NOW);
	});

	it("serves a repeat asked a moment later, since both round to the same window", async () => {
		const { engine, plans } = recorder();
		const cache = new MemoryQueryCache(() => NOW);
		const at = Date.parse("2026-09-22T19:53:56.528Z");
		const live = (shift: number) =>
			trendOf({ window: { from: new Date(at - 7 * 864e5 + shift), to: new Date(at + shift) } });
		await ask(live(0), { engine, cache });
		const again = await ask(live(4_000), { engine, cache });
		expect(again.result.cached).toBe(true);
		expect(plans).toHaveLength(1);
		expect(again.window.to).toEqual(new Date("2026-09-22T19:50:00Z"));
	});

	it("asks the engine again when told to refresh, and keeps what it answered", async () => {
		const { engine, plans } = recorder();
		const cache = new MemoryQueryCache(() => NOW);
		await ask(trendOf(), { engine, cache });
		const fresh = await ask(trendOf(), { engine, cache, refresh: true });
		expect(fresh.result.cached).toBe(false);
		expect(plans).toHaveLength(2);
		expect((await ask(trendOf(), { engine, cache })).result.cached).toBe(true);
	});

	it("keeps raw and rollup answers apart", async () => {
		const { engine, plans } = recorder();
		const cache = new MemoryQueryCache(() => NOW);
		const checked = { rollup_covers: async () => ({ covered: true }) };

		await ask(trendOf(), { engine, cache, ...checked });
		const raw = await ask(trendOf(), { engine, cache, ...checked }, true);
		expect(raw.result.cached).toBe(false);
		expect(plans.map((plan) => plan.source)).toEqual(["rollup", "raw"]);
	});

	it("runs every question when there is no cache", async () => {
		const { engine, plans } = recorder();
		await ask(trendOf(), { engine });
		await ask(trendOf(), { engine });
		expect(plans).toHaveLength(2);
	});
});

describe("when the engine fails", () => {
	const failing = (error: unknown): QueryEngine => ({
		run: async () => {
			throw error;
		},
	});
	const plan: QueryPlan = { sql: "SELECT 1", reads: [], tables: [], source: "raw" };

	it("carries the plan that failed, and what the engine said", async () => {
		const error = new QueryError("R2 SQL answered 400: invalid query: over budget", plan, 400);
		const failed = await ask(trendOf(), { engine: failing(error) }).catch((e: unknown) => e);
		expect(failed).toBeInstanceOf(AnswerError);
		expect((failed as AnswerError).cause).toBe(error);
		expect((failed as AnswerError).message).toContain("over budget");
		expect((failed as AnswerError).plan.sql).toContain("date_trunc");
	});
});

describe("late arrivals", () => {
	const late = { from: new Date("2026-09-10T03:00:00Z"), to: new Date("2026-09-10T05:00:00Z") };

	it("builds once to learn the windows a plan reads, asks for theirs together, and builds again with them", async () => {
		const asks: Array<Array<{ from: string; to: string; after: string }>> = [];
		const chosen = await choose(
			build(trendOf({ series: [{ event: null, math: "total" }] })),
			AUGUST,
			true,
			{
				late_index: async (windows) => {
					asks.push(
						windows.map((ask) => ({
							from: ask.window.from.toISOString(),
							to: ask.window.to.toISOString(),
							after: new Date(ask.after).toISOString(),
						})),
					);
					return windows.map(() => [late]);
				},
			},
			{ project: "test" },
		);
		expect(asks).toEqual([
			[
				{
					from: "2026-08-01T00:00:00.000Z",
					to: "2026-09-01T00:00:00.000Z",
					after: "2026-09-01T01:00:00.000Z",
				},
			],
		]);
		expect(chosen.plan.sql).toContain("__ingest_ts >= TIMESTAMP '2026-09-10 02:55:00.000'");
		expect(chosen.plan.scans?.[0]?.late).toEqual([
			{ from: new Date("2026-09-10T02:55:00Z"), to: new Date("2026-09-10T05:05:00Z") },
		]);
	});

	it("builds once where no window has any, and asks nothing where there is no index", async () => {
		const builds: BuildOptions[] = [];
		const counting = (given: BuildOptions) => {
			builds.push(given);
			return trendQuery(trendOf(), given);
		};
		const none = await choose(
			counting,
			AUGUST,
			true,
			{ late_index: async (w) => w.map(() => []) },
			{ project: "test" },
		);
		expect(builds).toHaveLength(1);
		expect(none.plan.sql).toBe(trendQuery(trendOf(), { project: "test", source: "raw" }).sql);
		builds.length = 0;
		await choose(counting, AUGUST, true, {}, { project: "test" });
		expect(builds).toHaveLength(1);
		expect(builds[0]?.late).toBeUndefined();
	});

	it("reads what arrived within the lag when the index cannot be asked, rather than failing", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const chosen = await choose(
			build(),
			AUGUST,
			true,
			{
				late_index: async () => {
					throw new Error("the object is unreachable");
				},
			},
			{ project: "test" },
		);
		expect(chosen.plan.sql).toBe(trendQuery(trendOf(), { project: "test", source: "raw" }).sql);
		expect(error).toHaveBeenCalled();
		error.mockRestore();
	});

	it("reads late arrivals from raw events beside the rollup, where reconciliation vouches for it", async () => {
		const chosen = await choose(
			build(),
			AUGUST,
			false,
			{
				rollup_covers: async () => ({ covered: true }),
				late_index: async (windows) => windows.map(() => [late]),
			},
			{ project: "test" },
		);
		expect(chosen.plan.source).toBe("rollup");
		expect(chosen.plan.sql).toContain("person_event_daily");
		expect(chosen.plan.sql).toContain("__ingest_ts >= TIMESTAMP '2026-09-10 02:55:00.000'");
	});

	it("builds a list, or SQL, with them too", async () => {
		const plan = await lateBuilt(
			(given) => trendQuery(trendOf(), { project: "test", ...given, source: "raw" }),
			{},
			async (windows) => windows.map(() => [late]),
		);
		expect(plan.sql).toContain("__ingest_ts < TIMESTAMP '2026-09-10 05:05:00.000'");
		const without = await lateBuilt(
			(given) => trendQuery(trendOf(), { project: "test", ...given, source: "raw" }),
			{},
			undefined,
		);
		expect(without.sql).not.toContain("2026-09-10");
	});
});
