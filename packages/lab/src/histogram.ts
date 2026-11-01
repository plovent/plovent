/**
 * Latency histograms with fixed bounds, so histograms from every region and
 * tick merge by adding counts, and a quantile is read to within a bucket.
 *
 * Two schemes, each named in its histograms (`scheme`), so a reader rebuilds
 * the same bounds (`uppersOf`):
 * - **`fine-ms`**, what the lab records: buckets 2% wide from 10 ms to 3 s,
 *   where answers land and arms differ by tens of milliseconds; 10% wide
 *   below 10 ms and above 3 s, up to about 5 minutes; a bucket for under
 *   1 ms; the last for everything past.
 * - **`log1.1-ms`**, the first runs': 10% wide throughout, from 1 ms.
 */

import type { Histogram, Quantiles } from "./summary.ts";

export type Scheme = Histogram["scheme"];

/** The scheme new histograms are made in. */
export const SCHEME: Scheme = "fine-ms";

function fineUppers(): number[] {
	const uppers = [1];
	let at = 1;
	while (at < 10) uppers.push((at = Math.min(10, at * 1.1)));
	while (at < 3_000) uppers.push((at = Math.min(3_000, at * 1.02)));
	while (at < 300_000) uppers.push((at *= 1.1));
	return uppers;
}

function coarseUppers(): number[] {
	return Array.from({ length: 132 }, (_, bucket) => (bucket <= 0 ? 1 : 1.1 ** bucket));
}

const UPPERS: Record<Scheme, number[]> = { "fine-ms": fineUppers(), "log1.1-ms": coarseUppers() };

/** Each bucket's upper bound in milliseconds; the last bucket holds everything past its own. */
export function uppersOf(scheme: Scheme): readonly number[] {
	return UPPERS[scheme];
}

/** Buckets in the scheme new histograms use. */
export const BUCKETS = UPPERS[SCHEME].length;

export function emptyHistogram(scheme: Scheme = SCHEME): Histogram {
	return {
		scheme,
		counts: Array.from({ length: UPPERS[scheme].length }, () => 0),
		n: 0,
		sum: 0,
		min: null,
		max: null,
	};
}

/** The bucket a value in milliseconds falls in: the first whose upper bound is past it. */
export function bucketOf(ms: number, scheme: Scheme = SCHEME): number {
	const uppers = UPPERS[scheme];
	if (!(ms >= 0) || ms < (uppers[0] as number)) return 0;
	let low = 0;
	let high = uppers.length - 1;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if ((uppers[mid] as number) > ms) high = mid;
		else low = mid + 1;
	}
	return low;
}

/** A bucket's upper bound, in milliseconds. */
export function upperOf(bucket: number, scheme: Scheme = SCHEME): number {
	const uppers = UPPERS[scheme];
	return uppers[Math.max(0, Math.min(bucket, uppers.length - 1))] as number;
}

export function record(histogram: Histogram, ms: number): void {
	const value = Math.max(0, ms);
	const bucket = bucketOf(value, histogram.scheme);
	histogram.counts[bucket] = (histogram.counts[bucket] ?? 0) + 1;
	histogram.n++;
	histogram.sum += value;
	histogram.min = histogram.min === null ? value : Math.min(histogram.min, value);
	histogram.max = histogram.max === null ? value : Math.max(histogram.max, value);
}

/** `into`, with `from` added. Both must be of one scheme. */
export function merge(into: Histogram, from: Histogram): Histogram {
	if (into.scheme !== from.scheme) {
		throw new Error(`histograms of two schemes: ${into.scheme} and ${from.scheme}`);
	}
	for (let i = 0; i < into.counts.length; i++) {
		into.counts[i] = (into.counts[i] ?? 0) + (from.counts[i] ?? 0);
	}
	into.n += from.n;
	into.sum += from.sum;
	if (from.min !== null) into.min = into.min === null ? from.min : Math.min(into.min, from.min);
	if (from.max !== null) into.max = into.max === null ? from.max : Math.max(into.max, from.max);
	return into;
}

/** The value under which a share `q` of values fell: its bucket's upper bound, never past the max. */
export function quantile(histogram: Histogram, q: number): number | null {
	if (histogram.n === 0) return null;
	const rank = Math.max(1, Math.ceil(q * histogram.n));
	let seen = 0;
	for (let i = 0; i < histogram.counts.length; i++) {
		seen += histogram.counts[i] ?? 0;
		if (seen >= rank) {
			return Math.min(upperOf(i, histogram.scheme), histogram.max ?? Number.POSITIVE_INFINITY);
		}
	}
	return histogram.max;
}

export function quantiles(histogram: Histogram): Quantiles {
	return {
		n: histogram.n,
		p50: quantile(histogram, 0.5),
		p95: quantile(histogram, 0.95),
		p99: quantile(histogram, 0.99),
		max: histogram.max,
		mean: histogram.n === 0 ? null : histogram.sum / histogram.n,
	};
}
