/**
 * PostHog's tests of its Azure OpenAI adapter
 * (`products/ai_observability/backend/llm/providers/test/test_azure_openai.py`
 * at 019dfc5109), `httpx.get` and the SDK's `AzureOpenAI` stubbed there and
 * `fetch` here. 53 of its 55 cases:
 *
 * - `test_create_client_uses_wrapped_client_when_analytics_enabled` is left
 *   out: PostHog's telemetry wrapper, which nothing here has.
 * - `test_get_api_key_raises` is left out: there is no settings key to ask
 *   for. `test_get_default_api_key_raises` is the call without a key, refused
 *   here with a `ProviderConfigurationError` where PostHog raises a
 *   `ValueError`.
 * - `test_create_client_uses_azure_config` and `…_ignores_base_url` check the
 *   SDK client's arguments; here, the request it would send. Its timeout and
 *   retries are not per adapter here, so those two arguments are not checked.
 *
 * And plovent's own: the request the SDK's `AzureOpenAI` sends, recorded
 * from openai 2.30.0 (the deployment in the path, both auth headers); a
 * completion refused before any request where the endpoint is missing or
 * not Azure's; the deployment list's other answers; and AI Gateway, which
 * takes completions but not the deployment list.
 */

import { describe, expect, it, vi } from "vitest";
import {
	azureOpenaiAdapter,
	DEFAULT_API_VERSION,
	DEPLOYMENTS_LIST_API_VERSION,
	DISALLOWED_ENDPOINT_MESSAGE,
	errorFieldForValidationMessage,
	isAllowedAzureEndpoint,
} from "./azure.ts";
import { ModelNotFoundError, ProviderConfigurationError } from "./errors.ts";
import {
	chatCompletion,
	errorResponse,
	GATEWAY_BASE,
	gatewayed,
	jsonResponse,
	stubTransport,
	Verdict,
} from "./fetch.fixture.ts";
import type { ChatRequest } from "./types.ts";

const MOCK_ENDPOINT = "https://my-resource.openai.azure.com/";

const DISALLOWED: [string, string][] = [
	["http_scheme", "http://my-resource.openai.azure.com/"],
	["non_azure_host", "https://evil.example.com/"],
	["metadata_ip", "https://169.254.169.254/"],
	["suffix_injection", "https://evil.com/openai.azure.com"],
	["path_traversal", "https://evil.com.openai.azure.com.attacker.net/"],
];

const deployments = (data: unknown[] = []) => jsonResponse({ data });

const request = (overrides: Partial<ChatRequest> = {}): ChatRequest => ({
	provider: "azure_openai",
	model: "my-deploy",
	system: null,
	messages: [{ role: "user", content: "hi" }],
	...overrides,
});

async function thrown(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("The call did not fail");
}

describe("TestAzureOpenAIValidateKey", () => {
	it("test_validate_key_valid_returns_ok", async () => {
		const { transport, sent } = stubTransport([deployments()]);
		const [state, message] = await azureOpenaiAdapter.validateKey(
			"hex-api-key-123",
			{ azure_endpoint: MOCK_ENDPOINT },
			transport,
		);
		expect(state).toBe("ok");
		expect(message).toBeNull();
		expect(sent).toHaveLength(1);
		const url = new URL(sent[0]?.url ?? "");
		expect(`${url.origin}${url.pathname}`).toBe(
			`${MOCK_ENDPOINT.replace(/\/$/, "")}/openai/deployments`,
		);
		expect(url.searchParams.get("api-version")).toBe(DEPLOYMENTS_LIST_API_VERSION);
		expect(sent[0]?.headers["api-key"]).toBe("hex-api-key-123");
	});

	it("test_validate_key_auth_error_returns_invalid", async () => {
		const { transport } = stubTransport([errorResponse(401, "Access denied")]);
		expect(
			await azureOpenaiAdapter.validateKey("bad-key", { azure_endpoint: MOCK_ENDPOINT }, transport),
		).toEqual(["invalid", "Invalid API key"]);
	});

	it("test_validate_key_not_found_returns_invalid", async () => {
		const { transport } = stubTransport([errorResponse(404, "Resource not found")]);
		const [state, message] = await azureOpenaiAdapter.validateKey(
			"key",
			{ azure_endpoint: MOCK_ENDPOINT },
			transport,
		);
		expect(state).toBe("invalid");
		expect(message ?? "").toContain("endpoint not found");
	});

	it("test_validate_key_connection_error_returns_error", async () => {
		const { transport } = stubTransport([new TypeError("fetch failed")]);
		expect(
			await azureOpenaiAdapter.validateKey("key", { azure_endpoint: MOCK_ENDPOINT }, transport),
		).toEqual(["error", "Could not connect to Azure OpenAI endpoint"]);
	});

	it("test_validate_key_rate_limit_returns_error", async () => {
		const { transport } = stubTransport([errorResponse(429, "Too many requests")]);
		expect(
			await azureOpenaiAdapter.validateKey("key", { azure_endpoint: MOCK_ENDPOINT }, transport),
		).toEqual(["error", "Rate limited, please try again later"]);
	});

	it("test_validate_key_missing_endpoint_returns_invalid", async () => {
		const { transport } = stubTransport([]);
		expect(await azureOpenaiAdapter.validateKey("key", {}, transport)).toEqual([
			"invalid",
			"Azure endpoint is required",
		]);
	});

	it.each(DISALLOWED)(
		"test_validate_key_rejects_disallowed_endpoint (%s)",
		async (_name, endpoint) => {
			const { transport, sent } = stubTransport([]);
			const [state, message] = await azureOpenaiAdapter.validateKey(
				"key",
				{ azure_endpoint: endpoint },
				transport,
			);
			expect(state).toBe("invalid");
			expect(message ?? "").toContain("Azure domain");
			// Most of all: the key never went anywhere.
			expect(sent).toEqual([]);
		},
	);
});

describe("TestIsAllowedAzureEndpoint", () => {
	it.each([
		["classic_openai", "https://foo.openai.azure.com/"],
		["foundry_cognitive", "https://foo.cognitiveservices.azure.com/"],
		["foundry_services", "https://foo.services.ai.azure.com/"],
		["with_path", "https://foo.openai.azure.com/openai/deployments"],
		["uppercase_host", "https://FOO.OPENAI.AZURE.COM/"],
	])("test_allows_valid_azure_endpoints (%s)", (_name, endpoint) => {
		expect(isAllowedAzureEndpoint(endpoint)).toBe(true);
	});

	it.each([
		["empty", ""],
		["http_scheme", "http://foo.openai.azure.com/"],
		["ftp_scheme", "ftp://foo.openai.azure.com/"],
		["no_scheme", "foo.openai.azure.com"],
		["arbitrary_host", "https://evil.example.com/"],
		["metadata_ip", "https://169.254.169.254/"],
		["localhost", "https://localhost/"],
		["suffix_in_path", "https://evil.com/openai.azure.com"],
		["suffix_as_subdomain_of_attacker", "https://evil.com.openai.azure.com.attacker.net/"],
		["malformed", "not a url"],
	])("test_rejects_invalid_endpoints (%s)", (_name, endpoint) => {
		expect(isAllowedAzureEndpoint(endpoint)).toBe(false);
	});
});

describe("TestErrorFieldForValidationMessage", () => {
	it.each([
		["endpoint_required", "Azure endpoint is required", "azure_endpoint"],
		[
			"endpoint_disallowed",
			"Azure endpoint must be an https:// URL on an Azure domain",
			"azure_endpoint",
		],
		["endpoint_not_found", "Azure endpoint not found — check the URL", "azure_endpoint"],
		["connect_failed", "Could not connect to Azure OpenAI endpoint", "azure_endpoint"],
		["invalid_key", "Invalid API key", "api_key"],
	])("test_known_messages_map_to_field (%s)", (_name, message, field) => {
		expect(errorFieldForValidationMessage(message)).toBe(field);
	});

	it.each([
		["rate_limit", "Rate limited, please try again later"],
		["server_error", "Azure OpenAI returned 500"],
		["generic_failure", "Validation failed, please try again"],
		["empty", ""],
		["none", null],
	])("test_unknown_messages_return_none (%s)", (_name, message) => {
		expect(errorFieldForValidationMessage(message)).toBeNull();
	});
});

describe("TestAzureOpenAIListModels", () => {
	it("test_list_models_without_key_returns_empty", async () => {
		expect(await azureOpenaiAdapter.listModels(null, {}, stubTransport([]).transport)).toEqual([]);
	});

	it("test_list_models_without_endpoint_returns_empty", async () => {
		expect(await azureOpenaiAdapter.listModels("key", {}, stubTransport([]).transport)).toEqual([]);
	});

	it.each(DISALLOWED)(
		"test_list_models_rejects_disallowed_endpoint (%s)",
		async (_name, endpoint) => {
			// Defence in depth: the list never sends the key off Azure's hosts.
			const { transport, sent } = stubTransport([]);
			expect(
				await azureOpenaiAdapter.listModels("key", { azure_endpoint: endpoint }, transport),
			).toEqual([]);
			expect(sent).toEqual([]);
		},
	);

	it("test_list_models_returns_deployment_names_sorted_by_created_at_desc", async () => {
		const { transport } = stubTransport([
			deployments([
				{ id: "my-gpt4-deployment", created_at: 1700000000 },
				{ id: "my-gpt4o-deployment", created_at: 1710000000 },
			]),
		]);
		expect(
			await azureOpenaiAdapter.listModels("key", { azure_endpoint: MOCK_ENDPOINT }, transport),
		).toEqual(["my-gpt4o-deployment", "my-gpt4-deployment"]);
	});

	it("test_list_models_error_returns_empty", async () => {
		const { transport } = stubTransport([new Error("API error")]);
		expect(
			await azureOpenaiAdapter.listModels("key", { azure_endpoint: MOCK_ENDPOINT }, transport),
		).toEqual([]);
	});

	it("test_list_models_uses_deployments_endpoint", async () => {
		const { transport, sent } = stubTransport([deployments()]);
		await azureOpenaiAdapter.listModels("key", { azure_endpoint: MOCK_ENDPOINT }, transport);
		expect(sent).toHaveLength(1);
		expect(sent[0]?.url.split("?")[0]).toBe(
			`${MOCK_ENDPOINT.replace(/\/$/, "")}/openai/deployments`,
		);
	});

	it("test_list_models_handles_missing_created_at", async () => {
		const { transport } = stubTransport([
			deployments([{ id: "a-deployment" }, { id: "b-deployment", created_at: 1710000000 }]),
		]);
		// b has a creation time, a has none (counted as 0): b first.
		expect(
			await azureOpenaiAdapter.listModels("key", { azure_endpoint: MOCK_ENDPOINT }, transport),
		).toEqual(["b-deployment", "a-deployment"]);
	});

	it("test_list_models_skips_entries_without_id", async () => {
		const { transport } = stubTransport([
			deployments([{ created_at: 1700000000 }, { id: "valid-deployment", created_at: 1700000001 }]),
		]);
		expect(
			await azureOpenaiAdapter.listModels("key", { azure_endpoint: MOCK_ENDPOINT }, transport),
		).toEqual(["valid-deployment"]);
	});

	it("test_list_models_malformed_json_returns_empty", async () => {
		const { transport } = stubTransport([new Response("not JSON", { status: 200 })]);
		expect(
			await azureOpenaiAdapter.listModels("key", { azure_endpoint: MOCK_ENDPOINT }, transport),
		).toEqual([]);
	});
});

describe("TestAzureOpenAIRecommendedModels", () => {
	it("test_recommended_models_returns_empty", () => {
		expect(azureOpenaiAdapter.recommendedModels()).toEqual(new Set());
	});
});

describe("TestAzureOpenAIDefaultKey", () => {
	it("test_get_default_api_key_raises", async () => {
		const { transport, sent } = stubTransport([]);
		const error = await thrown(azureOpenaiAdapter.complete(request(), null, transport));
		expect(error).toBeInstanceOf(ProviderConfigurationError);
		expect((error as Error).message).toMatch(/BYOKEY-only/);
		expect(sent).toEqual([]);
	});
});

describe("TestAzureOpenAICreateClient", () => {
	it("test_create_client_uses_azure_config", async () => {
		const { transport, sent } = stubTransport([jsonResponse(chatCompletion("hi"))]);
		await azureOpenaiAdapter.complete(
			request(),
			{ api_key: "test-key", azure_endpoint: MOCK_ENDPOINT, api_version: "2025-01-01" },
			transport,
		);
		expect(sent[0]?.url).toBe(
			"https://my-resource.openai.azure.com/openai/deployments/my-deploy/chat/completions?api-version=2025-01-01",
		);
		expect(sent[0]?.headers["api-key"]).toBe("test-key");
	});

	it("test_create_client_ignores_base_url", async () => {
		const { transport, sent } = stubTransport([jsonResponse(chatCompletion("hi"))]);
		await azureOpenaiAdapter.complete(
			request(),
			{
				api_key: "test-key",
				azure_endpoint: MOCK_ENDPOINT,
				base_url: "https://ignored.example.com",
			},
			transport,
		);
		expect(sent[0]?.url.startsWith(MOCK_ENDPOINT)).toBe(true);
		expect(sent[0]?.url).not.toContain("ignored.example.com");
	});
});

describe("AzureOpenAI, as the SDK sends it", () => {
	it("sends the deployment in the path, the version in the query, and both auth headers", async () => {
		const { transport, sent } = stubTransport([jsonResponse(chatCompletion('{"verdict": true}'))]);
		const response = await azureOpenaiAdapter.complete(
			request({ responseFormat: Verdict }),
			{ api_key: "az-key", azure_endpoint: MOCK_ENDPOINT, api_version: "2024-10-21" },
			transport,
		);
		expect(response.parsed).toEqual({ verdict: true });
		// What the SDK sent for the same call, recorded.
		expect(sent[0]?.url).toBe(
			"https://my-resource.openai.azure.com/openai/deployments/my-deploy/chat/completions?api-version=2024-10-21",
		);
		expect(sent[0]?.headers).toEqual({
			accept: "application/json",
			"content-type": "application/json",
			authorization: "Bearer az-key",
			"api-key": "az-key",
		});
		expect(JSON.stringify(sent[0]?.body)).toBe(
			JSON.stringify(
				JSON.parse(
					`{"messages": [{"role": "user", "content": "hi"}], "model": "my-deploy", "response_format": {"type": "json_schema", "json_schema": {"schema": {"properties": {"verdict": {"title": "Verdict", "type": "boolean"}}, "required": ["verdict"], "title": "_Verdict", "type": "object", "additionalProperties": false}, "name": "_Verdict", "strict": true}}, "stream": false}`,
				),
			),
		);
	});

	it("uses the default API version where the key names none", async () => {
		const { transport, sent } = stubTransport([jsonResponse(chatCompletion("hi"))]);
		await azureOpenaiAdapter.complete(
			request(),
			{ api_key: "az-key", azure_endpoint: MOCK_ENDPOINT },
			transport,
		);
		expect(new URL(sent[0]?.url ?? "").searchParams.get("api-version")).toBe(DEFAULT_API_VERSION);
	});

	it("leaves an endpoint whose path already names a deployment as it is, as the SDK does", async () => {
		const { transport, sent } = stubTransport([jsonResponse(chatCompletion("hi"))]);
		await azureOpenaiAdapter.complete(
			request(),
			{ api_key: "az-key", azure_endpoint: "https://foo.openai.azure.com/openai/deployments" },
			transport,
		);
		expect(sent[0]?.url).toBe(
			`https://foo.openai.azure.com/openai/deployments/openai/chat/completions?api-version=${DEFAULT_API_VERSION}`,
		);
	});

	it("maps a deployment that does not exist as a model not found", async () => {
		const { transport } = stubTransport([
			errorResponse(404, "The API deployment for this resource does not exist."),
		]);
		const error = await thrown(
			azureOpenaiAdapter.complete(
				request(),
				{ api_key: "az-key", azure_endpoint: MOCK_ENDPOINT },
				transport,
			),
		);
		expect(error).toBeInstanceOf(ModelNotFoundError);
		expect((error as ModelNotFoundError).model).toBe("my-deploy");
	});

	it.each([
		["no endpoint", undefined, "Azure endpoint is required"],
		["an endpoint off Azure's hosts", "https://evil.example.com/", DISALLOWED_ENDPOINT_MESSAGE],
	])("refuses a completion with %s before any request", async (_name, endpoint, message) => {
		const { transport, sent } = stubTransport([]);
		const error = await thrown(
			azureOpenaiAdapter.complete(
				request(),
				endpoint === undefined
					? { api_key: "az-key" }
					: { api_key: "az-key", azure_endpoint: endpoint },
				transport,
			),
		);
		expect(error).toBeInstanceOf(ProviderConfigurationError);
		expect((error as Error).message).toBe(message);
		expect(sent).toEqual([]);
	});
});

describe("the deployment list", () => {
	it("is asked for with the authoring API version, whatever the key's own", async () => {
		const { transport, sent } = stubTransport([deployments()]);
		await azureOpenaiAdapter.validateKey(
			"key",
			{ azure_endpoint: MOCK_ENDPOINT, api_version: "2025-01-01" },
			transport,
		);
		expect(sent[0]?.url).toBe(
			"https://my-resource.openai.azure.com/openai/deployments?api-version=2023-03-15-preview",
		);
	});

	it.each([
		["a key without the right", errorResponse(403, "Forbidden"), ["invalid", "Invalid API key"]],
		["a server error", errorResponse(500, "boom"), ["error", "Azure OpenAI returned 500"]],
		[
			"a redirect, which it does not follow",
			new Response(null, { status: 302, headers: { location: "https://elsewhere.example/" } }),
			["error", "Azure OpenAI returned 302"],
		],
		[
			"an answer that is not JSON",
			new Response("<html>", { status: 200 }),
			["error", "Validation failed, please try again"],
		],
	])("answers %s", async (_name, reply, expected) => {
		const { transport, sent } = stubTransport([reply]);
		expect(
			await azureOpenaiAdapter.validateKey("key", { azure_endpoint: MOCK_ENDPOINT }, transport),
		).toEqual(expected);
		expect(sent[0]?.redirect).toBe("manual");
	});

	it("gives up after 10 seconds, as a connection that failed", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const { transport } = stubTransport([() => new Promise<Response>(() => undefined)]);
			let answer: unknown;
			void azureOpenaiAdapter
				.validateKey("key", { azure_endpoint: MOCK_ENDPOINT }, transport)
				.then((check) => {
					answer = check;
				});
			await vi.advanceTimersByTimeAsync(9_999);
			expect(answer).toBeUndefined();
			await vi.advanceTimersByTimeAsync(1);
			expect(answer).toEqual(["error", "Could not connect to Azure OpenAI endpoint"]);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("through AI Gateway", () => {
	it("sends a completion to the gateway's Azure route: resource, then deployment", async () => {
		const { transport, sent } = stubTransport([jsonResponse(chatCompletion("hi"))], gatewayed());
		await azureOpenaiAdapter.complete(
			request(),
			{ api_key: "az-key", azure_endpoint: MOCK_ENDPOINT, api_version: "2024-10-21" },
			transport,
		);
		expect(sent[0]?.url).toBe(
			`${GATEWAY_BASE}/azure-openai/my-resource/my-deploy/chat/completions?api-version=2024-10-21`,
		);
		expect(sent[0]?.headers).toMatchObject({
			"api-key": "az-key",
			"cf-aig-authorization": "Bearer gateway-token",
			"cf-aig-collect-log": "false",
		});
	});

	it("lists deployments at the resource itself, without the gateway's headers", async () => {
		const { transport, sent } = stubTransport([deployments()], gatewayed());
		await azureOpenaiAdapter.validateKey("key", { azure_endpoint: MOCK_ENDPOINT }, transport);
		expect(sent[0]?.url.startsWith(`${MOCK_ENDPOINT}openai/deployments`)).toBe(true);
		expect(Object.keys(sent[0]?.headers ?? {}).some((name) => name.startsWith("cf-aig"))).toBe(
			false,
		);
	});
});
