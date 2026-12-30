/**
 * Revenue analytics through the API (API.md §5.35), held to PostHog's own
 * tests at `938cae8f0d`, with its test data
 * (`products/revenue_analytics/backend/views/test/data/*.csv`) synced as a
 * Stripe source's tables are synced here: each table through the real sync
 * into Iceberg tables of an in-memory catalog, invoices' lines beside them,
 * PostHog's `historical.csv` rates seeded beside those, and every question
 * read by DuckDB's `iceberg_scan`, deletes applied.
 *
 * - `views/test/test_mrr_views.py`: MRR at 2025-05-31 in pounds, a Stripe
 *   source's and an event's, and none without tables or events.
 * - `schema/test/test_persons_revenue_analytics.py` and
 *   `test_groups_revenue_analytics.py`: each customer's revenue in pounds,
 *   invoices and customers alone, as `revenue_item` sums; and a person's and
 *   a group's `$virt_revenue` and `$virt_mrr`, from events and Stripe alike,
 *   in SQL and in questions. Their id, email and metadata-key joins are
 *   user-defined joins, which are not built.
 * - `sources/test/stripe/test_stripe_customer.py` and
 *   `test_stripe_customer_metadata_resolution.py`: whose person a customer
 *   is, and from where; one row a customer; views over nullable columns.
 * - `views/test/test_orchestrator.py`: which views a source has, and their
 *   names, as `GET /v0/schema` lists them; the `revenue_analytics.all`
 *   unions beside them; and each revenue event's views, over the window.
 * - PostHog's revenue settings and a source's revenue config, and trends'
 *   `math_property_revenue_currency`, on the events of PostHog's
 *   `test_get_revenue_for_events` (350.42).
 */

import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { MemoryFlagStore } from "@plovent/flags";
import { LibraryDO, objectLibrary, savepoints } from "@plovent/library";
import {
	LOCAL_CATALOG,
	type QueryEngine,
	type QueryPlan,
	type RevenueEvent,
	type RevenueReads,
} from "@plovent/query";
import {
	type Made,
	type MadeGroup,
	type MadePerson,
	madeFixture,
	madeFusionTables,
} from "@plovent/query/made";
import { type FixtureDistinctId, writeFixture } from "@plovent/query/fixture";
import { compileSql, useParser } from "@plovent/sql";
import {
	objectWarehouse,
	RatesState,
	runSync,
	seedRates,
	type SyncDeps,
	type SyncParams,
	WarehouseDO,
	type WarehouseSchema,
	type WarehouseSource,
	WarehouseState,
} from "@plovent/warehouse";
import { createRequire } from "node:module";
import { afterAll, describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { RestCatalog } from "../../iceberg/src/catalog.ts";
import { MemoryCatalog, MemoryStore } from "../../iceberg/src/testing.ts";
import { datafusionWith, type FusionTable, hasUv } from "../../query/src/engines.fixture.ts";
import {
	duckRows,
	hasIceberg,
	scanSql,
	tablesOnDisk,
} from "../../warehouse/src/iceberg.fixture.ts";
import { HISTORICAL_CSV } from "../../warehouse/src/rates.fixture.ts";
import {
	STRIPE_CHARGES,
	STRIPE_CUSTOMERS,
	STRIPE_INVOICES,
	STRIPE_PRODUCTS,
	STRIPE_SUBSCRIPTIONS,
	type StripeRow,
} from "../../warehouse/src/revenue.fixture.ts";
import { type ApiEnv, type ApiOptions, handleApi } from "./api.ts";
import { sqlViews } from "./revenue.ts";
import { MemoryTokenStore } from "./tokens.ts";
import type { WarehouseDeps } from "./warehouse.ts";

useParser(
	readFileSync(
		createRequire(import.meta.url).resolve(
			"@guanmingchiu/sqlparser-ts/wasm/sqlparser_rs_wasm_bg.wasm",
		),
	),
);

const run = promisify(execFile);
const ADMIN = "admin-secret-for-tests";
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" };
const work = mkdtempSync(join(tmpdir(), "revenue-api-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

type Json = Record<string, unknown>;
type Table = "Charge" | "Customer" | "Invoice" | "Product" | "Subscription";

const ROWS: Record<Table, readonly StripeRow[]> = {
	Charge: STRIPE_CHARGES,
	Customer: STRIPE_CUSTOMERS,
	Invoice: STRIPE_INVOICES,
	Product: STRIPE_PRODUCTS,
	Subscription: STRIPE_SUBSCRIPTIONS,
};

interface Options {
	/** The source's tables, synced; each from PostHog's CSV unless given rows. */
	tables?: Partial<Record<Table, readonly StripeRow[] | true>>;
	/** The source's prefix: PostHog's tests' is `posthog_test`. */
	prefix?: string | null;
	/** The project's base currency. */
	base?: string;
	/** When the questions are asked. */
	now?: string;
	/** Events, for trends. */
	events?: Made[];
	/** Whether the rates are seeded: PostHog's `historical.csv`'s rows the cases read. */
	rates?: boolean;
	/** More sources, written as they are kept. */
	sources?: Array<Partial<WarehouseSource>>;
	/** The persons table's people: an event's person `p1` is the person `p-p1`. */
	persons?: MadePerson[];
	/** The groups table's groups. */
	groups?: MadeGroup[];
	/** The project's group types, by index. */
	groupTypes?: string[];
	/** The `person_distinct_ids` table's rows: whose each distinct id is. */
	distinctIds?: FixtureDistinctId[];
	/** The project's revenue analytics settings (§5.16), as `PATCH /v0/project/settings` takes them. */
	revenue?: Json;
	/** The project's other settings, as `PATCH /v0/project/settings` takes them. */
	settings?: Json;
}

/**
 * DuckDB over the deployment's tables: the catalog's, as `warehouse.<table>`
 * read by `iceberg_scan`, and the events', as the made fixture writes them.
 */
function engineOver(roots: Map<string, string>, events: Record<string, string>): QueryEngine {
	return {
		async run(plan: QueryPlan) {
			const views = [
				"LOAD iceberg;",
				"SET TimeZone = 'UTC';",
				"CREATE SCHEMA warehouse;",
				...[...roots].map(
					// A table, not a view: DuckDB cannot keep an `iceberg_scan` in a view.
					([name, root]) => `CREATE TABLE warehouse."${name}" AS SELECT * FROM ${scanSql(root)};`,
				),
				...Object.entries(events).map(
					([name, path]) =>
						`CREATE VIEW ${name} AS SELECT * FROM read_parquet('${path}', hive_partitioning=true);`,
				),
			];
			const { stdout } = await run("duckdb", ["-json", "-c", `${views.join("\n")}\n${plan.sql};`], {
				maxBuffer: 64 * 1024 * 1024,
			});
			const rows = stdout.trim() === "" ? [] : (JSON.parse(stdout) as unknown);
			return { rows: Array.isArray(rows) ? rows : [] };
		},
	};
}

/** A Stripe source's tables synced, the rates seeded, and the API over them. */
async function deployment(options: Options = {}) {
	const sql = nodeSql();
	const started: SyncParams[] = [];
	const object = new WarehouseDO(
		{ storage: { sql, getAlarm: async () => null, setAlarm: async () => {} } } as never,
		{
			WAREHOUSE_SYNCS: {
				create: async ({ params }: { params: SyncParams }) => void started.push(params),
			},
		} as never,
	);
	const store = objectWarehouse({ getByName: () => object } as never, "test");
	const state = new WarehouseState(sql);
	const objects = new MemoryStore();
	const memory = new MemoryCatalog({}, objects);
	const catalog = new RestCatalog({
		endpoint: "https://catalog.example/a/b",
		warehouse: "a_b",
		token: "t",
		fetch: memory.fetch,
	});
	const now = Date.parse(options.now ?? "2025-05-30T00:00:00Z");
	const source: WarehouseSource = {
		id: "src-1",
		source_type: "Stripe",
		job_inputs: {},
		sealed: null,
		api_version: "2024-09-30.acacia",
		prefix: options.prefix === undefined ? "posthog_test" : options.prefix,
		description: null,
		created_via: "api",
		created_by: "admin",
		created_at: now,
		updated_at: now,
		deleted: false,
		deleted_at: null,
	};
	state.putSource(source);
	for (const extra of options.sources ?? []) state.putSource({ ...source, ...extra });
	const tables = options.tables ?? {};
	for (const [name, given] of Object.entries(tables) as Array<
		[Table, readonly StripeRow[] | true]
	>) {
		const rows = given === true ? ROWS[name] : given;
		const schema: WarehouseSchema = {
			id: `sch_${name.toLowerCase()}`,
			source_id: source.id,
			name,
			label: null,
			description: null,
			table_id: null,
			should_sync: true,
			auto_disabled_at: null,
			latest_error: null,
			status: null,
			last_synced_at: null,
			sync_type: "full_refresh",
			sync_type_config: {},
			sync_frequency_interval: 6 * 3600,
			sync_time_of_day: null,
			full_refresh_interval_days: null,
			next_full_refresh_at: null,
			full_refresh_time_of_day: null,
			initial_sync_complete: false,
			enabled_columns: null,
			row_filters: null,
			created_at: now,
			updated_at: now,
			deleted: false,
			deleted_at: null,
		};
		state.putSchema(schema);
		const job = await object.startSync("test", schema.id, null);
		const deps: SyncDeps = {
			object: {
				startJob: (jobId) => object.startJob("test", jobId),
				committed: (jobId, batch) => object.committed("test", jobId, batch),
				finishJob: (jobId, outcome) => object.finishJob("test", jobId, outcome),
				logJob: (jobId, level, message) => object.logJob("test", jobId, level, message),
			},
			credentials: async () => ({}),
			reader: () => async () => ({ rows: [...rows], state: null, seen: { min: null, max: null } }),
			classify: () => ({ retryable: true, userMessage: null }),
			target: () => ({ catalog, store: objects, namespace: "warehouse" }),
		};
		await runSync({ do: (_name, step) => step() }, deps, {
			project: "test",
			sourceId: source.id,
			schemaId: schema.id,
			jobId: job?.id as string,
		});
		expect(state.job(job?.id as string)?.status, name).toBe("Completed");
	}
	if (options.rates !== false) {
		const rates = new RatesState(sql);
		await seedRates({ catalog, store: objects, namespace: "warehouse" }, rates, HISTORICAL_CSV);
		rates.setMeta({ through: "2024-12-31" });
	}
	const roots = tablesOnDisk(memory, objects, join(work, crypto.randomUUID()));
	const dir = mkdtempSync(join(work, "events-"));
	const fixture = madeFixture(options.events ?? [], options.groups ?? [], options.persons ?? []);
	const events = writeFixture(
		options.distinctIds ? { ...fixture, distinctIds: options.distinctIds } : fixture,
		dir,
	);
	const flags = new MemoryFlagStore();
	if (options.groupTypes) await flags.seeGroupTypes(options.groupTypes, now);
	const tokens = new MemoryTokenStore();
	const dropped: string[] = [];
	// Where endpoints are kept (§5.36): the project's library object, its own SQL.
	const shelf = nodeSql();
	const library = objectLibrary(
		{
			getByName: () =>
				new LibraryDO(
					{ storage: { sql: shelf, transactionSync: savepoints(shelf) } } as never,
					{} as never,
				),
		} as never,
		"test",
	);
	const warehouse: WarehouseDeps = {
		store,
		box: null,
		validate: async () => ({ ok: true }),
		dropTable: async (table) => void dropped.push(table.table),
	};
	const api: ApiOptions = {
		products: new Set(["revenue_analytics", "warehouse", "endpoints"]),
		tokens,
		now: () => now,
		engine: engineOver(roots, events),
		build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
		warehouse,
		flags,
		library,
	};
	const call = async (method: string, path: string, body?: unknown) => {
		const response = await handleApi(
			new Request(`https://example.com${path}`, {
				method,
				headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
			ENV,
			api,
		);
		if (!response) throw new Error(`nothing answered ${method} ${path}`);
		const text = await response.text();
		return { status: response.status, body: (text ? JSON.parse(text) : {}) as Json };
	};
	if (options.base || options.revenue || options.settings) {
		const set = await call("PATCH", "/v0/project/settings", {
			...(options.base ? { base_currency: options.base } : {}),
			...(options.revenue ? { revenue_analytics: options.revenue } : {}),
			...options.settings,
		});
		expect(set.status, JSON.stringify(set.body)).toBe(200);
	}
	/** A query's rows, each as an object of its columns. */
	const rows = async (query: string) => {
		const answer = await call("POST", "/v0/sql", { query, limit: 1000 });
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		const results = answer.body.results as { columns: string[]; rows: unknown[][] };
		return results.rows.map((row) =>
			Object.fromEntries(results.columns.map((column, i) => [column, row[i]])),
		);
	};
	return { call, rows, state, store, roots, memory, warehouse, now, dropped, object, flags };
}

/** A decimal's text without its trailing zeros: DuckDB writes ten places. */
const plain = (value: unknown) => {
	const text = String(value);
	return text.includes(".") ? text.replace(/0+$/, "").replace(/\.$/, "") : text;
};

const VIEW = "stripe.posthog_test";

/** PostHog's `REVENUE_ANALYTICS_CONFIG_SAMPLE_EVENT`, its subscriptions ending after their dropoff, as its MRR tests have it. */
const PURCHASE = {
	events: [
		{
			event: "purchase",
			revenue_property: "revenue",
			currency: { property: "currency" },
			product_property: "product",
			coupon_property: "coupon",
			subscription_property: "subscription",
			subscription_dropoff_days: 45,
			subscription_dropoff_mode: "after_dropoff_period",
		},
	],
};

/** A `purchase`, as PostHog's `_create_purchase_events` makes one. */
const purchase = (
	person: string,
	at: string,
	revenue: number,
	currency: string,
	product: string,
	coupon: string,
	subscription: string | null,
): Made => ({
	person,
	event: "purchase",
	at,
	properties: { revenue, currency, product, coupon, subscription },
});

/** PostHog's `test_query_output_events` purchases. */
const PURCHASES: Made[] = [
	purchase("p1", "2025-04-25", 55, "USD", "", "", null),
	purchase("p1", "2025-04-25", 42, "USD", "Prod A", "coupon_x", "sub_1"),
	purchase("p1", "2025-05-03", 25, "USD", "Prod A", "", "sub_1"),
	purchase("p2", "2025-05-05", 43, "BRL", "Prod B", "coupon_y", "sub_2"),
	purchase("p2", "2025-03-08", 286, "BRL", "Prod B", "", "sub_2"),
];

describe.skipIf(!hasIceberg)("MRR (test_mrr_views.py)", () => {
	it("is each subscription's, now, in pounds (test_query_output_data_warehouse_tables)", async () => {
		const d = await deployment({
			tables: { Invoice: true, Charge: true, Subscription: true },
			base: "GBP",
			now: "2025-05-31T00:00:00Z",
		});
		const rows = await d.rows(
			`SELECT source_label, customer_id, subscription_id, CAST(mrr AS VARCHAR) AS mrr FROM ${VIEW}.mrr_revenue_view ORDER BY customer_id, subscription_id`,
		);
		expect(rows.map((row) => ({ ...row, mrr: plain(row.mrr) }))).toEqual([
			{ source_label: VIEW, customer_id: "cus_1", subscription_id: "sub_1", mrr: "22.9631447238" },
			{ source_label: VIEW, customer_id: "cus_2", subscription_id: "sub_2", mrr: "40.8052916666" },
			{ source_label: VIEW, customer_id: "cus_3", subscription_id: "sub_3", mrr: "1546.59444" },
			{ source_label: VIEW, customer_id: "cus_4", subscription_id: "sub_4", mrr: "0" },
			{ source_label: VIEW, customer_id: "cus_5", subscription_id: "sub_5", mrr: "0" },
			{ source_label: VIEW, customer_id: "cus_6", subscription_id: "sub_6", mrr: "0" },
		]);
	});

	it("looks back to the start of the month of 60 days before now, and no further", async () => {
		const march = {
			id: "in_m",
			paid: true,
			status: "paid",
			created: Date.parse("2025-03-10T00:00:00Z") / 1000,
			currency: "gbp",
			customer: "cus_m",
			subscription: "sub_m",
			lines: {
				data: [
					{
						id: "il_m",
						amount: 1000,
						currency: "gbp",
						period: {
							start: Date.parse("2025-03-10T00:00:00Z") / 1000,
							end: Date.parse("2025-04-10T00:00:00Z") / 1000,
						},
					},
				],
			},
		};
		const mrr = async (now: string) => {
			const d = await deployment({ tables: { Invoice: [march] }, base: "GBP", now });
			return (await d.rows(`SELECT CAST(mrr AS VARCHAR) AS mrr FROM ${VIEW}.mrr_revenue_view`)).map(
				(row) => plain(row.mrr),
			);
		};
		// 2025-04-30 less 60 days is in March: March's month counts.
		expect(await mrr("2025-04-30T00:00:00Z")).toEqual(["10"]);
		// 2025-05-31 less 60 days is in April: March's month is before it.
		expect(await mrr("2025-05-31T00:00:00Z")).toEqual([]);
	});

	it("has no rows where the source's tables are not synced (test_no_data_when_no_stripe_source_data_warehouse_tables)", async () => {
		const d = await deployment({ base: "GBP", now: "2025-05-31T00:00:00Z" });
		expect(await d.rows(`SELECT count(*) AS count FROM ${VIEW}.mrr_revenue_view`)).toEqual([
			{ count: 0 },
		]);
	});

	it("is each subscription's of an event, now, in pounds (test_query_output_events)", async () => {
		const d = await deployment({
			base: "GBP",
			now: "2025-05-31T00:00:00Z",
			revenue: PURCHASE,
			events: PURCHASES,
		});
		const rows = await d.rows(
			"SELECT source_label, customer_id, subscription_id, CAST(mrr AS VARCHAR) AS mrr FROM revenue_analytics.events.purchase.mrr_events_revenue_view ORDER BY subscription_id",
		);
		const label = "revenue_analytics.events.purchase";
		expect(rows.map((row) => ({ ...row, mrr: plain(row.mrr) }))).toEqual([
			{ source_label: label, customer_id: "p-p1", subscription_id: "sub_1", mrr: "19.925" },
			{ source_label: label, customer_id: "p-p2", subscription_id: "sub_2", mrr: "5.5629321819" },
		]);
	});

	it("has no rows without the event's events (test_no_data_when_no_events)", async () => {
		const d = await deployment({ base: "GBP", now: "2025-05-31T00:00:00Z", revenue: PURCHASE });
		expect(
			await d.rows(
				"SELECT count(*) AS count FROM revenue_analytics.events.purchase.mrr_events_revenue_view",
			),
		).toEqual([{ count: 0 }]);
	});

	it("is read by an endpoint's SQL as by `/v0/sql`, when it is made and when it runs", async () => {
		const d = await deployment({
			tables: { Invoice: true, Charge: true, Subscription: true },
			base: "GBP",
			now: "2025-05-31T00:00:00Z",
		});
		const made = await d.call("POST", "/v0/endpoints", {
			name: "mrr",
			query: {
				kind: "sql",
				query: `SELECT customer_id, CAST(mrr AS VARCHAR) AS mrr FROM ${VIEW}.mrr_revenue_view ORDER BY customer_id`,
			},
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const ran = await d.call("POST", "/v0/endpoints/mrr/run", {});
		expect(ran.status, JSON.stringify(ran.body)).toBe(200);
		const rows = ((ran.body.answer as Json).results as { rows: unknown[][] }).rows;
		expect(rows.map(([customer, mrr]) => [customer, plain(mrr)])).toEqual([
			["cus_1", "22.9631447238"],
			["cus_2", "40.8052916666"],
			["cus_3", "1546.59444"],
			["cus_4", "0"],
			["cus_5", "0"],
			["cus_6", "0"],
		]);
	});
});

describe.skipIf(!hasIceberg)("each customer's revenue (test_persons_revenue_analytics.py)", () => {
	it("sums each customer's revenue items, invoices alone, in pounds", async () => {
		const d = await deployment({ tables: { Invoice: true, Customer: true }, base: "GBP" });
		const rows = await d.rows(
			`SELECT customer_id, CAST(sum(amount) AS VARCHAR) AS revenue FROM ${VIEW}.revenue_item_revenue_view GROUP BY customer_id ORDER BY customer_id`,
		);
		expect(rows.map((row) => [row.customer_id, plain(row.revenue)])).toEqual([
			["cus_1", "283.8496260553"],
			["cus_2", "482.2158673452"],
			["cus_3", "4161.34422"],
			["cus_4", "254.12345"],
			["cus_5", "1494.0562"],
			["cus_6", "2796.37014"],
		]);
	});
});

describe.skipIf(!hasIceberg)("whose person a customer is (test_stripe_customer.py)", () => {
	const customers = async () => {
		const d = await deployment({
			tables: { Invoice: true, Customer: true, Subscription: true, Charge: true },
			base: "GBP",
		});
		const rows = await d.rows(
			`SELECT id, posthog_person_distinct_id AS person, posthog_person_distinct_id_source AS source, cohort FROM ${VIEW}.customer_revenue_view ORDER BY id`,
		);
		return new Map(rows.map((row) => [row.id, row]));
	};

	it("is its own metadata's (test_metadata_resolution_from_customer)", async () => {
		expect((await customers()).get("cus_1")).toMatchObject({
			person: "person_cus_1",
			source: "customer",
		});
	});

	it("is its subscription's (test_metadata_resolution_from_subscription)", async () => {
		expect((await customers()).get("cus_2")).toMatchObject({
			person: "person_cus_2",
			source: "subscription::sub_2",
		});
	});

	it("is its charge's (test_metadata_resolution_from_charge)", async () => {
		expect((await customers()).get("cus_3")).toMatchObject({
			person: "person_cus_3",
			source: "charge::ch_3",
		});
	});

	it("is no one's where nothing names it (test_no_metadata_when_absent_everywhere)", async () => {
		expect((await customers()).get("cus_4")).toMatchObject({ person: null, source: null });
	});

	it("is the newest naming's, across kinds (test_freshest_child_wins_across_types)", async () => {
		expect((await customers()).get("cus_5")).toMatchObject({
			person: "person_cus_5_from_charge",
			source: "charge::ch_15",
		});
	});

	it("has the month of its first invoice, any invoice", async () => {
		const all = await customers();
		expect(all.get("cus_1")?.cohort).toBe("2025-01");
		expect(all.get("cus_4")?.cohort).toBe("2025-02");
	});

	it("is one row a customer, its newest (test_customer_query_deduplicates_one_row_per_id)", async () => {
		const older = { ...STRIPE_CUSTOMERS[0], name: "John Doe, before", created: 1_600_000_000 };
		const d = await deployment({ tables: { Customer: [older, ...STRIPE_CUSTOMERS] } });
		const rows = await d.rows(
			`SELECT id, name FROM ${VIEW}.customer_revenue_view WHERE id = 'cus_1'`,
		);
		expect(rows).toEqual([{ id: "cus_1", name: "John Doe" }]);
	});

	it("reads tables whose metadata and ends hold nothing (test_views_work_with_nullable_metadata_columns)", async () => {
		const d = await deployment({
			tables: {
				Customer: [
					{
						id: "cus_no_meta",
						created: 1672531200,
						name: "Alice",
						email: "alice@example.com",
						phone: "",
						address: {},
						metadata: {},
					},
					{
						id: "cus_with_meta",
						created: 1672531200,
						name: "Bob",
						email: "bob@example.com",
						phone: "",
						address: {},
						metadata: { posthog_person_distinct_id: "bob_distinct" },
					},
					{
						id: "cus_no_sub",
						created: 1672531200,
						name: "Charlie",
						email: "charlie@example.com",
						phone: "",
						address: {},
						metadata: null,
					},
				],
				Subscription: [
					{
						id: "sub_1",
						customer: "cus_no_meta",
						plan: {},
						created: 1704067200,
						ended_at: 0,
						status: "active",
						metadata: { posthog_person_distinct_id: "alice_distinct" },
					},
				],
				Invoice: [
					{
						id: "in_1",
						paid: true,
						status: "paid",
						lines: {},
						created: 1704067200,
						currency: "usd",
						customer: "cus_no_meta",
						subscription: "sub_1",
						discount: null,
						metadata: {},
					},
				],
				Charge: [
					{
						id: "ch_1",
						status: "succeeded",
						created: 1704067200,
						invoice: "in_1",
						currency: "usd",
						customer: "cus_no_meta",
						amount: 1549,
						amount_captured: 1549,
						metadata: {},
					},
				],
			},
			base: "USD",
			now: "2025-04-21T00:00:00Z",
		});
		const customers = await d.rows(`SELECT * FROM ${VIEW}.customer_revenue_view ORDER BY id`);
		expect(customers.map((row) => [row.id, row.posthog_person_distinct_id])).toEqual([
			["cus_no_meta", "alice_distinct"],
			["cus_no_sub", null],
			["cus_with_meta", "bob_distinct"],
		]);
		// An invoice with no lines has no revenue; its charge has an invoice, so is none either.
		expect(await d.rows(`SELECT * FROM ${VIEW}.revenue_item_revenue_view`)).toEqual([]);
	});
});

describe.skipIf(!hasIceberg)("a source's views (test_orchestrator.py)", () => {
	const names = async (d: Awaited<ReturnType<typeof deployment>>) => {
		const answer = await d.call("GET", "/v0/schema");
		expect(answer.status).toBe(200);
		return (answer.body.revenue_views as Array<{ name: string }>).map((view) => view.name);
	};
	const SIX = (label: string) => [
		...["charge", "customer", "product", "subscription", "revenue_item", "mrr"].map(
			(kind) => `${label}.${kind}_revenue_view`,
		),
		// And each kind's of every source together (decision 6).
		...["charge", "customer", "mrr", "product", "revenue_item", "subscription"].map(
			(kind) => `revenue_analytics.all.${kind}_revenue_view`,
		),
	];

	it("are six for a Stripe source, the rates' beside them (test_schema_source_views, test_revenue_all_views)", async () => {
		const d = await deployment({ tables: { Invoice: true }, prefix: null });
		expect(await names(d)).toEqual(["exchange_rate", ...SIX("stripe")]);
	});

	it("are six whatever the source has synced (test_revenue_view_missing_schema)", async () => {
		const d = await deployment({ prefix: null });
		expect(await names(d)).toEqual(["exchange_rate", ...SIX("stripe")]);
		expect(await d.rows("SELECT count(*) AS n FROM stripe.charge_revenue_view")).toEqual([
			{ n: 0 },
		]);
	});

	it("are none where the source's revenue analytics are off (test_revenue_view_with_disabled_source)", async () => {
		const d = await deployment({ tables: { Invoice: true } });
		const turned = await d.call(
			"PATCH",
			"/v0/external_data_sources/src-1/revenue_analytics_config",
			{
				enabled: false,
			},
		);
		expect(turned.status, JSON.stringify(turned.body)).toBe(200);
		expect(turned.body).toMatchObject({
			id: "src-1",
			revenue_analytics_config: { enabled: false, include_invoiceless_charges: true },
		});
		expect(await names(d)).toEqual(["exchange_rate"]);
	});

	it("are none for a source other than Stripe's (test_revenue_view_non_stripe_source)", async () => {
		const d = await deployment({
			prefix: null,
			sources: [{ id: "src-2", source_type: "Salesforce" as never, prefix: "crm" }],
		});
		expect(await names(d)).toEqual(["exchange_rate", ...SIX("stripe")]);
	});

	it.each([
		["prefix", "stripe.prefix"],
		["prefix_with_underscores_", "stripe.prefix_with_underscores"],
		["", "stripe"],
	])(
		"are named by the prefix %j as %s (test_revenue_view_prefix, test_revenue_view_prefix_with_underscores, test_revenue_view_prefix_with_empty_string)",
		async (prefix, label) => {
			const d = await deployment({ prefix });
			expect(await names(d)).toEqual(["exchange_rate", ...SIX(label)]);
		},
	);

	it("are named `stripe` without a prefix (test_revenue_view_no_prefix)", async () => {
		const d = await deployment({ prefix: null });
		expect((await names(d)).slice(1)).toEqual(SIX("stripe"));
	});
});

/** PostHog's `test_get_revenue_for_events` config: amounts in dollars' cents. */
const CENTS = {
	events: [
		{
			event: "purchase",
			revenue_property: "revenue",
			currency: { static: "USD" },
			currency_aware_decimal: true,
		},
	],
};

/** PostHog's `test_get_revenue_for_events` events, a day before its query. */
const BOUGHT: Made[] = [
	{ person: "p1", event: "$pageview", at: "2025-05-29" },
	{ person: "p1", event: "purchase", at: "2025-05-29", properties: { revenue: 10000 } },
	{ person: "p1", event: "purchase", at: "2025-05-29", properties: { revenue: 25042 } },
];

describe.skipIf(!hasIceberg)("an event's revenue views", () => {
	const MAY = { from: "2025-05-01", to: "2025-06-01" };
	const sql = async (d: Awaited<ReturnType<typeof deployment>>, query: string, window?: Json) => {
		const answer = await d.call("POST", "/v0/sql", { query, ...(window ? { window } : {}) });
		return answer;
	};
	const rowsOf = (body: Json) => {
		const results = body.results as { columns: string[]; rows: unknown[][] };
		return results.rows.map((row) =>
			Object.fromEntries(results.columns.map((column, i) => [column, row[i]])),
		);
	};

	it("are each event's amount, in the base currency, over the window (test_get_revenue_for_events)", async () => {
		const d = await deployment({
			revenue: CENTS,
			events: BOUGHT,
			persons: [{ key: "p1", id: "p-p1" }],
		});
		const answer = await sql(
			d,
			"SELECT customer_id, CAST(sum(amount) AS VARCHAR) AS revenue, count(*) AS n FROM revenue_analytics.events.purchase.revenue_item_events_revenue_view GROUP BY customer_id",
			MAY,
		);
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		expect(rowsOf(answer.body).map((row) => ({ ...row, revenue: plain(row.revenue) }))).toEqual([
			{ customer_id: "p-p1", revenue: "350.42", n: 2 },
		]);
		// The charge view's customer is the distinct id; the customer view, the person who had any event.
		const charges = await sql(
			d,
			"SELECT customer_id, CAST(amount AS VARCHAR) AS amount FROM revenue_analytics.events.purchase.charge_events_revenue_view ORDER BY amount",
			MAY,
		);
		expect(rowsOf(charges.body).map((row) => [row.customer_id, plain(row.amount)])).toEqual([
			["d-p1", "100"],
			["d-p1", "250.42"],
		]);
		const customers = await sql(
			d,
			"SELECT id, cohort FROM revenue_analytics.events.purchase.customer_events_revenue_view",
			MAY,
		);
		expect(rowsOf(customers.body)).toEqual([{ id: "p-p1", cohort: "2020-01" }]);
	});

	it("read an event stored twice once", async () => {
		const paid = { ...(BOUGHT[1] as Made), id: "paid-twice" };
		const d = await deployment({
			revenue: CENTS,
			events: [paid, paid, BOUGHT[2] as Made],
			persons: [{ key: "p1", id: "p-p1" }],
		});
		const items = await sql(
			d,
			"SELECT CAST(sum(amount) AS VARCHAR) AS revenue, count(*) AS n FROM revenue_analytics.events.purchase.revenue_item_events_revenue_view",
			MAY,
		);
		expect(items.status, JSON.stringify(items.body)).toBe(200);
		expect(rowsOf(items.body).map((row) => [plain(row.revenue), row.n])).toEqual([["350.42", 2]]);
		const charges = await sql(
			d,
			"SELECT count(*) AS n FROM revenue_analytics.events.purchase.charge_events_revenue_view",
			MAY,
		);
		expect(rowsOf(charges.body)).toEqual([{ n: 2 }]);
	});

	it("need a window, as `events` does", async () => {
		const d = await deployment({ revenue: CENTS, events: BOUGHT });
		const answer = await sql(
			d,
			"SELECT count(*) AS n FROM revenue_analytics.events.purchase.revenue_item_events_revenue_view",
		);
		expect(answer.status).toBe(400);
		expect(answer.body.detail).toContain("reads the events of a window");
	});

	it("are joined with each Stripe source's in `revenue_analytics.all`", async () => {
		const d = await deployment({
			tables: { Invoice: true, Customer: true },
			base: "GBP",
			revenue: CENTS,
			events: BOUGHT,
		});
		const answer = await sql(
			d,
			"SELECT source_label, CAST(sum(amount) AS VARCHAR) AS revenue FROM revenue_analytics.all.revenue_item_revenue_view GROUP BY source_label ORDER BY source_label",
			MAY,
		);
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		expect(rowsOf(answer.body).map((row) => [row.source_label, plain(row.revenue)])).toEqual([
			// 350.42 dollars, at 2024-12-31's 0.7970 pounds to the dollar.
			["revenue_analytics.events.purchase", "279.28474"],
			// PostHog's six customers' revenue together.
			[VIEW, "9471.9595034005"],
		]);
	});
});

/** A person as the persons table keeps one: an event's person `p1` is `p-p1`. */
const personOf = (key: string): MadePerson => ({ key, id: `p-${key}` });

/** A distinct id of a person's, as the `person_distinct_ids` table keeps it. */
const idOf = (distinct: string, key: string): FixtureDistinctId => ({
	distinct_id: distinct,
	person_id: `p-${key}`,
	person_key: key,
	version: 1,
	arrived_at: Date.parse("2025-01-01T00:00:00Z"),
});

/** PostHog's `setup_events_with_subscriptions`: one purchase without a subscription, one with. */
const SUBSCRIBED: Made[] = [
	{ person: "p1", event: "$pageview", at: "2025-05-29" },
	{ person: "p1", event: "purchase", at: "2025-05-29", properties: { revenue: 10042 } },
	{
		person: "p1",
		event: "purchase",
		at: "2025-05-29",
		properties: { revenue: 25042, subscription_id: "sub_1" },
	},
];

describe.skipIf(!hasIceberg)("a person's revenue now, `$virt_revenue` and `$virt_mrr`", () => {
	/** PostHog's cases read invoices and customers alone: charges without an invoice are not revenue here either. */
	const invoicesAlone = async (d: Awaited<ReturnType<typeof deployment>>) => {
		const set = await d.call("PATCH", "/v0/external_data_sources/src-1/revenue_analytics_config", {
			include_invoiceless_charges: false,
		});
		expect(set.status, JSON.stringify(set.body)).toBe(200);
	};
	const people = (d: Awaited<ReturnType<typeof deployment>>) =>
		d
			.rows(
				"SELECT id, CAST(revenue AS VARCHAR) AS revenue, CAST(mrr AS VARCHAR) AS mrr FROM persons ORDER BY id",
			)
			.then((rows) =>
				rows.map((row) => ({
					id: row.id,
					revenue: row.revenue === null ? null : plain(row.revenue),
					mrr: row.mrr === null ? null : plain(row.mrr),
				})),
			);

	it("is the total of their revenue events (test_get_revenue_for_events)", async () => {
		const d = await deployment({ revenue: CENTS, events: BOUGHT, persons: [personOf("p1")] });
		expect(await people(d)).toEqual([{ id: "p-p1", revenue: "350.42", mrr: "0" }]);
	});

	it("has the MRR of their subscriptions (test_query_revenue_analytics_table_events)", async () => {
		const d = await deployment({
			revenue: {
				events: [
					{
						...CENTS.events[0],
						subscription_property: "subscription_id",
						subscription_dropoff_mode: "after_dropoff_period",
					},
				],
			},
			events: SUBSCRIBED,
			persons: [personOf("p1")],
		});
		expect(await people(d)).toEqual([{ id: "p-p1", revenue: "350.84", mrr: "250.42" }]);
	});

	it("is their Stripe customers', through the distinct id each names (test_query_revenue_analytics_table_sources)", async () => {
		const d = await deployment({
			tables: { Invoice: true, Customer: true, Charge: true, Subscription: true },
			base: "GBP",
			persons: ["c1", "c2", "c3", "c5", "none"].map(personOf),
			distinctIds: [
				idOf("person_cus_1", "c1"),
				idOf("person_cus_2", "c2"),
				idOf("person_cus_3", "c3"),
				idOf("person_cus_5_from_charge", "c5"),
				idOf("someone", "none"),
			],
		});
		await invoicesAlone(d);
		expect(await people(d)).toEqual([
			{ id: "p-c1", revenue: "283.8496260553", mrr: "22.9631447238" },
			{ id: "p-c2", revenue: "482.2158673452", mrr: "40.8052916666" },
			{ id: "p-c3", revenue: "4161.34422", mrr: "1546.59444" },
			// PostHog's 43.82703 reads no subscriptions: `sub_5` ended on 2025-05-23, after May began.
			{ id: "p-c5", revenue: "1494.0562", mrr: "0" },
			// No customer names them: none, as PostHog's join leaves them.
			{ id: "p-none", revenue: null, mrr: null },
		]);
	});

	it("sums every customer of theirs (test_revenue_aggregated_per_person_across_multiple_customers)", async () => {
		const d = await deployment({
			tables: { Invoice: true, Customer: true, Charge: true, Subscription: true },
			base: "GBP",
			persons: [personOf("both")],
			distinctIds: [idOf("person_cus_1", "both"), idOf("person_cus_2", "both")],
		});
		await invoicesAlone(d);
		expect(await people(d)).toEqual([
			{ id: "p-both", revenue: "766.0654934005", mrr: "63.7684363904" },
		]);
	});

	it("sums events and Stripe alike (test_revenue_aggregated_per_person_across_event_and_warehouse_sources)", async () => {
		const d = await deployment({
			tables: { Invoice: true, Customer: true, Charge: true, Subscription: true },
			base: "GBP",
			revenue: CENTS,
			events: BOUGHT,
			persons: [personOf("p1"), personOf("w")],
			distinctIds: [idOf("person_cus_1", "w")],
		});
		await invoicesAlone(d);
		expect(await people(d)).toEqual([
			// 350.42 dollars in pounds.
			{ id: "p-p1", revenue: "279.28474", mrr: "0" },
			{ id: "p-w", revenue: "283.8496260553", mrr: "22.9631447238" },
		]);
	});

	it("breaks a trend down (test_virtual_property_in_trend)", async () => {
		const d = await deployment({ revenue: CENTS, events: BOUGHT, persons: [personOf("p1")] });
		const answer = await d.call("POST", "/v0/query", {
			kind: "trend",
			window: { from: "2025-05-01", to: "2025-06-01" },
			interval: "total",
			series: [{ event: "$pageview", math: "total" }],
			breakdowns: [{ type: "person", property: "$virt_revenue" }],
		});
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		const series = (answer.body.results as Json).series as Array<Json>;
		expect(series.map((line) => [line.breakdown, line.total])).toEqual([[["350.42"], 1]]);
	});

	it("is summed by a trend's property math", async () => {
		const d = await deployment({ revenue: CENTS, events: BOUGHT, persons: [personOf("p1")] });
		const answer = await d.call("POST", "/v0/query", {
			kind: "trend",
			window: { from: "2025-05-01", to: "2025-06-01" },
			interval: "total",
			series: [
				{
					event: "$pageview",
					math: "sum",
					math_property: "$virt_revenue",
					math_property_type: "person_properties",
				},
			],
		});
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		const series = (answer.body.results as Json).series as Array<Json>;
		expect(series.map((line) => line.total)).toEqual([350.42]);
	});

	it("is spread by a box plot", async () => {
		const d = await deployment({
			revenue: CENTS,
			events: [...BOUGHT, { person: "p2", event: "$pageview", at: "2025-05-29" }],
			persons: [personOf("p1"), personOf("p2")],
		});
		const answer = await d.call("POST", "/v0/query", {
			kind: "trend",
			window: { from: "2025-05-29", to: "2025-05-29" },
			interval: "day",
			display: "box_plot",
			series: [
				{
					event: "$pageview",
					math: "sum",
					math_property: "$virt_revenue",
					math_property_type: "person_properties",
				},
			],
		});
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		const series = (answer.body.results as Json).series as Array<{ boxes: Json[] }>;
		const box = series[0]?.boxes[0] as Record<string, number>;
		expect([box.count, box.min, box.max, box.mean]).toEqual([2, 0, 350.42, 175.21]);
	});

	it("is an events list's column, `person.properties.$virt_revenue` (map_virtual_properties)", async () => {
		const d = await deployment({ revenue: CENTS, events: BOUGHT, persons: [personOf("p1")] });
		const answer = await d.call("POST", "/v0/query", {
			kind: "events",
			window: { from: "2025-05-01", to: "2025-06-01" },
			event: "$pageview",
			columns: ["event", "person.properties.$virt_revenue", "person.properties['$virt_mrr']"],
		});
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		expect((answer.body.results as Json).rows).toEqual([["$pageview", "350.42", "0"]]);
	});

	it("breaks an experiment down", async () => {
		const exposed = (person: string, variant: string): Made => ({
			person,
			event: "$feature_flag_called",
			at: "2025-05-28",
			properties: { $feature_flag: "pricing", $feature_flag_response: variant },
		});
		const d = await deployment({
			revenue: CENTS,
			events: [exposed("p1", "control"), exposed("p2", "test"), ...BOUGHT],
			persons: [personOf("p1"), personOf("p2")],
		});
		const answer = await d.call("POST", "/v0/query", {
			kind: "experiment",
			flag: "pricing",
			variants: ["control", "test"],
			window: { from: "2025-05-01", to: "2025-06-01" },
			stats: { method: "frequentist" },
			metric: { type: "mean", source: { event: "purchase" } },
			breakdowns: [{ type: "person", property: "$virt_revenue" }],
		});
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		const results = answer.body.results as {
			breakdown_results: Array<{ breakdown_value: string[]; baseline: Json; variants: Json[] }>;
		};
		// Each combination's control and test: `[people, purchases]`.
		const cells = Object.fromEntries(
			results.breakdown_results.map((one) => [
				one.breakdown_value.join(" / "),
				[one.baseline, ...one.variants].map((arm) => [arm.number_of_samples, arm.sum]),
			]),
		);
		expect(cells).toEqual({
			"0": [
				[0, 0],
				[1, 0],
			],
			"350.42": [
				[1, 2],
				[0, 0],
			],
		});
	});

	it("filters a trend and the persons list, a person with none of it counting as 0", async () => {
		const d = await deployment({
			revenue: CENTS,
			events: [...BOUGHT, { person: "p2", event: "$pageview", at: "2025-05-29" }],
			persons: [personOf("p1"), personOf("p2")],
		});
		const trend = async (operator: string, value: unknown) => {
			const answer = await d.call("POST", "/v0/query", {
				kind: "trend",
				window: { from: "2025-05-01", to: "2025-06-01" },
				interval: "total",
				series: [{ event: "$pageview", math: "dau" }],
				filters: [{ type: "person", key: "$virt_revenue", operator, value }],
			});
			expect(answer.status, JSON.stringify(answer.body)).toBe(200);
			return ((answer.body.results as Json).series as Array<Json>)[0]?.total;
		};
		expect(await trend("gt", 300)).toBe(1);
		expect(await trend("exact", ["0"])).toBe(1);
		expect(await trend("lt", 1000)).toBe(2);
		const listed = await d.call("POST", "/v0/query", {
			kind: "persons",
			filters: [{ type: "person", key: "$virt_revenue", operator: "gte", value: 350.42 }],
		});
		expect(listed.status, JSON.stringify(listed.body)).toBe(200);
		const listedPersons = (listed.body.results as Json).persons as Array<Json>;
		expect(listedPersons.map((person) => person.id)).toEqual(["p-p1"]);
	});

	it("opens a trend's and a funnel's line by it to its people (actors)", async () => {
		const d = await deployment({
			revenue: CENTS,
			events: [...BOUGHT, { person: "p2", event: "$pageview", at: "2025-05-29" }],
			persons: [personOf("p1"), personOf("p2")],
		});
		const actors = async (question: Json, breakdown: string[], more: Json = {}) => {
			const answer = await d.call("POST", "/v0/query", {
				kind: "actors",
				question,
				breakdown,
				...more,
			});
			expect(answer.status, JSON.stringify(answer.body)).toBe(200);
			return ((answer.body.results as Json).actors as Json[]).map((actor) => actor.id);
		};
		const window = { from: "2025-05-01", to: "2025-06-01" };
		const breakdowns = [{ type: "person", property: "$virt_revenue" }];
		const trend = {
			kind: "trend",
			window,
			interval: "total",
			series: [{ event: "$pageview", math: "total" }],
			breakdowns,
		};
		expect(await actors(trend, ["350.42"])).toEqual(["p-p1"]);
		expect(await actors(trend, ["0"])).toEqual(["p-p2"]);
		const funnel = {
			kind: "funnel",
			window,
			steps: [{ event: "$pageview" }, { event: "purchase" }],
			breakdowns,
		};
		expect(await actors(funnel, ["0"], { step: 1 })).toEqual(["p-p2"]);
		expect(await actors(funnel, ["350.42"], { step: 1 })).toEqual(["p-p1"]);
	});

	it("is refused as a retention's breakdown, which a trend's or a funnel's is", async () => {
		const d = await deployment({ revenue: CENTS, events: BOUGHT, persons: [personOf("p1")] });
		const answer = await d.call("POST", "/v0/query", {
			kind: "retention",
			window: { from: "2025-05-01", to: "2025-06-01" },
			target: { event: "$pageview" },
			returning: { event: "$pageview" },
			breakdowns: [{ type: "person", property: "$virt_revenue" }],
		});
		expect(answer.status).toBe(400);
		expect(answer.body.detail).toContain("retention is not broken down by a person's revenue");
	});
});

describe.skipIf(!hasIceberg)("a group's revenue now", () => {
	const GROUPED: Made[] = [
		{ person: "p1", event: "$pageview", at: "2025-05-29", groups: { organization: "lolol0:xxx" } },
		{
			person: "p1",
			event: "purchase",
			at: "2025-05-29",
			properties: { revenue: 25042 },
			groups: { organization: "lolol0:xxx" },
		},
		{
			person: "p1",
			event: "purchase",
			at: "2025-05-29",
			properties: { revenue: 12500, subscription_id: "sub_1" },
			groups: { company: "lolol1:xxx" },
		},
		{
			person: "p1",
			event: "purchase",
			at: "2025-05-29",
			properties: { revenue: 10000, subscription_id: "sub_2" },
			groups: { organization: "lolol0:xxx", company: "lolol1:xxx" },
		},
		{
			person: "p1",
			event: "purchase",
			at: "2025-05-29",
			properties: { revenue: 3223, subscription_id: "sub_3" },
			groups: { organization: "lolol1:xxx2" },
		},
	];
	const GROUPS: MadeGroup[] = [
		{
			type: "organization",
			key: "lolol0:xxx",
			properties: { industry: "positive" },
			at: "2025-01-01",
		},
		{
			type: "organization",
			key: "lolol1:xxx2",
			properties: { industry: "another" },
			at: "2025-01-01",
		},
		{ type: "company", key: "lolol1:xxx", properties: { industry: "negative" }, at: "2025-01-01" },
	];

	it("is its revenue events', and the MRR of each person with one in it (test_get_mrr_via_lazy_join_for_events)", async () => {
		const d = await deployment({
			revenue: {
				events: [
					{
						...CENTS.events[0],
						subscription_property: "subscription_id",
						subscription_dropoff_mode: "after_dropoff_period",
					},
				],
			},
			events: GROUPED,
			groups: GROUPS,
			groupTypes: ["organization", "company"],
			persons: [personOf("p1")],
		});
		const rows = await d.rows(
			"SELECT type, key, CAST(revenue AS VARCHAR) AS revenue, CAST(mrr AS VARCHAR) AS mrr FROM groups ORDER BY type, key",
		);
		expect(rows.map((row) => [row.type, row.key, plain(row.revenue), plain(row.mrr)])).toEqual([
			["company", "lolol1:xxx", "225", "257.23"],
			// PostHog's case: 250.42 and 100, and the person's whole MRR, 125 + 100 + 32.23.
			["organization", "lolol0:xxx", "350.42", "257.23"],
			["organization", "lolol1:xxx2", "32.23", "257.23"],
		]);
	});

	it("filters by a group's revenue", async () => {
		const d = await deployment({
			revenue: CENTS,
			events: GROUPED,
			groups: GROUPS,
			groupTypes: ["organization", "company"],
			persons: [personOf("p1")],
		});
		const answer = await d.call("POST", "/v0/query", {
			kind: "trend",
			window: { from: "2025-05-01", to: "2025-06-01" },
			interval: "total",
			series: [{ event: "purchase", math: "total" }],
			breakdowns: [{ type: "group", group_type_index: 0, property: "$virt_revenue" }],
		});
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		const series = (answer.body.results as Json).series as Array<Json>;
		expect(series.map((line) => [line.breakdown, line.total])).toEqual([
			[["350.42"], 2],
			[["32.23"], 1],
			[[null], 1],
		]);
	});
});

describe.skipIf(!hasIceberg)("a source's revenue config", () => {
	it("is on for Stripe until turned off, and answers the source whole", async () => {
		const d = await deployment({ tables: { Invoice: true, Charge: true }, base: "USD" });
		expect(
			(await d.call("GET", "/v0/external_data_sources/src-1")).body.revenue_analytics_config,
		).toEqual({
			enabled: true,
			include_invoiceless_charges: true,
		});
		const invoiceless = `SELECT id FROM ${VIEW}.revenue_item_revenue_view WHERE invoice_id IS NULL ORDER BY id`;
		// ch_22 is cus_1's charge with no invoice; ch_11 has none either, but is pending.
		expect(await d.rows(invoiceless)).toEqual([{ id: "ch_22" }]);
		const off = await d.call("PATCH", "/v0/external_data_sources/src-1/revenue_analytics_config", {
			include_invoiceless_charges: false,
		});
		expect(off.body.revenue_analytics_config).toEqual({
			enabled: true,
			include_invoiceless_charges: false,
		});
		expect(await d.rows(invoiceless)).toEqual([]);
	});

	it("drops an Invoice table's lines with its data", async () => {
		const d = await deployment({ tables: { Invoice: true, Charge: true } });
		const deleted = await d.call("DELETE", "/v0/external_data_schemas/sch_invoice/delete_data");
		expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
		expect(d.dropped).toEqual([
			"posthog_teststripe_invoice_sch_invoice",
			"posthog_teststripe_invoice__revenue_lines_sch_invoice",
		]);
	});

	it("refuses what is no boolean, in DRF's words", async () => {
		const d = await deployment();
		const refused = await d.call(
			"PATCH",
			"/v0/external_data_sources/src-1/revenue_analytics_config",
			{
				enabled: "maybe",
			},
		);
		expect(refused).toMatchObject({
			status: 400,
			body: { code: "invalid", detail: "Must be a valid boolean.", attr: "enabled" },
		});
	});
});

describe.skipIf(!hasIceberg)("the revenue settings", () => {
	const PURCHASE = { event: "purchase", revenue_property: "revenue" };

	it("are PostHog's defaults until set: dollars, no events", async () => {
		const d = await deployment({ rates: false });
		const got = await d.call("GET", "/v0/project/settings");
		expect(got.body).toMatchObject({
			base_currency: "USD",
			revenue_analytics: { filter_test_accounts: false, events: [] },
		});
	});

	it("keep an event with PostHog's defaults filled in, an empty property none", async () => {
		const d = await deployment({ rates: false });
		const set = await d.call("PATCH", "/v0/project/settings", {
			base_currency: "EUR",
			revenue_analytics: { events: [{ ...PURCHASE, product_property: "" }] },
		});
		expect(set.status, JSON.stringify(set.body)).toBe(200);
		expect(set.body).toMatchObject({
			base_currency: "EUR",
			revenue_analytics: {
				filter_test_accounts: false,
				events: [
					{
						event: "purchase",
						revenue_property: "revenue",
						currency: { static: "USD" },
						currency_aware_decimal: false,
						product_property: null,
						coupon_property: null,
						subscription_property: null,
						subscription_dropoff_days: 45,
						subscription_dropoff_mode: "last_event",
					},
				],
			},
		});
	});

	it("replace each of revenue analytics' fields sent, keeping the other, as PostHog's merge does", async () => {
		const d = await deployment({ rates: false });
		await d.call("PATCH", "/v0/project/settings", {
			revenue_analytics: { events: [{ ...PURCHASE, currency: { property: "currency" } }] },
		});
		await d.call("PATCH", "/v0/project/settings", {
			revenue_analytics: { filter_test_accounts: true },
		});
		const got = (await d.call("GET", "/v0/project/settings")).body.revenue_analytics as Json;
		expect(got.filter_test_accounts).toBe(true);
		expect(got.events).toMatchObject([{ event: "purchase", currency: { property: "currency" } }]);
	});

	it.each([
		[{ base_currency: "XYZ" }, "base_currency"],
		[{ revenue_analytics: { events: [PURCHASE, PURCHASE] } }, "revenue_analytics.events[1].event"],
		[
			{ revenue_analytics: { events: [{ ...PURCHASE, revenue_property: "" }] } },
			"revenue_analytics.events[0].revenue_property",
		],
		[
			{
				revenue_analytics: {
					events: [{ ...PURCHASE, currency: { property: "c", static: "EUR" } }],
				},
			},
			"revenue_analytics.events[0].currency",
		],
		[
			{ revenue_analytics: { events: [{ ...PURCHASE, currency: {} }] } },
			"revenue_analytics.events[0].currency",
		],
		[
			{ revenue_analytics: { events: [{ ...PURCHASE, subscription_dropoff_days: 2.5 }] } },
			"revenue_analytics.events[0].subscription_dropoff_days",
		],
		[{ revenue_analytics: { goals: [] } }, "revenue_analytics.goals"],
		[{ revenue_analytics: { base_currency: "EUR" } }, "revenue_analytics.base_currency"],
	])("refuse %j, at %s", async (body, attr) => {
		const d = await deployment({ rates: false });
		const refused = await d.call("PATCH", "/v0/project/settings", body);
		expect(refused.status, JSON.stringify(refused.body)).toBe(400);
		expect(refused.body.attr).toBe(attr);
	});
});

describe.skipIf(!hasIceberg)(
	"a trend of revenue, converted (math_property_revenue_currency)",
	() => {
		/** PostHog's `test_get_revenue_for_events` purchases, a day before its query. */
		const PURCHASES: Made[] = [
			{ person: "p1", event: "$pageview", at: "2025-05-29" },
			{ person: "p1", event: "purchase", at: "2025-05-29", properties: { revenue: 10000 } },
			{ person: "p1", event: "purchase", at: "2025-05-29", properties: { revenue: 25042 } },
		];
		const trend = (series: Json, extra: Json = {}) => ({
			kind: "trend",
			window: { from: "2025-05-01", to: "2025-05-31" },
			interval: "total",
			series: [{ event: "purchase", math: "sum", math_property: "revenue", ...series }],
			...extra,
		});
		const total = async (d: Awaited<ReturnType<typeof deployment>>, question: Json) => {
			const answer = await d.call("POST", "/v0/query", question);
			expect(answer.status, JSON.stringify(answer.body)).toBe(200);
			return ((answer.body.results as Json).series as Json[])[0] as Json;
		};

		it("keeps amounts already in the base currency, and says it", async () => {
			const d = await deployment({ events: PURCHASES, base: "USD" });
			const line = await total(d, trend({ math_property_revenue_currency: { static: "USD" } }));
			expect(line).toMatchObject({ currency: "USD", total: 35042 });
		});

		it("converts each amount at its day's rate, the last day's after the rates end", async () => {
			const d = await deployment({ events: PURCHASES, base: "EUR" });
			const line = await total(d, trend({ math_property_revenue_currency: { static: "USD" } }));
			// 35,042 dollars at 2024-12-31's 0.9621 euros a dollar.
			expect(line).toMatchObject({ currency: "EUR", total: 33713.9082 });
		});

		it("reads each event's currency from a property, upper-cased, where PostHog's trends would not", async () => {
			const d = await deployment({
				events: [
					{
						person: "p1",
						event: "purchase",
						at: "2025-05-29",
						properties: { revenue: 100, currency: "usd" },
					},
					{
						person: "p1",
						event: "purchase",
						at: "2025-05-29",
						properties: { revenue: 9764, currency: "JPY" },
					},
					// No currency: 0, as PostHog's `convertCurrency` converts a null one.
					{ person: "p1", event: "purchase", at: "2025-05-29", properties: { revenue: 5 } },
					// No number: left out, as a property math leaves it.
					{
						person: "p1",
						event: "purchase",
						at: "2025-05-29",
						properties: { revenue: "a lot", currency: "USD" },
					},
				],
				base: "GBP",
			});
			const line = await total(
				d,
				trend({ math_property_revenue_currency: { property: "currency" } }),
			);
			// 100 × 0.7970 = 79.70, and 9764 yen = 49.6768159988 pounds.
			expect(line.total).toBeCloseTo(129.3768159988, 9);
			const max = await total(
				d,
				trend({ math: "max", math_property_revenue_currency: { property: "currency" } }),
			);
			expect(max.total).toBeCloseTo(79.7, 9);
		});

		it("counts by period, each period's sum converted", async () => {
			const d = await deployment({ events: PURCHASES, base: "EUR" });
			const answer = await d.call(
				"POST",
				"/v0/query",
				trend(
					{ math_property_revenue_currency: { static: "USD" } },
					{ interval: "day", window: { from: "2025-05-28", to: "2025-05-30" } },
				),
			);
			expect(answer.status, JSON.stringify(answer.body)).toBe(200);
			expect(((answer.body.results as Json).series as Json[])[0]).toMatchObject({
				values: [0, 33713.9082, 0],
			});
		});

		it.each([
			[{ math: "median" }, "series[0].math_property_revenue_currency"],
			[{ math: "total", math_property: undefined }, "series[0].math_property_revenue_currency"],
			[{ math_property_type: "person_properties" }, "series[0].math_property_revenue_currency"],
			[{ math_property_revenue_currency: {} }, "series[0].math_property_revenue_currency"],
			[
				{ math_property_revenue_currency: { property: "c", static: "EUR" } },
				"series[0].math_property_revenue_currency",
			],
			[
				{ math_property_revenue_currency: { static: "XYZ" } },
				"series[0].math_property_revenue_currency.static",
			],
		])("refuses %j, at %s", async (series, attr) => {
			const d = await deployment({ events: PURCHASES });
			const refused = await d.call(
				"POST",
				"/v0/query",
				trend({ math_property_revenue_currency: { static: "USD" }, ...series }),
			);
			expect(refused.status, JSON.stringify(refused.body)).toBe(400);
			expect(refused.body.attr).toBe(attr);
		});

		it("is refused with a box plot, which reads no amounts", async () => {
			const d = await deployment({ events: PURCHASES });
			const refused = await d.call(
				"POST",
				"/v0/query",
				trend(
					{ math_property_revenue_currency: { static: "USD" } },
					{ interval: "day", display: "box_plot" },
				),
			);
			expect(refused).toMatchObject({
				status: 400,
				body: { attr: "series[0].math_property_revenue_currency" },
			});
		});

		it("is refused where the rates are not loaded", async () => {
			const d = await deployment({ events: PURCHASES, rates: false });
			const refused = await d.call(
				"POST",
				"/v0/query",
				trend({ math_property_revenue_currency: { static: "USD" } }),
			);
			expect(refused).toMatchObject({ status: 404, body: { code: "not_configured" } });
		});
	},
);

describe("the exchange rates' refresh", () => {
	it("is the imports object's, which says what it lacks without the catalog", async () => {
		const d = await deployment({ rates: false });
		expect(await d.object.refreshRates("test")).toEqual({
			through: null,
			status: "failed",
			error:
				"exchange rates are written to the catalog: set TABLES, R2_CATALOG_TOKEN, R2_SQL_ACCOUNT_ID and R2_SQL_BUCKET",
		});
		expect(await d.store.ratesMeta()).toMatchObject({ through: null });
	});
});

describe("PostHog's revenue dashboard's questions", () => {
	it.each([
		"RevenueAnalyticsGrossRevenueQuery",
		"RevenueAnalyticsMetricsQuery",
		"RevenueAnalyticsMRRQuery",
		"RevenueAnalyticsOverviewQuery",
		"RevenueAnalyticsTopCustomersQuery",
		"RevenueExampleEventsQuery",
		"RevenueExampleDataWarehouseTablesQuery",
		"revenue",
	])("are refused by name: %s", async (kind) => {
		const response = await handleApi(
			new Request("https://example.com/v0/query", {
				method: "POST",
				headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
				body: JSON.stringify({ kind }),
			}),
			ENV,
			{ tokens: new MemoryTokenStore(), engine: { run: async () => ({ rows: [] }) } },
		);
		const body = (await response?.json()) as Json;
		expect(response?.status).toBe(400);
		expect(body).toMatchObject({ attr: "kind" });
		expect(String(body.detail)).toMatch(/revenue views/);
	});
});

describe.skipIf(!hasIceberg || !hasUv())("the views in DataFusion, Basin SQL's engine", () => {
	/** Each table as DataFusion takes it, read back from its Iceberg files, named as SQL names it with `__` for `.`. */
	function fusionTables(roots: Map<string, string>): Record<string, FusionTable> {
		const types: Record<string, FusionTable["columns"][string]> = {
			VARCHAR: "string",
			BIGINT: "int",
			INTEGER: "int",
			BOOLEAN: "bool",
			DOUBLE: "double",
		};
		const tables: Record<string, FusionTable> = {};
		for (const [name, root] of roots) {
			const described = duckRows(`DESCRIBE SELECT * FROM ${scanSql(root)}`);
			const columns = Object.fromEntries(
				described.map((row) => [
					String(row.column_name),
					types[String(row.column_type)] ?? "string",
				]),
			);
			// The rates the cases read: the CSV's last day, which every day of 2025 reads.
			const where = name.startsWith("exchange_rate") ? " WHERE date >= '2024-12-31'" : "";
			tables[`warehouse__${name}`] = {
				columns,
				rows: duckRows(`SELECT * FROM ${scanSql(root)}${where}`),
			};
		}
		return tables;
	}
	/** A table of the made fixture's, the project's, as SQL's guard reads it. */
	const ofProject = (table: FusionTable): FusionTable => ({
		columns: { ...table.columns, project_id: "string" },
		rows: table.rows.map((row) => ({ ...row, project_id: "test" })),
	});
	const inFusion = async (
		d: Awaited<ReturnType<typeof deployment>>,
		base: "GBP",
		query: string,
	) => {
		const views = await sqlViews(d.warehouse, { base: async () => base, zone: "UTC", now: d.now });
		const compiled = compileSql(
			{ query, project_id: "test", views, limit: 1000 },
			{ dialect: "r2sql" },
		);
		return datafusionWith(
			compiled.sql.replaceAll("warehouse.", "warehouse__"),
			fusionTables(d.roots),
		);
	};

	it("answers PostHog's MRR exactly (test_query_output_data_warehouse_tables)", async () => {
		const d = await deployment({
			tables: { Invoice: true, Charge: true, Subscription: true },
			now: "2025-05-31T00:00:00Z",
		});
		const rows = await inFusion(
			d,
			"GBP",
			`SELECT customer_id, CAST(mrr AS VARCHAR) AS mrr FROM ${VIEW}.mrr_revenue_view ORDER BY customer_id`,
		);
		expect(rows.map((row) => [row.customer_id, plain(row.mrr)])).toEqual([
			["cus_1", "22.9631447238"],
			["cus_2", "40.8052916666"],
			["cus_3", "1546.59444"],
			["cus_4", "0"],
			["cus_5", "0"],
			["cus_6", "0"],
		]);
	});

	it("answers an event's MRR exactly (test_query_output_events)", async () => {
		const d = await deployment({ now: "2025-05-31T00:00:00Z" });
		const views = await sqlViews(d.warehouse, {
			base: async () => "GBP",
			zone: "UTC",
			now: d.now,
			events: async () => ({
				events: [
					{
						...(PURCHASE.events[0] as Omit<RevenueEvent, "currency_aware_decimal" | "currency">),
						currency: { property: "currency" },
						currency_aware_decimal: false,
					},
				],
				test: null,
				groupTypes: [],
			}),
		});
		const compiled = compileSql(
			{
				query:
					"SELECT customer_id, subscription_id, CAST(mrr AS VARCHAR) AS mrr FROM revenue_analytics.events.purchase.mrr_events_revenue_view ORDER BY subscription_id",
				project_id: "test",
				views,
			},
			{ dialect: "r2sql", catalog: LOCAL_CATALOG },
		);
		const made = madeFusionTables(PURCHASES);
		const events = made.events as FusionTable;
		const rows = datafusionWith(compiled.sql.replaceAll("warehouse.", "warehouse__"), {
			...fusionTables(d.roots),
			...made,
			person_overrides: ofProject(made.person_overrides as FusionTable),
			// Each row its own project's: another's shares the table, and no read counts it.
			events,
		});
		expect(rows.map((row) => [row.customer_id, row.subscription_id, plain(row.mrr)])).toEqual([
			["p-p1", "sub_1", "19.925"],
			["p-p2", "sub_2", "5.5629321819"],
		]);
	});

	it("answers a person's revenue and MRR exactly (test_query_revenue_analytics_table_events)", async () => {
		const reads: RevenueReads = {
			events: [
				{
					event: "purchase",
					revenue_property: "revenue",
					currency: { static: "USD" },
					currency_aware_decimal: true,
					product_property: null,
					coupon_property: null,
					subscription_property: "subscription_id",
					subscription_dropoff_days: 45,
					subscription_dropoff_mode: "after_dropoff_period",
				},
			],
			options: {
				base: "USD",
				zone: "UTC",
				now: new Date("2025-05-30T00:00:00Z"),
				rates: null,
				test: null,
				groupTypes: [],
			},
			until: null,
			sources: [],
			views: [],
		};
		const compiled = compileSql(
			{
				query:
					"SELECT id, CAST(revenue AS VARCHAR) AS revenue, CAST(mrr AS VARCHAR) AS mrr FROM persons",
				project_id: "test",
				revenue: reads,
			},
			{ dialect: "r2sql", catalog: LOCAL_CATALOG },
		);
		const made = madeFusionTables(SUBSCRIBED);
		const events = made.events as FusionTable;
		const rows = datafusionWith(compiled.sql, {
			...made,
			person_overrides: ofProject(made.person_overrides as FusionTable),
			// Each row its own project's: another's shares the table, and no read counts it.
			events: {
				columns: { ...events.columns, ingested_at: "timestamp" },
				rows: events.rows.map((row) => ({ ...row, ingested_at: row.__ingest_ts })),
			},
			persons: {
				columns: {
					project_id: "string",
					id: "string",
					key: "string",
					created_at: "timestamp",
					properties: "string",
					is_identified: "bool",
					last_seen_at: "timestamp",
					is_deleted: "bool",
					version: "int",
				},
				rows: [
					{
						project_id: "test",
						id: "p-p1",
						key: "p1",
						created_at: "2020-01-01 00:00:00",
						properties: "{}",
						is_identified: true,
						last_seen_at: null,
						is_deleted: false,
						version: 0,
					},
				],
			},
		});
		expect(rows.map((row) => [row.id, plain(row.revenue), plain(row.mrr)])).toEqual([
			["p-p1", "350.84", "250.42"],
		]);
	});

	it("answers each customer's revenue exactly", async () => {
		const d = await deployment({ tables: { Invoice: true, Customer: true } });
		const rows = await inFusion(
			d,
			"GBP",
			`SELECT customer_id, CAST(sum(amount) AS VARCHAR) AS revenue FROM ${VIEW}.revenue_item_revenue_view GROUP BY customer_id ORDER BY customer_id`,
		);
		expect(rows.map((row) => [row.customer_id, plain(row.revenue)])).toEqual([
			["cus_1", "283.8496260553"],
			["cus_2", "482.2158673452"],
			["cus_3", "4161.34422"],
			["cus_4", "254.12345"],
			["cus_5", "1494.0562"],
			["cus_6", "2796.37014"],
		]);
	});

	it("answers whose person a customer is as DuckDB does", async () => {
		const d = await deployment({
			tables: { Invoice: true, Customer: true, Subscription: true, Charge: true },
		});
		const query = `SELECT id, posthog_person_distinct_id AS person, posthog_person_distinct_id_source AS source, cohort, country FROM ${VIEW}.customer_revenue_view ORDER BY id`;
		const fusion = await inFusion(d, "GBP", query);
		expect(fusion).toEqual(await d.rows(query));
		expect(fusion.map((row) => row.source)).toEqual([
			"customer",
			"subscription::sub_2",
			"charge::ch_3",
			null,
			"charge::ch_15",
			null,
		]);
	});
});
