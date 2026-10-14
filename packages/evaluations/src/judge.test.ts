/**
 * The LLM judge, held to PostHog's tests of it at `019dfc5109`
 * (`posthog/temporal/ai_observability/test_run_evaluation.py`): the judge's
 * cases among the file's top-level functions (System One, here Clef;
 * provider rejections; custom providers' rate limits; unmapped rejections;
 * the terminal mapping of an `ApplicationError`), `TestRunEvaluationWorkflow`'s
 * `test_execute_llm_judge_activity*`, `TestEvalResultModels` and
 * `TestJudgePromptAssembly`. Each test is named after PostHog's, a
 * parameterized one's rows after their ids or values. Where PostHog patches
 * its `Client` (or `model_spec`), these stub the client's boundary: `fetch`
 * (`fetch.fixture.ts`) for a provider key, and a fake `AI` binding
 * (`binding.fixture.ts`) for Workers AI, Clef and AI Gateway, so a provider's
 * answer reaches the judge as the real adapter maps it.
 *
 * Counts: 128 cases in that scope (a parameterized row each), 119 ported:
 * the top-level functions 52 / 45, `TestRunEvaluationWorkflow`'s judge cases
 * 42 / 40, `TestEvalResultModels` 32 / 32 (its `test_numeric_event_properties`
 * is event.test.ts's), `TestJudgePromptAssembly` 2 / 2.
 *
 * How PostHog's setup maps here:
 * - `active_key_config` — a healthy OpenAI key, the team's active one, and an
 *   evaluation with no model, which PostHog runs on the key's provider's
 *   default (`gpt-5-mini`) — is an evaluation naming `openai`/`gpt-5-mini`
 *   with no key pinned, the OpenAI key the project's active key: the same key
 *   and model, by the path plovent builds (an evaluation without a model is
 *   not built).
 * - A judge PostHog patches onto its own key (`provider_key=None`) runs on a
 *   key of the project's where nothing asserted depends on whose key it is
 *   (`TestEvalResultModels`), and on Workers AI, the deployment's own, where
 *   the test is about a key that is not the user's.
 * - System One is Clef on Workers AI: PostHog's request is the binding's
 *   call, its `model` Clef's selector; PostHog's URL and bearer token have no
 *   counterpart; its third connection, PostHog's own gateway, is the
 *   deployment's AI Gateway here.
 * - Errors PostHog raises from a patched client come from the real adapters:
 *   a 401, 403, 404 or 412, a 429 the SDK is told not to retry
 *   (`x-should-retry: false`, so no test waits out its backoff), a reply cut
 *   off at its length, a reply that is not JSON. `UnsupportedModelError` is
 *   OpenRouter's, the one adapter that raises it, so that row runs there.
 *   PostHog's arbitrary exceptions (`RuntimeError`, `ValueError`,
 *   `TimeoutError`) are thrown by the binding, which passes an error it
 *   cannot read through unchanged.
 *
 * Left out, of the 128:
 * - `test_system_one_restricted_connection_does_not_send_evaluation_data`
 *   (3): PostHog's feature flag and its refusal of TypeSafe's endpoint, which
 *   Clef, the deployment's own, needs neither of.
 * - Four of `test_provider_rejections_distinguish_blocked_endpoints_from_bad_inputs`'
 *   five rows: a System One endpoint's redirect, 400, 422 and compressed
 *   answer, HTTP that Clef through the binding does not have. Its
 *   OpenAI-compatible row is ported.
 * - `test_execute_llm_judge_activity_cancellation_is_counted_but_not_logged`
 *   (1) and the cancellation row of `…_leaves_error_capture_to_the_interceptor`:
 *   Temporal's `CancelledError`.
 * Outside the count: telemetry (`test_execution_telemetry_*`,
 * `test_skipped_usage_*`, `test_usage_failure_*`,
 * `test_numeric_telemetry_omits_customer_score`), Temporal's replay, patches
 * and thin references (`test_the_llm_judge_activity_hydrates_a_thin_reference`
 * among them), emails, turning an evaluation off (consumer.test.ts), the
 * event (event.test.ts), Hog and sentiment.
 *
 * Asserted as PostHog asserts, but where plovent differs by design:
 * - PostHog's metrics (`increment_errors`, `increment_user_errors`) and its
 *   error capture have no counterpart: those assertions are left out.
 * - A connection failure is thrown as the `ProviderConnectionError` it is,
 *   where PostHog wraps it (`TransientJudgeError`) to keep it out of its
 *   error tracking. A rate limit is thrown as the `RetryableRateLimitError`
 *   it is, its `retryAfter` what the queue waits, where PostHog raises an
 *   `ApplicationError` with `next_retry_delay`; Clef's binding names no
 *   `Retry-After`, so its row has none.
 * - Clef's `$ai_evaluation_key_type` is `workers_ai`, System One's `byok`.
 * - Where Clef reports no token count, PostHog's event says null and
 *   event.ts says 0: the count is asserted on the result here.
 * - Messages that name System One name Clef.
 *
 * plovent's own, marked `plovent:`: the six formats, prompts, Clef questions
 * and scores against reference values PostHog's own code computed
 * (`fixtures/judge-oracle.json`: the models and prompt builders of
 * evaluation_llm_judge.py and the config models of evaluation_configs.py, run
 * under PostHog's pins, Python 3.14.7, pydantic 2.12.5 and openai 2.30.0);
 * Workers AI as the judge end to end in both `response_format` forms, its
 * cost, Clef's answers and costs, AI Gateway's option and catalogue; the
 * deployment's own models' failures; sealed keys; Clef's limits; a judge
 * without a model; and what is dropped.
 */

import { type SecretBox, secretBox } from "@plovent/secrets";
import { describe, expect, it } from "vitest";
import {
	MAX_STATUS_REASON_DETAIL_LENGTH,
	requireUserErrorSpec,
	statusReasonDetailForTerminalUserError,
} from "./errors.ts";
import { buildEvaluationEventProperties } from "./event.ts";
import ORACLE_JSON from "./fixtures/judge-oracle.json" with { type: "json" };
import {
	BooleanEvalResult,
	BooleanWithNAEvalResult,
	buildSystemPrompt,
	callLlmJudge,
	CategoricalEvalResult,
	CategoricalWithNAEvalResult,
	executeLlmJudge,
	getOutputTypeConfig,
	JUDGE_EVENT_MAX_CHARS,
	type JudgedEvaluation,
	type JudgedGenerationEvaluation,
	NumericEvalResult,
	NumericWithNAEvalResult,
	systemOneNumericScore,
	terminalUserErrorResultFromApplicationError,
} from "./judge.ts";
import {
	type BindingCall,
	bindingTransport,
	GATEWAY_OPTION,
	inferenceError,
} from "./models/binding.fixture.ts";
import {
	AuthenticationError,
	ProviderConnectionError,
	ProviderHttpError,
	ProviderMismatchError,
	RetryableRateLimitError,
	StructuredOutputParseError,
} from "./models/errors.ts";
import {
	chatCompletion,
	errorResponse,
	jsonResponse,
	type Reply,
	type SentRequest,
	stubTransport,
} from "./models/fetch.fixture.ts";
import { toStrictJsonSchema } from "./models/openai.ts";
import { clearNonChatModelCache } from "./models/openrouter.ts";
import { pythonFloat } from "./python.ts";
import { ModelResolutionError } from "./resolution.ts";
import { NonRetryableRunError } from "./runerror.ts";
import type { RunnerKit } from "./runners.ts";
import { pythonLen } from "./textsampling.ts";
import {
	type EvaluationResult,
	type GenerationEvent,
	type KeyProvider,
	type KeyState,
	keyBinding,
	type ModelConfiguration,
	type ProviderKeyConfig,
	type StoredEvaluation,
	type StoredProviderKey,
} from "./types.ts";

// ---- The harness -----------------------------------------------------------------

const NOW = Date.UTC(2026, 0, 1);
const ENCRYPTION_KEY = btoa(String.fromCharCode(...Array.from({ length: 32 }, (_, i) => i)));
const OTHER_ENCRYPTION_KEY = btoa(
	String.fromCharCode(...Array.from({ length: 32 }, (_, i) => 255 - i)),
);

const GEMMA = "@cf/google/gemma-4-26b-a4b-it";
const GPT_OSS = "@cf/openai/gpt-oss-120b";
const CLEF = "@cf/cloudflare/clef";
const CLEF_FLASH = "@cf/cloudflare/clef-flash";

/** A key of the project's, as a test makes one: `ok`, an OpenAI-style key, unless told otherwise. */
interface KeySeed {
	id: string;
	provider: KeyProvider;
	state?: KeyState;
	/** Sealed with the deployment's ENCRYPTION_KEY; null for a key kept without one. */
	config?: ProviderKeyConfig | null;
}

async function storedKey(seed: KeySeed, box: SecretBox): Promise<StoredProviderKey> {
	const config = seed.config === undefined ? { api_key: "sk-test" } : seed.config;
	return {
		id: seed.id,
		provider: seed.provider,
		name: `${seed.provider} key`,
		state: seed.state ?? "ok",
		error_message: null,
		encrypted_config: config === null ? null : await box.seal(config, keyBinding(seed.id)),
		api_key_masked: "sk-t...test",
		azure_endpoint: null,
		api_version: null,
		base_url: config?.base_url ?? null,
		created_at: NOW,
		created_by: null,
		last_used_at: null,
		updated_at: NOW,
	};
}

interface Setup {
	/** What `fetch` answers, in turn. */
	replies?: readonly Reply[];
	/** What the `AI` binding answers, in turn; an `Error` is thrown. */
	answers?: readonly unknown[];
	keys?: readonly KeySeed[];
	activeKeyId?: string | null;
	/** The deployment's box: its own (the default), none (ENCRYPTION_KEY not set), or another key's. */
	box?: "own" | "none" | "other";
	/** Whether the deployment names AI Gateway `evals`. */
	gateway?: boolean;
}

interface Harness {
	kit: RunnerKit;
	context: { keys: StoredProviderKey[]; activeKeyId: string | null; keyUsed(id: string): void };
	/** The keys the run said it used. */
	used: string[];
	sent: SentRequest[];
	calls: BindingCall[];
}

async function harness(setup: Setup = {}): Promise<Harness> {
	const box = await secretBox(ENCRYPTION_KEY);
	const keys = await Promise.all((setup.keys ?? []).map((seed) => storedKey(seed, box)));
	const binding = bindingTransport(setup.answers ?? []);
	const { transport, sent } = stubTransport(setup.replies ?? [], {
		...(binding.transport.ai ? { ai: binding.transport.ai } : {}),
		...(setup.gateway ? { gateway: { id: "evals" } } : {}),
	});
	const used: string[] = [];
	const kitBox =
		setup.box === "none"
			? null
			: setup.box === "other"
				? await secretBox(OTHER_ENCRYPTION_KEY)
				: box;
	return {
		kit: { transport, box: kitBox },
		context: {
			keys,
			activeKeyId: setup.activeKeyId ?? null,
			keyUsed: (id) => {
				used.push(id);
			},
		},
		used,
		sent,
		calls: binding.calls,
	};
}

const OPENAI_KEY: KeySeed = { id: "key-openai", provider: "openai" };

/** PostHog's `active_key_config`: a healthy OpenAI key, the project's active one. */
const ACTIVE_KEY: Setup = { keys: [OPENAI_KEY], activeKeyId: OPENAI_KEY.id };

/** PostHog's evaluation dict, as its judge tests build it: a judge on OpenAI's default model, no key pinned. */
function evaluation(fields: Partial<StoredEvaluation> = {}): StoredEvaluation {
	return {
		id: "eval-123",
		name: "Test Evaluation",
		description: "",
		directory_id: null,
		enabled: true,
		status: "active",
		status_reason: null,
		status_reason_detail: null,
		evaluation_type: "llm_judge",
		evaluation_config: { prompt: "Is this response factually accurate?" },
		output_type: "boolean",
		output_config: {},
		conditions: [],
		target: "generation",
		target_config: {},
		model_configuration: { provider: "openai", model: "gpt-5-mini", provider_key_id: null },
		created_at: NOW,
		updated_at: NOW,
		created_by: null,
		deleted: false,
		...fields,
	};
}

/** PostHog's `create_mock_event_data`. */
function mockEvent(
	properties: Record<string, unknown> = { $ai_input: "test input", $ai_output: "test output" },
): GenerationEvent {
	return {
		uuid: "0198f6d2-0000-7000-8000-000000000001",
		event: "$ai_generation",
		distinct_id: "test-user",
		timestamp: "2026-01-01T00:00:00.000Z",
		properties,
	};
}

/** The conversation most of PostHog's judge tests grade. */
const WHAT_IS_TWO_PLUS_TWO = {
	$ai_input: [{ role: "user", content: "What is 2+2?" }],
	$ai_output_choices: [{ role: "assistant", content: "4" }],
};

/** An OpenAI chat completion whose message is `content`, as JSON where it is not text. */
const reply = (content: unknown, options: Parameters<typeof chatCompletion>[1] = {}): Response =>
	jsonResponse(
		chatCompletion(
			typeof content === "string" || content === null ? content : JSON.stringify(content),
			options,
		),
	);

/** A completion the OpenAI SDK is told not to retry, so a test does not wait out its backoff. */
const refused = (status: number, message: string, extra: Record<string, unknown> = {}): Response =>
	errorResponse(status, message, extra, { "x-should-retry": "false" });

/** The user message a request sent. */
function userPromptOf(request: SentRequest | undefined): string {
	const body = request?.body as { messages?: { role: string; content: string }[] } | undefined;
	const user = body?.messages?.find((message) => message.role === "user");
	if (!user) throw new Error("No user message was sent");
	return user.content;
}

/** A judge on Clef, which takes no key. */
const clefJudge = (model = CLEF): ModelConfiguration => ({
	provider: "workers_ai",
	model,
	provider_key_id: null,
});

const judge = (
	judged: JudgedGenerationEvaluation,
	event: GenerationEvent,
	h: Pick<Harness, "context" | "kit">,
): Promise<EvaluationResult> => executeLlmJudge(judged, event, h.context, h.kit);

const ask = (
	judged: JudgedEvaluation,
	h: Pick<Harness, "context" | "kit">,
	options: { allowsNa?: boolean; systemPrompt?: string; userPrompt?: string } = {},
): Promise<EvaluationResult> =>
	callLlmJudge(
		{
			evaluation: judged,
			systemPrompt: options.systemPrompt ?? "",
			userPrompt: options.userPrompt ?? "Hello!",
			allowsNa: options.allowsNa ?? false,
		},
		h.context,
		h.kit,
	);

/** What a promise rejected with. */
async function rejection(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("It did not reject");
}

/** pytest's `approx`: within a millionth of the expected value. */
const approx = (actual: number | undefined, expected: number): boolean =>
	actual !== undefined && Math.abs(actual - expected) <= Math.max(1e-6 * Math.abs(expected), 1e-12);

// ---- PostHog's top-level judge cases -------------------------------------------------

describe("test_run_evaluation", () => {
	const CONNECTIONS = [
		// PostHog's custom endpoint, with a key and both counts reported: Clef.
		{
			name: "clef",
			model: CLEF,
			selector: "clef",
			usage: { input_tokens: 120, output_tokens: 10 },
		},
		// With no key and only the input reported: Clef Flash.
		{ name: "clef-flash", model: CLEF_FLASH, selector: "clef-flash", usage: { input_tokens: 120 } },
		// PostHog's own gateway, which reports no usage: the deployment's AI Gateway.
		{ name: "through-ai-gateway", model: CLEF, selector: "clef", usage: {}, gateway: true },
	] as const;
	const PROBABILITIES = [
		[0.49, 1.0, false, false],
		[0.5, 1.0, false, true],
		[0.9, 0.1, true, null],
		[0.0, 0.9, true, false],
	] as const;

	it.each(
		CONNECTIONS.flatMap((connection) =>
			PROBABILITIES.map((row) => [`${connection.name}-${row.join("-")}`, connection, row] as const),
		),
	)(
		"test_system_one_judge_emits_boolean_probability_without_reasoning[%s]",
		async (_name, connection, [probability, applicability, allowsNa, verdict]) => {
			const h = await harness({
				answers: [
					{
						model: "endpoint-controlled-model",
						answers: {
							verdict: { type: "noul", noul: probability },
							applicable: { type: "noul", noul: applicability },
						},
						usage: connection.usage,
					},
				],
				gateway: "gateway" in connection,
			});
			const judged = {
				id: "test-evaluation",
				name: "Politeness",
				evaluation_config: { prompt: "Is the response polite?" },
				model_configuration: clefJudge(connection.model),
			};
			const result = await ask(judged, h, {
				allowsNa,
				systemPrompt: "Unused generation instructions",
			});

			expect(h.calls).toHaveLength(1);
			expect(h.calls[0]?.model).toBe(connection.model);
			expect(h.calls[0]?.options).toEqual("gateway" in connection ? GATEWAY_OPTION : undefined);
			expect(h.calls[0]?.inputs.model).toBe(connection.selector);
			expect(result.verdict).toBe(verdict);
			expect(result.reasoning).toBe("");
			expect(result.probability).toBe(verdict !== null ? probability : undefined);
			expect(result.model).toBe(connection.model);
			const counts: { input_tokens?: number; output_tokens?: number } = connection.usage;
			expect(result.total_tokens).toBe((counts.input_tokens ?? 0) + (counts.output_tokens ?? 0));
			expect(result.input_tokens).toBe(counts.input_tokens ?? null);
			expect(result.output_tokens).toBe(counts.output_tokens ?? null);
			if (allowsNa) expect(result.applicable).toBe(applicability >= 0.5);
			const properties = buildEvaluationEventProperties(judged, result, NOW);
			if (counts.input_tokens !== undefined)
				expect(properties.$ai_input_tokens).toBe(counts.input_tokens);
			if (counts.output_tokens !== undefined)
				expect(properties.$ai_output_tokens).toBe(counts.output_tokens);
			expect(properties.$ai_evaluation_probability).toBe(
				verdict !== null ? probability : undefined,
			);
			expect(properties.$ai_model).toBe(connection.model);
			expect(properties.$ai_evaluation_key_type).toBe("workers_ai");
		},
	);

	it.each([
		["single-[0.8, 0.2]-False-True", "single", [0.8, 0.2], false, true, ["resolved"]],
		["single-[0.8, 0.2]-True-False", "single", [0.8, 0.2], true, false, null],
		[
			"multiple-[0.5, 0.9]-False-True",
			"multiple",
			[0.5, 0.9],
			false,
			true,
			["resolved", "applicable"],
		],
		["multiple-[0.49, 0.9]-True-True", "multiple", [0.49, 0.9], true, true, ["applicable"]],
		["multiple-[0.1, 0.2]-True-True", "multiple", [0.1, 0.2], true, true, []],
		["multiple-[0.9, 0.9]-True-False", "multiple", [0.9, 0.9], true, false, null],
	] as const)(
		"test_system_one_categorical_results_use_category_keys_without_boolean_probability[%s]",
		async (_name, selectionMode, probabilities, allowsNa, applicable, expected) => {
			const options = [
				{ key: "resolved", label: "Resolved issue" },
				{ key: "applicable", label: "Relevant reply" },
			];
			const answers: Record<string, unknown> =
				selectionMode === "single"
					? {
							category: {
								choice: "resolved",
								confidence: 0.8,
								probabilities: { resolved: 0.8, applicable: 0.2 },
							},
						}
					: Object.fromEntries(
							probabilities.map((probability, index) => [
								`category_${index}`,
								{ noul: probability },
							]),
						);
			if (allowsNa) answers.applicable = { noul: applicable ? 0.9 : 0.1 };
			const h = await harness({ answers: [{ model: "custom-model", answers }] });
			const judged = {
				id: "test-evaluation",
				name: "Response categories",
				evaluation_type: "llm_judge" as const,
				evaluation_config: { prompt: "Classify the response." },
				output_type: "categorical" as const,
				output_config: { options, selection_mode: selectionMode, allows_na: allowsNa },
				model_configuration: clefJudge(),
			};
			const result = await ask(judged, h, { allowsNa });

			const sent = h.calls[0]?.inputs as {
				state: unknown;
				questions: Record<string, { criteria?: unknown }>;
			};
			expect(sent.state).toBe("Hello!");
			if (selectionMode === "single")
				expect(sent.questions.category?.criteria).toEqual(
					Object.fromEntries(options.map((option) => [option.key, option.label])),
				);
			else
				expect(sent.questions.category_0?.criteria).toMatchObject({
					true: "Matches category: Resolved issue",
				});
			expect(result.result_type).toBe("categorical");
			expect(result.categories).toEqual(expected ?? undefined);
			expect(result).not.toHaveProperty("probability");
			expect(result).not.toHaveProperty("verdict");
			expect(result.input_tokens).toBeNull();
			expect(result.reasoning).toBe("");
			const properties = buildEvaluationEventProperties(judged, result, NOW);
			expect(properties.$ai_evaluation_categorical_result).toEqual(expected ?? undefined);
			expect(properties.$ai_evaluation_applicable).toBe(applicable);
			expect(properties).not.toHaveProperty("$ai_evaluation_probability");
		},
	);

	it.each([
		["0-10-0-False-True-0", 0, 10, 0, false, true, 0],
		["0-10-9-False-True-10", 0, 10, 9, false, true, 10],
		["1-10-6-False-True-7", 1, 10, 6, false, true, 7],
		["1-100-3-False-True-34", 1, 100, 3, false, true, 34],
		["1-100-7-False-True-78", 1, 100, 7, false, true, 78],
		["0-1.9-9-False-True-1.9", 0, 1.9, 9, false, true, 1.9],
		["3.7-10-0-False-True-3.7", 3.7, 10, 0, false, true, 3.7],
		["0-10-6.75-True-True-7.5", 0, 10, 6.75, true, true, 7.5],
		["-2-4-2.25-False-True--0.5", -2, 4, 2.25, false, true, -0.5],
		["0.1-0.2-4.5-False-True-0.15", 0.1, 0.2, 4.5, false, true, 0.15],
		[
			"1000000-1000001-4.5-False-True-1000000.5",
			1_000_000,
			1_000_001,
			4.5,
			false,
			true,
			1_000_000.5,
		],
		["-1e+308-1e+308-4.5-False-True-0", -1e308, 1e308, 4.5, false, true, 0],
		["0-10-6.75-True-False-None", 0, 10, 6.75, true, false, null],
	] as const)(
		"test_system_one_numeric_scores_use_configured_bounds[%s]",
		async (_name, minimum, maximum, index, allowsNa, applicable, expected) => {
			const prompt = "Score how well the response answers the question.";
			const answers: Record<string, unknown> = {
				score: {
					type: "score",
					score: index,
					confidence: 0.1,
					probabilities: Object.fromEntries(Array.from({ length: 10 }, (_, i) => [String(i), 0.1])),
				},
			};
			if (allowsNa) answers.applicable = { noul: applicable ? 0.9 : 0.1 };
			const h = await harness({ answers: [{ model: "custom-model", answers }] });
			const judged = {
				id: "test-evaluation",
				name: "Answer quality",
				evaluation_type: "llm_judge" as const,
				evaluation_config: { prompt },
				output_type: "numeric" as const,
				output_config: { min: minimum, max: maximum, step: 1, allows_na: allowsNa },
				model_configuration: clefJudge(),
			};
			const result = await ask(judged, h, { allowsNa });

			const sent = h.calls[0]?.inputs as {
				state: unknown;
				questions: Record<string, { type: string; instructions: string; criteria: string[] }>;
			};
			expect(sent.state).toBe("Hello!");
			const question = sent.questions.score;
			expect(question?.type).toBe("score");
			expect(question?.criteria).toHaveLength(10);
			expect(new Set(question?.criteria).size).toBe(10);
			expect(question?.criteria[0]).toBe(
				`The score according to the evaluation criteria is ${pythonFloat(minimum)}.`,
			);
			expect(question?.criteria.at(-1)).toBe(
				`The score according to the evaluation criteria is ${pythonFloat(maximum)}.`,
			);
			expect(question?.instructions).toContain(prompt);
			expect(question?.instructions).toContain("Suggested score increment: 1.0");
			expect(result.result_type).toBe("numeric");
			if (expected === null) expect(result.score).toBeUndefined();
			else expect(approx(result.score, expected)).toBe(true);
			if (Number.isInteger(index) && expected !== null) {
				expect(result.score).toBe(expected);
				expect(question?.criteria[index]).toBe(
					`The score according to the evaluation criteria is ${pythonFloat(expected)}.`,
				);
			}
			expect(result.reasoning).toBe("");
			expect(result).not.toHaveProperty("probability");
			const properties = buildEvaluationEventProperties(judged, result, NOW);
			const numeric = properties.$ai_evaluation_numeric_result as number | undefined;
			if (expected === null) expect(numeric).toBeUndefined();
			else expect(approx(numeric, expected)).toBe(true);
			expect(properties.$ai_evaluation_applicable ?? true).toBe(applicable);
			expect(properties).not.toHaveProperty("$ai_evaluation_probability");
		},
	);

	it.each([
		["{}", {}],
		["{'min': 0}", { min: 0 }],
		["{'max': 10}", { max: 10 }],
		["{'min': 1, 'max': 1}", { min: 1, max: 1 }],
	] as const)("test_system_one_numeric_requires_a_score_range[%s]", async (_name, outputConfig) => {
		const h = await harness();
		const result = await ask(
			{
				output_type: "numeric",
				output_config: outputConfig,
				evaluation_config: { prompt: "Score quality." },
				model_configuration: clefJudge(),
			},
			h,
		);
		expect(result.skipped).toBe(true);
		expect(h.calls).toHaveLength(0);
	});

	it.each([["openai_compatible-200-gzip-request_rejected"]])(
		"test_provider_rejections_distinguish_blocked_endpoints_from_bad_inputs[%s]",
		async () => {
			const h = await harness({
				keys: [
					{
						id: "key-compatible",
						provider: "openai_compatible",
						config: { api_key: "example-token", base_url: "https://decisions.example.com/v1" },
					},
				],
				replies: [
					new Response("Invalid request", { status: 200, headers: { "content-encoding": "gzip" } }),
				],
			});
			const result = await ask(
				{
					evaluation_config: { prompt: "Polite?" },
					model_configuration: {
						provider: "openai_compatible",
						model: "example-judge-v1",
						provider_key_id: "key-compatible",
					},
				},
				h,
			);
			expect(result.skip_reason).toBe("request_rejected");
			expect(result.skipped).toBe(true);
			expect(result).not.toHaveProperty("terminal_user_error");
			expect(result).not.toHaveProperty("provider_key_state");
			expect(result).not.toHaveProperty("model");
			expect(result).not.toHaveProperty("provider");
			expect(result.reasoning).toContain("uncompressed responses no larger than 1 MiB");
		},
	);

	it.each([
		// System One's endpoint is Clef here, whose binding names no `Retry-After`.
		["system_one", null],
		["openai_compatible", 15],
	] as const)(
		"test_custom_provider_rate_limit_retries_without_disabling_the_evaluation[%s]",
		async (provider, retryAfter) => {
			const clef = provider === "system_one";
			const h = await harness({
				keys: [
					{
						id: "key-compatible",
						provider: "openai_compatible",
						config: { api_key: "example-token", base_url: "https://decisions.example.com/v1" },
					},
				],
				answers: [
					inferenceError(3040, "Capacity temporarily exceeded, please try again."),
					{
						model: "example-judge-v1",
						answers: { verdict: { type: "noul", noul: 0.9 } },
						usage: { input_tokens: 12, output_tokens: 0 },
					},
				],
				replies: [
					new Response("", { status: 429, headers: { "Retry-After": "15" } }),
					reply({ verdict: true, reasoning: "Polite greeting" }, { usage: null }),
				],
			});
			const judged: JudgedEvaluation = {
				evaluation_config: { prompt: "Polite?" },
				model_configuration: clef
					? clefJudge()
					: {
							provider: "openai_compatible",
							model: "example-judge-v1",
							provider_key_id: "key-compatible",
						},
			};
			const calls = () => (clef ? h.calls.length : h.sent.length);

			const error = await rejection(ask(judged, h));
			expect(error).toBeInstanceOf(RetryableRateLimitError);
			expect(error).not.toBeInstanceOf(NonRetryableRunError);
			expect((error as RetryableRateLimitError).retryAfter).toBe(retryAfter);
			expect(terminalUserErrorResultFromApplicationError(error, { allowsNa: false })).toBeNull();
			expect(calls()).toBe(1);

			const result = await ask(judged, h);
			expect(result.verdict).toBe(true);
			expect(result).not.toHaveProperty("terminal_user_error");
			expect(result).not.toHaveProperty("provider_key_state");
			expect(calls()).toBe(2);
		},
	);

	it.each([
		[
			"openai_sdk_400",
			"openai_compatible",
			errorResponse(400, "Example field is not supported."),
			400,
			"Example field is not supported.",
		],
		[
			"openai_sdk_412",
			"openai",
			errorResponse(412, "Example precondition failed."),
			412,
			"Example precondition failed.",
		],
		[
			"genai_400",
			"gemini",
			jsonResponse({ error: { code: 400, message: "Example argument is invalid." } }, 400),
			400,
			"Example argument is invalid.",
		],
		[
			"long_message_is_truncated",
			"openai_compatible",
			errorResponse(400, "x".repeat(MAX_STATUS_REASON_DETAIL_LENGTH * 2)),
			400,
			`${"x".repeat(MAX_STATUS_REASON_DETAIL_LENGTH - 3)}...`,
		],
	] as const)(
		"test_unmapped_provider_rejection_skips_the_run_with_the_provider_message[%s]",
		async (_name, provider, answer, expectedStatus, expectedDetail) => {
			const h = await harness({
				keys: [
					{
						id: "example-key",
						provider,
						config:
							provider === "openai_compatible"
								? { api_key: "example-token", base_url: "https://llm.example.com/v1" }
								: { api_key: "example-token" },
					},
				],
				replies: [answer],
			});
			const result = await ask(
				{
					evaluation_config: { prompt: "Polite?" },
					model_configuration: {
						provider,
						model: "example-judge-v1",
						provider_key_id: "example-key",
					},
				},
				h,
			);
			expect(result.skipped).toBe(true);
			expect(result.skip_reason).toBe("request_rejected");
			expect(result.reasoning).toContain(`status ${expectedStatus}`);
			expect(result.reasoning.endsWith(`Provider message: ${expectedDetail}`)).toBe(true);
			expect(result.key_id).toBe("example-key");
			expect(result).not.toHaveProperty("terminal_user_error");
			expect(result).not.toHaveProperty("provider_key_state");
		},
	);

	it("test_unmapped_provider_rejection_on_a_posthog_key_still_raises", async () => {
		// PostHog's own key is the deployment's own model here: Workers AI.
		const h = await harness({ answers: [inferenceError(5004, "Example field is not supported.")] });
		const error = await rejection(
			ask(
				{
					evaluation_config: { prompt: "Polite?" },
					model_configuration: { provider: "workers_ai", model: GEMMA, provider_key_id: null },
				},
				h,
			),
		);
		expect(error).toBeInstanceOf(ProviderHttpError);
		expect((error as ProviderHttpError).status).toBe(400);
	});

	it("test_status_reason_detail_for_terminal_user_error_only_keeps_truncated_hog_errors", () => {
		const hogSpec = requireUserErrorSpec("hog_error");
		const permissionSpec = requireUserErrorSpec("permission_error");
		const longMessage = "x".repeat(MAX_STATUS_REASON_DETAIL_LENGTH + 10);

		expect(statusReasonDetailForTerminalUserError(permissionSpec, "provider denied")).toBeNull();
		expect(statusReasonDetailForTerminalUserError(hogSpec, longMessage)).toBe(
			`${longMessage.slice(0, MAX_STATUS_REASON_DETAIL_LENGTH - 3)}...`,
		);
	});

	it("test_terminal_user_error_result_from_application_error_uses_key_details_for_byok_model_not_found", () => {
		const result = terminalUserErrorResultFromApplicationError(
			new ModelResolutionError("Model 'missing-model' not found.", {
				error_type: "model_not_found",
				key_id: "key-123",
				provider: "openai",
				model: "missing-model",
			}),
			{ allowsNa: false },
		);

		expect(result).not.toBeNull();
		expect(result?.terminal_user_error).toBe(true);
		expect(result?.skip_reason).toBe("model_not_found");
		expect(result?.status_reason).toBe("model_not_found");
		expect(result?.is_byok).toBe(true);
		expect(result?.key_id).toBe("key-123");
		expect(result?.provider).toBe("openai");
		expect(result?.model).toBe("missing-model");
	});
});

// ---- TestRunEvaluationWorkflow ---------------------------------------------------------

describe("TestRunEvaluationWorkflow", () => {
	it("test_execute_llm_judge_activity", async () => {
		const h = await harness({
			...ACTIVE_KEY,
			replies: [reply({ verdict: true, reasoning: "The answer is correct" })],
		});
		const result = await judge(evaluation(), mockEvent(WHAT_IS_TWO_PLUS_TWO), h);
		expect(result.verdict).toBe(true);
		expect(result.reasoning).toBe("The answer is correct");
		expect(h.sent).toHaveLength(1);
	});

	it.each([
		[
			"many_lines",
			Array.from({ length: 3000 }, (_, i) => ({
				role: "user",
				content: `message ${i}: ${"x".repeat(200)}`,
			})),
		],
		["single_line_blob", [{ role: "user", content: "x".repeat(600_000) }]],
	])(
		"test_execute_llm_judge_activity_bounds_oversized_input[%s]",
		async (_name, oversizedInput) => {
			const h = await harness({
				...ACTIVE_KEY,
				replies: [reply({ verdict: true, reasoning: "ok" })],
			});
			await judge(
				evaluation(),
				mockEvent({
					$ai_input: oversizedInput,
					$ai_output_choices: [{ role: "assistant", content: "ok" }],
				}),
				h,
			);
			const sentPrompt = userPromptOf(h.sent[0]);
			const rawSize = oversizedInput.reduce((sum, message) => sum + message.content.length, 0);
			expect(pythonLen(sentPrompt)).toBeLessThanOrEqual(JUDGE_EVENT_MAX_CHARS);
			expect(pythonLen(sentPrompt)).toBeLessThan(rawSize);
		},
	);

	it.each([
		["without_na", {}, false, undefined],
		["with_na", { allows_na: true }, null, false],
	] as const)(
		"test_execute_llm_judge_activity_skips_on_context_window_exceeded[%s]",
		async (_name, outputConfig, expectedVerdict, expectedApplicable) => {
			const h = await harness({
				...ACTIVE_KEY,
				replies: [refused(400, "prompt is too long: 300000 tokens > 272000 maximum")],
			});
			const result = await judge(
				evaluation({ output_config: outputConfig }),
				mockEvent(WHAT_IS_TWO_PLUS_TWO),
				h,
			);
			expect(result.skipped).toBe(true);
			expect(result.skip_reason).toBe("context_window_exceeded");
			expect(result.verdict).toBe(expectedVerdict);
			expect(result.applicable).toBe(expectedApplicable);
			expect(result.terminal_user_error).not.toBe(true);
			expect(result).not.toHaveProperty("model");
			expect(h.sent).toHaveLength(1);
		},
	);

	it.each(
		(["boolean", "numeric", "categorical"] as const).flatMap((outputType) =>
			(
				[
					["without_na", {}, false, undefined],
					["with_na", { allows_na: true }, null, false],
				] as const
			).map(
				([name, outputConfig, expectedVerdict, expectedApplicable]) =>
					[
						`${outputType}-${name}`,
						outputType,
						outputConfig,
						expectedVerdict,
						expectedApplicable,
					] as const,
			),
		),
	)(
		"test_execute_llm_judge_activity_skips_on_output_limit[%s]",
		async (_name, outputType, baseConfig, expectedVerdict, expectedApplicable) => {
			const outputConfig =
				outputType === "categorical"
					? { ...baseConfig, options: [{ key: "resolved", label: "Resolved" }] }
					: baseConfig;
			const h = await harness({
				...ACTIVE_KEY,
				replies: [reply('{"reasoning": "The answer', { finishReason: "length" })],
			});
			const result = await judge(
				evaluation({ output_type: outputType, output_config: outputConfig }),
				mockEvent(WHAT_IS_TWO_PLUS_TWO),
				h,
			);
			expect(result.skipped).toBe(true);
			expect(result.skip_reason).toBe("output_limit_exceeded");
			expect(result.result_type).toBe(outputType);
			if (outputType === "boolean") expect(result.verdict).toBe(expectedVerdict);
			else expect(result).not.toHaveProperty("verdict");
			expect(result.applicable).toBe(expectedApplicable);
			expect(result.terminal_user_error).not.toBe(true);
			// The model ran and the call was billed, so attribution stays on the result.
			expect(result.model).toBeTruthy();
			expect(result.provider).toBeTruthy();
			expect(h.sent).toHaveLength(1);
		},
	);

	it("test_execute_llm_judge_activity_allows_na_applicable", async () => {
		const h = await harness({
			...ACTIVE_KEY,
			replies: [reply({ outcome: "pass", reasoning: "The answer is correct" })],
		});
		const result = await judge(
			evaluation({ output_config: { allows_na: true } }),
			mockEvent(WHAT_IS_TWO_PLUS_TWO),
			h,
		);
		expect(result.verdict).toBe(true);
		expect(result.applicable).toBe(true);
		expect(result.reasoning).toBe("The answer is correct");
		expect(result.allows_na).toBe(true);
	});

	it("test_execute_llm_judge_activity_allows_na_not_applicable", async () => {
		const h = await harness({
			...ACTIVE_KEY,
			replies: [
				reply({ outcome: "not_applicable", reasoning: "This is a greeting, not a math problem" }),
			],
		});
		const result = await judge(
			evaluation({
				evaluation_config: { prompt: "Check mathematical accuracy" },
				output_config: { allows_na: true },
			}),
			mockEvent({
				$ai_input: [{ role: "user", content: "Hello, how are you?" }],
				$ai_output_choices: [{ role: "assistant", content: "I'm doing well, thanks!" }],
			}),
			h,
		);
		expect(result.verdict).toBeNull();
		expect(result.applicable).toBe(false);
		expect(result.reasoning).toBe("This is a greeting, not a math problem");
		expect(result.allows_na).toBe(true);
	});

	it.each([
		["bool_true", true],
		["string_true", "true"],
		["string_True_capitalized", "True"],
	] as const)("test_execute_llm_judge_activity_skips_errored_traces[%s]", async (_name, value) => {
		const h = await harness();
		const result = await judge(
			evaluation({ evaluation_config: { prompt: "Is this response relevant?" } }),
			mockEvent({
				$ai_input: [{ role: "user", content: "What is 2+2?" }],
				$ai_output_choices: [],
				$ai_is_error: value,
			}),
			h,
		);
		expect(h.sent).toHaveLength(0);
		expect(h.calls).toHaveLength(0);
		expect(result.verdict).toBe(false);
		expect(result.skipped).toBe(true);
		expect(result.skip_reason).toBe("trace_errored");
		expect(result.allows_na).toBe(false);
		expect(result.input_tokens).toBe(0);
		expect(result.output_tokens).toBe(0);
		expect(result.total_tokens).toBe(0);
		expect(result.reasoning.toLowerCase()).toContain("errored");
		// No model or provider, so nothing is attributed to a call that never ran.
		expect(result).not.toHaveProperty("model");
		expect(result).not.toHaveProperty("provider");
	});

	it("test_execute_llm_judge_activity_skips_errored_trace_with_allows_na", async () => {
		const h = await harness();
		const result = await judge(
			evaluation({
				evaluation_config: { prompt: "Is this response relevant?" },
				output_config: { allows_na: true },
			}),
			mockEvent({ $ai_input: [{ role: "user", content: "Hi" }], $ai_is_error: true }),
			h,
		);
		expect(h.sent).toHaveLength(0);
		expect(result.verdict).toBeNull();
		expect(result.applicable).toBe(false);
		expect(result.allows_na).toBe(true);
		expect(result.skipped).toBe(true);
		expect(result.skip_reason).toBe("trace_errored");
	});

	it.each([
		["missing", {}],
		["explicit_false", { $ai_is_error: false }],
		["string_false", { $ai_is_error: "false" }],
	] as const)(
		"test_execute_llm_judge_activity_does_not_skip_when_not_errored[%s]",
		async (_name, errorProps) => {
			const h = await harness({
				...ACTIVE_KEY,
				replies: [reply({ verdict: true, reasoning: "Correct" })],
			});
			const result = await judge(
				evaluation({ evaluation_config: { prompt: "Is this response relevant?" } }),
				mockEvent({ ...WHAT_IS_TWO_PLUS_TWO, ...errorProps }),
				h,
			);
			expect(h.sent).toHaveLength(1);
			expect(result.verdict).toBe(true);
			expect(result.skipped).not.toBe(true);
		},
	);

	it.each(
		(["boolean", "numeric"] as const).flatMap((outputType) =>
			(
				[
					["allows_na_false", {}, false, undefined],
					["allows_na_true", { allows_na: true }, null, false],
				] as const
			).map(
				([name, outputConfig, expectedVerdict, expectedApplicable]) =>
					[
						`${outputType}-${name}`,
						outputType,
						outputConfig,
						expectedVerdict,
						expectedApplicable,
					] as const,
			),
		),
	)(
		"test_execute_llm_judge_activity_parse_error_skips_item[%s]",
		async (_name, outputType, outputConfig, expectedVerdict, expectedApplicable) => {
			const h = await harness({
				...ACTIVE_KEY,
				replies: [reply("I need to fetch your bundles...")],
			});
			const result = await judge(
				evaluation({ output_type: outputType, output_config: outputConfig }),
				mockEvent(WHAT_IS_TWO_PLUS_TWO),
				h,
			);
			expect(result.skipped).toBe(true);
			expect(result.skip_reason).toBe("unparsable_response");
			expect(result.result_type).toBe(outputType);
			if (outputType === "numeric") expect(result).not.toHaveProperty("verdict");
			else expect(result.verdict).toBe(expectedVerdict);
			expect(result.applicable).toBe(expectedApplicable);
			// The error drops the provider's counts, but the call ran on a known model.
			expect(result.provider).toBe("openai");
			expect(result.input_tokens).toBe(0);
		},
	);

	it.each([["boolean"], ["numeric"]] as const)(
		"test_execute_llm_judge_activity_empty_structured_response_skips_item[%s]",
		async (outputType) => {
			const h = await harness({
				...ACTIVE_KEY,
				replies: [
					reply(null, { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }),
				],
			});
			const result = await judge(
				evaluation({ output_type: outputType }),
				mockEvent(WHAT_IS_TWO_PLUS_TWO),
				h,
			);
			expect(result.result_type).toBe(outputType);
			if (outputType === "numeric") expect(result).not.toHaveProperty("verdict");
			expect(result.skipped).toBe(true);
			expect(result.skip_reason).toBe("unparsable_response");
			expect(result.provider).toBe("openai");
			expect([result.input_tokens, result.output_tokens]).toEqual([10, 5]);
		},
	);

	it.each([
		["runtime_error", new Error("network down")],
		["value_error", new RangeError("bad payload")],
		["timeout_error", Object.assign(new Error("read timeout"), { name: "TimeoutError" })],
	])(
		"test_execute_llm_judge_activity_unhandled_exception_uses_class_name[%s]",
		async (_name, raised) => {
			// The binding passes an error it cannot read through unchanged, as PostHog's patched client raises.
			const h = await harness({ answers: [raised] });
			const error = await rejection(
				judge(
					evaluation({
						evaluation_config: { prompt: "Is this accurate?" },
						model_configuration: { provider: "workers_ai", model: GEMMA, provider_key_id: null },
					}),
					mockEvent(),
					h,
				),
			);
			expect(error).toBe(raised);
		},
	);

	it.each([
		["connection_error", "binding", ProviderConnectionError],
		["unhandled_error", "binding", Error],
		["provider_5xx", "key", ProviderHttpError],
		["provider_timeout", "key", ProviderHttpError],
	] as const)(
		"test_execute_llm_judge_activity_leaves_error_capture_to_the_interceptor[%s]",
		async (name, via, expectedRaised) => {
			const raised: Record<string, unknown> = {
				connection_error: inferenceError(3007, "Request timeout"),
				unhandled_error: new Error("boom"),
				provider_5xx: refused(503, "Example upstream outage."),
				provider_timeout: refused(408, "Example request timeout."),
			};
			const h = await harness(
				via === "binding"
					? { answers: [raised[name]] }
					: { ...ACTIVE_KEY, replies: [raised[name] as Response] },
			);
			const error = await rejection(
				judge(
					evaluation({
						evaluation_config: { prompt: "Is this accurate?" },
						...(via === "binding"
							? {
									model_configuration: {
										provider: "workers_ai",
										model: GEMMA,
										provider_key_id: null,
									},
								}
							: {}),
					}),
					mockEvent(),
					h,
				),
			);
			expect(error).toBeInstanceOf(expectedRaised);
			// A timeout, a conflict, a rate limit or a 5xx is retried, never skipped as a refusal.
			if (via === "key") expect([408, 503]).toContain((error as ProviderHttpError).status);
		},
	);

	it("test_execute_llm_judge_activity_terminal_team_requires_provider_key", async () => {
		const h = await harness();
		const result = await judge(
			evaluation({
				evaluation_config: { prompt: "Is this accurate?" },
				model_configuration: { provider: "openai", model: "gpt-5-mini", provider_key_id: null },
			}),
			mockEvent(),
			h,
		);
		expect(h.sent).toHaveLength(0);
		expect(result.terminal_user_error).toBe(true);
		expect(result.skipped).toBe(true);
		expect(result.skip_reason).toBe("provider_key_required");
		expect(result.status_reason).toBe("provider_key_required");
		expect(result.verdict).toBeNull();
	});

	it.each([
		[
			"auth_error",
			[refused(401, "Incorrect API key provided: sk-test.")],
			"auth_error",
			"provider_key_invalid",
			"invalid",
		],
		[
			"permission_error",
			[refused(403, "You are not allowed to sample from this model.")],
			"permission_error",
			"provider_key_permission_denied",
			"error",
		],
		[
			"quota_error",
			[refused(429, "You exceeded your current quota.", { code: "insufficient_quota" })],
			"quota_error",
			"provider_key_quota_exceeded",
			"error",
		],
		[
			"rate_limit",
			[refused(429, "Rate limit reached for gpt-5.4.", { code: "rate_limit_exceeded" })],
			"rate_limit",
			"provider_key_rate_limited",
			"error",
		],
		[
			"model_not_found",
			[refused(404, "The model `gpt-5.4` does not exist or you do not have access to it.")],
			"model_not_found",
			"model_not_found",
			null,
		],
		[
			// OpenRouter is the one adapter that names a model with no chat: a failed call, then its catalogue.
			"model_not_supported",
			[
				refused(404, "No endpoints found that support this request."),
				jsonResponse({
					data: [
						{ id: "example/decision-model", architecture: { output_modalities: ["embeddings"] } },
					],
				}),
			],
			"model_not_supported",
			"model_not_supported",
			null,
		],
	] as const)(
		"test_execute_llm_judge_activity_byok_provider_user_errors_return_terminal_result[%s]",
		async (name, replies, skipReason, statusReason, providerKeyState) => {
			clearNonChatModelCache();
			const openrouter = name === "model_not_supported";
			const provider = openrouter ? "openrouter" : "openai";
			const model = openrouter ? "example/decision-model" : "gpt-5.4";
			const h = await harness({ keys: [{ id: "key-byok", provider }], replies });
			const result = await judge(
				evaluation({
					evaluation_config: { prompt: "Is this accurate?" },
					model_configuration: { provider, model, provider_key_id: "key-byok" },
				}),
				mockEvent(),
				h,
			);
			expect(h.sent.filter((request) => request.url.endsWith("/chat/completions"))).toHaveLength(1);
			expect(result.terminal_user_error).toBe(true);
			expect(result.skipped).toBe(true);
			expect(result.skip_reason).toBe(skipReason);
			expect(result.status_reason).toBe(statusReason);
			expect(result.is_byok).toBe(true);
			expect(result.key_id).toBe("key-byok");
			expect(result.provider).toBe(provider);
			expect(result.model).toBe(model);
			if (providerKeyState === null) expect(result).not.toHaveProperty("provider_key_state");
			else expect(result.provider_key_state).toBe(providerKeyState);
		},
	);
});

// ---- TestEvalResultModels --------------------------------------------------------------

/** PostHog patches `model_spec` onto `openai`/`gpt-4o-mini`: here a key of the project's pins it. */
const GPT_4O_MINI: Setup = { keys: [{ id: "key-openai", provider: "openai" }] };
const gpt4oMini: ModelConfiguration = {
	provider: "openai",
	model: "gpt-4o-mini",
	provider_key_id: "key-openai",
};

describe("TestEvalResultModels", () => {
	it.each([
		["['resolved']-True", ["resolved"], true],
		["[]-True", [], true],
		["None-True", null, true],
		["['unknown']-True", ["unknown"], true],
		["[]-False", [], false],
		["['unknown']-False", ["unknown"], false],
	] as const)(
		"test_categorical_judge_emits_only_valid_labels[%s]",
		async (_name, categories, allowsNa) => {
			const config = {
				options: [{ key: "resolved", label: "Resolved" }],
				selection_mode: "multiple",
				allows_na: allowsNa,
			};
			const judged = evaluation({
				id: "categorical-eval",
				name: "Resolution",
				evaluation_config: { prompt: "Classify the response" },
				output_type: "categorical",
				output_config: config,
				model_configuration: gpt4oMini,
			});
			const h = await harness({
				...GPT_4O_MINI,
				replies: [
					reply(
						{ reasoning: "Resolution", categories },
						{ usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } },
					),
				],
			});
			const result = await judge(judged, mockEvent(), h);
			expect(result.result_type).toBe("categorical");
			expect(result).not.toHaveProperty("verdict");
			const properties = buildEvaluationEventProperties(judged, result, Date.UTC(2026, 6, 1));
			expect(properties).not.toHaveProperty("$ai_evaluation_result");
			if (categories?.[0] === "unknown") {
				expect(result.skipped).toBe(true);
				expect(result).not.toHaveProperty("terminal_user_error");
				expect(properties).not.toHaveProperty("$ai_evaluation_categorical_result");
				expect(properties.$ai_evaluation_applicable).toBe(false);
			} else if (categories === null) {
				expect(result.applicable).toBe(false);
				expect(properties).not.toHaveProperty("$ai_evaluation_categorical_result");
				expect(properties.$ai_evaluation_applicable).toBe(false);
			} else {
				expect(result.categories).toEqual(categories);
				expect(result.applicable ?? true).toBe(true);
				expect(properties.$ai_evaluation_applicable).toBe(true);
				expect(properties.$ai_evaluation_categorical_result).toEqual(categories);
			}
		},
	);

	it.each([
		["0", 0],
		["0.25", 0.25],
		["1", 1],
		["None", null],
		["-0.1", -0.1],
		["1.1", 1.1],
	] as const)("test_numeric_judge_validates_bounds_before_returning[%s]", async (_name, score) => {
		const judged = evaluation({
			id: "numeric-eval",
			name: "Quality",
			evaluation_config: { prompt: "Rate quality" },
			output_type: "numeric",
			output_config: { min: 0, max: 1, allows_na: true },
			model_configuration: gpt4oMini,
		});
		const h = await harness({
			...GPT_4O_MINI,
			replies: [
				reply(
					{ reasoning: "Quality", score },
					{ usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } },
				),
			],
		});
		const result = await judge(judged, mockEvent(), h);
		expect(result.result_type).toBe("numeric");
		expect(result).not.toHaveProperty("verdict");
		if (score !== null && !(score >= 0 && score <= 1)) {
			expect(result.skipped).toBe(true);
			expect(result.skip_reason).toBe("score_out_of_bounds");
			expect(result).not.toHaveProperty("terminal_user_error");
			expect(result).not.toHaveProperty("score");
			const properties = buildEvaluationEventProperties(judged, result, Date.UTC(2026, 6, 1));
			expect(properties.$ai_evaluation_skipped).toBe(true);
			expect(properties.$ai_evaluation_skip_reason).toBe("score_out_of_bounds");
			expect(String(properties.$ai_evaluation_reasoning).startsWith("Quality\n\n")).toBe(true);
			expect(properties).not.toHaveProperty("$ai_evaluation_numeric_result");
			expect(properties.$ai_input_tokens).toBe(100);
			expect(properties.$ai_output_tokens).toBe(20);
			expect(properties.$ai_model).toBe("gpt-4o-mini");
			expect(properties.$ai_provider).toBe("openai");
			return;
		}
		expect(result.applicable).toBe(score !== null);
		if (score === null) {
			expect(result).not.toHaveProperty("score");
			expect(result).not.toHaveProperty("score_min");
		} else {
			expect(result.score).toBe(score);
			expect(result.score_min).toBe(0);
			expect(result.score_max).toBe(1);
		}
	});

	it.each(
		([false, true] as const).flatMap((allowsNa) =>
			(
				[
					["True", true],
					["'0.5'", "0.5"],
					["nan", Number.NaN],
					["inf", Number.POSITIVE_INFINITY],
				] as const
			).map(
				([name, value]) => [`${name}-${allowsNa ? "True" : "False"}`, value, allowsNa] as const,
			),
		),
	)("test_numeric_schema_rejects_invalid_scores[%s]", (_name, value, allowsNa) => {
		const schema = getOutputTypeConfig(allowsNa, { outputType: "numeric" }).responseFormat;
		expect(() => schema.parse({ reasoning: "Quality", score: value })).toThrow(
			StructuredOutputParseError,
		);
	});

	it.each([
		["0", 0],
		["0.5", 0.5],
		["None", null],
	] as const)("test_numeric_na_is_derived_from_score[%s]", (_name, score) => {
		const schema = getOutputTypeConfig(true, { outputType: "numeric" }).responseFormat;
		const result = schema.parse({ reasoning: "Quality", score });
		expect(schema).toBe(NumericWithNAEvalResult);
		expect({ ...result }).toEqual({ reasoning: "Quality", score });
		expect((result as NumericWithNAEvalResult).applicable).toBe(score !== null);
		expect(() => schema.parse({ reasoning: "Quality" })).toThrow(StructuredOutputParseError);
	});

	it("test_boolean_eval_result", () => {
		const result = BooleanEvalResult.parse({ reasoning: "Test reasoning", verdict: true });
		expect(result.reasoning).toBe("Test reasoning");
		expect(result.verdict).toBe(true);
	});

	it.each([
		["pass", "pass", true, true],
		["fail", "fail", false, true],
		["not_applicable", "not_applicable", null, false],
		["capitalized", "Pass", true, true],
		["padded_uppercase", " FAIL ", false, true],
		["spaced", "Not Applicable", null, false],
		["n_slash_a", "N/A", null, false],
	] as const)(
		"test_boolean_with_na_eval_result_maps_outcome[%s]",
		(_name, outcome, expectedVerdict, expectedApplicable) => {
			const result = BooleanWithNAEvalResult.parse({ reasoning: "Test reasoning", outcome });
			expect(result.verdict).toBe(expectedVerdict);
			expect(result.applicable).toBe(expectedApplicable);
		},
	);

	it("test_boolean_with_na_eval_result_rejects_unknown_outcome", () => {
		expect(() =>
			BooleanWithNAEvalResult.parse({ reasoning: "Test reasoning", outcome: "maybe" }),
		).toThrow(StructuredOutputParseError);
	});
});

// ---- TestJudgePromptAssembly ------------------------------------------------------------

describe("TestJudgePromptAssembly", () => {
	it("test_prompt_contains_input_tools_and_output_sections_in_order", async () => {
		const h = await harness({
			...ACTIVE_KEY,
			replies: [reply({ verdict: true, reasoning: "ok" })],
		});
		await judge(
			evaluation({ evaluation_config: { prompt: "Did the agent call the right tool?" } }),
			mockEvent({
				$ai_input: [
					{ role: "user", content: "Send the welcome email." },
					{
						role: "assistant",
						content: null,
						tool_calls: [
							{
								id: "call_1",
								type: "function",
								function: { name: "send_email", arguments: '{"to": "x@y.com"}' },
							},
						],
					},
					{ role: "tool", tool_call_id: "call_1", content: "ok" },
				],
				$ai_output_choices: [{ role: "assistant", content: "Done." }],
				$ai_tools: [
					{ type: "function", function: { name: "send_email", description: "Send an email." } },
					{ type: "function", function: { name: "lookup_user", description: "Look up a user." } },
				],
			}),
			h,
		);
		const userPrompt = userPromptOf(h.sent[0]);

		// Section ordering: Input first, then Tools available, then Output.
		const inputIndex = userPrompt.indexOf("Input:");
		const toolsIndex = userPrompt.indexOf("Tools available:");
		const outputIndex = userPrompt.indexOf("Output:");
		expect(inputIndex).toBeGreaterThanOrEqual(0);
		expect(inputIndex).toBeLessThan(toolsIndex);
		expect(toolsIndex).toBeLessThan(outputIndex);

		// Tool calls and their results are paired via tool_call_id.
		expect(userPrompt).toContain("tool_call call_1: send_email");
		expect(userPrompt).toContain("tool[call_1]: ok");

		// The tool catalog is rendered compactly, one entry per line.
		expect(userPrompt).toContain("- send_email: Send an email.");
		expect(userPrompt).toContain("- lookup_user: Look up a user.");
	});

	it("test_prompt_omits_tools_section_when_catalog_absent", async () => {
		const h = await harness({
			...ACTIVE_KEY,
			replies: [reply({ verdict: true, reasoning: "ok" })],
		});
		await judge(
			evaluation({ evaluation_config: { prompt: "Is this correct?" } }),
			mockEvent(WHAT_IS_TWO_PLUS_TWO),
			h,
		);
		const userPrompt = userPromptOf(h.sent[0]);
		expect(userPrompt).not.toContain("Tools available:");
		expect(userPrompt).toContain("Input:");
		expect(userPrompt).toContain("Output:");
	});
});

// ---- plovent: against PostHog's own code -------------------------------------------------

interface Oracle {
	generated_by: string;
	schemas: Record<string, Record<string, unknown>>;
	strict_schemas: Record<string, Record<string, unknown>>;
	parse: {
		model: string;
		json: string;
		dump?: Record<string, unknown>;
		errors?: [string, string][];
	}[];
	prompts: {
		prompt: string;
		output_type: string;
		output_config: Record<string, unknown>;
		system: string;
		response_format: string;
	}[];
	clef: {
		prompt: string;
		output_type: string;
		output_config: Record<string, unknown>;
		questions: Record<string, unknown>;
		levels: number[] | null;
	}[];
	scores: { min: number; max: number; index: number; score: number; levels: number[] }[];
}

const ORACLE = ORACLE_JSON as unknown as Oracle;

const FORMATS = {
	BooleanEvalResult,
	BooleanWithNAEvalResult,
	NumericEvalResult,
	NumericWithNAEvalResult,
	CategoricalEvalResult,
	CategoricalWithNAEvalResult,
} as const;

const formatOf = (name: string) => FORMATS[name as keyof typeof FORMATS];

describe("plovent: the six answers, as pydantic writes and reads them", () => {
	it("was computed by PostHog's pins", () => {
		expect(ORACLE.generated_by).toBe("Python 3.14.7, pydantic 2.12.5, openai 2.30.0");
	});

	it.each(Object.keys(FORMATS))("writes %s's schema as model_json_schema() does", (name) => {
		const format = formatOf(name);
		expect(format.name).toBe(name);
		// Key order too: it is what a provider is sent.
		expect(JSON.stringify(format.schema)).toBe(JSON.stringify(ORACLE.schemas[name]));
	});

	it.each(Object.keys(FORMATS))("makes %s strict as the openai SDK does", (name) => {
		expect(toStrictJsonSchema(formatOf(name).schema)).toEqual(ORACLE.strict_schemas[name]);
	});

	it.each(ORACLE.parse.map((parsed) => [`${parsed.model} ${parsed.json}`, parsed] as const))(
		"reads %s as pydantic does",
		(_name, parsed) => {
			const format = formatOf(parsed.model);
			const value: unknown = JSON.parse(parsed.json);
			if (parsed.dump) {
				expect({ ...(format.parse(value) as object) }).toEqual(parsed.dump);
				return;
			}
			const errors = parsed.errors ?? [];
			const error = (() => {
				try {
					format.parse(value);
				} catch (thrown) {
					return thrown;
				}
				return null;
			})();
			expect(error).toBeInstanceOf(StructuredOutputParseError);
			const report = [
				`${errors.length} validation error${errors.length === 1 ? "" : "s"} for ${parsed.model}`,
				...errors.flatMap(([loc, message]) => (loc ? [loc, `  ${message}`] : [`  ${message}`])),
			].join("\n");
			expect((error as Error).message).toBe(report);
		},
	);
});

describe("plovent: the prompts, as PostHog builds them", () => {
	it.each(
		ORACLE.prompts.map(
			(built) =>
				[
					`${built.output_type} ${JSON.stringify(built.output_config)} ${built.prompt.slice(0, 8)}`,
					built,
				] as const,
		),
	)("builds the system prompt for %s", (_name, built) => {
		const allowsNa = built.output_config.allows_na === true;
		const options = { outputType: built.output_type, outputConfig: built.output_config };
		expect(buildSystemPrompt(built.prompt, allowsNa, options)).toBe(built.system);
		expect(getOutputTypeConfig(allowsNa, options).responseFormat.name).toBe(built.response_format);
	});

	it.each(
		ORACLE.clef.map(
			(asked) =>
				[
					`${asked.output_type} ${JSON.stringify(asked.output_config)} ${asked.prompt.slice(0, 8)}`,
					asked,
				] as const,
		),
	)("asks Clef PostHog's System One questions for %s", async (_name, asked) => {
		const h = await harness({ answers: [inferenceError(3040, "Capacity temporarily exceeded")] });
		await expect(
			ask(
				{
					evaluation_config: { prompt: asked.prompt },
					output_type: asked.output_type as StoredEvaluation["output_type"],
					output_config: asked.output_config,
					model_configuration: clefJudge(),
				},
				h,
				{ allowsNa: asked.output_config.allows_na === true, userPrompt: "The state." },
			),
		).rejects.toBeInstanceOf(RetryableRateLimitError);
		expect(h.calls[0]?.inputs).toEqual({
			model: "clef",
			state: "The state.",
			questions: asked.questions,
		});
	});

	it.each(ORACLE.scores.map((row) => [`${row.min}-${row.max}-${row.index}`, row] as const))(
		"places a score between PostHog's levels for %s",
		(_name, row) => {
			const levels = Array.from({ length: 10 }, (_, index) =>
				systemOneNumericScore(row.min, row.max, index),
			);
			expect(levels).toEqual(row.levels);
			expect(systemOneNumericScore(levels[0] ?? 0, levels.at(-1) ?? 0, row.index)).toBe(row.score);
		},
	);
});

// ---- plovent: the deployment's own models -------------------------------------------------

/** A Workers AI answer in OpenAI's chat completion shape. */
const workersAiChat = (
	content: unknown,
	usage = { prompt_tokens: 3000, completion_tokens: 200 },
) => ({
	choices: [
		{
			index: 0,
			finish_reason: "stop",
			message: { role: "assistant", content: JSON.stringify(content) },
		},
	],
	usage: { ...usage, total_tokens: usage.prompt_tokens + usage.completion_tokens },
});

describe("plovent: Workers AI as the judge", () => {
	it("asks a chat model in OpenAI's form and prices its call", async () => {
		const h = await harness({ answers: [workersAiChat({ reasoning: "Correct.", verdict: true })] });
		const judged = evaluation({
			model_configuration: { provider: "workers_ai", model: GEMMA, provider_key_id: null },
		});
		const result = await judge(judged, mockEvent(WHAT_IS_TWO_PLUS_TWO), h);

		expect(h.calls).toHaveLength(1);
		const call = h.calls[0];
		expect(call?.model).toBe(GEMMA);
		expect(call?.options).toBeUndefined();
		const inputs = call?.inputs as { messages: { role: string; content: string }[] };
		expect(inputs.messages.map((message) => message.role)).toEqual(["system", "user"]);
		expect(inputs.messages[0]?.content).toBe(
			buildSystemPrompt("Is this response factually accurate?", false),
		);
		expect(inputs.messages[1]?.content).toBe("Input: user: What is 2+2?\n\nOutput: assistant: 4");
		expect(call?.inputs.response_format).toEqual({
			type: "json_schema",
			json_schema: {
				schema: toStrictJsonSchema(BooleanEvalResult.schema),
				name: "BooleanEvalResult",
				strict: true,
			},
		});
		expect(result).toEqual({
			result_type: "boolean",
			reasoning: "Correct.",
			verdict: true,
			input_tokens: 3000,
			output_tokens: 200,
			total_tokens: 3200,
			is_byok: false,
			key_id: null,
			allows_na: false,
			model: GEMMA,
			provider: "workers_ai",
			key_type: "workers_ai",
			// Gemma 4 at $0.10 and $0.30 a million tokens.
			input_cost_usd: 0.0003,
			output_cost_usd: 0.00006,
		});
		expect(h.used).toEqual([]);
	});

	it("asks a model on the older JSON Mode with the schema itself, and reads its parsed answer", async () => {
		const h = await harness({
			answers: [
				{
					response: { reasoning: "Wrong.", verdict: false },
					usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050 },
				},
			],
		});
		const result = await judge(
			evaluation({
				model_configuration: { provider: "workers_ai", model: GPT_OSS, provider_key_id: null },
			}),
			mockEvent(WHAT_IS_TWO_PLUS_TWO),
			h,
		);
		const inputs = h.calls[0]?.inputs as Record<string, unknown>;
		expect(inputs.response_format).toEqual({
			type: "json_schema",
			json_schema: toStrictJsonSchema(BooleanEvalResult.schema),
		});
		expect(inputs.max_tokens).toBe(2048);
		expect(result.verdict).toBe(false);
		expect(result.reasoning).toBe("Wrong.");
		// gpt-oss-120b at $0.35 and $0.75 a million tokens.
		expect([result.input_cost_usd, result.output_cost_usd]).toEqual([0.00035, 0.0000375]);
	});

	it("reads Clef's answers and prices its input alone", async () => {
		const h = await harness({
			answers: [
				{
					model: "clef-flash-1",
					answers: { verdict: { type: "noul", noul: 0.75 } },
					usage: { input_tokens: 2000, output_tokens: 1 },
				},
			],
		});
		const result = await judge(
			evaluation({ model_configuration: clefJudge(CLEF_FLASH) }),
			mockEvent(WHAT_IS_TWO_PLUS_TWO),
			h,
		);
		expect(h.calls[0]?.inputs).toEqual({
			model: "clef-flash",
			state: "Input: user: What is 2+2?\n\nOutput: assistant: 4",
			questions: {
				verdict: { type: "noul", instructions: "Is this response factually accurate?" },
			},
		});
		expect(result).toMatchObject({
			verdict: true,
			probability: 0.75,
			reasoning: "",
			model: CLEF_FLASH,
			provider: "workers_ai",
			key_type: "workers_ai",
			input_tokens: 2000,
			output_tokens: 1,
			// Clef Flash at $0.09 a million input tokens; its output is not priced.
			input_cost_usd: 0.00018,
			output_cost_usd: 0,
		});
	});

	it("prices no call whose tokens are unknown", async () => {
		const h = await harness({
			answers: [{ model: "clef-1", answers: { verdict: { type: "noul", noul: 0.2 } } }],
		});
		const result = await judge(
			evaluation({ model_configuration: clefJudge() }),
			mockEvent(WHAT_IS_TWO_PLUS_TWO),
			h,
		);
		expect(result.verdict).toBe(false);
		expect(result).not.toHaveProperty("input_cost_usd");
		expect(result).not.toHaveProperty("output_cost_usd");
	});

	it("prices only the deployment's own Workers AI: the same model on a key of the user's is not priced here", async () => {
		const h = await harness({
			keys: [
				{
					id: "key-cloudflare",
					provider: "openai_compatible",
					config: {
						api_key: "cloudflare-token",
						base_url: "https://api.cloudflare.com/client/v4/accounts/account-id/ai/v1",
					},
				},
			],
			replies: [reply({ reasoning: "ok", verdict: true })],
		});
		const result = await judge(
			evaluation({
				model_configuration: {
					provider: "openai_compatible",
					model: GEMMA,
					provider_key_id: "key-cloudflare",
				},
			}),
			mockEvent(),
			h,
		);
		expect(result).toMatchObject({ verdict: true, model: GEMMA, key_type: "byok" });
		expect(result).not.toHaveProperty("input_cost_usd");
		expect(result).not.toHaveProperty("output_cost_usd");
	});

	it("passes AI Gateway's option on every binding call where the deployment names one", async () => {
		const h = await harness({
			answers: [
				workersAiChat({ reasoning: "ok", verdict: true }),
				{ model: "clef-1", answers: { verdict: { type: "noul", noul: 0.9 } } },
			],
			gateway: true,
		});
		await judge(
			evaluation({
				model_configuration: { provider: "workers_ai", model: GEMMA, provider_key_id: null },
			}),
			mockEvent(),
			h,
		);
		await judge(evaluation({ model_configuration: clefJudge() }), mockEvent(), h);
		expect(h.calls.map((call) => call.options)).toEqual([GATEWAY_OPTION, GATEWAY_OPTION]);
	});

	it("judges on AI Gateway's catalogue through the gateway, paid as the gateway's, not priced here", async () => {
		const h = await harness({
			answers: [workersAiChat({ reasoning: "ok", verdict: true })],
			gateway: true,
		});
		const result = await judge(
			evaluation({
				model_configuration: {
					provider: "ai_gateway",
					model: "openai/gpt-5-mini",
					provider_key_id: null,
				},
			}),
			mockEvent(),
			h,
		);
		expect(h.calls[0]?.model).toBe("openai/gpt-5-mini");
		expect(h.calls[0]?.options).toEqual(GATEWAY_OPTION);
		expect(result).toMatchObject({
			verdict: true,
			provider: "ai_gateway",
			key_type: "ai_gateway",
			is_byok: false,
			key_id: null,
		});
		expect(result).not.toHaveProperty("input_cost_usd");
	});
});

describe("plovent: the deployment's own models' failures", () => {
	const onGemma = evaluation({
		model_configuration: { provider: "workers_ai", model: GEMMA, provider_key_id: null },
	});

	it("turns the evaluation off for a model not found, as on the user's key", async () => {
		const h = await harness({ answers: [inferenceError(5007, `No such model ${GEMMA} or task`)] });
		const result = await judge(onGemma, mockEvent(), h);
		expect(result).toMatchObject({
			terminal_user_error: true,
			skip_reason: "model_not_found",
			status_reason: "model_not_found",
			is_byok: false,
			key_id: null,
			provider: "workers_ai",
			model: GEMMA,
			key_type: "workers_ai",
		});
		expect(result).not.toHaveProperty("provider_key_state");
	});

	it("turns the evaluation off for a model the account may not use, moving no key's state", async () => {
		const h = await harness({
			answers: [inferenceError(5035, "This model requires a Workers Paid plan.")],
		});
		const result = await judge(onGemma, mockEvent(), h);
		expect(result).toMatchObject({
			terminal_user_error: true,
			skip_reason: "permission_error",
			status_reason: "provider_key_permission_denied",
			is_byok: false,
		});
		expect(result.reasoning).toContain("Cloudflare account");
		expect(result).not.toHaveProperty("provider_key_state");
	});

	it("skips the run, and turns nothing off, when the daily free allocation is used up", async () => {
		const h = await harness({
			answers: [
				inferenceError(3036, "You have used up your daily free allocation of 10,000 neurons."),
			],
		});
		const result = await judge(onGemma, mockEvent(), h);
		expect(result).toMatchObject({ skipped: true, skip_reason: "quota_error", verdict: false });
		expect(result).not.toHaveProperty("terminal_user_error");
		expect(result).not.toHaveProperty("model");
	});

	it("throws what is the deployment's, not the user's: a refused credential, a rate limit", async () => {
		const refusedCredential = new AuthenticationError("The gateway refused its token.");
		const h = await harness({
			answers: [refusedCredential, inferenceError(3040, "Capacity temporarily exceeded")],
		});
		expect(await rejection(judge(onGemma, mockEvent(), h))).toBe(refusedCredential);
		expect(await rejection(judge(onGemma, mockEvent(), h))).toBeInstanceOf(RetryableRateLimitError);
	});

	it("throws for a deployment with no AI binding, for the queue to try again", async () => {
		const h = await harness();
		const kit: RunnerKit = {
			...h.kit,
			transport: { fetch: (url, init) => h.kit.transport.fetch(url, init) },
		};
		const error = await rejection(executeLlmJudge(onGemma, mockEvent(), h.context, kit));
		expect((error as Error).name).toBe("ProviderConfigurationError");
	});
});

describe("plovent: keys sealed with ENCRYPTION_KEY", () => {
	it("opens the key's config for its provider, and says the key was used", async () => {
		const h = await harness({
			...ACTIVE_KEY,
			replies: [reply({ verdict: true, reasoning: "ok" })],
		});
		const result = await judge(evaluation(), mockEvent(), h);
		expect(h.sent[0]?.headers.authorization).toBe("Bearer sk-test");
		expect(h.used).toEqual(["key-openai"]);
		expect(result).toMatchObject({ is_byok: true, key_id: "key-openai", key_type: "byok" });
		expect(result).not.toHaveProperty("input_cost_usd");
	});

	it("turns the evaluation off where ENCRYPTION_KEY is not set, the key itself left alone", async () => {
		const h = await harness({ ...ACTIVE_KEY, box: "none" });
		const result = await judge(evaluation(), mockEvent(), h);
		expect(h.sent).toHaveLength(0);
		expect(result).toMatchObject({
			terminal_user_error: true,
			skip_reason: "key_invalid",
			status_reason: "provider_key_invalid",
			key_id: "key-openai",
			is_byok: true,
		});
		expect(result.reasoning).toContain("ENCRYPTION_KEY");
		expect(result).not.toHaveProperty("provider_key_state");
		expect(h.used).toEqual([]);
	});

	it("turns the evaluation off for a key sealed under another ENCRYPTION_KEY", async () => {
		const h = await harness({ ...ACTIVE_KEY, box: "other" });
		const result = await judge(evaluation(), mockEvent(), h);
		expect(result).toMatchObject({ terminal_user_error: true, skip_reason: "key_invalid" });
		expect(result.reasoning).toContain("Enter the key again");
	});

	it("throws a key of another provider than the evaluation's, which is never sent to the wrong one", async () => {
		const h = await harness({ keys: [{ id: "key-anthropic", provider: "anthropic" }] });
		const error = await rejection(
			judge(
				evaluation({
					model_configuration: {
						provider: "openai",
						model: "gpt-5-mini",
						provider_key_id: "key-anthropic",
					},
				}),
				mockEvent(),
				h,
			),
		);
		expect(error).toBeInstanceOf(ProviderMismatchError);
		expect(h.sent).toHaveLength(0);
	});
});

describe("plovent: Clef's limits", () => {
	const oneOption = {
		options: [{ key: "resolved", label: "Resolved issue" }],
		selection_mode: "single",
	};

	it("asks nothing of a single selection of one option, and names no model for a call never made", async () => {
		const h = await harness();
		const result = await judge(
			evaluation({
				output_type: "categorical",
				output_config: oneOption,
				model_configuration: clefJudge(),
			}),
			mockEvent(),
			h,
		);
		expect(h.calls).toHaveLength(0);
		expect(result).toEqual({
			result_type: "categorical",
			reasoning: "",
			categories: ["resolved"],
			input_tokens: 0,
			output_tokens: 0,
			total_tokens: 0,
			is_byok: false,
			key_id: null,
			allows_na: false,
			key_type: "workers_ai",
		});
	});

	it.each([
		["applies", 0.8, ["resolved"]],
		["does not apply", 0.3, undefined],
	] as const)(
		"asks only whether the criteria apply of one option where N/A is allowed: %s",
		async (_name, probability, categories) => {
			const h = await harness({
				answers: [
					{ model: "clef-1", answers: { applicable: { type: "noul", noul: probability } } },
				],
			});
			const result = await judge(
				evaluation({
					output_type: "categorical",
					output_config: { ...oneOption, allows_na: true },
					model_configuration: clefJudge(),
				}),
				mockEvent(),
				h,
			);
			const sent = h.calls[0]?.inputs as { questions: Record<string, unknown> };
			expect(Object.keys(sent.questions)).toEqual(["applicable"]);
			expect(result.categories).toEqual(categories);
			expect(result.applicable).toBe(probability >= 0.5);
			expect(result.model).toBe(CLEF);
		},
	);

	it.each([
		["64 categories", 64, false, 1],
		["64 categories and N/A", 64, true, 0],
		["65 categories", 65, false, 0],
	] as const)(
		"takes at most 64 questions a request: %s",
		async (_name, count, allowsNa, expectedCalls) => {
			const h = await harness({ answers: [inferenceError(3040, "Capacity temporarily exceeded")] });
			const outputConfig = {
				options: Array.from({ length: count }, (_, i) => ({
					key: `c${i}`,
					label: `Category ${i}`,
				})),
				selection_mode: "multiple",
				allows_na: allowsNa,
			};
			const run = judge(
				evaluation({
					output_type: "categorical",
					output_config: outputConfig,
					model_configuration: clefJudge(),
				}),
				mockEvent(),
				h,
			);
			if (expectedCalls === 1) await expect(run).rejects.toBeInstanceOf(RetryableRateLimitError);
			else
				expect(await run).toMatchObject({
					skipped: true,
					skip_reason: "request_rejected",
					result_type: "categorical",
				});
			expect(h.calls).toHaveLength(expectedCalls);
		},
	);

	it("skips an output type Clef does not answer", async () => {
		const h = await harness();
		const result = await ask(
			{
				evaluation_config: { prompt: "How does the user feel?" },
				output_type: "sentiment",
				model_configuration: clefJudge(),
			},
			h,
		);
		expect(result).toMatchObject({ skipped: true, skip_reason: "unsupported_output_type" });
		expect(h.calls).toHaveLength(0);
	});

	it("takes criteria that apply with a probability of exactly one half as applying", async () => {
		const h = await harness({
			answers: [
				{
					model: "clef-1",
					answers: {
						verdict: { type: "noul", noul: 0.5 },
						applicable: { type: "noul", noul: 0.5 },
					},
				},
			],
		});
		const result = await judge(
			evaluation({ output_config: { allows_na: true }, model_configuration: clefJudge() }),
			mockEvent(),
			h,
		);
		expect(result).toMatchObject({ applicable: true, verdict: true, probability: 0.5 });
	});

	it("calls a reply missing an answer unreadable, naming the model that ran", async () => {
		const h = await harness({
			answers: [{ model: "clef-1", answers: { verdict: { type: "noul", noul: 0.9 } } }],
		});
		const result = await judge(
			evaluation({ output_config: { allows_na: true }, model_configuration: clefJudge() }),
			mockEvent(),
			h,
		);
		expect(result).toMatchObject({
			skipped: true,
			skip_reason: "unparsable_response",
			model: CLEF,
		});
	});
});

describe("plovent: an oversized prompt", () => {
	it("is numbered line by line before it is sampled, so the gaps show what was left out", async () => {
		const h = await harness({
			...ACTIVE_KEY,
			replies: [reply({ verdict: true, reasoning: "ok" })],
		});
		await judge(
			evaluation(),
			mockEvent({
				$ai_input: Array.from({ length: 3000 }, (_, i) => ({
					role: "user",
					content: `message ${i}: ${"x".repeat(200)}`,
				})),
				$ai_output_choices: [{ role: "assistant", content: "ok" }],
			}),
			h,
		);
		const lines = userPromptOf(h.sent[0]).split("\n");
		expect(lines[0]).toMatch(/^L0001: Input: user: message 0: x+$/);
		expect(lines[2]).toMatch(
			/^\[SAMPLED VIEW: Showing ~\d+% of [\d,]+ lines\. Gaps in line numbers indicate omitted content\.\]$/,
		);
	});
});

describe("plovent: what is not judged", () => {
	it("turns off a judge that names no model: plovent picks none for it", async () => {
		const h = await harness(ACTIVE_KEY);
		const result = await judge(evaluation({ model_configuration: null }), mockEvent(), h);
		expect(result).toMatchObject({
			terminal_user_error: true,
			skip_reason: "no_default_model",
			status_reason: "no_default_model",
		});
		expect(h.sent).toHaveLength(0);
	});

	it.each([
		["a Hog evaluation", { evaluation_type: "hog" }, "Unsupported evaluation type: hog"],
		[
			"a judge with no prompt",
			{ evaluation_config: { prompt: "" } },
			"Missing prompt in evaluation_config",
		],
		[
			"a sentiment output",
			{ output_type: "sentiment" },
			"Unsupported output type: sentiment. Supported types: 'boolean', 'numeric', 'categorical'.",
		],
	] as const)("drops %s, which no retry fixes", async (_name, fields, message) => {
		const h = await harness(ACTIVE_KEY);
		const error = await rejection(judge(evaluation(fields), mockEvent(), h));
		expect(error).toBeInstanceOf(NonRetryableRunError);
		expect((error as Error).message).toBe(message);
		expect(h.sent).toHaveLength(0);
	});
});
