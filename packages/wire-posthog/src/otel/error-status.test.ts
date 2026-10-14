/**
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f: the tests of
 * rust/capture/src/otel/error_status.rs, with the two PostHog PR #104841 adds
 * at its head a8cd6edcadc3792704064dc0825a4474cceddb86. The PR is open, so
 * they are ahead of its merge.
 */

import { describe, expect, it } from "vitest";
import { attributesToMap } from "./attributes.ts";
import { applyErrorStatusProperties } from "./error-status.ts";
import { emptySpan, type KeyValue, type Span, STATUS_CODE_ERROR } from "./model.ts";
import { int, kv, str } from "./test-encoder.ts";

const STATUS_CODE_OK = 1;

const MISSING_ERROR_MESSAGE =
	"Span reported an error without a message. Record an exception event, or set exception.message on the span.";

function makeSpan(attributes: KeyValue[]): Span {
	return { ...emptySpan(), attributes };
}

describe("apply_error_status_properties", () => {
	it("test_error_status_maps_exception_event", () => {
		const span = makeSpan([kv("http.response.status_code", int(429))]);
		span.status = { code: STATUS_CODE_ERROR, message: "rate limited" };
		span.events = [
			{
				name: "exception",
				attributes: [
					kv("exception.type", str("RateLimitError")),
					kv("exception.message", str("Too many requests")),
				],
			},
		];
		const properties = attributesToMap(span.attributes);

		applyErrorStatusProperties(span, properties);

		expect(properties.$ai_is_error).toBe(true);
		expect(properties.$ai_error).toBe("RateLimitError: Too many requests");
		expect(properties.$ai_http_status).toBe(429);
	});

	it("test_error_status_falls_back_to_status_message_and_500", () => {
		const span = makeSpan([]);
		span.status = { code: STATUS_CODE_ERROR, message: "provider failed" };
		const properties: Record<string, unknown> = {};

		applyErrorStatusProperties(span, properties);

		expect(properties.$ai_is_error).toBe(true);
		expect(properties.$ai_error).toBe("provider failed");
		expect(properties.$ai_http_status).toBe(500);
	});

	it.each([
		[
			[
				kv("exception.type", str("ToolExecutionError")),
				kv("exception.message", str("schema validation failed")),
			],
			"",
			"ToolExecutionError: schema validation failed",
		],
		[
			[kv("error.message", str("upstream refused the request"))],
			"",
			"upstream refused the request",
		],
		[[kv("exception.message", str("context window exceeded"))], "Error", "context window exceeded"],
		[[], "", MISSING_ERROR_MESSAGE],
	])(
		"test_error_status_reads_error_details_from_span_attributes: %#",
		(attributes, message, expected) => {
			const span = makeSpan(attributes);
			span.status = { code: STATUS_CODE_ERROR, message };
			const properties = attributesToMap(span.attributes);

			applyErrorStatusProperties(span, properties);

			expect(properties.$ai_error).toBe(expected);
		},
	);

	it("test_error_status_ignores_error_details_from_resource_attributes", () => {
		const span = makeSpan([]);
		span.status = { code: STATUS_CODE_ERROR, message: "provider failed" };
		const properties: Record<string, unknown> = {
			"exception.message": "an unrelated resource level failure",
		};

		applyErrorStatusProperties(span, properties);

		expect(properties.$ai_error).toBe("provider failed");
	});

	// Not in PostHog's tests: the exception event still comes first, and is
	// read for `error.*` as the span is.
	it("prefers the exception event to the span's attributes, and reads error.* on it", () => {
		const span = makeSpan([kv("exception.message", str("from the span"))]);
		span.status = { code: STATUS_CODE_ERROR, message: "" };
		span.events = [
			{
				name: "exception",
				attributes: [kv("error.type", str("Timeout")), kv("error.message", str("from the event"))],
			},
		];
		const properties = attributesToMap(span.attributes);

		applyErrorStatusProperties(span, properties);

		expect(properties.$ai_error).toBe("Timeout: from the event");
	});

	it("test_error_status_recovers_http_status_from_error_message", () => {
		const span = makeSpan([]);
		span.status = { code: STATUS_CODE_ERROR, message: "Status code: 429" };
		span.events = [
			{
				name: "exception",
				attributes: [kv("exception.message", str("Provider failed with HTTP 429"))],
			},
		];
		const properties: Record<string, unknown> = {};

		applyErrorStatusProperties(span, properties);

		expect(properties.$ai_is_error).toBe(true);
		expect(properties.$ai_http_status).toBe(429);
	});

	it("test_error_status_ignores_ambiguous_numbers_in_error_message", () => {
		const span = makeSpan([]);
		span.status = { code: STATUS_CODE_ERROR, message: "status of 200 records is unknown" };
		span.events = [
			{
				name: "exception",
				attributes: [
					kv("exception.message", str("request to https://example.com/items/404 failed")),
				],
			},
		];
		const properties: Record<string, unknown> = {};

		applyErrorStatusProperties(span, properties);

		expect(properties.$ai_is_error).toBe(true);
		expect(properties.$ai_http_status).toBe(500);
	});

	// Not in PostHog's tests: a status is three digits, not the start of a longer number.
	it("does not read a status out of a longer number", () => {
		const span = makeSpan([]);
		span.status = { code: STATUS_CODE_ERROR, message: "status_code: 4290" };
		const properties: Record<string, unknown> = {};

		applyErrorStatusProperties(span, properties);

		expect(properties.$ai_http_status).toBe(500);
	});

	it("test_ok_status_does_not_mark_error", () => {
		const span = makeSpan([]);
		span.status = { code: STATUS_CODE_OK, message: "" };
		span.events = [
			{ name: "exception", attributes: [kv("exception.message", str("not a span failure"))] },
		];
		const properties: Record<string, unknown> = {};

		applyErrorStatusProperties(span, properties);

		expect(properties).not.toHaveProperty("$ai_is_error");
		expect(properties).not.toHaveProperty("$ai_error");
		expect(properties).not.toHaveProperty("$ai_http_status");
	});

	it("test_error_status_preserves_explicit_error_attributes", () => {
		const span = makeSpan([]);
		span.status = { code: STATUS_CODE_ERROR, message: "provider failed" };
		const properties: Record<string, unknown> = {
			$ai_error: "custom",
			$ai_is_error: false,
			$ai_http_status: 418,
		};

		applyErrorStatusProperties(span, properties);

		expect(properties.$ai_is_error).toBe(true);
		expect(properties.$ai_error).toBe("custom");
		expect(properties.$ai_http_status).toBe(418);
	});
});
