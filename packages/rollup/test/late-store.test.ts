/**
 * The late index, kept on a real Durable Object.
 *
 * `late.test.ts` holds the walker against an in-memory store; this checks the
 * object's SQL answers what `holds` in `@plovent/query` decides — the
 * memory store's answer — for windows across many cells, and that a range
 * indexed again replaces its cells.
 */

import { env } from "cloudflare:test";
import { ANY_DAY, type LateCell, type LateHoursAsk } from "@plovent/query";
import { describe, expect, it } from "vitest";
import type { RollupDO } from "../src/do.ts";
import { ROLLUP_CURSOR_NAME } from "../src/do.ts";
import { MemoryLateStore } from "../src/late.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.parse("2026-09-01T00:00:00.000Z");

let n = 0;
function store(): DurableObjectStub<RollupDO> {
	const namespace = env.ROLLUP_CURSOR;
	return namespace.get(namespace.idFromName(`${ROLLUP_CURSOR_NAME}-late-${n++}`));
}

/** A small generator, so a failure repeats. */
function random(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
		return state / 2_147_483_648;
	};
}

describe("RollupDO as the late index's store", () => {
	it("has nothing before the first run, and answers no ranges", async () => {
		const stub = store();
		expect(await stub.lateState()).toBeNull();
		expect(await stub.lateRanges([{ from: T0, to: T0 + DAY, after: T0 + DAY + HOUR }])).toEqual([
			[],
		]);
	});

	it("answers each window as the rules do, over the same cells, settled and not", async () => {
		const rand = random(11);
		const cells: LateCell[] = [];
		const seen = new Set<string>();
		for (let i = 0; i < 400; i++) {
			const arrived = T0 + Math.floor(rand() * 30 * 24) * HOUR;
			// An hour that could not be read stands for every day: a few, early on.
			const day =
				arrived < T0 + 2 * DAY && rand() < 0.05
					? ANY_DAY
					: Math.floor((arrived - rand() * 20 * DAY) / DAY) * DAY;
			const key = `${arrived}/${day}`;
			if (seen.has(key)) continue;
			seen.add(key);
			const first_ts = day === ANY_DAY ? 0 : day + Math.floor(rand() * DAY);
			cells.push({ arrived, day, first_ts, events: 1 + Math.floor(rand() * 5) });
		}
		expect(cells.some((cell) => cell.day === ANY_DAY)).toBe(true);
		const stub = store();
		const memory = new MemoryLateStore();
		for (const [from, to] of [
			[T0, T0 + 10 * DAY],
			[T0 + 10 * DAY, T0 + 30 * DAY],
		] as const) {
			const range = cells.filter((cell) => cell.arrived >= from && cell.arrived < to);
			await stub.recordLate({ from, to }, range, to);
			await memory.recordLate({ from, to }, range, to);
		}
		const asks: LateHoursAsk[] = [];
		for (let i = 0; i < 60; i++) {
			const from =
				T0 - 20 * DAY + Math.floor(rand() * 45 * 24) * HOUR + Math.floor(rand() * 60) * 60_000;
			const to = from + Math.floor(1 + rand() * 7 * 24) * HOUR - Math.floor(rand() * 60) * 60_000;
			asks.push({ from, to, after: to + HOUR });
		}
		const want = await memory.lateRanges(asks);
		expect(want.some((ranges) => ranges.length > 0)).toBe(true);
		expect(want.some((ranges) => ranges.length === 0)).toBe(true);
		expect(await stub.lateRanges(asks)).toEqual(want);
		// The next hours, not yet settled, read twenty minutes into the second:
		// cut there, as the rules cut them.
		const recent = [
			{ arrived: T0 + 30 * DAY, day: T0 + 25 * DAY, first_ts: T0 + 25 * DAY + HOUR, events: 1 },
			{ arrived: T0 + 30 * DAY + HOUR, day: T0 + 26 * DAY, first_ts: T0 + 26 * DAY, events: 2 },
		];
		const read = T0 + 30 * DAY + HOUR + 20 * 60_000;
		const range = { from: T0 + 30 * DAY, to: T0 + 30 * DAY + 2 * HOUR };
		await stub.recordRecentLate(range, recent, read, read);
		await memory.recordRecentLate(range, recent, read, read);
		const cut = await memory.lateRanges(asks);
		expect(cut.some((ranges) => ranges.some((r) => r.to === read))).toBe(true);
		expect(await stub.lateRanges(asks)).toEqual(cut);
		expect(await stub.lateState()).toEqual({
			since: T0,
			indexed_to: T0 + 30 * DAY,
			read_to: read,
			checked_at: read,
		});
		expect(await stub.lateState()).toEqual(await memory.lateState());
	});

	it("replaces a range's cells when it is indexed again, and keeps where it started", async () => {
		const stub = store();
		const ask = { from: T0, to: T0 + DAY, after: T0 + DAY + HOUR };
		await stub.recordLate(
			{ from: T0, to: T0 + 3 * DAY },
			[{ arrived: T0 + 2 * DAY, day: T0, first_ts: T0 + HOUR, events: 2 }],
			T0 + 3 * DAY,
		);
		expect(await stub.lateRanges([ask])).toEqual([
			[{ from: T0 + 2 * DAY, to: T0 + 2 * DAY + HOUR }],
		]);
		await stub.recordLate({ from: T0 + DAY, to: T0 + 3 * DAY }, [], T0 + 4 * DAY);
		expect(await stub.lateRanges([ask])).toEqual([[]]);
		expect(await stub.lateState()).toEqual({
			since: T0,
			indexed_to: T0 + 3 * DAY,
			read_to: T0 + 3 * DAY,
			checked_at: T0 + 4 * DAY,
		});
		// A recent read replaces the hours it read, and only them; and is read
		// no further than it was.
		await stub.recordRecentLate(
			{ from: T0 + 3 * DAY, to: T0 + 3 * DAY + HOUR },
			[{ arrived: T0 + 3 * DAY, day: T0, first_ts: T0 + 2 * HOUR, events: 1 }],
			T0 + 3 * DAY + 600_000,
			T0 + 3 * DAY + 600_000,
		);
		expect(await stub.lateRanges([ask])).toEqual([
			[{ from: T0 + 3 * DAY, to: T0 + 3 * DAY + 600_000 }],
		]);
		await stub.recordRecentLate(
			{ from: T0 + 3 * DAY, to: T0 + 3 * DAY + HOUR },
			[],
			T0 + 3 * DAY + 900_000,
			T0 + 3 * DAY + 900_000,
		);
		expect(await stub.lateRanges([ask])).toEqual([[]]);
		const described = await stub.describeLate();
		expect(described.cells).toBe(0);
		expect(described.state?.read_to).toBe(T0 + 3 * DAY + 900_000);
		// Settled past where a recent read last reached, with none since — its
		// query failed, say — an hour is read whole, not cut at the old mark.
		await stub.recordLate(
			{ from: T0 + 3 * DAY, to: T0 + 3 * DAY + 2 * HOUR },
			[{ arrived: T0 + 3 * DAY + HOUR, day: T0, first_ts: T0 + 2 * HOUR, events: 1 }],
			T0 + 3 * DAY + 2 * HOUR,
		);
		expect((await stub.lateState())?.read_to).toBe(T0 + 3 * DAY + 2 * HOUR);
		expect(await stub.lateRanges([ask])).toEqual([
			[{ from: T0 + 3 * DAY + HOUR, to: T0 + 3 * DAY + 2 * HOUR }],
		]);
	});
});
