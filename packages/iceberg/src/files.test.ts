/**
 * Reading a table's files from its manifests, against manifests written in
 * Iceberg's own format-version 2 schema — the one R2 Data Catalog's are in.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { writeContainer } from "./avro.ts";
import { RestCatalog } from "./catalog.ts";
import { FilesMemory, readTableFiles, tableFiles } from "./files.ts";
import { MANIFEST_FILE_SCHEMA, manifestEntrySchema } from "./manifest.ts";
import type { TableMetadata } from "./metadata.ts";
import { emptyTable, MemoryCatalog, MemoryStore } from "./testing.ts";

const LOCATION = "s3://bucket/__r2_data_catalog/ns/events";
const DAY_MS = 86_400_000;
/** 2026-09-25, as the `day` transform numbers it. */
const DAY = 20_721;
const at = (hour: number) => DAY * DAY_MS + hour * 3_600_000;

const UTF8 = new TextEncoder();

/** A long as Iceberg's single-value encoding writes a bound: little-endian. */
function micros(ms: number): Uint8Array {
	const out = new Uint8Array(8);
	new DataView(out.buffer).setBigInt64(0, BigInt(ms) * 1000n, true);
	return out;
}

function base(): TableMetadata {
	const table = emptyTable(LOCATION, [
		{ id: 2, name: "event", type: "string" },
		{ id: 3, name: "properties", type: "string" },
	]);
	const schema = table.schemas[0] as TableMetadata["schemas"][number];
	// A struct, so its nested field's bytes are counted as the column's.
	schema.fields.push({
		id: 4,
		name: "context",
		required: false,
		type: {
			type: "struct",
			fields: [{ id: 5, name: "locale", required: false, type: "string" }],
		},
	});
	return table;
}

interface FileSpec {
	status?: number;
	content?: number;
	size: number;
	rows: number;
	day?: number;
	sizes?: Record<number, number>;
	bounds?: [number, number];
	/** Bounds of a `timestamp` column, field 6, in a table that has one. */
	happened?: [number, number];
	/** Bounds of a `slice` column, field 7, in a table that has one. */
	slice?: [number, number];
	/** Bounds of `event`, field 2. */
	names?: [string, string];
	/** Its row groups' offsets. */
	splits?: number[];
}

function manifest(metadata: TableMetadata, files: FileSpec[]): Uint8Array {
	const spec = metadata["partition-specs"][0] as TableMetadata["partition-specs"][number];
	const schema = metadata.schemas[0] as TableMetadata["schemas"][number];
	const pairs = (entries: Array<[number, bigint | Uint8Array]>) =>
		entries.map(([key, value]) => ({ key, value }));
	return writeContainer(
		manifestEntrySchema(spec, schema),
		files.map((file, index) => ({
			status: file.status ?? 1,
			snapshot_id: 1n,
			sequence_number: null,
			file_sequence_number: null,
			data_file: {
				content: file.content ?? 0,
				file_path: `${LOCATION}/data/${index}.parquet`,
				file_format: "PARQUET",
				partition: { __ingest_ts_day: file.day ?? DAY },
				record_count: BigInt(file.rows),
				file_size_in_bytes: BigInt(file.size),
				column_sizes: file.sizes
					? pairs(Object.entries(file.sizes).map(([id, n]) => [Number(id), BigInt(n)]))
					: null,
				value_counts: null,
				null_value_counts: null,
				nan_value_counts: null,
				lower_bounds: file.bounds
					? pairs([
							[1, micros(file.bounds[0])],
							...(file.happened ? [[6, micros(file.happened[0])] as [number, Uint8Array]] : []),
							...(file.slice ? [[7, micros(file.slice[0])] as [number, Uint8Array]] : []),
							...(file.names ? [[2, UTF8.encode(file.names[0])] as [number, Uint8Array]] : []),
						])
					: null,
				upper_bounds: file.bounds
					? pairs([
							[1, micros(file.bounds[1])],
							...(file.happened ? [[6, micros(file.happened[1])] as [number, Uint8Array]] : []),
							...(file.slice ? [[7, micros(file.slice[1])] as [number, Uint8Array]] : []),
							...(file.names ? [[2, UTF8.encode(file.names[1])] as [number, Uint8Array]] : []),
						])
					: null,
				key_metadata: null,
				split_offsets: file.splits ? file.splits.map((offset) => BigInt(offset)) : null,
				equality_ids: file.content === 2 ? [3] : null,
				sort_order_id: null,
				referenced_data_file: null,
			},
		})),
		{ "format-version": "2", content: (files[0]?.content ?? 0) === 0 ? "data" : "deletes" },
	);
}

/** A partition bound as the manifest list summarizes one: the `day` transform's int, little-endian. */
function day(value: number): Uint8Array {
	const out = new Uint8Array(4);
	new DataView(out.buffer).setInt32(0, value, true);
	return out;
}

function manifestList(
	paths: string[],
	summaries: Record<string, [number, number]> = {},
	store?: MemoryStore,
): Uint8Array {
	return writeContainer(
		MANIFEST_FILE_SCHEMA,
		paths.map((path) => ({
			manifest_path: path,
			manifest_length: BigInt(store?.objects.get(path)?.length ?? 1),
			partition_spec_id: 0,
			content: 0,
			sequence_number: 1n,
			min_sequence_number: 1n,
			added_snapshot_id: 1n,
			added_files_count: 1,
			existing_files_count: 0,
			deleted_files_count: 0,
			added_rows_count: 0n,
			existing_rows_count: 0n,
			deleted_rows_count: 0n,
			partitions: summaries[path]
				? [
						{
							contains_null: false,
							contains_nan: false,
							lower_bound: day((summaries[path] as [number, number])[0]),
							upper_bound: day((summaries[path] as [number, number])[1]),
						},
					]
				: null,
			key_metadata: null,
		})),
	);
}

/** Puts a snapshot whose list names these manifests at the head of `events`. */
function snapshot(
	catalog: MemoryCatalog,
	id: bigint,
	manifests: Record<string, Uint8Array>,
	summaries: Record<string, [number, number]> = {},
) {
	for (const [path, bytes] of Object.entries(manifests)) catalog.store.objects.set(path, bytes);
	const list = `${LOCATION}/metadata/snap-${id}.avro`;
	catalog.store.objects.set(list, manifestList(Object.keys(manifests), summaries, catalog.store));
	const metadata = catalog.tables.get("events") as TableMetadata;
	catalog.tables.set("events", {
		...metadata,
		snapshots: [
			...(metadata.snapshots ?? []),
			{ "snapshot-id": id, "timestamp-ms": 1, "manifest-list": list, summary: {} },
		],
		refs: { main: { "snapshot-id": id, type: "branch" } },
	});
}

/** An object store that counts what it is asked for. */
class CountingStore extends MemoryStore {
	readonly gets: string[] = [];
	override async get(location: string): Promise<Uint8Array | null> {
		this.gets.push(location);
		return super.get(location);
	}
}

/** The Cache API, as far as this uses it. */
class FakeCache {
	readonly entries = new Map<string, string>();
	async match(request: RequestInfo | URL): Promise<Response | undefined> {
		const text = this.entries.get(String(request));
		return text === undefined ? undefined : new Response(text);
	}
	async put(request: RequestInfo | URL, response: Response): Promise<void> {
		this.entries.set(String(request), await response.text());
	}
}

let store: CountingStore;
let fake: MemoryCatalog;
let catalog: RestCatalog;
let fetches: number;

beforeEach(() => {
	store = new CountingStore();
	fake = new MemoryCatalog({ events: base() }, store);
	fetches = 0;
	catalog = new RestCatalog({
		endpoint: "https://catalog.example/acct/bucket",
		warehouse: "acct_bucket",
		token: "t",
		fetch: async (input, init) => {
			fetches++;
			return fake.fetch(input, init);
		},
	});
});

const DATA: FileSpec = {
	size: 10_000,
	rows: 100,
	sizes: { 1: 100, 2: 300, 3: 5_000, 5: 700 },
	bounds: [at(11), at(12) - 1],
};

describe("a table's files", () => {
	it("are every live one, with each column's bytes by name and the arrivals it holds", async () => {
		const metadata = fake.tables.get("events") as TableMetadata;
		snapshot(fake, 7n, {
			[`${LOCATION}/metadata/m1.avro`]: manifest(metadata, [
				DATA,
				{ ...DATA, status: 2 },
				{ status: 0, size: 2_000, rows: 10, sizes: { 1: 10 }, bounds: [at(13), at(13) + 500] },
			]),
			[`${LOCATION}/metadata/m2.avro`]: manifest(metadata, [
				{ content: 2, size: 900, rows: 3, day: DAY - 1 },
			]),
		});
		const files = await readTableFiles(catalog, store, "ns", "events", {
			memory: new FilesMemory(),
		});
		expect(files.snapshot_id).toBe("7");
		expect(files.files).toEqual([
			{
				content: 0,
				file_size: 10_000,
				record_count: 100,
				ingest: { min: at(11), max: at(12) - 1 },
				row_groups: 1,
				// `context.locale` is field 5, counted as `context`.
				columns: { __ingest_ts: 100, event: 300, properties: 5_000, context: 700 },
			},
			{
				content: 0,
				file_size: 2_000,
				record_count: 10,
				ingest: { min: at(13), max: at(13) + 500 },
				row_groups: 1,
				columns: { __ingest_ts: 10 },
			},
			// An equality delete carries no bounds: its partition's day stands in.
			{
				content: 2,
				file_size: 900,
				record_count: 3,
				ingest: { min: (DAY - 1) * DAY_MS, max: DAY * DAY_MS - 1 },
				row_groups: 1,
				columns: {},
			},
		]);
		// And the table's columns, in the order its files store them.
		expect(files.order).toEqual(["__ingest_ts", "event", "properties", "context"]);
	});

	it("say their row groups, their events' names, and their other time columns' bounds", async () => {
		const metadata = fake.tables.get("events") as TableMetadata;
		const schema = metadata.schemas[0] as TableMetadata["schemas"][number];
		schema.fields.push({ id: 7, name: "slice", required: true, type: "timestamp" });
		snapshot(fake, 7n, {
			[`${LOCATION}/metadata/m1.avro`]: manifest(metadata, [
				{
					...DATA,
					splits: [4, 4_000, 8_000],
					names: ["$autocapture", "form_submitted"],
					slice: [at(1), at(2)],
				},
			]),
		});
		const files = await readTableFiles(catalog, store, "ns", "events", {
			memory: new FilesMemory(),
		});
		expect(files.files[0]).toMatchObject({
			row_groups: 3,
			names: { min: "$autocapture", max: "form_submitted" },
			bounds: { slice: { min: at(1), max: at(2) } },
		});
	});

	it("say when their rows happened, in a table with a `timestamp`", async () => {
		const metadata = fake.tables.get("events") as TableMetadata;
		const schema = metadata.schemas[0] as TableMetadata["schemas"][number];
		schema.fields.push({ id: 6, name: "timestamp", required: true, type: "timestamp" });
		snapshot(fake, 7n, {
			[`${LOCATION}/metadata/m1.avro`]: manifest(metadata, [
				{ ...DATA, happened: [at(2), at(9)] },
				{ ...DATA, size: 500 },
			]),
		});
		const files = await readTableFiles(catalog, store, "ns", "events", {
			memory: new FilesMemory(),
		});
		expect(files.files.map((file) => file.happened)).toEqual([
			{ min: at(2), max: at(9) },
			// Not in the file's bounds: unknown, so nothing rules it out.
			null,
		]);
	});

	it("come with the list's size, and each manifest's with the days its summary says it holds", async () => {
		const metadata = fake.tables.get("events") as TableMetadata;
		const m1 = `${LOCATION}/metadata/m1.avro`;
		const m2 = `${LOCATION}/metadata/m2.avro`;
		snapshot(
			fake,
			7n,
			{ [m1]: manifest(metadata, [DATA]), [m2]: manifest(metadata, [DATA]) },
			{ [m1]: [DAY - 2, DAY] },
		);
		const files = await readTableFiles(catalog, store, "ns", "events", {
			memory: new FilesMemory(),
		});
		const list = store.objects.get(`${LOCATION}/metadata/snap-7.avro`) as Uint8Array;
		expect(files.list_bytes).toBe(list.length);
		expect(files.manifests).toEqual([
			{
				bytes: (store.objects.get(m1) as Uint8Array).length,
				ingest: { min: (DAY - 2) * DAY_MS, max: (DAY + 1) * DAY_MS - 1 },
			},
			// No summary: nothing rules it out.
			{ bytes: (store.objects.get(m2) as Uint8Array).length, ingest: null },
		]);
	});

	it("are none for a table never written", async () => {
		expect(await readTableFiles(catalog, store, "ns", "events")).toEqual({
			snapshot_id: null,
			files: [],
			list_bytes: 0,
			manifests: [],
		});
	});

	it("read each manifest once, however many snapshots name it", async () => {
		const metadata = fake.tables.get("events") as TableMetadata;
		const m1 = `${LOCATION}/metadata/m1.avro`;
		const m2 = `${LOCATION}/metadata/m2.avro`;
		const memory = new FilesMemory();
		snapshot(fake, 7n, { [m1]: manifest(metadata, [DATA]) });
		await readTableFiles(catalog, store, "ns", "events", { memory });
		snapshot(fake, 8n, { [m1]: manifest(metadata, [DATA]), [m2]: manifest(metadata, [DATA]) });
		store.gets.length = 0;
		const files = await readTableFiles(catalog, store, "ns", "events", { memory });
		expect(files.files).toHaveLength(2);
		expect(store.gets.filter((path) => path.endsWith("m1.avro"))).toEqual([]);
		expect(store.gets.filter((path) => path.endsWith("m2.avro"))).toHaveLength(1);
	});

	it("come from the location's cache when another isolate read them", async () => {
		const metadata = fake.tables.get("events") as TableMetadata;
		snapshot(fake, 7n, { [`${LOCATION}/metadata/m1.avro`]: manifest(metadata, [DATA]) });
		const cache = new FakeCache() as unknown as Cache;
		const first = await readTableFiles(catalog, store, "ns", "events", {
			memory: new FilesMemory(),
			cache,
		});
		store.gets.length = 0;
		const second = await readTableFiles(catalog, store, "ns", "events", {
			memory: new FilesMemory(),
			cache,
		});
		expect(second).toEqual(first);
		expect(store.gets.filter((path) => path.endsWith("m1.avro"))).toEqual([]);
	});
});

describe("kept for a while", () => {
	it("asks the catalog again only after `ttl_ms`, and rereads nothing when the snapshot has not moved", async () => {
		const metadata = fake.tables.get("events") as TableMetadata;
		snapshot(fake, 7n, { [`${LOCATION}/metadata/m1.avro`]: manifest(metadata, [DATA]) });
		let now = 0;
		const files = tableFiles({
			catalog,
			store,
			namespace: "ns",
			memory: new FilesMemory(),
			ttl_ms: 60_000,
			now: () => now,
		});
		const first = await files("events");
		const loads = fetches;
		now = 59_999;
		expect(await files("events")).toBe(first);
		expect(fetches).toBe(loads);
		now = 60_000;
		store.gets.length = 0;
		expect(await files("events")).toBe(first);
		expect(fetches).toBeGreaterThan(loads);
		expect(store.gets).toEqual([]);
	});

	it("are shared by every isolate in the location for `ttl_ms`, so only one asks the catalog", async () => {
		const metadata = fake.tables.get("events") as TableMetadata;
		snapshot(fake, 7n, { [`${LOCATION}/metadata/m1.avro`]: manifest(metadata, [DATA]) });
		const cache = new FakeCache() as unknown as Cache;
		let now = 1_000;
		const isolate = () =>
			tableFiles({
				catalog,
				store,
				namespace: "ns",
				cache,
				memory: new FilesMemory(),
				ttl_ms: 60_000,
				now: () => now,
			});
		const first = await isolate()("events");
		const loads = fetches;
		now = 30_000;
		expect(await isolate()("events")).toEqual(first);
		expect(fetches).toBe(loads);
		// Past the minute, the next isolate asks again.
		now = 61_000;
		await isolate()("events");
		expect(fetches).toBeGreaterThan(loads);
	});

	it("reads a new snapshot's files, and shares one read between concurrent asks", async () => {
		const metadata = fake.tables.get("events") as TableMetadata;
		snapshot(fake, 7n, { [`${LOCATION}/metadata/m1.avro`]: manifest(metadata, [DATA]) });
		let now = 0;
		const files = tableFiles({
			catalog,
			store,
			namespace: "ns",
			memory: new FilesMemory(),
			now: () => now,
		});
		await files("events");
		snapshot(fake, 8n, {
			[`${LOCATION}/metadata/m1.avro`]: manifest(metadata, [DATA]),
			[`${LOCATION}/metadata/m2.avro`]: manifest(metadata, [DATA]),
		});
		now = 120_000;
		const loads = fetches;
		const [a, b] = await Promise.all([files("events"), files("events")]);
		expect(a).toBe(b);
		expect(a.snapshot_id).toBe("8");
		expect(a.files).toHaveLength(2);
		expect(fetches - loads).toBe(1);
	});

	it("reads itself where another request's read never finishes", async () => {
		const metadata = fake.tables.get("events") as TableMetadata;
		snapshot(fake, 7n, { [`${LOCATION}/metadata/m1.avro`]: manifest(metadata, [DATA]) });
		const memory = new FilesMemory();
		// A read whose request ended: it never settles.
		const stranded = new Promise<never>(() => {});
		memory.loading.set("ns.events", stranded);
		const files = tableFiles({ catalog, store, namespace: "ns", memory });
		vi.useFakeTimers();
		try {
			const asked = files("events");
			await vi.advanceTimersByTimeAsync(15_000);
			expect((await asked).snapshot_id).toBe("7");
			expect(memory.loading.has("ns.events")).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});

	it("answers with the last files read when the catalog fails, and asks again next time", async () => {
		const metadata = fake.tables.get("events") as TableMetadata;
		snapshot(fake, 7n, { [`${LOCATION}/metadata/m1.avro`]: manifest(metadata, [DATA]) });
		let now = 0;
		const files = tableFiles({
			catalog,
			store,
			namespace: "ns",
			memory: new FilesMemory(),
			now: () => now,
		});
		const first = await files("events");
		fake.failing.set("events", 503);
		now = 120_000;
		expect(await files("events")).toBe(first);
		const loads = fetches;
		await files("events");
		expect(fetches).toBeGreaterThan(loads);
	});

	it("fails when there is nothing read before to fall back on", async () => {
		fake.failing.set("events", 503);
		const files = tableFiles({ catalog, store, namespace: "ns", memory: new FilesMemory() });
		await expect(files("events")).rejects.toThrow(/503/);
	});
});
