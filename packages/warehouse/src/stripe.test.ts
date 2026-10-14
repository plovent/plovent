/**
 * PostHog's tests of Stripe's catalog, at `6e7cc9f`, from
 * `temporal/data_imports/sources/stripe/tests/test_stripe_source.py`: the
 * error classification of `TestStripeSource`, the schema flags of
 * `TestCustomerPaymentMethodHistory`, `TestEndpointCatalogWiring`'s
 * parents, `TestPartitioningAndColumnHints`, `TestWebhookOnlyResponseWiring`,
 * `TestSchemaWebhookCapability`, and the event-map halves of
 * `TestWebhookEventMapping`; and from `tests/api/test_external_data_source.py`,
 * what `test_create_external_data_source` and `test_dont_expose_job_inputs`
 * hold of the catalog. Left out: everything that calls Stripe or its SDK
 * (rows, retries, credentials, webhook creation and its event list),
 * the object-type map webhooks route by, and the webhook transformers.
 * The counts are this commit's code, which the area's spec gets wrong: 29
 * endpoints append, not 13.
 */

import { describe, expect, it } from "vitest";
import { curatedColumnHints } from "./curated.ts";
import { errorMessageMatches, matchSourceError, secretFieldNames } from "./source-config.ts";
import {
	STRIPE_API_VERSION,
	STRIPE_APPEND_FIELDS,
	STRIPE_ENDPOINTS,
	STRIPE_NON_PARTITIONED,
	STRIPE_NON_RETRYABLE_ERRORS,
	STRIPE_PARENTS,
	STRIPE_RETRYABLE_ERRORS,
	STRIPE_SOURCE_FIELDS,
	STRIPE_WEBHOOK_EVENTS,
	STRIPE_WEBHOOK_FIELDS,
	stripeEndpoint,
	type StripeEndpointName,
	stripeSchemas,
} from "./stripe.ts";

describe("the catalog", () => {
	it("test_create_external_data_source: 43 endpoints, pinned to 2024-09-30.acacia", () => {
		expect(STRIPE_ENDPOINTS).toHaveLength(43);
		expect(stripeSchemas()).toHaveLength(43);
		expect(STRIPE_API_VERSION).toBe("2024-09-30.acacia");
	});

	it("appends on 29 endpoints and fully refreshes 14 (from the code)", () => {
		const schemas = stripeSchemas();
		expect(schemas.filter((s) => s.supportsAppend)).toHaveLength(29);
		expect(schemas.filter((s) => !s.supportsAppend).map((s) => s.name)).toEqual([
			"CustomerBalanceTransaction",
			"CustomerPaymentMethod",
			"CustomerPaymentMethodHistory",
			"SubscriptionItem",
			"TaxId",
			"Quote",
			"BillingMeter",
			"BillingCreditGrant",
			"BillingCreditBalanceTransaction",
			"BillingCreditBalanceSummary",
			"EntitlementsFeature",
			"EntitlementsActiveEntitlement",
			"SetupAttempt",
			"PaymentLink",
		]);
		expect(schemas.every((s) => !s.supportsIncremental)).toBe(true);
		expect(
			Object.keys(STRIPE_APPEND_FIELDS).every((name) =>
				(STRIPE_ENDPOINTS as readonly string[]).includes(name),
			),
		).toBe(true);
	});

	it("lists by Stripe's epoch-second created, but invoice items by date and discounts by start (from the code)", () => {
		expect(stripeEndpoint("Charge").incrementalField).toEqual({
			label: "created_at",
			type: "datetime",
			field: "created",
			field_type: "integer",
		});
		expect(stripeEndpoint("InvoiceItem").incrementalField?.field).toBe("date");
		expect(stripeEndpoint("Discount").incrementalField?.field).toBe("start");
		expect(stripeEndpoint("Quote").incrementalField).toBeNull();
		expect(stripeEndpoint("Event").sortMode).toBe("desc");
	});

	it("test_dont_expose_job_inputs: the key is the one secret, beside the webhook's signing secret", () => {
		expect(secretFieldNames(STRIPE_SOURCE_FIELDS)).toEqual(["stripe_secret_key"]);
		expect(secretFieldNames(STRIPE_WEBHOOK_FIELDS)).toEqual(["signing_secret"]);
	});
});

describe("TestStripeSource", () => {
	it.each([
		// 403 raised mid-sync, matched on Stripe's stable message rather than a class name.
		"Request req_Zb0EgUuheEd4gf: Permission denied. The provided key 'rk_live_***j4va7j' does not have the required permissions for this endpoint on account 'acct_123'. Enabling \"Prices Read\" ('plan_read') permissions on this key would allow this request to continue.",
		"Request req_abc123: Only Stripe Connect platforms can work with other accounts. If you specified a client_id parameter, make sure it's correct.",
		// 401/403 surfaced as a requests HTTPError keep matching the URL-based keys.
		"401 Client Error: Unauthorized for url: https://api.stripe.com/v1/customers",
		"403 Client Error: Forbidden for url: https://api.stripe.com/v1/prices",
		// IP allowlist rejection, with or without the IP appended.
		"The API key provided does not allow requests from your IP address.",
		"The API key provided does not allow requests from your IP address (1.2.3.4).",
		// account_invalid: the key can't reach the configured account, or access was revoked.
		"The provided key 'sk_test_***qPsl' does not have access to account 'stripe_s***less' (or that account does not exist). Application access may have been revoked.",
		"Request req_abc123: This API call cannot be made with a publishable API key. Please use a secret API key. You can find a list of your API keys at https://dashboard.stripe.com/account/apikeys.",
		// A 400 with no detail, which every retry replays identically.
		"Request req_abc123: error_details_unknown",
		"Request req_abc123: You cannot access the connected accounts of your platform's connected accounts.",
	])("test_non_retryable_errors_match_permission_failures %#", (observed) => {
		expect(Object.keys(STRIPE_NON_RETRYABLE_ERRORS).some((key) => observed.includes(key))).toBe(
			true,
		);
	});

	it("test_account_access_rejection_keeps_its_actionable_message", () => {
		// The catch-all PermissionError matches too; ordered first it would win with Stripe's raw text.
		const match = matchSourceError(
			"PermissionError: The provided key 'rk_live_***AAAA' does not have access to account 'acct_example' (or that account does not exist). Application access may have been revoked.",
			STRIPE_NON_RETRYABLE_ERRORS,
		);
		expect(match?.message).toContain("isn't authorized for the configured Stripe account");
	});

	it("test_connect_account_topology_rejection_has_actionable_message", () => {
		const match = matchSourceError(
			"Request req_abc123: You cannot access the connected accounts of your platform's connected accounts.",
			STRIPE_NON_RETRYABLE_ERRORS,
		);
		expect(match?.message).toContain("Account id");
	});

	it.each([
		"HTTPSConnectionPool(host='api.stripe.com', port=443): Read timed out.",
		"500 Server Error: Internal Server Error for url: https://api.stripe.com/v1/charges",
		"Connection reset by peer",
		// Rate limits are transient and must never disable the source.
		"Request req_abc123: Request rate limit exceeded. You can learn more about rate limits here https://stripe.com/docs/rate-limits.",
	])("test_non_retryable_errors_do_not_match_transient %#", (observed) => {
		expect(Object.keys(STRIPE_NON_RETRYABLE_ERRORS).some((key) => observed.includes(key))).toBe(
			false,
		);
	});

	it.each([
		"Request req_abc123: Request rate limit exceeded. You can learn more about rate limits here https://stripe.com/docs/rate-limits.",
		"Request req_abc123: Error while communicating with one of our backends.  Sorry about that!  We have been notified of the problem.  If you have any questions, we can help at https://support.stripe.com/.",
		"Request req_abc123: Sorry, something went wrong. We've already been notified of the problem, but if you need any help, you can reach us at https://support.stripe.com/contact.",
		"Request req_hOaEpFmCP1VADa: An unknown error occurred",
	])("test_retryable_errors_match_transient_stripe_errors %#", (observed) => {
		expect(errorMessageMatches(observed, STRIPE_RETRYABLE_ERRORS)).toBe(true);
	});

	it("matches case-insensitively, and keeps Stripe's own text where PostHog does (from the code)", () => {
		expect(
			matchSourceError("invalid api key provided: sk_test_***", STRIPE_NON_RETRYABLE_ERRORS),
		).toEqual({
			pattern: "Invalid API Key provided",
			message: null,
		});
		expect(matchSourceError("Read timed out", STRIPE_NON_RETRYABLE_ERRORS)).toBeNull();
	});
});

describe("TestCustomerPaymentMethodHistory", () => {
	it.each([
		// History stays opt-in and webhook-sync-only.
		["CustomerPaymentMethodHistory", true, false],
		// The upsert table keeps its behaviour.
		["CustomerPaymentMethod", false, true],
	] as [StripeEndpointName, boolean, boolean][])(
		"test_schema_flags %s",
		(endpoint, webhookOnly, shouldSyncDefault) => {
			const schema = stripeSchemas([endpoint])[0];
			expect(schema?.webhookOnly).toBe(webhookOnly);
			expect(schema?.shouldSyncDefault).toBe(shouldSyncDefault);
			expect(schema?.supportsWebhooks).toBe(true);
			expect(schema?.supportsIncremental).toBe(false);
			expect(schema?.supportsAppend).toBe(false);
		},
	);

	it("keys the history on the observation, and still polls it once (from the code)", () => {
		expect(stripeEndpoint("CustomerPaymentMethodHistory")).toMatchObject({
			primaryKeys: ["history_event_id"],
			pollable: true,
			parent: "Customer",
		});
	});
});

describe("TestEndpointCatalogWiring", () => {
	it("test_nested_resources_declare_a_registered_parent", () => {
		for (const parent of Object.values(STRIPE_PARENTS)) expect(STRIPE_ENDPOINTS).toContain(parent);
		expect(Object.keys(STRIPE_PARENTS)).toHaveLength(8);
	});

	it("only fully refreshes a nested endpoint (from the code)", () => {
		for (const nested of Object.keys(STRIPE_PARENTS) as StripeEndpointName[]) {
			expect(stripeEndpoint(nested).incrementalField).toBeNull();
		}
	});
});

describe("TestPartitioningAndColumnHints", () => {
	it.each(STRIPE_NON_PARTITIONED)(
		"test_timestampless_endpoints_are_not_partitioned %s",
		(endpoint) => {
			expect(stripeEndpoint(endpoint).partition).toBeNull();
		},
	);

	it.each([
		["PaymentIntent", "created"],
		["SubscriptionItem", "created"],
		["Customer", "created"],
	] as [StripeEndpointName, string][])(
		"test_timestamped_endpoints_keep_weekly_partitioning %s",
		(endpoint, key) => {
			expect(stripeEndpoint(endpoint).partition).toEqual({ mode: "datetime", format: "week", key });
		},
	);

	it("test_endpoint_without_managed_schema_gets_no_column_hints", () => {
		expect(curatedColumnHints(`stripe_${"PaymentIntent".toLowerCase()}`)).toEqual({});
	});

	it("test_endpoint_with_managed_schema_keeps_its_column_hints", () => {
		expect(curatedColumnHints(`stripe_${"Charge".toLowerCase()}`).amount).toBe("bigint");
	});

	it("test_credit_balance_summary_keys_on_the_credit_grant", () => {
		expect(stripeEndpoint("BillingCreditBalanceSummary").primaryKeys).toEqual(["credit_grant"]);
	});

	it("test_other_endpoints_keep_the_id_primary_key", () => {
		expect(stripeEndpoint("Charge").primaryKeys).toEqual(["id"]);
	});
});

describe("TestWebhookOnlyResponseWiring", () => {
	it("test_discount_response_is_webhook_only", () => {
		// No list endpoint: a reset must not wipe a table no poll can rebuild.
		expect(stripeEndpoint("Discount")).toMatchObject({ pollable: false, webhookOnly: true });
	});

	it("test_pollable_response_is_not_webhook_only", () => {
		expect(stripeEndpoint("Customer")).toMatchObject({ pollable: true, webhookOnly: false });
	});

	it("test_discount_partitions_on_start_not_created", () => {
		expect(stripeEndpoint("Discount").partition?.key).toBe("start");
	});
});

describe("TestSchemaWebhookCapability and TestWebhookEventMapping", () => {
	it("test_webhook_capability_matches_event_map", () => {
		for (const schema of stripeSchemas()) {
			expect(schema.supportsWebhooks, schema.name).toBe(
				schema.name in STRIPE_WEBHOOK_EVENTS || schema.webhookOnly,
			);
		}
	});

	it("test_customer_balance_transaction_has_no_webhook_event", () => {
		expect(STRIPE_WEBHOOK_EVENTS).not.toHaveProperty("CustomerBalanceTransaction");
	});

	it("test_payment_method_events_still_subscribed", () => {
		expect(STRIPE_WEBHOOK_EVENTS.CustomerPaymentMethod).toBe("payment_method");
	});

	it.each([
		["PaymentIntent", "payment_intent"],
		["CheckoutSession", "checkout.session"],
		["SubscriptionSchedule", "subscription_schedule"],
		["PromotionCode", "promotion_code"],
		["Plan", "plan"],
		["TaxRate", "tax_rate"],
		// Event prefix and object type diverge for this one.
		["TaxId", "customer.tax_id"],
		["Quote", "quote"],
		["BillingMeter", "billing.meter"],
		["BillingCreditGrant", "billing.credit_grant"],
		["BillingCreditBalanceTransaction", "billing.credit_balance_transaction"],
		["InvoicePayment", "invoice_payment"],
		["SetupIntent", "setup_intent"],
		["PaymentLink", "payment_link"],
		["Transfer", "transfer"],
		["ApplicationFee", "application_fee"],
		["Topup", "topup"],
		["Review", "review"],
		["EarlyFraudWarning", "radar.early_fraud_warning"],
	] as [StripeEndpointName, string][])(
		"test_new_resource_is_webhook_routable %s",
		(resource, prefix) => {
			expect(STRIPE_WEBHOOK_EVENTS[resource]).toBe(prefix);
		},
	);

	it.each([
		"SubscriptionItem",
		"SetupAttempt",
		"ShippingRate",
		"Event",
		"BillingCreditBalanceSummary",
		"EntitlementsFeature",
		"EntitlementsActiveEntitlement",
	] as StripeEndpointName[])(
		"test_resource_without_stripe_event_stays_api_sweep_only %s",
		(resource) => {
			expect(STRIPE_WEBHOOK_EVENTS).not.toHaveProperty(resource);
		},
	);
});
