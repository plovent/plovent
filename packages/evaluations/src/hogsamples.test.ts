/**
 * Hog samples, held to PostHog's tests of the AI assistant's tool that
 * tries Hog code on recent data, at `019dfc5109`
 * (`products/ai_observability/backend/tools/test_run_hog_eval.py`): the 14
 * of its 18 cases that pin the run over a sample or the text it is written
 * as — `test_numeric_preview_preserves_zero_and_enforces_bounds`,
 * `test_compilation_and_execution` (5), `test_no_events_found`,
 * `test_runtime_error_handling`, `test_result_formatting_includes_previews`,
 * `test_null_return_shows_na`, `test_runtime_error_shows_error_not_na`,
 * `test_ai_metric_event_type` and `test_target_evaluates_whole_units` (2).
 * Each test is named after PostHog's, a parameterized one's rows after their
 * names.
 *
 * The tool itself is PostHog's assistant's (a `MaxTool`, from its
 * proprietary `ee` package, which was not read), so what each case calls is
 * what the tool's `_arun_impl` does once it has its events: its output
 * config defaulted (a boolean preview allows N/A) and checked by
 * `validateEvaluationConfigs`, the code compiled, and the sampled events
 * run and written (`generationSamplesText`, `unitSamplesText`). A case's
 * mocked query result is the events it answers.
 *
 * Left out, as the tool's plumbing: its arguments' schema
 * (`test_run_hog_eval_args_reject_unknown_target`), its compile message
 * (`test_compilation_error`), its query of `ai_events` and the heavy columns
 * merged back from it (`test_query_targets_ai_events`,
 * `test_heavy_column_remerge_from_ai_events`: here a generation reaches a
 * run with its properties whole), and, of `test_target_evaluates_whole_units`,
 * the window and user it hands the trace and session samplers.
 *
 * Then plovent's own: a sample as the `test_hog` endpoint answers it, which
 * PostHog's API tests reach only through its query (API.md's tests port
 * those), and the previews' 200 code points and order.
 */

import { describe, expect, it } from "vitest";
import { compileEvaluationHog } from "./compile.ts";
import { validateEvaluationConfigs } from "./configs.ts";
import type { HogEventData, HogUnitTrace } from "./hog.ts";
import {
	formatHogSample,
	generationHogSample,
	generationSamplesText,
	type HogTestSample,
	sessionHogSample,
	traceHogSample,
	unitSamplesText,
} from "./hogsamples.ts";

const EVENT_TIMESTAMP = "2026-07-20T12:34:56Z";

/** PostHog's `_make_event`: a sampled row, as the event it is read into. */
function makeEvent(
	aiInput: unknown = [{ role: "user", content: "Hello" }],
	aiOutputChoices: unknown = [{ message: { role: "assistant", content: "Hi there!" } }],
	eventType = "$ai_generation",
): HogEventData {
	return {
		uuid: crypto.randomUUID(),
		event: eventType,
		properties: {
			$ai_input: aiInput,
			$ai_output_choices: aiOutputChoices,
			$ai_model: "gpt-4",
		},
		distinct_id: "test-user",
		timestamp: EVENT_TIMESTAMP,
	};
}

interface ToolArgs {
	source: string;
	output_type?: "boolean" | "numeric" | "categorical";
	output_config?: Record<string, unknown>;
}

/** What the tool's `_arun_impl` does with the events its query answers. */
function runTool(args: ToolArgs, events: HogEventData[]): string {
	const outputType = args.output_type ?? "boolean";
	const [, outputConfig] = validateEvaluationConfigs(
		"hog",
		outputType,
		{ source: args.source },
		{ allows_na: outputType === "boolean", ...args.output_config },
	);
	return generationSamplesText(compileEvaluationHog(args.source), events, {
		allowsNa: outputConfig.allows_na === true,
		outputType,
		outputConfig,
	});
}

describe("TestRunHogEvalTestTool", () => {
	it("test_numeric_preview_preserves_zero_and_enforces_bounds", () => {
		const events = [makeEvent()];
		let result = runTool(
			{ source: "return 0;", output_type: "numeric", output_config: { min: 0, max: 10 } },
			events,
		);
		expect(result).toContain("Result: 0.0");
		result = runTool(
			{ source: "return 11;", output_type: "numeric", output_config: { min: 0, max: 10 } },
			events,
		);
		expect(result).toContain("Result: ERROR");
		for (const [allowsNa, expected] of [
			[false, "ERROR"],
			[true, "N/A"],
		] as const) {
			result = runTool(
				{ source: "return null;", output_type: "numeric", output_config: { allows_na: allowsNa } },
				events,
			);
			expect(result).toContain(`Result: ${expected}`);
		}
	});

	it.each([
		["valid_return_true", "return true;", true],
		["valid_return_false", "return false;", false],
		["with_print", "print('checking'); return true;", true],
		["length_check", "return length(output) > 0;", true],
		["shared_timestamp", `return evaluation_events.1.timestamp == '${EVENT_TIMESTAMP}';`, true],
	])("test_compilation_and_execution[%s]", (_name, source, expectedVerdict) => {
		const result = runTool({ source }, [makeEvent()]);

		if (expectedVerdict) expect(result).toContain("Result: true");
		else expect(result).toContain("Result: false");
	});

	it("test_no_events_found", () => {
		const result = runTool({ source: "return true;" }, []);

		expect(result).toContain("No recent AI events");
	});

	it("test_runtime_error_handling", () => {
		const result = runTool({ source: "return properties.nonexistent.nested;" }, [makeEvent()]);

		expect(result).toContain("Event");
	});

	it("test_result_formatting_includes_previews", () => {
		const events = [
			makeEvent(
				[{ role: "user", content: "What is PostHog?" }],
				[{ message: { role: "assistant", content: "PostHog is analytics." } }],
			),
		];

		const result = runTool({ source: "return true;" }, events);

		expect(result).toContain("Input:");
		expect(result).toContain("Output:");
		expect(result).toContain("Result: true");
	});

	it("test_null_return_shows_na", () => {
		const result = runTool({ source: "return null;" }, [makeEvent()]);

		expect(result).toContain("N/A");
		expect(result).not.toContain("ERROR");
	});

	it("test_runtime_error_shows_error_not_na", () => {
		const result = runTool({ source: "return 42;" }, [makeEvent()]);

		expect(result).toContain("Result: ERROR");
		expect(result).not.toContain("Result: N/A");
	});

	it("test_ai_metric_event_type", () => {
		const event: HogEventData = {
			uuid: crypto.randomUUID(),
			event: "$ai_metric",
			properties: { $ai_input_state: "some input", $ai_output_state: "some output" },
			distinct_id: "test-user",
			timestamp: EVENT_TIMESTAMP,
		};

		const result = runTool({ source: "return true;" }, [event]);

		expect(result).toContain("Result: true");
		expect(result).toContain("$ai_metric");
	});

	it.each(["trace", "session"] as const)("test_target_evaluates_whole_units[%s]", (target) => {
		// PostHog's `TraceHogTestResult` or `SessionHogTestResult`, as the sampler answers it.
		const sample: HogTestSample = {
			sample_id: `${target}-1`,
			sample_type: target,
			event_uuid: null,
			trace_id: target === "trace" ? "trace-1" : null,
			input_preview: "hello",
			output_preview: "world",
			result: true,
			reasoning: "looks good",
			error: null,
		};

		const result = unitSamplesText(target, [sample], 120);

		expect(result).toContain(`${target === "trace" ? "Trace" : "Session"} ${target}-1`);
		expect(result).toContain("Result: true");
	});
});

describe("hog samples (plovent's own)", () => {
	it("answers a generation as the test endpoint does: its uuid, trace and previews, the boolean", () => {
		const event: HogEventData = {
			uuid: "0190-a",
			event: "$ai_generation",
			properties: { $ai_input: "What is 2+2?", $ai_output: "4", $ai_trace_id: 42 },
			timestamp: EVENT_TIMESTAMP,
		};
		const sample = generationHogSample(
			compileEvaluationHog(
				`return evaluation_events.1.output_text == '4' and evaluation_events.1.timestamp == '${EVENT_TIMESTAMP}'`,
			),
			event,
			{ allowsNa: false },
		);

		expect(sample).toStrictEqual({
			sample_id: "0190-a",
			sample_type: "generation",
			event_uuid: "0190-a",
			trace_id: "42",
			input_preview: "What is 2+2?",
			output_preview: "4",
			result: true,
			reasoning: "",
			error: null,
		});
	});

	it("answers a numeric score as a score, not a boolean, and categories as keys", () => {
		const event = makeEvent();
		const numeric = generationHogSample(compileEvaluationHog("return 0;"), event, {
			allowsNa: false,
			outputType: "numeric",
			outputConfig: { min: 0 },
		});
		expect(numeric).toMatchObject({ score: 0, result: null, error: null });
		expect(Object.hasOwn(numeric, "categories")).toBe(false);

		const categorical = generationHogSample(compileEvaluationHog("return []"), event, {
			allowsNa: false,
			outputType: "categorical",
			outputConfig: {
				options: [{ key: "resolved", label: "Resolved" }],
				selection_mode: "multiple",
			},
		});
		expect(categorical).toMatchObject({ categories: [], result: null, error: null });
		expect(Object.hasOwn(categorical, "score")).toBe(false);
		expect(formatHogSample("Event", "e", categorical)).toContain("  Result: []");
	});

	it("previews 200 code points, never half an emoji", () => {
		const text = "😀".repeat(300);
		const sample = generationHogSample(
			compileEvaluationHog("return true"),
			{ uuid: "u", event: "$ai_generation", properties: { $ai_input: text, $ai_output: text } },
			{ allowsNa: false },
		);

		expect(sample.input_preview).toBe("😀".repeat(200));
		expect(sample.output_preview).toBe("😀".repeat(200));
	});

	const unitTrace = (inputs: [string, string][]): HogUnitTrace => ({
		total_cost: null,
		total_latency: 2,
		events: inputs.map(([input, output], index) => ({
			uuid: `e-${index}`,
			event: "$ai_generation",
			timestamp: EVENT_TIMESTAMP,
			properties: { $ai_input: input, $ai_output: output },
		})),
	});

	it("previews a trace by its first input and its last output, over the trace's globals", () => {
		const trace = unitTrace([
			["", ""],
			["first", "one"],
			["second", ""],
		]);
		const sample = traceHogSample(
			compileEvaluationHog("return target.type == 'trace' and length(evaluation_events) == 3"),
			trace,
			"trace-1",
			{ allowsNa: false },
		);

		expect(sample).toMatchObject({
			sample_id: "trace-1",
			sample_type: "trace",
			event_uuid: null,
			trace_id: "trace-1",
			input_preview: "first",
			output_preview: "one",
			result: true,
			error: null,
		});
	});

	it("previews a session across its traces in order, over the session's globals", () => {
		const traces = [
			unitTrace([["opening", "first answer"]]),
			unitTrace([["later", "closing answer"]]),
		];
		const sample = sessionHogSample(
			compileEvaluationHog("return target.type == 'session' and target.total_latency_seconds == 4"),
			traces,
			"session-1",
			{ allowsNa: false },
		);

		expect(sample).toMatchObject({
			sample_id: "session-1",
			sample_type: "session",
			event_uuid: null,
			trace_id: null,
			input_preview: "opening",
			output_preview: "closing answer",
			result: true,
		});
	});

	it("writes a sample's result, an error over everything, with what it printed", () => {
		const base = { input_preview: "in", output_preview: "out", reasoning: "", error: null };
		expect(formatHogSample("Trace", "t", { ...base, result: null, score: 0.5 })[3]).toBe(
			"  Result: 0.5",
		);
		expect(formatHogSample("Trace", "t", { ...base, result: false })[3]).toBe("  Result: false");
		expect(
			formatHogSample("Event", "e", {
				...base,
				result: true,
				reasoning: "why",
				error: "Runtime error: x",
			}),
		).toStrictEqual([
			"Event e:",
			"  Input:  in",
			"  Output: out",
			"  Result: ERROR",
			"  Reasoning: why",
			"  Error: Runtime error: x",
			"",
		]);
	});

	it("says no session was quiet for the period asked", () => {
		expect(unitSamplesText("session", [], 120)).toBe(
			"No sessions have been quiet for 120 seconds in the last 7 days. Shorten the quiet period, or ingest $ai_generation events carrying $ai_session_id.",
		);
		expect(unitSamplesText("trace", [])).toContain("No recent AI traces found in the last 7 days");
	});
});
