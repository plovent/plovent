/**
 * AI Gateway's model catalogue as a judge: Plovent's provider `ai_gateway`,
 * with no key. Through the deployment's `AI` binding and a gateway —
 * `ai.run("openai/gpt-4.1-mini", inputs, {gateway: {id}})` — the gateway
 * calls the model's provider with Cloudflare's credentials and charges the
 * account's Unified Billing credits (AI Gateway's binding and Unified
 * Billing docs, read 2026-10-04). Without a gateway there is no catalogue:
 * a `ProviderConfigurationError` says `AI_GATEWAY` must be set.
 *
 * Each catalogue model takes the request format its page lists (the model
 * pages and their raw input schemas, read 2026-10-07): an `anthropic/…`
 * model only Anthropic's Messages API, so it is asked as PostHog's Anthropic
 * adapter asks Claude (`anthropic.ts`, `output_config` and all) and its
 * answer read as that adapter reads one; every other model OpenAI's chat
 * completions, asked as PostHog's judge asks OpenAI through
 * `chat.completions.parse` (`workers-ai.ts`). An answer is read by its
 * shape, whichever was asked. A failure is the binding's, mapped as a
 * Workers AI call's is.
 *
 * PostHog has no counterpart: it judges only with the customer's own
 * provider keys.
 */

import { anthropicMessagesBody, readAnthropicMessage } from "./anthropic.ts";
import { ProviderConfigurationError, StructuredOutputParseError } from "./errors.ts";
import { isRecord } from "./structured.ts";
import type { ChatRequest, ChatResponse, KeyCheck, ProviderAdapter } from "./types.ts";
import { chatCompletionsInputs, readChatCompletion, runWorkersAi } from "./workers-ai.ts";

/**
 * The curated judges: the models PostHog curates for OpenAI, Anthropic and
 * Gemini (`SUPPORTED_MODELS`), as the catalogue names them, where it has
 * them (the catalogue, read 2026-10-07: it has no `gpt-5.2`, no Claude 4.1
 * or 4.0, and no Gemini before 2.5). The catalogue's other models are run
 * as asked.
 */
export const AI_GATEWAY_JUDGE_MODELS: readonly string[] = [
	"openai/gpt-5.4",
	"openai/gpt-5.1",
	"openai/gpt-5-nano",
	"openai/gpt-5-mini",
	"openai/gpt-5",
	"openai/gpt-4.1-nano",
	"openai/gpt-4.1-mini",
	"openai/gpt-4.1",
	"openai/o4-mini",
	"openai/o3",
	"openai/o3-mini",
	"anthropic/claude-opus-4.8",
	"anthropic/claude-opus-4.7",
	"anthropic/claude-sonnet-4.6",
	"anthropic/claude-opus-4.6",
	"anthropic/claude-opus-4.5",
	"anthropic/claude-haiku-4.5",
	"anthropic/claude-sonnet-4.5",
	"google/gemini-3.1-pro",
	"google/gemini-3-flash",
	"google/gemini-2.5-flash",
	"google/gemini-2.5-flash-lite",
	"google/gemini-2.5-pro",
];

/** How a catalogue model takes its request: Anthropic's models only in Messages, the rest in chat completions. */
export type CatalogueFormat = "anthropic_messages" | "chat_completions";

export const catalogueFormat = (model: string): CatalogueFormat =>
	model.startsWith("anthropic/") ? "anthropic_messages" : "chat_completions";

/** A catalogue answer, read by its shape: OpenAI's `choices`, or an Anthropic message. */
export function readCatalogueAnswer(answer: unknown, request: ChatRequest): ChatResponse {
	if (isRecord(answer) && Array.isArray(answer.choices)) return readChatCompletion(answer, request);
	if (isRecord(answer) && answer.type === "message" && Array.isArray(answer.content))
		return readAnthropicMessage(answer, request);
	if (request.responseFormat)
		throw new StructuredOutputParseError(
			"Failed to parse structured output: the answer is in neither OpenAI's nor Anthropic's shape",
		);
	return { content: "", model: request.model, usage: null, parsed: null };
}

export const aiGatewayAdapter: ProviderAdapter = {
	name: "ai_gateway",

	async complete(request, _credentials, transport) {
		if (!transport.gateway)
			throw new ProviderConfigurationError(
				"AI_GATEWAY must be set to judge with AI Gateway's catalogue: its models run only through a gateway, paid with Unified Billing credits.",
			);
		const inputs =
			catalogueFormat(request.model) === "anthropic_messages"
				? anthropicMessagesBody(request)
				: chatCompletionsInputs(request);
		return readCatalogueAnswer(await runWorkersAi(transport, request.model, inputs), request);
	},

	/** There is no key: the gateway's Unified Billing pays. */
	validateKey: (): Promise<KeyCheck> => Promise.resolve(["ok", null]),

	listModels: () => Promise.resolve([...AI_GATEWAY_JUDGE_MODELS]),

	recommendedModels() {
		return new Set(AI_GATEWAY_JUDGE_MODELS);
	},
};
