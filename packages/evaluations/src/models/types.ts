/**
 * How the judge reaches a model, whichever provider serves it: PostHog's
 * unified client (products/ai_observability/backend/llm/ at 019dfc5109,
 * `types.py`, `providers/base.py`), its SDK calls made here as the HTTP
 * requests they send, through `fetch`, the deployment's `AI` binding, or
 * Cloudflare AI Gateway in front of either.
 */

import type { KeyState, Provider } from "../types.ts";

/**
 * The shape a reply must take: PostHog's pydantic `response_format` model.
 * `schema` is the JSON Schema `model_json_schema()` writes for it, `name`
 * its class name; `parse` reads a reply's JSON into the result, throwing a
 * `StructuredOutputParseError` where it does not validate, as pydantic's
 * `model_validate` would.
 */
export interface ResponseFormat<T = unknown> {
	name: string;
	schema: Record<string, unknown>;
	parse(value: unknown): T;
}

/** A chat completion asked of a model: PostHog's `CompletionRequest`, what the judge uses of it. */
export interface ChatRequest {
	provider: Provider;
	model: string;
	system: string | null;
	messages: { role: "user" | "assistant"; content: string }[];
	responseFormat?: ResponseFormat;
	/** Unset unless a caller asks: PostHog's judge sends none. */
	temperature?: number;
	maxTokens?: number;
}

/** Tokens a call used: PostHog's `Usage`. */
export interface Usage {
	input_tokens: number;
	output_tokens: number;
	total_tokens: number;
	cache_read_tokens?: number;
	cache_write_tokens?: number;
}

/** A completion: PostHog's `CompletionResponse`, the reply parsed where a format was asked. */
export interface ChatResponse<T = unknown> {
	content: string;
	model: string;
	usage: Usage | null;
	parsed: T | null;
}

/** What a provider key opens to: PostHog's `encrypted_config`. */
export interface ProviderCredentials {
	api_key: string;
	azure_endpoint?: string;
	api_version?: string;
	base_url?: string;
}

/**
 * The deployment's `AI` binding, what the judge uses of it: `run` for
 * Workers AI's models (`@cf/…`) and, through a gateway, AI Gateway's
 * catalogue (`{author}/{model}`); `gateway(id).getUrl(provider)` for a
 * provider's endpoint behind the gateway.
 */
export interface AiBinding {
	run(
		model: string,
		inputs: Record<string, unknown>,
		options?: { gateway?: { id: string; collectLog?: boolean; skipCache?: boolean } },
	): Promise<unknown>;
	gateway?(id: string): { getUrl(provider?: string): Promise<string> };
}

/** Where calls go: the network, the `AI` binding, and AI Gateway when the deployment names one. */
export interface ModelTransport {
	fetch(url: string, init: RequestInit): Promise<Response>;
	/** The deployment's `AI` binding; without it, `workers_ai` and `ai_gateway` cannot run. */
	ai?: AiBinding;
	/**
	 * `AI_GATEWAY`, and `AI_GATEWAY_TOKEN` for an authenticated gateway: every
	 * call goes through it, Workers AI's by the binding's `gateway` option,
	 * providers' at the gateway's endpoint for them, payloads not logged.
	 */
	gateway?: { id: string; token?: string };
	/** How long a call may take, in ms; PostHog's SDK clients wait 300 s. */
	timeoutMs?: number;
	now?: () => number;
}

/** A key checked against its provider: PostHog's `validate_key` answer. */
export type KeyCheck = [state: KeyState, error: string | null];

/** One provider, as the client calls it: PostHog's `Provider` protocol, without streaming. */
export interface ProviderAdapter {
	readonly name: Provider;
	complete(
		request: ChatRequest,
		credentials: ProviderCredentials | null,
		transport: ModelTransport,
	): Promise<ChatResponse>;
	/** Whether the key works, by a live call; the form field a failure belongs to, where it names one. */
	validateKey(
		apiKey: string,
		extra: Omit<ProviderCredentials, "api_key">,
		transport: ModelTransport,
	): Promise<KeyCheck>;
	/** The models a key may use, the curated ones first; the curated ones alone without a key. */
	listModels(
		apiKey: string | null,
		extra: Omit<ProviderCredentials, "api_key">,
		transport: ModelTransport,
	): Promise<string[]>;
	recommendedModels(): ReadonlySet<string>;
}
