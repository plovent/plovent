/**
 * Incremental views at the API (API.md §5.37): a view's `incremental`
 * setting, read as PostHog's `IncrementalConfigSerializer` reads one, and its
 * progress answered as `IncrementalStateSerializer` answers it
 * (`products/data_warehouse/backend/presentation/views/saved_query/
 * incremental_config.py` at `938cae8f0d`, MIT); a save checked as the
 * serializer's `validate` checks one; `check_incremental`'s body and answer;
 * and what a run of an incremental view writes — an update from its
 * watermark, or a rebuild — in which slices.
 *
 * A view keyed on event time (`@plovent/sql`'s `eventTimeKey`) is read in
 * key ranges of whole units, `[a, b)`, each its own window, priced from the
 * tables' manifests and merged until each reads near a gigabyte: a rebuild
 * of many days is then many steps, each small enough for one, where any
 * other view is one slice. An update's window starts at its watermark: the
 * window, not the filter, is what lets Basin SQL skip files.
 *
 * Handed what it needs of a view's compile, so `views.ts`, which calls it,
 * is not imported here.
 */

import {
	failedUpdateReason,
	incrementalConfigOf,
	MAX_LOOKBACK_SECONDS,
	type Watermark,
	writePlan,
} from "@plovent/modeling";
import type { SqlView } from "@plovent/query";
import {
	checkIncrementalEligibility,
	type DateTruncUnit,
	definitionFingerprint,
	type EligibilityResult,
	eventTimeKey,
	IncrementalFilterError,
	type IncrementalKeys,
	injectIncrementalFilter,
	middleBoundary,
	type SchemaColumn,
	type WarehouseTableRef,
} from "@plovent/sql";
import type {
	IncrementalSetting,
	StoredView,
	Tracking,
	ViewQuery,
	WarehouseClient,
	WritePlan,
} from "@plovent/warehouse";
import { invalid } from "./errors.ts";

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** A JSON value's type as Python names it, in DRF's messages. */
function pythonType(value: unknown): string {
	if (value === null || value === undefined) return "NoneType";
	if (Array.isArray(value)) return "list";
	if (typeof value === "string") return "str";
	if (typeof value === "boolean") return "bool";
	if (typeof value === "number") return Number.isInteger(value) ? "int" : "float";
	return "dict";
}

// ---------------------------------------------------------------------------
// The setting, as PostHog's serializer reads it.

/** What an incremental setting takes, in PostHog's order. */
const SETTING_FIELDS: readonly string[] = [
	"enabled",
	"incremental_key",
	"unique_key",
	"lookback_seconds",
];

/** A name of a column, DRF's `CharField`: text, trimmed, not blank. */
function readName(value: unknown, attr: string): string {
	if (value === undefined) throw invalid("required", "This field is required.", attr);
	if (value === null) throw invalid("null", "This field may not be null.", attr);
	if (typeof value !== "string") throw invalid("invalid", "Not a valid string.", attr);
	const name = value.trim();
	if (name === "") throw invalid("blank", "This field may not be blank.", attr);
	return name;
}

/** A list of names, DRF's `ListField` of `CharField`: never empty where `empty` is refused. */
function readNames(value: unknown, attr: string): string[] {
	if (value === undefined) throw invalid("required", "This field is required.", attr);
	if (value === null) throw invalid("null", "This field may not be null.", attr);
	if (!Array.isArray(value))
		throw invalid(
			"not_a_list",
			`Expected a list of items but got type "${pythonType(value)}".`,
			attr,
		);
	if (value.length === 0) throw invalid("empty", "This list may not be empty.", attr);
	return value.map((one, i) => readName(one, `${attr}.${i}`));
}

/** Seconds of lookback, DRF's `IntegerField`: whole, 0 to 30 days. */
function readLookback(value: unknown, attr: string): number {
	if (value === null) throw invalid("null", "This field may not be null.", attr);
	if (typeof value !== "number" || !Number.isInteger(value))
		throw invalid("invalid", "A valid integer is required.", attr);
	if (value < 0)
		throw invalid("min_value", "Ensure this value is greater than or equal to 0.", attr);
	if (value > MAX_LOOKBACK_SECONDS) {
		throw invalid(
			"max_value",
			`Ensure this value is less than or equal to ${MAX_LOOKBACK_SECONDS}.`,
			attr,
		);
	}
	return value;
}

/**
 * A view's `incremental`, as PostHog's serializer reads it: `enabled` a
 * boolean, false unless sent; `incremental_key` an output column;
 * `unique_key` the output columns that tell rows apart, at least one;
 * `lookback_seconds` whole seconds to 30 days, 0 unless sent. Null takes it
 * away. A change is read over the setting kept, so `{"enabled": false}`
 * turns it off and keeps its keys.
 */
export function readIncremental(raw: unknown, kept: unknown = null): IncrementalSetting | null {
	if (raw === null) return null;
	if (!isObject(raw)) {
		throw invalid(
			"invalid",
			`Invalid data. Expected a dictionary, but got ${pythonType(raw)}.`,
			"incremental",
		);
	}
	for (const key of Object.keys(raw)) {
		if (!SETTING_FIELDS.includes(key)) {
			throw invalid(
				"unknown_field",
				`\`incremental.${key}\` is not a field of a view's incremental setting; it takes \`enabled\`, \`incremental_key\`, \`unique_key\` and \`lookback_seconds\``,
				`incremental.${key}`,
			);
		}
	}
	const before = isObject(kept)
		? Object.fromEntries(SETTING_FIELDS.filter((key) => key in kept).map((key) => [key, kept[key]]))
		: {};
	const given: Json = { ...before, ...raw };
	const enabled = given.enabled ?? false;
	if (typeof enabled !== "boolean")
		throw invalid("invalid", "Must be a valid boolean.", "incremental.enabled");
	return {
		enabled,
		incremental_key: readName(given.incremental_key, "incremental.incremental_key"),
		unique_key: readNames(given.unique_key, "incremental.unique_key"),
		lookback_seconds:
			given.lookback_seconds === undefined
				? 0
				: readLookback(given.lookback_seconds, "incremental.lookback_seconds"),
	};
}

/** A view's progress as PostHog's `IncrementalStateSerializer` answers it: null until a run records any. */
export function incrementalStateJson(raw: unknown) {
	if (!isObject(raw)) return null;
	const text = (value: unknown) =>
		value === null || value === undefined
			? null
			: typeof value === "string"
				? value
				: JSON.stringify(value);
	return {
		watermark: text(raw.watermark),
		definition_fingerprint: text(raw.definition_fingerprint),
		last_full_refresh_at: text(raw.last_full_refresh_at),
		last_run_mode:
			raw.last_run_mode === "incremental" || raw.last_run_mode === "full_refresh"
				? raw.last_run_mode
				: null,
	};
}

// ---------------------------------------------------------------------------
// Eligibility: at a save, and `check_incremental`.

/** What eligibility reads the project's tables and views from: a view's context. */
export interface EligibilitySources {
	store: Pick<WarehouseClient, "tables" | "views">;
	warehouse: () => Promise<readonly WarehouseTableRef[]>;
	revenue: () => Promise<readonly SqlView[]>;
}

/**
 * Every table and view a query may read beyond the built-in ones, each its
 * columns and their types: the synced tables by their names and dotted keys,
 * the revenue views, and the project's views — what PostHog's check reads
 * from the team's database, so `*` is expanded and candidates are typed.
 */
export async function eligibilityTables(
	sources: EligibilitySources,
): Promise<Record<string, SchemaColumn[]>> {
	const [refs, tables, revenue, views] = await Promise.all([
		sources.warehouse(),
		sources.store.tables(),
		sources.revenue(),
		sources.store.views(),
	]);
	const typed = new Map(
		tables.filter((table) => !table.deleted).map((table) => [table.name, table]),
	);
	const out: Record<string, SchemaColumn[]> = {};
	for (const ref of refs) {
		const kept = typed.get(ref.name)?.columns ?? {};
		const columns = ref.columns.map((name) => ({ name, type: kept[name]?.iceberg ?? null }));
		for (const name of [ref.name, ...ref.keys]) out[name] = columns;
	}
	for (const view of revenue)
		out[view.name] = view.columns.map(({ name, type }) => ({ name, type }));
	for (const { view } of views)
		out[view.name] = view.columns.map(({ name, type }) => ({ name, type }));
	return out;
}

/**
 * A save checked as PostHog's serializer's `validate` checks one: where the
 * setting — the one sent, else the one kept — is enabled with both keys,
 * the query — the one sent, else the one kept — must be one an incremental
 * run can serve, against the project's tables and views and its own window.
 * Refused at `incremental`, with the first reason. A setting turned off is
 * never refused for why it could not be on.
 */
export async function checkSave(
	setting: unknown,
	query: ViewQuery,
	tables: () => Promise<Record<string, SchemaColumn[]>>,
): Promise<void> {
	if (!isObject(setting) || setting.enabled !== true) return;
	const key = setting.incremental_key;
	const unique = setting.unique_key;
	if (typeof key !== "string" || key === "" || !Array.isArray(unique) || unique.length === 0)
		return;
	const result = checkIncrementalEligibility(
		query.query,
		{ incremental_key: key, unique_key: unique.map(String) },
		{ tables: await tables(), window: query.window ?? null },
	);
	if (!result.eligible) {
		throw invalid(
			"invalid",
			result.blockers[0] ?? "This query cannot be materialized incrementally.",
			"incremental",
		);
	}
}

/** PostHog's bound on a query `check_incremental` parses, on the request (`CHECK_INCREMENTAL_MAX_QUERY_LENGTH`). */
export const CHECK_INCREMENTAL_MAX_QUERY_LENGTH = 256 * 1024;

/** What `check_incremental` takes: PostHog's fields, and plovent's `window`. */
const CHECK_FIELDS: readonly string[] = [
	"query",
	"incremental_key",
	"unique_key",
	"lookback_seconds",
	"window",
];

/**
 * `POST …/check_incremental`, PostHog's `check_incremental`: whether a query
 * can be materialized incrementally, its candidates for the keys, and what
 * stands in the way, without running it. `{query, incremental_key?,
 * unique_key?, lookback_seconds?}`: the keys checked where both are sent;
 * and `window`, a view's own, checked where sent, as a save checks it.
 */
export async function checkIncremental(
	raw: unknown,
	tables: () => Promise<Record<string, SchemaColumn[]>>,
): Promise<EligibilityResult> {
	if (!isObject(raw)) {
		throw invalid("invalid", `Invalid data. Expected a dictionary, but got ${pythonType(raw)}.`);
	}
	for (const key of Object.keys(raw)) {
		if (!CHECK_FIELDS.includes(key)) {
			throw invalid(
				"unknown_field",
				`\`${key}\` is not a field of this check; it takes ${CHECK_FIELDS.map((one) => `\`${one}\``).join(", ")}`,
				key,
			);
		}
	}
	const query = raw.query;
	if (query === undefined) throw invalid("required", "This field is required.", "query");
	if (query === null) throw invalid("null", "This field may not be null.", "query");
	if (typeof query !== "string") throw invalid("invalid", "Not a valid string.", "query");
	if (query.trim() === "") throw invalid("blank", "This field may not be blank.", "query");
	if ([...query].length > CHECK_INCREMENTAL_MAX_QUERY_LENGTH) {
		throw invalid(
			"max_length",
			`Ensure this field has no more than ${CHECK_INCREMENTAL_MAX_QUERY_LENGTH} characters.`,
			"query",
		);
	}
	const key =
		raw.incremental_key === undefined || raw.incremental_key === null
			? null
			: readName(raw.incremental_key, "incremental_key");
	const unique =
		raw.unique_key === undefined || raw.unique_key === null
			? null
			: readOptionalNames(raw.unique_key, "unique_key");
	if (raw.lookback_seconds !== undefined) readLookback(raw.lookback_seconds, "lookback_seconds");
	const window = raw.window === undefined || raw.window === null ? null : readWindow(raw.window);
	const config: IncrementalKeys | null =
		key && unique && unique.length > 0 ? { incremental_key: key, unique_key: unique } : null;
	return checkIncrementalEligibility(query, config, {
		tables: await tables(),
		...(window ? { window } : {}),
	});
}

/** `unique_key` as the check reads it: a list of names, which may be empty. */
function readOptionalNames(value: unknown, attr: string): string[] {
	if (!Array.isArray(value))
		throw invalid(
			"not_a_list",
			`Expected a list of items but got type "${pythonType(value)}".`,
			attr,
		);
	return value.map((one, i) => readName(one, `${attr}.${i}`));
}

/** A view's window, as a view's query takes it: `{from, to}`, each an instant. */
function readWindow(value: unknown): { from?: string | number; to?: string | number } {
	const instant = (one: unknown) => typeof one === "string" || typeof one === "number";
	if (
		!isObject(value) ||
		Object.keys(value).some((key) => key !== "from" && key !== "to") ||
		(value.from !== undefined && !instant(value.from)) ||
		(value.to !== undefined && !instant(value.to))
	) {
		throw invalid(
			"invalid_value",
			'`window` is a view\'s: `{"from", "to"}`, each an instant (§3.4), or `"from": "all"`',
			"window",
		);
	}
	return {
		...(value.from === undefined ? {} : { from: value.from as string | number }),
		...(value.to === undefined ? {} : { to: value.to as string | number }),
	};
}

// ---------------------------------------------------------------------------
// A run's plan: what it writes, and in which slices.

/** Each slice of a view keyed on event time reads near this, and never needlessly less: Basin SQL bills a query 10 MB at least. */
export const SLICE_TARGET_BYTES = 1_000_000_000;

/** The most slices one view's run is cut into: each a Workflow step, of 10,000 an instance. */
export const MAX_SLICES = 500;

/** A window of event time, epoch milliseconds, half open. */
export interface Range {
	from: number;
	to: number;
}

/** What a run of an incremental view writes, and each slice's SQL and window: none, the view's own. */
export interface IncrementalPlan {
	write: WritePlan;
	slices: Array<{ sql: string; window: Range | null }>;
}

/** An instant as a bound of a key range. */
const instant = (at: number): Watermark => ({
	type: "datetime",
	value: new Date(at).toISOString(),
});

/**
 * A range of event time cut into whole units, each read near `SLICE_TARGET_BYTES`,
 * or `limit` where that is less, as `price` says — or more, where that would
 * make more than `MAX_SLICES`: halved at the unit nearest its middle while
 * over it, then neighbours merged while their sum is not. One range, uncut,
 * where it cannot be priced, or is no more than that already.
 */
export async function cutRange(
	range: Range,
	unit: DateTruncUnit | null,
	price: (window: Range) => Promise<number | null>,
	/** The most one slice may read: the view's `max_bytes`. */
	limit = SLICE_TARGET_BYTES,
): Promise<Range[]> {
	const near = Math.min(SLICE_TARGET_BYTES, limit);
	const whole = await price(range);
	if (whole === null || whole <= near) return [range];
	// Cut no finer than the most slices allow: what is cut finer is merged back.
	const target = Math.max(near, whole / MAX_SLICES);
	const leaves: Array<Range & { bytes: number }> = [];
	const split = async (part: Range, bytes: number): Promise<void> => {
		const middle = bytes > target ? middleBoundary(part.from, part.to, unit) : null;
		if (middle !== null) {
			const left = { from: part.from, to: middle };
			const right = { from: middle, to: part.to };
			const [a, b] = await Promise.all([price(left), price(right)]);
			if (a !== null && b !== null) {
				await split(left, a);
				await split(right, b);
				return;
			}
		}
		leaves.push({ ...part, bytes });
	};
	await split(range, whole);
	for (let most = target; ; most *= 2) {
		const merged: Array<Range & { bytes: number }> = [];
		for (const leaf of leaves) {
			const last = merged.at(-1);
			if (last && last.bytes + leaf.bytes <= most) {
				last.to = leaf.to;
				last.bytes += leaf.bytes;
			} else merged.push({ ...leaf });
		}
		if (merged.length <= MAX_SLICES) return merged.map(({ from, to }) => ({ from, to }));
	}
}

/** What planning an incremental view's run is handed. */
export interface PlanInput {
	view: StoredView;
	/** Asked to rebuild whatever it would do (`run`'s `full_refresh`), or rebuilding after an update failed. */
	fullRefresh: boolean;
	/** Its own window, resolved now; null where it names none. */
	window: Range | null;
	/** The zone its window is read in: its own, else the project's. */
	zone: string;
	/** What its query reads over a window, in bytes, from the manifests; null where that cannot be priced. */
	price: (window: Range) => Promise<number | null>;
	/** The most one slice may read: its `max_bytes`, `QUERY_MAX_BYTES` at most. */
	limit: number;
}

/**
 * What a run of an incremental view writes (§5.37), PostHog's write plan: a
 * rebuild — on its first run, when its definition changed, its watermark is
 * unusable or its table is gone, when asked, or when an erasure is owed —
 * or an update from its watermark less the lookback, upserted on its unique
 * key. An update its query cannot be filtered for drops the watermark and
 * rebuilds, as PostHog's does. Null for a view with no setting, or one off.
 */
export async function planIncremental(input: PlanInput): Promise<IncrementalPlan | null> {
	const { view } = input;
	const config = incrementalConfigOf(view.incremental);
	if (!config) return null;
	// The zone it is read in, its own or the project's: a date its window starts on is that zone's.
	const fingerprint = await definitionFingerprint(
		{
			query: view.query.query,
			window: view.query.window ?? null,
			timezone: view.query.timezone ?? input.zone,
		},
		config,
	);
	const tracking: Tracking = {
		key: config.incremental_key,
		unique: [...config.unique_key],
		fingerprint,
	};
	const plan = writePlan({
		config: view.incremental,
		state: view.incremental_state,
		fingerprint,
		tableExists: view.table !== null,
	});
	const sql = view.query.query;
	const key = config.incremental_key;
	const time = input.window ? eventTimeKey(sql, key) : null;
	const rebuild = async (reason: string, clear = false): Promise<IncrementalPlan> => ({
		write: { kind: "full", reason, tracking, ...(clear ? { clear: true } : {}) },
		slices: await rebuildSlices(sql, key, input.window, time?.unit, input.price, input.limit),
	});
	if (!plan.incremental || plan.since === null) return rebuild(plan.reason);
	if (input.fullRefresh) return rebuild("full refresh");
	// An update cannot take out what an erasure hid: only a rebuild pays the debt.
	if (view.owes_rebuild) return rebuild("rebuild owed for an erasure");
	try {
		return {
			write: { kind: "incremental", reason: plan.reason, keys: [...config.unique_key], tracking },
			slices: await updateSlices(
				sql,
				key,
				plan.since,
				input.window,
				time?.unit,
				input.price,
				input.limit,
			),
		};
	} catch (error) {
		if (!(error instanceof IncrementalFilterError)) throw error;
		return rebuild(failedUpdateReason(error), true);
	}
}

/**
 * A rebuild's slices: the whole query, once; or, keyed on event time, a key
 * range each, the first open below and the last above, so together they
 * hold every row the query would.
 */
async function rebuildSlices(
	sql: string,
	key: string,
	window: Range | null,
	unit: DateTruncUnit | null | undefined,
	price: PlanInput["price"],
	limit: number,
): Promise<IncrementalPlan["slices"]> {
	if (unit === undefined || !window) return [{ sql, window: null }];
	const ranges = await cutRange(window, unit, price, limit);
	if (ranges.length < 2) return [{ sql, window: null }];
	try {
		return ranges.map((range, i) => ({
			sql: injectIncrementalFilter(sql, {
				incremental_key: key,
				since: i === 0 ? null : instant(range.from),
				until: i === ranges.length - 1 ? null : instant(range.to),
			}),
			window: range,
		}));
	} catch (error) {
		if (error instanceof IncrementalFilterError) return [{ sql, window: null }];
		throw error;
	}
}

/**
 * An update's slices: the query filtered to keys at or past `since`; keyed
 * on event time, its window starting there too, cut into key ranges as a
 * rebuild's is. None where the window ends before it.
 */
async function updateSlices(
	sql: string,
	key: string,
	since: Watermark,
	window: Range | null,
	unit: DateTruncUnit | null | undefined,
	price: PlanInput["price"],
	limit: number,
): Promise<IncrementalPlan["slices"]> {
	const start = since.type === "datetime" ? Date.parse(since.value) : Number.NaN;
	if (unit === undefined || !window || Number.isNaN(start)) {
		return [{ sql: injectIncrementalFilter(sql, { incremental_key: key, since }), window: null }];
	}
	const from = Math.max(window.from, start);
	if (from >= window.to) return [];
	const ranges = await cutRange({ from, to: window.to }, unit, price, limit);
	return ranges.map((range, i) => ({
		sql: injectIncrementalFilter(sql, {
			incremental_key: key,
			since: i === 0 ? since : instant(range.from),
			until: i === ranges.length - 1 ? null : instant(range.to),
		}),
		window: range,
	}));
}
