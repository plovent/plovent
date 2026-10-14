/**
 * Revenue analytics (API.md §5.35), as SQL reads it: `exchange_rate`, and
 * each revenue source's six views under PostHog's names
 * (`stripe.charge_revenue_view`, `stripe.prod.mrr_revenue_view`), made from
 * the imports object's sources, tables and rates (`@plovent/warehouse`) and
 * the project's base currency, and defined as a query reads them
 * (`@plovent/sql`). PostHog builds a view per kind for each Stripe source
 * with revenue analytics on, whatever it has synced (`views/orchestrator.py`
 * at `938cae8f0d`, MIT): a view whose table is missing has no rows. And six
 * for each revenue event the project names, over the request's window
 * (`revenue_analytics.events.purchase.revenue_item_events_revenue_view`),
 * and each kind's of every source together (`revenue_analytics.all.…`).
 *
 * PostHog deleted its revenue dashboard on 2026-07-24, its seven query kinds
 * with it: a question of one is refused here, by name.
 */

import {
	allRevenueViews,
	type Coverage,
	type DefinedView,
	eventRevenueViews,
	type FilterNode,
	RATES_CTE,
	ratesView,
	type RevenueEvent,
	type RevenueReads,
	type RevenueSource,
	revenueLabel,
	revenueViewCte,
	type SqlView,
	stripeRevenueViews,
	type ViewTable,
	VIRTUAL_REVENUE,
} from "@plovent/query";
import {
	type CurrencyCode,
	EXCHANGE_RATE_DAILY_TABLE,
	EXCHANGE_RATE_HISTORICAL_TABLE,
	RATES_SEED_THROUGH,
} from "@plovent/schema";
import {
	INVOICE_LINE_COLUMNS,
	revenueConfigOf,
	WAREHOUSE_NAMESPACE,
	type WarehouseClient,
} from "@plovent/warehouse";
import type { FlagStore } from "@plovent/flags";
import { invalid, notConfigured } from "./errors.ts";
import { settingsOf } from "./settings.ts";
import type { WarehouseDeps } from "./warehouse.ts";

/** The Stripe tables the views read, by PostHog's schema name, as a source names them. */
const SCHEMA_TABLES = {
	Charge: "charge",
	Customer: "customer",
	Invoice: "invoice",
	Product: "product",
	Subscription: "subscription",
} as const;

/** What the views are made with: the project's base currency, its zone, and now. */
export interface ViewsAsked {
	/** The project's base currency: read only where a source has views. */
	base: () => Promise<CurrencyCode>;
	zone: string;
	now: number;
	/** The project's revenue events, and what their views read with them: none where it names none. */
	events?: () => Promise<EventsAsked | null>;
}

/** A project's revenue events, as their views are made (§5.35). */
export interface EventsAsked {
	events: readonly RevenueEvent[];
	/** The project's test account filters, where its revenue analytics leaves test accounts out. */
	test: FilterNode | null;
	/** Why those filters cannot be read over revenue events, where they cannot. */
	refused?: string;
	/** Each group type's name by its index: PostHog's `$group_N`. */
	groupTypes: ReadonlyArray<string | null>;
}

/**
 * The views a query may read beside the synced tables: `exchange_rate` once
 * the rates are written, and the six of each Stripe source with revenue
 * analytics on, in the order they are defined. None without imports.
 */
export async function sqlViews(
	deps: WarehouseDeps | undefined,
	asked: ViewsAsked,
): Promise<SqlView[]> {
	const stripe = await stripeViews(deps, asked);
	const named = (await asked.events?.()) ?? null;
	if (!named || named.events.length === 0) {
		const sources = stripe.filter((view) => view.cte !== RATES_CTE);
		return sources.length ? [...stripe, ...allRevenueViews(sources)] : stripe;
	}
	const through = stripe.find((view) => view.cte === RATES_CTE)?.through ?? null;
	const base = await asked.base();
	const events = named.events.flatMap((event) =>
		eventRevenueViews(event, {
			base,
			zone: asked.zone,
			now: new Date(asked.now),
			rates: through ? { cte: RATES_CTE, through } : null,
			test: named.test,
			groupTypes: named.groupTypes,
		}).map((view) => {
			// Without rates, an amount in another currency would read as 0: refused instead.
			const foreign = !("static" in event.currency) || event.currency.static !== base;
			const refused =
				named.refused ??
				(!through && foreign && view.uses.length > 0
					? "converting its amounts to the base currency needs the exchange rates, which the imports object loads hourly where it is bound"
					: undefined);
			return refused ? { ...view, refused } : view;
		}),
	);
	const sources = [...stripe.filter((view) => view.cte !== RATES_CTE), ...events];
	return [...stripe, ...events, ...allRevenueViews(sources)];
}

/**
 * What a person's and a group's revenue now are read with (§5.35): the
 * project's revenue events, its Stripe sources' views and the rates, and how
 * far the revenue table answers — up to `coverage`, where it holds every
 * revenue event the project names. Refused where amounts in another
 * currency would read as 0 for want of rates, or the test account filters
 * cannot be read over revenue events.
 */
export async function revenueReads(
	deps: WarehouseDeps | undefined,
	asked: ViewsAsked,
	coverage: () => Promise<Coverage | null>,
	groups: readonly string[] = [],
): Promise<RevenueReads> {
	const stripe = (await stripeViews(deps, asked)) as DefinedView[];
	const named = (await asked.events?.()) ?? null;
	if (named?.refused) throw invalid("invalid_value", named.refused, "revenue_analytics");
	const events = named?.events ?? [];
	const base = await asked.base();
	const rates = stripe.find((view) => view.cte === RATES_CTE);
	const through = rates?.through ?? null;
	const labels = stripe.flatMap((view) =>
		view.name.endsWith(".customer_revenue_view")
			? [view.name.slice(0, -".customer_revenue_view".length)]
			: [],
	);
	const foreign = events.some(
		(event) => !("static" in event.currency) || event.currency.static !== base,
	);
	if (!through && (labels.length > 0 || foreign)) {
		throw notConfigured(
			"a person's revenue is converted to the base currency, which needs the exchange rates: the hourly cron loads them where the imports object is bound",
		);
	}
	// The revenue table, where it holds every revenue event the project names.
	const covered = events.length > 0 ? await coverage() : null;
	const until =
		covered?.up_to !== undefined &&
		events.every((event) => covered.names?.includes(event.event) ?? false)
			? covered.up_to
			: null;
	return {
		events,
		options: {
			base,
			zone: asked.zone,
			now: new Date(asked.now),
			rates: through ? { cte: RATES_CTE, through } : null,
			test: named?.test ?? null,
			groupTypes: named?.groupTypes ?? [],
		},
		until,
		sources: labels.map((label) => ({
			customer: revenueViewCte(label, "customer"),
			revenue_item: revenueViewCte(label, "revenue_item"),
			mrr: revenueViewCte(label, "mrr"),
		})),
		views: stripe,
		...(groups.length > 0 ? { groups } : {}),
	};
}

/** An events list's column of a person's revenue now, as PostHog's `map_virtual_properties` reads it. */
const REVENUE_COLUMN =
	/^person\.properties(?:\.\$virt_(?:revenue|mrr)|\['\$virt_(?:revenue|mrr)'\])$/;

/**
 * Whether a question, or a cohort or action it names, reads a person's or a
 * group's revenue now: PostHog's `$virt_revenue` or `$virt_mrr`, as a
 * property anywhere in it, or an events list's column of one.
 */
export function readsRevenue(value: unknown): boolean {
	if (typeof value === "string") {
		return (VIRTUAL_REVENUE as readonly string[]).includes(value) || REVENUE_COLUMN.test(value);
	}
	if (Array.isArray(value)) return value.some(readsRevenue);
	if (value === null || typeof value !== "object") return false;
	return Object.values(value).some(readsRevenue);
}

/**
 * The group types whose revenue a question reads, by index: a group
 * property's `$virt_revenue` or `$virt_mrr`, in a filter or a breakdown.
 */
export function revenueGroupIndexes(value: unknown): number[] {
	const found = new Set<number>();
	const walk = (node: unknown): void => {
		if (Array.isArray(node)) {
			node.forEach(walk);
			return;
		}
		if (node === null || typeof node !== "object") return;
		const record = node as Record<string, unknown>;
		const key = record.key ?? record.property;
		if (
			record.type === "group" &&
			typeof key === "string" &&
			(VIRTUAL_REVENUE as readonly string[]).includes(key) &&
			typeof record.group_type_index === "number"
		) {
			found.add(record.group_type_index);
		}
		Object.values(record).forEach(walk);
	};
	walk(value);
	return [...found].sort((a, b) => a - b);
}

/** `exchange_rate` and each Stripe source's views. None without imports. */
async function stripeViews(deps: WarehouseDeps | undefined, asked: ViewsAsked): Promise<SqlView[]> {
	if (!deps) return [];
	// A stand-in store may keep fewer than the object does: what it lacks, it has none of.
	const store: Partial<WarehouseClient> = deps.store;
	const [sources, rates] = await Promise.all([
		store.sources?.() ?? [],
		store.ratesMeta?.() ?? { through: null },
	]);
	const through = rates.through;
	const locations = through
		? [
				`${WAREHOUSE_NAMESPACE}.${EXCHANGE_RATE_HISTORICAL_TABLE}`,
				...(through > RATES_SEED_THROUGH
					? [`${WAREHOUSE_NAMESPACE}.${EXCHANGE_RATE_DAILY_TABLE}`]
					: []),
			]
		: [];
	const views: SqlView[] = locations.length && through ? [ratesView(locations, through)] : [];
	const revenue = sources.filter(
		(source) => source.source_type === "Stripe" && revenueConfigOf(source).enabled,
	);
	if (revenue.length === 0) return views;
	const [schemas, tables, base] = await Promise.all([
		store.schemas?.() ?? [],
		store.tables?.() ?? [],
		asked.base(),
	]);
	const byId = new Map(tables.filter((table) => !table.deleted).map((table) => [table.id, table]));
	const labels = new Set<string>();
	for (const source of revenue) {
		const label = revenueLabel(source.source_type, source.prefix);
		// Two prefixes that differ only in their underscores name the same views: the first has them.
		if (labels.has(label)) continue;
		labels.add(label);
		const found: RevenueSource["tables"] = {};
		for (const schema of schemas) {
			if (schema.source_id !== source.id || schema.deleted || !schema.table_id) continue;
			const kind = SCHEMA_TABLES[schema.name as keyof typeof SCHEMA_TABLES];
			const table = byId.get(schema.table_id);
			if (!kind || !table) continue;
			const at: ViewTable = {
				location: `${table.namespace}.${table.table}`,
				columns: table.column_order,
			};
			found[kind] = at;
			if (kind === "invoice" && table.revenue_lines) {
				found.lines = {
					location: `${table.namespace}.${table.revenue_lines}`,
					columns: INVOICE_LINE_COLUMNS.map((column) => column.name),
				};
			}
		}
		const anchor = Object.values(found)[0]?.location ?? locations[0] ?? null;
		views.push(
			...stripeRevenueViews(
				{
					label,
					include_invoiceless_charges: revenueConfigOf(source).include_invoiceless_charges,
					tables: found,
				},
				{
					base,
					zone: asked.zone,
					now: new Date(asked.now),
					rates: through ? { cte: RATES_CTE, through } : null,
					anchor,
				},
			),
		);
	}
	return views;
}

/** PostHog's revenue analytics query kinds, deleted with its dashboard on 2026-07-24 (PR #72984). */
export const REMOVED_REVENUE_KINDS: readonly string[] = [
	"RevenueAnalyticsGrossRevenueQuery",
	"RevenueAnalyticsMetricsQuery",
	"RevenueAnalyticsMRRQuery",
	"RevenueAnalyticsOverviewQuery",
	"RevenueAnalyticsTopCustomersQuery",
	"RevenueExampleEventsQuery",
	"RevenueExampleDataWarehouseTablesQuery",
];

/**
 * A question of one of PostHog's deleted revenue kinds, or of a `revenue`
 * kind, which there is not: refused, saying what to ask instead.
 */
export function refuseRemovedRevenueKind(kind: unknown): void {
	if (typeof kind !== "string") return;
	if (REMOVED_REVENUE_KINDS.includes(kind)) {
		throw invalid(
			"invalid_value",
			`\`${kind}\` is no PostHog query since it deleted its revenue dashboard on 2026-07-24: read the revenue views with \`POST /v0/sql\`, \`stripe.revenue_item_revenue_view\` and \`stripe.mrr_revenue_view\` among them (API.md §5.35)`,
			"kind",
		);
	}
	if (kind === "revenue") {
		throw invalid(
			"invalid_value",
			"there is no `revenue` question, as PostHog has no revenue dashboard: read the revenue views with `POST /v0/sql`, or convert a trend's sum of revenue with `math_property_revenue_currency` (API.md §5.35)",
			"kind",
		);
	}
}

/** Whether a question converts a series' amounts (`math_property_revenue_currency`), anywhere in it. */
export function convertsRevenue(value: unknown): boolean {
	if (Array.isArray(value)) return value.some(convertsRevenue);
	if (value === null || typeof value !== "object") return false;
	const record = value as Record<string, unknown>;
	if (record.math_property_revenue_currency !== undefined) return true;
	return Object.values(record).some(convertsRevenue);
}

/** The exchange rates a trend's conversion reads: their tables, and the last day they hold. */
export interface TrendRates {
	locations: readonly string[];
	through: string;
}

/**
 * The rates, for a question that converts: refused where the deployment
 * keeps none, or has not loaded them yet, rather than answer an amount in
 * another currency as 0.
 */
export async function ratesFor(deps: WarehouseDeps | undefined): Promise<TrendRates> {
	const store: Partial<WarehouseClient> | undefined = deps?.store;
	if (!store?.ratesMeta) {
		throw notConfigured(
			"converting currencies needs the exchange rates, which the imports object keeps in the catalog: bind WAREHOUSE, TABLES and R2_CATALOG_TOKEN",
		);
	}
	const { through } = await store.ratesMeta();
	if (!through) {
		throw notConfigured(
			"the exchange rates are not loaded yet: the hourly cron loads them, PostHog's history first, within the hour",
		);
	}
	return {
		locations: [
			`${WAREHOUSE_NAMESPACE}.${EXCHANGE_RATE_HISTORICAL_TABLE}`,
			...(through > RATES_SEED_THROUGH
				? [`${WAREHOUSE_NAMESPACE}.${EXCHANGE_RATE_DAILY_TABLE}`]
				: []),
		],
		through,
	};
}

/** The maths a series' amount is converted under: PostHog's `sum`, `avg`, `min` and `max`. */
const CONVERTED_MATHS = new Set(["sum", "avg", "min", "max"]);

/**
 * A series' `math_property_revenue_currency`, checked: with `sum`, `avg`,
 * `min` or `max` of an event property, where PostHog ignores it with the
 * percentiles and would read a session's or a person's property as an
 * event's; one of `property` and `static`, where PostHog, given neither,
 * reads the currency from `$revenue`; and not with a box plot or a calendar
 * heatmap, which do not read amounts.
 */
export function seriesCurrency(
	given: { property?: string | undefined; static?: CurrencyCode | undefined },
	math: string,
	property: { type: string } | undefined,
	display: string | undefined,
	at: string,
): { property: string } | { static: CurrencyCode } {
	const attr = `${at}.math_property_revenue_currency`;
	if (display === "box_plot" || display === "calendar_heatmap") {
		throw invalid(
			"invalid_value",
			`a \`${display}\` trend does not convert amounts: leave out \`${attr}\``,
			attr,
		);
	}
	if (!CONVERTED_MATHS.has(math)) {
		throw invalid(
			"invalid_value",
			`an amount is converted under \`sum\`, \`avg\`, \`min\` or \`max\` of it, not \`${math}\`: PostHog ignores \`${attr}\` there`,
			attr,
		);
	}
	if (property?.type !== "event") {
		throw invalid(
			"invalid_value",
			`an amount converted is an event's property: \`${at}.math_property_type\` must be \`event_properties\``,
			attr,
		);
	}
	if (given.property !== undefined && given.static === undefined)
		return { property: given.property };
	if (given.static !== undefined && given.property === undefined) return { static: given.static };
	throw invalid(
		"invalid_value",
		"an amount's currency is a `property` naming it or one `static` currency: one of the two",
		attr,
	);
}

/**
 * The project's revenue events' names, as its settings name them: those the
 * revenue table's ledger writes (`@plovent/rollup`'s `revenueTick`, §5.35).
 */
export async function revenueEventNames(
	flags: Pick<FlagStore, "projectSettings"> | undefined,
): Promise<string[]> {
	if (!flags) return [];
	return settingsOf(await flags.projectSettings()).revenue_analytics.events.map(
		(event) => event.event,
	);
}
