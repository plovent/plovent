/**
 * The `$ai_evaluation` event, held to PostHog's tests of it at `019dfc5109`
 * (`posthog/temporal/ai_observability/test_run_evaluation.py`): the emit
 * cases of `TestRunEvaluationWorkflow` (`test_emit_evaluation_event_activity`
 * and its trigger, skip-attribution, sentiment and N/A variants), the
 * numeric properties of `TestEvalResultModels`, and the stable uuid of
 * `TestRunLocalEvaluationActivity`. PostHog's emit goes through capture
 * with a Temporal activity around it; here the event is built, and the
 * consumer ingests it (`consumer.test.ts`), so these assert what is built.
 *
 * Reference values (uuids, a backfill's spread) were computed by Python's
 * `uuid` and `hashlib`, PostHog's own.
 *
 * Left out: the billing-limit cases (`test_emit_evaluation_event_activity_
 * billing_limit`), which are PostHog's capture refusing a team over quota,
 * where Plovent has no quota; the thin-reference hydration cases, which are
 * Temporal's payload limit; and the internal usage telemetry
 * (`capture_evaluation_run_usage`).
 *
 * Where Plovent differs by design: the uuid is derived from the evaluation
 * and the unit (`plovent://ai-evaluation/{evaluation}/{unit}`) rather than
 * from a Temporal workflow id, and a keyless judge's key type is
 * `workers_ai` where PostHog's is `posthog`.
 */

import { describe, expect, it } from "vitest";
import {
	backfillVerdictTimestamp,
	buildEvaluationEventProperties,
	evaluationEventUuid,
	generationEvaluationEvent,
	pythonIsoformat,
	uuid5,
} from "./event.ts";
import type { EvaluationResult, GenerationEvent } from "./types.ts";

const EVALUATION = { id: "eval-1", name: "Test Evaluation", evaluation_type: "llm_judge" as const };

/** PostHog's `create_mock_event_data`: a generation, its properties as given. */
function mockEvent(
	properties: Record<string, unknown> = {},
	timestamp = "2024-01-01T12:00:00.000Z",
): GenerationEvent {
	return {
		uuid: "gen-1",
		event: "$ai_generation",
		distinct_id: "user-1",
		timestamp,
		properties,
	};
}

const START = Date.parse("2024-01-01T12:00:00Z");

describe("TestRunEvaluationWorkflow", () => {
	it("test_emit_evaluation_event_activity", () => {
		const result: EvaluationResult = {
			result_type: "boolean",
			verdict: true,
			reasoning: "Test passed",
			allows_na: false,
			model: "gpt-5-mini",
			provider: "openai",
			input_tokens: 42,
			output_tokens: 18,
		};
		const emitted = generationEvaluationEvent(EVALUATION, mockEvent(), result, START);
		expect(emitted.event).toBe("$ai_evaluation");
		expect(emitted.distinct_id).toBe("user-1");
		const props = emitted.properties;
		expect(props.$ai_evaluation_result).toBe(true);
		expect(props.$ai_evaluation_result_type).toBe("boolean");
		expect(props.$ai_model).toBe("gpt-5-mini");
		expect(props.$ai_provider).toBe("openai");
		expect(props.$ai_input_tokens).toBe(42);
		expect(props.$ai_output_tokens).toBe(18);
		expect(props.$ai_evaluation_type).toBe("online");
	});

	it.each([
		["live", undefined],
		["backfill", "bf-1"],
	] as const)(
		"test_emit_evaluation_event_activity_stamps_trigger_and_timestamp[%s]",
		(expectedTrigger, backfillId) => {
			const event = mockEvent({}, "2026-08-01T12:00:00.000Z");
			const start = Date.parse("2026-09-01T12:00:00Z");
			const result: EvaluationResult = {
				result_type: "boolean",
				verdict: true,
				reasoning: "Test passed",
				allows_na: false,
			};
			const emitted = generationEvaluationEvent(
				EVALUATION,
				event,
				result,
				start,
				backfillId ? { backfillId } : {},
			);
			const props = emitted.properties;
			expect(props.$ai_evaluation_trigger).toBe(expectedTrigger);
			if (backfillId) {
				expect(props.$ai_evaluation_backfill_id).toBe(backfillId);
				// Offset inside the unit's second, so verdicts that would share a time no longer do.
				expect(emitted.timestamp).toBe(
					new Date(
						backfillVerdictTimestamp(
							Date.parse(event.timestamp),
							EVALUATION.id,
							backfillId,
							event.uuid,
						),
					).toISOString(),
				);
			} else {
				expect(props).not.toHaveProperty("$ai_evaluation_backfill_id");
				expect(emitted.timestamp).toBe(new Date(start).toISOString());
			}
		},
	);

	it.each([
		// Nothing reached a provider, so attributing a model would invent a call that never ran.
		["no_call_made", "trace_errored", undefined, undefined, 0, 0, false],
		// The model ran and billed before its answer turned out to be unreadable.
		["call_billed", "unparsable_response", "gpt-5-mini", "openai", 11, 7, true],
	] as const)(
		"test_emit_evaluation_event_activity_attributes_only_a_skip_that_called_a_model[%s]",
		(_id, skipReason, model, provider, inputTokens, outputTokens, expectsAttribution) => {
			const result: EvaluationResult = {
				result_type: "boolean",
				verdict: false,
				reasoning: "Evaluation skipped.",
				input_tokens: inputTokens,
				output_tokens: outputTokens,
				total_tokens: inputTokens + outputTokens,
				is_byok: false,
				key_id: null,
				allows_na: false,
				skipped: true,
				skip_reason: skipReason,
				...(model && provider ? { model, provider } : {}),
			};
			const props = generationEvaluationEvent(EVALUATION, mockEvent(), result, START).properties;
			expect(props.$ai_evaluation_skipped).toBe(true);
			expect(props.$ai_evaluation_skip_reason).toBe(skipReason);
			expect(props.$ai_evaluation_result_type).toBe("boolean");
			expect(props.$ai_evaluation_result).toBe(false);
			if (expectsAttribution) {
				expect(props.$ai_model).toBe(model);
				expect(props.$ai_provider).toBe(provider);
				expect(props.$ai_input_tokens).toBe(inputTokens);
				expect(props.$ai_output_tokens).toBe(outputTokens);
			} else {
				for (const key of [
					"$ai_model",
					"$ai_provider",
					"$ai_input_tokens",
					"$ai_output_tokens",
					"$ai_evaluation_model",
					"$ai_evaluation_provider",
					"$ai_evaluation_key_type",
					"$ai_evaluation_key_id",
				]) {
					expect(props, `${key} must be omitted when no model was called`).not.toHaveProperty(key);
				}
			}
		},
	);

	it("test_emit_evaluation_event_activity_sentiment_omits_boolean_and_cost_props", () => {
		const result: EvaluationResult = {
			result_type: "sentiment",
			reasoning: "Classified 1 user message as positive.",
			sentiment_label: "positive",
			sentiment_score: 0.9,
			sentiment_scores: { positive: 0.9, neutral: 0.08, negative: 0.02 },
			sentiment_messages: {
				"0": {
					label: "positive",
					score: 0.9,
					scores: { positive: 0.9, neutral: 0.08, negative: 0.02 },
				},
			},
			sentiment_message_count: 1,
		};
		const props = generationEvaluationEvent(
			{ id: "eval-1", name: "Sentiment Evaluation", evaluation_type: "sentiment" },
			mockEvent({ $ai_trace_id: "trace-1" }),
			result,
			START,
		).properties;
		expect(props.$ai_evaluation_runtime).toBe("sentiment");
		expect(props.$ai_evaluation_result_type).toBe("sentiment");
		expect(props.$ai_sentiment_label).toBe("positive");
		expect(props.$ai_sentiment_score).toBe(0.9);
		expect(props.$ai_sentiment_message_count).toBe(1);
		expect(props).not.toHaveProperty("$ai_evaluation_result");
		expect(props).not.toHaveProperty("$ai_evaluation_allows_na");
		expect(props).not.toHaveProperty("$ai_model");
		expect(props).not.toHaveProperty("$ai_provider");
	});

	it("test_emit_evaluation_event_activity_sentiment_skipped_omits_sentiment_props", () => {
		const result: EvaluationResult = {
			result_type: "sentiment",
			reasoning: "No user messages found; sentiment evaluation skipped.",
			skipped: true,
			skip_reason: "no_user_messages",
		};
		const props = generationEvaluationEvent(
			{ id: "eval-1", name: "Sentiment Evaluation", evaluation_type: "sentiment" },
			mockEvent({ $ai_trace_id: "trace-1" }),
			result,
			START,
		).properties;
		expect(props.$ai_evaluation_result_type).toBe("sentiment");
		expect(props.$ai_evaluation_skipped).toBe(true);
		expect(props.$ai_evaluation_skip_reason).toBe("no_user_messages");
		for (const key of [
			"$ai_sentiment_label",
			"$ai_sentiment_score",
			"$ai_sentiment_scores",
			"$ai_sentiment_messages",
			"$ai_sentiment_message_count",
			"$ai_evaluation_result",
			"$ai_evaluation_allows_na",
		])
			expect(props).not.toHaveProperty(key);
	});

	it("test_emit_evaluation_event_activity_allows_na_applicable", () => {
		const props = generationEvaluationEvent(
			EVALUATION,
			mockEvent(),
			{
				result_type: "boolean",
				verdict: true,
				reasoning: "Test passed",
				applicable: true,
				allows_na: true,
			},
			START,
		).properties;
		expect(props.$ai_evaluation_result).toBe(true);
		expect(props.$ai_evaluation_result_type).toBe("boolean");
		expect(props.$ai_evaluation_applicable).toBe(true);
		expect(props.$ai_evaluation_allows_na).toBe(true);
	});

	it("test_emit_evaluation_event_activity_allows_na_not_applicable", () => {
		const props = generationEvaluationEvent(
			EVALUATION,
			mockEvent(),
			{
				result_type: "boolean",
				verdict: null,
				reasoning: "Not applicable",
				applicable: false,
				allows_na: true,
			},
			START,
		).properties;
		expect(props.$ai_evaluation_result_type).toBe("boolean");
		expect(props).not.toHaveProperty("$ai_evaluation_result");
		expect(props.$ai_evaluation_applicable).toBe(false);
		expect(props.$ai_evaluation_allows_na).toBe(true);
	});
});

describe("TestEvalResultModels", () => {
	it.each([
		[
			{ score: 0, score_min: 0, score_max: 1 },
			{
				$ai_evaluation_numeric_result: 0,
				$ai_evaluation_numeric_result_min: 0,
				$ai_evaluation_numeric_result_max: 1,
			},
		],
		[{ applicable: false }, {}],
		[{ skipped: true, skip_reason: "trace_not_found" }, {}],
	] as const)("test_numeric_event_properties[%#]", (extra, expected) => {
		const properties = buildEvaluationEventProperties(
			{ id: "eval", name: "Quality", evaluation_type: "hog" },
			{ result_type: "numeric", reasoning: "Quality", allows_na: true, ...extra },
			Date.parse("2026-07-01T00:00:00Z"),
		);
		expect(properties.$ai_evaluation_result_type).toBe("numeric");
		for (const key of ["$ai_evaluation_result", "$ai_score", "$ai_score_min", "$ai_score_max"])
			expect(properties).not.toHaveProperty(key);
		const numeric = Object.fromEntries(
			Object.entries(properties).filter(([key]) =>
				[
					"$ai_evaluation_numeric_result",
					"$ai_evaluation_numeric_result_min",
					"$ai_evaluation_numeric_result_max",
				].includes(key),
			),
		);
		expect(numeric).toEqual(expected);
	});
});

describe("TestRunLocalEvaluationActivity", () => {
	it("test_emit_event_uuid_is_stable_across_activity_attempts", () => {
		const result: EvaluationResult = { result_type: "boolean", verdict: true, reasoning: "ok" };
		const first = generationEvaluationEvent(EVALUATION, mockEvent(), result, START);
		const retried = generationEvaluationEvent(EVALUATION, mockEvent(), result, START + 60_000);
		expect(retried.uuid).toBe(first.uuid);
	});
});

describe("Plovent: the event's identity and time", () => {
	it("derives the uuid as Python's uuid5 over the URL namespace does", () => {
		expect(evaluationEventUuid("eval-1", "gen-1")).toBe("4a309367-7446-531b-80cf-83f6f84aa213");
		expect(uuid5("6ba7b811-9dad-11d1-80b4-00c04fd430c8", "ünïcode/✓")).toBe(
			"ffeed534-355f-5c59-9bfd-014b29cd2df1",
		);
	});

	it("gives a one-off run and a rerunning backfill uuids of their own", () => {
		expect(evaluationEventUuid("eval-1", "gen-1", { runId: "run-9" })).toBe(
			"7e372e26-6d53-5949-85ea-b6c615b3c392",
		);
		expect(evaluationEventUuid("eval-1", "gen-1", { rerunBackfillId: "bf-1" })).toBe(
			"d9160058-1551-5344-be33-05bf04ad8a71",
		);
	});

	it("spreads a backfilled verdict inside its unit's second, to the millisecond", () => {
		// Python: 2026-08-01T12:00:00.782061+00:00.
		expect(
			backfillVerdictTimestamp(Date.parse("2026-08-01T12:00:00Z"), "eval-1", "bf-1", "gen-1"),
		).toBe(Date.parse("2026-08-01T12:00:00.782Z"));
	});

	it("says a numeric result's applicability only where N/A is allowed", () => {
		const without = buildEvaluationEventProperties(
			{ id: "eval", name: "Quality", evaluation_type: "hog" },
			{ result_type: "numeric", reasoning: "Quality", allows_na: false, score: 3 },
			START,
		);
		expect(without).not.toHaveProperty("$ai_evaluation_applicable");
		expect(without.$ai_evaluation_numeric_result).toBe(3);
	});

	it("writes the run's start as Python's isoformat does", () => {
		expect(pythonIsoformat(Date.parse("2024-01-01T12:00:00Z"))).toBe("2024-01-01T12:00:00+00:00");
		expect(pythonIsoformat(Date.parse("2024-01-01T12:00:00.123Z"))).toBe(
			"2024-01-01T12:00:00.123000+00:00",
		);
	});

	it("carries a Workers AI judge's own price, which ingest keeps", () => {
		const props = buildEvaluationEventProperties(
			EVALUATION,
			{
				result_type: "boolean",
				verdict: true,
				reasoning: "ok",
				model: "@cf/google/gemma-4-26b-a4b-it",
				provider: "workers_ai",
				key_type: "workers_ai",
				input_tokens: 3000,
				output_tokens: 200,
				input_cost_usd: 0.0003,
				output_cost_usd: 0.00006,
			},
			START,
		);
		expect(props.$ai_evaluation_key_type).toBe("workers_ai");
		expect(props.$ai_input_cost_usd).toBe(0.0003);
		expect(props.$ai_output_cost_usd).toBe(0.00006);
		expect(props.$ai_total_cost_usd).toBeCloseTo(0.00036, 12);
	});

	it("keeps a judge's unknown token counts null, as Python's dict.get keeps a held None", () => {
		const props = buildEvaluationEventProperties(
			EVALUATION,
			{
				result_type: "boolean",
				verdict: true,
				reasoning: "",
				model: "@cf/cloudflare/clef-flash",
				provider: "workers_ai",
				input_tokens: null,
				output_tokens: null,
			},
			START,
		);
		expect(props.$ai_input_tokens).toBeNull();
		expect(props.$ai_output_tokens).toBeNull();
		// Absent, they are PostHog's default 0.
		const absent = buildEvaluationEventProperties(
			EVALUATION,
			{ result_type: "boolean", verdict: true, reasoning: "", model: "gpt-5-mini" },
			START,
		);
		expect([absent.$ai_input_tokens, absent.$ai_output_tokens, absent.$ai_provider]).toEqual([
			0,
			0,
			"openai",
		]);
	});

	it("copies the generation's prompt name and version, and links the trace and session", () => {
		const props = generationEvaluationEvent(
			EVALUATION,
			mockEvent({
				$ai_trace_id: "trace-1",
				$session_id: "session-1",
				$ai_prompt_name: "support",
				$ai_prompt_version: 3,
			}),
			{ result_type: "boolean", verdict: true, reasoning: "ok" },
			START,
		).properties;
		expect(props).toMatchObject({
			$ai_target_event_id: "gen-1",
			$ai_target_event_type: "$ai_generation",
			$ai_target_id: "gen-1",
			$ai_target_type: "generation_uuid",
			$ai_trace_id: "trace-1",
			$session_id: "session-1",
			$ai_prompt_name: "support",
			$ai_prompt_version: 3,
		});
	});
});
