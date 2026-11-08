/**
 * What a table is made of, as its manifests say: every live file, its size,
 * its rows, the arrivals it holds, and the compressed bytes of each column.
 *
 * That is enough to price a query before it runs. R2 SQL reads the manifest
 * list, the manifests it cannot rule out, and of every file its predicates'
 * columns' bounds cannot rule out, the footer and the columns a query names,
 * and those stored between them. All of that is in the manifests — the
 * columns' sizes and bounds, the row groups, the table's column order — so
 * nothing here opens a data file. `estimateScans` in `@plovent/query`
 * does the pricing, and says how closely; this only reads.
 *
 * ## Why it is cheap enough to do for every question
 *
 * - **A manifest never changes.** A new snapshot writes new manifests and
 *   names the old ones again, so each is read once and its summary kept, in
 *   the isolate and in the location's cache, by its path.
 * - **The table's metadata is kept briefly** (`ttl_ms`), and when the
 *   snapshot it names has not moved, the files read for it last time are the
 *   answer. Loading the metadata took 0.5 s for `events` and 6.4 s for the
 *   rollup from a laptop on 2026-09-25, so it is not asked for each question.
 * - **There are few manifests.** R2 Data Catalog's compaction had both live
 *   tables down to four apiece on 2026-09-25, a few kilobytes each.
 */

import { readContainer } from "./avro.ts";
import type { RestCatalog } from "./catalog.ts";
import type { ObjectStore } from "./deletes.ts";
import { readManifestList } from "./manifest.ts";
import {
	currentSchema,
	currentSnapshot,
	type PartitionSpec,
	type TableMetadata,
	type TableSchema,
} from "./metadata.ts";

/** One live file of a table: data, or deletes a reader has to apply. */
export interface DataFile {
	/** 0 data, 1 position deletes, 2 equality deletes. */
	content: 0 | 1 | 2;
	/** Bytes of the whole file. */
	file_size: number;
	record_count: number;
	/**
	 * When the rows in it arrived, epoch ms, both ends inclusive: its
	 * `__ingest_ts` bounds, or else its partition's. Null when neither says,
	 * which means no predicate on arrival can rule it out.
	 */
	ingest: { min: number; max: number } | null;
	/**
	 * When the rows in it happened, epoch ms, both ends inclusive: its
	 * `timestamp` bounds, in a table with that column. R2 SQL skips files by
	 * them as it does by `__ingest_ts`'s. Absent or null rules nothing out.
	 */
	happened?: { min: number; max: number } | null;
	/**
	 * Its other time columns' bounds, epoch ms, both ends inclusive, by name:
	 * a derived table's `slice`, `bucket` and `day`, which its readers prune on.
	 */
	bounds?: Record<string, { min: number; max: number }>;
	/** Its `event` column's bounds, in a table with one: a query naming events skips it by them. */
	names?: { min: string; max: string } | null;
	/** Its row groups, from the manifest's split offsets: one where it does not say. */
	row_groups?: number;
	/** Compressed bytes of each column, by the table's name for it. */
	columns: Record<string, number>;
}

export interface TableFiles {
	/** The snapshot read, as text: an id is 64 bits. Null for a table never written. */
	snapshot_id: string | null;
	/**
	 * When that snapshot was committed, epoch ms: what the table holds is
	 * what was written to it before about then. Absent for a table never
	 * written, and in what was kept before it was read.
	 */
	committed_at?: number;
	files: DataFile[];
	/** The snapshot's manifest list, in bytes: every scan of the table reads it. */
	list_bytes?: number;
	/**
	 * Each manifest's size and the arrivals its partitions can hold, from the
	 * list's partition summaries: a scan reads the ones it cannot rule out.
	 */
	manifests?: ManifestSize[];
	/** The table's columns in the order a file stores them: a read of several runs over them. */
	order?: string[];
}

export interface ManifestSize {
	bytes: number;
	/** Epoch ms, both ends inclusive. Null when the summary cannot rule anything out. */
	ingest: { min: number; max: number } | null;
}

/**
 * What has been read already. A manifest's summary is kept by its path, and
 * a table's files by its name. One per isolate is shared by default; a test
 * gives each case its own.
 */
export class FilesMemory {
	readonly manifests = new Map<string, DataFile[]>();
	readonly tables = new Map<string, { at: number; files: TableFiles }>();
	readonly loading = new Map<string, Promise<TableFiles>>();
	/** Manifests kept at most. The oldest go first. */
	readonly max_manifests: number;

	constructor(max_manifests = 4096) {
		this.max_manifests = max_manifests;
	}

	remember(key: string, files: DataFile[]): void {
		this.manifests.delete(key);
		this.manifests.set(key, files);
		while (this.manifests.size > this.max_manifests) {
			const oldest = this.manifests.keys().next().value;
			if (oldest === undefined) break;
			this.manifests.delete(oldest);
		}
	}
}

const ISOLATE = new FilesMemory();

export interface ReadTableFilesOptions {
	memory?: FilesMemory;
	/** The location's cache, for manifest summaries another isolate read. */
	cache?: Cache;
	/** Manifests read at once. Default 8. */
	concurrency?: number;
}

/** Where manifest summaries are kept in the Cache API. Never fetched: a cache key only. */
const CACHE_ORIGIN = "https://manifests.plovent.invalid";

/** A manifest never changes, so its summary keeps as long as the cache will hold it. */
const CACHE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

/** The column R2 Data Catalog partitions by, and every query prunes on. */
const INGEST_COLUMN = "__ingest_ts";

/** When an event happened, in the tables that hold events. */
const HAPPENED_COLUMN = "timestamp";

/** An event's name, which a question naming its events skips files by. */
const NAME_COLUMN = "event";

/**
 * The version of a manifest's summary, in its cache key: raised when the
 * summary gains a field, so summaries kept without it are read again.
 */
const SUMMARY_VERSION = 3;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** Every live file of a table's current snapshot, from its manifests. */
export async function readTableFiles(
	catalog: RestCatalog,
	store: ObjectStore,
	namespace: string,
	table: string,
	options: ReadTableFilesOptions = {},
): Promise<TableFiles> {
	const { metadata } = await catalog.loadTable(namespace, table);
	return filesOf(metadata, store, options);
}

export interface TableFilesOptions extends ReadTableFilesOptions {
	catalog: RestCatalog;
	store: ObjectStore;
	namespace: string;
	/** How long a table's metadata is trusted before it is loaded again. Default 60 s. */
	ttl_ms?: number;
	now?: () => number;
}

/**
 * How long an ask waits on another request's read before reading itself: a
 * read whose request ended unfinished never finishes, and the catalog's
 * slowest answer measured was 7 s.
 */
const SHARED_READ_MS = 15_000;

/**
 * A table's files, by the table's name, kept for `ttl_ms`. Concurrent asks
 * for one table share a read, for `SHARED_READ_MS` at most, and a reload
 * that finds the same snapshot reuses the files read for it.
 */
export function tableFiles(options: TableFilesOptions): (table: string) => Promise<TableFiles> {
	const memory = options.memory ?? ISOLATE;
	const ttl = options.ttl_ms ?? 60_000;
	const now = options.now ?? Date.now;
	const ask = async (table: string): Promise<TableFiles> => {
		const key = `${options.namespace}.${table}`;
		const known = memory.tables.get(key);
		if (known && now() - known.at < ttl) return known.files;
		const loading = memory.loading.get(key);
		if (loading) {
			let timer: ReturnType<typeof setTimeout> | undefined;
			const abandoned = new Promise<"abandoned">((resolve) => {
				timer = setTimeout(() => resolve("abandoned"), SHARED_READ_MS);
			});
			const shared = await Promise.race([loading, abandoned]).finally(() => clearTimeout(timer));
			if (shared !== "abandoned") return shared;
			if (memory.loading.get(key) === loading) memory.loading.delete(key);
			return ask(table);
		}
		const load = (async () => {
			// Another isolate in this location may have read them this minute:
			// the catalog took 0.4 s to 7 s to answer, measured 2026-09-25, and
			// every cold isolate would otherwise pay that before its first answer.
			const shared = await tableFromCache(options.cache, key, now(), ttl);
			if (shared) {
				memory.tables.set(key, { at: shared.at, files: shared.files });
				return shared.files;
			}
			try {
				const { metadata } = await options.catalog.loadTable(options.namespace, table);
				const snapshot = currentSnapshot(metadata);
				const id = snapshot === null ? null : String(snapshot["snapshot-id"]);
				const files =
					known && known.files.snapshot_id === id
						? known.files
						: await filesOf(metadata, options.store, { ...options, memory });
				const at = now();
				memory.tables.set(key, { at, files });
				await tableToCache(options.cache, key, at, ttl, files);
				return files;
			} catch (error) {
				// Files a few minutes old price a query nearly as well as the
				// current ones, and far better than no price at all. Not kept as
				// fresh, so the next ask tries again.
				if (!known) throw error;
				console.error(`could not reload the files of ${key}; using the last ones read`, error);
				return known.files;
			}
		})();
		memory.loading.set(key, load);
		try {
			return await load;
		} finally {
			if (memory.loading.get(key) === load) memory.loading.delete(key);
		}
	};
	return ask;
}

async function filesOf(
	metadata: TableMetadata,
	store: ObjectStore,
	options: ReadTableFilesOptions,
): Promise<TableFiles> {
	const snapshot = currentSnapshot(metadata);
	if (snapshot === null) return { snapshot_id: null, files: [], list_bytes: 0, manifests: [] };
	const list = await store.get(snapshot["manifest-list"]);
	if (list === null) throw new Error(`iceberg: no manifest list at ${snapshot["manifest-list"]}`);
	const schema = currentSchema(metadata);
	const context = contextOf(schema);
	const memory = options.memory ?? ISOLATE;
	const manifests = (await readManifestList(list)).entries.map((entry) => {
		const record = entry as {
			manifest_path: string;
			manifest_length?: bigint | number;
			partition_spec_id?: number;
			partitions?: FieldSummary[] | null;
		};
		const spec = specOf(metadata, record.partition_spec_id);
		return {
			path: record.manifest_path,
			spec,
			size: {
				bytes: Number(record.manifest_length ?? 0),
				ingest: summaryRange(record.partitions ?? null, spec, context),
			},
		};
	});

	const read = async ({ path, spec }: (typeof manifests)[number]): Promise<DataFile[]> => {
		// The names a summary uses are the schema's, so a schema change is a new key.
		const key = `${SUMMARY_VERSION}/${schema["schema-id"]}/${path}`;
		const kept = memory.manifests.get(key);
		if (kept) return kept;
		const cached = await fromCache(options.cache, key);
		if (cached) {
			memory.remember(key, cached);
			return cached;
		}
		const bytes = await store.get(path);
		if (bytes === null) throw new Error(`iceberg: no manifest at ${path}`);
		const files = await summarize(bytes, spec, context);
		memory.remember(key, files);
		await toCache(options.cache, key, files);
		return files;
	};

	const results = await bounded(manifests, options.concurrency ?? 8, read);
	return {
		snapshot_id: String(snapshot["snapshot-id"]),
		committed_at: snapshot["timestamp-ms"],
		files: results.flat(),
		list_bytes: list.length,
		manifests: manifests.map((manifest) => manifest.size),
		order: schema.fields.map((field) => field.name),
	};
}

/** A manifest list's summary of one partition field over a manifest's files. */
interface FieldSummary {
	contains_null: boolean;
	lower_bound?: Uint8Array | null;
	upper_bound?: Uint8Array | null;
}

/**
 * The arrivals a manifest's files can hold, from the list's summary of its
 * partitions: what lets a reader skip the manifest without opening it.
 */
function summaryRange(
	summaries: FieldSummary[] | null,
	spec: PartitionSpec | null,
	context: Context,
): ManifestSize["ingest"] {
	if (!summaries || !spec || !context.ingest) return null;
	const index = spec.fields.findIndex((f) => f["source-id"] === context.ingest?.id);
	const field = spec.fields[index];
	const summary = summaries[index];
	if (!field || !summary || summary.contains_null) return null;
	const value = (bytes: Uint8Array | null | undefined): number | null => {
		if (!(bytes instanceof Uint8Array)) return null;
		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
		if (bytes.length === 4) return view.getInt32(0, true);
		if (bytes.length === 8) return Number(view.getBigInt64(0, true));
		return null;
	};
	const low = value(summary.lower_bound);
	const high = value(summary.upper_bound);
	if (low === null || high === null) return null;
	const from = rangeOf(field.transform, low, context.ingest.per_ms);
	const to = rangeOf(field.transform, high, context.ingest.per_ms);
	return from && to ? { min: from.min, max: to.max } : null;
}

/** A timestamp column: its field id, and how many of its units make a millisecond. */
interface TimeField {
	id: number;
	per_ms: number;
}

interface Context {
	/** Every field id in the schema, nested ones included, to its top-level column's name. */
	names: Map<number, string>;
	ingest: TimeField | null;
	/** `timestamp`, where the table has one. */
	happened: TimeField | null;
	/** The other time columns, by name. */
	times: Map<string, TimeField>;
	/** `event`'s field id, where the table has it as a string. */
	event: number | null;
}

function contextOf(schema: TableSchema): Context {
	const names = new Map<number, string>();
	for (const field of schema.fields) {
		for (const id of idsIn(field.id, field.type)) names.set(id, field.name);
	}
	const time = (name: string): TimeField | null => {
		const field = schema.fields.find((f) => f.name === name);
		if (!field || !String(field.type).startsWith("timestamp")) return null;
		// Iceberg's timestamps are microseconds; the `_ns` types of format 3 are nanoseconds.
		return { id: field.id, per_ms: String(field.type).endsWith("_ns") ? 1_000_000 : 1000 };
	};
	const times = new Map<string, TimeField>();
	for (const field of schema.fields) {
		if (field.name === INGEST_COLUMN || field.name === HAPPENED_COLUMN) continue;
		const found = time(field.name);
		if (found) times.set(field.name, found);
	}
	const event = schema.fields.find((f) => f.name === NAME_COLUMN && f.type === "string");
	return {
		names,
		ingest: time(INGEST_COLUMN),
		happened: time(HAPPENED_COLUMN),
		times,
		event: event?.id ?? null,
	};
}

/** A field's id and the ids nested in it: a struct's fields, a list's element, a map's key and value. */
function idsIn(id: number, type: unknown): number[] {
	const ids = [id];
	if (typeof type !== "object" || type === null) return ids;
	const nested = type as {
		fields?: Array<{ id: number; type: unknown }>;
		"element-id"?: number;
		element?: unknown;
		"key-id"?: number;
		key?: unknown;
		"value-id"?: number;
		value?: unknown;
	};
	for (const field of nested.fields ?? []) ids.push(...idsIn(field.id, field.type));
	if (nested["element-id"] !== undefined) ids.push(...idsIn(nested["element-id"], nested.element));
	if (nested["key-id"] !== undefined) ids.push(...idsIn(nested["key-id"], nested.key));
	if (nested["value-id"] !== undefined) ids.push(...idsIn(nested["value-id"], nested.value));
	return ids;
}

function specOf(metadata: TableMetadata, id: number | undefined): PartitionSpec | null {
	const specs = metadata["partition-specs"];
	return specs.find((spec) => spec["spec-id"] === (id ?? metadata["default-spec-id"])) ?? null;
}

type Entry = {
	status: number;
	data_file: {
		content?: number;
		partition?: Record<string, unknown> | null;
		record_count: bigint | number;
		file_size_in_bytes: bigint | number;
		column_sizes?: unknown;
		lower_bounds?: unknown;
		upper_bounds?: unknown;
		split_offsets?: unknown[] | null;
	};
};

/** A manifest's live files. Entries marked deleted are gone from the snapshot. */
async function summarize(
	bytes: Uint8Array,
	spec: PartitionSpec | null,
	context: Context,
): Promise<DataFile[]> {
	const manifest = await readContainer(bytes);
	const files: DataFile[] = [];
	for (const record of manifest.records) {
		const entry = record as unknown as Entry;
		if (entry.status === 2) continue;
		const file = entry.data_file;
		const content = file.content ?? 0;
		if (content !== 0 && content !== 1 && content !== 2) continue;
		const columns: Record<string, number> = {};
		for (const [id, size] of pairs(file.column_sizes)) {
			const name = context.names.get(id) ?? `#${id}`;
			columns[name] = (columns[name] ?? 0) + Number(size as bigint | number);
		}
		const bounds: Record<string, { min: number; max: number }> = {};
		for (const [name, field] of context.times) {
			const found = boundsOf(file, field);
			if (found) bounds[name] = found;
		}
		const names = context.event === null ? null : namesOf(file, context.event);
		files.push({
			content,
			file_size: Number(file.file_size_in_bytes),
			record_count: Number(file.record_count),
			ingest:
				boundsOf(file, context.ingest) ?? partitionRange(file.partition ?? null, spec, context),
			...(context.happened ? { happened: boundsOf(file, context.happened) } : {}),
			...(Object.keys(bounds).length ? { bounds } : {}),
			...(names ? { names } : {}),
			row_groups: Array.isArray(file.split_offsets) ? Math.max(1, file.split_offsets.length) : 1,
			columns,
		});
	}
	return files;
}

/**
 * The key-value pairs of an Iceberg map. Maps whose keys are not strings —
 * every one a manifest has — are written as arrays of `{key, value}` records;
 * a plain Avro map is read too.
 */
function pairs(value: unknown): Array<[number, unknown]> {
	if (Array.isArray(value)) {
		return value.map((pair) => {
			const { key, value: v } = pair as { key: number; value: unknown };
			return [Number(key), v];
		});
	}
	if (value !== null && typeof value === "object" && !(value instanceof Uint8Array)) {
		return Object.entries(value).map(([key, v]) => [Number(key), v]);
	}
	return [];
}

/** A timestamp column's bounds in the file, from Iceberg's single-value encoding: a little-endian long. */
function boundsOf(file: Entry["data_file"], field: TimeField | null): DataFile["ingest"] {
	if (!field) return null;
	const { id, per_ms } = field;
	const at = (bounds: unknown): number | null => {
		const bytes = pairs(bounds).find(([key]) => key === id)?.[1];
		if (!(bytes instanceof Uint8Array) || bytes.length !== 8) return null;
		const units = new DataView(bytes.buffer, bytes.byteOffset, 8).getBigInt64(0, true);
		// Floored, both ends: against windows in whole milliseconds, a bound
		// floored to one compares exactly as the bound itself would.
		const ms = units / BigInt(per_ms);
		return Number(units < 0n && units % BigInt(per_ms) !== 0n ? ms - 1n : ms);
	};
	const min = at(file.lower_bounds);
	const max = at(file.upper_bounds);
	return min === null || max === null ? null : { min, max };
}

/**
 * A string column's bounds in the file: UTF-8, and truncated as Iceberg
 * truncates them — the lower a prefix of the least, the upper past the
 * greatest — so they still hold every value in it.
 */
function namesOf(file: Entry["data_file"], id: number): DataFile["names"] {
	const at = (bounds: unknown): string | null => {
		const bytes = pairs(bounds).find(([key]) => key === id)?.[1];
		return bytes instanceof Uint8Array ? UTF8.decode(bytes) : null;
	};
	const min = at(file.lower_bounds);
	const max = at(file.upper_bounds);
	return min === null || max === null ? null : { min, max };
}

const UTF8 = new TextDecoder();

/**
 * The arrivals a partition can hold, when the file does not carry bounds of
 * its own: an equality delete file, as `commitEqualityDeletes` writes one,
 * has none, and belongs to one day's partition.
 */
function partitionRange(
	partition: Record<string, unknown> | null,
	spec: PartitionSpec | null,
	context: Context,
): DataFile["ingest"] {
	if (!partition || !spec || !context.ingest) return null;
	const field = spec.fields.find((f) => f["source-id"] === context.ingest?.id);
	if (!field) return null;
	const raw = partition[field.name];
	if (raw === null || raw === undefined) return null;
	return rangeOf(field.transform, Number(raw), context.ingest.per_ms);
}

/** The arrivals one partition value of `__ingest_ts` stands for, epoch ms, inclusive. */
function rangeOf(transform: string, value: number, per_ms: number): DataFile["ingest"] {
	switch (transform) {
		case "day":
			return { min: value * DAY_MS, max: (value + 1) * DAY_MS - 1 };
		case "hour":
			return { min: value * HOUR_MS, max: (value + 1) * HOUR_MS - 1 };
		case "month":
			return { min: Date.UTC(1970, value, 1), max: Date.UTC(1970, value + 1, 1) - 1 };
		case "year":
			return { min: Date.UTC(1970 + value, 0, 1), max: Date.UTC(1971 + value, 0, 1) - 1 };
		case "identity": {
			const ms = Math.floor(value / per_ms);
			return { min: ms, max: ms };
		}
		default:
			return null;
	}
}

async function fromCache(cache: Cache | undefined, key: string): Promise<DataFile[] | null> {
	if (!cache) return null;
	try {
		const hit = await cache.match(cacheUrl(key));
		return hit ? ((await hit.json()) as DataFile[]) : null;
	} catch (error) {
		// A cache that fails is a cache that missed: the manifest is read instead.
		console.error("could not read a manifest summary from the cache", error);
		return null;
	}
}

async function toCache(cache: Cache | undefined, key: string, files: DataFile[]): Promise<void> {
	if (!cache) return;
	try {
		await cache.put(
			cacheUrl(key),
			new Response(JSON.stringify(files), {
				headers: {
					"content-type": "application/json",
					"cache-control": `max-age=${CACHE_MAX_AGE_SECONDS}`,
				},
			}),
		);
	} catch (error) {
		console.error("could not keep a manifest summary in the cache", error);
	}
}

function cacheUrl(key: string): string {
	return `${CACHE_ORIGIN}/${encodeURIComponent(key)}`;
}

/** A table's files, as another isolate in this location read them, while they are fresh. */
async function tableFromCache(
	cache: Cache | undefined,
	key: string,
	now: number,
	ttl: number,
): Promise<{ at: number; files: TableFiles } | null> {
	if (!cache) return null;
	try {
		const hit = await cache.match(cacheUrl(`table/${key}`));
		if (!hit) return null;
		const kept = (await hit.json()) as { at: number; files: TableFiles };
		return now - kept.at < ttl ? kept : null;
	} catch (error) {
		console.error("could not read a table's files from the cache", error);
		return null;
	}
}

async function tableToCache(
	cache: Cache | undefined,
	key: string,
	at: number,
	ttl: number,
	files: TableFiles,
): Promise<void> {
	if (!cache) return;
	try {
		await cache.put(
			cacheUrl(`table/${key}`),
			new Response(JSON.stringify({ at, files }), {
				headers: {
					"content-type": "application/json",
					"cache-control": `max-age=${Math.max(1, Math.floor(ttl / 1000))}`,
				},
			}),
		);
	} catch (error) {
		console.error("could not keep a table's files in the cache", error);
	}
}

/** `task` over every item, at most `limit` at once, results in order. */
async function bounded<T, R>(
	items: readonly T[],
	limit: number,
	task: (item: T) => Promise<R>,
): Promise<R[]> {
	const results: R[] = [];
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const index = next++;
			results[index] = await task(items[index] as T);
		}
	};
	await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
	return results;
}
