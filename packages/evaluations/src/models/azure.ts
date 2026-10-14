/**
 * Azure OpenAI, as PostHog's judge calls it
 * (products/ai_observability/backend/llm/providers/azure_openai.py at
 * 019dfc5109): OpenAI's client pointed at a resource's deployment, as the
 * SDK's `AzureOpenAI` builds the URL (`{endpoint}/openai/deployments/
 * {deployment}/chat/completions?api-version=…`, the request's model naming
 * the deployment) and authenticates (`api-key`, and the bearer header its
 * OpenAI base adds too). A key is checked by listing the resource's
 * deployments, which is also its model list. Keys only: there is no default.
 *
 * The endpoint is the user's, and the key travels to it, so only HTTPS hosts
 * under Azure's own domains are reached. Through AI Gateway a completion
 * goes to `{gateway}/azure-openai/{resource}/{deployment}/chat/completions`,
 * the resource being the endpoint's first label. The deployment list cannot
 * go that way, as the gateway's Azure route always names one deployment, so
 * it goes to the resource itself, without the gateway's headers.
 */

import { type ErrorFieldTable, errorFieldForMessage } from "./errorcopy.ts";
import { ProviderConfigurationError } from "./errors.ts";
import { providerEndpoint } from "./gateway.ts";
import {
	bearer,
	callLimitMs,
	completeWith,
	exchange,
	openAIMappedError,
	type OpenAIClient,
	OPENAI_CONFIG,
	requireKey,
	SDK_MAX_RETRIES,
	TransportFailure,
} from "./openai.ts";
import { isRecord } from "./structured.ts";
import type { KeyCheck, ModelTransport, ProviderAdapter } from "./types.ts";

/** The API version completions use when a key names none; the frontend's default too. */
export const DEFAULT_API_VERSION = "2024-10-21";

/**
 * The version the deployment list is asked with: GA versions serve
 * inference only and answer `/openai/deployments` 404, so the list needs an
 * authoring version, pinned apart from a key's own.
 */
export const DEPLOYMENTS_LIST_API_VERSION = "2023-03-15-preview";

/** Listing is a cheap call, in seconds: it does not wait as long as a completion. */
export const AZURE_LIST_TIMEOUT = 10;

/**
 * The DNS suffixes an endpoint may have: Azure's own hosts, so a key is
 * never sent to a metadata service, a company's internal host or a typo.
 */
const ALLOWED_ENDPOINT_SUFFIXES = [
	".openai.azure.com",
	".cognitiveservices.azure.com",
	".services.ai.azure.com",
];

/** The API refuses a bad endpoint with this too, on the endpoint's field: one message for both. */
export const DISALLOWED_ENDPOINT_MESSAGE =
	"Azure endpoint must be an https:// URL on an Azure domain (e.g. *.openai.azure.com)";

/** The form field each of `validateKey`'s messages belongs to; rate limits and other failures name none. */
const ERROR_FIELD_BY_PREFIX: ErrorFieldTable = [
	["Azure endpoint is required", "azure_endpoint"],
	["Azure endpoint must be", "azure_endpoint"],
	["Azure endpoint not found", "azure_endpoint"],
	["Could not connect to Azure", "azure_endpoint"],
	["Invalid API key", "api_key"],
];

/** The form field an Azure key check's message belongs to, or null. */
export const errorFieldForValidationMessage = (
	errorMessage: string | null | undefined,
): string | null => errorFieldForMessage(ERROR_FIELD_BY_PREFIX, errorMessage);

/** Whether an endpoint is HTTPS on an Azure host. */
export function isAllowedAzureEndpoint(azureEndpoint: string | null | undefined): boolean {
	if (!azureEndpoint) return false;
	let parsed: URL;
	try {
		parsed = new URL(azureEndpoint);
	} catch {
		return false;
	}
	if (parsed.protocol !== "https:" || !parsed.hostname) return false;
	const host = parsed.hostname.toLowerCase();
	return ALLOWED_ENDPOINT_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

/** A deployment list answered with a status other than 2xx: httpx's `HTTPStatusError`. */
class DeploymentsStatusError extends Error {
	override name = "DeploymentsStatusError";
	readonly status: number;
	constructor(status: number) {
		super(`Azure OpenAI returned ${status}`);
		this.status = status;
	}
}

/**
 * The resource's deployments, newest first (`_list_azure_deployments`): the
 * SDK's `models.list()` answers Azure's model catalogue instead, and a
 * completion needs a deployment's name. No redirect is followed, so the key
 * is never sent on to wherever one points.
 */
async function listAzureDeployments(
	apiKey: string,
	azureEndpoint: string,
	transport: ModelTransport,
): Promise<string[]> {
	// Callers check the endpoint first; checked again so no caller can send the key elsewhere.
	if (!isAllowedAzureEndpoint(azureEndpoint))
		throw new Error("azure_endpoint failed allowlist check");
	const url = new URL(`${azureEndpoint.replace(/\/+$/, "")}/openai/deployments`);
	url.searchParams.set("api-version", DEPLOYMENTS_LIST_API_VERSION);
	const answer = await exchange(
		transport,
		url.toString(),
		{ method: "GET", headers: { "api-key": apiKey }, redirect: "manual" },
		callLimitMs(transport, AZURE_LIST_TIMEOUT),
	);
	if (answer.status < 200 || answer.status >= 300) throw new DeploymentsStatusError(answer.status);
	const body: unknown = JSON.parse(answer.text);
	if (!isRecord(body)) throw new TypeError("The deployment list is not a JSON object");
	const data = body.data ?? [];
	if (!Array.isArray(data)) throw new TypeError("The deployment list's data is not a list");
	const deployments = data.map((entry: unknown) => {
		if (!isRecord(entry)) throw new TypeError("A deployment is not a JSON object");
		return entry;
	});
	const createdAt = (entry: Record<string, unknown>): number =>
		typeof entry.created_at === "number" ? entry.created_at : 0;
	const id = (entry: Record<string, unknown>): string =>
		typeof entry.id === "string" ? entry.id : "";
	// Newest first, and by id, descending, between deployments made together.
	deployments.sort((a, b) => {
		const byTime = createdAt(b) - createdAt(a);
		if (byTime !== 0) return byTime;
		return id(a) < id(b) ? 1 : id(a) > id(b) ? -1 : 0;
	});
	return deployments.flatMap((entry) => (typeof entry.id === "string" ? [entry.id] : []));
}

/** The paths the SDK's Azure client puts under a deployment, the model naming it. */
const DEPLOYMENT_PATHS = new Set([
	"/completions",
	"/chat/completions",
	"/embeddings",
	"/audio/transcriptions",
	"/audio/translations",
	"/audio/speech",
	"/images/generations",
	"/images/edits",
]);

async function azureClient(
	apiKey: string,
	azureEndpoint: string,
	apiVersion: string,
	transport: ModelTransport,
): Promise<OpenAIClient> {
	const direct = `${azureEndpoint.replace(/\/+$/, "")}/openai`;
	const endpoint = await providerEndpoint(transport, "azure_openai", direct);
	const query = `?api-version=${encodeURIComponent(apiVersion)}`;
	const resource = new URL(azureEndpoint).hostname.split(".")[0] ?? "";
	// An endpoint whose path already names a deployment is used as it is, as the SDK does.
	const inDeployment = !endpoint.gateway && new URL(direct).pathname.includes("/deployments");
	return {
		url: (path, model) => {
			if (model === undefined || !DEPLOYMENT_PATHS.has(path))
				return `${endpoint.base}${path}${query}`;
			const deployment = encodeURIComponent(model);
			if (endpoint.gateway) return `${endpoint.base}/${resource}/${deployment}${path}${query}`;
			if (inDeployment) return `${endpoint.base}${path}${query}`;
			return `${endpoint.base}/deployments/${deployment}${path}${query}`;
		},
		headers: { ...bearer(apiKey), "api-key": apiKey, ...endpoint.headers },
		maxRetries: SDK_MAX_RETRIES,
		limitMs: callLimitMs(transport, OPENAI_CONFIG.TIMEOUT),
		mapError: openAIMappedError,
	};
}

/** Azure OpenAI: PostHog's `AzureOpenAIAdapter`. */
export const azureOpenaiAdapter: ProviderAdapter = {
	name: "azure_openai",

	/**
	 * A completion on the key's deployment. An endpoint never set, or no
	 * longer allowed, is refused before the key goes anywhere.
	 */
	async complete(request, credentials, transport) {
		const apiKey = requireKey(
			credentials,
			"Azure OpenAI is BYOKEY-only. No default API key is available.",
		);
		const azureEndpoint = credentials?.azure_endpoint ?? "";
		if (!azureEndpoint) throw new ProviderConfigurationError("Azure endpoint is required");
		if (!isAllowedAzureEndpoint(azureEndpoint))
			throw new ProviderConfigurationError(DISALLOWED_ENDPOINT_MESSAGE);
		const apiVersion = credentials?.api_version || DEFAULT_API_VERSION;
		return completeWith(
			await azureClient(apiKey, azureEndpoint, apiVersion, transport),
			request,
			transport,
		);
	},

	async validateKey(apiKey, extra, transport): Promise<KeyCheck> {
		const azureEndpoint = extra.azure_endpoint ?? "";
		if (!azureEndpoint) return ["invalid", "Azure endpoint is required"];
		if (!isAllowedAzureEndpoint(azureEndpoint)) return ["invalid", DISALLOWED_ENDPOINT_MESSAGE];
		try {
			await listAzureDeployments(apiKey, azureEndpoint, transport);
			return ["ok", null];
		} catch (error) {
			if (error instanceof DeploymentsStatusError) {
				if (error.status === 401 || error.status === 403) return ["invalid", "Invalid API key"];
				if (error.status === 429) return ["error", "Rate limited, please try again later"];
				if (error.status === 404) return ["invalid", "Azure endpoint not found — check the URL"];
				return ["error", error.message];
			}
			if (error instanceof TransportFailure)
				return ["error", "Could not connect to Azure OpenAI endpoint"];
			return ["error", "Validation failed, please try again"];
		}
	},

	/** The resource's deployments; none without a key or an allowed endpoint, or when they cannot be read. */
	async listModels(apiKey, extra, transport) {
		if (!apiKey) return [];
		const azureEndpoint = extra.azure_endpoint ?? "";
		if (!azureEndpoint || !isAllowedAzureEndpoint(azureEndpoint)) return [];
		try {
			return await listAzureDeployments(apiKey, azureEndpoint, transport);
		} catch {
			return [];
		}
	},

	recommendedModels: () => new Set<string>(),
};
