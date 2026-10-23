/**
 * Hog evaluations, held to PostHog's tests at `019dfc5109`:
 * - posthog/temporal/ai_observability/test_evaluation_hog.py, whole (32 of
 *   32 cases);
 * - from posthog/temporal/ai_observability/test_run_evaluation.py,
 *   `TestExecuteHogEvalActivity` (14 of 14), `TestRunHogEvalAllowsNA` (6 of
 *   6) and `TestExecuteHogEvalActivityAllowsNA` (3 of 3);
 * - the parts of the trace and session runs this module holds: from
 *   test_run_trace_evaluation.py, `TestBuildTraceHogGlobals` (3 of 3) and
 *   `TestExecuteTraceHogEvalActivity` after its fetch (3 of 5, the fetch's
 *   two skips left to the trace run, `trace.test.ts`); from
 *   test_run_session_evaluation.py,
 *   `TestBuildSessionHogGlobals` (5 of 5), the Hog half of
 *   `TestExecuteSessionActivities.test_outputs_across_targets` (15 of its
 *   30, the judge's half the judge's) and
 *   `test_our_bug_page_names_the_session_target` (1).
 * Each test is named after PostHog's, a parameterized one's rows after their
 * names or values. `compile_ai_observability_hog` is `compileEvaluationHog`,
 * and `compile_hog(source, "destination")`, which some cases use instead,
 * is destinations' `compileDestinationCode`, comparisons not null-safe.
 *
 * PostHog's activities are `runHogEvalForEvent`, `runHogEvalForTrace` and
 * `runHogEvalForSession`, called with the evaluation and the unit: there is
 * no Temporal activity, team or database row, and a unit is what a fetch
 * would have answered. Its `ApplicationError` is `NonRetryableRunError`.
 * Where PostHog patches a function the activity calls — an ES module's
 * internal call cannot be patched — the code fails for real the way the
 * patch pretends: `return continue` reads a global that does not exist, the
 * failure PostHog's canned answer names; and a property no JSON carries (a
 * Symbol), which the VM cannot add, is a failure of Plovent's own, where
 * PostHog's canned answer is a KeyError. `TestRunHogEvalAllowsNA`'s patched
 * `execute_hog_eval_bytecode` is read through `buildGenerationHogGlobals`,
 * the globals `runHogEval` hands it.
 *
 * Asserted as PostHog asserts, but where Plovent differs by design:
 * - `test_hog_eval_vm_user_errors_return_skipped[array-assignment-index]`
 *   is expected to fail: Plovent's VM, the TypeScript one, extends an array
 *   assigned past its end, where PostHog's Python VM raises "Index 1 out of
 *   range". That needs a change to `@plovent/hog`.
 * - An input error's detail is the engine's own error: `TypeError:
 *   expected string or bytes-like object, got 'list'`, `SyntaxError:
 *   Unexpected end of JSON input` where Python writes `JSONDecodeError`.
 *
 * Then Plovent's own, below PostHog's, for what PostHog's tests leave
 * unpinned: the time and memory limits, the 10 seconds counted by the VM's
 * clock; a `throw` nothing catches and a standard-library refusal, both the
 * code's; `print`'s lines and their memory; `sleep`; a numeric answer that is
 * not finite; the regex operators' refusals; the wrong-type message; a null
 * input and a choice's non-text content as text; a trace's `events` left out
 * for code that reads only the new globals; properties sent as JSON text;
 * and that `runHogEvalForEvent` is the consumer's Hog runner as it stands.
 */

import { compileDestinationCode } from "@plovent/destinations";
import { describe, expect, it, vi } from "vitest";
import { compileEvaluationHog } from "./compile.ts";
import type { EvaluationRunners } from "./consumer.ts";
import { isTerminalUserErrorResult } from "./errors.ts";
import {
	buildGenerationHogGlobals,
	buildSessionHogGlobals,
	buildTraceHogGlobals,
	executeHogEvalBytecode,
	finalizeHogEvalResult,
	type HogEvalRawResult,
	type HogEvaluation,
	type HogEventData,
	type HogUnitEvent,
	type HogUnitTrace,
	runHogEval,
	runHogEvalForEvent,
	runHogEvalForSession,
	runHogEvalForTrace,
} from "./hog.ts";
import { NonRetryableRunError } from "./runerror.ts";
import type { EvaluationResult, GenerationEvent, StoredEvaluation } from "./types.ts";

// The failure shape these tests exercise: an operator applied to a property the source assumes is a
// string, against an event where the same property arrived as some other type.
const ILIKE_SOURCE = `
if (properties['$ai_output'] ilike '%truncated%') {
    return false
}
return true
`;

const JSON_PARSE_SOURCE = `
return jsonParse(properties['$ai_output']) == null
`;

const NON_BOOLEAN_SOURCE = `
return 42
`;

// A builtin called with the wrong argument count. The VM validates arity at the dispatch site, so
// this raises a VM error rather than a type error from inside the STL function.
const MISSING_ARGUMENT_SOURCE = `
return jsonParse()
`;

/** PostHog's `{"id": …, "team_id": 1}`, which a run only logs: what a run reads of it is its output type and config. */
const EVALUATION: Pick<HogEvaluation, "output_type" | "output_config"> = {};

/** What a terminal failure or a skip must not carry. */
const hasKey = (value: object, key: string): boolean => Object.hasOwn(value, key);

const runSource = (
	source: string,
	propertyValue: unknown = "",
	allowsNa = true,
): HogEvalRawResult =>
	executeHogEvalBytecode(
		compileEvaluationHog(source),
		{ properties: { $ai_output: propertyValue } },
		allowsNa,
	);

const finalize = (
	raw: HogEvalRawResult,
	evaluation: Pick<HogEvaluation, "output_type" | "output_config">,
	allowsNa: boolean,
	unitLabel: "trace" | "session" | null = null,
): EvaluationResult => finalizeHogEvalResult(raw, { evaluation, allowsNa, unitLabel });

describe("test_evaluation_hog", () => {
	it.each([
		["return 0", 0],
		["return 0.25", 0.25],
		["return 1", 1],
	] as const)("test_numeric_hog_preserves_scores_and_bounds[%s]", (source, score) => {
		const config = { min: 0, max: 1, step: 0.5 };
		const raw = executeHogEvalBytecode(compileEvaluationHog(source), {}, false, {
			outputType: "numeric",
			outputConfig: config,
		});
		const result = finalize(
			raw,
			{ ...EVALUATION, output_type: "numeric", output_config: config },
			false,
		);
		expect(result).toStrictEqual({
			result_type: "numeric",
			score,
			score_min: 0,
			score_max: 1,
			reasoning: "",
			allows_na: false,
		});
	});

	it.each([
		["return true", true],
		["return '0.5'", true],
		["return -1", false],
		["return 2", false],
		["return null", true],
	] as const)("test_invalid_numeric_hog_only_skips_bounds_errors[%s]", (source, terminal) => {
		const config = { min: 0, max: 1 };
		const raw = executeHogEvalBytecode(compileEvaluationHog(source), {}, false, {
			outputType: "numeric",
			outputConfig: config,
		});
		const result = finalize(
			raw,
			{ ...EVALUATION, output_type: "numeric", output_config: config },
			false,
		);
		expect(result.result_type).toBe("numeric");
		expect(isTerminalUserErrorResult(result)).toBe(terminal);
		expect(result.skipped).toBe(true);
		expect(result.skip_reason).toBe(terminal ? "hog_error" : "score_out_of_bounds");
		expect(hasKey(result, "score")).toBe(false);
		expect(hasKey(result, "verdict")).toBe(false);
	});

	it("test_numeric_hog_na_omits_score", () => {
		const raw = executeHogEvalBytecode(compileEvaluationHog("return null"), {}, true, {
			outputType: "numeric",
		});
		const result = finalize(raw, { ...EVALUATION, output_type: "numeric" }, true);
		expect(result).toStrictEqual({
			result_type: "numeric",
			reasoning: "",
			allows_na: true,
			applicable: false,
		});
	});

	const OPTIONS = [
		{ key: "resolved", label: "Resolved" },
		{ key: "polite", label: "Polite" },
	];

	it.each([
		["single", "return 'resolved'", ["resolved"], true],
		["multiple", "return ['resolved', 'polite']", ["resolved", "polite"], true],
		["multiple", "return []", [], true],
		["multiple", "return null", null, false],
	] as const)(
		"test_categorical_hog_preserves_labels_and_applicability[%s-%s]",
		(mode, source, categories, applicable) => {
			const config = { options: OPTIONS, selection_mode: mode, allows_na: true };
			const raw = executeHogEvalBytecode(compileEvaluationHog(source), {}, true, {
				outputType: "categorical",
				outputConfig: config,
			});
			const result = finalize(
				raw,
				{ ...EVALUATION, output_type: "categorical", output_config: config },
				true,
			);
			expect(result).toStrictEqual({
				result_type: "categorical",
				reasoning: "",
				allows_na: true,
				applicable,
				...(categories !== null ? { categories } : {}),
			});
		},
	);

	it.each([
		["single", "return 'unknown'", false],
		["single", "return []", false],
		["single", "return ['resolved', 'polite']", false],
		["multiple", "return ['resolved', 'resolved']", false],
		["single", "return 1", true],
		["multiple", "return true", true],
		["multiple", "return [1]", true],
	] as const)(
		"test_invalid_categorical_hog_only_disables_for_wrong_types[%s-%s]",
		(mode, source, terminal) => {
			const config = { options: OPTIONS, selection_mode: mode };
			const raw = executeHogEvalBytecode(compileEvaluationHog(source), {}, false, {
				outputType: "categorical",
				outputConfig: config,
			});
			const result = finalize(
				raw,
				{ ...EVALUATION, output_type: "categorical", output_config: config },
				false,
			);
			expect(isTerminalUserErrorResult(result)).toBe(terminal);
			expect(result.skipped).toBe(true);
			expect(result.skip_reason).toBe(terminal ? "hog_error" : "hog_input_error");
			expect(hasKey(result, "categories")).toBe(false);
		},
	);

	describe("TestHogInputErrorClassification", () => {
		it.each([
			["list_against_ilike", ILIKE_SOURCE, ["stop"]],
			["dict_against_ilike", ILIKE_SOURCE, { reason: "stop" }],
			["int_against_ilike", ILIKE_SOURCE, 7],
			["truncated_json_against_json_parse", JSON_PARSE_SOURCE, '{"ok": tr'],
		] as const)(
			"test_unsupported_property_type_is_an_input_error[%s]",
			(_name, source, propertyValue) => {
				const result = runSource(source, propertyValue);

				expect(result.user_input_error).toBe(true);
				expect(hasKey(result, "unexpected")).toBe(false);
			},
		);

		it("test_supported_property_type_still_evaluates", () => {
			const result = runSource(ILIKE_SOURCE, JSON.stringify(["truncated"]));

			expect(result.error).toBeNull();
			expect(result.verdict).toBe(false);
		});

		// A source that fails on every unit must not be classified as an input error, or it skips
		// forever while blaming the customer's data. A wrong-arity builtin is a broken source: the VM
		// refuses it, which is neither an input error nor our bug, and finalizing it turns it into a
		// terminal hog_error that disables the evaluation and tells the user.
		it("test_wrong_arity_builtin_is_a_broken_source", () => {
			const result = runSource(MISSING_ARGUMENT_SOURCE);

			expect(result.error).not.toBeNull();
			expect(hasKey(result, "user_input_error")).toBe(false);
			expect(hasKey(result, "unexpected")).toBe(false);

			const finalized = finalize(result, EVALUATION, true);
			expect(finalized.skip_reason).toBe("hog_error");
			expect(isTerminalUserErrorResult(finalized)).toBe(true);
		});
	});

	describe("TestFinalizeHogEvalResult", () => {
		it.each([
			["allows_na", true, null],
			["disallows_na", false, false],
		] as const)(
			"test_input_error_skips_the_unit_without_disabling_the_evaluation[%s]",
			(_name, allowsNa, expectedVerdict) => {
				const result = finalize(runSource(ILIKE_SOURCE, ["stop"], allowsNa), EVALUATION, allowsNa);

				expect(result.skipped).toBe(true);
				expect(result.skip_reason).toBe("hog_input_error");
				expect(result.verdict).toBe(expectedVerdict);
				// Both absent is what keeps the consumer from turning the evaluation off, so it survives
				// one unreadable unit and keeps scoring later ones.
				expect(isTerminalUserErrorResult(result)).toBe(false);
				expect(hasKey(result, "status_reason")).toBe(false);
			},
		);

		it("test_input_error_reasoning_leads_with_the_readable_message", () => {
			const result = finalize(runSource(ILIKE_SOURCE, ["stop"]), EVALUATION, true);

			// `reasoning` is the only text the run shows the user, and a bare engine error is not a
			// Hog concept, so the readable sentence has to come first.
			expect(
				result.reasoning.startsWith("The evaluation code could not handle the data for this run"),
			).toBe(true);
			expect(result.reasoning).toContain("TypeError");
		});

		it("test_broken_hog_source_still_disables_the_evaluation", () => {
			const result = finalize(runSource(NON_BOOLEAN_SOURCE, "", false), EVALUATION, false);

			expect(result.skip_reason).toBe("hog_error");
			expect(isTerminalUserErrorResult(result)).toBe(true);
		});

		it.each([
			["generation", null, /^Hog evaluation error:/],
			["trace", "trace", /error \(trace\):/],
		] as const)("test_our_own_bug_still_raises[%s]", (_name, unitLabel, expected) => {
			const run = () =>
				finalize(
					{ verdict: null, reasoning: "", error: "RuntimeError: boom", unexpected: true },
					EVALUATION,
					false,
					unitLabel,
				);
			expect(run).toThrow(NonRetryableRunError);
			expect(run).toThrow(expected);
		});
	});
});

/** PostHog's `create_mock_event_data`: a generation with a plain input and output. */
const createMockEventData = (overrides: Partial<HogEventData> = {}): HogEventData => ({
	uuid: crypto.randomUUID(),
	event: "$ai_generation",
	properties: { $ai_input: "test input", $ai_output: "test output" },
	timestamp: new Date().toISOString(),
	distinct_id: "test-user",
	...overrides,
});

/** An evaluation as PostHog's activity tests write it, its code compiled as `compile_hog` compiles it. */
const hogEvaluation = (source: string, overrides: Partial<HogEvaluation> = {}): HogEvaluation => ({
	evaluation_type: "hog",
	evaluation_config: { source, bytecode: compileDestinationCode(source) },
	output_type: "boolean",
	output_config: {},
	...overrides,
});

describe("TestExecuteHogEvalActivity", () => {
	it("test_hog_eval_returns_true", async () => {
		const result = await runHogEvalForEvent(hogEvaluation("return true"), createMockEventData());

		expect(result.verdict).toBe(true);
		expect(result.reasoning).toBe("");
	});

	it("test_hog_eval_returns_false", async () => {
		const result = await runHogEvalForEvent(hogEvaluation("return false"), createMockEventData());

		expect(result.verdict).toBe(false);
	});

	it("test_hog_eval_non_bool_returns_skipped", async () => {
		// A non-boolean result is a user-authored Hog error: recorded as skipped, not raised.
		const result = await runHogEvalForEvent(hogEvaluation("return 42"), createMockEventData());

		expect(result.skipped).toBe(true);
		expect(result.skip_reason).toBe("hog_error");
		expect(result.terminal_user_error).toBe(true);
		expect(result.status_reason).toBe("hog_error");
		expect(result.reasoning).toContain("Must return boolean");
	});

	it("test_hog_eval_captures_print_as_reasoning", async () => {
		const result = await runHogEvalForEvent(
			hogEvaluation("print('checking output'); return true"),
			createMockEventData(),
		);

		expect(result.verdict).toBe(true);
		expect(result.reasoning).toContain("checking output");
	});

	it("test_hog_eval_missing_bytecode_raises_error", async () => {
		const evaluation: HogEvaluation = {
			evaluation_type: "hog",
			evaluation_config: { source: "return true" },
			output_type: "boolean",
			output_config: {},
		};

		const run = runHogEvalForEvent(evaluation, createMockEventData());
		await expect(run).rejects.toThrow(NonRetryableRunError);
		await expect(run).rejects.toThrow(/Missing bytecode/);
	});

	it("test_hog_eval_wrong_type_raises_error", async () => {
		const evaluation: HogEvaluation = {
			evaluation_type: "llm_judge",
			evaluation_config: { prompt: "test" },
			output_type: "boolean",
			output_config: {},
		};

		const run = runHogEvalForEvent(evaluation, createMockEventData());
		await expect(run).rejects.toThrow(NonRetryableRunError);
		await expect(run).rejects.toThrow(/Unsupported evaluation type/);
	});

	it("test_hog_eval_accesses_globals", async () => {
		const source = `
            return output == 'test output'
                and length(evaluation_events) == 1
                and evaluation_events.1.output == output
                and target.type == 'generation'
        `;

		const result = await runHogEvalForEvent(hogEvaluation(source), createMockEventData());

		expect(result.verdict).toBe(true);
	});

	it("test_hog_eval_runtime_error_returns_skipped", async () => {
		// A HogVM runtime error in user-authored Hog (e.g. unsupported function, unknown global) is
		// recorded as skipped, not raised — so it never reaches the log of Plovent's own failures.
		const result = await runHogEvalForEvent(
			hogEvaluation("return continue"),
			createMockEventData(),
		);

		expect(result.skipped).toBe(true);
		expect(result.skip_reason).toBe("hog_error");
		expect(result.terminal_user_error).toBe(true);
		expect(result.status_reason).toBe("hog_error");
		expect(result.reasoning).toContain("Global variable not found");
	});

	it.each([
		["length-of-null", "return length(null) > 0"],
		["ordering-against-null", "return properties.missing <= 1.0"],
	])("test_hog_eval_null_comparisons_evaluate_to_false[%s]", async (_id, source) => {
		// A missing value is no match, not a runtime error, so the eval completes with a verdict.
		const result = await runHogEvalForEvent(hogEvaluation(source), createMockEventData());

		expect(result.verdict).toBe(false);
		expect(result.skipped).toBeFalsy();
		expect(result.reasoning).not.toContain("Runtime error");
	});

	const vmUserError = async (
		source: string,
		properties: Record<string, unknown>,
		expectedReasoning: string,
	) => {
		const eventProperties = { $ai_input: "test input", $ai_output: "test output", ...properties };

		const result = await runHogEvalForEvent(
			hogEvaluation(source),
			createMockEventData({ properties: eventProperties }),
		);

		expect(result.skipped).toBe(true);
		expect(result.skip_reason).toBe("hog_error");
		expect(result.terminal_user_error).toBe(true);
		expect(result.status_reason).toBe("hog_error");
		expect(result.verdict).toBe(false);
		expect(result.reasoning).toContain(expectedReasoning);
		expect(result.reasoning).not.toContain("Unexpected error during evaluation");
	};

	it.each([
		[
			"invalid-regex",
			"return output =~ properties.pattern",
			{ pattern: "\\u" },
			"Invalid regex pattern",
		],
		[
			"list-regex-input",
			"return match(properties.tool_calls, 'tool')",
			{ tool_calls: ["tool_call"] },
			"Function match requires input",
		],
	])("test_hog_eval_vm_user_errors_return_skipped[%s]", (_id, source, properties, expected) =>
		vmUserError(source, properties, expected),
	);

	// Plovent's VM extends an array assigned past its end, where PostHog's Python VM raises "Index
	// 1 out of range for array of length 0": this passes once `@plovent/hog` refuses it.
	it.fails("test_hog_eval_vm_user_errors_return_skipped[array-assignment-index]", () =>
		vmUserError(
			"let calls := []; calls[1] := 'tool_call'; return true",
			{},
			"Index 1 out of range",
		));

	it("test_hog_eval_unexpected_error_raises", async () => {
		// An unexpected error is a bug in our code, so it must still surface, to the consumer's log.
		// A Symbol is no JSON value, and the VM cannot add one: Plovent's failure, not the code's.
		const event = createMockEventData({
			properties: { $ai_input: "test input", $ai_output: "test output", foo: Symbol("foo") },
		});

		const run = runHogEvalForEvent(hogEvaluation("return properties.foo + 1 > 0"), event);
		await expect(run).rejects.toThrow(NonRetryableRunError);
		await expect(run).rejects.toThrow(/Unexpected error during evaluation/);
	});
});

describe("TestRunHogEvalAllowsNA", () => {
	it("test_saved_generation_source_only_builds_compatibility_globals", () => {
		const bytecode = compileDestinationCode(
			"return output == 'evaluation_events' or output == 'target'",
		);

		const globals = buildGenerationHogGlobals(bytecode, createMockEventData());

		expect(Object.keys(globals).sort()).toEqual(["event", "input", "output", "properties"]);
	});

	it.each([
		["true_result", "return true", true, true],
		["false_result", "return false", false, true],
	] as const)(
		"test_bool_result_with_allows_na[%s]",
		(_name, source, expectedVerdict, expectedApplicable) => {
			const result = runHogEval(compileDestinationCode(source), createMockEventData(), {
				allowsNa: true,
			});

			expect(result.verdict).toBe(expectedVerdict);
			expect(result.applicable).toBe(expectedApplicable);
			expect(result.error).toBeNull();
		},
	);

	it("test_null_return_with_allows_na_true", () => {
		const result = runHogEval(compileDestinationCode("return null"), createMockEventData(), {
			allowsNa: true,
		});

		expect(result.verdict).toBeNull();
		expect(result.applicable).toBe(false);
		expect(result.error).toBeNull();
	});

	it("test_null_return_with_allows_na_false", () => {
		const result = runHogEval(compileDestinationCode("return null"), createMockEventData(), {
			allowsNa: false,
		});

		expect(result.verdict).toBeNull();
		expect(result.error).not.toBeNull();
		expect(result.error).toContain("Must return boolean");
		expect(hasKey(result, "applicable")).toBe(false);
	});

	it("test_bool_result_without_allows_na_has_no_applicable", () => {
		const result = runHogEval(compileDestinationCode("return true"), createMockEventData(), {
			allowsNa: false,
		});

		expect(result.verdict).toBe(true);
		expect(hasKey(result, "applicable")).toBe(false);
	});
});

describe("TestExecuteHogEvalActivityAllowsNA", () => {
	it("test_hog_eval_null_return_with_allows_na", async () => {
		const evaluation = hogEvaluation("return null", { output_config: { allows_na: true } });

		const result = await runHogEvalForEvent(evaluation, createMockEventData());

		expect(result.verdict).toBeNull();
		expect(result.applicable).toBe(false);
		expect(result.allows_na).toBe(true);
	});

	it("test_hog_eval_bool_return_with_allows_na", async () => {
		const evaluation = hogEvaluation("return true", { output_config: { allows_na: true } });

		const result = await runHogEvalForEvent(evaluation, createMockEventData());

		expect(result.verdict).toBe(true);
		expect(result.applicable).toBe(true);
		expect(result.allows_na).toBe(true);
	});

	it("test_hog_eval_null_return_without_allows_na_returns_skipped", async () => {
		const result = await runHogEvalForEvent(hogEvaluation("return null"), createMockEventData());

		expect(result.skipped).toBe(true);
		expect(result.skip_reason).toBe("hog_error");
		expect(result.terminal_user_error).toBe(true);
		expect(result.status_reason).toBe("hog_error");
		expect(result.verdict).toBe(false);
		expect(result.reasoning).toContain("Must return boolean");
	});
});

// ---- Trace and session units -------------------------------------------------

const FROZEN_NOW = "2024-01-01T12:00:00+00:00";

/** PostHog's `create_trace_event` (test_run_trace_evaluation.py). */
const createTraceEvent = (
	event = "$ai_generation",
	properties: Record<string, unknown> = {},
): HogUnitEvent => ({ uuid: crypto.randomUUID(), event, timestamp: FROZEN_NOW, properties });

/** PostHog's `create_trace`: a trace priced at nothing unless a test says. */
const createTrace = (
	events: HogUnitEvent[],
	overrides: Partial<HogUnitTrace> = {},
): HogUnitTrace => ({ total_cost: null, total_latency: null, events, ...overrides });

const eventGlobals = (globals: Record<string, unknown>, key: string) =>
	globals[key] as Record<string, unknown>[];

describe("TestBuildTraceHogGlobals", () => {
	it("test_builds_events_with_per_event_input_output", () => {
		const events = [
			createTraceEvent("$ai_span", { $ai_input_state: "", $ai_output_state: "" }),
			createTraceEvent("$ai_generation", {
				$ai_input: "first question",
				$ai_output: "first answer",
			}),
			createTraceEvent("$ai_generation", {
				$ai_input: "second question",
				$ai_output: "final answer",
			}),
		];
		const trace = createTrace(events, { total_cost: 0.03, total_latency: 2.5 });

		const globals = buildTraceHogGlobals(trace, "trace-123");

		expect(hasKey(globals, "input")).toBe(false);
		expect(hasKey(globals, "output")).toBe(false);
		expect(globals.trace).toStrictEqual({ id: "trace-123", event_count: 3 });
		expect(globals.target).toStrictEqual({
			type: "trace",
			id: "trace-123",
			total_cost_usd: 0.03,
			total_latency_seconds: 2.5,
		});
		const compatibility = eventGlobals(globals, "events");
		expect(compatibility).toHaveLength(3);
		expect(compatibility[1]?.event).toBe("$ai_generation");
		expect(compatibility[1]?.input).toBe("first question");
		expect(compatibility[2]?.output).toBe("final answer");
		expect(hasKey(compatibility[1] ?? {}, "input_text")).toBe(false);
		expect(hasKey(compatibility[2] ?? {}, "output_text")).toBe(false);
		expect(eventGlobals(globals, "evaluation_events")[1]?.input_text).toBe("first question");
		expect(eventGlobals(globals, "evaluation_events")[2]?.output_text).toBe("final answer");
	});

	it("test_saved_events_source_only_builds_compatibility_events", () => {
		const bytecode = compileDestinationCode(
			"return length(events) == 1 and events.1.output == 'answer'",
		);
		const trace = createTrace([
			createTraceEvent("$ai_generation", { $ai_input: "question", $ai_output: "answer" }),
		]);

		const globals = buildTraceHogGlobals(trace, "trace-123", bytecode);
		const result = executeHogEvalBytecode(bytecode, globals, false);

		expect(Object.keys(globals).sort()).toEqual(["events", "trace"]);
		expect(Object.keys(eventGlobals(globals, "events")[0] ?? {}).sort()).toEqual([
			"event",
			"input",
			"output",
			"properties",
			"timestamp",
			"uuid",
		]);
		expect(result).toStrictEqual({ verdict: true, reasoning: "", error: null });
	});

	it("test_strips_heavy_keys_from_event_properties", () => {
		const events = [
			createTraceEvent("$ai_generation", {
				$ai_input: "question",
				$ai_output: "answer",
				$ai_model: "gpt-4o",
				$ai_tools: ["tool"],
			}),
		];
		const trace = createTrace(events);

		const globals = buildTraceHogGlobals(trace, "trace-123");

		expect(eventGlobals(globals, "events")[0]?.properties).toStrictEqual({ $ai_model: "gpt-4o" });
	});
});

describe("TestExecuteTraceHogEvalActivity", () => {
	it("test_runs_hog_against_trace_globals", async () => {
		const evaluation = hogEvaluation(
			"return length(events) = 2 and events[2].output = 'final answer'",
		);
		const trace = createTrace([
			createTraceEvent("$ai_generation", { $ai_input: "q1", $ai_output: "intermediate" }),
			createTraceEvent("$ai_generation", { $ai_input: "q2", $ai_output: "final answer" }),
		]);

		const result = await runHogEvalForTrace(evaluation, trace, "trace-123");

		expect(result.verdict).toBe(true);
	});

	it("test_grades_a_root_only_trace_on_trace_level_metadata", async () => {
		// Hog needs no transcript: cost and latency come off the root event. A trace the judge
		// cannot read must still reach a latency evaluation.
		const evaluation = hogEvaluation("return target.total_latency_seconds < 10");
		const rootOnlyTrace = createTrace([], { total_latency: 1.5 });

		const result = await runHogEvalForTrace(evaluation, rootOnlyTrace, "trace-123");

		expect(result.verdict).toBe(true);
		expect(result.skipped).toBeFalsy();
	});

	it("test_user_hog_error_is_terminal", async () => {
		// A non-boolean return is a user Hog error; it must be terminal so the consumer disables the
		// broken eval instead of re-running it against every matching trace.
		const evaluation = hogEvaluation("return 42");
		const trace = createTrace([
			createTraceEvent("$ai_generation", { $ai_input: "q", $ai_output: "a" }),
		]);

		const result = await runHogEvalForTrace(evaluation, trace, "trace-123");

		expect(result.skipped).toBe(true);
		expect(result.skip_reason).toBe("hog_error");
		expect(result.terminal_user_error).toBe(true);
		expect(result.status_reason).toBeTruthy();
	});
});

/** PostHog's `_trace` (test_run_session_evaluation.py): a priced trace of generations. */
const sessionTrace = (
	cost: number | null,
	latency: number | null,
	eventCount = 1,
): HogUnitTrace => ({
	total_cost: cost,
	total_latency: latency,
	events: Array.from({ length: eventCount }, () => ({
		uuid: crypto.randomUUID(),
		event: "$ai_generation",
		timestamp: new Date().toISOString(),
		properties: {
			$ai_input: [{ role: "user", content: "hi" }],
			$ai_model: "gpt-4",
			$ai_latency: 0.5,
			$ai_total_cost_usd: 0.002,
		},
	})),
});

describe("TestBuildSessionHogGlobals", () => {
	it("test_target_aggregates_across_traces", () => {
		const traces = [sessionTrace(1.5, 2.0), sessionTrace(0.5, 3.0)];
		const globals = buildSessionHogGlobals(traces, "s-1");
		expect(globals.target).toStrictEqual({
			type: "session",
			id: "s-1",
			total_cost_usd: 2.0,
			total_latency_seconds: 5.0,
		});
	});

	it("test_evaluation_events_span_every_trace", () => {
		const traces = [sessionTrace(0, 0, 2), sessionTrace(0, 0, 3)];
		const globals = buildSessionHogGlobals(traces, "s-1");
		expect(eventGlobals(globals, "evaluation_events")).toHaveLength(5);
	});

	// `events` and `trace` exist for saved trace-target Hog source. A session eval is new, so
	// building them would double the memory for nothing.
	it("test_omits_the_trace_only_compatibility_globals", () => {
		const globals = buildSessionHogGlobals([sessionTrace(0, 0)], "s-1");
		expect(hasKey(globals, "events")).toBe(false);
		expect(hasKey(globals, "trace")).toBe(false);
	});

	it("test_only_builds_globals_the_bytecode_references", () => {
		const traces = [sessionTrace(0, 0)];
		// Bytecode that reads `target` but not `evaluation_events`.
		const globals = buildSessionHogGlobals(traces, "s-1", ["_H", 1, 32, "target", 1, 1]);
		expect(hasKey(globals, "target")).toBe(true);
		expect(hasKey(globals, "evaluation_events")).toBe(false);
	});

	it("test_missing_costs_do_not_crash_the_aggregate", () => {
		const globals = buildSessionHogGlobals([sessionTrace(null, null)], "s-1");
		const target = globals.target as Record<string, unknown>;
		expect(target.total_cost_usd).toBe(0);
		expect(target.total_latency_seconds).toBe(0);
	});
});

describe("TestExecuteSessionActivities", () => {
	const ROWS = [
		["numeric", 0.25],
		["numeric", null],
		["categorical", ["resolved"]],
		["categorical", []],
		["categorical", null],
	] as const;
	const cases = (["generation", "trace", "session"] as const).flatMap((target) =>
		ROWS.map(([outputType, score]) => [target, outputType, score] as const),
	);

	it.each(cases)("test_outputs_across_targets[hog-%s-%s-%j]", async (target, outputType, score) => {
		const outputConfig = {
			allows_na: true,
			...(outputType === "numeric"
				? { min: 0, max: 1 }
				: { options: [{ key: "resolved", label: "Resolved" }], selection_mode: "multiple" }),
		};
		const resultKey = outputType === "numeric" ? "score" : "categories";
		const trace = sessionTrace(0, 0);
		const source =
			score === null
				? "return null"
				: `return ${typeof score === "number" ? String(score) : `[${score.map((key) => `'${key}'`).join(", ")}]`}`;
		const evaluation: HogEvaluation = {
			evaluation_type: "hog",
			evaluation_config: { prompt: "Rate quality", bytecode: compileEvaluationHog(source) },
			output_type: outputType,
			output_config: outputConfig,
		};
		const firstEvent = trace.events[0] as HogUnitEvent;

		const result =
			target === "generation"
				? await runHogEvalForEvent(evaluation, {
						event: "$ai_generation",
						properties: firstEvent.properties,
					})
				: target === "trace"
					? await runHogEvalForTrace(evaluation, trace, "trace-1")
					: await runHogEvalForSession(evaluation, [trace], "session-1");

		expect(result.result_type).toBe(outputType);
		expect(hasKey(result, "verdict")).toBe(false);
		expect(result.applicable).toBe(score !== null);
		if (score === null) {
			expect(hasKey(result, resultKey)).toBe(false);
		} else {
			expect(result[resultKey]).toEqual(score);
			if (outputType === "numeric") {
				expect(result.score_min).toBe(0);
				expect(result.score_max).toBe(1);
			}
		}
	});

	it("test_our_bug_page_names_the_session_target", async () => {
		// PostHog patches the run to answer a KeyError; here a Symbol, which no JSON carries and the
		// VM cannot add, fails the run on Plovent's side for real.
		const trace = sessionTrace(0, 0);
		const firstEvent = trace.events[0] as HogUnitEvent;
		firstEvent.properties.foo = Symbol("foo");
		const evaluation = hogEvaluation("return evaluation_events.1.properties.foo + 1 > 0", {
			output_config: { allows_na: false },
		});

		const run = runHogEvalForSession(evaluation, [trace], "s-1");
		await expect(run).rejects.toThrow(NonRetryableRunError);
		await expect(run).rejects.toThrow(/Hog evaluation error \(session\)/);
	});
});

// ---- Plovent's own -------------------------------------------------------------

describe("hog evaluations (Plovent's own)", () => {
	const generation = (source: string, options: Parameters<typeof runHogEval>[2] = {}) =>
		runHogEval(compileEvaluationHog(source), createMockEventData(), options);

	it("joins what the code printed a line a call, its arguments by spaces, as Python's print does", () => {
		const result = generation(
			"print('first'); print('second', 2, ['x'], {'k': null}); return true",
		);

		expect(result.reasoning).toBe("first\nsecond 2 ['x'] {'k': null}");
	});

	it("keeps nothing of what a failed run printed", () => {
		expect(generation("print('before'); return jsonParse()").reasoning).toBe("");
	});

	it("turns the evaluation off for a throw nothing catches, as Python's VM raises it", () => {
		const raw = generation("throw Error('boom')");
		expect(raw.error).toBe("Runtime error: Error('boom')");

		const result = finalize(raw, EVALUATION, false);
		expect(result.skip_reason).toBe("hog_error");
		expect(isTerminalUserErrorResult(result)).toBe(true);
		expect(result.reasoning).toBe("Runtime error: Error('boom')");
	});

	it("stops code that runs past its time, and turns the evaluation off", () => {
		// The VM reads the clock every 32 operations: one that moves a second a read gets there at once.
		let now = Date.now();
		const clock = vi.spyOn(Date, "now").mockImplementation(() => (now += 1000));
		let raw: HogEvalRawResult;
		try {
			raw = generation("let i := 0; while (true) { i := i + 1 }");
		} finally {
			clock.mockRestore();
		}

		expect(raw.error).toBe("Execution timed out (10s limit exceeded)");
		expect(isTerminalUserErrorResult(finalize(raw, EVALUATION, false))).toBe(true);
	});

	it("stops code past 64 MB", () => {
		const raw = generation("let s := 'x'; while (true) { s := concat(s, s) }");

		expect(raw.error).toBe("Memory limit exceeded");
		expect(isTerminalUserErrorResult(finalize(raw, EVALUATION, false))).toBe(true);
	});

	it("stops endless printing at the memory limit, before the isolate runs out", () => {
		const raw = generation(
			"let s := 'x'; let i := 0; while (i < 20) { s := concat(s, s); i := i + 1 } while (true) { print(s) }",
		);

		expect(raw.error).toBe("Memory limit exceeded");
	});

	it("returns from sleep at once, counting its seconds against the 10", () => {
		expect(generation("sleep(9); return true")).toStrictEqual({
			verdict: true,
			reasoning: "",
			error: null,
		});
		expect(generation("sleep(5); sleep(6); return true").error).toBe(
			"Execution timed out (10s limit exceeded)",
		);
	});

	it("skips a numeric answer that is not finite: the VM's division by zero, which Python raises", () => {
		const outputConfig = { min: 0, max: 1 };
		const raw = generation("return 1 / 0", { outputType: "numeric", outputConfig });
		expect(raw.user_input_error).toBe(true);

		const result = finalize(raw, { output_type: "numeric", output_config: outputConfig }, false);
		expect(result.skip_reason).toBe("hog_input_error");
		expect(isTerminalUserErrorResult(result)).toBe(false);
	});

	it("turns the evaluation off for =~ on a list, as Python's VM refuses it, and skips like on one", () => {
		const properties = { $ai_input: "in", $ai_output: "out", x: ["a"] };
		const regex = runHogEval(
			compileEvaluationHog("return properties.x =~ 'a'"),
			createMockEventData({ properties }),
		);
		expect(regex.error).toBe(
			"Runtime error: Function match requires input to be a string, got list",
		);
		expect(hasKey(regex, "user_input_error")).toBe(false);

		const like = runHogEval(
			compileEvaluationHog("return properties.x like '%a%'"),
			createMockEventData({ properties }),
		);
		expect(like.error).toBe("TypeError: expected string or bytes-like object, got 'list'");
		expect(like.user_input_error).toBe(true);
	});

	it("passes over an empty list on =~, as Python's falsy value is no match", () => {
		const result = runHogEval(
			compileEvaluationHog("return properties.x =~ 'a'"),
			createMockEventData({ properties: { x: [] } }),
		);
		expect(result).toStrictEqual({ verdict: false, reasoning: "", error: null });
	});

	it("extracts nothing with an invalid pattern, where matching with one is the code's error", () => {
		expect(generation("return extractRegex('abc', '(') == ''").verdict).toBe(true);
		expect(generation("return 'abc' =~ '('").error).toMatch(
			/^Runtime error: Invalid regex pattern: /,
		);
	});

	it.each([
		["return [1, 'a']", "list: [1, 'a']"],
		["return {'a': null}", "dict: {'a': None}"],
		["return 0.5", "float: 0.5"],
		["return 'x'", "str: x"],
		["return (1, 'a')", "tuple: (1, 'a')"],
	])("names a wrong type as Python does: %s", (source, named) => {
		expect(generation(source).error).toBe(`Must return boolean, got ${named}`);
		expect(generation(source, { allowsNa: true }).error).toBe(
			`Must return boolean (or null if N/A is enabled), got ${named}`,
		);
	});

	it("is the consumer's Hog runner, over a stored evaluation and the generation that matched it", async () => {
		const runner: EvaluationRunners["hog"] = runHogEvalForEvent;
		const source = "print(event.distinct_id); return target.id == event.uuid";
		const evaluation: StoredEvaluation = {
			id: "ev-1",
			name: "Hog Eval",
			description: "",
			directory_id: null,
			enabled: true,
			status: "active",
			status_reason: null,
			status_reason_detail: null,
			evaluation_type: "hog",
			evaluation_config: { source, bytecode: compileEvaluationHog(source) },
			output_type: "boolean",
			output_config: { allows_na: false },
			conditions: [],
			target: "generation",
			target_config: {},
			model_configuration: null,
			created_at: 0,
			updated_at: 0,
			created_by: null,
			deleted: false,
		};
		const event: GenerationEvent = {
			uuid: "0190-a",
			event: "$ai_generation",
			distinct_id: "person-1",
			timestamp: "2026-10-01T12:00:00.000Z",
			properties: { $ai_input: "in", $ai_output: "out" },
		};

		expect(await runner(evaluation, event)).toStrictEqual({
			result_type: "boolean",
			reasoning: "person-1",
			allows_na: false,
			verdict: true,
		});
	});

	it("reads a generation's properties sent as JSON text", () => {
		const result = runHogEval(
			compileEvaluationHog("return properties.$ai_model == 'gpt-4' and output == 'out'"),
			createMockEventData({
				properties: JSON.stringify({ $ai_model: "gpt-4", $ai_output: "out" }),
			}),
		);
		expect(result.verdict).toBe(true);
	});

	it("refuses a pattern past 16,384 characters, as Python's VM refuses it", () => {
		const match = (doublings: number) =>
			generation(
				`let p := 'a'; let i := 0; while (i < ${doublings}) { p := concat(p, p); i := i + 1 } return 'abc' =~ p`,
			);

		expect(match(14)).toStrictEqual({ verdict: false, reasoning: "", error: null });
		expect(match(15).error).toBe(
			"Runtime error: Pattern exceeds 16384 characters. Use a shorter pattern.",
		);
	});

	it("allows the code 10 seconds by the VM's clock", () => {
		// The VM reads its clock at the start and at each function call; at a second a read, eight
		// calls take 9 seconds and twelve take 13.
		const event = createMockEventData();
		const run = (calls: number) => {
			const bytecode = compileEvaluationHog(`${"length('a')\n".repeat(calls)}return true`);
			let now = 0;
			const clock = vi.spyOn(Date, "now").mockImplementation(() => (now += 1000));
			try {
				return runHogEval(bytecode, event);
			} finally {
				clock.mockRestore();
			}
		};

		expect(run(8)).toStrictEqual({ verdict: true, reasoning: "", error: null });
		expect(run(12).error).toBe("Execution timed out (10s limit exceeded)");
	});

	it("reads an input or output held as null as empty text, as Python's coercion does", () => {
		const result = runHogEval(
			compileEvaluationHog("return input == '' and output == ''"),
			createMockEventData({
				event: "$ai_span",
				properties: { $ai_input_state: null, $ai_output_state: null },
			}),
		);
		expect(result.verdict).toBe(true);
	});

	it("reads a choice's content that is not text as text, where the message would read as JSON", () => {
		const result = runHogEval(
			compileEvaluationHog("return evaluation_events.1.output_text == '0'"),
			createMockEventData({
				properties: { $ai_output_choices: [{ message: { role: "assistant", content: 0 } }] },
			}),
		);
		expect(result.verdict).toBe(true);
	});

	it("turns the evaluation off for what the standard library refuses, as Python's VM raises it", () => {
		// An index of 0 the compiler cannot see: Python's VM raises it as its own error, not a TypeError.
		const raw = generation("let i := 0; return [1, 2][i] == 1");

		expect(raw.error).toBe("Runtime error: Hog arrays start from index 1");
		expect(hasKey(raw, "user_input_error")).toBe(false);
		expect(isTerminalUserErrorResult(finalize(raw, EVALUATION, false))).toBe(true);
	});

	it("builds no trace's events for code that reads only the globals of any target", () => {
		const trace = createTrace([
			createTraceEvent("$ai_generation", { $ai_input: "q", $ai_output: "a" }),
		]);
		const keys = (source: string) =>
			Object.keys(buildTraceHogGlobals(trace, "t", compileEvaluationHog(source))).sort();

		expect(keys("return length(evaluation_events) == 1")).toEqual(["evaluation_events", "trace"]);
		expect(keys("return target.type == 'trace'")).toEqual(["target", "trace"]);
		expect(keys("return length(events) == length(evaluation_events)")).toEqual([
			"evaluation_events",
			"events",
			"trace",
		]);
	});
});
