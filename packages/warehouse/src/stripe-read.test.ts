/**
 * PostHog's tests of reading Stripe, at `6e7cc9f`: from
 * `temporal/data_imports/sources/stripe/tests/test_stripe_source.py`,
 * `TestStripeGetRowsIncrementalCursor`, the retry rules of `TestStripeSource`,
 * `TestStripeNestedResourceGetRows`, `TestInvoiceListWithAllLines`,
 * `TestScrubClientSecrets`, `TestSubscriptionPageSize`,
 * `TestCustomerMightHaveBalanceTransactions`, the seed sweep of
 * `TestCustomerPaymentMethodHistory`, `TestEndpointCatalogWiring`, the
 * credit-grant fan-outs and the API half of `TestStripeNestedSweepResume`;
 * from `tests/e2e/stripe/test_stripe_source.py`, the reads, the expand
 * encoding, the message cleaning and the rate-limit and connection-reset
 * retries; and from `tests/e2e/test_end_to_end.py`, `test_stripe_source`,
 * `test_stripe_charges` and `test_stripe_earliest_incremental_value`.
 *
 * Stripe is a fake `fetch` (`stripe.fixture.ts`) serving the fixtures of
 * `tests/e2e/conftest.py` and `tests/e2e/stripe/`. Where PostHog cuts its
 * output into chunks, a call here reads a page or a few, the fake paging a
 * few objects at a time. The worker shutdown of PostHog's resume tests is a
 * call that ends, its state handed to the next.
 *
 * Left out: the webhook tests (transformers, event maps, endpoint creation
 * and repinning), the OAuth app manifest, the warehouse-parent shortcut and
 * its resume coordinates, the Batcher's split chunks (a call returns rows,
 * unbatched), the line fetches' context variables and per-thread clients
 * (no threads), the request method the client records (the read's kind is
 * passed instead), `_call_stripe`'s pass-through (no such wrapper), and the
 * `SourceResponse` wiring, which `stripe.test.ts` covers.
 */

import { describe, expect, it } from "vitest";
import {
	BALANCE_TRANSACTIONS,
	CUSTOMER_BALANCE_TRANSACTIONS,
	fakeStripe,
	mockStripeApi,
	mockStripeClient,
	pageInListOrder,
	pageStripeList,
	STRIPE_PAYLOADS,
	type StripeCall,
	stripeError,
	stripeList,
	type StripeObject,
} from "./stripe.fixture.ts";
import {
	cleanStripeErrorMessage,
	coerceIncrementalCursor,
	customerMightHaveBalanceTransactions,
	isNestedStripeResource,
	isNonListStripeResponse,
	isTruncatedStripeListResponse,
	readStripe,
	scrubClientSecrets,
	shouldRetryStripeRequest,
	STRIPE_DEFAULT_LIMIT,
	STRIPE_RATE_LIMIT_RETRIES,
	STRIPE_RESOURCES,
	STRIPE_SUBSCRIPTION_PAGE_LIMIT,
	StripeApiError,
	type StripeDeps,
	type StripeReadRequest,
	type StripeReadResult,
	type StripeResponse,
	stripeRetryDelay,
} from "./stripe-read.ts";
import {
	STRIPE_API_VERSION,
	STRIPE_ENDPOINTS,
	STRIPE_PARENTS,
	STRIPE_WEBHOOK_ONLY,
	type StripeEndpointName,
} from "./stripe.ts";

const CREDENTIALS = { stripe_secret_key: "sk_test_123" };
const instant = async (): Promise<void> => {};

type ReadOptions = Partial<StripeReadRequest> & { endpoint: StripeEndpointName };

function read(
	fetch: typeof globalThis.fetch,
	request: ReadOptions,
	deps: Partial<StripeDeps> = {},
): Promise<StripeReadResult> {
	return readStripe(
		{
			credentials: CREDENTIALS,
			syncType: "full_refresh",
			cursor: null,
			state: null,
			pages: 100,
			...request,
		},
		{ fetch, sleep: instant, ...deps },
	);
}

/** Every call of a read until it is through, each reading `pages`. */
async function readThrough(
	fetch: typeof globalThis.fetch,
	request: ReadOptions,
	pages = 100,
	deps: Partial<StripeDeps> = {},
): Promise<{ rows: Record<string, unknown>[]; results: StripeReadResult[] }> {
	const results: StripeReadResult[] = [];
	let state = request.state ?? null;
	do {
		const result = await read(fetch, { ...request, state, pages }, deps);
		results.push(result);
		state = result.state;
	} while (state !== null && results.length < 100);
	return { rows: results.flatMap((result) => result.rows), results };
}

const ids = (rows: readonly Record<string, unknown>[]) => rows.map((row) => row.id);
const queryOf = (call: StripeCall | undefined) => Object.fromEntries(call?.query ?? []);
const response = (body: string, status: number, headers: Record<string, string> = {}) =>
	({ body, status, headers: new Headers(headers) }) satisfies StripeResponse;

/** Customers, served in the order given, and each one's balance transactions. */
function customersWith(
	parents: StripeObject[],
	child: (customer: string, call: StripeCall) => Response,
	pageSize?: number,
) {
	return fakeStripe((call) => {
		if (call.path === "/v1/customers") return pageInListOrder(parents, call, pageSize);
		const match = /^\/v1\/customers\/([^/]+)\/balance_transactions$/.exec(call.path);
		if (match?.[1] !== undefined) return child(match[1], call);
		throw new Error(`unexpected request ${call.url}`);
	});
}

const resourceMissing = (customer: string) =>
	stripeError(404, {
		type: "invalid_request_error",
		code: "resource_missing",
		param: "customer",
		message: `No such customer: '${customer}'`,
	});

const parameterUnknown = () =>
	stripeError(400, {
		type: "invalid_request_error",
		code: "parameter_unknown",
		param: "expand",
		message: "Invalid string",
	});

describe("TestStripeGetRowsIncrementalCursor", () => {
	it.each([
		[1700000000, 1700000000],
		[1700000000.5, 1700000000],
		// The persisted watermark is read back from JSON config as a numeric string.
		["1700000000", 1700000000],
		[null, null],
		["not-a-timestamp", null],
		[true, null],
	])("test_coerce_incremental_cursor %#", (value, expected) => {
		expect(coerceIncrementalCursor(value)).toBe(expected);
	});

	it("test_get_rows_handles_string_incremental_watermark", async () => {
		// The stored watermark can come back a numeric string; the read must still stop at it.
		const stripe = fakeStripe(() =>
			stripeList([
				{ id: "ch_2", created: 1700000100 },
				{ id: "ch_1", created: 1700000040 },
			]),
		);
		const { rows, state } = await read(stripe.fetch, {
			endpoint: "Charge",
			syncType: "incremental",
			cursor: { last: "1700000050", earliest: null },
		});
		expect(ids(rows)).toEqual(["ch_2"]);
		expect(state).toBeNull();
		expect(queryOf(stripe.calls[0])).toEqual({ limit: "100", "created[gt]": "1700000050" });
	});

	it("test_backfill_branch_yields_all_earlier_objects_in_bounded_chunks", async () => {
		// Each bounded call is what lets the earliest watermark move during a large back-fill.
		const objects = Array.from({ length: 5 }, (_, i) => ({
			id: `ch_${i}`,
			created: 1700000000 - i,
		}));
		const stripe = fakeStripe((call) => pageStripeList(objects, call, { pageSize: 2 }));
		const { rows, results } = await readThrough(
			stripe.fetch,
			{ endpoint: "Charge", syncType: "incremental", cursor: { last: null, earliest: 1700000100 } },
			1,
		);
		expect(ids(rows)).toEqual(["ch_0", "ch_1", "ch_2", "ch_3", "ch_4"]);
		expect(results.length).toBeGreaterThan(1);
		expect(results[0]?.state).toEqual({
			phase: "below",
			starting_after: "ch_1",
			earliest: 1700000100,
			last: null,
		});
		expect(stripe.calls.every((call) => call.query.get("created[lt]") === "1700000100")).toBe(true);
	});
});

const COMPLETE_LIST_BODY = '{\n  "object": "list",\n  "data": [],\n  "has_more": false\n}';
// A list page cut off mid-string, which Stripe later fails to decode.
const TRUNCATED_LIST_BODY =
	'{\n  "object": "list",\n  "data": [\n    {\n      "id": "in_1",\n      "description": "a value that got cut';
// A write's answer is one object, never a list.
const TRUNCATED_WEBHOOK_BODY =
	'{\n  "object": "webhook_endpoint",\n  "id": "we_1",\n  "url": "https://example.com/cut';
// One object whose head holds the words "object" and "list", but is no list.
const TRUNCATED_NON_LIST_WITH_LIST_TOKEN =
	'{\n  "object": "event",\n  "type": "list.updated",\n  "data": {\n    "id": "evt_1';
// A whole 2xx body where a list was expected.
const COMPLETE_NON_LIST_BODY = '{\n  "object": "customer",\n  "id": "cus_1"\n}';
const ERROR_BODY = '{\n  "error": {}\n}';

describe("TestStripeSource", () => {
	it.each([
		[TRUNCATED_LIST_BODY, true],
		// Complete answers always close with "}".
		[COMPLETE_LIST_BODY, false],
		// Truncated, but one object: no list read.
		[TRUNCATED_WEBHOOK_BODY, false],
		[TRUNCATED_NON_LIST_WITH_LIST_TOKEN, false],
		['{\n  "object": "webhook_endpoint",\n  "id": "we_1"\n}', false],
		["", false],
		[null, false],
	])("test_is_truncated_stripe_list_response %#", (body, expected) => {
		expect(isTruncatedStripeListResponse(body)).toBe(expected);
	});

	it.each([
		// A truncated 2xx list is retried while the budget lasts...
		[response(TRUNCATED_LIST_BODY, 200), 0, true],
		// ...and not after.
		[response(TRUNCATED_LIST_BODY, 200), 2, false],
		[response(COMPLETE_LIST_BODY, 200), 0, false],
		[response(TRUNCATED_WEBHOOK_BODY, 200), 0, false],
		[response(TRUNCATED_NON_LIST_WITH_LIST_TOKEN, 200), 0, false],
		[response(ERROR_BODY, 429), 0, true],
		// A 429 outlives the network budget on its own, larger one...
		[response(ERROR_BODY, 429), 2, true],
		[response(ERROR_BODY, 429), STRIPE_RATE_LIMIT_RETRIES, false],
		// ...unless Stripe says retrying is pointless.
		[response(ERROR_BODY, 429, { "stripe-should-retry": "false" }), 0, false],
	])("test_rate_limit_client_should_retry %#", (answer, retries, expected) => {
		expect(shouldRetryStripeRequest(answer, null, retries, 2)).toBe(expected);
	});

	it("test_rate_limit_client_reports_retry_after_to_the_throttle_callback", () => {
		const seen: (number | null)[] = [];
		const options = { onRateLimited: (retryAfter: number | null) => seen.push(retryAfter) };
		shouldRetryStripeRequest(response("{}", 429, { "retry-after": "7" }), null, 0, 2, options);
		shouldRetryStripeRequest(response("{}", 429), null, 0, 2, options);
		shouldRetryStripeRequest(response("{}", 500), null, 0, 2, options);
		expect(seen).toEqual([7, null]);
	});

	it.each([
		[COMPLETE_NON_LIST_BODY, true],
		// A bare object, with no marker, is still no list.
		["{}", true],
		[COMPLETE_LIST_BODY, false],
		// Unclosed: the truncation check's.
		[TRUNCATED_LIST_BODY, false],
		[TRUNCATED_WEBHOOK_BODY, false],
		["", false],
		[null, false],
	])("test_is_non_list_stripe_response %#", (body, expected) => {
		expect(isNonListStripeResponse(body)).toBe(expected);
	});

	it.each([
		// A list read answered with a whole non-list body is retried while the budget lasts...
		[true, 0, true],
		[true, 2, false],
		// ...and nothing else is: PostHog keys this on GET, plovent on the read (from the code).
		[false, 0, false],
	])("test_rate_limit_client_retries_non_list_read_only_for_gets %#", (list, retries, expected) => {
		expect(
			shouldRetryStripeRequest(response(COMPLETE_NON_LIST_BODY, 200), null, retries, 2, { list }),
		).toBe(expected);
	});
});

describe("TestStripeNestedResourceGetRows", () => {
	const threeParents = [{ id: "cus_ok1" }, { id: "cus_gone" }, { id: "cus_ok2" }];

	it("test_skips_parent_deleted_mid_sync", async () => {
		const stripe = customersWith(threeParents, (customer, call) =>
			customer === "cus_gone"
				? resourceMissing(customer)
				: pageInListOrder([{ id: `cbt_${customer}`, amount: 100 }], call),
		);
		const { rows } = await read(stripe.fetch, { endpoint: "CustomerBalanceTransaction" });
		expect(new Set(rows.map((row) => row.customer))).toEqual(new Set(["cus_ok1", "cus_ok2"]));
	});

	it("test_other_invalid_request_errors_still_raise", async () => {
		const stripe = customersWith(threeParents, () => parameterUnknown());
		await expect(
			read(stripe.fetch, { endpoint: "CustomerBalanceTransaction" }),
		).rejects.toMatchObject({ kind: "InvalidRequestError", code: "parameter_unknown" });
	});

	it("test_parent_has_nested_skips_filtered_parents_without_calling", async () => {
		const calledFor: string[] = [];
		const stripe = customersWith(
			[
				{ id: "cus_zero", balance: 0 },
				{ id: "cus_credit", balance: -500 },
				{ id: "cus_owed", balance: 1500 },
			],
			(customer, call) => {
				calledFor.push(customer);
				return pageInListOrder([{ id: `cbt_${customer}`, amount: 100 }], call);
			},
		);
		const { rows } = await read(stripe.fetch, { endpoint: "CustomerBalanceTransaction" });
		// A zero balance can have no transactions: no call, no rows.
		expect(calledFor).toEqual(["cus_credit", "cus_owed"]);
		expect(rows.map((row) => row.customer)).toEqual(["cus_credit", "cus_owed"]);
	});

	it("test_sparse_sweep_checkpoints_and_reaches_a_safe_point", async () => {
		// A sweep that finds no rows still records where it is: each call's budget counts parents walked.
		const stripe = customersWith(
			Array.from({ length: 8 }, (_, i) => ({ id: `cus_${i}` })),
			(_customer, call) => pageInListOrder([], call),
		);
		const { rows, results } = await readThrough(
			stripe.fetch,
			{ endpoint: "CustomerBalanceTransaction" },
			3,
		);
		expect(rows).toEqual([]);
		expect(results.map((result) => result.state?.starting_after ?? null)).toEqual([
			"cus_1",
			"cus_4",
			null,
		]);
		// The parents were listed once, and handed from call to call.
		expect(stripe.calls.filter((call) => call.path === "/v1/customers")).toHaveLength(1);
		expect(results[0]?.state?.parents?.map((parent) => parent.id)).toEqual([
			"cus_2",
			"cus_3",
			"cus_4",
			"cus_5",
			"cus_6",
			"cus_7",
		]);
	});

	it("test_query_param_service_receives_parent_in_params", async () => {
		// A flat service with a required filter takes the parent in the query, not the path.
		const seenCustomers: (string | null)[] = [];
		const stripe = fakeStripe((call) => {
			if (call.path === "/v1/customers") {
				return pageInListOrder([{ id: "cus_a" }, { id: "cus_b" }], call);
			}
			expect(call.path).toBe("/v1/entitlements/active_entitlements");
			const customer = call.query.get("customer");
			seenCustomers.push(customer);
			return stripeList([{ id: `ent_${customer ?? ""}` }]);
		});
		const { rows } = await read(stripe.fetch, { endpoint: "EntitlementsActiveEntitlement" });
		expect(seenCustomers).toEqual(["cus_a", "cus_b"]);
		expect(rows.map((row) => row.customer)).toEqual(["cus_a", "cus_b"]);
	});
});

const invoice = (id: string | null, hasMore = true) => ({
	id,
	lines: { has_more: hasMore, data: [{ id: "embedded" }], url: "orig" },
});

/** Invoices in pages, and each invoice's lines from `lines`, a page a line. */
function invoicesWith(
	pages: StripeObject[][],
	lines: (invoiceId: string, call: StripeCall) => Response | Promise<Response>,
) {
	return fakeStripe((call) => {
		if (call.path === "/v1/invoices") {
			const after = call.query.get("starting_after");
			const index = after === null ? 0 : pages.findIndex((page) => page.at(-1)?.id === after) + 1;
			return stripeList(pages[index] ?? [], { hasMore: index < pages.length - 1 });
		}
		const match = /^\/v1\/invoices\/([^/]+)\/lines$/.exec(call.path);
		if (match?.[1] !== undefined) return lines(match[1], call);
		throw new Error(`unexpected request ${call.url}`);
	});
}

describe("TestInvoiceListWithAllLines", () => {
	it("test_expands_lines_across_pages_in_list_order", async () => {
		// A page can't end on an id-less invoice, as the next page starts after its id.
		const stripe = invoicesWith(
			[[invoice("in_1"), invoice(null), invoice("in_2", false)], [invoice("in_3")]],
			(id, call) => pageInListOrder([{ id: `il_${id}_a` }, { id: `il_${id}_b` }], call, 1),
		);
		const { rows } = await read(stripe.fetch, { endpoint: "Invoice" });
		expect(ids(rows)).toEqual(["in_1", "in_2", "in_3"]);
		expect(rows[0]?.lines).toEqual({
			has_more: false,
			data: [{ id: "il_in_1_a" }, { id: "il_in_1_b" }],
			url: null,
		});
		expect(rows[1]?.lines).toEqual({ has_more: false, data: [{ id: "embedded" }], url: "orig" });
		expect(rows[2]?.lines).toMatchObject({ data: [{ id: "il_in_3_a" }, { id: "il_in_3_b" }] });
		expect(stripe.calls.filter((call) => call.path.endsWith("/lines"))).toHaveLength(4);
		expect(stripe.calls.find((call) => call.path.endsWith("/lines"))?.query.get("limit")).toBe(
			"100",
		);
	});

	it("test_line_fetches_overlap_across_workers_on_their_own_clients", async () => {
		// The second invoice's lines are asked for while the first's are still in flight.
		let secondStarted = (): void => {};
		const started = new Promise<void>((resolve) => {
			secondStarted = resolve;
		});
		const stripe = invoicesWith([[invoice("in_1"), invoice("in_2")]], async (id, call) => {
			if (id === "in_1") {
				const overlapped = await Promise.race([
					started.then(() => true),
					new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2000)),
				]);
				if (!overlapped) return stripeError(500, { message: "the fetches never overlapped" });
			} else secondStarted();
			return pageInListOrder([{ id: `il_${id}` }], call);
		});
		const { rows } = await read(stripe.fetch, { endpoint: "Invoice" });
		expect(rows.map((row) => (row.lines as { data: unknown }).data)).toEqual([
			[{ id: "il_in_1" }],
			[{ id: "il_in_2" }],
		]);
	});

	it("test_skips_lines_for_invoice_deleted_mid_sync", async () => {
		const stripe = invoicesWith([[invoice("in_gone"), invoice("in_ok")]], (id, call) =>
			id === "in_gone"
				? stripeError(404, {
						type: "invalid_request_error",
						code: "resource_missing",
						param: "invoice",
						message: `No such invoice: '${id}'`,
					})
				: pageInListOrder([{ id: "il_1" }], call),
		);
		const { rows } = await read(stripe.fetch, { endpoint: "Invoice" });
		expect(ids(rows)).toEqual(["in_gone", "in_ok"]);
		// The deleted invoice keeps the lines it came with, rather than failing the sync.
		expect(rows[0]?.lines).toMatchObject({ has_more: true });
		expect(rows[1]?.lines).toMatchObject({ has_more: false, data: [{ id: "il_1" }] });
	});

	it("test_other_invalid_request_errors_still_raise", async () => {
		const stripe = invoicesWith([[invoice("in_1")]], () => parameterUnknown());
		await expect(read(stripe.fetch, { endpoint: "Invoice" })).rejects.toMatchObject({
			kind: "InvalidRequestError",
		});
	});
});

describe("TestScrubClientSecrets", () => {
	it.each([
		// PaymentIntent and SetupIntent carry it at the top.
		[
			{ id: "pi_1", client_secret: "pi_1_secret_abc", amount: 500 },
			{ id: "pi_1", amount: 500 },
		],
		[
			{ id: "cs_1", client_secret: "cs_1_secret", url: "https://checkout" },
			{ id: "cs_1", url: "https://checkout" },
		],
		// Events embed whole objects and their previous attributes.
		[
			{
				id: "evt_1",
				type: "payment_intent.succeeded",
				data: {
					object: { id: "pi_2", client_secret: "pi_2_secret", status: "succeeded" },
					previous_attributes: { client_secret: "pi_2_secret", status: "processing" },
				},
			},
			{
				id: "evt_1",
				type: "payment_intent.succeeded",
				data: {
					object: { id: "pi_2", status: "succeeded" },
					previous_attributes: { status: "processing" },
				},
			},
		],
		// Inside a list too.
		[
			{ id: "obj_1", items: [{ client_secret: "leak", keep: 1 }] },
			{ id: "obj_1", items: [{ keep: 1 }] },
		],
		[
			{ id: "cus_1", email: "a@b.com" },
			{ id: "cus_1", email: "a@b.com" },
		],
	])("test_removes_client_secret_everywhere %#", (object, expected) => {
		expect(scrubClientSecrets(object)).toEqual(expected);
	});

	it("test_get_rows_scrubs_client_secret_from_flat_resource", async () => {
		const stripe = fakeStripe(() =>
			stripeList([
				{ id: "pi_1", created: 1700000000, client_secret: "pi_1_secret_abc", amount: 500 },
			]),
		);
		const { rows } = await read(stripe.fetch, { endpoint: "PaymentIntent" });
		expect(rows).toEqual([{ id: "pi_1", created: 1700000000, amount: 500 }]);
		expect(stripe.calls[0]?.path).toBe("/v1/payment_intents");
	});
});

describe("TestSubscriptionPageSize", () => {
	it("test_build_resources_caps_subscription_page_size", () => {
		const subscription = STRIPE_RESOURCES.Subscription;
		expect(
			subscription && !isNestedStripeResource(subscription) && subscription.params?.limit,
		).toBe(STRIPE_SUBSCRIPTION_PAGE_LIMIT);
		expect(STRIPE_SUBSCRIPTION_PAGE_LIMIT).toBeLessThan(STRIPE_DEFAULT_LIMIT);
	});

	it("test_get_rows_sends_resource_limit_over_default", async () => {
		const stripe = fakeStripe(() => stripeList([]));
		await read(stripe.fetch, { endpoint: "Subscription" });
		expect(stripe.calls[0]?.query.get("limit")).toBe(String(STRIPE_SUBSCRIPTION_PAGE_LIMIT));
	});
});

describe("TestCustomerMightHaveBalanceTransactions", () => {
	it.each([
		[{ balance: 0 }, false],
		[{ balance: -500 }, true],
		[{ balance: 1500 }, true],
		// An unexpected shape is fetched rather than dropped.
		[{}, true],
		[{ balance: null }, true],
	])("test_predicate %#", (customer, expected) => {
		expect(customerMightHaveBalanceTransactions(customer)).toBe(expected);
	});
});

describe("TestCustomerPaymentMethodHistory", () => {
	it.each([
		["CustomerPaymentMethodHistory", true],
		["CustomerPaymentMethod", false],
	] as [StripeEndpointName, boolean][])(
		"test_seed_sweep_stamps_snapshot_rows_only_for_history %s",
		async (endpoint, stamped) => {
			const stripe = fakeStripe((call) => {
				if (call.path === "/v1/customers") return stripeList([{ id: "cus_1" }]);
				expect(call.path).toBe("/v1/customers/cus_1/payment_methods");
				return stripeList([
					{ id: "pm_cus_1", object: "payment_method", created: 1700000000, customer: "cus_1" },
				]);
			});
			const { rows } = await read(stripe.fetch, { endpoint }, { now: () => 1_700_000_500_250 });
			expect(ids(rows)).toEqual(["pm_cus_1"]);
			expect(rows[0]?.customer).toBe("cus_1");
			if (stamped) {
				expect(rows[0]).toMatchObject({
					history_event_id: "snapshot:pm_cus_1:cus_1",
					history_event_type: "snapshot",
					history_captured_at: 1700000500,
				});
			} else {
				expect(rows[0]).not.toHaveProperty("history_event_id");
			}
		},
	);
});

describe("TestEndpointCatalogWiring", () => {
	it.each(STRIPE_ENDPOINTS.filter((endpoint) => !STRIPE_WEBHOOK_ONLY.includes(endpoint)))(
		"test_every_pollable_endpoint_has_a_resource %s",
		(endpoint) => {
			expect(STRIPE_RESOURCES[endpoint]).toBeDefined();
		},
	);

	it("test_nested_resources_declare_a_registered_parent", () => {
		for (const [name, resource] of Object.entries(STRIPE_RESOURCES)) {
			if (!resource || !isNestedStripeResource(resource)) continue;
			const parent = STRIPE_RESOURCES[resource.parent];
			expect(parent && !isNestedStripeResource(parent), name).toBe(true);
			// The catalog's parents are these (from the code).
			expect(STRIPE_PARENTS[name as StripeEndpointName], name).toBe(resource.parent);
		}
	});
});

/** Credit grants, and what each grant's rows request was asked. */
function creditGrantsWith(
	grants: StripeObject[],
	path: string,
	answer: (call: StripeCall) => Response,
) {
	return fakeStripe((call) => {
		if (call.path === "/v1/billing/credit_grants") return pageInListOrder(grants, call);
		expect(call.path).toBe(path);
		return answer(call);
	});
}

describe("TestCreditBalanceSummaryFanout", () => {
	const summary = (call: StripeCall) =>
		Response.json({
			object: "billing.credit_balance_summary",
			customer: call.query.get("customer"),
			balances: [],
		});

	it("test_scopes_each_retrieve_to_its_grant_and_customer", async () => {
		// The retrieve needs the grant's customer as well as its id.
		const stripe = creditGrantsWith(
			[{ id: "credgr_1", customer: "cus_1" }],
			"/v1/billing/credit_balance_summary",
			summary,
		);
		const { rows } = await read(stripe.fetch, { endpoint: "BillingCreditBalanceSummary" });
		expect(stripe.calls[1]?.url).toBe(
			"https://api.stripe.com/v1/billing/credit_balance_summary?customer=cus_1&filter[type]=credit_grant&filter[credit_grant]=credgr_1",
		);
		expect(rows).toEqual([
			{
				object: "billing.credit_balance_summary",
				customer: "cus_1",
				balances: [],
				credit_grant: "credgr_1",
			},
		]);
	});

	it("test_skips_grants_issued_to_an_account", async () => {
		// A grant to an Account has no customer to scope the summary by.
		const stripe = creditGrantsWith(
			[
				{ id: "credgr_acct", customer: null, customer_account: "acct_1" },
				{ id: "credgr_cus", customer: "cus_1" },
			],
			"/v1/billing/credit_balance_summary",
			summary,
		);
		const { rows } = await read(stripe.fetch, { endpoint: "BillingCreditBalanceSummary" });
		expect(stripe.calls.slice(1).map((call) => call.query.get("filter[credit_grant]"))).toEqual([
			"credgr_cus",
		]);
		expect(rows.map((row) => row.credit_grant)).toEqual(["credgr_cus"]);
	});
});

describe("TestCreditBalanceTransactionFanout", () => {
	const transactions = (call: StripeCall) => {
		const grant = call.query.get("credit_grant") ?? "";
		return stripeList([{ id: `cbtxn_${grant}`, credit_grant: grant }]);
	};

	it("test_scopes_each_list_call_to_its_grant_and_customer", async () => {
		// Stripe refuses this list without a customer.
		const stripe = creditGrantsWith(
			[{ id: "credgr_1", customer: "cus_1" }],
			"/v1/billing/credit_balance_transactions",
			transactions,
		);
		const { rows } = await read(stripe.fetch, { endpoint: "BillingCreditBalanceTransaction" });
		expect(queryOf(stripe.calls[1])).toEqual({
			customer: "cus_1",
			limit: String(STRIPE_DEFAULT_LIMIT),
			credit_grant: "credgr_1",
		});
		expect(rows.map((row) => row.credit_grant)).toEqual(["credgr_1"]);
	});

	it("test_skips_grants_issued_to_an_account", async () => {
		const stripe = creditGrantsWith(
			[
				{ id: "credgr_acct", customer: null, customer_account: "acct_1" },
				{ id: "credgr_cus", customer: "cus_1" },
			],
			"/v1/billing/credit_balance_transactions",
			transactions,
		);
		const { rows } = await read(stripe.fetch, { endpoint: "BillingCreditBalanceTransaction" });
		expect(stripe.calls.slice(1).map((call) => call.query.get("credit_grant"))).toEqual([
			"credgr_cus",
		]);
		expect(rows.map((row) => row.credit_grant)).toEqual(["credgr_cus"]);
	});
});

describe("TestStripeNestedSweepResume", () => {
	it.each([
		["chunk_splits_a_parent", ["txn_1", "txn_2", "txn_3"], ["txn_1", "txn_2", "txn_3", "txn_4"]],
		["chunk_ends_on_a_boundary", ["txn_1", "txn_2"], ["txn_1", "txn_2", "txn_4"]],
	])(
		"test_interrupted_sweep_resumes_without_losing_or_repeating_rows %s",
		async (_name, firstParentRows, expected) => {
			const children: Record<string, StripeObject[]> = {
				cus_1: firstParentRows.map((id) => ({ id })),
				cus_2: [{ id: "txn_4" }],
			};
			const stripe = customersWith(
				[
					{ id: "cus_1", balance: -500 },
					{ id: "cus_2", balance: -500 },
				],
				(customer, call) => pageInListOrder(children[customer] ?? [], call, 2),
			);
			// The first run ends after the parents and a page of rows; the next starts from its state.
			const killed = await read(stripe.fetch, { endpoint: "CustomerBalanceTransaction", pages: 2 });
			const resumed = await read(stripe.fetch, {
				endpoint: "CustomerBalanceTransaction",
				state: killed.state,
			});
			expect(ids([...killed.rows, ...resumed.rows])).toEqual(expected);
			expect(resumed.state).toBeNull();
			if (firstParentRows.length > 2) {
				expect(killed.state).toMatchObject({
					nested_parent_id: "cus_1",
					nested_starting_after: "txn_2",
				});
				expect(stripe.calls[2]?.url).toBe(
					"https://api.stripe.com/v1/customers/cus_1/balance_transactions?limit=100&starting_after=txn_2",
				);
			}
		},
	);
});

describe("e2e: test_stripe_source.py", () => {
	it("test_stripe_source_full_refresh", async () => {
		const stripe = mockStripeApi();
		const { rows, state } = await read(stripe.fetch, { endpoint: "BalanceTransaction" });
		expect(stripe.calls.map((call) => call.url)).toEqual([
			"https://api.stripe.com/v1/balance_transactions?limit=100",
		]);
		expect(ids(rows)).toEqual(ids(BALANCE_TRANSACTIONS));
		expect(state).toBeNull();
	});

	it("test_stripe_source_resuming_full_refresh", async () => {
		const stripe = mockStripeApi();
		const { rows } = await read(stripe.fetch, {
			endpoint: "BalanceTransaction",
			state: { phase: "all", starting_after: "customer_id_1" },
		});
		expect(stripe.calls.map((call) => call.url)).toEqual([
			"https://api.stripe.com/v1/balance_transactions?limit=100&starting_after=customer_id_1",
		]);
		// The mock lists everything after an id it doesn't know.
		expect(rows).toHaveLength(BALANCE_TRANSACTIONS.length);
	});

	it("test_stripe_source_full_refresh_resumes_after_worker_shutdown_without_duplicates", async () => {
		const stripe = mockStripeApi({ pageSize: 2 });
		const first = await read(stripe.fetch, { endpoint: "BalanceTransaction", pages: 1 });
		const { rows } = await readThrough(stripe.fetch, {
			endpoint: "BalanceTransaction",
			state: first.state,
		});
		expect(stripe.calls[1]?.url).toBe(
			`https://api.stripe.com/v1/balance_transactions?limit=100&starting_after=${String(BALANCE_TRANSACTIONS[1]?.id)}`,
		);
		expect(ids([...first.rows, ...rows])).toEqual(ids(BALANCE_TRANSACTIONS));
	});

	it("test_stripe_source_incremental", async () => {
		const stripe = mockStripeApi();
		const thirdCreated = BALANCE_TRANSACTIONS[2]?.created as number;
		// The first sync sees the three oldest, as if the rest weren't created yet.
		stripe.setMaxCreated(thirdCreated);
		const first = await read(stripe.fetch, {
			endpoint: "BalanceTransaction",
			syncType: "incremental",
		});
		expect(first.rows).toHaveLength(3);
		expect(stripe.calls.map(queryOf)).toEqual([{ limit: "100" }]);

		// The table's watermarks after it, as the sync promotes them.
		const cursor = { last: first.seen.max, earliest: first.seen.min };
		expect(cursor).toEqual({ last: thirdCreated, earliest: BALANCE_TRANSACTIONS[4]?.created });
		stripe.resetMaxCreated();
		const second = await read(stripe.fetch, {
			endpoint: "BalanceTransaction",
			syncType: "incremental",
			cursor,
		});
		expect(second.rows).toHaveLength(2);
		expect(stripe.calls.map(queryOf).slice(1)).toEqual([
			{ "created[lt]": String(BALANCE_TRANSACTIONS[4]?.created), limit: "100" },
			{ "created[gt]": String(thirdCreated), limit: "100" },
		]);
	});

	it("test_subscription_list_uses_expand_for_discounts", async () => {
		const stripe = fakeStripe(() => stripeList([]));
		await read(stripe.fetch, { endpoint: "Subscription" });
		expect(stripe.calls).toHaveLength(1);
		const query = stripe.calls[0]?.query;
		expect(query?.get("status")).toBe("all");
		expect(query?.getAll("expand[0]")).toEqual(["data.discounts"]);
		expect(query?.getAll("expand[1]")).toEqual(["data.items.data.discounts"]);
		expect(query?.has("expand[]")).toBe(false);
	});

	it.each(STRIPE_WEBHOOK_ONLY)("test_webhook_only_endpoint_yields_no_rows %s", async (endpoint) => {
		const stripe = fakeStripe(() => stripeList([]));
		expect(await read(stripe.fetch, { endpoint })).toEqual({
			rows: [],
			state: null,
			seen: { min: null, max: null },
			promote: {},
		});
		expect(stripe.calls).toEqual([]);
	});

	it("test_clean_stripe_error_message_collapses_redacted_key", () => {
		const raw = `Request req_DzMMiyPa4cynLi: The provided key 'rk_live_${"*".repeat(80)}gbeftZ' does not have the required permissions for this endpoint on account 'acct_1HIMDDEuIatRXSdz'. Having the 'rak_payment_method_read' permission would allow this request to continue.`;
		const cleaned = cleanStripeErrorMessage(raw);
		expect(cleaned).not.toContain("*".repeat(80));
		expect(cleaned).toContain("***");
		expect(cleaned).toContain("rk_live_***gbeftZ");
		expect(cleaned).toContain("rak_payment_method_read");
	});

	it("test_clean_stripe_error_message_passthrough_when_no_redaction", () => {
		const message = "Request req_xxx: Some non-permission error without redaction.";
		expect(cleanStripeErrorMessage(message)).toBe(message);
	});

	it("test_subscription_expand_encodes_as_array_not_object", async () => {
		// `expand[]` with a list would encode as `expand[][0]=…`, which Stripe reads as an object.
		const stripe = fakeStripe(() => stripeList([]));
		await read(stripe.fetch, { endpoint: "Subscription" });
		const url = stripe.calls[0]?.url ?? "";
		expect(url).toContain("expand[0]=data.discounts");
		expect(url).toContain("expand[1]=data.items.data.discounts");
		expect(url).not.toContain("expand[][0]");
	});

	const redacted = `The provided key 'rk_live_${"*".repeat(80)}gbeftZ' is invalid`;
	it.each([
		[
			"InvalidRequestError",
			() =>
				stripeError(400, { type: "invalid_request_error", param: "expand[]", message: redacted }),
		],
		[
			"PermissionError",
			() => stripeError(403, { type: "invalid_request_error", message: redacted }),
		],
		[
			"AuthenticationError",
			() => stripeError(401, { type: "invalid_request_error", message: redacted }),
		],
		[
			"APIConnectionError",
			() => {
				throw new TypeError(redacted);
			},
		],
	] as [string, () => Response][])(
		"test_call_stripe_cleans_message_and_preserves_error_type %s",
		async (kind, answer) => {
			const stripe = fakeStripe(answer);
			const error: unknown = await read(stripe.fetch, { endpoint: "Charge" }).catch(
				(caught: unknown) => caught,
			);
			expect(error).toBeInstanceOf(StripeApiError);
			expect(error).toMatchObject({ kind, name: kind });
			expect(String(error)).not.toContain("*".repeat(80));
			expect(String(error)).toContain("rk_live_***gbeftZ");
		},
	);

	it.each([
		// A 429 is retried while its own budget lasts...
		["rate_limit_retried", 429, 0, 2, true],
		["rate_limit_budget_exhausted", 429, STRIPE_RATE_LIMIT_RETRIES, 2, false],
		// ...a 5xx keeps the SDK's retries, and a bad request none.
		["server_error_still_retried", 503, 0, 2, true],
		["bad_request_not_retried", 400, 0, 2, false],
	])("test_stripe_http_client_retries_rate_limits %s", (_name, status, retries, max, expected) => {
		expect(shouldRetryStripeRequest(response("", status), null, retries, max)).toBe(expected);
	});

	const dropped = (flags: { reset?: boolean; shouldRetry?: boolean }) =>
		new StripeApiError("APIConnectionError", "Unexpected error communicating with Stripe.", flags);
	it.each([
		// A connection reset mid-response, which the SDK declines and PostHog retries...
		["connection_reset_retried", dropped({ reset: true }), 0, 2, true],
		["connection_reset_budget_exhausted", dropped({ reset: true }), 2, 2, false],
		// ...and a connection error neither retries; `fetch` never raises one (from the code).
		["ssl_error_not_retried", dropped({}), 0, 2, false],
		["no_cause_not_retried", dropped({}), 0, 2, false],
	])(
		"test_stripe_http_client_retries_connection_reset %s",
		(_name, error, retries, max, expected) => {
			expect(shouldRetryStripeRequest(null, error, retries, max)).toBe(expected);
		},
	);

	it("test_a_missing_parent_schema_keeps_the_api_path", async () => {
		// The balance predicate skips the zero balances and probes the null one; the deleted customer 404s.
		const stripe = mockStripeApi();
		const { rows } = await read(stripe.fetch, { endpoint: "CustomerBalanceTransaction" });
		const probed = stripe.calls
			.map((call) => /^\/v1\/customers\/([^/]+)\/balance_transactions$/.exec(call.path)?.[1])
			.filter((id) => id !== undefined);
		expect(stripe.calls.some((call) => call.path === "/v1/customers")).toBe(true);
		expect(probed.sort()).toEqual(["cus_credit_1", "cus_credit_2", "cus_gone", "cus_null_balance"]);
		expect(rows).toHaveLength(Object.values(CUSTOMER_BALANCE_TRANSACTIONS).flat().length);
	});
});

describe("e2e: test_end_to_end.py", () => {
	it.each([
		["BalanceTransaction", "stripe_balance_transaction"],
		["Customer", "stripe_customer"],
		["Invoice", "stripe_invoice"],
		["Price", "stripe_price"],
		["Product", "stripe_product"],
		["Subscription", "stripe_subscription"],
		["Dispute", "stripe_dispute"],
		["Payout", "stripe_payout"],
		["Refund", "stripe_refund"],
		["InvoiceItem", "stripe_invoiceitem"],
		["CreditNote", "stripe_credit_note"],
		["CustomerBalanceTransaction", "stripe_customer_balance_transaction"],
		["CustomerPaymentMethod", "stripe_customer_payment_method"],
	] as [StripeEndpointName, keyof typeof STRIPE_PAYLOADS][])(
		"test_stripe_source %s",
		async (endpoint, fixture) => {
			const { rows, state } = await read(mockStripeClient().fetch, { endpoint });
			const nested = STRIPE_RESOURCES[endpoint];
			// A nested row carries its parent's id, here the one customer listed.
			const parent = STRIPE_PAYLOADS.stripe_customer.data[0]?.id;
			const expected = STRIPE_PAYLOADS[fixture].data.map((row) =>
				nested && isNestedStripeResource(nested) ? { ...row, customer: parent } : row,
			);
			expect(rows).toEqual(expected);
			expect(state).toBeNull();
		},
	);

	it("test_stripe_charges", async () => {
		const { rows } = await read(mockStripeClient().fetch, { endpoint: "Charge" });
		expect(rows).toEqual(STRIPE_PAYLOADS.stripe_charge.data);
	});

	it("test_stripe_earliest_incremental_value", async () => {
		const { seen } = await read(mockStripeClient().fetch, {
			endpoint: "BalanceTransaction",
			syncType: "incremental",
		});
		expect(seen.min).toBe(STRIPE_PAYLOADS.stripe_balance_transaction.data[0]?.created);
	});
});

describe("requests and retries (from the code)", () => {
	it("sends the key, pins the API version, and acts for the Connect account", async () => {
		const stripe = fakeStripe(() => stripeList([]));
		await read(stripe.fetch, {
			endpoint: "Charge",
			credentials: { stripe_secret_key: "rk_live_x", stripe_account_id: "acct_1" },
		});
		const headers = stripe.calls[0]?.headers;
		expect(headers?.get("authorization")).toBe("Bearer rk_live_x");
		expect(headers?.get("stripe-version")).toBe(STRIPE_API_VERSION);
		expect(headers?.get("stripe-account")).toBe("acct_1");
	});

	it("sends no account header for an empty account id", async () => {
		const stripe = fakeStripe(() => stripeList([]));
		await read(stripe.fetch, {
			endpoint: "Charge",
			credentials: { stripe_secret_key: "rk_live_x", stripe_account_id: "" },
		});
		expect(stripe.calls[0]?.headers.has("stripe-account")).toBe(false);
	});

	it("waits out a 429 as long as its Retry-After asks, then reads on", async () => {
		const waits: number[] = [];
		let answered = 0;
		const stripe = fakeStripe(() => {
			answered += 1;
			return answered === 1
				? stripeError(
						429,
						{ type: "invalid_request_error", message: "Request rate limit exceeded." },
						{ "retry-after": "7" },
					)
				: stripeList([{ id: "ch_1", created: 1 }]);
		});
		const { rows } = await read(
			stripe.fetch,
			{ endpoint: "Charge" },
			{
				sleep: async (ms) => {
					waits.push(ms);
				},
			},
		);
		expect(ids(rows)).toEqual(["ch_1"]);
		expect(waits).toEqual([7000]);
	});

	it("gives a rate limit five retries, then throws it", async () => {
		const stripe = fakeStripe(() =>
			stripeError(
				429,
				{ type: "invalid_request_error", message: "Request rate limit exceeded." },
				{ "request-id": "req_1" },
			),
		);
		await expect(read(stripe.fetch, { endpoint: "Charge" })).rejects.toMatchObject({
			kind: "RateLimitError",
			message: "Request req_1: Request rate limit exceeded.",
		});
		expect(stripe.calls).toHaveLength(1 + STRIPE_RATE_LIMIT_RETRIES);
	});

	it("throws a 429 at once when Stripe says retrying won't help", async () => {
		const stripe = fakeStripe(() =>
			stripeError(429, { message: "Too many requests." }, { "stripe-should-retry": "false" }),
		);
		await expect(read(stripe.fetch, { endpoint: "Charge" })).rejects.toMatchObject({
			kind: "RateLimitError",
		});
		expect(stripe.calls).toHaveLength(1);
	});

	it("retries a connection reset mid-response, then reads on", async () => {
		let answered = 0;
		const stripe = fakeStripe(() => {
			answered += 1;
			if (answered > 1) return stripeList([{ id: "ch_1", created: 1 }]);
			const body = new ReadableStream({
				start(controller) {
					controller.enqueue(new TextEncoder().encode('{"object": "list", "data": ['));
					controller.error(new TypeError("Connection reset by peer"));
				},
			});
			return new Response(body, { status: 200 });
		});
		const { rows } = await read(stripe.fetch, { endpoint: "Charge" });
		expect(ids(rows)).toEqual(["ch_1"]);
		expect(stripe.calls).toHaveLength(2);
	});

	it("retries a refused connection twice, then throws it", async () => {
		const stripe = fakeStripe(() => {
			throw new TypeError("fetch failed");
		});
		const error: unknown = await read(stripe.fetch, { endpoint: "Charge" }).catch(
			(caught: unknown) => caught,
		);
		expect(error).toMatchObject({ kind: "APIConnectionError" });
		expect(String(error)).toContain("(Network error: TypeError: fetch failed)");
		expect(stripe.calls).toHaveLength(3);
	});

	it("retries a truncated list page, then reads on", async () => {
		let answered = 0;
		const stripe = fakeStripe(() => {
			answered += 1;
			return answered === 1
				? new Response(TRUNCATED_LIST_BODY, { status: 200 })
				: stripeList([{ id: "ch_1", created: 1 }]);
		});
		expect(ids((await read(stripe.fetch, { endpoint: "Charge" })).rows)).toEqual(["ch_1"]);
	});

	it("refuses a list read answered with another object, once its retries are spent", async () => {
		const stripe = fakeStripe(() => new Response(COMPLETE_NON_LIST_BODY, { status: 200 }));
		await expect(read(stripe.fetch, { endpoint: "Charge" })).rejects.toMatchObject({
			kind: "APIError",
			message: expect.stringContaining(
				'Invalid response object from API: \'{\\n  "object": "customer"',
			),
		});
		expect(stripe.calls).toHaveLength(3);
	});

	it("retries a 5xx twice, then throws it with Stripe's message and request id", async () => {
		const stripe = fakeStripe(() =>
			stripeError(
				500,
				{ type: "api_error", message: "An unknown error occurred" },
				{ "request-id": "req_9" },
			),
		);
		await expect(read(stripe.fetch, { endpoint: "Charge" })).rejects.toMatchObject({
			kind: "APIError",
			httpStatus: 500,
			requestId: "req_9",
			message: "Request req_9: An unknown error occurred",
		});
		expect(stripe.calls).toHaveLength(3);
	});

	it("backs off from half a second, doubling to five, never under half a second", () => {
		const delays = [1, 2, 3, 4, 5, 6].map((retries) => stripeRetryDelay(retries, null, () => 1));
		expect(delays).toEqual([0.5, 1, 2, 4, 5, 5]);
		expect(stripeRetryDelay(1, null, () => 0)).toBe(0.5);
		expect(stripeRetryDelay(3, null, () => 0)).toBe(1);
		// A Retry-After over a minute isn't honoured, nor one that isn't whole seconds.
		expect(stripeRetryDelay(1, response("", 429, { "retry-after": "61" }), () => 1)).toBe(0.5);
		expect(stripeRetryDelay(1, response("", 429, { "retry-after": "1.5" }), () => 1)).toBe(0.5);
	});

	it("reads an unreadable body as an APIError naming it", async () => {
		const stripe = fakeStripe(() => new Response("<html>bad gateway</html>", { status: 200 }));
		await expect(read(stripe.fetch, { endpoint: "Charge" })).rejects.toMatchObject({
			kind: "APIError",
			message:
				"Invalid response body from API: <html>bad gateway</html> (HTTP response code was 200)",
		});
	});

	it("refuses a missing key as the source's own configuration error", async () => {
		const stripe = fakeStripe(() => stripeList([]));
		await expect(
			read(stripe.fetch, { endpoint: "Charge", credentials: { stripe_secret_key: "" } }),
		).rejects.toThrow("Missing Stripe API key");
		expect(stripe.calls).toEqual([]);
	});

	it("takes a page budget of at least one", async () => {
		const stripe = fakeStripe(() => stripeList([]));
		await expect(read(stripe.fetch, { endpoint: "Charge", pages: 0 })).rejects.toThrow(RangeError);
	});
});

describe("append runs (from the code)", () => {
	const objects = Array.from({ length: 6 }, (_, i) => ({
		id: `ch_${i}`,
		created: 1700000060 - i * 10,
	}));

	it("back-fills below the earliest, then reads above the last, keeping the bounds it began with", async () => {
		const stripe = fakeStripe((call) => pageStripeList(objects, call, { pageSize: 1 }));
		const request: ReadOptions = {
			endpoint: "Charge",
			syncType: "append",
			cursor: { last: 1700000040, earliest: 1700000030 },
		};
		const first = await read(stripe.fetch, { ...request, pages: 1 });
		expect(first.state).toEqual({
			phase: "below",
			starting_after: "ch_4",
			earliest: 1700000030,
			last: 1700000040,
		});
		// Watermarks promoted under the run don't move its listings.
		const { rows } = await readThrough(stripe.fetch, {
			...request,
			cursor: { last: 1700000999, earliest: 1700000000 },
			state: first.state,
		});
		expect(ids([...first.rows, ...rows])).toEqual(["ch_4", "ch_5", "ch_0", "ch_1"]);
		expect(
			stripe.calls.map((call) => call.query.get("created[lt]") ?? call.query.get("created[gt]")),
		).toEqual(["1700000030", "1700000030", "1700000040", "1700000040"]);
	});

	it("reads invoice items above the last by `created`, and stops on their `date`", async () => {
		const stripe = fakeStripe(() =>
			stripeList([
				{ id: "ii_2", created: 1700000500, date: 1700000300 },
				{ id: "ii_1", created: 1700000400, date: 1700000100 },
			]),
		);
		const { rows, seen } = await read(stripe.fetch, {
			endpoint: "InvoiceItem",
			syncType: "append",
			cursor: { last: 1700000200, earliest: null },
		});
		expect(stripe.calls[0]?.query.get("created[gt]")).toBe("1700000200");
		expect(ids(rows)).toEqual(["ii_2"]);
		expect(seen).toEqual({ min: 1700000300, max: 1700000300 });
	});

	it("lists a nested endpoint whole, whatever the sync type", async () => {
		const stripe = mockStripeApi();
		const { rows } = await read(stripe.fetch, {
			endpoint: "CustomerBalanceTransaction",
			syncType: "append",
			cursor: { last: 1700000011, earliest: 1700000010 },
		});
		expect(rows).toHaveLength(4);
		expect(stripe.calls.every((call) => !call.query.has("created[gt]"))).toBe(true);
	});
});

describe("the watermarks a call lets move (from the code: plovent's `promote`)", () => {
	const charges = [50, 40, 30, 25, 20, 15, 10].map((created) => ({
		id: `ch_${created}`,
		object: "charge",
		created,
	}));
	const stripe = () => fakeStripe((call) => pageStripeList(charges, call, { pageSize: 1 }));

	it("a listing of everything, newest first, lets both move as it goes", async () => {
		const first = await read(stripe().fetch, { endpoint: "Charge", syncType: "append", pages: 2 });
		expect(ids(first.rows)).toEqual(["ch_50", "ch_40"]);
		expect(first.promote).toEqual({ last: 50, earliest: 40 });
	});

	it("the back-fill moves `earliest`, and the read above `last` moves `last` only once it is done", async () => {
		const { results } = await readThrough(
			stripe().fetch,
			{ endpoint: "Charge", syncType: "append", cursor: { last: 30, earliest: 20 } },
			1,
		);
		expect(results.map((result) => [ids(result.rows), result.promote])).toEqual([
			[["ch_15"], { earliest: 15 }],
			[["ch_10"], { earliest: 10 }],
			// Above `last`: nothing moves while rows between 30 and 40 may still be unread.
			[["ch_50"], {}],
			[["ch_40"], { last: 50 }],
		]);
	});
});
