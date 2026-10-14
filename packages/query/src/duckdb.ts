/**
 * DuckDB, over Parquet on disk: R2 SQL's stand-in for tests and for
 * `query-lab`.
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
import { promisify } from "node:util";
import type { QueryEngine, QueryPlan, QueryResult } from "./types.ts";

const run = promisify(execFile);

export interface DuckDbOptions {
	/** Parquet for each table, by the name the query uses (`LOCAL_CATALOG`). */
	tables: Record<string, string>;
	/** The binary, if it is not on the path. */
	binary?: string;
	/** Bytes of output to accept. A dashboard query returns little. */
	max_output_bytes?: number;
}

export class DuckDbEngine implements QueryEngine {
	private readonly options: DuckDbOptions;

	constructor(options: DuckDbOptions) {
		this.options = options;
	}

	async run(plan: QueryPlan): Promise<QueryResult> {
		const views = Object.entries(this.options.tables).map(
			([name, path]) =>
				`CREATE OR REPLACE VIEW ${name} AS SELECT * FROM read_parquet('${path}', hive_partitioning=true);`,
		);
		const script = `${views.join("\n")}\n${plan.sql};`;
		const { stdout } = await run(this.options.binary ?? "duckdb", ["-json", "-c", script], {
			maxBuffer: this.options.max_output_bytes ?? 64 * 1024 * 1024,
		});
		const rows = stdout.trim() === "" ? [] : (JSON.parse(stdout) as unknown);
		return { rows: Array.isArray(rows) ? rows : [] };
	}
}
