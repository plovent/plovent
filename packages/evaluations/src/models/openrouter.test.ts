/**
 * PostHog's tests of its OpenRouter adapter
 * (`products/ai_observability/backend/llm/providers/test/test_openrouter.py`
 * at 019dfc5109), `httpx.get`, the SDK's client and Django's cache stubbed
 * there; `fetch` and the transport's clock here. 19 of its 20 cases:
 *
 * - `test_get_api_key_raises` is left out: there is no settings key to ask
 *   for. `test_get_default_api_key_raises` is the call without a key, refused
 *   with a `ProviderConfigurationError` where PostHog raises a `ValueError`.
 * - PostHog's tests patch `OpenAIAdapter.complete` and `_non_chat_model_ids`;
 *   here OpenRouter answers the completion, and the catalogue is fetched, so
 *   the same cases run through the real requests.
 * - The attribution headers are plovent's (`X-Title: plovent`, no
 *   `HTTP-Referer` until plovent has a domain), where PostHog's name PostHog.
 *
 * And plovent's own: the requests (the key read back at `/auth/key`, the
 * unauthenticated catalogue, the completion with its headers), how long the
 * catalogue is kept read and unread, a 402, and the adapter behind AI
 * Gateway.
 */

import { beforeEach, describe, expect, it } from "vitest";
import {
	ModelNotFoundError,
	ProviderConfigurationError,
	QuotaExceededError,
	UnsupportedModelError,
} from "./errors.ts";
import {
	chatCompletion,
	errorResponse,
	GATEWAY_BASE,
	gatewayed,
	jsonResponse,
	stubTransport,
	Verdict,
} from "./fetch.fixture.ts";
import { openaiAdapter } from "./openai.ts";
import {
	clearNonChatModelCache,
	isNonChatModel,
	nonChatModelIds,
	OPENROUTER_HEADERS,
	openrouterAdapter,
} from "./openrouter.ts";
import type { ChatRequest } from "./types.ts";

const KEY = { api_key: "sk-or-test-key" };

const request = (model: string, overrides: Partial<ChatRequest> = {}): ChatRequest => ({
	provider: "openrouter",
	model,
	system: null,
	messages: [{ role: "user", content: "hi" }],
	...overrides,
});

/** OpenRouter's catalogue, every output modality asked for. */
const catalogue = () =>
	jsonResponse({
		data: [
			{ id: "openai/gpt-4o", architecture: { output_modalities: ["text"] } },
			{ id: "google/image-model", architecture: { output_modalities: ["image", "text"] } },
			{ id: "typesafe/jev-1.13", architecture: { output_modalities: ["decisions"] } },
			{ id: "no-architecture/model" },
		],
	});

async function thrown(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("The call did not fail");
}

beforeEach(() => {
	clearNonChatModelCache();
});

describe("TestOpenRouterValidateKey", () => {
	it.each([
		["valid_key_returns_ok", 200, "ok", null],
		["invalid_key_returns_invalid", 401, "invalid", "Invalid API key"],
		["server_error_returns_error", 500, "error", "Unexpected response status: 500"],
	])("test_validate_key_status_codes (%s)", async (_name, status, state, message) => {
		const { transport, sent } = stubTransport([jsonResponse({}, status)]);
		expect(await openrouterAdapter.validateKey("sk-or-test-key", {}, transport)).toEqual([
			state,
			message,
		]);
		expect(sent[0]).toMatchObject({
			method: "GET",
			url: "https://openrouter.ai/api/v1/auth/key",
			headers: { authorization: "Bearer sk-or-test-key" },
			redirect: "manual",
		});
	});

	it("test_validate_key_timeout_returns_error", async () => {
		const { transport } = stubTransport([() => new Promise<Response>(() => undefined)], {
			timeoutMs: 5,
		});
		expect(await openrouterAdapter.validateKey("sk-or-test-key", {}, transport)).toEqual([
			"error",
			"Request timed out, please try again",
		]);
	});

	it("test_validate_key_connection_error_returns_error", async () => {
		const { transport } = stubTransport([new TypeError("connection refused")]);
		expect(await openrouterAdapter.validateKey("sk-or-test-key", {}, transport)).toEqual([
			"error",
			"Could not connect to OpenRouter",
		]);
	});
});

describe("TestOpenRouterListModels", () => {
	it("test_list_models_without_key_returns_empty", async () => {
		expect(await openrouterAdapter.listModels(null, {}, stubTransport([]).transport)).toEqual([]);
	});

	it("test_list_models_with_key_returns_newest_first", async () => {
		const { transport } = stubTransport([
			jsonResponse({
				object: "list",
				data: [
					{ id: "anthropic/claude-3.5-sonnet", created: 1700000000 },
					{ id: "openai/gpt-4o", created: 1710000000 },
				],
			}),
		]);
		expect(await openrouterAdapter.listModels("sk-or-test-key", {}, transport)).toEqual([
			"openai/gpt-4o",
			"anthropic/claude-3.5-sonnet",
		]);
	});

	it("test_list_models_error_returns_empty", async () => {
		const { transport } = stubTransport([errorResponse(400, "API error")]);
		expect(await openrouterAdapter.listModels("sk-or-test-key", {}, transport)).toEqual([]);
	});
});

describe("TestOpenRouterDefaultKey", () => {
	it("test_get_default_api_key_raises", async () => {
		// The failure sends OpenRouter's catalogue a look, which finds nothing here.
		const { transport, sent } = stubTransport([new TypeError("offline")]);
		const error = await thrown(
			openrouterAdapter.complete(request("openai/gpt-4o"), null, transport),
		);
		expect(error).toBeInstanceOf(ProviderConfigurationError);
		expect((error as Error).message).toMatch(/BYOKEY-only/);
		expect(sent.map(({ url }) => url)).toEqual([
			"https://openrouter.ai/api/v1/models?output_modalities=all",
		]);
	});
});

describe("TestOpenRouterRecommendedModels", () => {
	it("test_recommended_models_returns_empty", () => {
		expect(openrouterAdapter.recommendedModels()).toEqual(new Set());
	});
});

describe("TestOpenRouterHeaders", () => {
	it("test_openai_adapter_returns_empty_headers", async () => {
		const { transport, sent } = stubTransport([jsonResponse(chatCompletion("hi"))]);
		await openaiAdapter.complete(
			{ ...request("gpt-5-mini"), provider: "openai" },
			{ api_key: "sk-test" },
			transport,
		);
		expect(sent[0]?.headers).not.toHaveProperty("x-title");
		expect(sent[0]?.headers).not.toHaveProperty("http-referer");
	});

	it("test_openrouter_adapter_returns_attribution_headers", async () => {
		expect(OPENROUTER_HEADERS).toEqual({ "X-Title": "plovent" });
		const { transport, sent } = stubTransport([jsonResponse(chatCompletion("hi"))]);
		await openrouterAdapter.complete(request("openai/gpt-4o"), KEY, transport);
		expect(sent[0]?.headers["x-title"]).toBe("plovent");
	});

	it("test_list_models_passes_headers_to_client", async () => {
		const { transport, sent } = stubTransport([jsonResponse({ data: [] })]);
		await openrouterAdapter.listModels("sk-or-test-key", {}, transport);
		expect(sent[0]).toMatchObject({
			url: "https://openrouter.ai/api/v1/models",
			headers: { authorization: "Bearer sk-or-test-key", "x-title": "plovent" },
		});
	});
});

describe("TestOpenRouterNonChatModels", () => {
	it.each([
		[
			"not_found_on_decision_model",
			() => errorResponse(404, "No endpoints found"),
			"typesafe/jev-1.13",
			UnsupportedModelError,
		],
		[
			"parse_error_on_decision_model",
			() => jsonResponse(chatCompletion("bad")),
			"typesafe/jev-1.13",
			UnsupportedModelError,
		],
		[
			"error_on_chat_model",
			() => errorResponse(404, "No endpoints found"),
			"openai/gpt-4o",
			ModelNotFoundError,
		],
	])(
		"test_complete_maps_failures_of_non_chat_models (%s)",
		async (_name, reply, model, expected) => {
			const { transport, sent } = stubTransport([reply(), catalogue()]);
			await expect(
				openrouterAdapter.complete(request(model, { responseFormat: Verdict }), KEY, transport),
			).rejects.toBeInstanceOf(expected);
			expect(sent[1]?.url).toBe("https://openrouter.ai/api/v1/models?output_modalities=all");
		},
	);

	it("test_successful_complete_skips_the_catalogue", async () => {
		const { transport, sent } = stubTransport([jsonResponse(chatCompletion('{"verdict": true}'))]);
		await openrouterAdapter.complete(
			request("openai/gpt-4o", { responseFormat: Verdict }),
			KEY,
			transport,
		);
		expect(sent).toHaveLength(1);
	});

	it("test_catalogue_keeps_only_models_without_text_output", async () => {
		const { transport } = stubTransport([catalogue()]);
		expect(await nonChatModelIds(transport)).toEqual(new Set(["typesafe/jev-1.13"]));
	});

	it("test_catalogue_failure_is_cached_briefly", async () => {
		const { transport, sent } = stubTransport([new TypeError("down"), new TypeError("down")]);
		expect(await nonChatModelIds(transport)).toBeNull();
		expect(await nonChatModelIds(transport)).toBeNull();
		expect(sent).toHaveLength(1);
	});
});

describe("the catalogue", () => {
	it("is read without the key, following no redirect", async () => {
		const { transport, sent } = stubTransport([catalogue()]);
		await nonChatModelIds(transport);
		expect(sent[0]).toMatchObject({
			method: "GET",
			url: "https://openrouter.ai/api/v1/models?output_modalities=all",
			redirect: "manual",
		});
		expect(sent[0]?.headers).not.toHaveProperty("authorization");
	});

	it("is kept an hour once read", async () => {
		let now = 0;
		const { transport, sent } = stubTransport([catalogue(), catalogue()], { now: () => now });
		expect(await isNonChatModel("typesafe/jev-1.13", transport)).toBe(true);
		now = 60 * 60 * 1000 - 1;
		expect(await isNonChatModel("typesafe/jev-1.13", transport)).toBe(true);
		expect(sent).toHaveLength(1);
		now = 60 * 60 * 1000;
		await isNonChatModel("typesafe/jev-1.13", transport);
		expect(sent).toHaveLength(2);
	});

	it("is asked again a minute after it could not be read", async () => {
		let now = 0;
		const { transport, sent } = stubTransport([errorResponse(503, "down"), catalogue()], {
			now: () => now,
		});
		expect(await isNonChatModel("typesafe/jev-1.13", transport)).toBe(false);
		now = 59_999;
		expect(await isNonChatModel("typesafe/jev-1.13", transport)).toBe(false);
		now = 60_000;
		expect(await isNonChatModel("typesafe/jev-1.13", transport)).toBe(true);
		expect(sent).toHaveLength(2);
	});

	it("fails open on an answer it cannot read", async () => {
		const { transport } = stubTransport([jsonResponse({ models: [] })]);
		expect(await nonChatModelIds(transport)).toBeNull();
	});
});

describe("a completion", () => {
	it("sends the key and plovent's attribution to OpenRouter's API", async () => {
		const { transport, sent } = stubTransport([jsonResponse(chatCompletion("hi"))]);
		const response = await openrouterAdapter.complete(request("openai/gpt-4o"), KEY, transport);
		expect(response.content).toBe("hi");
		expect(sent[0]).toMatchObject({
			method: "POST",
			url: "https://openrouter.ai/api/v1/chat/completions",
			headers: { authorization: "Bearer sk-or-test-key", "x-title": "plovent" },
		});
	});

	it("maps a 402, a key that cannot pay for the reply, as a spent quota", async () => {
		const { transport } = stubTransport([
			errorResponse(402, "This request requires more credits, or fewer max_tokens.", { code: 402 }),
			catalogue(),
		]);
		await expect(
			openrouterAdapter.complete(request("openai/gpt-4o"), KEY, transport),
		).rejects.toBeInstanceOf(QuotaExceededError);
	});
});

describe("through AI Gateway", () => {
	it("sends every call to the gateway's OpenRouter endpoint", async () => {
		const { transport, sent } = stubTransport(
			[
				errorResponse(404, "No endpoints found"),
				catalogue(),
				jsonResponse({}),
				jsonResponse({ data: [] }),
			],
			gatewayed(),
		);
		await thrown(openrouterAdapter.complete(request("openai/gpt-4o"), KEY, transport));
		await openrouterAdapter.validateKey("sk-or-test-key", {}, transport);
		await openrouterAdapter.listModels("sk-or-test-key", {}, transport);
		expect(sent.map(({ url }) => url)).toEqual([
			`${GATEWAY_BASE}/openrouter/chat/completions`,
			`${GATEWAY_BASE}/openrouter/models?output_modalities=all`,
			`${GATEWAY_BASE}/openrouter/auth/key`,
			`${GATEWAY_BASE}/openrouter/models`,
		]);
		for (const { headers } of sent) {
			expect(headers["cf-aig-authorization"]).toBe("Bearer gateway-token");
			expect(headers["cf-aig-collect-log"]).toBe("false");
		}
	});
});
