/**
 * Metric points to their streams: times as RFC 3339, the maps and arrays as
 * JSON, a summary's 64-bit counts exactly, and the rollup beside them.
 */

import type { MetricRow } from "@plovent/schema";
import { describe, expect, it } from "vitest";
import {
	type MetricAttributeRecord,
	type MetricRecordRow,
	PipelinesMetricSink,
	toMetricRecord,
} from "./metrics.ts";

const point = (fields: Partial<MetricRow> = {}): MetricRow => ({
	project_id: "p1",
	uuid: "0192f3a1-5b2c-7d3e-8f40-a1b2c3d4e5f6",
	trace_id: "",
	span_id: "",
	trace_flags: 0,
	timestamp: Date.parse("2026-10-01T21:32:37.034Z") * 1000 + 5,
	observed_timestamp: Date.parse("2026-10-01T21:32:38Z") * 1000,
	service_name: "web",
	metric_name: "rpc",
	metric_type: "summary",
	value: 500,
	count: 100,
	histogram_bounds: [0.5, 0.99],
	histogram_counts: ["4612811918334230528", "4621762822593629389"],
	unit: "s",
	aggregation_temporality: "",
	is_monotonic: false,
	resource_attributes: { "service.name": "web" },
	instrumentation_scope: "web@1.0",
	attributes: { route: "/a" },
	series_fingerprint: "18446744073709551615",
	...fields,
});

function stream<T>() {
	const sends: T[][] = [];
	return { sends, send: async (records: T[]) => void sends.push(records) };
}

describe("PipelinesMetricSink", () => {
	it("sends each point as the stream takes it, its 64-bit counts exactly", () => {
		expect(toMetricRecord(point())).toMatchObject({
			timestamp: "2026-10-01T21:32:37.034005Z",
			observed_timestamp: "2026-10-01T21:32:38.000000Z",
			histogram_bounds: "[0.5,0.99]",
			histogram_counts: "[4612811918334230528,4621762822593629389]",
			resource_attributes: '{"service.name":"web"}',
			attributes: '{"route":"/a"}',
			series_fingerprint: "18446744073709551615",
		});
		// A bound JSON has no number for, as none.
		expect(
			toMetricRecord(point({ histogram_bounds: [1, Number.POSITIVE_INFINITY] })).histogram_bounds,
		).toBe("[1,null]");
	});

	it("counts the points' attributes beside them, by the hour", async () => {
		const points = stream<MetricRecordRow>();
		const attributes = stream<MetricAttributeRecord>();
		await new PipelinesMetricSink(points, attributes).emit([point(), point({ uuid: "other" })]);
		expect(points.sends.flat()).toHaveLength(2);
		const counted = attributes.sends.flat();
		expect(
			counted.find((row) => row.attribute_type === "metric" && row.attribute_key === "route"),
		).toMatchObject({
			time_bucket: "2026-10-01T21:00:00.000Z",
			attribute_value: "/a",
			attribute_count: 2,
			last_seen: "2026-10-01T21:32:37.034005Z",
		});
		expect(
			counted.find(
				(row) => row.attribute_type === "series" && row.attribute_key === "service_name",
			),
		).toMatchObject({
			attribute_value: "web",
			attribute_count: 2,
			unit: "s",
			metric_type: "summary",
		});
	});

	it("without an attributes stream, sends the points alone", async () => {
		const points = stream<MetricRecordRow>();
		await new PipelinesMetricSink(points).emit([point()]);
		expect(points.sends).toHaveLength(1);
	});
});
