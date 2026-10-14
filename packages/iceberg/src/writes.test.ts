/**
 * A table of the Worker's own: made through the catalog, appended to,
 * overwritten and upserted, its columns added to; each commit checked as a
 * REST catalog checks it, and each table read back by an Iceberg reader that
 * is not this package's — DuckDB's `iceberg_scan` — from the files written.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { readContainer } from "./avro.ts";
import { RestCatalog } from "./catalog.ts";
import { stringifyJson } from "./json.ts";
import type { TableMetadata } from "./metadata.ts";
import { stringColumnFile } from "./parquet.ts";
import { ParquetWriter } from "./parquet-writer.ts";
import { MemoryCatalog, MemoryStore } from "./testing.ts";
import { addColumns, commitChange, dataPath, type WrittenFile } from "./writes.ts";

function hasIceberg(): boolean {
	try {
		execFileSync("duckdb", ["-c", "LOAD iceberg"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const work = mkdtempSync(join(tmpdir(), "iceberg-writes-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const duck = (sql: string) =>
	JSON.parse(
		execFileSync("duckdb", ["-json", "-c", `LOAD iceberg; ${sql}`], { encoding: "utf8" }) || "[]",
	) as Array<Record<string, unknown>>;

let store: MemoryStore;
let memory: MemoryCatalog;
let catalog: RestCatalog;

beforeEach(() => {
	store = new MemoryStore();
	memory = new MemoryCatalog({}, store);
	catalog = new RestCatalog({
		endpoint: "https://catalog.example/a/b",
		warehouse: "a_b",
		token: "t",
		fetch: memory.fetch,
	});
});

const SCHEMA = {
	type: "struct" as const,
	fields: [
		{ id: 1, name: "id", required: true, type: "string" },
		{ id: 2, name: "name", required: false, type: "string" },
		{ id: 3, name: "amount", required: false, type: "long" },
	],
};

async function made(): Promise<TableMetadata> {
	await catalog.createNamespace("warehouse");
	return (await catalog.createTable("warehouse", "stripe_charge", { schema: SCHEMA })).metadata;
}

let files = 0;
/** A data file written by DuckDB, its columns carrying the table's field ids, as Iceberg reads them. */
async function dataFile(
	metadata: TableMetadata,
	rows: Array<[string, string | null, number | null]>,
): Promise<WrittenFile> {
	const local = join(work, `f${++files}.parquet`);
	const values = rows
		.map(
			([id, name, amount]) =>
				`('${id}', ${name === null ? "NULL" : `'${name}'`}, ${amount ?? "NULL"})`,
		)
		.join(", ");
	execFileSync("duckdb", [
		"-c",
		`COPY (SELECT id, name, CAST(amount AS BIGINT) AS amount FROM (VALUES ${values}) t(id, name, amount))
		 TO '${local}' (FORMAT PARQUET, FIELD_IDS {id: 1, name: 2, amount: 3})`,
	]);
	const bytes = new Uint8Array(readFileSync(local));
	const path = dataPath(metadata, `f${files}.parquet`);
	await store.put(path, bytes);
	return { path, size: bytes.length, records: rows.length };
}

/** The table as an Iceberg reader sees it: every file under a local root, and its metadata. */
function readBack(table = "stripe_charge"): Array<Record<string, unknown>> {
	const metadata = memory.tables.get(table) as TableMetadata;
	const root = join(work, `read-${crypto.randomUUID()}`);
	for (const [location, bytes] of store.objects) {
		const local = join(root, location.replace(/^s3:\/\/bucket\//, ""));
		mkdirSync(dirname(local), { recursive: true });
		writeFileSync(local, bytes);
	}
	const tableRoot = join(root, metadata.location.replace(/^s3:\/\/bucket\//, ""));
	mkdirSync(join(tableRoot, "metadata"), { recursive: true });
	writeFileSync(
		join(tableRoot, "metadata", "v9.metadata.json"),
		stringifyJson({
			...metadata,
			"last-updated-ms": Date.now(),
			"snapshot-log": [],
			"metadata-log": [],
			"current-snapshot-id": metadata["current-snapshot-id"] ?? -1,
		}),
	);
	// How a reader given the table's directory finds its metadata.
	writeFileSync(join(tableRoot, "metadata", "version-hint.text"), "9");
	return duck(
		`SELECT id, name, amount FROM iceberg_scan('${tableRoot}', allow_moved_paths := true) ORDER BY id`,
	);
}

describe("making a table", () => {
	it("makes it unpartitioned, version 2, its columns as given; again is refused", async () => {
		const metadata = await made();
		expect(metadata["format-version"]).toBe(2);
		expect(metadata["partition-specs"]).toEqual([{ "spec-id": 0, fields: [] }]);
		expect(metadata.schemas[0]?.fields.map((f) => f.name)).toEqual(["id", "name", "amount"]);
		await expect(
			catalog.createTable("warehouse", "stripe_charge", { schema: SCHEMA }),
		).rejects.toThrow(/409/);
		expect(await catalog.findTable("warehouse", "nothing")).toBeNull();
		expect(await catalog.dropTable("warehouse", "stripe_charge")).toBe(true);
		expect(await catalog.findTable("warehouse", "stripe_charge")).toBeNull();
	});
});

describe("committing data", () => {
	it("appends, each snapshot keeping what the table had", async () => {
		const metadata = await made();
		const first = await commitChange({
			catalog,
			store,
			namespace: "warehouse",
			table: "stripe_charge",
			change: {
				kind: "append",
				files: [
					await dataFile(metadata, [
						["ch_1", "a", 100],
						["ch_2", null, 200],
					]),
				],
			},
		});
		const second = await commitChange({
			catalog,
			store,
			namespace: "warehouse",
			table: "stripe_charge",
			change: { kind: "append", files: [await dataFile(metadata, [["ch_3", "c", null]])] },
		});
		expect(first.sequence_number).toBe(1);
		expect(second).toMatchObject({
			sequence_number: 2,
			added_files: 1,
			added_records: 1,
			attempts: 1,
		});
		const head = memory.current("stripe_charge");
		expect(head?.summary).toMatchObject({
			operation: "append",
			"total-records": "3",
			"total-data-files": "2",
		});
		if (!hasIceberg()) return;
		expect(readBack()).toEqual([
			{ id: "ch_1", name: "a", amount: 100 },
			{ id: "ch_2", name: null, amount: 200 },
			{ id: "ch_3", name: "c", amount: null },
		]);
	});

	it("overwrites: only the new files are left, the old ones recorded as deleted", async () => {
		const metadata = await made();
		const change = (
			rows: Array<[string, string | null, number | null]>,
			kind: "append" | "overwrite",
		) =>
			dataFile(metadata, rows).then((file) =>
				commitChange({
					catalog,
					store,
					namespace: "warehouse",
					table: "stripe_charge",
					change: { kind, files: [file] },
				}),
			);
		await change([["ch_1", "a", 1]], "append");
		await change([["ch_2", "b", 2]], "append");
		const replaced = await change([["ch_9", "z", 9]], "overwrite");
		expect(replaced).toMatchObject({ added_files: 1, deleted_files: 2 });
		const head = memory.current("stripe_charge");
		expect(head?.summary).toMatchObject({
			operation: "overwrite",
			"deleted-data-files": "2",
			"deleted-records": "2",
			"total-records": "1",
			"total-data-files": "1",
		});
		// Each manifest the table had stands in the list as one of its files marked deleted.
		const list = await readContainer(
			(await store.get(head?.["manifest-list"] as string)) as Uint8Array,
		);
		expect(list.records).toHaveLength(3);
		const retired = await Promise.all(
			list.records
				.slice(1)
				.map(async (entry) =>
					readContainer(
						(await store.get((entry as { manifest_path: string }).manifest_path)) as Uint8Array,
					),
				),
		);
		for (const manifest of retired) {
			expect(manifest.records.map((r) => (r as { status: number }).status)).toEqual([2]);
			// Sequence numbers made explicit, from when each file was added.
			expect((manifest.records[0] as { sequence_number: bigint }).sequence_number).toBeGreaterThan(
				0n,
			);
		}
		if (!hasIceberg()) return;
		expect(readBack()).toEqual([{ id: "ch_9", name: "z", amount: 9 }]);
	});

	it("upserts: rows of the same key replaced, new keys added, in one snapshot", async () => {
		const metadata = await made();
		await commitChange({
			catalog,
			store,
			namespace: "warehouse",
			table: "stripe_charge",
			change: {
				kind: "append",
				files: [
					await dataFile(metadata, [
						["ch_1", "a", 1],
						["ch_2", "b", 2],
					]),
				],
			},
		});
		const keys = stringColumnFile({ name: "id", field_id: 1, values: ["ch_2", "ch_3"] });
		const deletes = dataPath(metadata, "d1.parquet");
		await store.put(deletes, keys);
		const upserted = await commitChange({
			catalog,
			store,
			namespace: "warehouse",
			table: "stripe_charge",
			change: {
				kind: "upsert",
				files: [
					await dataFile(metadata, [
						["ch_2", "b2", 20],
						["ch_3", "c", 3],
					]),
				],
				deletes: [{ path: deletes, size: keys.length, records: 2, equality_ids: [1] }],
			},
		});
		expect(upserted).toMatchObject({ sequence_number: 2, added_files: 1 });
		expect(memory.current("stripe_charge")?.summary).toMatchObject({
			operation: "overwrite",
			"added-equality-delete-files": "1",
			"added-equality-deletes": "2",
			"total-records": "4",
		});
		if (!hasIceberg()) return;
		expect(readBack()).toEqual([
			{ id: "ch_1", name: "a", amount: 1 },
			{ id: "ch_2", name: "b2", amount: 20 },
			{ id: "ch_3", name: "c", amount: 3 },
		]);
	});

	it("rebuilds on another writer's commit, and finds its own whose answer was lost", async () => {
		const metadata = await made();
		const file = await dataFile(metadata, [["ch_1", "a", 1]]);
		await commitChange({
			catalog,
			store,
			namespace: "warehouse",
			table: "stripe_charge",
			change: { kind: "append", files: [file] },
		});
		memory.before.push((table) => memory.appendElsewhere(table));
		const rebuilt = await commitChange({
			catalog,
			store,
			namespace: "warehouse",
			table: "stripe_charge",
			change: { kind: "append", files: [await dataFile(metadata, [["ch_2", "b", 2]])] },
		});
		expect(rebuilt.attempts).toBe(2);
		memory.loseAnswers = 1;
		const lost = await commitChange({
			catalog,
			store,
			namespace: "warehouse",
			table: "stripe_charge",
			change: { kind: "append", files: [await dataFile(metadata, [["ch_3", "c", 3]])] },
		});
		// Committed once: the second attempt found it there.
		expect(lost.attempts).toBe(1);
		expect(memory.commits.get("stripe_charge")).toBe(3);
		if (!hasIceberg()) return;
		expect(readBack().map((row) => row.id)).toEqual(["ch_1", "ch_2", "ch_3"]);
	});
});

describe("a data file this package writes", () => {
	it("is read through the table by its columns' field ids, as an Iceberg reader matches them", async () => {
		const metadata = await made();
		// Named apart from the table's columns, and in another order: only the field ids can match them.
		const writer = new ParquetWriter(
			[
				{ name: "c", type: "int64", fieldId: 3 },
				{ name: "a", type: "string", fieldId: 1 },
				{ name: "b", type: "string", fieldId: 2 },
			],
			{ codec: "zstd" },
		);
		const head = writer.write([
			{ a: "ch_1", b: "x", c: 10 },
			{ a: "ch_2", b: null, c: null },
		]);
		const tail = writer.finish();
		const bytes = new Uint8Array(head.length + tail.length);
		bytes.set(head);
		bytes.set(tail, head.length);
		const path = dataPath(metadata, "worker.parquet");
		await store.put(path, bytes);
		await commitChange({
			catalog,
			store,
			namespace: "warehouse",
			table: "stripe_charge",
			change: { kind: "append", files: [{ path, size: bytes.length, records: 2 }] },
		});
		if (!hasIceberg()) return;
		expect(readBack()).toEqual([
			{ id: "ch_1", name: "x", amount: 10 },
			{ id: "ch_2", name: null, amount: null },
		]);
	});
});

describe("adding columns", () => {
	it("adds each new one optional, at the next field id, and leaves those there alone", async () => {
		await made();
		const after = await addColumns(catalog, "warehouse", "stripe_charge", [
			{ name: "currency", type: "string" },
			{ name: "amount", type: "long" },
			{ name: "refunded", type: "boolean" },
		]);
		const schema = after.schemas.find((s) => s["schema-id"] === after["current-schema-id"]);
		expect(schema?.fields.slice(3)).toEqual([
			{ id: 4, name: "currency", required: false, type: "string" },
			{ id: 5, name: "refunded", required: false, type: "boolean" },
		]);
		const again = await addColumns(catalog, "warehouse", "stripe_charge", [
			{ name: "currency", type: "string" },
		]);
		expect(again["current-schema-id"]).toBe(after["current-schema-id"]);
	});
});
