/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/core/src/utils/bucketed-rate-limiter.ts
 * (`BucketedRateLimiter`), and `clampToRange` from
 * packages/core/src/utils/number-utils.ts.
 *
 * Changed for plovent: one copy for the extensions that limit by it, as
 * upstream's core is: exception autocapture limits each exception type, and
 * the replay's mutation throttler each node. Each extension's own defaults
 * stay with it, and posthog-js's `resolveExceptionRateLimiterConfig`, which
 * its configuration needs, is not ported.
 */

import type { Logger } from "./client.ts";

type Bucket = { tokens: number; lastAccess: number };
const ONE_DAY_IN_MS = 86400000;

// Upstream's `isNumber`: NaN is not a number here.
const isNumber = (x: unknown): x is number =>
	Object.prototype.toString.call(x) === "[object Number]" && !Number.isNaN(x);

/**
 * Clamps a value to a range.
 * @param value the value to clamp
 * @param min the minimum value
 * @param max the maximum value
 * @param logger where a value out of range is reported
 * @param fallbackValue if provided then returns this value if the value is not a valid number
 */
export function clampToRange(
	value: unknown,
	min: number,
	max: number,
	logger: Pick<Logger, "warn">,
	fallbackValue?: number,
): number {
	if (min > max) {
		logger.warn("min cannot be greater than max.");
		min = max;
	}

	if (!isNumber(value)) {
		logger.warn(
			" must be a number. using max or fallback. max: " + max + ", fallback: " + fallbackValue,
		);
		// Use ?? so a valid fallback of 0 is honored instead of being treated as
		// absent and replaced by max.
		return clampToRange(fallbackValue ?? max, min, max, logger);
	} else if (value > max) {
		logger.warn(" cannot be  greater than max: " + max + ". Using max value instead.");
		return max;
	} else if (value < min) {
		logger.warn(" cannot be less than min: " + min + ". Using min value instead.");
		return min;
	} else {
		return value;
	}
}

export class BucketedRateLimiter<T extends string | number> {
	private _bucketSize: number;
	private _refillRate: number;
	private _refillInterval: number;
	private _onBucketRateLimited: ((key: T) => void) | undefined;
	private _buckets: Record<string, Bucket> = {};

	constructor(options: {
		bucketSize: number;
		refillRate: number;
		refillInterval: number;
		_logger: Pick<Logger, "warn">;
		_onBucketRateLimited?: (key: T) => void;
	}) {
		this._onBucketRateLimited = options._onBucketRateLimited;
		this._bucketSize = clampToRange(options.bucketSize, 0, 100, options._logger);
		this._refillRate = clampToRange(options.refillRate, 0, this._bucketSize, options._logger);
		this._refillInterval = clampToRange(options.refillInterval, 0, ONE_DAY_IN_MS, options._logger);
	}

	private _applyRefill(bucket: Bucket, now: number): void {
		const elapsedMs = now - bucket.lastAccess;
		const refillIntervals = Math.floor(elapsedMs / this._refillInterval);

		if (refillIntervals > 0) {
			const tokensToAdd = refillIntervals * this._refillRate;
			bucket.tokens = Math.min(bucket.tokens + tokensToAdd, this._bucketSize);
			bucket.lastAccess = bucket.lastAccess + refillIntervals * this._refillInterval;
		}
	}

	public consumeRateLimit(key: T): boolean {
		const now = Date.now();
		const keyStr = String(key);

		let bucket = this._buckets[keyStr];

		if (!bucket) {
			bucket = { tokens: this._bucketSize, lastAccess: now };
			this._buckets[keyStr] = bucket;
		} else {
			this._applyRefill(bucket, now);
		}

		if (bucket.tokens === 0) {
			return true;
		}

		bucket.tokens--;

		if (bucket.tokens === 0) {
			this._onBucketRateLimited?.(key);
		}

		return bucket.tokens === 0;
	}

	public stop(): void {
		this._buckets = {};
	}
}
