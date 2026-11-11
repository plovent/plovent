/**
 * The `events` every way of asking offers, declared once: SQL's `events`
 * table (`@plovent/sql`), an events list's `columns`, and where a
 * question's property filters read a property from. Each is built from this,
 * so none can offer a column another lacks or read a property from somewhere
 * else — two ways they had drifted apart until 2026-09-27 (API.md §13).
 * `api/src/parity.node.test.ts` asks every surface the same questions and
 * holds each to SQL's answer.
 *
 * Every column is one of the events table's. A property ingest moves out of
 * `properties` (`normalize` in `@plovent/wire-posthog`) is in `holds` of
 * the column it moves into, and is read from that column wherever it is read:
 * the JSON holds nothing for it. `countable` says whether such a property is
 * one value a question can compare, break down or count by. A URL is.
 * `$groups`, a JSON object of each group type's key, and the element chain, a
 * serialization, are not, and a question refuses them, naming SQL, which
 * reads them. PostHog keeps `$groups` in `properties` but never offers it as a
 * property, and deletes both element forms from `properties`.
 */

import type { Event } from "./event.ts";

export type EventsViewType = "string" | "timestamp" | "json" | "number";

export interface EventsViewColumn {
	readonly name: string;
	readonly type: EventsViewType;
	/** The events table's column it is. */
	readonly stored: keyof Event;
	/** The PostHog properties ingest moves into it. */
	readonly holds?: readonly string[];
	/** Whether a property it holds is one value a question can compare. */
	readonly countable?: boolean;
	/** The person an event belongs to now: through the overrides, merges applied. */
	readonly merged?: boolean;
}

const VIEW = [
	{ name: "uuid", type: "string", stored: "event_id" },
	{ name: "event", type: "string", stored: "event" },
	{ name: "timestamp", type: "timestamp", stored: "timestamp" },
	{ name: "distinct_id", type: "string", stored: "distinct_id" },
	{ name: "person_id", type: "string", stored: "person_id", merged: true },
	{ name: "properties", type: "json", stored: "properties" },
	{ name: "person_properties", type: "json", stored: "person_properties" },
	{
		name: "session_id",
		type: "string",
		stored: "session_id",
		holds: ["$session_id"],
		countable: true,
	},
	{
		name: "window_id",
		type: "string",
		stored: "window_id",
		holds: ["$window_id"],
		countable: true,
	},
	{
		name: "elements_chain",
		type: "string",
		stored: "elements_chain",
		holds: ["$elements_chain", "$elements"],
	},
	{ name: "created_at", type: "timestamp", stored: "ingested_at" },
	{ name: "person_mode", type: "string", stored: "person_mode" },
	{ name: "current_url", type: "string", stored: "url", holds: ["$current_url"], countable: true },
	{ name: "host", type: "string", stored: "host", holds: ["$host"], countable: true },
	{ name: "pathname", type: "string", stored: "pathname", holds: ["$pathname"], countable: true },
	{ name: "referrer", type: "string", stored: "referrer", holds: ["$referrer"], countable: true },
	{ name: "lib", type: "string", stored: "lib", holds: ["$lib"], countable: true },
	{
		name: "lib_version",
		type: "string",
		stored: "lib_version",
		holds: ["$lib_version"],
		countable: true,
	},
	{ name: "browser", type: "string", stored: "browser", holds: ["$browser"], countable: true },
	{ name: "os", type: "string", stored: "os", holds: ["$os"], countable: true },
	{
		name: "device_type",
		type: "string",
		stored: "device_type",
		holds: ["$device_type"],
		countable: true,
	},
	// Where Cloudflare placed the request (`request.cf`), as PostHog's GeoIP
	// transformation names it: the country's ISO code, the region's name, the
	// city's. An event sent cookieless has its country alone; one with
	// `$geoip_disable`, what it says of itself.
	{
		name: "country",
		type: "string",
		stored: "country",
		holds: ["$geoip_country_code"],
		countable: true,
	},
	{
		name: "region",
		type: "string",
		stored: "region",
		holds: ["$geoip_subdivision_1_name"],
		countable: true,
	},
	{ name: "city", type: "string", stored: "city", holds: ["$geoip_city_name"], countable: true },
	{
		name: "referring_domain",
		type: "string",
		stored: "referring_domain",
		holds: ["$referring_domain"],
		countable: true,
	},
	{
		name: "utm_source",
		type: "string",
		stored: "utm_source",
		holds: ["utm_source"],
		countable: true,
	},
	{
		name: "utm_medium",
		type: "string",
		stored: "utm_medium",
		holds: ["utm_medium"],
		countable: true,
	},
	{
		name: "utm_campaign",
		type: "string",
		stored: "utm_campaign",
		holds: ["utm_campaign"],
		countable: true,
	},
	{ name: "utm_term", type: "string", stored: "utm_term", holds: ["utm_term"], countable: true },
	{
		name: "utm_content",
		type: "string",
		stored: "utm_content",
		holds: ["utm_content"],
		countable: true,
	},
	{ name: "groups", type: "json", stored: "groups", holds: ["$groups"] },
	{
		name: "decision_id",
		type: "string",
		stored: "decision_id",
		holds: ["$plovent_decision_id"],
		countable: true,
	},
	// How many events it stands for, its visitor sampled past the budget (API.md §3.10): 1 unless.
	{ name: "sample_interval", type: "number", stored: "sample_interval" },
] as const satisfies readonly EventsViewColumn[];

export type EventsViewName = (typeof VIEW)[number]["name"];

/** The columns, in the order SQL's `events` has them: `SELECT *`'s order. */
export const EVENTS_VIEW: readonly (EventsViewColumn & { readonly name: EventsViewName })[] = VIEW;

/** Each property ingest moves into a column of one kind, and the column: without a prototype. */
function heldIn(countable: boolean): Readonly<Record<string, keyof Event>> {
	const held: Record<string, keyof Event> = Object.create(null);
	for (const column of EVENTS_VIEW) {
		if (Boolean(column.countable) !== countable) continue;
		for (const property of column.holds ?? []) held[property] = column.stored;
	}
	return Object.freeze(held);
}

/**
 * The properties ingest promotes to a column holding one value each, and the
 * column: a filter, a breakdown, discovery and SQL all read them there.
 */
export const PROMOTED_PROPERTIES = heldIn(true);

/**
 * The properties ingest moves into a column that holds no one value to
 * count: read from it by SQL and an events list's columns, refused by a
 * question.
 */
export const COLUMN_PROPERTIES = heldIn(false);

/** Every property ingest moves out of `properties`, into a column. */
export const HELD_PROPERTIES: readonly string[] = EVENTS_VIEW.flatMap(
	(column) => column.holds ?? [],
);
