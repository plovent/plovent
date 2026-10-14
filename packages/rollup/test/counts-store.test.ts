/**
 * The count table's ledger, kept on a real Durable Object, against the
 * in-memory store `counts.test.ts` drives the logic with: the same sequence of
 * writes, checks and erasures must leave both saying the same thing.
 */

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { type CountsStore, MemoryCountsStore } from "../src/counts.ts";
import { ROLLUP_CURSOR_NAME, type RollupDO } from "../src/do.ts";
import { rollupCoverage } from "../src/reconcile.ts";

const HOUR = 3_600_000;
const T0 = Date.parse("2026-09-21T00:00:00.000Z");

let n = 0;
function object(): DurableObjectStub<RollupDO> {
	const namespace = env.ROLLUP_CURSOR;
	return namespace.get(namespace.idFromName(`${ROLLUP_CURSOR_NAME}-counts-${n++}`));
}

/** One sequence, and what each store answers along it. */
async function walk(store: CountsStore) {
	const seen: unknown[] = [];
	const cover = (from: number, to: number) => store.countsCover({ from, to });
	seen.push(await store.countsState(), await cover(T0, T0 + HOUR));
	await store.recordCountsWritten({ from: T0, to: T0 + 6 * HOUR }, T0, T0 + 7 * HOUR);
	seen.push(await store.countsDue(T0 + 7 * HOUR - 1, 10), await store.countsDue(T0 + 7 * HOUR, 10));
	seen.push(await cover(T0, T0 + 6 * HOUR));
	await store.recordCountsChecked([T0, T0 + HOUR, T0 + 2 * HOUR], [T0 + 3 * HOUR], T0 + 8 * HOUR);
	// Verified up to the mended hour: answered up to it.
	seen.push(await cover(T0, T0 + 6 * HOUR), await cover(T0 - 5 * HOUR, T0 + 2 * HOUR));
	seen.push(await store.countsDue(T0 + 9 * HOUR, 10));
	await store.recordCountsChecked([T0 + 3 * HOUR, T0 + 4 * HOUR, T0 + 5 * HOUR], [], T0 + 9 * HOUR);
	seen.push(await cover(T0, T0 + 6 * HOUR), await cover(T0, T0 + 8 * HOUR));
	// An erasure: checked again, at once.
	await store.markCountsDirty([T0 + HOUR, T0 + 99 * HOUR]);
	seen.push(await cover(T0, T0 + 6 * HOUR), await store.countsDue(0, 10));
	return seen;
}

describe("RollupDO as the count table's ledger", () => {
	it("says what the in-memory store says, step by step", async () => {
		const expected = await walk(new MemoryCountsStore());
		expect(await walk(object())).toEqual(expected);
		// And what that is, spelled out.
		expect(expected[3]).toEqual([
			T0,
			T0 + HOUR,
			T0 + 2 * HOUR,
			T0 + 3 * HOUR,
			T0 + 4 * HOUR,
			T0 + 5 * HOUR,
		]);
		expect(expected[5]).toMatchObject({ covered: false, up_to: T0 + 3 * HOUR });
		expect(expected[6]).toEqual({ covered: true });
		expect(expected[8]).toEqual({ covered: true });
		expect(expected[9]).toMatchObject({ covered: false, up_to: T0 + 6 * HOUR });
		expect(expected[10]).toMatchObject({ covered: false, up_to: T0 + HOUR });
		expect(expected[11]).toEqual([T0 + HOUR]);
	});

	it("answers the query route's coverage for the count table", async () => {
		const stub = object();
		await stub.recordCountsWritten({ from: T0, to: T0 + 4 * HOUR }, T0, T0 + 5 * HOUR);
		await stub.recordCountsChecked(
			[T0, T0 + HOUR, T0 + 2 * HOUR, T0 + 3 * HOUR],
			[],
			T0 + 6 * HOUR,
		);
		const window = { from: new Date(T0 + HOUR), to: new Date(T0 + 2 * HOUR) };
		// The lag widens the arrivals by an hour a side: all four hours.
		expect(await rollupCoverage(stub)(window, "counts")).toEqual({ covered: true });
		const later = { from: new Date(T0 + HOUR), to: new Date(T0 + 4 * HOUR) };
		expect(await rollupCoverage(stub)(later, "counts")).toMatchObject({
			covered: false,
			up_to: T0 + 4 * HOUR,
		});
	});
});
