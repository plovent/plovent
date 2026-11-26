/**
 * Tables kept from before: a deployment of the same name, uninstalled with its
 * data kept, left them in the bucket's catalog. Cloudflare won't make a sink
 * for a table that is there, but a sink makes its table only at its first
 * write, and appends to one of its columns found there then. So a kept table
 * is widened to the release's columns, moved aside while its sink is made, and
 * moved back before anything is written (tried on a real account, 2026-10-26).
 * An install that stops between the two moves leaves it aside: the next try,
 * or the next install of that name, finds it there by its name and carries it
 * on as it would have (steps.ts's `tables`).
 */

import type { ReleaseTable } from "./release.ts";
import { ApiError, type Rest } from "./rest.ts";

/** A stream's types as its sink writes them in Iceberg. */
const ICEBERG: Record<string, string> = {
	string: "string",
	timestamp: "timestamp",
	int64: "long",
	int32: "int",
	bool: "boolean",
};

/** The column every sink adds: a table without it wasn't made by Pipelines. */
const INGESTED = "__ingest_ts";

/** Where a kept table waits while its sink is made. */
export const asideOf = (table: string) => `${table}__kept`;

interface Field {
	id: number;
	name: string;
	required: boolean;
	type: unknown;
}
interface Schema {
	"schema-id": number;
	fields: Field[];
}
interface Metadata {
	"current-schema-id": number;
	"last-column-id": number;
	schemas: Schema[];
}

/** A bucket's catalog, over Iceberg REST, with a token that may write its tables. */
export async function catalogOf(api: Rest, bucket: string) {
	const config = await api.catalog<{
		overrides?: { prefix?: string };
		defaults?: { prefix?: string };
	}>("GET", `/${bucket}/v1/config?warehouse=${api.accountId}_${bucket}`);
	const prefix = config.overrides?.prefix ?? config.defaults?.prefix;
	const root = `/${bucket}/v1${prefix ? `/${prefix}` : ""}`;
	const at = (namespace: string, name: string) =>
		`${root}/namespaces/${encodeURIComponent(namespace)}/tables/${encodeURIComponent(name)}`;
	return {
		/** A table's metadata, or null where there is none. */
		async find(namespace: string, name: string) {
			try {
				return (await api.catalog<{ metadata: Metadata }>("GET", at(namespace, name))).metadata;
			} catch (error) {
				if (error instanceof ApiError && error.missing) return null;
				throw error;
			}
		},
		async rename(namespace: string, from: string, to: string) {
			await api.catalog("POST", `${root}/tables/rename`, {
				source: { namespace: [namespace], name: from },
				destination: { namespace: [namespace], name: to },
			});
		},
		/** Adds the release's columns a kept table lacks, optional, as Iceberg adds any to a table with rows. */
		async widen(table: ReleaseTable, metadata: Metadata) {
			const missing = lacking(table, metadata);
			if (missing.length === 0) return;
			const schema = current(metadata);
			let id = metadata["last-column-id"];
			await api.catalog("POST", at(table.namespace, table.table), {
				requirements: [
					{ type: "assert-current-schema-id", "current-schema-id": schema["schema-id"] },
				],
				updates: [
					{
						action: "add-schema",
						schema: {
							type: "struct",
							"schema-id": schema["schema-id"] + 1,
							fields: [
								...schema.fields,
								...missing.map((field) => ({
									id: ++id,
									name: field.name,
									required: false,
									type: ICEBERG[field.type],
								})),
							],
						},
						"last-column-id": id,
					},
					{ action: "set-current-schema", "schema-id": -1 },
				],
			});
		},
	};
}

const current = (metadata: Metadata) =>
	metadata.schemas.find((schema) => schema["schema-id"] === metadata["current-schema-id"]) ??
	metadata.schemas[0] ?? { "schema-id": 0, fields: [] };

const lacking = (table: ReleaseTable, metadata: Metadata) => {
	const has = new Set(current(metadata).fields.map((field) => field.name));
	return table.fields.filter((field) => !has.has(field.name));
};

/** Why a table found where Plovent's goes isn't one it can take over, or null where it is. */
export function notOurs(table: ReleaseTable, metadata: Metadata): string | null {
	const fields = new Map(current(metadata).fields.map((field) => [field.name, field]));
	if (!fields.has(INGESTED)) return "Pipelines didn't make it";
	for (const field of table.fields) {
		const found = fields.get(field.name);
		if (found && found.type !== ICEBERG[field.type])
			return `its ${field.name} is ${String(found.type)}, not ${ICEBERG[field.type]}`;
	}
	return null;
}
