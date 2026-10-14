/**
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 938cae8f0d403267592e654158ea34577669c714: the trace property cases of
 * nodejs/src/ingestion/pipelines/ai/process-ai-event.test.ts, its
 * `normalizeTraceProperties()` and `processAiEvent() trace normalization`
 * blocks, each `it` named as PostHog names it. `processAiEvent` is
 * `withAiProcessed`, which gives back a copy; its logger is the console.
 */

import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import type { Properties } from "./cost-utils.ts";
import { withAiProcessed } from "./index.ts";
import { normalizeTraceProperties } from "./trace-properties.ts";

/** The runtime's console, which this package's types do not name. */
const host = globalThis as unknown as { console: { warn(message: string): void } };
let warn: MockInstance<(message: string) => void>;
beforeEach(() => {
	warn = vi.spyOn(host.console, "warn").mockImplementation(() => {});
});
afterEach(() => {
	warn.mockRestore();
});

const span = (properties: Properties) => ({ event: "$ai_span", properties });

/** `processAiEvent`'s properties after: `withAiProcessed`'s copy's. */
const processed = (event: string, properties: Properties): Properties =>
	withAiProcessed({ event, properties }).properties;

describe("normalizeTraceProperties()", () => {
	it("logs warning for invalid trace property types", () => {
		const event = span({
			$ai_trace_id: { invalid: "object" },
			$ai_parent_id: ["invalid", "array"],
		});

		normalizeTraceProperties(event.properties);

		expect(warn).toHaveBeenCalledWith("Unexpected type for trace property $ai_trace_id: object");
		expect(warn).toHaveBeenCalledWith("Unexpected type for trace property $ai_parent_id: object");
	});

	it("handles BigInt trace properties", () => {
		const event = span({
			$ai_trace_id: BigInt("12345678901234567890"),
			$ai_parent_id: BigInt(123),
		});
		const result = normalizeTraceProperties(event.properties);
		expect(result.$ai_trace_id).toBe("12345678901234567890");
		expect(result.$ai_parent_id).toBe("123");
	});

	it("converts numeric trace_id to string", () => {
		const result = normalizeTraceProperties({ $ai_trace_id: 12345, $ai_parent_id: 67890 });
		expect(result.$ai_trace_id).toBe("12345");
		expect(result.$ai_parent_id).toBe("67890");
	});

	it("preserves string trace_id", () => {
		const result = normalizeTraceProperties({ $ai_trace_id: "abc-123", $ai_parent_id: "def-456" });
		expect(result.$ai_trace_id).toBe("abc-123");
		expect(result.$ai_parent_id).toBe("def-456");
	});

	it("handles null and undefined values", () => {
		const result = normalizeTraceProperties({ $ai_trace_id: null, $ai_parent_id: undefined });
		expect(result.$ai_trace_id).toBe(null);
		expect(result.$ai_parent_id).toBe(undefined);
	});

	it("normalizes span_id and generation_id", () => {
		const result = normalizeTraceProperties({ $ai_span_id: 111, $ai_generation_id: 222 });
		expect(result.$ai_span_id).toBe("111");
		expect(result.$ai_generation_id).toBe("222");
	});

	it("handles boolean trace IDs", () => {
		const result = normalizeTraceProperties({ $ai_trace_id: true, $ai_parent_id: false });
		expect(result.$ai_trace_id).toBe("true");
		expect(result.$ai_parent_id).toBe("false");
	});

	it("sets arrays to undefined", () => {
		const result = normalizeTraceProperties({
			$ai_trace_id: [1, 2, 3],
			$ai_parent_id: ["a", "b", "c"],
		});
		expect(result.$ai_trace_id).toBe(undefined);
		expect(result.$ai_parent_id).toBe(undefined);
	});

	it("sets objects to undefined", () => {
		const result = normalizeTraceProperties({
			$ai_trace_id: { id: 123, type: "trace" },
			$ai_parent_id: { nested: { value: 456 } },
		});
		expect(result.$ai_trace_id).toBe(undefined);
		expect(result.$ai_parent_id).toBe(undefined);
	});

	it("handles mixed valid and invalid types", () => {
		const result = normalizeTraceProperties({
			$ai_trace_id: 123,
			$ai_parent_id: "string-id",
			$ai_span_id: [1, 2],
			$ai_generation_id: { id: "gen" },
		});
		expect(result.$ai_trace_id).toBe("123");
		expect(result.$ai_parent_id).toBe("string-id");
		expect(result.$ai_span_id).toBe(undefined);
		expect(result.$ai_generation_id).toBe(undefined);
	});
});

describe("processAiEvent() trace normalization", () => {
	it("normalizes trace properties for all AI event types", () => {
		const eventTypes = [
			"$ai_generation",
			"$ai_embedding",
			"$ai_span",
			"$ai_trace",
			"$ai_metric",
			"$ai_feedback",
		];
		for (const eventType of eventTypes) {
			const result = processed(eventType, {
				$ai_trace_id: 123,
				$ai_parent_id: 456,
				$ai_model: "testing_model",
				$ai_input_tokens: 100,
				$ai_output_tokens: 50,
			});
			expect(result.$ai_trace_id).toBe("123");
			expect(result.$ai_parent_id).toBe("456");
		}
	});

	it("normalizes trace properties even for non-cost events", () => {
		const result = processed("$ai_metric", {
			$ai_trace_id: 999,
			$ai_metric_name: "test_metric",
			$ai_metric_value: 42,
		});
		expect(result.$ai_trace_id).toBe("999");
		// Should not have cost fields added
		expect(result.$ai_total_cost_usd).toBeUndefined();
	});

	it("normalizes trace properties on an unlisted $ai_* event without adding costs", () => {
		const result = processed("$ai_custom_step", {
			$ai_trace_id: 123,
			$ai_parent_id: 456,
			$ai_model: "gpt-4",
			$ai_input_tokens: 10,
		});
		expect(result.$ai_trace_id).toBe("123");
		expect(result.$ai_parent_id).toBe("456");
		expect(result.$ai_total_cost_usd).toBeUndefined();
	});

	it("does not normalize non-AI events", () => {
		const result = processed("$pageview", { $ai_trace_id: 123, $ai_parent_id: 456 });
		// Should not be normalized since it's not an AI event
		expect(result.$ai_trace_id).toBe(123);
		expect(result.$ai_parent_id).toBe(456);
	});
});

// The package's own: the event handed in is the caller's, and a replay of it
// must store the same row.
describe("withAiProcessed()", () => {
	it("gives back a copy, leaving the event handed in as it was", () => {
		const wire = { event: "$ai_span", properties: { $ai_trace_id: 7 } };
		const copy = withAiProcessed(wire);
		expect(copy.properties.$ai_trace_id).toBe("7");
		expect(wire.properties.$ai_trace_id).toBe(7);
	});

	it("writes a generation's tools called, after its costs", () => {
		const result = processed("$ai_generation", {
			$ai_output_choices: [
				{ message: { tool_calls: [{ type: "function", function: { name: "get_weather" } }] } },
			],
		});
		expect(result).toMatchObject({
			$ai_tools_called: "get_weather",
			$ai_tool_call_count: 1,
		});
	});
});
