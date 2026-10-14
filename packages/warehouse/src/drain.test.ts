/**
 * Webhook tables' drains (API.md §5.27), over a stand-in Stripe whose reads
 * answer what it has now, an in-memory catalog, and DuckDB's `iceberg_scan`
 * reading back what was written, deletes applied.
 *
 * PostHog's end-to-end webhook tests (`tests/e2e/test_end_to_end.py` at
 * `938cae8f0d`: `test_stripe_webhook_s3_charges`, `test_stripe_webhook_consumer_e2e`)
 * become one case: a first sync of one charge, a delivery for another, a
 * drain giving both, and nothing pending after.
 *
 * The rest is plovent's own, as the rule a row is the newest read of its
 * object asks: every order of an invoice's, a customer's and a
 * subscription's deliveries, with duplicates, Stripe's "two Event objects"
 * and a late retry, drained as they come or several at once, and again with
 * the table read whole somewhere between, ending in the same rows and lines;
 * a delivery between a drain's read and its commit kept for the next; a full
 * read settling what was delivered before it began; deletes and what a
 * table lists; an invoice's 25 lines; and the guards — one commit a table a
 * drain, no drain with nothing pending, one drain a source, 20 reads a second.
 *
 * Time is a test clock: a read's pause waits its turn among the others, the
 * clock moved to each in order, so the reads' times are the pacer's slots.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RestCatalog } from "@plovent/iceberg";
import { afterAll, describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { MemoryCatalog, MemoryStore } from "../../iceberg/src/testing.ts";
import { duckRows, hasIceberg, scanSql, tablesOnDisk } from "./iceberg.fixture.ts";
import { stripeKit } from "./kits.ts";
import { type SyncParams, Warehouse } from "./object.ts";
import { schema, source } from "./records.fixture.ts";
import type { WarehouseSchema, WarehouseSource, WarehouseTable } from "./records.ts";
import { retrieveStripeObjects } from "./stripe-read.ts";
import { fakeStripe } from "./stripe-webhook.fixture.ts";
import { runSync, type SyncDeps, type SyncSteps } from "./sync.ts";

const work = mkdtempSync(join(tmpdir(), "warehouse-drain-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const AT = Date.parse("2026-10-03T12:00:00Z");
const HOUR = 3_600_000;

/**
 * A test clock: `sleep` waits its turn, and `settle` moves the clock to each
 * waiting deadline in order, letting everything else run between, until
 * what it awaits is done.
 */
function testClock(start = AT) {
	let now = start;
	const timers: Array<{ at: number; resolve: () => void }> = [];
	return {
		now: () => now,
		advance: (ms: number) => void (now += ms),
		sleep: (ms: number) => new Promise<void>((resolve) => timers.push({ at: now + ms, resolve })),
		async settle<T>(promise: Promise<T>): Promise<T> {
			const state = { done: false };
			const finished = promise.finally(() => {
				state.done = true;
			});
			// Unhandled until awaited below: a rejection is the caller's.
			finished.catch(() => {});
			while (!state.done) {
				await new Promise((resolve) => setImmediate(resolve));
				if (state.done || timers.length === 0) continue;
				timers.sort((a, b) => a.at - b.at);
				const next = timers.shift() as { at: number; resolve: () => void };
				now = Math.max(now, next.at);
				next.resolve();
			}
			return finished;
		},
	};
}

type Tables = Array<[id: string, name: string]>;

/** A project whose source has a webhook, its tables syncing by it, over a stand-in Stripe. */
function project(tables: Tables, fields: Partial<WarehouseSchema> = {}) {
	const clock = testClock();
	const stripe = fakeStripe(clock);
	const store = new MemoryStore();
	const memory = new MemoryCatalog({}, store);
	const catalog = new RestCatalog({
		endpoint: "https://catalog.example/a/b",
		warehouse: "a_b",
		token: "t",
		fetch: memory.fetch,
	});
	const started: SyncParams[] = [];
	let n = 0;
	const warehouse = new Warehouse(
		nodeSql(),
		"p",
		{ start: async (params) => void started.push(params), stop: async () => {} },
		clock.now,
		() => `id-${String(++n).padStart(4, "0")}`,
	);
	warehouse.state.putSource(
		source({
			job_inputs: { auth_method: { selection: "api_key" }, stripe_account_id: null },
			webhook: {
				url: "https://plovent.example/v0/webhooks/stripe/src-1",
				endpoint_id: "we_1",
				sealed_secrets: null,
				attempts: 1,
				created_at: AT,
				updated_at: AT,
			},
		}),
	);
	for (const [id, name] of tables) {
		warehouse.state.putSchema(
			schema({
				id,
				name,
				sync_type: "webhook",
				sync_type_config: {},
				sync_frequency_interval: 3600,
				sync_time_of_day: null,
				...fields,
			}),
		);
	}
	const credentials = { auth_method: { stripe_secret_key: "rk_test_123" } };
	const kit = stripeKit({ fetch: stripe.fetch });
	const deps: SyncDeps = {
		object: {
			startJob: async (jobId) => warehouse.startJob(jobId),
			committed: async (jobId, batch) => warehouse.committed(jobId, structuredClone(batch)),
			finishJob: async (jobId, outcome) => warehouse.finishJob(jobId, outcome),
			logJob: async (jobId, level, message) => {
				const job = warehouse.state.job(jobId);
				if (job) warehouse.log(job, level, message);
			},
			claimPending: async (jobId, after, limit) => warehouse.claimPending(jobId, after, limit),
		},
		credentials: async () => structuredClone(credentials),
		// The full read: Stripe's list, as a sync reads it.
		reader: (one) => kit.reader(one),
		// The drain's reads back, at the test clock's pace.
		retriever: () => async (request) =>
			retrieveStripeObjects(
				{
					credentials: { stripe_secret_key: "rk_test_123", stripe_account_id: null },
					endpoint: request.schema.name as never,
					ids: request.ids,
				},
				{ fetch: stripe.fetch, now: clock.now, sleep: clock.sleep },
			),
		classify: (_source, error) =>
			String(error).includes("Invalid API Key")
				? { retryable: false, userMessage: "Your API key does not have permissions" }
				: { retryable: true, userMessage: null },
		target: () => ({ catalog, store, namespace: "warehouse" }),
	};
	/** Each step run once, and after it what a test hooks there. */
	const hooks = new Map<string, () => Promise<void> | void>();
	const steps: SyncSteps = {
		do: async (name, run) => {
			const result = await run();
			await hooks.get(name)?.();
			return result;
		},
	};
	const runParams = (params: SyncParams) => clock.settle(runSync(steps, deps, params));
	/** A run of the table now, as the object starts one, run through; null where none starts. */
	const run = async (schemaId: string) => {
		const job = await warehouse.startSync(schemaId, { by: null });
		if (!job || job.status !== "Running") return job;
		await runParams({ project: "p", sourceId: "src-1", schemaId, jobId: job.id });
		return warehouse.state.job(job.id);
	};
	/** The table read whole again, as `/resync` asks. */
	const resync = async (schemaId: string) => {
		const current = warehouse.state.schema(schemaId) as WarehouseSchema;
		warehouse.state.putSchema({
			...current,
			sync_type_config: { ...current.sync_type_config, reset_pipeline: true },
		});
		return run(schemaId);
	};
	/** The object's alarm: every run it starts, run through. */
	const tick = async () => {
		started.length = 0;
		await warehouse.tick();
		const ran = [...started];
		for (const params of ran) await runParams(params);
		return ran;
	};
	const deliver = (objectType: string, objectId: string) =>
		warehouse.recordDelivery("src-1", objectType, objectId);
	const pending = (schemaId: string) =>
		warehouse.state.claimPending(schemaId, null, 10_000).map((one) => one.object_id);
	return {
		clock,
		stripe,
		store,
		memory,
		warehouse,
		hooks,
		run,
		resync,
		tick,
		deliver,
		pending,
		started,
	};
}

type Project = ReturnType<typeof project>;

/** The tables on disk, by name, for DuckDB to read. */
const onDisk = (p: Project) => tablesOnDisk(p.memory, p.store, join(work, crypto.randomUUID()));

/** A table's rows, these columns, ordered by id; none where it was never made. */
function rows(p: Project, table: string, columns = "id"): Array<Record<string, unknown>> {
	const root = onDisk(p).get(table);
	if (!root) return [];
	return duckRows(`SELECT ${columns} FROM ${scanSql(root)} ORDER BY id`);
}

/**
 * DuckDB's rows for a UNION ALL of many tables, its optimizer off: its
 * Iceberg reader estimates a table's rows as its records less its equality
 * deletes, which removals make negative, and a union's plan trips on it
 * ("Information loss on integer cast"). One table at a time reads right.
 */
function duckUnion(sql: string): Array<Record<string, unknown>> {
	let out: string;
	try {
		out = execFileSync(
			"duckdb",
			["-json", "-c", `LOAD iceberg; SET TimeZone = 'UTC'; PRAGMA disable_optimizer; ${sql}`],
			{ encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] },
		)
			.trim()
			.replace(/^\[\]\s*/, "");
	} catch (error) {
		const failed = error as { stderr?: string; status?: number | null; signal?: string | null };
		throw new Error(
			`DuckDB refused the union: status ${failed.status ?? "none"} signal ${failed.signal ?? "none"} ${(failed.stderr ?? "").slice(0, 1500)}`,
			{ cause: error },
		);
	}
	return out === "" ? [] : (JSON.parse(out) as Array<Record<string, unknown>>);
}

/** An Invoice table's lines, each invoice's count and whether they read as paid. */
function lineSummary(p: Project, table: string): Array<Record<string, unknown>> {
	const root = onDisk(p).get(table);
	if (!root) return [];
	return duckRows(
		`SELECT invoice_id, count(*) AS n, bool_and(paid) AS paid FROM ${scanSql(root)} GROUP BY invoice_id ORDER BY invoice_id`,
	);
}

// ---- Stripe's objects --------------------------------------------------------

const CREATED = 1_759_300_000;

const charge = (id: string, fields: Record<string, unknown> = {}) => ({
	id,
	object: "charge",
	amount: 1099,
	currency: "usd",
	status: "succeeded",
	created: CREATED,
	metadata: {},
	...fields,
});

const line = (id: string, amount = 1000) => ({
	id,
	object: "line_item",
	amount,
	currency: "usd",
	discount_amounts: [],
	period: { start: 1_759_276_800, end: 1_761_955_200 },
	price: { id: "price_1", product: "prod_1" },
});

const invoice = (id: string, status: string, lines = [line(`il_${id}_1`), line(`il_${id}_2`)]) => ({
	id,
	object: "invoice",
	status,
	paid: status === "paid",
	customer: "cus_1",
	subscription: "sub_1",
	currency: "usd",
	created: CREATED,
	lines: { object: "list", data: lines, has_more: false },
});

const customer = (id: string, email: string) => ({
	id,
	object: "customer",
	email,
	created: CREATED,
	metadata: {},
});

const subscription = (id: string, status: string) => ({
	id,
	object: "subscription",
	status,
	customer: "cus_1",
	created: CREATED,
	items: { object: "list", data: [{ id: "si_1", price: { id: "price_1" } }] },
	discounts: [],
});

describe("a delivery read back (test_stripe_webhook_s3_charges, test_stripe_webhook_consumer_e2e)", () => {
	it.skipIf(!hasIceberg)(
		"first sync 1 charge, a delivery for another, a drain gives both",
		async () => {
			const p = project([["sch-ch", "Charge"]]);
			p.stripe.put("/v1/charges/ch_1", charge("ch_1"));
			const first = await p.run("sch-ch");
			expect(first).toMatchObject({ status: "Completed", rows_synced: 1 });
			expect(first?.drain).toBeUndefined();
			expect(rows(p, "stripe_charge_sch_ch")).toEqual([{ id: "ch_1" }]);
			// PostHog's fixture event: `charge.refunded` for `ch_abc123`.
			p.stripe.put(
				"/v1/charges/ch_abc123",
				charge("ch_abc123", { amount: 5000, amount_refunded: 5000, refunded: true }),
			);
			expect(p.deliver("charge", "ch_abc123")).toEqual({ tables: 1 });
			p.clock.advance(HOUR);
			const drained = await p.run("sch-ch");
			expect(drained).toMatchObject({ status: "Completed", drain: true, rows_synced: 1 });
			expect(rows(p, "stripe_charge_sch_ch", "id, amount, refunded")).toEqual([
				{ id: "ch_1", amount: 1099, refunded: null },
				{ id: "ch_abc123", amount: 5000, refunded: true },
			]);
			expect(p.pending("sch-ch")).toEqual([]);
			expect(p.warehouse.state.logs("sch-ch", { limit: 10, after: 0 })).toContainEqual(
				expect.objectContaining({
					level: "INFO",
					message: "Applied 1 changes from Stripe webhooks: 1 updated, 0 removed",
				}),
			);
			// The read went to Stripe for the object, not the event: its id, at its path.
			expect(p.stripe.asked("GET", /^\/v1\/charges\/ch_abc123$/)).toHaveLength(1);
		},
	);
});

// ---- Any order, any number of times ---------------------------------------------

/** One object's story at Stripe: its states in turn, and the deliveries, each after the change it reports. */
interface Story {
	table: [id: string, name: string];
	iceberg: string;
	objectType: string;
	objectId: string;
	path: string;
	/** Stripe's object after each change; null once it is gone (404). */
	states: Array<Record<string, unknown> | null>;
	/** Each delivery: what it is, and the change (1-based) it follows. */
	deliveries: Array<{ label: string; after: number }>;
	columns: string;
}

const STORIES: Story[] = [
	{
		table: ["sch-inv", "Invoice"],
		iceberg: "stripe_invoice_sch_inv",
		objectType: "invoice",
		objectId: "in_1",
		path: "/v1/invoices/in_1",
		states: [invoice("in_1", "draft"), invoice("in_1", "open"), invoice("in_1", "paid")],
		deliveries: [
			{ label: "invoice.created", after: 1 },
			{ label: "invoice.finalized", after: 2 },
			// Stripe's "two separate Event objects" for one change.
			{ label: "invoice.finalized (its twin)", after: 2 },
			{ label: "invoice.paid", after: 3 },
			// A late retry of the first.
			{ label: "invoice.created (retried)", after: 1 },
		],
		columns: "id, status, paid",
	},
	{
		table: ["sch-cus", "Customer"],
		iceberg: "stripe_customer_sch_cus",
		objectType: "customer",
		objectId: "cus_1",
		path: "/v1/customers/cus_1",
		states: [
			customer("cus_1", "a@example.com"),
			customer("cus_1", "b@example.com"),
			{ id: "cus_1", object: "customer", deleted: true },
		],
		deliveries: [
			{ label: "customer.created", after: 1 },
			{ label: "customer.updated", after: 2 },
			{ label: "customer.deleted", after: 3 },
			{ label: "customer.created (again)", after: 1 },
		],
		columns: "id, email",
	},
	{
		table: ["sch-sub", "Subscription"],
		iceberg: "stripe_subscription_sch_sub",
		objectType: "subscription",
		objectId: "sub_1",
		path: "/v1/subscriptions/sub_1",
		states: [subscription("sub_1", "active"), subscription("sub_1", "canceled")],
		deliveries: [
			{ label: "customer.subscription.created", after: 1 },
			{ label: "customer.subscription.deleted", after: 2 },
			{ label: "customer.subscription.created (again)", after: 1 },
		],
		columns: "id, status",
	},
];

/** Rows in the order of their ids, as text. */
const byId = (a: Record<string, unknown>, b: Record<string, unknown>) =>
	JSON.stringify(a.id).localeCompare(JSON.stringify(b.id));

function permutations<T>(items: readonly T[]): T[][] {
	if (items.length <= 1) return [[...items]];
	return items.flatMap((item, index) =>
		permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [
			item,
			...rest,
		]),
	);
}

/**
 * One order of a story's deliveries: Stripe changes as late as the next
 * delivery allows, each delivery drained at once or with the next, and the
 * table read whole before the delivery `fullReadAt` names, where it names one.
 */
async function play(
	story: Story,
	order: Story["deliveries"],
	variant: { drainEach: boolean; fullReadAt: number | null },
) {
	const p = project([story.table], { sync_type_config: {} });
	const [schemaId] = story.table;
	// Its first read: Stripe has nothing yet.
	await p.run(schemaId);
	let reached = 0;
	for (const [index, delivery] of order.entries()) {
		if (variant.fullReadAt === index) {
			p.clock.advance(1000);
			const read = await p.resync(schemaId);
			expect(read?.status).toBe("Completed");
		}
		while (reached < delivery.after) {
			const state = story.states[reached] ?? null;
			if (state === null) p.stripe.remove(story.path);
			else p.stripe.put(story.path, state);
			reached += 1;
		}
		p.clock.advance(1000);
		expect(p.deliver(story.objectType, story.objectId)).toEqual({ tables: 1 });
		if (variant.drainEach || index % 2 === 1) await p.run(schemaId);
	}
	p.clock.advance(1000);
	await p.run(schemaId);
	expect(p.pending(schemaId)).toEqual([]);
	return p;
}

describe("every order of the deliveries ends in the same rows and lines", () => {
	for (const story of STORIES) {
		it.skipIf(!hasIceberg)(
			`${story.table[1]}: ${story.deliveries.length} deliveries in every order, drained as they come or two at a time, and with a full read between`,
			async () => {
				const orders = permutations(story.deliveries);
				const played: Array<{ label: string; p: Project }> = [];
				for (const [k, order] of orders.entries()) {
					const label = order.map((one) => one.label).join(" → ");
					played.push({
						label,
						p: await play(story, order, { drainEach: k % 2 === 0, fullReadAt: null }),
					});
					played.push({
						label: `${label}, read whole before #${k % order.length}`,
						p: await play(story, order, {
							drainEach: k % 2 === 1,
							fullReadAt: k % order.length,
						}),
					});
				}
				// Every table as each order left it, read in one go.
				const scans = played.flatMap(({ p }, index) => {
					const roots = onDisk(p);
					const root = roots.get(story.iceberg);
					const lines = roots.get(
						`stripe_invoice__revenue_lines_${story.table[0].replaceAll("-", "_")}`,
					);
					return [
						...(root ? [`SELECT ${index} AS k, ${story.columns} FROM ${scanSql(root)}`] : []),
						// Its lines as rows: DuckDB, its optimizer off, cannot aggregate them.
						...(lines
							? [
									`SELECT ${index} AS k, 'line' AS id, invoice_id AS status, paid FROM ${scanSql(lines)}`,
								]
							: []),
					];
				});
				// Forty scans a query: DuckDB, its optimizer off, overflows its stack on hundreds.
				const found: Array<Record<string, unknown>> = [];
				for (let at = 0; at < scans.length; at += 40)
					found.push(...duckUnion(scans.slice(at, at + 40).join(" UNION ALL ")));
				const last = story.states.at(-1) ?? null;
				const expected = (() => {
					if (last === null || last.deleted === true) return [];
					const row = Object.fromEntries(
						story.columns.split(", ").map((column) => [column, last[column] ?? null]),
					);
					return story.objectType === "invoice"
						? [row, { id: "lines", status: "2", paid: true }]
						: [row];
				})();
				for (const [index, { label }] of played.entries()) {
					const own = found.filter((row) => row.k === index).map(({ k: _k, ...rest }) => rest);
					const lineRows = own.filter((row) => row.id === "line");
					const mine = [
						...own.filter((row) => row.id !== "line"),
						...(lineRows.length > 0
							? [
									{
										id: "lines",
										status: String(lineRows.length),
										paid: lineRows.every((row) => row.paid === true),
									},
								]
							: []),
					].sort(byId);
					expect(mine, label).toEqual([...expected].sort(byId));
				}
				expect(played.length).toBe(orders.length * 2);
			},
		);
	}
});

describe("races", () => {
	it.skipIf(!hasIceberg)(
		"a delivery landing between a drain's read and its commit stays pending, and the next drain reads it",
		async () => {
			const p = project([["sch-inv", "Invoice"]]);
			await p.run("sch-inv");
			p.stripe.put("/v1/invoices/in_1", invoice("in_1", "open"));
			p.deliver("invoice", "in_1");
			// Read open; then, before the commit, paid at Stripe and delivered.
			p.hooks.set("batch 0", () => {
				p.stripe.put("/v1/invoices/in_1", invoice("in_1", "paid"));
				p.deliver("invoice", "in_1");
			});
			const first = await p.run("sch-inv");
			p.hooks.clear();
			expect(first).toMatchObject({ status: "Completed", drain: true });
			expect(rows(p, "stripe_invoice_sch_inv", "id, status")).toEqual([
				{ id: "in_1", status: "open" },
			]);
			// Its generation moved on while it was read: not settled.
			expect(p.pending("sch-inv")).toEqual(["in_1"]);
			const second = await p.run("sch-inv");
			expect(second).toMatchObject({ status: "Completed", drain: true });
			expect(rows(p, "stripe_invoice_sch_inv", "id, status")).toEqual([
				{ id: "in_1", status: "paid" },
			]);
			expect(lineSummary(p, "stripe_invoice__revenue_lines_sch_inv")).toEqual([
				{ invoice_id: "in_1", n: 2, paid: true },
			]);
			expect(p.pending("sch-inv")).toEqual([]);
		},
	);

	it("no drain runs during the table's full read", async () => {
		const p = project([["sch-ch", "Charge"]]);
		const full = await p.warehouse.startSync("sch-ch", { by: null });
		expect(full?.drain).toBeUndefined();
		p.deliver("charge", "ch_1");
		// Asked again, and at its schedule: the running read, and nothing else.
		expect((await p.warehouse.startSync("sch-ch", { by: null }))?.id).toBe(full?.id);
		p.clock.advance(2 * HOUR);
		await p.warehouse.schedule("sch-ch");
		p.clock.advance(2 * HOUR);
		const before = p.started.length;
		await p.warehouse.tick();
		expect(p.started.length).toBe(before);
	});

	it.skipIf(!hasIceberg)(
		"a full read settles what was delivered before it began, and keeps what came during it",
		async () => {
			const p = project([["sch-ch", "Charge"]]);
			p.stripe.put("/v1/charges/ch_1", charge("ch_1"));
			p.stripe.put("/v1/charges/ch_2", charge("ch_2"));
			p.deliver("charge", "ch_1");
			p.deliver("charge", "ch_2");
			p.clock.advance(1000);
			// The read's first page; then ch_3 is made and delivered while it runs.
			p.hooks.set("start", () => {
				p.clock.advance(1000);
				p.stripe.put("/v1/charges/ch_3", charge("ch_3"));
				p.deliver("charge", "ch_3");
			});
			const read = await p.run("sch-ch");
			p.hooks.clear();
			expect(read).toMatchObject({ status: "Completed" });
			expect(read?.drain).toBeUndefined();
			expect(p.pending("sch-ch")).toEqual(["ch_3"]);
			const drained = await p.run("sch-ch");
			expect(drained).toMatchObject({ drain: true, rows_synced: 1 });
			expect(rows(p, "stripe_charge_sch_ch")).toEqual([
				{ id: "ch_1" },
				{ id: "ch_2" },
				{ id: "ch_3" },
			]);
		},
	);
});

describe("deletes, and what a table lists", () => {
	it.skipIf(!hasIceberg)(
		"404 resource_missing and deleted: true remove the row, and an invoice's lines",
		async () => {
			const p = project(
				[
					["sch-inv", "Invoice"],
					["sch-cus", "Customer"],
				],
				{ initial_sync_complete: true },
			);
			p.stripe.put("/v1/invoices/in_1", invoice("in_1", "draft"));
			p.stripe.put("/v1/invoices/in_2", invoice("in_2", "open"));
			p.stripe.put("/v1/customers/cus_1", customer("cus_1", "a@example.com"));
			p.stripe.put("/v1/customers/cus_2", customer("cus_2", "b@example.com"));
			for (const id of ["in_1", "in_2"]) p.deliver("invoice", id);
			for (const id of ["cus_1", "cus_2"]) p.deliver("customer", id);
			await p.run("sch-inv");
			await p.run("sch-cus");
			expect(lineSummary(p, "stripe_invoice__revenue_lines_sch_inv")).toHaveLength(2);
			// A draft deleted: Stripe answers 404. A customer deleted: `deleted: true`.
			p.stripe.remove("/v1/invoices/in_1");
			p.stripe.put("/v1/customers/cus_1", { id: "cus_1", object: "customer", deleted: true });
			p.deliver("invoice", "in_1");
			p.deliver("customer", "cus_1");
			const invoices = await p.run("sch-inv");
			const customers = await p.run("sch-cus");
			expect(invoices).toMatchObject({ drain: true, rows_synced: 1 });
			expect(customers).toMatchObject({ drain: true, rows_synced: 1 });
			expect(rows(p, "stripe_invoice_sch_inv")).toEqual([{ id: "in_2" }]);
			expect(lineSummary(p, "stripe_invoice__revenue_lines_sch_inv")).toEqual([
				{ invoice_id: "in_2", n: 2, paid: false },
			]);
			expect(rows(p, "stripe_customer_sch_cus")).toEqual([{ id: "cus_2" }]);
			expect(p.warehouse.state.logs("sch-inv", { limit: 10, after: 0 })).toContainEqual(
				expect.objectContaining({
					message: "Applied 1 changes from Stripe webhooks: 0 updated, 1 removed",
				}),
			);
		},
	);

	it.skipIf(!hasIceberg)(
		"customer.subscription.deleted keeps the row, canceled, as the list keeps it",
		async () => {
			const p = project([["sch-sub", "Subscription"]], { initial_sync_complete: true });
			p.stripe.put("/v1/subscriptions/sub_1", subscription("sub_1", "active"));
			p.deliver("subscription", "sub_1");
			await p.run("sch-sub");
			p.stripe.put("/v1/subscriptions/sub_1", subscription("sub_1", "canceled"));
			p.deliver("subscription", "sub_1");
			await p.run("sch-sub");
			expect(rows(p, "stripe_subscription_sch_sub", "id, status")).toEqual([
				{ id: "sub_1", status: "canceled" },
			]);
			// Read with the list's expansions: discounts at both levels.
			const [read] = p.stripe.asked("GET", /^\/v1\/subscriptions\/sub_1$/);
			expect(read?.query.getAll("expand[0]")).toEqual(["discounts"]);
			expect(read?.query.getAll("expand[1]")).toEqual(["items.data.discounts"]);
		},
	);

	it.skipIf(!hasIceberg)(
		"a detached payment method and a closed review leave their tables",
		async () => {
			const p = project(
				[
					["sch-pm", "CustomerPaymentMethod"],
					["sch-rv", "Review"],
				],
				{ initial_sync_complete: true },
			);
			const pm = (customerId: string | null) => ({
				id: "pm_1",
				object: "payment_method",
				type: "card",
				customer: customerId,
				created: CREATED,
			});
			const review = (open: boolean) => ({
				id: "prv_1",
				object: "review",
				open,
				reason: "rule",
				created: CREATED,
			});
			p.stripe.put("/v1/payment_methods/pm_1", pm("cus_1"));
			p.stripe.put("/v1/reviews/prv_1", review(true));
			p.deliver("payment_method", "pm_1");
			p.deliver("review", "prv_1");
			await p.run("sch-pm");
			await p.run("sch-rv");
			expect(rows(p, "stripe_customerpaymentmethod_sch_pm", "id, customer")).toEqual([
				{ id: "pm_1", customer: "cus_1" },
			]);
			expect(rows(p, "stripe_review_sch_rv", "id, open")).toEqual([{ id: "prv_1", open: true }]);
			// `payment_method.detached`: it is no customer's now. `review.closed`: no longer open.
			p.stripe.put("/v1/payment_methods/pm_1", pm(null));
			p.stripe.put("/v1/reviews/prv_1", review(false));
			p.deliver("payment_method", "pm_1");
			p.deliver("review", "prv_1");
			await p.run("sch-pm");
			await p.run("sch-rv");
			expect(rows(p, "stripe_customerpaymentmethod_sch_pm")).toEqual([]);
			expect(rows(p, "stripe_review_sch_rv")).toEqual([]);
			// Read where Stripe retrieves one, not under a customer.
			expect(p.stripe.asked("GET", /^\/v1\/payment_methods\/pm_1$/)).toHaveLength(2);
		},
	);
});

describe("an invoice's lines", () => {
	const lines = (count: number) =>
		Array.from({ length: count }, (_, i) => line(`il_${String(i).padStart(2, "0")}`, 100 + i));

	it.skipIf(!hasIceberg)(
		"a 25-line invoice gives 25 lines, the rest paged, and a later void replaces them",
		async () => {
			const p = project([["sch-inv", "Invoice"]], { initial_sync_complete: true });
			p.stripe.put("/v1/invoices/in_25", invoice("in_25", "draft", lines(25)));
			p.deliver("invoice", "in_25");
			await p.run("sch-inv");
			// The retrieve embeds ten; the rest come from the invoice's lines.
			expect(p.stripe.asked("GET", /^\/v1\/invoices\/in_25\/lines$/)).toHaveLength(1);
			expect(lineSummary(p, "stripe_invoice__revenue_lines_sch_inv")).toEqual([
				{ invoice_id: "in_25", n: 25, paid: false },
			]);
			const [row] = rows(p, "stripe_invoice_sch_inv", "id, lines");
			expect(JSON.parse(String(row?.lines)).data).toHaveLength(25);
			// A line taken off, and the invoice voided: its lines replaced, not added to.
			p.stripe.put("/v1/invoices/in_25", invoice("in_25", "void", lines(24)));
			p.deliver("invoice", "in_25");
			await p.run("sch-inv");
			expect(lineSummary(p, "stripe_invoice__revenue_lines_sch_inv")).toEqual([
				{ invoice_id: "in_25", n: 24, paid: false },
			]);
			expect(rows(p, "stripe_invoice_sch_inv", "id, status")).toEqual([
				{ id: "in_25", status: "void" },
			]);
		},
	);

	it.skipIf(!hasIceberg)(
		"a full read drops the lines of an invoice it no longer lists",
		async () => {
			const p = project([["sch-inv", "Invoice"]]);
			p.stripe.put("/v1/invoices/in_1", invoice("in_1", "open"));
			p.stripe.put("/v1/invoices/in_2", invoice("in_2", "draft"));
			await p.run("sch-inv");
			expect(lineSummary(p, "stripe_invoice__revenue_lines_sch_inv")).toHaveLength(2);
			// in_2 deleted, its delivery lost: the next full read leaves it out, lines and all.
			p.stripe.remove("/v1/invoices/in_2");
			const read = await p.resync("sch-inv");
			expect(read?.status).toBe("Completed");
			expect(rows(p, "stripe_invoice_sch_inv")).toEqual([{ id: "in_1" }]);
			expect(lineSummary(p, "stripe_invoice__revenue_lines_sch_inv")).toEqual([
				{ invoice_id: "in_1", n: 2, paid: false },
			]);
		},
	);

	it.skipIf(!hasIceberg)(
		"an Invoice table synced before its lines were written is read whole, not drained",
		async () => {
			const p = project([["sch-inv", "Invoice"]]);
			p.stripe.put("/v1/invoices/in_1", invoice("in_1", "paid"));
			p.stripe.put("/v1/invoices/in_2", invoice("in_2", "paid"));
			await p.run("sch-inv");
			// As slice 1 found one synced before it: its record names no lines table.
			const synced = p.warehouse.state.schema("sch-inv") as WarehouseSchema;
			const table = p.warehouse.state.table(synced.table_id as string);
			expect(table?.revenue_lines).toBe("stripe_invoice__revenue_lines_sch_inv");
			p.warehouse.state.putTable({ ...(table as WarehouseTable), revenue_lines: null });
			expect(p.warehouse.webhookRun(synced)).toBe("full");
			p.stripe.put("/v1/invoices/in_3", invoice("in_3", "open"));
			p.deliver("invoice", "in_3");
			p.clock.advance(1000);
			const read = await p.run("sch-inv");
			expect(read?.drain).toBeUndefined();
			expect(read).toMatchObject({ status: "Completed", rows_synced: 3 });
			// Its lines whole again, and named: the next drains add to them.
			expect(p.warehouse.state.table(synced.table_id as string)?.revenue_lines).toBe(
				"stripe_invoice__revenue_lines_sch_inv",
			);
			expect(
				lineSummary(p, "stripe_invoice__revenue_lines_sch_inv").map((one) => one.invoice_id),
			).toEqual(["in_1", "in_2", "in_3"]);
			expect(p.pending("sch-inv")).toEqual([]);
			expect(p.warehouse.webhookRun(p.warehouse.state.schema("sch-inv") as WarehouseSchema)).toBe(
				"drain",
			);
		},
	);
});

describe("guards", () => {
	it.skipIf(!hasIceberg)("one commit a table a drain, the lines table's beside it", async () => {
		const p = project([["sch-inv", "Invoice"]], { initial_sync_complete: true });
		for (const id of ["in_1", "in_2", "in_3"]) {
			p.stripe.put(`/v1/invoices/${id}`, invoice(id, "open"));
			p.deliver("invoice", id);
		}
		await p.run("sch-inv");
		expect(p.memory.commits.get("stripe_invoice_sch_inv")).toBe(1);
		expect(p.memory.commits.get("stripe_invoice__revenue_lines_sch_inv")).toBe(1);
		// Read again, committed once more each: never twice in a drain.
		for (const id of ["in_1", "in_2"]) p.deliver("invoice", id);
		await p.run("sch-inv");
		expect(p.memory.commits.get("stripe_invoice_sch_inv")).toBe(2);
		expect(p.memory.commits.get("stripe_invoice__revenue_lines_sch_inv")).toBe(2);
	});

	it.skipIf(!hasIceberg)(
		"500 objects a batch: 501 pending drain in two, every one settled",
		async () => {
			const p = project([["sch-ch", "Charge"]], { initial_sync_complete: true });
			for (let i = 0; i < 501; i++) {
				const id = `ch_${String(i).padStart(4, "0")}`;
				p.stripe.put(`/v1/charges/${id}`, charge(id));
				p.deliver("charge", id);
			}
			const drained = await p.run("sch-ch");
			expect(drained).toMatchObject({ status: "Completed", rows_synced: 501 });
			expect(p.memory.commits.get("stripe_charge_sch_ch")).toBe(2);
			expect(p.pending("sch-ch")).toEqual([]);
			expect(
				duckRows(
					`SELECT count(*) AS n FROM ${scanSql(onDisk(p).get("stripe_charge_sch_ch") as string)}`,
				),
			).toEqual([{ n: 501 }]);
		},
	);

	it("no drain while nothing is pending, at the table's hour", async () => {
		const p = project([["sch-ch", "Charge"]], { initial_sync_complete: true });
		await p.warehouse.schedule("sch-ch");
		p.clock.advance(2 * HOUR);
		expect(await p.tick()).toEqual([]);
		expect(p.warehouse.state.jobs("src-1")).toEqual([]);
		p.deliver("charge", "ch_1");
		p.stripe.put("/v1/charges/ch_1", charge("ch_1"));
		p.clock.advance(HOUR);
		const ran = await p.tick();
		expect(ran).toHaveLength(1);
		expect(p.warehouse.state.job(ran[0]?.jobId as string)).toMatchObject({
			drain: true,
			status: "Completed",
		});
	});

	it("one drain of a source at a time", async () => {
		const p = project(
			[
				["sch-ch", "Charge"],
				["sch-cus", "Customer"],
			],
			{ initial_sync_complete: true, sync_time_of_day: "00:00:00" },
		);
		await p.warehouse.schedule("sch-ch");
		await p.warehouse.schedule("sch-cus");
		p.deliver("charge", "ch_1");
		p.deliver("customer", "cus_1");
		p.clock.advance(HOUR);
		p.started.length = 0;
		await p.warehouse.tick();
		// Both due; one started, the other left for its next hour.
		expect(p.started).toHaveLength(1);
		const first = p.warehouse.state.job(p.started[0]?.jobId as string);
		expect(first?.drain).toBe(true);
		const other = first?.schema_id === "sch-ch" ? "sch-cus" : "sch-ch";
		expect(p.warehouse.state.runningJob(other)).toBeNull();
		// Asked by hand meanwhile, it does not start either.
		expect(await p.warehouse.startSync(other, { by: null })).toBeNull();
	});

	it("at most 20 reads a second", async () => {
		const p = project([["sch-ch", "Charge"]], { initial_sync_complete: true });
		for (let i = 0; i < 60; i++) {
			const id = `ch_${String(i).padStart(2, "0")}`;
			p.stripe.put(`/v1/charges/${id}`, charge(id));
			p.deliver("charge", id);
		}
		await p.run("sch-ch");
		const times = p.stripe
			.asked("GET", /^\/v1\/charges\/ch_/)
			.map((one) => one.at)
			.sort((a, b) => a - b);
		expect(times).toHaveLength(60);
		// No 21 reads within a second, to the millisecond: the pacer counts in seconds, in floats.
		for (let i = 0; i + 20 < times.length; i++)
			expect((times[i + 20] as number) - (times[i] as number)).toBeGreaterThan(999);
		expect((times.at(-1) as number) - (times[0] as number)).toBeGreaterThan(2949);
	});
});

describe("whether a webhook table drains (test_webhook_enabled_conditions, as the object decides)", () => {
	const decided = (
		fields: Partial<WarehouseSchema>,
		options: { webhook?: boolean } = {},
	): string | null => {
		const p = project([["sch-ch", "Charge"]], fields);
		if (options.webhook === false) {
			const kept = p.warehouse.state.source("src-1") as WarehouseSource;
			p.warehouse.state.putSource({ ...kept, webhook: null });
		}
		return p.warehouse.webhookRun(p.warehouse.state.schema("sch-ch") as WarehouseSchema);
	};

	it("no_hog_function: the source has no webhook, so the table is read whole", () => {
		expect(decided({ initial_sync_complete: true }, { webhook: false })).toBe("full");
	});

	it("not_webhook: another sync type is no webhook table's", () => {
		expect(decided({ initial_sync_complete: true, sync_type: "full_refresh" })).toBeNull();
	});

	it("initial_sync_not_complete: its first read is whole", () => {
		expect(decided({ initial_sync_complete: false })).toBe("full");
	});

	it("reset_pipeline_true: a reset is read whole", () => {
		expect(
			decided({ initial_sync_complete: true, sync_type_config: { reset_pipeline: true } }),
		).toBe("full");
	});

	it("all_conditions_met: it drains", () => {
		expect(decided({ initial_sync_complete: true })).toBe("drain");
	});
});

describe("a table turned off", () => {
	it("forgets what was delivered for it, and a failure retrying cannot mend does too", async () => {
		const p = project(
			[
				["sch-ch", "Charge"],
				["sch-cus", "Customer"],
			],
			{ initial_sync_complete: true },
		);
		p.deliver("charge", "ch_1");
		p.deliver("customer", "cus_1");
		const charges = p.warehouse.state.schema("sch-ch") as WarehouseSchema;
		p.warehouse.state.putSchema({ ...charges, should_sync: false });
		await p.warehouse.schedule("sch-ch");
		expect(p.pending("sch-ch")).toEqual([]);
		// Off, nothing more is noted for it.
		expect(p.deliver("charge", "ch_2")).toEqual({ tables: 0 });
		expect(p.pending("sch-ch")).toEqual([]);
		// A key Stripe refuses: the drain fails, the table is turned off, its pending gone.
		p.stripe.refuse("GET", /^\/v1\/customers\//, 401, {
			error: { type: "invalid_request_error", message: "Invalid API Key provided: rk_test_***" },
		});
		const failed = await p.run("sch-cus");
		expect(failed).toMatchObject({ status: "Failed", drain: true });
		expect(p.warehouse.state.schema("sch-cus")).toMatchObject({ should_sync: false });
		expect(p.pending("sch-cus")).toEqual([]);
	});

	it("is a table switched off webhooks: its pending dropped", async () => {
		const p = project([["sch-ch", "Charge"]], { initial_sync_complete: true });
		p.deliver("charge", "ch_1");
		const kept = p.warehouse.state.schema("sch-ch") as WarehouseSchema;
		p.warehouse.state.putSchema({ ...kept, sync_type: "full_refresh" });
		await p.warehouse.schedule("sch-ch");
		expect(p.pending("sch-ch")).toEqual([]);
	});
});

describe("deliveries counted", () => {
	it("as noted, or skipped where no table holds the type, by the hour", () => {
		const p = project([["sch-ch", "Charge"]], { initial_sync_complete: true });
		expect(p.deliver("charge", "ch_1")).toEqual({ tables: 1 });
		expect(p.deliver("charge", "ch_1")).toEqual({ tables: 1 });
		expect(p.deliver("invoice", "in_1")).toEqual({ tables: 0 });
		p.warehouse.countDeliveries("src-1", { dropped: 2, rejected: 1, skipped: 1 });
		expect(p.warehouse.webhookStatus("src-1", AT - HOUR)).toEqual({
			pending: { "sch-ch": 1 },
			deliveries: { received: 2, dropped: 2, skipped: 2, rejected: 1, last_received_at: AT },
		});
		// Kept 30 days.
		p.warehouse.state.prune(AT + 31 * 24 * HOUR);
		expect(p.warehouse.webhookStatus("src-1", 0).deliveries.received).toBe(0);
	});
});

describe("what a drain writes (test_webhook_table_transformer.py)", () => {
	it.skipIf(!hasIceberg)(
		"test_client_secret_scrubbed_from_webhook_object: a read payment intent keeps no client_secret",
		async () => {
			const p = project([["sch-pi", "PaymentIntent"]], { initial_sync_complete: true });
			p.stripe.put("/v1/payment_intents/pi_1", {
				id: "pi_1",
				object: "payment_intent",
				amount: 500,
				client_secret: "pi_1_secret_abc",
				next_action: { use_stripe_sdk: { client_secret: "nested_secret" } },
				created: CREATED,
			});
			p.deliver("payment_intent", "pi_1");
			await p.run("sch-pi");
			const table = p.memory.tables.get("stripe_paymentintent_sch_pi");
			const columns = table?.schemas.at(-1)?.fields.map((field) => field.name) ?? [];
			expect(columns).not.toContain("client_secret");
			const [row] = rows(p, "stripe_paymentintent_sch_pi", "id, amount, next_action");
			expect(row).toMatchObject({ id: "pi_1", amount: 500 });
			expect(String(row?.next_action)).not.toContain("nested_secret");
			// And nothing staged holds it either, once the drain is done.
			const staged = [...p.store.objects.keys()].filter((key) => key.includes("/staging/"));
			expect(staged).toEqual([]);
		},
	);
});
