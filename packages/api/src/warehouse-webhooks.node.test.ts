/**
 * A Stripe source's webhook (API.md §5.27), through the API, over a project's
 * real `WarehouseDO` on `node:sqlite` and a stand-in Stripe
 * (`packages/warehouse/src/stripe-webhook.fixture.ts`) where PostHog's tests
 * patch `StripeSource`.
 *
 * Ported from PostHog at `938cae8f0d`, each named after the test it ports:
 * - the route Stripe delivers to: `sources/stripe/tests/test_webhook_template.py`
 *   (10 of its 14 cases: not the bypass, not the history fan-out), and
 *   `nodejs/src/cdp/consumers/cdp-dwh-source-webhooks.consumer.test.ts` (7 of
 *   9: not the bypass, not Kafka's payload); `warehouse-webhooks.service.test.ts`'s
 *   "swallows produce errors" inverted: a note that is not kept answers 503;
 *   and stripe-python 12.2.0's `test_raise_on_json_error` (MIT);
 * - `tests/api/test_external_data_source.py`: `TestCreateWebhook`,
 *   `TestWebhookInfo`, `TestDeleteWebhook`, `TestDestroySourceCleansUpWebhook`,
 *   the webhook half of `setup`'s tests (as a source made with its webhook),
 *   and `test_bulk_update_schemas_webhook_reconcile_raising_does_not_500`;
 * - `tests/api/test_external_data_schema.py`: the switch to webhook, its
 *   reconcile, and a webhook table turned on again;
 * - `DW/logic/external_data_source/test/test_webhooks.py`: the URL, the
 *   secret kept only when made, `pending_inputs`, and a reconcile that never
 *   raises.
 *
 * Asserted as PostHog asserts, but where plovent differs by design:
 * - Answers are this API's: a refusal's `{"message"}` is `detail`; the
 *   route's texts are PostHog's, as text; a delivery noted answers 200
 *   `{"status": "ok"}`, where PostHog's answers 201 `{"status": "queued"}`.
 * - A webhook is kept on its source, not as a hog function: PostHog's tests
 *   of the function's template, its fields and its `schema_mapping` input
 *   become `webhook_info`'s `schema_mapping`, made from the tables that sync
 *   by webhook.
 * - `create_webhook` makes one endpoint, however often asked.
 * - Switching to webhook reads the table whole again
 *   (`test_update_schema_to_webhook_does_not_reset_pipeline`, inverted); a
 *   table no Stripe event carries is refused, where PostHog switches it
 *   (`…_non_webhook_schema_no_webhook_result`, inverted); BalanceTransaction,
 *   which PostHog's test switches, is one, so `Charge` stands in.
 * - A new source's webhook is made by `POST /v0/external_data_sources`, as
 *   PostHog's one-shot `setup` makes it; Discount, a table only an event's
 *   copy fills, is not turned on by it.
 *
 * Left out: other source types (`…_non_webhook_source`, Postgres), PostHog's
 * cloud hosts (`test_create_webhook_url_uses_cloud_deployment`), its
 * template rows and hog functions (`test_create_webhook_template_not_in_db`,
 * `…_keeps_polling_defaults_when_webhook_template_missing`), and a source's
 * own `webhook_inputs_updated`, which Stripe's never fails
 * (`test_update_webhook_inputs_propagates_failure_from_source`).
 */

import {
	objectWarehouse,
	sealedFor,
	type SourceWebhook,
	type SyncParams,
	sealWebhookSecrets,
	STRIPE_WEBHOOK_ENDPOINT_EVENTS,
	stripeSignature,
	stripeTableEvents,
	WarehouseDO,
	type WarehouseSchema,
	type WarehouseSource,
	WarehouseState,
	webhookSealedFor,
	type WebhookSecret,
	withWebhookSecret,
} from "@plovent/warehouse";
import { uuidT } from "@plovent/schema";
import { secretBox } from "@plovent/secrets";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type FakeStripe, fakeStripe } from "../../warehouse/src/stripe-webhook.fixture.ts";
import { type ApiEnv, type ApiProjects, handleApi } from "./api.ts";
import { MemoryTokenStore } from "./tokens.ts";
import type { WarehouseDeps } from "./warehouse.ts";
import { forgetWebhookConfig } from "./webhooks.ts";

const ADMIN = "admin-secret-for-tests";
const KEY = btoa(String.fromCharCode(...new Uint8Array(32).map((_, i) => i)));
const NOW = Date.parse("2026-10-03T12:00:00Z");
const PUBLIC = "https://plovent.example";
const SECRET = "whsec_testsecret";
const DAY = 24 * 60 * 60 * 1000;

type Json = Record<string, unknown>;

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(NOW);
	forgetWebhookConfig();
});
afterEach(() => vi.useRealTimers());

/** A project: its imports object, a stand-in Stripe, and the Workflows the object started. */
async function project(options: { publicUrl?: string | null; stripe?: FakeStripe } = {}) {
	const env: ApiEnv = {
		ADMIN_TOKEN: ADMIN,
		PROJECT_ID: "test",
		...(options.publicUrl === null ? {} : { PUBLIC_URL: options.publicUrl ?? PUBLIC }),
	};
	const tokens = new MemoryTokenStore();
	const started: SyncParams[] = [];
	const sql = nodeSql();
	let alarm: number | null = null;
	const ctx = {
		storage: {
			sql,
			getAlarm: async () => alarm,
			setAlarm: async (at: number) => void (alarm = at),
		},
	};
	const bindings = {
		WAREHOUSE_SYNCS: {
			create: async ({ params }: { id: string; params: SyncParams }) => void started.push(params),
			get: async () => ({ terminate: async () => {} }),
		},
	};
	const object = new WarehouseDO(ctx as never, bindings as never);
	const store = objectWarehouse({ getByName: () => object } as never, "test");
	const box = await secretBox(KEY);
	const stripe = options.stripe ?? fakeStripe();
	const deps: WarehouseDeps = {
		store,
		box,
		validate: async () => ({ ok: true }),
		stripeFetch: stripe.fetch,
	};
	const respond = async (response: Response | null) => {
		if (!response) throw new Error("nothing answered");
		const text = await response.text();
		let body: unknown = text;
		try {
			body = text ? JSON.parse(text) : {};
		} catch {
			body = text;
		}
		return { status: response.status, body: body as Json & string, headers: response.headers };
	};
	const call = async (method: string, path: string, body?: unknown) =>
		respond(
			await handleApi(
				new Request(`${PUBLIC}${path}`, {
					method,
					headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
					...(body === undefined ? {} : { body: JSON.stringify(body) }),
				}),
				env,
				{ tokens, now: () => Date.now(), warehouse: deps },
			),
		);
	/** A delivery to the source's webhook, as Stripe sends one. */
	const deliver = async (
		sourceId: string,
		body: string,
		headers: Record<string, string> = {},
		method = "POST",
	) =>
		respond(
			await handleApi(
				new Request(`${PUBLIC}/v0/webhooks/stripe/${sourceId}`, {
					method,
					headers: { "content-type": "application/json", ...headers },
					...(method === "GET" ? {} : { body }),
				}),
				env,
				{ tokens, now: () => Date.now(), warehouse: deps },
			),
		);
	const state = new WarehouseState(sql);
	return { env, call, deliver, deps, state, store, box, stripe, started };
}

type Project = Awaited<ReturnType<typeof project>>;

/** A Stripe source written straight to its table, its key sealed, as the API keeps one. */
async function stripeSource(
	p: Project,
	overrides: Partial<WarehouseSource> = {},
	key = "rk_test_123",
): Promise<WarehouseSource> {
	const id = overrides.id ?? uuidT(Date.now());
	const source: WarehouseSource = {
		id,
		source_type: "Stripe",
		job_inputs: { auth_method: { selection: "api_key" }, stripe_account_id: null },
		sealed: await p.box.seal({ stripe_secret_key: key }, sealedFor(id)),
		api_version: "2024-09-30.acacia",
		prefix: null,
		description: null,
		created_via: "api",
		created_by: "admin",
		created_at: Date.now(),
		updated_at: Date.now(),
		deleted: false,
		deleted_at: null,
		...overrides,
	};
	p.state.putSource(source);
	return source;
}

/** A source's webhook, written straight to it: its endpoint, and its signing secrets sealed. */
async function withWebhook(
	p: Project,
	source: WarehouseSource,
	options: { secrets?: WebhookSecret[] | null; endpointId?: string | null } = {},
): Promise<WarehouseSource> {
	const secrets =
		options.secrets === undefined ? withWebhookSecret([], SECRET, Date.now()) : options.secrets;
	const webhook: SourceWebhook = {
		url: `${PUBLIC}/v0/webhooks/stripe/${source.id}`,
		endpoint_id: options.endpointId === undefined ? "we_1" : options.endpointId,
		sealed_secrets: secrets === null ? null : await sealWebhookSecrets(p.box, source.id, secrets),
		attempts: 1,
		created_at: Date.now(),
		updated_at: Date.now(),
	};
	const kept = { ...source, webhook };
	p.state.putSource(kept);
	if (webhook.endpoint_id && !p.stripe.endpoints.has(webhook.endpoint_id))
		p.stripe.endpoints.set(webhook.endpoint_id, {
			id: webhook.endpoint_id,
			object: "webhook_endpoint",
			url: webhook.url,
			enabled_events: [...STRIPE_WEBHOOK_ENDPOINT_EVENTS],
			status: "enabled",
			description: "plovent data warehouse webhook",
			api_version: null,
			created: 1_759_000_000,
		});
	return kept;
}

/** A schema written straight to its table: syncing by webhook unless said, its first read done. */
function schemaRecord(p: Project, sourceId: string, overrides: Partial<WarehouseSchema> = {}) {
	const schema: WarehouseSchema = {
		id: uuidT(Date.now()),
		source_id: sourceId,
		name: "Charge",
		label: null,
		description: null,
		table_id: null,
		should_sync: true,
		auto_disabled_at: null,
		latest_error: null,
		status: "Completed",
		last_synced_at: null,
		sync_type: "webhook",
		sync_type_config: {},
		sync_frequency_interval: 3600,
		sync_time_of_day: null,
		full_refresh_interval_days: null,
		next_full_refresh_at: null,
		full_refresh_time_of_day: null,
		initial_sync_complete: true,
		enabled_columns: null,
		row_filters: null,
		api_version: null,
		created_at: Date.now(),
		updated_at: Date.now(),
		deleted: false,
		deleted_at: null,
		...overrides,
	};
	p.state.putSchema(schema);
	return schema;
}

const kept = (p: Project, id: string) => p.state.schema(id) as WarehouseSchema;
const keptSource = (p: Project, id: string) => p.state.source(id) as WarehouseSource;
const openSecrets = async (p: Project, source: WarehouseSource) =>
	source.webhook?.sealed_secrets
		? p.box.open<WebhookSecret[]>(source.webhook.sealed_secrets, webhookSealedFor(source.id))
		: [];
const pending = (p: Project, schemaId: string) =>
	p.state.claimPending(schemaId, null, 1000).map((one) => one.object_id);

/** Stripe's event for an object, as its webhooks send one. */
const event = (objectType: string, objectId: string, fields: Json = {}) =>
	JSON.stringify({
		id: `evt_${objectId}`,
		object: "event",
		type: `${objectType}.updated`,
		livemode: false,
		created: Math.floor(NOW / 1000),
		data: { object: { id: objectId, object: objectType } },
		...fields,
	});

/** `Stripe-Signature` for a body, signed now unless said. */
const signed = async (body: string, secret = SECRET, at = Math.floor(Date.now() / 1000)) => ({
	"stripe-signature": `t=${at},v1=${await stripeSignature(secret, at, body)}`,
});

describe("the route Stripe delivers to (test_webhook_template.py, cdp-dwh-source-webhooks.consumer.test.ts)", () => {
	async function ready(p: Project) {
		const source = await withWebhook(p, await stripeSource(p));
		const invoices = schemaRecord(p, source.id, { name: "Invoice" });
		const charges = schemaRecord(p, source.id, { name: "Charge" });
		return { source, invoices, charges };
	}

	it("test_valid_signed_webhook / should process a valid Stripe webhook: noted for its table, answered once kept", async () => {
		const p = await project();
		const { source, invoices, charges } = await ready(p);
		const body = event("invoice", "inv_1", { type: "invoice.payment_succeeded" });
		const answer = await p.deliver(source.id, body, await signed(body));
		expect(answer.status).toBe(200);
		expect(answer.body).toEqual({ status: "ok" });
		expect(pending(p, invoices.id)).toEqual(["inv_1"]);
		expect(pending(p, charges.id)).toEqual([]);
	});

	it("test_non_post_request_returns_405", async () => {
		const p = await project();
		const { source } = await ready(p);
		const answer = await p.deliver(source.id, "", {}, "GET");
		expect(answer.status).toBe(405);
	});

	it("test_missing_signature_returns_400 / should return 400 when stripe-signature header is missing", async () => {
		const p = await project();
		const { source, invoices } = await ready(p);
		const answer = await p.deliver(source.id, JSON.stringify({ type: "invoice.created" }));
		expect(answer.status).toBe(400);
		expect(answer.body).toBe("Missing signature");
		expect(pending(p, invoices.id)).toEqual([]);
	});

	it("test_invalid_signature_returns_400 / should return 400 for invalid Stripe signature", async () => {
		const p = await project();
		const { source, invoices } = await ready(p);
		const body = event("invoice", "inv_1");
		const answer = await p.deliver(source.id, body, await signed(body, "wrong-secret"));
		expect(answer.status).toBe(400);
		expect(answer.body).toBe("Bad signature");
		expect(pending(p, invoices.id)).toEqual([]);
	});

	describe("test_missing_signing_secret_drops_delivery / should drop the delivery instead of rejecting it", () => {
		it.each([
			["null", null],
			["empty_string", [] as WebhookSecret[]],
		])("%s: 200, dropped and counted", async (_name, secrets) => {
			const p = await project();
			const source = await withWebhook(p, await stripeSource(p), { secrets });
			const charges = schemaRecord(p, source.id, { name: "Charge" });
			const body = event("charge", "ch_1", { type: "charge.succeeded" });
			const answer = await p.deliver(source.id, body);
			// A 4xx here makes the provider retry for hours over a gap only the customer can close.
			expect(answer.status).toBe(200);
			expect(answer.body).toBe("Signing secret not configured, delivery dropped");
			expect(pending(p, charges.id)).toEqual([]);
			const info = await p.call("GET", `/v0/external_data_sources/${source.id}/webhook_info`);
			expect(info.body.deliveries).toMatchObject({ dropped: 1, received: 0 });
			expect(info.body.state).toBe("needs_setup");
		});
	});

	describe("test_unparseable_signature_returns_400", () => {
		it.each([
			["no_parts", "garbage"],
			["missing_v1", "t=12345"],
			["missing_timestamp", "v1=abcdef"],
		])("%s", async (_name, header) => {
			const p = await project();
			const { source } = await ready(p);
			const answer = await p.deliver(source.id, JSON.stringify({ type: "test" }), {
				"stripe-signature": header,
			});
			expect(answer.status).toBe(400);
			expect(answer.body).toBe("Could not parse signature");
		});
	});

	it("test_payment_method_event_fanout unmapped / should return 200 and skip when object type is not in schema_mapping", async () => {
		const p = await project();
		const { source, charges } = await ready(p);
		const body = event("payment_intent", "pi_1", { type: "payment_intent.created" });
		const answer = await p.deliver(source.id, body, await signed(body));
		expect(answer.status).toBe(200);
		expect(answer.body).toBe("No schema mapping for object type: payment_intent, skipping");
		expect(pending(p, charges.id)).toEqual([]);
	});

	it("should return 200 and skip when event has no object type", async () => {
		const p = await project();
		const { source } = await ready(p);
		const body = JSON.stringify({ type: "some.event", data: { object: { id: "obj_1" } } });
		const answer = await p.deliver(source.id, body, await signed(body));
		expect(answer.status).toBe(200);
		expect(answer.body).toBe("No object type found, skipping");
	});

	it("should return 404 for non-existent webhook ID", async () => {
		const p = await project();
		const answer = await p.deliver("non-existent-id", "{}");
		expect(answer.status).toBe(404);
		expect(answer.body).toEqual({ error: "Not found" });
		// And for a source without a webhook.
		const plain = await stripeSource(p);
		expect((await p.deliver(plain.id, "{}")).body).toEqual({ error: "Not found" });
	});

	it("swallows produce errors, inverted: a note the object does not keep answers 503, so Stripe sends it again", async () => {
		const p = await project();
		const { source, invoices } = await ready(p);
		const recordDelivery = p.deps.store.recordDelivery;
		p.deps.store.recordDelivery = async () => {
			throw new Error("the imports object did not answer");
		};
		const body = event("invoice", "inv_1");
		const failed = await p.deliver(source.id, body, await signed(body));
		expect(failed.status).toBe(503);
		p.deps.store.recordDelivery = recordDelivery;
		const again = await p.deliver(source.id, body, await signed(body));
		expect(again.status).toBe(200);
		expect(pending(p, invoices.id)).toEqual(["inv_1"]);
	});

	it("test_raise_on_json_error (stripe-python): a signed body that is no JSON is refused", async () => {
		const p = await project();
		const { source } = await ready(p);
		const body = "this is not valid JSON";
		const answer = await p.deliver(source.id, body, await signed(body));
		expect(answer.status).toBe(400);
		expect(answer.body).toBe("Invalid payload");
	});

	it("refuses a body over 512,000 bytes, and a replay older than five minutes", async () => {
		const p = await project();
		const { source, invoices } = await ready(p);
		const big = event("invoice", "inv_1", { padding: "x".repeat(512_000) });
		expect((await p.deliver(source.id, big, await signed(big))).status).toBe(413);
		// A delivery Stripe signed six minutes ago, sent again as it was.
		const body = event("invoice", "inv_1");
		const old = await signed(body, SECRET, Math.floor(Date.now() / 1000) - 360);
		const replay = await p.deliver(source.id, body, old);
		expect(replay.status).toBe(400);
		expect(replay.body).toBe("Timestamp outside the tolerance zone");
		expect(pending(p, invoices.id)).toEqual([]);
	});

	it("skips another Connect account's events and the other mode's, with 200", async () => {
		const p = await project();
		const connected = await withWebhook(
			p,
			await stripeSource(p, {
				job_inputs: { auth_method: { selection: "api_key" }, stripe_account_id: "acct_1" },
			}),
		);
		const charges = schemaRecord(p, connected.id, { name: "Charge" });
		const other = event("charge", "ch_1", { account: "acct_2" });
		const skipped = await p.deliver(connected.id, other, await signed(other));
		expect(skipped).toMatchObject({
			status: 200,
			body: "Event for another Stripe account, skipping",
		});
		const own = event("charge", "ch_2", { account: "acct_1" });
		expect((await p.deliver(connected.id, own, await signed(own))).body).toEqual({ status: "ok" });
		expect(pending(p, charges.id)).toEqual(["ch_2"]);
		// A live key's source takes no test-mode events.
		const live = await withWebhook(p, await stripeSource(p, {}, "rk_live_123"));
		schemaRecord(p, live.id, { name: "Charge" });
		const test = event("charge", "ch_3", { livemode: false });
		const answer = await p.deliver(live.id, test, await signed(test));
		expect(answer).toMatchObject({
			status: 200,
			body: "Event from the other of Stripe's modes, skipping",
		});
	});

	it("takes a rolled secret's signatures for 24 hours beside the new one's", async () => {
		const p = await project();
		const { source, charges } = await ready(p);
		const rolled = await p.call(
			"POST",
			`/v0/external_data_sources/${source.id}/update_webhook_inputs`,
			{ inputs: { signing_secret: "whsec_new" } },
		);
		expect(rolled.status).toBe(200);
		const body = event("charge", "ch_1");
		expect((await p.deliver(source.id, body, await signed(body, SECRET))).status).toBe(200);
		expect((await p.deliver(source.id, body, await signed(body, "whsec_new"))).status).toBe(200);
		vi.setSystemTime(NOW + DAY + 1000);
		forgetWebhookConfig();
		const late = await p.deliver(source.id, body, await signed(body, SECRET));
		expect(late).toMatchObject({ status: 400, body: "Bad signature" });
		expect((await p.deliver(source.id, body, await signed(body, "whsec_new"))).status).toBe(200);
		expect(pending(p, charges.id)).toEqual(["ch_1"]);
	});

	it("counts what it noted, dropped, skipped and refused", async () => {
		const p = await project();
		const { source } = await ready(p);
		const body = event("charge", "ch_1");
		await p.deliver(source.id, body, await signed(body));
		await p.deliver(source.id, body, await signed(body, "wrong"));
		const other = event("charge", "ch_2", { account: "acct_9" });
		await p.deliver(source.id, other, await signed(other));
		// What the isolate counted without the object is told it with the next note.
		await p.deliver(source.id, body, await signed(body));
		const info = await p.call("GET", `/v0/external_data_sources/${source.id}/webhook_info`);
		expect(info.body.deliveries).toEqual({
			received: 2,
			dropped: 0,
			skipped: 1,
			rejected: 1,
			last_received_at: new Date(NOW).toISOString(),
		});
		expect(info.body.pending).toEqual({ Charge: 1 });
	});
});

describe("a deployment of several sites (API.md §3.2)", () => {
	it("names the source's project in its webhook's URL, and finds no other project's source at it", async () => {
		const p = await project();
		const source = await stripeSource(p);
		const invoices = schemaRecord(p, source.id, { name: "Invoice" });
		const empty = new WarehouseDO(
			{
				storage: { sql: nodeSql(), getAlarm: async () => null, setAlarm: async () => {} },
			} as never,
			{} as never,
		);
		const other: WarehouseDeps = {
			...p.deps,
			store: objectWarehouse({ getByName: () => empty } as never, "other"),
		};
		const sites = [
			{ id: "test", token: "phc_test", name: "Test" },
			{ id: "other", token: "phc_other", name: "Other" },
		];
		const projects: ApiProjects = {
			list: () => sites,
			defaultProject: sites[1] as (typeof sites)[number],
			optionsFor: (site) => ({ warehouse: site.id === "test" ? p.deps : other }),
		};
		const ask = async (path: string, init: RequestInit) => {
			const response = await handleApi(new Request(`${PUBLIC}${path}`, init), p.env, {
				tokens: new MemoryTokenStore(),
				now: () => Date.now(),
				projects,
			});
			return { status: response?.status, text: await response?.text() };
		};
		const made = await ask(`/v0/external_data_sources/${source.id}/create_webhook`, {
			method: "POST",
			headers: { authorization: `Bearer ${ADMIN}`, "x-plovent-project": "test" },
		});
		expect(made.status).toBe(200);
		const url = `${PUBLIC}/v0/webhooks/stripe/${source.id}?project=test`;
		expect(JSON.parse(made.text as string).webhook_url).toBe(url);
		expect(keptSource(p, source.id).webhook?.url).toBe(url);
		await withWebhook(p, keptSource(p, source.id));
		const body = event("invoice", "inv_1");
		const deliver = async (path: string) =>
			ask(path, {
				method: "POST",
				headers: { "content-type": "application/json", ...(await signed(body)) },
				body,
			});
		// Its own URL first, so this isolate keeps its webhook: still no other project's.
		expect((await deliver(`/v0/webhooks/stripe/${source.id}?project=test`)).status).toBe(200);
		expect(pending(p, invoices.id)).toEqual(["inv_1"]);
		expect((await deliver(`/v0/webhooks/stripe/${source.id}?project=other`)).status).toBe(404);
		// Named nowhere: the default's, which has none.
		expect((await deliver(`/v0/webhooks/stripe/${source.id}`)).status).toBe(404);
	});
});

describe("TestCreateWebhook", () => {
	it("test_create_webhook_success: its endpoint made at Stripe, the tables mapped by object type", async () => {
		const p = await project();
		const source = await stripeSource(p);
		const schema = schemaRecord(p, source.id, { name: "Customer" });
		const made = await p.call("POST", `/v0/external_data_sources/${source.id}/create_webhook`);
		expect(made.status).toBe(200);
		expect(made.body).toEqual({
			success: true,
			webhook_url: `${PUBLIC}/v0/webhooks/stripe/${source.id}`,
			error: null,
			pending_inputs: [],
		});
		expect(keptSource(p, source.id).webhook).toMatchObject({ endpoint_id: "we_1", attempts: 1 });
		const info = await p.call("GET", `/v0/external_data_sources/${source.id}/webhook_info`);
		expect(info.body.schema_mapping).toEqual({ customer: schema.id });
	});

	it("test_create_webhook_no_job_inputs", async () => {
		const p = await project();
		const source = await stripeSource(p, { job_inputs: {}, sealed: null });
		const made = await p.call("POST", `/v0/external_data_sources/${source.id}/create_webhook`);
		expect(made.status).toBe(400);
		expect(made.body.detail).toBe("Source has no configuration");
	});

	it("test_create_webhook_external_creation_fails: PostHog's message, the URL kept for setting it up by hand", async () => {
		const p = await project();
		const source = await stripeSource(p);
		schemaRecord(p, source.id, { name: "Customer" });
		p.stripe.refuse("POST", /^\/v1\/webhook_endpoints$/, 403, {
			error: { type: "invalid_request_error", message: "Permission denied" },
		});
		const made = await p.call("POST", `/v0/external_data_sources/${source.id}/create_webhook`);
		expect(made.status).toBe(200);
		expect(made.body).toMatchObject({
			success: false,
			webhook_url: `${PUBLIC}/v0/webhooks/stripe/${source.id}`,
			error:
				"Your Stripe API key can't create webhooks. Give it Write access on Webhook endpoints in Stripe, then select Try again, or set up the webhook manually below.",
		});
		// The webhook stays, as PostHog's function does: its secret can be set by hand.
		expect(keptSource(p, source.id).webhook).toMatchObject({
			endpoint_id: null,
			sealed_secrets: null,
			attempts: 1,
		});
	});

	it("test_create_webhook_url_uses_site_url_for_self_hosted: the deployment's PUBLIC_URL", async () => {
		const p = await project({ publicUrl: "https://my.plovent.instance/" });
		const source = await stripeSource(p);
		const made = await p.call("POST", `/v0/external_data_sources/${source.id}/create_webhook`);
		expect(made.body.webhook_url).toBe(
			`https://my.plovent.instance/v0/webhooks/stripe/${source.id}`,
		);
		const [request] = p.stripe.asked("POST", /^\/v1\/webhook_endpoints$/);
		expect(request?.form.url).toBe(made.body.webhook_url);
	});

	it("needs an HTTPS PUBLIC_URL, which Stripe delivers to", async () => {
		for (const publicUrl of [null, "http://localhost:8787"]) {
			const p = await project({ publicUrl });
			const source = await stripeSource(p);
			const made = await p.call("POST", `/v0/external_data_sources/${source.id}/create_webhook`);
			expect(made.status).toBe(501);
			expect(made.body).toMatchObject({ code: "not_configured" });
			expect(String(made.body.detail)).toContain("PUBLIC_URL");
			expect(p.stripe.requests).toEqual([]);
		}
	});

	it("test_create_webhook_merges_schemas_on_update, and makes one endpoint however often asked", async () => {
		const p = await project();
		const source = await stripeSource(p);
		const charges = schemaRecord(p, source.id, { name: "Charge" });
		await p.call("POST", `/v0/external_data_sources/${source.id}/create_webhook`);
		const customers = schemaRecord(p, source.id, { name: "Customer" });
		const again = await p.call("POST", `/v0/external_data_sources/${source.id}/create_webhook`);
		expect(again.body).toMatchObject({ success: true, pending_inputs: [] });
		expect(p.stripe.asked("POST", /^\/v1\/webhook_endpoints$/)).toHaveLength(1);
		expect(p.stripe.endpoints.size).toBe(1);
		const info = await p.call("GET", `/v0/external_data_sources/${source.id}/webhook_info`);
		expect(info.body.schema_mapping).toEqual({ charge: charges.id, customer: customers.id });
	});

	it("asked again, reconciles the endpoint's events, never dropping one", async () => {
		const p = await project();
		const source = await withWebhook(p, await stripeSource(p));
		p.stripe.endpoints.set("we_1", {
			...(p.stripe.endpoints.get("we_1") as Json),
			enabled_events: ["charge.succeeded", "terminal.reader.action_succeeded"],
		});
		const again = await p.call("POST", `/v0/external_data_sources/${source.id}/create_webhook`);
		expect(again.body.success).toBe(true);
		const [update] = p.stripe.asked("POST", /^\/v1\/webhook_endpoints\/we_1$/);
		expect(update?.form.enabled_events).toContain("terminal.reader.action_succeeded");
		expect(update?.form.enabled_events).toContain("invoice.paid");
		expect(p.stripe.asked("POST", /^\/v1\/webhook_endpoints$/)).toEqual([]);
	});

	it("makes another where the endpoint was deleted at Stripe, under a new idempotency key", async () => {
		const p = await project();
		const source = await withWebhook(p, await stripeSource(p));
		p.stripe.endpoints.delete("we_1");
		const again = await p.call("POST", `/v0/external_data_sources/${source.id}/create_webhook`);
		expect(again.body).toMatchObject({ success: true });
		const [made] = p.stripe.asked("POST", /^\/v1\/webhook_endpoints$/);
		expect(made?.headers.get("idempotency-key")).toBe(`plovent-webhook-${source.id}-2`);
		const webhook = keptSource(p, source.id).webhook;
		expect(webhook).toMatchObject({ endpoint_id: "we_1", attempts: 2 });
		// Its new secret beside the old, which stays 24 hours.
		expect((await openSecrets(p, keptSource(p, source.id))).map((one) => one.secret)).toEqual([
			SECRET,
			"whsec_made_1",
		]);
	});

	it("test_create_webhook_saves_extra_inputs: the secret Stripe returned, sealed on the source", async () => {
		const p = await project();
		const source = await stripeSource(p);
		await p.call("POST", `/v0/external_data_sources/${source.id}/create_webhook`);
		const webhook = keptSource(p, source.id).webhook as SourceWebhook;
		expect(webhook.sealed_secrets).not.toContain("whsec_made_1");
		expect((await openSecrets(p, keptSource(p, source.id))).map((one) => one.secret)).toEqual([
			"whsec_made_1",
		]);
	});

	it("test_create_webhook_maps_all_webhook_schemas", async () => {
		const p = await project();
		const source = await stripeSource(p);
		const customer = schemaRecord(p, source.id, { name: "Customer" });
		const charge = schemaRecord(p, source.id, { name: "Charge" });
		const invoice = schemaRecord(p, source.id, { name: "Invoice" });
		schemaRecord(p, source.id, { name: "Product", sync_type: "full_refresh" });
		const made = await p.call("POST", `/v0/external_data_sources/${source.id}/create_webhook`);
		expect(made.body.success).toBe(true);
		const info = await p.call("GET", `/v0/external_data_sources/${source.id}/webhook_info`);
		expect(info.body.schema_mapping).toEqual({
			customer: customer.id,
			charge: charge.id,
			invoice: invoice.id,
		});
	});

	it("a Connect account's is set up by hand: no endpoint asked for, its URL and why", async () => {
		const p = await project();
		const source = await stripeSource(p, {
			job_inputs: { auth_method: { selection: "api_key" }, stripe_account_id: "acct_1" },
		});
		const made = await p.call("POST", `/v0/external_data_sources/${source.id}/create_webhook`);
		expect(made.body).toEqual({
			success: false,
			webhook_url: `${PUBLIC}/v0/webhooks/stripe/${source.id}`,
			error:
				"Stripe doesn't allow creating a webhook endpoint on a connected account. Set up the webhook manually below, on your platform account in Stripe.",
			pending_inputs: [],
		});
		expect(p.stripe.requests).toEqual([]);
		const info = await p.call("GET", `/v0/external_data_sources/${source.id}/webhook_info`);
		expect(info.body).toMatchObject({
			exists: true,
			auto_creation_blocked_reason: made.body.error,
			state: "needs_setup",
			missing_inputs: ["signing_secret"],
		});
	});
});

describe("test_webhooks.py: TestCreateAndRegisterWebhook, TestReconcileWebhookEvents", () => {
	it("test_failure_does_not_save_extra_inputs", async () => {
		const p = await project();
		const source = await stripeSource(p);
		p.stripe.refuse("POST", /^\/v1\/webhook_endpoints$/, 400, {
			error: { type: "invalid_request_error", message: "API error" },
		});
		const made = await p.call("POST", `/v0/external_data_sources/${source.id}/create_webhook`);
		expect(made.body).toMatchObject({
			success: false,
			error: "Failed to create webhook automatically: Request req_test: API error",
		});
		expect(keptSource(p, source.id).webhook?.sealed_secrets).toBeNull();
	});

	it("test_propagates_pending_inputs_to_setup_result: no secret back, so it is still to give", async () => {
		const stripe = fakeStripe();
		const p = await project({ stripe });
		const source = await stripeSource(p);
		const create = stripe.fetch;
		p.deps.stripeFetch = async (input, init) => {
			const response = await create(input, init);
			if ((init?.method ?? "GET") !== "POST") return response;
			const { secret: _secret, ...rest } = (await response.json()) as Json;
			return new Response(JSON.stringify(rest), { status: 200 });
		};
		const made = await p.call("POST", `/v0/external_data_sources/${source.id}/create_webhook`);
		expect(made.body).toMatchObject({ success: true, pending_inputs: ["signing_secret"] });
	});

	it("test_pending_inputs_default_to_empty_list", async () => {
		const p = await project();
		const source = await stripeSource(p);
		const made = await p.call("POST", `/v0/external_data_sources/${source.id}/create_webhook`);
		expect(made.body.pending_inputs).toEqual([]);
	});

	it("test_propagates_failure_without_raising: a reconcile Stripe refuses does not fail the webhook", async () => {
		const p = await project();
		const source = await withWebhook(p, await stripeSource(p));
		p.stripe.endpoints.set("we_1", {
			...(p.stripe.endpoints.get("we_1") as Json),
			enabled_events: ["charge.succeeded"],
		});
		p.stripe.refuse("POST", /^\/v1\/webhook_endpoints\/we_1$/, 403, {
			error: { type: "invalid_request_error", message: "add Write permission" },
		});
		const again = await p.call("POST", `/v0/external_data_sources/${source.id}/create_webhook`);
		expect(again.body).toMatchObject({ success: true, error: null });
	});
});

describe("update_webhook_inputs", () => {
	it("test_update_webhook_inputs: the secret set, sealed", async () => {
		const p = await project();
		const source = await withWebhook(p, await stripeSource(p), { secrets: null });
		const set = await p.call(
			"POST",
			`/v0/external_data_sources/${source.id}/update_webhook_inputs`,
			{ inputs: { signing_secret: "whsec_manual123" } },
		);
		expect(set.status).toBe(200);
		expect(set.body).toEqual({ success: true });
		expect((await openSecrets(p, keptSource(p, source.id))).map((one) => one.secret)).toEqual([
			"whsec_manual123",
		]);
	});

	it("test_update_webhook_inputs_requires_job_inputs", async () => {
		const p = await project();
		const source = await stripeSource(p, { job_inputs: {}, sealed: null });
		const set = await p.call(
			"POST",
			`/v0/external_data_sources/${source.id}/update_webhook_inputs`,
			{ inputs: { signing_secret: "whsec_test" } },
		);
		expect(set.status).toBe(400);
		expect(set.body.detail).toBe("Source has no configuration");
	});

	it("test_update_webhook_inputs_rejects_invalid_keys", async () => {
		const p = await project();
		const source = await stripeSource(p);
		const set = await p.call(
			"POST",
			`/v0/external_data_sources/${source.id}/update_webhook_inputs`,
			{ inputs: { nonexistent_key: "value" } },
		);
		expect(set.status).toBe(400);
		expect(set.body.detail).toContain("Invalid input keys");
	});

	it("test_update_webhook_inputs_no_hog_function: no webhook yet", async () => {
		const p = await project();
		const source = await stripeSource(p);
		const set = await p.call(
			"POST",
			`/v0/external_data_sources/${source.id}/update_webhook_inputs`,
			{ inputs: { signing_secret: "whsec_test" } },
		);
		expect(set.status).toBe(400);
		expect(set.body.detail).toContain("No webhook function found");
	});

	it("test_update_webhook_inputs_rejects_blanked_required_field", async () => {
		const p = await project();
		const source = await withWebhook(p, await stripeSource(p));
		const set = await p.call(
			"POST",
			`/v0/external_data_sources/${source.id}/update_webhook_inputs`,
			{ inputs: { signing_secret: "" } },
		);
		expect(set.status).toBe(400);
		expect(set.body.detail).toContain("signing_secret");
	});

	it("test_update_webhook_inputs_rejects_empty_payload", async () => {
		const p = await project();
		const source = await stripeSource(p);
		const set = await p.call(
			"POST",
			`/v0/external_data_sources/${source.id}/update_webhook_inputs`,
			{ inputs: {} },
		);
		expect(set.status).toBe(400);
		expect(set.body.detail).toContain("No inputs provided");
	});

	it("test_update_webhook_inputs_rotates_secret_without_webhook_schemas", async () => {
		const p = await project();
		const source = await withWebhook(p, await stripeSource(p));
		schemaRecord(p, source.id, { name: "Customer", sync_type: "incremental" });
		const set = await p.call(
			"POST",
			`/v0/external_data_sources/${source.id}/update_webhook_inputs`,
			{ inputs: { signing_secret: "whsec_rotated" } },
		);
		expect(set.status).toBe(200);
		const secrets = await openSecrets(p, keptSource(p, source.id));
		// The one before stays a day, as Stripe's roll keeps it.
		expect(secrets.map((one) => [one.secret, one.expires_at])).toEqual([
			[SECRET, NOW + DAY],
			["whsec_rotated", null],
		]);
	});

	it("refuses a secret whose source would pass what one row of the object holds, keeping those it had", async () => {
		const p = await project();
		const source = await withWebhook(p, await stripeSource(p), { secrets: null });
		// Each secret set stays taken a day past the next: within a day, each adds to the source.
		const set = (i: number) =>
			p.call("POST", `/v0/external_data_sources/${source.id}/update_webhook_inputs`, {
				inputs: { signing_secret: `whsec_${i}_${"x".repeat(60_000)}` },
			});
		let kept = 0;
		let refused: Awaited<ReturnType<typeof set>> | null = null;
		while (!refused && kept < 40) {
			const answer = await set(kept);
			if (answer.status === 200) kept++;
			else refused = answer;
		}
		expect(kept).toBeGreaterThan(15);
		expect(refused).toMatchObject({
			status: 400,
			body: { type: "validation_error", code: "limit_exceeded", attr: "webhook" },
		});
		const held = Number(/this one would hold (\d+),/.exec(String(refused?.body.detail))?.[1]);
		expect(held).toBeGreaterThan(2_000_000);
		expect(held).toBeLessThan(2_000_000 + 100_000);
		const secrets = await openSecrets(p, keptSource(p, source.id));
		expect(secrets).toHaveLength(kept);
		expect(secrets.at(-1)?.secret.startsWith(`whsec_${kept - 1}_`)).toBe(true);
	});
});

describe("TestWebhookInfo", () => {
	it("test_webhook_info_no_hog_function: none yet", async () => {
		const p = await project();
		const source = await stripeSource(p);
		const info = await p.call("GET", `/v0/external_data_sources/${source.id}/webhook_info`);
		expect(info.status).toBe(200);
		expect(info.body).toMatchObject({ supports_webhooks: true, exists: false, state: null });
	});

	it("test_webhook_info_with_hog_function: the endpoint as Stripe reports it", async () => {
		const p = await project();
		const source = await withWebhook(p, await stripeSource(p));
		const customers = schemaRecord(p, source.id, { name: "Customer" });
		const charges = schemaRecord(p, source.id, { name: "Charge" });
		p.stripe.endpoints.set("we_1", {
			...(p.stripe.endpoints.get("we_1") as Json),
			enabled_events: ["charge.created", "charge.updated"],
		});
		const info = await p.call("GET", `/v0/external_data_sources/${source.id}/webhook_info`);
		expect(info.body).toMatchObject({
			supports_webhooks: true,
			exists: true,
			state: "healthy",
			webhook_url: `${PUBLIC}/v0/webhooks/stripe/${source.id}`,
			schema_mapping: { customer: customers.id, charge: charges.id },
			external_status: {
				exists: true,
				status: "enabled",
				enabled_events: ["charge.created", "charge.updated"],
				description: "plovent data warehouse webhook",
				error: null,
			},
		});
	});

	it("test_webhook_info_surfaces_read_failure, never the key", async () => {
		const p = await project();
		const source = await withWebhook(p, await stripeSource(p, {}, "rk_test_secretkey"));
		p.stripe.refuse("GET", /^\/v1\/webhook_endpoints\//, 400, {
			error: {
				type: "invalid_request_error",
				message: "cannot read webhook endpoint: rk_test_secretkey leaked here",
			},
		});
		const info = await p.call("GET", `/v0/external_data_sources/${source.id}/webhook_info`);
		expect(info.body.exists).toBe(true);
		expect(info.body.external_status).toMatchObject({ exists: false });
		expect((info.body.external_status as Json).error).toEqual(expect.any(String));
		expect(JSON.stringify(info.body)).not.toContain("rk_test_secretkey");
		expect(info.body.state).toBe("unknown");
	});

	it("test_webhook_info_reports_missing_events: its tables' events the endpoint is not sent", async () => {
		const p = await project();
		const source = await withWebhook(p, await stripeSource(p));
		schemaRecord(p, source.id, { name: "Charge" });
		schemaRecord(p, source.id, { name: "Customer" });
		p.stripe.endpoints.set("we_1", {
			...(p.stripe.endpoints.get("we_1") as Json),
			enabled_events: stripeTableEvents("Charge"),
		});
		const info = await p.call("GET", `/v0/external_data_sources/${source.id}/webhook_info`);
		expect(info.body.missing_events).toEqual(stripeTableEvents("Customer").sort());
	});

	it("test_webhook_info_no_missing_events_when_in_sync", async () => {
		const p = await project();
		const source = await withWebhook(p, await stripeSource(p));
		schemaRecord(p, source.id, { name: "Charge" });
		const info = await p.call("GET", `/v0/external_data_sources/${source.id}/webhook_info`);
		expect(info.body.missing_events).toEqual([]);
	});

	it("test_webhook_info_wildcard_endpoint_has_no_missing_events", async () => {
		const p = await project();
		const source = await withWebhook(p, await stripeSource(p));
		schemaRecord(p, source.id, { name: "Charge" });
		p.stripe.endpoints.set("we_1", {
			...(p.stripe.endpoints.get("we_1") as Json),
			enabled_events: ["*"],
		});
		const info = await p.call("GET", `/v0/external_data_sources/${source.id}/webhook_info`);
		expect(info.body.missing_events).toEqual([]);
	});

	it("test_webhook_info_external_not_found: deleted at Stripe", async () => {
		const p = await project();
		const source = await withWebhook(p, await stripeSource(p));
		p.stripe.endpoints.delete("we_1");
		const info = await p.call("GET", `/v0/external_data_sources/${source.id}/webhook_info`);
		expect(info.body).toMatchObject({ exists: true, state: "missing" });
		expect(info.body.external_status).toMatchObject({ exists: false, error: null });
	});

	it("test_webhook_info_external_error: a key that may not read webhooks", async () => {
		const p = await project();
		const source = await withWebhook(p, await stripeSource(p));
		p.stripe.refuse("GET", /^\/v1\/webhook_endpoints\//, 403, {
			error: { type: "invalid_request_error", message: "Forbidden" },
		});
		const info = await p.call("GET", `/v0/external_data_sources/${source.id}/webhook_info`);
		expect(info.body.exists).toBe(true);
		expect((info.body.external_status as Json).error).toBe(
			"Your Stripe API key doesn't have permission to read webhooks. Add the 'Read' permission for 'Webhook endpoints' to your API key.",
		);
	});

	it("test_webhook_info_source_returns_none: one set up by hand is not read", async () => {
		const p = await project();
		const source = await withWebhook(p, await stripeSource(p), { endpointId: null });
		const info = await p.call("GET", `/v0/external_data_sources/${source.id}/webhook_info`);
		expect(info.body).toMatchObject({ exists: true, external_status: null, state: "unknown" });
		expect(p.stripe.requests).toEqual([]);
	});

	it("test_webhook_info_masks_set_secret_input", async () => {
		const p = await project();
		const source = await withWebhook(p, await stripeSource(p));
		const info = await p.call("GET", `/v0/external_data_sources/${source.id}/webhook_info`);
		expect(info.body.inputs).toEqual({ signing_secret: { secret: true } });
		expect(info.body.missing_inputs).toEqual([]);
		expect(JSON.stringify(info.body)).not.toContain(SECRET);
	});

	it("test_webhook_info_omits_unset_inputs", async () => {
		const p = await project();
		const source = await withWebhook(p, await stripeSource(p), { secrets: null });
		const info = await p.call("GET", `/v0/external_data_sources/${source.id}/webhook_info`);
		expect(info.body).toMatchObject({
			inputs: {},
			missing_inputs: ["signing_secret"],
			state: "needs_setup",
		});
	});

	it("is shown in brief on the source", async () => {
		const p = await project();
		const source = await withWebhook(p, await stripeSource(p));
		const charges = schemaRecord(p, source.id, { name: "Charge" });
		const body = event("charge", "ch_1");
		await p.deliver(source.id, body, await signed(body));
		const read = await p.call("GET", `/v0/external_data_sources/${source.id}`);
		expect(read.body.webhook).toEqual({
			webhook_url: `${PUBLIC}/v0/webhooks/stripe/${source.id}`,
			missing_inputs: [],
			last_received_at: new Date(NOW).toISOString(),
			pending: { Charge: 1 },
		});
		expect(pending(p, charges.id)).toEqual(["ch_1"]);
		const listed = await p.call("GET", "/v0/external_data_sources");
		expect((listed.body.external_data_sources as Json[])[0]?.webhook).toEqual(read.body.webhook);
	});
});

describe("TestDeleteWebhook", () => {
	it("test_delete_webhook_success: its endpoint deleted at Stripe, and it", async () => {
		const p = await project();
		const source = await withWebhook(p, await stripeSource(p));
		schemaRecord(p, source.id, { name: "Customers", sync_type: "full_refresh" });
		const deleted = await p.call("POST", `/v0/external_data_sources/${source.id}/delete_webhook`);
		expect(deleted.status).toBe(200);
		expect(deleted.body).toEqual({ success: true, external_deleted: true, error: null });
		expect(p.stripe.endpoints.size).toBe(0);
		expect(keptSource(p, source.id).webhook).toBeNull();
	});

	it("test_delete_webhook_blocked_by_webhook_schemas", async () => {
		const p = await project();
		const source = await withWebhook(p, await stripeSource(p));
		schemaRecord(p, source.id, { name: "Customers" });
		const deleted = await p.call("POST", `/v0/external_data_sources/${source.id}/delete_webhook`);
		expect(deleted.status).toBe(400);
		expect(deleted.body.detail).toBe(
			"Cannot delete webhook while tables are using webhook sync: Customers. Switch them to full refresh, incremental, or disable syncing first.",
		);
		expect(keptSource(p, source.id).webhook).not.toBeNull();
	});

	it("test_delete_webhook_external_fails_still_deletes_hog_function", async () => {
		const p = await project();
		const source = await withWebhook(p, await stripeSource(p));
		p.stripe.refuse("DELETE", /^\/v1\/webhook_endpoints\//, 403, {
			error: { type: "invalid_request_error", message: "Permission denied" },
		});
		const deleted = await p.call("POST", `/v0/external_data_sources/${source.id}/delete_webhook`);
		expect(deleted.body).toEqual({
			success: true,
			external_deleted: false,
			error:
				"Your Stripe API key doesn't have permission to delete webhooks. Please delete the webhook manually from your Stripe dashboard.",
		});
		expect(keptSource(p, source.id).webhook).toBeNull();
	});

	it("test_delete_webhook_no_hog_function", async () => {
		const p = await project();
		const source = await stripeSource(p);
		const deleted = await p.call("POST", `/v0/external_data_sources/${source.id}/delete_webhook`);
		expect(deleted.body).toEqual({ success: true, external_deleted: false, error: null });
	});

	it("test_delete_webhook_no_job_inputs_still_cleans_up_hog_function", async () => {
		const p = await project();
		const source = await withWebhook(p, await stripeSource(p, { job_inputs: {}, sealed: null }));
		const deleted = await p.call("POST", `/v0/external_data_sources/${source.id}/delete_webhook`);
		expect(deleted.body).toEqual({ success: true, external_deleted: false, error: null });
		expect(keptSource(p, source.id).webhook).toBeNull();
		expect(p.stripe.asked("DELETE", /webhook_endpoints/)).toEqual([]);
	});
});

describe("TestDestroySourceCleansUpWebhook", () => {
	it("test_destroy_source_deletes_webhook_and_hog_function", async () => {
		const p = await project();
		const source = await withWebhook(p, await stripeSource(p));
		const gone = await p.call("DELETE", `/v0/external_data_sources/${source.id}`);
		expect(gone.status).toBe(204);
		expect(keptSource(p, source.id).deleted).toBe(true);
		expect(p.stripe.asked("DELETE", /^\/v1\/webhook_endpoints\/we_1$/)).toHaveLength(1);
		// Nothing more is delivered to it.
		const body = event("charge", "ch_1");
		expect((await p.deliver(source.id, body, await signed(body))).status).toBe(404);
	});

	it("test_destroy_source_continues_if_webhook_cleanup_fails", async () => {
		const p = await project();
		const source = await withWebhook(p, await stripeSource(p));
		p.stripe.refuse("DELETE", /webhook_endpoints/, 403, {
			error: { type: "invalid_request_error", message: "Stripe API error" },
		});
		const gone = await p.call("DELETE", `/v0/external_data_sources/${source.id}`);
		expect(gone.status).toBe(204);
		expect(keptSource(p, source.id).deleted).toBe(true);
	});
});

describe("switching a table to webhook (test_external_data_schema.py)", () => {
	const patch = (p: Project, id: string, body: Json) =>
		p.call("PATCH", `/v0/external_data_schemas/${id}`, body);

	describe("test_update_schema_to_webhook_does_not_reset_pipeline, inverted: the table is read whole again", () => {
		it.each(["append", "incremental"] as const)("from %s", async (from) => {
			const p = await project();
			const source = await stripeSource(p);
			// PostHog's BalanceTransaction no event carries: Charge in its place.
			const schema = schemaRecord(p, source.id, {
				name: "Charge",
				sync_type: from,
				sync_frequency_interval: 6 * 3600,
				sync_type_config: {
					incremental_field: "created",
					incremental_field_type: "integer",
					incremental_field_last_value: 1000,
					incremental_field_earliest_value: 500,
				},
			});
			// The frontend sends null cursor fields with the switch: they do not wipe the cursor's.
			const changed = await patch(p, schema.id, {
				sync_type: "webhook",
				incremental_field: null,
				incremental_field_type: null,
			});
			expect(changed.status, JSON.stringify(changed.body)).toBe(200);
			const after = kept(p, schema.id);
			expect(after.sync_type).toBe("webhook");
			expect(after.sync_type_config).toMatchObject({
				incremental_field: "created",
				incremental_field_type: "integer",
				reset_pipeline: true,
			});
			// Read whole at once, and hourly from then on.
			expect(p.started.map((one) => one.schemaId)).toEqual([schema.id]);
			expect(after.sync_frequency_interval).toBe(3600);
			expect(changed.body.sync_frequency).toBe("1hour");
		});
	});

	it("test_update_schema_to_webhook_triggers_webhook_creation", async () => {
		const p = await project();
		const source = await stripeSource(p);
		const schema = schemaRecord(p, source.id, { name: "Charge", sync_type: "full_refresh" });
		const changed = await patch(p, schema.id, {
			sync_type: "webhook",
			incremental_field: "created",
			incremental_field_type: "integer",
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(p.stripe.asked("POST", /^\/v1\/webhook_endpoints$/)).toHaveLength(1);
		expect(keptSource(p, source.id).webhook).toMatchObject({ endpoint_id: "we_1" });
	});

	it("test_update_schema_to_webhook_existing_function_reconciles_events: never made again", async () => {
		const p = await project();
		const source = await withWebhook(p, await stripeSource(p));
		p.stripe.endpoints.set("we_1", {
			...(p.stripe.endpoints.get("we_1") as Json),
			enabled_events: ["customer.created"],
		});
		const schema = schemaRecord(p, source.id, { name: "Charge", sync_type: "full_refresh" });
		const changed = await patch(p, schema.id, { sync_type: "webhook" });
		expect(changed.status).toBe(200);
		expect(p.stripe.asked("POST", /^\/v1\/webhook_endpoints\/we_1$/)).toHaveLength(1);
		expect(p.stripe.asked("POST", /^\/v1\/webhook_endpoints$/)).toEqual([]);
	});

	it("test_update_schema_to_webhook_existing_function_reconcile_failure_does_not_block", async () => {
		const p = await project();
		const source = await withWebhook(p, await stripeSource(p));
		p.stripe.endpoints.set("we_1", {
			...(p.stripe.endpoints.get("we_1") as Json),
			enabled_events: ["customer.created"],
		});
		p.stripe.refuse("POST", /^\/v1\/webhook_endpoints\/we_1$/, 403, {
			error: { type: "invalid_request_error", message: "add Write permission" },
		});
		const schema = schemaRecord(p, source.id, { name: "Charge", sync_type: "full_refresh" });
		const changed = await patch(p, schema.id, { sync_type: "webhook" });
		expect(changed.status).toBe(200);
		expect(kept(p, schema.id).sync_type).toBe("webhook");
	});

	it("test_update_schema_to_webhook_reconcile_raising_does_not_block", async () => {
		const p = await project();
		const source = await withWebhook(p, await stripeSource(p));
		p.deps.stripeFetch = async () => {
			throw new TypeError("Missing Stripe API key");
		};
		const schema = schemaRecord(p, source.id, { name: "Charge", sync_type: "full_refresh" });
		const changed = await patch(p, schema.id, { sync_type: "webhook" });
		expect(changed.status).toBe(200);
		expect(kept(p, schema.id).sync_type).toBe("webhook");
	});

	it.each([
		[
			"test_update_schema_to_incremental_does_not_trigger_webhook",
			"full_refresh",
			{ sync_type: "incremental", incremental_field: "created", incremental_field_type: "integer" },
		],
		[
			"test_update_schema_to_full_refresh_does_not_trigger_webhook",
			"incremental",
			{ sync_type: "full_refresh" },
		],
	] as const)("%s", async (_name, from, body) => {
		const p = await project();
		const source = await stripeSource(p);
		const schema = schemaRecord(p, source.id, {
			name: "Charge",
			sync_type: from,
			sync_type_config: { incremental_field: "created", incremental_field_type: "integer" },
		});
		const changed = await patch(p, schema.id, { ...body });
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(p.stripe.requests).toEqual([]);
		expect(keptSource(p, source.id).webhook).toBeUndefined();
	});

	it("test_update_schema_to_webhook_non_webhook_schema_no_webhook_result, inverted: refused, saying why", async () => {
		const p = await project();
		const source = await stripeSource(p);
		const schema = schemaRecord(p, source.id, {
			name: "CustomerBalanceTransaction",
			sync_type: "full_refresh",
		});
		const changed = await patch(p, schema.id, {
			sync_type: "webhook",
			incremental_field: "created",
			incremental_field_type: "integer",
		});
		expect(changed.status).toBe(400);
		expect(changed.body.detail).toBe(
			"CustomerBalanceTransaction can't sync by webhook: no Stripe event carries it",
		);
		expect(p.stripe.requests).toEqual([]);
	});

	it("is refused, and nothing kept, where Stripe will not make the webhook", async () => {
		const p = await project();
		const source = await stripeSource(p);
		p.stripe.refuse("POST", /^\/v1\/webhook_endpoints$/, 403, {
			error: { type: "invalid_request_error", message: "Forbidden" },
		});
		const schema = schemaRecord(p, source.id, { name: "Charge", sync_type: "full_refresh" });
		const changed = await patch(p, schema.id, { sync_type: "webhook" });
		expect(changed.status).toBe(400);
		expect(changed.body.detail).toBe(
			"Failed to register webhook on your source: Your Stripe API key can't create webhooks. Give it Write access on Webhook endpoints in Stripe, then select Try again, or set up the webhook manually below.. You can set up the webhook manually from the Webhook tab.",
		);
		expect(kept(p, schema.id).sync_type).toBe("full_refresh");
		expect(keptSource(p, source.id).webhook).toBeUndefined();
		expect(p.started).toEqual([]);
	});

	it("for a Connect account, is refused once, its webhook kept to set up by hand, and then taken", async () => {
		const p = await project();
		const source = await stripeSource(p, {
			job_inputs: { auth_method: { selection: "api_key" }, stripe_account_id: "acct_1" },
		});
		const schema = schemaRecord(p, source.id, { name: "Charge", sync_type: "full_refresh" });
		const first = await patch(p, schema.id, { sync_type: "webhook" });
		expect(first.status).toBe(400);
		expect(first.body.detail).toContain("connected account");
		expect(keptSource(p, source.id).webhook).toMatchObject({ endpoint_id: null });
		await p.call("POST", `/v0/external_data_sources/${source.id}/update_webhook_inputs`, {
			inputs: { signing_secret: "whsec_platform" },
		});
		const second = await patch(p, schema.id, { sync_type: "webhook" });
		expect(second.status).toBe(200);
		expect(p.stripe.requests).toEqual([]);
	});

	it("test_update_webhook_schema_reenable_triggers_reset_pipeline", async () => {
		const p = await project();
		const source = await withWebhook(p, await stripeSource(p));
		const schema = schemaRecord(p, source.id, {
			name: "Charge",
			should_sync: false,
			initial_sync_complete: true,
			sync_type_config: { incremental_field: "created", incremental_field_type: "integer" },
		});
		const changed = await patch(p, schema.id, { should_sync: true });
		expect(changed.status).toBe(200);
		expect(kept(p, schema.id)).toMatchObject({
			should_sync: true,
			sync_type_config: { reset_pipeline: true },
		});
		expect(p.started.map((one) => one.schemaId)).toEqual([schema.id]);
	});

	it("test_update_webhook_schema_reenable_skips_reset_if_never_synced", async () => {
		const p = await project();
		const source = await withWebhook(p, await stripeSource(p));
		const schema = schemaRecord(p, source.id, {
			name: "Charge",
			should_sync: false,
			initial_sync_complete: false,
			sync_type_config: { incremental_field: "created", incremental_field_type: "integer" },
		});
		const changed = await patch(p, schema.id, { should_sync: true });
		expect(changed.status).toBe(200);
		expect(kept(p, schema.id).sync_type_config.reset_pipeline).toBeUndefined();
	});

	it("drops a table's pending objects when it is turned off", async () => {
		const p = await project();
		const source = await withWebhook(p, await stripeSource(p));
		const schema = schemaRecord(p, source.id, { name: "Charge" });
		const body = event("charge", "ch_1");
		await p.deliver(source.id, body, await signed(body));
		expect(pending(p, schema.id)).toEqual(["ch_1"]);
		expect((await patch(p, schema.id, { should_sync: false })).status).toBe(200);
		expect(pending(p, schema.id)).toEqual([]);
	});

	it("in a batch, says a webhook the deployment cannot make, by name", async () => {
		const p = await project({ publicUrl: null });
		const source = await stripeSource(p);
		const schema = schemaRecord(p, source.id, { name: "Charge", sync_type: "full_refresh" });
		const changed = await p.call(
			"PATCH",
			`/v0/external_data_sources/${source.id}/bulk_update_schemas`,
			{ schemas: [{ id: schema.id, sync_type: "webhook" }] },
		);
		expect(changed.status).toBe(503);
		expect(String(changed.body.detail)).toContain("Charge (a source's webhook needs PUBLIC_URL");
		expect(kept(p, schema.id).sync_type).toBe("full_refresh");
	});

	it("test_bulk_update_schemas_webhook_reconcile_raising_does_not_500", async () => {
		const p = await project();
		const source = await withWebhook(p, await stripeSource(p));
		p.deps.stripeFetch = async () => {
			throw new TypeError("Missing Stripe API key");
		};
		const schema = schemaRecord(p, source.id, { name: "Charge", sync_type: "full_refresh" });
		const changed = await p.call(
			"PATCH",
			`/v0/external_data_sources/${source.id}/bulk_update_schemas`,
			{
				schemas: [
					{
						id: schema.id,
						sync_type: "webhook",
						incremental_field: "created",
						incremental_field_type: "integer",
					},
				],
			},
		);
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(kept(p, schema.id).sync_type).toBe("webhook");
	});
});

describe("a source made with its webhook (PostHog's `setup`)", () => {
	const create = (p: Project, extra: Json = {}, schemas?: Json[]) =>
		p.call("POST", "/v0/external_data_sources", {
			source_type: "Stripe",
			prefix: "hooked",
			payload: {
				auth_method: { selection: "api_key", stripe_secret_key: "rk_test_123" },
				...(schemas ? { schemas } : {}),
			},
			...extra,
		});

	it("test_setup_auto_registers_webhook_and_switches_capable_tables", async () => {
		const p = await project();
		const made = await create(p);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const id = made.body.id as string;
		expect(made.body.webhook).toEqual({
			success: true,
			webhook_url: `${PUBLIC}/v0/webhooks/stripe/${id}`,
			error: null,
			pending_inputs: [],
		});
		const schemas = p.state.schemas(id);
		const named = (name: string) => schemas.find((one) => one.name === name) as WarehouseSchema;
		// Every table that syncs and webhooks keep, kept by them, drained hourly…
		expect(named("Customer")).toMatchObject({
			should_sync: true,
			sync_type: "webhook",
			sync_frequency_interval: 3600,
		});
		expect(named("Invoice").sync_type).toBe("webhook");
		// …those no event carries polling as before…
		expect(named("BalanceTransaction").sync_type).not.toBe("webhook");
		expect(named("SubscriptionItem").sync_type).not.toBe("webhook");
		// …and Discount, which only an event's copy fills, left off, where PostHog turns it on.
		expect(named("Discount").should_sync).toBe(false);
		expect(keptSource(p, id).webhook).toMatchObject({ endpoint_id: "we_1", attempts: 1 });
		// The webhook was made before the first reads began.
		const order = p.stripe.requests.map((one) => one.path);
		expect(order[0]).toBe("/v1/webhook_endpoints");
		expect(p.started.length).toBeGreaterThan(0);
	});

	it("test_setup_falls_back_to_polling_when_webhook_registration_fails", async () => {
		const p = await project();
		p.stripe.refuse("POST", /^\/v1\/webhook_endpoints$/, 403, {
			error: { type: "invalid_request_error", message: "This API key lacks webhook permissions" },
		});
		const made = await create(p);
		expect(made.status).toBe(201);
		expect(made.body.webhook).toMatchObject({ success: false, webhook_url: null });
		expect(String((made.body.webhook as Json).error)).toContain("can't create webhooks");
		const schemas = p.state.schemas(made.body.id as string);
		expect(schemas.find((one) => one.name === "Discount")?.should_sync).toBe(false);
		expect(schemas.find((one) => one.name === "Customer")?.sync_type).toMatch(
			/^(incremental|append|full_refresh)$/,
		);
		expect(keptSource(p, made.body.id as string).webhook).toBeUndefined();
	});

	it("keeps polling defaults without an HTTPS PUBLIC_URL, or asked not to", async () => {
		for (const [publicUrl, extra] of [
			[null, {}],
			[PUBLIC, { webhook: false }],
		] as const) {
			const p = await project({ publicUrl });
			const made = await create(p, extra);
			expect(made.status).toBe(201);
			expect(made.body.webhook).toBeUndefined();
			expect(p.stripe.requests).toEqual([]);
			const customer = p.state
				.schemas(made.body.id as string)
				.find((one) => one.name === "Customer");
			expect(customer?.sync_type).not.toBe("webhook");
		}
	});

	it("a Connect account's says why, and its tables poll", async () => {
		const p = await project();
		const made = await p.call("POST", "/v0/external_data_sources", {
			source_type: "Stripe",
			payload: {
				auth_method: { selection: "api_key", stripe_secret_key: "rk_test_123" },
				stripe_account_id: "acct_1",
			},
		});
		expect(made.status).toBe(201);
		expect(made.body.webhook).toMatchObject({
			success: false,
			error:
				"Stripe doesn't allow creating a webhook endpoint on a connected account. Set up the webhook manually below, on your platform account in Stripe.",
		});
		expect(p.stripe.requests).toEqual([]);
	});

	it("takes a table asked for as webhook, and refuses one no event carries", async () => {
		const p = await project();
		const made = await create(p, { webhook: false }, [
			{ name: "Invoice", should_sync: true, sync_type: "webhook" },
		]);
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const invoice = p.state.schemas(made.body.id as string)[0];
		expect(invoice).toMatchObject({ sync_type: "webhook", sync_frequency_interval: 3600 });
		const refused = await create(p, { prefix: "other" }, [
			{ name: "Event", should_sync: true, sync_type: "webhook" },
		]);
		expect(refused.status).toBe(400);
		expect(refused.body.detail).toBe("Event can't sync by webhook: no Stripe event carries it");
	});
});
