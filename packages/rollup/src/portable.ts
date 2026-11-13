/**
 * The rollup job without the Workers runtime: the loop and its record shape,
 * for Node — the tests, and anything that wants to run a rollup against
 * DuckDB rather than R2 SQL.
 */

export type {
	RollupCursor,
	RollupOptions,
	RollupRecord,
	RollupReport,
	RollupStream,
} from "./job.ts";
export { runRollup, toRollupRecord } from "./job.ts";
export { MemoryCursor } from "./memory.ts";
export { STORED_LATE_MS } from "./counts.ts";
