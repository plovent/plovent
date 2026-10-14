/**
 * Revenue analytics in SQL (API.md §5.35): PostHog's currency conversion,
 * which trends read too, and its six revenue views of a Stripe source
 * (`products/revenue_analytics/backend/views/` and
 * `posthog/hogql/printer/clickhouse.py`'s `convertCurrency` at `938cae8f0d`,
 * MIT), each a query over the source's synced tables, the invoice lines
 * derived from them (`packages/warehouse/src/revenue-lines.ts`) and the
 * exchange rates (`packages/warehouse/src/rates.ts`).
 *
 * ## The conversion
 *
 * PostHog's `convertCurrency(from, to, amount, date)` prints as
 * `if(from = to, amount, if(rate(from) = 0, 0, amount / rate(from) * rate(to)))`
 * in `Decimal128(10)`, `divideDecimal` and `multiplyDecimal` each cutting its
 * result at ten places, and an unknown or null currency's rate 0. Here:
 *
 * ```sql
 * CASE WHEN A IS NULL THEN NULL WHEN F = 'B' THEN A
 *      WHEN coalesce(rf.rate, 0) = 0 THEN 0
 *      ELSE trunc10(trunc10(A / rf.rate) * coalesce(rt.rate, 0)) END
 * -- LEFT JOIN rates rf ON rf.currency = F AND rf.date = D
 * -- LEFT JOIN rates rt ON rt.currency = 'B' AND rt.date = D
 * ```
 *
 * `D` is the day in the project's time zone, PostHog's team zone, and no
 * later than the last day the rates hold: a later day reads that one's, as
 * PostHog's last range runs on. The rates are dense, a row every day
 * (`rates.ts`), so the lookup is an equi-join: Basin SQL has no as-of join.
 * Ten places are cut, not rounded, in both engines, exactly: DataFusion's
 * decimal division keeps fourteen places and its remainder is exact, so the
 * cut is `x - x % 1e-10`; DuckDB divides decimals as doubles, so there the
 * arithmetic is done in integers of 1e-10, `//` truncating as ClickHouse does.
 */

import { type CurrencyCode, EXCHANGE_RATE_TABLE, ZERO_DECIMAL_CURRENCIES } from "@plovent/schema";
import { type Dialect, type DialectName, DIALECTS, isUtc, literal } from "./dialect.ts";
import type { Catalog, LateArrivals, Scan, TimeWindow } from "./types.ts";
import { Zone } from "./zone.ts";

/** Amounts and rates as PostHog's `Decimal(…, 10)`, with room for amounts its `Decimal64` cannot hold. */
export const DECIMAL = "DECIMAL(38,10)";

const UNIT = `CAST('0.0000000001' AS ${DECIMAL})`;
const SCALE = "10000000000";

/** Decimal arithmetic cut at ten places, as ClickHouse's `divideDecimal` and `multiplyDecimal` cut it. */
interface Decimals {
	/** `a / b`, cut; null where `b` is 0. Both of ten places. */
	divide(a: string, b: string): string;
	/** `a * b`, cut. Both of ten places. */
	multiply(a: string, b: string): string;
}

function decimals(dialect: Dialect): Decimals {
	if (dialect.name === "r2sql") {
		const cut = (x: string) => `CAST((${x}) - ((${x}) % ${UNIT}) AS ${DECIMAL})`;
		return {
			divide: (a, b) => cut(`(${a}) / nullif(${b}, 0)`),
			multiply: (a, b) => cut(`(${a}) * (${b})`),
		};
	}
	// DuckDB divides decimals as doubles: integers of 1e-10 instead, `//` cutting toward zero.
	const units = (x: string) => `CAST((${x}) * ${SCALE} AS HUGEINT)`;
	const decimal = (u: string) => `(CAST(${u} AS DECIMAL(38,0)) * ${UNIT})`;
	return {
		divide: (a, b) => decimal(`(${units(a)} * ${SCALE}) // nullif(${units(b)}, 0)`),
		multiply: (a, b) => decimal(`(${units(a)} * ${units(b)}) // ${SCALE}`),
	};
}

/** An expression as a decimal of ten places. */
export const decimal = (x: string) => `CAST(${x} AS ${DECIMAL})`;

/** Epoch seconds, a number or its text, as a UTC timestamp without a zone: what `events.timestamp` is. */
export function epochTimestamp(dialect: Dialect, seconds: string): string {
	return dialect.name === "r2sql"
		? `to_timestamp(TRY_CAST(${seconds} AS BIGINT))`
		: `epoch_ms(TRY_CAST(${seconds} AS BIGINT) * 1000)`;
}

/** The rates a conversion reads: their view, and the last day they hold. */
export interface RatesRef {
	/** The CTE the rates are read through (`ratesView`). */
	cte: string;
	/** `YYYY-MM-DD`: a later day reads this one's rates. */
	through: string;
}

/**
 * The day a UTC timestamp falls on in `zone`, as a date: no later than the
 * rates' last, which a later day's conversion reads.
 */
export function rateDay(
	dialect: Dialect,
	timestamp: string,
	zone: string,
	rates: RatesRef | null,
): string {
	const local = isUtc(zone)
		? timestamp
		: dialect.name === "r2sql"
			? `to_local_time(${dialect.local(timestamp, zone)})`
			: dialect.local(timestamp, zone);
	const day = `CAST(${local} AS DATE)`;
	return rates ? `least(${day}, DATE ${literal(rates.through)})` : day;
}

/**
 * An amount converted to the base currency, PostHog's `convertCurrency`:
 * the value, and the two joins to the rates it reads, `<alias>_f` and
 * `<alias>_t`, on the currency's `day`. `amount` is of ten places, null
 * where it is no number; `currency` upper-cased, null where there is none,
 * which converts to 0 as an unknown one does. Without rates, only an amount
 * already in the base currency is kept, and any other is 0, as PostHog's
 * empty dictionary answers.
 */
export function conversionSql(
	dialect: Dialect,
	given: {
		amount: string;
		currency: string;
		day: string;
		base: string;
		rates: RatesRef | null;
		alias: string;
	},
): { joins: string; value: string } {
	const { amount, currency, base, rates, alias } = given;
	const zero = decimal("0");
	if (!rates) {
		return {
			joins: "",
			value: `CASE WHEN ${amount} IS NULL THEN NULL WHEN ${currency} = ${literal(base)} THEN ${amount} ELSE ${zero} END`,
		};
	}
	const from = `${alias}_f`;
	const to = `${alias}_t`;
	const ops = decimals(dialect);
	const joins = [
		`LEFT JOIN ${rates.cte} ${from} ON ${from}.currency = ${currency} AND ${from}.date = ${given.day}`,
		`LEFT JOIN ${rates.cte} ${to} ON ${to}.currency = ${literal(base)} AND ${to}.date = ${given.day}`,
	].join("\n");
	const value = `CASE WHEN ${amount} IS NULL THEN NULL
        WHEN ${currency} = ${literal(base)} THEN ${amount}
        WHEN coalesce(${from}.rate, ${zero}) = ${zero} THEN ${zero}
        ELSE ${ops.multiply(ops.divide(amount, `${from}.rate`), `coalesce(${to}.rate, ${zero})`)} END`;
	return { joins, value };
}

/** `a / b`, cut at ten places as PostHog's `divideDecimal` cuts it. */
export function divideCut(dialect: Dialect, a: string, b: string): string {
	return decimals(dialect).divide(a, b);
}

/**
 * PostHog's `convertCurrency(from, to, amount, date)` written in a query,
 * as one expression: each rate a subquery of the rates' CTE on the
 * currency and the day, which DataFusion and DuckDB both turn into joins.
 * The day is `date` as a date, no later than the rates' last; without one,
 * the rates' last day, as PostHog's `today()` reads today's. Neither
 * currency is upper-cased, as PostHog's function does not; an unknown one
 * converts to 0, and a null `to` to null, as its dictionary answers.
 */
export function convertCurrencySql(
	dialect: Dialect,
	given: { from: string; to: string; amount: string; date: string | null; rates: RatesRef },
): string {
	const { from, to, rates } = given;
	const zero = decimal("0");
	const last = `DATE ${literal(rates.through)}`;
	const day = given.date === null ? last : `least(CAST((${given.date}) AS DATE), ${last})`;
	const rate = (currency: string) =>
		`(SELECT max(__r.rate) FROM ${rates.cte} __r WHERE __r.currency = (${currency}) AND __r.date = ${day})`;
	const amount = decimal(`(${given.amount})`);
	const ops = decimals(dialect);
	const toRate = `CASE WHEN (${to}) IS NULL THEN NULL ELSE coalesce(${rate(to)}, ${zero}) END`;
	return `(CASE WHEN (${from}) = (${to}) THEN ${amount}
        WHEN coalesce(${rate(from)}, ${zero}) = ${zero} THEN ${zero}
        ELSE ${ops.multiply(ops.divide(amount, rate(from)), toRate)} END)`;
}

// ---------------------------------------------------------------------------
// Views over tables.

/**
 * What a view over the events is made with, request by request: the build's
 * tables and engine, the project, and the window the request reads, if any.
 */
export interface ViewMade {
	catalog: Catalog;
	dialect: Dialect;
	/** How late an event may arrive after it happened: `BuildOptions.lag_ms`. */
	lag: number;
	late?: LateArrivals;
	project: string;
	window: TimeWindow | null;
}

/** A view made for a request: its SQL, and what it scans each time it is evaluated. */
export interface MadeView {
	sql: string;
	scans: Scan[];
}

/** A table SQL reads that is a query over others (API.md §6.2), defined as a CTE only where a query names it. */
export interface SqlView {
	/** What SQL reads it by: `exchange_rate`, `stripe.charge_revenue_view`. */
	name: string;
	/** The CTE it is defined as: a name of this API's own. */
	cte: string;
	/**
	 * Its definition in each engine, reading other views by their CTEs and
	 * tables where they live. None for a view over the events: `make` makes it.
	 */
	sql?: Readonly<Record<DialectName, string>>;
	/** A view over the events, made for each request: its SQL and what it scans. */
	make?: (made: ViewMade) => MadeView;
	/** Whether `make` reads the events of the request's window, which the request must give. */
	window?: boolean;
	/** Why it cannot be read here, where it cannot: a query reading it is refused, saying so. */
	refused?: string;
	/** The views it reads, by CTE, once each time it reads one. */
	uses: readonly string[];
	/** The tables it reads, once each time it reads one: where each lives, and the columns read. */
	scans: ReadonlyArray<{ location: string; columns: readonly string[] }>;
	/** Its columns, as `GET /v0/schema` describes them. */
	columns: readonly ViewColumn[];
	description: string;
	/** The rates' view's last day (`ratesView`): what `convertCurrency` in a query reads up to. */
	through?: string;
}

export type ViewColumnType = "string" | "timestamp" | "boolean" | "json" | "decimal" | "date";

export interface ViewColumn {
	name: string;
	type: ViewColumnType;
	description: string;
}

/** The CTE the exchange rates are read through, by the views and by a query naming `exchange_rate`. */
export const RATES_CTE = "__exchange_rate";

/**
 * `exchange_rate`, PostHog's table of the same name: a currency's units per
 * US dollar on a day, every day of every currency from the rates' tables.
 */
/** A view defined once, its SQL in each engine. */
export type DefinedView = SqlView & { sql: Readonly<Record<DialectName, string>> };

export function ratesView(locations: readonly string[], through?: string): DefinedView {
	const sql = locations
		.map(
			(location) =>
				`SELECT currency, CAST(date AS DATE) AS date, CAST(rate AS ${DECIMAL}) AS rate FROM ${location}`,
		)
		.join("\n    UNION ALL\n    ");
	return {
		name: EXCHANGE_RATE_TABLE,
		cte: RATES_CTE,
		sql: { r2sql: sql, duckdb: sql },
		uses: [],
		scans: locations.map((location) => ({ location, columns: ["currency", "date", "rate"] })),
		columns: [
			{ name: "currency", type: "string", description: "An ISO 4217 code, such as `EUR`" },
			{ name: "date", type: "date", description: "The day the rate is of" },
			{
				name: "rate",
				type: "decimal",
				description: "Units of the currency per US dollar that day, to ten places",
			},
		],
		description:
			"Exchange rates, PostHog's: each currency's units per US dollar, every day from 2000 to the last refresh, a day without a rate of its own carrying its last",
		...(through === undefined ? {} : { through }),
	};
}

/** The six views of a revenue source, by PostHog's kind. */
export const REVENUE_VIEW_KINDS = [
	"charge",
	"customer",
	"mrr",
	"product",
	"revenue_item",
	"subscription",
] as const;
export type RevenueViewKind = (typeof REVENUE_VIEW_KINDS)[number];

const s = (name: string, description: string): ViewColumn => ({
	name,
	type: "string",
	description,
});
const t = (name: string, description: string): ViewColumn => ({
	name,
	type: "timestamp",
	description,
});

/** PostHog's currency fields (`BASE_CURRENCY_FIELDS`), which the charge and revenue item views end with. */
const CURRENCY_COLUMNS: readonly ViewColumn[] = [
	s("original_currency", "The currency charged, upper-cased"),
	{
		name: "original_amount",
		type: "decimal",
		description: "The amount charged, in its currency's smallest unit",
	},
	{
		name: "enable_currency_aware_divider",
		type: "boolean",
		description: "Whether the currency is one Stripe counts in whole units, so the divider is 1",
	},
	{ name: "currency_aware_divider", type: "decimal", description: "1 or 100" },
	{
		name: "currency_aware_amount",
		type: "decimal",
		description: "The amount in its currency: `original_amount` over the divider",
	},
	s("currency", "The project's base currency"),
	{
		name: "amount",
		type: "decimal",
		description: "The amount in the base currency, at its day's rate",
	},
];

/** Each view's columns, PostHog's (`views/schemas/`) in its order; the customer's two more. */
export const REVENUE_VIEW_COLUMNS: Readonly<Record<RevenueViewKind, readonly ViewColumn[]>> = {
	charge: [
		s("id", "The charge"),
		s("source_label", "The source: `stripe`, or `stripe.<prefix>`"),
		t("timestamp", "When it was made"),
		s("customer_id", "Its customer"),
		s("invoice_id", "Its invoice, if any"),
		s("session_id", "None, for a Stripe source"),
		s("event_name", "None, for a Stripe source"),
		...CURRENCY_COLUMNS,
	],
	customer: [
		s("id", "The customer"),
		s("source_label", "The source"),
		t("timestamp", "When it was made"),
		s("name", "Its name"),
		s("email", "Its email"),
		s("phone", "Its phone"),
		{ name: "address", type: "json", description: "Its address, as JSON text" },
		{ name: "metadata", type: "json", description: "Its metadata, as JSON text" },
		s("country", "Its address's country"),
		s("cohort", "The month of its first invoice, `YYYY-MM`, in the project's time zone"),
		s("initial_coupon", "Its first invoice's coupon's name"),
		s("initial_coupon_id", "Its first invoice's coupon"),
		s(
			"posthog_person_distinct_id",
			"The distinct id it is a person's by: its metadata's `posthog_person_distinct_id`, else the newest of its subscriptions', charges' and invoices'",
		),
		s(
			"posthog_person_distinct_id_source",
			"Where that came from: `customer`, or `subscription::<id>`, `charge::<id>`, `invoice::<id>`",
		),
	],
	mrr: [
		s("source_label", "The source"),
		s("customer_id", "The customer"),
		s("subscription_id", "The subscription"),
		{
			name: "mrr",
			type: "decimal",
			description:
				"Its recurring revenue in its latest month, in the base currency: now, not a history",
		},
	],
	product: [s("id", "The product"), s("source_label", "The source"), s("name", "Its name")],
	revenue_item: [
		s("id", "The line, and `_<month>` where its period is several months"),
		s("invoice_item_id", "The invoice line, or the charge"),
		s("source_label", "The source"),
		t("timestamp", "The month's start: the period's start that many months on"),
		t("created_at", "When the invoice, or the charge, was made"),
		{
			name: "is_recurring",
			type: "boolean",
			description: "Whether its invoice is a subscription's",
		},
		s("product_id", "Its product"),
		s("customer_id", "Its customer"),
		s("group_0_key", "None, for a Stripe source"),
		s("group_1_key", "None, for a Stripe source"),
		s("group_2_key", "None, for a Stripe source"),
		s("group_3_key", "None, for a Stripe source"),
		s("group_4_key", "None, for a Stripe source"),
		s("invoice_id", "Its invoice"),
		s("subscription_id", "Its invoice's subscription"),
		s("session_id", "None, for a Stripe source"),
		s("event_name", "None, for a Stripe source"),
		s("coupon", "Its invoice's coupon's name"),
		s("coupon_id", "Its invoice's coupon"),
		...CURRENCY_COLUMNS,
	],
	subscription: [
		s("id", "The subscription"),
		s("source_label", "The source"),
		s("plan_id", "Its plan, where it has one"),
		s("product_id", "Its plan's product"),
		s("customer_id", "Its customer"),
		s("status", "Its status"),
		t("started_at", "When it was made"),
		t("ended_at", "When it ended, if it has"),
		{ name: "metadata", type: "json", description: "Its metadata, as JSON text" },
	],
};

const DESCRIPTIONS: Readonly<Record<RevenueViewKind, string>> = {
	charge: "Every succeeded charge, its captured amount converted: refunds are not taken off",
	customer: "Every customer, once, with the month of its first invoice and the person it is",
	mrr: "Each subscription's recurring revenue in its latest month, now: the month of now less 60 days on",
	product: "Every product",
	revenue_item:
		"Revenue: each paid invoice's lines, each a row a month over its period, and charges with no invoice",
	subscription: "Every subscription",
};

/** A synced table a view reads: where it lives, and the columns it has. */
export interface ViewTable {
	location: string;
	columns: readonly string[];
}

/** One revenue source: a Stripe source the project syncs, with revenue analytics on. */
export interface RevenueSource {
	/** `stripe`, or `stripe.<prefix>`, the prefix's underscores trimmed: the views' names' first part, and their `source_label`. */
	label: string;
	/** Whether charges with no invoice are revenue too: PostHog's `include_invoiceless_charges`. */
	include_invoiceless_charges: boolean;
	/** Its synced tables, those it has: `lines` is the Invoice table's lines (`revenue-lines.ts`). */
	tables: Partial<
		Record<"charge" | "customer" | "invoice" | "lines" | "product" | "subscription", ViewTable>
	>;
}

export interface RevenueViewOptions {
	/** The project's base currency. */
	base: CurrencyCode;
	/** The project's time zone: a day's rate, a month's start and a cohort are its. */
	zone: string;
	/** Now, which the MRR view looks back from. */
	now: Date;
	/** The rates, where there are any. */
	rates: RatesRef | null;
	/** A table every view may read, where one of its own is missing: Basin SQL refuses a query that reads none. */
	anchor: string | null;
}

/** PostHog's `view_prefix_for_source`: `stripe`, or `stripe.<prefix>` with its underscores trimmed. */
export function revenueLabel(sourceType: string, prefix: string | null): string {
	const trimmed = (prefix ?? "").replace(/^_+|_+$/g, "");
	return trimmed === "" ? sourceType.toLowerCase() : `${sourceType.toLowerCase()}.${trimmed}`;
}

/** PostHog's `view_prefix_for_event`: every character not a letter or a digit an underscore. */
export function eventRevenueLabel(event: string): string {
	return `revenue_analytics.events.${event.replace(/[^a-zA-Z0-9]/g, "_")}`;
}

/** A view's name: its source's label and PostHog's suffix, `stripe.charge_revenue_view`. */
export const revenueViewName = (label: string, kind: RevenueViewKind) =>
	`${label}.${kind}_revenue_view`;

/** A view's CTE: the name, `.` as `__`, behind this API's `__`. */
export const revenueViewCte = (label: string, kind: RevenueViewKind) =>
	`__${revenueViewName(label, kind).replaceAll(".", "__")}`;

/** A column as SQL reads it, or a typed null where the table has none. */
function column(table: ViewTable, name: string, alias: string, type = "VARCHAR"): string {
	return table.columns.includes(name) ? `${alias}."${name}"` : `CAST(NULL AS ${type})`;
}

/** Text at a path into a JSON column, null where there is none: `json_as_text` a key at a time. */
function jsonAt(dialect: Dialect, json: string, ...keys: string[]): string {
	let sql = json;
	for (const key of keys) sql = dialect.jsonText(sql, literal(key));
	return sql;
}

/** A view with no rows, but its columns: where a table it reads is not synced, as PostHog's `SelectQuery.empty`. */
export function emptySql(kind: RevenueViewKind, anchor: string | null): string {
	const types: Record<ViewColumnType, string> = {
		string: "VARCHAR",
		json: "VARCHAR",
		timestamp: "TIMESTAMP",
		boolean: "BOOLEAN",
		decimal: DECIMAL,
		date: "DATE",
	};
	const columns = REVENUE_VIEW_COLUMNS[kind].map(
		(c) => `CAST(NULL AS ${types[c.type]}) AS ${c.name}`,
	);
	return `SELECT ${columns.join(", ")}${anchor ? ` FROM ${anchor}` : ""} WHERE false`;
}

/** Stripe's zero-decimal currencies, as a list for `IN`. */
export const ZERO_DECIMAL = `(${ZERO_DECIMAL_CURRENCIES.map(literal).join(", ")})`;

/**
 * The currency fields of a row, inside its query, from its currency and
 * amount as SQL: PostHog's `original_currency`, `original_amount`,
 * `currency_aware_divider` and `currency_aware_amount`, and the day its
 * rate is of.
 */
function currencyInner(
	dialect: Dialect,
	options: RevenueViewOptions,
	currency: string,
	amount: string,
	timestamp: string,
): string {
	const original = `upper(${currency})`;
	const divider = `CASE WHEN ${original} IN ${ZERO_DECIMAL} THEN ${decimal("1")} ELSE ${decimal("100")} END`;
	return [
		`${original} AS original_currency`,
		`${decimal(amount)} AS original_amount`,
		`${original} IN ${ZERO_DECIMAL} AS enable_currency_aware_divider`,
		`${divider} AS currency_aware_divider`,
		`${divideCut(dialect, decimal(amount), divider)} AS currency_aware_amount`,
		`${rateDay(dialect, timestamp, options.zone, options.rates)} AS rate_day`,
	].join(",\n            ");
}

/**
 * The currency fields read out of the inner query `inner`, and the amount
 * converted on its day: divided by `months` where a line is spread over
 * several, cut as PostHog's `divideDecimal` cuts it.
 */
function currencyOuter(
	dialect: Dialect,
	options: RevenueViewOptions,
	inner: string,
	alias: string,
	months: string | null,
): { select: string; joins: string } {
	const converted = conversionSql(dialect, {
		amount: `${inner}.currency_aware_amount`,
		currency: `${inner}.original_currency`,
		day: `${inner}.rate_day`,
		base: options.base,
		rates: options.rates,
		alias,
	});
	const amount = months ? divideCut(dialect, converted.value, decimal(months)) : converted.value;
	return {
		select: [
			`${inner}.original_currency`,
			`${inner}.original_amount`,
			`${inner}.enable_currency_aware_divider`,
			`${inner}.currency_aware_divider`,
			`${inner}.currency_aware_amount`,
			`${literal(options.base)} AS currency`,
			`${amount} AS amount`,
		].join(",\n        "),
		joins: converted.joins,
	};
}

/** The rows a view's table is read as, with what the estimate reads of it. */
interface Built {
	sql: string;
	scans: Array<{ location: string; columns: string[] }>;
	uses: string[];
}

const ratesUses = (options: RevenueViewOptions) =>
	options.rates ? [options.rates.cte, options.rates.cte] : [];

function chargeView(
	dialect: Dialect,
	source: RevenueSource,
	options: RevenueViewOptions,
): Built | null {
	const charge = source.tables.charge;
	if (!charge) return null;
	const ts = epochTimestamp(dialect, column(charge, "created", "c", "BIGINT"));
	const currency = currencyOuter(dialect, options, "i", "cr", null);
	return {
		sql: `SELECT i.id, i.source_label, i.timestamp, i.customer_id, i.invoice_id, i.session_id, i.event_name,
        ${currency.select}
    FROM (
        SELECT ${column(charge, "id", "c")} AS id, ${literal(source.label)} AS source_label, ${ts} AS timestamp,
            ${column(charge, "customer", "c")} AS customer_id, ${column(charge, "invoice", "c")} AS invoice_id,
            CAST(NULL AS VARCHAR) AS session_id, CAST(NULL AS VARCHAR) AS event_name,
            ${currencyInner(dialect, options, column(charge, "currency", "c"), column(charge, "amount_captured", "c", "BIGINT"), ts)}
        FROM ${charge.location} c
        WHERE ${column(charge, "status", "c")} = 'succeeded'
    ) i
    ${currency.joins}`,
		scans: [
			{
				location: charge.location,
				columns: [
					"id",
					"created",
					"customer",
					"invoice",
					"currency",
					"amount_captured",
					"status",
				].filter((name) => charge.columns.includes(name)),
			},
		],
		uses: ratesUses(options),
	};
}

function revenueItemView(
	dialect: Dialect,
	source: RevenueSource,
	options: RevenueViewOptions,
): Built | null {
	const lines = source.tables.lines;
	const charge = source.include_invoiceless_charges ? source.tables.charge : undefined;
	if (!lines && !charge) return null;
	const nulls = ["group_0_key", "group_1_key", "group_2_key", "group_3_key", "group_4_key"]
		.map((name) => `CAST(NULL AS VARCHAR) AS ${name}`)
		.join(", ");
	const parts: string[] = [];
	const scans: Built["scans"] = [];
	const uses: string[] = [];
	const outer = (inner: string, alias: string, months: string | null) => {
		const currency = currencyOuter(dialect, options, inner, alias, months);
		return {
			select: `SELECT ${inner}.id, ${inner}.invoice_item_id, ${inner}.source_label, ${inner}.timestamp, ${inner}.created_at,
        ${inner}.is_recurring, ${inner}.product_id, ${inner}.customer_id, ${nulls},
        ${inner}.invoice_id, ${inner}.subscription_id, ${inner}.session_id, ${inner}.event_name,
        ${inner}.coupon, ${inner}.coupon_id,
        ${currency.select}`,
			joins: currency.joins,
		};
	};
	if (lines) {
		const ts = epochTimestamp(dialect, "l.timestamp");
		const item = outer("i", "ri", "i.period_months");
		parts.push(`${item.select}
    FROM (
        SELECT CASE WHEN l.period_months > 1 THEN concat(l.invoice_item_id, '_', CAST(l.month_index AS VARCHAR)) ELSE l.invoice_item_id END AS id,
            l.invoice_item_id, ${literal(source.label)} AS source_label, ${ts} AS timestamp,
            ${epochTimestamp(dialect, "l.created")} AS created_at,
            coalesce(l.subscription_id, '') <> '' AS is_recurring, l.product_id, l.customer_id,
            l.invoice_id, l.subscription_id, CAST(NULL AS VARCHAR) AS session_id, CAST(NULL AS VARCHAR) AS event_name,
            l.coupon, l.coupon_id, l.period_months,
            ${currencyInner(dialect, options, "l.currency", "l.amount", ts)}
        FROM ${lines.location} l
        WHERE l.paid
    ) i
    ${item.joins}`);
		scans.push({
			location: lines.location,
			columns: [
				"invoice_id",
				"invoice_item_id",
				"month_index",
				"period_months",
				"timestamp",
				"created",
				"paid",
				"customer_id",
				"subscription_id",
				"product_id",
				"coupon",
				"coupon_id",
				"currency",
				"amount",
			],
		});
		uses.push(...ratesUses(options));
	}
	if (charge) {
		const ts = epochTimestamp(dialect, column(charge, "created", "c", "BIGINT"));
		const item = outer("j", "rc", null);
		parts.push(`${item.select}
    FROM (
        SELECT ${column(charge, "id", "c")} AS id, ${column(charge, "id", "c")} AS invoice_item_id,
            ${literal(source.label)} AS source_label, ${ts} AS timestamp, ${ts} AS created_at,
            false AS is_recurring, CAST(NULL AS VARCHAR) AS product_id, ${column(charge, "customer", "c")} AS customer_id,
            ${column(charge, "invoice", "c")} AS invoice_id, CAST(NULL AS VARCHAR) AS subscription_id,
            CAST(NULL AS VARCHAR) AS session_id, CAST(NULL AS VARCHAR) AS event_name,
            CAST(NULL AS VARCHAR) AS coupon, CAST(NULL AS VARCHAR) AS coupon_id,
            ${currencyInner(dialect, options, column(charge, "currency", "c"), column(charge, "amount_captured", "c", "BIGINT"), ts)}
        FROM ${charge.location} c
        WHERE ${column(charge, "status", "c")} = 'succeeded' AND coalesce(${column(charge, "invoice", "c")}, '') = ''
    ) j
    ${item.joins}`);
		scans.push({
			location: charge.location,
			columns: [
				"id",
				"created",
				"customer",
				"invoice",
				"currency",
				"amount_captured",
				"status",
			].filter((name) => charge.columns.includes(name)),
		});
		uses.push(...ratesUses(options));
	}
	return { sql: parts.join("\n    UNION ALL\n    "), scans, uses };
}

function subscriptionView(dialect: Dialect, source: RevenueSource): Built | null {
	const table = source.tables.subscription;
	if (!table) return null;
	return {
		sql: `SELECT ${column(table, "id", "s")} AS id, ${literal(source.label)} AS source_label,
        ${jsonAt(dialect, column(table, "plan", "s"), "id")} AS plan_id,
        ${jsonAt(dialect, column(table, "plan", "s"), "product")} AS product_id,
        ${column(table, "customer", "s")} AS customer_id, ${column(table, "status", "s")} AS status,
        ${epochTimestamp(dialect, column(table, "created", "s", "BIGINT"))} AS started_at,
        ${epochTimestamp(dialect, column(table, "ended_at", "s", "BIGINT"))} AS ended_at,
        ${column(table, "metadata", "s")} AS metadata
    FROM ${table.location} s`,
		scans: [
			{
				location: table.location,
				columns: ["id", "plan", "customer", "status", "created", "ended_at", "metadata"].filter(
					(name) => table.columns.includes(name),
				),
			},
		],
		uses: [],
	};
}

function productView(source: RevenueSource): Built | null {
	const table = source.tables.product;
	if (!table) return null;
	return {
		sql: `SELECT ${column(table, "id", "p")} AS id, ${literal(source.label)} AS source_label, ${column(table, "name", "p")} AS name
    FROM ${table.location} p`,
		scans: [
			{
				location: table.location,
				columns: ["id", "name"].filter((name) => table.columns.includes(name)),
			},
		],
		uses: [],
	};
}

/**
 * The customer view: each customer once, its newest; the month and coupon
 * of its first invoice; and the distinct id it is a person's by, its own
 * metadata's, else the newest of its subscriptions', charges' and invoices'
 * (PostHog's `stripe/customer.py`), in two columns of its own where PostHog
 * writes them into `metadata`.
 */
function customerView(
	dialect: Dialect,
	source: RevenueSource,
	options: RevenueViewOptions,
): Built | null {
	const customer = source.tables.customer;
	if (!customer) return null;
	const key = literal("posthog_person_distinct_id");
	const scans: Built["scans"] = [
		{
			location: customer.location,
			columns: ["id", "created", "name", "email", "phone", "address", "metadata"].filter((name) =>
				customer.columns.includes(name),
			),
		},
	];
	const joins: string[] = [];
	let cohort = "CAST(NULL AS VARCHAR)";
	let coupon = "CAST(NULL AS VARCHAR)";
	let couponId = "CAST(NULL AS VARCHAR)";
	const invoice = source.tables.invoice;
	if (invoice) {
		const created = `TRY_CAST(${column(invoice, "created", "v", "BIGINT")} AS BIGINT)`;
		const local = dialect.local(epochTimestamp(dialect, `min(${created})`), options.zone);
		const part = (unit: string) =>
			`CAST(CAST(date_part('${unit}', ${local}) AS BIGINT) AS VARCHAR)`;
		const month = `concat(${part("year")}, '-', lpad(${part("month")}, 2, '0'))`;
		const discount = column(invoice, "discount", "v");
		joins.push(`LEFT JOIN (SELECT ${column(invoice, "customer", "v")} AS customer_id, ${month} AS cohort,
            ${dialect.first(jsonAt(dialect, discount, "coupon", "name"), created)} AS initial_coupon,
            ${dialect.first(jsonAt(dialect, discount, "coupon", "id"), created)} AS initial_coupon_id
        FROM ${invoice.location} v
        GROUP BY ${column(invoice, "customer", "v")}
    ) k ON k.customer_id = c.id`);
		cohort = "k.cohort";
		coupon = "k.initial_coupon";
		couponId = "k.initial_coupon_id";
		scans.push({
			location: invoice.location,
			columns: ["customer", "created", "discount"].filter((name) => invoice.columns.includes(name)),
		});
	}
	// Each child that names a distinct id: the newest wins.
	const children = (["subscription", "charge", "invoice"] as const).flatMap((label) => {
		const table = source.tables[label];
		if (!table) return [];
		const metadata = column(table, "metadata", "x");
		scans.push({
			location: table.location,
			columns: ["customer", "metadata", "id", "created"].filter((name) =>
				table.columns.includes(name),
			),
		});
		return [
			`SELECT ${column(table, "customer", "x")} AS customer_id, ${dialect.jsonText(metadata, key)} AS distinct_id,
            concat('${label}::', ${column(table, "id", "x")}) AS source_ref, TRY_CAST(${column(table, "created", "x", "BIGINT")} AS BIGINT) AS created
        FROM ${table.location} x
        WHERE coalesce(${dialect.jsonText(metadata, key)}, '') <> ''`,
		];
	});
	let resolvedId = "CAST(NULL AS VARCHAR)";
	let resolvedSource = "CAST(NULL AS VARCHAR)";
	if (children.length > 0) {
		joins.push(`LEFT JOIN (SELECT customer_id, ${dialect.last("distinct_id", "created")} AS distinct_id, ${dialect.last("source_ref", "created")} AS source_ref
        FROM (
        ${children.join("\n        UNION ALL\n        ")}
        ) u
        GROUP BY customer_id
    ) r ON r.customer_id = c.id`);
		resolvedId = "r.distinct_id";
		resolvedSource = "r.source_ref";
	}
	const own = dialect.jsonText(column(customer, "metadata", "c"), key);
	const created = `TRY_CAST(${column(customer, "created", "c", "BIGINT")} AS BIGINT)`;
	return {
		sql: `SELECT c.id, ${literal(source.label)} AS source_label, ${epochTimestamp(dialect, created)} AS timestamp,
        ${column(customer, "name", "c")} AS name, ${column(customer, "email", "c")} AS email, ${column(customer, "phone", "c")} AS phone,
        ${column(customer, "address", "c")} AS address, ${column(customer, "metadata", "c")} AS metadata,
        ${dialect.jsonText(column(customer, "address", "c"), literal("country"))} AS country,
        ${cohort} AS cohort, ${coupon} AS initial_coupon, ${couponId} AS initial_coupon_id,
        CASE WHEN coalesce(${own}, '') <> '' THEN ${own} ELSE ${resolvedId} END AS posthog_person_distinct_id,
        CASE WHEN coalesce(${own}, '') <> '' THEN 'customer' ELSE ${resolvedSource} END AS posthog_person_distinct_id_source
    FROM ${customer.location} c
    ${joins.join("\n    ")}
    QUALIFY row_number() OVER (PARTITION BY c.id ORDER BY ${created} DESC) = 1`,
		scans,
		uses: [],
	};
}

/**
 * The MRR view, a snapshot of now (PostHog's `stripe/mrr.py`): each
 * subscription's recurring revenue, summed by the month its items fall in,
 * in the project's zone, the latest month's of those since the start of the
 * month of now less 60 days; or 0 where it ended since then, after that
 * month began. A month's start and an end at the same instant: the end wins.
 */
function mrrView(dialect: Dialect, source: RevenueSource, options: RevenueViewOptions): Built {
	const zone = Zone.of(options.zone);
	const now = options.now.getTime();
	const since = zone.startOf(now - 60 * 86_400_000, "month", "monday");
	const items = revenueViewCte(source.label, "revenue_item");
	const subscriptions = revenueViewCte(source.label, "subscription");
	const month = `date_part('epoch', ${dialect.periodStart("month", "timestamp", options.zone, "monday")})`;
	const within = (epoch: string) => `${epoch} >= ${since / 1000} AND ${epoch} <= ${now / 1000}`;
	return {
		sql: `SELECT source_label, customer_id, subscription_id, ${dialect.last("amount", "ts, kind")} AS mrr
    FROM (
        SELECT source_label, customer_id, subscription_id, ${month} AS ts, 0 AS kind, sum(amount) AS amount
        FROM ${items}
        WHERE is_recurring AND subscription_id IS NOT NULL AND ${within(month)}
        GROUP BY source_label, customer_id, subscription_id, ${month}
        UNION ALL
        SELECT source_label, customer_id, id AS subscription_id, date_part('epoch', ended_at) AS ts, 1 AS kind, ${decimal("0")} AS amount
        FROM ${subscriptions}
        WHERE ${within("date_part('epoch', ended_at)")}
    ) u
    GROUP BY source_label, customer_id, subscription_id`,
		scans: [],
		uses: [items, subscriptions],
	};
}

/**
 * The six views of a source, as `SqlView`s: in the order they must be
 * defined, the MRR view after the two it reads. A view whose table the
 * source has not synced has no rows, as PostHog's has none.
 */
export function stripeRevenueViews(
	source: RevenueSource,
	options: RevenueViewOptions,
): DefinedView[] {
	const built = (dialect: Dialect, kind: RevenueViewKind): Built => {
		const made =
			kind === "charge"
				? chargeView(dialect, source, options)
				: kind === "customer"
					? customerView(dialect, source, options)
					: kind === "product"
						? productView(source)
						: kind === "subscription"
							? subscriptionView(dialect, source)
							: kind === "revenue_item"
								? revenueItemView(dialect, source, options)
								: mrrView(dialect, source, options);
		if (made) return made;
		return {
			sql: emptySql(kind, options.anchor),
			scans: options.anchor ? [{ location: options.anchor, columns: [] }] : [],
			uses: [],
		};
	};
	const order: RevenueViewKind[] = [
		"charge",
		"customer",
		"product",
		"subscription",
		"revenue_item",
		"mrr",
	];
	return order.map((kind) => {
		const r2sql = built(DIALECTS.r2sql, kind);
		const duckdb = built(DIALECTS.duckdb, kind);
		return {
			name: revenueViewName(source.label, kind),
			cte: revenueViewCte(source.label, kind),
			sql: { r2sql: r2sql.sql, duckdb: duckdb.sql },
			uses: r2sql.uses,
			scans: r2sql.scans,
			columns: REVENUE_VIEW_COLUMNS[kind],
			description: DESCRIPTIONS[kind],
		};
	});
}
