/**
 * Views' cadences and tiers through the API (API.md §5.37), held to
 * PostHog's tests at `938cae8f0d` (MIT): `products/data_warehouse/backend/
 * tests/api/test_saved_query.py`'s cadence bounds, and its refusals of a
 * cadence on a write and on `materialize`; and the two of `products/
 * data_modeling/backend/test/test_node.py`'s names `views.node.test.ts`
 * leaves. Then Plovent's own: what the graph's nodes say of their cadence,
 * the object's alarm firing a tier in the project's zone and pinning one to
 * its anchor, a source's change moving its readers' tier, and what a
 * revenue view reads (§5.35). Over the project's real imports object, as
 * `views.node.test.ts`.
 *
 * Where Plovent differs by design: a cadence a view's lineage withholds is
 * refused by the object, which keeps the lineage, before anything is
 * written, where PostHog validates inside its transaction and rolls back.
 */

import { nextTierFireTime, tier, tierKey } from "@plovent/modeling";
import { RATES_CTE, revenueViewName, type SqlView, stripeRevenueViews } from "@plovent/query";
import type { WarehouseSchema, WarehouseTable } from "@plovent/warehouse";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { schema, source } from "../../warehouse/src/records.fixture.ts";
import { hasDuckDbIceberg, type Project, viewsProject } from "./fixtures/views.ts";
import { revenueLineage } from "./view-tiers.ts";

const NOW = Date.parse("2026-10-01T00:00:00Z");
const HOUR = 3_600_000;
const WINDOW = { from: "2026-09-01", to: "2026-10-01" };
const Q100 = { kind: "sql", query: "select event as event from events LIMIT 100", window: WINDOW };
const VIEWS = "/v0/warehouse_saved_queries";
const NODES = "/v0/data_modeling_nodes";

type Json = Record<string, unknown>;

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

let p: Project;
beforeEach(async () => {
	p = await viewsProject({ events: [{ person: "a", event: "login", at: "2026-09-10" }] });
});
afterEach(() => p.done());

/** A view made through the API, 201. */
async function made(name: string, query: unknown = Q100, extra: Json = {}) {
	const response = await p.call("POST", VIEWS, { name, query, ...extra });
	expect(response.status, JSON.stringify(response.body)).toBe(201);
	return response.body as Json & { id: string };
}

/** An upstream view whose only downstream consumer declares `target` (`_create_view_with_a_consumer`). */
async function viewWithAConsumer(target: string) {
	const upstream = await made("upstream_view");
	await made(
		"consumer_view",
		{ kind: "sql", query: "select event from upstream_view" },
		{
			sync_frequency: target,
		},
	);
	return upstream;
}

/** A synced table its schema syncs every `seconds`, as a source leaves one. */
async function syncedEvery(name: string, seconds: number, given: Partial<WarehouseSchema> = {}) {
	const table: WarehouseTable = await p.synced(name, [{ id: 1, amount: 5 }]);
	const sourceId = `src-${name}`;
	p.state.putSource(source({ id: sourceId }));
	const kept = { ...table, external_data_source_id: sourceId };
	p.state.putTable(kept);
	const synced = schema({
		id: `sch-${name}`,
		source_id: sourceId,
		table_id: table.id,
		sync_frequency_interval: seconds,
		...given,
	});
	p.state.putSchema(synced);
	return synced;
}

const boundsOf = async (id: string) =>
	(await p.call("GET", `${VIEWS}/${id}`)).body.sync_frequency_bounds as Json & {
		options: Array<Json & { cadence: string; allowed: boolean }>;
	};

describe.skipIf(!hasDuckDbIceberg())("test_saved_query.py: TestSavedQuery", () => {
	it("test_bounds_offer_the_per_view_cadence_options", async () => {
		// The picker renders from this payload. Serving no options hides a control that works.
		const view = await made("event_view");
		const bounds = await boundsOf(view.id);
		expect(bounds.frequency_mode).toBe("tiered");
		expect(bounds.options.length).toBeGreaterThan(0);
	});

	it("test_every_offered_cadence_is_accepted_and_every_withheld_one_is_refused", async () => {
		// The whole point of serving bounds is that the picker and the write path cannot
		// disagree. Walk every option the API offered and hold the PATCH to that promise.
		const upstream = await viewWithAConsumer("6hour");
		const { options } = await boundsOf(upstream.id);
		expect(options.some((option) => option.allowed)).toBe(true);
		expect(options.some((option) => !option.allowed)).toBe(true);
		for (const option of options) {
			const response = await p.call("PATCH", `${VIEWS}/${upstream.id}`, {
				sync_frequency: option.cadence,
			});
			expect(response.status, JSON.stringify([option, response.body])).toBe(
				option.allowed ? 200 : 400,
			);
		}
	});

	it("test_a_withheld_cadence_names_the_view_that_withholds_it", async () => {
		// A disabled option with no reason reads as a broken control. Every block carries the
		// node someone would have to change, by name, not just an id.
		const upstream = await viewWithAConsumer("6hour");
		const bounds = await boundsOf(upstream.id);
		const blocked = new Map(
			bounds.options.filter((option) => !option.allowed).map((option) => [option.cadence, option]),
		);
		expect([...blocked.keys()].sort()).toEqual(["12hour", "24hour", "30day", "7day"]);
		expect(blocked.get("24hour")?.blocked_by).toBe("consumer");
		expect(blocked.get("24hour")?.blocker).toMatchObject({ name: "consumer_view" });
		expect(bounds.ceiling).toEqual({ label: "6 hours", blocker: blocked.get("24hour")?.blocker });
		expect(bounds.floor).toBeNull();
	});

	it("test_the_refusal_names_the_same_view_the_bounds_blamed", async () => {
		// Bounds and refusals are two views of one rule, so a caller that ignores the bounds and
		// writes anyway must be told the same thing the picker would have shown.
		const upstream = await viewWithAConsumer("6hour");
		const response = await p.call("PATCH", `${VIEWS}/${upstream.id}`, { sync_frequency: "24hour" });
		expect(response.status).toBe(400);
		expect(JSON.stringify(response.body)).toContain("consumer_view");
		expect(response.body).toMatchObject({
			code: "invalid",
			detail:
				"Can't refresh every 1 day: consumer_view refreshes every 6 hours. Pick 6 hours instead.",
		});
	});

	it("test_bounds_stay_off_the_list_page", async () => {
		// Bounds cost a graph walk per view, so serving them on a page of views is an N+1. The
		// picker only ever renders on one view's panel, so retrieve is the only place they belong.
		await made("event_view");
		const rows = (await p.call("GET", VIEWS)).body.views as Json[];
		expect(rows).toHaveLength(1);
		expect(rows[0]).not.toHaveProperty("sync_frequency_bounds");
	});

	it("test_materialize_leaves_nothing_persisted_when_the_frequency_is_rejected", async () => {
		const upstream = await viewWithAConsumer("6hour");
		// `24hour` unless sent: staler than the consumer needs
		const response = await p.call("POST", `${VIEWS}/${upstream.id}/materialize`);
		expect(response.status).toBe(400);
		expect(p.views.view(upstream.id)).toMatchObject({
			is_materialized: false,
			sync_frequency: null,
		});
		expect(p.started).toEqual([]);
	});

	it("test_update_sync_frequency_rolls_back_invalid_target", async () => {
		await syncedEvery("stripe_charges", 6 * 3600);
		const view = await made("charges_view", {
			kind: "sql",
			query: "SELECT id FROM stripe_charges",
		});
		const response = await p.call("PATCH", `${VIEWS}/${view.id}`, { sync_frequency: "15min" });
		expect(response.status).toBe(400);
		expect(response.body.detail).toBe(
			"Can't refresh every 15 minutes: stripe_charges only syncs every 6 hours. Pick 6 hours instead.",
		);
		expect(p.views.view(view.id)?.sync_frequency).toBeNull();
	});
});

describe.skipIf(!hasDuckDbIceberg())("test_node.py: TestNodeNameSync", () => {
	const nodeOf = async (id: string) => (await p.call("GET", `${NODES}/${id}`)).body;

	it("test_node_name_cannot_be_overridden_when_saved_query_exists", async () => {
		// a view's node is the view: there is no name of its own to write
		const view = await made("saved_query_name");
		const response = await p.call("PATCH", `${NODES}/${view.id}`, { name: "attempted_override" });
		expect(response.status).toBe(405);
		expect((await nodeOf(view.id)).name).toBe("saved_query_name");
	});

	it("test_table_node_name_is_not_affected_by_sync", async () => {
		// renaming a view that reads a table leaves the table's node its own name
		const view = await made("original_name");
		expect((await p.call("PATCH", `${VIEWS}/${view.id}`, { name: "renamed_view" })).status).toBe(
			200,
		);
		expect(await nodeOf("posthog:events")).toMatchObject({ name: "events", type: "table" });
	});
});

describe.skipIf(!hasDuckDbIceberg())("Plovent: a node's cadence", () => {
	const nodeOf = async (id: string) => (await p.call("GET", `${NODES}/${id}`)).body;

	it("answers its tier's cadence and next fire, null for a table and a view no tier holds", async () => {
		const base = await made("base_view");
		const reader = await made(
			"reader_view",
			{ kind: "sql", query: "select event from base_view" },
			{
				sync_frequency: "6hour",
			},
		);
		const fire = new Date(
			nextTierFireTime("test", tier(6 * 3600), "UTC", NOW) as number,
		).toISOString();
		for (const id of [base.id, reader.id]) {
			expect(await nodeOf(id)).toMatchObject({ cadence: "6hour", next_run_at: fire });
		}
		// and the object's alarm is set for it
		expect(new Date(p.alarm() as number).toISOString()).toBe(fire);
		expect(await nodeOf("posthog:events")).toMatchObject({ cadence: null, next_run_at: null });
		const loose = await made("loose_view");
		expect(await nodeOf(loose.id)).toMatchObject({ cadence: null, next_run_at: null });
		const listed = (await p.call("GET", NODES)).body.nodes as Json[];
		expect(listed.find((node) => node.id === reader.id)).toMatchObject({ cadence: "6hour" });
	});

	it("is behind schedule once its stored rows are older than twice the cadence it declares", async () => {
		const view = await made("hourly_view");
		expect(
			(await p.call("POST", `${VIEWS}/${view.id}/materialize`, { sync_frequency: "1hour" })).status,
		).toBe(200);
		p.job(view.id, { status: "Completed", last_run_at: NOW - 90 * 60_000 });
		expect(await nodeOf(view.id)).toMatchObject({ type: "matview", behind_schedule: false });
		p.job(view.id, { status: "Completed", last_run_at: NOW - 3 * HOUR });
		vi.setSystemTime(NOW + HOUR);
		// its newest success is now 2.5 hours old: a run went missing
		p.job(view.id, { status: "Failed", last_run_at: NOW + HOUR });
		expect(await nodeOf(view.id)).toMatchObject({
			behind_schedule: true,
			last_run_status: "Failed",
		});
		expect(await nodeOf("posthog:events")).toMatchObject({ behind_schedule: false });
	});

	it("is never behind while paused, or while a plain view", async () => {
		const plain = await made("plain_view", Q100, { sync_frequency: "1hour" });
		vi.setSystemTime(NOW + 10 * HOUR);
		expect(await nodeOf(plain.id)).toMatchObject({ type: "view", behind_schedule: false });
	});
});

describe.skipIf(!hasDuckDbIceberg())("Plovent: the object's alarm fires the tiers", () => {
	it("starts a tier's run at its fire time, in the project's zone", async () => {
		(p.bindings as Record<string, unknown>).PROJECT_TIMEZONE = "America/New_York";
		const view = await made("daily_view");
		expect((await p.call("POST", `${VIEWS}/${view.id}/materialize`)).status).toBe(200);
		expect(p.started.map((run) => run.trigger)).toEqual(["manual"]);
		const fire = nextTierFireTime("test", tier(24 * 3600), "America/New_York", NOW) as number;
		expect(p.alarm()).toBe(fire);
		vi.setSystemTime(fire);
		await p.object.alarm();
		expect(p.started.map((run) => [run.trigger, run.nodes])).toEqual([
			["manual", [view.id]],
			["schedule", [view.id]],
		]);
		// the alarm is set for the tier's next fire, a day on
		expect(p.alarm()).toBe(fire + 24 * HOUR);
	});

	it("pins a view's tier to its anchor, in UTC whatever the project's zone", async () => {
		(p.bindings as Record<string, unknown>).PROJECT_TIMEZONE = "Asia/Tokyo";
		const view = await made("daily_view");
		expect((await p.call("POST", `${VIEWS}/${view.id}/materialize`)).status).toBe(200);
		// Tuesday 02:00, of which a daily tier keeps the time of day
		expect(await p.store.setViewAnchor(view.id, 1560)).toMatchObject({ anchor_minutes: 1560 });
		const tiers = await p.store.modelTiers();
		expect(tiers.map((one) => [one.key, one.next_fire])).toEqual([
			[tierKey(24 * 3600, 120), Date.parse("2026-10-01T02:00:00Z")],
		]);
		expect(p.alarm()).toBe(Date.parse("2026-10-01T02:00:00Z"));
		expect(await p.store.setViewAnchor(view.id, 10080)).toMatchObject({
			refused: { status: 400, attr: "anchor_minutes" },
		});
	});

	it("moves a view's tier when a table it reads syncs less often", async () => {
		const synced = await syncedEvery("stripe_charges", 3600);
		const view = await made(
			"charges_view",
			{ kind: "sql", query: "SELECT id FROM stripe_charges" },
			{
				sync_frequency: "1hour",
			},
		);
		const tiers = async () => (await p.store.modelTiers()).map((one) => [one.key, one.node_ids]);
		const hourly = [[tierKey(3600), [view.id]]];
		const sixHourly = [[tierKey(6 * 3600), [view.id]]];
		expect(await tiers()).toEqual(hourly);
		const slowed = { ...synced, sync_frequency_interval: 6 * 3600 };
		await p.store.putSchema(slowed);
		// clamped to what its table now delivers
		expect(await tiers()).toEqual(sixHourly);
		// a table turned off floors nothing: the target is honored again
		await p.store.putSchema({ ...slowed, should_sync: false });
		expect(await tiers()).toEqual(hourly);
		await p.store.putSchema(slowed);
		expect(await tiers()).toEqual(sixHourly);
		// as it is when a sync fails past mending, which turns the table off
		p.state.createJob({
			id: "job-1",
			source_id: synced.source_id,
			schema_id: synced.id,
			status: "Running",
			rows_synced: 0,
			latest_error: null,
			workflow_id: null,
			billable: true,
			created_by: null,
			created_at: NOW,
			finished_at: null,
		});
		await p.store.finishJob("job-1", {
			status: "Failed",
			error: "401 Unauthorized",
			nonRetryable: true,
		});
		expect(await tiers()).toEqual(hourly);
		await p.store.putSchema(slowed);
		expect(await tiers()).toEqual(sixHourly);
		// and when the table, or its source, is gone
		const table = (await p.store.tables()).find(
			(one) => one.name === "stripe_charges",
		) as WarehouseTable;
		await p.store.putTable({ ...table, deleted: true, deleted_at: NOW });
		expect(await tiers()).toEqual(hourly);
		await p.store.putTable(table);
		expect(await tiers()).toEqual(sixHourly);
		await p.store.putSource({
			...source({ id: synced.source_id }),
			deleted: true,
			deleted_at: NOW,
		});
		expect(await tiers()).toEqual(hourly);
	});

	it("gives a view reading a revenue view the cadence of the tables that view reads", async () => {
		// The fixture's source is a Stripe one, and its Charge schema fills `stripe_charge`: its
		// revenue views exist. Saved without describing its columns, which needs the data.
		await syncedEvery("stripe_charge", 6 * 3600);
		const view = await made(
			"charge_view",
			{ kind: "sql", query: "SELECT id FROM stripe.charge_revenue_view" },
			{ soft_update: true },
		);
		const response = await p.call("PATCH", `${VIEWS}/${view.id}`, { sync_frequency: "1hour" });
		expect(response.status).toBe(400);
		expect(response.body.detail).toBe(
			"Can't refresh every 1 hour: stripe_charge only syncs every 6 hours. Pick 6 hours instead.",
		);
		expect((await boundsOf(view.id)).floor).toMatchObject({
			label: "6 hours",
			blocker: { id: "table:stripe_charge", name: "stripe_charge" },
		});
	});

	it("learns what a revenue view reads when a view's query comes to read it", async () => {
		await syncedEvery("stripe_charge", 6 * 3600);
		const view = await made("charge_view");
		const response = await p.call("PATCH", `${VIEWS}/${view.id}`, {
			query: { kind: "sql", query: "SELECT id FROM stripe.charge_revenue_view" },
			soft_update: true,
			sync_frequency: "1hour",
		});
		expect(response.status).toBe(400);
		expect(response.body.detail).toBe(
			"Can't refresh every 1 hour: stripe_charge only syncs every 6 hours. Pick 6 hours instead.",
		);
	});
});

describe("Plovent: what a revenue view reads (§5.35)", () => {
	const table = (name: string, extra: Partial<WarehouseTable> = {}): WarehouseTable => ({
		id: `id-${name}`,
		name,
		namespace: "warehouse",
		table: name,
		external_data_source_id: "src",
		columns: {},
		column_order: [],
		row_count: 0,
		created_via: "source",
		created_by: null,
		created_at: 0,
		updated_at: 0,
		deleted: false,
		deleted_at: null,
		...extra,
	});
	const tables = [
		table("stripe_charge"),
		table("stripe_customer"),
		table("stripe_invoice", { revenue_lines: "stripe_invoice_lines" }),
		table("stripe_product"),
		table("stripe_subscription"),
	];
	const views: SqlView[] = stripeRevenueViews(
		{
			label: "stripe",
			include_invoiceless_charges: true,
			tables: {
				charge: { location: "warehouse.stripe_charge", columns: [] },
				customer: { location: "warehouse.stripe_customer", columns: [] },
				invoice: { location: "warehouse.stripe_invoice", columns: [] },
				lines: { location: "warehouse.stripe_invoice_lines", columns: [] },
				product: { location: "warehouse.stripe_product", columns: [] },
				subscription: { location: "warehouse.stripe_subscription", columns: [] },
			},
		},
		{
			base: "USD",
			zone: "UTC",
			now: new Date(NOW),
			rates: { cte: RATES_CTE, through: "2026-09-30" },
			anchor: null,
		},
	);
	const node = (kind: Parameters<typeof revenueViewName>[1]) =>
		`posthog:${revenueViewName("stripe", kind)}`;

	it("is the tables its scans name, an Invoice table's lines its own, and the rates it converts with", () => {
		const lineage = revenueLineage([node("charge"), node("revenue_item")], views, tables);
		expect(lineage[node("charge")]).toContain("table:stripe_charge");
		expect(lineage[node("charge")]).toContain("posthog:exchange_rate");
		expect(lineage[node("revenue_item")]).toContain("table:stripe_invoice");
		expect(Object.keys(lineage).sort()).toEqual([node("charge"), node("revenue_item")].sort());
		for (const reads of Object.values(lineage)) {
			expect(
				reads.every((one) => one.startsWith("table:stripe_") || one === "posthog:exchange_rate"),
			).toBe(true);
		}
	});

	it("follows the revenue views it reads to their tables", () => {
		const lineage = revenueLineage([node("mrr")], views, tables);
		const direct = revenueLineage([node("revenue_item"), node("subscription")], views, tables);
		const through = new Set([
			...(direct[node("revenue_item")] ?? []),
			...(direct[node("subscription")] ?? []),
		]);
		for (const one of through) expect(lineage[node("mrr")]).toContain(one);
	});

	it("reads a view over the events as the events, and leaves the built-in tables alone", () => {
		const events: SqlView = {
			name: "revenue_analytics.events.purchase.revenue_item_events_revenue_view",
			cte: "__events_view",
			make: () => ({ sql: "", scans: [] }),
			window: true,
			uses: [],
			scans: [],
			columns: [],
			description: "",
		};
		expect(
			revenueLineage(
				[
					`posthog:${events.name}`,
					"posthog:events",
					"posthog:exchange_rate",
					"table:stripe_charge",
				],
				[events],
				tables,
			),
		).toEqual({ [`posthog:${events.name}`]: ["posthog:events"] });
	});
});
