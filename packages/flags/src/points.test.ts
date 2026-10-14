/**
 * A day's point of an experiment broken down: at most 25 combinations of
 * breakdown values, PostHog's top-N rule (`breakdown_limit or
 * BREAKDOWN_VALUES_LIMIT`, `experiment_breakdown_attribution_query_*.py` at
 * `019dfc5109`, built there for funnels and not yet wired in): those with
 * the most units, every variant's together, ties by their values; the rest
 * summed as one, each value `$$_posthog_breakdown_other_$$`, as its query
 * relabels them. Without the cap, a breakdown of many values would pass
 * what the point's row holds.
 */

import { BREAKDOWN_OTHER_LABEL } from "@plovent/query";
import { describe, expect, it } from "vitest";
import { POINT_BREAKDOWN_LIMIT, pointSumsOf } from "./experimentquestions.ts";

const MEAN = { type: "mean", source: { event: "$pageview" } };
const FUNNEL = { type: "funnel", series: [{ event: "a" }, { event: "b" }] };

/** An answer broken down by `values`, the `n`th combination with `units(n)` units a variant. */
function answer(values: string[][], units: (n: number) => number, steps = false) {
	const variant = (key: string, n: number) => ({
		key,
		number_of_samples: units(n),
		sum: units(n) * 2,
		sum_squares: units(n) * 4,
		...(steps ? { step_counts: [units(n), n] } : {}),
	});
	return {
		results: {
			breakdown_results: values.map((value, n) => ({
				breakdown_value: value,
				baseline: variant("control", n),
				variants: [variant("test", n)],
			})),
		},
	};
}

const combos = (n: number) =>
	Array.from({ length: n }, (_, i) => [`v${String(i).padStart(3, "0")}`]);

describe("a day's point, broken down", () => {
	it("keeps every combination up to 25, as they came", () => {
		const values = combos(POINT_BREAKDOWN_LIMIT);
		const sums = pointSumsOf(
			answer(values, (n) => n + 1),
			MEAN,
			["control", "test"],
		);
		expect(sums?.rows).toHaveLength(2 * POINT_BREAKDOWN_LIMIT);
		expect(sums?.rows.map((row) => row.breakdown?.[0])).toEqual(
			values.flatMap(([value]) => [value, value]),
		);
	});

	it("keeps the 25 with the most units past that, and sums the rest as one", () => {
		// 30 combinations: the nth has n + 1 units a variant, so the last 25 are the most.
		const values = combos(30);
		const sums = pointSumsOf(
			answer(values, (n) => n + 1),
			MEAN,
			["control", "test"],
		);
		const rows = sums?.rows ?? [];
		expect(rows).toHaveLength(2 * (POINT_BREAKDOWN_LIMIT + 1));
		const kept = rows.slice(0, 2 * POINT_BREAKDOWN_LIMIT).map((row) => row.breakdown?.[0]);
		expect(kept).toEqual(values.slice(5).flatMap(([value]) => [value, value]));
		// The other five, 1 to 5 units each a variant: 15 of them, every sum added.
		expect(rows.slice(-2)).toEqual([
			{
				breakdown: [BREAKDOWN_OTHER_LABEL],
				sums: { key: "control", number_of_samples: 15, sum: 30, sum_squares: 60 },
			},
			{
				breakdown: [BREAKDOWN_OTHER_LABEL],
				sums: { key: "test", number_of_samples: 15, sum: 30, sum_squares: 60 },
			},
		]);
	});

	it("breaks ties by the values, and adds a funnel's steps step by step", () => {
		// Every one of 27 combinations the same: the first 25 by their values stay.
		const values = combos(27).reverse();
		const sums = pointSumsOf(
			answer(values, () => 4, true),
			FUNNEL,
			["control", "test"],
		);
		const rows = sums?.rows ?? [];
		const kept = new Set(rows.map((row) => row.breakdown?.[0]));
		expect(kept.has("v025") || kept.has("v026")).toBe(false);
		expect(kept.has("v000") && kept.has("v024")).toBe(true);
		// v025 and v026 came first, their n 1 and 0: steps [4, 1] and [4, 0] added.
		expect(rows.at(-1)).toEqual({
			breakdown: [BREAKDOWN_OTHER_LABEL],
			sums: { key: "test", number_of_samples: 8, sum: 16, sum_squares: 32, step_counts: [8, 1] },
		});
	});

	it("labels every value of a combination of several breakdowns as the rest", () => {
		const values = Array.from({ length: 26 }, (_, i) => [`a${i}`, `b${i}`]);
		const rows =
			pointSumsOf(
				answer(values, (n) => n + 1),
				MEAN,
				["control", "test"],
			)?.rows ?? [];
		expect(rows.at(-1)?.breakdown).toEqual([BREAKDOWN_OTHER_LABEL, BREAKDOWN_OTHER_LABEL]);
		expect(rows.at(-1)?.sums.number_of_samples).toBe(1);
	});
});
