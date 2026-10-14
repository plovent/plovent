/**
 * Metrics alerts' reading of a `metrics` answer (`metrics.ts`), plovent's
 * own: PostHog's `MetricsExtractor` (`products/alerts/backend/evaluation/
 * metrics.py` at `019dfc5109`) is held to its tests through the API, in
 * `alerts-metrics.node.test.ts`; these hold what plovent decides apart from
 * it — the anchor by time and its 15-minute settle (an hourly check due at
 * 08:05 held to 08:15, a five-minute grid stepping back), the bucket no
 * series reached reading 0, the interval the saved window picks, PostHog's
 * labels and breach words, and a null value passed over.
 */

import { Zone } from "@plovent/query";
import { describe, expect, it } from "vitest";
import { evaluateThreshold } from "./comparator.ts";
import { LATE_DATA_MS } from "./late.ts";
import {
	type MetricsAnchor,
	metricsAnchor,
	metricsBucketStart,
	metricsCheckQuestion,
	metricsExtraction,
	metricsHold,
	metricsInterval,
	metricsSeriesLabel,
	pickMetricsInterval,
} from "./metrics.ts";

const at = (iso: string) => Date.parse(iso);
const UTC = Zone.of("UTC");
const HOUR = 3_600_000;

const point = (time: string, value: number | null) => ({ time, value });

describe("the anchor, by time", () => {
	it("reads the last complete hour once it has settled 15 minutes", () => {
		const anchor = metricsAnchor(at("2026-09-19T08:55:00Z"), "hour", UTC, false, LATE_DATA_MS);
		expect(anchor).toEqual({
			bucket: at("2026-09-19T07:00:00Z"),
			previous: at("2026-09-19T06:00:00Z"),
			ongoing: false,
		});
	});

	it("holds an hourly check due at 08:05 until 08:15, then reads 07:00 to 08:00", () => {
		expect(metricsHold(at("2026-09-19T08:05:00Z"), "hour", UTC, LATE_DATA_MS)).toBe(
			at("2026-09-19T08:15:00Z"),
		);
		expect(metricsHold(at("2026-09-19T08:15:00Z"), "hour", UTC, LATE_DATA_MS)).toBeNull();
		expect(metricsAnchor(at("2026-09-19T08:15:00Z"), "hour", UTC, false, LATE_DATA_MS).bucket).toBe(
			at("2026-09-19T07:00:00Z"),
		);
	});

	it("steps a five-minute grid back to the bucket settled, at once: 07:50 to 07:55 at 08:12", () => {
		expect(metricsHold(at("2026-09-19T08:12:00Z"), "minute_5", UTC, LATE_DATA_MS)).toBeNull();
		expect(metricsAnchor(at("2026-09-19T08:12:00Z"), "minute_5", UTC, false, LATE_DATA_MS)).toEqual(
			{
				bucket: at("2026-09-19T07:50:00Z"),
				previous: at("2026-09-19T07:45:00Z"),
				ongoing: false,
			},
		);
	});

	it("holds a grid of 15 minutes or more until its last bucket settles, and steps a finer one back", () => {
		// At 08:16 the 08:00 quarter hour has ended, settling at 08:30: within one bucket, so held.
		expect(metricsHold(at("2026-09-19T08:16:00Z"), "minute_15", UTC, LATE_DATA_MS)).toBe(
			at("2026-09-19T08:30:00Z"),
		);
		// A five-minute bucket settles at least ten minutes after the next has begun: never within one.
		expect(metricsHold(at("2026-09-19T08:21:00Z"), "minute_5", UTC, LATE_DATA_MS)).toBeNull();
		expect(metricsHold(at("2026-09-19T08:24:59Z"), "minute_5", UTC, LATE_DATA_MS)).toBeNull();
	});

	it("reads the bucket now is in when it checks the ongoing interval, held never", () => {
		expect(metricsAnchor(at("2026-09-19T08:05:00Z"), "hour", UTC, true, LATE_DATA_MS)).toEqual({
			bucket: at("2026-09-19T08:00:00Z"),
			previous: at("2026-09-19T07:00:00Z"),
			ongoing: true,
		});
	});

	it("cuts days in the question's zone", () => {
		const berlin = Zone.of("Europe/Berlin");
		// 00:20 in Berlin is 22:20 UTC the day before: the day settled is Berlin's yesterday.
		expect(metricsAnchor(at("2026-09-18T22:20:00Z"), "day", berlin, false, LATE_DATA_MS)).toEqual({
			bucket: at("2026-09-17T22:00:00Z"),
			previous: at("2026-09-16T22:00:00Z"),
			ongoing: false,
		});
		expect(metricsBucketStart(at("2026-09-18T22:20:00Z"), "hour_6", berlin)).toBe(
			at("2026-09-18T22:00:00Z"),
		);
	});
});

describe("the interval a check pins", () => {
	it("is the saved one", () => {
		expect(
			metricsInterval({ kind: "metrics", interval: "minute_15" }, at("2026-09-19T08:55:00Z")),
		).toBe("minute_15");
	});

	it("else the one the saved window picks: the last day an hour, six hours five minutes", () => {
		const now = at("2026-09-19T08:55:00Z");
		expect(metricsInterval({ kind: "metrics" }, now)).toBe("hour");
		expect(metricsInterval({ kind: "metrics", window: { from: "-6h" } }, now)).toBe("minute_15");
		expect(metricsInterval({ kind: "metrics", window: { from: "-30M" } }, now)).toBe("minute");
		expect(
			metricsInterval(
				{ kind: "metrics", window: { from: "2026-09-01T00:00:00Z", to: "2026-09-19T00:00:00Z" } },
				now,
			),
		).toBe("day");
	});

	it("picks the finest giving at most 60 buckets", () => {
		expect(pickMetricsInterval(60_000 * 60)).toBe("minute");
		expect(pickMetricsInterval(60_000 * 61)).toBe("minute_5");
		expect(pickMetricsInterval(24 * HOUR)).toBe("hour");
	});
});

describe("the question a check asks", () => {
	const anchor: MetricsAnchor = {
		bucket: at("2026-09-19T07:00:00Z"),
		previous: at("2026-09-19T06:00:00Z"),
		ongoing: false,
	};
	const saved = {
		v: 1,
		kind: "metrics",
		metric_name: "queue.depth",
		window: { from: "-7d", to: "2026-09-19T00:00:00Z" },
	};

	it("asks the anchor's bucket on for a value, its interval pinned, its window replaced", () => {
		expect(metricsCheckQuestion(saved, anchor, "hour", { type: "absolute_value" })).toEqual({
			v: 1,
			kind: "metrics",
			metric_name: "queue.depth",
			interval: "hour",
			window: { from: "2026-09-19T07:00:00.000Z" },
		});
	});

	it("asks the bucket before it too for a change", () => {
		expect(
			metricsCheckQuestion(saved, anchor, "hour", { type: "relative_increase" }).window,
		).toEqual({ from: "2026-09-19T06:00:00.000Z" });
	});
});

describe("the answer", () => {
	const anchor: MetricsAnchor = {
		bucket: at("2026-09-19T07:00:00Z"),
		previous: at("2026-09-19T06:00:00Z"),
		ongoing: false,
	};

	it("labels a series as PostHog does: its metric, else its clause, else `metric`, then its labels by key", () => {
		expect(metricsSeriesLabel({ metric_name: "queue.depth", clause: "a", labels: {} })).toBe(
			"queue.depth",
		);
		expect(metricsSeriesLabel({ metric_name: null, clause: "formula", labels: {} })).toBe(
			"formula",
		);
		expect(metricsSeriesLabel({ labels: {} })).toBe("metric");
		expect(
			metricsSeriesLabel({ metric_name: "queue.depth", labels: { zone: "eu", container: "big" } }),
		).toBe("queue.depth {container=big, zone=eu}");
	});

	it("fires on any breaching series, framed for the previous interval", () => {
		const result = metricsExtraction(
			[
				{
					labels: { container: "small" },
					points: [point("2026-09-19T07:00:00Z", 5)],
					metric_name: "queue.depth",
					clause: "a",
				},
				{
					labels: { container: "big" },
					points: [point("2026-09-19T07:00:00Z", 50)],
					metric_name: "queue.depth",
					clause: "a",
				},
			],
			anchor,
		);
		expect(result.isBreakdown).toBe(true);
		expect(
			evaluateThreshold(
				result,
				{ type: "absolute_value" },
				{ type: "absolute", bounds: { upper: 20 } },
			),
		).toEqual({
			value: 50,
			breaches: [
				"The metric value (queue.depth {container=big}) for previous interval (50.0) is more than upper threshold (20.0)",
			],
		});
	});

	it("reads 0 where no series reached the anchor's bucket: a dead metric's lower bound fires", () => {
		const result = metricsExtraction(
			[
				{
					labels: {},
					points: [point("2026-09-19T05:00:00Z", 12), point("2026-09-19T06:00:00Z", 12)],
					metric_name: "queue.depth",
					clause: "a",
				},
			],
			anchor,
		);
		expect(
			evaluateThreshold(
				result,
				{ type: "absolute_value" },
				{ type: "absolute", bounds: { lower: 1 } },
			),
		).toEqual({
			value: 0,
			breaches: [
				"The metric value (queue.depth) for previous interval (0.0) is less than lower threshold (1.0)",
			],
		});
	});

	it("is the zero sentinel where nothing has a point: no data at all", () => {
		const result = metricsExtraction(
			[{ labels: {}, points: [], metric_name: "queue.depth", clause: "a", unit: null }],
			anchor,
		);
		expect(result.emptyQueryResult).toBe(true);
		expect(
			evaluateThreshold(
				result,
				{ type: "absolute_value" },
				{ type: "absolute", bounds: { lower: 1 } },
			).value,
		).toBe(0);
	});

	it("passes over a series whose anchor has no value, as PostHog's comparator passes a null anchor", () => {
		const result = metricsExtraction(
			[
				{
					labels: {},
					points: [point("2026-09-19T07:00:00Z", null)],
					metric_name: "a",
					clause: "a",
				},
				{ labels: {}, points: [point("2026-09-19T07:00:00Z", 3)], metric_name: "b", clause: "b" },
			],
			anchor,
		);
		expect(
			evaluateThreshold(
				result,
				{ type: "absolute_value" },
				{ type: "absolute", bounds: { upper: 1 } },
			),
		).toEqual({
			value: 3,
			breaches: [
				"The metric value (b) for previous interval (3.0) is more than upper threshold (1.0)",
			],
		});
	});

	it("compares the anchor with the bucket before it, its value read by time", () => {
		const result = metricsExtraction(
			[
				{
					labels: {},
					points: [point("2026-09-19T06:00:00+00:00", 10), point("2026-09-19T07:00:00+00:00", 15)],
					metric_name: "queue.depth",
					clause: "a",
				},
			],
			anchor,
		);
		expect(
			evaluateThreshold(
				result,
				{ type: "relative_increase" },
				{ type: "absolute", bounds: { upper: 4 } },
			).value,
		).toBe(5);
	});

	it("says `current` for the ongoing bucket", () => {
		const result = metricsExtraction(
			[{ labels: {}, points: [point("2026-09-19T08:00:00Z", 30)], metric_name: "m", clause: "a" }],
			{ bucket: at("2026-09-19T08:00:00Z"), previous: at("2026-09-19T07:00:00Z"), ongoing: true },
		);
		expect(
			evaluateThreshold(
				result,
				{ type: "absolute_value" },
				{ type: "absolute", bounds: { upper: 20 } },
			).breaches,
		).toEqual([
			"The metric value (m) for current interval (30.0) is more than upper threshold (20.0)",
		]);
	});
});
