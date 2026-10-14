/**
 * A project's rate-limit rules' buckets (API.md §5.23): one Durable Object a
 * project, `LogsLimiterDO`, where PostHog keeps them in Redis. Its token
 * bucket is PostHog's (`nodejs/src/common/redis/redis-token-bucket-v3.lua.ts`
 * and `services/keyed-rate-limiter.service.ts` at `019dfc5109`, MIT, (c)
 * PostHog Inc.; `LICENSES/posthog`):
 *
 * - A charge reads the tokens before it: what the bucket held, plus what it
 *   has refilled at its rate since, by whole seconds, uncapped, so a call
 *   after a quiet spell can spend more than the burst once.
 * - Where the charge fits, it is taken, the bucket keeping at most its burst.
 *   Where it does not, the whole tokens are spent and the fraction kept, so
 *   refill accrues across requests under a sustained overload.
 * - A bucket left alone two days is forgotten, and full again: Redis's key,
 *   kept twice its day, expires.
 *
 * The buckets are kept in memory and saved every few seconds, so a bucket
 * an object lost on restarting is at most that far behind.
 */

import { objectSql } from "@plovent/schema";
import { DurableObject } from "cloudflare:workers";
import { type Bucket, BUCKET_TTL_SECONDS, takeAll } from "./limiter-core.ts";
import type { RateLimiter, RateLimitRequest } from "./sampling.ts";

/** How often, at most, the buckets are saved, in ms. */
export const SAVE_EVERY_MS = 5_000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS buckets (
	id TEXT PRIMARY KEY,
	ts INTEGER NOT NULL,
	pool REAL NOT NULL
);
`;

/** A project's buckets, one for each of its rate-limit rules that has charged one. */
export class LogsLimiterDO<Env = unknown> extends DurableObject<Env> {
	private buckets: Map<string, Bucket> | null = null;
	private readonly dirty = new Set<string>();
	private savedAt = 0;
	private alarmSet = false;
	private held: SqlStorage | null = null;

	/** The object's SQL, held to Cloudflare's limits where its env sets `SQL_LIMITS_STRICT`. */
	private get sql(): SqlStorage {
		return (this.held ??= objectSql(this.ctx.storage.sql, this.env));
	}

	private load(): Map<string, Bucket> {
		if (this.buckets) return this.buckets;
		const sql = this.sql;
		sql.exec(SCHEMA);
		const now = Math.round(Date.now() / 1000);
		sql.exec("DELETE FROM buckets WHERE ts < ?", now - BUCKET_TTL_SECONDS);
		const buckets = new Map<string, Bucket>();
		for (const row of sql.exec<{ id: string; ts: number; pool: number }>(
			"SELECT id, ts, pool FROM buckets",
		)) {
			buckets.set(row.id, { ts: row.ts, pool: row.pool });
		}
		this.buckets = buckets;
		this.savedAt = Date.now();
		return buckets;
	}

	/** Each request's charge, in order: the tokens its bucket had before it. */
	async take(requests: RateLimitRequest[]): Promise<number[]> {
		const buckets = this.load();
		const now = Math.round(Date.now() / 1000);
		for (const [id, bucket] of buckets) {
			if (bucket.ts < now - BUCKET_TTL_SECONDS) buckets.delete(id);
		}
		const before = takeAll(buckets, requests, now);
		for (const request of requests) this.dirty.add(request.id);
		if (Date.now() - this.savedAt >= SAVE_EVERY_MS) this.save();
		// Saved a little later otherwise, should no request come to save it.
		else if (!this.alarmSet) {
			this.alarmSet = true;
			await this.ctx.storage.setAlarm(this.savedAt + SAVE_EVERY_MS);
		}
		return before;
	}

	override async alarm(): Promise<void> {
		this.alarmSet = false;
		if (this.buckets && this.dirty.size > 0) this.save();
	}

	private save(): void {
		const sql = this.sql;
		const buckets = this.buckets;
		if (!buckets) return;
		for (const id of this.dirty) {
			const bucket = buckets.get(id);
			if (!bucket) {
				sql.exec("DELETE FROM buckets WHERE id = ?", id);
				continue;
			}
			sql.exec(
				`INSERT INTO buckets (id, ts, pool) VALUES (?, ?, ?)
				 ON CONFLICT (id) DO UPDATE SET ts = excluded.ts, pool = excluded.pool`,
				id,
				bucket.ts,
				bucket.pool,
			);
		}
		this.dirty.clear();
		this.savedAt = Date.now();
	}
}

/** A project's limiter object, as a `RateLimiter`. */
export function objectLogsLimiter(
	namespace: DurableObjectNamespace<LogsLimiterDO>,
	project: string,
): RateLimiter {
	return {
		take: (requests) =>
			namespace.getByName(`logs-limiter:${project}`).take(requests.map((r) => ({ ...r }))),
	};
}
