/**
 * What a logs alert's check reads its freshness from (API.md §5.41): each
 * data file's arrivals as the manifests bound them, which `@plovent/query`'s
 * `newestArrival` takes the largest of, as PostHog's checks end at their
 * Kafka checkpoint (`fetch_live_logs_checkpoint` in
 * `products/logs/backend/alert_check_query.py` at `019dfc5109`), whose four
 * tests are left out with it. Written as `files.test.ts` writes manifests.
 */

import { describe, expect, it } from "vitest";
import { writeContainer } from "./avro.ts";
import { RestCatalog } from "./catalog.ts";
import { FilesMemory, readTableFiles } from "./files.ts";
import { MANIFEST_FILE_SCHEMA, manifestEntrySchema } from "./manifest.ts";
import type { TableMetadata } from "./metadata.ts";
import { emptyTable, MemoryCatalog, MemoryStore } from "./testing.ts";

const DAY_MS = 86_400_000;
/** 2026-09-25, as the `day` transform numbers it. */
const DAY = 20_721;
const at = (hour: number) => DAY * DAY_MS + hour * 3_600_000;

describe("a table's arrivals, as a logs alert's check reads them", () => {
	it("are the manifests' `__ingest_ts` bounds, to the millisecond, a delete file's its day", async () => {
		const location = "s3://bucket/__r2_data_catalog/ns/logs";
		const store = new MemoryStore();
		const metadata = emptyTable(location, [{ id: 2, name: "body", type: "string" }]);
		const spec = metadata["partition-specs"][0] as TableMetadata["partition-specs"][number];
		const schema = metadata.schemas[0] as TableMetadata["schemas"][number];
		/** A bound as Iceberg's single-value encoding writes it: microseconds, a little-endian long. */
		const bound = (micros: bigint) => {
			const out = new Uint8Array(8);
			new DataView(out.buffer).setBigInt64(0, micros, true);
			return [{ key: 1, value: out }];
		};
		const entries: Array<{ content: number; day: number; bounds?: [bigint, bigint] }> = [
			{ content: 0, day: DAY, bounds: [BigInt(at(9)) * 1000n, BigInt(at(10)) * 1000n] },
			// Its last arrival 999 µs into a millisecond: floored, as every bound is.
			{ content: 0, day: DAY, bounds: [BigInt(at(11)) * 1000n, BigInt(at(12)) * 1000n - 1n] },
			{ content: 2, day: DAY + 1 },
		];
		const manifest = `${location}/metadata/m1.avro`;
		store.objects.set(
			manifest,
			writeContainer(
				manifestEntrySchema(spec, schema),
				entries.map((entry, index) => ({
					status: 1,
					snapshot_id: 1n,
					sequence_number: null,
					file_sequence_number: null,
					data_file: {
						content: entry.content,
						file_path: `${location}/data/${index}.parquet`,
						file_format: "PARQUET",
						partition: { __ingest_ts_day: entry.day },
						record_count: 10n,
						file_size_in_bytes: 1_000n,
						column_sizes: null,
						value_counts: null,
						null_value_counts: null,
						nan_value_counts: null,
						lower_bounds: entry.bounds ? bound(entry.bounds[0]) : null,
						upper_bounds: entry.bounds ? bound(entry.bounds[1]) : null,
						key_metadata: null,
						split_offsets: null,
						equality_ids: entry.content === 2 ? [2] : null,
						sort_order_id: null,
						referenced_data_file: null,
					},
				})),
				{ "format-version": "2", content: "data" },
			),
		);
		const list = `${location}/metadata/snap-7.avro`;
		store.objects.set(
			list,
			writeContainer(MANIFEST_FILE_SCHEMA, [
				{
					manifest_path: manifest,
					manifest_length: BigInt(store.objects.get(manifest)?.length ?? 1),
					partition_spec_id: 0,
					content: 0,
					sequence_number: 1n,
					min_sequence_number: 1n,
					added_snapshot_id: 1n,
					added_files_count: 3,
					existing_files_count: 0,
					deleted_files_count: 0,
					added_rows_count: 0n,
					existing_rows_count: 0n,
					deleted_rows_count: 0n,
					partitions: null,
					key_metadata: null,
				},
			]),
		);
		const fake = new MemoryCatalog(
			{
				logs: {
					...metadata,
					snapshots: [{ "snapshot-id": 7n, "timestamp-ms": 1, "manifest-list": list, summary: {} }],
					refs: { main: { "snapshot-id": 7n, type: "branch" } },
				},
			},
			store,
		);
		const catalog = new RestCatalog({
			endpoint: "https://catalog.example/acct/bucket",
			warehouse: "acct_bucket",
			token: "t",
			fetch: async (input, init) => fake.fetch(input, init),
		});
		const files = await readTableFiles(catalog, store, "ns", "logs", { memory: new FilesMemory() });
		expect(files.files.map((one) => one.content)).toEqual([0, 0, 2]);
		// Its last arrival 999 µs into a millisecond, floored; the delete file's, its partition's whole day.
		expect(files.files.map((one) => one.ingest)).toEqual([
			{ min: at(9), max: at(10) },
			{ min: at(11), max: at(12) - 1 },
			{ min: (DAY + 1) * DAY_MS, max: (DAY + 2) * DAY_MS - 1 },
		]);
	});
});
