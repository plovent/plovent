/**
 * Provider keys, the active key and the judge models (API.md §5.43), held to
 * PostHog's tests of them at 019dfc5109
 * (`products/ai_observability/backend/api/test/`): `test_provider_keys.py`
 * (82 of its 107 cases), `test_evaluation_config.py` (13 of 14) and
 * `test_models.py` (10 of 13), each test named after PostHog's, a
 * parameterized one's rows after their names. A project is asked through
 * `handleApi` with its flags object; a key or an evaluation a test makes with
 * `objects.create` is written straight to the object, sealed as a kept key
 * is.
 *
 * Asserted as PostHog asserts, but where Plovent differs by design:
 * - A key is checked with its provider by a live call, through the
 *   provider's adapter, where PostHog's tests patch `validate_provider_key`:
 *   `fetch` answers each provider's check, and what a test asserts of the
 *   patched call — the provider, the key and its config — is asserted of the
 *   request the provider got: its URL, its key, its endpoint.
 * - Fireworks, Together AI, MiniMax and Zeabur AI Hub keys are
 *   `openai_compatible` keys at their base URLs (`KNOWN_COMPATIBLE_BASE_URLS`),
 *   and Zeabur's `sk-` rule follows its base URL.
 * - Keys are listed as `{llm_provider_keys: [...]}`, not paginated;
 *   `created_by` is the caller's id; errors take this API's layout, and a
 *   field this API does not take is refused (API.md §3.3), as `system_one_model`
 *   is.
 * - The active key is set by `PATCH /v0/evaluation_config
 *   {active_provider_key}`, where PostHog posts `set_active_key {key_id}`.
 * - "Another team" is another project: its own flags object.
 * - A model configuration is the evaluation's own here
 *   (`model_configuration.provider_key_id`), so PostHog's tests that make a
 *   `LLMModelConfiguration` make an evaluation that carries it.
 * - There are no PostHog-funded models: without a key, a provider lists its
 *   curated models. Workers AI and AI Gateway are Plovent's own, listed when
 *   the deployment can run them.
 *
 * Left out:
 * - System One, PostHog's flag-gated endpoint provider, which Clef on Workers
 *   AI stands for here: `test_system_one_is_not_a_completion_provider` (2),
 *   `test_cannot_change_provider_of_an_existing_key` (2, its rows System
 *   One's; the rule is `test_provider_cannot_be_changed_after_creation`'s),
 *   `test_system_one_cannot_be_created_as_the_shared_key`,
 *   `test_system_one_connection_requires_endpoint_and_model` (2),
 *   `test_system_one_connection_rejects_hosted_typesafe_endpoint`,
 *   `test_endpoint_change_requires_explicit_credentials` (2),
 *   `test_system_one_connection_requires_enabled_feature` (4),
 *   `test_can_create_provider_key`'s System One row,
 *   `test_custom_system_one_connection_round_trip`, and
 *   `test_system_one_cannot_become_the_shared_active_key`.
 * - RBAC and access control, which Plovent has not: its tokens' scopes are
 *   checked instead, as `TestLLMProviderKeyScopedTokenAccess` checks them.
 *   PostHog's evaluation access on key routes is ported as scopes
 *   (`evaluation:write` beside the key's own): see "TestLLMProviderKeyEvaluationAccess,
 *   as scopes". `test_evaluation_restrictions_only_allow_read_only_shared_model_config`
 *   is kept as its scopes' half: a token that may read evaluations, not
 *   write them.
 * - Django's plumbing: the post-save reload signals
 *   (`test_provider_key_state_change_reloads_scheduler_cache`,
 *   `test_provider_key_last_used_update_does_not_reload_scheduler_cache`;
 *   here every change drops the definitions copy, checked below), the model
 *   list's cache (`test_update_invalidates_models_cache`), taggers
 *   (`test_destroy_reloads_tagger_model_config_dependents`), and DRF's
 *   serializers of the model list checked alone
 *   (`TestLLMModelInfoSerializer` (2), `TestLLMModelsListResponseSerializer`).
 * - `test_create_azure_openai_persists_default_api_version_when_omitted`
 *   keeps the kept version; the version the patched check was called with is
 *   not on the wire, as Azure's deployment list asks with its own.
 */

import {
	AZURE_DEFAULT_API_VERSION,
	DEFAULT_WORKERS_AI_MODEL,
	DISALLOWED_BASE_URL_MESSAGE,
	DISALLOWED_ENDPOINT_MESSAGE,
	keyBinding,
	KNOWN_COMPATIBLE_BASE_URLS,
	maskKeyValue,
	type ModelTransport,
	OPENAI_CONFIG,
	PROVIDERS,
	type ProviderKeyConfig,
	type StoredEvaluation,
	type StoredProviderKey,
} from "@plovent/evaluations";
import { type EvaluationDoc, MemoryFlagStore } from "@plovent/flags";
import { uuidT } from "@plovent/schema";
import { secretBox } from "@plovent/secrets";
import { describe, expect, it } from "vitest";
import { type ApiEnv, handleApi } from "./api.ts";
import { MemoryTokenStore } from "./tokens.ts";

const ADMIN = "admin-secret-for-tests";
const ENV: ApiEnv = {
	ADMIN_TOKEN: ADMIN,
	PROJECT_ID: "test",
	PUBLIC_URL: "https://plovent.example",
};
const KEY = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i)));

const FIREWORKS = KNOWN_COMPATIBLE_BASE_URLS.fireworks as string;
const TOGETHER = KNOWN_COMPATIBLE_BASE_URLS.together_ai as string;
const MINIMAX = KNOWN_COMPATIBLE_BASE_URLS.minimax as string;
const ZEABUR = KNOWN_COMPATIBLE_BASE_URLS.zeabur as string;

type Json = Record<string, unknown>;

interface Answer {
	status: number;
	body: Json & { detail?: string; attr?: string; code?: string };
}

/** A request a provider got: header names lowercased. */
interface Sent {
	url: string;
	method: string;
	headers: Record<string, string>;
}

type Responder = (request: Sent) => Response;

const reply = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** What every provider's key check takes as a yes: a model list, an empty one, in each provider's shape. */
const accepting: Responder = () => reply({ object: "list", data: [], models: [] });

/** A provider refusing the key. */
const refusing: Responder = () => reply({ error: { message: "Incorrect API key provided" } }, 401);

interface Made {
	provider?: StoredProviderKey["provider"];
	name?: string;
	state?: StoredProviderKey["state"];
	error_message?: string | null;
	/** The config sealed in it; null for a key made without one. */
	config?: ProviderKeyConfig | null;
}

/** A project, asked through the API, its providers answering as `respond` says, at a clock a test may move. */
async function project(
	options: { respond?: Responder; box?: boolean; ai?: boolean; gateway?: boolean } = {},
) {
	const flags = new MemoryFlagStore();
	const tokens = new MemoryTokenStore();
	const clock = { now: Date.parse("2026-10-04T00:00:00Z") };
	const box = options.box === false ? null : await secretBox(KEY);
	const sealer = await secretBox(KEY);
	const sent: Sent[] = [];
	let respond = options.respond ?? accepting;
	const transport: ModelTransport = {
		fetch: async (url, init) => {
			const headers: Record<string, string> = {};
			new Headers(init.headers).forEach((value, name) => {
				headers[name] = value;
			});
			const request = { url, method: init.method ?? "GET", headers };
			sent.push(request);
			return respond(request);
		},
		...(options.ai
			? {
					ai: {
						run: () => Promise.resolve({}),
						gateway: (id: string) => ({
							getUrl: (provider?: string) =>
								Promise.resolve(
									`https://gateway.ai.cloudflare.com/v1/account/${id}/${provider ?? ""}`,
								),
						}),
					},
				}
			: {}),
		...(options.gateway ? { gateway: { id: "evals" } } : {}),
	};
	let forgotten = 0;
	const flagsCache = {
		delete: () => {
			forgotten += 1;
			return Promise.resolve(true);
		},
	} as unknown as Cache;
	const call = async (
		method: string,
		path: string,
		body?: unknown,
		token: string | null = ADMIN,
	): Promise<Answer> => {
		const response = await handleApi(
			new Request(`https://example.com${path}`, {
				method,
				headers: {
					...(token === null ? {} : { authorization: `Bearer ${token}` }),
					"content-type": "application/json",
				},
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
			ENV,
			{
				tokens,
				flags,
				now: () => clock.now,
				flagsCache,
				evaluations: { box, transport, queued: true, dailyRuns: 10_000 },
			},
		);
		if (!response) throw new Error(`nothing answered ${method} ${path}`);
		const text = await response.text();
		return { status: response.status, body: text ? (JSON.parse(text) as Answer["body"]) : {} };
	};
	const issue = async (scopes: string[]) =>
		(await call("POST", "/v0/tokens", { label: "t", scopes })).body.token as string;

	/** A key as `LLMProviderKey.objects.create` makes one: kept, sealed, a second after the last. */
	const keyMade = async (made: Made = {}): Promise<StoredProviderKey> => {
		clock.now += 1000;
		const id = uuidT(clock.now);
		const config = made.config === undefined ? { api_key: "sk-test-key" } : made.config;
		const provider = made.provider ?? "openai";
		const key: StoredProviderKey = {
			id,
			provider,
			name: made.name ?? "My Key",
			state: made.state ?? "ok",
			error_message: made.error_message ?? null,
			encrypted_config: config === null ? null : await sealer.seal(config, keyBinding(id)),
			api_key_masked: maskKeyValue(config?.api_key ?? ""),
			azure_endpoint: provider === "azure_openai" ? (config?.azure_endpoint ?? null) : null,
			api_version: provider === "azure_openai" ? (config?.api_version ?? null) : null,
			base_url: provider === "openai_compatible" ? (config?.base_url ?? null) : null,
			created_at: clock.now,
			created_by: "admin",
			last_used_at: null,
			updated_at: clock.now,
		};
		await flags.putEvaluationDoc("llm_provider_key", key as unknown as EvaluationDoc);
		return key;
	};

	/** A judge as `Evaluation.objects.create` makes one, its model configuration pinned to a key. */
	const evaluationMade = async (made: {
		name: string;
		keyId: string | null;
		enabled?: boolean;
		deleted?: boolean;
	}): Promise<StoredEvaluation> => {
		clock.now += 1000;
		const enabled = made.enabled ?? true;
		const evaluation: StoredEvaluation = {
			id: uuidT(clock.now),
			name: made.name,
			description: "",
			directory_id: null,
			enabled,
			status: enabled ? "active" : "paused",
			status_reason: null,
			status_reason_detail: null,
			evaluation_type: "llm_judge",
			evaluation_config: { prompt: "Is this good?" },
			output_type: "boolean",
			output_config: {},
			conditions: [],
			target: "generation",
			target_config: {},
			model_configuration: { provider: "openai", model: "gpt-5-mini", provider_key_id: made.keyId },
			created_at: clock.now,
			updated_at: clock.now,
			created_by: "admin",
			deleted: made.deleted ?? false,
		};
		await flags.putEvaluationDoc("evaluation", evaluation as unknown as EvaluationDoc);
		return evaluation;
	};

	const stored = async (id: string) =>
		(await flags.evaluationDoc("llm_provider_key", id)) as unknown as StoredProviderKey | null;
	const opened = async (id: string) => {
		const key = await stored(id);
		if (!key?.encrypted_config) return null;
		return sealer.open<ProviderKeyConfig>(key.encrypted_config, keyBinding(id));
	};
	const evaluation = async (id: string) =>
		(await flags.evaluationDoc("evaluation", id)) as unknown as StoredEvaluation;
	const activeKey = async () =>
		(
			(await flags.evaluationDoc("evaluation_config", "config")) as {
				active_provider_key_id?: string | null;
			} | null
		)?.active_provider_key_id ?? null;
	const keys = async () => (await flags.evaluationDocs("llm_provider_key")).length;

	return {
		flags,
		call,
		issue,
		sent,
		clock,
		keyMade,
		evaluationMade,
		stored,
		opened,
		evaluation,
		activeKey,
		keys,
		forgotten: () => forgotten,
		answer: (responder: Responder) => {
			respond = responder;
		},
	};
}

/** The key a project made, and a request the provider got. */
const KEYS = "/v0/llm_provider_keys";
const CHECKS = "/v0/llm_provider_key_validations";
const CONFIG = "/v0/evaluation_config";
const MODELS = "/v0/llm_models";

describe("TestProviderKeySerializer", () => {
	it("test_non_system_one_model_error_uses_model_field", async () => {
		const p = await project();
		const answer = await p.call("POST", KEYS, {
			provider: "openai",
			name: "Example key",
			api_key: "sk-example",
			system_one_model: "custom-model",
		});
		expect(answer.status).toBe(400);
		expect(answer.body.attr).toBe("system_one_model");
		expect(answer.body.attr).not.toBe("base_url");
	});
});

describe("TestLLMProviderKeyViewSet", () => {
	it("test_unauthenticated_user_cannot_access_provider_keys", async () => {
		const p = await project();
		expect((await p.call("GET", KEYS, undefined, null)).status).toBe(401);
	});

	it("test_can_create_provider_key (openai)", async () => {
		const p = await project();
		const answer = await p.call("POST", KEYS, {
			provider: "openai",
			name: "My Key",
			api_key: "sk-test-key-12345",
		});
		expect(answer.status).toBe(201);
		expect(await p.keys()).toBe(1);

		const key = await p.stored(answer.body.id as string);
		expect(key).toMatchObject({
			name: "My Key",
			provider: "openai",
			state: "ok",
			created_by: "admin",
		});
		expect(answer.body.api_key_masked).toBe("sk-t...2345");
		expect(answer.body).not.toHaveProperty("api_key");
		// The provider was asked, once, with that key: PostHog's patched check's call.
		expect(p.sent).toHaveLength(1);
		expect(p.sent[0]).toMatchObject({
			url: "https://api.openai.com/v1/models",
			headers: { authorization: "Bearer sk-test-key-12345" },
		});
	});

	it("test_can_create_provider_key_with_set_as_active", async () => {
		const p = await project();
		const answer = await p.call("POST", KEYS, {
			provider: "openai",
			name: "My Key",
			api_key: "sk-test-key-12345",
			set_as_active: true,
		});
		expect(answer.status).toBe(201);
		expect(await p.activeKey()).toBe(answer.body.id);
	});

	it("test_api_key_required_on_create", async () => {
		const p = await project();
		const answer = await p.call("POST", KEYS, { provider: "openai", name: "My Key" });
		expect(answer.status).toBe(400);
		expect(answer.body.attr).toBe("api_key");
	});

	it("test_invalid_api_key_format_rejected", async () => {
		const p = await project();
		const answer = await p.call("POST", KEYS, {
			provider: "openai",
			name: "My Key",
			api_key: "invalid-key",
		});
		expect(answer.status).toBe(400);
		expect(answer.body.attr).toBe("api_key");
		expect(p.sent).toEqual([]);
	});

	it("test_validation_failure_rejects_key", async () => {
		const p = await project({ respond: refusing });
		const answer = await p.call("POST", KEYS, {
			provider: "openai",
			name: "My Key",
			api_key: "sk-test-invalid",
		});
		expect(answer.status).toBe(400);
		expect(answer.body.detail).toContain("Invalid API key");
		expect(await p.keys()).toBe(0);
	});

	it("test_can_list_provider_keys", async () => {
		const p = await project();
		await p.keyMade({ name: "Key 1", config: { api_key: "sk-key1" } });
		await p.keyMade({ name: "Key 2", config: { api_key: "sk-key2" } });

		const answer = await p.call("GET", KEYS);
		expect(answer.status).toBe(200);
		const listed = answer.body.llm_provider_keys as Json[];
		expect(listed).toHaveLength(2);
		expect(listed.map((key) => key.name)).toEqual(expect.arrayContaining(["Key 1", "Key 2"]));
	});

	it.each([
		["long_key", "sk-test-key-12345", "sk-t...2345"],
		["short_key", "sk-short-key", "********"],
	])("test_can_retrieve_single_provider_key (%s)", async (_name, apiKey, mask) => {
		const p = await project();
		const key = await p.keyMade({ config: { api_key: apiKey } });

		const answer = await p.call("GET", `${KEYS}/${key.id}`);
		expect(answer.status).toBe(200);
		expect(answer.body.name).toBe("My Key");
		expect(answer.body.provider).toBe("openai");
		expect(answer.body.api_key_masked).toBe(mask);
	});

	it("test_can_update_provider_key_name", async () => {
		const p = await project();
		const key = await p.keyMade({ name: "Original Name" });

		const answer = await p.call("PATCH", `${KEYS}/${key.id}`, { name: "Updated Name" });
		expect(answer.status).toBe(200);
		expect((await p.stored(key.id))?.name).toBe("Updated Name");
	});

	it("test_can_update_provider_key_api_key", async () => {
		const p = await project();
		const key = await p.keyMade({ config: { api_key: "sk-old-key" } });

		const answer = await p.call("PATCH", `${KEYS}/${key.id}`, { api_key: "sk-new-key-12345" });
		expect(answer.status).toBe(200);
		expect((await p.opened(key.id))?.api_key).toBe("sk-new-key-12345");
		expect(p.sent).toHaveLength(1);
		expect(p.sent[0]?.headers.authorization).toBe("Bearer sk-new-key-12345");
	});

	it("test_can_update_fireworks_provider_key_api_key", async () => {
		const p = await project();
		const key = await p.keyMade({
			provider: "openai_compatible",
			name: "Fireworks Key",
			config: { api_key: "fw-old-key", base_url: FIREWORKS },
		});

		const answer = await p.call("PATCH", `${KEYS}/${key.id}`, { api_key: "fw-new-key-12345" });
		expect(answer.status).toBe(200);
		expect(await p.opened(key.id)).toEqual({ api_key: "fw-new-key-12345", base_url: FIREWORKS });
		expect(p.sent[0]).toMatchObject({
			url: `${FIREWORKS}/models`,
			headers: { authorization: "Bearer fw-new-key-12345" },
		});
	});

	it("test_can_delete_provider_key", async () => {
		const p = await project();
		const key = await p.keyMade();
		expect((await p.call("DELETE", `${KEYS}/${key.id}`)).status).toBe(204);
		expect(await p.keys()).toBe(0);
	});

	it("test_cannot_access_other_teams_provider_keys", async () => {
		const p = await project();
		const other = await project();
		const otherKey = await other.keyMade({
			name: "Other Team Key",
			config: { api_key: "sk-other-key" },
		});

		expect((await p.call("GET", `${KEYS}/${otherKey.id}`)).status).toBe(404);
		const listed = await p.call("GET", KEYS);
		expect(listed.status).toBe(200);
		expect(listed.body.llm_provider_keys).toEqual([]);
	});

	it("test_cannot_delete_other_teams_provider_keys", async () => {
		const p = await project();
		const other = await project();
		const otherKey = await other.keyMade({ name: "Other Team Key" });

		expect((await p.call("DELETE", `${KEYS}/${otherKey.id}`)).status).toBe(404);
		expect(await other.stored(otherKey.id)).not.toBeNull();
	});

	it("test_can_validate_existing_key", async () => {
		const p = await project();
		const key = await p.keyMade({ state: "unknown" });

		const answer = await p.call("POST", `${KEYS}/${key.id}/validate`);
		expect(answer.status).toBe(200);
		expect(answer.body.state).toBe("ok");
		expect((await p.stored(key.id))?.state).toBe("ok");
	});

	it("test_validate_updates_state_on_failure", async () => {
		const p = await project({ respond: refusing });
		const key = await p.keyMade({ state: "ok" });

		const answer = await p.call("POST", `${KEYS}/${key.id}/validate`);
		expect(answer.status).toBe(200);
		expect(answer.body.state).toBe("invalid");
		expect(answer.body.error_message).toBe("Invalid API key");
		expect(await p.stored(key.id)).toMatchObject({
			state: "invalid",
			error_message: "Invalid API key",
		});
	});

	it("test_validate_without_api_key_returns_error", async () => {
		const p = await project();
		const key = await p.keyMade({ state: "unknown", config: null });
		expect((await p.call("POST", `${KEYS}/${key.id}/validate`)).status).toBe(400);
		expect(p.sent).toEqual([]);
	});

	it("test_can_create_openrouter_provider_key", async () => {
		const p = await project();
		const answer = await p.call("POST", KEYS, {
			provider: "openrouter",
			name: "OpenRouter Key",
			api_key: "sk-or-v1-test-key-12345",
		});
		expect(answer.status).toBe(201);
		expect(await p.stored(answer.body.id as string)).toMatchObject({
			provider: "openrouter",
			state: "ok",
		});
		expect(p.sent).toEqual([
			expect.objectContaining({
				url: "https://openrouter.ai/api/v1/auth/key",
				headers: expect.objectContaining({ authorization: "Bearer sk-or-v1-test-key-12345" }),
			}),
		]);
	});

	it("test_openrouter_key_accepts_any_format", async () => {
		const p = await project();
		const answer = await p.call("POST", KEYS, {
			provider: "openrouter",
			name: "OpenRouter Key",
			api_key: "any-format-key",
		});
		expect(answer.status).toBe(201);
	});

	describe.each([
		["fireworks", "Fireworks", FIREWORKS, "fw-test-key-12345"],
		["together", "Together AI", TOGETHER, "together-test-key-12345"],
		["minimax", "MiniMax", MINIMAX, "minimax-test-key-12345"],
		["zeabur", "Zeabur AI Hub", ZEABUR, "sk-zeabur-test-key-12345"],
	])("%s, an OpenAI-compatible key at its base URL", (provider, name, baseUrl, apiKey) => {
		it(`test_can_create_${provider}_provider_key`, async () => {
			const p = await project();
			const answer = await p.call("POST", KEYS, {
				provider: "openai_compatible",
				name: `${name} Key`,
				api_key: apiKey,
				base_url: baseUrl,
			});
			expect(answer.status).toBe(201);
			expect(await p.stored(answer.body.id as string)).toMatchObject({
				provider: "openai_compatible",
				state: "ok",
				base_url: baseUrl,
			});
			expect(p.sent).toEqual([
				expect.objectContaining({
					url: `${baseUrl}/models`,
					headers: expect.objectContaining({ authorization: `Bearer ${apiKey}` }),
				}),
			]);
		});
	});

	it.each([
		["fireworks", FIREWORKS],
		["together", TOGETHER],
		["minimax", MINIMAX],
	])("test_%s_key_accepts_any_format", async (_provider, baseUrl) => {
		const p = await project();
		const answer = await p.call("POST", KEYS, {
			provider: "openai_compatible",
			name: "Key",
			api_key: "any-format-key",
			base_url: baseUrl,
		});
		expect(answer.status).toBe(201);
	});

	it("test_zeabur_key_rejects_invalid_format", async () => {
		const p = await project();
		const answer = await p.call("POST", KEYS, {
			provider: "openai_compatible",
			name: "Zeabur AI Hub Key",
			api_key: "no-prefix-key",
			base_url: ZEABUR,
		});
		expect(answer.status).toBe(400);
		expect(JSON.stringify(answer.body)).toContain("sk-");
		expect(p.sent).toEqual([]);
	});

	it("test_can_create_azure_openai_provider_key", async () => {
		const p = await project();
		const answer = await p.call("POST", KEYS, {
			provider: "azure_openai",
			name: "Azure Key",
			api_key: "azure-hex-123",
			azure_endpoint: "https://contoso.openai.azure.com/",
			api_version: "2024-10-21",
		});
		expect(answer.status).toBe(201);
		const id = answer.body.id as string;
		expect((await p.stored(id))?.provider).toBe("azure_openai");
		expect(await p.opened(id)).toEqual({
			api_key: "azure-hex-123",
			azure_endpoint: "https://contoso.openai.azure.com/",
			api_version: "2024-10-21",
		});
		expect(p.sent).toEqual([
			expect.objectContaining({
				url: "https://contoso.openai.azure.com/openai/deployments?api-version=2023-03-15-preview",
				headers: expect.objectContaining({ "api-key": "azure-hex-123" }),
			}),
		]);
	});

	it("test_create_azure_openai_without_endpoint_fails", async () => {
		const p = await project();
		const answer = await p.call("POST", KEYS, {
			provider: "azure_openai",
			name: "Azure Key",
			api_key: "azure-hex-123",
		});
		expect(answer.status).toBe(400);
		expect(answer.body.attr).toBe("azure_endpoint");
		// The serializer's refusal, before any request: not the provider check's own words.
		expect(answer.body.detail).toBe("Azure endpoint is required for Azure OpenAI.");
		expect(p.sent).toEqual([]);
	});

	it("test_create_azure_openai_with_non_azure_endpoint_fails", async () => {
		const p = await project();
		const answer = await p.call("POST", KEYS, {
			provider: "azure_openai",
			name: "Azure Key",
			api_key: "azure-hex-123",
			azure_endpoint: "https://evil.example.com/",
		});
		expect(answer.status).toBe(400);
		// The endpoint is the bad input, not the key.
		expect(answer.body.attr).toBe("azure_endpoint");
		expect(answer.body.detail).toBe(`${DISALLOWED_ENDPOINT_MESSAGE}.`);
		expect(p.sent).toEqual([]);
	});

	it("test_update_azure_config_without_api_key_resets_state", async () => {
		const p = await project();
		const key = await p.keyMade({
			provider: "azure_openai",
			name: "Azure Key",
			state: "ok",
			config: {
				api_key: "azure-hex-123",
				azure_endpoint: "https://old.openai.azure.com/",
				api_version: "2024-10-21",
			},
		});

		const answer = await p.call("PATCH", `${KEYS}/${key.id}`, {
			azure_endpoint: "https://new.openai.azure.com/",
		});
		expect(answer.status).toBe(200);
		expect(await p.stored(key.id)).toMatchObject({ state: "unknown", error_message: null });
		expect(await p.opened(key.id)).toMatchObject({
			azure_endpoint: "https://new.openai.azure.com/",
			api_key: "azure-hex-123",
		});
	});

	it("test_validate_azure_key_reuses_encrypted_config", async () => {
		const p = await project();
		const key = await p.keyMade({
			provider: "azure_openai",
			name: "Azure Key",
			state: "unknown",
			config: {
				api_key: "azure-hex-123",
				azure_endpoint: "https://contoso.openai.azure.com/",
				api_version: "2024-10-21",
			},
		});

		expect((await p.call("POST", `${KEYS}/${key.id}/validate`)).status).toBe(200);
		expect(p.sent).toEqual([
			expect.objectContaining({
				url: "https://contoso.openai.azure.com/openai/deployments?api-version=2023-03-15-preview",
				headers: expect.objectContaining({ "api-key": "azure-hex-123" }),
			}),
		]);
	});

	it("test_update_azure_api_key_with_new_config_persists_both", async () => {
		const p = await project();
		const key = await p.keyMade({
			provider: "azure_openai",
			name: "Azure Key",
			config: {
				api_key: "old-key",
				azure_endpoint: "https://old.openai.azure.com/",
				api_version: "2024-10-21",
			},
		});

		const answer = await p.call("PATCH", `${KEYS}/${key.id}`, {
			api_key: "new-key",
			azure_endpoint: "https://new.openai.azure.com/",
		});
		expect(answer.status).toBe(200);
		expect(await p.opened(key.id)).toEqual({
			api_key: "new-key",
			azure_endpoint: "https://new.openai.azure.com/",
			// Not given: the default, which is what the key had.
			api_version: "2024-10-21",
		});
	});

	it("test_create_azure_openai_persists_default_api_version_when_omitted", async () => {
		const p = await project();
		const answer = await p.call("POST", KEYS, {
			provider: "azure_openai",
			name: "Azure Key",
			api_key: "azure-hex-123",
			azure_endpoint: "https://contoso.openai.azure.com/",
		});
		expect(answer.status).toBe(201);
		expect((await p.opened(answer.body.id as string))?.api_version).toBe(AZURE_DEFAULT_API_VERSION);
		expect(answer.body.api_version_display).toBe(AZURE_DEFAULT_API_VERSION);
	});

	it("test_update_azure_endpoint_only_persists_default_api_version_when_missing", async () => {
		const p = await project();
		const key = await p.keyMade({
			provider: "azure_openai",
			name: "Azure Key",
			config: { api_key: "azure-hex-123", azure_endpoint: "https://old.openai.azure.com/" },
		});

		const answer = await p.call("PATCH", `${KEYS}/${key.id}`, {
			azure_endpoint: "https://new.openai.azure.com/",
		});
		expect(answer.status).toBe(200);
		expect(await p.opened(key.id)).toMatchObject({
			azure_endpoint: "https://new.openai.azure.com/",
			api_version: AZURE_DEFAULT_API_VERSION,
		});
	});

	it("test_can_create_openai_compatible_provider_key", async () => {
		const p = await project();
		const answer = await p.call("POST", KEYS, {
			provider: "openai_compatible",
			name: "Melious",
			api_key: "custom-key-123",
			base_url: "https://8.8.8.8/v1",
		});
		expect(answer.status).toBe(201);
		expect(answer.body.base_url_display).toBe("https://8.8.8.8/v1");
		const id = answer.body.id as string;
		expect((await p.stored(id))?.provider).toBe("openai_compatible");
		expect(await p.opened(id)).toEqual({
			api_key: "custom-key-123",
			base_url: "https://8.8.8.8/v1",
		});
		expect(p.sent).toEqual([
			expect.objectContaining({
				url: "https://8.8.8.8/v1/models",
				headers: expect.objectContaining({ authorization: "Bearer custom-key-123" }),
			}),
		]);
	});

	it("test_create_openai_compatible_without_base_url_fails", async () => {
		const p = await project();
		const answer = await p.call("POST", KEYS, {
			provider: "openai_compatible",
			name: "Melious",
			api_key: "custom-key-123",
		});
		expect(answer.status).toBe(400);
		expect(answer.body.attr).toBe("base_url");
		expect(answer.body.detail).toBe("Base URL is required for OpenAI-compatible providers.");
		expect(p.sent).toEqual([]);
	});

	it.each([
		["http_scheme", "http://8.8.8.8/v1"],
		["private_ip", "https://10.0.0.1/v1"],
		["cloud_metadata", "https://169.254.169.254/latest"],
	])(
		"test_create_openai_compatible_with_disallowed_base_url_fails (%s)",
		async (_name, baseUrl) => {
			const p = await project();
			const answer = await p.call("POST", KEYS, {
				provider: "openai_compatible",
				name: "Melious",
				api_key: "custom-key-123",
				base_url: baseUrl,
			});
			expect(answer.status).toBe(400);
			// On the URL's field, so the form marks the URL.
			expect(answer.body.attr).toBe("base_url");
			expect(answer.body.detail).toBe(`${DISALLOWED_BASE_URL_MESSAGE}.`);
			expect(p.sent).toEqual([]);
		},
	);

	it("test_update_openai_compatible_base_url_without_api_key_is_rejected", async () => {
		const p = await project();
		const key = await p.keyMade({
			provider: "openai_compatible",
			name: "Melious",
			config: { api_key: "custom-key-123", base_url: "https://8.8.8.8/v1" },
		});

		const answer = await p.call("PATCH", `${KEYS}/${key.id}`, { base_url: "https://1.1.1.1/v1" });
		expect(answer.status).toBe(400);
		expect(answer.body.attr).toBe("api_key");
		// Still pointed where the key was issued for: moved, it would go to that host next.
		expect(await p.opened(key.id)).toEqual({
			api_key: "custom-key-123",
			base_url: "https://8.8.8.8/v1",
		});
		expect((await p.stored(key.id))?.state).toBe("ok");
	});

	const gatewayKey = (p: Awaited<ReturnType<typeof project>>) =>
		p.keyMade({
			provider: "openai_compatible",
			name: "My gateway",
			config: { api_key: "custom-key-123", base_url: "https://8.8.8.8/v1" },
		});

	it("test_rename_openai_compatible_key_without_api_key_is_allowed", async () => {
		const p = await project();
		const key = await gatewayKey(p);

		const answer = await p.call("PATCH", `${KEYS}/${key.id}`, { name: "Renamed gateway" });
		expect(answer.status).toBe(200);
		expect(await p.stored(key.id)).toMatchObject({
			name: "Renamed gateway",
			base_url: "https://8.8.8.8/v1",
			state: "ok",
		});
	});

	it("test_provider_cannot_be_changed_after_creation", async () => {
		const p = await project();
		const key = await gatewayKey(p);

		const answer = await p.call("PATCH", `${KEYS}/${key.id}`, { provider: "openai" });
		expect(answer.status).toBe(400);
		expect(answer.body.attr).toBe("provider");
		expect(await p.stored(key.id)).toMatchObject({
			provider: "openai_compatible",
			base_url: "https://8.8.8.8/v1",
		});
	});

	it("test_create_openai_compatible_strips_credentials_from_base_url", async () => {
		// The base URL is shown to anyone who may read the key, while the key is masked.
		const p = await project();
		const answer = await p.call("POST", KEYS, {
			provider: "openai_compatible",
			name: "My gateway",
			api_key: "custom-key-123",
			base_url: "https://user:secret@8.8.8.8/v1",
		});
		expect(answer.status).toBe(201);
		expect((await p.opened(answer.body.id as string))?.base_url).toBe("https://8.8.8.8/v1");
		expect(answer.body.base_url_display).not.toContain("secret");
	});

	it("test_update_openai_compatible_base_url_with_api_key_validates_against_new_url", async () => {
		const p = await project();
		const key = await p.keyMade({
			provider: "openai_compatible",
			name: "Melious",
			config: { api_key: "old-key", base_url: "https://8.8.8.8/v1" },
		});

		const answer = await p.call("PATCH", `${KEYS}/${key.id}`, {
			base_url: "https://1.1.1.1/v1",
			api_key: "new-key",
		});
		expect(answer.status).toBe(200);
		expect(await p.opened(key.id)).toEqual({ api_key: "new-key", base_url: "https://1.1.1.1/v1" });
		expect(p.sent).toEqual([
			expect.objectContaining({
				url: "https://1.1.1.1/v1/models",
				headers: expect.objectContaining({ authorization: "Bearer new-key" }),
			}),
		]);
	});

	it("test_update_openai_compatible_api_key_keeps_existing_base_url", async () => {
		const p = await project();
		const key = await p.keyMade({
			provider: "openai_compatible",
			name: "Melious",
			config: { api_key: "old-key", base_url: "https://8.8.8.8/v1" },
		});

		const answer = await p.call("PATCH", `${KEYS}/${key.id}`, { api_key: "new-key" });
		expect(answer.status).toBe(200);
		expect(await p.opened(key.id)).toEqual({ api_key: "new-key", base_url: "https://8.8.8.8/v1" });
		expect(p.sent[0]?.url).toBe("https://8.8.8.8/v1/models");
	});

	it("test_validate_openai_compatible_key_reuses_encrypted_config", async () => {
		const p = await project();
		const key = await p.keyMade({
			provider: "openai_compatible",
			name: "Melious",
			state: "unknown",
			config: { api_key: "custom-key-123", base_url: "https://8.8.8.8/v1" },
		});

		expect((await p.call("POST", `${KEYS}/${key.id}/validate`)).status).toBe(200);
		expect(p.sent).toEqual([
			expect.objectContaining({
				url: "https://8.8.8.8/v1/models",
				headers: expect.objectContaining({ authorization: "Bearer custom-key-123" }),
			}),
		]);
	});

	it("test_base_url_for_other_provider_is_dropped", async () => {
		const p = await project();
		const answer = await p.call("POST", KEYS, {
			provider: "openai",
			name: "OpenAI Key",
			api_key: "sk-test-123",
			base_url: "https://8.8.8.8/v1",
		});
		expect(answer.status).toBe(201);
		expect(await p.opened(answer.body.id as string)).toEqual({ api_key: "sk-test-123" });
		expect(answer.body.base_url_display).toBeNull();
		expect(p.sent[0]?.url).toBe("https://api.openai.com/v1/models");
	});

	it("test_keys_ordered_by_created_at_descending", async () => {
		const p = await project();
		const first = await p.keyMade({ name: "First Key", config: { api_key: "sk-key1" } });
		const second = await p.keyMade({ name: "Second Key", config: { api_key: "sk-key2" } });

		const listed = (await p.call("GET", KEYS)).body.llm_provider_keys as Json[];
		expect(listed.map((key) => key.id)).toEqual([second.id, first.id]);
	});
});

describe("TestLLMProviderKeyValidationViewSet", () => {
	it("test_unauthenticated_user_cannot_validate", async () => {
		const p = await project();
		expect((await p.call("POST", CHECKS, { api_key: "sk-test" }, null)).status).toBe(401);
	});

	it("test_can_pre_validate_api_key", async () => {
		const p = await project();
		const answer = await p.call("POST", CHECKS, { api_key: "sk-test-key" });
		expect(answer.status).toBe(200);
		expect(answer.body.state).toBe("ok");
		expect(answer.body.error_message).toBeNull();
		expect(p.sent).toEqual([
			expect.objectContaining({
				url: "https://api.openai.com/v1/models",
				headers: expect.objectContaining({ authorization: "Bearer sk-test-key" }),
			}),
		]);
		expect(await p.keys()).toBe(0);
	});

	it("test_pre_validate_returns_error_state", async () => {
		const p = await project({ respond: refusing });
		const answer = await p.call("POST", CHECKS, { api_key: "sk-invalid-key" });
		expect(answer.status).toBe(200);
		expect(answer.body.state).toBe("invalid");
		expect(answer.body.error_message).toBe("Invalid API key");
	});

	it("test_can_pre_validate_openrouter_key", async () => {
		const p = await project();
		const answer = await p.call("POST", CHECKS, {
			api_key: "sk-or-v1-test-key",
			provider: "openrouter",
		});
		expect(answer.status).toBe(200);
		expect(answer.body.state).toBe("ok");
		expect(p.sent[0]?.url).toBe("https://openrouter.ai/api/v1/auth/key");
	});

	it.each([
		["fireworks", FIREWORKS, "fw-test-key"],
		["together", TOGETHER, "together-test-key"],
		["minimax", MINIMAX, "minimax-test-key"],
		["zeabur", ZEABUR, "sk-zeabur-test-key"],
	])("test_can_pre_validate_%s_key", async (_provider, baseUrl, apiKey) => {
		const p = await project();
		const answer = await p.call("POST", CHECKS, {
			api_key: apiKey,
			provider: "openai_compatible",
			base_url: baseUrl,
		});
		expect(answer.status).toBe(200);
		expect(answer.body.state).toBe("ok");
		expect(p.sent).toEqual([
			expect.objectContaining({
				url: `${baseUrl}/models`,
				headers: expect.objectContaining({ authorization: `Bearer ${apiKey}` }),
			}),
		]);
	});

	it("test_can_pre_validate_openai_compatible_key", async () => {
		const p = await project();
		const answer = await p.call("POST", CHECKS, {
			api_key: "custom-key-123",
			provider: "openai_compatible",
			base_url: "https://8.8.8.8/v1",
		});
		expect(answer.status).toBe(200);
		expect(answer.body.state).toBe("ok");
		expect(p.sent[0]?.url).toBe("https://8.8.8.8/v1/models");
	});

	it("test_pre_validate_openai_compatible_attributes_base_url_errors", async () => {
		const p = await project();
		const answer = await p.call("POST", CHECKS, {
			api_key: "custom-key-123",
			provider: "openai_compatible",
		});
		expect(answer.status).toBe(200);
		expect(answer.body.state).toBe("invalid");
		expect(answer.body.error_message).toBe("Base URL is required");
		expect(answer.body.error_field).toBe("base_url");
	});

	it("test_pre_validate_requires_api_key", async () => {
		const p = await project();
		expect((await p.call("POST", CHECKS, {})).status).toBe(400);
	});
});

describe("TestLLMProviderKeyDependentConfigs", () => {
	it("test_dependent_configs_returns_evaluations_using_key", async () => {
		const p = await project();
		const key = await p.keyMade();
		const evaluation = await p.evaluationMade({ name: "Test Evaluation", keyId: key.id });

		const answer = await p.call("GET", `${KEYS}/${key.id}/dependent_configs`);
		expect(answer.status).toBe(200);
		expect(answer.body.evaluations).toEqual([{ id: evaluation.id, name: "Test Evaluation" }]);
	});

	it("test_dependent_configs_excludes_deleted_evaluations", async () => {
		const p = await project();
		const key = await p.keyMade();
		await p.evaluationMade({ name: "Deleted Evaluation", keyId: key.id, deleted: true });

		const answer = await p.call("GET", `${KEYS}/${key.id}/dependent_configs`);
		expect(answer.status).toBe(200);
		expect(answer.body.evaluations).toEqual([]);
	});

	it("test_dependent_configs_returns_alternative_keys_for_same_provider", async () => {
		const p = await project();
		const key1 = await p.keyMade({ name: "Key 1", config: { api_key: "sk-key1" } });
		const key2 = await p.keyMade({ name: "Key 2", config: { api_key: "sk-key2" } });
		await p.keyMade({
			provider: "anthropic",
			name: "Anthropic Key",
			config: { api_key: "sk-ant-key" },
		});

		const answer = await p.call("GET", `${KEYS}/${key1.id}/dependent_configs`);
		expect(answer.status).toBe(200);
		expect(answer.body.alternative_keys).toEqual([
			{ id: key2.id, name: "Key 2", provider: "openai" },
		]);
	});

	it("test_dependent_configs_excludes_invalid_alternative_keys", async () => {
		const p = await project();
		const key1 = await p.keyMade({ name: "Key 1", config: { api_key: "sk-key1" } });
		await p.keyMade({ name: "Invalid Key", state: "invalid", config: { api_key: "sk-invalid" } });

		const answer = await p.call("GET", `${KEYS}/${key1.id}/dependent_configs`);
		expect(answer.status).toBe(200);
		expect(answer.body.alternative_keys).toEqual([]);
	});

	it("test_delete_with_replacement_updates_model_configs", async () => {
		const p = await project();
		const key1 = await p.keyMade({ name: "Key 1", config: { api_key: "sk-key1" } });
		const key2 = await p.keyMade({ name: "Key 2", config: { api_key: "sk-key2" } });
		const evaluation = await p.evaluationMade({ name: "Pinned", keyId: key1.id });

		const answer = await p.call("DELETE", `${KEYS}/${key1.id}?replacement_key_id=${key2.id}`);
		expect(answer.status).toBe(204);
		expect((await p.evaluation(evaluation.id)).model_configuration?.provider_key_id).toBe(key2.id);
		expect(await p.stored(key1.id)).toBeNull();
	});

	it("test_delete_active_key_with_replacement_switches_active_key", async () => {
		const p = await project();
		const key1 = await p.keyMade({ name: "Key 1", config: { api_key: "sk-key1" } });
		const key2 = await p.keyMade({ name: "Key 2", config: { api_key: "sk-key2" } });
		expect((await p.call("PATCH", CONFIG, { active_provider_key: key1.id })).status).toBe(200);

		const answer = await p.call("DELETE", `${KEYS}/${key1.id}?replacement_key_id=${key2.id}`);
		expect(answer.status).toBe(204);
		expect(await p.activeKey()).toBe(key2.id);
	});

	it("test_delete_non_active_key_with_replacement_keeps_active_key", async () => {
		const p = await project();
		const active = await p.keyMade({ name: "Active", config: { api_key: "sk-active" } });
		const key1 = await p.keyMade({ name: "Key 1", config: { api_key: "sk-key1" } });
		const key2 = await p.keyMade({ name: "Key 2", config: { api_key: "sk-key2" } });
		await p.call("PATCH", CONFIG, { active_provider_key: active.id });

		const answer = await p.call("DELETE", `${KEYS}/${key1.id}?replacement_key_id=${key2.id}`);
		expect(answer.status).toBe(204);
		expect(await p.activeKey()).toBe(active.id);
	});

	it("test_delete_active_key_switches_even_when_replacement_unhealthy", async () => {
		const p = await project();
		const key1 = await p.keyMade({ name: "Key 1", config: { api_key: "sk-key1" } });
		const key2 = await p.keyMade({
			name: "Key 2",
			state: "invalid",
			config: { api_key: "sk-key2" },
		});
		await p.call("PATCH", CONFIG, { active_provider_key: key1.id });

		const answer = await p.call("DELETE", `${KEYS}/${key1.id}?replacement_key_id=${key2.id}`);
		expect(answer.status).toBe(204);
		// The caller chose it: an unhealthy key says precisely what fails, where none would say
		// only that a key is required.
		expect(await p.activeKey()).toBe(key2.id);
	});

	it("test_delete_without_replacement_disables_evaluations", async () => {
		const p = await project();
		const key = await p.keyMade({ config: { api_key: "sk-key" } });
		const made = await p.evaluationMade({ name: "Test Evaluation", keyId: key.id, enabled: true });

		const answer = await p.call("DELETE", `${KEYS}/${key.id}`);
		expect(answer.status).toBe(204);
		const evaluation = await p.evaluation(made.id);
		expect(evaluation.model_configuration?.provider_key_id).toBeNull();
		expect(evaluation.enabled).toBe(false);
		expect(evaluation.status).toBe("error");
		expect(evaluation.status_reason).toBe("provider_key_deleted");
	});

	it("test_delete_without_replacement_preserves_paused_evaluations", async () => {
		// The owner's pause outranks the error a deleted key would raise on something already off.
		const p = await project();
		const key = await p.keyMade({ config: { api_key: "sk-key" } });
		const paused = await p.evaluationMade({ name: "Paused", keyId: key.id, enabled: false });
		expect(paused.status).toBe("paused");

		expect((await p.call("DELETE", `${KEYS}/${key.id}`)).status).toBe(204);
		const evaluation = await p.evaluation(paused.id);
		expect(evaluation.status).toBe("paused");
		expect(evaluation.status_reason).toBeNull();
	});

	it("test_delete_with_mismatched_provider_replacement_fails", async () => {
		const p = await project();
		const openaiKey = await p.keyMade({ name: "OpenAI Key", config: { api_key: "sk-openai" } });
		const anthropicKey = await p.keyMade({
			provider: "anthropic",
			name: "Anthropic Key",
			config: { api_key: "sk-ant-key" },
		});

		const answer = await p.call(
			"DELETE",
			`${KEYS}/${openaiKey.id}?replacement_key_id=${anthropicKey.id}`,
		);
		expect(answer.status).toBe(400);
		expect(answer.body.detail).toContain("same provider");
		expect(await p.stored(openaiKey.id)).not.toBeNull();
	});

	it("test_delete_with_nonexistent_replacement_fails", async () => {
		const p = await project();
		const key = await p.keyMade({ config: { api_key: "sk-key" } });

		const answer = await p.call(
			"DELETE",
			`${KEYS}/${key.id}?replacement_key_id=00000000-0000-0000-0000-000000000000`,
		);
		expect(answer.status).toBe(400);
		expect(answer.body.detail).toContain("not found");
		expect(await p.stored(key.id)).not.toBeNull();
	});

	it("test_delete_with_self_as_replacement_fails", async () => {
		const p = await project();
		const key = await p.keyMade({ config: { api_key: "sk-key" } });
		const evaluation = await p.evaluationMade({ name: "Pinned", keyId: key.id });

		const answer = await p.call("DELETE", `${KEYS}/${key.id}?replacement_key_id=${key.id}`);
		expect(answer.status).toBe(400);
		expect(answer.body.detail).toContain("key being deleted");
		expect(await p.stored(key.id)).not.toBeNull();
		expect((await p.evaluation(evaluation.id)).model_configuration?.provider_key_id).toBe(key.id);
	});

	it("test_delete_with_other_teams_replacement_key_fails", async () => {
		const p = await project();
		const other = await project();
		const key = await p.keyMade({ config: { api_key: "sk-key" } });
		const otherKey = await other.keyMade({
			name: "Other Team Key",
			config: { api_key: "sk-other" },
		});

		const answer = await p.call("DELETE", `${KEYS}/${key.id}?replacement_key_id=${otherKey.id}`);
		expect(answer.status).toBe(400);
		expect(await p.stored(key.id)).not.toBeNull();
	});
});

describe("TestLLMProviderKeyScopedTokenAccess", () => {
	it.each([
		["write_scope", ["llm_provider_key:write"], 200],
		["read_scope_only", ["llm_provider_key:read"], 403],
		["unrelated_scope", ["feature_flag:write"], 403],
	])("test_validate_requires_write_scope (%s)", async (_name, scopes, status) => {
		const p = await project();
		const key = await p.keyMade({ state: "unknown" });
		const token = await p.issue(scopes);
		expect((await p.call("POST", `${KEYS}/${key.id}/validate`, undefined, token)).status).toBe(
			status,
		);
	});

	it.each([
		["read_scope", ["llm_provider_key:read"], 200],
		["write_scope", ["llm_provider_key:write"], 200],
		["unrelated_scope", ["feature_flag:read"], 403],
	])("test_dependent_configs_requires_read_scope (%s)", async (_name, scopes, status) => {
		const p = await project();
		const key = await p.keyMade({ state: "unknown" });
		const token = await p.issue(scopes);
		expect(
			(await p.call("GET", `${KEYS}/${key.id}/dependent_configs`, undefined, token)).status,
		).toBe(status);
	});
});

/**
 * PostHog's evaluation access on key routes (`_require_evaluation_write_access`,
 * `_require_write_access_to_evaluations`), as scopes: a key route that would
 * change what evaluations run with — making a key the active one, deleting the
 * active key or one evaluations are pinned to — needs `evaluation:write` too.
 * PostHog's per-evaluation denial has no counterpart, so both rows of
 * `test_cannot_delete_active_key_pinned_to_denied_evaluation` are a token
 * without `evaluation:write`.
 */
describe("TestLLMProviderKeyEvaluationAccess, as scopes", () => {
	const KEYS_ONLY = ["llm_provider_key:write"];

	it("test_cannot_create_active_provider_key_without_evaluation_access", async () => {
		const p = await project();
		const token = await p.issue(KEYS_ONLY);
		const answer = await p.call(
			"POST",
			KEYS,
			{ provider: "openai", name: "My Key", api_key: "sk-test-key-12345", set_as_active: true },
			token,
		);
		expect(answer.status).toBe(403);
		expect(answer.body.code).toBe("missing_scope");
		expect(await p.keys()).toBe(0);
		expect(await p.activeKey()).toBeNull();
		// Without `set_as_active`, the key's own scope is enough.
		const plain = await p.call(
			"POST",
			KEYS,
			{ provider: "openai", name: "My Key", api_key: "sk-test-key-12345" },
			token,
		);
		expect(plain.status).toBe(201);
	});

	it("test_cannot_replace_active_key_without_evaluation_access", async () => {
		const p = await project();
		const active = await p.keyMade({ name: "Active Key", config: { api_key: "sk-active" } });
		const replacement = await p.keyMade({
			name: "Replacement Key",
			config: { api_key: "sk-replacement" },
		});
		await p.call("PATCH", CONFIG, { active_provider_key: active.id });
		const token = await p.issue(KEYS_ONLY);

		const answer = await p.call(
			"DELETE",
			`${KEYS}/${active.id}?replacement_key_id=${replacement.id}`,
			undefined,
			token,
		);
		expect(answer.status).toBe(403);
		expect(await p.activeKey()).toBe(active.id);
		expect(await p.stored(active.id)).not.toBeNull();
	});

	it.each([
		["without_replacement", false],
		["with_replacement", true],
	])(
		"test_cannot_delete_active_key_pinned_to_denied_evaluation (%s)",
		async (_name, useReplacement) => {
			const p = await project();
			const active = await p.keyMade({ name: "Active Key", config: { api_key: "sk-active" } });
			const replacement = await p.keyMade({
				name: "Replacement Key",
				config: { api_key: "sk-replacement" },
			});
			const pinned = await p.evaluationMade({ name: "Restricted Evaluation", keyId: active.id });
			await p.call("PATCH", CONFIG, { active_provider_key: active.id });
			const token = await p.issue([...KEYS_ONLY, "evaluation:read"]);
			const url = useReplacement
				? `${KEYS}/${active.id}?replacement_key_id=${replacement.id}`
				: `${KEYS}/${active.id}`;

			expect((await p.call("DELETE", url, undefined, token)).status).toBe(403);
			const kept = await p.evaluation(pinned.id);
			expect(kept.model_configuration?.provider_key_id).toBe(active.id);
			expect(kept.status).toBe("active");
			expect(await p.activeKey()).toBe(active.id);
			expect(await p.stored(active.id)).not.toBeNull();
		},
	);

	it("test_cannot_replace_key_pinned_to_denied_evaluation", async () => {
		const p = await project();
		const pinnedKey = await p.keyMade({ name: "Pinned Key", config: { api_key: "sk-pinned" } });
		const replacement = await p.keyMade({
			name: "Replacement Key",
			config: { api_key: "sk-replacement" },
		});
		const pinned = await p.evaluationMade({ name: "Restricted Evaluation", keyId: pinnedKey.id });
		const token = await p.issue(KEYS_ONLY);

		const answer = await p.call(
			"DELETE",
			`${KEYS}/${pinnedKey.id}?replacement_key_id=${replacement.id}`,
			undefined,
			token,
		);
		expect(answer.status).toBe(403);
		expect((await p.evaluation(pinned.id)).model_configuration?.provider_key_id).toBe(pinnedKey.id);
		expect(await p.stored(pinnedKey.id)).not.toBeNull();
	});

	it("deletes a key nothing runs on with the key's own scope, and any with evaluation:write too (Plovent's own)", async () => {
		const p = await project();
		const loose = await p.keyMade({ name: "Loose" });
		const pinnedKey = await p.keyMade({ name: "Pinned" });
		await p.evaluationMade({ name: "Runs on it", keyId: pinnedKey.id });
		expect(
			(await p.call("DELETE", `${KEYS}/${loose.id}`, undefined, await p.issue(KEYS_ONLY))).status,
		).toBe(204);
		const both = await p.issue([...KEYS_ONLY, "evaluation:write"]);
		expect((await p.call("DELETE", `${KEYS}/${pinnedKey.id}`, undefined, both)).status).toBe(204);
	});
});

describe("TestEvaluationConfigViewSet", () => {
	it("test_unauthenticated_user_cannot_access_config", async () => {
		const p = await project();
		expect((await p.call("GET", CONFIG, undefined, null)).status).toBe(401);
	});

	it("test_can_get_evaluation_config", async () => {
		const p = await project();
		const answer = await p.call("GET", CONFIG);
		expect(answer.status).toBe(200);
		expect(answer.body).toHaveProperty("active_provider_key", null);
		expect(answer.body).toHaveProperty("created_at");
		expect(answer.body).toHaveProperty("updated_at");
	});

	it("test_get_creates_config_if_missing", async () => {
		const p = await project();
		expect(await p.flags.evaluationDocs("evaluation_config")).toHaveLength(0);
		expect((await p.call("GET", CONFIG)).status).toBe(200);
		expect(await p.flags.evaluationDocs("evaluation_config")).toHaveLength(1);
	});

	it("test_get_returns_existing_config", async () => {
		const p = await project();
		const existing = { id: "config", active_provider_key_id: null, created_at: 1, updated_at: 1 };
		await p.flags.putEvaluationDoc("evaluation_config", existing);

		const answer = await p.call("GET", CONFIG);
		expect(answer.status).toBe(200);
		expect(await p.flags.evaluationDocs("evaluation_config")).toEqual([existing]);
		expect(answer.body.created_at).toBe("1970-01-01T00:00:00.001Z");
	});

	it("test_can_set_active_key", async () => {
		const p = await project();
		const key = await p.keyMade({ config: { api_key: "sk-test" } });

		const answer = await p.call("PATCH", CONFIG, { active_provider_key: key.id });
		expect(answer.status).toBe(200);
		expect((answer.body.active_provider_key as Json).id).toBe(key.id);
		expect(await p.activeKey()).toBe(key.id);
	});

	it("test_cannot_set_invalid_key_as_active", async () => {
		const p = await project();
		const key = await p.keyMade({
			name: "Invalid Key",
			state: "invalid",
			error_message: "Invalid API key",
			config: { api_key: "sk-invalid" },
		});

		const answer = await p.call("PATCH", CONFIG, { active_provider_key: key.id });
		expect(answer.status).toBe(400);
		expect(answer.body.detail?.toLowerCase()).toContain("invalid");
	});

	it("test_cannot_set_unknown_key_as_active", async () => {
		const p = await project();
		const key = await p.keyMade({ name: "Unknown State Key", state: "unknown" });

		const answer = await p.call("PATCH", CONFIG, { active_provider_key: key.id });
		expect(answer.status).toBe(400);
		expect(answer.body.detail?.toLowerCase()).toContain("validate");
	});

	it("test_cannot_set_nonexistent_key_as_active", async () => {
		const p = await project();
		const answer = await p.call("PATCH", CONFIG, { active_provider_key: crypto.randomUUID() });
		expect(answer.status).toBe(404);
	});

	it("test_cannot_set_other_teams_key_as_active", async () => {
		const p = await project();
		const other = await project();
		const otherKey = await other.keyMade({
			name: "Other Team Key",
			config: { api_key: "sk-other" },
		});

		expect((await p.call("PATCH", CONFIG, { active_provider_key: otherKey.id })).status).toBe(404);
	});

	it("test_set_active_key_requires_key_id", async () => {
		const p = await project();
		const answer = await p.call("PATCH", CONFIG, {});
		expect(answer.status).toBe(400);
		expect(answer.body.attr).toBe("active_provider_key");
		expect(answer.body.code).toBe("required");
	});

	it("test_can_change_active_key", async () => {
		const p = await project();
		const key1 = await p.keyMade({ name: "Key 1", config: { api_key: "sk-key1" } });
		const key2 = await p.keyMade({ name: "Key 2", config: { api_key: "sk-key2" } });

		let answer = await p.call("PATCH", CONFIG, { active_provider_key: key1.id });
		expect(answer.status).toBe(200);
		expect((answer.body.active_provider_key as Json).id).toBe(key1.id);

		answer = await p.call("PATCH", CONFIG, { active_provider_key: key2.id });
		expect(answer.status).toBe(200);
		expect((answer.body.active_provider_key as Json).id).toBe(key2.id);
		expect(await p.activeKey()).toBe(key2.id);
	});

	it("test_active_key_serialized_with_details", async () => {
		const p = await project();
		const key = await p.keyMade({
			name: "My Production Key",
			config: { api_key: "sk-prod-12345" },
		});
		await p.call("PATCH", CONFIG, { active_provider_key: key.id });

		const answer = await p.call("GET", CONFIG);
		expect(answer.status).toBe(200);
		const active = answer.body.active_provider_key as Json;
		expect(active).toMatchObject({
			id: key.id,
			name: "My Production Key",
			provider: "openai",
			state: "ok",
		});
		expect(active).toHaveProperty("api_key_masked");
	});

	it("test_evaluation_restrictions_only_allow_read_only_shared_model_config", async () => {
		const p = await project();
		const key = await p.keyMade({ name: "Team Key", config: { api_key: "sk-test" } });
		const reader = await p.issue(["evaluation:read"]);

		expect((await p.call("GET", CONFIG, undefined, reader)).status).toBe(200);
		expect((await p.call("PATCH", CONFIG, { active_provider_key: key.id }, reader)).status).toBe(
			403,
		);
		expect(await p.activeKey()).toBeNull();
	});
});

describe("TestLLMModelsViewSet", () => {
	it("test_lists_every_supported_provider_when_provider_is_omitted", async () => {
		const p = await project({ ai: true, gateway: true });
		const answer = await p.call("GET", MODELS);

		expect(answer.status).toBe(200);
		const providers = answer.body.providers as { provider: string; model_count: number }[];
		const models = answer.body.models as { provider: string }[];
		expect(providers.map((entry) => entry.provider)).toEqual([...PROVIDERS]);
		// What a caller reads to decide whether a provider is worth asking: it agrees with `models`.
		expect(models.every((model) => (PROVIDERS as readonly string[]).includes(model.provider))).toBe(
			true,
		);
		for (const entry of providers)
			expect(models.filter((model) => model.provider === entry.provider)).toHaveLength(
				entry.model_count,
			);
	});

	it("test_provider_summary_flags_providers_whose_models_need_a_key", async () => {
		const p = await project();
		const body = (await p.call("GET", MODELS)).body;
		const providers = body.providers as { provider: string; requires_provider_key: boolean }[];
		const models = body.models as { provider: string }[];

		const needsKey = new Set(
			providers.filter((entry) => entry.requires_provider_key).map((entry) => entry.provider),
		);
		expect(needsKey.size).toBeGreaterThan(0);
		// A flagged provider lists nothing until a key is given: what the flag says.
		expect(models.filter((model) => needsKey.has(model.provider))).toEqual([]);
		expect(providers.some((entry) => !entry.requires_provider_key)).toBe(true);
	});

	it("test_returns_models_for_valid_provider", async () => {
		const p = await project();
		const answer = await p.call("GET", `${MODELS}?provider=openai`);

		expect(answer.status).toBe(200);
		const models = answer.body.models as Json[];
		expect(models.map((model) => model.id)).toEqual([...OPENAI_CONFIG.SUPPORTED_MODELS]);
		expect(new Set(models.map((model) => model.provider))).toEqual(new Set(["openai"]));
		expect(answer.body.providers).toEqual([
			{
				provider: "openai",
				model_count: OPENAI_CONFIG.SUPPORTED_MODELS.length,
				requires_provider_key: false,
			},
		]);
	});

	it("test_key_id_alone_resolves_the_provider_from_the_key", async () => {
		const p = await project({
			respond: () => reply({ data: [{ id: "claude-sonnet-4-5" }] }),
		});
		const key = await p.keyMade({
			provider: "anthropic",
			name: "team key",
			config: { api_key: "sk-ant-team" },
		});

		const answer = await p.call("GET", `${MODELS}?key_id=${key.id}`);
		expect(answer.status).toBe(200);
		const models = answer.body.models as Json[];
		expect(models.map((model) => model.id)).toContain("claude-sonnet-4-5");
		expect(new Set(models.map((model) => model.provider))).toEqual(new Set(["anthropic"]));
		expect((answer.body.providers as Json[]).map((entry) => entry.provider)).toEqual(["anthropic"]);
		// Listed with that key: PostHog's model configuration made with it.
		expect(p.sent).toHaveLength(1);
		expect(p.sent[0]?.headers["x-api-key"]).toBe("sk-ant-team");
	});

	it("test_rejects_key_id_that_belongs_to_another_provider", async () => {
		const p = await project();
		const key = await p.keyMade({ provider: "anthropic", name: "team key" });

		const answer = await p.call("GET", `${MODELS}?provider=openai&key_id=${key.id}`);
		expect(answer.status).toBe(400);
		expect(answer.body.detail).toContain("anthropic");
		// A key names its own provider, so the way out is to leave the provider off.
		expect(answer.body.detail?.toLowerCase()).toContain("omit the provider param");
	});

	it.each([
		["unknown_uuid", "019f5632-6df1-0000-5093-46d18b1bc987"],
		["malformed_uuid", "not-a-uuid"],
	])("test_unknown_key_id_returns_404 (%s)", async (_name, keyId) => {
		const p = await project();
		const answer = await p.call("GET", `${MODELS}?key_id=${keyId}`);
		expect(answer.status).toBe(404);
		expect(answer.body.detail).toContain("provider key");
	});

	it("test_rejects_invalid_provider", async () => {
		const p = await project();
		const answer = await p.call("GET", `${MODELS}?provider=not-a-real-provider`);
		expect(answer.status).toBe(400);
		expect(answer.body.detail?.toLowerCase()).toContain("invalid provider");
		// Saying the way out, or a caller asking for the catalogue asks the same again.
		expect(answer.body.detail?.toLowerCase()).toContain("omit the provider param");
	});

	it("test_key_scoped_listing_forwards_provider_config", async () => {
		const p = await project({
			respond: () => reply({ object: "list", data: [{ id: "qwen3-max", created: 1 }] }),
		});
		const key = await p.keyMade({
			provider: "openai_compatible",
			name: "Custom endpoint",
			config: { api_key: "custom-key-123", base_url: "https://8.8.8.8/v1" },
		});

		const answer = await p.call("GET", `${MODELS}?provider=openai_compatible&key_id=${key.id}`);
		expect(answer.status).toBe(200);
		expect((answer.body.models as Json[]).map((model) => model.id)).toEqual(["qwen3-max"]);
		// Without its base URL the adapter could reach nothing.
		expect(p.sent).toEqual([
			expect.objectContaining({
				url: "https://8.8.8.8/v1/models",
				headers: expect.objectContaining({ authorization: "Bearer custom-key-123" }),
			}),
		]);
	});

	it("test_unauthenticated_user_cannot_list_models", async () => {
		const p = await project();
		expect((await p.call("GET", `${MODELS}?provider=openai`, undefined, null)).status).toBe(401);
	});
});

describe("the judge models Plovent offers", () => {
	it("lists Workers AI's judges where the AI binding is bound, the default recommended and Clef said to give no reasoning", async () => {
		const p = await project({ ai: true });
		const answer = await p.call("GET", `${MODELS}?provider=workers_ai`);
		expect(answer.status).toBe(200);
		expect(answer.body.models).toEqual([
			{
				id: "@cf/google/gemma-4-26b-a4b-it",
				provider: "workers_ai",
				name: "@cf/google/gemma-4-26b-a4b-it",
				description: "",
				is_recommended: true,
			},
			{
				id: "@cf/zai-org/glm-4.7-flash",
				provider: "workers_ai",
				name: "@cf/zai-org/glm-4.7-flash",
				description: "",
				is_recommended: false,
			},
			{
				id: "@cf/openai/gpt-oss-120b",
				provider: "workers_ai",
				name: "@cf/openai/gpt-oss-120b",
				description: "",
				is_recommended: false,
			},
			{
				id: "@cf/meta/llama-4-scout-17b-16e-instruct",
				provider: "workers_ai",
				name: "@cf/meta/llama-4-scout-17b-16e-instruct",
				description: "",
				is_recommended: false,
			},
			{
				id: "@cf/cloudflare/clef",
				provider: "workers_ai",
				name: "@cf/cloudflare/clef",
				description: "Answers carry no reasoning.",
				is_recommended: false,
			},
			{
				id: "@cf/cloudflare/clef-flash",
				provider: "workers_ai",
				name: "@cf/cloudflare/clef-flash",
				description: "Answers carry no reasoning.",
				is_recommended: false,
			},
		]);
		expect(DEFAULT_WORKERS_AI_MODEL).toBe("@cf/google/gemma-4-26b-a4b-it");
		expect(answer.body.providers).toEqual([
			{ provider: "workers_ai", model_count: 6, requires_provider_key: false },
		]);
	});

	it("leaves Workers AI and AI Gateway out where the deployment cannot run them", async () => {
		const p = await project();
		const providers = (await p.call("GET", MODELS)).body.providers as Json[];
		expect(providers.map((entry) => entry.provider)).toEqual([
			"openai",
			"anthropic",
			"gemini",
			"azure_openai",
			"openrouter",
			"openai_compatible",
		]);
		const asked = await p.call("GET", `${MODELS}?provider=workers_ai`);
		expect(asked.body.models).toEqual([]);
	});

	it("lists AI Gateway's catalogue only with a gateway named", async () => {
		const bound = await project({ ai: true });
		expect(
			((await bound.call("GET", MODELS)).body.providers as Json[]).map((entry) => entry.provider),
		).not.toContain("ai_gateway");
		const named = await project({ ai: true, gateway: true });
		const answer = await named.call("GET", `${MODELS}?provider=ai_gateway`);
		const models = answer.body.models as Json[];
		expect(models.length).toBeGreaterThan(0);
		expect(
			models.every((model) => model.provider === "ai_gateway" && model.is_recommended === true),
		).toBe(true);
	});

	it("marks a key's own models recommended only where they are its provider's curated ones", async () => {
		const p = await project({
			respond: () => reply({ object: "list", data: [{ id: "gpt-6-future", created: 1 }] }),
		});
		const key = await p.keyMade({ config: { api_key: "sk-team" } });
		const models = (await p.call("GET", `${MODELS}?key_id=${key.id}`)).body.models as Json[];
		expect(models.find((model) => model.id === "gpt-5-mini")?.is_recommended).toBe(true);
		expect(models.find((model) => model.id === "gpt-6-future")?.is_recommended).toBe(false);
	});
});

describe("Plovent's keeping of keys", () => {
	it("keeps a key sealed, bound to its own id, and answers it masked", async () => {
		const p = await project();
		const answer = await p.call("POST", KEYS, {
			provider: "openai",
			name: "My Key",
			api_key: "sk-secret-value-12345",
		});
		const id = answer.body.id as string;
		const kept = await p.flags.evaluationDoc("llm_provider_key", id);
		expect(JSON.stringify(kept)).not.toContain("sk-secret-value-12345");
		expect(JSON.stringify(answer.body)).not.toContain("sk-secret-value-12345");
		// Moved to another key's id, it does not open.
		const box = await secretBox(KEY);
		await expect(
			box.open(
				(kept as unknown as StoredProviderKey).encrypted_config as string,
				keyBinding("another"),
			),
		).rejects.toThrow();
	});

	it("answers a key in the declared shape", async () => {
		const p = await project();
		const answer = await p.call("POST", KEYS, {
			provider: "azure_openai",
			name: "Azure Key",
			api_key: "azure-hex-123",
			azure_endpoint: "https://contoso.openai.azure.com/",
		});
		expect(Object.keys(answer.body).sort()).toEqual(
			[
				"id",
				"provider",
				"name",
				"state",
				"error_message",
				"api_key_masked",
				"azure_endpoint_display",
				"api_version_display",
				"base_url_display",
				"created_at",
				"created_by",
				"last_used_at",
			].sort(),
		);
		expect(answer.body).toMatchObject({
			azure_endpoint_display: "https://contoso.openai.azure.com/",
			api_version_display: AZURE_DEFAULT_API_VERSION,
			base_url_display: null,
			created_at: "2026-10-04T00:00:00Z",
			last_used_at: null,
		});
	});

	it("cannot keep or open a key without ENCRYPTION_KEY, but still lists and renames", async () => {
		const p = await project({ box: false });
		const made = await p.call("POST", KEYS, {
			provider: "openai",
			name: "My Key",
			api_key: "sk-test-12345",
		});
		expect(made.status).toBe(404);
		expect(made.body.code).toBe("not_configured");
		expect(made.body.detail).toContain("ENCRYPTION_KEY");
		expect(p.sent).toEqual([]);

		const key = await p.keyMade();
		expect((await p.call("GET", KEYS)).status).toBe(200);
		expect((await p.call("PATCH", `${KEYS}/${key.id}`, { name: "Renamed" })).status).toBe(200);
		expect((await p.call("POST", `${KEYS}/${key.id}/validate`)).body.code).toBe("not_configured");
	});

	it("drops the definitions copy after every change to a key or the active key", async () => {
		const p = await project();
		const made = await p.call("POST", KEYS, {
			provider: "openai",
			name: "My Key",
			api_key: "sk-test-12345",
		});
		const id = made.body.id as string;
		expect(p.forgotten()).toBe(1);
		await p.call("PATCH", `${KEYS}/${id}`, { name: "Renamed" });
		expect(p.forgotten()).toBe(2);
		await p.call("POST", `${KEYS}/${id}/validate`);
		expect(p.forgotten()).toBe(3);
		await p.call("PATCH", CONFIG, { active_provider_key: id });
		expect(p.forgotten()).toBe(4);
		await p.call("DELETE", `${KEYS}/${id}`);
		expect(p.forgotten()).toBe(5);
		// Reads and checks that keep nothing leave it.
		await p.call("GET", KEYS);
		await p.call("POST", CHECKS, { api_key: "sk-test" });
		expect(p.forgotten()).toBe(5);
	});

	it.each([
		[
			"a provider Plovent has not",
			{ provider: "fireworks", name: "K", api_key: "fw" },
			"provider",
			"invalid_choice",
		],
		["no provider", { name: "K", api_key: "sk-x" }, "provider", "required"],
		["no name", { provider: "openai", api_key: "sk-x" }, "name", "required"],
		[
			"a name past 255 characters",
			{ provider: "openai", name: "n".repeat(256), api_key: "sk-x" },
			"name",
			"max_length",
		],
		[
			"a base URL that is not one",
			{ provider: "openai_compatible", name: "K", api_key: "k", base_url: "not a url" },
			"base_url",
			"invalid",
		],
		["an empty key", { provider: "openrouter", name: "K", api_key: "" }, "api_key", "invalid"],
		[
			"an API version past 20 characters",
			{
				provider: "azure_openai",
				name: "K",
				api_key: "k",
				azure_endpoint: "https://x.openai.azure.com/",
				api_version: "v".repeat(21),
			},
			"api_version",
			"max_length",
		],
	])("refuses %s, on its field", async (_name, body, attr, code) => {
		const p = await project();
		const answer = await p.call("POST", KEYS, body);
		expect(answer.status).toBe(400);
		expect(answer.body).toMatchObject({ attr, code });
		expect(p.sent).toEqual([]);
	});

	it("puts a failed check on the field it belongs to: an Azure endpoint that is not there, on the endpoint", async () => {
		const p = await project({
			respond: () => reply({ error: { message: "Resource not found" } }, 404),
		});
		const answer = await p.call("POST", KEYS, {
			provider: "azure_openai",
			name: "Azure Key",
			api_key: "azure-hex-123",
			azure_endpoint: "https://contoso.openai.azure.com/",
		});
		expect(answer.status).toBe(400);
		expect(answer.body).toMatchObject({
			attr: "azure_endpoint",
			detail: "Azure endpoint not found — check the URL",
		});
		expect(await p.keys()).toBe(0);
	});

	it("refuses an active key that is not a key's id", async () => {
		const p = await project();
		const answer = await p.call("PATCH", CONFIG, { active_provider_key: "not-a-uuid" });
		expect(answer.status).toBe(400);
		expect(answer.body).toMatchObject({
			attr: "active_provider_key",
			detail: "Must be a valid UUID.",
		});
	});

	it("refuses a URL Django would not take, in its words", async () => {
		const p = await project();
		for (const [field, body] of [
			[
				"base_url",
				{ provider: "openai_compatible", name: "K", api_key: "k", base_url: "not a url" },
			],
			[
				"base_url",
				{ provider: "openai_compatible", name: "K", api_key: "k", base_url: "https://intranet/v1" },
			],
			[
				"azure_endpoint",
				{
					provider: "azure_openai",
					name: "K",
					api_key: "k",
					azure_endpoint: "contoso.openai.azure.com",
				},
			],
		] as const) {
			const answer = await p.call("POST", KEYS, body);
			expect(answer.status).toBe(400);
			expect(answer.body).toMatchObject({
				attr: field,
				code: "invalid",
				detail: "Enter a valid URL.",
			});
		}
		expect(p.sent).toEqual([]);
	});

	it("refuses to check a kept key whose API key is empty", async () => {
		const p = await project();
		const key = await p.keyMade({ state: "unknown", config: { api_key: "" } });
		const answer = await p.call("POST", `${KEYS}/${key.id}/validate`);
		expect(answer.status).toBe(400);
		expect(answer.body.detail).toBe("No API key configured for this provider key.");
		expect(p.sent).toEqual([]);
	});

	it("refuses to make a change active by set_as_active, which is for a new key", async () => {
		const p = await project();
		const key = await p.keyMade();
		const answer = await p.call("PATCH", `${KEYS}/${key.id}`, { set_as_active: true });
		expect(answer.status).toBe(400);
		expect(answer.body.attr).toBe("set_as_active");
	});

	it("answers 404 for a key the project does not have", async () => {
		const p = await project();
		for (const [method, path] of [
			["GET", `${KEYS}/${crypto.randomUUID()}`],
			["PATCH", `${KEYS}/${crypto.randomUUID()}`],
			["DELETE", `${KEYS}/${crypto.randomUUID()}`],
			["POST", `${KEYS}/${crypto.randomUUID()}/validate`],
			["GET", `${KEYS}/${crypto.randomUUID()}/dependent_configs`],
		] as const)
			expect(
				(await p.call(method, path, method === "PATCH" ? { name: "x" } : undefined)).status,
			).toBe(404);
	});
});
