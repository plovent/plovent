/**
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f: the tests of
 * rust/capture/src/otel/fan_out.rs.
 */

import { describe, expect, it } from "vitest";
import { anyValueToJson, attributesToMap } from "./attributes.ts";
import { expandIntoEvents, nanosToMillis } from "./fan-out.ts";
import type { ExportTraceServiceRequest, KeyValue } from "./model.ts";
import { bool, bytesOf, dbl, int, kv, makeSpan, requestOf, str } from "./test-encoder.ts";

const NONE = new Uint8Array(0);

function firstProps(request: ExportTraceServiceRequest, fallback = "user") {
	const [event] = expandIntoEvents(request, fallback);
	if (!event) throw new Error("no event");
	return event.properties;
}

function makeMinimalRequest(
	extraResourceAttrs: KeyValue[],
	extraSpanAttrs: KeyValue[],
): ExportTraceServiceRequest {
	return requestOf(
		[
			makeSpan(bytesOf(16, 0), bytesOf(8, 0), NONE, 0n, [
				kv("gen_ai.request.model", str("gpt-4")),
				...extraSpanAttrs,
			]),
		],
		extraResourceAttrs,
	);
}

describe("fan_out", () => {
	it("test_any_value_to_json", () => {
		expect(anyValueToJson(str("hello"))).toBe("hello");
		expect(anyValueToJson(bool(true))).toBe(true);
		expect(anyValueToJson(int(42))).toBe(42);
		expect(anyValueToJson({ kind: "bytes", value: Uint8Array.from([0xab, 0xcd]) })).toBe("abcd");
		expect(typeof anyValueToJson(dbl(1.23))).toBe("number");
	});

	it("test_attributes_to_map", () => {
		const map = attributesToMap([kv("key1", str("val1")), kv("key2", int(42))]);
		expect(map.key1).toBe("val1");
		expect(map.key2).toBe(42);
	});

	it("test_attributes_to_map_skips_missing_values", () => {
		expect(attributesToMap([kv("empty", null)])).toEqual({});
	});

	it("test_nanos_to_datetime_valid", () => {
		expect(new Date(nanosToMillis(1_704_067_200_000_000_000n) ?? 0).toISOString()).toBe(
			"2024-01-01T00:00:00.000Z",
		);
	});

	it("test_nanos_to_datetime_zero", () => {
		expect(nanosToMillis(0n)).toBeNull();
	});

	it("test_expand_single_span", () => {
		const request = requestOf(
			[
				makeSpan(
					Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]),
					Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]),
					NONE,
					1_704_067_200_000_000_000n,
					[kv("gen_ai.operation.name", str("chat"))],
					{ endTimeUnixNano: 1_704_067_201_500_000_000n, name: "chat gpt-4" },
				),
			],
			[kv("service.name", str("test-svc"))],
		);

		const events = expandIntoEvents(request, "user-1");
		expect(events).toHaveLength(1);

		const [event] = events;
		expect(event?.event_name).toBe("$ai_generation");
		expect(event?.distinct_id).toBe("user-1");
		expect(event?.properties).toMatchObject({
			$ai_trace_id: "0102030405060708090a0b0c0d0e0f10",
			$ai_span_id: "0102030405060708",
			$ai_ingestion_source: "otel",
			"service.name": "test-svc",
			$otel_span_name: "chat gpt-4",
			$otel_start_time_unix_nano: "1704067200000000000",
			$otel_end_time_unix_nano: "1704067201500000000",
		});
		expect(event?.timestamp).not.toBeNull();
	});

	it("test_expand_skips_irrelevant_spans", () => {
		const request = requestOf(
			[
				makeSpan(bytesOf(16, 1), bytesOf(8, 2), NONE, 1_704_067_200_000_000_000n, [
					kv("http.request.method", str("POST")),
				]),
			],
			[],
		);
		expect(expandIntoEvents(request, "user-1")).toEqual([]);
	});

	it("test_noisy_resource_attrs_are_filtered", () => {
		const props = firstProps(
			makeMinimalRequest(
				[
					kv("service.name", str("my-svc")),
					kv("host.name", str("my-host")),
					kv("process.pid", int(1234)),
					kv("user.id", str("user-123")),
					kv("posthog.ai.debug", str("true")),
				],
				[],
			),
		);
		expect(props["service.name"]).toBe("my-svc");
		expect(props).not.toHaveProperty("host.name");
		expect(props).not.toHaveProperty("process.pid");
		expect(props["user.id"]).toBe("user-123");
		expect(props["posthog.ai.debug"]).toBe("true");
	});

	it("test_parent_span_id_included_when_present", () => {
		const request = requestOf([
			makeSpan(bytesOf(16, 0), bytesOf(8, 0), Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]), 0n, [
				kv("gen_ai.request.model", str("gpt-4")),
			]),
		]);
		expect(firstProps(request).$ai_parent_id).toBe("0102030405060708");
	});

	it("test_parent_span_id_excluded_when_empty", () => {
		expect(firstProps(makeMinimalRequest([], []))).not.toHaveProperty("$ai_parent_id");
	});

	it("test_empty_request", () => {
		expect(expandIntoEvents({ resourceSpans: [] }, "user")).toEqual([]);
	});

	it("test_span_attribute_distinct_id_overrides_resource_and_fallback", () => {
		const request = requestOf(
			[
				makeSpan(bytesOf(16, 0), bytesOf(8, 0), NONE, 0n, [
					kv("ai.telemetry.metadata.posthog_distinct_id", str("span-user")),
					kv("gen_ai.request.model", str("gpt-4")),
				]),
			],
			[kv("posthog.distinct_id", str("resource-user"))],
		);
		expect(expandIntoEvents(request, "fallback")[0]?.distinct_id).toBe("span-user");
	});

	it("test_mixed_users_in_one_batch_get_independent_distinct_ids", () => {
		const spanFor = (spanId: number, user: string) =>
			makeSpan(bytesOf(16, 0), bytesOf(8, spanId), NONE, 0n, [
				kv("ai.telemetry.metadata.posthog_distinct_id", str(user)),
				kv("gen_ai.request.model", str("gpt-4")),
			]);
		const events = expandIntoEvents(
			requestOf([spanFor(1, "user-a"), spanFor(2, "user-b")]),
			"fallback",
		);
		expect(events.map((e) => e.distinct_id)).toEqual(["user-a", "user-b"]);
	});

	it("test_falls_back_to_resource_when_span_has_no_id", () => {
		const request = makeMinimalRequest([kv("posthog.distinct_id", str("resource-user"))], []);
		expect(expandIntoEvents(request, "fallback")[0]?.distinct_id).toBe("resource-user");
	});

	it("test_falls_back_to_request_fallback_when_no_attrs", () => {
		const request = requestOf([
			makeSpan(bytesOf(16, 0), bytesOf(8, 0), NONE, 0n, [kv("gen_ai.request.model", str("gpt-4"))]),
		]);
		expect(expandIntoEvents(request, "fallback-id")[0]?.distinct_id).toBe("fallback-id");
	});

	it.each([
		// Default: no attributes set; $geoip_disable defaults to true.
		["default_disabled", [], [], true],
		// Canonical $geoip_disable on span wins.
		["canonical_opt_in", [], [["$geoip_disable", false]], false],
		// posthog.geoip_disable alias on resource is copied into $geoip_disable.
		["alias_opt_in", [["posthog.geoip_disable", false]], [], false],
		// Both set: canonical wins, alias is consumed (not duplicated).
		[
			"canonical_wins_over_alias",
			[["posthog.geoip_disable", false]],
			[["$geoip_disable", true]],
			true,
		],
	] as [string, [string, boolean][], [string, boolean][], boolean][])(
		"test_geoip_default_behavior: %s",
		(_label, resourceAttrs, spanAttrs, expected) => {
			const toKv = ([key, value]: [string, boolean]) => kv(key, bool(value));
			const props = firstProps(makeMinimalRequest(resourceAttrs.map(toKv), spanAttrs.map(toKv)));
			expect(props.$geoip_disable).toBe(expected);
			// The alias is always consumed, so it never lands as a duplicate property.
			expect(props).not.toHaveProperty("posthog.geoip_disable");
		},
	);

	// Not in PostHog's tests: `properties.extend(span_attrs)` lets the span win.
	it("a span attribute wins over the resource's of the same name", () => {
		const props = firstProps(
			makeMinimalRequest([kv("service.name", str("resource"))], [kv("service.name", str("span"))]),
		);
		expect(props["service.name"]).toBe("span");
	});

	// Not in PostHog's tests: an attribute named __proto__ stays data.
	it("keeps an attribute named __proto__ as a property, not a prototype", () => {
		const props = firstProps(makeMinimalRequest([], [kv("__proto__", str("x"))]));
		expect(Object.getPrototypeOf(props)).toBe(Object.prototype);
		expect(Object.hasOwn(props, "__proto__")).toBe(true);
		const roundTripped = JSON.parse(JSON.stringify(props));
		expect(Object.getOwnPropertyDescriptor(roundTripped, "__proto__")?.value).toBe("x");
	});
});
