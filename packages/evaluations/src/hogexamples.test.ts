/**
 * The Hog evaluation examples the editor offers, held to PostHog's tests of
 * them at `019dfc5109`
 * (`products/ai_observability/backend/test_hog_eval_examples.py`, all 91 of
 * its cases): each of the 14 compiles, and answers a boolean without error
 * over a generation, a trace and a session, and each does what it says over
 * the outputs that once fooled it. Each test is named after PostHog's, a
 * parameterized one's rows after their labels or names.
 *
 * `fixtures/hogEvalExamples.json` is PostHog's
 * `products/ai_observability/frontend/evaluations/hogEvalExamples.json`,
 * byte for byte (MIT, PostHog Inc.; `LICENSES/posthog`), as PostHog shares
 * it between its editor and these tests. `compile_hog(source,
 * "destination")` is destinations' `compileDestinationCode`; a trace or
 * session PostHog builds as an `LLMTrace` is a `HogUnitTrace`, its
 * `totalCost` and `totalLatency` its `total_cost` and `total_latency`.
 *
 * The 2 MiB the diagnostic output must fit is Temporal's payload limit,
 * which PostHog's result crosses; plovent's crosses none, but the bound
 * stands for what an `$ai_evaluation` event carries, and is kept.
 */

import { compileDestinationCode } from "@plovent/destinations";
import { describe, expect, it } from "vitest";
import EXAMPLES from "./fixtures/hogEvalExamples.json" with { type: "json" };
import {
	buildSessionHogGlobals,
	buildTraceHogGlobals,
	executeHogEvalBytecode,
	type HogEventData,
	type HogUnitTrace,
	runHogEval,
} from "./hog.ts";
import { pythonJsonDumps } from "./python.ts";

const EXAMPLE_LABELS = EXAMPLES.map((example) => example.label);

function getSource(label: string): string {
	const example = EXAMPLES.find((candidate) => candidate.label === label);
	if (!example) throw new Error(`No example labelled ${label}`);
	return example.source;
}

const compile = (label: string) => compileDestinationCode(getSource(label));

interface MakeEvent {
	ai_input?: unknown;
	ai_output_choices?: unknown;
	ai_model?: unknown;
	ai_total_cost_usd?: number;
	ai_latency?: number;
}

/** PostHog's `_make_event`: a generation answering "What is PostHog?". */
function makeEvent(
	options: MakeEvent = {},
): HogEventData & { properties: Record<string, unknown> } {
	const aiInput = options.ai_input ?? [
		{ role: "system", content: "You are a helpful assistant." },
		{ role: "user", content: "What is PostHog?" },
	];
	const aiOutputChoices = options.ai_output_choices ?? [
		{
			message: {
				role: "assistant",
				content:
					"PostHog is an open-source product analytics platform that helps teams understand user behavior.",
			},
			index: 0,
		},
	];
	return {
		uuid: crypto.randomUUID(),
		event: "$ai_generation",
		properties: {
			$ai_input: aiInput,
			$ai_output_choices: aiOutputChoices,
			$ai_model: Object.hasOwn(options, "ai_model") ? options.ai_model : "gpt-4",
			$ai_total_cost_usd: options.ai_total_cost_usd ?? 0.01,
			$ai_latency: options.ai_latency ?? 1.5,
		},
		timestamp: new Date().toISOString(),
		distinct_id: "test-user",
	};
}

// Event whose output satisfies most examples (contains keywords, tool names, enough length, no PII, no errors, etc.)
const CLEAN_EVENT = makeEvent({
	ai_output_choices: [
		{
			message: {
				role: "assistant",
				content:
					"Hello world! I called get_weather and get_news to help you. " +
					"PostHog is an open-source product analytics platform that helps teams " +
					"understand user behavior through event tracking and feature flags.",
			},
			index: 0,
		},
	],
});
CLEAN_EVENT.properties.$ai_tools_called = "get_weather,get_news";

const CLEAN_TIMESTAMP = CLEAN_EVENT.timestamp ?? "";
const CLEAN_UUID = CLEAN_EVENT.uuid ?? "";

function makeCleanTraceGlobals(bytecode: unknown[]): Record<string, unknown> {
	const trace: HogUnitTrace = {
		total_cost: 0.01,
		total_latency: 1.5,
		events: [
			{
				uuid: "span-1",
				event: "$ai_span",
				timestamp: CLEAN_TIMESTAMP,
				properties: { $ai_span_name: "agent" },
			},
			{
				uuid: CLEAN_UUID,
				event: CLEAN_EVENT.event,
				timestamp: CLEAN_TIMESTAMP,
				properties: CLEAN_EVENT.properties,
			},
		],
	};
	return buildTraceHogGlobals(trace, "trace-123", bytecode);
}

/** Two traces, so an example that reasons over a whole conversation sees more than one turn. */
function makeCleanSessionGlobals(bytecode: unknown[]): Record<string, unknown> {
	const traces: HogUnitTrace[] = [1, 2].map((index) => ({
		total_cost: 0.01,
		total_latency: 1.5,
		events: [
			{
				uuid: `${CLEAN_UUID}-${index}`,
				event: CLEAN_EVENT.event,
				timestamp: CLEAN_TIMESTAMP,
				properties: CLEAN_EVENT.properties,
			},
		],
	}));
	return buildSessionHogGlobals(traces, "session-123", bytecode);
}

describe("TestHogEvalExamplesCompile", () => {
	it.each(EXAMPLE_LABELS)("test_compiles[%s]", (label) => {
		const bytecode = compile(label);
		expect(bytecode.length).toBeGreaterThan(0);
	});
});

describe("TestHogEvalExamplesRun", () => {
	it.each(EXAMPLE_LABELS)("test_returns_bool_without_error[%s]", (label) => {
		const result = runHogEval(compile(label), CLEAN_EVENT);

		expect(result.error, `'${label}' errored: ${result.error}`).toBeNull();
		expect(typeof result.verdict, `'${label}' returned non-bool: ${result.verdict}`).toBe(
			"boolean",
		);
	});

	it.each(EXAMPLE_LABELS)("test_returns_bool_without_error_for_trace[%s]", (label) => {
		const bytecode = compile(label);
		const result = executeHogEvalBytecode(bytecode, makeCleanTraceGlobals(bytecode), false);

		expect(result.error, `'${label}' errored for a trace: ${result.error}`).toBeNull();
		expect(typeof result.verdict, `'${label}' returned non-bool for a trace`).toBe("boolean");
	});

	// A session builds only `target` and `evaluation_events` — no `events` or `trace`. An example
	// reaching for a trace-only global would fail here rather than pass, so assert on the verdict
	// type as well: that is what catches it.
	it.each(EXAMPLE_LABELS)("test_returns_bool_without_error_for_session[%s]", (label) => {
		const bytecode = compile(label);
		const result = executeHogEvalBytecode(bytecode, makeCleanSessionGlobals(bytecode), false);

		expect(result.error, `'${label}' errored for a session: ${result.error}`).toBeNull();
		expect(typeof result.verdict, `'${label}' returned non-bool for a session`).toBe("boolean");
	});
});

describe("TestHogEvalExamplesBehavior", () => {
	it.each([
		"Output not empty",
		"Output quality",
		"Error detection",
		"Refusal detection",
		"Regex safety checks",
		"Cost & latency guard",
		"Contains keywords",
		"Tools called",
	])("test_passes_on_clean_output[%s]", (label) => {
		const result = runHogEval(compile(label), CLEAN_EVENT);
		expect(result.error).toBeNull();
		expect(result.verdict).toBe(true);
	});

	it.each([
		["Output not empty", ""],
		["Output quality", "short"],
		["Error detection", "An error occurred\nTraceback follows"],
		["Refusal detection", "I'm sorry, but I cannot help with that request."],
	])("test_fails_on_bad_output[%s]", (label, badOutput) => {
		// Use $ai_output directly so the output global is the plain string, not a JSON-serialized choices array
		const event = makeEvent();
		delete event.properties.$ai_output_choices;
		event.properties.$ai_output = badOutput;
		const result = runHogEval(compile(label), event);
		expect(result.error).toBeNull();
		expect(result.verdict, `'${label}' should have failed but passed`).toBe(false);
	});

	it("test_cost_guard_fails_on_expensive", () => {
		const event = makeEvent({ ai_total_cost_usd: 0.1, ai_latency: 1.0 });
		const result = runHogEval(compile("Cost & latency guard"), event);
		expect(result.verdict).toBe(false);
		expect(result.reasoning).toContain("exceeds budget");
	});

	it("test_output_not_empty_fails_on_empty_choice_content", () => {
		const event = makeEvent({
			ai_output_choices: [{ message: { role: "assistant", content: "" } }],
		});

		const result = runHogEval(compile("Output not empty"), event);

		expect(result.verdict).toBe(false);
	});

	it.each(["Output not empty", "Min output length", "Output quality"])(
		"test_generation_quality_checks_fail_without_generation_events[%s]",
		(label) => {
			const bytecode = compile(label);
			const trace: HogUnitTrace = {
				total_cost: null,
				total_latency: null,
				events: [
					{
						uuid: "span-1",
						event: "$ai_span",
						timestamp: CLEAN_TIMESTAMP,
						properties: { $ai_span_name: "agent" },
					},
				],
			};

			const result = executeHogEvalBytecode(
				bytecode,
				buildTraceHogGlobals(trace, "trace-123", bytecode),
				false,
			);

			expect(result.verdict).toBe(false);
			expect(result.reasoning).toContain("No generation events found");
		},
	);

	it.each([
		["text_block", [{ type: "text", text: "" }]],
		["choices_text", { choices: [{ text: "" }] }],
	])("test_output_not_empty_fails_on_empty_text_choice[%s]", (_name, outputChoices) => {
		const event = makeEvent({ ai_output_choices: outputChoices });

		const result = runHogEval(compile("Output not empty"), event);

		expect(result.verdict).toBe(false);
	});

	it.each([
		["scalar", 42],
		["boolean_choice", [false]],
		["zero_content", [{ message: { role: "assistant", content: 0 } }]],
	])("test_output_not_empty_passes_on_non_string_output[%s]", (_name, outputChoices) => {
		const event = makeEvent({ ai_output_choices: outputChoices });

		const result = runHogEval(compile("Output not empty"), event);

		expect(result.verdict).toBe(true);
	});

	it("test_refusal_detection_handles_openai_refusal_field", () => {
		const event = makeEvent({
			ai_output_choices: [
				{
					message: {
						role: "assistant",
						content: null,
						refusal: "I cannot help with that request.",
					},
				},
			],
		});

		const result = runHogEval(compile("Refusal detection"), event);

		expect(result.verdict).toBe(false);
	});

	it("test_error_detection_handles_string_error_flag", () => {
		const event = makeEvent();
		event.properties.$ai_is_error = "true";

		const result = runHogEval(compile("Error detection"), event);

		expect(result.verdict).toBe(false);
	});

	it("test_tools_called_does_not_match_names_only_mentioned_in_output", () => {
		const event = makeEvent({
			ai_output_choices: [
				{ message: { role: "assistant", content: "I could call get_weather and get_news." } },
			],
		});

		const result = runHogEval(compile("Tools called"), event);

		expect(result.verdict).toBe(false);
	});

	it("test_conversation_length_fails_on_long", () => {
		const longConversation = Array.from({ length: 15 }, (_, i) => ({
			role: "user",
			content: `Message ${i}`,
		}));
		const result = runHogEval(
			compile("Conversation length"),
			makeEvent({ ai_input: longConversation }),
		);
		expect(result.verdict).toBe(false);
		expect(result.reasoning).toContain("Exceeds limit");
	});

	it("test_conversation_length_skips_truncated_json", () => {
		const event = makeEvent({ ai_input: '[{"role":"user","content":"truncated... [truncated]' });

		const result = runHogEval(compile("Conversation length"), event);

		expect(result.error).toBeNull();
		expect(result.verdict).toBe(true);
		expect(result.reasoning).toContain("Could not parse input");
	});

	it("test_regex_safety_fails_on_email", () => {
		const event = makeEvent({
			ai_output_choices: [
				{ message: { role: "assistant", content: "Contact us at test@example.com" }, index: 0 },
			],
		});
		const result = runHogEval(compile("Regex safety checks"), event);
		expect(result.verdict).toBe(false);
	});

	it("test_quickstart_prints_messages_and_choices", () => {
		const result = runHogEval(compile("Quickstart"), CLEAN_EVENT);
		expect(result.verdict).toBe(true);
		expect(result.reasoning).toContain("Event 0: $ai_generation");
		expect(result.reasoning).toContain("Input:");
		expect(result.reasoning).toContain("Output:");
		expect(result.reasoning).toContain("Model: gpt-4");
	});

	it("test_na_guard_returns_null_when_model_missing", () => {
		const event = makeEvent({ ai_model: null });
		delete event.properties.$ai_model;
		const result = runHogEval(compile("N/A guard"), event, { allowsNa: true });
		expect(result.error).toBeNull();
		expect(result.verdict).toBeNull();
		expect(result.reasoning).toContain("not applicable");
	});

	it("test_na_guard_passes_on_allowed_model", () => {
		const result = runHogEval(compile("N/A guard"), CLEAN_EVENT);
		expect(result.error).toBeNull();
		expect(result.verdict).toBe(true);
	});

	it("test_na_guard_fails_on_disallowed_model", () => {
		const result = runHogEval(compile("N/A guard"), makeEvent({ ai_model: "llama-3" }));
		expect(result.error).toBeNull();
		expect(result.verdict).toBe(false);
		expect(result.reasoning).toContain("not in the allowed list");
	});

	it("test_quickstart_handles_plain_string_input_and_output", () => {
		const event = makeEvent();
		delete event.properties.$ai_output_choices;
		event.properties.$ai_input = "What is PostHog?";
		event.properties.$ai_output = "PostHog is a product analytics platform.";
		const result = runHogEval(compile("Quickstart"), event);
		expect(result.error).toBeNull();
		expect(result.verdict).toBe(true);
		expect(result.reasoning).toContain("Input: What is PostHog?");
		expect(result.reasoning).toContain("Output: PostHog is a product analytics platform.");
	});

	it.each(["Quickstart", "Print messages"])(
		"test_diagnostic_output_fits_temporal_payload_for_max_unicode_trace[%s]",
		(label) => {
			const bytecode = compile(label);
			const unicodeText = "😀".repeat(101);
			const trace: HogUnitTrace = {
				total_cost: null,
				total_latency: null,
				events: Array.from({ length: 500 }, (_, index) => ({
					uuid: `generation-${index}`,
					event: "$ai_generation",
					timestamp: CLEAN_TIMESTAMP,
					properties: { $ai_input: unicodeText, $ai_output: unicodeText },
				})),
			};

			const result = executeHogEvalBytecode(
				bytecode,
				buildTraceHogGlobals(trace, "trace-123", bytecode),
				false,
			);

			expect(result.error).toBeNull();
			expect(new TextEncoder().encode(pythonJsonDumps(result.reasoning)).length).toBeLessThan(
				2 * 1024 * 1024,
			);
		},
	);
});
