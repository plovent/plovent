/**
 * The commit, against a catalog that behaves like a REST catalog should:
 * requirements checked, updates applied, and — on cue — another writer
 * committing first, or an answer lost after the commit went through.
 *
 * The parent snapshot's manifest list is a real one, from R2 Data Catalog.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { readContainer } from "./avro.ts";
import { CatalogError, COMMIT_BACKOFF_MS, RestCatalog } from "./catalog.ts";
import { commitEqualityDeletes } from "./deletes.ts";
import type { TableMetadata } from "./metadata.ts";
import { MemoryCatalog, MemoryStore } from "./testing.ts";

const LOCATION = "s3://plovent-test/__r2_data_catalog/ns/events";
const PARENT = 3271760341381217680n;
const PARENT_LIST = `${LOCATION}/metadata/snap-${PARENT}-1-parent.avro`;
const fixture = new Uint8Array(
	readFileSync(join(import.meta.dirname, "fixtures/manifest-list.avro")),
);

function tableMetadata(summary: Record<string, string> = {}): TableMetadata {
	return {
		"format-version": 2,
		"table-uuid": "01a0c559-8c1c-7ce0-825f-5d51f2c1e98e",
		location: LOCATION,
		"last-sequence-number": 28,
		"current-snapshot-id": PARENT,
		refs: { main: { "snapshot-id": PARENT, type: "branch" } },
		snapshots: [
			{
				"snapshot-id": PARENT,
				"sequence-number": 28,
				"timestamp-ms": 1_790_167_091_497,
				"manifest-list": PARENT_LIST,
				summary: {
					operation: "replace",
					"total-records": "1012527",
					"total-data-files": "4",
					"total-delete-files": "1",
					"total-equality-deletes": "0",
					...summary,
				},
			},
		],
		"current-schema-id": 0,
		schemas: [
			{
				"schema-id": 0,
				type: "struct",
				fields: [
					{ id: 1, name: "__ingest_ts", required: true, type: "timestamp" },
					{ id: 8, name: "person_id", required: true, type: "string" },
					{ id: 12, name: "count", required: true, type: "long" },
				],
			},
		],
		"default-spec-id": 0,
		"partition-specs": [
			{
				"spec-id": 0,
				fields: [{ name: "__ingest_ts_day", transform: "day", "source-id": 1, "field-id": 1000 }],
			},
		],
	};
}

let store: MemoryStore;
let memory: MemoryCatalog;
let catalog: RestCatalog;

/** The one table these tests commit to, as the fake catalog holds it now. */
const fake = {
	get metadata() {
		return memory.tables.get("events") as TableMetadata;
	},
	set metadata(value: TableMetadata) {
		memory.tables.set("events", value);
	},
	current: () => memory.current("events") as NonNullable<ReturnType<MemoryCatalog["current"]>>,
	get commits() {
		return memory.commits.get("events") ?? 0;
	},
};

beforeEach(() => {
	store = new MemoryStore();
	store.objects.set(PARENT_LIST, fixture);
	memory = new MemoryCatalog({ events: tableMetadata() }, store);
	catalog = new RestCatalog({
		endpoint: "https://catalog.example/acct/bucket",
		warehouse: "acct_bucket",
		token: "t",
		fetch: memory.fetch,
	});
});

const ERASED = ["932979b4-65c3-4424-8467-0b66ec27bc22", "0192f3a1-5b2c-7d3e-8f40-a1b2c3d4e5f6"];
const TWO_DAYS = [
	{ partition: { __ingest_ts_day: 20717 }, column: "person_id", values: ERASED },
	{ partition: { __ingest_ts_day: 20719 }, column: "person_id", values: [ERASED[0] as string] },
];

async function commit(extra: Partial<Parameters<typeof commitEqualityDeletes>[0]> = {}) {
	return commitEqualityDeletes({
		catalog,
		store,
		namespace: "plovent",
		table: "events",
		deletes: TWO_DAYS,
		now: () => 1_790_200_000_000,
		...extra,
	});
}

describe("committing equality deletes", () => {
	it("adds one snapshot, on the current one, at the next sequence number", async () => {
		const result = await commit();
		expect(result).toMatchObject({ sequence_number: 29, delete_files: 2, values: 3, attempts: 1 });
		const head = fake.current();
		expect(head["snapshot-id"]).toBe(result?.snapshot_id);
		expect(head["parent-snapshot-id"]).toBe(PARENT);
		expect(head.summary).toMatchObject({
			operation: "delete",
			"added-equality-delete-files": "2",
			"added-equality-deletes": "3",
			"changed-partition-count": "2",
			"total-delete-files": "3",
			"total-equality-deletes": "3",
			"total-records": "1012527",
		});
	});

	it("lists the new manifest first, then every manifest the table had, unchanged", async () => {
		await commit();
		const list = await readContainer(
			store.objects.get(fake.current()["manifest-list"]) as Uint8Array,
		);
		const parent = await readContainer(fixture);
		expect(list.records.slice(1)).toEqual(parent.records);
		expect(list.metadata).toMatchObject({
			"parent-snapshot-id": String(PARENT),
			"sequence-number": "29",
			"format-version": "2",
		});
		expect(list.records[0]).toMatchObject({
			content: 1,
			sequence_number: 29n,
			min_sequence_number: 29n,
			added_files_count: 2,
			added_rows_count: 3n,
		});
		// Bounds over the two days, as 4-byte little-endian ints: readers skip a
		// manifest whose bounds exclude the partition they scan.
		const [bounds] = (
			list.records[0] as { partitions: Array<{ lower_bound: Uint8Array; upper_bound: Uint8Array }> }
		).partitions;
		expect(new DataView(bounds?.lower_bound.buffer as ArrayBuffer).getInt32(0, true)).toBe(20717);
		expect(new DataView(bounds?.upper_bound.buffer as ArrayBuffer).getInt32(0, true)).toBe(20719);
	});

	it("writes a delete manifest Iceberg reads as equality deletes on the column's field id", async () => {
		await commit();
		const list = await readContainer(
			store.objects.get(fake.current()["manifest-list"]) as Uint8Array,
		);
		const path = (list.records[0] as { manifest_path: string }).manifest_path;
		const manifest = await readContainer(store.objects.get(path) as Uint8Array);
		expect(manifest.metadata).toMatchObject({
			content: "deletes",
			"partition-spec-id": "0",
			"format-version": "2",
		});
		expect(manifest.records).toHaveLength(2);
		expect(manifest.records[0]).toMatchObject({
			status: 1,
			snapshot_id: fake.current()["snapshot-id"],
			sequence_number: null,
			data_file: {
				content: 2,
				file_format: "PARQUET",
				partition: { __ingest_ts_day: 20717 },
				record_count: 2n,
				equality_ids: [8],
			},
		});
		const file = (
			manifest.records[0] as { data_file: { file_path: string; file_size_in_bytes: bigint } }
		).data_file;
		expect(file.file_path).toMatch(
			/\/data\/__ingest_ts_day=2026-09-21\/[0-9a-f-]+-0-deletes\.parquet$/,
		);
		expect(BigInt(store.objects.get(file.file_path)?.length ?? 0)).toBe(file.file_size_in_bytes);
	});

	it("calls the global fetch as workerd requires: as a function, not a method", async () => {
		const original = globalThis.fetch;
		// workerd's own check, which Node does not make.
		globalThis.fetch = function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
			if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
			return memory.fetch(input, init);
		} as typeof fetch;
		try {
			const plain = new RestCatalog({
				endpoint: "https://catalog.example/acct/bucket",
				warehouse: "w",
				token: "t",
			});
			await expect(
				commitEqualityDeletes({
					catalog: plain,
					store,
					namespace: "plovent",
					table: "events",
					deletes: TWO_DAYS,
				}),
			).resolves.toMatchObject({ attempts: 1 });
		} finally {
			globalThis.fetch = original;
		}
	});

	// plovent-test, 2026-11-03: four recordings deleted at once, a commit each to
	// session_replay_events; R2 Data Catalog answered some "429 Rate limit
	// exceeded: too many commits to this table or view", having done nothing.
	it("sends a commit refused as one too many again, after a wait, and gives up in the end", async () => {
		const throttled = (times: number) => {
			let left = times;
			return (input: RequestInfo | URL, init?: RequestInit) => {
				if (init?.method === "POST" && String(input).includes("/tables/events") && left-- > 0)
					return Promise.resolve(
						Response.json(
							{
								error: {
									message: "Rate limit exceeded: too many commits to this table or view",
									type: "TooManyRequestsException",
									code: 429,
								},
							},
							{ status: 429 },
						),
					);
				return memory.fetch(input, init);
			};
		};
		const waited: number[] = [];
		const wait = async (ms: number) => void waited.push(ms);
		const options = {
			endpoint: "https://catalog.example/acct/bucket",
			warehouse: "w",
			token: "t",
			wait,
		};
		const twice = new RestCatalog({ ...options, fetch: throttled(2) });
		await expect(commit({ catalog: twice })).resolves.toMatchObject({ attempts: 1 });
		expect(waited).toEqual(COMMIT_BACKOFF_MS.slice(0, 2));
		expect(fake.commits).toBe(1);

		waited.length = 0;
		const always = new RestCatalog({ ...options, fetch: throttled(Number.POSITIVE_INFINITY) });
		const refused = await commit({ catalog: always }).catch((error: unknown) => error);
		expect(refused).toBeInstanceOf(CatalogError);
		expect(refused).toMatchObject({ status: 429 });
		expect(waited).toEqual(COMMIT_BACKOFF_MS);
		expect(fake.commits).toBe(1);
	});

	it("never hands back the credentials the catalog vends with a table", async () => {
		const loaded = await catalog.loadTable("plovent", "events");
		expect(JSON.stringify(loaded, (_, v) => (typeof v === "bigint" ? String(v) : v))).not.toContain(
			"SECRET",
		);
	});

	it("does nothing, and writes nothing, when there is nothing to delete", async () => {
		expect(
			await commit({
				deletes: [{ partition: { __ingest_ts_day: 20717 }, column: "person_id", values: [] }],
			}),
		).toBeNull();
		expect(store.objects.size).toBe(1);
		expect(fake.commits).toBe(0);
	});

	it("refuses a column the table does not have as a string, and leaves nothing behind", async () => {
		await expect(
			commit({
				deletes: [{ partition: { __ingest_ts_day: 20717 }, column: "count", values: ["1"] }],
			}),
		).rejects.toThrow(/no string column count/);
		expect(store.under(`${LOCATION}/data`)).toEqual([]);
	});

	it("leaves out a parent's total that is not a count", async () => {
		fake.metadata = tableMetadata({ "total-data-files": "18446744073709551613" });
		await commit();
		expect(fake.current().summary["total-data-files"]).toBeUndefined();
		expect(fake.current().summary["total-delete-files"]).toBe("3");
	});
});

describe("when something else commits first", () => {
	it("rebuilds on the new snapshot, keeping what the other writer added", async () => {
		memory.before.push(() => memory.appendElsewhere("events"));
		const result = await commit();
		expect(result).toMatchObject({ attempts: 2, sequence_number: 30 });
		expect(fake.current()["parent-snapshot-id"]).toBe(1_001n);
		// The first attempt's list was never committed, and is gone.
		expect(store.under(`${LOCATION}/metadata/snap-${result?.snapshot_id}-1-`)).toEqual([]);
	});

	it("gives up after its attempts, and removes everything it wrote", async () => {
		for (let i = 0; i < 3; i++) memory.before.push(() => memory.appendElsewhere("events"));
		await expect(commit({ attempts: 3 })).rejects.toThrow(
			/did not take the commit in 3 attempts: .*branch main has changed/,
		);
		expect(store.under(`${LOCATION}/data`)).toEqual([]);
		expect(
			store
				.under(`${LOCATION}/metadata`)
				.filter((k) => !k.includes("other") && !k.includes("parent")),
		).toEqual([]);
	});
});

describe("when an answer is lost", () => {
	it("finds its own commit in the table and does not add the deletes twice", async () => {
		memory.loseAnswers = 1;
		const result = await commit();
		expect(fake.commits).toBe(1);
		expect(result).toMatchObject({ attempts: 1, sequence_number: 29 });
		expect(store.under(`${LOCATION}/data`)).toHaveLength(2);
	});

	it("still finds it after another writer has committed on top", async () => {
		memory.loseAnswers = 1;
		memory.afterLost.push(() => memory.appendElsewhere("events"));
		const result = await commit();
		expect(fake.commits).toBe(1);
		expect(result?.attempts).toBe(1);
		// The other writer's snapshot carries the deletes on, as Pipelines does.
		const list = await readContainer(
			store.objects.get(fake.current()["manifest-list"]) as Uint8Array,
		);
		const ours = list.records.filter(
			(r) => (r as { added_snapshot_id: bigint }).added_snapshot_id === result?.snapshot_id,
		);
		expect(ours).toHaveLength(1);
	});
});
