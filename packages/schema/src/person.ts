/**
 * What the person layer consumes and produces.
 *
 * The semantics are PostHog's, from its ingestion pipeline (MIT,
 * (c) PostHog Inc.): `extractEventOps` in
 * nodejs/src/ingestion/common/persons/person-update.ts, and the merge rules in
 * person-merge-service.ts and person-merge-postgres.ts. `PersonVersion` is its
 * person table: the columns of posthog/models/person/sql.py, as
 * `generateKafkaPersonUpdateMessage` (nodejs/src/common/utils/db/utils.ts)
 * writes them.
 */

/** A person property bag. */
export type Properties = Record<string, unknown>;

/**
 * What one event asks of its person's properties, as the event stated it —
 * PostHog's `EventOps`. What the ops *do* depends on the person's current
 * properties; see `applyPersonOps`.
 */
export interface PersonOps {
	/** `$set`: overwrite. */
	set: Properties;
	/**
	 * `$set_once`: only where the key is absent. Keys the same event also
	 * `$set` are left out: the `$set` would win anyway.
	 */
	set_once: Properties;
	/** `$unset`: remove, by name. */
	unset: string[];
	/**
	 * The event kind never writes person properties. PostHog processes
	 * `$exception` and `$$heatmap` in separate pipelines with no ordering
	 * against other person updates, so it refuses their property writes.
	 */
	denied: boolean;
	/**
	 * An event whose whole point is the person — `$identify`, `$create_alias`,
	 * `$merge_dangerously`, `$set` — writes every change it makes. Any other
	 * event's changes to frequently-changing properties like `$current_url` are
	 * only written when something else changes too. PostHog's `shouldForceUpdate`.
	 */
	force: boolean;
	/**
	 * The hour this event saw its person, epoch ms: set only when the project
	 * records last-seen and the event did not say `$update_person_last_seen_at:
	 * false`. It only ever moves the person's `last_seen_at` forward, and it
	 * applies even to a `denied` event — the denylist gates property writes,
	 * not this. PostHog's `lastSeenAtMs`.
	 */
	last_seen_at?: number;
}

const HOUR_MS = 3_600_000;

/**
 * The start of the UTC hour `ms` falls in: the resolution of `last_seen_at`,
 * which PostHog takes with `startOf('hour')` so that an active person costs a
 * write an hour rather than one an event.
 */
export function startOfHour(ms: number): number {
	return Math.floor(ms / HOUR_MS) * HOUR_MS;
}

/** The three events that merge two distinct ids' persons. */
export type MergeKind = "identify" | "alias" | "merge_dangerously";

/** One personful event, as the person layer sees it. */
export interface PersonStep {
	/** Event time, epoch ms. A person this event creates is created at it. */
	timestamp: number;
	ops: PersonOps;
	/**
	 * `$identify` with `$anon_distinct_id`, or `$create_alias` or
	 * `$merge_dangerously` with `alias`: merge `other_distinct_id`'s person into
	 * this event's distinct id's person.
	 */
	merge: { kind: MergeKind; other_distinct_id: string } | null;
}

/**
 * A distinct id whose events may carry a stale `person_id`.
 *
 * Events are stamped with a person at ingest. When a distinct id is attached to
 * an existing person or moved by a merge, the events it already sent — and
 * personless ones, stamped with the id derived from the distinct id itself —
 * point at the wrong person. An override says where they belong. Readers take,
 * for each distinct id, the override with the highest `version`, and use its
 * `person_id` in place of the event's.
 *
 * This is PostHog's `person_distinct_id_overrides`: written only for mappings
 * with a version above zero, which is every mapping except a distinct id's
 * link to a person born on it.
 *
 * ## Joining on person_id instead
 *
 * Every event is stamped with some derived id — `from_person_id` of some
 * distinct id: its own, when it had no person, or its person's, which is the
 * id derived from the distinct id that person was born on. And every distinct
 * id's person moves with the person it belongs to. So the latest override per
 * `from_person_id` re-points an event by its `person_id` alone, which every
 * person query reads anyway — instead of by `distinct_id`, which it would
 * otherwise have to read as well.
 */
export interface PersonOverride {
	project_id: string;
	distinct_id: string;
	/** The id derived from `distinct_id`. Events carrying it belong to `person_id`. */
	from_person_id: string;
	person_id: string;
	/** `from_person_id`'s key, so a rollup join never reads a UUID column. */
	from_person_key: string;
	/** `person_id`'s key. */
	person_key: string;
	/** Increases with every move of this distinct id. Highest wins. */
	version: number;
	/** When the mapping changed, epoch ms. */
	created_at: number;
}

/**
 * One version of a distinct id's home, as the `person_distinct_ids` table
 * holds it: PostHog's `person_distinct_id2`. Version 0 is the person born on
 * the id; an attach or a move adds one, as its `PersonOverride` does. Only
 * the latest version is sure to arrive, as with `PersonVersion`.
 */
export interface PersonDistinctId {
	project_id: string;
	distinct_id: string;
	person_id: string;
	/** `person_id`'s key. */
	person_key: string;
	version: number;
}

/**
 * One version of a person, as the `persons` table holds it: PostHog's
 * ClickHouse `person` table, which is where its queries read people's current
 * properties from. Events only carry a snapshot as of each event.
 *
 * Every write to a person produces a version, and a person merged into
 * another produces a last one with `is_deleted`. Readers take each id's
 * highest version and skip the id if that version is deleted — PostHog's
 * `argMax(..., version)` with `max(is_deleted) = 0`. Only the latest version
 * is sure to arrive: one superseded before it was delivered is never sent,
 * which no reader of the latest can tell.
 */
export interface PersonVersion {
	project_id: string;
	/** `id`'s `personKeyFor`, so a query joining from events reads no UUID. */
	key: string;
	/** The person: what events carry as `person_id`. */
	id: string;
	/** Epoch ms: its first event, or the first of any person merged into it. */
	created_at: number;
	/** JSON. The person's properties as of this version; `{}` once deleted. */
	properties: string;
	is_identified: boolean;
	/** Merged into another person, which holds its properties and ids now. */
	is_deleted: boolean;
	version: number;
	/**
	 * The hour of the person's latest event, epoch ms: set when the person is
	 * created, and moved forward by later events only in a project that
	 * records last-seen. Null for a person that predates it.
	 */
	last_seen_at: number | null;
}

/**
 * What starts the distinct id of an event kept on its own: a visitor's,
 * before they agree, in a country that reads the cookie rule strictly
 * (`@plovent/cookieless`'s strict counting, `pages`). Each such event is
 * given one of its own, `cookieless_unlinked_<uuid>`, so nothing links it to
 * another.
 */
export const UNLINKED_PREFIX = "cookieless_unlinked_";

/** Whether a distinct id is an event's kept on its own (`UNLINKED_PREFIX`). */
export function isUnlinked(distinctId: string): boolean {
	return distinctId.startsWith(UNLINKED_PREFIX);
}

/**
 * The person of every event kept on its own: no one. Sharing it, such
 * events count as no visitor, and what is kept by person (the rollup, a
 * person's first events) holds one row for all of them rather than one
 * each; questions read its key, `NO_PERSON_KEY`, as no person at all.
 */
export const NO_PERSON_ID = "00000000-0000-0000-0000-000000000000";

/** `personKeyFor(NO_PERSON_ID)`: the key a question reads as no person. */
export const NO_PERSON_KEY = "0000000000000000";

/**
 * The short key a person is grouped by, in every table a query aggregates.
 *
 * **Never change this.** It is a column of an immutable stream schema and the
 * key of every pre-aggregated row; changing it splits every person in the
 * rollup into before and after, exactly as changing `PERSON_ID_NAMESPACE`
 * would.
 *
 * ## Why a person needs a second, shorter id
 *
 * `person_id` is a 36-character UUID, and it is the single largest column in
 * the table — 17.5% of it, measured — because high-cardinality identifiers
 * barely compress. Every person-level query reads it, so it dominates their
 * scans, and R2 SQL bills by the byte. Folded to 16 hex characters it costs
 * 7.93 bytes an event where the UUID costs 15.40 (measured, over local Parquet), so
 * reading it instead makes every person query on the raw table about 1.35x
 * cheaper — and it is what the pre-aggregated table is keyed by, where sorting
 * shrinks it further still.
 *
 * ## Why these 64 bits in particular
 *
 * `person_id` is a UUIDv5 — SHA-1 of the namespace and name — so its bits are
 * already uniformly distributed and no hashing is needed. XORing the two
 * 64-bit halves uses all 128 bits, including the six that the version and
 * variant nibbles pin, rather than discarding half the id and 6 bits of
 * entropy with it.
 *
 * ## Why hex text and not an int64
 *
 * A Pipelines stream is sent JavaScript objects and serializes them itself, so
 * a `bigint` cannot cross that boundary, and a `number` silently loses
 * precision above 2^53 — which is a *corrupt key*, not a rounding error, and
 * would merge two people. Fixed-width lowercase hex costs 0.55 MB more per
 * million events than an int64 column and cannot be wrong. The column stays
 * `string` for the same reason `properties` does: a guess here is a table
 * rebuild.
 *
 * A non-UUID `person_id` is not produced by this code, but the column is
 * required, so anything unexpected falls back to FNV-1a over the whole string
 * rather than throwing on a value that has already been accepted.
 */
export function personKeyFor(personId: string): string {
	const hex = personId.replaceAll("-", "").toLowerCase();
	if (!/^[0-9a-f]{32}$/.test(hex)) return fnv1a64(personId);

	let out = "";
	// Eight bytes, each the XOR of the byte eight positions away.
	for (let i = 0; i < 8; i++) {
		const high = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
		const low = Number.parseInt(hex.slice(16 + i * 2, 16 + i * 2 + 2), 16);
		out += ((high ^ low) & 0xff).toString(16).padStart(2, "0");
	}
	return out;
}

const FNV_OFFSET = 0xcbf2_9ce4_8422_2325n;
const FNV_PRIME = 0x0000_0100_0000_01b3n;
const SIXTY_FOUR_BITS = 0xffff_ffff_ffff_ffffn;

/**
 * FNV-1a, 64 bits, over the string's **UTF-16 code units** rather than its
 * UTF-8 bytes — this package has no runtime library, deliberately, so it has
 * no `TextEncoder`. Nothing outside this file reproduces the value, so the
 * choice costs nothing; it is written down because "FNV-1a" alone would imply
 * the UTF-8 form.
 *
 * BigInt rather than two 32-bit halves on purpose: this runs only for a
 * `person_id` that is not a UUID, which this codebase does not produce, so it
 * is never on the hot path and being plainly correct is worth more than being
 * fast.
 */
function fnv1a64(value: string): string {
	let hash = FNV_OFFSET;
	for (let i = 0; i < value.length; i++) {
		hash = ((hash ^ BigInt(value.charCodeAt(i))) * FNV_PRIME) & SIXTY_FOUR_BITS;
	}
	return hash.toString(16).padStart(16, "0");
}
