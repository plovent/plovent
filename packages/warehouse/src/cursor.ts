/**
 * An incremental sync's cursor, as PostHog keeps it
 * (`products/warehouse_sources/backend/models/external_data_schema.py` and
 * `temporal/data_imports/pipelines/helpers.py`, at `6e7cc9f`, MIT): where a
 * first sync starts and which comparison reads past the watermark; how a
 * value is stored in `sync_type_config` and read back; the lookback a query
 * subtracts; and how a run's cursor is staged, then promoted only forward,
 * when its load commits.
 *
 * A stored cursor is JSON: a number, or a string. Read back, a datetime
 * cursor is a `CursorDateTime` (Python's `datetime`, naive or with an
 * offset), a date cursor a `CursorDate`. PostHog reads strings with
 * dateutil; this reads the forms a cursor is written in: ISO 8601 (what
 * `isoformat()` writes, and its usual variants), compact `YYYYMMDD[hhmm[ss]]`
 * and JavaScript's `Date.prototype.toString()`, whose `GMT+0100` is read as
 * JavaScript means it, an hour ahead of UTC (dateutil reads it as an hour
 * behind). A bare number dateutil would take for part of today's date (1–4
 * digits) or a two-digit year (6) stays the number. Anything else is refused.
 */

import type { IncrementalFieldType, IncrementalSyncBlockedReason, SyncType } from "./types.ts";

const MICROS_PER_SECOND = 1_000_000;
const MICROS_PER_DAY = 86_400 * MICROS_PER_SECOND;

/** Days since 1970-01-01 of a proleptic Gregorian date. */
function daysFromCivil(year: number, month: number, day: number): number {
	const y = month <= 2 ? year - 1 : year;
	const era = Math.floor(y / 400);
	const yoe = y - era * 400;
	const doy = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
	return era * 146_097 + yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy - 719_468;
}

function civilFromDays(days: number): [number, number, number] {
	const z = days + 719_468;
	const era = Math.floor(z / 146_097);
	const doe = z - era * 146_097;
	const yoe = Math.floor(
		(doe - Math.floor(doe / 1460) + Math.floor(doe / 36_524) - Math.floor(doe / 146_096)) / 365,
	);
	const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
	const mp = Math.floor((5 * doy + 2) / 153);
	const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
	const month = mp < 10 ? mp + 3 : mp - 9;
	return [yoe + era * 400 + (month <= 2 ? 1 : 0), month, day];
}

const MIN_DAYS = daysFromCivil(1, 1, 1);
const MAX_DAYS = daysFromCivil(9999, 12, 31);

function daysInMonth(year: number, month: number): number {
	if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
	return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

const pad = (n: number, width = 2) => String(n).padStart(width, "0");

/** Python's `date`. */
export class CursorDate {
	/** Days since 1970-01-01. */
	readonly days: number;

	constructor(days: number) {
		if (days < MIN_DAYS || days > MAX_DAYS) throw new RangeError("date value out of range");
		this.days = days;
	}

	static of(year: number, month: number, day: number): CursorDate {
		return new CursorDate(daysFromCivil(year, month, day));
	}

	isoformat(): string {
		const [year, month, day] = civilFromDays(this.days);
		return `${pad(year, 4)}-${pad(month)}-${pad(day)}`;
	}
}

/** Python's `datetime`: a wall clock, with the offset it is at, or none (naive). */
export class CursorDateTime {
	readonly days: number;
	/** Microseconds into the day. */
	readonly micros: number;
	/** Seconds east of UTC; null when naive. */
	readonly offset: number | null;

	constructor(days: number, micros: number, offset: number | null) {
		const carry = Math.floor(micros / MICROS_PER_DAY);
		const normalized = days + carry;
		if (normalized < MIN_DAYS || normalized > MAX_DAYS)
			throw new RangeError("date value out of range");
		this.days = normalized;
		this.micros = micros - carry * MICROS_PER_DAY;
		this.offset = offset;
	}

	static of(
		year: number,
		month: number,
		day: number,
		hour = 0,
		minute = 0,
		second = 0,
		microsecond = 0,
		offset: number | null = null,
	): CursorDateTime {
		const micros = ((hour * 60 + minute) * 60 + second) * MICROS_PER_SECOND + microsecond;
		return new CursorDateTime(daysFromCivil(year, month, day), micros, offset);
	}

	/** A JavaScript `Date`, which is an instant: UTC, to the millisecond. */
	static fromDate(date: Date): CursorDateTime {
		const ms = date.getTime();
		const days = Math.floor(ms / 86_400_000);
		return new CursorDateTime(days, (ms - days * 86_400_000) * 1000, 0);
	}

	date(): CursorDate {
		return new CursorDate(this.days);
	}

	/** `isoformat(sep)`: microseconds only when there are some; the offset as `±HH:MM[:SS]`. */
	isoformat(sep = "T"): string {
		const clock = (seconds: number) =>
			[Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map((n) => pad(n));
		const fraction = this.micros % MICROS_PER_SECOND;
		let text = `${new CursorDate(this.days).isoformat()}${sep}${clock(Math.floor(this.micros / MICROS_PER_SECOND)).join(":")}`;
		if (fraction) text += `.${pad(fraction, 6)}`;
		if (this.offset !== null) {
			const [hours, minutes, seconds] = clock(Math.abs(this.offset));
			text += `${this.offset < 0 ? "-" : "+"}${hours}:${minutes}`;
			if (seconds !== "00") text += `:${seconds}`;
		}
		return text;
	}

	minusSeconds(seconds: number): CursorDateTime {
		return new CursorDateTime(this.days, this.micros - seconds * MICROS_PER_SECOND, this.offset);
	}

	/** The instant in UTC, or the wall clock when naive, as `[days, micros]`. */
	key(): [number, number] {
		const micros = this.micros - (this.offset ?? 0) * MICROS_PER_SECOND;
		const carry = Math.floor(micros / MICROS_PER_DAY);
		return [this.days + carry, micros - carry * MICROS_PER_DAY];
	}
}

/** A cursor as it is stored in `sync_type_config`. */
export type StoredCursor = string | number | boolean | null;
/** A cursor as it is read for a query or a comparison. */
export type CursorValue = StoredCursor | CursorDateTime | CursorDate;

/** dateutil's `ParserError`, the error a cursor string that can't be read raises. */
export class CursorParseError extends Error {
	override name = "ParserError";
}

/** The watermark a first sync reads from (`incremental_type_to_initial_value`). */
export function initialCursorValue(
	fieldType: IncrementalFieldType,
): number | string | CursorDateTime | CursorDate {
	switch (fieldType) {
		case "integer":
		case "numeric":
		case "xid":
			return 0;
		case "datetime":
		case "timestamp":
			return CursorDateTime.of(1970, 1, 1, 0, 0, 0, 0, 0);
		case "date":
			return CursorDate.of(1970, 1, 1);
		case "objectid":
			return "000000000000000000000000";
		default:
			throw new Error(`Unsupported incremental field type: ${String(fieldType)}`);
	}
}

/**
 * The comparison a query reads past the watermark with
 * (`incremental_type_to_operator`): `>=` for a date, which would otherwise
 * drop the rows that land on the boundary day, and for xmin, whose bound
 * is inclusive; `>` for the rest.
 */
export function cursorOperator(fieldType: IncrementalFieldType): ">" | ">=" {
	return fieldType === "date" || fieldType === "xid" ? ">=" : ">";
}

const isNumber = (value: unknown): value is number => typeof value === "number";

/**
 * A cursor value as JSON for `sync_type_config`
 * (`_serialize_incremental_value`, `update_incremental_field_value`):
 * integer cursors stay numbers, datetimes become ISO strings but an epoch
 * number stays a number, the rest are Python's `str()`.
 */
export function serializeCursorValue(
	value: CursorValue | Date | undefined,
	fieldType: IncrementalFieldType | null,
): StoredCursor {
	if (value === null || value === undefined) return null;
	const time = value instanceof Date ? CursorDateTime.fromDate(value) : value;
	if (fieldType === "integer" || fieldType === "numeric") {
		if (isNumber(time) || typeof time === "boolean") return time;
		if (time instanceof CursorDateTime) return time.isoformat();
		return pythonInt(time);
	}
	if (fieldType === "datetime" || fieldType === "timestamp") {
		if (time instanceof CursorDateTime) return time.isoformat();
		if (isNumber(time)) return time;
	}
	return pythonStr(time);
}

function pythonStr(value: Exclude<CursorValue, null>): string {
	if (value instanceof CursorDateTime) return value.isoformat(" ");
	if (value instanceof CursorDate) return value.isoformat();
	if (typeof value === "boolean") return value ? "True" : "False";
	return String(value);
}

function pythonInt(value: Exclude<CursorValue, null | number | boolean | CursorDateTime>): number {
	if (typeof value === "string" && /^\s*[+-]?\d+\s*$/.test(value)) return Number(value.trim());
	if (typeof value === "string") {
		throw new Error(`invalid literal for int() with base 10: '${value}'`);
	}
	throw new TypeError(
		"int() argument must be a string, a bytes-like object or a real number, not 'datetime.date'",
	);
}

/**
 * A stored cursor, read for the source's query (`process_incremental_value`):
 * integer cursors as they are, datetime cursors as datetimes, a date
 * cursor as a date, an epoch number as itself, ObjectIDs as strings.
 * `"None"` and an unset field type read as no cursor.
 */
export function readCursorValue(
	value: CursorValue | Date | undefined,
	fieldType: IncrementalFieldType | null,
): CursorValue {
	if (value === null || value === undefined || value === "None" || fieldType === null) return null;
	const time = value instanceof Date ? CursorDateTime.fromDate(value) : value;
	switch (fieldType) {
		case "integer":
		case "numeric":
		case "xid":
			return time;
		case "datetime":
		case "timestamp":
			if (time instanceof CursorDateTime || isNumber(time)) return time;
			return coerceCursorDateTime(time);
		case "date": {
			if (time instanceof CursorDateTime) return time.date();
			if (time instanceof CursorDate || isNumber(time)) return time;
			const parsed = coerceCursorDateTime(time);
			return parsed instanceof CursorDateTime ? parsed.date() : parsed;
		}
		case "objectid":
			return pythonStr(time);
		default:
			return null;
	}
}

/**
 * A datetime cursor string, or the number a bare digit string is when it is
 * no date (`_coerce_incremental_datetime`): some drivers hand a numeric
 * cursor over as digits on a date-typed column.
 */
function coerceCursorDateTime(
	value: Exclude<CursorValue, null | number | CursorDateTime>,
): CursorDateTime | number {
	if (typeof value !== "string") {
		const type = typeof value === "boolean" ? "bool" : "date";
		throw new TypeError(`Parser must be a string or character stream, not ${type}`);
	}
	try {
		return parseCursorDateTime(value);
	} catch (error) {
		const stripped = value.trim();
		if (error instanceof CursorParseError && /^-?\d+$/.test(stripped)) return Number(stripped);
		throw error;
	}
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const ISO =
	/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[Tt ]+(\d{1,2})(?::(\d{1,2})(?::(\d{1,2})(?:[.,](\d*))?)?)?)?\s*(Z|z|UTC|GMT|[+-]\d{2}:\d{2}|[+-]\d{4}|[+-]\d{1,2})?$/;
const COMPACT = /^(\d{4})(\d{2})(\d{2})(?:(\d{2})(\d{2})(\d{2})?)?$/;
const JS_TO_STRING =
	/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{1,2}) (\d{4}) (\d{1,2}):(\d{2}):(\d{2}) GMT([+-]\d{4})(?:\s*\([^()]*\))?$/;

interface Parsed {
	year: string | undefined;
	month: string | undefined;
	day: string | undefined;
	hour?: string | undefined;
	minute?: string | undefined;
	second?: string | undefined;
	fraction?: string | undefined;
	offset: number | null;
}

/** A datetime cursor string, in the forms the module's header lists, refused with dateutil's messages. */
export function parseCursorDateTime(text: string): CursorDateTime {
	const value = text.trim();
	if (value === "") throw new CursorParseError(`String does not contain a date: ${text}`);
	const iso = ISO.exec(value);
	if (iso) {
		const [, year, month, day, hour, minute, second, fraction, zone] = iso;
		return checked(text, {
			year,
			month,
			day,
			hour,
			minute,
			second,
			fraction,
			offset: zoneOffset(zone),
		});
	}
	const compact = COMPACT.exec(value);
	if (compact) {
		const [, year, month, day, hour, minute, second] = compact;
		return checked(text, { year, month, day, hour, minute, second, offset: null });
	}
	const js = JS_TO_STRING.exec(value);
	if (js) {
		const [, monthName, day, year, hour, minute, second, zone] = js;
		const month = String(MONTHS.indexOf(monthName ?? "") + 1);
		return checked(text, { year, month, day, hour, minute, second, offset: zoneOffset(zone) });
	}
	throw new CursorParseError(`Unknown string format: ${text}`);
}

function checked(text: string, parsed: Parsed): CursorDateTime {
	const [year, month, day, hour, minute, second] = [
		parsed.year,
		parsed.month,
		parsed.day,
		parsed.hour,
		parsed.minute,
		parsed.second,
	].map((part) => Number(part ?? 0)) as [number, number, number, number, number, number];
	const fail = (reason: string): never => {
		throw new CursorParseError(`${reason}: ${text}`);
	};
	if (year < 1) fail(`year ${year} is out of range`);
	if (month < 1 || month > 12) fail(`month must be in 1..12, not ${month}`);
	const days = daysInMonth(year, month);
	if (day < 1 || day > days)
		fail(`day ${day} must be in range 1..${days} for month ${month} in year ${year}`);
	if (hour > 23) fail(`hour must be in 0..23, not ${hour}`);
	if (minute > 59) fail(`minute must be in 0..59, not ${minute}`);
	if (second > 59) fail(`second must be in 0..59, not ${second}`);
	// dateutil keeps six digits of a fraction and drops the rest.
	const microsecond = parsed.fraction ? Number(parsed.fraction.slice(0, 6).padEnd(6, "0")) : 0;
	return CursorDateTime.of(year, month, day, hour, minute, second, microsecond, parsed.offset);
}

function zoneOffset(zone: string | undefined): number | null {
	if (zone === undefined) return null;
	if (/^(Z|z|UTC|GMT)$/.test(zone)) return 0;
	const sign = zone.startsWith("-") ? -1 : 1;
	const digits = zone.slice(1).replace(":", "");
	const hours = Number(digits.length > 2 ? digits.slice(0, 2) : digits);
	const minutes = digits.length > 2 ? Number(digits.slice(2)) : 0;
	return sign * (hours * 3600 + minutes * 60);
}

/**
 * The watermark the query reads from, `lookbackSeconds` earlier
 * (`apply_incremental_lookback`), so late or backdated rows are read again;
 * the stored watermark is left alone. Datetime and date cursors only: an
 * epoch number shifts by seconds, a date by whole days.
 */
export function applyIncrementalLookback(
	value: CursorValue,
	fieldType: IncrementalFieldType | null,
	lookbackSeconds: number | null | undefined,
): CursorValue {
	if (value === null || !Number.isInteger(lookbackSeconds) || (lookbackSeconds as number) <= 0) {
		return value;
	}
	const seconds = lookbackSeconds as number;
	if (fieldType !== "datetime" && fieldType !== "timestamp" && fieldType !== "date") return value;
	if (isNumber(value)) return value - seconds;
	if (value instanceof CursorDateTime) return value.minusSeconds(seconds);
	if (value instanceof CursorDate) return new CursorDate(value.days - Math.floor(seconds / 86_400));
	throw new TypeError(
		`unsupported operand type(s) for -: '${typeof value}' and 'datetime.timedelta'`,
	);
}

/** Python's `round()` of a float to an integer, half to even. */
function roundHalfEven(x: number): number {
	const away = (n: number) => Math.sign(n) * Math.round(Math.abs(n));
	const rounded = away(x);
	return Math.abs(x - rounded) === 0.5 ? 2 * away(x / 2) : rounded;
}

/** `datetime.fromtimestamp(value, tz=UTC)`, to the microsecond, half to even. */
function fromTimestamp(value: number): CursorDateTime {
	let seconds = Math.trunc(value);
	let micros = roundHalfEven((value - seconds) * MICROS_PER_SECOND);
	if (micros >= MICROS_PER_SECOND) {
		micros -= MICROS_PER_SECOND;
		seconds += 1;
	} else if (micros < 0) {
		micros += MICROS_PER_SECOND;
		seconds -= 1;
	}
	const days = Math.floor(seconds / 86_400);
	return new CursorDateTime(days, (seconds - days * 86_400) * MICROS_PER_SECOND + micros, 0);
}

/** An epoch number paired with a datetime or date, made one to compare (`_align_epoch_cursor`). */
function alignEpochCursor(value: CursorValue, partner: CursorValue): CursorValue {
	if (!isNumber(value)) return value;
	if (partner instanceof CursorDateTime) {
		const converted = fromTimestamp(value);
		return partner.offset === null
			? new CursorDateTime(converted.days, converted.micros, null)
			: converted;
	}
	if (partner instanceof CursorDate) return fromTimestamp(value).date();
	return value;
}

/** Python's `(a > b) - (a < b)`. */
function order<T extends number | string>(a: T, b: T): -1 | 0 | 1 {
	return a > b ? 1 : a < b ? -1 : 0;
}

/**
 * How two cursors order, -1, 0 or 1, or null when they can't be ordered
 * (`_compare_incremental_values`): either unreadable or absent, a naive
 * against an aware datetime, a datetime against a date, mixed numbers and
 * times, or strings, but for ObjectIDs of one length.
 */
export function compareCursorValues(
	current: CursorValue,
	candidate: CursorValue,
	fieldType: IncrementalFieldType | null,
): -1 | 0 | 1 | null {
	let left: CursorValue;
	let right: CursorValue;
	try {
		const readLeft = readCursorValue(current, fieldType);
		const readRight = readCursorValue(candidate, fieldType);
		left = alignEpochCursor(readLeft, readRight);
		right = alignEpochCursor(readRight, readLeft);
	} catch {
		return null;
	}
	if (left === null || right === null) return null;
	if (fieldType === "objectid") {
		// An ObjectID opens with its creation time, so ids of one length order as strings.
		if (typeof left === "string" && typeof right === "string" && left.length === right.length) {
			return order(left, right);
		}
		return null;
	}
	if (typeof left === "boolean" || typeof right === "boolean") return null;
	if (isNumber(left) !== isNumber(right)) return null;
	if (isNumber(left) && isNumber(right)) return order(left, right);
	if (left instanceof CursorDate && right instanceof CursorDate)
		return order(left.days, right.days);
	if (left instanceof CursorDateTime && right instanceof CursorDateTime) {
		if ((left.offset === null) !== (right.offset === null)) return null;
		const [leftDays, leftMicros] = left.key();
		const [rightDays, rightMicros] = right.key();
		return order(leftDays, rightDays) || order(leftMicros, rightMicros);
	}
	return null;
}

/** `sync_type_config`, which PostHog keeps all of a schema's sync state in. */
export interface SyncTypeConfig {
	incremental_field?: string;
	incremental_field_type?: IncrementalFieldType | null;
	incremental_field_last_value?: StoredCursor;
	incremental_field_earliest_value?: StoredCursor;
	incremental_field_lookback_seconds?: number | null;
	incremental_staged?: StagedCursor;
	incremental_staged_pending?: StagedCursor[];
	source_cursor?: unknown;
	primary_key_columns?: string[] | null;
	reset_pipeline?: boolean | string;
	[key: string]: unknown;
}

/** A run's cursor, held until its load commits. */
export interface StagedCursor {
	run_uuid: string;
	last_value?: StoredCursor;
	earliest_value?: StoredCursor;
	source_cursor?: unknown;
}

/** A run parks a cursor per displaced attempt; the most attempts an import gets (`STAGED_CURSOR_PENDING_LIMIT`). */
export const STAGED_CURSOR_PENDING_LIMIT = 20;

const CURSOR_KEYS = ["last_value", "earliest_value", "source_cursor"] as const;

function parkDisplaced(config: SyncTypeConfig, staged: Partial<StagedCursor>): void {
	if (!staged.run_uuid || !CURSOR_KEYS.some((key) => key in staged)) return;
	const pending = [...(config.incremental_staged_pending ?? []), staged as StagedCursor];
	config.incremental_staged_pending = pending.slice(-STAGED_CURSOR_PENDING_LIMIT);
}

function dropParked(config: SyncTypeConfig, runUuid: string): StagedCursor | null {
	const pending = config.incremental_staged_pending ?? [];
	const dropped = pending.find((entry) => entry.run_uuid === runUuid);
	if (dropped === undefined) return null;
	const remaining = pending.filter((entry) => entry.run_uuid !== runUuid);
	if (remaining.length > 0) config.incremental_staged_pending = remaining;
	else delete config.incremental_staged_pending;
	return dropped;
}

function stage(
	config: SyncTypeConfig,
	runUuid: string,
	values: Partial<StagedCursor>,
): SyncTypeConfig {
	const next = structuredClone(config);
	const live: Partial<StagedCursor> = next.incremental_staged ?? {};
	let staged: Partial<StagedCursor>;
	if (live.run_uuid === runUuid) {
		staged = live;
	} else {
		// A displaced run that stages again carries on its parked cursor, so one run's values never split.
		staged = dropParked(next, runUuid) ?? { run_uuid: runUuid };
		parkDisplaced(next, live);
	}
	Object.assign(staged, values);
	next.incremental_staged = staged as StagedCursor;
	return next;
}

/**
 * The config with a run's cursor staged (`stage_incremental_field_value`):
 * values are serialized for the config's field type, and a different run's
 * staged cursor is parked rather than lost. Two attempts of a run can stage
 * at once; PostHog merges under the row's lock, and so must the caller.
 */
export function stageIncrementalFieldValue(
	config: SyncTypeConfig,
	runUuid: string,
	lastValue: CursorValue | Date | undefined,
	earliestValue: CursorValue | Date | undefined = null,
): SyncTypeConfig {
	const fieldType = config.incremental_field_type ?? null;
	const values: Partial<StagedCursor> = {};
	if (lastValue !== null && lastValue !== undefined) {
		values.last_value = serializeCursorValue(lastValue, fieldType);
	}
	if (earliestValue !== null && earliestValue !== undefined) {
		values.earliest_value = serializeCursorValue(earliestValue, fieldType);
	}
	return stage(config, runUuid, values);
}

/** The config with a run's source cursor staged beside its watermark (`stage_source_cursor`). */
export function stageSourceCursor(
	config: SyncTypeConfig,
	runUuid: string,
	payload: unknown,
): SyncTypeConfig {
	return stage(config, runUuid, { source_cursor: payload });
}

function advance(
	config: SyncTypeConfig,
	key: "incremental_field_last_value" | "incremental_field_earliest_value",
	value: StoredCursor,
	kind: "last" | "earliest",
): void {
	const current = config[key];
	if (current === null || current === undefined) {
		config[key] = value;
		return;
	}
	const comparison = compareCursorValues(current, value, config.incremental_field_type ?? null);
	// A pair that can't be ordered takes the newest, or such a watermark would never move again.
	if (
		comparison === null ||
		(kind === "last" && comparison < 0) ||
		(kind === "earliest" && comparison > 0)
	) {
		config[key] = value;
	}
}

/**
 * The config with a run's staged cursor promoted onto the watermark, once
 * its load commits (`promote_staged_incremental_values`), from the live
 * slot or the parked list; and whether there was one. The watermark only
 * moves forward and the earliest value only back. A stored source cursor
 * is merged with the staged one by `mergeSourceCursors`, which is required
 * when there is one.
 */
export function promoteStagedIncrementalValues(
	config: SyncTypeConfig,
	runUuid: string,
	mergeSourceCursors?: (current: unknown, candidate: unknown) => unknown,
): { config: SyncTypeConfig; found: boolean } {
	const next = structuredClone(config);
	const live = next.incremental_staged?.run_uuid === runUuid ? next.incremental_staged : null;
	const staged = live ?? dropParked(next, runUuid);
	if (staged === null) return { config, found: false };
	if ("last_value" in staged)
		advance(next, "incremental_field_last_value", staged.last_value ?? null, "last");
	if ("earliest_value" in staged) {
		advance(next, "incremental_field_earliest_value", staged.earliest_value ?? null, "earliest");
	}
	if ("source_cursor" in staged) {
		let candidate = staged.source_cursor;
		const current = next.source_cursor;
		if (current !== null && current !== undefined) {
			if (!mergeSourceCursors) {
				throw new Error(
					"Source cursor promotion requires a merger when a cursor is already stored",
				);
			}
			candidate = mergeSourceCursors(current, candidate);
		}
		next.source_cursor = candidate;
	}
	if (live !== null) delete next.incremental_staged;
	return { config: next, found: true };
}

/**
 * The keys a reset drops (`update_sync_type_config_for_reset_pipeline`):
 * the watermark, staged cursors and source cursor, and the partitioning a
 * resync detects again. Operator pins, `partition_format` and
 * `chunk_size_override` survive. A reset also clears the schema's
 * `initial_sync_complete`, unless it is a routine full refresh's.
 */
export const RESET_PIPELINE_KEYS = [
	"reset_pipeline",
	"column_type_widened",
	"incremental_field_last_value",
	"incremental_field_earliest_value",
	"incremental_staged",
	"incremental_staged_pending",
	"partitioning_enabled",
	"partition_size",
	"partition_count",
	"partitioning_keys",
	"partition_mode",
	"backfilled_partition_format",
	"source_cursor",
	"xmin_last_value",
	"xmin_ceiling",
	"xmin_num_wraparound",
] as const;

/** The config after a reset. */
export function resetSyncTypeConfig(config: SyncTypeConfig): SyncTypeConfig {
	const next = structuredClone(config);
	for (const key of RESET_PIPELINE_KEYS) delete next[key];
	return next;
}

/** Whether the schema's `reset_pipeline` is set: `true`, or the string `"true"` in any case. */
export function resetPipelineRequested(config: SyncTypeConfig | null): boolean {
	const value = config?.reset_pipeline;
	return value === true || (typeof value === "string" && value.toLowerCase() === "true");
}

/** Whether a sync type reads past a cursor (`should_use_incremental_field`). */
export function shouldUseIncrementalField(syncType: SyncType | null): boolean {
	return syncType === "incremental" || syncType === "append" || syncType === "webhook";
}

/** Whether a table's size is its whole row count rather than its last run's (`table_row_count_is_cumulative`). */
export function tableRowCountIsCumulative(syncType: SyncType | null): boolean {
	return shouldUseIncrementalField(syncType) || syncType === "cdc" || syncType === "xmin";
}

export const MISSING_PRIMARY_KEY_DISABLED_MESSAGE =
	"This table needs a primary key to sync incrementally, but none is set. Choose a primary key for the table in its sync settings, or switch it to full table replication, then re-enable the sync.";
export const DUPLICATE_PRIMARY_KEY_DISABLED_MESSAGE =
	"The primary key set for this table isn't unique, so incremental syncing can't reliably match rows to update. Choose a unique primary key in the table's sync settings, or switch it to full table replication, then re-enable the sync.";
export const MISSING_PRIMARY_KEYS_RAW_ERROR = "Primary key required for incremental syncs";
export const DUPLICATE_PRIMARY_KEYS_RAW_ERROR = "The primary keys for this table are not unique";

/**
 * Why a schema's last error shows its incremental sync can never merge
 * (`incremental_sync_blocked_reason`), read from the error so it clears
 * when the error does.
 */
export function incrementalSyncBlockedReason(
	latestError: string | null | undefined,
): IncrementalSyncBlockedReason | null {
	if (!latestError) return null;
	const markers: [string, IncrementalSyncBlockedReason][] = [
		[MISSING_PRIMARY_KEY_DISABLED_MESSAGE, "missing_primary_key"],
		[MISSING_PRIMARY_KEYS_RAW_ERROR, "missing_primary_key"],
		[DUPLICATE_PRIMARY_KEY_DISABLED_MESSAGE, "duplicate_primary_key"],
		[DUPLICATE_PRIMARY_KEYS_RAW_ERROR, "duplicate_primary_key"],
	];
	return markers.find(([marker]) => latestError.includes(marker))?.[1] ?? null;
}
