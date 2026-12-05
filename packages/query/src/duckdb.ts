/**
 * DuckDB, over Parquet on disk: R2 SQL's stand-in for tests and for
 * measuring locally.
 *
 * It reads the same layout Pipelines writes — day-partitioned zstd Parquet,
 * `__ingest_ts` and all — so a query that answers here answers there, as far
 * as anything off a real endpoint can say. What it cannot show is R2 SQL's
 * latency, its budget gate, or the parts of its grammar it does not share;
 * `checkDialect` covers the last of those.
 *
 * Node only: it runs the `duckdb` binary. Nothing in a Worker imports it.
 */

import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { JSON_CAP } from "./json.ts";
import type { QueryEngine, QueryPlan, QueryResult } from "./types.ts";

const run = promisify(execFile);

/**
 * DuckDB's JSON functions, each made to refuse a document over Basin SQL's
 * cap as Basin SQL does (`json.ts`): a macro of the function's own name,
 * which DuckDB resolves before the function, around the function itself. So
 * a query that reads JSON past the cap without the dialect's guard fails
 * here, not in a deployment. Every engine here runs with them; the dialect
 * reads past the cap by the functions' full names, `system.main.…`, where
 * Basin SQL's reads use regular expressions instead.
 *
 * `error()` is volatile, and DuckDB, from 2.0, refuses a volatile expression
 * as a window function's key ("PARTITION BY window expressions cannot be
 * volatile", and `ORDER BY`'s the same), which Basin SQL takes: so a query
 * here names a JSON read as a column in the stage below a window, and
 * partitions and orders by the column. As a window function's argument, in
 * `GROUP BY`, a join's `ON` and an aggregate's `ORDER BY` it is taken.
 */
export function jsonCapMacros(cap: number): string {
	return (
		[
			["json_extract", ["doc, path"]],
			["json_extract_string", ["doc, path"]],
			["json_value", ["doc, path"]],
			["json_exists", ["doc, path"]],
			["json_type", ["doc", "doc, path"]],
			["json_keys", ["doc", "doc, path"]],
			["json_array_length", ["doc", "doc, path"]],
			["json_contains", ["doc, needle"]],
		] as const
	)
		.map(([name, forms]) => {
			const capped = `CASE WHEN strlen(doc) > ${cap} THEN error(concat('${name}() argument 1 exceeds the maximum byte length of ${cap} (got ', strlen(doc), ' bytes), as Basin SQL refuses it')) ELSE doc END`;
			const each = forms.map((params) => {
				const rest = params.split(", ").slice(1);
				return `(${params}) AS system.main.${name}(${[capped, ...rest].join(", ")})`;
			});
			return `CREATE OR REPLACE TEMP MACRO ${name}${each.join(", ")};`;
		})
		.join("\n");
}

/** Those macros at Basin SQL's own cap, as every engine here runs with. */
export const JSON_CAP_MACROS = jsonCapMacros(JSON_CAP);

export interface DuckDbOptions {
	/** Parquet for each table, by the name the query uses (`LOCAL_CATALOG`). */
	tables: Record<string, string>;
	/** The binary, if it is not on the path. */
	binary?: string;
	/** Bytes of output to accept. A dashboard query returns little. */
	max_output_bytes?: number;
	/**
	 * Columns a table's files were written before, each with its type, read
	 * as null: as Iceberg reads a widened table's older files. The local
	 * dataset the tests read predates `sample_interval`.
	 */
	predates?: Record<string, Record<string, string>>;
}

export class DuckDbEngine implements QueryEngine {
	private readonly options: DuckDbOptions;

	constructor(options: DuckDbOptions) {
		this.options = options;
	}

	async run(plan: QueryPlan): Promise<QueryResult> {
		const views = Object.entries(this.options.tables).map(([name, path]) => {
			const added = Object.entries(this.options.predates?.[name] ?? {}).map(
				([column, type]) => `, CAST(NULL AS ${type}) AS ${column}`,
			);
			return `CREATE OR REPLACE VIEW ${name} AS SELECT *${added.join("")} FROM read_parquet('${path}', hive_partitioning=true);`;
		});
		const script = `${JSON_CAP_MACROS}\n${views.join("\n")}\n${plan.sql};`;
		const options = { maxBuffer: this.options.max_output_bytes ?? 64 * 1024 * 1024 };
		const binary = this.options.binary ?? "duckdb";
		// On the command line, where a carriage return in a string stays one: the
		// CLI drops it from a file. From a file only past what a command line holds.
		if (script.length < LONGEST_COMMAND) {
			return rowsOf((await run(binary, ["-json", "-c", script], options)).stdout);
		}
		const dir = await mkdtemp(join(tmpdir(), "duckdb-"));
		try {
			const file = join(dir, "q.sql");
			await writeFile(file, script);
			return rowsOf((await run(binary, ["-json", "-f", file], options)).stdout);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	}
}

/** Characters of SQL passed on a command line: macOS takes 1 MiB of arguments and environment. */
const LONGEST_COMMAND = 256 * 1024;

function rowsOf(stdout: string): QueryResult {
	const rows = stdout.trim() === "" ? [] : (JSON.parse(stdout) as unknown);
	return { rows: Array.isArray(rows) ? rows : [] };
}
