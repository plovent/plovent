/**
 * Any OpenAI-compatible API at a base URL the key names, as PostHog's judge
 * calls one (products/ai_observability/backend/llm/providers/
 * openai_compatible.py at 019dfc5109). PostHog's Fireworks, Together AI,
 * MiniMax and Zeabur AI Hub providers (`fireworks.py`, `together.py`,
 * `minimax.py`, `zeabur.py`, the first, third and last on
 * `openai_compatible_byok.py`) are this provider here, with their base URLs
 * (`KNOWN_COMPATIBLE_BASE_URLS`): one adapter with one set of checks and
 * messages, where PostHog has five.
 *
 * The base URL is the user's, and the key travels to it, so it must be
 * public HTTPS, and every answer is bounded as PostHog's pinned client
 * bounds it: identity encoding asked for and a compressed answer refused,
 * at most 1 MiB read, no redirect followed, and a deadline over the whole
 * exchange — a minute for a completion, ten seconds to check a key or list
 * models. No retries: the queue owns them, and a rate limit says when to ask
 * again (`RetryableRateLimitError`). A Worker resolves names itself, so
 * PostHog's checks after DNS — the resolved address public, the connection
 * pinned to it — apply here only to addresses written into the URL
 * (`@plovent/destinations`' `checkUrl`), with PostHog's checks on the name.
 */

import { checkUrl } from "@plovent/destinations";
import { type ErrorFieldTable, errorFieldForMessage } from "./errorcopy.ts";
import {
	type LlmError,
	ProviderConfigurationError,
	ProviderRequestRejectedError,
	ProviderTimeoutError,
	RateLimitError,
	RESPONSE_LIMIT_MESSAGE,
	RetryableRateLimitError,
} from "./errors.ts";
import { providerEndpoint } from "./gateway.ts";
import {
	bearer,
	callLimitMs,
	completeWith,
	fetchModels,
	modelEntries,
	newestFirst,
	openAIMappedError,
	type OpenAIClient,
	requireKey,
	StatusFailure,
	TransportFailure,
} from "./openai.ts";
import type { KeyCheck, ModelTransport, ProviderAdapter } from "./types.ts";

export const PROVIDER_DISPLAY_NAME = "OpenAI-compatible";

/** The API refuses a bad base URL with this too, on the base URL's field: one message for both. */
export const DISALLOWED_BASE_URL_MESSAGE =
	"Base URL must be a public https:// URL (e.g. https://api.example.com/v1)";

export const REDIRECT_MESSAGE =
	"The endpoint redirected to a different address, use that address as the base URL";

/** How long a completion may take, in seconds. */
export const REQUEST_TIMEOUT = 60;

/**
 * How long checking a key or listing models may take, in seconds: cheap
 * calls, to an endpoint that might accept a connection and then stall.
 */
export const VALIDATION_TIMEOUT = 10;

/** The most of an answer read, in bytes. */
export const MAX_RESPONSE_BYTES = 1_048_576;

/**
 * PostHog's OpenAI-compatible providers, by PostHog's provider name: here,
 * an `openai_compatible` key with this base URL. Zeabur AI Hub is served
 * from regional endpoints; PostHog's uses the US one.
 */
export const KNOWN_COMPATIBLE_BASE_URLS: Readonly<Record<string, string>> = Object.freeze({
	fireworks: "https://api.fireworks.ai/inference/v1",
	together_ai: "https://api.together.xyz/v1",
	minimax: "https://api.minimax.io/v1",
	zeabur: "https://sfo1.aihub.zeabur.ai/v1",
});

/** The form field each of `validateKey`'s messages belongs to; rate limits and other failures name none. */
const ERROR_FIELD_BY_PREFIX: ErrorFieldTable = [
	["Base URL is required", "base_url"],
	["Base URL must be", "base_url"],
	["The endpoint did not return a model list", "base_url"],
	["The endpoint redirected", "base_url"],
	["The endpoint returned a compressed or oversized response", "base_url"],
	["The endpoint did not finish", "base_url"],
	["Could not connect to the endpoint", "base_url"],
	["Invalid API key", "api_key"],
];

/** The form field an OpenAI-compatible key check's message belongs to, or null. */
export const errorFieldForValidationMessage = (
	errorMessage: string | null | undefined,
): string | null => errorFieldForMessage(ERROR_FIELD_BY_PREFIX, errorMessage);

/** Cloud metadata services, by name and address. */
const METADATA_HOSTS = new Set(["169.254.169.254", "metadata.google.internal"]);

/** Names private networks use, which no public endpoint has. */
const INTERNAL_DOMAIN_PATTERNS = [
	".local",
	".internal",
	".svc.cluster.local",
	".cluster.local",
	".consul",
	".lan",
	".home",
	".corp",
	".localdomain",
	".home.arpa",
	".intranet",
	".priv",
];

/**
 * Whether a host is refused by its name alone (`_blocked_host_name`):
 * metadata services, loopback, and internal domains, which a name on public
 * DNS could still be shaped like.
 */
function isBlockedHostName(hostname: string): boolean {
	const bare =
		hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
	const host = bare.toLowerCase().replace(/\.+$/, "");
	if (METADATA_HOSTS.has(host)) return true;
	if (host === "localhost" || host === "127.0.0.1" || host === "::1") return true;
	return INTERNAL_DOMAIN_PATTERNS.some((pattern) => host.endsWith(pattern));
}

/**
 * Whether a base URL may be called (`is_allowed_custom_base_url`): HTTPS, a
 * host, nothing a parser could read two ways (a backslash, `%5c`), a name
 * that is not internal, and no private address written in.
 */
export function isAllowedCustomBaseUrl(baseUrl: string | null | undefined): boolean {
	if (!baseUrl) return false;
	if (baseUrl.includes("\\") || baseUrl.toLowerCase().includes("%5c")) return false;
	let parsed: URL;
	try {
		parsed = new URL(baseUrl);
	} catch {
		return false;
	}
	if (parsed.protocol !== "https:" || !parsed.hostname) return false;
	try {
		checkUrl(baseUrl);
	} catch {
		return false;
	}
	return !isBlockedHostName(parsed.hostname);
}

/**
 * openai_compatible's `_mapped_error`: an answer past the bounds is refused
 * with a message saying how to fix the endpoint, the deadline is the
 * endpoint's timeout, and a rate limit carries its `Retry-After`, so the
 * queue asks again then rather than the SDK, which here never retries.
 */
function compatibleMappedError(limitMs: number, now: () => number) {
	return (error: unknown, model: string): LlmError | null => {
		if (error instanceof TransportFailure && error.kind === "response_limit")
			return new ProviderRequestRejectedError(RESPONSE_LIMIT_MESSAGE);
		if (error instanceof TransportFailure && error.kind === "timeout")
			return new ProviderTimeoutError(limitMs / 1000);
		const mapped = openAIMappedError(error, model);
		if (error instanceof StatusFailure && error.status === 429 && mapped instanceof RateLimitError)
			return new RetryableRateLimitError(error.message, error.headers.get("Retry-After"), now());
		return mapped;
	};
}

async function compatibleClient(
	apiKey: string,
	baseUrl: string,
	transport: ModelTransport,
	timeoutSeconds: number,
): Promise<OpenAIClient> {
	// Never through AI Gateway, which has no route to an arbitrary endpoint: the base URL as it is.
	const endpoint = await providerEndpoint(transport, "openai_compatible", baseUrl);
	const limitMs = callLimitMs(transport, timeoutSeconds);
	return {
		url: (path) => `${endpoint.base}${path}`,
		headers: { ...bearer(apiKey), ...endpoint.headers },
		maxRetries: 0,
		limitMs,
		maxBytes: MAX_RESPONSE_BYTES,
		mapError: compatibleMappedError(limitMs, () => transport.now?.() ?? Date.now()),
	};
}

/** An OpenAI-compatible endpoint: PostHog's `OpenAICompatibleAdapter`. */
export const openaiCompatibleAdapter: ProviderAdapter = {
	name: "openai_compatible",

	/**
	 * A completion at the key's base URL. A base URL never set, or no longer
	 * allowed, is refused before anything is sent: an empty one must not fall
	 * through to some default host with the user's key.
	 */
	async complete(request, credentials, transport) {
		const baseUrl = credentials?.base_url ?? "";
		if (!isAllowedCustomBaseUrl(baseUrl))
			throw new ProviderConfigurationError(DISALLOWED_BASE_URL_MESSAGE);
		const apiKey = requireKey(
			credentials,
			`${PROVIDER_DISPLAY_NAME} is BYOK-only. No default API key is available.`,
		);
		return completeWith(
			await compatibleClient(apiKey, baseUrl, transport, REQUEST_TIMEOUT),
			request,
			transport,
		);
	},

	/** The endpoint's model list, read with the key. */
	async validateKey(apiKey, extra, transport): Promise<KeyCheck> {
		const baseUrl = extra.base_url ?? "";
		if (!baseUrl) return ["invalid", "Base URL is required"];
		if (!isAllowedCustomBaseUrl(baseUrl)) return ["invalid", DISALLOWED_BASE_URL_MESSAGE];
		const client = await compatibleClient(apiKey, baseUrl, transport, VALIDATION_TIMEOUT);
		try {
			await fetchModels(client, transport);
			return ["ok", null];
		} catch (error) {
			if (error instanceof StatusFailure) {
				if (error.status === 401) return ["invalid", "Invalid API key"];
				if (error.status === 429) return ["error", "Rate limited, please try again later"];
				if (error.status === 404)
					return ["invalid", "The endpoint did not return a model list, check the base URL"];
				// The redirect is answered as it came, as none is followed: say so, rather than fail vaguely.
				if (error.status >= 300 && error.status < 400) return ["invalid", REDIRECT_MESSAGE];
				return ["error", "Validation failed, please try again"];
			}
			if (error instanceof TransportFailure) {
				if (error.kind === "response_limit") return ["invalid", RESPONSE_LIMIT_MESSAGE];
				if (error.kind === "timeout")
					return ["error", new ProviderTimeoutError(client.limitMs / 1000).message];
				return ["error", "Could not connect to the endpoint"];
			}
			return ["error", "Validation failed, please try again"];
		}
	},

	/** The endpoint's models, newest first; none without a key or an allowed base URL, or when they cannot be read. */
	async listModels(apiKey, extra, transport) {
		if (!apiKey) return [];
		const baseUrl = extra.base_url ?? "";
		if (!isAllowedCustomBaseUrl(baseUrl)) return [];
		try {
			const client = await compatibleClient(apiKey, baseUrl, transport, VALIDATION_TIMEOUT);
			return modelEntries(await fetchModels(client, transport))
				.sort(newestFirst)
				.map(({ id }) => id);
		} catch {
			return [];
		}
	},

	recommendedModels: () => new Set<string>(),
};
