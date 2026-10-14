/**
 * The late index's walker, against an in-memory store and an engine that
 * answers from events in hand; and the lookup a question asks it through.
 */

import {
	type LateCell,
	LATE_MS,
	MAX_LIMIT,
	type QueryEngine,
	type QueryPlan,
	type QueryResult,
	type TimeWindow,
} from "@plovent/query";
import { describe, expect, it } from "vitest";
import { indexLate, MemoryLateStore, rememberedLate } from "./late.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.parse("2026-09-20T00:00:00Z");

interface Arrival {
	timestamp: number;
	ingested_at: number;
}

/** An engine answering the walker's two queries from events in hand, as the SQL would. */
function engineOf(events: Arrival[], cap = 10_000): QueryEngine & { asked: string[] } {
	const asked: string[] = [];
	const iso = (at: number) => new Date(at).toISOString();
	return {
		asked,
		run: async (plan: QueryPlan): Promise<QueryResult> => {
			if (plan.sql.includes("min(ingested_at) AS first")) {
				asked.push("start");
				const first = events.length ? Math.min(...events.map((e) => e.ingested_at)) : null;
				return { rows: [{ first: first === null ? null : iso(first) }] };
			}
			const [from, to] = [...plan.sql.matchAll(/ingested_at [<>]=? TIMESTAMP '([^']+)'/g)].map(
				(m) => Date.parse(`${(m[1] as string).replace(" ", "T")}Z`),
			);
			asked.push(`${iso(from as number)}..${iso(to as number)}`);
			const cells = new Map<string, LateCell>();
			for (const e of events) {
				if (e.ingested_at < (from as number) || e.ingested_at >= (to as number)) continue;
				if (e.ingested_at - e.timestamp <= LATE_MS) continue;
				const arrived = Math.floor(e.ingested_at / HOUR) * HOUR;
				const day = Math.floor(e.timestamp / DAY) * DAY;
				const cell = cells.get(`${arrived}/${day}`) ?? {
					arrived,
					day,
					first_ts: e.timestamp,
					events: 0,
				};
				cell.first_ts = Math.min(cell.first_ts, e.timestamp);
				cell.events++;
				cells.set(`${arrived}/${day}`, cell);
			}
			const rows = [...cells.values()].map((cell) => ({
				arrived: iso(cell.arrived),
				day: iso(cell.day),
				first_ts: iso(cell.first_ts),
				events: cell.events,
			}));
			return { rows: rows.slice(0, cap) };
		},
	};
}

describe("indexing late arrivals", () => {
	it("says so of an empty table, and starts nothing", async () => {
		const store = new MemoryLateStore();
		const report = await indexLate(engineOf([]), store, { now: () => T0 });
		expect(report).toMatchObject({ stopped: "empty", since: null, hours_indexed: 0 });
		expect(store.state).toBeNull();
	});

	it("walks from the first arrival to the last settled hour, keeping the hours late events arrived in", async () => {
		const events: Arrival[] = [
			{ timestamp: T0 + 10 * 60_000, ingested_at: T0 + 11 * 60_000 },
			// Two days late, and fifty-six minutes late: both kept.
			{ timestamp: T0 + HOUR, ingested_at: T0 + 2 * DAY + HOUR + 60_000 },
			{ timestamp: T0 + 2 * DAY + 3 * HOUR, ingested_at: T0 + 2 * DAY + 3 * HOUR + 56 * 60_000 },
			// Fifty-five minutes late is not late: a question's lag reads it.
			{ timestamp: T0 + 2 * DAY + 5 * HOUR, ingested_at: T0 + 2 * DAY + 5 * HOUR + LATE_MS },
		];
		const store = new MemoryLateStore();
		const now = T0 + 3 * DAY + 10 * 60_000;
		const report = await indexLate(engineOf(events), store, { now: () => now });
		// Settled a quarter of an hour after it ends: the hour before now is not
		// yet, and is read as far as it has arrived.
		expect(report).toMatchObject({
			since: T0,
			indexed_to: T0 + 3 * DAY - HOUR,
			read_to: now,
			hours_indexed: 71,
			cells: 2,
			recent_cells: 0,
			stopped: "caught_up",
		});
		expect(store.cells).toEqual([
			{ arrived: T0 + 2 * DAY + HOUR, day: T0, first_ts: T0 + HOUR, events: 1 },
			{
				arrived: T0 + 2 * DAY + 3 * HOUR,
				day: T0 + 2 * DAY,
				first_ts: T0 + 2 * DAY + 3 * HOUR,
				events: 1,
			},
		]);
		// And on from there, the next time.
		const later = await indexLate(engineOf(events), store, { now: () => now + 2 * HOUR });
		expect(later).toMatchObject({ indexed_to: T0 + 3 * DAY + HOUR, hours_indexed: 2 });
	});

	it("reads the hours not yet settled every run, as far as they have arrived, and settles each once", async () => {
		const window = { from: T0, to: T0 + DAY, after: T0 + DAY + HOUR };
		const events: Arrival[] = [
			{ timestamp: T0 + 10 * 60_000, ingested_at: T0 + 11 * 60_000 },
			// Five minutes into the third day's last hour, dated on the first.
			{ timestamp: T0 + HOUR, ingested_at: T0 + 3 * DAY + 5 * 60_000 },
		];
		const store = new MemoryLateStore();
		const first = T0 + 3 * DAY + 10 * 60_000;
		await indexLate(engineOf(events), store, { now: () => first });
		expect(store.state).toMatchObject({ indexed_to: T0 + 3 * DAY - HOUR, read_to: first });
		// Read only as far as the index has read it.
		expect(await store.lateRanges([window])).toEqual([[{ from: T0 + 3 * DAY, to: first }]]);
		// Another arrives in the same hour, and the next run reads them both.
		events.push({ timestamp: T0 + 2 * HOUR, ingested_at: T0 + 3 * DAY + 12 * 60_000 });
		const second = T0 + 3 * DAY + 15 * 60_000;
		const report = await indexLate(engineOf(events), store, { now: () => second });
		expect(report).toMatchObject({ indexed_to: T0 + 3 * DAY, read_to: second, recent_cells: 1 });
		expect(store.cells).toEqual([
			{ arrived: T0 + 3 * DAY, day: T0, first_ts: T0 + HOUR, events: 2 },
		]);
		expect(await store.lateRanges([window])).toEqual([[{ from: T0 + 3 * DAY, to: second }]]);
		// Settled, it is read whole.
		const third = T0 + 3 * DAY + HOUR + 20 * 60_000;
		await indexLate(engineOf(events), store, { now: () => third });
		expect(store.state).toMatchObject({ indexed_to: T0 + 3 * DAY + HOUR, read_to: third });
		expect(await store.lateRanges([window])).toEqual([
			[{ from: T0 + 3 * DAY, to: T0 + 3 * DAY + HOUR }],
		]);
	});

	it("spreads a long history across runs, a week to a query", async () => {
		const events = [{ timestamp: T0, ingested_at: T0 + 60_000 }];
		const store = new MemoryLateStore();
		const engine = engineOf(events);
		const report = await indexLate(engine, store, {
			now: () => T0 + 100 * DAY,
			max_hours: 30 * 24,
		});
		expect(report).toMatchObject({ indexed_to: T0 + 30 * DAY, stopped: "max_hours", queries: 6 });
		expect(engine.asked.slice(1, 3)).toEqual([
			`${new Date(T0).toISOString()}..${new Date(T0 + 7 * DAY).toISOString()}`,
			`${new Date(T0 + 7 * DAY).toISOString()}..${new Date(T0 + 14 * DAY).toISOString()}`,
		]);
	});

	it("asks for less where an answer comes back full, and takes an hour it cannot read for every day", async () => {
		// Late events of three days in each of the first two hours.
		const events: Arrival[] = [];
		for (const hour of [0, 1]) {
			for (const back of [3, 4, 5]) {
				events.push({
					timestamp: T0 + hour * HOUR - back * DAY,
					ingested_at: T0 + hour * HOUR + 60_000,
				});
			}
		}
		const store = new MemoryLateStore();
		// An answer holds two cells: an hour is three.
		const engine = engineOf(events, 2);
		const full: QueryEngine = {
			run: async (plan) => {
				const answer = await engine.run(plan);
				// Full, as the walker sees it, whenever the cap cut it.
				const cut = answer.rows.length >= 2 && !plan.sql.includes("min(ingested_at) AS first");
				return cut
					? {
							rows: Array.from(
								{ length: MAX_LIMIT },
								() => answer.rows[0] as Record<string, unknown>,
							),
						}
					: answer;
			},
		};
		const report = await indexLate(full, store, { now: () => T0 + 2 * HOUR + 20 * 60_000 });
		expect(report).toMatchObject({ indexed_to: T0 + 2 * HOUR, hours_indexed: 2 });
		expect(store.cells.map((cell) => [cell.arrived, cell.day])).toEqual([
			[T0, -1],
			[T0 + HOUR, -1],
		]);
	});
});

describe("asking the index, remembered", () => {
	const window: TimeWindow = { from: new Date(T0), to: new Date(T0 + DAY) };

	it("asks the store for the windows it does not remember, together, and answers ranges", async () => {
		const asked: number[] = [];
		const store = {
			lateRanges: async (asks: ReadonlyArray<{ from: number; to: number; after: number }>) => {
				asked.push(asks.length);
				return asks.map((ask) =>
					ask.after < T0 + 2 * DAY
						? [
								{ from: T0 + 3 * DAY, to: T0 + 3 * DAY + 2 * HOUR },
								{ from: T0 + 5 * DAY, to: T0 + 5 * DAY + HOUR },
							]
						: [],
				);
			},
		};
		let now = T0;
		const index = rememberedLate(store, { memory: new Map(), now: () => now });
		const asks = [
			{ window, after: T0 + DAY + HOUR },
			{ window, after: T0 + 3 * DAY },
		];
		const want = [
			[
				{ from: new Date(T0 + 3 * DAY), to: new Date(T0 + 3 * DAY + 2 * HOUR) },
				{ from: new Date(T0 + 5 * DAY), to: new Date(T0 + 5 * DAY + HOUR) },
			],
			[],
		];
		expect(await index(asks)).toEqual(want);
		expect(asked).toEqual([2]);
		// Remembered for a minute, empty answers too.
		now += 59_000;
		expect(await index(asks)).toEqual(want);
		expect(asked).toEqual([2]);
		now += 2_000;
		await index([asks[0] as (typeof asks)[number]]);
		expect(asked).toEqual([2, 1]);
	});
});
