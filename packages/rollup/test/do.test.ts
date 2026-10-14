/**
 * The watermark, on a real Durable Object.
 *
 * The lock is the reason this is an object rather than a KV key, so that is
 * what most of this checks: two ticks overlapping must not both roll the same
 * slice, a run that dies must not block the rollup for ever, and the watermark
 * must never go backwards on its own.
 */

import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { RollupDO } from "../src/do.ts";
import { ROLLUP_CURSOR_NAME } from "../src/do.ts";

const NOW = Date.parse("2026-09-20T12:00:00.000Z");
const HOUR = 3_600_000;

let n = 0;
/** A fresh object per test, so one test's watermark is not another's. */
function cursor(): DurableObjectStub<RollupDO> {
	const namespace = env.ROLLUP_CURSOR;
	return namespace.get(namespace.idFromName(`${ROLLUP_CURSOR_NAME}-${n++}`));
}

describe("RollupDO", () => {
	it("starts a fresh deployment where it is told to, not at the beginning of time", async () => {
		const stub = cursor();
		const claim = await stub.claim(NOW, NOW - HOUR);
		expect(claim.granted).toBe(true);
		// An hour ago, because a first cron tick rolling up all of history by
		// surprise is worse than a gap an operator asked to backfill.
		expect(claim.watermark).toBe(NOW - HOUR);
	});

	it("refuses a second claim while the first is still running", async () => {
		const stub = cursor();
		const first = await stub.claim(NOW, NOW - HOUR);
		const second = await stub.claim(NOW + 1_000, NOW - HOUR);

		expect(first.granted).toBe(true);
		expect(second.granted).toBe(false);
		expect(second.held_until).toBeGreaterThan(NOW);
		// Refused, but still told where things stand.
		expect(second.watermark).toBe(NOW - HOUR);
	});

	it("lets the next tick in once the lease has expired", async () => {
		const stub = cursor();
		await stub.claim(NOW, NOW - HOUR);
		// A run that died without releasing. The lease is what recovers it.
		const later = await stub.claim(NOW + 10 * 60_000, NOW - HOUR);
		expect(later.granted).toBe(true);
	});

	it("lets the next tick in immediately once a run releases", async () => {
		const stub = cursor();
		await stub.claim(NOW, NOW - HOUR);
		await stub.release();
		expect((await stub.claim(NOW + 1_000, NOW - HOUR)).granted).toBe(true);
	});

	it("resumes from the watermark rather than from the start, on the next claim", async () => {
		const stub = cursor();
		await stub.claim(NOW, NOW - HOUR);
		await stub.advance(NOW - 30 * 60_000);
		await stub.release();

		const next = await stub.claim(NOW + 1_000, NOW - HOUR);
		expect(next.watermark).toBe(NOW - 30 * 60_000);
	});

	it("never moves the watermark backwards", async () => {
		const stub = cursor();
		await stub.claim(NOW, NOW - HOUR);
		await stub.advance(NOW - 10 * 60_000);
		// A stale advance — from a run whose lease expired mid-flight — must not
		// rewind, or the slices it covers would be rolled up a second time.
		expect(await stub.advance(NOW - 40 * 60_000)).toBe(NOW - 10 * 60_000);
		expect((await stub.describe()).watermark).toBe(NOW - 10 * 60_000);
	});

	it("moves by hand only when asked, and gives the lock back with it", async () => {
		const stub = cursor();
		await stub.claim(NOW, NOW - HOUR);
		await stub.advance(NOW - 10 * 60_000);

		// A backfill: deliberate, and the only way the watermark goes back.
		await stub.reset(NOW - 4 * HOUR);
		expect((await stub.describe()).watermark).toBe(NOW - 4 * HOUR);
		expect((await stub.claim(NOW + 1_000, NOW)).granted).toBe(true);
	});

	it("keeps no storage until something claims it", async () => {
		const stub = cursor();
		await runInDurableObject(stub, async (_instance, state) => {
			const tables = state.storage.sql
				.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'cursor'")
				.toArray();
			expect(tables).toHaveLength(0);
		});
	});
});
