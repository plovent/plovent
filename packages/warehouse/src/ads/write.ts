/**
 * An ad read's rows into its tables (`tables.ts`): the table made with its
 * declared columns where it is not there yet, any declared column it lacks
 * added, and the account's rows replaced in one commit — the new rows'
 * data file beside an equality delete of the keys they replace — made once
 * per run and table, so a step retried after its commit writes nothing again.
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

/** Where a project's ad tables live. */
export interface AdTarget extends Omit<TableTarget, "table"> {
	project: string;
}

function schemaOf(metadata: TableMetadata) {
	const schema = metadata.schemas.find((s) => s["schema-id"] === metadata["current-schema-id"]);
	if (!schema) throw new Error("iceberg: the table's current schema is missing");
	return schema;
}

/** The table of the kind, made with its declared columns, any declared column it lacks added. */
export async function ensureAdTable(
	target: AdTarget,
	kind: AdTableKind,
): Promise<{ metadata: TableMetadata; table: TableTarget }> {
	const spec = AD_TABLES[kind];
	const table: TableTarget = { ...target, table: adTableName(target.project, kind) };
	let found = await target.catalog.findTable(target.namespace, table.table);
	if (!found) {
		await target.catalog.createNamespace(target.namespace);
		try {
			found = await target.catalog.createTable(target.namespace, table.table, {
				schema: {
					type: "struct",
					fields: spec.columns.map(([name, type], i) => ({
						id: i + 1,
						name,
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
	for (const [name, type] of spec.columns) {
		const field = fields.find((one) => one.name === name);
		if (field && String(field.type) !== type) {
			throw new Error(
				`${spec.name}.${name} is ${String(field.type)} where ${type} is declared: raise the table's version to make it anew`,
			);
		}
	}
	const known = new Set(fields.map((field) => field.name));
	const missing = spec.columns
		.filter(([name]) => !known.has(name))
		.map(([name, type]) => ({ name, type }));
	const metadata =
		missing.length > 0
			? await addColumns(target.catalog, target.namespace, table.table, missing)
			: found.metadata;
	return { metadata, table };
}

/** Rows as a table's columns hold them: each declared column, nothing else. */
export function shaped(
	kind: AdTableKind,
	rows: readonly Record<string, unknown>[],
): Record<string, unknown>[] {
	const columns = AD_TABLES[kind].columns;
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
			} else if (type === "timestamptz") {
				out[name] = value instanceof Date ? value : new Date(value as number);
			} else {
				out[name] = plainText(value);
			}
		}
		return out;
	});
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
	const { metadata, table } = await ensureAdTable(target, kind);
	if (await committedAs(table, batch)) return { committed: false, rows: rows.length };
	const schema = schemaOf(metadata);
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
	const summary = { "plovent.ads-account": accountKey(who.platform, who.account_id) };
	if (keyed.length === 0) {
		// Nothing to add: the rows replaced deleted alone.
		const done = await commitEqualityDeletes({
			catalog: target.catalog,
			store: target.store,
			namespace: target.namespace,
			table: table.table,
			deletes: [{ partition: {}, column, values: replaced }],
			summary: { ...summary, [BATCH_SUMMARY_KEY]: batch },
		});
		return { committed: done !== null, rows: 0 };
	}
	const name = batch.replace(/[^A-Za-z0-9_-]+/g, "_");
	const { bytes, records } = dataFile(shaped(kind, keyed), schema);
	const path = dataPath(metadata, `${name}.parquet`);
	await target.store.put(path, bytes);
	const files: WrittenFile[] = [{ path, size: bytes.length, records }];
	const field = schema.fields.find((one) => one.name === column);
	if (!field) throw new Error(`The key column "${column}" is not in ${AD_TABLES[kind].name}`);
	const deletes: WrittenDeleteFile[] = [];
	if (replaced.length > 0) {
		const keys = dataFile(
			replaced.map((value) => ({ [column]: value })),
			{ "schema-id": schema["schema-id"], type: "struct", fields: [{ ...field, required: false }] },
		);
		const keysPath = dataPath(metadata, `${name}-keys.parquet`);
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
