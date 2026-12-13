/**
 * An ad read's rows into its tables (`tables.ts`): the table made with its
 * declared columns where it is not there yet, any declared column it lacks
 * added, and the account's rows replaced in one commit — the new rows'
 * data file beside an equality delete of the keys they replace — made once
 * per run and table, so a step retried after its commit writes nothing again.
 * Search Console's reads (API.md §5.72) write their tables the same way,
 * through `ensureDeclaredTable` and `replaceRowsByKey`.
 */

import {
	addColumns,
	commitEqualityDeletes,
	dataFile,
	dataPath,
	type TableMetadata,
	type WrittenDeleteFile,
	type WrittenFile,
} from "@plovent/iceberg";
import { BATCH_SUMMARY_KEY, commitOnce, committedAs, type TableTarget } from "../load.ts";
import {
	AD_TABLES,
	accountKey,
	type AdTableKind,
	adTableName,
	dayKey,
	replaceKey,
} from "./tables.ts";
import { plainText } from "./types.ts";
import type { ColumnType } from "./tables.ts";

/** Where a project's ad tables live. */
export interface AdTarget extends Omit<TableTarget, "table"> {
	project: string;
}

function schemaOf(metadata: TableMetadata) {
	const schema = metadata.schemas.find((s) => s["schema-id"] === metadata["current-schema-id"]);
	if (!schema) throw new Error("iceberg: the table's current schema is missing");
	return schema;
}

/** A table's declared shape: what SQL reads it as, and its columns in order. */
export interface DeclaredTable {
	name: string;
	columns: ReadonlyArray<readonly [string, ColumnType]>;
}

/** The table, made with its declared columns, any declared column it lacks added. */
export async function ensureDeclaredTable(
	target: Omit<TableTarget, "table">,
	spec: DeclaredTable,
	name: string,
): Promise<{ metadata: TableMetadata; table: TableTarget }> {
	const table: TableTarget = {
		catalog: target.catalog,
		store: target.store,
		namespace: target.namespace,
		table: name,
	};
	let found = await target.catalog.findTable(target.namespace, table.table);
	if (!found) {
		await target.catalog.createNamespace(target.namespace);
		try {
			found = await target.catalog.createTable(target.namespace, table.table, {
				schema: {
					type: "struct",
					fields: spec.columns.map(([column, type], i) => ({
						id: i + 1,
						name: column,
						required: false,
						type,
					})),
				},
			});
		} catch (error) {
			// Made meanwhile by another attempt: take it.
			found = await target.catalog.findTable(target.namespace, table.table);
			if (!found) throw error;
		}
	}
	const fields = schemaOf(found.metadata).fields;
	for (const [column, type] of spec.columns) {
		const field = fields.find((one) => one.name === column);
		if (field && String(field.type) !== type) {
			throw new Error(
				`${spec.name}.${column} is ${String(field.type)} where ${type} is declared: raise the table's version to make it anew`,
			);
		}
	}
	const known = new Set(fields.map((field) => field.name));
	const missing = spec.columns
		.filter(([column]) => !known.has(column))
		.map(([column, type]) => ({ name: column, type }));
	const metadata =
		missing.length > 0
			? await addColumns(target.catalog, target.namespace, table.table, missing)
			: found.metadata;
	return { metadata, table };
}

/** The table of the kind, made with its declared columns, any declared column it lacks added. */
export async function ensureAdTable(
	target: AdTarget,
	kind: AdTableKind,
): Promise<{ metadata: TableMetadata; table: TableTarget }> {
	return ensureDeclaredTable(target, AD_TABLES[kind], adTableName(target.project, kind));
}

/** Rows as declared columns hold them: each declared column, nothing else, each as its type. */
export function shapedRows(
	columns: ReadonlyArray<readonly [string, ColumnType]>,
	rows: readonly Record<string, unknown>[],
): Record<string, unknown>[] {
	return rows.map((row) => {
		const out: Record<string, unknown> = {};
		for (const [name, type] of columns) {
			const value = row[name];
			if (value === undefined || value === null) {
				out[name] = null;
			} else if (type === "long") {
				const n = typeof value === "number" ? value : Number(value);
				out[name] = Number.isFinite(n) ? Math.round(n) : null;
			} else if (type === "double") {
				const n = typeof value === "number" ? value : Number(value);
				out[name] = Number.isFinite(n) ? n : null;
			} else if (type === "boolean") {
				out[name] = typeof value === "boolean" ? value : value === "true";
			} else if (type === "timestamptz") {
				out[name] = value instanceof Date ? value : new Date(value as number);
			} else {
				out[name] = plainText(value);
			}
		}
		return out;
	});
}

/** Rows as a table's columns hold them: each declared column, nothing else. */
export function shaped(
	kind: AdTableKind,
	rows: readonly Record<string, unknown>[],
): Record<string, unknown>[] {
	return shapedRows(AD_TABLES[kind].columns, rows);
}

/**
 * Replaces the rows whose `column` holds any of `replaced` with `rows`
 * (each already holding its key), in one commit: the new rows' data file
 * beside an equality delete of the keys. Once per `batch`.
 */
export async function replaceRowsByKey(
	target: Omit<TableTarget, "table">,
	spec: DeclaredTable,
	name: string,
	change: {
		column: string;
		replaced: readonly string[];
		rows: readonly Record<string, unknown>[];
		batch: string;
		summary: Record<string, string>;
	},
): Promise<{ committed: boolean; rows: number }> {
	const { metadata, table } = await ensureDeclaredTable(target, spec, name);
	const { column, replaced, rows, batch, summary } = change;
	if (await committedAs(table, batch)) return { committed: false, rows: rows.length };
	const schema = schemaOf(metadata);
	if (rows.length === 0) {
		// Nothing to add: the rows replaced deleted alone.
		const done = await commitEqualityDeletes({
			catalog: target.catalog,
			store: target.store,
			namespace: target.namespace,
			table: table.table,
			deletes: [{ partition: {}, column, values: [...replaced] }],
			summary: { ...summary, [BATCH_SUMMARY_KEY]: batch },
		});
		return { committed: done !== null, rows: 0 };
	}
	const file = batch.replace(/[^A-Za-z0-9_-]+/g, "_");
	const { bytes, records } = dataFile(shapedRows(spec.columns, rows), schema);
	const path = dataPath(metadata, `${file}.parquet`);
	await target.store.put(path, bytes);
	const files: WrittenFile[] = [{ path, size: bytes.length, records }];
	const field = schema.fields.find((one) => one.name === column);
	if (!field) throw new Error(`The key column "${column}" is not in ${spec.name}`);
	const deletes: WrittenDeleteFile[] = [];
	if (replaced.length > 0) {
		const keys = dataFile(
			replaced.map((value) => ({ [column]: value })),
			{ "schema-id": schema["schema-id"], type: "struct", fields: [{ ...field, required: false }] },
		);
		const keysPath = dataPath(metadata, `${file}-keys.parquet`);
		await target.store.put(keysPath, keys.bytes);
		deletes.push({
			path: keysPath,
			size: keys.bytes.length,
			records: keys.records,
			equality_ids: [field.id],
		});
	}
	const outcome = await commitOnce(table, { kind: "upsert", files, deletes }, batch, summary);
	return { committed: outcome.committed, rows: rows.length };
}

/**
 * Replaces the account's rows of a table with these: for an object table
 * every row of the account, for a daily table every row of the days given,
 * whether or not any row is now for one. Once per `batch`.
 */
export async function replaceAccountRows(
	target: AdTarget,
	kind: AdTableKind,
	who: { platform: string; account_id: string; days?: readonly string[] },
	rows: readonly Record<string, unknown>[],
	batch: string,
): Promise<{ committed: boolean; rows: number }> {
	const column = replaceKey(kind);
	const daily = AD_TABLES[kind].replace === "daily";
	const replaced = daily
		? (who.days ?? []).map((date) => dayKey(who.platform, who.account_id, date))
		: [accountKey(who.platform, who.account_id)];
	const keyed = rows.map((row) => ({
		...row,
		platform: who.platform,
		account_id: who.account_id,
		[column]: daily
			? dayKey(who.platform, who.account_id, String(row.date))
			: accountKey(who.platform, who.account_id),
	}));
	return replaceRowsByKey(target, AD_TABLES[kind], adTableName(target.project, kind), {
		column,
		replaced,
		rows: keyed,
		batch,
		summary: { "plovent.ads-account": accountKey(who.platform, who.account_id) },
	});
}
