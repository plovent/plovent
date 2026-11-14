/**
 * Who the project's global holdout draws (API.md §5.55), apart from the rest
 * of `globalholdout.ts` so evaluation reads it without the experiments.
 */

import { md5Hex } from "./md5.ts";

/** The buckets a distinct id falls in: 0.01% each. */
export const HOLDOUT_BUCKETS = 10_000;

/** Percent as buckets: 5% is 500. */
export const sizeBuckets = (size: number) => Math.round(size * (HOLDOUT_BUCKETS / 100));

/** A distinct id's bucket in a salt: its MD5's first eight hex digits, as an integer, modulo 10,000. */
export function holdoutBucket(salt: string, distinctId: string): number {
	return Number.parseInt(md5Hex(`${salt}.${distinctId}`).slice(0, 8), 16) % HOLDOUT_BUCKETS;
}

/**
 * The cohort a distinct id is drawn into: held out (the buckets below the
 * size), measured (the as many after), or neither.
 */
export function holdoutCohort(
	round: { salt: string; size: number },
	distinctId: string,
): "holdout" | "measurement" | null {
	if (distinctId === "") return null;
	const bucket = holdoutBucket(round.salt, distinctId);
	const size = sizeBuckets(round.size);
	if (bucket < size) return "holdout";
	if (bucket < 2 * size) return "measurement";
	return null;
}
