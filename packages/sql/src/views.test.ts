/**
 * Views over the synced tables (API.md §6.2): `exchange_rate` and a Stripe
 * source's revenue views, read by their names, PostHog's dotted ones too,
 * each defined as a CTE only where a query reads it, those it reads before
 * it, and priced by the tables behind them, as often as they are evaluated.
 */

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import {
	RATES_CTE,
	ratesView,
	type RevenueReads,
	type SqlView,
	stripeRevenueViews,
} from "@plovent/query";
import { describe, expect, it } from "vitest";
import { datafusionWith, duckRows, hasDuckDb, hasUv } from "../../query/src/engines.fixture.ts";
import { HISTORICAL_CSV } from "../../warehouse/src/rates.fixture.ts";
import { denseRows, parseHistoricalCsv } from "../../warehouse/src/rates.ts";
import { compileSql } from "./compile.ts";
import { useParser } from "./parser.ts";

useParser(
	readFileSync(
		createRequire(import.meta.url).resolve(
			"@guanmingchiu/sqlparser-ts/wasm/sqlparser_rs_wasm_bg.wasm",
		),
	),
);

const rates = ratesView(
	["warehouse.exchange_rate_historical", "warehouse.exchange_rate_daily"],
	"2026-10-02",
);
const source = {
	label: "stripe.prod",
	include_invoiceless_charges: true,
	tables: {
		charge: {
			location: "warehouse.charge",
			columns: ["id", "status", "created", "currency", "amount_captured", "invoice", "customer"],
		},
		subscription: {
			location: "warehouse.subscription",
			columns: ["id", "customer", "created", "ended_at", "plan", "status", "metadata"],
		},
		lines: { location: "warehouse.lines", columns: [] },
	},
};
const VIEWS: SqlView[] = [
	rates,
	...stripeRevenueViews(source, {
		base: "EUR",
		zone: "UTC",
		now: new Date("2025-05-31T00:00:00Z"),
		rates: { cte: RATES_CTE, through: "2026-10-02" },
		anchor: "warehouse.charge",
	}),
];
const compiled = (query: string) => compileSql({ query, project_id: "p", views: VIEWS });

describe("the views", () => {
	it("read one by PostHog's dotted name, as its CTE, under its last name, the rates before it", () => {
		const out = compiled(
			"SELECT sum(amount) FROM stripe.prod.charge_revenue_view WHERE customer_id = 'cus_1'",
		);
		expect(out.sql).toContain(
			"FROM __stripe__prod__charge_revenue_view AS charge_revenue_view WHERE customer_id = 'cus_1'",
		);
		const rates = out.sql.indexOf("__exchange_rate AS (");
		const view = out.sql.indexOf("__stripe__prod__charge_revenue_view AS (");
		expect(rates).toBeGreaterThan(-1);
		expect(view).toBeGreaterThan(rates);
		expect(out.views).toEqual({ exchange_rate: 2, "stripe.prod.charge_revenue_view": 1 });
	});

	it("keep the alias given, and define only what is read", () => {
		const out = compiled("SELECT p.name FROM stripe.prod.product_revenue_view p");
		expect(out.sql).toContain("FROM __stripe__prod__product_revenue_view p");
		expect(out.sql).not.toContain("__exchange_rate AS (");
		expect(out.sql).not.toContain("__stripe__prod__charge_revenue_view AS (");
		expect(out.views).toEqual({ "stripe.prod.product_revenue_view": 1 });
	});

	it("read `exchange_rate` by its own name", () => {
		const out = compiled(
			"SELECT rate FROM exchange_rate WHERE currency = 'EUR' AND date = DATE '2024-01-01'",
		);
		expect(out.sql).toContain("FROM __exchange_rate AS exchange_rate WHERE");
		expect(out.sql).toContain(`__exchange_rate AS (
    SELECT currency, CAST(date AS DATE) AS date, CAST(rate AS DECIMAL(38,10)) AS rate FROM warehouse.exchange_rate_historical
    UNION ALL
    SELECT currency, CAST(date AS DATE) AS date, CAST(rate AS DECIMAL(38,10)) AS rate FROM warehouse.exchange_rate_daily
)`);
	});

	it("define the MRR view after the two it reads, and price everything behind it", () => {
		const out = compiled("SELECT customer_id, mrr FROM stripe.prod.mrr_revenue_view");
		const at = (cte: string) => out.sql.indexOf(`${cte} AS (`);
		expect(at("__exchange_rate")).toBeLessThan(at("__stripe__prod__revenue_item_revenue_view"));
		expect(at("__stripe__prod__subscription_revenue_view")).toBeLessThan(
			at("__stripe__prod__mrr_revenue_view"),
		);
		expect(at("__stripe__prod__revenue_item_revenue_view")).toBeLessThan(
			at("__stripe__prod__mrr_revenue_view"),
		);
		// The revenue items read the lines and the charges, each joined to the rates twice.
		expect(out.views).toEqual({
			exchange_rate: 4,
			"stripe.prod.subscription_revenue_view": 1,
			"stripe.prod.revenue_item_revenue_view": 1,
			"stripe.prod.mrr_revenue_view": 1,
		});
		const tables = (out.plan.scans ?? []).map((scan) => scan.table);
		expect(
			tables.filter((table) => table === "warehouse:warehouse.exchange_rate_historical"),
		).toHaveLength(4);
		expect(tables.filter((table) => table === "warehouse:warehouse.lines")).toHaveLength(1);
		expect(tables.filter((table) => table === "warehouse:warehouse.charge")).toHaveLength(1);
		expect(tables.filter((table) => table === "warehouse:warehouse.subscription")).toHaveLength(1);
		expect(out.plan.tables).toEqual(
			expect.arrayContaining([
				"warehouse:warehouse.lines",
				"warehouse:warehouse.exchange_rate_daily",
			]),
		);
	});

	it("are evaluated as often as the query evaluates them", () => {
		const out = compiled(
			"WITH c AS (SELECT * FROM stripe.prod.charge_revenue_view) SELECT a.id FROM c a JOIN c b ON a.id = b.id",
		);
		expect(out.views).toEqual({ exchange_rate: 4, "stripe.prod.charge_revenue_view": 2 });
	});

	it("give way to the query's own CTE of a view's name", () => {
		const out = compiled("WITH exchange_rate AS (SELECT 1 AS rate) SELECT rate FROM exchange_rate");
		expect(out.views).toEqual({});
		expect(out.sql).not.toContain("__exchange_rate");
	});

	it("are named among what SQL reads where another name is refused", () => {
		expect(() => compiled("SELECT * FROM stripe.prod.refund_revenue_view")).toThrow(
			"`stripe.prod.refund_revenue_view` is not a table here: SQL reads `events`, `persons`, `groups`, the project's synced tables and the views over them, and its own CTEs",
		);
	});

	it("write HogQL's `convertCurrency` out, each rate a subquery of `exchange_rate`", () => {
		const out = compiled(
			"SELECT convertCurrency(original_currency, 'EUR', original_amount, timestamp) AS eur FROM stripe.prod.charge_revenue_view",
		);
		expect(out.sql).not.toMatch(/convertCurrency/i);
		expect(out.sql).toContain(
			"(SELECT max(__r.rate) FROM __exchange_rate __r WHERE __r.currency = (original_currency) AND __r.date = least(CAST((timestamp) AS DATE), DATE '2026-10-02'))",
		);
		// The charge view's own two reads of the rates, and a subquery each time the call writes a rate.
		expect(out.views).toEqual({ exchange_rate: 9, "stripe.prod.charge_revenue_view": 1 });
	});

	it("refuse a `convertCurrency` inside another's values, which would be written out many times over", () => {
		expect(() =>
			compiled(
				"SELECT convertCurrency('EUR', 'USD', convertCurrency('USD', 'EUR', 100, DATE '2020-03-15'), DATE '2020-03-15') AS usd FROM exchange_rate",
			),
		).toThrow("`convertCurrency` inside another's values is written out too many times over");
	});

	it("refuse `convertCurrency` without the rates, or with the wrong number of values", () => {
		expect(() =>
			compileSql({
				query: "SELECT convertCurrency('USD', 'EUR', 1) FROM stripe.prod.product_revenue_view",
				project_id: "p",
				views: VIEWS.filter((view) => view.name !== "exchange_rate"),
			}),
		).toThrow(/`convertCurrency` reads `exchange_rate`, which this deployment has not loaded/);
		expect(() => compiled("SELECT convertCurrency('USD', 'EUR') FROM exchange_rate")).toThrow(
			"`convertCurrency(from, to, amount[, date])` takes three values, or four",
		);
	});

	it("refuse a `convertCurrency` whose argument could escape its template (§6.3)", () => {
		// A comment would hide the template's own text once the argument is spliced.
		expect(() =>
			compiled(
				"SELECT convertCurrency('USD', 'EUR', 100 --\n, DATE '2020-01-01') FROM exchange_rate",
			),
		).toThrow(/comment inside `convertCurrency`'s argument 3/);
		expect(() =>
			compiled("SELECT convertCurrency('USD' /* x */, 'EUR', 100) FROM exchange_rate"),
		).toThrow(/comment inside `convertCurrency`'s argument 1/);
		// A dollar string whose `)` the scan ends the call at, but the parser does not.
		expect(() =>
			compiled("SELECT convertCurrency('USD', 'EUR', $$ ) $$) FROM exchange_rate"),
		).toThrow(/`convertCurrency`'s argument 3 is not one value/);
		// The legitimate forms, with parens and a subquery in a value, still write out.
		expect(() =>
			compiled(
				"SELECT convertCurrency('USD', 'EUR', (100 + 1), DATE '2020-01-01') FROM exchange_rate",
			),
		).not.toThrow();
	});

	it("are of no account to a query without them", () => {
		const out = compileSql({ query: "SELECT count(*) FROM persons", project_id: "p" });
		expect(out.views).toBeUndefined();
	});
});

describe("a person's and a group's revenue", () => {
	const revenue: RevenueReads = {
		events: [
			{
				event: "purchase",
				revenue_property: "revenue",
				currency: { static: "EUR" },
				currency_aware_decimal: false,
				product_property: null,
				coupon_property: null,
				subscription_property: "subscription",
				subscription_dropoff_days: 45,
				subscription_dropoff_mode: "last_event",
			},
		],
		options: {
			base: "EUR",
			zone: "UTC",
			now: new Date("2025-05-31T00:00:00Z"),
			rates: null,
			test: null,
			groupTypes: ["company"],
		},
		// The revenue table up to here, the events since.
		until: Date.parse("2025-05-30T00:00:00Z"),
		sources: [],
		views: [],
	};

	it("are kept to the project, as every table is, the overrides each reads too", () => {
		const { sql } = compileSql({
			query: "SELECT p.revenue, p.mrr, g.revenue FROM persons p JOIN groups g ON true",
			project_id: "p",
			revenue,
		});
		// Every read of a table the project shares, each kept to it.
		const shared = sql.match(/\bFROM plovent\.\w+/g) ?? [];
		expect(shared.length).toBeGreaterThan(8);
		expect(sql.match(/\bproject_id = 'p'/g)).toHaveLength(shared.length);
		expect(sql.match(/FROM plovent\.person_overrides\n\s+WHERE project_id = 'p'/g)).toHaveLength(
			sql.match(/FROM plovent\.person_overrides\b/g)?.length ?? 0,
		);
	});
});

/** A decimal's text, its trailing zeros dropped: each engine writes ten places its own way. */
const plain = (value: unknown) => {
	const text = String(value);
	return text.includes(".") ? text.replace(/0+$/, "").replace(/\.$/, "") : text;
};

describe.skipIf(!hasDuckDb() || !hasUv())(
	"`convertCurrency` written out, in both engines (test_query.py)",
	() => {
		const days = parseHistoricalCsv(HISTORICAL_CSV);
		const rows = [
			...denseRows(days, "2020-03-13", "2020-03-15"),
			...denseRows(days, "2023-12-31", "2024-01-01"),
			...denseRows(days, "2024-12-31", "2024-12-31"),
		];
		const views = [ratesView(["rates"], "2024-12-31")];
		/** The query's one value in each engine: `expression` over `FROM exchange_rate`, unless a query is given. */
		const amount = (expression: string, given?: string) => {
			const query =
				given ?? `SELECT CAST(${expression} AS VARCHAR) AS amount FROM exchange_rate LIMIT 1`;
			const duck = compileSql({ query, project_id: "p", views }, { dialect: "duckdb" }).sql;
			const basin = compileSql({ query, project_id: "p", views }).sql;
			const table = `CREATE TABLE rates AS SELECT * FROM (VALUES ${rows
				.map((row) => `('${row.currency}', '${row.date}', '${row.rate}')`)
				.join(", ")}) t(currency, date, rate)`;
			return [
				plain(duckRows(`${table};\n${duck}`)[0]?.amount),
				plain(
					datafusionWith(basin, {
						rates: { columns: { currency: "string", date: "string", rate: "string" }, rows },
					})[0]?.amount,
				),
			];
		};
		const both = (value: string) => [value, value];

		it("converts 100 dollars to euros on 2024-01-01 (test_currency_conversion)", () => {
			expect(amount("convertCurrency('USD', 'EUR', 100, DATE '2024-01-01')")).toEqual(
				both("90.49"),
			);
		});

		it("is 0 from an unknown currency, or none (test_currency_conversion_with_bogus_currency_from, _with_null_currency_from)", () => {
			expect(amount("convertCurrency('BOGUS', 'EUR', 100, DATE '2024-01-01')")).toEqual(both("0"));
			expect(amount("convertCurrency(NULL, 'EUR', 100, DATE '2024-01-01')")).toEqual(both("0"));
		});

		it("is 0 to an unknown currency (test_currency_conversion_with_bogus_currency_to)", () => {
			expect(amount("convertCurrency('USD', 'BOGUS', 100, DATE '2024-01-01')")).toEqual(both("0"));
		});

		it("reads the last day's rates without a date (test_currency_conversion_without_date)", () => {
			expect(amount("convertCurrency('USD', 'EUR', 100)")).toEqual(both("96.21"));
		});

		it("reads the last day's rates for a day after it, and none to no currency", () => {
			expect(amount("convertCurrency('USD', 'EUR', 100, DATE '2026-10-03')")).toEqual(
				both("96.21"),
			);
			// PostHog's dictionary answers a null key with null, not its default.
			expect(amount("convertCurrency('USD', NULL, 100, DATE '2024-01-01')")).toEqual(both("null"));
		});

		/** PostHog's nested calls, a step a CTE: each conversion of the one before's amount. */
		const steps = (start: string, pairs: Array<[string, string]>) => {
			const day = "DATE '2020-03-15'";
			const ctes = pairs.map(
				([from, to], i) =>
					`s${i + 1} AS (SELECT convertCurrency('${from}', '${to}', x, ${day}) AS x FROM s${i})`,
			);
			return `WITH s0 AS (SELECT ${start} AS x FROM exchange_rate LIMIT 1), ${ctes.join(", ")}
SELECT CAST(x AS VARCHAR) AS amount FROM s${pairs.length}`;
		};

		it("comes back to what it started from (test_currency_conversion_nested)", () => {
			expect(
				amount(
					"",
					steps("100", [
						["USD", "EUR"],
						["EUR", "USD"],
					]),
				),
			).toEqual(both("100"));
		});

		it("comes back exactly, through four currencies (test_currency_conversion_super_nested)", () => {
			expect(
				amount(
					"",
					steps("2123.4308", [
						["USD", "EUR"],
						["EUR", "GBP"],
						["GBP", "JPY"],
						["JPY", "USD"],
					]),
				),
			).toEqual(both("2123.4308"));
		});
	},
);
