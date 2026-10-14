/**
 * Line numbers in the generation and trace text, held to PostHog's tests at
 * `019dfc5109`: `test_line_numbers.py`'s `TestLineNumbersInGeneration` and
 * `TestLineNumbersInTrace`
 * (`products/ai_observability/backend/text_repr/formatters/test/`), the 4
 * cases `textsampling.test.ts` left for the formatters; its
 * `TestAddLineNumbers` is there.
 */

import { describe, expect, it } from "vitest";
import { formatGenerationTextRepr } from "./event.ts";
import { formatTraceTextRepr } from "./trace.ts";

describe("TestLineNumbersInGeneration", () => {
	const event = {
		properties: {
			$ai_input: [{ role: "user", content: "Hello" }],
			$ai_output_choices: [{ message: { role: "assistant", content: "Hi there!" } }],
		},
	};

	it("test_generation_with_line_numbers", () => {
		const lines = formatGenerationTextRepr(event, { include_line_numbers: true }).split("\n");
		expect(lines[0]).toMatch(/^L/);
		expect(lines[0]).toContain(":");
		for (const line of lines) expect(line).toMatch(/^L/);
	});

	it("test_generation_without_line_numbers", () => {
		expect(formatGenerationTextRepr(event, { include_line_numbers: false })).not.toMatch(/^L1:/);
	});
});

describe("TestLineNumbersInTrace", () => {
	const trace = { id: "trace-1", properties: { $ai_span_name: "My Trace" } };

	it("test_trace_with_line_numbers", () => {
		const [result] = formatTraceTextRepr(trace, [], { include_line_numbers: true });
		const lines = result.split("\n");
		expect(lines[0]).toMatch(/^L/);
		expect(lines[0]).toContain(":");
		// The first line holds the trace's name.
		expect(lines[0]).toContain("MY TRACE");
	});

	it("test_trace_without_line_numbers", () => {
		const [result] = formatTraceTextRepr(trace, [], { include_line_numbers: false });
		expect(result).not.toMatch(/^L1:/);
		expect(result).toMatch(/^MY TRACE/);
	});
});
