/**
 * PostHog's tests of classifying a sync's failure, at `6e7cc9f`: from
 * `temporal/data_imports/sources/stripe/tests/test_stripe_source.py`, the
 * error cases of `TestStripeSource`, here through the merged classification
 * rather than the source's maps alone (`stripe.test.ts` has those); from
 * `tests/e2e/test_external_data_job.py`, what
 * `update_external_data_job_model` decides for a source's errors and the
 * shared ones; and from `workflow_activities/tests/test_import_data_sync.py`,
 * what `_handle_import_error` decides for shared and source-classified ones.
 *
 * Left out: the cases that need a source Plovent has no errors for (a
 * Postgres `NoSuchTableError`), the classification by exception type (a
 * deleted schema, the REST client's, an integration-service failure,
 * Temporal's timeouts and cancellations), the app-database failures PostHog
 * keeps from disabling a schema, and the retry-exhausted rewrites.
 */

import { describe, expect, it } from "vitest";
import {
	ANY_SOURCE_ERRORS,
	classifyError,
	classifySourceError,
	MISSING_INTEGRATION_MESSAGE,
	nonRetryableErrors,
	SOURCE_ERRORS,
} from "./source-errors.ts";
import { MISSING_PRIMARY_KEY_DISABLED_MESSAGE } from "./cursor.ts";
import { STRIPE_NON_RETRYABLE_ERRORS } from "./stripe.ts";

describe("TestStripeSource", () => {
	it.each([
		// A 403 raised mid-sync, which reads "Request <id>: <message>", with no class name.
		"Request req_Zb0EgUuheEd4gf: Permission denied. The provided key 'rk_live_***j4va7j' does not have the required permissions for this endpoint on account 'acct_123'. Enabling \"Prices Read\" ('plan_read') permissions on this key would allow this request to continue.",
		"Request req_abc123: Only Stripe Connect platforms can work with other accounts. If you specified a client_id parameter, make sure it's correct.",
		"401 Client Error: Unauthorized for url: https://api.stripe.com/v1/customers",
		"403 Client Error: Forbidden for url: https://api.stripe.com/v1/prices",
		"The API key provided does not allow requests from your IP address.",
		"The API key provided does not allow requests from your IP address (1.2.3.4).",
		"The provided key 'sk_test_***qPsl' does not have access to account 'stripe_s***less' (or that account does not exist). Application access may have been revoked.",
		"Request req_abc123: This API call cannot be made with a publishable API key. Please use a secret API key. You can find a list of your API keys at https://dashboard.stripe.com/account/apikeys.",
		"Request req_abc123: error_details_unknown",
		"Request req_abc123: You cannot access the connected accounts of your platform's connected accounts.",
	])("test_non_retryable_errors_match_permission_failures %#", (observed) => {
		expect(classifySourceError("Stripe", observed).retryable).toBe(false);
	});

	it("test_account_access_rejection_keeps_its_actionable_message", () => {
		// The catch-all `PermissionError` matches this too; it comes last, or Stripe's raw text would win.
		const { retryable, userMessage } = classifySourceError(
			"Stripe",
			"PermissionError: The provided key 'rk_live_***AAAA' does not have access to account 'acct_example' (or that account does not exist). Application access may have been revoked.",
		);
		expect(retryable).toBe(false);
		expect(userMessage).toContain("isn't authorized for the configured Stripe account");
	});

	it("test_connect_account_topology_rejection_has_actionable_message", () => {
		const { userMessage } = classifySourceError(
			"Stripe",
			"Request req_abc123: You cannot access the connected accounts of your platform's connected accounts.",
		);
		expect(userMessage).toContain("Account id");
	});

	it.each([
		"HTTPSConnectionPool(host='api.stripe.com', port=443): Read timed out.",
		"500 Server Error: Internal Server Error for url: https://api.stripe.com/v1/charges",
		"Connection reset by peer",
		// Rate limits are transient and must never turn a source off.
		"Request req_abc123: Request rate limit exceeded. You can learn more about rate limits here https://stripe.com/docs/rate-limits.",
	])("test_non_retryable_errors_do_not_match_transient %#", (observed) => {
		expect(classifySourceError("Stripe", observed)).toMatchObject({
			retryable: true,
			userMessage: null,
		});
	});

	it.each([
		"Request req_abc123: Request rate limit exceeded. You can learn more about rate limits here https://stripe.com/docs/rate-limits.",
		"Request req_abc123: Error while communicating with one of our backends.  Sorry about that!  We have been notified of the problem.  If you have any questions, we can help at https://support.stripe.com/.",
		"Request req_abc123: Sorry, something went wrong. We've already been notified of the problem, but if you need any help, you can reach us at https://support.stripe.com/contact.",
		"Request req_hOaEpFmCP1VADa: An unknown error occurred",
	])("test_retryable_errors_match_transient_stripe_errors %#", (observed) => {
		// Retried by Temporal, so logged as a warning rather than reported.
		expect(classifySourceError("Stripe", observed)).toEqual({
			retryable: true,
			userMessage: null,
			transient: true,
		});
	});
});

describe("e2e: test_external_data_job.py", () => {
	it("test_update_external_job_activity_with_retryable_error", () => {
		expect(classifySourceError("Stripe", "Some other retryable error")).toEqual({
			retryable: true,
			userMessage: null,
			transient: false,
		});
	});

	it("test_update_external_job_activity_with_not_source_sepecific_non_retryable_error", () => {
		const first = Object.keys(ANY_SOURCE_ERRORS)[0] ?? "";
		expect(classifySourceError("Postgres", first).retryable).toBe(false);
	});

	it.each([
		"SSLError(MaxRetryError(\"HTTPSConnectionPool(host='example.zendesk.com', port=443): Max retries exceeded with url: /api/v2/users?page%5Bsize%5D=100 (Caused by SSLError(SSLError(1, '[SSL: SSLV3_ALERT_HANDSHAKE_FAILURE] sslv3 alert handshake failure (_ssl.c:1032)')))\"))",
		"SSLError(MaxRetryError(\"HTTPSConnectionPool(host='example.zendesk.com', port=443): Max retries exceeded with url: /api/v2/users?page%5Bsize%5D=100 (Caused by SSLError(SSLError(1, '[SSL: SSLV3_ALERT_HANDSHAKE_FAILURE] sslv3 alert handshake failure (_ssl.c:1010)')))\"))",
	])(
		"test_update_external_job_activity_with_tls_handshake_failure_is_non_retryable %#",
		(error) => {
			const { retryable, userMessage } = classifySourceError("Zendesk", error);
			expect(retryable).toBe(false);
			expect(userMessage).toContain("handshake was rejected");
		},
	);

	it.each(["SSHTunnel auth is not valid", "Exception: SSHTunnel auth is not valid"])(
		"test_invalid_ssh_tunnel_auth_is_non_retryable_for_any_source %s",
		(error) => {
			expect(Object.keys(ANY_SOURCE_ERRORS).some((pattern) => error.includes(pattern))).toBe(true);
			expect(classifySourceError("Postgres", error).retryable).toBe(false);
		},
	);
});

describe("test_import_data_sync.py", () => {
	it.each([
		// Raised in shared code when a keyless table syncs incrementally.
		["primary_key", "Primary key required for incremental syncs"],
		// A self-hosted object storage hostname S3 clients refuse.
		["invalid_endpoint", "Invalid endpoint: http://posthog_objectstorage:19000"],
	])(
		"test_shared_non_retryable_error_routes_through_handler_without_source_opt_in %s",
		(_name, message) => {
			expect(classifyError(message, { nonRetryable: {}, retryable: [] }).retryable).toBe(false);
		},
	);

	it("test_source_classified_retryable_error_logged_as_warning_not_exception", () => {
		const error =
			"Mixpanel API error (retryable): status=429, url=https://data.mixpanel.com/api/2.0/export";
		expect(
			classifyError(error, { nonRetryable: {}, retryable: ["Mixpanel API error (retryable)"] }),
		).toEqual({ retryable: true, userMessage: null, transient: true });
	});
});

describe("the merge (from the code)", () => {
	it("puts the shared patterns first, a source's own message winning where both name one", () => {
		const merged = Object.entries(nonRetryableErrors(SOURCE_ERRORS.Stripe));
		const keys = merged.map(([pattern]) => pattern);
		expect(keys.slice(0, Object.keys(ANY_SOURCE_ERRORS).length)).toEqual(
			Object.keys(ANY_SOURCE_ERRORS),
		);
		// Stripe names "Missing integration ID" too: its message, in the shared place.
		expect(Object.fromEntries(merged)["Missing integration ID"]).toBe(
			STRIPE_NON_RETRYABLE_ERRORS["Missing integration ID"],
		);
		expect(keys.at(-1)).toBe("PermissionError");
		expect(classifySourceError("Stripe", "ValueError: Missing integration ID").userMessage).toBe(
			"Integration ID is not configured. Please reconnect your Stripe account.",
		);
		expect(classifySourceError("Postgres", "ValueError: Missing integration ID").userMessage).toBe(
			MISSING_INTEGRATION_MESSAGE,
		);
	});

	it("shows the error's own text where the first match's message is null", () => {
		expect(
			classifySourceError(
				"Stripe",
				"PermissionError: Request req_1: The provided key 'rk_live_***AAAA' does not have the required permissions for this endpoint. Having the 'rak_plan_read' permission would allow this request to continue.",
			),
		).toEqual({ retryable: false, userMessage: null, transient: false });
	});

	it("matches ignoring case, with line breaks read as spaces", () => {
		expect(classifySourceError("Stripe", "expired api key PROVIDED: rk_live_***").userMessage).toBe(
			"Your Stripe API key has expired. Please create a new key and reconnect.",
		);
		expect(
			classifySourceError("Postgres", "Primary key required\nfor incremental syncs").userMessage,
		).toBe(MISSING_PRIMARY_KEY_DISABLED_MESSAGE);
		expect(
			classifySourceError("Stripe", "Request req_1: Invalid API Key\tprovided: sk_test_***")
				.retryable,
		).toBe(false);
	});

	it("reads a source it has no errors for against the shared ones alone", () => {
		expect(classifySourceError("Hubspot", "PermissionError: nope").retryable).toBe(true);
		expect(classifySourceError("toString", "PermissionError: nope").retryable).toBe(true);
	});
});
