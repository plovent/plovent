/**
 * The judge's one way to a model, whichever provider serves it: PostHog's
 * unified client (products/ai_observability/backend/llm/client.py and
 * llm/__init__.py at 019dfc5109). A provider's name picks its adapter; a
 * key of one provider never runs a request for another; checking a key,
 * listing its models and the curated models go to the provider's adapter.
 *
 * The adapters keep no state: a key's configuration — its Azure endpoint
 * and API version, its OpenAI-compatible base URL — comes with each call as
 * its credentials, where PostHog builds an adapter from the key's
 * `encrypted_config`. Left out: PostHog's analytics context and the
 * PostHog-funded playground keys (`ProviderConfig`, the playground model
 * lists), streaming, and System One, which Clef stands for here (`clef.ts`).
 */

import type { Provider } from "../types.ts";
import { aiGatewayAdapter } from "./aigateway.ts";
import { ANTHROPIC_CONFIG, anthropicAdapter } from "./anthropic.ts";
import { azureOpenaiAdapter } from "./azure.ts";
import { ProviderMismatchError, UnsupportedProviderError } from "./errors.ts";
import { GEMINI_CONFIG, geminiAdapter } from "./gemini.ts";
import { OPENAI_CONFIG, openaiAdapter } from "./openai.ts";
import { openaiCompatibleAdapter } from "./openai-compatible.ts";
import { openrouterAdapter } from "./openrouter.ts";
import type {
	ChatRequest,
	ChatResponse,
	KeyCheck,
	ModelTransport,
	ProviderAdapter,
	ProviderCredentials,
} from "./types.ts";
import { DEFAULT_WORKERS_AI_MODEL, workersAiAdapter } from "./workers-ai.ts";

const ADAPTERS: ReadonlyMap<string, ProviderAdapter> = new Map<Provider, ProviderAdapter>([
	["openai", openaiAdapter],
	["anthropic", anthropicAdapter],
	["gemini", geminiAdapter],
	["azure_openai", azureOpenaiAdapter],
	["openrouter", openrouterAdapter],
	["openai_compatible", openaiCompatibleAdapter],
	["workers_ai", workersAiAdapter],
	["ai_gateway", aiGatewayAdapter],
]);

/**
 * The model an evaluation runs when it names none and its provider is the
 * project's active key's (an Anthropic key implies an Anthropic model), and
 * Workers AI's, which needs no key.
 */
export const DEFAULT_MODEL_BY_PROVIDER: Readonly<Record<string, string>> = Object.freeze({
	openai: OPENAI_CONFIG.DEFAULT_MODEL,
	anthropic: ANTHROPIC_CONFIG.DEFAULT_MODEL,
	gemini: GEMINI_CONFIG.DEFAULT_MODEL,
	workers_ai: DEFAULT_WORKERS_AI_MODEL,
});

/** A provider's adapter (`_get_provider`); an `UnsupportedProviderError` for a name with none. */
export function adapterOf(provider: string): ProviderAdapter {
	const adapter = ADAPTERS.get(provider);
	if (!adapter) throw new UnsupportedProviderError(provider);
	return adapter;
}

/**
 * Refuses a request for one provider made with another's key
 * (`_validate_provider`): its key would be sent to the wrong provider. No
 * key, no refusal.
 */
export function assertProviderMatch(
	keyProvider: string | null | undefined,
	requestProvider: string,
): void {
	if (keyProvider != null && keyProvider !== requestProvider)
		throw new ProviderMismatchError(keyProvider, requestProvider);
}

/**
 * A completion from the request's provider, with the key's credentials;
 * `keyProvider` is the provider of the key they came from, where they came
 * from one.
 */
export async function complete(
	request: ChatRequest,
	credentials: ProviderCredentials | null,
	transport: ModelTransport,
	keyProvider?: string | null,
): Promise<ChatResponse> {
	assertProviderMatch(keyProvider, request.provider);
	return adapterOf(request.provider).complete(request, credentials, transport);
}

/** Whether a key works for its provider, by a live call: its state and, if it failed, why. */
export async function validateKey(
	provider: string,
	apiKey: string,
	extra: Omit<ProviderCredentials, "api_key">,
	transport: ModelTransport,
): Promise<KeyCheck> {
	return adapterOf(provider).validateKey(apiKey, extra, transport);
}

/** The models a provider's key may use, the curated ones first; the curated ones alone without a key. */
export async function listModels(
	provider: string,
	apiKey: string | null,
	extra: Omit<ProviderCredentials, "api_key">,
	transport: ModelTransport,
): Promise<string[]> {
	return adapterOf(provider).listModels(apiKey, extra, transport);
}

/** A provider's curated models. */
export const recommendedModels = (provider: string): ReadonlySet<string> =>
	adapterOf(provider).recommendedModels();
