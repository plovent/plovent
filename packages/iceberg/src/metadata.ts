/**
 * The parts of Iceberg's table metadata a commit reads, as the REST catalog
 * returns them (parsed by `parseJson`, so snapshot ids are `bigint`s).
 */

export interface SchemaField {
	id: number;
	name: string;
	required: boolean;
	type: unknown;
}

export interface TableSchema {
	"schema-id": number;
	type: "struct";
	fields: SchemaField[];
}

export interface PartitionField {
	name: string;
	transform: string;
	"source-id": number;
	"field-id": number;
}

export interface PartitionSpec {
	"spec-id": number;
	fields: PartitionField[];
}

export interface Snapshot {
	"snapshot-id": bigint;
	"parent-snapshot-id"?: bigint | null;
	"sequence-number"?: number;
	"timestamp-ms": number;
	"manifest-list": string;
	summary: Record<string, string>;
	"schema-id"?: number;
}

export interface TableMetadata {
	"format-version": number;
	"table-uuid": string;
	location: string;
	"last-sequence-number"?: number;
	"current-snapshot-id"?: bigint | null;
	snapshots?: Snapshot[];
	"current-schema-id": number;
	schemas: TableSchema[];
	"default-spec-id": number;
	"partition-specs": PartitionSpec[];
	refs?: Record<string, { "snapshot-id": bigint; type: string }>;
}

/** The snapshot the table's `main` branch is at, or null for a table never written. */
export function currentSnapshot(metadata: TableMetadata): Snapshot | null {
	const id = metadata.refs?.main?.["snapshot-id"] ?? metadata["current-snapshot-id"] ?? null;
	// `-1` is how metadata written before refs existed says "none".
	if (id === null || id < 0n) return null;
	const snapshot = metadata.snapshots?.find((s) => s["snapshot-id"] === id);
	if (!snapshot)
		throw new Error(`iceberg: the table's current snapshot ${id} is not among its snapshots`);
	return snapshot;
}

export function currentSchema(metadata: TableMetadata): TableSchema {
	const schema = metadata.schemas.find((s) => s["schema-id"] === metadata["current-schema-id"]);
	if (!schema) throw new Error("iceberg: the table's current schema is missing");
	return schema;
}

export function defaultSpec(metadata: TableMetadata): PartitionSpec {
	const spec = metadata["partition-specs"].find(
		(s) => s["spec-id"] === metadata["default-spec-id"],
	);
	if (!spec) throw new Error("iceberg: the table's default partition spec is missing");
	return spec;
}
