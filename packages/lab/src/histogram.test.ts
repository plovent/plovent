import { describe, expect, it } from "vitest";
import {
	bucketOf,
	emptyHistogram,
	merge,
	quantile,
	quantiles,
	record,
	upperOf,
	uppersOf,
} from "./histogram.ts";

describe("latency histograms", () => {
	it("puts a value in the bucket whose bounds hold it", () => {
		for (const ms of [0.2, 1, 1.5, 37, 999, 12_345, 250_000]) {
			const bucket = bucketOf(ms);
			expect(ms).toBeLessThan(upperOf(bucket) + 1e-9);
			if (bucket > 1) expect(ms).toBeGreaterThanOrEqual(upperOf(bucket - 1) - 1e-9);
		}
	});

	it("reads a quantile to within a bucket, about 10%", () => {
		const histogram = emptyHistogram();
		for (let ms = 1; ms <= 1000; ms++) record(histogram, ms);
		expect(quantile(histogram, 0.5)).toBeGreaterThanOrEqual(500);
		expect(quantile(histogram, 0.5)).toBeLessThanOrEqual(550);
		expect(quantile(histogram, 0.99)).toBeLessThanOrEqual(1000);
		expect(quantiles(histogram)).toMatchObject({ n: 1000, max: 1000, mean: 500.5 });
	});

	it("merges by adding counts, as regions' records are", () => {
		const a = emptyHistogram();
		const b = emptyHistogram();
		record(a, 10);
		record(b, 1000);
		const both = merge(merge(emptyHistogram(), a), b);
		expect(both).toMatchObject({ n: 2, min: 10, max: 1000, sum: 1010 });
		expect(quantile(both, 1)).toBe(1000);
	});

	it("reads between 10 ms and 3 s to within 2%", () => {
		for (const ms of [12, 53, 653, 718, 1_234, 2_999]) {
			const histogram = emptyHistogram();
			for (let i = 0; i < 100; i++) record(histogram, ms);
			record(histogram, 100_000);
			const p50 = quantile(histogram, 0.5) as number;
			expect(p50).toBeGreaterThanOrEqual(ms);
			expect(p50 / ms).toBeLessThanOrEqual(1.021);
		}
		// 653 and 718 no longer share a bucket edge.
		expect(bucketOf(653)).not.toBe(bucketOf(700));
	});

	it("still reads the first runs' histograms, of the coarser scheme", () => {
		const coarse = emptyHistogram("log1.1-ms");
		record(coarse, 500);
		expect(coarse.counts).toHaveLength(132);
		expect(quantile(coarse, 0.5)).toBe(500);
		expect(uppersOf("log1.1-ms")[66]).toBeCloseTo(1.1 ** 66);
		expect(() => merge(emptyHistogram(), coarse)).toThrow("two schemes");
	});

	it("says nothing of an empty histogram", () => {
		expect(quantiles(emptyHistogram())).toMatchObject({ n: 0, p50: null, mean: null });
	});
});
