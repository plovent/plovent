/**
 * A batch export made or changed as PostHog's serializer makes one
 * (`products/batch_exports/backend/api/batch_export.py` at `6e7cc9f`, MIT):
 * its fields checked in the serializer's order and in its words, its
 * destination's config against the destination's inputs (unknown fields,
 * required ones, types), its integration required and of the right kind,
 * its interval's offsets made one `interval_offset`; a change merged into
 * what is kept, a config recursively. And how it, its runs and its
 * backfills read back.
 *
 * Kept here: the `events` and `persons` models, and the `AwsS3` and
 * `S3Compatible` destinations, Cloudflare R2's included, writing JSON lines
 * or Parquet. A destination's config is kept as given, and reads back so,
 * beside what a run takes: the inputs' defaults filled in.
 */

import { isVirtualRevenue, knownZone } from "@plovent/query";
import { rowOverflow, rowOverflowDetail } from "@plovent/schema";
import type { Integration } from "./integrations.ts";
import { INTERVALS, type Interval } from "./interval.ts";
import { type Compression, type FileFormat, SUPPORTED_COMPRESSIONS } from "./keys.ts";
import { isoformat } from "./rows.ts";
import type {
	BatchExport,
	Backfill,
	Destination,
	DestinationType,
	Run,
	S3Config,
} from "./types.ts";

export class BatchExportValidationError extends Error {
	override name = "BatchExportValidationError";
	readonly attr: string | undefined;
	readonly code: string;
	constructor(message: string, attr?: string, code = "invalid_input") {
		super(message);
		this.attr = attr;
		this.code = code;
	}
}

const fail = (message: string, attr?: string, code?: string): never => {
	throw new BatchExportValidationError(message, attr, code);
};

/** The fields an S3 destination's config takes, and what each is: PostHog's `S3BatchExportInputs`, less its integration's. */
const S3_FIELDS: Record<
	DestinationType,
	Record<string, { type: "str" | "int" | "bool" | "list" | "union"; required?: boolean }>
> = {
	AwsS3: {
		bucket_name: { type: "str", required: true },
		region: { type: "str", required: true },
		prefix: { type: "str", required: true },
		compression: { type: "union" },
		file_format: { type: "str" },
		max_file_size_mb: { type: "union" },
		legacy_parquet_extension: { type: "bool" },
		encryption: { type: "union" },
		kms_key_id: { type: "union" },
	},
	S3Compatible: {
		bucket_name: { type: "str", required: true },
		region: { type: "str", required: true },
		prefix: { type: "str", required: true },
		compression: { type: "union" },
		file_format: { type: "str" },
		max_file_size_mb: { type: "union" },
		legacy_parquet_extension: { type: "bool" },
		use_virtual_style_addressing: { type: "bool" },
	},
};

/** The base inputs a config may carry, as PostHog's frontend sends them. */
const BASE_FIELDS = new Set(["include_events", "exclude_events"]);

/** PostHog's destination types, which a config may name though only S3's are kept here. */
const POSTHOG_DESTINATIONS = [
	"S3Compatible",
	"AwsS3",
	"Snowflake",
	"Postgres",
	"Redshift",
	"BigQuery",
	"Databricks",
	"AzureBlob",
	"Workflows",
	"HTTP",
	"NoOp",
	"FileDownload",
];

const TRUE_TEXT = new Set(["y", "yes", "t", "true", "on", "1"]);
const FALSE_TEXT = new Set(["n", "no", "f", "false", "off", "0"]);

/** A JSON value's type, as Python names it. */
const pythonType = (value: unknown) =>
	typeof value === "string"
		? "str"
		: typeof value === "boolean"
			? "bool"
			: Number.isInteger(value)
				? "int"
				: typeof value === "number"
					? "float"
					: Array.isArray(value)
						? "list"
						: value === null
							? "NoneType"
							: "dict";

/** PostHog's `try_convert_to_type`: a string to a bool or an int. */
function converted(value: unknown, type: "str" | "int" | "bool"): { value: unknown; ok: boolean } {
	if (pythonType(value) === type) return { value, ok: true };
	if (typeof value === "string" && type === "bool") {
		const lower = value.toLowerCase();
		if (TRUE_TEXT.has(lower)) return { value: true, ok: true };
		if (FALSE_TEXT.has(lower)) return { value: false, ok: true };
	}
	if (typeof value === "string" && type === "int" && /^\s*[-+]?\d+\s*$/.test(value))
		return { value: Number(value), ok: true };
	return { value: pythonType(value), ok: false };
}

/** A destination's config checked against its inputs (`BatchExportDestinationSerializer.validate`). */
function checkConfig(
	type: DestinationType,
	config: Record<string, unknown>,
	partial: boolean,
): Record<string, unknown> {
	const fields = S3_FIELDS[type];
	const unknown = Object.keys(config)
		.filter((key) => !(key in fields) && !BASE_FIELDS.has(key))
		.sort();
	if (unknown.length > 0)
		fail(
			`Configuration has unknown field/s: ${unknown.map((key) => `'${key}'`).join(", ")}`,
			"destination",
		);
	const out: Record<string, unknown> = { ...config };
	for (const [name, field] of Object.entries(fields)) {
		if (!(name in config)) {
			if (field.required && !partial)
				fail(`Configuration missing required field: '${name}'`, "destination");
			continue;
		}
		if (field.type === "union" || field.type === "list") continue;
		const result = converted(config[name], field.type);
		if (!result.ok)
			fail(
				`Configuration has invalid type: got '${String(result.value)}', expected '${field.type}'`,
				"destination",
			);
		out[name] = result.value;
	}
	for (const key of BASE_FIELDS) {
		if (
			key in out &&
			out[key] !== null &&
			(!Array.isArray(out[key]) || (out[key] as unknown[]).some((item) => typeof item !== "string"))
		) {
			fail(`'${key}' must be a list of event names`, "destination");
		}
	}
	return out;
}

/** PostHog's `recursive_dict_merge`: dicts merge, a dict over a scalar overwrites. */
export function mergeConfig(
	old: Record<string, unknown>,
	given: Record<string, unknown>,
): Record<string, unknown> {
	const merged: Record<string, unknown> = { ...old, ...given };
	for (const [key, value] of Object.entries(merged)) {
		if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
		const before = old[key];
		const after = given[key];
		merged[key] = mergeConfig(
			before !== null && typeof before === "object" && !Array.isArray(before)
				? (before as Record<string, unknown>)
				: {},
			after !== null && typeof after === "object" && !Array.isArray(after)
				? (after as Record<string, unknown>)
				: {},
		);
	}
	return merged;
}

/** The export's filters checked (`validate_batch_export_filters`). */
export function checkFilters(filters: unknown): unknown[] | null {
	if (filters === null || filters === undefined) return null;
	if (!Array.isArray(filters)) return fail("'filters' should be an array of filters", "filters");
	for (const filter of filters) {
		if (filter === null || typeof filter !== "object" || Array.isArray(filter))
			fail("Each filter must be an object", "filters");
		const one = filter as Record<string, unknown>;
		if ("data_interval_start" in one || "data_interval_end" in one) {
			fail(
				"'data_interval_start' and 'data_interval_end' are run attributes and not 'filters'. Trigger a backfill if you wish to manually control which periods to batch export.",
				"filters",
			);
		}
		if (!["event", "person", "hogql"].includes(one.type as string))
			fail("Each filter must have a 'type' of one of: 'event', 'hogql', 'person'", "filters");
		// A person's revenue now (API.md §5.35) is no property an event carries, which is all an export reads.
		if (one.type === "person" && typeof one.key === "string" && isVirtualRevenue(one.key)) {
			fail(
				`'${one.key}' is a person's revenue now, which an export's filters do not read: they read the person properties each event carries`,
				"filters",
			);
		}
	}
	return filters;
}

/** An ISO 8601 date-time with an offset, as epoch ms (DRF's `DateTimeField`), or null. */
function dateTime(value: unknown, attr: string): number | null {
	if (value === null) return null;
	const text = typeof value === "string" ? value : "";
	const ms = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?)?(Z|[+-]\d{2}:?\d{2})?$/.test(
		text,
	)
		? Date.parse(
				text.length === 10
					? `${text}T00:00:00Z`
					: /Z|[+-]\d{2}:?\d{2}$/.test(text)
						? text
						: `${text}Z`,
			)
		: Number.NaN;
	if (Number.isNaN(ms)) {
		return fail(
			"Datetime has wrong format. Use one of these formats instead: YYYY-MM-DDThh:mm[:ss[.uuuuuu]][+HH:MM|-HH:MM|Z].",
			attr,
		);
	}
	return ms;
}

function integerIn(value: unknown, attr: string, min: number, max: number): number | null {
	if (value === null) return null;
	const number = typeof value === "string" && /^\s*-?\d+\s*$/.test(value) ? Number(value) : value;
	if (typeof number !== "number" || !Number.isInteger(number))
		return fail("A valid integer is required.", attr);
	if (number < min) return fail(`Ensure this value is greater than or equal to ${min}.`, attr);
	if (number > max) return fail(`Ensure this value is less than or equal to ${max}.`, attr);
	return number;
}

export interface SaveContext {
	current: BatchExport | null;
	/** The integration a destination names, by id, where it is the project's. */
	integration(id: number): Integration | null;
	newId: () => string;
	by: string;
	now: number;
	/** PATCH: a partial change. A new export, or PUT, gives every field required. */
	partial: boolean;
}

/** The integration a destination names, as DRF's `PrimaryKeyRelatedField` resolves an id: the project's, or none. */
function integrationAt(value: unknown, attr: string, ctx: SaveContext): Integration | null {
	if (value === null) return null;
	const id = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
	if (typeof id !== "number" || !Number.isInteger(id))
		return fail(
			`Incorrect type. Expected pk value, received ${pythonType(value)}.`,
			attr,
			"incorrect_type",
		);
	return (
		ctx.integration(id) ??
		fail(`Invalid pk "${String(value)}" - object does not exist.`, attr, "does_not_exist")
	);
}

/** Whether a config writes Parquet files whose names carry their codec (`_writes_compressed_parquet`). */
const writesCodecNames = (config: Record<string, unknown>) =>
	config.file_format === "Parquet" &&
	config.compression !== null &&
	config.compression !== undefined;

/** The project's `offset_day` and `offset_hour`, from what is kept. */
export const offsetDay = (exported: Pick<BatchExport, "interval" | "interval_offset">) =>
	exported.interval === "week" ? Math.floor((exported.interval_offset ?? 0) / 86_400) : null;
export const offsetHour = (exported: Pick<BatchExport, "interval" | "interval_offset">) =>
	exported.interval === "day" || exported.interval === "week"
		? Math.floor((exported.interval_offset ?? 0) / 3600) % 24
		: null;

/** A request to make (no export kept) or change one, checked: the export to keep, or why not. */
export function saveBatchExport(body: unknown, ctx: SaveContext): BatchExport {
	if (body === null || typeof body !== "object" || Array.isArray(body)) {
		return fail(
			`Invalid data. Expected a dictionary, but got ${Array.isArray(body) ? "list" : typeof body}.`,
		);
	}
	const data = body as Record<string, unknown>;
	const { current, partial } = ctx;
	const has = (key: string) => key in data && data[key] !== undefined;

	// name
	let name = current?.name ?? "";
	if (has("name")) {
		if (data.name === null) fail("This field may not be null.", "name");
		if (typeof data.name !== "string") fail("Not a valid string.", "name");
		name = (data.name as string).trim();
		if (name === "") fail("This field may not be blank.", "name");
	} else if (!partial) fail("This field is required.", "name");

	// model
	let model = current?.model ?? "events";
	if (has("model") && data.model !== null) {
		if (data.model === "events" || data.model === "persons") model = data.model;
		else if (["sessions", "hogql"].includes(data.model as string))
			fail(
				`The '${String(data.model)}' model is not supported here: only 'events' and 'persons' are.`,
				"model",
			);
		else fail(`"${String(data.model)}" is not a valid choice.`, "model", "invalid_choice");
	}

	// destination
	let destination: Destination | undefined = current?.destination;
	if (has("destination")) {
		const given = data.destination;
		if (given === null || typeof given !== "object" || Array.isArray(given))
			return fail("Invalid data. Expected a dictionary.", "destination");
		const raw = given as {
			type?: unknown;
			config?: unknown;
			integration?: unknown;
			integration_id?: unknown;
		};
		const type = raw.type ?? current?.destination.type;
		if (type === undefined || type === null) fail("This field is required.", "destination.type");
		if (!["AwsS3", "S3Compatible"].includes(type as string)) {
			if (POSTHOG_DESTINATIONS.includes(type as string))
				fail(
					`${String(type)} batch exports are not supported here: only AwsS3 and S3Compatible are.`,
					"destination.type",
				);
			fail(`"${String(type)}" is not a valid choice.`, "destination.type", "invalid_choice");
		}
		const config = raw.config === undefined ? {} : raw.config;
		if (config === null || typeof config !== "object" || Array.isArray(config))
			return fail("Invalid data. Expected a dictionary.", "destination.config");
		// The integration, by `integration` or by `integration_id` as PostHog's frontend sends it; kept where neither is sent.
		const key =
			"integration_id" in raw ? "integration_id" : "integration" in raw ? "integration" : null;
		const kept = current?.destination.integration ?? null;
		const integration =
			key === null
				? kept === null
					? null
					: ctx.integration(kept)
				: integrationAt(raw[key], `destination.${key}`, ctx);
		const checked = checkConfig(
			type as DestinationType,
			config as Record<string, unknown>,
			partial,
		);
		if (current && type !== current.destination.type) {
			fail(
				`Cannot change destination type from '${current.destination.type}' to '${String(type)}'. Delete this batch export and create a new one with the new destination type.`,
				"destination",
			);
		}
		// Parquet names keep their codec only for an export that already wrote them so, a one-way
		// move; what is kept says which, pinned before the change merges in.
		const stored: Record<string, unknown> = current
			? { ...(current.destination.given ?? current.destination.config) }
			: {};
		if (
			checked.legacy_parquet_extension === true &&
			!(stored.legacy_parquet_extension ?? writesCodecNames(stored))
		) {
			fail(
				"'legacy_parquet_extension' can only stay on for an export that already writes the compression codec into its Parquet file names. It cannot be turned on for a new export, or turned back on once an export moved to the standard '.parquet' extension.",
				"destination",
			);
		}
		if (current) stored.legacy_parquet_extension ??= writesCodecNames(stored);
		const merged = mergeConfig(stored, checked);
		merged.legacy_parquet_extension ??= false;
		if (integration === null)
			return fail(`Integration is required for ${String(type)} batch exports`, "destination");
		const empty = ["bucket_name", "region", "prefix"].filter(
			(name) => typeof checked[name] === "string" && (checked[name] as string).trim() === "",
		);
		if (empty.length > 0)
			fail(
				`The following inputs are empty: [${empty.map((name) => `'${name}'`).join(", ")}]`,
				"destination",
			);
		const kind = type === "AwsS3" ? "aws-s3" : "s3-compatible";
		if (integration.kind !== kind)
			fail(
				`Integration provided is not an AWS S3 integration (got kind='${integration.kind}')`,
				"destination",
			);
		const fileFormat = (merged.file_format ?? "JSONLines") as string;
		if (!(fileFormat in SUPPORTED_COMPRESSIONS)) {
			fail(
				`File format ${fileFormat} is not supported. Supported file formats are ['Parquet', 'JSONLines']`,
				"destination",
			);
		}
		const compression = (merged.compression ?? null) as string | null;
		const supported = SUPPORTED_COMPRESSIONS[fileFormat as FileFormat];
		if (compression && !supported.includes(compression as Compression)) {
			fail(
				`Compression ${compression} is not supported for file format ${fileFormat}. Supported compressions are [${supported.map((one) => `'${one}'`).join(", ")}]`,
				"destination",
			);
		}
		const s3: S3Config = {
			bucket_name: merged.bucket_name as string,
			region: merged.region as string,
			prefix: merged.prefix as string,
			compression: compression as Compression | null,
			file_format: fileFormat as FileFormat,
			max_file_size_mb: (merged.max_file_size_mb ?? null) as number | null,
			...(type === "AwsS3"
				? {
						encryption: (merged.encryption ?? null) as S3Config["encryption"],
						kms_key_id: (merged.kms_key_id ?? null) as string | null,
					}
				: {
						use_virtual_style_addressing: (merged.use_virtual_style_addressing ?? false) as boolean,
					}),
			legacy_parquet_extension: merged.legacy_parquet_extension as boolean,
			...(merged.include_events ? { include_events: merged.include_events as string[] } : {}),
			...(merged.exclude_events ? { exclude_events: merged.exclude_events as string[] } : {}),
		};
		destination = {
			type: type as DestinationType,
			config: s3,
			given: merged,
			integration: integration.id,
		};
	} else if (!partial) fail("This field is required.", "destination");

	// interval
	let interval: Interval = current?.interval ?? "hour";
	if (has("interval")) {
		if (data.interval === null) fail("This field may not be null.", "interval");
		if (!INTERVALS.includes(data.interval as Interval))
			fail(`"${String(data.interval)}" is not a valid choice.`, "interval", "invalid_choice");
		interval = data.interval as Interval;
	} else if (!partial) fail("This field is required.", "interval");

	if (has("paused") && typeof data.paused !== "boolean") fail("Must be a valid boolean.", "paused");
	const paused = has("paused") ? (data.paused as boolean) : (current?.paused ?? false);
	const startAt = has("start_at")
		? dateTime(data.start_at, "start_at")
		: (current?.start_at ?? null);
	const endAt = has("end_at") ? dateTime(data.end_at, "end_at") : (current?.end_at ?? null);
	const filters = has("filters") ? checkFilters(data.filters) : (current?.filters ?? null);
	let timezone = current?.timezone ?? "UTC";
	if (has("timezone")) {
		timezone = data.timezone === null ? "UTC" : String(data.timezone);
		if (!knownZone(timezone))
			fail(`"${timezone}" is not a valid choice.`, "timezone", "invalid_choice");
	}

	// The offsets, checked against the interval, then made one `interval_offset`.
	const offsetDayGiven = has("offset_day") || (data.offset_day === null && "offset_day" in data);
	const offsetHourGiven =
		has("offset_hour") || (data.offset_hour === null && "offset_hour" in data);
	const day = offsetDayGiven ? integerIn(data.offset_day, "offset_day", 0, 6) : null;
	const hour = offsetHourGiven ? integerIn(data.offset_hour, "offset_hour", 0, 23) : null;
	if (day !== null && interval !== "week")
		fail("offset_day is not applicable for non-weekly intervals", "offset_day");
	if (hour !== null && interval !== "day" && interval !== "week")
		fail("offset_hour is not applicable for non-daily/weekly intervals", "offset_hour");
	let intervalOffset = current?.interval_offset ?? null;
	if (has("interval") || !current) {
		if (interval === "day") {
			if (offsetHourGiven) intervalOffset = hour === null ? null : hour * 3600;
			else if (!partial) intervalOffset = null;
		} else if (interval === "week") {
			if (offsetDayGiven || offsetHourGiven)
				intervalOffset = (day ?? 0) * 86_400 + (hour ?? 0) * 3600;
			else if (!partial) intervalOffset = null;
		} else {
			intervalOffset = null;
		}
	}

	// The model's query, checked last (`_validate_model_query`): neither model kept here takes one.
	if (has("hogql_modifiers") && data.hogql_modifiers !== null)
		fail("'hogql_modifiers' are only supported when 'model' is 'hogql'", "hogql_modifiers");
	if (has("hogql_query") && data.hogql_query !== null)
		fail("'hogql_query' is not supported here: export the events model's columns.", "hogql_query");

	const exported: BatchExport = {
		id: current?.id ?? ctx.newId(),
		name,
		model,
		destination: destination as Destination,
		interval,
		paused,
		deleted: current?.deleted ?? false,
		created_at: current?.created_at ?? ctx.now,
		last_updated_at: ctx.now,
		last_paused_at: current?.last_paused_at ?? null,
		start_at: startAt,
		end_at: endAt,
		filters,
		timezone,
		interval_offset: intervalOffset,
		created_by: current?.created_by ?? ctx.by,
	};
	// Its destination merged from every write, PostHog's `recursive_dict_merge`, and kept twice,
	// as sent and as read: checked whole against what one row of the object holds, room left for
	// a pause and a backfill's marks after.
	const over = rowOverflow(
		[exported.id, JSON.stringify(exported), exported.created_at, exported.created_at],
		exported,
		EXPORT_ROOM,
	);
	if (over) fail(rowOverflowDetail("A batch export", over), over.field, "limit_exceeded");
	return exported;
}

/** Room an export's row keeps beside what it is checked with, for what its object writes to it after. */
const EXPORT_ROOM = 16_000;

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

/** A run as PostHog's serializer shows one (every model field). */
export function runJson(run: Run): Record<string, unknown> {
	return {
		id: run.id,
		status: run.status,
		records_completed: run.records_completed,
		records_failed: run.records_failed,
		latest_error: run.latest_error,
		data_interval_start: iso(run.data_interval_start),
		data_interval_end: iso(run.data_interval_end),
		cursor: null,
		created_at: iso(run.created_at),
		finished_at: iso(run.finished_at),
		last_updated_at: iso(run.last_updated_at),
		records_total_count: run.records_total_count,
		bytes_exported: run.bytes_exported,
		batch_export: run.batch_export_id,
		batch_export_on_demand: null,
		backfill: run.backfill_id,
	};
}

/** A backfill as PostHog's serializer shows one, with its progress. */
export function backfillJson(
	backfill: Backfill & { progress?: unknown },
	project: string,
): Record<string, unknown> {
	return {
		id: backfill.id,
		progress: backfill.progress ?? null,
		start_at: iso(backfill.start_at),
		end_at: iso(backfill.end_at),
		status: backfill.status,
		created_at: iso(backfill.created_at),
		finished_at: iso(backfill.finished_at),
		last_updated_at: iso(backfill.last_updated_at),
		total_records_count: backfill.total_records_count,
		adjusted_start_at: iso(backfill.adjusted_start_at),
		team: project,
		batch_export: backfill.batch_export_id,
	};
}

/** An export as PostHog's serializer shows one: its config as given; its credentials are its integration's, never shown. */
export function batchExportJson(
	exported: BatchExport,
	latestRuns: readonly Run[],
	project: string,
): Record<string, unknown> {
	return {
		id: exported.id,
		team_id: project,
		name: exported.name,
		model: exported.model,
		destination: {
			type: exported.destination.type,
			config: exported.destination.given ?? exported.destination.config,
			integration: exported.destination.integration,
		},
		interval: exported.interval,
		paused: exported.paused,
		created_at: iso(exported.created_at),
		last_updated_at: iso(exported.last_updated_at),
		last_paused_at: iso(exported.last_paused_at),
		start_at: iso(exported.start_at),
		end_at: iso(exported.end_at),
		latest_runs: latestRuns.map(runJson),
		hogql_query: null,
		hogql_modifiers: null,
		schema: null,
		filters: exported.filters,
		timezone: exported.timezone,
		offset_day: offsetDay(exported),
		offset_hour: offsetHour(exported),
	};
}

/** A run's bounds as PostHog's logs write them. */
export const boundsText = (run: Run) =>
	`${run.data_interval_start === null ? "START" : isoformat(run.data_interval_start)} - ${isoformat(run.data_interval_end)}`;
