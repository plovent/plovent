/**
 * Rows into a synced table: an Iceberg table of the deployment's own, which
 * the Worker writes (`@plovent/iceberg`), where PostHog writes a Delta table.
 *
 * - **Names** as PostHog's pipeline normalizes a batch's columns
 *   (`normalizeColumnNames`), nested values as their JSON text.
 * - **The table** is made by the first batch that has rows — PostHog skips
 *   registering a first sync of none — and each later batch's new columns
 *   are added to it, optional. A column cannot change type: a value its
 *   column cannot hold fails the batch, as PostHog's "a column's type
 *   changed" does.
 * - **A batch is one data file**, Parquet, zstd, its columns carrying their
 *   field ids, and a merge's batch is first deduped on its key, the last row
 *   kept, as PostHog's merge does.
 * - **Each commit is made once**: it carries the sync's job and batch in its
 *   snapshot's summary, and a retried batch finding it there commits nothing
 *   again — where PostHog's v2 pipeline could write a chunk twice.
 */

import {
	addColumns,
	commitChange,
	dataFile,
	dataPath,
	newColumns,
	type ObjectStore,
	type RestCatalog,
	type TableChange,
	type TableMetadata,
	type WrittenDeleteFile,
	type WrittenFile,
} from "@plovent/iceberg";
import { normalizeColumnNames } from "./naming.ts";
import type { WarehouseColumn } from "./records.ts";

export interface TableTarget {
	catalog: RestCatalog;
	store: ObjectStore;
	namespace: string;
	table: string;
}

/** The current schema of a table's metadata. */
function schemaOf(metadata: TableMetadata) {
	const schema = metadata.schemas.find((s) => s["schema-id"] === metadata["current-schema-id"]);
	if (!schema) throw new Error("iceberg: the table's current schema is missing");
	return schema;
}

/**
 * Rows as the table takes them: each batch's column names normalized
 * together, as PostHog's are, so two names that normalize alike stay apart;
 * and, where the batch is merged on `keys`, one row a key, the last.
 */
export function prepareRows(
	rows: readonly Record<string, unknown>[],
	keys: readonly string[] | null = null,
): Record<string, unknown>[] {
	const names: string[] = [];
	const seen = new Set<string>();
	for (const row of rows) {
		for (const name of Object.keys(row)) {
			if (!seen.has(name)) {
				seen.add(name);
				names.push(name);
			}
		}
	}
	const normalized = normalizeColumnNames(names);
	const rename = new Map(names.map((name, i) => [name, normalized[i] as string]));
	const out = rows.map((row) => {
		const renamed: Record<string, unknown> = {};
		for (const [name, value] of Object.entries(row)) renamed[rename.get(name) as string] = value;
		return renamed;
	});
	if (!keys?.length) return out;
	const byKey = new Map<string, Record<string, unknown>>();
	for (const row of out) byKey.set(JSON.stringify(keys.map((key) => row[key] ?? null)), row);
	return [...byKey.values()];
}

/** The table, made with the batch's columns where it is not there yet, and given any column the batch adds. */
export async function ensureTable(
	target: TableTarget,
	rows: readonly Record<string, unknown>[],
): Promise<TableMetadata> {
	const { catalog, namespace, table } = target;
	let found = await catalog.findTable(namespace, table);
	if (!found) {
		await catalog.createNamespace(namespace);
		const columns = newColumns(rows, new Set());
		try {
			found = await catalog.createTable(namespace, table, {
				schema: {
					type: "struct",
					fields: columns.map((column, i) => ({
						id: i + 1,
						name: column.name,
						required: false,
						type: column.type,
					})),
				},
			});
		} catch (error) {
			// Made meanwhile by another attempt of the batch: take it, as PostHog's create-if-missing does.
			found = await catalog.findTable(namespace, table);
			if (!found) throw error;
		}
	}
	const known = new Set(schemaOf(found.metadata).fields.map((field) => field.name));
	const added = newColumns(rows, known);
	return added.length > 0 ? addColumns(catalog, namespace, table, added) : found.metadata;
}

/** A batch's rows as one data file under the table's location, named by the sync's job and batch. */
export async function writeBatch(
	target: TableTarget,
	metadata: TableMetadata,
	rows: readonly Record<string, unknown>[],
	name: string,
): Promise<WrittenFile> {
	const { bytes, records } = dataFile(rows, schemaOf(metadata));
	const path = dataPath(metadata, `${name}.parquet`);
	await target.store.put(path, bytes);
	return { path, size: bytes.length, records };
}

/** A merged batch's keys as an equality delete file: every earlier row of one of these keys goes. */
export async function writeKeys(
	target: TableTarget,
	metadata: TableMetadata,
	rows: readonly Record<string, unknown>[],
	keys: readonly string[],
	name: string,
): Promise<WrittenDeleteFile> {
	const schema = schemaOf(metadata);
	const fields = keys.map((key) => {
		const field = schema.fields.find((f) => f.name === key);
		if (!field) throw new Error(`The primary key column "${key}" is not in the table`);
		return { ...field, required: false };
	});
	const { bytes, records } = dataFile(
		rows.map((row) => Object.fromEntries(keys.map((key) => [key, row[key] ?? null]))),
		{ "schema-id": schema["schema-id"], type: "struct", fields },
	);
	const path = dataPath(metadata, `${name}-keys.parquet`);
	await target.store.put(path, bytes);
	return { path, size: bytes.length, records, equality_ids: fields.map((field) => field.id) };
}

/** The summary key a sync's commits carry: which job and batch made them. */
export const BATCH_SUMMARY_KEY = "plovent.import-batch";

/**
 * Commits a batch's change once: where the table already has a snapshot of
 * this batch — an attempt whose answer was lost, or a step retried after its
 * commit — nothing is committed again.
 */
export async function commitOnce(
	target: TableTarget,
	change: TableChange,
	batch: string,
	/** What else the snapshot's summary keeps, beside the batch. */
	summary: Record<string, string> = {},
): Promise<{ committed: boolean }> {
	const { metadata } = await target.catalog.loadTable(target.namespace, target.table);
	if (
		(metadata.snapshots ?? []).some((snapshot) => snapshot.summary[BATCH_SUMMARY_KEY] === batch)
	) {
		return { committed: false };
	}
	await commitChange({ ...target, change, summary: { ...summary, [BATCH_SUMMARY_KEY]: batch } });
	return { committed: true };
}

/**
 * Whether the table has a commit made under `batch`: that commit's files are
 * then the table's, to be kept whatever fails after. Taken as so where the
 * catalog cannot say: a file left over costs less than a table that cannot
 * be read.
 */
export async function committedAs(target: TableTarget, batch: string): Promise<boolean> {
	try {
		const found = await target.catalog.findTable(target.namespace, target.table);
		return (
			found !== null &&
			(found.metadata.snapshots ?? []).some(
				(snapshot) => snapshot.summary[BATCH_SUMMARY_KEY] === batch,
			)
		);
	} catch {
		return true;
	}
}

/** HogQL's names for the Iceberg types a synced table's columns have. */
const HOGQL: Record<string, string> = {
	string: "StringDatabaseField",
	long: "IntegerDatabaseField",
	int: "IntegerDatabaseField",
	double: "FloatDatabaseField",
	float: "FloatDatabaseField",
	boolean: "BooleanDatabaseField",
	timestamptz: "DateTimeDatabaseField",
	timestamp: "DateTimeDatabaseField",
	date: "DateDatabaseField",
};

/** A table's columns as a `DataWarehouseTable` describes them, in its order. */
export function describeColumns(metadata: TableMetadata): {
	columns: Record<string, WarehouseColumn>;
	column_order: string[];
} {
	const fields = schemaOf(metadata).fields;
	return {
		columns: Object.fromEntries(
			fields.map((field) => {
				const type = String(field.type);
				return [
					field.name,
					{ hogql: HOGQL[type] ?? "StringDatabaseField", iceberg: type, valid: true },
				];
			}),
		),
		column_order: fields.map((field) => field.name),
	};
}

/** How many rows the table holds now, as its current snapshot's summary counts them. */
export function rowCount(metadata: TableMetadata): number | null {
	const id = metadata.refs?.main?.["snapshot-id"] ?? metadata["current-snapshot-id"];
	const snapshot = metadata.snapshots?.find((s) => s["snapshot-id"] === id);
	const total = snapshot?.summary["total-records"];
	const deletes = snapshot?.summary["total-equality-deletes"];
	if (total === undefined || !/^\d+$/.test(total)) return null;
	// Rows a merge replaced still count in the files until compaction applies its deletes.
	return deletes === undefined || deletes === "0" ? Number(total) : null;
}
