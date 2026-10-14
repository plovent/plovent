/**
 * Stripe invoices' lines split by month, as PostHog's `revenue_item` view
 * splits them: its month counts held to its own cases
 * (`test_calculate_months_for_period_parameterized` and
 * `test_calculate_months_query_snapshot` in
 * `products/revenue_analytics/backend/views/sources/test/stripe/test_stripe_revenue_item.py`
 * at `938cae8f0d`), its test invoices split, and the lines table each write
 * replaces an invoice's lines in, read back by DuckDB's `iceberg_scan` with
 * its deletes applied.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RestCatalog } from "@plovent/iceberg";
import { afterAll, describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { MemoryCatalog, MemoryStore } from "../../iceberg/src/testing.ts";
import { duckRows, hasIceberg, scanSql, tablesOnDisk } from "./iceberg.fixture.ts";
import { Warehouse } from "./object.ts";
import { schema, source } from "./records.fixture.ts";
import type { WarehouseSchema } from "./records.ts";
import { STRIPE_INVOICES } from "./revenue.fixture.ts";
import {
	addMonthsUtc,
	invoiceLines,
	periodMonths,
	replaceInvoiceLines,
	revenueLinesTable,
} from "./revenue-lines.ts";
import { type ReadResult, runSync, type SyncDeps } from "./sync.ts";

const work = mkdtempSync(join(tmpdir(), "revenue-lines-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const day = (date: string) => Date.parse(`${date}T00:00:00Z`) / 1000;
const invoice = (id: string) =>
	STRIPE_INVOICES.find((row) => row.id === id) as Record<string, unknown>;

describe("a period's months (PostHog's `_calculate_months_for_period`)", () => {
	// test_calculate_months_for_period_parameterized, case for case.
	const cases: Array<[string, string, number]> = [
		// Same month
		["2021-01-01", "2021-01-07", 1],
		["2021-01-01", "2021-01-31", 1],
		// Adjacent months but still 1-month period
		["2021-01-01", "2021-02-01", 1],
		["2021-01-15", "2021-02-15", 1],
		// Multi-month periods
		["2021-01-01", "2021-03-31", 3],
		["2021-01-01", "2021-06-30", 6],
		["2021-01-01", "2021-12-31", 12],
		// Cross-year periods
		["2021-12-01", "2022-01-31", 2],
		["2021-01-01", "2022-12-31", 24],
		// Edge cases - partial months
		["2021-01-15", "2021-01-31", 1],
		["2021-01-01", "2021-01-15", 1],
		["2021-01-25", "2021-02-10", 1],
		// Leap year
		["2020-02-01", "2020-02-29", 1],
		["2020-01-01", "2020-12-31", 12],
		// Ever-increasing periods on limit
		["2021-01-01", "2021-02-01", 1],
		["2021-01-01", "2021-02-05", 1],
		["2021-01-01", "2021-02-10", 1],
		["2021-01-01", "2021-02-14", 1],
		["2021-01-01", "2021-02-15", 1],
		["2021-01-01", "2021-02-16", 2],
		["2021-01-01", "2021-02-17", 2],
		["2021-01-01", "2021-02-20", 2],
		["2021-01-01", "2021-02-25", 2],
		["2021-01-01", "2021-02-28", 2],
	];
	it.each(cases)("from %s to %s is %i", (start, end, months) => {
		expect(periodMonths(day(start), day(end))).toBe(months);
	});

	it("is one for a week (test_calculate_months_query_snapshot)", () => {
		expect(periodMonths(day("2021-01-01"), day("2021-01-07"))).toBe(1);
	});

	it("counts calendar days, whatever the times of day", () => {
		// 23:59 to 00:01 two days on is two days, as `dateDiff('day', …)` counts them.
		expect(periodMonths(day("2021-01-01") + 86_340, day("2021-01-03") + 60)).toBe(1);
		// A 46-day period whose times make it 45 days and a minute is still 46 days: two months.
		expect(periodMonths(day("2021-01-01") + 86_340, day("2021-02-16") + 60)).toBe(2);
	});

	it("is one for a period that ends before it starts", () => {
		expect(periodMonths(day("2021-03-01"), day("2021-01-01"))).toBe(1);
	});
});

describe("a month on (ClickHouse's `addMonths`)", () => {
	const ms = (iso: string) => Date.parse(iso);
	it("keeps the day and the time of day", () => {
		expect(new Date(addMonthsUtc(ms("2025-01-23T10:08:13Z"), 11)).toISOString()).toBe(
			"2025-12-23T10:08:13.000Z",
		);
		expect(new Date(addMonthsUtc(ms("2025-01-23T10:08:13Z"), 12)).toISOString()).toBe(
			"2026-01-23T10:08:13.000Z",
		);
	});
	it("takes a shorter month's last day", () => {
		expect(new Date(addMonthsUtc(ms("2024-01-31T06:00:00Z"), 1)).toISOString()).toBe(
			"2024-02-29T06:00:00.000Z",
		);
		expect(new Date(addMonthsUtc(ms("2025-01-31T06:00:00Z"), 1)).toISOString()).toBe(
			"2025-02-28T06:00:00.000Z",
		);
		expect(new Date(addMonthsUtc(ms("2025-03-31T06:00:00Z"), 3)).toISOString()).toBe(
			"2025-06-30T06:00:00.000Z",
		);
	});
});

describe("an invoice's lines", () => {
	it("splits a year's line into twelve months, its discount taken off (in_1)", () => {
		const rows = invoiceLines(invoice("in_1"));
		expect(rows).toHaveLength(12);
		expect(rows.map((row) => row.month_index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
		expect(rows[0]).toEqual({
			invoice_id: "in_1",
			invoice_item_id: "il_1",
			month_index: 0,
			period_months: 12,
			timestamp: Date.parse("2025-01-23T10:08:13Z") / 1000,
			created: Date.parse("2025-01-23T07:08:13Z") / 1000,
			paid: true,
			customer_id: "cus_1",
			subscription_id: "sub_1",
			product_id: "prod_1",
			coupon: null,
			coupon_id: null,
			currency: "JPY",
			// 12,350 less its 2,586 discount, yen being whole.
			amount: 9764,
		});
		expect(rows[11]?.timestamp).toBe(Date.parse("2025-12-23T10:08:13Z") / 1000);
	});

	it("splits each line of an invoice by its own period (in_4)", () => {
		const rows = invoiceLines(invoice("in_4"));
		// Four lines of 59 days each: two months apiece.
		expect(rows).toHaveLength(8);
		expect(rows.map((row) => [row.invoice_item_id, row.month_index, row.amount])).toEqual([
			["il_4", 0, 1445],
			["il_4", 1, 1445],
			["il_5", 0, 48545],
			["il_5", 1, 48545],
			["il_6", 0, 43],
			["il_6", 1, 43],
			["il_7", 0, 104546],
			["il_7", 1, 104546],
		]);
		expect(rows.map((row) => row.product_id)).toEqual([
			"prod_3",
			"prod_3",
			"prod_4",
			"prod_4",
			"prod_5",
			"prod_5",
			"prod_6",
			"prod_6",
		]);
	});

	it("counts a discount larger than the line as 0 (in_20)", () => {
		const rows = invoiceLines(invoice("in_20"));
		expect(rows.find((row) => row.invoice_item_id === "il_32")?.amount).toBe(0);
		expect(rows.find((row) => row.invoice_item_id === "il_33")?.amount).toBe(48545);
	});

	it("has no subscription where the invoice has none (in_3)", () => {
		const rows = invoiceLines(invoice("in_3"));
		expect(rows[0]?.subscription_id).toBeNull();
	});

	it("reads the invoice as a table keeps it, its JSON as text", () => {
		const stored = {
			...invoice("in_9"),
			lines: JSON.stringify(invoice("in_9").lines),
			created: String(invoice("in_9").created),
		};
		expect(invoiceLines(stored)).toEqual(invoiceLines(invoice("in_9")));
	});

	const line = (extra: Record<string, unknown>) => ({
		id: "in_x",
		paid: true,
		created: day("2025-03-10"),
		customer: "cus_x",
		lines: {
			data: [
				{
					id: "il_x",
					amount: 1000,
					currency: "eur",
					period: { start: day("2025-03-01"), end: day("2025-04-01") },
					...extra,
				},
			],
		},
	});

	it("counts a negative amount as 0, as `JSONExtractUInt` reads one", () => {
		expect(invoiceLines(line({ amount: -500 }))[0]?.amount).toBe(0);
	});

	it("takes every discount off", () => {
		const rows = invoiceLines(
			line({ discount_amounts: [{ amount: 100, discount: "di_1" }, { amount: 250 }] }),
		);
		expect(rows[0]?.amount).toBe(650);
	});

	it("dates a line with no period when its invoice was made, for one month", () => {
		const rows = invoiceLines(line({ period: undefined }));
		expect(rows).toHaveLength(1);
		expect(rows[0]?.timestamp).toBe(day("2025-03-10"));
	});

	it("reads the invoice's coupon", () => {
		const rows = invoiceLines({
			...line({}),
			discount: { coupon: { id: "co_1", name: "Launch" } },
		});
		expect(rows[0]).toMatchObject({ coupon: "Launch", coupon_id: "co_1" });
	});

	it("reads what Stripe's 2025 API moved: payment by status, subscription by parent, product by pricing", () => {
		const rows = invoiceLines({
			id: "in_y",
			status: "paid",
			created: day("2025-03-10"),
			customer: "cus_y",
			subscription: null,
			parent: { subscription_details: { subscription: "sub_y" } },
			lines: {
				data: [
					{
						id: "il_y",
						amount: 1000,
						currency: "usd",
						pricing: { price_details: { price: "price_y", product: "prod_y" } },
						period: { start: day("2025-03-01"), end: day("2025-04-01") },
					},
				],
			},
		});
		expect(rows[0]).toMatchObject({ paid: true, subscription_id: "sub_y", product_id: "prod_y" });
		expect(invoiceLines({ ...line({}), paid: undefined, status: "open" })[0]?.paid).toBe(false);
	});

	it("has none without an id or lines", () => {
		expect(invoiceLines({ ...line({}), id: undefined })).toEqual([]);
		expect(invoiceLines({ ...line({}), lines: null })).toEqual([]);
	});
});

describe("the lines table", () => {
	function catalog() {
		const store = new MemoryStore();
		const memory = new MemoryCatalog({}, store);
		const rest = new RestCatalog({
			endpoint: "https://catalog.example/a/b",
			warehouse: "a_b",
			token: "t",
			fetch: memory.fetch,
		});
		return {
			store,
			memory,
			target: { catalog: rest, store, namespace: "warehouse", table: "lines_sch_1" },
		};
	}
	const read = (c: ReturnType<typeof catalog>) => {
		const roots = tablesOnDisk(c.memory, c.store, join(work, crypto.randomUUID()));
		return duckRows(
			`SELECT invoice_id, invoice_item_id, month_index, amount FROM ${scanSql(roots.get("lines_sch_1") as string)} ORDER BY invoice_id, invoice_item_id, month_index`,
		);
	};

	it("is named after its Invoice table and schema", () => {
		expect(revenueLinesTable("prod_stripe_invoice", "0190-ab-CD")).toBe(
			"prod_stripe_invoice__revenue_lines_0190_ab_cd",
		);
	});

	it.skipIf(!hasIceberg)(
		"replaces each invoice's lines, keyed by invoice, once per batch",
		async () => {
			const c = catalog();
			const first = await replaceInvoiceLines(c.target, [invoice("in_9"), invoice("in_13")], "b1");
			expect(first).toEqual({ invoices: 2, lines: 2, committed: true });
			expect(read(c)).toEqual([
				{ invoice_id: "in_13", invoice_item_id: "il_22", month_index: 0, amount: 10435 },
				{ invoice_id: "in_9", invoice_item_id: "il_15", month_index: 0, amount: 27020 },
			]);

			// in_9 again, changed: its old line goes, in_13's stays.
			const changed = {
				...invoice("in_9"),
				lines: {
					data: [
						{
							id: "il_15b",
							amount: 5,
							currency: "usd",
							period: { start: day("2025-03-23"), end: day("2025-04-23") },
						},
					],
				},
			};
			await replaceInvoiceLines(c.target, [changed], "b2");
			expect(read(c)).toEqual([
				{ invoice_id: "in_13", invoice_item_id: "il_22", month_index: 0, amount: 10435 },
				{ invoice_id: "in_9", invoice_item_id: "il_15b", month_index: 0, amount: 5 },
			]);

			// The same batch again commits nothing; another batch of the same rows leaves the same rows.
			expect((await replaceInvoiceLines(c.target, [changed], "b2")).committed).toBe(false);
			await replaceInvoiceLines(c.target, [changed], "b3");
			expect(read(c)).toHaveLength(2);
			expect(c.memory.commits.get("lines_sch_1")).toBe(3);

			// An invoice given twice is its last; one with no lines now has none.
			await replaceInvoiceLines(
				c.target,
				[invoice("in_13"), { ...invoice("in_13"), lines: { data: [] } }],
				"b4",
			);
			expect(read(c)).toEqual([
				{ invoice_id: "in_9", invoice_item_id: "il_15b", month_index: 0, amount: 5 },
			]);
		},
	);

	it("writes nothing for no invoices", async () => {
		const c = catalog();
		expect(await replaceInvoiceLines(c.target, [{ object: "invoice" }], "b1")).toEqual({
			invoices: 0,
			lines: 0,
			committed: false,
		});
		expect(c.memory.tables.size).toBe(0);
	});
});

describe("a sync of Stripe's invoices", () => {
	/** A project syncing one Invoice schema, from pages handed to it, a page a call. */
	function project() {
		const store = new MemoryStore();
		const memory = new MemoryCatalog({}, store);
		const rest = new RestCatalog({
			endpoint: "https://catalog.example/a/b",
			warehouse: "a_b",
			token: "t",
			fetch: memory.fetch,
		});
		let n = 0;
		const warehouse = new Warehouse(
			nodeSql(),
			"p",
			{ start: async () => {}, stop: async () => {} },
			() => Date.parse("2025-06-01T00:00:00Z"),
			() => `id-${++n}`,
		);
		warehouse.state.putSource(source());
		let pages: Array<Array<Record<string, unknown>>> = [];
		let failAt: number | null = null;
		let unanswered = false;
		const deps: SyncDeps = {
			object: {
				startJob: async (jobId) => warehouse.startJob(jobId),
				committed: async (jobId, batch) => {
					if (unanswered) throw new Error("the imports object did not answer");
					return warehouse.committed(jobId, batch);
				},
				finishJob: async (jobId, outcome) => warehouse.finishJob(jobId, outcome),
				logJob: async () => {},
			},
			credentials: async () => ({}),
			reader:
				() =>
				async (request): Promise<ReadResult> => {
					const at = (request.state as number | null) ?? 0;
					if (at === failAt) throw new Error("Stripe answered 500");
					const rows = pages[at] ?? [];
					const created = rows.map((row) => row.created as number);
					return {
						rows,
						state: at + 1 < pages.length ? at + 1 : null,
						seen: {
							min: created.length ? Math.min(...created) : null,
							max: created.length ? Math.max(...created) : null,
						},
					};
				},
			classify: () => ({ retryable: true, userMessage: null }),
			target: () => ({ catalog: rest, store, namespace: "warehouse" }),
		};
		const sync = async (
			given: Array<Array<Record<string, unknown>>>,
			fields: Partial<WarehouseSchema>,
		) => {
			pages = given;
			const current =
				warehouse.state.schema("sch-inv") ?? schema({ id: "sch-inv", name: "Invoice" });
			warehouse.state.putSchema({ ...current, ...fields });
			const job = await warehouse.startSync("sch-inv", { by: null });
			await runSync({ do: (_name, run) => run() }, deps, {
				project: "p",
				sourceId: "src-1",
				schemaId: "sch-inv",
				jobId: job?.id as string,
			});
			return warehouse.state.job(job?.id as string);
		};
		const lines = () => {
			const roots = tablesOnDisk(memory, store, join(work, crypto.randomUUID()));
			return duckRows(
				`SELECT invoice_id, count(*) AS n, CAST(sum(amount) AS BIGINT) AS minor FROM ${scanSql(roots.get(LINES) as string)} GROUP BY invoice_id ORDER BY invoice_id`,
			);
		};
		return {
			warehouse,
			memory,
			store,
			sync,
			lines,
			failAt: (page: number | null) => (failAt = page),
			unanswered: (fails: boolean) => (unanswered = fails),
		};
	}
	const LINES = "stripe_invoice__revenue_lines_sch_inv";
	const FULL = { sync_type: "full_refresh" as const, sync_type_config: {} };
	const APPEND = {
		sync_type: "append" as const,
		sync_type_config: { incremental_field: "created", incremental_field_type: "integer" as const },
	};
	const summed = (invoices: readonly Record<string, unknown>[]) =>
		invoices
			.map((row) => {
				const rows = invoiceLines(row);
				return {
					invoice_id: row.id,
					n: rows.length,
					minor: rows.reduce((sum, line) => sum + line.amount, 0),
				};
			})
			.filter((row) => row.n > 0)
			.sort((a, b) => String(a.invoice_id).localeCompare(String(b.invoice_id)));

	it.skipIf(!hasIceberg)("writes their lines beside them, and says where", async () => {
		const p = project();
		const job = await p.sync([STRIPE_INVOICES.slice(0, 10), STRIPE_INVOICES.slice(10)], FULL);
		expect(job?.status).toBe("Completed");
		const table = p.warehouse.state.table(p.warehouse.state.schema("sch-inv")?.table_id as string);
		expect(table).toMatchObject({
			name: "stripe_invoice",
			table: "stripe_invoice_sch_inv",
			revenue_lines: LINES,
		});
		// A full read's lines are committed with its invoices, at its end: once.
		expect(p.memory.commits.get(LINES)).toBe(1);
		expect(p.lines()).toEqual(summed(STRIPE_INVOICES));
	});

	it.skipIf(!hasIceberg)(
		"drops an invoice's lines when a full refresh no longer lists it",
		async () => {
			const p = project();
			await p.sync([STRIPE_INVOICES], FULL);
			expect(p.lines().map((row) => row.invoice_id)).toContain("in_3");
			// in_3 is gone at Stripe: the next full read does not list it.
			const remaining = STRIPE_INVOICES.filter((row) => row.id !== "in_3");
			await p.sync([remaining.slice(0, 7), remaining.slice(7)], FULL);
			expect(p.lines()).toEqual(summed(remaining));
			expect(p.lines().map((row) => row.invoice_id)).not.toContain("in_3");
		},
	);

	it.skipIf(!hasIceberg)("leaves the lines as they were when a full refresh fails", async () => {
		const p = project();
		await p.sync([STRIPE_INVOICES], FULL);
		const before = p.lines();
		const files = () =>
			[...p.store.objects.keys()].filter((key) => key.includes(`/${LINES}/data/`)).sort();
		const kept = files();
		p.failAt(1);
		const failed = await p.sync([STRIPE_INVOICES.slice(0, 1), STRIPE_INVOICES.slice(1)], FULL);
		expect(failed?.status).toBe("Failed");
		expect(p.lines()).toEqual(before);
		// The failed read's staged lines are removed with its invoices.
		expect(files()).toEqual(kept);
	});

	it.skipIf(!hasIceberg)(
		"keeps the lines a full refresh committed when its step fails after",
		async () => {
			const p = project();
			await p.sync([STRIPE_INVOICES], FULL);
			const remaining = STRIPE_INVOICES.filter((row) => row.id !== "in_3");
			// Both overwrites commit; then the object fails to hear of them, and the sync fails.
			p.unanswered(true);
			const failed = await p.sync([remaining.slice(0, 7), remaining.slice(7)], FULL);
			expect(failed?.status).toBe("Failed");
			// The staged lines are the lines table's now: removing them would leave it unreadable.
			expect(p.lines()).toEqual(summed(remaining));
		},
	);

	it.skipIf(!hasIceberg)(
		"replaces an appended invoice's lines by its id, and keeps the rest",
		async () => {
			const p = project();
			await p.sync([STRIPE_INVOICES.slice(0, 10)], APPEND);
			// An invoice read again, changed, as a webhook's would be: its lines replaced, the others kept.
			const changed = {
				...invoice("in_9"),
				created: 1_800_000_000,
				lines: {
					data: [
						{
							id: "il_15",
							amount: 100,
							currency: "usd",
							period: { start: day("2025-03-23"), end: day("2025-04-23") },
						},
					],
				},
			};
			await p.sync([[...STRIPE_INVOICES.slice(10), changed]], APPEND);
			expect(p.memory.commits.get(LINES)).toBe(2);
			const expected = summed([...STRIPE_INVOICES.filter((row) => row.id !== "in_9"), changed]);
			expect(p.lines()).toEqual(expected);
		},
	);
});
