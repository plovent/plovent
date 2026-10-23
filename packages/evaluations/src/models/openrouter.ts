/**
 * OpenRouter, as PostHog's judge calls it
 * (products/ai_observability/backend/llm/providers/openrouter.py at
 * 019dfc5109): OpenAI's client at OpenRouter's API, which serves many
 * providers' models behind one key. A key is checked at `/auth/key`. A
 * model OpenRouter lists as unable to write text, such as a decision model,
 * fails in several shapes (a 400, a 404, a reply that will not parse), so
 * any failure on one is reported as an unsupported model; the catalogue
 * that says which they are is read only when a call has failed, so a call
 * that works costs nothing extra. Keys only: there is no default.
 *
 * PostHog's Django cache of that catalogue is a cache in this isolate here:
 * an hour when read, a minute when OpenRouter could not be reached, so an
 * outage costs the fetch's five seconds at most once a minute.
 */

import { UnsupportedModelError } from "./errors.ts";
import { providerEndpoint } from "./gateway.ts";
import {
	bearer,
	callLimitMs,
	completeWith,
	exchange,
	fetchModels,
	modelEntries,
	newestFirst,
	openAIMappedError,
	type OpenAIClient,
	OPENAI_CONFIG,
	requireKey,
	SDK_MAX_RETRIES,
	TransportFailure,
	withCause,
} from "./openai.ts";
import { isRecord } from "./structured.ts";
import type { KeyCheck, ModelTransport, ProviderAdapter } from "./types.ts";

export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

/**
 * OpenRouter's app attribution. PostHog names itself here; Plovent names
 * itself by title only, as it has no domain of its own yet to send as
 * `HTTP-Referer`.
 */
export const OPENROUTER_HEADERS: Readonly<Record<string, string>> = Object.freeze({
	"X-Title": "plovent",
});

/** The default model list has only text models, so every output modality is asked for. */
const ALL_MODELS_PATH = "/models?output_modalities=all";
const NON_CHAT_MODELS_TTL_MS = 60 * 60 * 1000;
const NON_CHAT_MODELS_FETCH_TIMEOUT = 5;
const NON_CHAT_MODELS_UNAVAILABLE_TTL_MS = 60 * 1000;

/** The catalogue as last read: its non-chat models, or null where it could not be read, and until when. */
let catalogue: { ids: ReadonlySet<string> | null; until: number } | null = null;

/** Forgets the catalogue, so the next failure reads it again. */
export function clearNonChatModelCache(): void {
	catalogue = null;
}

/**
 * The ids of the models OpenRouter lists as unable to write text, or null
 * where the catalogue cannot be read, so callers fail open.
 */
export async function nonChatModelIds(
	transport: ModelTransport,
): Promise<ReadonlySet<string> | null> {
	const now = () => transport.now?.() ?? Date.now();
	if (catalogue && catalogue.until > now()) return catalogue.ids;
	try {
		const endpoint = await providerEndpoint(transport, "openrouter", OPENROUTER_BASE_URL);
		const answer = await exchange(
			transport,
			`${endpoint.base}${ALL_MODELS_PATH}`,
			{ method: "GET", headers: { ...endpoint.headers }, redirect: "manual" },
			callLimitMs(transport, NON_CHAT_MODELS_FETCH_TIMEOUT),
		);
		if (answer.status < 200 || answer.status >= 300)
			throw new Error(`OpenRouter's catalogue answered ${answer.status}`);
		const body: unknown = JSON.parse(answer.text);
		const models = isRecord(body) ? body.data : undefined;
		if (!Array.isArray(models)) throw new TypeError("OpenRouter's catalogue has no data");
		const ids = new Set<string>();
		for (const model of models) {
			if (!isRecord(model) || typeof model.id !== "string")
				throw new TypeError("A model in OpenRouter's catalogue has no id");
			const architecture = isRecord(model.architecture) ? model.architecture : {};
			const modalities =
				"output_modalities" in architecture ? architecture.output_modalities : ["text"];
			if (!Array.isArray(modalities))
				throw new TypeError("A model's output modalities are not a list");
			if (!modalities.includes("text")) ids.add(model.id);
		}
		catalogue = { ids, until: now() + NON_CHAT_MODELS_TTL_MS };
		return ids;
	} catch {
		catalogue = { ids: null, until: now() + NON_CHAT_MODELS_UNAVAILABLE_TTL_MS };
		return null;
	}
}

/** Whether OpenRouter lists the model and says it cannot write text. */
export async function isNonChatModel(model: string, transport: ModelTransport): Promise<boolean> {
	const ids = await nonChatModelIds(transport);
	return ids !== null && ids.has(model);
}

async function openRouterClient(apiKey: string, transport: ModelTransport): Promise<OpenAIClient> {
	const endpoint = await providerEndpoint(transport, "openrouter", OPENROUTER_BASE_URL);
	return {
		url: (path) => `${endpoint.base}${path}`,
		headers: { ...bearer(apiKey), ...OPENROUTER_HEADERS, ...endpoint.headers },
		maxRetries: SDK_MAX_RETRIES,
		limitMs: callLimitMs(transport, OPENAI_CONFIG.TIMEOUT),
		mapError: openAIMappedError,
	};
}

/** OpenRouter, through AI Gateway where the deployment names one: PostHog's `OpenRouterAdapter`. */
export const openrouterAdapter: ProviderAdapter = {
	name: "openrouter",

	async complete(request, credentials, transport) {
		try {
			const apiKey = requireKey(
				credentials,
				"OpenRouter is BYOKEY-only. No default API key is available.",
			);
			return await completeWith(await openRouterClient(apiKey, transport), request, transport);
		} catch (error) {
			if (await isNonChatModel(request.model, transport))
				throw withCause(new UnsupportedModelError(request.model), error);
			throw error;
		}
	},

	/** The key read back by `/auth/key`. */
	async validateKey(apiKey, _extra, transport): Promise<KeyCheck> {
		try {
			const endpoint = await providerEndpoint(transport, "openrouter", OPENROUTER_BASE_URL);
			const answer = await exchange(
				transport,
				`${endpoint.base}/auth/key`,
				{
					method: "GET",
					headers: { Authorization: `Bearer ${apiKey}`, ...endpoint.headers },
					redirect: "manual",
				},
				callLimitMs(transport, OPENAI_CONFIG.TIMEOUT),
			);
			if (answer.status === 200) return ["ok", null];
			if (answer.status === 401) return ["invalid", "Invalid API key"];
			return ["error", `Unexpected response status: ${answer.status}`];
		} catch (error) {
			if (error instanceof TransportFailure && error.kind === "timeout")
				return ["error", "Request timed out, please try again"];
			if (error instanceof TransportFailure && error.kind === "connect")
				return ["error", "Could not connect to OpenRouter"];
			return ["error", "Validation failed, please try again"];
		}
	},

	/** The key's models, newest first; none without a key, or when they cannot be read. */
	async listModels(apiKey, _extra, transport) {
		if (!apiKey) return [];
		try {
			const entries = modelEntries(
				await fetchModels(await openRouterClient(apiKey, transport), transport),
			);
			return entries.sort(newestFirst).map(({ id }) => id);
		} catch {
			return [];
		}
	},

	recommendedModels: () => new Set<string>(),
};
