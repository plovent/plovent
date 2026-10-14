/**
 * Manifests and manifest lists: what a snapshot is made of.
 *
 * A snapshot names one manifest list; the list names manifests; each
 * manifest names data or delete files. Adding delete files is therefore one
 * new manifest holding them and one new list holding every manifest of the
 * snapshot before, plus that one — Iceberg's own `RowDelta`, at its simplest.
 * Adding data files is the same with a data manifest; replacing a table's
 * files is a list of the new manifest and, for each manifest replaced, one
 * marking its files deleted, as Iceberg's own overwrite records them.
 *
 * The schemas are Iceberg 1.11's format-version 2, taken from files on a real
 * R2 Data Catalog table: the delete manifest Spark wrote there, and the
 * manifest list Pipelines wrote, which is the same as Spark's field for field.
 */

import {
	type AvroSchema,
	type AvroValue,
	type ContainerFile,
	readContainer,
	writeContainer,
} from "./avro.ts";
import { stringifyJson } from "./json.ts";
import type { PartitionSpec, TableSchema } from "./metadata.ts";

/** A partition field's value: an `int` for the time transforms, as Iceberg stores them. */
export type PartitionValue = number | bigint | string;

/** The Avro type of a partition field's value, which its transform decides. */
function partitionValueType(
	field: PartitionSpec["fields"][number],
	schema: TableSchema,
): AvroSchema {
	const { transform } = field;
	if (transform === "day") return { type: "int", logicalType: "date" };
	if (transform === "year" || transform === "month" || transform === "hour") return "int";
	if (/^bucket\[\d+\]$/.test(transform)) return "int";
	if (transform === "identity") {
		const source = schema.fields.find((f) => f.id === field["source-id"])?.type;
		if (source === "string" || source === "int" || source === "long") return source;
		if (source === "date") return { type: "int", logicalType: "date" };
	}
	throw new Error(`iceberg: cannot write a partition value for transform ${transform}`);
}

function partitionRecord(spec: PartitionSpec, schema: TableSchema): AvroSchema {
	return {
		type: "record",
		name: "r102",
		fields: spec.fields.map((field) => ({
			name: field.name,
			type: ["null", partitionValueType(field, schema)],
			default: null,
			"field-id": field["field-id"],
		})),
	};
}

const map = (keyId: number, valueId: number, value: "long" | "bytes"): AvroSchema => [
	"null",
	{
		type: "array",
		items: {
			type: "record",
			name: `k${keyId}_v${valueId}`,
			fields: [
				{ name: "key", type: "int", "field-id": keyId },
				{ name: "value", type: value, "field-id": valueId },
			],
		},
		logicalType: "map",
	},
];

/** `manifest_entry`, format version 2, for a table partitioned by `spec`. */
export function manifestEntrySchema(spec: PartitionSpec, schema: TableSchema): AvroSchema {
	return {
		type: "record",
		name: "manifest_entry",
		fields: [
			{ name: "status", type: "int", "field-id": 0 },
			{ name: "snapshot_id", type: ["null", "long"], default: null, "field-id": 1 },
			{ name: "sequence_number", type: ["null", "long"], default: null, "field-id": 3 },
			{ name: "file_sequence_number", type: ["null", "long"], default: null, "field-id": 4 },
			{
				name: "data_file",
				type: {
					type: "record",
					name: "r2",
					fields: [
						{ name: "content", type: "int", "field-id": 134 },
						{ name: "file_path", type: "string", "field-id": 100 },
						{ name: "file_format", type: "string", "field-id": 101 },
						{ name: "partition", type: partitionRecord(spec, schema), "field-id": 102 },
						{ name: "record_count", type: "long", "field-id": 103 },
						{ name: "file_size_in_bytes", type: "long", "field-id": 104 },
						{ name: "column_sizes", type: map(117, 118, "long"), default: null, "field-id": 108 },
						{ name: "value_counts", type: map(119, 120, "long"), default: null, "field-id": 109 },
						{
							name: "null_value_counts",
							type: map(121, 122, "long"),
							default: null,
							"field-id": 110,
						},
						{
							name: "nan_value_counts",
							type: map(138, 139, "long"),
							default: null,
							"field-id": 137,
						},
						{ name: "lower_bounds", type: map(126, 127, "bytes"), default: null, "field-id": 125 },
						{ name: "upper_bounds", type: map(129, 130, "bytes"), default: null, "field-id": 128 },
						{ name: "key_metadata", type: ["null", "bytes"], default: null, "field-id": 131 },
						{
							name: "split_offsets",
							type: ["null", { type: "array", items: "long", "element-id": 133 }],
							default: null,
							"field-id": 132,
						},
						{
							name: "equality_ids",
							type: ["null", { type: "array", items: "int", "element-id": 136 }],
							default: null,
							"field-id": 135,
						},
						{ name: "sort_order_id", type: ["null", "int"], default: null, "field-id": 140 },
						{
							name: "referenced_data_file",
							type: ["null", "string"],
							default: null,
							"field-id": 143,
						},
					],
				},
				"field-id": 2,
			},
		],
	};
}

/** `manifest_file`, format version 2: one entry of a manifest list. */
export const MANIFEST_FILE_SCHEMA: AvroSchema = {
	type: "record",
	name: "manifest_file",
	fields: [
		{ name: "manifest_path", type: "string", "field-id": 500 },
		{ name: "manifest_length", type: "long", "field-id": 501 },
		{ name: "partition_spec_id", type: "int", "field-id": 502 },
		{ name: "content", type: "int", "field-id": 517 },
		{ name: "sequence_number", type: "long", "field-id": 515 },
		{ name: "min_sequence_number", type: "long", "field-id": 516 },
		{ name: "added_snapshot_id", type: "long", "field-id": 503 },
		{ name: "added_files_count", type: "int", "field-id": 504 },
		{ name: "existing_files_count", type: "int", "field-id": 505 },
		{ name: "deleted_files_count", type: "int", "field-id": 506 },
		{ name: "added_rows_count", type: "long", "field-id": 512 },
		{ name: "existing_rows_count", type: "long", "field-id": 513 },
		{ name: "deleted_rows_count", type: "long", "field-id": 514 },
		{
			name: "partitions",
			type: [
				"null",
				{
					type: "array",
					items: {
						type: "record",
						name: "r508",
						fields: [
							{ name: "contains_null", type: "boolean", "field-id": 509 },
							{ name: "contains_nan", type: ["null", "boolean"], default: null, "field-id": 518 },
							{ name: "lower_bound", type: ["null", "bytes"], default: null, "field-id": 510 },
							{ name: "upper_bound", type: ["null", "bytes"], default: null, "field-id": 511 },
						],
					},
					"element-id": 508,
				},
			],
			default: null,
			"field-id": 507,
		},
		{ name: "key_metadata", type: ["null", "bytes"], default: null, "field-id": 519 },
	],
};

/** Iceberg's single-value serialisation, which partition bounds are written in. */
export function singleValue(value: PartitionValue, type: AvroSchema): Uint8Array {
	const kind = typeof type === "string" ? type : Array.isArray(type) ? "union" : type.type;
	if (kind === "int") {
		const out = new Uint8Array(4);
		new DataView(out.buffer).setInt32(0, Number(value), true);
		return out;
	}
	if (kind === "long") {
		const out = new Uint8Array(8);
		new DataView(out.buffer).setBigInt64(0, BigInt(value), true);
		return out;
	}
	if (kind === "string") return new TextEncoder().encode(String(value));
	throw new Error(`iceberg: cannot serialise a ${kind} bound`);
}

/** An equality delete file already written, as its manifest entry describes it. */
export interface DeleteFileEntry {
	path: string;
	size: number;
	records: number;
	/** By partition field name. */
	partition: Record<string, PartitionValue>;
	equality_ids: number[];
}

export interface DeleteManifest {
	bytes: Uint8Array;
	/** The manifest list's summary of it: bounds per partition field. */
	partitions: Array<{
		contains_null: boolean;
		contains_nan: boolean;
		lower_bound: Uint8Array;
		upper_bound: Uint8Array;
	}>;
	files: number;
	records: number;
}

/** A data file already written, as its manifest entry describes it. */
export interface DataFileEntry {
	path: string;
	size: number;
	records: number;
	/** By partition field name; empty for an unpartitioned table. */
	partition: Record<string, PartitionValue>;
}

/**
 * A manifest adding these equality delete files in snapshot `snapshotId`.
 * Their sequence numbers are left to inheritance, as Iceberg's own writer
 * leaves them: the list that commits the manifest decides them, so a commit
 * retried at a later sequence number reuses this file unchanged.
 */
export function deleteManifest(
	files: readonly DeleteFileEntry[],
	snapshotId: bigint,
	spec: PartitionSpec,
	schema: TableSchema,
): DeleteManifest {
	return addedManifest("deletes", files, snapshotId, spec, schema);
}

/** A manifest adding these data files in snapshot `snapshotId`, their sequence numbers inherited as above. */
export function dataManifest(
	files: readonly DataFileEntry[],
	snapshotId: bigint,
	spec: PartitionSpec,
	schema: TableSchema,
): DeleteManifest {
	return addedManifest("data", files, snapshotId, spec, schema);
}

function addedManifest(
	content: "data" | "deletes",
	files: ReadonlyArray<DataFileEntry & { equality_ids?: number[] }>,
	snapshotId: bigint,
	spec: PartitionSpec,
	schema: TableSchema,
): DeleteManifest {
	if (files.length === 0) throw new Error("iceberg: a manifest needs at least one file");
	const records = files.map((file) => ({
		status: 1,
		snapshot_id: snapshotId,
		sequence_number: null,
		file_sequence_number: null,
		data_file: {
			content: content === "data" ? 0 : 2,
			file_path: file.path,
			file_format: "PARQUET",
			partition: Object.fromEntries(
				spec.fields.map((field) => {
					const value = file.partition[field.name];
					if (value === undefined)
						throw new Error(`iceberg: a ${content} file has no value for ${field.name}`);
					return [field.name, value];
				}),
			),
			record_count: BigInt(file.records),
			file_size_in_bytes: BigInt(file.size),
			column_sizes: null,
			value_counts: null,
			null_value_counts: null,
			nan_value_counts: null,
			lower_bounds: null,
			upper_bounds: null,
			key_metadata: null,
			// One row group, starting straight after the magic bytes.
			split_offsets: content === "data" ? null : [4n],
			equality_ids: file.equality_ids ?? null,
			sort_order_id: null,
			referenced_data_file: null,
		},
	}));
	const header = {
		schema: stringifyJson(schema),
		"schema-id": String(schema["schema-id"]),
		"partition-spec": stringifyJson(spec.fields),
		"partition-spec-id": String(spec["spec-id"]),
		"format-version": "2",
		content,
	};
	const partitions = spec.fields.map((field) => {
		const type = partitionValueType(field, schema);
		const values = files.map((f) => f.partition[field.name] as PartitionValue);
		const sorted = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
		return {
			contains_null: false,
			contains_nan: false,
			lower_bound: singleValue(sorted[0] as PartitionValue, type),
			upper_bound: singleValue(sorted.at(-1) as PartitionValue, type),
		};
	});
	return {
		bytes: writeContainer(manifestEntrySchema(spec, schema), records, header),
		partitions,
		files: files.length,
		records: files.reduce((n, f) => n + f.records, 0),
	};
}

/**
 * A manifest of the files `source` still had live, each marked deleted in
 * snapshot `snapshotId`: what replacing them records. Written in the source's
 * own schema and header, as the manifest it stands in for. A file's sequence
 * numbers are made explicit, as the spec asks of an entry that is no longer
 * added, from the list entry that committed it where they were inherited.
 * Null where the source had nothing live.
 */
export function retiredManifest(
	source: ContainerFile,
	manifestSequence: bigint,
	snapshotId: bigint,
): { bytes: Uint8Array; files: number; records: bigint; minSequence: bigint } | null {
	const live = source.records.filter((record) => (record as { status: number }).status !== 2);
	if (live.length === 0) return null;
	let minSequence = manifestSequence;
	let records = 0n;
	const retired = live.map((record) => {
		const entry = record as Record<string, AvroValue> & {
			sequence_number: bigint | null;
			file_sequence_number: bigint | null;
			data_file: { record_count: bigint };
		};
		const sequence = entry.sequence_number ?? manifestSequence;
		if (sequence < minSequence) minSequence = sequence;
		records += BigInt(entry.data_file.record_count);
		return {
			...entry,
			status: 2,
			snapshot_id: snapshotId,
			sequence_number: sequence,
			file_sequence_number: entry.file_sequence_number ?? manifestSequence,
		};
	});
	const { "avro.schema": _schema, "avro.codec": _codec, ...header } = source.metadata;
	return {
		bytes: writeContainer(source.schema, retired, header),
		files: retired.length,
		records,
		minSequence,
	};
}

export interface ManifestList {
	schema: AvroSchema;
	entries: AvroValue[];
}

/** A value read by field name, as the field ids `manifestList` takes: how another list's entry is written again. */
export function byFieldId(schema: AvroSchema, value: AvroValue): unknown {
	if (Array.isArray(schema)) {
		if (value === null) return null;
		const branch = schema.find((b) => b !== "null");
		return byFieldId(branch as AvroSchema, value);
	}
	if (typeof schema === "object" && schema.type === "record") {
		const byName = value as Record<string, AvroValue>;
		const out: Record<number, unknown> = {};
		for (const field of schema.fields ?? []) {
			out[field["field-id"] as number] = byFieldId(field.type, byName[field.name] ?? null);
		}
		return out;
	}
	if (typeof schema === "object" && schema.type === "array") {
		return (value as AvroValue[]).map((item) => byFieldId(schema.items as AvroSchema, item));
	}
	return value;
}

export async function readManifestList(bytes: Uint8Array): Promise<ManifestList> {
	const file = await readContainer(bytes);
	return { schema: file.schema, entries: file.records };
}

/**
 * A manifest list's entry by field id — which is how Iceberg itself matches
 * fields — with nested records the same way.
 */
export type EntryById = Record<number, unknown>;

/**
 * Shapes a value given by field id to a schema, so a new entry can be written
 * with whatever names the list it joins uses. A field the schema has and the
 * value lacks is written null, which only an optional field accepts.
 */
function shape(schema: AvroSchema, value: unknown): AvroValue {
	if (Array.isArray(schema)) {
		if (value === null || value === undefined) {
			if (!schema.includes("null"))
				throw new Error("iceberg: a required manifest list field is missing");
			return null;
		}
		const branch = schema.find((b) => b !== "null");
		return shape(branch as AvroSchema, value);
	}
	if (typeof schema === "object" && schema.type === "record") {
		const byId = value as Record<number, unknown>;
		const out: Record<string, AvroValue> = {};
		for (const field of schema.fields ?? []) {
			const id = field["field-id"] as number;
			const given = byId[id];
			if (given === undefined && !(Array.isArray(field.type) && field.type.includes("null"))) {
				throw new Error(`iceberg: no value for required manifest list field ${field.name}`);
			}
			out[field.name] = shape(field.type, given ?? null);
		}
		return out;
	}
	if (typeof schema === "object" && schema.type === "array") {
		return (value as unknown[]).map((item) => shape(schema.items as AvroSchema, item));
	}
	return value as AvroValue;
}

/**
 * A manifest list: `added` first, as Iceberg orders a new snapshot's own
 * manifests, then every entry of `parent` exactly as it was read. Written in
 * the parent's own schema, so nothing the parent carries is lost.
 */
export function manifestList(
	added: EntryById,
	parent: ManifestList | null,
	header: { snapshotId: bigint; parentId: bigint | null; sequenceNumber: number },
): Uint8Array {
	return manifestListOf([added], parent, parent, header);
}

/**
 * A manifest list of `added`, then every entry of `carried` as it was read;
 * written in `schemaOf`'s schema where there is one. Replacing a table's
 * files carries nothing on, and still writes in its list's schema.
 */
export function manifestListOf(
	added: readonly EntryById[],
	carried: ManifestList | null,
	schemaOf: ManifestList | null,
	header: { snapshotId: bigint; parentId: bigint | null; sequenceNumber: number },
): Uint8Array {
	const schema = schemaOf?.schema ?? MANIFEST_FILE_SCHEMA;
	const entries = [...added.map((entry) => shape(schema, entry)), ...(carried?.entries ?? [])];
	return writeContainer(schema, entries, {
		"snapshot-id": String(header.snapshotId),
		"parent-snapshot-id": header.parentId === null ? "null" : String(header.parentId),
		"sequence-number": String(header.sequenceNumber),
		"format-version": "2",
	});
}
