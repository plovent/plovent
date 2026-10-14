/**
 * Stripe's webhooks, below the route: signatures, signing secrets, what a
 * delivery names, the endpoint's events, and the endpoint at Stripe.
 *
 * Ported, each named after the test it ports:
 * - stripe-python 12.2.0's `tests/test_webhook.py` (MIT): every
 *   `TestWebhookSignature` case, and `TestWebhook`'s header and bytes cases;
 *   its JSON case is the route's (`packages/api/src/warehouse-webhooks.node.test.ts`).
 * - PostHog's at `938cae8f0d`: `sources/stripe/tests/test_stripe_source.py`'s
 *   object-type halves of `TestWebhookEventMapping`, and
 *   `TestCreateWebhookPermissionErrorCopy` and `TestCreateWebhookLimitErrorCopy`;
 *   `tests/e2e/stripe/test_stripe_source.py`'s `TestAllKnownWebhookEvents`,
 *   `TestCreateWebhook` and `TestUpdateWebhookEvents`, over a stand-in Stripe
 *   where PostHog's mock its client; `common/test/test_webhook_s3.py`'s five
 *   `test_webhook_enabled_conditions` rows for a table that can be polled;
 *   and `DW/tests/test_webhook_subscription_stale_check.py` as
 *   `missing_events`, Subscription's events found where Stripe sends them.
 *
 * And plovent's own: Stripe's signature computed by Stripe's own code for a
 * fixed timestamp (Stripe publishes none), a rolled secret's 24 hours, the
 * tolerance's edges, a signature of another length.
 */

import { secretBox } from "@plovent/secrets";
import { describe, expect, it } from "vitest";
import { StripeApiError } from "./stripe-read.ts";
import { fakeStripe } from "./stripe-webhook.fixture.ts";
import {
	createStripeWebhookEndpoint,
	deleteStripeWebhookEndpoint,
	isHttpsUrl,
	isStripeWebhookTable,
	liveWebhookSecrets,
	missingStripeWebhookEvents,
	openWebhookSecrets,
	readStripeWebhookEndpoint,
	reconcileStripeWebhookEvents,
	sealWebhookSecrets,
	STRIPE_SECRET_OVERLAP_MS,
	stripeDelivery,
	stripeKeyLivemode,
	stripeSignature,
	stripeTablesOfObjectType,
	stripeWebhookRefusal,
	stripeWebhookUrl,
	verifyStripeSignature,
	WEBHOOK_ERRORS,
	WEBHOOK_TEXTS,
	webhookClient,
	webhookCreationBlockedReason,
	webhookCreationError,
	webhookDrainable,
	webhookState,
	withWebhookSecret,
} from "./stripe-webhook.ts";
import {
	STRIPE_OBJECT_TYPES,
	STRIPE_WEBHOOK_ENDPOINT_EVENTS,
	STRIPE_WEBHOOK_EVENTS,
	STRIPE_WEBHOOK_TABLES,
	type StripeEndpointName,
	stripeEventObjectType,
	stripeTableEvents,
} from "./stripe.ts";

/** stripe-python's `DUMMY_WEBHOOK_PAYLOAD` and `DUMMY_WEBHOOK_SECRET`, byte for byte. */
const DUMMY_WEBHOOK_PAYLOAD = `{
  "id": "evt_test_webhook",
  "object": "event",
  "data": { "object": { "id": "rdr_123", "object": "terminal.reader" } }
}`;
const DUMMY_WEBHOOK_SECRET = "whsec_test_secret";

const bytes = (text: string) => new TextEncoder().encode(text);
const NOW = 1_700_000_000;

/** stripe-python's `generate_header`. */
async function generateHeader(
	options: {
		timestamp?: number;
		payload?: string;
		secret?: string;
		scheme?: string;
		signature?: string;
	} = {},
): Promise<string> {
	const timestamp = options.timestamp ?? NOW;
	const signature =
		options.signature ??
		(await stripeSignature(
			options.secret ?? DUMMY_WEBHOOK_SECRET,
			timestamp,
			options.payload ?? DUMMY_WEBHOOK_PAYLOAD,
		));
	return `t=${timestamp},${options.scheme ?? "v1"}=${signature}`;
}

const verify = (header: string | null, tolerance?: number, secrets = [DUMMY_WEBHOOK_SECRET]) =>
	verifyStripeSignature(bytes(DUMMY_WEBHOOK_PAYLOAD), header, secrets, NOW, tolerance);

describe("Stripe's signature, as Stripe's own code computes it", () => {
	it("is stripe-python's `_compute_signature` of its dummy payload at t=1700000000", async () => {
		// `WebhookSignature._compute_signature("1700000000." + DUMMY_WEBHOOK_PAYLOAD, "whsec_test_secret")`.
		expect(await stripeSignature(DUMMY_WEBHOOK_SECRET, 1_700_000_000, DUMMY_WEBHOOK_PAYLOAD)).toBe(
			"3bfab77baf5f7b6991a46c9b53b6547d7afc56148b10468fcad9f35c1992ffbd",
		);
		// Over the raw bytes as over the text.
		expect(
			await stripeSignature(DUMMY_WEBHOOK_SECRET, 1_700_000_000, bytes(DUMMY_WEBHOOK_PAYLOAD)),
		).toBe("3bfab77baf5f7b6991a46c9b53b6547d7afc56148b10468fcad9f35c1992ffbd");
	});
});

describe("stripe-python's TestWebhookSignature", () => {
	it("test_raise_on_malformed_header", async () => {
		expect(await verify("i'm not even a real signature header")).toBe("unparseable");
	});

	it("test_raise_on_no_signatures_with_expected_scheme", async () => {
		expect(await verify(await generateHeader({ scheme: "v0" }))).toBe("unparseable");
	});

	it("test_raise_on_no_valid_signatures_for_payload", async () => {
		expect(await verify(await generateHeader({ signature: "bad_signature" }))).toBe("mismatch");
	});

	it("test_raise_on_timestamp_outside_tolerance", async () => {
		expect(await verify(await generateHeader({ timestamp: NOW - 15 }), 10)).toBe("expired");
	});

	it("test_valid_header_and_signature", async () => {
		expect(await verify(await generateHeader(), 10)).toBe("ok");
	});

	it("test_header_contains_valid_signature", async () => {
		expect(await verify(`${await generateHeader()},v1=bad_signature`, 10)).toBe("ok");
	});

	it("test_timestamp_off_but_no_tolerance", async () => {
		expect(await verify(await generateHeader({ timestamp: 12345 }), 0)).toBe("ok");
	});
});

describe("stripe-python's TestWebhook", () => {
	it("test_construct_event", async () => {
		expect(await verify(await generateHeader())).toBe("ok");
	});

	it("test_raise_on_invalid_header", async () => {
		expect(await verify("bad_header")).toBe("unparseable");
	});

	it("test_construct_event_from_bytes", async () => {
		const header = await generateHeader();
		expect(
			await verifyStripeSignature(
				bytes(DUMMY_WEBHOOK_PAYLOAD),
				header,
				[DUMMY_WEBHOOK_SECRET],
				NOW,
			),
		).toBe("ok");
	});
});

describe("PostHog's template's signature cases (test_webhook_template.py)", () => {
	it("test_missing_signature_returns_400: no header", async () => {
		expect(await verify(null)).toBe("missing");
		expect(await verify("")).toBe("missing");
	});

	it.each([
		["no_parts", "garbage"],
		["missing_v1", "t=12345"],
		["missing_timestamp", "v1=abcdef"],
	])("test_unparseable_signature_returns_400 %s", async (_name, header) => {
		expect(await verify(header)).toBe("unparseable");
	});

	it("test_invalid_signature_returns_400: signed with another secret", async () => {
		expect(await verify(await generateHeader({ secret: "wrong_secret" }))).toBe("mismatch");
	});
});

describe("the signature's edges", () => {
	it("takes two v1s from a rolled secret, and refuses the old secret's after 24 hours", async () => {
		const at = NOW * 1000;
		let secrets = withWebhookSecret([], "whsec_old", at);
		secrets = withWebhookSecret(secrets, "whsec_new", at + 1000);
		const old = await stripeSignature("whsec_old", NOW, DUMMY_WEBHOOK_PAYLOAD);
		const current = await stripeSignature("whsec_new", NOW, DUMMY_WEBHOOK_PAYLOAD);
		// Stripe signs with both during the overlap, one v1 each.
		const header = `t=${NOW},v1=${old},v1=${current}`;
		expect(await verify(header, undefined, liveWebhookSecrets(secrets, at + 2000))).toBe("ok");
		// A delivery signed with the old one alone is taken while it lives.
		expect(
			await verify(`t=${NOW},v1=${old}`, undefined, liveWebhookSecrets(secrets, at + 2000)),
		).toBe("ok");
		const later = at + 1000 + STRIPE_SECRET_OVERLAP_MS;
		expect(liveWebhookSecrets(secrets, later)).toEqual(["whsec_new"]);
		expect(await verify(`t=${NOW},v1=${old}`, undefined, liveWebhookSecrets(secrets, later))).toBe(
			"mismatch",
		);
	});

	it("takes a timestamp 300 seconds old, refuses one 301, and takes one from the future", async () => {
		const at = (timestamp: number) =>
			verifyStripeSignature(bytes(DUMMY_WEBHOOK_PAYLOAD), `t=${timestamp},v1=placeholder`, [], NOW);
		expect(await at(NOW)).toBe("mismatch");
		const signed = async (timestamp: number) =>
			verifyStripeSignature(
				bytes(DUMMY_WEBHOOK_PAYLOAD),
				await generateHeader({ timestamp }),
				[DUMMY_WEBHOOK_SECRET],
				NOW,
			);
		expect(await signed(NOW - 300)).toBe("ok");
		expect(await signed(NOW - 301)).toBe("expired");
		expect(await signed(NOW + 3600)).toBe("ok");
	});

	it("refuses a body changed by one whitespace byte", async () => {
		const header = await generateHeader();
		const changed = DUMMY_WEBHOOK_PAYLOAD.replace('{ "object"', '{  "object"');
		expect(changed).not.toBe(DUMMY_WEBHOOK_PAYLOAD);
		expect(await verifyStripeSignature(bytes(changed), header, [DUMMY_WEBHOOK_SECRET], NOW)).toBe(
			"mismatch",
		);
	});

	it("refuses a v1 of another length without throwing", async () => {
		const good = await stripeSignature(DUMMY_WEBHOOK_SECRET, NOW, DUMMY_WEBHOOK_PAYLOAD);
		expect(await verify(`t=${NOW},v1=${good.slice(0, 63)}`)).toBe("mismatch");
		expect(await verify(`t=${NOW},v1=${good}00`)).toBe("mismatch");
		expect(await verify(`t=${NOW},v1=${"é".repeat(64)}`)).toBe("mismatch");
	});

	it("refuses a timestamp that is not a whole number", async () => {
		const good = await stripeSignature(DUMMY_WEBHOOK_SECRET, NOW, DUMMY_WEBHOOK_PAYLOAD);
		expect(await verify(`t=${NOW}.5,v1=${good}`)).toBe("unparseable");
		expect(await verify(`t=soon,v1=${good}`)).toBe("unparseable");
	});
});

describe("signing secrets", () => {
	it("keeps the same secret set again as it is", () => {
		const once = withWebhookSecret([], "whsec_a", 1);
		expect(withWebhookSecret(once, "whsec_a", 2)).toEqual(once);
	});

	it("drops secrets past their time, and never lengthens one's", () => {
		let secrets = withWebhookSecret([], "whsec_a", 0);
		secrets = withWebhookSecret(secrets, "whsec_b", 1000);
		secrets = withWebhookSecret(secrets, "whsec_c", 2000);
		expect(secrets.map((one) => [one.secret, one.expires_at])).toEqual([
			["whsec_a", 1000 + STRIPE_SECRET_OVERLAP_MS],
			["whsec_b", 2000 + STRIPE_SECRET_OVERLAP_MS],
			["whsec_c", null],
		]);
		const later = withWebhookSecret(secrets, "whsec_d", 1500 + STRIPE_SECRET_OVERLAP_MS);
		expect(later.map((one) => one.secret)).toEqual(["whsec_b", "whsec_c", "whsec_d"]);
	});

	it("are sealed to their source, and open for it alone", async () => {
		const box = await secretBox(btoa(String.fromCharCode(...new Uint8Array(32).fill(7))));
		const secrets = withWebhookSecret([], "whsec_a", 5);
		const sealed = await sealWebhookSecrets(box, "src-1", secrets);
		expect(sealed).not.toContain("whsec_a");
		expect(await openWebhookSecrets(box, "src-1", sealed)).toEqual(secrets);
		await expect(openWebhookSecrets(box, "src-2", sealed)).rejects.toThrow();
		expect(await openWebhookSecrets(box, "src-1", null)).toEqual([]);
	});
});

describe("what a delivery names", () => {
	const event = (fields: Record<string, unknown> = {}) => ({
		id: "evt_1",
		type: "invoice.paid",
		livemode: false,
		data: { object: { id: "in_1", object: "invoice" } },
		...fields,
	});
	const own = { account: null, livemode: false };

	it("is its object's type and id", () => {
		expect(stripeDelivery(event(), own)).toEqual({
			kind: "notice",
			objectType: "invoice",
			objectId: "in_1",
		});
	});

	it("skips another Connect account's events, and any account's for a source of none", () => {
		const connected = { account: "acct_1", livemode: false };
		expect(stripeDelivery(event({ account: "acct_1" }), connected).kind).toBe("notice");
		expect(stripeDelivery(event({ account: "acct_2" }), connected)).toEqual({
			kind: "skip",
			text: WEBHOOK_TEXTS.otherAccount,
		});
		expect(stripeDelivery(event(), connected)).toEqual({
			kind: "skip",
			text: WEBHOOK_TEXTS.otherAccount,
		});
		expect(stripeDelivery(event({ account: "acct_1" }), own)).toEqual({
			kind: "skip",
			text: WEBHOOK_TEXTS.otherAccount,
		});
	});

	it("skips the other mode's events, where the key says its mode", () => {
		expect(stripeDelivery(event({ livemode: true }), own)).toEqual({
			kind: "skip",
			text: WEBHOOK_TEXTS.otherMode,
		});
		expect(stripeDelivery(event({ livemode: true }), { account: null, livemode: null }).kind).toBe(
			"notice",
		);
		expect(stripeKeyLivemode("rk_live_abc")).toBe(true);
		expect(stripeKeyLivemode("sk_test_abc")).toBe(false);
		expect(stripeKeyLivemode("whatever")).toBeNull();
	});

	it("test_returns_200_when_object_type_is_missing: PostHog's text", () => {
		expect(stripeDelivery(event({ data: { object: { id: "obj_1" } } }), own)).toEqual({
			kind: "skip",
			text: "No object type found, skipping",
		});
	});

	it("skips an object with no id", () => {
		expect(stripeDelivery(event({ data: { object: { object: "invoice" } } }), own)).toEqual({
			kind: "skip",
			text: WEBHOOK_TEXTS.noObjectId,
		});
	});

	it("routes a type to the webhook tables of it", () => {
		expect(stripeTablesOfObjectType("invoice")).toEqual(["Invoice"]);
		expect(stripeTablesOfObjectType("subscription")).toEqual(["Subscription"]);
		expect(stripeTablesOfObjectType("payment_method")).toEqual(["CustomerPaymentMethod"]);
		// Kept from webhooks here: TaxId's events, and objects only a snapshot fills.
		expect(stripeTablesOfObjectType("tax_id")).toEqual([]);
		expect(stripeTablesOfObjectType("discount")).toEqual([]);
		expect(stripeTablesOfObjectType("terminal.reader")).toEqual([]);
	});
});

describe("the endpoint's events (TestAllKnownWebhookEvents, TestWebhookEventMapping)", () => {
	it("are 125, each once", () => {
		expect(STRIPE_WEBHOOK_ENDPOINT_EVENTS).toHaveLength(125);
		expect(new Set(STRIPE_WEBHOOK_ENDPOINT_EVENTS).size).toBe(125);
	});

	it("test_only_emits_events_under_mapped_prefixes", () => {
		const prefixes = new Set(Object.values(STRIPE_WEBHOOK_EVENTS));
		for (const event of STRIPE_WEBHOOK_ENDPOINT_EVENTS) {
			expect(
				[...prefixes].some((prefix) => event.startsWith(`${prefix}.`)),
				event,
			).toBe(true);
		}
	});

	it("test_includes_revenue_critical_resource_events", () => {
		for (const expected of [
			"charge.captured",
			"customer.created",
			"invoice.created",
			"customer.subscription.created",
		])
			expect(STRIPE_WEBHOOK_ENDPOINT_EVENTS).toContain(expected);
		expect(
			STRIPE_WEBHOOK_ENDPOINT_EVENTS.some((event) => event.startsWith("charge.dispute.")),
		).toBe(true);
	});

	it("test_billing_alert_events_not_subscribed", () => {
		expect(STRIPE_WEBHOOK_ENDPOINT_EVENTS.some((event) => event.startsWith("billing.alert."))).toBe(
			false,
		);
		expect(STRIPE_WEBHOOK_ENDPOINT_EVENTS.some((event) => event.startsWith("billing.meter."))).toBe(
			true,
		);
	});

	it("test_every_subscribed_event_can_populate_a_table: each event's object is a webhook table's rows", () => {
		const kept = new Set(STRIPE_WEBHOOK_TABLES.map((name) => STRIPE_OBJECT_TYPES[name]));
		for (const event of STRIPE_WEBHOOK_ENDPOINT_EVENTS) {
			const objectType = stripeEventObjectType(event);
			expect(objectType, event).not.toBeNull();
			expect(kept.has(objectType as string), `${event} carries ${objectType}`).toBe(true);
		}
	});

	it("names an event for every webhook table", () => {
		for (const name of STRIPE_WEBHOOK_TABLES)
			expect(stripeTableEvents(name).length, name).toBeGreaterThan(0);
		expect(STRIPE_WEBHOOK_TABLES).toHaveLength(31);
	});

	it("leaves out the families that reach no table here", () => {
		for (const family of ["account.", "customer.source.", "customer.discount.", "customer.tax_id."])
			expect(
				STRIPE_WEBHOOK_ENDPOINT_EVENTS.some((event) => event.startsWith(family)),
				family,
			).toBe(false);
		expect(STRIPE_WEBHOOK_ENDPOINT_EVENTS).not.toContain("invoice.upcoming");
		expect(STRIPE_WEBHOOK_ENDPOINT_EVENTS).not.toContain("application_fee.refund.updated");
	});

	it.each([
		["PaymentIntent", "payment_intent", "payment_intent"],
		["CheckoutSession", "checkout.session", "checkout.session"],
		["SubscriptionSchedule", "subscription_schedule", "subscription_schedule"],
		["PromotionCode", "promotion_code", "promotion_code"],
		["Plan", "plan", "plan"],
		["TaxRate", "tax_rate", "tax_rate"],
		["Quote", "quote", "quote"],
		["BillingMeter", "billing.meter", "billing.meter"],
		["BillingCreditGrant", "billing.credit_grant", "billing.credit_grant"],
		[
			"BillingCreditBalanceTransaction",
			"billing.credit_balance_transaction",
			"billing.credit_balance_transaction",
		],
		["InvoicePayment", "invoice_payment", "invoice_payment"],
		["SetupIntent", "setup_intent", "setup_intent"],
		["PaymentLink", "payment_link", "payment_link"],
		["Transfer", "transfer", "transfer"],
		["ApplicationFee", "application_fee", "application_fee"],
		["Topup", "topup", "topup"],
		["Review", "review", "review"],
		["EarlyFraudWarning", "radar.early_fraud_warning", "radar.early_fraud_warning"],
	] as [StripeEndpointName, string, string][])(
		"test_new_resource_is_webhook_routable %s: its object type, and an event of it subscribed",
		(resource, prefix, objectType) => {
			expect(STRIPE_OBJECT_TYPES[resource]).toBe(objectType);
			expect(STRIPE_WEBHOOK_ENDPOINT_EVENTS.some((event) => event.startsWith(`${prefix}.`))).toBe(
				true,
			);
		},
	);

	it("test_new_resource_is_webhook_routable TaxId: mapped as PostHog maps it, kept from webhooks here", () => {
		expect(STRIPE_OBJECT_TYPES.TaxId).toBe("tax_id");
		expect(isStripeWebhookTable("TaxId")).toBe(false);
		expect(
			STRIPE_WEBHOOK_ENDPOINT_EVENTS.some((event) => event.startsWith("customer.tax_id.")),
		).toBe(false);
	});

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
		(name) => {
			expect(STRIPE_OBJECT_TYPES).not.toHaveProperty(name);
			expect(isStripeWebhookTable(name)).toBe(false);
		},
	);
});

describe("which tables sync by webhook", () => {
	it("are those Stripe's events carry and Stripe reads back", () => {
		expect(isStripeWebhookTable("Invoice")).toBe(true);
		expect(isStripeWebhookTable("CustomerPaymentMethod")).toBe(true);
		for (const name of ["BalanceTransaction", "TaxId", "Discount", "CustomerPaymentMethodHistory"])
			expect(isStripeWebhookTable(name), name).toBe(false);
	});

	it("refuse the rest, saying why", () => {
		expect(stripeWebhookRefusal("Charge")).toBeNull();
		expect(stripeWebhookRefusal("SubscriptionItem")).toBe(
			"SubscriptionItem can't sync by webhook: no Stripe event carries it",
		);
		expect(stripeWebhookRefusal("BalanceTransaction")).toBe(
			"BalanceTransaction can't sync by webhook: no Stripe event carries it",
		);
		expect(stripeWebhookRefusal("TaxId")).toMatch(/^TaxId can't sync by webhook/);
		expect(stripeWebhookRefusal("Discount")).toMatch(/^Discount can't sync by webhook here/);
	});
});

describe("whether a table drains (test_webhook_enabled_conditions)", () => {
	it.each([
		["no_hog_function", false, true, true, false, false],
		["not_webhook", true, false, true, false, false],
		["initial_sync_not_complete", true, true, false, false, false],
		["reset_pipeline_true", true, true, true, true, false],
		["all_conditions_met", true, true, true, false, true],
	])("%s", (_name, webhookExists, isWebhook, initialSyncComplete, resetPipeline, expected) => {
		expect(webhookDrainable({ webhookExists, isWebhook, initialSyncComplete, resetPipeline })).toBe(
			expected,
		);
	});
});

describe("missing events (test_webhook_subscription_stale_check.py)", () => {
	it("test_reports_only_when_a_schemas_own_events_are_missing: own events unsubscribed", () => {
		expect(missingStripeWebhookEvents(["invoice.paid"], ["Charge"])).toEqual(
			stripeTableEvents("Charge").sort(),
		);
	});

	it("test_reports_only_when_a_schemas_own_events_are_missing: own events subscribed", () => {
		expect(missingStripeWebhookEvents(stripeTableEvents("Charge"), ["Charge"])).toEqual([]);
	});

	it("test_reports_only_when_a_schemas_own_events_are_missing: wildcard", () => {
		expect(missingStripeWebhookEvents(["*"], ["Charge", "Customer"])).toEqual([]);
	});

	it("test_only_flags_schemas_whose_own_events_are_unsubscribed", () => {
		expect(missingStripeWebhookEvents(stripeTableEvents("Charge"), ["Charge", "Customer"])).toEqual(
			stripeTableEvents("Customer").sort(),
		);
	});

	it("Subscription's events are found where Stripe sends them: customer.subscription.*", () => {
		const missing = missingStripeWebhookEvents(["customer.created"], ["Subscription"]);
		expect(missing.length).toBeGreaterThan(0);
		expect(missing.every((event) => event.startsWith("customer.subscription."))).toBe(true);
		expect(missingStripeWebhookEvents(stripeTableEvents("Subscription"), ["Subscription"])).toEqual(
			[],
		);
	});
});

describe("a webhook's state", () => {
	it("needs setup without a secret, else is the endpoint as Stripe reports it", () => {
		expect(webhookState(false, { exists: true, status: "enabled", error: null })).toBe(
			"needs_setup",
		);
		expect(webhookState(true, { exists: true, status: "enabled", error: null })).toBe("healthy");
		expect(webhookState(true, { exists: true, status: "disabled", error: null })).toBe("disabled");
		expect(webhookState(true, { exists: false, status: null, error: null })).toBe("missing");
		expect(webhookState(true, { exists: false, status: null, error: "no read" })).toBe("unknown");
		expect(webhookState(true, null)).toBe("unknown");
	});

	it("is sent to an HTTPS URL of the source's own", () => {
		expect(stripeWebhookUrl("https://plovent.example/", "src-1")).toBe(
			"https://plovent.example/v0/webhooks/stripe/src-1",
		);
		expect(isHttpsUrl("https://plovent.example")).toBe(true);
		expect(isHttpsUrl("http://localhost:8787")).toBe(false);
		expect(isHttpsUrl(undefined)).toBe(false);
	});
});

describe("the endpoint at Stripe", () => {
	const credentials = { stripe_secret_key: "rk_test_123", stripe_account_id: null };
	const client = (stripe: ReturnType<typeof fakeStripe>) =>
		webhookClient(credentials, { fetch: stripe.fetch, sleep: async () => {} });
	const URL = "https://plovent.example/v0/webhooks/stripe/src-1";

	it("test_creates_endpoint_with_full_known_event_set: every pinned event, no version pinned, its secret back", async () => {
		const stripe = fakeStripe();
		const made = await createStripeWebhookEndpoint(client(stripe), URL, "plovent-webhook-src-1-1");
		expect(made).toMatchObject({ ok: true, endpoint: { id: "we_1", secret: "whsec_made_1" } });
		const [request] = stripe.asked("POST", /^\/v1\/webhook_endpoints$/);
		expect(request?.form.url).toBe(URL);
		expect(request?.form.enabled_events).toEqual([...STRIPE_WEBHOOK_ENDPOINT_EVENTS]);
		expect(request?.form.description).toBe("plovent data warehouse webhook");
		// A delivery is read only for what no version moves: the endpoint sends the account's.
		expect(request?.form).not.toHaveProperty("api_version");
		expect(request?.headers.get("idempotency-key")).toBe("plovent-webhook-src-1-1");
		expect(request?.headers.get("stripe-version")).toBe("2024-09-30.acacia");
	});

	it("makes one endpoint for a key asked twice, as Stripe's idempotency answers", async () => {
		const stripe = fakeStripe();
		const first = await createStripeWebhookEndpoint(client(stripe), URL, "plovent-webhook-src-1-1");
		const again = await createStripeWebhookEndpoint(client(stripe), URL, "plovent-webhook-src-1-1");
		expect(again).toEqual(first);
		expect(stripe.endpoints.size).toBe(1);
	});

	it("test_permission_error_returns_actionable_failure", async () => {
		const stripe = fakeStripe();
		stripe.refuse("POST", /^\/v1\/webhook_endpoints$/, 403, {
			error: { type: "invalid_request_error", message: "403 Forbidden" },
		});
		const made = await createStripeWebhookEndpoint(client(stripe), URL, "k");
		expect(made).toMatchObject({ ok: false, answered: true });
		expect(made.ok ? "" : made.error).toContain(
			"Give it Write access on Webhook endpoints in Stripe, then select Try again",
		);
	});

	describe("test_account_access_error_points_to_manual_setup", () => {
		it.each([
			["message", new Error("The provided key does not have access to account 'acct_123'.")],
			["revoked", new Error("Application access may have been revoked.")],
			[
				"account_invalid_code",
				new StripeApiError("PermissionError", "403 Forbidden", {
					json: { error: { code: "account_invalid" } },
				}),
			],
		])("%s", (_name, error) => {
			const message = webhookCreationError(error, "api_key");
			expect(message.toLowerCase()).toContain("account");
			expect(message).not.toContain("Failed to create webhook automatically");
			expect(message).not.toContain("permission to create webhooks");
			expect(message).toBe(WEBHOOK_ERRORS.accountAccess);
		});
	});

	describe("test_permission_error_message_matches_auth_method", () => {
		it.each([
			[
				"api_key",
				"forbidden",
				"Give it Write access on Webhook endpoints in Stripe, then select Try again",
				null,
			],
			["oauth", "forbidden", "cannot create webhooks", "reconnect"],
			[
				"oauth",
				"You do not have permission to configure webhook endpoints on connected accounts.",
				"on your platform account in Stripe",
				"reconnect",
			],
		] as const)("%s: %s", (authMethod, stripeMessage, expected, unreachable) => {
			const error = new StripeApiError("PermissionError", stripeMessage);
			const message = webhookCreationError(error, authMethod);
			expect(message).toContain(expected);
			if (unreachable) expect(message).not.toContain(unreachable);
		});
	});

	it("test_webhook_limit_error_gives_actionable_message", () => {
		const message = webhookCreationError(
			new StripeApiError(
				"InvalidRequestError",
				"You have reached the maximum of 100 test webhook endpoints.",
			),
			"api_key",
		);
		expect(message).toContain("webhook endpoint limit");
		expect(message).toContain("manually");
	});

	it("says anything else as PostHog's fallback", () => {
		expect(webhookCreationError(new Error("boom"), "api_key")).toBe(
			"Failed to create webhook automatically: boom",
		);
	});

	it("is not even asked where it can never be made: a Connect account's, an OAuth connection's", () => {
		expect(
			webhookCreationBlockedReason({
				...credentials,
				stripe_account_id: "acct_1",
				authMethod: "api_key",
			}),
		).toBe(WEBHOOK_ERRORS.connectedAccount);
		expect(webhookCreationBlockedReason({ ...credentials, authMethod: "oauth" })).toBe(
			WEBHOOK_ERRORS.oauth,
		);
		expect(webhookCreationBlockedReason({ ...credentials, authMethod: "api_key" })).toBeNull();
	});

	it("reads an endpoint by id, or finds it gone", async () => {
		const stripe = fakeStripe();
		const made = await createStripeWebhookEndpoint(client(stripe), URL, "k");
		const id = made.ok ? made.endpoint.id : "";
		expect(await readStripeWebhookEndpoint(client(stripe), id)).toMatchObject({
			exists: true,
			endpoint: { id, status: "enabled", url: URL },
		});
		expect(await readStripeWebhookEndpoint(client(stripe), "we_gone")).toEqual({
			exists: false,
			error: null,
		});
		stripe.refuse("GET", /^\/v1\/webhook_endpoints\//, 403, {
			error: { type: "invalid_request_error", message: "no read" },
		});
		expect(await readStripeWebhookEndpoint(client(stripe), id)).toEqual({
			exists: false,
			error: WEBHOOK_ERRORS.readPermission,
		});
	});

	describe("TestUpdateWebhookEvents", () => {
		async function endpointWith(events: string[]) {
			const stripe = fakeStripe();
			stripe.endpoints.set("we_123", { id: "we_123", url: URL, enabled_events: events });
			return stripe;
		}

		it("test_drift_calls_update_with_merged_set", async () => {
			const stripe = await endpointWith(["charge.captured"]);
			const result = await reconcileStripeWebhookEvents(
				client(stripe),
				{ id: "we_123", enabled_events: ["charge.captured"] },
				["charge.captured", "customer.created"],
			);
			expect(result).toEqual({ success: true, error: null, written: true });
			const [update] = stripe.asked("POST", /^\/v1\/webhook_endpoints\/we_123$/);
			// Merged, never replaced: the events the user had stay.
			expect(update?.form.enabled_events).toEqual(["charge.captured", "customer.created"]);
		});

		it.each([
			["already in sync", ["charge.captured", "customer.created"]],
			["wildcard endpoint", ["*"]],
		])("test_does_not_write_when_no_drift: %s", async (_name, events) => {
			const stripe = await endpointWith(events);
			const result = await reconcileStripeWebhookEvents(
				client(stripe),
				{ id: "we_123", enabled_events: events },
				["charge.captured", "customer.created"],
			);
			expect(result).toEqual({ success: true, error: null, written: false });
			expect(stripe.asked("POST", /webhook_endpoints/)).toEqual([]);
		});

		it("test_permission_error_returns_actionable_failure_without_raising", async () => {
			const stripe = await endpointWith(["charge.captured"]);
			stripe.refuse("POST", /^\/v1\/webhook_endpoints\/we_123$/, 403, {
				error: { type: "invalid_request_error", message: "Forbidden" },
			});
			const result = await reconcileStripeWebhookEvents(
				client(stripe),
				{ id: "we_123", enabled_events: ["charge.captured"] },
				["customer.created"],
			);
			expect(result.success).toBe(false);
			expect(result.error).toContain("Write");
			expect(result.error).toContain("customer.created");
		});

		it("test_empty_desired_is_noop", async () => {
			const stripe = await endpointWith([]);
			const result = await reconcileStripeWebhookEvents(
				client(stripe),
				{ id: "we_123", enabled_events: [] },
				[],
			);
			expect(result.success).toBe(true);
			expect(stripe.requests).toEqual([]);
		});

		it("keeps the events the user added besides the pinned list", async () => {
			const stripe = await endpointWith(["terminal.reader.action_succeeded"]);
			await reconcileStripeWebhookEvents(client(stripe), {
				id: "we_123",
				enabled_events: ["terminal.reader.action_succeeded"],
			});
			const [update] = stripe.asked("POST", /^\/v1\/webhook_endpoints\/we_123$/);
			expect(update?.form.enabled_events).toContain("terminal.reader.action_succeeded");
			expect(update?.form.enabled_events).toHaveLength(126);
		});
	});

	it("deletes an endpoint, one already gone among them", async () => {
		const stripe = fakeStripe();
		const made = await createStripeWebhookEndpoint(client(stripe), URL, "k");
		const id = made.ok ? made.endpoint.id : "";
		expect(await deleteStripeWebhookEndpoint(client(stripe), id)).toEqual({
			success: true,
			error: null,
		});
		expect(stripe.endpoints.size).toBe(0);
		expect(await deleteStripeWebhookEndpoint(client(stripe), id)).toEqual({
			success: true,
			error: null,
		});
		stripe.refuse("DELETE", /webhook_endpoints/, 403, {
			error: { type: "invalid_request_error", message: "Forbidden" },
		});
		expect(await deleteStripeWebhookEndpoint(client(stripe), "we_x")).toEqual({
			success: false,
			error: WEBHOOK_ERRORS.deletePermission,
		});
	});
});
