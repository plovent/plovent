/**
 * PostHog's tests of checking a Stripe key, at `6e7cc9f`: from
 * `temporal/data_imports/sources/stripe/tests/test_stripe_source.py`,
 * `TestValidateCredentialsTransientClassification` and the credential cases
 * of `TestStripeSource`; and from `tests/e2e/stripe/test_stripe_source.py`,
 * the `validate_credentials` and `check_endpoint_permissions` tests and
 * `TestGetEndpointPermissions`' configuration case. Stripe is a fake `fetch`
 * (`stripe.fixture.ts`), not a mocked SDK client, so where PostHog asserts
 * which list methods were called, these assert the paths requested; and a
 * failure PostHog raises from the mock (a `RuntimeError`) is an answer
 * neither a 403 nor transient, a 400.
 *
 * Left out: OAuth's integration and token lookups (`TestGetApiKey`, the
 * OAuth case of the configuration message, the generic reason for a lookup
 * that fails), as plovent's source is handed its key; the `oauth` flag's
 * effect on probing Account is kept.
 */

import { describe, expect, it } from "vitest";
import { fakeStripe, type StripeCall, stripeError, stripeList } from "./stripe.fixture.ts";
import {
	checkStripeEndpointPermissions,
	getStripeEndpointPermissions,
	STRIPE_PROBE_API_VERSION,
	StripeAuthenticationError,
	StripePermissionError,
	StripeTransientError,
	StripeValidationError,
	validateStripeCredentials,
	validateStripeSourceCredentials,
} from "./stripe-credentials.ts";
import { isNestedStripeResource, STRIPE_RESOURCES } from "./stripe-read.ts";
import { STRIPE_WEBHOOK_ONLY } from "./stripe.ts";

const instant = async (): Promise<void> => {};
const ok = () => stripeList([]);
const forbidden = (message = "Forbidden") =>
	stripeError(403, { type: "invalid_request_error", message });
const unauthorized = (message = "Invalid API Key provided: rk_live_***") =>
	stripeError(401, { type: "invalid_request_error", message });
const unknown = (message = "connection reset by peer") =>
	stripeError(400, { type: "invalid_request_error", message });
const backendError = () =>
	stripeError(500, {
		type: "api_error",
		message: "Error while communicating with one of our backends. Sorry about that!",
	});

/** A Stripe answering each path from `answers`, and an empty list elsewhere. */
function stripeAnswering(answers: Record<string, (call: StripeCall) => Response> = {}) {
	const stripe = fakeStripe((call) => (answers[call.path] ?? ok)(call));
	return {
		...stripe,
		deps: { fetch: stripe.fetch, sleep: instant },
		paths: () => stripe.calls.map((call) => call.path),
	};
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => {
			throw new Error("expected a rejection");
		},
		(error: unknown) => error,
	);
}

describe("TestValidateCredentialsTransientClassification", () => {
	it.each([
		["APIError", () => backendError()],
		[
			"APIConnectionError",
			() => {
				throw new TypeError("fetch failed");
			},
		],
		["RateLimitError", () => stripeError(429, { message: "Too many requests." })],
	] as [string, () => Response][])(
		"test_probe_backend_failure_raises_transient_not_validation %s",
		async (_kind, answer) => {
			// Stripe being unavailable is no verdict on the key: the user is offered a retry.
			const stripe = stripeAnswering({ "/v1/customers": answer });
			await expect(
				validateStripeCredentials({ apiKey: "rk_live_x" }, stripe.deps),
			).rejects.toBeInstanceOf(StripeTransientError);
		},
	);

	it("test_check_endpoint_permissions_records_transient_without_raising", async () => {
		// Choosing tables needs the whole picture during an outage too.
		const stripe = stripeAnswering({ "/v1/customers": backendError });
		const results = await checkStripeEndpointPermissions(
			{ apiKey: "rk_live_x", endpoints: ["Customer"] },
			stripe.deps,
		);
		expect(results.Customer).toContain("one of our backends");
	});
});

describe("TestStripeSource", () => {
	it("test_validate_credentials_missing_config_returns_friendly_message", async () => {
		const stripe = stripeAnswering();
		expect(
			await validateStripeSourceCredentials(
				{ credentials: { stripe_account_id: null } },
				stripe.deps,
			),
		).toEqual({
			valid: false,
			message: "Stripe API key is not configured. Please update the source configuration.",
		});
		expect(stripe.calls).toEqual([]);
	});

	it("test_validate_credentials_does_not_echo_rejected_key", async () => {
		// Stripe's 401 quotes the key it was sent, here a password pasted by mistake.
		const pastedSecret = "Ammgad1979@";
		const stripe = stripeAnswering({
			"/v1/customers": () => unauthorized(`Invalid API Key provided: ${pastedSecret}`),
		});
		const { valid, message } = await validateStripeSourceCredentials(
			{ credentials: { stripe_secret_key: pastedSecret } },
			stripe.deps,
		);
		expect(valid).toBe(false);
		expect(message).not.toContain(pastedSecret);
		expect(message?.startsWith("Stripe rejected the API key.")).toBe(true);
	});

	it("test_validate_credentials_transient_error_returns_retry_message", async () => {
		const stripe = stripeAnswering({ "/v1/customers": backendError });
		const { valid, message } = await validateStripeSourceCredentials(
			{ credentials: { stripe_secret_key: "rk_live_x" } },
			stripe.deps,
		);
		expect(valid).toBe(false);
		expect(message?.toLowerCase()).toContain("try again");
		expect(message).not.toContain("one of our backends");
		expect(message?.toLowerCase()).not.toContain("validation failed");
	});
});

describe("e2e: test_stripe_source.py", () => {
	it("test_validate_credentials_basic_only_probes_one_endpoint", async () => {
		// The cheap check of the key alone: setting a source up must not probe every resource.
		const stripe = stripeAnswering();
		expect(await validateStripeCredentials({ apiKey: "api_key" }, stripe.deps)).toBe(true);
		expect(stripe.calls.map((call) => call.url)).toEqual([
			"https://api.stripe.com/v1/customers?limit=1",
		]);
	});

	it.each(STRIPE_WEBHOOK_ONLY)(
		"test_validate_credentials_skips_webhook_only_resource %s",
		async (endpoint) => {
			const stripe = stripeAnswering();
			expect(
				await validateStripeCredentials({ apiKey: "api_key", endpoints: [endpoint] }, stripe.deps),
			).toBe(true);
			expect(stripe.calls).toEqual([]);
		},
	);

	it("test_validate_credentials_basic_treats_403_as_success", async () => {
		// The key is valid; which scopes it has is for choosing tables.
		const stripe = stripeAnswering({ "/v1/customers": () => forbidden() });
		expect(await validateStripeCredentials({ apiKey: "api_key" }, stripe.deps)).toBe(true);
	});

	it("test_validate_credentials_basic_unknown_error_raises_validation_error", async () => {
		const stripe = stripeAnswering({ "/v1/customers": () => unknown() });
		const error = await rejection(validateStripeCredentials({ apiKey: "api_key" }, stripe.deps));
		expect(error).toBeInstanceOf(StripeValidationError);
		expect(Object.values((error as StripeValidationError).errors)[0]).toContain("connection reset");
	});

	it("test_validate_credentials_with_explicit_endpoint", async () => {
		const stripe = stripeAnswering();
		expect(
			await validateStripeCredentials({ apiKey: "api_key", endpoints: ["Account"] }, stripe.deps),
		).toBe(true);
		expect(stripe.calls.map((call) => call.url)).toEqual([
			"https://api.stripe.com/v1/accounts?limit=1",
		]);
	});

	it("test_validate_credentials_basic_authentication_error_short_circuits", async () => {
		const stripe = stripeAnswering({ "/v1/customers": () => unauthorized() });
		const error = await rejection(validateStripeCredentials({ apiKey: "api_key" }, stripe.deps));
		expect(error).toBeInstanceOf(StripeAuthenticationError);
		expect(String(error)).toContain("Invalid API Key");
	});

	it("test_validate_credentials_endpoint_list_authentication_error_short_circuits", async () => {
		// Every other probe would 401 the same way.
		const stripe = stripeAnswering({ "/v1/accounts": () => unauthorized() });
		const error = await rejection(
			validateStripeCredentials(
				{ apiKey: "api_key", endpoints: ["Account", "BalanceTransaction", "Charge"] },
				stripe.deps,
			),
		);
		expect(error).toBeInstanceOf(StripeAuthenticationError);
		expect(String(error)).toContain("Invalid API Key");
		expect(stripe.paths()).toEqual(["/v1/accounts"]);
	});

	it("test_validate_credentials_endpoint_list_permission_error_lists_only_403_resources", async () => {
		const stripe = stripeAnswering({ "/v1/charges": () => forbidden() });
		const error = await rejection(
			validateStripeCredentials(
				{ apiKey: "api_key", endpoints: ["Charge", "Customer", "Account"] },
				stripe.deps,
			),
		);
		expect(error).toBeInstanceOf(StripePermissionError);
		expect(Object.keys((error as StripePermissionError).missingPermissions)).toEqual(["Charge"]);
	});

	it("test_validate_credentials_endpoint_list_unknown_error_raises_validation_error", async () => {
		const stripe = stripeAnswering({ "/v1/charges": () => unknown() });
		const error = await rejection(
			validateStripeCredentials(
				{ apiKey: "api_key", endpoints: ["Charge", "Customer"] },
				stripe.deps,
			),
		);
		expect(error).toBeInstanceOf(StripeValidationError);
		const { errors, missingPermissions } = error as StripeValidationError;
		expect(Object.keys(errors)).toEqual(["Charge"]);
		expect(errors.Charge).toContain("connection reset");
		expect(missingPermissions).toEqual({});
	});

	it("test_validate_credentials_endpoint_list_mixed_403_and_unknown_raises_validation_error_with_both", async () => {
		// The unknown error wins, and carries the 403s along.
		const stripe = stripeAnswering({
			"/v1/charges": () => unknown("connection reset"),
			"/v1/subscriptions": () => forbidden(),
		});
		const error = await rejection(
			validateStripeCredentials(
				{ apiKey: "api_key", endpoints: ["Charge", "Subscription", "Customer"] },
				stripe.deps,
			),
		);
		expect(error).toBeInstanceOf(StripeValidationError);
		expect(Object.keys((error as StripeValidationError).errors)).toEqual(["Charge"]);
		expect(Object.keys((error as StripeValidationError).missingPermissions)).toEqual([
			"Subscription",
		]);
	});

	it.each(["CustomerBalanceTransaction", "CustomerPaymentMethod"])(
		"test_validate_credentials_nested_resource_validates_via_parent %s",
		async (nested) => {
			// A nested endpoint has no list without a parent: its parent's list is probed.
			const stripe = stripeAnswering();
			expect(
				await validateStripeCredentials({ apiKey: "api_key", endpoints: [nested] }, stripe.deps),
			).toBe(true);
			expect(stripe.calls.map((call) => call.url)).toEqual([
				"https://api.stripe.com/v1/customers?limit=1",
			]);
		},
	);

	it.each(["CustomerBalanceTransaction", "CustomerPaymentMethod"])(
		"test_validate_credentials_nested_resource_surfaces_parent_permission_error %s",
		async (nested) => {
			// Naming both the table and the parent whose scope gates it.
			const stripe = stripeAnswering({ "/v1/customers": () => forbidden() });
			const error = await rejection(
				validateStripeCredentials({ apiKey: "api_key", endpoints: [nested] }, stripe.deps),
			);
			expect(Object.keys((error as StripePermissionError).missingPermissions)).toEqual([
				`${nested} (Customer)`,
			]);
		},
	);

	it("test_validate_credentials_nested_resources_have_registered_parents", async () => {
		for (const [name, resource] of Object.entries(STRIPE_RESOURCES)) {
			if (!resource || !isNestedStripeResource(resource)) continue;
			const parent = STRIPE_RESOURCES[resource.parent];
			expect(parent && !isNestedStripeResource(parent), name).toBe(true);
			// And its probe is the parent's list (from the code).
			const stripe = stripeAnswering();
			await validateStripeCredentials({ apiKey: "api_key", endpoints: [name] }, stripe.deps);
			expect(stripe.paths(), name).toEqual([parent && "path" in parent ? parent.path : null]);
		}
	});

	it("test_validate_credentials_with_missing_table_name", async () => {
		const stripe = stripeAnswering();
		const error = await rejection(
			validateStripeCredentials({ apiKey: "api_key", endpoints: ["bad_table"] }, stripe.deps),
		);
		expect(error).toBeInstanceOf(StripePermissionError);
		expect(stripe.calls).toEqual([]);
		expect(String(error)).toContain("bad_table");
	});

	it("test_validate_credentials_endpoint_list_oauth_skips_account", async () => {
		// An OAuth token can't list accounts; asked for explicitly, Account is dropped, not a 403.
		const stripe = stripeAnswering();
		expect(
			await validateStripeCredentials(
				{
					apiKey: "oauth_token",
					endpoints: ["Account", "Customer", "Charge"],
					authMethod: "oauth",
				},
				stripe.deps,
			),
		).toBe(true);
		expect(stripe.paths()).toEqual(["/v1/customers", "/v1/charges"]);
	});

	it("test_check_endpoint_permissions_returns_per_endpoint_status", async () => {
		const stripe = stripeAnswering({
			"/v1/charges": () => forbidden(),
			"/v1/subscriptions": () => unknown("connection reset"),
		});
		const results = await checkStripeEndpointPermissions(
			{ apiKey: "api_key", endpoints: ["Customer", "Charge", "Subscription"] },
			stripe.deps,
		);
		expect(results.Customer).toBeNull();
		expect(results.Charge).toContain("Forbidden");
		expect(results.Subscription).toContain("connection reset");
	});

	it("test_check_endpoint_permissions_raises_on_401", async () => {
		const stripe = stripeAnswering({ "/v1/customers": () => unauthorized() });
		await expect(
			checkStripeEndpointPermissions(
				{ apiKey: "api_key", endpoints: ["Customer", "Charge"] },
				stripe.deps,
			),
		).rejects.toBeInstanceOf(StripeAuthenticationError);
	});

	it("test_check_endpoint_permissions_oauth_marks_account_as_unavailable", async () => {
		const stripe = stripeAnswering();
		const results = await checkStripeEndpointPermissions(
			{ apiKey: "oauth_token", endpoints: ["Account", "Customer"], authMethod: "oauth" },
			stripe.deps,
		);
		expect(results.Account).toContain("OAuth");
		expect(results.Customer).toBeNull();
		expect(stripe.paths()).not.toContain("/v1/accounts");
	});

	it("test_validate_credentials_oauth_account_endpoint_returns_true", async () => {
		const stripe = stripeAnswering();
		expect(
			await validateStripeCredentials(
				{ apiKey: "oauth_token", endpoints: ["Account"], authMethod: "oauth" },
				stripe.deps,
			),
		).toBe(true);
		expect(stripe.calls).toEqual([]);
	});

	it("test_value_error_from_get_api_key_surfaces_message", async () => {
		const stripe = stripeAnswering();
		expect(
			await getStripeEndpointPermissions(
				{ credentials: {}, endpoints: ["Customer", "Charge"] },
				stripe.deps,
			),
		).toEqual({ Customer: "Missing Stripe API key", Charge: "Missing Stripe API key" });
	});
});

describe("probes and messages (from the code)", () => {
	it("probes for no Connect account, at the SDK's API version", async () => {
		const stripe = stripeAnswering();
		await validateStripeCredentials({ apiKey: "rk_live_x" }, stripe.deps);
		const headers = stripe.calls[0]?.headers;
		expect(headers?.get("authorization")).toBe("Bearer rk_live_x");
		expect(headers?.get("stripe-version")).toBe(STRIPE_PROBE_API_VERSION);
		expect(headers?.has("stripe-account")).toBe(false);
	});

	it("retries a probe's rate limit, and nothing else", async () => {
		let answered = 0;
		const limited = stripeAnswering({
			"/v1/customers": () => {
				answered += 1;
				return answered === 1 ? stripeError(429, { message: "Too many requests." }) : ok();
			},
		});
		expect(await validateStripeCredentials({ apiKey: "rk_live_x" }, limited.deps)).toBe(true);
		expect(limited.calls).toHaveLength(2);
		const failing = stripeAnswering({ "/v1/customers": backendError });
		await expect(validateStripeCredentials({ apiKey: "rk_live_x" }, failing.deps)).rejects.toThrow(
			StripeTransientError,
		);
		expect(failing.calls).toHaveLength(1);
	});

	it("names a missing scope with Stripe's own reason, the key's redacted run collapsed", async () => {
		const reason = `The provided key 'rk_live_${"*".repeat(80)}j4va7j' does not have the required permissions for this endpoint. Having the 'rak_charge_read' permission would allow this request to continue.`;
		const stripe = fakeStripe((call) =>
			call.path === "/v1/charges"
				? stripeError(
						403,
						{ type: "invalid_request_error", message: reason },
						{ "request-id": "req_1" },
					)
				: ok(),
		);
		const results = await checkStripeEndpointPermissions(
			{ apiKey: "rk_live_x", endpoints: ["Charge"] },
			{ fetch: stripe.fetch, sleep: instant },
		);
		expect(results.Charge).toBe(
			"The provided key 'rk_live_***j4va7j' does not have the required permissions for this endpoint. Having the 'rak_charge_read' permission would allow this request to continue.",
		);
	});

	it("tells the user which tables lack a scope, and what else failed", async () => {
		const stripe = stripeAnswering({
			"/v1/charges": () => unknown("Something odd\nwith more detail"),
			"/v1/subscriptions": () => forbidden(),
		});
		expect(
			await validateStripeSourceCredentials(
				{ credentials: { stripe_secret_key: "rk_live_x" }, schemaName: "Charge" },
				stripe.deps,
			),
		).toEqual({ valid: false, message: "Stripe validation failed — Charge: Something odd" });
		expect(
			await validateStripeSourceCredentials(
				{ credentials: { stripe_secret_key: "rk_live_x" }, schemaName: "Subscription" },
				stripe.deps,
			),
		).toEqual({ valid: false, message: "Stripe credentials lack permissions for Subscription" });
		expect(
			await validateStripeSourceCredentials(
				{ credentials: { stripe_secret_key: "rk_live_x" }, schemaName: "Customer" },
				stripe.deps,
			),
		).toEqual({ valid: true, message: null });
	});

	it("asks an OAuth source to reconnect when its token is refused", async () => {
		const stripe = stripeAnswering({ "/v1/customers": () => unauthorized() });
		expect(
			await validateStripeSourceCredentials(
				{ credentials: { stripe_secret_key: "oauth_token" }, authMethod: "oauth" },
				stripe.deps,
			),
		).toEqual({
			valid: false,
			message:
				"Your Stripe OAuth connection has expired or been revoked. Please reconnect your Stripe account.",
		});
	});

	it("gives every endpoint a refused key's reason, once", async () => {
		const stripe = stripeAnswering({ "/v1/customers": () => unauthorized() });
		expect(
			await getStripeEndpointPermissions(
				{ credentials: { stripe_secret_key: "rk_live_x" }, endpoints: ["Customer", "Charge"] },
				stripe.deps,
			),
		).toEqual({
			Customer: "Invalid API Key provided: rk_live_***",
			Charge: "Invalid API Key provided: rk_live_***",
		});
		expect(stripe.calls).toHaveLength(1);
	});
});
