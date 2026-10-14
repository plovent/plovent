/**
 * Which model and key a judge runs with, held to PostHog's tests at
 * `019dfc5109` (`posthog/temporal/ai_observability/test_model_resolution.py`):
 * `TestModelSpecFactory` and `TestExplicitModelSpec`. Each test is named
 * after PostHog's, a parameterized one's rows after their values. A test's
 * keys are the project's keys as a run is handed them, each one's config
 * sealed with the deployment's ENCRYPTION_KEY; PostHog's `last_used_at` is
 * the run saying it used the key (`keyUsed`).
 *
 * Counts: 18 cases (a parameterized row each), 10 ported.
 *
 * Left out:
 * - `TestDefaultModelSpec` (6) and `test_null_config_returns_default_spec`:
 *   an evaluation without a model, which picks the active key's provider's
 *   default, is not built; the API refuses a judge without a model.
 * - `test_byok_key_lookup_recovers_from_transient_operational_error`: a
 *   dropped database connection; keys come with the run here, from the
 *   definitions copy, not from a read.
 *
 * Where plovent differs by design: a failure is a `ModelResolutionError`,
 * its details PostHog's `ApplicationError` details; `test_keyless_requires_
 * provider_key` keeps PostHog's name for a configuration with no key pinned,
 * where plovent's keyless providers, Workers AI and AI Gateway's catalogue,
 * take none.
 *
 * plovent's own, marked `plovent:`: keyless providers; a key's config opened
 * with the deployment's box, which may be missing or another; a state checked
 * before the key is opened; an active key gone; a judge without a model.
 */

import { secretBox } from "@plovent/secrets";
import { describe, expect, it } from "vitest";
import {
	activeKeyFallback,
	ExplicitModelSpec,
	isByok,
	ModelResolutionError,
	modelSpec,
	type ResolutionContext,
	resolveModel,
} from "./resolution.ts";
import {
	type KeyProvider,
	type KeyState,
	keyBinding,
	type ProviderKeyConfig,
	type StoredProviderKey,
} from "./types.ts";

const NOW = Date.UTC(2026, 0, 1);
const ENCRYPTION_KEY = btoa(String.fromCharCode(...Array.from({ length: 32 }, (_, i) => i)));
const OTHER_ENCRYPTION_KEY = btoa(
	String.fromCharCode(...Array.from({ length: 32 }, (_, i) => 255 - i)),
);
const BOX = await secretBox(ENCRYPTION_KEY);

/** PostHog's `_key`: a key of the team's, `ok` unless told otherwise. */
async function key(
	id: string,
	provider: KeyProvider,
	state: KeyState = "ok",
	config: ProviderKeyConfig | null = { api_key: "sk-test" },
): Promise<StoredProviderKey> {
	return {
		id,
		provider,
		name: `${provider} key`,
		state,
		error_message: null,
		encrypted_config: config === null ? null : await BOX.seal(config, keyBinding(id)),
		api_key_masked: "sk-t...test",
		azure_endpoint: null,
		api_version: null,
		base_url: null,
		created_at: NOW,
		created_by: null,
		last_used_at: null,
		updated_at: NOW,
	};
}

/** The team: its keys, its active key, and the keys a run said it used. */
function team(keys: StoredProviderKey[] = [], activeKeyId: string | null = null) {
	const used: string[] = [];
	const context: ResolutionContext = {
		keys,
		activeKeyId,
		keyUsed: (id) => {
			used.push(id);
		},
	};
	return { context, used };
}

/** What a resolution failed with: PostHog's `exc_info.value`. */
async function failure(promise: Promise<unknown>): Promise<ModelResolutionError> {
	try {
		await promise;
	} catch (error) {
		if (error instanceof ModelResolutionError) return error;
		throw error;
	}
	throw new Error("It resolved");
}

/** PostHog's `_error_type`. */
const errorType = (error: ModelResolutionError): string => error.details.error_type;

describe("TestModelSpecFactory", () => {
	it("test_present_config_returns_explicit_spec", () => {
		const spec = modelSpec({ provider: "openai", model: "gpt-5-mini", provider_key_id: null });
		expect(spec).toEqual(new ExplicitModelSpec("openai", "gpt-5-mini", null));
	});
});

describe("TestExplicitModelSpec", () => {
	it("test_byok_resolves_to_pinned_key_and_touches_last_used", async () => {
		const anthropic = await key("key-anthropic", "anthropic");
		const { context, used } = team([anthropic]);
		const resolved = await new ExplicitModelSpec(
			"anthropic",
			"claude-opus-4-8",
			anthropic.id,
		).resolve(context, BOX);

		expect(resolved.provider).toBe("anthropic");
		expect(resolved.model).toBe("claude-opus-4-8");
		expect(resolved.key).toBe(anthropic);
		expect(isByok(resolved)).toBe(true);
		expect(used).toEqual([anthropic.id]);
	});

	it("test_byok_missing_key_raises_key_not_found", async () => {
		const { context } = team();
		const error = await failure(
			new ExplicitModelSpec("openai", "gpt-5", "0198f6d2-0000-7000-8000-00000000dead").resolve(
				context,
				BOX,
			),
		);
		expect(errorType(error)).toBe("key_not_found");
	});

	it("test_byok_invalid_key_raises_key_invalid", async () => {
		const invalid = await key("key-openai", "openai", "invalid");
		const { context } = team([invalid]);
		const error = await failure(
			new ExplicitModelSpec("openai", "gpt-5", invalid.id).resolve(context, BOX),
		);
		expect(errorType(error)).toBe("key_invalid");
	});

	it.each([
		["unknown", "has not been validated yet"],
		["invalid", "was rejected by the provider"],
		["error", "last failed with a provider error"],
	] as const)(
		"test_unusable_key_message_names_the_actual_state[%s]",
		async (state, expectedPhrase) => {
			// Every state but `ok` used to say the key had been disabled, which sent a user with a
			// never-validated key looking for a setting that does not exist.
			const unusable = await key("key-openai", "openai", state);
			const { context } = team([unusable]);
			const error = await failure(
				new ExplicitModelSpec("openai", "gpt-5", unusable.id).resolve(context, BOX),
			);

			expect(error.message).toContain(expectedPhrase);
			expect(error.message).not.toContain("disabled");
		},
	);

	it("test_keyless_requires_provider_key", async () => {
		// No key pinned and no active key: there is nothing to fall back on, so a key is asked for.
		const { context } = team();
		const error = await failure(
			new ExplicitModelSpec("openai", "gpt-5-mini", null).resolve(context, BOX),
		);
		expect(errorType(error)).toBe("provider_key_required");
	});

	it("test_null_key_falls_back_to_matching_active_key", async () => {
		// A configuration that pins a model but no key runs on the team's healthy active key of its provider.
		const openai = await key("key-openai", "openai");
		const { context } = team([openai], openai.id);

		const resolved = await new ExplicitModelSpec("openai", "gpt-5-mini", null).resolve(
			context,
			BOX,
		);

		expect(resolved.key).toBe(openai);
		expect(isByok(resolved)).toBe(true);
	});

	it("test_null_key_ignores_active_key_of_a_different_provider", async () => {
		const anthropic = await key("key-anthropic", "anthropic");
		const { context } = team([anthropic], anthropic.id);

		const error = await failure(
			new ExplicitModelSpec("openai", "gpt-5-mini", null).resolve(context, BOX),
		);
		expect(errorType(error)).toBe("provider_key_required");
	});
});

describe("plovent: the deployment's own providers", () => {
	it.each([
		["workers_ai", "@cf/google/gemma-4-26b-a4b-it"],
		["ai_gateway", "openai/gpt-5-mini"],
	] as const)("resolves %s with no key, and uses none", async (provider, model) => {
		const openai = await key("key-openai", "openai");
		const { context, used } = team([openai], openai.id);
		// A key pinned to a keyless provider is not one it can use: it is not looked for.
		const resolved = await new ExplicitModelSpec(provider, model, openai.id).resolve(context, null);
		expect(resolved).toEqual({ provider, model, key: null, credentials: null });
		expect(isByok(resolved)).toBe(false);
		expect(used).toEqual([]);
	});
});

describe("plovent: a key's config, opened", () => {
	it("opens the sealed config, bound to its key, for the call", async () => {
		const azure = await key("key-azure", "azure_openai", "ok", {
			api_key: "azure-secret",
			azure_endpoint: "https://example.openai.azure.com",
			api_version: "2024-10-21",
		});
		const { context } = team([azure]);
		const resolved = await new ExplicitModelSpec("azure_openai", "gpt-4.1", azure.id).resolve(
			context,
			BOX,
		);
		expect(resolved.credentials).toEqual({
			api_key: "azure-secret",
			azure_endpoint: "https://example.openai.azure.com",
			api_version: "2024-10-21",
		});
	});

	it("refuses a key where ENCRYPTION_KEY is not set, and does not say it was used", async () => {
		const openai = await key("key-openai", "openai");
		const { context, used } = team([openai]);
		const error = await failure(
			new ExplicitModelSpec("openai", "gpt-5-mini", openai.id).resolve(context, null),
		);
		expect(error.details).toEqual({ error_type: "key_invalid", key_id: openai.id });
		expect(error.message).toContain("the ENCRYPTION_KEY secret is not set");
		expect(used).toEqual([]);
	});

	it("refuses a key sealed under another ENCRYPTION_KEY, or for another key", async () => {
		const openai = await key("key-openai", "openai");
		const moved = {
			...(await key("key-moved", "openai")),
			encrypted_config: openai.encrypted_config,
		};
		const { context } = team([openai, moved]);
		const other = await secretBox(OTHER_ENCRYPTION_KEY);
		for (const [box, id] of [
			[other, openai.id],
			[BOX, moved.id],
		] as const) {
			const error = await failure(
				new ExplicitModelSpec("openai", "gpt-5-mini", id).resolve(context, box),
			);
			expect(errorType(error)).toBe("key_invalid");
			expect(error.message).toContain("Enter the key again");
			expect(error.cause).toBeDefined();
		}
	});

	it("checks a key's state before opening it: an invalid key says so, whatever the box", async () => {
		const invalid = await key("key-openai", "openai", "invalid");
		const { context } = team([invalid]);
		const error = await failure(
			new ExplicitModelSpec("openai", "gpt-5-mini", invalid.id).resolve(context, null),
		);
		expect(error.details).toEqual({
			error_type: "key_invalid",
			key_id: invalid.id,
			key_state: "invalid",
		});
	});

	it("needs no box for a key kept without a config, which the provider then refuses", async () => {
		const bare = await key("key-openai", "openai", "ok", null);
		const { context, used } = team([bare]);
		const resolved = await new ExplicitModelSpec("openai", "gpt-5-mini", bare.id).resolve(
			context,
			null,
		);
		expect(resolved.credentials).toBeNull();
		expect(used).toEqual([bare.id]);
	});
});

describe("plovent: the active key", () => {
	it("asks for a key where the active key named is gone", async () => {
		const { context } = team([], "key-deleted");
		const error = await failure(
			new ExplicitModelSpec("openai", "gpt-5-mini", null).resolve(context, BOX),
		);
		expect(errorType(error)).toBe("provider_key_required");
	});

	it("is the active key of the provider, usable or not: the caller checks", async () => {
		const invalid = await key("key-openai", "openai", "invalid");
		const { context } = team([invalid], invalid.id);
		expect(activeKeyFallback(context, "openai")).toBe(invalid);
		expect(activeKeyFallback(context, "anthropic")).toBeNull();
		expect(activeKeyFallback(team([invalid]).context, "openai")).toBeNull();
	});
});

describe("plovent: a judge without a model", () => {
	it("has no spec, and resolves to no default model", async () => {
		expect(modelSpec(null)).toBeNull();
		const { context } = team();
		const error = await failure(resolveModel(null, context, BOX));
		expect(errorType(error)).toBe("no_default_model");
		expect(error.message).toBe("No default model is available. Set a model on the evaluation.");
	});
});
