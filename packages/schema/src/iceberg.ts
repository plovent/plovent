/**
 * The tables Plovent writes, declared once here and used to create the
 * Pipelines streams. Column order and types must stay in sync with `Event`,
 * `PersonOverride` and `PersonVersion`.
 *
 * ## Partitioning is not ours to choose
 *
 * Pipelines appends an `__ingest_ts` column and partitions every Data Catalog
 * table by `DAY(__ingest_ts)`. There is no way to declare a custom partition
 * spec: `--partitioning` is documented as raw-R2-sink-only, and the Data
 * Catalog sink config has no partition field at all. Sinks also cannot target a
 * pre-existing Iceberg table, so creating the table with an external engine and
 * pointing Pipelines at it is not a way out either.
 *
 * Two consequences the query layer has to live with:
 *
 *  1. **Pruning is by ingest time, not event time.** A query over "last 7 days"
 *     of `timestamp` must widen its `__ingest_ts` predicate to cover late
 *     arrivals (mobile SDKs flush hours or days later), then filter on
 *     `timestamp`. Without an `__ingest_ts` predicate there is no pruning at
 *     all and the query scans the whole table.
 *  2. **`project_id` cannot be a partition key.** In hosted multi-tenant mode
 *     one shared table means every tenant's query scans every tenant's files —
 *     bad for both cost and isolation. So hosted gives each tenant tables of
 *     its own: seven pipelines a tenant, against the beta cap of 20 per
 *     account. See DESIGN.md §3.
 *
 * ## The schema is immutable
 *
 * A stream's schema cannot be modified after creation, and neither can a
 * pipeline's SQL or a sink's config — changing any of them means delete and
 * recreate. So this file is versioned deliberately.
 *
 * ## `properties` is a `string`, and the `json` type would not help
 *
 * Measured on 2026-09-25, with the same JSON sent to a scratch stream as a
 * `json` column and as a `string` one:
 *
 * - the sink stored the `json` column as an Iceberg `string`, in a
 *   format-version 2 table, as plain UTF-8 in Parquet, byte for byte the size
 *   of the text copy;
 * - R2 SQL read it as `Utf8` and has no `variant` functions;
 * - a breakdown read the same 81,945 bytes from either.
 *
 * So Pipelines offers no shredding: Iceberg v3's `variant` would store a JSON
 * object's common keys as real columns, and none of this stack writes or reads
 * it yet. A property is fast only when it is promoted to a column of its own
 * (`PROMOTED_PROPERTIES`).
 */

/** The column types a Pipelines stream schema accepts. */
export type StreamType =
	| "string"
	| "int32"
	| "int64"
	| "float32"
	| "float64"
	| "bool"
	| "timestamp"
	| "json"
	| "binary";

export interface StreamColumn {
	name: string;
	type: StreamType;
	required: boolean;
	doc: string;
}

export const EVENTS_TABLE = "events" as const;
export const EVENTS_NAMESPACE = "plovent" as const;

/**
 * Added by Pipelines, not by us. Named here because every query that wants
 * partition pruning has to reference it.
 */
export const INGEST_PARTITION_COLUMN = "__ingest_ts" as const;

export const EVENTS_SCHEMA: readonly StreamColumn[] = [
	{ name: "event_id", type: "string", required: true, doc: "Idempotency key" },
	{ name: "project_id", type: "string", required: true, doc: "Tenant" },
	{ name: "event", type: "string", required: true, doc: "Event name" },
	{ name: "timestamp", type: "timestamp", required: true, doc: "Event time, skew corrected" },
	{ name: "ingested_at", type: "timestamp", required: true, doc: "Server receive time" },
	{ name: "distinct_id", type: "string", required: true, doc: "As sent by the client" },
	{ name: "person_id", type: "string", required: true, doc: "Resolved, stable across merges" },
	{
		name: "person_key",
		type: "string",
		required: true,
		doc: "person_id folded to 16 hex chars; what aggregates group by",
	},
	{ name: "session_id", type: "string", required: false, doc: "$session_id" },
	{ name: "window_id", type: "string", required: false, doc: "$window_id" },
	{ name: "properties", type: "string", required: true, doc: "JSON, the long tail" },
	{ name: "person_properties", type: "string", required: true, doc: "JSON snapshot at ingest" },
	{
		name: "person_created_at",
		type: "timestamp",
		required: false,
		doc: "The person's creation, as of the event; null with no person",
	},
	{
		name: "person_mode",
		type: "string",
		required: true,
		doc: "full | propertyless | force_upgrade",
	},
	{ name: "groups", type: "string", required: true, doc: "JSON group_type -> group_key" },
	{ name: "elements_chain", type: "string", required: false, doc: "Autocapture" },
	{ name: "lib", type: "string", required: false, doc: "SDK name" },
	{ name: "lib_version", type: "string", required: false, doc: "SDK version" },
	{ name: "url", type: "string", required: false, doc: "$current_url" },
	{ name: "host", type: "string", required: false, doc: "$host" },
	{ name: "pathname", type: "string", required: false, doc: "$pathname" },
	{ name: "referrer", type: "string", required: false, doc: "$referrer" },
	{ name: "country", type: "string", required: false, doc: "request.cf.country" },
	{ name: "region", type: "string", required: false, doc: "request.cf.region" },
	{ name: "city", type: "string", required: false, doc: "request.cf.city" },
	{ name: "browser", type: "string", required: false, doc: "$browser" },
	{ name: "os", type: "string", required: false, doc: "$os" },
	{ name: "device_type", type: "string", required: false, doc: "$device_type" },
	{ name: "referring_domain", type: "string", required: false, doc: "$referring_domain" },
	{ name: "utm_source", type: "string", required: false, doc: "utm_source" },
	{ name: "utm_medium", type: "string", required: false, doc: "utm_medium" },
	{ name: "utm_campaign", type: "string", required: false, doc: "utm_campaign" },
	{ name: "utm_term", type: "string", required: false, doc: "utm_term" },
	{ name: "utm_content", type: "string", required: false, doc: "utm_content" },
	{ name: "decision_id", type: "string", required: false, doc: "The loop's join key" },
	{
		name: "sample_interval",
		type: "int32",
		required: false,
		doc: "Events this one stands for, its visitor sampled past the budget; null for 1",
	},
] as const;

export const PERSON_OVERRIDES_TABLE = "person_overrides" as const;

/**
 * Where each distinct id's events belong, when that is not the person they
 * were stamped with. Small: one row per attach or move, not per event.
 */
export const PERSON_OVERRIDES_SCHEMA: readonly StreamColumn[] = [
	{ name: "project_id", type: "string", required: true, doc: "Tenant" },
	{ name: "distinct_id", type: "string", required: true, doc: "Whose events to re-point" },
	{ name: "from_person_id", type: "string", required: true, doc: "Events with this person_id…" },
	{ name: "person_id", type: "string", required: true, doc: "…belong to this person" },
	{
		name: "from_person_key",
		type: "string",
		required: true,
		doc: "from_person_id's key, so the rollup join needs no id column",
	},
	{
		name: "person_key",
		type: "string",
		required: true,
		doc: "person_id's key",
	},
	{ name: "version", type: "int64", required: true, doc: "Highest version wins" },
	{ name: "created_at", type: "timestamp", required: true, doc: "When the mapping changed" },
] as const;

export const PERSON_DISTINCT_IDS_TABLE = "person_distinct_ids" as const;

/**
 * Which person each distinct id belongs to: one row per version of a
 * distinct id's home, of which the highest per distinct id is current —
 * PostHog's `person_distinct_id2`. Version 0 is the person born on it; each
 * attach or move adds one, as its override does. What a persons export
 * reads, to name each person's ids.
 */
export const PERSON_DISTINCT_IDS_SCHEMA: readonly StreamColumn[] = [
	{ name: "project_id", type: "string", required: true, doc: "Tenant" },
	{ name: "distinct_id", type: "string", required: true, doc: "The id an SDK sent" },
	{ name: "person_id", type: "string", required: true, doc: "Whose it is, as of this version" },
	{ name: "person_key", type: "string", required: true, doc: "person_id's key, to join on" },
	{ name: "version", type: "int64", required: true, doc: "Highest per distinct id is current" },
] as const;

export const PERSONS_TABLE = "persons" as const;

/**
 * People as they are now: one row per version of a person, of which the
 * highest per id is current. See `PersonVersion`. Small beside events — a row
 * per person write, and person writes are what the person layer avoids.
 */
export const PERSONS_SCHEMA: readonly StreamColumn[] = [
	{ name: "project_id", type: "string", required: true, doc: "Tenant" },
	{ name: "id", type: "string", required: true, doc: "The person, as events' person_id" },
	{ name: "key", type: "string", required: true, doc: "`id`'s person_key, to join on" },
	{ name: "created_at", type: "timestamp", required: true, doc: "First event, merges included" },
	{ name: "properties", type: "string", required: true, doc: "JSON, as of this version" },
	{ name: "is_identified", type: "bool", required: true, doc: "Identified, or merged" },
	{ name: "is_deleted", type: "bool", required: true, doc: "Merged away: skip this id" },
	{ name: "version", type: "int64", required: true, doc: "Highest per id is current" },
	{ name: "last_seen_at", type: "timestamp", required: false, doc: "Hour of the latest event" },
] as const;

export const GROUPS_TABLE = "groups" as const;

/**
 * Groups as they are now: one row per version of a group, of which the highest
 * per type and key is current. See `GroupVersion`. Smaller than persons — a
 * company is identified far less often than a visitor is seen.
 */
export const GROUPS_SCHEMA: readonly StreamColumn[] = [
	{ name: "project_id", type: "string", required: true, doc: "Tenant" },
	{ name: "group_type", type: "string", required: true, doc: "`company`, `workspace`, …" },
	{ name: "group_key", type: "string", required: true, doc: "The group, as events' `groups`" },
	{ name: "properties", type: "string", required: true, doc: "JSON, as of this version" },
	{ name: "created_at", type: "timestamp", required: true, doc: "Its first $groupidentify" },
	{ name: "version", type: "int64", required: true, doc: "Highest per type and key is current" },
] as const;

export const ROLLUP_TABLE = "person_event_daily" as const;

/**
 * What every person-level dashboard reads instead of the events table.
 *
 * One row per project, day, person and event name: how many times that person
 * did that thing that day, and when they first did it. A funnel, a retention
 * grid and a trend are all expressible over this, **exactly** — not
 * approximately — because each already asks for `min(timestamp)` per person
 * per event name and a count, and nothing finer. See `packages/query`.
 *
 * ## Why it exists, when raw events were affordable
 *
 * `query-lab` settled that serving dashboards from raw events is *cheap*
 * enough. It did not settle that it is *fast* enough, and the two are not the
 * same question: at 100M events a month a 90-day funnel models out to several
 * seconds, which is a bill worth paying and a dashboard nobody waits for.
 *
 * Measured, in `query-lab/ROLLUP.md`: a trend reads **25x** less from this
 * table, a funnel or retention grid **1.3x** less on the lab's dataset and
 * about **2.2x** at a realistic session density. The trend is the win; the
 * other two are an improvement rather than a transformation, and the honest
 * reason is that a person-level query's cost is the identifier, which this
 * table shrinks but cannot remove.
 *
 * ## Why it is keyed by `person_key` and not `person_id`
 *
 * Because the identifier *is* the cost. Sorted by `person_key`, that column is
 * 7.27 MB per million events of the source table where the same rows keyed by
 * `person_id` cost 15.4 MB — and at a realistic session density it falls to
 * 2.21 MB, because fewer rows carry it. See `personKeyFor`.
 *
 * ## Why it is keyed by the person at ingest, not the person now
 *
 * A `PersonOverride` can arrive long after the events it re-points, and a
 * rollup already written cannot be revised. So rows are grouped by the key
 * each event was *stamped* with, and overrides are applied when the rollup is
 * read — the same join, against the same small table, that a raw query does.
 * A rollup row is therefore never invalidated by anything that happens later.
 *
 * ## Rows add up; they do not replace
 *
 * `day` is the day the events **happened**, while the rollup job consumes the
 * table by the day they were **ingested**. Those differ for anything that
 * arrived late, so a later run can produce a second row for a person, a day
 * and an event name that already has one. That is intended, and it is why
 * every reader aggregates: `sum(events)` and `min(first_ts)` over however many
 * rows a key has. Each run consumes a disjoint slice of `__ingest_ts`, so no
 * event is ever counted by two of them.
 *
 * It also means the rollup is append-only, like everything else here, and a
 * backfill is a re-run over an older slice rather than a rewrite.
 *
 * ## An event dated past its hour has a row of its own
 *
 * A reader whose window ends inside a day takes the rows of arrivals before
 * the last hour at or before the end, which happened before it, and leaves
 * out a row whose first event is after the end (`rolledRows`). An event dated
 * at or after the end of the hour it arrived in — ingest keeps a time up to
 * 23 hours ahead — is the exception. So it is kept out of the row its person,
 * day and name share, in one of its own time (`rollupAheadOf`): no row holds
 * events either side of an end a reader cuts at, and a count of events there
 * is exact. Every writer keeps it apart — ingest, the backfill, a mend, a
 * rebuild and compaction — and reconciliation, summing rows, is unchanged.
 *
 * ## Where these rows come from
 *
 * **The ingest path builds them**, from the batch it is already holding: one
 * row per project, day, person and event name in that request. They are
 * additive by construction, so a partial aggregate of one request is as valid
 * as a whole day's — every reader sums.
 *
 * That is a change of mind, and the reason is measured. They were first built
 * by a scheduled job reading the events table back through R2 SQL, which works
 * and was capped: R2 SQL returned at most 10,000 rows with no `OFFSET`, so a
 * slice dense enough to exceed that had to be split, and past sixteen splits
 * the engine starts refusing. (The cap was gone by 2026-09-26;
 * `research/r2-sql-limits-2026-09-26.md`.) Ingest at 3,175 events/s produced slices the job
 * could not read. The Worker, which already holds the batch and has to group
 * it anyway, has no such ceiling. See `research/deployment-2026-09-21.md`.
 *
 * The scheduled job remains, for backfilling events ingested before a rollup
 * existed. It is not on the hot path any more.
 *
 * ## `slice`, and the duplicate it exists to close
 *
 * The job reads a half-open range of `__ingest_ts` and appends what it finds.
 * If the send fails after some rows have landed, the retry writes those rows a
 * second time — the same at-least-once window the events table has, and for
 * the same reason: Pipelines has no idempotency key. Events survive it because
 * `event_id` identifies a duplicate; a rollup row had nothing to identify one
 * by, which would make `sum(events)` quietly over-count.
 *
 * So each row carries **what it was aggregated from** — the receive time of
 * the request, or for a backfilled row the start of the hour its events
 * arrived in. Readers today sum without deduplicating, accepting the same
 * narrow risk the events table accepts.
 *
 * Both are on the clock each event's `ingested_at` is on — for a request, the
 * very same instant — which is what lets the two tables be compared hour by
 * hour of arrival (`packages/rollup/src/reconcile.ts`), and lets a reader ask
 * the rollup for exactly the arrivals it asks the events table for.
 *
 * The risk is narrower here than it looks, and narrower than the events
 * table's: these rows are **derived**, so a rollup that has over-counted can
 * be rebuilt from `events`, which holds `event_id` and can be deduplicated
 * exactly. A duplicate here is a repairable error rather than a permanent one.
 */
export const ROLLUP_SCHEMA: readonly StreamColumn[] = [
	{ name: "project_id", type: "string", required: true, doc: "Tenant" },
	{ name: "day", type: "timestamp", required: true, doc: "Midnight UTC of the day it happened" },
	{ name: "person_key", type: "string", required: true, doc: "As stamped, before overrides" },
	{ name: "event", type: "string", required: true, doc: "Event name" },
	{ name: "events", type: "int64", required: true, doc: "How many that day" },
	{
		name: "first_ts",
		type: "timestamp",
		required: true,
		doc: "Earliest occurrence that day; what step ordering reads",
	},
	{
		name: "last_ts",
		type: "timestamp",
		required: true,
		doc: "Latest that day; for windows that measure within a day",
	},
	{
		name: "slice",
		type: "timestamp",
		required: true,
		doc: "When its events arrived, on ingested_at's clock: the request's receive time, or a backfilled hour's start",
	},
	{
		name: "sample_interval",
		type: "int32",
		required: false,
		doc: "What its person stands for, sampled past the budget: their events' least; null for 1",
	},
] as const;

export const COUNTS_TABLE = "event_counts_15m" as const;

/** A count's grain: every time zone in use is a whole number of these from UTC. */
export const COUNT_BUCKET_MS = 15 * 60_000;

/**
 * How many of each event happened in each quarter hour, in UTC, by the hour
 * they arrived in. No people. API.md §10 and §14.
 *
 * ## Why
 *
 * The rollup's rows are UTC days, and a UTC day's events cannot be divided
 * between the two local days it touches. Every zone in use is a whole number
 * of quarter hours from UTC, so quarter hours can: a question counting events
 * by the day in Kolkata, or by the hour anywhere, adds these up. There are no
 * people here, so the table is small: a few rows per event name per hour.
 *
 * ## Where these rows come from
 *
 * **Reconciliation writes them.** It already counts every hour of arrivals in
 * the events table to check the rollup; the same query, cut by quarter hour,
 * is this table's rows for that hour, so they are exact by construction and
 * cost no send on the ingest path. It walks history the same way, from the
 * first arrival, so a deployment's older events are counted as it catches up.
 *
 * ## Checked, and mended
 *
 * A send can land twice, or not at all, and an erasure takes events away. So
 * each hour written is counted again once its rows have landed, from both
 * tables, and wherever they differ the difference is written as a row of its
 * own — negative where this table has too many — until they agree. Only an
 * hour found to agree answers questions (`packages/rollup/src/counts.ts`).
 * Rows add up: readers sum.
 *
 * ## Read by `slice`, not by arrival
 *
 * A mending row can be written long after the hour it mends — an erasure
 * months later — so its `__ingest_ts` says nothing about which hours it
 * holds. Readers ask for `slice` and `bucket` instead, and R2 SQL skips files
 * by those columns' bounds as it does by any column's: measured 2026-09-25,
 * an hour of `slice` read one of the rollup's four files.
 */
export const COUNTS_SCHEMA: readonly StreamColumn[] = [
	{ name: "project_id", type: "string", required: true, doc: "Tenant" },
	{
		name: "bucket",
		type: "timestamp",
		required: true,
		doc: "The UTC quarter hour the events happened in, by its start",
	},
	{ name: "event", type: "string", required: true, doc: "Event name" },
	{
		name: "events",
		type: "int64",
		required: true,
		doc: "How many; negative in a row that mends one counted too high",
	},
	{
		name: "slice",
		type: "timestamp",
		required: true,
		doc: "The hour its events arrived in, on ingested_at's clock",
	},
] as const;

export const FIRSTS_TABLE = "person_event_first" as const;

/**
 * Each person's first event of each name: rows of the events table, only
 * the earliest per `person_key` and name. API.md §10 and §14.
 *
 * ## Why
 *
 * "First time" — `first_time_for_user`, the first-time retention types — asks
 * whether a person's first ever event of a name fell in a window, and so
 * reads all of history where every other question reads its window. This
 * table is what that needs of history: a row per person and name, so a
 * question reads three narrow columns of it whole, and its window's rows in
 * full.
 *
 * ## Whole rows
 *
 * A first-time question filters and breaks down by the first event's
 * properties, so each row is the whole event, in the events table's columns,
 * and nothing is looked up again. Events that share their pair's first
 * millisecond are all kept: PostHog counts a person when any of them matches.
 *
 * ## Where these rows come from
 *
 * **Reconciliation writes them**, an hour of arrivals at a time, as it writes
 * the count table: the hour's events at their pair's earliest in it, where
 * this table holds nothing as early for the pair. Run again once those rows
 * have landed, the same query is the check — it answers nothing when every
 * one landed, and otherwise what did not, which is sent again. See
 * `packages/rollup/src/firsts.ts`.
 *
 * ## Rows supersede; nothing is replaced
 *
 * An event arriving late can be earlier than the first this table holds. It
 * is written, and the row it supersedes stays: readers take the earliest per
 * person, after overrides, so a superseded row changes nothing, and nor does
 * a send that landed twice. Keyed by the person as stamped, like the rollup,
 * so a merge is applied when the table is read and never makes a row wrong.
 * The daily job drops what was superseded, and copies, once a day has
 * settled (`scripts/compact_firsts.py`).
 *
 * ## Erased with the person
 *
 * The rows carry `person_id`, as the events table's do: an erasure hides them
 * and deletes them the same way (`packages/person/src/hide.ts`, `erase.py`).
 */
export const FIRSTS_SCHEMA: readonly StreamColumn[] = EVENTS_SCHEMA;

export const REVENUE_EVENTS_TABLE = "person_event_revenue" as const;

/**
 * Each revenue event, once: rows of the events table whose name is one of
 * the project's revenue events (API.md §5.35), which a person's and a
 * group's revenue, `$virt_revenue`, sum.
 *
 * ## Why
 *
 * A person's revenue is every revenue event of theirs there has ever been,
 * so it reads all of history where every other question reads its window.
 * This table is what that needs of history: the revenue events alone, a
 * fraction of the events, so a question reads them whole, and the events
 * that arrived since it was last checked.
 *
 * ## Whole rows
 *
 * The project's settings say which property is an event's amount and which
 * its currency, whether its amounts are in cents, and whether test accounts
 * count, and say it again whenever they change; and an amount is converted
 * on its day, at rates loaded a day later. So each row is the whole event,
 * read by the settings and rates of the question that reads it: only which
 * events are revenue is settled when it is written.
 *
 * ## Where these rows come from
 *
 * **Reconciliation writes them**, an hour of arrivals at a time, as it writes
 * the first-seen table: the hour's events of the revenue events' names that
 * this table does not hold yet, by `event_id`. Run again once those rows have
 * landed, the same query is the check. Naming another revenue event starts it
 * again from the first hour, adding that event's. See
 * `packages/rollup/src/revenue.ts`.
 *
 * ## Read once each
 *
 * A send that landed twice leaves copies, and so does an event the events
 * table holds twice: readers take each `event_id` once. Keyed by the person
 * as stamped, so a merge is applied when the table is read.
 *
 * ## Erased with the person
 *
 * The rows carry `person_id`, as the events table's do: an erasure hides them
 * and deletes them the same way (`packages/person/src/hide.ts`, `erase.py`).
 */
export const REVENUE_EVENTS_SCHEMA: readonly StreamColumn[] = EVENTS_SCHEMA;

/**
 * The `--schema-file` payload for `wrangler pipelines streams create`.
 * Generated rather than hand-maintained so it cannot drift from the types.
 */
export function streamSchemaFile(schema: readonly StreamColumn[] = EVENTS_SCHEMA): string {
	return `${JSON.stringify(
		{
			fields: schema.map((column) => ({
				name: column.name,
				type: column.type,
				required: column.required,
			})),
		},
		null,
		2,
	)}\n`;
}
