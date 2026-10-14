/**
 * PostHog's token bucket (`nodejs/src/common/redis/redis-token-bucket-v3.lua.ts`
 * at `019dfc5109`, MIT, (c) PostHog Inc.; `LICENSES/posthog`), as the
 * limiter's object keeps its buckets (`limiter.ts`), and in memory for tests.
 */

import type { RateLimiter, RateLimitRequest } from "./sampling.ts";

export interface Bucket {
	/** When it was last charged, epoch seconds. */
	ts: number;
	/** The tokens it holds. */
	pool: number;
}

/** A bucket not charged for this long, in seconds, is forgotten: PostHog's day, kept twice. */
export const BUCKET_TTL_SECONDS = 2 * 24 * 60 * 60;

/**
 * One charge on a bucket, at `now` in whole seconds: the tokens before it.
 * PostHog's `LUA_TOKEN_BUCKET_V3`.
 */
export function takeTokens(
	buckets: Map<string, Bucket>,
	request: RateLimitRequest,
	now: number,
): number {
	const { id, cost, bucketSize: poolMax, refillRate: fillRate } = request;
	const existing = buckets.get(id);
	let tokensBefore: number;
	if (!existing) {
		tokensBefore = poolMax;
	} else {
		const timeDiffSeconds = Math.max(0, now - existing.ts);
		tokensBefore = existing.pool + timeDiffSeconds * fillRate;
	}
	let poolToStore: number;
	if (tokensBefore - cost >= 0) {
		poolToStore = Math.min(tokensBefore - cost, poolMax);
	} else {
		const available = Math.max(0, tokensBefore);
		poolToStore = Math.min(tokensBefore - Math.floor(available), poolMax);
	}
	const ts = existing && now < existing.ts ? existing.ts : now;
	buckets.set(id, { ts, pool: poolToStore });
	return tokensBefore;
}

/** Each charge in turn, at `now` in whole seconds: the tokens before each. */
export function takeAll(
	buckets: Map<string, Bucket>,
	requests: readonly RateLimitRequest[],
	now: number,
): number[] {
	return requests.map((request) => takeTokens(buckets, request, now));
}

/** A rate limiter in memory, for tests and a single isolate. */
export class MemoryLogsLimiter implements RateLimiter {
	readonly buckets = new Map<string, Bucket>();
	private readonly now: () => number;

	constructor(now: () => number = () => Date.now()) {
		this.now = now;
	}

	async take(requests: readonly RateLimitRequest[]): Promise<number[]> {
		return takeAll(this.buckets, requests, Math.round(this.now() / 1000));
	}
}
