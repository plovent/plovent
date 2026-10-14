/**
 * The first-seen table's ledger, kept on a real Durable Object, against the
 * in-memory store `firsts.test.ts` drives the logic with: the same sequence
 * of writes and checks must leave both saying the same thing.
 */

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { type FirstsStore, MemoryFirstsStore } from "../src/firsts.ts";
import { ROLLUP_CURSOR_NAME, type RollupDO } from "../src/do.ts";
import { rollupCoverage } from "../src/reconcile.ts";

const HOUR = 3_600_000;
const T0 = Date.parse("2026-09-21T00:00:00.000Z");

let n = 0;
function object(): DurableObjectStub<RollupDO> {
	const namespace = env.ROLLUP_CURSOR;
	return namespace.get(namespace.idFromName(`${ROLLUP_CURSOR_NAME}-firsts-${n++}`));
}

/** One sequence, and what each store answers along it. */
async function walk(store: FirstsStore) {
	const seen: unknown[] = [];
	seen.push(await store.firstsState(), await store.firstsCover());
	await store.recordFirstsWritten({ from: T0, to: T0 + 6 * HOUR }, T0, T0 + 7 * HOUR);
	seen.push(await store.firstsDue(T0 + 7 * HOUR - 1, 10), await store.firstsDue(T0 + 7 * HOUR, 10));
	seen.push(await store.firstsCover());
	await store.recordFirstsChecked([T0, T0 + HOUR, T0 + 2 * HOUR], [T0 + 3 * HOUR], T0 + 8 * HOUR);
	// Whole up to the mended hour: answered up to it.
	seen.push(await store.firstsCover(), await store.firstsDue(T0 + 9 * HOUR, 10));
	await store.recordFirstsChecked([T0 + 3 * HOUR, T0 + 4 * HOUR, T0 + 5 * HOUR], [], T0 + 9 * HOUR);
	seen.push(await store.firstsCover(), await store.firstsState());
	return seen;
}

describe("RollupDO as the first-seen table's ledger", () => {
	it("says what the in-memory store says, step by step", async () => {
		const expected = await walk(new MemoryFirstsStore());
		expect(await walk(object())).toEqual(expected);
		// And what that is, spelled out.
		expect(expected[0]).toBeNull();
		expect(expected[1]).toMatchObject({ covered: false });
		expect(expected[2]).toEqual([]);
		expect(expected[3]).toEqual([0, 1, 2, 3, 4, 5].map((i) => T0 + i * HOUR));
		expect(expected[4]).toMatchObject({ covered: false });
		expect(expected[4]).not.toHaveProperty("up_to");
		expect(expected[5]).toEqual({ covered: false, up_to: T0 + 3 * HOUR });
		// The mended hour, again, and the two not yet checked.
		expect(expected[6]).toEqual([3, 4, 5].map((i) => T0 + i * HOUR));
		// Every hour written is whole: answered up to what was written.
		expect(expected[7]).toEqual({ covered: false, up_to: T0 + 6 * HOUR });
		expect(expected[8]).toEqual({
			since: T0,
			written_to: T0 + 6 * HOUR,
			checked_at: T0 + 9 * HOUR,
		});
	});

	it("answers the query route's coverage for the first-seen table, whatever the window", async () => {
		const stub = object();
		await stub.recordFirstsWritten({ from: T0, to: T0 + 4 * HOUR }, T0, T0 + 5 * HOUR);
		await stub.recordFirstsChecked([T0, T0 + HOUR], [], T0 + 6 * HOUR);
		for (const window of [
			{ from: new Date(T0 - 30 * 24 * HOUR), to: new Date(T0) },
			{ from: new Date(T0 + HOUR), to: new Date(T0 + 40 * HOUR) },
		]) {
			expect(await rollupCoverage(stub)(window, "firsts")).toEqual({
				covered: false,
				up_to: T0 + 2 * HOUR,
			});
		}
	});
});
