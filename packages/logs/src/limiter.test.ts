/**
 * The limiter's token bucket, held to what PostHog's V3 script does
 * (`nodejs/src/common/redis/redis-token-bucket-v3.lua.ts` at `019dfc5109`,
 * which PostHog's tests reach only through Redis): a new bucket is full;
 * refill by whole seconds, uncapped before the charge and capped after;
 * an overdraft spends the whole tokens and keeps the fraction; a clock
 * going back moves nothing. And the object: its buckets kept across a
 * restart once saved, and forgotten after two quiet days.
 */

import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { objectDatabase } from "../../destinations/src/sql.fixture.ts";
import { BUCKET_TTL_SECONDS, type Bucket, takeTokens } from "./limiter-core.ts";
import { LogsLimiterDO, SAVE_EVERY_MS } from "./limiter.ts";
import type { RateLimitRequest } from "./sampling.ts";

const charge = (id: string, cost: number, bucketSize = 10, refillRate = 2): RateLimitRequest => ({
	id,
	cost,
	bucketSize,
	refillRate,
});

describe("a bucket", () => {
	it("is full when new, and keeps what a charge leaves", () => {
		const buckets = new Map<string, Bucket>();
		expect(takeTokens(buckets, charge("a", 4), 100)).toBe(10);
		expect(buckets.get("a")).toEqual({ ts: 100, pool: 6 });
		expect(takeTokens(buckets, charge("a", 6), 100)).toBe(6);
		expect(buckets.get("a")).toEqual({ ts: 100, pool: 0 });
	});

	it("refills by whole seconds, past its size before a charge and to it after", () => {
		const buckets = new Map<string, Bucket>([["a", { ts: 100, pool: 0 }]]);
		expect(takeTokens(buckets, charge("a", 1), 103)).toBe(6);
		expect(buckets.get("a")).toEqual({ ts: 103, pool: 5 });
		// A quiet minute: 120 more tokens before the charge, the bucket's ten after it.
		expect(takeTokens(buckets, charge("a", 1), 163)).toBe(125);
		expect(buckets.get("a")).toEqual({ ts: 163, pool: 10 });
	});

	it("spends its whole tokens on an overdraft, and keeps the fraction to accrue", () => {
		const buckets = new Map<string, Bucket>([["a", { ts: 100, pool: 2.5 }]]);
		expect(takeTokens(buckets, charge("a", 5), 100)).toBe(2.5);
		expect(buckets.get("a")).toEqual({ ts: 100, pool: 0.5 });
		expect(takeTokens(buckets, charge("a", 5, 10, 0.25), 102)).toBe(1);
		expect(buckets.get("a")).toEqual({ ts: 102, pool: 0 });
	});

	it("does not move back when the clock does", () => {
		const buckets = new Map<string, Bucket>([["a", { ts: 100, pool: 5 }]]);
		expect(takeTokens(buckets, charge("a", 1), 90)).toBe(5);
		expect(buckets.get("a")).toEqual({ ts: 100, pool: 4 });
	});
});

/** A Durable Object's SQL on `node:sqlite`: a read's rows, iterable; a write's count. */
function nodeSql(db: DatabaseSync) {
	return {
		exec<T>(query: string, ...bindings: unknown[]) {
			const values = bindings as SQLInputValue[];
			if (/^\s*SELECT\b/i.test(query)) {
				const rows = db.prepare(query).all(...values) as T[];
				return Object.assign(rows[Symbol.iterator](), { toArray: () => rows });
			}
			if (bindings.length === 0) {
				db.exec(query);
				return { toArray: () => [] as T[], rowsWritten: 0 };
			}
			const { changes } = db.prepare(query).run(...values);
			return { toArray: () => [] as T[], rowsWritten: Number(changes) };
		},
	};
}

function limiterObject(db: DatabaseSync) {
	const alarms: number[] = [];
	const ctx = {
		storage: {
			sql: nodeSql(db),
			setAlarm: async (at: number) => void alarms.push(at),
		},
	};
	return { object: new LogsLimiterDO(ctx as never, {}), alarms };
}

describe("the limiter object", () => {
	it("keeps its buckets across a restart once saved, and saves a burst later by its alarm", async () => {
		vi.useFakeTimers({ now: Date.parse("2026-10-04T12:00:00Z") });
		try {
			const db = objectDatabase();
			const first = limiterObject(db);
			expect(await first.object.take([charge("rule", 4)])).toEqual([10]);
			// Not yet saved: an alarm will.
			expect(first.alarms).toHaveLength(1);
			await first.object.alarm();
			const restarted = limiterObject(db);
			expect(await restarted.object.take([charge("rule", 4)])).toEqual([6]);
			vi.advanceTimersByTime(SAVE_EVERY_MS);
			// Five seconds at two a second, before the charge; capped at ten after it, and saved.
			expect(await restarted.object.take([charge("rule", 1)])).toEqual([12]);
			const again = limiterObject(db);
			expect(await again.object.take([charge("rule", 0)])).toEqual([10]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("forgets a bucket two quiet days old, which is full again", async () => {
		vi.useFakeTimers({ now: Date.parse("2026-10-04T12:00:00Z") });
		try {
			const db = objectDatabase();
			const first = limiterObject(db);
			await first.object.take([charge("rule", 10, 10, 0)]);
			await first.object.alarm();
			vi.advanceTimersByTime(BUCKET_TTL_SECONDS * 1000 - 1000);
			expect(await limiterObject(db).object.take([charge("rule", 0, 10, 0)])).toEqual([0]);
			vi.advanceTimersByTime(BUCKET_TTL_SECONDS * 1000 + 1000);
			expect(await limiterObject(db).object.take([charge("rule", 0, 10, 0)])).toEqual([10]);
		} finally {
			vi.useRealTimers();
		}
	});
});
