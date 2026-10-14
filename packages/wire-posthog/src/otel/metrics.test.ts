/**
 * The metrics intake, held to PostHog's capture-logs tests at `6e7cc9f`:
 * `tests/metrics_test.rs` (the JSON patch and serde), and the inline tests
 * of `src/metric_record.rs` (the timestamp override, values, temporality,
 * exemplars and the series fingerprint, its golden value included). The
 * token and the body are the logs intake's (`logs.test.ts`). The point-to-row
 * rules are also held to its code on a request the official protobuf
 * library encoded (`metrics-fixtures.ts`).
 */

import { metricAttributeRows } from "@plovent/schema";
import { describe, expect, it } from "vitest";
import { WireDecodeError } from "../types.ts";
import type { LogKeyValue } from "./logs-model.ts";
import { OFFICIAL_METRICS_REQUEST } from "./metrics-fixtures.ts";
import { parseMetricsJson } from "./metrics-json.ts";
import {
	countDataPoints,
	emptyHistogramDataPoint,
	emptyNumberDataPoint,
	type Exemplar,
	type ExportMetricsServiceRequest,
	type Metric,
} from "./metrics-model.ts";
import { decodeExportMetricsServiceRequest } from "./metrics-protobuf.ts";
import {
	decodeMetrics,
	exponentialBuckets,
	metricRows,
	seriesFingerprint,
	temporalityText,
} from "./metrics.ts";
import { BadSignalInput, overrideTime } from "./signal.ts";

const bytes = (text: string) => new TextEncoder().encode(text);
const official = () =>
	Uint8Array.from(atob(OFFICIAL_METRICS_REQUEST), (char) => char.charCodeAt(0));
const hex = (text: string) =>
	Uint8Array.from(text.match(/../g) ?? [], (h) => Number.parseInt(h, 16));

/** One metric in one resource and scope, as `parse_otel_metrics_message` hands it on. */
function oneMetric(json: string): Metric {
	const request = parseMetricsJson(bytes(json));
	const metric = request.resourceMetrics[0]?.scopeMetrics[0]?.metrics[0];
	if (!metric) throw new Error("no metric");
	return metric;
}

/** A request of metrics in one resource and scope, the scope `x`. */
function wrap(metrics: string): string {
	return `{"resourceMetrics":[{"resource":{"attributes":[]},"scopeMetrics":[{"scope":{"name":"x"},"metrics":[${metrics}]}]}]}`;
}

const T = "1700000000000000000";

describe("metrics_test.rs: parse_otel_metrics_message", () => {
	it("histogram_with_string_u64s_alongside_sum", () => {
		const request = parseMetricsJson(
			bytes(`{
      "resourceMetrics":[{
        "resource":{"attributes":[{"key":"service.name","value":{"stringValue":"demo"}}]},
        "scopeMetrics":[{
          "scope":{"name":"x"},
          "metrics":[
            {"name":"demo.counter","sum":{
              "aggregationTemporality":2,
              "isMonotonic":true,
              "dataPoints":[{"timeUnixNano":"1700000000000000000","asDouble":42.0}]
            }},
            {"name":"demo.histogram","histogram":{
              "aggregationTemporality":2,
              "dataPoints":[{
                "timeUnixNano":"1700000000000000000",
                "count":"10",
                "sum":234.5,
                "bucketCounts":["3","4","2","1"],
                "explicitBounds":[10,50,100]
              }]
            }}
          ]
        }]
      }]
    }`),
		);
		const metrics = request.resourceMetrics[0]?.scopeMetrics[0]?.metrics ?? [];
		expect(metrics).toHaveLength(2);
		expect(metrics[1]?.data?.kind).toBe("histogram");
		expect(metrics[1]?.data?.dataPoints[0]).toMatchObject({
			count: 10n,
			sum: 234.5,
			bucketCounts: [3n, 4n, 2n, 1n],
			explicitBounds: [10, 50, 100],
		});
	});

	it("histogram_with_unquoted_u64_works", () => {
		const metric = oneMetric(
			wrap(`{"name":"demo.histogram","histogram":{"aggregationTemporality":2,"dataPoints":[{
        "timeUnixNano":"${T}","count":10,"sum":234.5,"bucketCounts":[3,4,2,1],"explicitBounds":[10,50,100]}]}}`),
		);
		expect(metric.data?.kind).toBe("histogram");
	});

	it("exponential_histogram_with_string_u64s", () => {
		const metric = oneMetric(
			wrap(`{"name":"demo.expo","exponentialHistogram":{"aggregationTemporality":2,"dataPoints":[{
        "timeUnixNano":"${T}","startTimeUnixNano":"${T}","count":"5","sum":11.5,"scale":1,"zeroCount":"0",
        "positive":{"offset":0,"bucketCounts":["1","2","2"]}}]}}`),
		);
		expect(metric.data).toMatchObject({
			kind: "exponential_histogram",
			dataPoints: [
				{
					timeUnixNano: 1700000000000000000n,
					count: 5n,
					scale: 1,
					zeroCount: 0n,
					positive: { offset: 0, bucketCounts: [1n, 2n, 2n] },
				},
			],
		});
	});

	it("summary_with_string_u64s", () => {
		const metric = oneMetric(
			wrap(`{"name":"demo.summary","summary":{"dataPoints":[{
        "timeUnixNano":"${T}","startTimeUnixNano":"${T}","count":"100","sum":500.0,
        "quantileValues":[{"quantile":0.5,"value":2.5},{"quantile":0.99,"value":9.9}]}]}}`),
		);
		expect(metric.data).toMatchObject({
			kind: "summary",
			dataPoints: [
				{ count: 100n, sum: 500, quantileValues: [{ quantile: 0.5 }, { quantile: 0.99 }] },
			],
		});
	});

	it("number_data_point_as_int_string", () => {
		const metric = oneMetric(
			wrap(`{"name":"demo.counter","sum":{"aggregationTemporality":2,"isMonotonic":true,
        "dataPoints":[{"timeUnixNano":"${T}","asInt":"42"}]}}`),
		);
		expect(metric.data?.kind === "sum" && metric.data.dataPoints[0]?.value).toEqual({
			kind: "int",
			value: 42n,
		});
	});

	it("edge_u64_above_i64_max_round_trips", () => {
		const big = "18446744073709551615";
		const metric = oneMetric(
			wrap(`{"name":"big.histogram","histogram":{"aggregationTemporality":2,"dataPoints":[{
        "timeUnixNano":"${T}","count":"${big}","sum":1.0,"bucketCounts":["${big}"],"explicitBounds":[]}]}}`),
		);
		expect(metric.data?.kind === "histogram" && metric.data.dataPoints[0]).toMatchObject({
			count: 2n ** 64n - 1n,
			bucketCounts: [2n ** 64n - 1n],
		});
	});

	it("edge_as_int_signed_boundaries", () => {
		for (const value of [2n ** 63n - 1n, -(2n ** 63n), 0n, -1n, 1n]) {
			const metric = oneMetric(
				wrap(`{"name":"as.int","sum":{"aggregationTemporality":2,"isMonotonic":true,
          "dataPoints":[{"timeUnixNano":"${T}","asInt":"${value}"}]}}`),
			);
			expect(metric.data?.kind === "sum" && metric.data.dataPoints[0]?.value).toEqual({
				kind: "int",
				value,
			});
		}
	});

	it("edge_mixed_string_and_number_encodings", () => {
		const metric = oneMetric(
			wrap(`{"name":"mixed.histogram","histogram":{"aggregationTemporality":2,"dataPoints":[{
        "timeUnixNano":"${T}","count":10,"sum":99.0,"bucketCounts":["3",4,"2",1],"explicitBounds":[10,50,100]}]}}`),
		);
		expect(metric.data?.kind === "histogram" && metric.data.dataPoints[0]).toMatchObject({
			count: 10n,
			bucketCounts: [3n, 4n, 2n, 1n],
		});
	});

	// PostHog's two `#[ignore]`d tests: these should be refused, and are silenced today.
	it("edge_negative_value_in_u64_field_should_error, edge_non_numeric_string_in_u64_field_should_error: silenced, as PostHog is today", () => {
		for (const count of ['"-1"', '"not-a-number"']) {
			const request = parseMetricsJson(
				bytes(
					wrap(`{"name":"bad.histogram","histogram":{"aggregationTemporality":2,"dataPoints":[{
            "timeUnixNano":"${T}","count":${count},"sum":1.0,"bucketCounts":["1"],"explicitBounds":[]}]}}`),
				),
			);
			const metric = request.resourceMetrics[0]?.scopeMetrics[0]?.metrics[0];
			expect(metric).toEqual({ name: "bad.histogram", unit: "", data: null });
		}
	});

	it("edge_expo_with_minimal_fields_only", () => {
		const metric = oneMetric(
			wrap(
				`{"name":"minimal.expo","exponentialHistogram":{"aggregationTemporality":2,"dataPoints":[{"timeUnixNano":"${T}"}]}}`,
			),
		);
		expect(metric.data?.kind).toBe("exponential_histogram");
		expect(metric.data?.dataPoints).toHaveLength(1);
	});

	it("nodejs_otlp_json_exporter_exemplars_flatten_into_rows", () => {
		const request = parseMetricsJson(
			bytes(`{
      "resourceMetrics":[{
        "resource":{"attributes":[{"key":"service.name","value":{"stringValue":"logs-ingestion"}}]},
        "scopeMetrics":[{
          "scope":{"name":"logs-ingestion"},
          "metrics":[
            {"name":"logs_ingestion_records_dropped_total","description":"","unit":"","sum":{
              "dataPoints":[{
                "attributes":[{"key":"team_id","value":{"stringValue":"42"}}],
                "startTimeUnixNano":"1700000000000000000",
                "timeUnixNano":"1700000060000000000",
                "asDouble":7,
                "exemplars":[{
                  "filteredAttributes":[],
                  "timeUnixNano":"1700000030000000000",
                  "asDouble":7,
                  "traceId":"0102030405060708090a0b0c0d0e0f10",
                  "spanId":"0102030405060708"
                }]
              }],
              "aggregationTemporality":2,
              "isMonotonic":true
            }},
            {"name":"logs_ingestion_processing_duration_seconds","description":"","unit":"s","histogram":{
              "dataPoints":[{
                "attributes":[],
                "startTimeUnixNano":"1700000000000000000",
                "timeUnixNano":"1700000060000000000",
                "count":1,
                "sum":0.05,
                "bucketCounts":[0,1,0,0],
                "explicitBounds":[0.01,0.1,1],
                "min":0.05,
                "max":0.05,
                "exemplars":[{
                  "filteredAttributes":[],
                  "timeUnixNano":"1700000030000000000",
                  "asDouble":0.05,
                  "traceId":"0102030405060708090a0b0c0d0e0f10",
                  "spanId":"0102030405060708"
                }]
              }],
              "aggregationTemporality":2
            }}
          ]
        }]
      }]
    }`),
		);
		const { rows } = metricRows(request, "p", 1_700_000_060_000);
		// PostHog's rows keep the ids as base64 (`AQIDBAUGBwgJCgsMDQ4PEA==`); here, as it answers them.
		expect(rows.map((row) => [row.metric_name, row.trace_id, row.span_id])).toEqual([
			[
				"logs_ingestion_records_dropped_total",
				"0102030405060708090A0B0C0D0E0F10",
				"0102030405060708",
			],
			[
				"logs_ingestion_processing_duration_seconds",
				"0102030405060708090A0B0C0D0E0F10",
				"0102030405060708",
			],
		]);
	});

	it("edge_summary_with_minimal_fields_only", () => {
		const metric = oneMetric(
			wrap(`{"name":"minimal.summary","summary":{"dataPoints":[{"timeUnixNano":"${T}"}]}}`),
		);
		expect(metric.data?.kind).toBe("summary");
		expect(metric.data?.dataPoints).toHaveLength(1);
	});

	it("edge_empty_exponential_histogram_variant", () => {
		const metric = oneMetric(wrap(`{"name":"empty.expo","exponentialHistogram":{}}`));
		expect(metric.data).toEqual({
			kind: "exponential_histogram",
			dataPoints: [],
			aggregationTemporality: 0,
		});
	});
});

describe("serde's reading, beyond PostHog's tests", () => {
	const dataOf = (metric: string) => oneMetric(wrap(metric)).data;

	it("silences a metric whose data does not read, and refuses one whose own fields do not", () => {
		// A gauge's time as a number: 0.29 reads it from a string only.
		expect(
			dataOf(`{"name":"g","gauge":{"dataPoints":[{"timeUnixNano":5,"asDouble":1}]}}`),
		).toBeNull();
		// A quantile without its value; `"value": {}` is none, which no double is.
		expect(
			dataOf(`{"name":"s","summary":{"dataPoints":[{"quantileValues":[{"quantile":0.5}]}]}}`),
		).toBeNull();
		expect(
			dataOf(
				`{"name":"s","summary":{"dataPoints":[{"quantileValues":[{"quantile":0.5,"value":{}}]}]}}`,
			),
		).toBeNull();
		// The data's kind as null.
		expect(dataOf(`{"name":"g","gauge":null}`)).toBeNull();
		// The metric's own fields refuse the request.
		expect(() => parseMetricsJson(bytes(wrap(`{"name":5,"gauge":{}}`)))).toThrow();
		expect(() => parseMetricsJson(bytes(wrap(`{"name":"g","metadata":null}`)))).toThrow();
	});

	it("reads the first kind of data in serde_json's key order", () => {
		const data = dataOf(
			`{"name":"m","sum":{"dataPoints":[{"asDouble":1}]},"gauge":{"dataPoints":[{"asDouble":2}]}}`,
		);
		expect(data?.kind).toBe("gauge");
		// And where that one does not read, none: not the next.
		expect(
			dataOf(
				`{"name":"m","sum":{"dataPoints":[{"asDouble":1}]},"gauge":{"dataPoints":[{"timeUnixNano":1}]}}`,
			),
		).toBeNull();
	});

	it("makes a point's value that does not read none, the point kept", () => {
		const data = dataOf(
			`{"name":"g","gauge":{"dataPoints":[{"asDouble":"x"},{"asInt":"18446744073709551615"},{"asDouble":1,"asInt":2}]}}`,
		);
		expect(data?.dataPoints.map((dp) => ("value" in dp ? dp.value : undefined))).toEqual([
			null,
			null,
			{ kind: "double", value: 1 },
		]);
	});

	it("takes an exemplar's value as 0.29 tags it, and checks it", () => {
		const exemplar = (body: string) =>
			dataOf(`{"name":"g","gauge":{"dataPoints":[{"asDouble":1,"exemplars":[${body}]}]}}`);
		expect(exemplar(`{"value":{"asDouble":1.5}}`)?.kind).toBe("gauge");
		expect(exemplar(`{"value":{}}`)?.kind).toBe("gauge");
		expect(exemplar(`{"asDouble":1.5,"timeUnixNano":"5"}`)?.kind).toBe("gauge");
		expect(exemplar(`{"value":{"asDouble":1,"asInt":2}}`)).toBeNull();
		expect(exemplar(`{"value":{"asFloat":1}}`)).toBeNull();
		expect(exemplar(`{"traceId":"abc"}`)).toBeNull();
	});

	it("refuses a body that is neither, saying why each failed", () => {
		try {
			decodeMetrics(bytes("not json"));
			expect.unreachable();
		} catch (error) {
			expect(error).toBeInstanceOf(WireDecodeError);
			expect((error as WireDecodeError).status).toBe(400);
			expect((error as WireDecodeError).message).toMatch(
				/^Failed to decode JSON: .* or Protobuf: /,
			);
		}
		expect(() => decodeMetrics(bytes('{"resourceMetrics":[]}\n{"bad": '))).toThrow(WireDecodeError);
		// JSON Lines, each a request, appended in order.
		const lines = `${wrap('{"name":"a","gauge":{}}')}\n\n${wrap('{"name":"b","gauge":{}}')}\n`;
		expect(
			decodeMetrics(bytes(lines)).resourceMetrics.map((rm) => rm.scopeMetrics[0]?.metrics[0]?.name),
		).toEqual(["a", "b"]);
	});
});

// ---------------------------------------------------------------------------
// metric_record.rs's inline tests.

const NOW = 1_700_000_000_000;
const NOW_NANOS = BigInt(NOW) * 1_000_000n;
const HOUR_NANOS = 3_600_000_000_000n;

/** A gauge of one point, as `build_test_row` makes it: service, scope and time fixed. */
function gaugeRows(
	exemplars: Exemplar[],
	timeUnixNano = NOW_NANOS,
	attributes: LogKeyValue[] = [],
): ReturnType<typeof metricRows> {
	const request: ExportMetricsServiceRequest = {
		resourceMetrics: [
			{
				resource: {
					attributes: [{ key: "service.name", value: { kind: "string", value: "test-service" } }],
				},
				scopeMetrics: [
					{
						scope: { name: "test-scope", version: "1.0" },
						metrics: [
							{
								name: "test.metric",
								unit: "",
								data: {
									kind: "gauge",
									dataPoints: [
										{
											...emptyNumberDataPoint(),
											timeUnixNano,
											attributes,
											value: { kind: "double", value: 1 },
											exemplars,
										},
									],
								},
							},
						],
					},
				],
			},
		],
	};
	return metricRows(request, "p", NOW);
}

const VALID_TRACE = hex("0102030405060708090a0b0c0d0e0f10");
const VALID_SPAN = hex("0102030405060708");

describe("metric_record.rs: the timestamp override", () => {
	it("test_override_timestamp_within_range_is_unchanged", () => {
		expect(overrideTime(NOW_NANOS - HOUR_NANOS, NOW)).toMatchObject({
			nanos: NOW_NANOS - HOUR_NANOS,
			overridden: false,
		});
	});

	it("test_override_timestamp_far_past_is_overridden, …far_future…", () => {
		for (const sent of [NOW_NANOS - 48n * HOUR_NANOS, NOW_NANOS + 48n * HOUR_NANOS]) {
			expect(overrideTime(sent, NOW)).toEqual({ nanos: NOW_NANOS, sent, overridden: true });
		}
	});

	it("refuses a time past i64 nanoseconds, as `try_into()` does", () => {
		expect(() => overrideTime(2n ** 63n, NOW)).toThrow(BadSignalInput);
	});
});

describe("metric_record.rs: values and temporality", () => {
	const valueOf = (value: ReturnType<typeof emptyNumberDataPoint>["value"]) => {
		const request: ExportMetricsServiceRequest = {
			resourceMetrics: [
				{
					resource: null,
					scopeMetrics: [
						{
							scope: null,
							metrics: [
								{
									name: "m",
									unit: "",
									data: { kind: "gauge", dataPoints: [{ ...emptyNumberDataPoint(), value }] },
								},
							],
						},
					],
				},
			],
		};
		return metricRows(request, "p", NOW).rows[0]?.value;
	};

	it("test_number_value_as_double, …as_int, …none", () => {
		expect(valueOf({ kind: "double", value: 3.125 })).toBe(3.125);
		expect(valueOf({ kind: "int", value: 42n })).toBe(42);
		expect(valueOf(null)).toBe(0);
	});

	it("keeps a value that is not finite as none, which JSON can carry", () => {
		expect(valueOf({ kind: "double", value: Number.NaN })).toBeNull();
		expect(valueOf({ kind: "double", value: Number.POSITIVE_INFINITY })).toBeNull();
	});

	it("test_temporality_str", () => {
		expect(temporalityText(1)).toBe("delta");
		expect(temporalityText(2)).toBe("cumulative");
		expect(temporalityText(0)).toBe("unspecified");
		expect(temporalityText(7)).toBe("unspecified");
	});
});

describe("metric_record.rs: exemplars", () => {
	const ids = (exemplars: Exemplar[]) => {
		const row = gaugeRows(exemplars).rows[0];
		return [row?.trace_id, row?.span_id];
	};

	it("test_exemplar_populates_trace_and_span_ids", () => {
		expect(ids([{ traceId: VALID_TRACE, spanId: VALID_SPAN }])).toEqual([
			"0102030405060708090A0B0C0D0E0F10",
			"0102030405060708",
		]);
	});

	it("test_no_exemplar_yields_empty_ids", () => {
		expect(ids([])).toEqual(["", ""]);
	});

	it("test_first_well_formed_exemplar_is_picked", () => {
		const other = { traceId: new Uint8Array(16).fill(9), spanId: new Uint8Array(8).fill(9) };
		expect(ids([{ traceId: new Uint8Array(0), spanId: new Uint8Array(0) }, other])).toEqual([
			"09".repeat(16),
			"09".repeat(8),
		]);
	});

	it("test_malformed_exemplar_before_valid_picks_valid", () => {
		const valid = { traceId: new Uint8Array(16).fill(7), spanId: new Uint8Array(8).fill(7) };
		expect(
			ids([{ traceId: hex("0102030405060708090a0b0c"), spanId: new Uint8Array(8) }, valid]),
		).toEqual(["07".repeat(16), "07".repeat(8)]);
	});

	it("test_only_malformed_exemplar_yields_empty_ids", () => {
		expect(ids([{ traceId: hex("0102030405060708090a0b0c"), spanId: new Uint8Array(0) }])).toEqual([
			"",
			"",
		]);
	});

	it("a well-formed trace id with a span id not 8 bytes long: its span as zeros", () => {
		expect(ids([{ traceId: VALID_TRACE, spanId: new Uint8Array(4) }])).toEqual([
			"0102030405060708090A0B0C0D0E0F10",
			"0".repeat(16),
		]);
	});

	it("test_histogram_exemplar_flows_through_pipeline", () => {
		const request: ExportMetricsServiceRequest = {
			resourceMetrics: [
				{
					resource: null,
					scopeMetrics: [
						{
							scope: null,
							metrics: [
								{
									name: "test.histogram",
									unit: "",
									data: {
										kind: "histogram",
										aggregationTemporality: 2,
										dataPoints: [
											{
												...emptyHistogramDataPoint(),
												timeUnixNano: NOW_NANOS,
												count: 1n,
												sum: 1,
												bucketCounts: [1n],
												exemplars: [{ traceId: VALID_TRACE, spanId: VALID_SPAN }],
											},
										],
									},
								},
							],
						},
					],
				},
			],
		};
		const { rows } = metricRows(request, "p", NOW);
		expect(rows.map((row) => [row.trace_id, row.span_id])).toEqual([
			["0102030405060708090A0B0C0D0E0F10", "0102030405060708"],
		]);
	});

	it("test_gauge_with_no_exemplar_path_unchanged", () => {
		expect(gaugeRows([]).rows.map((row) => [row.trace_id, row.span_id])).toEqual([["", ""]]);
	});
});

describe("metric_record.rs: the series fingerprint", () => {
	const attrs = (pairs: Array<[string, string]>) => new Map(pairs);

	it("test_series_fingerprint_is_order_independent", () => {
		const resource = attrs([
			["k8s.pod", '"p"'],
			["k8s.node", '"n"'],
		]);
		expect(
			seriesFingerprint(
				"m",
				"gauge",
				"svc",
				resource,
				attrs([
					["topic", '"t"'],
					["partition", '"9"'],
				]),
			),
		).toBe(
			seriesFingerprint(
				"m",
				"gauge",
				"svc",
				resource,
				attrs([
					["partition", '"9"'],
					["topic", '"t"'],
				]),
			),
		);
	});

	it("test_series_fingerprint_distinguishes_label_changes", () => {
		const r = attrs([["k8s.pod", '"p"']]);
		const base = seriesFingerprint("m", "gauge", "svc", r, attrs([["partition", '"9"']]));
		expect(seriesFingerprint("m", "gauge", "svc", r, attrs([["partition", '"10"']]))).not.toBe(
			base,
		);
		expect(seriesFingerprint("m", "gauge", "svc", r, attrs([["part", '"9"']]))).not.toBe(base);
		expect(seriesFingerprint("m2", "gauge", "svc", r, attrs([["partition", '"9"']]))).not.toBe(
			base,
		);
		expect(seriesFingerprint("m", "gauge", "svc2", r, attrs([["partition", '"9"']]))).not.toBe(
			base,
		);
	});

	it("test_series_fingerprint_no_delimiter_collision", () => {
		const r = attrs([]);
		expect(seriesFingerprint("m", "gauge", "", r, attrs([["ab", "c"]]))).not.toBe(
			seriesFingerprint("m", "gauge", "", r, attrs([["a", "bc"]])),
		);
	});

	it("test_series_fingerprint_distinguishes_metric_type", () => {
		const r = attrs([["k8s.pod", '"p"']]);
		const a = attrs([["partition", '"9"']]);
		expect(seriesFingerprint("m", "gauge", "svc", r, a)).not.toBe(
			seriesFingerprint("m", "sum", "svc", r, a),
		);
	});

	it("test_series_fingerprint_is_pinned: PostHog's golden value, its bits as a UInt64", () => {
		const golden = BigInt.asUintN(64, 4834068360040973060n).toString();
		expect(
			seriesFingerprint(
				"m",
				"gauge",
				"svc",
				attrs([["k8s.pod", '"p"']]),
				attrs([
					["topic", '"t"'],
					["partition", '"9"'],
				]),
			),
		).toBe(golden);
	});

	it("test_build_row_sets_fingerprint", () => {
		expect(gaugeRows([]).rows[0]?.series_fingerprint).toMatch(/^[1-9]\d*$/);
	});

	it("test_series_fingerprint_ignores_timestamp_override", () => {
		const fresh = gaugeRows([], NOW_NANOS);
		const stale = gaugeRows([], NOW_NANOS - 48n * HOUR_NANOS);
		expect([fresh.overridden, stale.overridden]).toEqual([0, 1]);
		expect(fresh.rows[0]?.attributes.$originalTimestamp).toBeUndefined();
		expect(stale.rows[0]?.attributes.$originalTimestamp).toBe("2023-11-12T22:13:20+00:00");
		expect(fresh.rows[0]?.series_fingerprint).toBe(stale.rows[0]?.series_fingerprint);
	});

	it("hashes values as their serde JSON texts, so a string and a number differ", () => {
		const of = (value: LogKeyValue["value"]) =>
			gaugeRows([], NOW_NANOS, [{ key: "k", ...(value === undefined ? {} : { value }) }]).rows[0];
		const text = of({ kind: "string", value: "3" });
		const number = of({ kind: "int", value: 3n });
		// Both are kept as `3`, as PostHog's table keeps them: the series still differ.
		expect([text?.attributes.k, number?.attributes.k]).toEqual(["3", "3"]);
		expect(text?.series_fingerprint).not.toBe(number?.series_fingerprint);
		// A pair sent without a value is the empty string's series.
		expect(of(undefined)?.series_fingerprint).toBe(
			of({ kind: "string", value: "" })?.series_fingerprint,
		);
	});
});

describe("the official encoding, decoded and made rows (`flatten_metric`)", () => {
	const NOW_T = Date.parse("2025-12-16T10:00:00Z");

	it("decodes as prost does", () => {
		const request = decodeExportMetricsServiceRequest(official());
		expect(countDataPoints(request)).toBe(7);
		const [first, second] = request.resourceMetrics;
		expect(first?.resource?.attributes.map((kv) => kv.key)).toEqual([
			"service.name",
			"k8s.pod.name",
			"deployment.count",
			"missing",
		]);
		expect(first?.resource?.attributes[3]).toEqual({ key: "missing" });
		const metrics = first?.scopeMetrics[0]?.metrics ?? [];
		expect(metrics.map((m) => [m.name, m.unit, m.data?.kind ?? null])).toEqual([
			["queue.depth", "{items}", "gauge"],
			["requests", "1", "sum"],
			["latency", "ms", "histogram"],
			["size", "By", "exponential_histogram"],
			["rpc", "s", "summary"],
			["empty", "", null],
		]);
		expect(metrics[3]?.data?.dataPoints[0]).toMatchObject({
			scale: 1,
			zeroCount: 2n,
			positive: { offset: 0, bucketCounts: [1n, 2n, 2n] },
			negative: { offset: -1, bucketCounts: [3n] },
		});
		expect(second?.resource).toBeNull();
		expect(second?.scopeMetrics[0]?.scope).toBeNull();
		// Tried before JSON.
		expect(countDataPoints(decodeMetrics(official()))).toBe(7);
	});

	it("makes each point a row as capture-logs does, its attributes as PostHog's tables keep them", () => {
		const { rows, overridden } = metricRows(decodeMetrics(official()), "proj", NOW_T);
		expect(overridden).toBe(0);
		const resource = {
			"service.name": "web",
			"k8s.pod.name": "web-1",
			"deployment.count": "3",
			missing: "",
		};
		const common = {
			project_id: "proj",
			observed_timestamp: NOW_T * 1000,
			service_name: "web",
			resource_attributes: resource,
			instrumentation_scope: "web@1.435.6",
		};
		const shown = rows.map(({ uuid: _uuid, series_fingerprint: _series, ...row }) => ({
			...row,
			attributes: { ...row.attributes },
			resource_attributes: { ...row.resource_attributes },
		}));
		expect(shown).toEqual([
			{
				...common,
				trace_id: "0123456789ABCDEF0123456789ABCDEF",
				span_id: "FEDCBA9876543210",
				trace_flags: 0,
				timestamp: 1765875682139425,
				metric_name: "queue.depth",
				metric_type: "gauge",
				value: 12.5,
				count: 1,
				histogram_bounds: [],
				histogram_counts: [],
				unit: "{items}",
				aggregation_temporality: "",
				is_monotonic: false,
				attributes: { queue: "jobs" },
			},
			{
				...common,
				trace_id: "",
				span_id: "",
				trace_flags: 1,
				timestamp: 1765875682139426,
				metric_name: "queue.depth",
				metric_type: "gauge",
				value: 7,
				count: 1,
				histogram_bounds: [],
				histogram_counts: [],
				unit: "{items}",
				aggregation_temporality: "",
				is_monotonic: false,
				attributes: { queue: "mail" },
			},
			{
				...common,
				trace_id: "00112233445566778899AABBCCDDEEFF",
				span_id: "0000000000000000",
				trace_flags: 0,
				timestamp: 1765875682139425,
				metric_name: "requests",
				metric_type: "sum",
				value: 100,
				count: 1,
				histogram_bounds: [],
				histogram_counts: [],
				unit: "1",
				aggregation_temporality: "cumulative",
				is_monotonic: true,
				attributes: { route: "/a" },
			},
			{
				...common,
				trace_id: "",
				span_id: "",
				trace_flags: 0,
				timestamp: 1765875682139425,
				metric_name: "latency",
				metric_type: "histogram",
				value: 234.5,
				count: 10,
				histogram_bounds: [10, 50, 100],
				histogram_counts: ["3", "4", "2", "1"],
				unit: "ms",
				aggregation_temporality: "delta",
				is_monotonic: false,
				attributes: {},
			},
			{
				...common,
				trace_id: "",
				span_id: "",
				trace_flags: 0,
				timestamp: 1765875682139425,
				metric_name: "size",
				metric_type: "exponential_histogram",
				value: 11.5,
				count: 10,
				// The zero bucket, the negative one at -√2^-1, the positives at √2^0, √2^1, √2^2.
				histogram_bounds: [0, -0.7071067811865475, 1, 1.4142135623730951, 2.0000000000000004],
				histogram_counts: ["2", "3", "1", "2", "2"],
				unit: "By",
				aggregation_temporality: "cumulative",
				is_monotonic: false,
				attributes: {},
			},
			{
				...common,
				trace_id: "",
				span_id: "",
				trace_flags: 0,
				timestamp: 1765875682139425,
				metric_name: "rpc",
				metric_type: "summary",
				value: 500,
				count: 100,
				histogram_bounds: [0.5, 0.99],
				// 2.5's and 9.9's bits.
				histogram_counts: ["4612811918334230528", "4621762822593629389"],
				unit: "s",
				aggregation_temporality: "",
				is_monotonic: false,
				attributes: {},
			},
			{
				project_id: "proj",
				observed_timestamp: NOW_T * 1000,
				service_name: "",
				resource_attributes: {},
				instrumentation_scope: "",
				trace_id: "",
				span_id: "",
				trace_flags: 0,
				// No time: arrival.
				timestamp: NOW_T * 1000,
				metric_name: "unset.time",
				metric_type: "gauge",
				value: 1,
				count: 1,
				histogram_bounds: [],
				histogram_counts: [],
				unit: "",
				aggregation_temporality: "",
				is_monotonic: false,
				attributes: {},
			},
		]);
		expect(rows[0]?.uuid).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
		);
		// Every point its own series here, but for none: each label set differs.
		expect(new Set(rows.map((row) => row.series_fingerprint)).size).toBe(7);
	});

	it("flattens an exponential histogram's buckets as `flatten_exponential_buckets` does", () => {
		expect(exponentialBuckets(0, 0n, { offset: 1, bucketCounts: [5n, 6n] }, null)).toEqual({
			bounds: [2, 4],
			counts: [5n, 6n],
		});
		expect(exponentialBuckets(-1, 1n, null, { offset: 0, bucketCounts: [2n] })).toEqual({
			bounds: [0, -1],
			counts: [1n, 2n],
		});
	});

	it("counts each attribute in the rollup: the metric's, the resource's, and each series' keys", () => {
		const { rows } = metricRows(decodeMetrics(official()), "proj", NOW_T);
		const rollup = metricAttributeRows(rows);
		const hour = Date.parse("2025-12-16T09:00:00Z");
		const of = (type: string, key: string, metric = "queue.depth") =>
			rollup
				.filter(
					(r) => r.attribute_type === type && r.attribute_key === key && r.metric_name === metric,
				)
				.map((r) => [r.attribute_value, r.attribute_count, r.time_bucket, r.last_seen]);
		expect(of("metric", "queue")).toEqual([
			["jobs", 1, hour, 1765875682139425],
			["mail", 1, hour, 1765875682139426],
		]);
		expect(of("resource", "deployment.count")).toEqual([["3", 2, hour, 1765875682139426]]);
		// The series' keys: the resource's value where set, `service_name` and `service.name` from the column.
		expect(of("series", "service_name")).toEqual([["web", 2, hour, 1765875682139426]]);
		expect(of("series", "service.name")).toEqual([["web", 2, hour, 1765875682139426]]);
		expect(of("series", "missing")).toEqual([["", 2, hour, 1765875682139426]]);
		expect(of("series", "service_name", "unset.time")).toEqual([
			["", 1, Math.floor(NOW_T / 3_600_000) * 3_600_000, NOW_T * 1000],
		]);
	});
});
