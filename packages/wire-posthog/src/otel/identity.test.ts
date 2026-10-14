/**
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f: the tests of
 * rust/capture/src/otel/identity.rs.
 */

import { describe, expect, it } from "vitest";
import { extractDistinctIdForSpan, requestFallbackDistinctId } from "./identity.ts";
import type { KeyValue, Resource } from "./model.ts";
import { int, kv, str } from "./test-encoder.ts";

const stringKv = (key: string, value: string): KeyValue => kv(key, str(value));
const resourceWith = (attributes: KeyValue[]): Resource => ({ attributes });

describe("extract_distinct_id_for_span", () => {
	it("test_span_metadata_distinct_id_wins_over_resource", () => {
		const span = [stringKv("ai.telemetry.metadata.posthog_distinct_id", "span-user")];
		const resource = resourceWith([stringKv("posthog.distinct_id", "resource-user")]);
		expect(extractDistinctIdForSpan(span, resource, "fallback")).toBe("span-user");
	});

	it("test_span_runtime_context_distinct_id_wins_over_resource", () => {
		const span = [stringKv("ai.settings.context.posthog_distinct_id", "span-user")];
		const resource = resourceWith([stringKv("posthog.distinct_id", "resource-user")]);
		expect(extractDistinctIdForSpan(span, resource, "fallback")).toBe("span-user");
	});

	// Not in PostHog's tests: the order of the first two keys.
	it("telemetry metadata wins over runtime context", () => {
		const span = [
			stringKv("ai.settings.context.posthog_distinct_id", "context-user"),
			stringKv("ai.telemetry.metadata.posthog_distinct_id", "metadata-user"),
		];
		expect(extractDistinctIdForSpan(span, null, "fallback")).toBe("metadata-user");
	});

	it("test_span_posthog_distinct_id_wins_over_user_id", () => {
		const span = [
			stringKv("user.id", "user-id-value"),
			stringKv("posthog.distinct_id", "posthog-id-value"),
		];
		expect(extractDistinctIdForSpan(span, null, "fallback")).toBe("posthog-id-value");
	});

	it("test_ai_telemetry_metadata_wins_over_posthog_distinct_id", () => {
		const span = [
			stringKv("posthog.distinct_id", "explicit"),
			stringKv("ai.telemetry.metadata.posthog_distinct_id", "metadata"),
		];
		expect(extractDistinctIdForSpan(span, null, "fallback")).toBe("metadata");
	});

	it("test_falls_back_to_resource_when_no_span_attrs", () => {
		const resource = resourceWith([stringKv("posthog.distinct_id", "resource-user")]);
		expect(extractDistinctIdForSpan([], resource, "fallback")).toBe("resource-user");
	});

	it("test_resource_user_id_used_when_no_posthog_id", () => {
		const resource = resourceWith([stringKv("user.id", "user-id-value")]);
		expect(extractDistinctIdForSpan([], resource, "fallback")).toBe("user-id-value");
	});

	it("test_resource_posthog_distinct_id_wins_over_user_id", () => {
		const resource = resourceWith([
			stringKv("user.id", "user-id-value"),
			stringKv("posthog.distinct_id", "posthog-id-value"),
		]);
		expect(extractDistinctIdForSpan([], resource, "fallback")).toBe("posthog-id-value");
	});

	it("test_falls_back_when_no_attrs_present", () => {
		expect(extractDistinctIdForSpan([], null, "fallback-id")).toBe("fallback-id");
	});

	it("test_empty_span_value_falls_through_to_resource", () => {
		const span = [stringKv("posthog.distinct_id", "")];
		const resource = resourceWith([stringKv("posthog.distinct_id", "resource-user")]);
		expect(extractDistinctIdForSpan(span, resource, "fallback")).toBe("resource-user");
	});

	it("test_empty_resource_value_falls_through_to_fallback", () => {
		const resource = resourceWith([stringKv("posthog.distinct_id", ""), stringKv("user.id", "")]);
		expect(extractDistinctIdForSpan([], resource, "fallback-id")).toBe("fallback-id");
	});

	it("test_non_string_span_value_is_ignored", () => {
		const span = [kv("ai.telemetry.metadata.posthog_distinct_id", int(42))];
		expect(extractDistinctIdForSpan(span, null, "fallback")).toBe("fallback");
	});

	it("test_request_fallback_distinct_id_is_uuid", () => {
		expect(requestFallbackDistinctId()).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
		);
	});
});
