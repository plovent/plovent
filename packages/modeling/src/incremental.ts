/**
 * Incremental materialization's config, state and plan, as PostHog's data
 * modeling keeps them (`products/data_modeling/backend/logic/incremental.py`,
 * and the write plan of `posthog/temporal/data_modeling/activities/
 * materialize_view.py`, at `938cae8f0d`, MIT).
 *
 * A materialized view normally recomputes its whole query each run. With an
 * incremental config, a run instead reads only the rows whose key is at or
 * past the last run's watermark, less the lookback, and upserts them on the
 * unique key. Every row a run touches is recomputed in full, because the
 * window's filter is on the key's defining expression (`@plovent/sql`'s
 * `injectIncrementalFilter`), so any aggregate is safe.
 *
 * Pure: PostHog's row-locked reads and writes of the state become functions
 * from the state as stored to the state to store, which the warehouse
 * object's transaction serializes as the lock did. The fingerprint is
 * `@plovent/sql`'s `definitionFingerprint`, which needs the parser; the plan
 * takes it computed. PostHog's feature flag is not here: a configured view
 * runs incrementally wherever its plan allows.
 */

export const DEFAULT_LOOKBACK_SECONDS = 0;

/**
 * Guards against a config that would make every run re-read most of
 * history: a larger window is better served by a full refresh, which at least
 * leaves no stale rows.
 */
export const MAX_LOOKBACK_SECONDS = 60 * 60 * 24 * 30;

/**
 * Above this many files, a run's compaction is worth its rewrite of the
 * table; below it, skipping keeps a run's cost to the rows it changed.
 */
export const INCREMENTAL_COMPACT_FILE_THRESHOLD = 200;

/** The user-declared half of an incremental view, as a run reads it. */
export interface IncrementalConfig {
	/** The output column whose advancing value marks rows as new. */
	incremental_key: string;
	/** The output columns that identify a row: what the upsert matches on. */
	unique_key: readonly string[];
	/** How far before the watermark each run re-reads, for late rows. */
	lookback_seconds: number;
}

/**
 * Python's truthiness, which `not raw.get("enabled")` reads: no value,
 * `false`, `0`, `""`, and an empty list or object are false.
 */
function truthy(value: unknown): boolean {
	if (value === null || value === undefined || value === false || value === 0 || value === "")
		return false;
	if (Array.isArray(value)) return value.length > 0;
	if (typeof value === "object") return Object.keys(value).length > 0;
	return true;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * The config, PostHog's `get_incremental_config`: only when enabled and
 * complete. Anything malformed reads as off, so a half-written config
 * degrades to a full refresh rather than failing a run. A lookback that is
 * not a whole number of seconds, or is negative, is none; one past 30 days
 * is 30 days.
 */
export function incrementalConfigOf(raw: unknown): IncrementalConfig | null {
	if (!isRecord(raw) || !truthy(raw.enabled)) return null;
	const key = raw.incremental_key;
	const unique = raw.unique_key;
	if (typeof key !== "string" || key === "") return null;
	if (!Array.isArray(unique) || unique.length === 0) return null;
	if (!unique.every((column) => typeof column === "string" && column !== "")) return null;
	let lookback = raw.lookback_seconds ?? DEFAULT_LOOKBACK_SECONDS;
	if (typeof lookback !== "number" || !Number.isInteger(lookback) || lookback < 0)
		lookback = DEFAULT_LOOKBACK_SECONDS;
	return {
		incremental_key: key,
		unique_key: [...(unique as string[])],
		lookback_seconds: Math.min(lookback as number, MAX_LOOKBACK_SECONDS),
	};
}

/** A watermark's type, the tag stored beside it: what it is read back as, never guessed. */
export type WatermarkType = "datetime" | "date" | "int" | "float" | "string";

/**
 * A watermark, or a window's start, by its type: an instant as ISO 8601 in
 * UTC, to the millisecond; a date, `YYYY-MM-DD`; an integer — its digits
 * where it is past 2^53; a float; or a string. `@plovent/sql` writes each as
 * its SQL literal (`injectIncrementalFilter`'s `since` and `until`).
 */
export type Watermark =
	| { type: "datetime"; value: string }
	| { type: "date"; value: string }
	| { type: "int"; value: number | string }
	| { type: "float"; value: number }
	| { type: "string"; value: string };

export type RunMode = "incremental" | "full_refresh";

/** The system-written half: how far the last successful run got. PostHog's `IncrementalState`. */
export interface IncrementalState {
	/** As stored: an instant's or a date's ISO text, a number, a string, or an integer's digits. */
	watermark: unknown;
	/** The tag `deserializeWatermark` trusts. */
	watermark_type: string | null;
	definition_fingerprint: string | null;
	last_full_refresh_at: string | null;
	last_run_mode: string | null;
	has_incremental_history: boolean;
}

const text = (value: unknown): string | null => (typeof value === "string" ? value : null);

/** The state as stored, PostHog's `get_incremental_state`: anything but an object is none yet. */
export function incrementalStateOf(raw: unknown): IncrementalState {
	if (!isRecord(raw)) {
		return {
			watermark: null,
			watermark_type: null,
			definition_fingerprint: null,
			last_full_refresh_at: null,
			last_run_mode: null,
			has_incremental_history: false,
		};
	}
	return {
		watermark: raw.watermark ?? null,
		watermark_type: text(raw.watermark_type),
		definition_fingerprint: text(raw.definition_fingerprint),
		last_full_refresh_at: text(raw.last_full_refresh_at),
		last_run_mode: text(raw.last_run_mode),
		has_incremental_history: raw.has_incremental_history === true,
	};
}

/**
 * Whether an incremental plan took part in a run, PostHog's
 * `has_incremental_history`: the durable marker, a recorded run mode, or a
 * config still there — a client removes the config to turn incremental off.
 */
export function hasIncrementalHistory(view: {
	incremental_config?: unknown;
	incremental_state?: unknown;
}): boolean {
	const state = incrementalStateOf(view.incremental_state);
	return (
		state.has_incremental_history ||
		state.last_run_mode !== null ||
		isRecord(view.incremental_config)
	);
}

/** The stored state, as an object to change: a copy, never what was given. */
const stored = (raw: unknown): Record<string, unknown> => (isRecord(raw) ? { ...raw } : {});

/**
 * The state with the history marker set, PostHog's
 * `record_incremental_history`: recorded before a run writes any rows, so a
 * failed first seed still counts.
 */
export function recordIncrementalHistory(raw: unknown): Record<string, unknown> {
	const state = stored(raw);
	if (state.has_incremental_history !== true) state.has_incremental_history = true;
	return state;
}

/** ISO 8601 date-time, its offset `Z` where it has none. */
const ISO_INSTANT =
	/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d+))?)?(?:(Z)|([+-])(\d{2})(?::?(\d{2}))?)?$/;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86_400_000;

/**
 * An instant in epoch milliseconds, a finer fraction cut down — a window that
 * starts a little earlier only reads more — or null for anything else, a 30
 * February or a 24:00 included.
 */
function instantOf(value: string): number | null {
	const match = ISO_INSTANT.exec(value);
	if (!match) return null;
	const [y, mo, d, h, mi] = [1, 2, 3, 4, 5].map((i) => Number(match[i])) as [
		number,
		number,
		number,
		number,
		number,
	];
	const s = Number(match[6] ?? "0");
	const ms = Number((match[7] ?? "").slice(0, 3).padEnd(3, "0"));
	if (y < 1000) return null;
	const local = Date.UTC(y, mo - 1, d, h, mi, s, ms);
	const back = new Date(local);
	if (
		back.getUTCFullYear() !== y ||
		back.getUTCMonth() !== mo - 1 ||
		back.getUTCDate() !== d ||
		back.getUTCHours() !== h ||
		back.getUTCMinutes() !== mi ||
		back.getUTCSeconds() !== s
	) {
		return null;
	}
	if (!match[9]) return local;
	const hours = Number(match[10]);
	// DuckDB's text of a TIMESTAMPTZ gives its offset in hours alone: `+00`.
	const minutes = Number(match[11] ?? "0");
	if (hours > 23 || minutes > 59) return null;
	return local - (match[9] === "-" ? -1 : 1) * (hours * 60 + minutes) * 60_000;
}

/** A date's midnight in UTC, epoch milliseconds; null for anything but a real `YYYY-MM-DD`. */
function dateOf(value: string): number | null {
	const match = ISO_DATE.exec(value);
	if (!match) return null;
	const at = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
	return new Date(at).toISOString().slice(0, 10) === value ? at : null;
}

const isoInstant = (at: number): string => new Date(at).toISOString();
const isoDate = (at: number): string => new Date(at).toISOString().slice(0, 10);

/** An integer's value as stored: a safe number, or the digits of one past 2^53. */
function integerOf(value: unknown): number | string | null {
	if (typeof value === "number") return Number.isSafeInteger(value) ? value : null;
	if (typeof value === "bigint") {
		const number = Number(value);
		return Number.isSafeInteger(number) ? number : value.toString();
	}
	if (typeof value === "string" && /^-?\d{1,38}$/.test(value)) {
		const number = Number(value);
		return Number.isSafeInteger(number) ? number : value.replace(/^(-?)0+(?=\d)/, "$1");
	}
	return null;
}

/**
 * A stored watermark read back, PostHog's `deserialize_watermark`: strictly
 * by its type tag. Sniffing the value would be wrong: a string key such as a
 * day's text looks like a date, and read as one would compare a date with a
 * string column on the next run. Untagged, or not what its tag says — a
 * corrupted watermark — it is none, which routes the run to one full refresh
 * that records a tagged one.
 */
export function deserializeWatermark(value: unknown, type: unknown): Watermark | null {
	if (value === null || value === undefined) return null;
	switch (type) {
		case "datetime": {
			const at = typeof value === "string" ? instantOf(value) : null;
			return at === null ? null : { type: "datetime", value: isoInstant(at) };
		}
		case "date":
			return typeof value === "string" && dateOf(value) !== null ? { type: "date", value } : null;
		case "int": {
			const integer = integerOf(value);
			return integer === null ? null : { type: "int", value: integer };
		}
		case "float":
			return typeof value === "number" && Number.isFinite(value) ? { type: "float", value } : null;
		case "string":
			return typeof value === "string" ? { type: "string", value } : null;
		default:
			return null;
	}
}

/**
 * A watermark no later than now, PostHog's `_clamp_temporal_watermark`:
 * capture accepts events up to ~23 hours ahead, and one such row would carry
 * the watermark past rows that have not arrived yet, which later runs would
 * then skip. Re-reading its window once costs less than losing them. A date
 * is held to today's, in UTC; a number or a string, whose order is not time,
 * is not held.
 */
export function clampWatermark(watermark: Watermark, now: number): Watermark {
	if (watermark.type === "datetime") {
		const at = instantOf(watermark.value);
		return at !== null && at > now ? { type: "datetime", value: isoInstant(now) } : watermark;
	}
	if (watermark.type === "date") {
		const today = isoDate(now);
		return watermark.value > today ? { type: "date", value: today } : watermark;
	}
	return watermark;
}

/** Two strings by their code points, as DataFusion and Python order them; JavaScript's `<` is UTF-16's. */
function compareText(a: string, b: string): number {
	const left = [...a];
	const right = [...b];
	for (let i = 0; i < Math.min(left.length, right.length); i++) {
		const x = (left[i] as string).codePointAt(0) as number;
		const y = (right[i] as string).codePointAt(0) as number;
		if (x !== y) return x - y;
	}
	return left.length - right.length;
}

/** `a` past `b`, both of one type; null where they cannot be compared. */
function compareWatermarks(a: Watermark, b: Watermark): number | null {
	if (a.type !== b.type) return null;
	switch (a.type) {
		case "datetime": {
			const x = instantOf(a.value);
			const y = instantOf(b.value as string);
			return x === null || y === null ? null : x - y;
		}
		case "date":
		case "string":
			return compareText(a.value, b.value as string);
		case "int": {
			const x = integerOf(a.value);
			const y = integerOf(b.value);
			if (x === null || y === null) return null;
			return BigInt(x) === BigInt(y) ? 0 : BigInt(x) > BigInt(y) ? 1 : -1;
		}
		case "float":
			return a.value - (b.value as number);
	}
}

/**
 * The running maximum of the key, PostHog's `max_of`: what the next run
 * starts from. A value of another type than the running one means the key
 * cannot be compared, and no watermark can be trusted past it: the earlier
 * one is kept, so the next run re-reads, the safe way to be wrong.
 */
export function maxWatermark(running: Watermark | null, value: Watermark | null): Watermark | null {
	if (value === null) return running;
	if (running === null) return value;
	const order = compareWatermarks(value, running);
	return order !== null && order > 0 ? value : running;
}

/**
 * The most characters of a string key a watermark keeps. PostHog keeps the
 * key whole (`_serialize_watermark`,
 * `products/data_modeling/backend/logic/incremental.py` at `019dfc5109`);
 * here one of megabytes would pass what the view's row holds
 * (`SQL_LIMITS.rowBytes`), failing the write that records the run, and be
 * written into every next run's SQL. Its first 1,000 characters sort no
 * later than it, and each key's prefix no later than a greater key's, so the
 * next run, which reads the keys from its watermark on (`>=`), reads again
 * only rows whose keys share them, and skips none.
 */
export const MAX_STRING_WATERMARK = 1_000;

/** A string key's watermark: its first `MAX_STRING_WATERMARK` characters, a surrogate pair kept whole or not at all. */
function stringWatermark(value: string): string {
	if (value.length <= MAX_STRING_WATERMARK) return value;
	let end = MAX_STRING_WATERMARK;
	if ((value.charCodeAt(end - 1) & 0xfc00) === 0xd800) end--;
	return value.slice(0, end);
}

/**
 * A row's key as a watermark, by the key column's type as Basin SQL
 * describes it (API.md §6): a timestamp as an instant — RFC 3339 text, a
 * `Date` or epoch milliseconds — a date, an integer exactly, a float, or a
 * string, kept to its first `MAX_STRING_WATERMARK` characters. Null for a
 * null and for any other type, as PostHog tags no watermark of a boolean or
 * a decimal: a run then records none.
 */
export function watermarkOf(value: unknown, type: string): Watermark | null {
	if (value === null || value === undefined) return null;
	switch (type.toLowerCase()) {
		case "timestamp":
		case "timestamptz":
		case "datetime": {
			const at =
				value instanceof Date
					? value.getTime()
					: typeof value === "number"
						? value
						: typeof value === "string"
							? instantOf(value)
							: null;
			return at === null || !Number.isFinite(at)
				? null
				: { type: "datetime", value: isoInstant(Math.floor(at)) };
		}
		case "date":
		case "date32": {
			const day =
				value instanceof Date
					? isoDate(value.getTime())
					: typeof value === "string" && dateOf(value) !== null
						? value
						: null;
			return day === null ? null : { type: "date", value: day };
		}
		case "integer":
		case "int":
		case "long":
		case "bigint":
		case "int64":
		case "int32": {
			const integer = integerOf(value);
			return integer === null ? null : { type: "int", value: integer };
		}
		case "float":
		case "double":
		case "float64":
			return typeof value === "number" && Number.isFinite(value) ? { type: "float", value } : null;
		case "string":
		case "text":
		case "utf8":
			return typeof value === "string" ? { type: "string", value: stringWatermark(value) } : null;
		default:
			return null;
	}
}

/**
 * The state after a run that reached `watermark`, PostHog's
 * `set_incremental_state`: the watermark no later than now, its type tagged
 * beside it, the mode and the fingerprint the rows were built under; a full
 * refresh's time. Every other key of the state is kept. Read and written in
 * one transaction, as PostHog's row lock reads and writes it.
 */
export function setIncrementalState(
	raw: unknown,
	run: { watermark: Watermark | null; fingerprint: string | null; mode: RunMode; now: number },
): Record<string, unknown> {
	const state = stored(raw);
	state.last_run_mode = run.mode;
	if (run.mode === "full_refresh") state.last_full_refresh_at = isoInstant(run.now);
	if (run.watermark !== null) {
		const watermark = clampWatermark(run.watermark, run.now);
		state.watermark = watermark.value;
		state.watermark_type = watermark.type;
	}
	state.definition_fingerprint = run.fingerprint;
	return state;
}

/**
 * The state without its progress, PostHog's `clear_incremental_state`: no
 * watermark, so the next run rebuilds from scratch. What a definition
 * change, an explicit full refresh and an update that cannot be applied do.
 * The history and the config stay.
 */
export function clearIncrementalState(raw: unknown): Record<string, unknown> {
	const state = stored(raw);
	delete state.watermark;
	delete state.watermark_type;
	delete state.definition_fingerprint;
	return state;
}

/**
 * Where this run's window starts, PostHog's `window_start`: the stored
 * watermark, read back by its tag, less the lookback. An instant moves back
 * by the lookback's seconds. A date moves back by whole days, a part of one
 * rounded up: the filter is inclusive and a date cannot hold a time of day,
 * so rounding down would make any lookback under a day nothing, silently
 * skipping corrections. A number or a string has no "seconds earlier", so is
 * never moved. Null without a usable watermark.
 */
export function windowStart(
	state: Pick<IncrementalState, "watermark" | "watermark_type">,
	config: Pick<IncrementalConfig, "lookback_seconds">,
): Watermark | null {
	const watermark = deserializeWatermark(state.watermark, state.watermark_type);
	if (watermark === null || !config.lookback_seconds) return watermark;
	if (watermark.type === "datetime") {
		const at = instantOf(watermark.value) as number;
		return { type: "datetime", value: isoInstant(at - config.lookback_seconds * 1000) };
	}
	if (watermark.type === "date") {
		const days = Math.ceil(config.lookback_seconds / 86_400);
		return { type: "date", value: isoDate((dateOf(watermark.value) as number) - days * DAY_MS) };
	}
	return watermark;
}

/**
 * Whether a run rebuilds the table or updates it, and why: PostHog's
 * `WritePlan`. The reason is kept on the job, so an expensive run explains
 * itself.
 */
export interface WritePlan {
	incremental: boolean;
	reason: string;
	/** The window's start, for an incremental run. */
	since: Watermark | null;
	fingerprint: string | null;
	config: IncrementalConfig | null;
}

/**
 * This run's plan, PostHog's `_resolve_write_plan` and its check that the
 * table is there: a full refresh when the view is not configured, on its
 * first run, when its definition changed since the stored rows were built,
 * when its watermark cannot be used, or when its table is missing; else an
 * update from the window's start. `fingerprint` is `@plovent/sql`'s
 * `definitionFingerprint` of the view's query and this config; null where it
 * does not parse, which a full refresh then reports.
 */
export function writePlan(input: {
	config: unknown;
	state: unknown;
	fingerprint: string | null;
	tableExists: boolean;
}): WritePlan {
	const config = incrementalConfigOf(input.config);
	if (config === null) {
		return {
			incremental: false,
			reason: "not configured for incremental materialization",
			since: null,
			fingerprint: null,
			config: null,
		};
	}
	const fingerprint = input.fingerprint;
	const state = incrementalStateOf(input.state);
	const full = (reason: string, since: Watermark | null = null): WritePlan => ({
		incremental: false,
		reason,
		since,
		fingerprint,
		config,
	});
	if (state.watermark === null) return full("first run");
	// Rows computed by a definition that no longer applies: only a rebuild matches the SQL.
	if (fingerprint === null || fingerprint !== state.definition_fingerprint)
		return full("definition changed");
	const since = windowStart(state, config);
	if (since === null) return full("no usable watermark");
	// An update needs a table to update.
	if (!input.tableExists) return full("table missing", since);
	return { incremental: true, reason: "incremental", since, fingerprint, config };
}

/**
 * The state after a run's rows are committed, as PostHog records it: none to
 * record without a config, a fingerprint, or a watermark — a quiet window
 * changes nothing, and a rebuild that produced no key leaves the view on the
 * full-refresh path. Null: leave the state as it is. An update may record
 * after each committed slice; a rebuild into a new table only once that
 * table is the view's.
 */
export function stateAfterRun(
	raw: unknown,
	run: { plan: WritePlan; watermark: Watermark | null; now: number },
): Record<string, unknown> | null {
	if (run.plan.config === null || run.plan.fingerprint === null || run.watermark === null)
		return null;
	return setIncrementalState(raw, {
		watermark: run.watermark,
		fingerprint: run.plan.fingerprint,
		mode: run.plan.incremental ? "incremental" : "full_refresh",
		now: run.now,
	});
}

/** What a rebuild after a failed update is labelled with, PostHog's. */
export const FAILED_UPDATE_REASON_PREFIX = "incremental update failed: ";

/** A job's `full_refresh_reason` holds 200 characters, PostHog's. */
const REASON_LENGTH = 200;

/**
 * Why the next run rebuilds after an update that could not be applied,
 * PostHog's `_failed_update_reason`: kept on the job with the watermark's
 * drop, so a retry cannot find one without the other.
 */
export function failedUpdateReason(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	return [...`${FAILED_UPDATE_REASON_PREFIX}${message}`].slice(0, REASON_LENGTH).join("");
}

/**
 * The reason a run records on its job, PostHog's `_reason_to_record`: none
 * for an update; for a rebuild, a failed attempt's reason where the job has
 * one, so a rebuild after a failed update is not called a first run.
 */
export function reasonToRecord(recorded: string | null, plan: WritePlan): string | null {
	if (plan.incremental) return null;
	if (recorded !== null && recorded.startsWith(FAILED_UPDATE_REASON_PREFIX)) return recorded;
	return plan.reason;
}
