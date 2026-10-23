/**
 * Incremental runs of a view (API.md §5.37) through `runModels`, over the
 * object's real models on `node:sqlite`, an in-memory catalog, an engine
 * that answers each slice as Basin SQL writes rows — JSON text — and a
 * planner that decides as `viewPlanner` does, by `@plovent/modeling`'s write
 * plan, its fingerprint the query's text and keys. Held to PostHog's tests at
 * `938cae8f0d` (MIT), `posthog/temporal/tests/data_modeling/`:
 * `test_materialize_view_incremental.py`'s `TestIncrementalMaterialization`,
 * and `test_incremental_write.py`. Tables are read back by DuckDB, their
 * deletes applied.
 *
 * PostHog's batches are a slice's rows here: one query's answer, written as
 * one file and committed once, so a slice that fails writes none of itself.
 * Where Plovent differs by design: an update that cannot be applied — its
 * columns, or its keys — drops the watermark and rebuilds in the same run,
 * where PostHog's activity fails and its retry rebuilds; each run is a job
 * of its own, where PostHog's tests run one job thrice; two rows of one key
 * that are alike collapse (decision 8), and a key is held unique within a
 * slice, not across slices. Not here: `test_flag_off_rebuilds_every_run`, as
 * there is no flag, and `TestCDPRowStaging`, as there is no CDP producer.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RestCatalog } from "@plovent/iceberg";
import {
	FAILED_UPDATE_REASON_PREFIX,
	INCREMENTAL_COMPACT_FILE_THRESHOLD,
	incrementalConfigOf,
	incrementalStateOf,
	type Watermark,
	writePlan,
} from "@plovent/modeling";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { MemoryCatalog, MemoryStore } from "../../iceberg/src/testing.ts";
import { duckRows, hasIceberg, scanSql, tablesOnDisk } from "./iceberg.fixture.ts";
import {
	bufferedFiles,
	IncrementalWriteError,
	type ModelPlanner,
	type ModelRunObject,
	runModels,
	type SliceAnswer,
	UniqueKeyTracker,
} from "./model-run.ts";
import { Models, type IncrementalSetting, type ModelRunParams, type RunStarter } from "./models.ts";
import { WarehouseState } from "./store.ts";
import type { SyncSteps } from "./sync.ts";
import type { StoredView } from "./views.ts";

const NOW = Date.parse("2026-10-01T00:00:00Z");

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

const work = mkdtempSync(join(tmpdir(), "model-run-incremental-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const CONFIG: IncrementalSetting = {
	enabled: true,
	incremental_key: "day",
	unique_key: ["day"],
	lookback_seconds: 0,
};

const DAY1 = "2026-08-01T00:00:00Z";
const DAY2 = "2026-08-02T00:00:00Z";
const DAY3 = "2026-08-03T00:00:00Z";

/** A day as DuckDB writes a `TIMESTAMPTZ` back. */
const read = (iso: string) => `${iso.slice(0, 10)} 00:00:00+00`;

/** What one query of a run answers: its columns, as Basin SQL names their types, and its rows. */
interface Batch {
	columns: Array<{ name: string; type: string }>;
	rows: Array<Record<string, unknown>>;
}

/** PostHog's `_batch`: days and counts, `day` a time and the count `c`, or as named. */
const batch = (days: Array<string | null>, counts: number[], value = "c"): Batch => ({
	columns: [
		{ name: "day", type: "timestamp" },
		{ name: value, type: "int64" },
	],
	rows: days.map((day, i) => ({ day, [value]: counts[i] })),
});

/** Steps run once, as a Workflow runs a step that succeeds. */
const once: SyncSteps = { do: (_name, step) => step() };

/** Steps whose first answer was lost after they ran: each run again, as a Workflow retries it. */
const twice: SyncSteps = {
	async do(_name, step) {
		await step();
		return step();
	},
};

function harness() {
	const sql = nodeSql();
	let n = 0;
	const newId = () => `00000000-0000-7000-8000-${String(++n).padStart(12, "0")}`;
	const runs: RunStarter = { start: async () => {}, status: async () => "running" };
	const models = new Models(sql, new WarehouseState(sql), "test", runs, () => Date.now(), newId);
	const store = new MemoryStore();
	const memory = new MemoryCatalog({}, store);
	const catalog = new RestCatalog({
		endpoint: "https://catalog.example/a/b",
		warehouse: "a_b",
		token: "t",
		fetch: memory.fetch,
	});
	/** What the next run's queries answer, a slice each; PostHog's batches. */
	let batches: Batch[] = [];
	/** Each plan's window start: none for a rebuild. PostHog's `windows`. */
	const windows: Array<Watermark | null> = [];
	const queried: string[] = [];
	/** A table as DuckDB reads it, its deletes applied. */
	const tableRows = (table: string, order = "1") => {
		const root = tablesOnDisk(memory, store, join(work, crypto.randomUUID())).get(table) as string;
		return duckRows(`SELECT * FROM ${scanSql(root)} ORDER BY ${order}`);
	};
	const planner: ModelPlanner = {
		async plan(view, params) {
			const config = incrementalConfigOf(view.incremental);
			const fingerprint = config
				? JSON.stringify([view.query.query, config.incremental_key, [...config.unique_key].sort()])
				: null;
			const plan = writePlan({
				config: view.incremental,
				state: view.incremental_state,
				fingerprint,
				tableExists: view.table !== null,
			});
			const tracking = config
				? { key: config.incremental_key, unique: [...config.unique_key], fingerprint }
				: null;
			const update =
				config !== null && tracking !== null && plan.incremental && !params.fullRefresh;
			windows.push(update ? plan.since : null);
			const slices = (batches.length > 0 ? batches : [batch([], [])]).map((_, i) => ({
				plan: `slice#${i}`,
				estimate: null,
			}));
			return {
				write:
					update && config && tracking
						? { kind: "incremental", reason: plan.reason, keys: [...config.unique_key], tracking }
						: {
								kind: "full",
								reason: config ? plan.reason : view.table ? "full refresh" : "first run",
								tracking,
							},
				slices,
				estimate: null,
			};
		},
		async compaction(_view, table) {
			return { plan: `compact:${table.table}`, estimate: null };
		},
	};
	const query = async (plan: unknown): Promise<SliceAnswer> => {
		const key = String(plan);
		queried.push(key);
		let answer: Batch;
		if (key.startsWith("compact:")) {
			// Basin SQL reading the table whole, its deletes applied.
			const rows = tableRows(key.slice("compact:".length));
			answer = {
				columns: Object.keys(rows[0] ?? {}).map((name) => ({
					name,
					type: name === "day" ? "timestamp" : "int64",
				})),
				rows,
			};
		} else answer = batches[Number(key.split("#")[1])] ?? batch([], []);
		return {
			rows: (async function* () {
				for (const row of answer.rows) yield JSON.stringify(row);
			})(),
			columns: () => answer.columns,
			tail: () => ({ scanned_bytes: 1000 }),
		};
	};
	const object: ModelRunObject = {
		beginModelRun: (params) => models.beginRun(params),
		openModelJob: async (params, viewId) => models.openJob(params, viewId),
		priceModelJob: async (jobId, estimate, write) => {
			const refused = models.priceJob(jobId, estimate, 100_000_000_000);
			if (refused === null && write) models.planJob(jobId, write);
			return refused;
		},
		modelSliceCommitted: async (jobId, rows, progress) =>
			models.sliceCommitted(jobId, rows, progress),
		rebuildModelJob: async (jobId, reason) => models.rebuildJob(jobId, reason),
		compactModelJob: async (jobId) => models.compactJob(jobId),
		modelJobRunning: async (jobId) => models.stillRunning(jobId),
		finishModelJob: async (jobId, done) => models.finishJob(jobId, done),
		failModelJob: async (jobId, failure) => models.failJob(jobId, failure),
		skipModelJobs: async (params, skipped) => models.skipJobs(params, skipped),
		logModelJob: async (jobId, level, message) => models.logJob(jobId, level, message),
	};
	/** PostHog's `asaved_query`, materialized, configured unless said: `_configure`. */
	const view = (incremental: IncrementalSetting | null = CONFIG, text = "SELECT day, c FROM t") => {
		const made = models.create({
			name: "daily",
			query: { kind: "sql", query: text },
			description: null,
			columns: [
				{ name: "day", type: "timestamp" },
				{ name: "c", type: "integer" },
			],
			parents: ["posthog:events"],
			sync_frequency: null,
			max_bytes: null,
			by: "author",
			incremental,
		});
		if ("refused" in made) throw new Error(made.refused.detail);
		return models.state.putView({ ...made, is_materialized: true });
	};
	let runCount = 0;
	/** PostHog's `_run`: one run of the view, its queries answering these batches. */
	const run = async (one: StoredView, given: Batch[], steps: SyncSteps = once) => {
		batches = given;
		const params: ModelRunParams = {
			project: "test",
			runId: `run-${++runCount}`,
			nodes: [one.id],
			trigger: "schedule",
			by: null,
			fullRefresh: false,
		};
		const summary = await runModels(
			steps,
			{ object, planner, query, catalog, store, files: bufferedFiles(store) },
			params,
		);
		const job = models.state.jobs({ viewId: one.id })[0];
		if (!job) throw new Error("the run made no job");
		return { summary, job };
	};
	const current = (one: StoredView) => models.state.view(one.id) as StoredView;
	/** PostHog's `_rows`: the stored rows as `[day, value]`, sorted. */
	const rows = (one: StoredView) => {
		const table = current(one).table;
		if (!table) throw new Error("the view has no table");
		return tableRows(table.table, "day").map((row) => {
			const value = Object.keys(row).find((name) => name !== "day") as string;
			return [row.day, row[value]];
		});
	};
	const state = (one: StoredView) => incrementalStateOf(current(one).incremental_state);
	return { models, store, memory, windows, queried, view, run, rows, state, current, tableRows };
}

describe.skipIf(!hasIceberg)(
	"test_materialize_view_incremental.py: TestIncrementalMaterialization",
	() => {
		it("test_first_run_rebuilds_and_records_a_watermark", async () => {
			const h = harness();
			const v = h.view();
			const { summary, job } = await h.run(v, [batch([DAY1, DAY2], [10, 20])]);
			expect(summary.results[0]?.success).toBe(true);
			expect(job.rows_materialized).toBe(2);
			expect(h.rows(v)).toEqual([
				[read(DAY1), 10],
				[read(DAY2), 20],
			]);
			const state = h.state(v);
			expect(state.last_run_mode).toBe("full_refresh");
			expect(state.watermark).not.toBeNull();
			expect(state.has_incremental_history).toBe(true);
			expect(job.run_mode).toBe("full_refresh");
			expect(job.full_refresh_reason).toBe("first run");
		});

		it("test_second_run_updates_touched_rows_and_leaves_the_rest", async () => {
			const h = harness();
			const v = h.view();
			await h.run(v, [batch([DAY1, DAY2], [10, 20])]);
			const table = h.current(v).table;
			const { job } = await h.run(v, [batch([DAY2, DAY3], [99, 30])]);
			expect(h.rows(v)).toEqual([
				[read(DAY1), 10],
				[read(DAY2), 99],
				[read(DAY3), 30],
			]);
			// Plovent: readers read the view's table itself, which an update keeps — no copy to publish.
			expect(h.current(v).table?.table).toBe(table?.table);
			expect(h.state(v).last_run_mode).toBe("incremental");
			expect(job.run_mode).toBe("incremental");
			expect(job.full_refresh_reason).toBeNull();
		});

		it("test_replaying_a_run_does_not_duplicate_rows", async () => {
			const h = harness();
			const v = h.view();
			await h.run(v, [batch([DAY1], [10])]);
			await h.run(v, [batch([DAY2], [20])]);
			await h.run(v, [batch([DAY2], [20])]);
			expect(h.rows(v)).toEqual([
				[read(DAY1), 10],
				[read(DAY2), 20],
			]);
		});

		it("test_a_recomputed_group_is_replaced_not_added_to", async () => {
			const h = harness();
			const v = h.view();
			await h.run(v, [batch([DAY1], [10])]);
			await h.run(v, [batch([DAY1], [7])]);
			expect(h.rows(v)).toEqual([[read(DAY1), 7]]);
		});

		it("test_camelcase_columns_survive_an_upsert", async () => {
			const h = harness();
			const v = h.view();
			await h.run(v, [batch([DAY1], [10], "personId")]);
			await h.run(v, [batch([DAY2], [20], "personId")]);
			expect(h.current(v).table?.columns.map((column) => column.name)).toContain("personId");
			expect(h.rows(v)).toEqual([
				[read(DAY1), 10],
				[read(DAY2), 20],
			]);
		});

		it("test_a_null_unique_key_fails_the_run_instead_of_duplicating", async () => {
			const h = harness();
			const v = h.view();
			await h.run(v, [batch([DAY1], [10])]);
			const { job } = await h.run(v, [batch([null], [20])]);
			expect(job.status).toBe("Failed");
			expect(job.error).toMatch(/is null/);
			// The failed run must not have written anything.
			expect(h.rows(v)).toEqual([[read(DAY1), 10]]);
		});

		it("test_duplicate_unique_keys_fail_the_run", async () => {
			const h = harness();
			const v = h.view();
			await h.run(v, [batch([DAY1], [10])]);
			const { job } = await h.run(v, [batch([DAY2, DAY2], [20, 21])]);
			expect(job.status).toBe("Failed");
			expect(job.error).toMatch(/does not identify a single row/);
		});

		it("test_schema_drift_clears_the_watermark_so_the_next_run_rebuilds", async () => {
			const h = harness();
			const v = h.view();
			await h.run(v, [batch([DAY1], [10])]);
			const before = h.current(v).table;
			const { job } = await h.run(v, [batch([DAY2], [20], "renamed")]);
			// Plovent: the watermark dropped, then the rebuild in this run, rather than its retry.
			expect(job).toMatchObject({ status: "Completed", run_mode: "full_refresh" });
			expect(job.full_refresh_reason).toMatch(
				/^incremental update failed: The query's output changed/,
			);
			const after = h.current(v).table;
			expect(after?.generation).toBeGreaterThan(before?.generation as number);
			expect(after?.columns.map((column) => column.name)).toEqual(["day", "renamed"]);
			expect(h.rows(v)).toEqual([[read(DAY2), 20]]);
			// The watermark the rebuild recorded, not the one the update left.
			expect(h.state(v)).toMatchObject({
				watermark: "2026-08-02T00:00:00.000Z",
				last_run_mode: "full_refresh",
			});
			expect(
				h.models.state.logs(v.id, { limit: 100, after: 0 }).map((log) => log.message),
			).toContainEqual(expect.stringMatching(/^Rebuilding after incremental update failed/));
		});

		it("test_an_unsigned_column_stays_incremental_across_runs", async () => {
			const h = harness();
			const v = h.view();
			const unsigned = (day: string, c: number, flag: number): Batch => ({
				columns: [
					{ name: "day", type: "timestamp" },
					{ name: "c", type: "uint64" },
					{ name: "flag", type: "uint8" },
				],
				rows: [{ day, c, flag }],
			});
			await h.run(v, [unsigned(DAY1, 10, 1)]);
			const { job } = await h.run(v, [unsigned(DAY2, 20, 200)]);
			expect(job.run_mode).toBe("incremental");
			expect(job.full_refresh_reason).toBeNull();
			const table = h.current(v).table?.table as string;
			expect(h.tableRows(table, "day")).toEqual([
				{ day: read(DAY1), c: 10, flag: 1 },
				{ day: read(DAY2), c: 20, flag: 200 },
			]);
		});

		it("test_a_rebuild_after_a_failed_update_is_not_labelled_a_first_run", async () => {
			const h = harness();
			const v = h.view();
			await h.run(v, [batch([DAY1], [10])]);
			const { job } = await h.run(v, [batch([DAY2], [20], "renamed")]);
			expect(job.run_mode).toBe("full_refresh");
			expect(job.full_refresh_reason?.startsWith(FAILED_UPDATE_REASON_PREFIX)).toBe(true);
			// And the next run updates what the rebuild wrote.
			const next = await h.run(v, [batch([DAY3], [30], "renamed")]);
			expect(next.job.run_mode).toBe("incremental");
		});

		it("test_a_definition_change_forces_a_rebuild", async () => {
			const h = harness();
			const v = h.view();
			await h.run(v, [batch([DAY1], [10])]);
			h.models.state.putView({ ...h.current(v), query: { kind: "sql", query: "SELECT 2" } });
			const { job } = await h.run(v, [batch([DAY2], [20])]);
			// The rebuild must drop rows from the old definition.
			expect(h.rows(v)).toEqual([[read(DAY2), 20]]);
			expect(h.state(v).last_run_mode).toBe("full_refresh");
			expect(job.full_refresh_reason).toBe("definition changed");
		});

		it("test_a_zero_row_window_leaves_the_table_and_watermark_alone", async () => {
			const h = harness();
			const v = h.view();
			await h.run(v, [batch([DAY1], [10])]);
			const before = h.state(v).watermark;
			const files = h.memory.tables.get(h.current(v).table?.table as string)?.snapshots?.length;
			const { job } = await h.run(v, [batch([], [])]);
			expect(job).toMatchObject({ status: "Completed", rows_materialized: 0 });
			expect(h.rows(v)).toEqual([[read(DAY1), 10]]);
			expect(h.state(v).watermark).toBe(before);
			// Nothing committed: no snapshot of nothing.
			expect(h.memory.tables.get(h.current(v).table?.table as string)?.snapshots?.length).toBe(
				files,
			);
		});

		it("test_no_config_rebuilds_every_run", async () => {
			const h = harness();
			const v = h.view(null);
			await h.run(v, [batch([DAY1], [10])]);
			await h.run(v, [batch([DAY2], [20])]);
			expect(h.rows(v)).toEqual([[read(DAY2), 20]]);
		});

		it("test_multiple_batches_in_one_run_all_land", async () => {
			const h = harness();
			const v = h.view();
			await h.run(v, [batch([DAY1], [1])]);
			// Plovent: a slice each.
			const { job } = await h.run(v, [batch([DAY2], [20]), batch([DAY3], [30])]);
			expect(job.rows_materialized).toBe(2);
			expect(h.rows(v)).toEqual([
				[read(DAY1), 1],
				[read(DAY2), 20],
				[read(DAY3), 30],
			]);
		});

		it("test_a_duplicate_key_across_batches_fails_the_run", async () => {
			const h = harness();
			const v = h.view();
			await h.run(v, [batch([DAY1], [1])]);
			// PostHog's three batches are one query's rows here.
			const { job } = await h.run(v, [
				{ ...batch([DAY2, DAY3, DAY2], [20, 30, 21]), columns: batch([], []).columns },
			]);
			expect(job.status).toBe("Failed");
			expect(job.error).toMatch(/does not identify a single row/);
			// Plovent: a slice is written whole or not at all, so none of it landed.
			expect(h.rows(v)).toEqual([[read(DAY1), 1]]);
			expect(h.state(v).watermark).toBeNull();
		});

		it.each([
			["null_key", [batch([DAY1, null], [10, 20])], /is null/],
			[
				"duplicate_within_a_batch",
				[batch([DAY1, DAY1], [10, 11])],
				/does not identify a single row/,
			],
			[
				"duplicate_across_batches",
				// One query's rows here, as PostHog's two batches are one activity's.
				[batch([DAY1, DAY1], [10, 11])],
				/does not identify a single row/,
			],
		] as const)("test_the_first_run_enforces_the_unique_key [%s]", async (_id, batches, match) => {
			const h = harness();
			const v = h.view();
			const { job } = await h.run(v, [...batches]);
			expect(job.status).toBe("Failed");
			expect(job.error).toMatch(match);
			const state = h.state(v);
			expect(state.watermark).toBeNull();
			expect(state.has_incremental_history).toBe(true);
		});

		it("test_lookback_shifts_the_second_runs_window", async () => {
			const h = harness();
			const v = h.view({ ...CONFIG, lookback_seconds: 3600 });
			await h.run(v, [batch([DAY1, DAY2], [10, 20])]);
			await h.run(v, [batch([DAY3], [30])]);
			// The first run is a full refresh, with no window.
			expect(h.windows[0]).toBeNull();
			expect(h.windows[1]).toEqual({ type: "datetime", value: "2026-08-01T23:00:00.000Z" });
		});
	},
);

describe.skipIf(!hasIceberg)("incremental runs, Plovent's", () => {
	it("collapses rows of one key that are alike, and writes the one", async () => {
		const h = harness();
		const v = h.view();
		await h.run(v, [batch([DAY1], [10])]);
		const { job } = await h.run(v, [batch([DAY2, DAY2, DAY3], [20, 20, 30])]);
		expect(job).toMatchObject({ status: "Completed", rows_materialized: 2 });
		expect(h.rows(v)).toEqual([
			[read(DAY1), 10],
			[read(DAY2), 20],
			[read(DAY3), 30],
		]);
	});

	it("moves the watermark with each slice committed, so a failed slice keeps what came before", async () => {
		const h = harness();
		const v = h.view();
		await h.run(v, [batch([DAY1], [10])]);
		const failing: Batch = {
			columns: batch([], []).columns,
			rows: [{ day: "not a time", c: 1 }],
		};
		const { job } = await h.run(v, [batch([DAY2], [20]), failing]);
		expect(job.status).toBe("Failed");
		// The first slice landed, and the watermark with it.
		expect(h.rows(v)).toEqual([
			[read(DAY1), 10],
			[read(DAY2), 20],
		]);
		expect(h.state(v).watermark).toBe("2026-08-02T00:00:00.000Z");
	});

	it("holds a key unique within a slice, not across slices: the later slice's row wins", async () => {
		const h = harness();
		const v = h.view();
		await h.run(v, [batch([DAY1], [10])]);
		const { job } = await h.run(v, [batch([DAY2], [20]), batch([DAY2], [21])]);
		expect(job.status).toBe("Completed");
		expect(h.rows(v)).toEqual([
			[read(DAY1), 10],
			[read(DAY2), 21],
		]);
	});

	it("commits a slice once however often its step runs, and keeps its watermark", async () => {
		const h = harness();
		const v = h.view();
		await h.run(v, [batch([DAY1], [10])], twice);
		const { job } = await h.run(v, [batch([DAY2], [20])], twice);
		expect(job).toMatchObject({ status: "Completed", run_mode: "incremental" });
		expect(h.rows(v)).toEqual([
			[read(DAY1), 10],
			[read(DAY2), 20],
		]);
		expect(h.state(v).watermark).toBe("2026-08-02T00:00:00.000Z");
		const table = h.memory.tables.get(h.current(v).table?.table as string);
		expect(table?.snapshots?.filter((one) => one.summary.operation === "overwrite")).toHaveLength(
			1,
		);
	});

	it("rebuilds into a new generation where the view's table is gone", async () => {
		const h = harness();
		const v = h.view();
		await h.run(v, [batch([DAY1], [10])]);
		const before = h.current(v).table;
		h.memory.tables.delete(before?.table as string);
		const { job } = await h.run(v, [batch([DAY2], [20])]);
		expect(job).toMatchObject({ status: "Completed", run_mode: "full_refresh" });
		expect(job.full_refresh_reason).toBe("incremental update failed: The view's table is gone.");
		expect(h.current(v).table?.generation).toBeGreaterThan(before?.generation as number);
	});

	it(`compacts a table past ${INCREMENTAL_COMPACT_FILE_THRESHOLD} files into a new generation, its deletes applied`, async () => {
		const h = harness();
		const v = h.view();
		await h.run(v, [batch([DAY1], [0])]);
		const first = h.current(v).table;
		// Each update adds a data file and a delete file: a hundred of them pass the threshold.
		for (let i = 1; i < INCREMENTAL_COMPACT_FILE_THRESHOLD / 2; i++) {
			await h.run(v, [batch([DAY1, DAY2], [i, i])]);
		}
		expect(h.current(v).table?.table).toBe(first?.table);
		expect(h.queried.some((one) => one.startsWith("compact:"))).toBe(false);
		const { job } = await h.run(v, [batch([DAY1, DAY2], [100, 100])]);
		expect(job).toMatchObject({ status: "Completed", run_mode: "incremental" });
		expect(h.queried.filter((one) => one.startsWith("compact:"))).toEqual([
			`compact:${first?.table}`,
		]);
		const after = h.current(v).table;
		expect(after?.generation).toBeGreaterThan(first?.generation as number);
		expect(after?.rows).toBe(2);
		expect(h.rows(v)).toEqual([
			[read(DAY1), 100],
			[read(DAY2), 100],
		]);
		const metadata = h.memory.tables.get(after?.table as string);
		const snapshot = metadata?.snapshots?.at(-1);
		expect(snapshot?.summary["total-data-files"]).toBe("1");
		expect(snapshot?.summary["total-delete-files"]).toBe("0");
		// The next run updates the compacted table, its watermark where the updates left it.
		expect(h.state(v).watermark).toBe("2026-08-02T00:00:00.000Z");
		const next = await h.run(v, [batch([DAY3], [1])]);
		expect(next.job.run_mode).toBe("incremental");
		expect(h.current(v).table?.table).toBe(after?.table);
	});
});

/** PostHog's `_batch` of `test_incremental_write.py`: ids and names. */
const keyed = (ids: Array<number | null>, names: Array<string | null>) => ({
	columns: ["id", "name"],
	rows: ids.map((id, i) => ({ id, name: names[i] })),
});

describe("test_incremental_write.py", () => {
	it.each([
		["duplicate_within_a_batch", [keyed([1, 1], ["a", "b"])], /does not identify a single row/],
		[
			"duplicate_across_batches",
			[keyed([1], ["a"]), keyed([2], ["b"]), keyed([1], ["c"])],
			/does not identify a single row/,
		],
		["null_key", [keyed([1, null], ["a", "b"])], /is null/],
	] as const)("test_single_column_violations_are_detected [%s]", (_id, batches, match) => {
		const tracker = new UniqueKeyTracker(["id"]);
		expect(() => {
			for (const one of batches) tracker.check(one);
		}).toThrow(match);
	});

	it("test_distinct_keys_across_batches_pass", () => {
		const tracker = new UniqueKeyTracker(["id"]);
		tracker.check(keyed([1, 2], ["a", "b"]));
		tracker.check(keyed([3, 4], ["c", "d"]));
	});

	it("test_composite_key_is_checked_as_a_tuple", () => {
		const tracker = new UniqueKeyTracker(["id", "name"]);
		tracker.check(keyed([1, 1], ["a", "b"]));
		tracker.check(keyed([2, 2], ["a", "b"]));
		// Plovent: a tuple repeated on a row alike collapses (decision 8); on a row that differs, fails.
		expect(tracker.check(keyed([1], ["a"]))).toEqual([false]);
		expect(() =>
			tracker.check({ columns: ["id", "name", "n"], rows: [{ id: 1, name: "a", n: 2 }] }),
		).toThrow(/does not identify a single row/);
	});

	it("test_a_missing_key_column_names_the_column", () => {
		const tracker = new UniqueKeyTracker(["missing"]);
		expect(() => tracker.check(keyed([1], ["a"]))).toThrow(/missing/);
		expect(() => tracker.check(keyed([1], ["a"]))).toThrow(IncrementalWriteError);
	});

	it("test_exceeding_the_memory_cap_fails_loudly", () => {
		const tracker = new UniqueKeyTracker(["id"], 8);
		expect(() => tracker.check(keyed([1, 2, 3, 4], ["a", "b", "c", "d"]))).toThrow(
			/too many unique keys/,
		);
	});

	it("tells rows alike by the engine's text where given, and keeps one of them", () => {
		const tracker = new UniqueKeyTracker(["id"]);
		const rows = [
			{ id: 1, name: "a" },
			{ id: 1, name: "a" },
			{ id: 2, name: "b" },
		];
		expect(tracker.check({ columns: ["id", "name"], rows })).toEqual([true, false, true]);
		// Values alike, but the engine wrote them differently: rows that differ.
		expect(() =>
			new UniqueKeyTracker(["id"]).check({
				columns: ["id", "name"],
				rows,
				texts: ['{"id":1,"name":"a"}', '{"id":1,"name":"a","x":1}', '{"id":2,"name":"b"}'],
			}),
		).toThrow(/does not identify a single row/);
	});
});
