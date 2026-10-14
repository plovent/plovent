/**
 * Tables of an in-memory catalog written to disk, as an Iceberg reader finds
 * them, so DuckDB's `iceberg_scan` reads what a sync or a refresh wrote, its
 * deletes applied: for tests.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { stringifyJson, type TableMetadata } from "@plovent/iceberg";

/** What an in-memory catalog keeps (`MemoryCatalog` in `@plovent/iceberg`'s testing module). */
interface Catalogued {
	readonly tables: ReadonlyMap<string, TableMetadata>;
}

/** What an in-memory store keeps (`MemoryStore`). */
interface Stored {
	readonly objects: ReadonlyMap<string, Uint8Array>;
}

/** Whether DuckDB, with its Iceberg extension, is here to read them. */
export const hasIceberg = (() => {
	try {
		execFileSync("duckdb", ["-c", "LOAD iceberg"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
})();

/** Every table of the catalog under `dir`: each one's root, by name, for `iceberg_scan`. */
export function tablesOnDisk(memory: Catalogued, store: Stored, dir: string): Map<string, string> {
	for (const [location, bytes] of store.objects) {
		const local = join(dir, location.replace(/^s3:\/\/bucket\//, ""));
		mkdirSync(dirname(local), { recursive: true });
		writeFileSync(local, bytes);
	}
	const roots = new Map<string, string>();
	for (const [name, metadata] of memory.tables) {
		const root = join(dir, metadata.location.replace(/^s3:\/\/bucket\//, ""));
		mkdirSync(join(root, "metadata"), { recursive: true });
		writeFileSync(
			join(root, "metadata", "v9.metadata.json"),
			stringifyJson({
				...metadata,
				"last-updated-ms": 0,
				"snapshot-log": [],
				"metadata-log": [],
				"current-snapshot-id": metadata["current-snapshot-id"] ?? -1,
			}),
		);
		writeFileSync(join(root, "metadata", "version-hint.text"), "9");
		roots.set(name, root);
	}
	return roots;
}

/** A table on disk as DuckDB reads it, in SQL's `FROM`. */
export function scanSql(root: string): string {
	return `iceberg_scan('${root}', allow_moved_paths := true)`;
}

/** DuckDB's rows for SQL over the tables, the Iceberg extension loaded. */
export function duckRows(sql: string): Array<Record<string, unknown>> {
	const out = execFileSync(
		"duckdb",
		["-json", "-c", `LOAD iceberg; SET TimeZone = 'UTC'; ${sql}`],
		{
			encoding: "utf8",
			maxBuffer: 256 * 1024 * 1024,
		},
	).trim();
	return out === "" ? [] : (JSON.parse(out) as Array<Record<string, unknown>>);
}
