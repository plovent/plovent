/**
 * The tables SQL reads (API.md §6.2), named as HogQL names them, and what
 * each is made of. Declared once: `GET /v0/schema` describes them from here,
 * and `compile.ts` defines them from here, as CTEs in front of the query.
 *
 * `events` has every column a property path can be rewritten to. Ingest moves
 * twenty-one properties out of `properties` into columns of their own
 * (`packages/wire-posthog/src/normalize.ts`), so `properties.$current_url`
 * reads `current_url`, and each of those is a column here. R2 SQL has no
 * `SELECT * EXCLUDE`, measured 2026-09-26, so a column the rewrite reads
 * cannot be kept out of `*`: they are all offered, and documented.
 */

import { type Dialect, PROPERTIES_READS, propertiesSql } from "@plovent/query";
import { EVENTS_VIEW, type EventsViewName } from "@plovent/schema";

export type ColumnType = "string" | "timestamp" | "boolean" | "json" | "decimal";

export interface VirtualColumn {
	name: string;
	type: ColumnType;
	description: string;
}

export type VirtualName = "events" | "persons" | "groups";

export interface VirtualTable {
	name: VirtualName;
	description: string;
	columns: VirtualColumn[];
}

/** A column of `events`, and the columns of the events table it is read from. */
interface EventsColumn extends VirtualColumn {
	/**
	 * Its SQL over the events table as `e`: `person_id` over the overrides too,
	 * and `properties` with what ingest moved into columns put back.
	 */
	sql: (dialect: Dialect) => string;
	reads: readonly string[];
}

/** What `GET /v0/schema` says of each of `events`' columns: one for every column the model has. */
const EVENTS_SAID: Readonly<Record<EventsViewName, string>> = {
	uuid: "The event's id",
	event: "Its name",
	timestamp: "When it happened, clock skew corrected",
	distinct_id: "As the SDK sent it",
	person_id: "The person the event belongs to now, merges applied",
	properties: "Its properties, as JSON text. Read one as `properties.$browser_language`",
	person_properties:
		"The person's properties as of the event, as JSON text. Read one as `person.properties.email`",
	session_id: "`$session_id`, also readable by that name",
	window_id: "`$window_id`, also readable by that name",
	elements_chain: "Autocapture, in PostHog's format: `$elements_chain`, or `$elements` as sent",
	created_at: "When Plovent received it",
	person_mode: "`full`, `propertyless` or `force_upgrade`, as PostHog records it",
	current_url: "`$current_url`",
	host: "`$host`",
	pathname: "`$pathname`",
	referrer: "`$referrer`",
	lib: "`$lib`",
	lib_version: "`$lib_version`",
	browser: "`$browser`",
	os: "`$os`",
	device_type: "`$device_type`",
	country:
		"`$geoip_country_code`: the country Cloudflare placed the request in, as an ISO code. An event sent cookieless has its country alone, no region or city",
	region: "`$geoip_subdivision_1_name`: its region's name",
	city: "`$geoip_city_name`: its city's name",
	referring_domain: "`$referring_domain`",
	utm_source: "`utm_source`",
	utm_medium: "`utm_medium`",
	utm_campaign: "`utm_campaign`",
	utm_term: "`utm_term`",
	utm_content: "`utm_content`",
	groups: "`$groups`: each group type's key, as JSON text",
	decision_id: "`$plovent_decision_id`",
	sample_interval:
		"How many events it stands for: 1, unless its project kept one visitor in so many past its budget (API.md §3.10). Count events with `sum(sample_interval)`, not `count()`, where the project samples",
};

/** `events`' columns: the model's (`EVENTS_VIEW` in `@plovent/schema`), in its order. */
export const EVENTS_COLUMNS: readonly EventsColumn[] = EVENTS_VIEW.map((column) => ({
	name: column.name,
	// A number is SQL's decimal: what `persons.revenue` is too.
	type: column.type === "number" ? "decimal" : column.type,
	description: EVENTS_SAID[column.name],
	sql: column.merged
		? () => "coalesce(__ov.person_id, e.person_id)"
		: column.name === "properties"
			? (dialect: Dialect) => propertiesSql(dialect)
			: column.name === "sample_interval"
				? () => "coalesce(CAST(e.sample_interval AS BIGINT), 1)"
				: () => `e.${column.stored}`,
	reads: column.merged
		? ["person_id", "person_key"]
		: column.name === "properties"
			? PROPERTIES_READS
			: [column.stored],
}));

/**
 * The properties ingest keeps in columns, and the `events` column each is
 * read from: every one `normalize.ts` takes out of the JSON.
 */
export const PROMOTED: Readonly<Record<string, string>> = Object.freeze(
	Object.fromEntries(
		EVENTS_VIEW.flatMap((column) =>
			(column.holds ?? []).map((property) => [property, column.name]),
		),
	),
);

/**
 * The column a property is kept in, if it is one. Only the map's own keys: a
 * property may be named `toString` or `constructor`, which every object has.
 */
export function promotedColumn(name: string): string | undefined {
	return Object.hasOwn(PROMOTED, name) ? PROMOTED[name] : undefined;
}

export const VIRTUAL_TABLES: readonly VirtualTable[] = [
	{
		name: "events",
		description:
			"One row per event in the window the question names: `window` is required to read it.",
		columns: EVENTS_COLUMNS.map(({ name, type, description }) => ({ name, type, description })),
	},
	{
		name: "persons",
		description: "One row per person as they are now. Merged-away and erased people are left out.",
		columns: [
			{ name: "id", type: "string", description: "The person's id: events' `person_id`" },
			{ name: "created_at", type: "timestamp", description: "Their first event, merges included" },
			{ name: "properties", type: "json", description: "Their properties as they are now" },
			{
				name: "is_identified",
				type: "boolean",
				description: "Whether they identified, or were merged into someone who did",
			},
			{ name: "last_seen_at", type: "timestamp", description: "The hour of their latest event" },
			{
				name: "revenue",
				type: "decimal",
				description:
					"PostHog's `$virt_revenue`: their revenue now, every revenue event of theirs and their Stripe customers' revenue items, in the base currency (API.md §5.35). Read by name: `*` leaves it out",
			},
			{
				name: "mrr",
				type: "decimal",
				description:
					"PostHog's `$virt_mrr`: their MRR now, in the base currency (API.md §5.35). Read by name: `*` leaves it out",
			},
		],
	},
	{
		name: "groups",
		description: "One row per group as it is now.",
		columns: [
			{ name: "type", type: "string", description: "The group type, such as `company`" },
			{ name: "key", type: "string", description: "The group, as events name it" },
			{ name: "properties", type: "json", description: "Its properties as they are now" },
			{ name: "created_at", type: "timestamp", description: "Its first `$groupidentify`" },
			{
				name: "revenue",
				type: "decimal",
				description:
					"PostHog's `$virt_revenue`: the revenue of the revenue events in it, now, in the base currency (API.md §5.35). Read by name: `*` leaves it out",
			},
			{
				name: "mrr",
				type: "decimal",
				description:
					"PostHog's `$virt_mrr`: the MRR of each person with a revenue event in it, now (API.md §5.35). Read by name: `*` leaves it out",
			},
		],
	},
];

export const VIRTUAL_NAMES: ReadonlySet<string> = new Set(VIRTUAL_TABLES.map((t) => t.name));

export const PROPERTY_ACCESS: ReadonlyArray<{ write: string; reads: string }> = [
	{
		write: "properties.$browser_language, or properties['$browser_language']",
		reads:
			"The property as text, null when absent. One ingest keeps in a column is read from the column: `properties.$current_url` is `current_url`.",
	},
	{
		write: "properties.a.b",
		reads: "A key inside a JSON object, as text.",
	},
	{
		write: "person.properties.email",
		reads:
			"The person's property as of the event, from the snapshot each event carries. For the person as they are now, join `persons` on `person_id`.",
	},
	{
		write: "$session_id, e.$current_url",
		reads: "A property kept in a column, by its own name.",
	},
	{
		write: "try_cast(properties.price AS DOUBLE)",
		reads: "A number, or null where it is not one.",
	},
];
