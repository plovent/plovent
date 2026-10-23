/**
 * Clef through the System One protocol, held to PostHog's tests of the
 * protocol at 019dfc5109: products/ai_observability/backend/llm/test/
 * test_system_one.py, and posthog/llm/test_system_one_client.py where it
 * tests the protocol rather than the choice of server. Each test is named
 * after PostHog's, a parameterized one's rows after their values. Where
 * PostHog's HTTP client posts to a stubbed System One endpoint, these ask
 * `evaluateClef` through a fake `AI` binding answering the same body.
 *
 * Counts: test_system_one.py has 70 cases (a parameterized row each), 30
 * ported; test_system_one_client.py has 21, 4 ported.
 *
 * Left out, of test_system_one.py:
 * - `test_system_one_connections_require_flag_and_supported_endpoint` (11):
 *   PostHog's feature flag and its refusal of TypeSafe's hosted endpoint.
 *   Clef needs neither: it is the deployment's own Workers AI.
 * - The HTTP client for a customer's System One endpoint, which Clef through
 *   the binding has no counterpart for — no key, no URL, no HTTP statuses:
 *   `test_system_one_key_validation` (4), `test_transport_failures_map_to_
 *   provider_errors` (4), `test_system_one_rate_limits_are_retryable` (4),
 *   `test_official_endpoint_is_blocked` (3), seven of
 *   `test_system_one_preserves_error_categories`' eight rows (a redirect,
 *   401, 403, 500, 413 and two 422s), `test_invalid_endpoint_is_rejected_
 *   before_sending_credentials` (4) and the SSRF pinning of
 *   `test_private_endpoint_is_blocked` (2). Clef's failures are Workers AI's
 *   error codes, mapped and tested in workers-ai.test.ts.
 * - One of `test_custom_endpoint_and_model`'s two rows: they differ only in
 *   the bearer token sent.
 *
 * Left out, of test_system_one_client.py: which server PostHog picks, its
 * Go gateway or TypeSafe (`test_picks_the_server_and_its_model` 3,
 * `test_refuses_without_a_usable_server` 3,
 * `test_cloud_ignores_typesafe_fallback_even_with_a_key` 4,
 * `test_typesafe_fallback_sends_its_model_and_lane` 1), the gateway's labels
 * (`test_gateway_request_names_the_customer_team` 2,
 * `test_refuses_an_unlabelled_call` 2) and its HTTP failures (two of
 * `test_gateway_failures_raise_request_failed`'s three rows).
 *
 * Where Plovent differs by design: a question is a plain shape, made by
 * `noulQuestion`, `choiceQuestion` and `scoreQuestion` as PostHog's
 * dataclasses are constructed, a `RangeError` where PostHog raises a
 * `ValueError`; an answer carries its `type`; Clef is named in the request
 * by its selector (`clef`, `clef-flash`); and Clef's limits (64 questions,
 * 2 to 255 options) stand where the gateway's are its own model's (32, 16).
 *
 * Plovent's own, marked `plovent:`: Clef through the binding — its
 * selector, the gateway option, a missing binding, error codes — and the
 * protocol's messages and shapes PostHog's tests reach only through HTTP.
 */

import { describe, expect, it } from "vitest";
import { bindingTransport, GATEWAY_OPTION, inferenceError } from "./binding.fixture.ts";
import {
	type ChoiceQuestion,
	choiceQuestion,
	evaluateClef,
	isClefModel,
	type JsonValue,
	noulQuestion,
	parseSystemOneResponse,
	type Question,
	questionJson,
	scoreQuestion,
	buildSystemOneBody,
	SystemOneRequestFailed,
} from "./clef.ts";
import {
	ProviderConfigurationError,
	QuotaExceededError,
	RetryableRateLimitError,
	StructuredOutputParseError,
	UnsupportedModelError,
} from "./errors.ts";

const CLEF = "@cf/cloudflare/clef";

/** `evaluateClef` against a binding answering `answer`: the result, and what the binding was asked. */
async function evaluate(
	answer: unknown,
	questions: Readonly<Record<string, Question>>,
	state: JsonValue = "Hello!",
) {
	const { transport, calls } = bindingTransport([answer]);
	const result = await evaluateClef(CLEF, state, questions, transport);
	return { result, calls };
}

const verdict = { verdict: noulQuestion({ instructions: "Is the response polite?" }) };

describe("test_system_one", () => {
	it.each([
		["-0.1", -0.1],
		["1.1", 1.1],
		["nan", Number.NaN],
		["inf", Number.POSITIVE_INFINITY],
		["'0.8'", "0.8"],
		["True", true],
		["None", null],
	])("test_system_one_rejects_invalid_probabilities %s", async (_name, probability) => {
		await expect(
			evaluate(
				{
					model: "example-judge-v1",
					answers: { verdict: { type: "noul", noul: probability } },
					usage: { input_tokens: 120, output_tokens: 10 },
				},
				verdict,
			),
		).rejects.toBeInstanceOf(StructuredOutputParseError);
	});

	it.each([
		["{}", {}, true],
		["{'score': 0}", { score: 0 }, true],
		["{'score': 2}", { score: 2 }, true],
		["{'score': -0.1}", { score: -0.1 }, false],
		["{'score': 2.1}", { score: 2.1 }, false],
		["{'score': True}", { score: true }, false],
		["{'score': '1.5'}", { score: "1.5" }, false],
		["{'score': nan}", { score: Number.NaN }, false],
		["{'score': inf}", { score: Number.POSITIVE_INFINITY }, false],
		["{'type': 'choice'}", { type: "choice" }, false],
		["{'confidence': 1.1}", { confidence: 1.1 }, false],
		["{'probabilities': {'0': 0.5, '1': 0.5}}", { probabilities: { 0: 0.5, 1: 0.5 } }, false],
		[
			"{'probabilities': {'0': 0, '1': 0, '2': True}}",
			{ probabilities: { 0: 0, 1: 0, 2: true } },
			false,
		],
	])("test_system_one_score_response %s", async (_name, patch, valid) => {
		const answer = {
			score: 1.5,
			confidence: 0.5,
			probabilities: { 0: 0.0, 1: 0.5, 2: 0.5 },
			...patch,
		};
		const question = scoreQuestion({
			instructions: "Rate answer quality.",
			criteria: ["Incorrect", "Partly correct", "Correct"],
		});
		const asked = evaluate(
			{ model: "custom-model", answers: { score: answer } },
			{ score: question },
		);
		if (!valid) {
			await expect(asked).rejects.toBeInstanceOf(StructuredOutputParseError);
			return;
		}
		const { result, calls } = await asked;
		const parsed = result.answers.score;
		expect(parsed?.type).toBe("score");
		expect(parsed).toMatchObject({
			score: answer.score,
			confidence: 0.5,
			probabilities: { 0: 0.0, 1: 0.5, 2: 0.5 },
		});
		const sentQuestions = calls[0]?.inputs.questions as Record<string, unknown> | undefined;
		expect(sentQuestions?.score).toEqual({
			type: "score",
			instructions: "Rate answer quality.",
			criteria: ["Incorrect", "Partly correct", "Correct"],
		});
	});

	it.each([0, 1, 11])("test_system_one_rejects_unsupported_score_rubric_sizes %s", (levelCount) => {
		expect(() =>
			scoreQuestion({
				instructions: "Score quality.",
				criteria: Array.from({ length: levelCount }, (_, index) => String(index)),
			}),
		).toThrow(/between 2 and 10/);
	});

	it.each([
		["{}", {}, null, null],
		["{'input_tokens': -1, 'output_tokens': 0}", { input_tokens: -1, output_tokens: 0 }, null, 0],
		[
			"{'input_tokens': 1, 'output_tokens': True}",
			{ input_tokens: 1, output_tokens: true },
			1,
			null,
		],
	])(
		"test_unavailable_usage_does_not_discard_a_valid_answer %s",
		async (_name, usage, expectedInput, expectedOutput) => {
			const { result } = await evaluate(
				{ model: "example-judge-v1", answers: { verdict: { type: "noul", noul: 0.9 } }, usage },
				{ verdict: noulQuestion({ instructions: "Polite?" }) },
			);
			expect(result.input_tokens).toBe(expectedInput);
			expect(result.output_tokens).toBe(expectedOutput);
		},
	);

	it.each([
		["{}", {}],
		["{'verdict': {'type': 'noul', 'noul': 0.9}}", { verdict: { type: "noul", noul: 0.9 } }],
	])("test_system_one_requires_every_requested_answer %s", async (_name, answers) => {
		await expect(
			evaluate(
				{ model: "example-judge-v1", answers, usage: { input_tokens: 12, output_tokens: 2 } },
				{
					verdict: noulQuestion({ instructions: "Polite?" }),
					applicable: noulQuestion({ instructions: "Relevant?" }),
				},
			),
		).rejects.toBeInstanceOf(StructuredOutputParseError);
	});

	it("test_system_one_preserves_error_categories 200 <html>Bad gateway</html>", async () => {
		// A body that is not JSON comes out of the binding as its stream.
		const body = new Response("<html>Bad gateway</html>", {
			headers: { "content-type": "text/html" },
		}).body;
		await expect(
			evaluate(body, { verdict: noulQuestion({ instructions: "Polite?" }) }),
		).rejects.toBeInstanceOf(StructuredOutputParseError);
	});

	it("test_custom_endpoint_and_model", async () => {
		const { result, calls } = await evaluate(
			{
				model: "custom-model-revision",
				answers: { verdict: { noul: 0.7 }, applicable: { noul: 1.0 } },
				usage: { input_tokens: 15 },
				latency_ms: 42,
			},
			{
				verdict: noulQuestion({ instructions: "Polite?" }),
				applicable: noulQuestion({ instructions: "Relevant?" }),
			},
		);
		expect(calls[0]?.inputs.model).toBe("clef");
		expect(result.model).toBe("custom-model-revision");
		expect(result.input_tokens).toBe(15);
		expect(result.output_tokens).toBeNull();
		expect(result.answers.verdict).toEqual({ type: "noul", probability: 0.7 });
	});
});

describe("TestBuildSystemOneClient", () => {
	const GATEWAY_MODEL = "posthog/hogference/jevk5-fp8-0.2";
	const QUESTIONS: Record<string, Question> = {
		urgent: noulQuestion({ instructions: "Is this urgent?" }),
		team: choiceQuestion({
			instructions: "Which team handles this?",
			criteria: { billing: null, support: null },
		}),
	};
	const ANSWERS = {
		model: GATEWAY_MODEL,
		answers: {
			// The hogference server leaves out `type`, and TypeSafe sends it.
			urgent: { noul: 0.8 },
			team: {
				type: "choice",
				choice: "billing",
				confidence: 0.7,
				probabilities: { billing: 0.7, support: 0.3 },
			},
		},
		usage: { input_tokens: 42 },
	};

	it("test_gateway_request_reaches_the_system_one_route_with_its_labels", async () => {
		const { transport, calls } = bindingTransport([ANSWERS]);
		const result = await evaluateClef(CLEF, { ticket: "Payouts fail" }, QUESTIONS, transport);
		expect(calls[0]?.model).toBe(CLEF);
		expect(calls[0]?.inputs).toEqual({
			model: "clef",
			state: { ticket: "Payouts fail" },
			questions: {
				urgent: { type: "noul", instructions: "Is this urgent?" },
				team: {
					type: "choice",
					instructions: "Which team handles this?",
					criteria: { billing: null, support: null },
				},
			},
		});
		expect(result.model).toBe(GATEWAY_MODEL);
		expect(result.answers).toEqual({
			urgent: { type: "noul", probability: 0.8 },
			team: {
				type: "choice",
				choice: "billing",
				confidence: 0.7,
				probabilities: { billing: 0.7, support: 0.3 },
			},
		});
	});

	it("test_gateway_failures_raise_request_failed unparseable_answer", () => {
		let raised: unknown;
		try {
			parseSystemOneResponse({ model: GATEWAY_MODEL, answers: {} }, QUESTIONS);
		} catch (error) {
			raised = error;
		}
		expect(raised).toBeInstanceOf(SystemOneRequestFailed);
		expect((raised as SystemOneRequestFailed).status_code).toBeNull();
	});

	// Clef's limits, where PostHog's gateway client checks its own model's (16 options, 32 questions).
	it.each([
		[
			"choice_past_the_option_limit",
			{
				pick: {
					type: "choice",
					instructions: "Which one?",
					criteria: Object.fromEntries(
						Array.from({ length: 256 }, (_, index) => [`option_${index}`, null]),
					),
				} satisfies ChoiceQuestion,
			},
		],
		[
			"past_the_question_limit",
			Object.fromEntries(
				Array.from({ length: 65 }, (_, index) => [
					`question_${index}`,
					noulQuestion({ instructions: "Is it?" }),
				]),
			),
		],
		// Plovent's own row: Clef wants two options at least, where System One takes one.
		[
			"Plovent: choice_under_clef's_option_minimum",
			{ pick: choiceQuestion({ instructions: "Which one?", criteria: { only: null } }) },
		],
	])("test_gateway_rejects_an_oversized_request_before_sending %s", async (_name, questions) => {
		const { transport, calls } = bindingTransport([ANSWERS]);
		await expect(evaluateClef(CLEF, "x", questions, transport)).rejects.toBeInstanceOf(RangeError);
		expect(calls).toEqual([]);
	});
});

describe("Plovent: Clef through the binding", () => {
	const answer = {
		model: "clef-2026-09",
		answers: { verdict: { type: "noul", noul: 0.25 } },
		usage: { input_tokens: 9, output_tokens: 0 },
	};

	it("names each Clef model by its selector, and asks through the gateway where the deployment names one", async () => {
		const direct = bindingTransport([answer]);
		await evaluateClef("@cf/cloudflare/clef-flash", "Hello!", verdict, direct.transport);
		expect(direct.calls[0]).toEqual({
			model: "@cf/cloudflare/clef-flash",
			inputs: {
				model: "clef-flash",
				state: "Hello!",
				questions: { verdict: { type: "noul", instructions: "Is the response polite?" } },
			},
			options: undefined,
		});
		const gatewayed = bindingTransport([answer], { gateway: { id: "evals", token: "secret" } });
		const result = await evaluateClef(CLEF, "Hello!", verdict, gatewayed.transport);
		expect(gatewayed.calls[0]?.options).toEqual(GATEWAY_OPTION);
		expect(result).toEqual({
			model: "clef-2026-09",
			answers: { verdict: { type: "noul", probability: 0.25 } },
			input_tokens: 9,
			output_tokens: 0,
		});
	});

	it("refuses a model that is not Clef, and a deployment without the binding, before asking", async () => {
		const { transport, calls } = bindingTransport([answer]);
		await expect(
			evaluateClef("@cf/google/gemma-4-26b-a4b-it", "x", verdict, transport),
		).rejects.toBeInstanceOf(UnsupportedModelError);
		expect(calls).toEqual([]);
		await expect(
			evaluateClef(CLEF, "x", verdict, { fetch: () => Promise.reject(new Error("unused")) }),
		).rejects.toBeInstanceOf(ProviderConfigurationError);
	});

	it("maps the binding's failures as any Workers AI call's", async () => {
		const busy = bindingTransport([
			inferenceError(3040, "Capacity temporarily exceeded, please try again."),
		]);
		await expect(evaluateClef(CLEF, "x", verdict, busy.transport)).rejects.toBeInstanceOf(
			RetryableRateLimitError,
		);
		const spent = bindingTransport([
			inferenceError(3036, "You have used up your daily free allocation of 10,000 neurons."),
		]);
		await expect(evaluateClef(CLEF, "x", verdict, spent.transport)).rejects.toBeInstanceOf(
			QuotaExceededError,
		);
	});

	it("knows the Clef models", () => {
		expect(isClefModel("@cf/cloudflare/clef")).toBe(true);
		expect(isClefModel("@cf/cloudflare/clef-flash")).toBe(true);
		expect(isClefModel("@cf/google/gemma-4-26b-a4b-it")).toBe(false);
		expect(isClefModel("constructor")).toBe(false);
	});
});

describe("Plovent: the protocol", () => {
	it("writes each question as System One's request carries it", () => {
		expect(
			questionJson(
				noulQuestion({
					instructions: "Urgent?",
					criteria_true: "Needs action today",
					criteria_false: null,
				}),
			),
		).toEqual({ type: "noul", instructions: "Urgent?", criteria: { true: "Needs action today" } });
		expect(
			questionJson(noulQuestion({ instructions: { ask: "Urgent?", field: "ticket" } })),
		).toEqual({
			type: "noul",
			instructions: { ask: "Urgent?", field: "ticket" },
		});
		expect(
			questionJson(
				choiceQuestion({ instructions: "Team?", criteria: { billing: "Payments", sales: null } }),
			),
		).toEqual({
			type: "choice",
			instructions: "Team?",
			criteria: { billing: "Payments", sales: null },
		});
	});

	it("leaves the model out of the body where none is named", () => {
		expect(buildSystemOneBody({ state: "s", questions: verdict, model: null })).toEqual({
			state: "s",
			questions: { verdict: { type: "noul", instructions: "Is the response polite?" } },
		});
	});

	it("refuses a choice of no options, or more than 255", () => {
		expect(() => choiceQuestion({ instructions: "?", criteria: {} })).toThrow(
			"A choice question needs between 1 and 255 options",
		);
		const many = Object.fromEntries(Array.from({ length: 256 }, (_, index) => [`o${index}`, null]));
		expect(() => choiceQuestion({ instructions: "?", criteria: many })).toThrow(RangeError);
	});

	it.each([
		["not an object", "nope", "The System One server returned no answers"],
		["no answers", { model: "m" }, "The System One server returned no answers"],
		["no model", { answers: {} }, "The System One server returned no model"],
		["an empty model", { model: "", answers: {} }, "The System One server returned no model"],
		[
			"no answer",
			{ model: "m", answers: {} },
			"The System One server returned no answer for 'verdict'",
		],
		[
			"another type",
			{ model: "m", answers: { verdict: { type: "choice", noul: 0.5 } } },
			"The System One server returned a malformed noul for 'verdict'",
		],
		[
			"a null type",
			{ model: "m", answers: { verdict: { type: null, noul: 0.5 } } },
			"The System One server returned a malformed noul for 'verdict'",
		],
	])("says what is wrong with an answer: %s", (_name, payload, expected) => {
		expect(() => parseSystemOneResponse(payload, verdict)).toThrow(
			new SystemOneRequestFailed(expected),
		);
	});

	it.each([
		[
			"a choice not offered",
			{
				type: "choice",
				choice: "legal",
				confidence: 0.9,
				probabilities: { billing: 0.5, sales: 0.5 },
			},
			"The System One server returned a malformed choice for 'team'",
		],
		[
			"no confidence",
			{ choice: "billing", probabilities: { billing: 0.5, sales: 0.5 } },
			"The System One server returned a malformed confidence for 'team'",
		],
		[
			"a probability missing",
			{ choice: "billing", confidence: 0.9, probabilities: { billing: 1 } },
			"The System One server returned incomplete probabilities for 'team'",
		],
	])("says what is wrong with a choice: %s", (_name, team, expected) => {
		expect(() =>
			parseSystemOneResponse(
				{ model: "m", answers: { team } },
				{
					team: choiceQuestion({ instructions: "Team?", criteria: { billing: null, sales: null } }),
				},
			),
		).toThrow(new SystemOneRequestFailed(expected));
	});

	it("says what is wrong with a score's probabilities", () => {
		expect(() =>
			parseSystemOneResponse(
				{
					model: "m",
					answers: { score: { score: 1, confidence: 0.5, probabilities: { 0: 0.5, 1: 0.5 } } },
				},
				{ score: scoreQuestion({ instructions: "?", criteria: ["low", "mid", "high"] }) },
			),
		).toThrow(
			new SystemOneRequestFailed(
				"The System One server returned malformed score probabilities for 'score'",
			),
		);
	});

	it("takes a question written as a plain object, as the sentiment run writes its own", async () => {
		const question = {
			type: "choice",
			instructions: "What sentiment does the writer of this message express?",
			criteria: { negative: "Unhappy", neutral: "No feeling", positive: "Happy" },
		} as const;
		const { result } = await evaluate(
			{
				model: "clef-flash",
				answers: {
					sentiment: {
						type: "choice",
						choice: "positive",
						confidence: 0.8,
						probabilities: { negative: 0.05, neutral: 0.15, positive: 0.8 },
					},
				},
			},
			{ sentiment: question },
		);
		expect(result.answers.sentiment).toEqual({
			type: "choice",
			choice: "positive",
			confidence: 0.8,
			probabilities: { negative: 0.05, neutral: 0.15, positive: 0.8 },
		});
	});
});
