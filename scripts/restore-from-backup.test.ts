/**
 * `restore-from-backup.ts` without R2: its SigV4 signing against AWS's own
 * worked examples, its reading of a listing, and the putting back itself
 * between two directories, over a table made here — two states, each a
 * metadata file, its manifest list, manifests, and data and delete files.
 * Against Spark's own tables, expired and damaged, it is
 * `scripts/test_restore_from_backup.py`.
 */

import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { type AvroSchema, stringifyJson, writeContainer } from "../packages/iceberg/src/index.ts";
import {
	activityBack,
	cleanUp,
	copyBack,
	dirStore,
	keyOf,
	listedPage,
	metadataFiles,
	newestBefore,
	REAPPLY_ERASURES,
	restorePoint,
	s3Store,
	signed,
	versionOf,
} from "./restore-from-backup.ts";

describe("signing a request for R2's S3 API", () => {
	// AWS's worked examples of Signature Version 4 for S3, header-based (docs:
	// "Examples: Signature Calculations in AWS Signature Version 4").
	const credentials = {
		accessKeyId: "AKIAIOSFODNN7EXAMPLE",
		secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
	};
	const at = new Date("2013-05-24T00:00:00Z");
	const EMPTY = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

	it("signs a GET of an object as AWS's example does", () => {
		const headers = signed(
			{
				method: "GET",
				host: "examplebucket.s3.amazonaws.com",
				path: "/test.txt",
				headers: { Range: "bytes=0-9" },
				payload: EMPTY,
			},
			credentials,
			"us-east-1",
			at,
		);
		expect(headers.authorization).toBe(
			"AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
		);
		expect(headers["x-amz-date"]).toBe("20130524T000000Z");
		// The host goes as the URL's, not twice.
		expect(headers).not.toHaveProperty("host");
	});

	it("signs a listing, its query in order, as AWS's example does", () => {
		const headers = signed(
			{
				method: "GET",
				host: "examplebucket.s3.amazonaws.com",
				path: "/",
				query: { prefix: "J", "max-keys": "2" },
				payload: EMPTY,
			},
			credentials,
			"us-east-1",
			at,
		);
		expect(headers.authorization).toContain(
			"Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7",
		);
	});

	it("sends a write's body unsigned, as R2 takes a streamed one", () => {
		const headers = signed(
			{ method: "PUT", host: "h", path: "/b/k", headers: { "content-length": "3" } },
			credentials,
			"auto",
			at,
		);
		expect(headers["x-amz-content-sha256"]).toBe("UNSIGNED-PAYLOAD");
		expect(headers.authorization).toContain(
			"SignedHeaders=content-length;host;x-amz-content-sha256;x-amz-date",
		);
	});
});

describe("reading R2's answers and the tables' names", () => {
	it("reads a listing's keys, escaped as XML, and where the next page starts", () => {
		const page = listedPage(
			`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>b</Name><IsTruncated>true</IsTruncated>` +
				`<Contents><Key>__r2_data_catalog/a/data/__ingest_ts_day=2026-10-15/x.parquet</Key><Size>9</Size></Contents>` +
				`<Contents><Key>activity/a&amp;b/c</Key><Size>1</Size></Contents>` +
				`<NextContinuationToken>1/abc+=</NextContinuationToken></ListBucketResult>`,
		);
		expect(page).toEqual({
			keys: ["__r2_data_catalog/a/data/__ingest_ts_day=2026-10-15/x.parquet", "activity/a&b/c"],
			next: "1/abc+=",
		});
		expect(
			listedPage("<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>"),
		).toEqual({
			keys: [],
			next: null,
		});
	});

	it("reads a metadata file's version as either catalog names it", () => {
		expect(
			versionOf("t/metadata/00042-0199a4b2-1c2d-7e3f-8a9b-0c1d2e3f4a5b.gz.metadata.json"),
		).toBe(42);
		expect(versionOf("t/metadata/00007-x.metadata.json")).toBe(7);
		expect(versionOf("ns/t/metadata/v12.metadata.json")).toBe(12);
		expect(versionOf("ns/t/metadata/snap-1-0-x.avro")).toBeNull();
		expect(versionOf("ns/t/metadata/version-hint.text")).toBeNull();
	});

	it("finds a location's key in a bucket, or a local table's directory", () => {
		const bucket = s3Store("account", "plovent-test", { accessKeyId: "a", secretAccessKey: "b" });
		expect(keyOf(bucket, "s3://plovent-test/__r2_data_catalog/n/t/data/f.parquet")).toBe(
			"__r2_data_catalog/n/t/data/f.parquet",
		);
		expect(keyOf(bucket, "s3://elsewhere/__r2_data_catalog/n/t/data/f.parquet")).toBeNull();
		const dir = dirStore("/tmp/live");
		for (const location of [
			"file:/tmp/live/ns/t/v1.metadata.json",
			"file:///tmp/live/ns/t/v1.metadata.json",
			"/tmp/live/ns/t/v1.metadata.json",
		])
			expect(keyOf(dir, location)).toBe("ns/t/v1.metadata.json");
		expect(keyOf(dir, "file:/tmp/livelier/ns/t/v1.metadata.json")).toBeNull();
	});
});

// A table made by hand, as Iceberg lays one out: what the walk reads of it.
const LIST: AvroSchema = {
	type: "record",
	name: "manifest_file",
	fields: [{ name: "manifest_path", type: "string" }],
};
const ENTRY: AvroSchema = {
	type: "record",
	name: "manifest_entry",
	fields: [
		{ name: "status", type: "int" },
		{
			name: "data_file",
			type: {
				type: "record",
				name: "r2",
				fields: [
					{ name: "content", type: "int" },
					{ name: "file_path", type: "string" },
				],
			},
		},
	],
};

const work = mkdtempSync(join(tmpdir(), "plovent-restore-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

/**
 * A live bucket holding a table of two states: the first reads `a` (and once
 * read `gone`, deleted in it); the second `a`, `b` and the delete file `e`.
 */
function table(name: string) {
	const live = join(work, name, "live");
	const dir = "__r2_data_catalog/ns/events";
	const at = (key: string) => `${pathToFileURL(live).href}/${dir}/${key}`;
	const put = (key: string, bytes: Uint8Array | string) => {
		const path = join(live, dir, key);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, bytes);
	};
	for (const file of [
		"data/day=1/a.parquet",
		"data/day=2/b.parquet",
		"data/day=2/e-deletes.parquet",
	])
		put(file, `${file}'s bytes`);
	const manifest = (entries: Array<[number, number, string]>) =>
		writeContainer(
			ENTRY,
			entries.map(([status, content, file]) => ({
				status,
				data_file: { content, file_path: at(file) },
			})),
		);
	put(
		"metadata/m1.avro",
		manifest([
			[1, 0, "data/day=1/a.parquet"],
			[2, 0, "data/day=0/gone.parquet"],
		]),
	);
	put(
		"metadata/m2.avro",
		manifest([
			[1, 0, "data/day=2/b.parquet"],
			[1, 2, "data/day=2/e-deletes.parquet"],
		]),
	);
	put("metadata/snap-1.avro", writeContainer(LIST, [{ manifest_path: at("metadata/m1.avro") }]));
	put(
		"metadata/snap-2.avro",
		writeContainer(LIST, [
			{ manifest_path: at("metadata/m1.avro") },
			{ manifest_path: at("metadata/m2.avro") },
		]),
	);
	const snapshot = (id: bigint, list: string, ms: number) => ({
		"snapshot-id": id,
		"timestamp-ms": ms,
		"manifest-list": at(list),
		summary: { operation: "append", "total-records": String(id * 10n) },
	});
	const metadata = (ms: number, snapshots: ReturnType<typeof snapshot>[]) =>
		gzipSync(
			stringifyJson({
				"format-version": 2,
				"table-uuid": "0199-events",
				location: `${pathToFileURL(live).href}/${dir}`,
				"last-updated-ms": ms,
				"current-snapshot-id": snapshots.at(-1)?.["snapshot-id"],
				snapshots,
			}),
		);
	const one = snapshot(1n, "metadata/snap-1.avro", Date.UTC(2026, 9, 1));
	put("metadata/00001-x.gz.metadata.json", metadata(Date.UTC(2026, 9, 1), [one]));
	put(
		"metadata/00002-y.gz.metadata.json",
		metadata(Date.UTC(2026, 9, 2), [
			one,
			snapshot(2n, "metadata/snap-2.avro", Date.UTC(2026, 9, 2)),
		]),
	);
	return { live, dir };
}

describe("putting a table's state back", () => {
	it("reads what a state needs from its manifests: never a file its manifests mark deleted", async () => {
		const { live, dir } = table("walk");
		const store = dirStore(live);
		const point = await restorePoint(
			`${dir}/metadata/00002-y.gz.metadata.json`,
			(key) => store.read(key),
			(location) => keyOf(store, location),
		);
		expect(point.keys).toEqual(
			[
				"data/day=1/a.parquet",
				"data/day=2/b.parquet",
				"data/day=2/e-deletes.parquet",
				"metadata/00002-y.gz.metadata.json",
				"metadata/m1.avro",
				"metadata/m2.avro",
				"metadata/snap-2.avro",
			].map((key) => `${dir}/${key}`),
		);
		expect(point.snapshot).toEqual({
			id: "2",
			at: Date.UTC(2026, 9, 2),
			operation: "append",
			records: "20",
		});
		const first = await restorePoint(
			`${dir}/metadata/00001-x.gz.metadata.json`,
			(key) => store.read(key),
			(location) => keyOf(store, location),
		);
		expect(first.keys).not.toContain(`${dir}/data/day=0/gone.parquet`);
		expect(first.keys).toContain(`${dir}/data/day=1/a.parquet`);
	});

	it("finds the newest state written by a time, reading a few", async () => {
		const { live, dir } = table("points");
		const store = dirStore(live);
		const files = await metadataFiles(dir, [store]);
		expect(files.map(versionOf)).toEqual([1, 2]);
		const read: string[] = [];
		const written = async (key: string) => {
			read.push(key);
			return key.includes("00001") ? Date.UTC(2026, 9, 1) : Date.UTC(2026, 9, 2);
		};
		expect(await newestBefore(files, Date.UTC(2026, 9, 1, 12), written)).toBe(files[0]);
		expect(await newestBefore(files, Date.UTC(2026, 9, 3), written)).toBe(files[1]);
		expect(await newestBefore(files, Date.UTC(2026, 8, 30), written)).toBeNull();
		// Of a thousand states, ten or so are read.
		const many = Array.from({ length: 1000 }, (_, n) => `t/metadata/v${n + 1}.metadata.json`);
		let reads = 0;
		const byVersion = async (key: string) => {
			reads++;
			return versionOf(key) as number;
		};
		expect(await newestBefore(many, 600, byVersion)).toBe("t/metadata/v600.metadata.json");
		expect(reads).toBeLessThanOrEqual(11);
	});

	it("copies back what the live bucket lost, from the backup, and deletes it again once written back", async () => {
		const { live, dir } = table("copy");
		const backup = join(work, "copy", "backup");
		cpSync(live, backup, { recursive: true });
		// The damage: the first state's files expired from the live bucket.
		rmSync(join(live, dir, "data", "day=1"), { recursive: true });
		rmSync(join(live, dir, "metadata", "snap-1.avro"));
		rmSync(join(live, dir, "metadata", "m1.avro"));
		const stores = { live: dirStore(live), backup: dirStore(backup) };
		const read = async (key: string) =>
			(await stores.backup.read(key)) ?? (await stores.live.read(key));
		const point = await restorePoint(`${dir}/metadata/00001-x.gz.metadata.json`, read, (location) =>
			keyOf(stores.live, location),
		);
		const planned = await copyBack(point.keys, dir, stores.live, stores.backup, { dryRun: true });
		expect(planned).toMatchObject({ copied: [], present: 1, missing: [] });
		expect(existsSync(join(live, dir, "metadata", "m1.avro"))).toBe(false);
		const done = await copyBack(point.keys, dir, stores.live, stores.backup);
		expect(done.copied).toEqual([
			`${dir}/data/day=1/a.parquet`,
			`${dir}/metadata/m1.avro`,
			`${dir}/metadata/snap-1.avro`,
		]);
		expect(done.present).toBe(1);
		expect(readFileSync(join(live, dir, "data", "day=1", "a.parquet"), "utf8")).toBe(
			"data/day=1/a.parquet's bytes",
		);
		// Written back, the copies are read by nothing, but what the current state reads stays.
		const current = await restorePoint(
			`${dir}/metadata/00002-y.gz.metadata.json`,
			(key) => stores.live.read(key),
			(location) => keyOf(stores.live, location),
		);
		const record = {
			metadata: point.metadata,
			location: point.location,
			copied: done.copied,
			at: "",
		};
		const cleaned = await cleanUp(record, stores.live, new Set(current.keys));
		// The second state reads m1 and a: they stay.
		expect(cleaned.kept).toEqual([`${dir}/data/day=1/a.parquet`, `${dir}/metadata/m1.avro`]);
		expect(cleaned.deleted).toEqual([`${dir}/metadata/snap-1.avro`]);
		expect(existsSync(join(live, dir, "metadata", "snap-1.avro"))).toBe(false);
		expect(existsSync(join(live, dir, "metadata", "m1.avro"))).toBe(true);
	});

	it("refuses a state whose files are in neither bucket, copying nothing", async () => {
		const { live, dir } = table("missing");
		const backup = join(work, "missing", "backup");
		cpSync(live, backup, { recursive: true });
		for (const root of [live, backup]) rmSync(join(root, dir, "data", "day=2", "b.parquet"));
		rmSync(join(live, dir, "metadata", "m2.avro"));
		const stores = { live: dirStore(live), backup: dirStore(backup) };
		const read = async (key: string) =>
			(await stores.backup.read(key)) ?? (await stores.live.read(key));
		const point = await restorePoint(`${dir}/metadata/00002-y.gz.metadata.json`, read, (location) =>
			keyOf(stores.live, location),
		);
		const done = await copyBack(point.keys, dir, stores.live, stores.backup);
		expect(done.missing).toEqual([`${dir}/data/day=2/b.parquet`]);
		expect(done.copied).toEqual([]);
		expect(existsSync(join(live, dir, "metadata", "m2.avro"))).toBe(false);
	});

	it("copies back the activity record's archive's chunks the live bucket lost, a project's or all", async () => {
		const live = join(work, "activity", "live");
		const backup = join(work, "activity", "backup");
		for (const [root, keys] of [
			[live, ["activity/shop/1.ndjson"]],
			[backup, ["activity/shop/1.ndjson", "activity/shop/2.ndjson", "activity/blog/1.ndjson"]],
		] as const) {
			for (const key of keys) {
				mkdirSync(dirname(join(root, key)), { recursive: true });
				writeFileSync(join(root, key), key);
			}
		}
		const stores = { live: dirStore(live), backup: dirStore(backup) };
		expect(
			await activityBack(stores.live, stores.backup, "activity/shop/", { dryRun: true }),
		).toEqual(["activity/shop/2.ndjson"]);
		expect(existsSync(join(live, "activity/shop/2.ndjson"))).toBe(false);
		expect(await activityBack(stores.live, stores.backup, "activity/")).toEqual([
			"activity/blog/1.ndjson",
			"activity/shop/2.ndjson",
		]);
		expect(readFileSync(join(live, "activity/blog/1.ndjson"), "utf8")).toBe(
			"activity/blog/1.ndjson",
		);
	});

	it("ends a table's restore by saying how the erasures done since are applied again", () => {
		// The command as scripts/erase.py takes it, and where the runbook says when.
		expect(REAPPLY_ERASURES).toContain("uv run scripts/erase.py");
		expect(REAPPLY_ERASURES).toContain("--reapply https://<worker>/_plovent/erase");
		expect(REAPPLY_ERASURES).toContain("--queue-token-file");
		expect(REAPPLY_ERASURES).toContain("docs/recovery.md §1");
		const source = (name: string) => readFileSync(new URL(name, import.meta.url), "utf8");
		// Said after the copy and after the clean-up, the restore's first step and its last here,
		// and by the script that writes the rows back; and the flag is one erase.py has.
		expect(
			source("./restore-from-backup.ts").match(/console\.log\(`\\n\$\{REAPPLY_ERASURES\}`\)/g),
		).toHaveLength(2);
		expect(source("./restore_table.py")).toContain("print(REAPPLY_ERASURES.format(");
		expect(source("./erase.py")).toContain('"--reapply",');
	});
});
