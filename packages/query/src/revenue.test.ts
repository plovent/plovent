/**
 * The currency conversion revenue analytics and trends read, held to
 * PostHog's `convertCurrency` tests (`posthog/hogql/test/test_query.py` at
 * `938cae8f0d`: `test_currency_conversion*`), each run in DataFusion, Basin
 * SQL's engine, and DuckDB, over the rates of PostHog's `historical.csv` the
 * cases read, made dense as the rates tables are. Exactly: ten places cut,
 * as ClickHouse's `Decimal128(10)` arithmetic cuts them, so the four-hop
 * round trip comes back to `2123.4308`.
 */

import { ZERO_DECIMAL_CURRENCIES } from "@plovent/schema";
import { describe, expect, it } from "vitest";
import { denseRows, parseHistoricalCsv } from "../../warehouse/src/rates.ts";
import { LOCAL_CATALOG } from "./catalog.ts";
import { allRevenueViews, eventRevenueViews, type RevenueEvent } from "./revenue-events.ts";
import { HISTORICAL_CSV } from "../../warehouse/src/rates.fixture.ts";
import { checkDialect, DIALECTS, type DialectName } from "./dialect.ts";
import { datafusionWith, duckRows, hasDuckDb, hasUv } from "./engines.fixture.ts";
import {
	conversionSql,
	decimal,
	eventRevenueLabel,
	type RatesRef,
	ratesView,
	rateDay,
	REVENUE_VIEW_COLUMNS,
	REVENUE_VIEW_KINDS,
	revenueLabel,
	revenueViewName,
	stripeRevenueViews,
} from "./revenue.ts";

/** The days PostHog's cases read, and the CSV's last: every currency's rate, carried on. */
const days = parseHistoricalCsv(HISTORICAL_CSV);
const RATE_ROWS = [
	...denseRows(days, "2020-03-13", "2020-03-15"),
	...denseRows(days, "2023-12-31", "2024-01-01"),
	...denseRows(days, "2024-12-31", "2024-12-31"),
];
const RATES: RatesRef = { cte: "__exchange_rate", through: "2024-12-31" };

/** A conversion of `amount` from `from` to `to` on `day`, PostHog's `convertCurrency(from, to, amount, day)`. */
interface Converting {
	from: string | null;
	to: string;
	/** A number, or another conversion. */
	amount: string | Converting;
	day: string;
}

/** `convertCurrency` as SQL, nesting as PostHog's tests nest it: each conversion a subquery with its joins. */
function converted(dialect: DialectName, given: Converting, depth = 0): string {
	const engine = DIALECTS[dialect];
	const inner =
		typeof given.amount === "string"
			? `SELECT ${decimal(`'${given.amount}'`)} AS amount`
			: converted(dialect, given.amount, depth + 1);
	const from = given.from === null ? "CAST(NULL AS VARCHAR)" : `'${given.from}'`;
	const { joins, value } = conversionSql(engine, {
		amount: `q${depth}.amount`,
		currency: from,
		day: rateDay(engine, `TIMESTAMP '${given.day} 12:00:00'`, "UTC", RATES),
		base: given.to,
		rates: RATES,
		alias: `r${depth}`,
	});
	return `SELECT ${value} AS amount FROM (${inner}) q${depth}\n${joins}`;
}

function inEngines(given: Converting): string[] {
	const rates = ratesView(["rates"]);
	const answers: string[] = [];
	const duck = `WITH rates AS (SELECT * FROM (VALUES ${RATE_ROWS.map((row) => `('${row.currency}', '${row.date}', '${row.rate}')`).join(", ")}) t(currency, date, rate)),
__exchange_rate AS (${rates.sql.duckdb})
SELECT CAST(amount AS VARCHAR) AS amount FROM (${converted("duckdb", given)}) x`;
	answers.push(String(duckRows(duck)[0]?.amount));
	const basin = `WITH __exchange_rate AS (${rates.sql.r2sql})
SELECT CAST(amount AS VARCHAR) AS amount FROM (${converted("r2sql", given)}) x`;
	expect(checkDialect(typed(basin))).toEqual([]);
	answers.push(
		String(
			datafusionWith(basin, {
				rates: {
					columns: { currency: "string", date: "string", rate: "string" },
					rows: RATE_ROWS,
				},
			})[0]?.amount,
		),
	);
	return answers;
}

/**
 * What `checkDialect` reads: `DECIMAL(38,10)` is a type, which a call's
 * pattern would take for a function. Basin SQL's reference does not list
 * decimals; DataFusion, its engine, has them, and its answers name them.
 */
const typed = (sql: string) => sql.replaceAll(/DECIMAL\(\d+,\d+\)/g, "DECIMAL");

/** A decimal's text, its trailing zeros dropped, as each engine writes a decimal of ten places differently. */
const plain = (text: string) =>
	text.includes(".") ? text.replace(/0+$/, "").replace(/\.$/, "") : text;

describe.skipIf(!hasDuckDb() || !hasUv())(
	"convertCurrency (test_query.py), in both engines",
	() => {
		const expectAmount = (given: Converting, amount: string) => {
			expect(inEngines(given).map(plain)).toEqual([amount, amount]);
		};

		it("converts 100 dollars to euros on 2024-01-01 (test_currency_conversion)", () => {
			expectAmount({ from: "USD", to: "EUR", amount: "100", day: "2024-01-01" }, "90.49");
		});

		it("is 0 from an unknown currency (test_currency_conversion_with_bogus_currency_from)", () => {
			expectAmount({ from: "BOGUS", to: "EUR", amount: "100", day: "2024-01-01" }, "0");
		});

		it("is 0 from no currency, and fails nothing (test_currency_conversion_with_null_currency_from)", () => {
			expectAmount({ from: null, to: "EUR", amount: "100", day: "2024-01-01" }, "0");
			expectAmount({ from: "USD", to: "EUR", amount: "100", day: "2024-01-01" }, "90.49");
		});

		it("is 0 to an unknown currency (test_currency_conversion_with_bogus_currency_to)", () => {
			expectAmount({ from: "USD", to: "BOGUS", amount: "100", day: "2024-01-01" }, "0");
		});

		it("reads the last day's rates after the last day (test_currency_conversion_without_date)", () => {
			// PostHog's dictionary's last range runs on: today, 2026, reads 2024-12-31's rates.
			expectAmount({ from: "USD", to: "EUR", amount: "100", day: "2026-10-03" }, "96.21");
		});

		it("comes back to what it started from (test_currency_conversion_nested)", () => {
			expectAmount(
				{
					from: "EUR",
					to: "USD",
					amount: { from: "USD", to: "EUR", amount: "100", day: "2020-03-15" },
					day: "2020-03-15",
				},
				"100",
			);
		});

		it("comes back exactly, through four currencies (test_currency_conversion_super_nested)", () => {
			const day = "2020-03-15";
			expectAmount(
				{
					from: "JPY",
					to: "USD",
					amount: {
						from: "GBP",
						to: "JPY",
						amount: {
							from: "EUR",
							to: "GBP",
							amount: { from: "USD", to: "EUR", amount: "2123.4308", day },
							day,
						},
						day,
					},
					day,
				},
				"2123.4308",
			);
		});

		it("keeps an amount already in the base currency as it is, rates or none", () => {
			expectAmount(
				{ from: "EUR", to: "EUR", amount: "12.3456789", day: "1999-06-01" },
				"12.3456789",
			);
		});

		it("cuts each step at ten places, toward zero, as ClickHouse's decimals do", () => {
			// 9764 / 156.6507 = 62.3297565858… cut; times 0.7970 = 49.67681599888… cut.
			expectAmount({ from: "JPY", to: "GBP", amount: "9764", day: "2025-05-23" }, "49.6768159988");
			expectAmount(
				{ from: "JPY", to: "GBP", amount: "-9764", day: "2025-05-23" },
				"-49.6768159988",
			);
			// 1005 / 156.6507 = 6.41554745685…: the division alone, cut where rounding would go up.
			expectAmount({ from: "JPY", to: "USD", amount: "1005", day: "2025-05-23" }, "6.4155474568");
		});

		it("is 0 before the rates begin, but for the same currency", () => {
			expectAmount({ from: "USD", to: "EUR", amount: "100", day: "1999-12-31" }, "0");
		});
	},
);

describe("the revenue views' names (test_core.py)", () => {
	it.each([
		["Stripe", null, "stripe"],
		["Stripe", "prod", "stripe.prod"],
		["Stripe", "prod_", "stripe.prod"],
		["Stripe", "_prod", "stripe.prod"],
		["Stripe", "_prod_", "stripe.prod"],
		["Stripe", "", "stripe"],
	])("a %s source with prefix %j is %s", (type, prefix, label) => {
		expect(revenueLabel(type, prefix)).toBe(label);
	});

	it.each([
		["charge_succeeded", "revenue_analytics.events.charge_succeeded"],
		["charge.succeeded", "revenue_analytics.events.charge_succeeded"],
		["charge-succeeded", "revenue_analytics.events.charge_succeeded"],
		["charge$succeeded", "revenue_analytics.events.charge_succeeded"],
		["charge123succeeded", "revenue_analytics.events.charge123succeeded"],
		["charge*!@#%^#$succeeded", "revenue_analytics.events.charge________succeeded"],
	])("an event %j is %s (test_get_view_prefix_for_event)", (event, label) => {
		expect(eventRevenueLabel(event)).toBe(label);
	});

	it("name each of the six by PostHog's suffix", () => {
		expect(REVENUE_VIEW_KINDS.map((kind) => revenueViewName("stripe.prod", kind))).toEqual([
			"stripe.prod.charge_revenue_view",
			"stripe.prod.customer_revenue_view",
			"stripe.prod.mrr_revenue_view",
			"stripe.prod.product_revenue_view",
			"stripe.prod.revenue_item_revenue_view",
			"stripe.prod.subscription_revenue_view",
		]);
	});
});

describe("Stripe's zero-decimal currencies (test_orchestrator.py)", () => {
	it("take in yen and won, not dollars (test_zero_decimal_currencies)", () => {
		expect(ZERO_DECIMAL_CURRENCIES).toContain("JPY");
		expect(ZERO_DECIMAL_CURRENCIES).toContain("KRW");
		expect(ZERO_DECIMAL_CURRENCIES).not.toContain("USD");
	});
});

describe("the revenue views, as Basin SQL takes them", () => {
	const table = (location: string, columns: string[]) => ({ location, columns });
	const full = {
		label: "stripe",
		include_invoiceless_charges: true,
		tables: {
			charge: table("warehouse.charge", [
				"id",
				"status",
				"created",
				"invoice",
				"currency",
				"customer",
				"amount_captured",
				"metadata",
			]),
			customer: table("warehouse.customer", [
				"id",
				"created",
				"name",
				"email",
				"phone",
				"address",
				"metadata",
			]),
			invoice: table("warehouse.invoice", ["id", "created", "customer", "discount", "metadata"]),
			lines: table("warehouse.lines", []),
			product: table("warehouse.product", ["id", "name"]),
			subscription: table("warehouse.subscription", [
				"id",
				"plan",
				"customer",
				"status",
				"created",
				"ended_at",
				"metadata",
			]),
		},
	};
	const options = (zone: string) => ({
		base: "EUR" as const,
		zone,
		now: new Date("2025-05-31T00:00:00Z"),
		rates: RATES,
		anchor: "warehouse.charge",
	});

	it.each(["UTC", "Europe/Berlin"])("use only what Basin SQL documents, in %s", (zone) => {
		for (const view of stripeRevenueViews(full, options(zone))) {
			expect(checkDialect(typed(view.sql.r2sql)), view.name).toEqual([]);
		}
	});

	it("are each of no rows where their table is not synced, but the MRR, which reads the others", () => {
		const views = stripeRevenueViews({ ...full, tables: {} }, options("UTC"));
		expect(views.map((view) => view.name)).toEqual([
			"stripe.charge_revenue_view",
			"stripe.customer_revenue_view",
			"stripe.product_revenue_view",
			"stripe.subscription_revenue_view",
			"stripe.revenue_item_revenue_view",
			"stripe.mrr_revenue_view",
		]);
		for (const view of views.slice(0, 5)) {
			expect(view.sql.r2sql).toMatch(/FROM warehouse\.charge WHERE false$/);
		}
		expect(views[5]?.uses).toEqual([
			"__stripe__revenue_item_revenue_view",
			"__stripe__subscription_revenue_view",
		]);
	});

	it("leave out charges with an invoice-less charge's revenue where the source says", () => {
		const items = (include: boolean) =>
			stripeRevenueViews({ ...full, include_invoiceless_charges: include }, options("UTC")).find(
				(view) => view.name === "stripe.revenue_item_revenue_view",
			);
		expect(items(true)?.scans.map((scan) => scan.location)).toEqual([
			"warehouse.lines",
			"warehouse.charge",
		]);
		expect(items(false)?.scans.map((scan) => scan.location)).toEqual(["warehouse.lines"]);
	});
});

describe("an event's views, as Basin SQL takes them", () => {
	const event: RevenueEvent = {
		event: "purchase.done",
		revenue_property: "revenue",
		currency: { property: "currency" },
		currency_aware_decimal: true,
		product_property: "product",
		coupon_property: "coupon",
		subscription_property: "subscription",
		subscription_dropoff_days: 45,
		subscription_dropoff_mode: "last_event",
	};
	const options = (zone: string) => ({
		base: "EUR" as const,
		zone,
		now: new Date("2025-05-31T00:00:00Z"),
		rates: RATES,
		test: {
			type: "person" as const,
			key: "email",
			operator: "not_icontains" as const,
			value: ["@test"],
		},
		groupTypes: ["company", null, "team"],
	});
	const made = {
		catalog: LOCAL_CATALOG,
		dialect: DIALECTS.r2sql,
		lag: 3_600_000,
		project: "p",
		window: { from: new Date("2025-05-01T00:00:00Z"), to: new Date("2025-06-01T00:00:00Z") },
	};

	it("are named as PostHog names them, the event's other characters underscores", () => {
		expect(eventRevenueViews(event, options("UTC")).map((view) => view.name)).toEqual([
			"revenue_analytics.events.purchase_done.charge_events_revenue_view",
			"revenue_analytics.events.purchase_done.customer_events_revenue_view",
			"revenue_analytics.events.purchase_done.product_events_revenue_view",
			"revenue_analytics.events.purchase_done.subscription_events_revenue_view",
			"revenue_analytics.events.purchase_done.revenue_item_events_revenue_view",
			"revenue_analytics.events.purchase_done.mrr_events_revenue_view",
		]);
	});

	it.each(["UTC", "Europe/Berlin"])("use only what Basin SQL documents, in %s", (zone) => {
		for (const view of eventRevenueViews(event, options(zone))) {
			const sql = view.make?.(made).sql ?? "";
			expect(checkDialect(typed(sql)), view.name).toEqual([]);
		}
	});

	it("read the request's window, but the MRR view, which reads its own", () => {
		const windows = eventRevenueViews(event, options("UTC")).map((view) => [
			view.name.split(".").at(-1),
			view.window,
		]);
		expect(windows).toEqual([
			["charge_events_revenue_view", true],
			["customer_events_revenue_view", true],
			["product_events_revenue_view", true],
			["subscription_events_revenue_view", true],
			["revenue_item_events_revenue_view", true],
			["mrr_events_revenue_view", false],
		]);
		const mrr = eventRevenueViews(event, options("UTC"))[5]?.make?.({ ...made, window: null });
		// From the start of April, 60 days before the end of May, less the 45 days' dropoff.
		expect(
			mrr?.scans.filter((scan) => scan.table === "events").map((scan) => scan.happened),
		).toEqual([
			{ from: new Date("2025-04-01T00:00:00Z"), to: new Date("2025-06-01T00:00:00Z") },
			{ from: new Date("2025-02-15T00:00:00Z"), to: new Date("2025-06-01T00:00:00Z") },
		]);
	});

	it("have no product or subscription, and no MRR, where the event names no property for them", () => {
		const views = eventRevenueViews(
			{ ...event, product_property: null, subscription_property: null },
			options("UTC"),
		);
		for (const view of views.filter((view) => !/(charge|customer|revenue_item)_/.test(view.name))) {
			expect(view.make?.(made).sql, view.name).toMatch(/WHERE false$/);
			expect(view.window, view.name).toBe(false);
		}
	});

	it("are joined with every source's of their kind in `revenue_analytics.all`", () => {
		const stripe = stripeRevenueViews(
			{ label: "stripe", include_invoiceless_charges: true, tables: {} },
			{ ...options("UTC"), anchor: "warehouse.charge" },
		);
		const all = allRevenueViews([...stripe, ...eventRevenueViews(event, options("UTC"))]);
		expect(all.map((view) => [view.name, view.uses])).toEqual([
			[
				"revenue_analytics.all.charge_revenue_view",
				[
					"__stripe__charge_revenue_view",
					"__revenue_analytics__events__purchase_done__charge_events_revenue_view",
				],
			],
			[
				"revenue_analytics.all.customer_revenue_view",
				[
					"__stripe__customer_revenue_view",
					"__revenue_analytics__events__purchase_done__customer_events_revenue_view",
				],
			],
			[
				"revenue_analytics.all.mrr_revenue_view",
				[
					"__stripe__mrr_revenue_view",
					"__revenue_analytics__events__purchase_done__mrr_events_revenue_view",
				],
			],
			[
				"revenue_analytics.all.product_revenue_view",
				[
					"__stripe__product_revenue_view",
					"__revenue_analytics__events__purchase_done__product_events_revenue_view",
				],
			],
			[
				"revenue_analytics.all.revenue_item_revenue_view",
				[
					"__stripe__revenue_item_revenue_view",
					"__revenue_analytics__events__purchase_done__revenue_item_events_revenue_view",
				],
			],
			[
				"revenue_analytics.all.subscription_revenue_view",
				[
					"__stripe__subscription_revenue_view",
					"__revenue_analytics__events__purchase_done__subscription_events_revenue_view",
				],
			],
		]);
		expect(all[0]?.sql.r2sql).toBe(
			`SELECT ${REVENUE_VIEW_COLUMNS.charge.map((column) => column.name).join(", ")} FROM __stripe__charge_revenue_view
    UNION ALL
    SELECT ${REVENUE_VIEW_COLUMNS.charge.map((column) => column.name).join(", ")} FROM __revenue_analytics__events__purchase_done__charge_events_revenue_view`,
		);
	});
});
