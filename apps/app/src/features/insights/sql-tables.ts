/**
 * The tables every project's queries read (API.md §6.2), as the SQL page
 * lists them beside the query. `packages/sql/src/virtual.ts` declares them;
 * sql-tables.test.ts fails where the two differ.
 */

export const SQL_TABLES = {
	events: {
		says: "One row per event in the range. A property is read as properties.$browser, and the person's as of the event as person.properties.email. Where the project samples, count with sum(sample_interval).",
		columns: [
			"uuid",
			"event",
			"timestamp",
			"distinct_id",
			"person_id",
			"properties",
			"person_properties",
			"session_id",
			"window_id",
			"elements_chain",
			"created_at",
			"person_mode",
			"current_url",
			"host",
			"pathname",
			"referrer",
			"lib",
			"lib_version",
			"browser",
			"os",
			"device_type",
			"country",
			"region",
			"city",
			"referring_domain",
			"utm_source",
			"utm_medium",
			"utm_campaign",
			"utm_term",
			"utm_content",
			"groups",
			"decision_id",
			"sample_interval",
		],
	},
	persons: {
		says: "One row per person as they are now. Join it to events on events.person_id = persons.id.",
		columns: ["id", "created_at", "properties", "is_identified", "last_seen_at", "revenue", "mrr"],
	},
	groups: {
		says: "One row per group, a company say, as it is now.",
		columns: ["type", "key", "properties", "created_at", "revenue", "mrr"],
	},
} as const;
export type SqlTableName = keyof typeof SQL_TABLES;
