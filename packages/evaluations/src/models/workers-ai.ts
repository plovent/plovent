/**
 * Workers AI as a judge: the deployment's own `AI` binding, plovent's
 * provider `workers_ai`, with no key — inference is billed to the customer's
 * Cloudflare account, which PostHog, judging only with provider keys, has no
 * counterpart for. A model is asked in the form it takes (Cloudflare's model
 * pages and JSON Mode docs, read 2026-10-04):
 *
 * - `chat_completions`: OpenAI's chat completion request, `response_format`
 *   OpenAI's `json_schema` (`{name, schema, strict}`), answered in OpenAI's
 *   shape — Gemma 4 and GLM 4.7 Flash.
 * - `json_mode`: Workers AI's older JSON Mode, the schema itself as
 *   `json_schema`, answered `{response, usage}`, `response` the text or the
 *   object already parsed — gpt-oss-120b, Llama 4 Scout, and any model not
 *   curated here. Its `max_tokens` defaults to 256, too few for a reasoning
 *   model to finish thinking and answer, so this form always sends a ceiling
 *   of 2,048 unless the caller asks for another; the other form sends none.
 * - `clef`: Clef's System One request (`clef.ts`); not a chat model.
 *
 * Either answer shape is read whichever form was sent. What is asked is what
 * PostHog's judge asks of OpenAI through `chat.completions.parse` (products/
 * ai_observability/backend/llm/providers/openai.py at 019dfc5109): the
 * system prompt first, the schema made strict as the openai SDK (2.30.0)
 * makes it, no sampling parameter the caller did not set.
 *
 * A failed call is the binding's `InferenceUpstreamError`, whose message
 * workerd writes as `"{internalCode}: {description}"` (its
 * `cloudflare-internal:ai-api` module, `_parseError`); the code is read off
 * the front and mapped by Workers AI's documented error codes. Every call
 * carries the binding's `gateway` option where the deployment names a
 * gateway, logs off.
 */

import { bindingGateway } from "./gateway.ts";
import {
	ContextWindowExceededError,
	isContextWindowErrorMessage,
	LlmError,
	ModelNotFoundError,
	ModelPermissionError,
	OutputTokenLimitError,
	ProviderConfigurationError,
	ProviderConnectionError,
	ProviderHttpError,
	QuotaExceededError,
	RetryableRateLimitError,
	StructuredOutputParseError,
	UnsupportedModelError,
} from "./errors.ts";
import { pythonStr } from "../python.ts";
import {
	errorMessage,
	isRecord,
	parseStructuredOutput,
	readStructuredValue,
} from "./structured.ts";
// The openai SDK's strict schema and PostHog's `_extract_usage`, as the OpenAI adapter has them.
import { toStrictJsonSchema, usageOf } from "./openai.ts";
import type {
	ChatRequest,
	ChatResponse,
	KeyCheck,
	ModelTransport,
	ProviderAdapter,
	ResponseFormat,
	Usage,
} from "./types.ts";

/** The judge a project gets without choosing one. */
export const DEFAULT_WORKERS_AI_MODEL = "@cf/google/gemma-4-26b-a4b-it";

/** How a Workers AI model is asked. */
export type WorkersAiForm = "chat_completions" | "json_mode" | "clef";

/** A curated judge model, from its Cloudflare model page. */
export interface WorkersAiModel {
	model: string;
	form: WorkersAiForm;
	/** Tokens. */
	context_window: number;
	/** USD per million input tokens. */
	input_usd_per_million: number;
	/** USD per million output tokens; null where Cloudflare prices input alone, as for Clef. */
	output_usd_per_million: number | null;
}

/** The curated judges: four chat models and the two Clef decision models. */
export const WORKERS_AI_JUDGE_MODELS: readonly WorkersAiModel[] = [
	{
		model: "@cf/google/gemma-4-26b-a4b-it",
		form: "chat_completions",
		context_window: 256_000,
		input_usd_per_million: 0.1,
		output_usd_per_million: 0.3,
	},
	{
		model: "@cf/zai-org/glm-4.7-flash",
		form: "chat_completions",
		context_window: 131_072,
		input_usd_per_million: 0.0605,
		output_usd_per_million: 0.4,
	},
	{
		model: "@cf/openai/gpt-oss-120b",
		form: "json_mode",
		context_window: 128_000,
		input_usd_per_million: 0.35,
		output_usd_per_million: 0.75,
	},
	{
		model: "@cf/meta/llama-4-scout-17b-16e-instruct",
		form: "json_mode",
		context_window: 131_000,
		input_usd_per_million: 0.27,
		output_usd_per_million: 0.85,
	},
	{
		model: "@cf/cloudflare/clef",
		form: "clef",
		context_window: 65_536,
		input_usd_per_million: 0.24,
		output_usd_per_million: null,
	},
	{
		model: "@cf/cloudflare/clef-flash",
		form: "clef",
		context_window: 65_536,
		input_usd_per_million: 0.09,
		output_usd_per_million: null,
	},
];

/** The older form's output ceiling, where the caller asks for none. */
export const JSON_MODE_MAX_TOKENS = 2048;

/** A curated model's entry; undefined for any other. */
export const workersAiModel = (model: string): WorkersAiModel | undefined =>
	WORKERS_AI_JUDGE_MODELS.find((entry) => entry.model === model);

/** How a model is asked: as curated, else in the older JSON Mode form. */
export const workersAiForm = (model: string): WorkersAiForm =>
	workersAiModel(model)?.form ?? "json_mode";

const isCount = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;

/** Tokens at a price per million, exactly: the price in millionths of a dollar, the product written back as decimal text. */
const perMillion = (tokens: number, usdPerMillion: number): number =>
	Number(`${BigInt(tokens) * BigInt(Math.round(usdPerMillion * 1_000_000))}e-12`);

/**
 * What a call cost at the model's list price, to be sent on the run's event
 * as `$ai_input_cost_usd` and `$ai_output_cost_usd`: null for a model not
 * priced here, or a call whose usage is unknown (unknown is not zero). Clef
 * has no output price, so its output costs nothing.
 */
export function workersAiCost(
	model: string,
	usage: Pick<Usage, "input_tokens" | "output_tokens"> | null,
): { input_cost_usd: number; output_cost_usd: number } | null {
	const entry = workersAiModel(model);
	if (!entry || !usage || !isCount(usage.input_tokens) || !isCount(usage.output_tokens))
		return null;
	return {
		input_cost_usd: perMillion(usage.input_tokens, entry.input_usd_per_million),
		output_cost_usd: perMillion(usage.output_tokens, entry.output_usd_per_million ?? 0),
	};
}

/** OpenAI's `response_format` as `chat.completions.parse` writes it for a pydantic model. */
export const chatCompletionsResponseFormat = (format: ResponseFormat): Record<string, unknown> => ({
	type: "json_schema",
	json_schema: { schema: toStrictJsonSchema(format.schema), name: format.name, strict: true },
});

/** PostHog's `_build_messages`: the system prompt first, where there is one. */
const chatMessages = (request: ChatRequest): { role: string; content: string }[] => [
	...(request.system ? [{ role: "system", content: request.system }] : []),
	...request.messages.map(({ role, content }) => ({ role, content })),
];

/** OpenAI's chat completion request, the model left to the binding's first argument. */
export function chatCompletionsInputs(request: ChatRequest): Record<string, unknown> {
	const inputs: Record<string, unknown> = { messages: chatMessages(request) };
	if (request.responseFormat)
		inputs.response_format = chatCompletionsResponseFormat(request.responseFormat);
	if (request.temperature !== undefined) inputs.temperature = request.temperature;
	if (request.maxTokens !== undefined) inputs.max_completion_tokens = request.maxTokens;
	return inputs;
}

/** Workers AI's older JSON Mode request: the schema itself, and always an output ceiling. */
export function jsonModeInputs(request: ChatRequest): Record<string, unknown> {
	const inputs: Record<string, unknown> = { messages: chatMessages(request) };
	if (request.responseFormat)
		inputs.response_format = {
			type: "json_schema",
			json_schema: toStrictJsonSchema(request.responseFormat.schema),
		};
	inputs.max_tokens = request.maxTokens ?? JSON_MODE_MAX_TOKENS;
	if (request.temperature !== undefined) inputs.temperature = request.temperature;
	return inputs;
}

/**
 * An answer in OpenAI's chat completion shape, read as `chat.completions.
 * parse` reads one: cut off at the output limit is an `OutputTokenLimitError`;
 * a refusal or no content parses to nothing, which the judge skips as
 * unreadable; else the content is parsed.
 */
export function readChatCompletion(
	answer: Record<string, unknown>,
	request: ChatRequest,
): ChatResponse {
	const usage = usageOf(answer.usage);
	const [choice] = Array.isArray(answer.choices) ? answer.choices : [];
	const message = isRecord(choice) && isRecord(choice.message) ? choice.message : {};
	const content = typeof message.content === "string" ? message.content : "";
	const format = request.responseFormat;
	if (!format) return { content, model: request.model, usage, parsed: null };

	const finish = isRecord(choice) ? choice.finish_reason : undefined;
	if (finish === "length")
		throw new OutputTokenLimitError(
			`Could not parse response content as the length limit was reached - ${pythonStr(answer.usage ?? null)}`,
		);
	if (finish === "content_filter")
		throw new LlmError(
			"Could not parse response content as the request was rejected by the content filter",
		);
	if (!content || (typeof message.refusal === "string" && message.refusal))
		return { content: "", model: request.model, usage, parsed: null };
	return { content, model: request.model, usage, parsed: parseStructuredOutput(format, content) };
}

/** An answer in Workers AI's older shape, `{response, usage}`: `response` the text, or the object already parsed. */
function readJsonModeAnswer(answer: Record<string, unknown>, request: ChatRequest): ChatResponse {
	const usage = usageOf(answer.usage);
	const response = answer.response;
	const text =
		typeof response === "string"
			? response
			: response === null || response === undefined
				? ""
				: JSON.stringify(response);
	const format = request.responseFormat;
	if (!format) return { content: text, model: request.model, usage, parsed: null };
	if (response === null || response === undefined)
		throw new StructuredOutputParseError(
			"Failed to parse structured output: the answer carries no response",
		);
	const parsed =
		typeof response === "string"
			? parseStructuredOutput(format, response)
			: readStructuredValue(format, response);
	return { content: text, model: request.model, usage, parsed };
}

/** A Workers AI chat answer, in whichever of its two shapes it came. */
export function readWorkersAiAnswer(answer: unknown, request: ChatRequest): ChatResponse {
	if (isRecord(answer) && Array.isArray(answer.choices)) return readChatCompletion(answer, request);
	if (isRecord(answer) && Object.hasOwn(answer, "response"))
		return readJsonModeAnswer(answer, request);
	if (request.responseFormat)
		throw new StructuredOutputParseError(
			"Failed to parse structured output: the answer carries neither choices nor a response",
		);
	return {
		content: typeof answer === "string" ? answer : "",
		model: request.model,
		usage: null,
		parsed: null,
	};
}

/** The code at the front of an `InferenceUpstreamError`'s message, `"3040: Capacity temporarily exceeded…"`. */
export function workersAiErrorCode(message: string): number | null {
	const match = /^\s*(\d{4})\s*:/.exec(message);
	return match ? Number(match[1]) : null;
}

const JSON_MODE_UNMET = /json mode couldn't be met/i;

/**
 * A binding failure as the taxonomy names it, by Workers AI's documented
 * codes (`/workers-ai/platform/errors/`, updated 2026-09-17):
 *
 * - 3040, out of capacity (429): a rate limit to retry.
 * - 3036, the daily free allocation used (429): the account's quota.
 * - 5007 and 3042, no such model: the model is not found.
 * - 5018, 3041, 5016, 5035, 3023 (403s): the account may not use the model.
 * - 3006, request too large (413): the prompt does not fit.
 * - 3007 and 3008, timed out or aborted (408): a connection to retry.
 * - 5004, 3039, 3003 (400) and 5019, 5005 (405): a request no retry fixes,
 *   kept as an HTTP error with that status, as an SDK keeps an unmapped one.
 *
 * "JSON Mode couldn't be met" is an unreadable reply; a message about the
 * context window is that, whatever its code; anything else is left as the
 * binding threw it.
 */
export function workersAiError(error: unknown, model: string): unknown {
	if (error instanceof LlmError) return error;
	const message = errorMessage(error);
	const mapped = ((): LlmError | null => {
		if (JSON_MODE_UNMET.test(message))
			return new StructuredOutputParseError(`Failed to parse structured output: ${message}`);
		switch (workersAiErrorCode(message)) {
			case 3040:
				return new RetryableRateLimitError(message);
			case 3036:
				return new QuotaExceededError(message);
			case 5007:
			case 3042:
				return new ModelNotFoundError(model);
			case 5018:
			case 3041:
			case 5016:
			case 5035:
			case 3023:
				return new ModelPermissionError(model);
			case 3006:
				return new ContextWindowExceededError(message);
			case 3007:
			case 3008:
				return new ProviderConnectionError(message);
			case 5004:
			case 3039:
			case 3003:
				return new ProviderHttpError(400, null, message);
			case 5019:
			case 5005:
				return new ProviderHttpError(405, null, message);
			default:
				return isContextWindowErrorMessage(message)
					? new ContextWindowExceededError(message)
					: null;
		}
	})();
	if (!mapped) return error;
	mapped.cause = error;
	return mapped;
}

/** PostHog's SDK clients wait 300 s; a binding call waits as long. */
const DEFAULT_TIMEOUT_MS = 300_000;

/**
 * One call through the `AI` binding — a Workers AI model, or through a
 * gateway AI Gateway's catalogue — with the gateway option where the
 * deployment names a gateway, bounded by the transport's timeout, its
 * failure mapped.
 */
export async function runWorkersAi(
	transport: ModelTransport,
	model: string,
	inputs: Record<string, unknown>,
): Promise<unknown> {
	const ai = transport.ai;
	if (!ai)
		throw new ProviderConfigurationError(
			"The deployment has no AI binding, which Workers AI and AI Gateway's catalogue run through.",
		);
	const timeoutMs = transport.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(
			() =>
				reject(
					new ProviderConnectionError(
						`The model did not answer within ${timeoutMs / 1000} seconds.`,
					),
				),
			timeoutMs,
		);
	});
	try {
		return await Promise.race([ai.run(model, inputs, bindingGateway(transport)), timeout]);
	} catch (error) {
		throw workersAiError(error, model);
	} finally {
		clearTimeout(timer);
	}
}

export const workersAiAdapter: ProviderAdapter = {
	name: "workers_ai",

	async complete(request, _credentials, transport) {
		const form = workersAiForm(request.model);
		// Clef answers typed questions, not a conversation: the judge asks it through `evaluateClef`.
		if (form === "clef") throw new UnsupportedModelError(request.model);
		const inputs =
			form === "chat_completions" ? chatCompletionsInputs(request) : jsonModeInputs(request);
		return readWorkersAiAnswer(await runWorkersAi(transport, request.model, inputs), request);
	},

	/** There is no key: the binding is the deployment's own. */
	validateKey: (): Promise<KeyCheck> => Promise.resolve(["ok", null]),

	listModels: () => Promise.resolve(WORKERS_AI_JUDGE_MODELS.map((entry) => entry.model)),

	recommendedModels() {
		return new Set(WORKERS_AI_JUDGE_MODELS.map((entry) => entry.model));
	},
};
