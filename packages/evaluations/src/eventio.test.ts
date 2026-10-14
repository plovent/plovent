/**
 * What a run reads of the event it evaluates, held to PostHog's tests at
 * `019dfc5109`: `TestExtractEventTools` of
 * `posthog/temporal/ai_observability/test_run_evaluation.py` (2 of 2).
 *
 * PostHog has no test of `extract_event_io` itself: its judge, Hog,
 * sentiment and trace tests reach it through their activities, and are
 * ported with those. plovent's own, below, pin the rules
 * `evaluation_event_io.py` writes: a generation's fallbacks taken as
 * Python's `or` takes them, past an empty string, list or dict, zero or
 * false; the last fallback taken as `dict.get` answers it, a null kept and
 * a missing key an empty string; and any other event read from its states
 * alone. Each expected value is what PostHog's function returns for the
 * same input under CPython 3.14.7, the version PostHog pins.
 */

import { describe, expect, it } from "vitest";
import { extractEventIo, extractEventTools } from "./eventio.ts";

describe("TestExtractEventTools", () => {
	it("test_returns_tools_when_property_present", () => {
		const properties = {
			$ai_tools: [
				{ type: "function", function: { name: "send_email", description: "Send email" } },
			],
		};
		const tools = extractEventTools(properties);
		expect(tools).not.toBeNull();
		expect(Array.isArray(tools)).toBe(true);
		expect((tools as { function: { name: string } }[])[0]?.function.name).toBe("send_email");
	});

	it("test_returns_none_when_property_missing", () => {
		expect(extractEventTools({})).toBeNull();
	});
});

describe("extract_event_io (plovent's own)", () => {
	const full = {
		$ai_input: "in",
		$ai_input_state: "state-in",
		$ai_output_choices: "choices",
		$ai_output: "out",
		$ai_output_state: "state-out",
	};

	it("reads a generation's input, and its choices before its output and output state", () => {
		expect(extractEventIo("$ai_generation", full)).toEqual({
			input_raw: "in",
			output_raw: "choices",
		});
	});

	it.each<[string, unknown]>([
		["an empty string", ""],
		["an empty list", []],
		["an empty dict", {}],
		["null", null],
		["zero", 0],
		["false", false],
	])("passes over %s as Python's or does", (_name, empty) => {
		const properties = { $ai_input: empty, $ai_input_state: "state-in" };
		expect(extractEventIo("$ai_generation", properties).input_raw).toBe("state-in");
	});

	it("passes over empty choices to the output, and an empty output to its state", () => {
		expect(
			extractEventIo("$ai_generation", {
				$ai_output_choices: [],
				$ai_output: "out",
				$ai_output_state: "state-out",
			}),
		).toEqual({ input_raw: "", output_raw: "out" });
		expect(
			extractEventIo("$ai_generation", {
				$ai_output_choices: [],
				$ai_output: "",
				$ai_output_state: "state-out",
			}),
		).toEqual({ input_raw: "", output_raw: "state-out" });
	});

	it("takes the last fallback as dict.get answers it: a missing key is empty, a held one kept", () => {
		expect(extractEventIo("$ai_generation", {})).toEqual({ input_raw: "", output_raw: "" });
		expect(
			extractEventIo("$ai_generation", { $ai_input_state: null, $ai_output_state: null }),
		).toEqual({ input_raw: null, output_raw: null });
		expect(
			extractEventIo("$ai_generation", { $ai_input: "", $ai_input_state: [], $ai_output_state: 0 }),
		).toEqual({ input_raw: [], output_raw: 0 });
	});

	it("reads any other event's states alone, whatever else it holds", () => {
		expect(
			extractEventIo("$ai_span", { $ai_input: "in", $ai_output_choices: "c", $ai_output: "out" }),
		).toEqual({ input_raw: "", output_raw: "" });
		expect(
			extractEventIo("$ai_span", {
				$ai_input: "in",
				$ai_output: "out",
				$ai_input_state: [],
				$ai_output_state: { k: 1 },
			}),
		).toEqual({ input_raw: [], output_raw: { k: 1 } });
	});

	it.each(["$ai_embedding", "$ai_trace", "$AI_GENERATION"])(
		"reads only a $ai_generation's messages: %s reads its states",
		(eventType) => {
			expect(extractEventIo(eventType, full)).toEqual({
				input_raw: "state-in",
				output_raw: "state-out",
			});
		},
	);

	it("returns a tool catalog held as null as null, and any other as it is", () => {
		expect(extractEventTools({ $ai_tools: null })).toBeNull();
		expect(extractEventTools({ $ai_tools: "x" })).toBe("x");
	});
});
