/**
 * Stripe as PostHog syncs it, as data
 * (`products/warehouse_sources/backend/temporal/data_imports/sources/stripe/`,
 * `settings.py`, `constants.py`, `source.py` and `stripe.py`, at `6e7cc9f`,
 * MIT): its 43 endpoints, which of them append on Stripe's `created`
 * filter, their keys and partitioning, the API version every request pins,
 * the source's form, and the errors that stop a sync.
 *
 * Every endpoint is read newest first (`sort_mode="desc"`) and none merges
 * incrementally: an append run reads below the earliest value seen
 * (`created[lt]`), then above the last (`created[gt]`). Nested endpoints are
 * listed per parent row and only fully refreshed. `Account` has a cursor in
 * PostHog's settings but is no endpoint, so it is left out, as is the
 * unused `INCREMENTAL_ENDPOINTS` list.
 */

import type { SourceField } from "./source-config.ts";
import type { SourceSchema } from "./source-schema.ts";
import type { IncrementalField } from "./types.ts";

/** The Stripe API version PostHog pins requests to, and its only supported one (`STRIPE_API_VERSION_ACACIA`). */
export const STRIPE_API_VERSION = "2024-09-30.acacia";

/** The endpoints, in PostHog's order (`ENDPOINTS`). */
export const STRIPE_ENDPOINTS = [
	"BalanceTransaction",
	"Charge",
	"Customer",
	"Dispute",
	"InvoiceItem",
	"Invoice",
	"Payout",
	"Price",
	"Product",
	"Refund",
	"Subscription",
	"CreditNote",
	"CustomerBalanceTransaction",
	"CustomerPaymentMethod",
	"CustomerPaymentMethodHistory",
	"Coupon",
	"Discount",
	"PaymentIntent",
	"CheckoutSession",
	"SubscriptionItem",
	"SubscriptionSchedule",
	"PromotionCode",
	"Plan",
	"TaxRate",
	"TaxId",
	"Quote",
	"Event",
	"BillingMeter",
	"BillingCreditGrant",
	"BillingCreditBalanceTransaction",
	"BillingCreditBalanceSummary",
	"EntitlementsFeature",
	"EntitlementsActiveEntitlement",
	"InvoicePayment",
	"SetupIntent",
	"SetupAttempt",
	"PaymentLink",
	"Transfer",
	"ApplicationFee",
	"Topup",
	"Review",
	"EarlyFraudWarning",
	"ShippingRate",
] as const;
export type StripeEndpointName = (typeof STRIPE_ENDPOINTS)[number];

/** Stripe's epoch-seconds timestamp, shown as a datetime. */
const epochCursor = (field: string, label: string): IncrementalField => ({
	label,
	type: "datetime",
	field,
	field_type: "integer",
});

const CREATED = [epochCursor("created", "created_at")];

/**
 * The endpoints that append, and the cursor each lists by
 * (`APPEND_ONLY_INCREMENTAL_FIELDS`): every list endpoint that filters on
 * `created`; invoice items on `date`; discounts, which arrive only by
 * webhook, on `start`.
 */
export const STRIPE_APPEND_FIELDS: Readonly<
	Partial<Record<StripeEndpointName, IncrementalField[]>>
> = {
	BalanceTransaction: CREATED,
	Subscription: CREATED,
	Customer: CREATED,
	Product: CREATED,
	Price: CREATED,
	Invoice: CREATED,
	Charge: CREATED,
	Dispute: CREATED,
	InvoiceItem: [epochCursor("date", "date")],
	Payout: CREATED,
	Refund: CREATED,
	CreditNote: CREATED,
	Coupon: CREATED,
	Discount: [epochCursor("start", "start")],
	PaymentIntent: CREATED,
	CheckoutSession: CREATED,
	SubscriptionSchedule: CREATED,
	PromotionCode: CREATED,
	Plan: CREATED,
	TaxRate: CREATED,
	Event: CREATED,
	InvoicePayment: CREATED,
	SetupIntent: CREATED,
	Transfer: CREATED,
	ApplicationFee: CREATED,
	Topup: CREATED,
	Review: CREATED,
	EarlyFraudWarning: CREATED,
	ShippingRate: CREATED,
};

/**
 * Keys other than `id` (`PRIMARY_KEYS`): a credit balance summary is a view
 * per credit grant, and the payment-method history keeps one row per
 * observation.
 */
export const STRIPE_PRIMARY_KEYS: Readonly<Partial<Record<StripeEndpointName, string[]>>> = {
	BillingCreditBalanceSummary: ["credit_grant"],
	CustomerPaymentMethodHistory: ["history_event_id"],
};

/** Objects with no timestamp at all, so nothing to partition on (`NON_PARTITIONED_ENDPOINTS`). */
export const STRIPE_NON_PARTITIONED: readonly StripeEndpointName[] = [
	"EntitlementsFeature",
	"EntitlementsActiveEntitlement",
	"PaymentLink",
	"BillingCreditBalanceSummary",
];

/** No list API: filled only by webhooks (`WEBHOOK_ONLY_ENDPOINTS`). */
export const STRIPE_WEBHOOK_ONLY: readonly StripeEndpointName[] = ["Discount"];

/**
 * Seeded by a sweep, then kept by webhooks: any other sync would truncate
 * its history (`WEBHOOK_SYNC_ONLY_ENDPOINTS`). Off until enabled
 * (`DEFAULT_OFF_ENDPOINTS`), as its sweep repeats the payment-methods one.
 */
export const STRIPE_WEBHOOK_SYNC_ONLY: readonly StripeEndpointName[] = [
	"CustomerPaymentMethodHistory",
];
export const STRIPE_DEFAULT_OFF: readonly StripeEndpointName[] = ["CustomerPaymentMethodHistory"];

/** Nested endpoints and the endpoint whose rows they are listed under (`_build_resources`). */
export const STRIPE_PARENTS: Readonly<Partial<Record<StripeEndpointName, StripeEndpointName>>> = {
	CustomerBalanceTransaction: "Customer",
	CustomerPaymentMethod: "Customer",
	CustomerPaymentMethodHistory: "Customer",
	SubscriptionItem: "Subscription",
	EntitlementsActiveEntitlement: "Customer",
	BillingCreditBalanceTransaction: "BillingCreditGrant",
	BillingCreditBalanceSummary: "BillingCreditGrant",
	SetupAttempt: "SetupIntent",
};

/**
 * The webhook event each endpoint's objects arrive on
 * (`RESOURCE_TO_STRIPE_WEBHOOK_EVENT`); the rest have none and are only
 * ever swept.
 */
export const STRIPE_WEBHOOK_EVENTS: Readonly<Partial<Record<StripeEndpointName, string>>> = {
	BalanceTransaction: "transfer",
	Charge: "charge",
	Customer: "customer",
	Dispute: "dispute",
	InvoiceItem: "invoiceitem",
	Invoice: "invoice",
	Payout: "payout",
	Price: "price",
	Product: "product",
	Refund: "refund",
	Subscription: "customer.subscription",
	CreditNote: "credit_note",
	CustomerPaymentMethod: "payment_method",
	CustomerPaymentMethodHistory: "payment_method",
	Coupon: "coupon",
	Discount: "customer.discount",
	PaymentIntent: "payment_intent",
	CheckoutSession: "checkout.session",
	SubscriptionSchedule: "subscription_schedule",
	PromotionCode: "promotion_code",
	Plan: "plan",
	TaxRate: "tax_rate",
	TaxId: "customer.tax_id",
	Quote: "quote",
	BillingMeter: "billing.meter",
	BillingCreditGrant: "billing.credit_grant",
	BillingCreditBalanceTransaction: "billing.credit_balance_transaction",
	InvoicePayment: "invoice_payment",
	SetupIntent: "setup_intent",
	PaymentLink: "payment_link",
	Transfer: "transfer",
	ApplicationFee: "application_fee",
	Topup: "topup",
	Review: "review",
	EarlyFraudWarning: "radar.early_fraud_warning",
};

/**
 * The object type each endpoint's rows are, as an event's `data.object.object`
 * names it (`RESOURCE_TO_STRIPE_OBJECT_TYPE` at `938cae8f0d`, MIT): what a
 * webhook delivery is routed by. `Account`, no table here, is left out.
 */
export const STRIPE_OBJECT_TYPES: Readonly<Partial<Record<StripeEndpointName, string>>> = {
	BalanceTransaction: "balance_transaction",
	Charge: "charge",
	Customer: "customer",
	Dispute: "dispute",
	InvoiceItem: "invoiceitem",
	Invoice: "invoice",
	Payout: "payout",
	Price: "price",
	Product: "product",
	Refund: "refund",
	Subscription: "subscription",
	CreditNote: "credit_note",
	CustomerBalanceTransaction: "customer_balance_transaction",
	CustomerPaymentMethod: "payment_method",
	Coupon: "coupon",
	Discount: "discount",
	PaymentIntent: "payment_intent",
	CheckoutSession: "checkout.session",
	SubscriptionSchedule: "subscription_schedule",
	PromotionCode: "promotion_code",
	Plan: "plan",
	TaxRate: "tax_rate",
	TaxId: "tax_id",
	Quote: "quote",
	BillingMeter: "billing.meter",
	BillingCreditGrant: "billing.credit_grant",
	BillingCreditBalanceTransaction: "billing.credit_balance_transaction",
	InvoicePayment: "invoice_payment",
	SetupIntent: "setup_intent",
	PaymentLink: "payment_link",
	Transfer: "transfer",
	ApplicationFee: "application_fee",
	Topup: "topup",
	Review: "review",
	EarlyFraudWarning: "radar.early_fraud_warning",
};

/**
 * The tables Stripe's webhooks name that they cannot keep here, where a
 * delivery is only a notice to read its object again: `BalanceTransaction`,
 * which no event carries (PostHog subscribes it to `transfer.*`, whose objects
 * are transfers); `TaxId`, whose list is the account's tax ids and whose
 * events are its customers'; and `Discount` and `CustomerPaymentMethodHistory`,
 * which only an event's own snapshot can fill: Stripe reads neither back.
 */
export const STRIPE_WEBHOOK_EXCLUDED: readonly StripeEndpointName[] = [
	"BalanceTransaction",
	"TaxId",
	"Discount",
	"CustomerPaymentMethodHistory",
];

/** The tables webhooks keep: those Stripe's events name, but the four above. */
export const STRIPE_WEBHOOK_TABLES: readonly StripeEndpointName[] = STRIPE_ENDPOINTS.filter(
	(name) => name in STRIPE_WEBHOOK_EVENTS && !STRIPE_WEBHOOK_EXCLUDED.includes(name),
);

/**
 * The events an endpoint made here subscribes to: PostHog's rule — every
 * event of stripe-python 12.2.0's `enabled_events` literal under a prefix of
 * `RESOURCE_TO_STRIPE_WEBHOOK_EVENT` (`_all_known_webhook_events`) — less the
 * families that reach no table here: `account.*`, `customer.source.*` (cards
 * and bank accounts), `customer.discount.*`, `customer.tax_id.*`,
 * `invoice.upcoming` (an invoice with no id) and
 * `application_fee.refund.updated` (a fee refund). 125 events, in the
 * literal's order, pinned as the literal is.
 */
export const STRIPE_WEBHOOK_ENDPOINT_EVENTS: readonly string[] = [
	"application_fee.created",
	"application_fee.refunded",
	"charge.captured",
	"charge.dispute.closed",
	"charge.dispute.created",
	"charge.dispute.funds_reinstated",
	"charge.dispute.funds_withdrawn",
	"charge.dispute.updated",
	"charge.expired",
	"charge.failed",
	"charge.pending",
	"charge.refund.updated",
	"charge.refunded",
	"charge.succeeded",
	"charge.updated",
	"checkout.session.async_payment_failed",
	"checkout.session.async_payment_succeeded",
	"checkout.session.completed",
	"checkout.session.expired",
	"coupon.created",
	"coupon.deleted",
	"coupon.updated",
	"credit_note.created",
	"credit_note.updated",
	"credit_note.voided",
	"customer.created",
	"customer.deleted",
	"customer.subscription.created",
	"customer.subscription.deleted",
	"customer.subscription.paused",
	"customer.subscription.pending_update_applied",
	"customer.subscription.pending_update_expired",
	"customer.subscription.resumed",
	"customer.subscription.trial_will_end",
	"customer.subscription.updated",
	"customer.updated",
	"invoice.created",
	"invoice.deleted",
	"invoice.finalization_failed",
	"invoice.finalized",
	"invoice.marked_uncollectible",
	"invoice.overdue",
	"invoice.overpaid",
	"invoice.paid",
	"invoice.payment_action_required",
	"invoice.payment_failed",
	"invoice.payment_succeeded",
	"invoice.sent",
	"invoice.updated",
	"invoice.voided",
	"invoice.will_be_due",
	"invoice_payment.paid",
	"invoiceitem.created",
	"invoiceitem.deleted",
	"payment_intent.amount_capturable_updated",
	"payment_intent.canceled",
	"payment_intent.created",
	"payment_intent.partially_funded",
	"payment_intent.payment_failed",
	"payment_intent.processing",
	"payment_intent.requires_action",
	"payment_intent.succeeded",
	"payment_link.created",
	"payment_link.updated",
	"payment_method.attached",
	"payment_method.automatically_updated",
	"payment_method.detached",
	"payment_method.updated",
	"payout.canceled",
	"payout.created",
	"payout.failed",
	"payout.paid",
	"payout.reconciliation_completed",
	"payout.updated",
	"plan.created",
	"plan.deleted",
	"plan.updated",
	"price.created",
	"price.deleted",
	"price.updated",
	"product.created",
	"product.deleted",
	"product.updated",
	"promotion_code.created",
	"promotion_code.updated",
	"quote.accepted",
	"quote.canceled",
	"quote.created",
	"quote.finalized",
	"radar.early_fraud_warning.created",
	"radar.early_fraud_warning.updated",
	"refund.created",
	"refund.failed",
	"refund.updated",
	"review.closed",
	"review.opened",
	"setup_intent.canceled",
	"setup_intent.created",
	"setup_intent.requires_action",
	"setup_intent.setup_failed",
	"setup_intent.succeeded",
	"subscription_schedule.aborted",
	"subscription_schedule.canceled",
	"subscription_schedule.completed",
	"subscription_schedule.created",
	"subscription_schedule.expiring",
	"subscription_schedule.released",
	"subscription_schedule.updated",
	"tax_rate.created",
	"tax_rate.updated",
	"topup.canceled",
	"topup.created",
	"topup.failed",
	"topup.reversed",
	"topup.succeeded",
	"transfer.created",
	"transfer.reversed",
	"transfer.updated",
	"billing.credit_balance_transaction.created",
	"billing.credit_grant.created",
	"billing.credit_grant.updated",
	"billing.meter.created",
	"billing.meter.deactivated",
	"billing.meter.reactivated",
	"billing.meter.updated",
];

/**
 * The object each family of events carries, as Stripe's event list
 * documents them: a `charge.dispute.*` event carries a dispute, a
 * `charge.refund.*` one a refund, `customer.subscription.*` a subscription.
 * The longest prefix an event has decides.
 */
export const STRIPE_EVENT_FAMILIES: Readonly<Record<string, string>> = {
	"application_fee.": "application_fee",
	"billing.credit_balance_transaction.": "billing.credit_balance_transaction",
	"billing.credit_grant.": "billing.credit_grant",
	"billing.meter.": "billing.meter",
	"charge.": "charge",
	"charge.dispute.": "dispute",
	"charge.refund.": "refund",
	"checkout.session.": "checkout.session",
	"coupon.": "coupon",
	"credit_note.": "credit_note",
	"customer.": "customer",
	"customer.subscription.": "subscription",
	"invoice.": "invoice",
	"invoice_payment.": "invoice_payment",
	"invoiceitem.": "invoiceitem",
	"payment_intent.": "payment_intent",
	"payment_link.": "payment_link",
	"payment_method.": "payment_method",
	"payout.": "payout",
	"plan.": "plan",
	"price.": "price",
	"product.": "product",
	"promotion_code.": "promotion_code",
	"quote.": "quote",
	"radar.early_fraud_warning.": "radar.early_fraud_warning",
	"refund.": "refund",
	"review.": "review",
	"setup_intent.": "setup_intent",
	"subscription_schedule.": "subscription_schedule",
	"tax_rate.": "tax_rate",
	"topup.": "topup",
	"transfer.": "transfer",
};

/** The object type an event carries, by its family; null for one of no family here. */
export function stripeEventObjectType(event: string): string | null {
	let found: string | null = null;
	let length = 0;
	for (const [prefix, objectType] of Object.entries(STRIPE_EVENT_FAMILIES)) {
		if (event.startsWith(prefix) && prefix.length > length) {
			found = objectType;
			length = prefix.length;
		}
	}
	return found;
}

/** The subscribed events whose objects are a table's rows: what it needs an endpoint to send. */
export function stripeTableEvents(name: StripeEndpointName): string[] {
	const objectType = STRIPE_OBJECT_TYPES[name];
	if (objectType === undefined) return [];
	return STRIPE_WEBHOOK_ENDPOINT_EVENTS.filter(
		(event) => stripeEventObjectType(event) === objectType,
	);
}

/** An endpoint as a sync reads it. */
export interface StripeEndpoint {
	name: StripeEndpointName;
	/** The cursor an append run lists by, or null for full refresh only. */
	incrementalField: IncrementalField | null;
	primaryKeys: string[];
	sortMode: "desc";
	/** PostHog partitions by the week of this field, the cursor or `created`; null for no timestamp. */
	partition: { mode: "datetime"; format: "week"; key: string } | null;
	/** The endpoint it is listed under, for a nested one. */
	parent: StripeEndpointName | null;
	shouldSyncDefault: boolean;
	supportsWebhooks: boolean;
	/** Offered only the webhook sync method. */
	webhookOnly: boolean;
	/** Has a list API to poll; Discount doesn't. */
	pollable: boolean;
}

/** An endpoint's details (`get_schemas` and `stripe_source`'s response). */
export function stripeEndpoint(name: StripeEndpointName): StripeEndpoint {
	const incrementalField = STRIPE_APPEND_FIELDS[name]?.[0] ?? null;
	return {
		name,
		incrementalField,
		primaryKeys: STRIPE_PRIMARY_KEYS[name] ?? ["id"],
		sortMode: "desc",
		partition: STRIPE_NON_PARTITIONED.includes(name)
			? null
			: { mode: "datetime", format: "week", key: incrementalField?.field ?? "created" },
		parent: STRIPE_PARENTS[name] ?? null,
		shouldSyncDefault: !STRIPE_DEFAULT_OFF.includes(name),
		supportsWebhooks: name in STRIPE_WEBHOOK_EVENTS || STRIPE_WEBHOOK_ONLY.includes(name),
		webhookOnly: STRIPE_WEBHOOK_ONLY.includes(name) || STRIPE_WEBHOOK_SYNC_ONLY.includes(name),
		pollable: !STRIPE_WEBHOOK_ONLY.includes(name),
	};
}

/** The tables a Stripe source offers, as discovery describes them (`StripeSource.get_schemas`). */
export function stripeSchemas(names: readonly string[] | null = null): SourceSchema[] {
	return STRIPE_ENDPOINTS.filter((name) => names === null || names.includes(name)).map((name) => {
		const endpoint = stripeEndpoint(name);
		return {
			name,
			supportsIncremental: false,
			supportsAppend: STRIPE_APPEND_FIELDS[name] !== undefined,
			incrementalFields: STRIPE_APPEND_FIELDS[name] ?? [],
			supportsWebhooks: endpoint.supportsWebhooks,
			webhookOnly: endpoint.webhookOnly,
			shouldSyncDefault: endpoint.shouldSyncDefault,
		};
	});
}

/** The read scopes PostHog's key-creation link asks for (`PERMISSIONS`); `plan` is the API's name for prices. */
export const STRIPE_PERMISSIONS = [
	"rak_balance_transaction_source_read",
	"rak_charge_read",
	"rak_customer_read",
	"rak_dispute_read",
	"rak_payout_read",
	"rak_product_read",
	"rak_credit_note_read",
	"rak_invoice_read",
	"rak_plan_read",
	"rak_coupon_read",
	"rak_subscription_read",
	"rak_application_fee_read",
	"rak_transfer_read",
	"rak_connected_account_read",
	"rak_payment_method_read",
	"rak_webhook_write",
] as const;

/** PostHog's link to create a restricted key with those scopes, named after PostHog (`STRIPE_API_KEYS_URL`). */
export const STRIPE_API_KEYS_URL = `https://dashboard.stripe.com/apikeys/create?name=PostHog&${STRIPE_PERMISSIONS.map((permission, index) => `permissions[${index}]=${permission}`).join("&")}`;

/**
 * The source's form (`StripeSource.get_source_config`): a restricted key,
 * secret, or an OAuth connection; and a Connect account id, which isn't.
 * The captions are PostHog's.
 */
export const STRIPE_SOURCE_FIELDS: readonly SourceField[] = [
	{
		type: "select",
		name: "auth_method",
		label: "Authentication type",
		required: true,
		defaultValue: "api_key",
		options: [
			{
				label: "Restricted API key",
				value: "api_key",
				fields: [
					{
						type: "password",
						name: "stripe_secret_key",
						label: "API key",
						required: true,
						placeholder: "rk_live_...",
						caption: `Create a [restricted API key](${STRIPE_API_KEYS_URL}) with the pre-defined permissions`,
						secret: true,
					},
				],
			},
			{
				label: "OAuth connection",
				value: "oauth",
				fields: [
					{
						type: "oauth",
						name: "stripe_integration_id",
						label: "Stripe account",
						required: true,
						kind: "stripe",
					},
				],
			},
		],
	},
	{
		type: "text",
		name: "stripe_account_id",
		label: "Account id (optional)",
		required: false,
		placeholder: "acct_...",
		caption:
			"Leave blank in most cases, including when connecting with OAuth. Only set this if you use a Stripe Connect platform key and want to sync a specific connected account. You can find it under Account details in your [Stripe account settings](https://dashboard.stripe.com/settings/account).",
		secret: false,
	},
];

/** The signing secret a manually created webhook needs (`webhookFields`). */
export const STRIPE_WEBHOOK_FIELDS: readonly SourceField[] = [
	{
		type: "password",
		name: "signing_secret",
		label: "Signing secret",
		required: true,
		placeholder: "whsec_...",
		secret: true,
	},
];

/** The tables revenue analytics reads, suggested first (`suggestedTables`). */
export const STRIPE_SUGGESTED_TABLES: readonly { table: StripeEndpointName; tooltip: string }[] = (
	["Customer", "Charge", "Invoice", "Subscription", "Product"] as const
).map((table) => ({ table, tooltip: "Enable for the best Revenue analytics experience." }));

/**
 * Errors that retrying won't fix, each with the message a customer sees,
 * null keeping Stripe's own text, which names the scope to enable
 * (`get_non_retryable_errors`). Order matters: the first match wins, and
 * the `PermissionError` catch-all comes last.
 */
export const STRIPE_NON_RETRYABLE_ERRORS: Readonly<Record<string, string | null>> = {
	"401 Client Error: Unauthorized for url: https://api.stripe.com":
		"Your Stripe credentials do not have permissions to access endpoint. Please check your configuration and permissions in Stripe, then try again.",
	"403 Client Error: Forbidden for url: https://api.stripe.com":
		"Your Stripe credentials do not have permissions to access endpoint. Please check your configuration and permissions in Stripe, then try again.",
	"Expired API Key provided":
		"Your Stripe API key has expired. Please create a new key and reconnect.",
	"Invalid API Key provided": null,
	"does not allow requests from your IP address":
		"Your Stripe API key restricts requests by IP address and is blocking PostHog. Remove the IP restriction on your restricted key in Stripe (or allowlist PostHog's IP addresses), then try again.",
	"does not have the required permissions for this endpoint": null,
	"This API call cannot be made with a publishable API key":
		"Your Stripe API key is a publishable key, which cannot be used to sync data. Please use a secret or restricted key instead, then reconnect.",
	"Only Stripe Connect platforms can work with other accounts":
		"Stripe rejected the request because your API key isn't authorized for the configured Stripe account. The 'Account id' in your source settings only applies to Stripe Connect platform accounts — remove or correct it if your key belongs directly to the account, then reconnect.",
	"does not have access to account":
		"Stripe rejected the request because your API key isn't authorized for the configured Stripe account. Remove or correct the 'Account id' in your source settings if your key belongs directly to the account. If you connected via OAuth, the application access may have been revoked — reconnect your Stripe account.",
	"connected accounts of your platform's connected accounts":
		"Stripe rejected the request because your API key belongs to a connected account, which cannot access other connected accounts. Remove the 'Account id' in your source settings, or use a platform API key instead, then reconnect.",
	"Missing Stripe API key":
		"Stripe API key is not configured. Please update the source configuration.",
	"Missing Stripe integration ID":
		"Stripe integration ID is not configured. Please reconnect your Stripe account.",
	"Missing integration ID":
		"Integration ID is not configured. Please reconnect your Stripe account.",
	"Integration not found":
		"The linked Stripe integration no longer exists. Please reconnect your Stripe account.",
	"Stripe access token not found":
		"Stripe OAuth access token is missing. Please reconnect your Stripe account.",
	"Your Stripe OAuth connection has expired or been revoked. Please reconnect your Stripe account.":
		"Your Stripe OAuth connection has expired or been revoked. Please reconnect your Stripe account.",
	error_details_unknown:
		"Stripe rejected a request for one of your resources without a specific reason. Check your Stripe account for any restrictions or contact Stripe support, then try again.",
	PermissionError: null,
};

/**
 * Errors retried quietly (`get_retryable_errors`): a rate limit the
 * in-process backoff couldn't absorb, and Stripe's own 5xx boilerplate.
 */
export const STRIPE_RETRYABLE_ERRORS: readonly string[] = [
	"Request rate limit exceeded",
	"notified of the problem",
	"An unknown error occurred",
];
