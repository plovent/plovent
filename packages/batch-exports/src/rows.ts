/**
 * What a batch export writes for each row, as PostHog's S3 export writes it
 * (`products/batch_exports/backend/temporal/destinations/s3_batch_export.py`,
 * `s3_default_fields`, and `temporal/utils.py`'s JSON handling, at
 * `6e7cc9f`, MIT): the events model's `uuid`, `timestamp`, `_inserted_at`,
 * `created_at`, `event`, `properties`, `distinct_id`, `person_properties`,
 * `elements_chain` and `person_id`, its JSON columns as objects, its times
 * as Python's `isoformat` writes them; the persons model's one row a
 * distinct id.
 */

/**
 * Each model's columns as a Parquet file types them, as PostHog's record
 * batches do: times UTC microseconds, versions 64-bit, JSON as its text.
 * Plovent's `team_id` is the project's id, so text, where PostHog's is a number.
 */
export const PARQUET_COLUMNS: Record<
	"events" | "persons",
	ReadonlyArray<{ name: string; type: "string" | "int64" | "bool" | "timestamp_us" }>
> = {
	events: [
		{ name: "uuid", type: "string" },
		{ name: "timestamp", type: "timestamp_us" },
		{ name: "_inserted_at", type: "timestamp_us" },
		{ name: "created_at", type: "timestamp_us" },
		{ name: "event", type: "string" },
		{ name: "properties", type: "string" },
		{ name: "distinct_id", type: "string" },
		{ name: "person_properties", type: "string" },
		{ name: "elements_chain", type: "string" },
		{ name: "person_id", type: "string" },
	],
	persons: [
		{ name: "team_id", type: "string" },
		{ name: "distinct_id", type: "string" },
		{ name: "person_id", type: "string" },
		{ name: "properties", type: "string" },
		{ name: "person_distinct_id_version", type: "int64" },
		{ name: "person_version", type: "int64" },
		{ name: "created_at", type: "timestamp_us" },
		{ name: "_inserted_at", type: "timestamp_us" },
		{ name: "is_deleted", type: "bool" },
	],
};

/** The events model's columns, in PostHog's S3 order. */
export const EVENT_COLUMNS = [
	"uuid",
	"timestamp",
	"_inserted_at",
	"created_at",
	"event",
	"properties",
	"distinct_id",
	"person_properties",
	"elements_chain",
	"person_id",
] as const;

/** The persons model's columns, in its query's order (`SELECT_FROM_PERSONS`). */
export const PERSON_COLUMNS = [
	"team_id",
	"distinct_id",
	"person_id",
	"properties",
	"person_distinct_id_version",
	"person_version",
	"created_at",
	"_inserted_at",
	"is_deleted",
] as const;

/** A time as Python's `datetime.isoformat` writes an aware UTC one: microseconds only when there are any. */
export function isoformat(ms: number): string {
	const iso = new Date(ms).toISOString();
	const fraction = ms % 1000 === 0 ? "" : `.${iso.slice(20, 23)}000`;
	return `${iso.slice(0, 19)}${fraction}+00:00`;
}

/**
 * A JSON column as an object: its text parsed; text that is not JSON kept
 * as the string it is, where PostHog's repairs then quotes it; empty, null.
 */
function jsonValue(text: unknown): unknown {
	if (text === null || text === undefined || text === "") return null;
	if (typeof text !== "string") return text;
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}

const epochMs = (value: unknown): number | null => {
	if (value === null || value === undefined) return null;
	if (typeof value === "number") return value;
	const parsed = Date.parse(String(value));
	return Number.isNaN(parsed) ? null : parsed;
};

const timeValue = (value: unknown) => {
	const at = epochMs(value);
	return at === null ? null : isoformat(at);
};

/** An events row, as the export query answers it, as the line PostHog writes. */
export function eventLine(row: Record<string, unknown>): string {
	return JSON.stringify({
		uuid: row.uuid ?? null,
		timestamp: timeValue(row.timestamp),
		_inserted_at: timeValue(row._inserted_at),
		created_at: timeValue(row.created_at),
		event: row.event ?? null,
		properties: jsonValue(row.properties),
		distinct_id: row.distinct_id ?? null,
		person_properties: jsonValue(row.person_properties),
		elements_chain: row.elements_chain ?? null,
		person_id: row.person_id ?? null,
	});
}

/** A persons row as the line PostHog writes, its columns in its query's order. */
export function personLine(row: Record<string, unknown>): string {
	return JSON.stringify({
		team_id: row.team_id ?? null,
		distinct_id: row.distinct_id ?? null,
		person_id: row.person_id ?? null,
		properties: jsonValue(row.properties),
		person_distinct_id_version: numberValue(row.person_distinct_id_version),
		person_version: numberValue(row.person_version),
		created_at: timeValue(row.created_at),
		_inserted_at: timeValue(row._inserted_at),
		is_deleted: row.is_deleted === true || row.is_deleted === 1 || row.is_deleted === "true",
	});
}

/** A count as a number: Basin SQL's answer can write an integer as its text. */
const numberValue = (value: unknown) =>
	value === null || value === undefined ? null : typeof value === "number" ? value : Number(value);
