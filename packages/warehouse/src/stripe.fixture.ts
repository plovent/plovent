/**
 * Stripe as PostHog's tests fake it, at `6e7cc9f`: the payloads its
 * end-to-end tests sync (`temporal/data_imports/tests/e2e/conftest.py`), the
 * account its Stripe tests run against (`tests/e2e/stripe/data.py`), and its
 * mock API (`tests/e2e/stripe/conftest.py`, `MockStripeAPI`), as a `fetch`.
 */

export type StripeObject = Record<string, unknown>;

/** A list answer. */
export interface StripeList {
	object: "list";
	url: string;
	has_more: boolean;
	data: StripeObject[];
}

/** The `stripe_*` fixtures, as Stripe's list answers (`tests/e2e/conftest.py`). */
export const STRIPE_PAYLOADS = {
	stripe_balance_transaction: {
		object: "list",
		url: "/v1/balance_transactions",
		has_more: false,
		data: [
			{
				id: "txn_1MiN3gLkdIwHu7ixxapQrznl",
				object: "balance_transaction",
				amount: -400,
				available_on: 1678043844,
				created: 1678043844,
				currency: "usd",
				description: null,
				exchange_rate: null,
				fee: 0,
				fee_details: [],
				net: -400,
				reporting_category: "transfer",
				source: "tr_1MiN3gLkdIwHu7ixNCZvFdgA",
				status: "available",
				type: "transfer",
			},
		],
	} as StripeList,
	stripe_charge: {
		object: "list",
		url: "/v1/charges",
		has_more: false,
		data: [
			{
				id: "ch_3MmlLrLkdIwHu7ix0snN0B15",
				object: "charge",
				amount: 1099,
				amount_captured: 1099,
				amount_refunded: 0,
				application: null,
				application_fee: null,
				application_fee_amount: null,
				balance_transaction: "txn_3MmlLrLkdIwHu7ix0uke3Ezy",
				billing_details: {
					address: {
						city: null,
						country: null,
						line1: null,
						line2: null,
						postal_code: null,
						state: null,
					},
					email: null,
					name: null,
					phone: null,
				},
				calculated_statement_descriptor: "Stripe",
				captured: true,
				created: 1679090539,
				currency: "usd",
				customer: null,
				description: null,
				disputed: false,
				failure_balance_transaction: null,
				failure_code: null,
				failure_message: null,
				fraud_details: {},
				invoice: null,
				livemode: false,
				metadata: {},
				on_behalf_of: null,
				outcome: {
					network_status: "approved_by_network",
					reason: null,
					risk_level: "normal",
					risk_score: 32,
					seller_message: "Payment complete.",
					type: "authorized",
				},
				paid: true,
				payment_intent: null,
				payment_method: "card_1MmlLrLkdIwHu7ixIJwEWSNR",
				payment_method_details: {
					card: {
						brand: "visa",
						checks: {
							address_line1_check: null,
							address_postal_code_check: null,
							cvc_check: null,
						},
						country: "US",
						exp_month: 3,
						exp_year: 2024,
						fingerprint: "mToisGZ01V71BCos",
						funding: "credit",
						installments: null,
						last4: "4242",
						mandate: null,
						network: "visa",
						three_d_secure: null,
						wallet: null,
					},
					type: "card",
				},
				receipt_email: null,
				receipt_number: null,
				receipt_url:
					"https://pay.stripe.com/receipts/payment/CAcaFwoVYWNjdF8xTTJKVGtMa2RJd0h1N2l4KOvG06AGMgZfBXyr1aw6LBa9vaaSRWU96d8qBwz9z2J_CObiV_H2-e8RezSK_sw0KISesp4czsOUlVKY",
				refunded: false,
				review: null,
				shipping: null,
				source_transfer: null,
				statement_descriptor: null,
				statement_descriptor_suffix: null,
				status: "succeeded",
				transfer_data: null,
				transfer_group: null,
			},
		],
	} as StripeList,
	stripe_customer: {
		object: "list",
		url: "/v1/customers",
		has_more: false,
		data: [
			{
				id: "cus_NffrFeUfNV2Hib",
				object: "customer",
				address: null,
				balance: -1000,
				created: 1680893993,
				currency: null,
				default_source: null,
				delinquent: false,
				description: null,
				discount: null,
				email: "jennyrosen@example.com",
				invoice_prefix: "0759376C",
				invoice_settings: {
					custom_fields: null,
					default_payment_method: null,
					footer: null,
					rendering_options: null,
				},
				livemode: false,
				metadata: {},
				name: "Jenny Rosen",
				next_invoice_sequence: 1,
				phone: null,
				preferred_locales: [],
				shipping: null,
				tax_exempt: "none",
				test_clock: null,
			},
		],
	} as StripeList,
	stripe_invoice: {
		object: "list",
		url: "/v1/invoices",
		has_more: false,
		data: [
			{
				id: "in_1MtHbELkdIwHu7ixl4OzzPMv",
				object: "invoice",
				account_country: "US",
				account_name: "Stripe Docs",
				account_tax_ids: null,
				amount_due: 0,
				amount_paid: 0,
				amount_remaining: 0,
				amount_shipping: 0,
				application: null,
				application_fee_amount: null,
				attempt_count: 0,
				attempted: false,
				auto_advance: false,
				automatic_tax: {
					enabled: false,
					liability: null,
					status: null,
				},
				billing_reason: "manual",
				charge: null,
				collection_method: "charge_automatically",
				created: 1680644467,
				currency: "usd",
				custom_fields: null,
				customer: "cus_NeZwdNtLEOXuvB",
				customer_address: null,
				customer_email: "jennyrosen@example.com",
				customer_name: "Jenny Rosen",
				customer_phone: null,
				customer_shipping: null,
				customer_tax_exempt: "none",
				customer_tax_ids: [],
				default_payment_method: null,
				default_source: null,
				default_tax_rates: [],
				description: null,
				discount: null,
				discounts: [],
				due_date: null,
				ending_balance: null,
				footer: null,
				from_invoice: null,
				hosted_invoice_url: null,
				invoice_pdf: null,
				issuer: {
					type: "self",
				},
				last_finalization_error: null,
				latest_revision: null,
				lines: {
					object: "list",
					data: [],
					has_more: false,
					total_count: 0,
					url: "/v1/invoices/in_1MtHbELkdIwHu7ixl4OzzPMv/lines",
				},
				livemode: false,
				metadata: {},
				next_payment_attempt: null,
				number: null,
				on_behalf_of: null,
				paid: false,
				paid_out_of_band: false,
				payment_intent: null,
				payment_settings: {
					default_mandate: null,
					payment_method_options: null,
					payment_method_types: null,
				},
				period_end: 1680644467,
				period_start: 1680644467,
				post_payment_credit_notes_amount: 0,
				pre_payment_credit_notes_amount: 0,
				quote: null,
				receipt_number: null,
				rendering_options: null,
				shipping_cost: null,
				shipping_details: null,
				starting_balance: 0,
				statement_descriptor: null,
				status: "draft",
				status_transitions: {
					finalized_at: null,
					marked_uncollectible_at: null,
					paid_at: null,
					voided_at: null,
				},
				subscription: null,
				subtotal: 0,
				subtotal_excluding_tax: 0,
				tax: null,
				test_clock: null,
				total: 0,
				total_discount_amounts: [],
				total_excluding_tax: 0,
				total_tax_amounts: [],
				transfer_data: null,
				webhooks_delivered_at: 1680644467,
			},
		],
	} as StripeList,
	stripe_price: {
		object: "list",
		url: "/v1/prices",
		has_more: false,
		data: [
			{
				id: "price_1MoBy5LkdIwHu7ixZhnattbh",
				object: "price",
				active: true,
				billing_scheme: "per_unit",
				created: 1679431181,
				currency: "usd",
				custom_unit_amount: null,
				livemode: false,
				lookup_key: null,
				metadata: {},
				nickname: null,
				product: "prod_NZKdYqrwEYx6iK",
				recurring: {
					aggregate_usage: null,
					interval: "month",
					interval_count: 1,
					trial_period_days: null,
					usage_type: "licensed",
				},
				tax_behavior: "unspecified",
				tiers_mode: null,
				transform_quantity: null,
				type: "recurring",
				unit_amount: 1000,
				unit_amount_decimal: "1000",
			},
		],
	} as StripeList,
	stripe_product: {
		object: "list",
		url: "/v1/products",
		has_more: false,
		data: [
			{
				id: "prod_NWjs8kKbJWmuuc",
				object: "product",
				active: true,
				created: 1678833149,
				default_price: null,
				description: null,
				images: [],
				features: [],
				livemode: false,
				metadata: {},
				name: "Gold Plan",
				package_dimensions: null,
				shippable: null,
				statement_descriptor: null,
				tax_code: null,
				unit_label: null,
				updated: 1678833149,
				url: null,
			},
		],
	} as StripeList,
	stripe_subscription: {
		object: "list",
		url: "/v1/subscriptions",
		has_more: false,
		data: [
			{
				id: "sub_1MowQVLkdIwHu7ixeRlqHVzs",
				object: "subscription",
				application: null,
				application_fee_percent: null,
				automatic_tax: {
					enabled: false,
					liability: null,
				},
				billing_cycle_anchor: 1679609767,
				billing_thresholds: null,
				cancel_at: null,
				cancel_at_period_end: false,
				canceled_at: null,
				cancellation_details: {
					comment: null,
					feedback: null,
					reason: null,
				},
				collection_method: "charge_automatically",
				created: 1679609767,
				currency: "usd",
				current_period_end: 1682288167,
				current_period_start: 1679609767,
				customer: "cus_Na6dX7aXxi11N4",
				days_until_due: null,
				default_payment_method: null,
				default_source: null,
				default_tax_rates: [],
				description: null,
				discount: null,
				discounts: null,
				ended_at: null,
				invoice_settings: {
					issuer: {
						type: "self",
					},
				},
				items: {
					object: "list",
					data: [
						{
							id: "si_Na6dzxczY5fwHx",
							object: "subscription_item",
							billing_thresholds: null,
							created: 1679609768,
							metadata: {},
							plan: {
								id: "price_1MowQULkdIwHu7ixraBm864M",
								object: "plan",
								active: true,
								aggregate_usage: null,
								amount: 1000,
								amount_decimal: "1000",
								billing_scheme: "per_unit",
								created: 1679609766,
								currency: "usd",
								discounts: null,
								interval: "month",
								interval_count: 1,
								livemode: false,
								metadata: {},
								nickname: null,
								product: "prod_Na6dGcTsmU0I4R",
								tiers_mode: null,
								transform_usage: null,
								trial_period_days: null,
								usage_type: "licensed",
							},
							price: {
								id: "price_1MowQULkdIwHu7ixraBm864M",
								object: "price",
								active: true,
								billing_scheme: "per_unit",
								created: 1679609766,
								currency: "usd",
								custom_unit_amount: null,
								livemode: false,
								lookup_key: null,
								metadata: {},
								nickname: null,
								product: "prod_Na6dGcTsmU0I4R",
								recurring: {
									aggregate_usage: null,
									interval: "month",
									interval_count: 1,
									trial_period_days: null,
									usage_type: "licensed",
								},
								tax_behavior: "unspecified",
								tiers_mode: null,
								transform_quantity: null,
								type: "recurring",
								unit_amount: 1000,
								unit_amount_decimal: "1000",
							},
							quantity: 1,
							subscription: "sub_1MowQVLkdIwHu7ixeRlqHVzs",
							tax_rates: [],
						},
					],
					has_more: false,
					total_count: 1,
					url: "/v1/subscription_items?subscription=sub_1MowQVLkdIwHu7ixeRlqHVzs",
				},
				latest_invoice: "in_1MowQWLkdIwHu7ixuzkSPfKd",
				livemode: false,
				metadata: {},
				next_pending_invoice_item_invoice: null,
				on_behalf_of: null,
				pause_collection: null,
				payment_settings: {
					payment_method_options: null,
					payment_method_types: null,
					save_default_payment_method: "off",
				},
				pending_invoice_item_interval: null,
				pending_setup_intent: null,
				pending_update: null,
				schedule: null,
				start_date: 1679609767,
				status: "active",
				test_clock: null,
				transfer_data: null,
				trial_end: null,
				trial_settings: {
					end_behavior: {
						missing_payment_method: "create_invoice",
					},
				},
				trial_start: null,
			},
		],
	} as StripeList,
	stripe_dispute: {
		object: "list",
		url: "/v1/disputes",
		has_more: false,
		data: [
			{
				id: "dp_1MtHbELkdIwHu7ixl4OzzPMv",
				object: "dispute",
				amount: 1000,
				balance_transactions: [],
				charge: "ch_1MtHbELkdIwHu7ixl4OzzPMv",
				created: 1680644467,
				currency: "usd",
				evidence: {
					access_activity_log: null,
					billing_address: null,
					cancellation_policy: null,
					cancellation_policy_disclosure: null,
					cancellation_rebuttal: null,
					customer_communication: null,
					customer_email_address: "customer@example.com",
					customer_name: "John Doe",
					customer_purchase_ip: null,
					customer_signature: null,
					duplicate_charge_documentation: null,
					duplicate_charge_explanation: null,
					duplicate_charge_id: null,
					product_description: null,
					receipt: null,
					refund_policy: null,
					refund_policy_disclosure: null,
					refund_refusal_explanation: null,
					service_date: null,
					service_documentation: null,
					shipping_address: null,
					shipping_carrier: null,
					shipping_date: null,
					shipping_documentation: null,
					shipping_tracking_number: null,
					uncategorized_file: null,
					uncategorized_text: null,
				},
				evidence_details: {
					due_by: 1681249267,
					has_evidence: false,
					past_due: false,
					submission_count: 0,
				},
				is_charge_refundable: true,
				livemode: false,
				metadata: {},
				network_reason_code: "4855",
				payment_intent: "pi_1MtHbELkdIwHu7ixl4OzzPMv",
				reason: "fraudulent",
				status: "warning_needs_response",
			},
		],
	} as StripeList,
	stripe_payout: {
		object: "list",
		url: "/v1/payouts",
		has_more: false,
		data: [
			{
				id: "po_1MtHbELkdIwHu7ixl4OzzPMv",
				object: "payout",
				amount: 2000,
				arrival_date: 1680648000,
				automatic: true,
				balance_transaction: "txn_1MtHbELkdIwHu7ixl4OzzPMv",
				created: 1680644467,
				currency: "usd",
				description: "STRIPE PAYOUT",
				destination: "ba_1MtHbELkdIwHu7ixl4OzzPMv",
				failure_balance_transaction: null,
				failure_code: null,
				failure_message: null,
				livemode: false,
				metadata: {},
				method: "standard",
				original_payout: null,
				reconciliation_status: "completed",
				reversed_by: null,
				source_type: "card",
				statement_descriptor: null,
				status: "paid",
				type: "bank_account",
			},
		],
	} as StripeList,
	stripe_refund: {
		object: "list",
		url: "/v1/refunds",
		has_more: false,
		data: [
			{
				id: "re_1MtHbELkdIwHu7ixl4OzzPMv",
				object: "refund",
				amount: 500,
				balance_transaction: "txn_1MtHbELkdIwHu7ixl4OzzPMv",
				charge: "ch_1MtHbELkdIwHu7ixl4OzzPMv",
				created: 1680644467,
				currency: "usd",
				description: null,
				failure_balance_transaction: null,
				failure_reason: null,
				instructions_email: null,
				metadata: {},
				next_action: null,
				payment_intent: "pi_1MtHbELkdIwHu7ixl4OzzPMv",
				reason: "requested_by_customer",
				receipt_number: null,
				source_transfer_reversal: null,
				status: "succeeded",
				transfer_reversal: null,
			},
		],
	} as StripeList,
	stripe_invoiceitem: {
		object: "list",
		url: "/v1/invoiceitems",
		has_more: false,
		data: [
			{
				id: "ii_1MtHbELkdIwHu7ixl4OzzPMv",
				object: "invoiceitem",
				amount: 1500,
				currency: "usd",
				customer: "cus_NffrFeUfNV2Hib",
				date: 1680644467,
				description: "One-time setup fee",
				discountable: true,
				discounts: [],
				invoice: null,
				livemode: false,
				metadata: {},
				period: {
					end: 1680644467,
					start: 1680644467,
				},
				price: {
					id: "price_1MtHbELkdIwHu7ixl4OzzPMv",
					object: "price",
					active: true,
					billing_scheme: "per_unit",
					created: 1680644467,
					currency: "usd",
					livemode: false,
					lookup_key: null,
					metadata: {},
					nickname: null,
					product: "prod_NffrFeUfNV2Hib",
					recurring: null,
					tax_behavior: "unspecified",
					tiers_mode: null,
					transform_quantity: null,
					type: "one_time",
					unit_amount: 1500,
					unit_amount_decimal: "1500",
				},
				proration: false,
				quantity: 1,
				subscription: null,
				tax_rates: [],
				test_clock: null,
				unit_amount: 1500,
				unit_amount_decimal: "1500",
			},
		],
	} as StripeList,
	stripe_credit_note: {
		object: "list",
		url: "/v1/credit_notes",
		has_more: false,
		data: [
			{
				id: "cn_1MtHbELkdIwHu7ixl4OzzPMv",
				object: "credit_note",
				amount: 1000,
				currency: "usd",
				customer: "cus_NffrFeUfNV2Hib",
				created: 1680644467,
				discount_amount: 0,
				discount_amounts: [],
				invoice: "in_1MtHbELkdIwHu7ixl4OzzPMv",
				lines: {
					object: "list",
					data: [
						{
							id: "cnli_1MtHbELkdIwHu7ixl4OzzPMv",
							object: "credit_note_line_item",
							amount: 1000,
							description: "Credit for returned item",
							discount_amount: 0,
							discount_amounts: [],
							invoice_line_item: "il_1MtHbELkdIwHu7ixl4OzzPMv",
							livemode: false,
							quantity: 1,
							tax_amounts: [],
							tax_rates: [],
							type: "invoice_line_item",
							unit_amount: 1000,
							unit_amount_decimal: "1000",
						},
					],
					has_more: false,
					total_count: 1,
					url: "/v1/credit_notes/cn_1MtHbELkdIwHu7ixl4OzzPMv/lines",
				},
				livemode: false,
				memo: "Credit for returned item",
				metadata: {},
				number: "ABCD-1234",
				out_of_band_amount: null,
				pdf: "https://pay.stripe.com/credit_notes/cn_1MtHbELkdIwHu7ixl4OzzPMv/pdf",
				reason: "duplicate",
				refund: null,
				status: "issued",
				subtotal: 1000,
				tax_amounts: [],
				total: 1000,
				type: "post_payment",
				voided_at: null,
			},
		],
	} as StripeList,
	stripe_customer_balance_transaction: {
		object: "list",
		url: "/v1/credit_notes",
		has_more: false,
		data: [
			{
				amount: 123,
				checkout_session: null,
				created: 1744275509,
				credit_note: null,
				currency: "usd",
				customer: "cus_OyUnzb0sjasdsd",
				description: "Credit expired",
				ending_balance: 0,
				id: "cbtxn_1RCGwLEuIatRXSdz53OwYsdfsd",
				invoice_id: null,
				livemode: true,
				metadata: {},
				object: "customer_balance_transaction",
				type: "adjustment",
			},
		],
	} as StripeList,
	stripe_customer_payment_method: {
		object: "list",
		url: "/v1/payment_methods",
		has_more: false,
		data: [
			{
				id: "pm_1MtHbELkdIwHu7ixl4OzzPMv",
				object: "payment_method",
				customer: "cus_NffrFeUfNV2Hib",
				created: 1680644467,
				livemode: false,
				redaction: {
					reason: "duplicate",
				},
				metadata: {},
				billing_details: {
					address: {
						city: "San Francisco",
						country: "US",
						line1: "510 Townsend St",
						line2: "Apt 345",
						postal_code: "94103",
						state: "CA",
					},
					email: "test@example.com",
					name: "Test test",
					phone: "+15555555555",
				},
				card: {
					brand: "visa",
					last4: "4242",
					exp_month: 12,
					exp_year: 2024,
					fingerprint: "mToisGZ01V71BCos",
				},
				type: "card",
			},
		],
	} as StripeList,
};

/** The account PostHog's Stripe tests run against (`tests/e2e/stripe/data.py`). */
export const BALANCE_TRANSACTIONS: StripeObject[] = [
	{
		id: "txn_3R7ag82x6R10KRrh1komk7tg",
		object: "balance_transaction",
		amount: -2775,
		available_on: 1743724800,
		created: 1743159813,
		currency: "gbp",
		description: "REFUND FOR CHARGE (franklin-autmacejkovic/WebhookInstallment/677)",
		exchange_rate: 0.832445,
		fee: -108,
		fee_details: [
			{
				amount: -108,
				application: null,
				currency: "gbp",
				description: "Stripe processing fee refund",
				type: "stripe_fee",
			},
		],
		net: -2667,
		reporting_category: "refund",
		source: "re_3R7ag82x6R10KRrh1K0FO1ih",
		status: "pending",
		type: "refund",
	},
	{
		id: "txn_3R7ag92x6R10KRrh0y4EKIlq",
		object: "balance_transaction",
		amount: -832,
		available_on: 1743724800,
		created: 1743159803,
		currency: "gbp",
		description: "REFUND FOR CHARGE (franklin-autmacejkovic/WebhookSubscription/679)",
		exchange_rate: 0.832445,
		fee: -47,
		fee_details: [
			{
				amount: -47,
				application: null,
				currency: "gbp",
				description: "Stripe processing fee refund",
				type: "stripe_fee",
			},
		],
		net: -785,
		reporting_category: "refund",
		source: "re_3R7ag92x6R10KRrh0Cla3seK",
		status: "pending",
		type: "refund",
	},
	{
		id: "txn_3R7ah32x6R10KRrh06r7Usll",
		object: "balance_transaction",
		amount: 816,
		available_on: 1743724800,
		created: 1743159802,
		currency: "gbp",
		description: "franklin-autmacejkovic/WebhookSubscription/700",
		exchange_rate: 0.815797,
		fee: 47,
		fee_details: [
			{
				amount: 47,
				application: null,
				currency: "gbp",
				description: "Stripe processing fees",
				type: "stripe_fee",
			},
		],
		net: 769,
		reporting_category: "charge",
		source: "ch_3R7ah32x6R10KRrh0pICgCVS",
		status: "pending",
		type: "charge",
	},
	{
		id: "txn_3R7agD2x6R10KRrh1pOpOC3o",
		object: "balance_transaction",
		amount: 2719,
		available_on: 1743724800,
		created: 1743159753,
		currency: "gbp",
		description: "franklin-autmacejkovic/WebhookInstallment/681",
		exchange_rate: 0.815797,
		fee: 121,
		fee_details: [
			{
				amount: 121,
				application: null,
				currency: "gbp",
				description: "Stripe processing fees",
				type: "stripe_fee",
			},
		],
		net: 2598,
		reporting_category: "charge",
		source: "py_3R7agD2x6R10KRrh1ijB1qYu",
		status: "pending",
		type: "payment",
	},
	{
		id: "txn_3R7ag92x6R10KRrh0wBTlwEu",
		object: "balance_transaction",
		amount: 816,
		available_on: 1743724800,
		created: 1743159746,
		currency: "gbp",
		description: "franklin-autmacejkovic/WebhookSubscription/679",
		exchange_rate: 0.815797,
		fee: 47,
		fee_details: [
			{
				amount: 47,
				application: null,
				currency: "gbp",
				description: "Stripe processing fees",
				type: "stripe_fee",
			},
		],
		net: 769,
		reporting_category: "charge",
		source: "ch_3R7ag92x6R10KRrh0778hv0x",
		status: "pending",
		type: "charge",
	},
];

/** Customers covering every branch of the balance predicate: zero, a credit, and null. */
export const CUSTOMERS: StripeObject[] = [
	{
		id: "cus_zero_1",
		object: "customer",
		balance: 0,
		created: 1700000001,
	},
	{
		id: "cus_credit_1",
		object: "customer",
		balance: -2500,
		created: 1700000002,
	},
	{
		id: "cus_zero_2",
		object: "customer",
		balance: 0,
		created: 1700000003,
	},
	{
		id: "cus_null_balance",
		object: "customer",
		balance: null,
		created: 1700000004,
	},
	{
		id: "cus_credit_2",
		object: "customer",
		balance: -100,
		created: 1700000005,
	},
	{
		id: "cus_gone",
		object: "customer",
		balance: -50,
		created: 1700000006,
	},
];

/** By customer; `cus_gone` is listed but deleted upstream, so its call 404s. */
export const CUSTOMER_BALANCE_TRANSACTIONS: Record<string, StripeObject[]> = {
	cus_credit_1: [
		{
			id: "cbtxn_1",
			object: "customer_balance_transaction",
			customer: "cus_credit_1",
			amount: -2500,
			created: 1700000010,
		},
		{
			id: "cbtxn_2",
			object: "customer_balance_transaction",
			customer: "cus_credit_1",
			amount: 500,
			created: 1700000011,
		},
	],
	cus_credit_2: [
		{
			id: "cbtxn_3",
			object: "customer_balance_transaction",
			customer: "cus_credit_2",
			amount: -100,
			created: 1700000012,
		},
	],
	cus_null_balance: [
		{
			id: "cbtxn_4",
			object: "customer_balance_transaction",
			customer: "cus_null_balance",
			amount: -1,
			created: 1700000013,
		},
	],
};

export const DELETED_CUSTOMER_IDS: ReadonlySet<string> = new Set(["cus_gone"]);

/** A newer-shaped invoice, its subscription under `parent` and `paid` gone for `status`. */
export const INVOICES: StripeObject[] = [
	{
		id: "in_1SampleInvoiceIdAAAA",
		object: "invoice",
		created: 1743159813,
		currency: "usd",
		customer: "cus_SampleCustomerAAA",
		status: "paid",
		amount_paid: 4200,
		amount_due: 4200,
		billing_reason: "subscription_cycle",
		parent: {
			type: "subscription_details",
			quote_details: null,
			subscription_details: {
				metadata: {},
				subscription: "sub_1SampleSubscriptionAA",
			},
		},
		lines: {
			object: "list",
			data: [],
			has_more: false,
		},
	},
];

/** A request the fake was sent. */
export interface StripeCall {
	url: string;
	path: string;
	query: URLSearchParams;
	headers: Headers;
}

/** A Stripe whose every request `respond` answers, each kept in `calls`. */
export function fakeStripe(respond: (call: StripeCall) => Response | Promise<Response>) {
	const calls: StripeCall[] = [];
	const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		const parsed = new URL(url);
		const call: StripeCall = {
			url,
			path: parsed.pathname,
			query: parsed.searchParams,
			headers: new Headers(init?.headers),
		};
		calls.push(call);
		return respond(call);
	}) as typeof globalThis.fetch;
	return { fetch, calls };
}

/** A list answer, as Stripe sends one. */
export function stripeList(
	data: readonly StripeObject[],
	options: { hasMore?: boolean; url?: string } = {},
): Response {
	return Response.json({
		object: "list",
		data,
		has_more: options.hasMore ?? false,
		url: options.url ?? "/v1/list",
	});
}

/** An error answer: `{"error": {...}}` with its status. */
export function stripeError(
	status: number,
	error: Record<string, unknown>,
	headers: Record<string, string> = {},
): Response {
	return Response.json({ error }, { status, headers });
}

const created = (object: StripeObject) => object.created as number;

/**
 * A list page as `MockStripeAPI` serves one: newest first; at or under
 * `maxCreated`, and within the `created` bounds asked for; after
 * `starting_after` when that id is listed; then cut to `limit`, or to
 * `pageSize` to make pages of a few.
 */
export function pageStripeList(
	objects: readonly StripeObject[],
	call: StripeCall,
	options: { maxCreated?: number | null; pageSize?: number } = {},
): Response {
	const { query } = call;
	let data = [...objects].sort((a, b) => created(b) - created(a));
	const maxCreated = options.maxCreated ?? null;
	if (maxCreated !== null) data = data.filter((object) => created(object) <= maxCreated);
	const gte = query.get("created[gte]");
	const gt = query.get("created[gt]");
	const lte = query.get("created[lte]");
	const lt = query.get("created[lt]");
	if (gte !== null) data = data.filter((object) => created(object) >= Number(gte));
	else if (gt !== null) data = data.filter((object) => created(object) > Number(gt));
	if (lte !== null) data = data.filter((object) => created(object) <= Number(lte));
	else if (lt !== null) data = data.filter((object) => created(object) < Number(lt));
	const after = query.get("starting_after");
	if (after !== null) {
		const index = data.findIndex((object) => object.id === after);
		if (index !== -1) data = data.slice(index + 1);
	}
	let hasMore = false;
	const limit = query.get("limit");
	if (limit !== null) {
		const size = Math.min(Number(limit), options.pageSize ?? Number.POSITIVE_INFINITY);
		hasMore = data.length > size;
		data = data.slice(0, size);
	}
	return stripeList(data, { hasMore, url: call.path });
}

/** A list page of `objects` in the order given, after `starting_after`, cut to `limit` or `pageSize`. */
export function pageInListOrder(
	objects: readonly StripeObject[],
	call: StripeCall,
	pageSize = Number.POSITIVE_INFINITY,
): Response {
	let data = [...objects];
	const after = call.query.get("starting_after");
	if (after !== null) data = data.slice(data.findIndex((object) => object.id === after) + 1);
	const size = Math.min(Number(call.query.get("limit") ?? Number.POSITIVE_INFINITY), pageSize);
	return stripeList(data.slice(0, size), { hasMore: data.length > size, url: call.path });
}

const CUSTOMER_BALANCE_TRANSACTIONS_PATH = /^\/v1\/customers\/([^/]+)\/balance_transactions$/;

/**
 * PostHog's `MockStripeAPI`: balance transactions, customers, invoices, and
 * each customer's balance transactions, the deleted customer's a 404.
 * `setMaxCreated` hides what was created after, as if not yet created.
 */
export function mockStripeApi(options: { pageSize?: number } = {}) {
	let maxCreated: number | null = null;
	const stripe = fakeStripe((call) => {
		const nested = CUSTOMER_BALANCE_TRANSACTIONS_PATH.exec(call.path);
		let data: readonly StripeObject[];
		if (nested) {
			const customer = decodeURIComponent(nested[1] ?? "");
			if (DELETED_CUSTOMER_IDS.has(customer)) {
				return stripeError(404, {
					type: "invalid_request_error",
					code: "resource_missing",
					message: `No such customer: '${customer}'`,
				});
			}
			data = CUSTOMER_BALANCE_TRANSACTIONS[customer] ?? [];
		} else {
			const resource = call.path.split("/").at(-1);
			if (resource === "balance_transactions") data = BALANCE_TRANSACTIONS;
			else if (resource === "customers") data = CUSTOMERS;
			else if (resource === "invoices") data = INVOICES;
			else throw new Error(`Mock Stripe API: Unknown resource: ${resource ?? ""}`);
		}
		return pageStripeList(data, call, { maxCreated, ...options });
	});
	return {
		...stripe,
		setMaxCreated(value: number) {
			maxCreated = value;
		},
		resetMaxCreated() {
			maxCreated = null;
		},
	};
}

const PAYLOAD_PATHS: Readonly<Record<string, keyof typeof STRIPE_PAYLOADS>> = {
	"/v1/balance_transactions": "stripe_balance_transaction",
	"/v1/charges": "stripe_charge",
	"/v1/customers": "stripe_customer",
	"/v1/disputes": "stripe_dispute",
	"/v1/invoiceitems": "stripe_invoiceitem",
	"/v1/invoices": "stripe_invoice",
	"/v1/payouts": "stripe_payout",
	"/v1/prices": "stripe_price",
	"/v1/products": "stripe_product",
	"/v1/refunds": "stripe_refund",
	"/v1/subscriptions": "stripe_subscription",
	"/v1/credit_notes": "stripe_credit_note",
};

/** PostHog's `mock_stripe_client`: every listed endpoint answers with its fixture's rows. */
export function mockStripeClient() {
	return fakeStripe((call) => {
		const nested = /^\/v1\/customers\/[^/]+\/(balance_transactions|payment_methods)$/.exec(
			call.path,
		);
		const fixture = nested
			? nested[1] === "balance_transactions"
				? "stripe_customer_balance_transaction"
				: "stripe_customer_payment_method"
			: PAYLOAD_PATHS[call.path];
		if (fixture === undefined) throw new Error(`No fixture for ${call.path}`);
		return pageStripeList(STRIPE_PAYLOADS[fixture].data, call);
	});
}
