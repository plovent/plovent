/**
 * PostHog's tests of its OpenAI-compatible adapter
 * (`products/ai_observability/backend/llm/providers/test/test_openai_compatible.py`
 * at 019dfc5109), and of the four providers that are this adapter here with
 * their base URLs (`test_fireworks.py`, `test_together.py`,
 * `test_minimax.py`, `test_zeabur.py`): the SDK's client, `httpx`'s
 * transports and PostHog's DNS pinning stubbed there, `fetch` here.
 *
 * `test_openai_compatible.py`: 42 of 53.
 * - Left out, as nothing here streams: `test_stream_refuses_disallowed_base_url`,
 *   `test_stream_reports_response_limit` (2), `test_stream_reports_total_deadline`,
 *   `test_closing_stream_closes_the_connection`.
 * - Left out, as a Worker cannot pin a connection to an address it resolved:
 *   `test_validate_key_is_invalid_when_the_endpoint_fails_validation`,
 *   `test_list_models_is_empty_when_the_endpoint_fails_validation`, and the
 *   second half of `test_client_is_locked_to_the_validated_endpoint`; its
 *   first, that no redirect is followed, is kept.
 * - Left out: `test_preserves_cancellation_without_retrying` (4), Temporal's
 *   cancellation, which has no counterpart.
 * - `test_list_models_logs_response_limit` and `…_logs_total_deadline` keep
 *   the empty list; what PostHog logs is not checked.
 * - `request_timeout` and `VALIDATION_TIMEOUT`, patched to 2 s there, are
 *   capped by the transport's `timeoutMs` here.
 *
 * `test_fireworks.py` 10 of 11, `test_together.py` 12 of 13,
 * `test_minimax.py` 10 of 11, `test_zeabur.py` 2 of 2: each provider is an
 * OpenAI-compatible key with its base URL, so its key is checked and its
 * models listed as any endpoint's, with this adapter's messages where
 * PostHog's provider had its own ("Could not connect to the endpoint" for
 * "Could not connect to Fireworks"; Together AI's 500 and timeout read as
 * any endpoint's), each such row saying so. `test_get_api_key_raises` (one
 * each, but Zeabur's) is left out: there is no settings key to ask for.
 * Together AI answers its model list as a bare list, which this adapter
 * reads, as PostHog's Together adapter does.
 *
 * And Plovent's own: the name checks PostHog makes before DNS, the bounded
 * requests (identity encoding, no redirect, no retry), the deadlines, a rate
 * limit's `Retry-After`, the answer at the size limit, and AI Gateway, which
 * an arbitrary endpoint never goes through.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
	AuthenticationError,
	ProviderConfigurationError,
	ProviderConnectionError,
	ProviderHttpError,
	ProviderRequestRejectedError,
	ProviderTimeoutError,
	QuotaExceededError,
	RESPONSE_LIMIT_MESSAGE,
	RetryableRateLimitError,
} from "./errors.ts";
import {
	chatCompletion,
	drippingResponse,
	errorResponse,
	gatewayed,
	jsonResponse,
	stubTransport,
	Verdict,
} from "./fetch.fixture.ts";
import {
	DISALLOWED_BASE_URL_MESSAGE,
	errorFieldForValidationMessage,
	isAllowedCustomBaseUrl,
	KNOWN_COMPATIBLE_BASE_URLS,
	MAX_RESPONSE_BYTES,
	openaiCompatibleAdapter,
	REDIRECT_MESSAGE,
	VALIDATION_TIMEOUT,
} from "./openai-compatible.ts";
import type { ChatRequest, ModelTransport } from "./types.ts";

// A public address written in, as PostHog's tests use to keep DNS out of them.
const ALLOWED_BASE_URL = "https://8.8.8.8/v1";

const FIREWORKS_BASE_URL = KNOWN_COMPATIBLE_BASE_URLS.fireworks as string;
const TOGETHER_BASE_URL = KNOWN_COMPATIBLE_BASE_URLS.together_ai as string;
const MINIMAX_BASE_URL = KNOWN_COMPATIBLE_BASE_URLS.minimax as string;
const ZEABUR_BASE_URL = KNOWN_COMPATIBLE_BASE_URLS.zeabur as string;

const completionRequest = (overrides: Partial<ChatRequest> = {}): ChatRequest => ({
	provider: "openai_compatible",
	model: "some-model",
	system: null,
	messages: [{ role: "user", content: "hi" }],
	...overrides,
});

const credentials = (baseUrl = ALLOWED_BASE_URL, apiKey = "test-key") => ({
	api_key: apiKey,
	base_url: baseUrl,
});

const models = (entries: { id: string; created?: number | null }[]) =>
	jsonResponse({ object: "list", data: entries });

/** A body past the limit: 129 chunks of 8 KiB, as PostHog's test sends. */
const oversized = () => new Response("x".repeat(129 * 8192), { status: 200 });
const compressed = () =>
	new Response("compressed", { status: 200, headers: { "Content-Encoding": "gzip" } });
const overLimit = (kind: string) => (kind === "oversized" ? oversized() : compressed());

const never = () => () => new Promise<Response>(() => undefined);

async function thrown(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("The call did not fail");
}

/** A call run with the fake clock moved on `ms`. */
async function after<T>(ms: number, promise: Promise<T>): Promise<T> {
	const outcome = promise.then(
		(value) => ({ ok: true as const, value }),
		(error: unknown) => ({ ok: false as const, error }),
	);
	await vi.advanceTimersByTimeAsync(ms);
	const result = await outcome;
	if (!result.ok) throw result.error;
	return result.value;
}

afterEach(() => {
	vi.useRealTimers();
});

describe("TestIsAllowedCustomBaseUrl", () => {
	it.each([
		["empty", ""],
		["no_hostname", "https://"],
		["http_scheme", "http://8.8.8.8/v1"],
		["private_ip", "https://10.0.0.1/v1"],
		["loopback", "https://127.0.0.1/v1"],
		["cloud_metadata", "https://169.254.169.254/latest"],
		["ipv6_loopback", "https://[::1]/v1"],
	])("test_disallowed_base_urls (%s)", (_name, baseUrl) => {
		expect(isAllowedCustomBaseUrl(baseUrl)).toBe(false);
	});

	it("test_public_https_base_url_is_allowed", () => {
		expect(isAllowedCustomBaseUrl(ALLOWED_BASE_URL)).toBe(true);
	});
});

describe("TestErrorFieldForValidationMessage", () => {
	it.each([
		["required", "Base URL is required", "base_url"],
		["disallowed", DISALLOWED_BASE_URL_MESSAGE, "base_url"],
		["not_found", "The endpoint did not return a model list, check the base URL", "base_url"],
		["redirect", REDIRECT_MESSAGE, "base_url"],
		["connection", "Could not connect to the endpoint", "base_url"],
		["response_limit", RESPONSE_LIMIT_MESSAGE, "base_url"],
		["timeout", new ProviderTimeoutError(VALIDATION_TIMEOUT).message, "base_url"],
		["bad_key", "Invalid API key", "api_key"],
		["unattributed", "Rate limited, please try again later", null],
		["none", null, null],
	])("test_maps_message_to_field (%s)", (_name, message, field) => {
		expect(errorFieldForValidationMessage(message)).toBe(field);
	});
});

describe("TestPinnedHttpClient", () => {
	it("test_client_is_locked_to_the_validated_endpoint", async () => {
		// Following a redirect would reach a host nothing checked.
		const { transport, sent } = stubTransport([models([]), jsonResponse(chatCompletion("hi"))]);
		await openaiCompatibleAdapter.validateKey(
			"test-key",
			{ base_url: ALLOWED_BASE_URL },
			transport,
		);
		await openaiCompatibleAdapter.complete(completionRequest(), credentials(), transport);
		expect(sent.map(({ redirect }) => redirect)).toEqual(["manual", "manual"]);
	});
});

describe("TestOpenAICompatibleAdapter", () => {
	it("test_validate_key_uses_configured_base_url", async () => {
		const { transport, sent } = stubTransport([models([])]);
		expect(
			await openaiCompatibleAdapter.validateKey(
				"test-key",
				{ base_url: ALLOWED_BASE_URL },
				transport,
			),
		).toEqual(["ok", null]);
		expect(sent[0]).toMatchObject({
			method: "GET",
			url: `${ALLOWED_BASE_URL}/models`,
			headers: { authorization: "Bearer test-key" },
		});
	});

	it("test_validate_key_without_base_url_is_invalid", async () => {
		const { transport, sent } = stubTransport([]);
		expect(await openaiCompatibleAdapter.validateKey("test-key", {}, transport)).toEqual([
			"invalid",
			"Base URL is required",
		]);
		expect(sent).toEqual([]);
	});

	it("test_validate_key_with_disallowed_base_url_is_invalid", async () => {
		const { transport, sent } = stubTransport([]);
		expect(
			await openaiCompatibleAdapter.validateKey(
				"test-key",
				{ base_url: "https://10.0.0.1/v1" },
				transport,
			),
		).toEqual(["invalid", DISALLOWED_BASE_URL_MESSAGE]);
		expect(sent).toEqual([]);
	});

	it("test_list_models_uses_configured_base_url", async () => {
		const { transport, sent } = stubTransport([models([{ id: "qwen3-max", created: 1700000000 }])]);
		expect(
			await openaiCompatibleAdapter.listModels(
				"test-key",
				{ base_url: ALLOWED_BASE_URL },
				transport,
			),
		).toEqual(["qwen3-max"]);
		expect(sent[0]?.url).toBe(`${ALLOWED_BASE_URL}/models`);
	});

	it("test_list_models_handles_endpoints_that_omit_created", async () => {
		// An endpoint may leave `created` out; sorting must not fail on it.
		const { transport } = stubTransport([
			models([
				{ id: "no-timestamp", created: null },
				{ id: "timestamped", created: 1700000000 },
			]),
		]);
		expect(
			await openaiCompatibleAdapter.listModels(
				"test-key",
				{ base_url: ALLOWED_BASE_URL },
				transport,
			),
		).toEqual(["timestamped", "no-timestamp"]);
	});

	it("test_list_models_without_key_returns_empty", async () => {
		const { transport, sent } = stubTransport([]);
		expect(
			await openaiCompatibleAdapter.listModels(null, { base_url: ALLOWED_BASE_URL }, transport),
		).toEqual([]);
		expect(sent).toEqual([]);
	});

	it("test_list_models_with_disallowed_base_url_returns_empty", async () => {
		const { transport, sent } = stubTransport([]);
		expect(
			await openaiCompatibleAdapter.listModels(
				"test-key",
				{ base_url: "https://169.254.169.254/v1" },
				transport,
			),
		).toEqual([]);
		expect(sent).toEqual([]);
	});

	it.each([
		["unconfigured", ""],
		["private_ip", "https://10.0.0.1/v1"],
	])("test_complete_refuses_disallowed_base_url (%s)", async (_name, baseUrl) => {
		const { transport, sent } = stubTransport([]);
		const error = await thrown(
			openaiCompatibleAdapter.complete(completionRequest(), credentials(baseUrl), transport),
		);
		expect(error).toBeInstanceOf(ProviderConfigurationError);
		expect((error as Error).message).toMatch(/Base URL must be/);
		expect(sent).toEqual([]);
	});

	it("test_validate_key_reports_a_redirect_instead_of_following_it", async () => {
		const { transport } = stubTransport([
			new Response(null, {
				status: 302,
				headers: { location: "https://elsewhere.example/v1/models" },
			}),
		]);
		expect(
			await openaiCompatibleAdapter.validateKey(
				"test-key",
				{ base_url: ALLOWED_BASE_URL },
				transport,
			),
		).toEqual(["invalid", REDIRECT_MESSAGE]);
	});

	it("test_complete_without_api_key_raises", async () => {
		const { transport, sent } = stubTransport([]);
		const error = await thrown(
			openaiCompatibleAdapter.complete(
				completionRequest(),
				{ api_key: "", base_url: ALLOWED_BASE_URL },
				transport,
			),
		);
		expect(error).toBeInstanceOf(ProviderConfigurationError);
		expect((error as Error).message).toMatch(/BYOK-only/);
		expect(sent).toEqual([]);
	});
});

describe("TestOpenAICompatibleRequestBounds", () => {
	it.each([["oversized"], ["compressed"]])(
		"test_complete_rejects_unbounded_responses (%s)",
		async (kind) => {
			const { transport } = stubTransport([overLimit(kind)]);
			const error = await thrown(
				openaiCompatibleAdapter.complete(
					completionRequest({ responseFormat: Verdict }),
					credentials(),
					transport,
				),
			);
			expect(error).toBeInstanceOf(ProviderRequestRejectedError);
			expect((error as Error).message).toBe(RESPONSE_LIMIT_MESSAGE);
		},
	);

	it.each([["oversized"], ["compressed"]])(
		"test_validate_key_reports_response_limit (%s)",
		async (kind) => {
			const { transport } = stubTransport([overLimit(kind)]);
			expect(
				await openaiCompatibleAdapter.validateKey(
					"test-key",
					{ base_url: ALLOWED_BASE_URL },
					transport,
				),
			).toEqual(["invalid", RESPONSE_LIMIT_MESSAGE]);
		},
	);

	it.each([["oversized"], ["compressed"]])(
		"test_list_models_logs_response_limit (%s)",
		async (kind) => {
			const { transport } = stubTransport([overLimit(kind)]);
			expect(
				await openaiCompatibleAdapter.listModels(
					"test-key",
					{ base_url: ALLOWED_BASE_URL },
					transport,
				),
			).toEqual([]);
		},
	);

	it("test_complete_stops_at_total_deadline", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { transport } = stubTransport([drippingResponse()], { timeoutMs: 2_000 });
		const error = await thrown(
			after(2_000, openaiCompatibleAdapter.complete(completionRequest(), credentials(), transport)),
		);
		expect(error).toBeInstanceOf(ProviderTimeoutError);
		expect((error as Error).message).toMatch(/within 2 seconds/);
	});

	it("test_validate_key_reports_total_deadline", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { transport } = stubTransport([drippingResponse()], { timeoutMs: 2_000 });
		expect(
			await after(
				2_000,
				openaiCompatibleAdapter.validateKey("test-key", { base_url: ALLOWED_BASE_URL }, transport),
			),
		).toEqual(["error", new ProviderTimeoutError(2).message]);
	});

	it("test_list_models_logs_total_deadline", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { transport } = stubTransport([drippingResponse()], { timeoutMs: 2_000 });
		expect(
			await after(
				2_000,
				openaiCompatibleAdapter.listModels("test-key", { base_url: ALLOWED_BASE_URL }, transport),
			),
		).toEqual([]);
	});

	it.each([
		[401, { message: "Invalid API key" }, AuthenticationError],
		[429, { message: "Quota exceeded", code: "insufficient_quota" }, QuotaExceededError],
	])("test_complete_preserves_permanent_errors (%i)", async (status, body, expected) => {
		const { transport } = stubTransport([jsonResponse({ error: body }, status)]);
		await expect(
			openaiCompatibleAdapter.complete(completionRequest(), credentials(), transport),
		).rejects.toBeInstanceOf(expected);
	});

	it("test_structured_output_falls_back_without_sdk_retries", async () => {
		const { transport, sent } = stubTransport([
			new Response('{"error":{"message":"response_format json_schema is not supported"}}', {
				status: 400,
				headers: { "Content-Type": "application/json" },
			}),
			jsonResponse(chatCompletion('{"verdict": true}')),
		]);
		const result = await openaiCompatibleAdapter.complete(
			completionRequest({ responseFormat: Verdict }),
			credentials(),
			transport,
		);
		expect(result.parsed).toEqual({ verdict: true });
		expect(sent).toHaveLength(2);
	});
});

describe("is_allowed_custom_base_url, by name", () => {
	it.each([
		["a cloud metadata service's name", "https://metadata.google.internal/v1"],
		["an internal domain", "https://llm.corp/v1"],
		["a cluster service", "https://llm.default.svc.cluster.local/v1"],
		["an internal domain written with the root's dot", "https://llm.lan./v1"],
		["localhost", "https://localhost/v1"],
		["a backslash a parser could read two ways", "https://api.example.com\\@evil.example/v1"],
		["an encoded backslash", "https://api.example.com/%5Cv1"],
	])("refuses %s", (_name, baseUrl) => {
		expect(isAllowedCustomBaseUrl(baseUrl)).toBe(false);
	});

	it.each(Object.entries(KNOWN_COMPATIBLE_BASE_URLS))("allows %s's base URL", (_name, baseUrl) => {
		expect(isAllowedCustomBaseUrl(baseUrl)).toBe(true);
	});
});

describe("a bounded request", () => {
	it("asks for an unencoded answer, follows no redirect, and sends the key", async () => {
		const { transport, sent } = stubTransport([jsonResponse(chatCompletion("hi"))]);
		const response = await openaiCompatibleAdapter.complete(
			completionRequest(),
			credentials(),
			transport,
		);
		expect(response.content).toBe("hi");
		expect(sent[0]).toMatchObject({
			method: "POST",
			url: `${ALLOWED_BASE_URL}/chat/completions`,
			redirect: "manual",
			headers: { authorization: "Bearer test-key", "accept-encoding": "identity" },
		});
	});

	it("reads an answer of exactly the limit", async () => {
		const body = JSON.stringify(chatCompletion("hi"));
		const padded = body + " ".repeat(MAX_RESPONSE_BYTES - body.length);
		const { transport } = stubTransport([new Response(padded, { status: 200 })]);
		const response = await openaiCompatibleAdapter.complete(
			completionRequest(),
			credentials(),
			transport,
		);
		expect(response.content).toBe("hi");
	});

	it("refuses an answer whose length says it is past the limit, before reading it", async () => {
		const { transport } = stubTransport([
			new Response("{}", {
				status: 200,
				headers: { "Content-Length": String(MAX_RESPONSE_BYTES + 1) },
			}),
		]);
		const error = await thrown(
			openaiCompatibleAdapter.complete(completionRequest(), credentials(), transport),
		);
		expect(error).toBeInstanceOf(ProviderRequestRejectedError);
	});

	it("reads an answer with a Content-Length that is not a number as a broken connection", async () => {
		const { transport } = stubTransport([
			new Response("{}", { status: 200, headers: { "Content-Length": "abc" } }),
		]);
		const error = await thrown(
			openaiCompatibleAdapter.complete(completionRequest(), credentials(), transport),
		);
		expect(error).toBeInstanceOf(ProviderConnectionError);
		expect((error as Error).message).toBe("Connection error.");
	});

	it.each([
		["a server error", () => errorResponse(500, "boom"), ProviderHttpError],
		[
			"a redirect",
			() => new Response(null, { status: 307, headers: { location: "https://x.example/" } }),
			ProviderHttpError,
		],
		["a connection that failed", () => new TypeError("fetch failed"), ProviderConnectionError],
	])("tries %s once, leaving retries to the queue", async (_name, reply, expected) => {
		const { transport, sent } = stubTransport([reply(), reply()]);
		await expect(
			openaiCompatibleAdapter.complete(completionRequest(), credentials(), transport),
		).rejects.toBeInstanceOf(expected);
		expect(sent).toHaveLength(1);
	});

	it("passes a rate limit's Retry-After on to the queue", async () => {
		const { transport, sent } = stubTransport([
			errorResponse(429, "Slow down", { code: "rate_limit_exceeded" }, { "Retry-After": "7" }),
		]);
		const error = await thrown(
			openaiCompatibleAdapter.complete(completionRequest(), credentials(), transport),
		);
		expect(error).toBeInstanceOf(RetryableRateLimitError);
		expect((error as RetryableRateLimitError).retryAfter).toBe(7);
		expect(sent).toHaveLength(1);
	});

	it("gives a completion 60 seconds", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { transport } = stubTransport([never()]);
		let settled = false;
		const pending = openaiCompatibleAdapter
			.complete(completionRequest(), credentials(), transport)
			.finally(() => {
				settled = true;
			});
		const error = thrown(pending);
		await vi.advanceTimersByTimeAsync(59_999);
		expect(settled).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(await error).toBeInstanceOf(ProviderTimeoutError);
		expect(((await error) as Error).message).toBe(
			"The endpoint did not finish within 60 seconds. Check the endpoint's response time before trying again.",
		);
	});

	it("gives a key check 10 seconds", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { transport } = stubTransport([never()]);
		let answer: unknown;
		void openaiCompatibleAdapter
			.validateKey("test-key", { base_url: ALLOWED_BASE_URL }, transport)
			.then((check) => {
				answer = check;
			});
		await vi.advanceTimersByTimeAsync(9_999);
		expect(answer).toBeUndefined();
		await vi.advanceTimersByTimeAsync(1);
		expect(answer).toEqual([
			"error",
			"The endpoint did not finish within 10 seconds. Check the endpoint's response time before trying again.",
		]);
	});

	it.each([
		[
			"a 404",
			errorResponse(404, "Not Found"),
			["invalid", "The endpoint did not return a model list, check the base URL"],
		],
		["a 500", errorResponse(500, "boom"), ["error", "Validation failed, please try again"]],
		[
			"no connection",
			new TypeError("fetch failed"),
			["error", "Could not connect to the endpoint"],
		],
		[
			"an answer that is not JSON",
			new Response("<html>", { status: 200 }),
			["error", "Validation failed, please try again"],
		],
	])("answers a key check with %s", async (_name, reply, expected) => {
		const { transport } = stubTransport([reply]);
		expect(
			await openaiCompatibleAdapter.validateKey(
				"test-key",
				{ base_url: ALLOWED_BASE_URL },
				transport,
			),
		).toEqual(expected);
	});

	it("never goes through AI Gateway, which has no route to an arbitrary endpoint", async () => {
		const { transport, sent } = stubTransport([jsonResponse(chatCompletion("hi"))], gatewayed());
		await openaiCompatibleAdapter.complete(completionRequest(), credentials(), transport);
		expect(sent[0]?.url).toBe(`${ALLOWED_BASE_URL}/chat/completions`);
		expect(Object.keys(sent[0]?.headers ?? {}).some((name) => name.startsWith("cf-aig"))).toBe(
			false,
		);
	});
});

/** PostHog's OpenAI-compatible providers, here a base URL each. */
const knownProvider = (baseUrl: string) => ({
	validate: (apiKey: string, transport: ModelTransport) =>
		openaiCompatibleAdapter.validateKey(apiKey, { base_url: baseUrl }, transport),
	list: (apiKey: string | null, transport: ModelTransport) =>
		openaiCompatibleAdapter.listModels(apiKey, { base_url: baseUrl }, transport),
	completeWithoutKey: (transport: ModelTransport) =>
		openaiCompatibleAdapter.complete(
			completionRequest(),
			{ api_key: "", base_url: baseUrl },
			transport,
		),
});

describe.each([
	[
		"Fireworks",
		FIREWORKS_BASE_URL,
		"fw-test-key",
		["accounts/fireworks/models/deepseek-r1", "accounts/fireworks/models/llama-v3p3-70b-instruct"],
	],
	["MiniMax", MINIMAX_BASE_URL, "minimax-test-key", ["MiniMax-M2", "MiniMax-M2.5"]],
])(
	"Test%s: ValidateKey, ListModels, RecommendedModels, DefaultKey",
	(_name, baseUrl, apiKey, [older, newer]) => {
		const provider = knownProvider(baseUrl as string);

		it("test_validate_key_valid_returns_ok", async () => {
			const { transport } = stubTransport([models([])]);
			expect(await provider.validate(apiKey as string, transport)).toEqual(["ok", null]);
		});

		it("test_validate_key_auth_error_returns_invalid", async () => {
			const { transport } = stubTransport([errorResponse(401, "Invalid key")]);
			expect(await provider.validate(apiKey as string, transport)).toEqual([
				"invalid",
				"Invalid API key",
			]);
		});

		it("test_validate_key_connection_error_returns_error (any endpoint's message)", async () => {
			const { transport } = stubTransport([new TypeError("fetch failed")]);
			expect(await provider.validate(apiKey as string, transport)).toEqual([
				"error",
				"Could not connect to the endpoint",
			]);
		});

		it("test_validate_key_rate_limit_returns_error", async () => {
			const { transport } = stubTransport([errorResponse(429, "Rate limited")]);
			expect(await provider.validate(apiKey as string, transport)).toEqual([
				"error",
				"Rate limited, please try again later",
			]);
		});

		it("test_list_models_without_key_returns_empty", async () => {
			expect(await provider.list(null, stubTransport([]).transport)).toEqual([]);
		});

		it("test_list_models_with_key_returns_newest_first", async () => {
			const { transport } = stubTransport([
				models([
					{ id: older as string, created: 1700000000 },
					{ id: newer as string, created: 1710000000 },
				]),
			]);
			expect(await provider.list(apiKey as string, transport)).toEqual([newer, older]);
		});

		it("test_list_models_error_returns_empty", async () => {
			const { transport } = stubTransport([new Error("API error")]);
			expect(await provider.list(apiKey as string, transport)).toEqual([]);
		});

		it("test_list_models_uses_its_base_url", async () => {
			const { transport, sent } = stubTransport([models([])]);
			await provider.list(apiKey as string, transport);
			expect(sent).toHaveLength(1);
			expect(sent[0]?.url).toBe(`${baseUrl}/models`);
		});

		it("test_recommended_models_returns_empty", () => {
			expect(openaiCompatibleAdapter.recommendedModels()).toEqual(new Set());
		});

		it("test_get_default_api_key_raises", async () => {
			const { transport, sent } = stubTransport([]);
			const error = await thrown(provider.completeWithoutKey(transport));
			expect(error).toBeInstanceOf(ProviderConfigurationError);
			expect((error as Error).message).toMatch(/BYOK-only/);
			expect(sent).toEqual([]);
		});
	},
);

describe("TestTogetherValidateKey", () => {
	const together = knownProvider(TOGETHER_BASE_URL);

	it.each([
		["valid", 200, ["ok", null]],
		["auth_error", 401, ["invalid", "Invalid API key"]],
		["rate_limit", 429, ["error", "Rate limited, please try again later"]],
		// PostHog's Together adapter says "Unexpected response status: 500".
		[
			"server_error (any endpoint's message)",
			500,
			["error", "Validation failed, please try again"],
		],
	])("test_validate_key_status_codes (%s)", async (_name, status, expected) => {
		const { transport } = stubTransport([jsonResponse([], status)]);
		expect(await together.validate("together-test-key", transport)).toEqual(expected);
	});

	it("test_validate_key_http_errors (timeout, any endpoint's message)", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { transport } = stubTransport([never()]);
		expect(
			await after(VALIDATION_TIMEOUT * 1000, together.validate("together-test-key", transport)),
		).toEqual(["error", new ProviderTimeoutError(VALIDATION_TIMEOUT).message]);
	});

	it("test_validate_key_http_errors (connection_error, any endpoint's message)", async () => {
		const { transport } = stubTransport([new TypeError("connection refused")]);
		expect(await together.validate("together-test-key", transport)).toEqual([
			"error",
			"Could not connect to the endpoint",
		]);
	});
});

describe("TestTogetherListModels", () => {
	const together = knownProvider(TOGETHER_BASE_URL);

	it("test_list_models_without_key_returns_empty", async () => {
		expect(await together.list(null, stubTransport([]).transport)).toEqual([]);
	});

	it("test_list_models_with_key_returns_newest_first", async () => {
		// Together AI answers the list itself, not a page of it.
		const { transport } = stubTransport([
			jsonResponse([
				{ id: "meta-llama/Llama-3.3-70B-Instruct-Turbo", created: 1700000000 },
				{ id: "Qwen/Qwen3.5-397B-A17B", created: 1710000000 },
			]),
		]);
		expect(await together.list("together-test-key", transport)).toEqual([
			"Qwen/Qwen3.5-397B-A17B",
			"meta-llama/Llama-3.3-70B-Instruct-Turbo",
		]);
	});

	it("test_list_models_error_returns_empty", async () => {
		const { transport } = stubTransport([new TypeError("API error")]);
		expect(await together.list("together-test-key", transport)).toEqual([]);
	});

	it("test_list_models_uses_together_models_endpoint", async () => {
		const { transport, sent } = stubTransport([jsonResponse([])]);
		await together.list("together-test-key", transport);
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({
			method: "GET",
			url: "https://api.together.xyz/v1/models",
			headers: { authorization: "Bearer together-test-key" },
		});
	});

	it("test_recommended_models_returns_empty", () => {
		expect(openaiCompatibleAdapter.recommendedModels()).toEqual(new Set());
	});

	it("test_get_default_api_key_raises", async () => {
		const error = await thrown(together.completeWithoutKey(stubTransport([]).transport));
		expect(error).toBeInstanceOf(ProviderConfigurationError);
		expect((error as Error).message).toMatch(/BYOK-only/);
	});
});

describe("TestZeaburAdapter", () => {
	const zeabur = knownProvider(ZEABUR_BASE_URL);

	it("test_validate_key_uses_zeabur_base_url", async () => {
		const { transport, sent } = stubTransport([models([])]);
		expect(await zeabur.validate("sk-zeabur-test-key", transport)).toEqual(["ok", null]);
		expect(sent[0]?.url).toBe("https://sfo1.aihub.zeabur.ai/v1/models");
	});

	it("test_list_models_uses_zeabur_base_url", async () => {
		const { transport, sent } = stubTransport([
			models([{ id: "claude-sonnet-4-5", created: 1700000000 }]),
		]);
		expect(await zeabur.list("sk-zeabur-test-key", transport)).toEqual(["claude-sonnet-4-5"]);
		expect(sent[0]?.url).toBe("https://sfo1.aihub.zeabur.ai/v1/models");
	});
});
