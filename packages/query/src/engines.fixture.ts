/**
 * SQL run as the tests' two engines run it: DuckDB's CLI, the local engine,
 * and DataFusion, the engine Basin SQL is built on, by
 * `scripts/datafusion_sql.py`. Where the two read a function or a pattern
 * apart, as Rust's regular expressions and RE2 do, the SQL Basin runs is run
 * here too, not only checked.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JSON_CAP_MACROS, jsonCapMacros } from "./duckdb.ts";

/**
 * SQL run by the DuckDB CLI from a file, not stdin: a synchronous call fed
 * through stdin was once left waiting for its end under a full test run.
 * Its JSON functions refuse a document over Basin SQL's cap, as the engine's
 * do (`JSON_CAP_MACROS`), or over `cap` where one is given: the tests of the
 * reads past the cap run at a small one, as no document of theirs is 16 MiB.
 */
export function duckJson(sql: string, cap?: number): string {
	const dir = mkdtempSync(join(tmpdir(), "duck-"));
	try {
		const file = join(dir, "q.sql");
		writeFileSync(file, `${cap === undefined ? JSON_CAP_MACROS : jsonCapMacros(cap)}\n${sql}`);
		return execFileSync("duckdb", ["-json", "-f", file], { encoding: "utf8" });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** DuckDB's rows, as objects; `cap` as `duckJson` takes it. */
export function duckRows(sql: string, cap?: number): Array<Record<string, unknown>> {
	const out = duckJson(`${sql};`, cap).trim();
	return out === "" ? [] : (JSON.parse(out) as Array<Record<string, unknown>>);
}

export function hasDuckDb(): boolean {
	return runs("duckdb", ["--version"]);
}

export function hasUv(): boolean {
	return runs("uv", ["--version"]);
}

function runs(command: string, args: string[]): boolean {
	try {
		execFileSync(command, args, { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

/**
 * `scripts/datafusion_sql.py` run on `input`, from a file, not stdin, as
 * DuckDB's is: fed through stdin, a run was left waiting for its end under a
 * full test run.
 */
function fusion(input: string): string {
	const script = new URL("../../../scripts/datafusion_sql.py", import.meta.url).pathname;
	const dir = mkdtempSync(join(tmpdir(), "fusion-"));
	try {
		const file = join(dir, "input");
		writeFileSync(file, input);
		return execFileSync("uv", ["run", "--quiet", script, file], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** SQL as Basin SQL's engine runs it: DataFusion, by `scripts/datafusion_sql.py`. */
export function datafusion(sql: string): Array<Record<string, unknown>> {
	return JSON.parse(fusion(sql)) as Array<Record<string, unknown>>;
}

/** A table handed to DataFusion: each column's type, and its rows. */
export interface FusionTable {
	columns: Record<string, "string" | "int" | "double" | "bool" | "timestamp">;
	rows: Array<Record<string, unknown>>;
}

/**
 * A table as one project's rows, each with its `project_id`, as every table
 * keeps one and every read keeps to it: the tests' project, `test`, unless
 * said. And each again as another project's, which share the deployment's
 * tables, and no read of this project's may count.
 */
export function projectTable(table: FusionTable, project = "test"): FusionTable {
	const other = project === "other" ? "other-2" : "other";
	return {
		columns: { project_id: "string", ...table.columns },
		rows: [project, other].flatMap((id) => table.rows.map((row) => ({ project_id: id, ...row }))),
	};
}

/**
 * SQL as Basin SQL's engine runs it, over these tables; its error, DataFusion's
 * words. Its JSON functions refuse a document over Basin SQL's cap, or over
 * `cap` where one is given, as `duckJson`'s do.
 */
export function datafusionWith(
	sql: string,
	tables: Record<string, FusionTable>,
	cap?: number,
): Array<Record<string, unknown>> {
	try {
		const input = cap === undefined ? { sql, tables } : { sql, tables, json_cap: cap };
		return JSON.parse(fusion(JSON.stringify(input))) as Array<Record<string, unknown>>;
	} catch (error) {
		const stderr = String((error as { stderr?: unknown }).stderr ?? "");
		throw new Error(`DataFusion: ${stderr.trim().split("\n").slice(-3).join(" ")}`);
	}
}

/**
 * Rows to compare across the engines: in one order, numbers as numbers to
 * 12 digits, as each engine sums in its own order and writes its integers
 * its own way.
 */
export function comparable(rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
	const value = (v: unknown) => {
		const n =
			typeof v === "number" || typeof v === "bigint"
				? Number(v)
				: typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v)
					? Number(v)
					: v;
		return typeof n === "number" ? Number(n.toPrecision(12)) : n;
	};
	return rows
		.map((row) => Object.fromEntries(Object.entries(row).map(([key, v]) => [key, value(v)])))
		.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}
