/**
 * What reconciliation found, kept on a real Durable Object.
 *
 * `reconcile.test.ts` holds the logic against an in-memory store with the same
 * semantics; this checks the object keeps them — that a range checked again
 * replaces what it found before, that a rewind forgets exactly what it should,
 * and that the route is refused for the right reason. Where the object and the
 * memory store differed, the tests would pass and a deployment would not.
 */

import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { RollupDO } from "../src/do.ts";
import { ROLLUP_CURSOR_NAME } from "../src/do.ts";
import { type Mismatch, rollupCoverage, UNREADABLE } from "../src/reconcile.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.parse("2026-09-21T00:00:00.000Z");

let n = 0;
function store(): DurableObjectStub<RollupDO> {
	const namespace = env.ROLLUP_CURSOR;
	return namespace.get(namespace.idFromName(`${ROLLUP_CURSOR_NAME}-reconcile-${n++}`));
}

const mismatch = (arrived: number, day: number, raw: number, rollup: number): Mismatch => ({
	arrived,
	day,
	raw_events: raw,
	rollup_events: rollup,
	names: [
		{
			event: "$pageview",
			raw_events: raw,
			rollup_events: rollup,
			raw_persons: 1,
			rollup_persons: 1,
		},
	],
});
const window = (from: number, to: number) => ({ from: new Date(from), to: new Date(to) });

describe("RollupDO as reconciliation's store", () => {
	it("has nothing to say before the first run", async () => {
		const stub = store();
		expect(await stub.reconciliation()).toBeNull();
		expect((await rollupCoverage(stub)(window(T0, T0 + DAY))).reason).toBe(
			"the rollup has not been checked against the events table yet",
		);
	});

	it("keeps where it started and moves the horizon with each range", async () => {
		const stub = store();
		await stub.recordReconciliation({ from: T0, to: T0 + DAY }, [], T0 + DAY);
		const state = await stub.recordReconciliation(
			{ from: T0 + DAY, to: T0 + 3 * DAY },
			[],
			T0 + 3 * DAY,
		);
		expect(state).toEqual({ since: T0, horizon: T0 + 3 * DAY, checked_at: T0 + 3 * DAY });
		expect(await stub.reconciliation()).toEqual(state);
	});

	it("lets the rollup answer a window it checked and agreed on, and no other", async () => {
		const stub = store();
		// Checked from the day before, so every window below is inside it; one
		// disagreement, in events of day two arriving at 06:00 on day two.
		await stub.recordReconciliation(
			{ from: T0 - DAY, to: T0 + 4 * DAY },
			[mismatch(T0 + 30 * HOUR, T0 + DAY, 10, 7)],
			T0,
		);
		const covers = rollupCoverage(stub);

		const dayTwo = await covers(window(T0 + DAY, T0 + 2 * DAY));
		expect(dayTwo.covered).toBe(false);
		expect(dayTwo.reason).toContain("one hour of arrivals");
		expect(dayTwo.reason).toContain("7 events for 2026-09-22 against the events table's 10");
		// Days one and three read other hours of arrivals, all of which agreed.
		expect(await covers(window(T0, T0 + DAY))).toEqual({ covered: true });
		expect(await covers(window(T0 + 2 * DAY, T0 + 3 * DAY))).toEqual({ covered: true });
	});

	it("replaces what it found when a range is checked again", async () => {
		const stub = store();
		const range = { from: T0, to: T0 + 3 * DAY };
		await stub.recordReconciliation(range, [mismatch(T0 + 30 * HOUR, T0 + DAY, 10, 7)], T0);
		await stub.recordReconciliation(range, [], T0 + HOUR);
		expect(await rollupCoverage(stub)(window(T0 + DAY, T0 + 2 * DAY))).toEqual({ covered: true });
	});

	it("counts hours, not cells, when it says how many disagree", async () => {
		const stub = store();
		await stub.recordReconciliation(
			{ from: T0, to: T0 + 3 * DAY },
			[mismatch(T0 + 30 * HOUR, T0 + DAY, 10, 7), mismatch(T0 + 30 * HOUR, T0 + DAY - DAY, 3, 1)],
			T0,
		);
		const coverage = await stub.covers(
			{ from: T0, to: T0 + 3 * DAY },
			{ from: T0, to: T0 + 3 * DAY },
		);
		expect(coverage.reason).toContain("one hour of arrivals");
	});

	it("blocks every day for an hour it could not read whole", async () => {
		const stub = store();
		await stub.recordReconciliation(
			{ from: T0, to: T0 + 3 * DAY },
			[{ arrived: T0 + 30 * HOUR, day: UNREADABLE, raw_events: -1, rollup_events: -1, names: [] }],
			T0,
		);
		const coverage = await stub.covers(
			{ from: T0 + 29 * HOUR, to: T0 + 31 * HOUR },
			{ from: 0, to: 1 },
		);
		expect(coverage.reason).toContain("too many to compare");
	});

	it("forgets from the hour it is rewound to, and keeps what came before", async () => {
		const stub = store();
		await stub.recordReconciliation(
			{ from: T0, to: T0 + 3 * DAY },
			[mismatch(T0 + 5 * HOUR, T0, 1, 0), mismatch(T0 + 50 * HOUR, T0 + 2 * DAY, 1, 0)],
			T0,
		);
		await stub.rewindReconciliation(T0 + DAY);

		expect((await stub.reconciliation())?.horizon).toBe(T0 + DAY);
		const { recent, mismatched_hours } = await stub.describeReconciliation();
		expect(mismatched_hours).toBe(1);
		expect(recent.map((m) => m.arrived)).toEqual([T0 + 5 * HOUR]);
	});

	it("starts again from nothing when rewound to where it began", async () => {
		const stub = store();
		await stub.recordReconciliation({ from: T0, to: T0 + DAY }, [mismatch(T0, T0, 1, 0)], T0);
		await stub.rewindReconciliation(T0);
		expect(await stub.reconciliation()).toBeNull();
		expect((await stub.describeReconciliation()).mismatched_hours).toBe(0);
	});
});
