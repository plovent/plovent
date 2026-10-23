/**
 * Sentiment evaluations, held to PostHog's tests of them at `019dfc5109`:
 *
 * - `posthog/temporal/ai_observability/sentiment/tests/test_extraction.py`,
 *   whole: 31 cases, 31 here;
 * - `posthog/temporal/ai_observability/sentiment/tests/test_utils.py`, whole:
 *   8 cases, 8 here;
 * - `TestExecuteSentimentEvalActivity` of
 *   `posthog/temporal/ai_observability/test_run_evaluation.py`: 4 cases, 4
 *   here, with a stub `classify` where PostHog patches its model's;
 * - `posthog/hogql_queries/ai/test/test_sentiment_evaluations.py`: 7 cases, 7
 *   here. PostHog's tests patch the HogQL read to answer the rows they
 *   insert, so no SQL runs in them; here those rows go straight to the
 *   aggregation, which is all those tests decide.
 *
 * Each test is named after PostHog's, a parameterized one's rows after their
 * names.
 *
 * Left out: `sentiment/tests/test_model.py` (6 cases), which tests the ONNX
 * pipeline PostHog runs — loading it, its batches of 32, the lock that keeps
 * a second thread out of it. Plovent runs no local model. What that file
 * also checks of how scores are read — rounded, a missing label 0, the
 * margin applied, nothing asked for no texts — is held here by Plovent's
 * own tests of the Clef classifier.
 *
 * Where Plovent differs by design:
 * - The activity's tests call `runSentimentEval`, which PostHog's activity
 *   only wraps; their database fixtures (an organization, a team, a stored
 *   evaluation) are not needed, as the evaluation is handed in.
 * - The classifier is Clef on Workers AI, asked one question a message.
 *
 * Plovent's own, marked so: the Clef request made and its answer read,
 * through a fake `AI` binding answering in Clef's documented shape
 * (`schema-output.json`); Python's counting of characters and its
 * arithmetic, where JavaScript's differs; rules of PostHog's code its tests
 * leave loose — the bounds as numbers rather than its constants, ties, the
 * cut's corners, `float()` and `int()` of stored values, the refusals and
 * the reasoning; and the read's latest-evaluation rule and lookups, which
 * PostHog leaves to its SQL and its trace runners. Where PostHog's code
 * decides an expected value, it was computed by running PostHog's functions.
 */

import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { bindingTransport, GATEWAY_OPTION, inferenceError } from "./models/binding.fixture.ts";
import { RetryableRateLimitError, StructuredOutputParseError } from "./models/errors.ts";
import { NonRetryableRunError } from "./runerror.ts";
import {
	buildGenerationResult,
	buildSentimentActivityResult,
	CLEF_SENTIMENT_MODEL,
	classifySentiment,
	clefSentimentClassifier,
	extractSentimentEvalMessages,
	extractUserMessagesIndividually,
	generationSentimentLimit,
	generationSentimentLookup,
	generationSentimentLookupIds,
	HEAD_TAIL_SEPARATOR,
	isToolResultMessage,
	latestSentimentRows,
	normalizeSentimentResult,
	type PendingClassification,
	runSentimentEval,
	SENTIMENT_EVAL_MAX_MESSAGE_CHARS,
	SENTIMENT_EVAL_MESSAGE_HEAD_CHARS,
	SENTIMENT_MAX_MESSAGE_CHARS,
	SENTIMENT_MAX_USER_MESSAGES,
	SENTIMENT_QUESTION,
	type SentimentClassify,
	type SentimentEvaluationEvent,
	sentimentForGeneration,
	sentimentFromClefAnswer,
	type SentimentResult,
	selectSentimentLabel,
	traceSentimentFromRows,
	truncateToHeadTail,
	truncateToTokenLimit,
} from "./sentiment.ts";
import type { GenerationEvent } from "./types.ts";

describe("test_extraction", () => {
	describe("TestExtractUserMessagesIndividually", () => {
		it.each([
			["none_input", null, []],
			["empty_string", "", []],
			["plain_string", "hello", [[0, "hello"]]],
			["single_user_dict", { role: "user", content: "hi" }, [[0, "hi"]]],
			["non_user_dict", { role: "system", content: "hi" }, []],
			["dict_empty_content", { role: "user", content: "" }, []],
			[
				"list_filters_to_user_only",
				[
					{ role: "system", content: "sys" },
					{ role: "user", content: "a" },
					{ role: "assistant", content: "b" },
					{ role: "user", content: "c" },
				],
				[
					[1, "a"],
					[3, "c"],
				],
			],
			["empty_list", [], []],
			["integer_input", 123, []],
			[
				"anthropic_tool_result_skipped",
				[
					{ role: "user", content: "tell me a joke" },
					{ role: "assistant", content: [{ type: "tool_use", name: "joke_tool", input: {} }] },
					{
						role: "user",
						content: [
							{ type: "tool_result", tool_use_id: "toolu_01", content: "Why did the chicken..." },
						],
					},
					{ role: "user", content: "haha nice" },
				],
				[
					[0, "tell me a joke"],
					[3, "haha nice"],
				],
			],
			[
				"anthropic_conversation_with_tool_results",
				[
					{ role: "user", content: "hi" },
					{ role: "user", content: "im sad" },
					{ role: "user", content: "tell me a joke" },
					{
						role: "user",
						content: [{ type: "tool_result", tool_use_id: "t1", content: "Joke: ..." }],
					},
					{ role: "user", content: "uh makes me sadder" },
					{
						role: "user",
						content: [{ type: "tool_result", tool_use_id: "t2", content: "Better joke: ..." }],
					},
					{ role: "user", content: "haha ok thats better lol thanks" },
					{ role: "user", content: "bye" },
				],
				[
					[0, "hi"],
					[1, "im sad"],
					[2, "tell me a joke"],
					[4, "uh makes me sadder"],
					[6, "haha ok thats better lol thanks"],
					[7, "bye"],
				],
			],
		] as const)("test_extract_user_messages_individually %s", (_name, aiInput, expected) => {
			expect(extractUserMessagesIndividually(aiInput)).toEqual(expected);
		});

		it("test_limits_to_max_user_messages", () => {
			const messages = Array.from({ length: SENTIMENT_MAX_USER_MESSAGES + 10 }, (_, i) => ({
				role: "user",
				content: `msg-${i}`,
			}));
			const result = extractUserMessagesIndividually(messages);
			expect(result).toHaveLength(SENTIMENT_MAX_USER_MESSAGES);
			// Keeps the last N messages, their original indices kept.
			expect(result[0]).toEqual([10, "msg-10"]);
			expect(result.at(-1)).toEqual([
				SENTIMENT_MAX_USER_MESSAGES + 9,
				`msg-${SENTIMENT_MAX_USER_MESSAGES + 9}`,
			]);
		});
	});

	describe("TestIsToolResultMessage", () => {
		it.each([
			["none", null, false],
			["empty_string", "", false],
			["plain_string", "hello", false],
			["empty_list", [], false],
			["text_blocks", [{ type: "text", text: "hi" }], false],
			["single_tool_result", [{ type: "tool_result", tool_use_id: "t1", content: "ok" }], true],
			[
				"multiple_tool_results",
				[
					{ type: "tool_result", tool_use_id: "t1", content: "a" },
					{ type: "tool_result", tool_use_id: "t2", content: "b" },
				],
				true,
			],
			[
				"mixed_text_and_tool_result",
				[
					{ type: "text", text: "hi" },
					{ type: "tool_result", tool_use_id: "t1", content: "a" },
				],
				false,
			],
			["dict_not_list", { type: "tool_result", tool_use_id: "t1", content: "a" }, false],
		] as const)("test_is_tool_result_message %s", (_name, content, expected) => {
			expect(isToolResultMessage(content)).toBe(expected);
		});
	});

	describe("TestTruncateToTokenLimit", () => {
		it.each([
			["short_text", "hi", 100, "hi"],
			["exact_limit", "abcde", 5, "abcde"],
			["over_limit_takes_tail", "abcdefgh", 5, "defgh"],
			["empty_string", "", 100, ""],
		] as const)("test_truncation %s", (_name, text, maxChars, expected) => {
			expect(truncateToTokenLimit(text, maxChars)).toBe(expected);
		});

		it("test_default_max_chars_from_constants", () => {
			const shortText = "x".repeat(SENTIMENT_MAX_MESSAGE_CHARS - 1);
			expect(truncateToTokenLimit(shortText)).toBe(shortText);

			const longText = "x".repeat(SENTIMENT_MAX_MESSAGE_CHARS + 100);
			expect(truncateToTokenLimit(longText)).toHaveLength(SENTIMENT_MAX_MESSAGE_CHARS);
		});
	});

	describe("TestTruncateToHeadTail", () => {
		it.each([
			["short_text", "short", 100, 30, "short"],
			[
				"keeps_head_and_tail",
				"h".repeat(400) + "m".repeat(400) + "t".repeat(800),
				1000,
				300,
				"h".repeat(300) + HEAD_TAIL_SEPARATOR + "t".repeat(1000 - HEAD_TAIL_SEPARATOR.length - 300),
			],
			["head_chars_zero_uses_tail", "abcdefgh", 5, 0, "defgh"],
		] as const)("test_truncation %s", (_name, text, maxChars, headChars, expected) => {
			expect(truncateToHeadTail(text, maxChars, headChars)).toBe(expected);
		});
	});

	describe("TestExtractSentimentEvalMessages", () => {
		it("test_keeps_only_last_user_message", () => {
			const messages = [
				{ role: "user", content: "first" },
				{ role: "assistant", content: "reply" },
				{ role: "user", content: "second" },
			];
			expect(extractSentimentEvalMessages(messages)).toEqual([[2, "second"]]);
		});

		it("test_applies_head_tail_truncation_to_last_user_message", () => {
			const longMessage = "h".repeat(400) + "m".repeat(400) + "t".repeat(800);
			const result = extractSentimentEvalMessages([{ role: "user", content: longMessage }]);
			const tailChars =
				SENTIMENT_EVAL_MAX_MESSAGE_CHARS -
				HEAD_TAIL_SEPARATOR.length -
				SENTIMENT_EVAL_MESSAGE_HEAD_CHARS;

			expect(result).toHaveLength(1);
			const [messageIndex, text] = result[0] ?? [];
			expect(messageIndex).toBe(0);
			expect(text).toHaveLength(SENTIMENT_EVAL_MAX_MESSAGE_CHARS);
			expect(text?.startsWith("h".repeat(SENTIMENT_EVAL_MESSAGE_HEAD_CHARS))).toBe(true);
			expect(text?.endsWith("t".repeat(tailChars))).toBe(true);
		});
	});
});

describe("test_utils", () => {
	describe("TestSelectSentimentLabel", () => {
		it.each([
			// A near tie between a polar label and neutral resolves to neutral (the terse-query case).
			["coin_flip_negative", { negative: 0.504, neutral: 0.468, positive: 0.028 }, "neutral"],
			["coin_flip_positive", { negative: 0.02, neutral: 0.49, positive: 0.49 }, "neutral"],
			// Confident polar labels are kept.
			["clear_negative", { negative: 0.8, neutral: 0.15, positive: 0.05 }, "negative"],
			["clear_positive", { negative: 0.05, neutral: 0.15, positive: 0.8 }, "positive"],
			// A neutral winner is always neutral.
			["neutral_winner", { negative: 0.2, neutral: 0.7, positive: 0.1 }, "neutral"],
			// A gap exactly at the margin is not enough to promote: it must beat it.
			["exactly_at_margin", { negative: 0.55, neutral: 0.4, positive: 0.05 }, "neutral"],
			// A gap just past the margin promotes the polar label.
			["just_past_margin", { negative: 0.57, neutral: 0.4, positive: 0.03 }, "negative"],
		] as const)("test_select_sentiment_label %s", (_name, scores, expected) => {
			expect(selectSentimentLabel(scores)).toBe(expected);
		});
	});

	describe("TestBuildGenerationResult", () => {
		it("test_applies_neutral_margin_to_generation_label", () => {
			const pending: PendingClassification[] = [
				{ trace_id: "t", gen_uuid: "g", msg_index: 17, text: "retention graph for these people" },
			];
			// Coin-flip scores that argmax to negative but should resolve to neutral.
			const classification: SentimentResult[] = [
				{
					label: "neutral",
					score: 0.468,
					scores: { negative: 0.504, neutral: 0.468, positive: 0.028 },
				},
			];

			const result = buildGenerationResult("g", pending, classification);

			expect(result.label).toBe("neutral");
			expect(result.messages["17"]?.scores).toEqual({
				negative: 0.504,
				neutral: 0.468,
				positive: 0.028,
			});
		});
	});
});

/** PostHog's `create_mock_event_data`: a generation now, of a test user, with these properties. */
const createMockEventData = (properties: Record<string, unknown>): GenerationEvent => ({
	uuid: randomUUID(),
	event: "$ai_generation",
	distinct_id: "test-user",
	timestamp: new Date().toISOString(),
	properties,
});

const SENTIMENT_EVALUATION = {
	id: "sentiment-eval-id",
	name: "Sentiment Eval",
	evaluation_type: "sentiment",
	evaluation_config: { source: "user_messages" },
	output_type: "sentiment",
	output_config: {},
} as const;

/** A classifier that answers `results` whatever it is asked: PostHog's patched `classify`. */
const classifyAnswering = (results: SentimentResult[]) =>
	vi.fn<SentimentClassify>(async () => results);

describe("test_run_evaluation", () => {
	describe("TestExecuteSentimentEvalActivity", () => {
		it("test_sentiment_eval_classifies_user_messages", async () => {
			const eventData = createMockEventData({
				$ai_input: [
					{ role: "system", content: "Be helpful." },
					{ role: "user", content: "I love this answer." },
					{ role: "assistant", content: "Thanks!" },
				],
				$ai_output: "Thanks!",
			});
			const classify = classifyAnswering([
				{ label: "positive", score: 0.9, scores: { positive: 0.9, neutral: 0.08, negative: 0.02 } },
			]);

			const result = await runSentimentEval(SENTIMENT_EVALUATION, eventData, classify);

			expect(classify).toHaveBeenCalledOnce();
			expect(classify).toHaveBeenCalledWith(["I love this answer."]);
			expect(result).not.toHaveProperty("verdict");
			expect(result.sentiment_label).toBe("positive");
			expect(result.sentiment_score).toBe(0.9);
			expect(result.sentiment_message_count).toBe(1);
			expect(result.sentiment_messages?.["1"]?.label).toBe("positive");
		});

		it("test_sentiment_eval_classifies_only_last_user_message", async () => {
			const lastMessage =
				"I am really frustrated. ".repeat(20) + "Here are logs: ".repeat(80) + "please fix this";
			const eventData = createMockEventData({
				$ai_input: [
					{ role: "user", content: "Earlier context that should not be classified." },
					{ role: "assistant", content: "Can you share more detail?" },
					{ role: "user", content: lastMessage },
				],
				$ai_output: "I can help.",
			});
			const classify = classifyAnswering([
				{ label: "negative", score: 0.8, scores: { positive: 0.05, neutral: 0.15, negative: 0.8 } },
			]);

			const result = await runSentimentEval(SENTIMENT_EVALUATION, eventData, classify);

			expect(classify).toHaveBeenCalledOnce();
			expect(classify).toHaveBeenCalledWith([truncateToHeadTail(lastMessage)]);
			expect(result.sentiment_label).toBe("negative");
			expect(result.sentiment_message_count).toBe(1);
			expect(result.sentiment_messages?.["2"]?.label).toBe("negative");
		});

		it("test_sentiment_eval_skips_without_user_messages", async () => {
			const eventData = createMockEventData({
				$ai_input: [{ role: "assistant", content: "Hello" }],
			});
			const classify = classifyAnswering([]);

			const result = await runSentimentEval(SENTIMENT_EVALUATION, eventData, classify);

			expect(classify).not.toHaveBeenCalled();
			expect(result.skipped).toBe(true);
			expect(result.skip_reason).toBe("no_user_messages");
			expect(result.result_type).toBe("sentiment");
			expect(result).not.toHaveProperty("verdict");
			expect(result).not.toHaveProperty("sentiment_label");
			expect(result).not.toHaveProperty("sentiment_message_count");
		});

		it("test_sentiment_eval_skips_when_classifier_returns_nothing", async () => {
			const eventData = createMockEventData({
				$ai_input: [{ role: "user", content: "hello there" }],
			});

			const result = await runSentimentEval(SENTIMENT_EVALUATION, eventData, classifyAnswering([]));

			expect(result.skipped).toBe(true);
			expect(result.skip_reason).toBe("no_classifications");
			expect(result.result_type).toBe("sentiment");
			expect(result).not.toHaveProperty("sentiment_label");
		});
	});
});

describe("test_sentiment_evaluations", () => {
	/** PostHog's helper: one trace's row, its generations' tuples as the read answers them. */
	const loadTraceSentimentFromGenerationResults = (generationResults: unknown[]) =>
		traceSentimentFromRows([{ trace_id: "trace-1", generation_results: generationResults }]).get(
			"trace-1",
		);

	it("test_load_trace_sentiment_evaluations_aggregates_generation_tuples", () => {
		const sentiment = loadTraceSentimentFromGenerationResults([
			[
				"generation-1",
				"positive",
				0.9,
				{ positive: 0.9, neutral: 0.08, negative: 0.02 },
				{
					"0": {
						label: "positive",
						score: 0.9,
						scores: { positive: 0.9, neutral: 0.08, negative: 0.02 },
					},
				},
				1,
			],
		]);

		expect(sentiment?.label).toBe("positive");
		expect(sentiment?.score).toBe(0.9);
		expect(sentiment?.message_count).toBe(1);
		expect(sentiment?.messages["generation-1:0"]).toEqual({
			label: "positive",
			score: 0.9,
			scores: { positive: 0.9, neutral: 0.08, negative: 0.02 },
		});
	});

	it.each([
		[
			"falls_back_to_generation_scores_when_message_scores_are_empty",
			[
				[
					"generation-1",
					"negative",
					0.82,
					{ positive: 0.02, neutral: 0.16, negative: 0.82 },
					{ "0": { label: "neutral" } },
					1,
				],
			],
			"negative",
			0.82,
		],
		[
			"uses_message_scores_when_present",
			[
				[
					"generation-1",
					"negative",
					0.82,
					{ positive: 0.02, neutral: 0.16, negative: 0.82 },
					{
						"0": {
							label: "positive",
							score: 0.91,
							scores: { positive: 0.91, neutral: 0.08, negative: 0.01 },
						},
					},
					1,
				],
			],
			"positive",
			0.91,
		],
		[
			"uses_neutral_when_no_score_signal_exists",
			[["generation-1", "positive", null, {}, { "0": { label: "positive" } }, 1]],
			"neutral",
			0,
		],
		[
			"low_confidence_polar_aggregate_resolves_to_neutral",
			[
				[
					"generation-1",
					"negative",
					0.504,
					{ positive: 0.028, neutral: 0.468, negative: 0.504 },
					{
						"0": {
							label: "negative",
							score: 0.504,
							scores: { positive: 0.028, neutral: 0.468, negative: 0.504 },
						},
					},
					1,
				],
			],
			"neutral",
			0.468,
		],
	] as const)(
		"test_load_trace_sentiment_evaluations_handles_sparse_scores %s",
		(_name, generationResults, expectedLabel, expectedScore) => {
			const sentiment = loadTraceSentimentFromGenerationResults([...generationResults]);

			expect(sentiment?.label).toBe(expectedLabel);
			expect(sentiment?.score).toBe(expectedScore);
		},
	);

	it.each([
		[
			"string_values",
			"positive",
			"0.75",
			'{"positive":0.75,"neutral":0.2,"negative":0.05}',
			"2",
			0.75,
			2,
		],
		["invalid_label", "mixed", null, {}, null, 0, 0],
	] as const)(
		"test_normalize_sentiment_result_coerces_values %s",
		(_name, label, score, scores, messageCount, expectedScore, expectedMessageCount) => {
			const sentiment = normalizeSentimentResult(label, score, scores, {}, messageCount);

			expect(sentiment.score).toBe(expectedScore);
			expect(sentiment.message_count).toBe(expectedMessageCount);
		},
	);
});

// ---------------------------------------------------------------------------
// Plovent's own.

/**
 * Clef's answer to the sentiment question as its schema documents it
 * (`schema-output.json`): the model that answered, the option chosen with a
 * probability an option and a confidence, and the tokens used. The shared
 * fake binding (`bindingTransport`) answers these in turn.
 */
function clefAnswer(probabilities: Record<string, number>) {
	const [choice, confidence] = Object.entries(probabilities).sort(([, a], [, b]) => b - a)[0] ?? [];
	return {
		model: "clef-flash",
		answers: { sentiment: { type: "choice", choice, probabilities, confidence } },
		usage: { input_tokens: 61, output_tokens: 0 },
	};
}

describe("Plovent: the Clef classifier", () => {
	it("asks Clef one choice question about each text, the text its state", async () => {
		const { transport, calls } = bindingTransport([
			clefAnswer({ negative: 0.02, neutral: 0.08, positive: 0.9 }),
			clefAnswer({ negative: 0.8, neutral: 0.15, positive: 0.05 }),
		]);

		await clefSentimentClassifier(transport)(["I love this answer.", "This broke again."]);

		const question = {
			type: "choice",
			instructions: "What sentiment does the writer of this message express?",
			criteria: {
				negative: "Frustrated, annoyed, disappointed, angry or sad",
				neutral: "No clear feeling: a plain question, request, instruction or statement",
				positive: "Pleased, grateful, satisfied, enthusiastic or happy",
			},
		};
		expect(CLEF_SENTIMENT_MODEL).toBe("@cf/cloudflare/clef-flash");
		expect(SENTIMENT_QUESTION).toEqual(question);
		expect(calls).toEqual([
			{
				model: "@cf/cloudflare/clef-flash",
				inputs: {
					model: "clef-flash",
					state: "I love this answer.",
					questions: { sentiment: question },
				},
				options: undefined,
			},
			{
				model: "@cf/cloudflare/clef-flash",
				inputs: {
					model: "clef-flash",
					state: "This broke again.",
					questions: { sentiment: question },
				},
				options: undefined,
			},
		]);
	});

	it("asks the model it is given", async () => {
		const { transport, calls } = bindingTransport([
			clefAnswer({ negative: 0.1, neutral: 0.8, positive: 0.1 }),
		]);

		await clefSentimentClassifier(transport, "@cf/cloudflare/clef")(["Where is my invoice?"]);

		expect(calls[0]?.model).toBe("@cf/cloudflare/clef");
		expect(calls[0]?.inputs.model).toBe("clef");
	});

	it("goes through the deployment's gateway, its logs off", async () => {
		const { transport, calls } = bindingTransport(
			[clefAnswer({ negative: 0.1, neutral: 0.8, positive: 0.1 })],
			{ gateway: { id: "evals" } },
		);

		await clefSentimentClassifier(transport)(["Where is my invoice?"]);

		expect(calls[0]?.options).toEqual(GATEWAY_OPTION);
	});

	it("reads Clef's probabilities as the model's scores, highest first", async () => {
		const { transport } = bindingTransport([
			clefAnswer({ negative: 0.02, neutral: 0.08, positive: 0.9 }),
		]);

		const [result] = await clefSentimentClassifier(transport)(["I love this answer."]);

		expect(result).toEqual({
			label: "positive",
			score: 0.9,
			scores: { positive: 0.9, neutral: 0.08, negative: 0.02 },
		});
		// As PostHog's pipeline lists a text's scores.
		expect(Object.keys(result?.scores ?? {})).toEqual(["positive", "neutral", "negative"]);
	});

	it("resolves a near tie between a polar label and neutral to neutral", async () => {
		// As test_model.py's test_low_confidence_polar_score_resolves_to_neutral.
		const { transport } = bindingTransport([
			clefAnswer({ negative: 0.504, neutral: 0.468, positive: 0.028 }),
		]);

		const [result] = await clefSentimentClassifier(transport)(["retention graph for these people"]);

		expect(result?.label).toBe("neutral");
		expect(result?.score).toBe(0.468);
	});

	it("scores 0 a label the answer leaves out", () => {
		// As test_model.py's test_missing_labels_filled_with_zero. Clef's answers are checked whole,
		// so only an answer read directly can leave one out.
		const result = sentimentFromClefAnswer({
			type: "choice",
			choice: "positive",
			probabilities: { positive: 0.95 },
			confidence: 0.95,
		});

		expect(result.scores).toEqual({ positive: 0.95, neutral: 0, negative: 0 });
		expect(result.label).toBe("positive");
	});

	it("rounds probabilities to four places, an exact tie to even, as Python's round does", async () => {
		const { transport } = bindingTransport([
			clefAnswer({ negative: 0.03125, neutral: 0.15625, positive: 0.8125 }),
		]);

		const [result] = await clefSentimentClassifier(transport)(["Great, thanks!"]);

		expect(result?.scores).toEqual({ positive: 0.8125, neutral: 0.1562, negative: 0.0312 });
	});

	it("cannot read an answer without probabilities", async () => {
		expect(() =>
			sentimentFromClefAnswer({ type: "choice", choice: "positive", confidence: 0.9 }),
		).toThrow(StructuredOutputParseError);
		expect(() => sentimentFromClefAnswer(undefined)).toThrow(StructuredOutputParseError);

		const { transport } = bindingTransport([
			{
				model: "clef-flash",
				answers: { sentiment: { type: "choice", choice: "positive", confidence: 0.9 } },
				usage: { input_tokens: 61, output_tokens: 0 },
			},
		]);
		await expect(clefSentimentClassifier(transport)(["Great, thanks!"])).rejects.toThrow(
			StructuredOutputParseError,
		);
	});

	it("asks nothing for no texts", async () => {
		// As test_model.py's test_classify empty_input: the model is not even loaded.
		const { transport, calls } = bindingTransport([]);
		const classify = vi.fn<SentimentClassify>(clefSentimentClassifier(transport));

		expect(await classifySentiment([], classify)).toEqual([]);
		expect(classify).not.toHaveBeenCalled();
		expect(calls).toHaveLength(0);
	});

	it("fails the run where Clef's call fails, for the queue to try again", async () => {
		const { transport } = bindingTransport([
			inferenceError(3040, "Capacity temporarily exceeded, please try again."),
		]);
		const eventData = createMockEventData({ $ai_input: "Why is my bill so high?" });

		const run = runSentimentEval(
			SENTIMENT_EVALUATION,
			eventData,
			clefSentimentClassifier(transport),
		);

		await expect(run).rejects.toThrow(RetryableRateLimitError);
	});

	it("runs a sentiment evaluation on Clef end to end", async () => {
		const message = "This is the third time it has failed. I am fed up.";
		const { transport, calls } = bindingTransport([
			clefAnswer({ negative: 0.85, neutral: 0.1, positive: 0.05 }),
		]);
		const eventData = createMockEventData({
			$ai_input: [
				{ role: "system", content: "You are a support agent." },
				{ role: "user", content: [{ type: "text", text: message }] },
			],
			$ai_output_choices: [{ role: "assistant", content: "Sorry about that." }],
		});

		const result = await runSentimentEval(
			SENTIMENT_EVALUATION,
			eventData,
			clefSentimentClassifier(transport),
		);

		expect(calls.map((call) => call.inputs.state)).toEqual([message]);
		expect(result).toEqual({
			result_type: "sentiment",
			reasoning: "Classified 1 user message as negative.",
			sentiment_label: "negative",
			sentiment_score: 0.85,
			sentiment_scores: { positive: 0.05, neutral: 0.1, negative: 0.85 },
			sentiment_messages: {
				"1": {
					label: "negative",
					score: 0.85,
					scores: { negative: 0.85, neutral: 0.1, positive: 0.05 },
				},
			},
			sentiment_message_count: 1,
		});
	});
});

describe("Plovent: Python's counting and arithmetic", () => {
	it("counts characters as Python does, in code points rather than UTF-16 units", () => {
		const smile = "\u{1F600}";
		// 600 characters, 1,200 UTF-16 units: under the bound, as Python counts.
		expect(truncateToHeadTail(smile.repeat(600))).toBe(smile.repeat(600));

		// PostHog's bounds, spelled out: 1,000 characters, the first 300, `\n...\n`, the last 695.
		const cut = truncateToHeadTail(smile.repeat(1200));
		expect([...cut]).toHaveLength(1000);
		expect(cut).toBe(`${smile.repeat(300)}\n...\n${smile.repeat(695)}`);

		expect(truncateToTokenLimit(`x${smile.repeat(2000)}`)).toBe(smile.repeat(2000));
	});

	it("reads at most the last 50 user messages", () => {
		const messages = Array.from({ length: 80 }, (_, i) => ({ role: "user", content: `m${i}` }));
		expect(extractUserMessagesIndividually(messages)).toHaveLength(50);
	});

	it.each([
		["a bound no longer than the separator", "abcdefgh", 5, 2, "abcde"],
		["no room left for a tail", "abcdefghij", 8, 3, "abcdefgh"],
		["a short head", "abcdefghijkl", 9, 1, "a\n...\njkl"],
	] as const)("cuts %s as PostHog's code does", (_name, text, maxChars, headChars, expected) => {
		expect(truncateToHeadTail(text, maxChars, headChars)).toBe(expected);
	});

	it("breaks a tie for the top in the order the scores are listed, as Python's max does", () => {
		expect(selectSentimentLabel({ negative: 0.45, neutral: 0.1, positive: 0.45 })).toBe("negative");
		expect(selectSentimentLabel({ positive: 0.45, neutral: 0.1, negative: 0.45 })).toBe("positive");
	});

	const two = { "0": { label: "negative", score: 0.6 }, "1": { label: "neutral" } };
	it.each([
		["an empty score: the label's own", "", '{"positive": 0.6}', {}, 1, 0.6, 1],
		["digits with an underscore", "1_0", {}, {}, 1, 10, 1],
		["infinity", "inf", {}, {}, 1, Infinity, 1],
		["spaces round a number", " 0.5 ", {}, {}, 1, 0.5, 1],
		["hexadecimal: not a float", "0x10", { positive: 0.3 }, {}, 1, 0.3, 1],
		["a boolean: not a float", true, { positive: 0.3 }, {}, 1, 0.3, 1],
		["a count written as a float", null, {}, two, "5.0", 0, 2],
		["a float count, cut toward zero", null, {}, two, 1.7, 0, 1],
		["a zero count: the messages counted", null, {}, two, "0", 0, 2],
		["a boolean count", null, {}, two, true, 0, 2],
		["a count with spaces", null, {}, two, " 3 ", 0, 3],
	] as const)(
		"reads a stored %s as Python's float() and int() do",
		(_name, score, scores, messages, messageCount, expectedScore, expectedCount) => {
			const label =
				typeof score === "string" || typeof score === "boolean" ? "positive" : "neutral";
			const sentiment = normalizeSentimentResult(label, score, scores, messages, messageCount);

			expect(sentiment.score).toBe(expectedScore);
			expect(sentiment.message_count).toBe(expectedCount);
		},
	);

	it("averages scores as Python's sum adds them, compensated", () => {
		// Added one after another, the positive mean rounds to 0.4048; PostHog's 3.14 gets 0.4049.
		const generations = [0.6366, 0.2782, 0.3278, 0.3768].map((positive, at) => [
			`generation-${at + 1}`,
			"positive",
			positive,
			{ positive, neutral: 0.1, negative: 0.05 },
			{},
			1,
		]);

		const sentiment = traceSentimentFromRows([
			{ trace_id: "trace-1", generation_results: generations },
		]).get("trace-1");

		expect(sentiment).toEqual({
			label: "positive",
			score: 0.4049,
			scores: { positive: 0.4049, neutral: 0.1, negative: 0.05 },
			messages: {},
			message_count: 0,
		});
	});
});

describe("Plovent: the run", () => {
	it.each([
		[
			"another type",
			{ ...SENTIMENT_EVALUATION, evaluation_type: "llm_judge" },
			"Unsupported evaluation type: llm_judge",
		],
		[
			"another output",
			{ ...SENTIMENT_EVALUATION, output_type: "boolean" },
			"Unsupported output type: boolean. Supported types: 'sentiment'.",
		],
		[
			"another source",
			{ ...SENTIMENT_EVALUATION, evaluation_config: { source: "assistant_messages" } },
			"Unsupported sentiment source: assistant_messages. Supported sources: 'user_messages'.",
		],
	] as const)("refuses %s as PostHog's run does, for good", async (_name, evaluation, message) => {
		const classify = classifyAnswering([]);
		const eventData = createMockEventData({ $ai_input: "hello" });

		const run = runSentimentEval(evaluation, eventData, classify);

		await expect(run).rejects.toThrow(NonRetryableRunError);
		await expect(run).rejects.toThrow(message);
		expect(classify).not.toHaveBeenCalled();
	});

	it("labels a generation from its scores, each message keeping the classifier's label", async () => {
		// A classifier's own argmax, before the margin: the generation's label is PostHog's, from the scores.
		const classify = classifyAnswering([
			{
				label: "negative",
				score: 0.504,
				scores: { negative: 0.504, neutral: 0.468, positive: 0.028 },
			},
		]);
		const eventData = createMockEventData({ $ai_input: "retention graph for these people" });

		const result = await runSentimentEval(SENTIMENT_EVALUATION, eventData, classify);

		expect(result).toEqual({
			result_type: "sentiment",
			reasoning: "Classified 1 user message as neutral.",
			sentiment_label: "neutral",
			sentiment_score: 0.468,
			sentiment_scores: { positive: 0.028, neutral: 0.468, negative: 0.504 },
			sentiment_messages: {
				"0": {
					label: "negative",
					score: 0.504,
					scores: { negative: 0.504, neutral: 0.468, positive: 0.028 },
				},
			},
			sentiment_message_count: 1,
		});
	});

	it("counts a generation's messages, though fewer results came back, and only its own", () => {
		const positive = {
			label: "positive",
			score: 0.9,
			scores: { positive: 0.9, neutral: 0.08, negative: 0.02 },
		};
		const pending = (genUuid: string, msgIndex: number): PendingClassification => ({
			trace_id: "t",
			gen_uuid: genUuid,
			msg_index: msgIndex,
			text: "hi",
		});

		const result = buildGenerationResult(
			"g",
			[pending("g", 0), pending("other", 1), pending("g", 2)],
			[positive],
		);

		expect(result).toEqual({
			label: "positive",
			score: 0.9,
			scores: { positive: 0.9, neutral: 0.08, negative: 0.02 },
			messages: { "0": positive },
			message_count: 2,
		});
		expect(buildGenerationResult("g", [], [positive])).toEqual({
			label: "neutral",
			score: 0,
			scores: { positive: 0, neutral: 0, negative: 0 },
			messages: {},
			message_count: 0,
		});
	});

	it("joins a message's blocks as PostHog's _extract_content_text does", async () => {
		const classify = classifyAnswering([]);
		const eventData = createMockEventData({
			$ai_input: [
				{
					role: "user",
					content: [
						{ type: "text", text: "I" },
						{ content: "am" },
						{ x: 1 },
						"upset",
						5,
						{ text: null },
					],
				},
			],
		});

		await runSentimentEval(SENTIMENT_EVALUATION, eventData, classify);

		expect(classify).toHaveBeenCalledWith(["I am {'x': 1} upset None"]);
	});

	it("writes PostHog's reasoning: each skip's, and a count's plural", async () => {
		const noMessages = await runSentimentEval(
			SENTIMENT_EVALUATION,
			createMockEventData({ $ai_input: [] }),
			classifyAnswering([]),
		);
		expect(noMessages.reasoning).toBe("No user messages found; sentiment evaluation skipped.");

		const noClassifications = await runSentimentEval(
			SENTIMENT_EVALUATION,
			createMockEventData({ $ai_input: "hello" }),
			classifyAnswering([]),
		);
		expect(noClassifications.reasoning).toBe(
			"No sentiment classifications produced; sentiment evaluation skipped.",
		);

		const neutral = {
			label: "neutral",
			score: 0.8,
			scores: { positive: 0.1, neutral: 0.8, negative: 0.1 },
		};
		const twoMessages = buildSentimentActivityResult(
			"gen-1",
			"trace-1",
			[
				[0, "hi"],
				[2, "ok"],
			],
			[neutral, neutral],
		);
		expect(twoMessages.reasoning).toBe("Classified 2 user messages as neutral.");
		expect(twoMessages.sentiment_message_count).toBe(2);
	});

	it("reads properties that arrive as JSON text, and a configuration without a source", async () => {
		const classify = classifyAnswering([
			{ label: "neutral", score: 0.7, scores: { positive: 0.2, neutral: 0.7, negative: 0.1 } },
		]);
		const eventData = {
			uuid: randomUUID(),
			event: "$ai_generation",
			properties: JSON.stringify({ $ai_input: "How do I export a CSV?" }),
		};

		const result = await runSentimentEval(
			{ ...SENTIMENT_EVALUATION, evaluation_config: {} },
			eventData,
			classify,
		);

		expect(classify).toHaveBeenCalledWith(["How do I export a CSV?"]);
		expect(result.sentiment_label).toBe("neutral");
		expect(result.sentiment_messages).toHaveProperty("0");
	});
});

describe("Plovent: the read's latest evaluation per generation", () => {
	const evaluated = (
		traceId: string,
		generation: string,
		timestamp: number,
		sentiment: Record<string, unknown>,
	): SentimentEvaluationEvent => ({
		trace_id: traceId,
		timestamp,
		properties: {
			$ai_evaluation_runtime: "sentiment",
			$ai_target_event_id: generation,
			...sentiment,
		},
	});
	const scored = (label: string, scores: Record<string, number>) => ({
		$ai_sentiment_label: label,
		$ai_sentiment_score: scores[label],
		$ai_sentiment_scores: scores,
		$ai_sentiment_messages: { "0": { label, score: scores[label], scores } },
		$ai_sentiment_message_count: 1,
	});

	it("reads each generation's latest sentiment evaluation", () => {
		const rows = latestSentimentRows([
			evaluated(
				"trace-1",
				"gen-1",
				2_000,
				scored("negative", { positive: 0.05, neutral: 0.15, negative: 0.8 }),
			),
			evaluated(
				"trace-1",
				"gen-1",
				1_000,
				scored("positive", { positive: 0.9, neutral: 0.08, negative: 0.02 }),
			),
			evaluated(
				"trace-1",
				"gen-2",
				1_500,
				scored("positive", { positive: 0.7, neutral: 0.2, negative: 0.1 }),
			),
		]);

		expect(rows.map((row) => [row.generation_id, row.label, row.message_count])).toEqual([
			["gen-1", "negative", "1"],
			["gen-2", "positive", "1"],
		]);

		const lookup = generationSentimentLookup(rows);
		expect(lookup.by_generation_id.get("gen-1")?.label).toBe("negative");
		expect(lookup.by_trace_id.get("trace-1")).toEqual({
			// The means of the two latest: negative leads, clearing neutral by 0.275.
			label: "negative",
			score: 0.45,
			scores: { positive: 0.375, neutral: 0.175, negative: 0.45 },
			messages: {
				"gen-1:0": {
					label: "negative",
					score: 0.8,
					scores: { positive: 0.05, neutral: 0.15, negative: 0.8 },
				},
				"gen-2:0": {
					label: "positive",
					score: 0.7,
					scores: { positive: 0.7, neutral: 0.2, negative: 0.1 },
				},
			},
			message_count: 2,
		});
	});

	it("does not let a later evaluation that set no sentiment hide an earlier one", () => {
		// A skipped run's event carries no `$ai_sentiment_*`; ClickHouse's argMax passes its NULLs over.
		const rows = latestSentimentRows([
			evaluated(
				"trace-1",
				"gen-1",
				1_000,
				scored("positive", { positive: 0.9, neutral: 0.08, negative: 0.02 }),
			),
			evaluated("trace-1", "gen-1", 2_000, { $ai_evaluation_skipped: true }),
		]);

		expect(rows).toEqual([
			{
				trace_id: "trace-1",
				generation_id: "gen-1",
				label: "positive",
				score: "0.9",
				scores: { positive: 0.9, neutral: 0.08, negative: 0.02 },
				messages: {
					"0": {
						label: "positive",
						score: 0.9,
						scores: { positive: 0.9, neutral: 0.08, negative: 0.02 },
					},
				},
				message_count: "1",
			},
		]);
	});

	it("leaves out other runtimes, evaluations without a target, and counts unset or zero", () => {
		const positive = scored("positive", { positive: 0.9, neutral: 0.08, negative: 0.02 });
		const rows = latestSentimentRows([
			{
				trace_id: "trace-1",
				timestamp: 1_000,
				properties: { ...positive, $ai_evaluation_runtime: "hog", $ai_target_event_id: "gen-1" },
			},
			evaluated("trace-1", "", 1_000, positive),
			{
				trace_id: "trace-1",
				timestamp: 1_000,
				properties: { ...positive, $ai_evaluation_runtime: "sentiment" },
			},
			evaluated("trace-1", "gen-2", 1_000, { ...positive, $ai_sentiment_message_count: 0 }),
			evaluated("trace-1", "gen-3", 1_000, { $ai_evaluation_skipped: true }),
			evaluated("trace-1", "gen-4", 1_000, positive),
		]);

		expect(rows.map((row) => row.generation_id)).toEqual(["gen-4"]);
	});

	it("passes over a trace-list tuple shorter than six, and a trace left with none", () => {
		const byTrace = traceSentimentFromRows([
			{
				trace_id: "trace-1",
				generation_results: [
					["gen-1", "positive", 0.9, { positive: 0.9, neutral: 0.08, negative: 0.02 }, {}],
				],
			},
			{ trace_id: "trace-2", generation_results: null },
		]);

		expect([...byTrace.keys()]).toEqual([]);
	});

	it("puts a message's lone score on its label", () => {
		const lookup = generationSentimentLookup([
			{
				trace_id: "trace-1",
				generation_id: "gen-1",
				label: "negative",
				score: null,
				scores: {},
				messages: { "0": { label: "negative", score: 0.6 } },
				message_count: 1,
			},
		]);

		expect(lookup.by_trace_id.get("trace-1")).toEqual({
			label: "negative",
			score: 0.6,
			scores: { positive: 0, neutral: 0, negative: 0.6 },
			messages: {
				"gen-1:0": {
					label: "negative",
					score: 0.6,
					scores: { positive: 0, neutral: 0, negative: 0 },
				},
			},
			message_count: 1,
		});
	});

	it("finds a generation's sentiment under its uuid or its $ai_generation_id", () => {
		const lookup = generationSentimentLookup([
			{
				trace_id: "trace-1",
				generation_id: "gen-1",
				label: "negative",
				score: "0.8",
				scores: '{"positive": 0.05, "neutral": 0.15, "negative": 0.8}',
				messages: "{}",
				message_count: "1",
			},
		]);

		const ids = generationSentimentLookupIds("uuid-1", "$ai_generation", {
			$ai_generation_id: "gen-1",
		});
		expect(ids).toEqual(["uuid-1", "gen-1"]);
		expect(sentimentForGeneration(lookup, ids)?.label).toBe("negative");

		expect(
			generationSentimentLookupIds("uuid-1", "$ai_span", { $ai_generation_id: "gen-1" }),
		).toEqual(["uuid-1"]);
		expect(
			generationSentimentLookupIds("uuid-1", "$ai_generation", { $ai_generation_id: "null" }),
		).toEqual(["uuid-1"]);
		expect(
			generationSentimentLookupIds("uuid-1", "$ai_generation", { $ai_generation_id: "uuid-1" }),
		).toEqual(["uuid-1"]);
		expect(generationSentimentLookupIds("", "$ai_generation", { $ai_generation_id: 42 })).toEqual([
			"42",
		]);
		expect(sentimentForGeneration(lookup, ["uuid-2"])).toBeNull();
	});

	it("reads 1,000 generations a trace, or every asked generation where more were asked", () => {
		expect(generationSentimentLimit(["trace-1", "trace-2", "trace-1", ""])).toBe(2000);
		expect(generationSentimentLimit([])).toBe(1);
		const generations = Array.from({ length: 1500 }, (_, at) => `gen-${at}`);
		expect(generationSentimentLimit(["trace-1"], generations)).toBe(1500);
	});
});
