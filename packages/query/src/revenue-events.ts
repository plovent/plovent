/**
 * Revenue from events (API.md §5.35): PostHog's six views of each revenue
 * event a project names (`products/revenue_analytics/backend/views/sources/
 * events/` and `posthog/hogql/database/schema/exchange_rate.py` at
 * `938cae8f0d`, MIT), and the `revenue_analytics.all` views, each kind's
 * rows of every source together.
 *
 * Each view reads the events of the request's window, where PostHog's read
 * all history (decision 5): `events` holds a window, and SQL reads them so.
 * The MRR view reads its own, fixed, as PostHog's does: from the start of
 * the month 60 days before now, less a subscription's dropoff, to the end of
 * now's month. A person is the one an event belongs to now, through the
 * overrides, as every question reads them; a group, the event's key in the
 * type PostHog's `$group_N` names by its index.
 *
 * An event's amount is its revenue property as a decimal, a property that is
 * no number leaving the event out; divided by 100 where the event says its
 * amounts are in a currency's smallest unit, but for Stripe's zero-decimal
 * currencies; and converted on its day, its currency upper-cased, as
 * PostHog's views have it. An event naming no currency is in the base one.
 *
 * The views are rows, PostHog's columns and no more, so a project sampling
 * its visitors (`weight`) has a row for each event it kept, as stored. What
 * sums them across people here — a group's revenue — reads each row's
 * weight beside it, `sample_weight`, which no view selects.
 */

import type { CurrencyCode } from "@plovent/schema";
import {
	overridesScan,
	overridesSinceWindow,
	ONCE,
	overridesWhere,
	projectWhere,
	unique,
	weight,
	windowScanOf,
	windowSql,
} from "./common.ts";
import { type Dialect, literal, timestamp } from "./dialect.ts";
import {
	type FilterNode,
	filterColumns,
	filterScans,
	filterSql,
	type Property,
	propertyColumns,
	propertyText,
	type RowContext,
} from "./filters.ts";
import {
	conversionSql,
	DECIMAL,
	decimal,
	type DefinedView,
	divideCut,
	emptySql,
	eventRevenueLabel,
	type MadeView,
	rateDay,
	type RatesRef,
	REVENUE_VIEW_COLUMNS,
	REVENUE_VIEW_KINDS,
	type RevenueViewKind,
	type SqlView,
	type ViewMade,
	ZERO_DECIMAL,
} from "./revenue.ts";
import type { Catalog, LateArrivals, Scan, TimeWindow } from "./types.ts";
import { Zone } from "./zone.ts";

const DAY_MS = 86_400_000;

/** One revenue event, PostHog's `RevenueAnalyticsEventItem`, its defaults filled in. */
export interface RevenueEvent {
	event: string;
	revenue_property: string;
	currency: { property: string } | { static: CurrencyCode };
	currency_aware_decimal: boolean;
	product_property: string | null;
	coupon_property: string | null;
	subscription_property: string | null;
	subscription_dropoff_days: number;
	subscription_dropoff_mode: "last_event" | "after_dropoff_period";
}

/** What the events' views are made with, beside each event's own settings. */
export interface EventRevenueOptions {
	/** The project's base currency. */
	base: CurrencyCode;
	/** The project's time zone: a day's rate, a month's start and a cohort are its. */
	zone: string;
	/** Now, which the MRR view looks back from, and a subscription's dropoff is measured to. */
	now: Date;
	/** The rates, where there are any. */
	rates: RatesRef | null;
	/** The project's test account filters, where its revenue analytics leaves test accounts out. */
	test: FilterNode | null;
	/** Each group type's name, by its index: PostHog's `$group_N`. */
	groupTypes: ReadonlyArray<string | null>;
}

/** Where events are read from, and how: the build's tables, its engine and its lag. */
export interface EventsRead {
	catalog: Catalog;
	dialect: Dialect;
	lag: number;
	late?: LateArrivals;
	/** The project whose rows every read keeps to: its tables hold others' too (API.md §6.2). */
	project: string;
}

/** The person an event belongs to now, by key: through the overrides joined as `ov`. */
export const EVENT_OWNER = "coalesce(ov.person_key, e.person_key)";

/** The person an event belongs to now, by id. */
const OWNER_ID = "coalesce(ov.person_id, e.person_id)";

/** An events row `e`, as filters and properties read one, its person the one it belongs to now. */
export function eventRow(read: EventsRead): RowContext {
	return {
		dialect: read.dialect,
		events: "e.",
		person: EVENT_OWNER,
		tables: {
			project: read.project,
			catalog: read.catalog,
			dialect: read.dialect,
			lag: read.lag,
			...(read.late ? { late: read.late } : {}),
		},
	};
}

/**
 * The overrides, as `ov`: each anonymous key's person now, by key and by
 * id; the project's, as its tables hold others' too.
 */
export function ownersJoin(read: EventsRead, since: Date | null): string {
	const latest = (column: string) => `${read.dialect.first(column, "version DESC")} AS ${column}`;
	return `LEFT JOIN (SELECT from_person_key, ${latest("person_key")}, ${latest("person_id")}
        FROM ${read.catalog.person_overrides}${overridesWhere(read.project, since, "        ")}
        GROUP BY from_person_key) ov ON e.person_key = ov.from_person_key`;
}

/** What a read of the overrides scans. */
const ownersScan = (since: Date | null) =>
	overridesScan(["from_person_key", "person_key", "person_id", "version"], since);

/** An event property's text, as a filter reads it: from its column, where ingest keeps it in one. */
const prop = (row: RowContext, key: string) => propertyText({ type: "event", key }, row);

/** The events table's columns reading these event properties needs. */
const propColumns = (keys: ReadonlyArray<string | null>) =>
	keys.flatMap((key) =>
		key === null ? [] : propertyColumns({ type: "event", key } satisfies Property, {}),
	);

/** The events of a window, as `e`, with their people now: the `FROM` of a read, and its `WHERE`. */
function windowFrom(read: EventsRead, window: TimeWindow): { from: string; where: string[] } {
	const since = overridesSinceWindow(window, read.lag);
	return {
		from: `${read.catalog.events} e
        ${ownersJoin(read, since)}`,
		where: [windowSql(window, read, "e.")],
	};
}

/** What reading a window's events, these columns of them, and their people, scans. */
function windowScans(read: EventsRead, window: TimeWindow, columns: Iterable<string>): Scan[] {
	return [
		{
			table: "events",
			columns: unique(["project_id", "__ingest_ts", "timestamp", "person_key", ...columns]),
			...windowScanOf(window, read.lag, read.late),
		},
		ownersScan(overridesSinceWindow(window, read.lag)),
	];
}

/** Whether the project leaves test accounts out of these events: its filters, as SQL. */
function testWhere(options: EventRevenueOptions, row: RowContext): string[] {
	return options.test ? [filterSql(options.test, row)] : [];
}

/** What the test account filters read beside the events: their cohorts' tables. */
function testScans(options: EventRevenueOptions, read: EventsRead): Scan[] {
	if (!options.test) return [];
	return filterScans(options.test, {
		project: read.project,
		catalog: read.catalog,
		dialect: read.dialect,
		lag: read.lag,
		...(read.late ? { late: read.late } : {}),
	});
}

/** The events' columns the test account filters read. */
const testColumns = (options: EventRevenueOptions) =>
	options.test ? filterColumns(options.test, {}) : [];

/** The columns an event's revenue reads, beside the person's. */
export function itemColumns(event: RevenueEvent, options: EventRevenueOptions): string[] {
	return unique([
		"event_id",
		"event",
		"distinct_id",
		"person_id",
		"session_id",
		"sample_interval",
		...(options.groupTypes.some((name) => name !== null) ? ["groups"] : []),
		...propColumns([
			event.revenue_property,
			"property" in event.currency ? event.currency.property : null,
			event.product_property,
			event.coupon_property,
			event.subscription_property,
		]),
		...testColumns(options),
	]);
}

/**
 * An event's revenue rows' fields, over the events row `e` and its people
 * `ov`: PostHog's revenue item's, the person's key beside them, and the day
 * its rate is of. `label` is the view's `source_label`.
 */
function itemFields(
	event: RevenueEvent,
	options: EventRevenueOptions,
	row: RowContext,
	label: string,
): string {
	const { dialect } = row;
	const text = (key: string | null) => (key === null ? "CAST(NULL AS VARCHAR)" : prop(row, key));
	const subscription = text(event.subscription_property);
	const coupon = text(event.coupon_property);
	const currency =
		"property" in event.currency
			? `upper(${prop(row, event.currency.property)})`
			: literal(event.currency.static);
	const amount = `TRY_CAST(${prop(row, event.revenue_property)} AS ${DECIMAL})`;
	// PostHog's flag is true where the divider is 1: a zero-decimal currency, or an event not in minor units.
	const whole = event.currency_aware_decimal ? `${currency} IN ${ZERO_DECIMAL}` : "TRUE";
	const divider = `CASE WHEN ${whole} THEN ${decimal("1")} ELSE ${decimal("100")} END`;
	const groups = [0, 1, 2, 3, 4].map((index) => {
		const name = options.groupTypes[index];
		return `${
			name ? `nullif(${dialect.jsonText("e.groups", literal(name))}, '')` : "CAST(NULL AS VARCHAR)"
		} AS group_${index}_key`;
	});
	return [
		"e.event_id AS id",
		"e.event_id AS invoice_item_id",
		`${literal(label)} AS source_label`,
		"e.timestamp AS timestamp",
		"e.timestamp AS created_at",
		`${subscription} IS NOT NULL AS is_recurring`,
		`${text(event.product_property)} AS product_id`,
		`${OWNER_ID} AS customer_id`,
		...groups,
		"CAST(NULL AS VARCHAR) AS invoice_id",
		`${subscription} AS subscription_id`,
		"e.session_id AS session_id",
		"e.event AS event_name",
		`${coupon} AS coupon`,
		`${coupon} AS coupon_id`,
		`${currency} AS original_currency`,
		`${amount} AS original_amount`,
		`${whole} AS enable_currency_aware_divider`,
		`${divider} AS currency_aware_divider`,
		`${divideCut(dialect, amount, divider)} AS currency_aware_amount`,
		`${rateDay(dialect, "e.timestamp", options.zone, options.rates)} AS rate_day`,
		`${EVENT_OWNER} AS person_key`,
		"e.distinct_id AS distinct_id",
		`${weight("e")} AS sample_weight`,
	].join(",\n            ");
}

/**
 * An event's revenue rows, each with its amount in the base currency
 * (PostHog's `revenue_item`, events', which `charge` takes its columns of):
 * over `from` — events as `e` and their people as `ov` — those of the event
 * passing the test account filters, where an amount is a number. `once`:
 * each event once, where `from` is the events table, which holds today's
 * copies of an event stored twice (`ONCE`).
 */
export function eventItemsSql(
	event: RevenueEvent,
	options: EventRevenueOptions,
	read: EventsRead,
	from: string,
	where: readonly string[],
	label: string,
	once = false,
): string {
	const row = eventRow(read);
	const converted = conversionSql(read.dialect, {
		amount: "i.currency_aware_amount",
		currency: "i.original_currency",
		day: "i.rate_day",
		base: options.base,
		rates: options.rates,
		alias: "ei",
	});
	return `SELECT i.*, ${literal(options.base)} AS currency,
        CASE WHEN i.original_currency IS NULL THEN i.currency_aware_amount ELSE ${converted.value} END AS amount
    FROM (
        SELECT ${itemFields(event, options, row, label)}
        FROM ${from}
        WHERE ${[...where, `e.event = ${literal(event.event)}`, ...testWhere(options, row)].join("\n          AND ")}${once ? `\n        ${ONCE}` : ""}
    ) i
    ${converted.joins}
    WHERE i.currency_aware_amount IS NOT NULL`;
}

/** PostHog's `revenue_item` columns, read out of an item's rows `r`. */
const ITEM_COLUMNS = REVENUE_VIEW_COLUMNS.revenue_item.map((column) => column.name);
const CHARGE_COLUMNS = REVENUE_VIEW_COLUMNS.charge.map((column) => column.name);

/**
 * An event's subscriptions (PostHog's `events/subscription.py`): every event
 * of any name carrying the subscription property, by subscription and
 * person, from the first to the last; ended its dropoff after the last, or
 * at it, unless that is after the start of today, in the project's zone.
 * `keyed`: with the person's key too, as `person_key`.
 */
function subscriptionsSql(
	event: RevenueEvent,
	options: EventRevenueOptions,
	read: EventsRead,
	window: TimeWindow,
	label: string,
	keyed = false,
): string {
	const row = eventRow(read);
	const subscription = prop(row, event.subscription_property as string);
	const product = event.product_property
		? `min(${prop(row, event.product_property)})`
		: "CAST(NULL AS VARCHAR)";
	const days = `INTERVAL '${Math.trunc(event.subscription_dropoff_days)} days'`;
	const today = Zone.of(options.zone).startOf(options.now.getTime(), "day", "monday");
	const ended =
		event.subscription_dropoff_mode === "last_event" ? "s.max_ts" : `s.max_ts + ${days}`;
	const { from, where } = windowFrom(read, window);
	return `SELECT s.subscription_id AS id, ${literal(label)} AS source_label, CAST(NULL AS VARCHAR) AS plan_id,
        s.product_id, s.customer_id, CAST(NULL AS VARCHAR) AS status, s.min_ts AS started_at,
        CASE WHEN s.max_ts + ${days} > ${timestamp(new Date(today))} THEN NULL ELSE ${ended} END AS ended_at,
        CAST(NULL AS VARCHAR) AS metadata${keyed ? ", s.person_key" : ""}
    FROM (
        SELECT ${OWNER_ID} AS customer_id, ${subscription} AS subscription_id, ${product} AS product_id,
            min(e.timestamp) AS min_ts, max(e.timestamp) AS max_ts, max(${EVENT_OWNER}) AS person_key
        FROM ${from}
        WHERE ${[...where, `${subscription} IS NOT NULL`, ...testWhere(options, row)].join("\n          AND ")}
        GROUP BY ${OWNER_ID}, ${subscription}
    ) s`;
}

/** The start of the month a UTC instant falls in, in `zone`, 60 days before now: where MRR looks from. */
export function mrrSince(options: Pick<EventRevenueOptions, "zone" | "now">): number {
	return Zone.of(options.zone).startOf(options.now.getTime() - 60 * DAY_MS, "month", "monday");
}

/** The end of now's month, in the project's zone: what MRR reads events to. */
function mrrUntil(options: Pick<EventRevenueOptions, "zone" | "now">): number {
	const zone = Zone.of(options.zone);
	const start = zone.startOf(options.now.getTime(), "month", "monday");
	// The month after: its start, from a day well inside it.
	return zone.startOf(start + 40 * DAY_MS, "month", "monday");
}

/** The windows an event's MRR reads: its recurring revenue's, and its subscriptions' ends'. */
export function mrrWindows(
	event: RevenueEvent,
	options: Pick<EventRevenueOptions, "zone" | "now">,
): { items: TimeWindow; subscriptions: TimeWindow } {
	const since = mrrSince(options);
	const until = mrrUntil(options);
	return {
		items: { from: new Date(since), to: new Date(until) },
		subscriptions: {
			from: new Date(since - Math.trunc(event.subscription_dropoff_days) * DAY_MS),
			to: new Date(until),
		},
	};
}

/**
 * An event's MRR, a snapshot of now (PostHog's `events/mrr.py`, as the
 * Stripe view's): each subscription's recurring revenue, summed by month in
 * the project's zone, the latest month's of those from the start of the
 * month 60 days before now to now; or 0 where it ended in that time, after
 * that month began. Rows of `(source_label, customer_id, subscription_id,
 * mrr)`, and the person's key, `person_key`. Null where the event names no
 * subscription property: it has no MRR.
 */
export function eventMrrSql(
	event: RevenueEvent,
	options: EventRevenueOptions,
	read: EventsRead,
	label: string,
): { sql: string; scans: Scan[] } | null {
	if (event.subscription_property === null) return null;
	const { dialect } = read;
	const windows = mrrWindows(event, options);
	const since = mrrSince(options) / 1000;
	const now = options.now.getTime() / 1000;
	const items = windowFrom(read, windows.items);
	const month = `date_part('epoch', ${dialect.periodStart("month", "r.timestamp", options.zone, "monday")})`;
	const ended = "date_part('epoch', b.ended_at)";
	const within = (epoch: string) => `${epoch} >= ${since} AND ${epoch} <= ${now}`;
	// A person's key and id are one person's: any row's key is theirs.
	const sql = `SELECT source_label, customer_id, subscription_id, max(person_key) AS person_key,
        ${dialect.last("amount", "ts, kind")} AS mrr
    FROM (
        SELECT r.source_label, r.customer_id, r.subscription_id, max(r.person_key) AS person_key,
            ${month} AS ts, 0 AS kind, sum(r.amount) AS amount
        FROM (${eventItemsSql(event, options, read, items.from, items.where, label, true)}) r
        WHERE r.is_recurring AND r.subscription_id IS NOT NULL AND ${within(month)}
        GROUP BY r.source_label, r.customer_id, r.subscription_id, ${month}
        UNION ALL
        SELECT b.source_label, b.customer_id, b.id AS subscription_id, b.person_key,
            ${ended} AS ts, 1 AS kind, ${decimal("0")} AS amount
        FROM (${subscriptionsSql(event, options, read, windows.subscriptions, label, true)}) b
        WHERE ${within(ended)}
    ) u
    GROUP BY source_label, customer_id, subscription_id`;
	return {
		sql,
		scans: [
			...windowScans(read, windows.items, itemColumns(event, options)),
			...testScans(options, read),
			...windowScans(read, windows.subscriptions, [
				"person_id",
				...propColumns([event.subscription_property, event.product_property]),
				...testColumns(options),
			]),
			...testScans(options, read),
		],
	};
}

/** The month a timestamp falls in, in `zone`, as `YYYY-MM`. */
export function monthText(dialect: Dialect, ts: string, zone: string): string {
	const local = dialect.local(ts, zone);
	const part = (unit: string) => `CAST(CAST(date_part('${unit}', ${local}) AS BIGINT) AS VARCHAR)`;
	return `concat(${part("year")}, '-', lpad(${part("month")}, 2, '0'))`;
}

/** An event's views' names: `revenue_analytics.events.<event>.<kind>_events_revenue_view`. */
export const eventViewName = (event: string, kind: RevenueViewKind) =>
	`${eventRevenueLabel(event)}.${kind}_events_revenue_view`;

const eventViewCte = (event: string, kind: RevenueViewKind) =>
	`__${eventViewName(event, kind).replaceAll(".", "__")}`;

const DESCRIPTIONS: Readonly<Record<RevenueViewKind, string>> = {
	charge:
		"Each of the event's events in the window with an amount, converted: its distinct id the customer",
	customer: "Every person with an event of any name in the window, as they are now",
	mrr: "Each subscription's recurring revenue in its latest month, now, from the event's events since the month of now less 60 days",
	product: "Each value of the event's product property among the window's events of any name",
	revenue_item:
		"Each of the event's events in the window with an amount, converted: the person it is the customer",
	subscription:
		"Each subscription among the window's events of any name, by person, from its first to its last",
};

/**
 * An event's six views, as `SqlView`s made for each request (API.md §5.35):
 * in the order they are defined. The MRR view reads its own window; the
 * rest, the request's.
 */
export function eventRevenueViews(event: RevenueEvent, options: EventRevenueOptions): SqlView[] {
	const label = eventRevenueLabel(event.event);
	const empty = (kind: RevenueViewKind, made: ViewMade): MadeView => ({
		sql: emptySql(kind, made.catalog.events),
		scans: [],
	});
	const readOf = (made: ViewMade): EventsRead => ({
		catalog: made.catalog,
		dialect: made.dialect,
		lag: made.lag,
		...(made.late ? { late: made.late } : {}),
		project: made.project,
	});
	const windowed = (made: ViewMade): TimeWindow => {
		if (!made.window) throw new Error("an events view reads the request's window");
		return made.window;
	};
	const makers: Record<RevenueViewKind, (made: ViewMade) => MadeView> = {
		revenue_item: (made) => {
			const read = readOf(made);
			const window = windowed(made);
			const { from, where } = windowFrom(read, window);
			return {
				sql: `SELECT ${ITEM_COLUMNS.map((column) => `r.${column}`).join(", ")}
    FROM (${eventItemsSql(event, options, read, from, where, label, true)}) r`,
				scans: [
					...windowScans(read, window, itemColumns(event, options)),
					...testScans(options, read),
				],
			};
		},
		charge: (made) => {
			const read = readOf(made);
			const window = windowed(made);
			const { from, where } = windowFrom(read, window);
			const pick = (column: string) =>
				column === "customer_id" ? "r.distinct_id AS customer_id" : `r.${column}`;
			return {
				sql: `SELECT ${CHARGE_COLUMNS.map(pick).join(", ")}
    FROM (${eventItemsSql(event, options, read, from, where, label, true)}) r`,
				scans: [
					...windowScans(read, window, itemColumns(event, options)),
					...testScans(options, read),
				],
			};
		},
		customer: (made) => {
			const read = readOf(made);
			const window = windowed(made);
			const row = eventRow(read);
			const { dialect, catalog } = read;
			const { from, where } = windowFrom(read, window);
			const latest = (column: string) => `${dialect.first(column, "version DESC")} AS ${column}`;
			const json = (key: string) => dialect.jsonText("p.properties", literal(key));
			return {
				sql: `SELECT p.id, ${literal(label)} AS source_label, p.created_at AS timestamp,
        ${json("name")} AS name, ${json("email")} AS email, ${json("phone")} AS phone,
        ${json("address")} AS address, ${json("metadata")} AS metadata, ${json("$geoip_country_name")} AS country,
        ${monthText(dialect, "p.created_at", options.zone)} AS cohort,
        CAST(NULL AS VARCHAR) AS initial_coupon, CAST(NULL AS VARCHAR) AS initial_coupon_id,
        CAST(NULL AS VARCHAR) AS posthog_person_distinct_id, CAST(NULL AS VARCHAR) AS posthog_person_distinct_id_source
    FROM (
        SELECT id, ${["created_at", "properties", "is_deleted"].map(latest).join(", ")}
        FROM ${catalog.persons}
        WHERE ${projectWhere(made.project)}
        GROUP BY id
    ) p
    JOIN (SELECT DISTINCT ${OWNER_ID} AS person_id
        FROM ${from}
        WHERE ${[...where, ...testWhere(options, row)].join("\n          AND ")}
    ) a ON a.person_id = p.id
    WHERE p.is_deleted = false`,
				scans: [
					...windowScans(read, window, ["person_id", ...testColumns(options)]),
					...testScans(options, read),
					{
						table: "persons",
						columns: ["project_id", "id", "created_at", "properties", "is_deleted", "version"],
					},
				],
			};
		},
		product: (made) => {
			if (event.product_property === null) return empty("product", made);
			const read = readOf(made);
			const window = windowed(made);
			const row = eventRow(read);
			const { from, where } = windowFrom(read, window);
			const product = prop(row, event.product_property);
			return {
				sql: `SELECT d.product_id AS id, ${literal(label)} AS source_label, d.product_id AS name
    FROM (
        SELECT DISTINCT ${product} AS product_id
        FROM ${from}
        WHERE ${[...where, ...testWhere(options, row)].join("\n          AND ")}
    ) d`,
				scans: [
					...windowScans(read, window, [
						...propColumns([event.product_property]),
						...testColumns(options),
					]),
					...testScans(options, read),
				],
			};
		},
		subscription: (made) => {
			if (event.subscription_property === null) return empty("subscription", made);
			const read = readOf(made);
			const window = windowed(made);
			return {
				sql: subscriptionsSql(event, options, read, window, label),
				scans: [
					...windowScans(read, window, [
						"person_id",
						...propColumns([event.subscription_property, event.product_property]),
						...testColumns(options),
					]),
					...testScans(options, read),
				],
			};
		},
		mrr: (made) => {
			const read = readOf(made);
			const mrr = eventMrrSql(event, options, read, label);
			if (!mrr) return empty("mrr", made);
			return {
				sql: `SELECT source_label, customer_id, subscription_id, mrr FROM (${mrr.sql}) m`,
				scans: mrr.scans,
			};
		},
	};
	const order: RevenueViewKind[] = [
		"charge",
		"customer",
		"product",
		"subscription",
		"revenue_item",
		"mrr",
	];
	// The rates each converting view joins twice: for the currency, and for the base.
	const rates = options.rates ? [options.rates.cte, options.rates.cte] : [];
	const converts = (kind: RevenueViewKind) =>
		kind === "charge" ||
		kind === "revenue_item" ||
		(kind === "mrr" && event.subscription_property !== null);
	return order.map((kind) => ({
		name: eventViewName(event.event, kind),
		cte: eventViewCte(event.event, kind),
		make: makers[kind],
		// The MRR view reads its own window; a view the event names no property for, none.
		window:
			kind === "mrr"
				? false
				: kind === "product"
					? event.product_property !== null
					: kind === "subscription"
						? event.subscription_property !== null
						: true,
		uses: converts(kind) ? rates : [],
		scans: [],
		columns: REVENUE_VIEW_COLUMNS[kind],
		description: DESCRIPTIONS[kind],
	}));
}

/** The views over every source's: `revenue_analytics.all.<kind>_revenue_view`. */
export const allViewName = (kind: RevenueViewKind) => `revenue_analytics.all.${kind}_revenue_view`;

/**
 * The `revenue_analytics.all` views (decision 6): each kind's rows of every
 * source, a Stripe source's and each event's, together, as PostHog's agent
 * skills query them, though its code builds none. In the order of `views`,
 * after them.
 */
export function allRevenueViews(views: readonly SqlView[]): DefinedView[] {
	return REVENUE_VIEW_KINDS.flatMap((kind) => {
		const parts = views.filter(
			(view) =>
				view.name.endsWith(`.${kind}_revenue_view`) ||
				view.name.endsWith(`.${kind}_events_revenue_view`),
		);
		if (parts.length === 0) return [];
		const columns = REVENUE_VIEW_COLUMNS[kind].map((column) => column.name).join(", ");
		const sql = parts
			.map((view) => `SELECT ${columns} FROM ${view.cte}`)
			.join("\n    UNION ALL\n    ");
		return [
			{
				name: allViewName(kind),
				cte: `__revenue_analytics__all__${kind}_revenue_view`,
				sql: { r2sql: sql, duckdb: sql },
				uses: parts.map((view) => view.cte),
				scans: [],
				columns: REVENUE_VIEW_COLUMNS[kind],
				description: `Every source's ${kind} rows together: each Stripe source's and each revenue event's`,
			},
		];
	});
}
