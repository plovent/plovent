/**
 * Avro, against the real thing: a manifest list R2 Data Catalog holds,
 * written by Spark with Iceberg 1.11, deflate-compressed. Committing a
 * snapshot means reading one of these and writing its entries back
 * unchanged, so the property that matters is the round trip.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type AvroSchema, readContainer, writeContainer } from "./avro.ts";

const fixture = new Uint8Array(
	readFileSync(join(import.meta.dirname, "fixtures/manifest-list.avro")),
);

describe("reading a manifest list", () => {
	it("reads every manifest the snapshot has, with Iceberg's fields", async () => {
		const file = await readContainer(fixture);
		expect(file.metadata["avro.codec"]).toBe("deflate");
		expect(file.records.length).toBeGreaterThan(0);
		for (const record of file.records as Array<Record<string, unknown>>) {
			expect(String(record.manifest_path)).toMatch(/^s3:\/\/[^/]+\/.+\.avro$/);
			expect(typeof record.manifest_length).toBe("bigint");
			expect([0, 1]).toContain(record.content);
		}
	});

	it("keeps a snapshot id exactly, where a number would round it", async () => {
		// The file's own header names its snapshot; so does its name.
		const file = await readContainer(fixture);
		expect(file.metadata["snapshot-id"]).toBe("3271760341381217680");
		const added = (file.records as Array<{ added_snapshot_id: bigint }>).map(
			(r) => r.added_snapshot_id,
		);
		expect(added.every((id) => typeof id === "bigint")).toBe(true);
		expect(Number.isSafeInteger(Number(added[0]))).toBe(false);
	});
});

describe("writing", () => {
	it("writes back what it read, record for record", async () => {
		const original = await readContainer(fixture);
		const written = writeContainer(original.schema, original.records, { "format-version": "2" });
		const again = await readContainer(written);
		expect(again.records).toEqual(original.records);
		expect(again.metadata["format-version"]).toBe("2");
		expect(again.metadata["avro.codec"]).toBe("null");
	});

	it("round-trips every kind of value a manifest holds", async () => {
		const schema: AvroSchema = {
			type: "record",
			name: "entry",
			fields: [
				{ name: "long", type: "long" },
				{ name: "negative", type: "long" },
				{ name: "int", type: "int" },
				{ name: "maybe", type: ["null", "string"] },
				{ name: "absent", type: ["null", "long"] },
				{ name: "bytes", type: "bytes" },
				{ name: "flag", type: "boolean" },
				{ name: "list", type: { type: "array", items: "int" } },
				{ name: "empty", type: { type: "array", items: "int" } },
				{
					name: "pairs",
					type: {
						type: "array",
						items: {
							type: "record",
							name: "pair",
							fields: [
								{ name: "key", type: "int" },
								{ name: "value", type: "long" },
							],
						},
					},
				},
				{ name: "again", type: ["null", "pair"] },
				{ name: "real", type: "double" },
			],
		};
		const record = {
			long: 9_223_372_036_854_775_807n,
			negative: -3n,
			int: 1000,
			maybe: "x",
			absent: null,
			bytes: Uint8Array.of(0, 255, 7),
			flag: true,
			list: [8, 9],
			empty: [],
			pairs: [{ key: 8, value: 52_690n }],
			again: { key: 1, value: 2n },
			real: 0.5,
		};
		const { records } = await readContainer(writeContainer(schema, [record]));
		expect(records[0]).toEqual(record);
	});

	it("writes no block for no records: the header, then its sync marker, and nothing after", async () => {
		const schema: AvroSchema = {
			type: "record",
			name: "entry",
			fields: [{ name: "long", type: "long" }],
		};
		const none = writeContainer(schema, [], { "format-version": "2" });
		const one = writeContainer(schema, [{ long: 1n }], { "format-version": "2" });
		// One record's block is its count, its size, the record and the marker again: 1 + 1 + 1 + 16.
		expect(one.length - none.length).toBe(19);
		const read = await readContainer(none);
		expect(read.records).toEqual([]);
		expect(read.schema).toEqual(schema);
		expect(read.metadata["format-version"]).toBe("2");
	});
});
