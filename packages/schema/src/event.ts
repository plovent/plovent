/**
 * The canonical event. One row in the Iceberg table, one event.
 *
 * Hot fields are promoted to real columns so queries do not pay to parse JSON.
 * Everything else stays in `properties` so an SDK change never blocks ingest.
 *
 * See DESIGN.md §4, and ARCHITECTURE.md for one traced end to end.
 */
export interface Event {
	/** Client-supplied `uuid`, or generated at the edge. Idempotency key. */
	event_id: string;
	/** Constant in self-deploy; the leading partition key when hosted. */
	project_id: string;

	event: string;
	/** Clock-skew corrected. Epoch milliseconds. */
	timestamp: number;
	/** Server receive time. Epoch milliseconds. */
	ingested_at: number;

	distinct_id: string;
	/**
	 * The person at ingest time. When this distinct id later moves to another
	 * person, a `PersonOverride` says so; readers take the override's person.
	 */
	person_id: string;
	/**
	 * `person_id` folded to 16 hex characters, by `personKeyFor`. What every
	 * pre-aggregated table groups by, and what person queries read in place of
	 * the UUID — it is a third of the size and the largest column in the table.
	 */
	person_key: string;
	session_id: string | null;
	window_id: string | null;

	/** JSON. Everything not promoted to a column. */
	properties: string;
	/** JSON. Person property snapshot at ingest time. `{}` when personless. */
	person_properties: string;
	/**
	 * When the event's person was created, epoch ms, as of the event: its first
	 * event, or the first of any person merged into it. Null for a personless
	 * event whose distinct id has no person. PostHog's `person_created_at` —
	 * which stamps `1970-01-01T00:00:05Z` there instead, only because its
	 * ClickHouse column cannot be null.
	 */
	person_created_at: number | null;
	/**
	 * Whether this event was processed with a person. PostHog records the same
	 * thing in its `person_mode` column, and bills and filters on it.
	 */
	person_mode: PersonMode;
	/** JSON. `{ [group_type]: group_key }` */
	groups: string;

	/** Autocapture element chain, PostHog format. */
	elements_chain: string | null;

	lib: string | null;
	lib_version: string | null;

	url: string | null;
	host: string | null;
	pathname: string | null;
	referrer: string | null;

	/** From the Cloudflare request object. No third-party enrichment. */
	country: string | null;
	region: string | null;
	city: string | null;

	/**
	 * `$browser`, `$os` and `$device_type`, as the SDK sent them: what posthog-js
	 * works out of the user agent. A column each, so a question by one reads it
	 * rather than every property (DESIGN.md §5).
	 */
	browser: string | null;
	os: string | null;
	device_type: string | null;

	/**
	 * Where a visit came from: `$referring_domain`, and its campaign's `utm_*`
	 * tags, as the SDK sent them. What web dashboards break down by.
	 */
	referring_domain: string | null;
	utm_source: string | null;
	utm_medium: string | null;
	utm_campaign: string | null;
	utm_term: string | null;
	utm_content: string | null;

	/**
	 * The loop's join key. Set when this event resulted from, or was measured
	 * against, a decision this system made. Null for ordinary traffic.
	 */
	decision_id: string | null;

	/**
	 * How many events this one stands for: its visitor kept at one in this
	 * many, past the project's budget (API.md §3.10). Null for 1, every
	 * visitor kept; every count and sum weighs an event by it.
	 */
	sample_interval: number | null;
}

/**
 * PostHog's `person_mode`:
 *
 * - `full`: processed with a person, whose properties were snapshotted.
 * - `propertyless`: `$process_person_profile: false` — no person created or
 *   updated, `person_properties` empty.
 * - `force_upgrade`: asked to be personless, but a person already existed for
 *   the distinct id — created more than a minute before the event — so the
 *   event carries that person's id. PostHog counts these as personful.
 */
export type PersonMode = "full" | "propertyless" | "force_upgrade";

/** Events whose semantics the ingest pipeline itself must understand. */
export const IDENTITY_EVENTS = {
	identify: "$identify",
	alias: "$create_alias",
	merge: "$merge_dangerously",
	groupIdentify: "$groupidentify",
} as const;

export type IdentityEvent = (typeof IDENTITY_EVENTS)[keyof typeof IDENTITY_EVENTS];

const IDENTITY_EVENT_SET: ReadonlySet<string> = new Set(Object.values(IDENTITY_EVENTS));

export function isIdentityEvent(event: string): event is IdentityEvent {
	return IDENTITY_EVENT_SET.has(event);
}

/**
 * One row of `person_event_daily`: a person, a day, an event name, and how
 * many times. See `ROLLUP_SCHEMA` for where they come from and why they add up
 * rather than replace.
 *
 * Timestamps are epoch milliseconds here, as `Event`'s are; the sink turns
 * them into RFC 3339 on the way to the stream.
 */
export interface RollupRow {
	project_id: string;
	/** Midnight UTC of the day the events happened. */
	day: number;
	person_key: string;
	event: string;
	events: number;
	first_ts: number;
	last_ts: number;
	/** What this row was aggregated from. See `ROLLUP_SCHEMA`. */
	slice: number;
	/**
	 * How many people its person stands for, sampled past the budget: the
	 * least `sample_interval` of its events, null for 1. `events` is weighted
	 * already, each event counted as many as it stands for.
	 */
	sample_interval: number | null;
}

const HOUR_MS = 3_600_000;

/**
 * The time an event keeps a rollup row of its own by, or null for the row
 * its person, day and name share: one dated at or after the end of the hour
 * it arrived in has its own. See `ROLLUP_SCHEMA`. In SQL, over an event:
 * `CASE WHEN timestamp >= date_trunc('hour', ingested_at) + INTERVAL '1 hour'
 * THEN timestamp END`.
 */
export function rollupAheadOf(timestamp: number, arrived: number): number | null {
	return timestamp >= Math.floor(arrived / HOUR_MS) * HOUR_MS + HOUR_MS ? timestamp : null;
}
