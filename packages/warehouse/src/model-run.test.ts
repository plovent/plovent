/**
 * A run of views (API.md §5.37) through `runModels`, its steps faked, over
 * the object's real models on `node:sqlite`, an in-memory catalog, and an
 * engine that answers each slice's rows as Basin SQL writes them: JSON text.
 * Held to PostHog's tests at `938cae8f0d` (MIT),
 * `posthog/temporal/tests/data_modeling/`: `test_execute_dag_workflow.py`'s
 * `TestExecuteDAGWorkflow` and `TestExecuteDAGWorkflowWithMocks`,
 * `test_materialize_view_activities.py`'s `TestMaterializeViewActivity`,
 * `TestHogqlTableEmptyResults` and `TestHogqlTableDuplicateOutputColumns`,
 * and `test_unsigned_transform.py`. Tables are read back by DuckDB.
 *
 * Where plovent differs: one instance runs a run's views one at a time, so a
 * failure is a view's own result rather than a child workflow's; there is
 * no Trino, no shadow engine, no quality gate and no failure notice; a
 * table's slices are steps rather than a Delta writer's batches; lists,
 * structs and maps are kept as their JSON text, so an unsigned integer
 * inside one is kept as written rather than refused.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RestCatalog } from "@plovent/iceberg";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { MemoryCatalog, MemoryStore } from "../../iceberg/src/testing.ts";
import { duckRows, hasIceberg, scanSql, tablesOnDisk } from "./iceberg.fixture.ts";
import {
	bufferedFiles,
	duplicateColumns,
	icebergTypeOf,
	jobError,
	type ModelPlanner,
	type ModelRunObject,
	ModelRunError,
	rowMembers,
	rowValues,
	runModels,
	type SliceAnswer,
	type SliceEstimate,
	writeAnswer,
} from "./model-run.ts";
import {
	DAILY_BUDGET_PREFIX,
	Models,
	type ModelRunParams,
	PREEMPTED_ERROR,
	type RunStarter,
} from "./models.ts";
import { WarehouseState } from "./store.ts";
import type { SyncSteps } from "./sync.ts";
import { type StoredView, viewTableName } from "./views.ts";

const NOW = Date.parse("2026-10-01T00:00:00Z");

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

const work = mkdtempSync(join(tmpdir(), "model-run-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

/** What the engine answers a slice: its columns as Basin SQL names their types, and each row's JSON text. */
type Answer = { columns: Array<{ name: string; type: string }> | null; rows: string[] } | Error;

/** Steps run once, as a Workflow runs a step that succeeds. */
const once: SyncSteps = { do: (_name, step) => step() };

/** Steps tried three times, as a Workflow retries one that throws. */
const thrice: SyncSteps = {
	async do(_name, step) {
		let last: unknown;
		for (let attempt = 0; attempt < 3; attempt++) {
			try {
				return await step();
			} catch (error) {
				last = error;
			}
		}
		throw last;
	},
};

/** Steps whose first answer was lost after they ran: each run again, as a Workflow retries it. */
const twice: SyncSteps = {
	async do(_name, step) {
		await step();
		return step();
	},
};

/** An engine error with Basin SQL's status. */
const engineError = (status: number, message: string) =>
	Object.assign(new Error(message), { status });

function harness() {
	const sql = nodeSql();
	let n = 0;
	const newId = () => `00000000-0000-7000-8000-${String(++n).padStart(12, "0")}`;
	const started: ModelRunParams[] = [];
	const runs: RunStarter = {
		start: async (params) => void started.push(params),
		status: async () => "running",
	};
	const models = new Models(sql, new WarehouseState(sql), "test", runs, () => Date.now(), newId);
	const store = new MemoryStore();
	const memory = new MemoryCatalog({}, store);
	const catalog = new RestCatalog({
		endpoint: "https://catalog.example/a/b",
		warehouse: "a_b",
		token: "t",
		fetch: memory.fetch,
	});
	/** Each slice's answer, by its plan: `<view>#<slice>`, or the view's name for every slice. */
	const answers = new Map<string, Answer>();
	const queried: string[] = [];
	const settings = {
		slices: (_view: StoredView) => 1,
		estimate: null as SliceEstimate | null,
		dailyBytes: 100_000_000_000,
		/** Runs before each slice's query is answered. */
		beforeQuery: (_plan: string) => {},
	};
	const planner: ModelPlanner = {
		async plan(view) {
			return {
				write: { kind: "full", reason: view.table ? "full refresh" : "first run" },
				slices: Array.from({ length: settings.slices(view) }, (_, i) => ({
					plan: `${view.name}#${i}`,
					estimate: settings.estimate,
				})),
				estimate: settings.estimate,
			};
		},
	};
	const query = async (plan: unknown): Promise<SliceAnswer> => {
		const key = String(plan);
		queried.push(key);
		settings.beforeQuery(key);
		const answer = answers.get(key) ??
			answers.get(key.split("#")[0] as string) ?? {
				columns: [{ name: "a", type: "int64" }],
				rows: ['{"a":1}'],
			};
		if (answer instanceof Error) throw answer;
		return {
			rows: (async function* () {
				yield* answer.rows;
			})(),
			columns: () => answer.columns,
			tail: () => ({ scanned_bytes: 1000 }),
		};
	};
	const object: ModelRunObject = {
		beginModelRun: (params) => models.beginRun(params),
		openModelJob: async (params, viewId) => models.openJob(params, viewId),
		priceModelJob: async (jobId, estimate) => models.priceJob(jobId, estimate, settings.dailyBytes),
		modelSliceCommitted: async (jobId, rows) => models.sliceCommitted(jobId, rows),
		modelJobRunning: async (jobId) => models.stillRunning(jobId),
		finishModelJob: async (jobId, done) => models.finishJob(jobId, done),
		failModelJob: async (jobId, failure) => models.failJob(jobId, failure),
		skipModelJobs: async (params, skipped) => models.skipJobs(params, skipped),
		logModelJob: async (jobId, level, message) => models.logJob(jobId, level, message),
	};
	/** A view saved, materialized unless said, reading what `parents` names. */
	const view = (
		name: string,
		parents: string[] = ["posthog:events"],
		given: Partial<StoredView> = {},
	) => {
		const made = models.create({
			name,
			query: { kind: "sql", query: `SELECT 1 AS a FROM ${name}_source` },
			description: null,
			columns: [{ name: "a", type: "integer" }],
			parents,
			sync_frequency: null,
			max_bytes: null,
			by: "author",
		});
		if ("refused" in made) throw new Error(made.refused.detail);
		return models.state.putView({ ...made, is_materialized: true, ...given });
	};
	const params = (
		nodes: string[],
		runId = "run-1",
		given: Partial<ModelRunParams> = {},
	): ModelRunParams => ({
		project: "test",
		runId,
		nodes,
		trigger: "schedule",
		by: null,
		fullRefresh: false,
		...given,
	});
	const run = (p: ModelRunParams, steps: SyncSteps = once) =>
		runModels(steps, { object, planner, query, catalog, store, files: bufferedFiles(store) }, p);
	/** A view's table now, as DuckDB reads it. */
	const read = (one: StoredView, select = "*", order = "1") => {
		const table = models.state.view(one.id)?.table;
		if (!table) throw new Error(`${one.name} has no table`);
		const root = tablesOnDisk(memory, store, join(work, crypto.randomUUID())).get(
			table.table,
		) as string;
		return duckRows(`SELECT ${select} FROM ${scanSql(root)} ORDER BY ${order}`);
	};
	const jobs = (one: StoredView) => models.state.jobs({ viewId: one.id });
	return {
		models,
		store,
		memory,
		catalog,
		answers,
		queried,
		settings,
		started,
		view,
		params,
		run,
		read,
		jobs,
	};
}

describe("test_execute_dag_workflow.py: TestExecuteDAGWorkflow", () => {
	it("test_handles_empty_dag", async () => {
		const h = harness();
		const summary = await h.run(h.params([]));
		expect(summary).toMatchObject({ scheduled: 0, successful: 0, failed: 0, skipped: 0 });
	});
});

describe("test_execute_dag_workflow.py: TestExecuteDAGWorkflowWithMocks", () => {
	it("test_skips_downstream_on_failure", async () => {
		const h = harness();
		const a = h.view("a");
		const b = h.view("b", [a.id]);
		const c = h.view("c", [b.id]);
		h.answers.set("a", engineError(400, `Node ${a.id} failed`));
		const summary = await h.run(h.params([a.id, b.id, c.id]));
		expect(summary).toMatchObject({ failed: 1, skipped: 2, successful: 0 });
		// Only a ran: it is the first level.
		expect(h.queried).toEqual(["a#0"]);
		expect(summary.skipped_views.map((one) => one.view_id)).toEqual([b.id, c.id]);
		for (const one of summary.skipped_views) expect(one.failed_upstream).toEqual([a.id]);
		expect(h.jobs(b)).toMatchObject([
			{
				status: "Skipped",
				error: "Skipped because upstream view a is failing.",
				workflow_id: "run-1",
			},
		]);
	});

	it("test_records_every_failed_parent_on_one_skip_row", async () => {
		const h = harness();
		const a = h.view("a");
		const b = h.view("b");
		const c = h.view("c", [a.id, b.id]);
		h.answers.set("a", engineError(400, "a failed"));
		h.answers.set("b", engineError(400, "b failed"));
		const summary = await h.run(h.params([a.id, b.id, c.id]));
		expect(summary).toMatchObject({ failed: 2, skipped: 1 });
		// One row for the child, naming both broken parents rather than an arbitrary one.
		expect(summary.skipped_views.map((one) => one.view_id)).toEqual([c.id]);
		expect(summary.skipped_views[0]?.failed_upstream).toEqual([a.id, b.id]);
		expect(h.jobs(c)[0]?.error).toBe("Skipped because upstream views a and b are failing.");
	});

	it("test_skips_suspended_node_and_downstream", async () => {
		const h = harness();
		const a = h.view("a", ["posthog:events"], {
			suspended: { at: NOW, reason: "boom", job_id: "j", query_fingerprint: null },
		});
		const b = h.view("b", [a.id]);
		const c = h.view("c", [b.id]);
		const summary = await h.run(h.params([a.id, b.id, c.id]));
		expect(summary).toMatchObject({ skipped: 3, successful: 0, failed: 0 });
		expect(h.queried).toEqual([]);
		// The suspended view itself gets no skip row: its own failures are the story there.
		expect(summary.skipped_views.map((one) => one.view_id)).toEqual([b.id, c.id]);
		for (const one of summary.skipped_views) expect(one.suspended_upstream).toEqual([a.id]);
		expect(h.jobs(a)).toEqual([]);
		expect(h.jobs(c)[0]?.error).toBe(
			"Skipped because upstream view a was suspended after repeated failures.",
		);
	});

	it("test_filters_by_node_ids", async () => {
		const h = harness();
		const a = h.view("a");
		h.view("b");
		const c = h.view("c");
		const summary = await h.run(h.params([a.id, c.id]));
		expect(summary).toMatchObject({ scheduled: 2, successful: 2 });
		expect(h.queried.sort()).toEqual(["a#0", "c#0"]);
	});

	it("test_returns_node_results_with_failure_details", async () => {
		const h = harness();
		const a = h.view("a");
		const b = h.view("b", [a.id]);
		h.answers.set("a", engineError(400, "a failed"));
		const summary = await h.run(h.params([a.id, b.id]));
		expect(summary.results).toHaveLength(2);
		const resultOf = (id: string) => summary.results.find((one) => one.view_id === id);
		expect(resultOf(a.id)).toMatchObject({
			success: false,
			error: "Basin SQL refused the query: a failed",
		});
		expect(resultOf(b.id)).toMatchObject({
			success: false,
			skipped: true,
			skip_reason: `Upstream node ${a.id} failed`,
		});
	});

	it("test_all_nodes_success", async () => {
		const h = harness();
		const a = h.view("a");
		const b = h.view("b");
		const c = h.view("c", [a.id, b.id]);
		const summary = await h.run(h.params([a.id, b.id, c.id]));
		expect(h.queried.sort()).toEqual(["a#0", "b#0", "c#0"]);
		expect(summary).toMatchObject({ scheduled: 3, successful: 3, failed: 0, skipped: 0 });
		expect(summary.results.every((one) => one.success)).toBe(true);
		// Each level after those it reads.
		expect(h.queried.indexOf("c#0")).toBe(2);
	});

	it("test_ephemeral_nodes_are_skipped", async () => {
		const h = harness();
		const mat = h.view("mat_view");
		const ephemeral = h.view("ephemeral_view", [mat.id], { is_materialized: false });
		const downstream = h.view("downstream", [ephemeral.id]);
		const summary = await h.run(h.params([mat.id, ephemeral.id, downstream.id]));
		expect(h.queried).not.toContain("ephemeral_view#0");
		expect(h.queried).toEqual(["mat_view#0", "downstream#0"]);
		expect(summary).toMatchObject({ successful: 3, failed: 0, skipped: 0 });
		expect(summary.results.find((one) => one.view_id === ephemeral.id)).toMatchObject({
			success: true,
			skipped: false,
		});
		expect(h.jobs(ephemeral)).toEqual([]);
	});

	it("a view not materialized, below a failure, is skipped without a job of its own", async () => {
		const h = harness();
		const mat = h.view("mat_view");
		const ephemeral = h.view("ephemeral_view", [mat.id], { is_materialized: false });
		const downstream = h.view("downstream", [ephemeral.id]);
		h.answers.set("mat_view", engineError(400, "mat failed"));
		const summary = await h.run(h.params([mat.id, ephemeral.id, downstream.id]));
		expect(summary).toMatchObject({ failed: 1, skipped: 2 });
		expect(summary.skipped_views.map((one) => one.view_id)).toEqual([downstream.id]);
		expect(h.jobs(ephemeral)).toEqual([]);
		expect(h.jobs(downstream)[0]?.error).toBe("Skipped because upstream view mat_view is failing.");
	});
});

describe.skipIf(!hasIceberg)(
	"test_materialize_view_activities.py: TestMaterializeViewActivity",
	() => {
		it("test_rejects_table_node_type", async () => {
			const h = harness();
			const summary = await h.run(h.params(["table:stripe_charge", "posthog:events"]));
			expect(summary.scheduled).toBe(0);
			expect(h.queried).toEqual([]);
		});

		it("test_materializes_view_to_delta_table", async () => {
			const h = harness();
			const view = h.view("test_model");
			h.answers.set("test_model", {
				columns: [
					{ name: "id", type: "int64" },
					{ name: "name", type: "utf8" },
				],
				rows: ['{"id":1,"name":"a"}', '{"id":2,"name":"b"}', '{"id":3,"name":"c"}'],
			});
			const summary = await h.run(h.params([view.id]));
			expect(summary.results[0]).toMatchObject({ success: true, rows: 3 });
			const table = h.models.state.view(view.id)?.table;
			expect(table).toMatchObject({ namespace: "models", generation: 1, rows: 3 });
			expect(table?.table).toBe(viewTableName(view.id, 1));
			expect(table?.table).toContain(view.id.replaceAll("-", ""));
			expect(table?.columns).toEqual([
				{ name: "id", type: "long" },
				{ name: "name", type: "string" },
			]);
			expect(h.store.under(`s3://bucket/models/${table?.table}/data/`).length).toBeGreaterThan(0);
			expect(h.read(view)).toEqual([
				{ id: 1, name: "a" },
				{ id: 2, name: "b" },
				{ id: 3, name: "c" },
			]);
			expect(h.jobs(view)[0]).toMatchObject({
				status: "Completed",
				rows_materialized: 3,
				error: null,
			});
		});

		it("test_updates_job_progress_during_materialization", async () => {
			const h = harness();
			const view = h.view("test_model");
			h.settings.slices = () => 2;
			const ids = { name: "id", type: "int64" };
			h.answers.set("test_model#0", { columns: [ids], rows: ['{"id":1}', '{"id":2}'] });
			h.answers.set("test_model#1", { columns: [ids], rows: ['{"id":3}', '{"id":4}', '{"id":5}'] });
			const progress: number[] = [];
			h.settings.beforeQuery = () => progress.push(h.jobs(view)[0]?.rows_materialized ?? -1);
			const summary = await h.run(h.params([view.id]));
			expect(progress).toEqual([0, 2]);
			expect(summary.results[0]?.rows).toBe(5);
			expect(h.jobs(view)[0]?.rows_materialized).toBe(5);
			expect(h.read(view, "id")).toEqual([1, 2, 3, 4, 5].map((id) => ({ id })));
		});

		it.each([
			[
				"test_preserves_column_casing_across_multiple_batches",
				["Event", "DistinctId", "personId", "CamelCaseColumn"],
			],
			[
				"test_preserves_column_casing_for_non_nullable_columns_across_batches",
				["date", "userId", "portfolioId", "pHuniqueId", "aumDKK", "aum_ETF"],
			],
		])("%s", async (_name, names) => {
			const h = harness();
			const view = h.view("test_model");
			h.settings.slices = () => 3;
			for (let i = 0; i < 3; i++) {
				h.answers.set(`test_model#${i}`, {
					columns: names.map((name) => ({ name, type: "utf8" })),
					rows: [0, 1].map((r) =>
						JSON.stringify(Object.fromEntries(names.map((name) => [name, `b${i}r${r}`]))),
					),
				});
			}
			const summary = await h.run(h.params([view.id]));
			expect(summary.results[0]?.rows).toBe(6);
			const rows = h.read(view, "*", `"${names[1]}"`);
			expect(rows).toHaveLength(6);
			expect(Object.keys(rows[0] as object)).toEqual(names);
		});

		it("test_zero_row_materialization_writes_empty_parquet", async () => {
			const h = harness();
			const view = h.view("test_model");
			h.answers.set("test_model", {
				columns: [
					{ name: "id", type: "int64" },
					{ name: "name", type: "utf8" },
				],
				rows: [],
			});
			const summary = await h.run(h.params([view.id]));
			expect(summary.results[0]).toMatchObject({ success: true, rows: 0 });
			const table = h.models.state.view(view.id)?.table;
			const files = h.store.under(`s3://bucket/models/${table?.table}/data/`);
			expect(files).toHaveLength(1);
			expect(files[0]).toMatch(/\.parquet$/);
			// The table reads, empty, with its columns.
			const dir = join(work, crypto.randomUUID());
			const root = tablesOnDisk(h.memory, h.store, dir).get(table?.table as string) as string;
			expect(duckRows(`SELECT count(*)::INT AS n FROM ${scanSql(root)}`)).toEqual([{ n: 0 }]);
			expect(
				duckRows(`DESCRIBE SELECT * FROM ${scanSql(root)}`).map((row) => row.column_name),
			).toEqual(["id", "name"]);
			// A file without a row group, as readers that refuse an empty one need.
			const local = join(dir, (files[0] as string).replace(/^s3:\/\/bucket\//, ""));
			expect(
				duckRows(`SELECT num_row_groups::INT AS n FROM parquet_file_metadata('${local}')`),
			).toEqual([{ n: 0 }]);
		});

		it("test_write_failure_surfaces", async () => {
			const h = harness();
			const view = h.view("test_model");
			const put = h.store.put.bind(h.store);
			h.store.put = async (location, bytes) => {
				if (location.includes("/data/")) throw new Error("boom");
				return put(location, bytes);
			};
			const summary = await h.run(h.params([view.id]), thrice);
			// Retried as a Workflow retries, rather than swallowed.
			expect(h.queried).toEqual(["test_model#0", "test_model#0", "test_model#0"]);
			expect(summary.results[0]).toMatchObject({ success: false, error: "boom" });
			expect(h.jobs(view)[0]).toMatchObject({ status: "Failed", error: "boom" });
			expect(h.models.state.view(view.id)?.table).toBeNull();
		});
	},
);

describe.skipIf(!hasIceberg)(
	"test_materialize_view_activities.py: TestHogqlTableEmptyResults",
	() => {
		it("test_zero_row_query_uses_the_initial_stream_schema", async () => {
			const h = harness();
			const view = h.view("test_model");
			h.answers.set("test_model", { columns: [{ name: "id", type: "int64" }], rows: [] });
			await h.run(h.params([view.id]));
			expect(h.queried).toHaveLength(1);
			expect(h.models.state.view(view.id)?.table?.columns).toEqual([{ name: "id", type: "long" }]);
		});

		it("an answer of no rows that describes nothing takes the view's columns", async () => {
			const h = harness();
			const view = h.view("test_model", ["posthog:events"], {
				columns: [
					{ name: "at", type: "timestamp" },
					{ name: "n", type: "integer" },
					{ name: "day", type: "date" },
				],
			});
			h.answers.set("test_model", { columns: null, rows: [] });
			await h.run(h.params([view.id]));
			expect(h.models.state.view(view.id)?.table?.columns).toEqual([
				{ name: "at", type: "timestamptz" },
				{ name: "n", type: "long" },
				{ name: "day", type: "date" },
			]);
		});

		it("a plan of no slices writes an empty generation", async () => {
			const h = harness();
			const view = h.view("test_model");
			h.settings.slices = () => 0;
			const summary = await h.run(h.params([view.id]));
			expect(summary.results[0]).toMatchObject({ success: true, rows: 0 });
			expect(h.queried).toEqual([]);
			expect(h.read(view)).toEqual([]);
		});
	},
);

describe("test_materialize_view_activities.py: TestHogqlTableDuplicateOutputColumns", () => {
	it.each([
		["type-the-wrapper-converts", ["event", "event"], ["event"]],
		["type-the-wrapper-leaves-alone", ["event", "event"], ["event"]],
		["names-differing-only-by-case", ["event", "Event"], ["event", "Event"]],
	])(
		"test_a_repeated_output_name_is_refused_before_the_query_runs [%s]",
		(_row, names, duplicates) => {
			const refused = duplicateColumns(names);
			expect(refused).toBeInstanceOf(ModelRunError);
			for (const name of duplicates) expect(refused?.message).toContain(`"${name}"`);
			expect(refused?.message).toBe(
				`The query returns more than one column named ${duplicates.map((name) => `"${name}"`).join(", ")}. Names that differ only by case count as duplicates. Give each output column a unique name, for example with an alias.`,
			);
		},
	);

	it("names alike are refused before anything is written, and never retried", async () => {
		const h = harness();
		const view = h.view("test_model");
		h.answers.set("test_model", {
			columns: [
				{ name: "event", type: "utf8" },
				{ name: "Event", type: "utf8" },
			],
			rows: ['{"event":"a","Event":"b"}'],
		});
		await h.run(h.params([view.id]), thrice);
		expect(h.queried).toHaveLength(1);
		expect(h.jobs(view)[0]?.error).toContain('"event", "Event"');
		expect(h.memory.tables.size).toBe(0);
	});

	it("every name its own passes", () => {
		expect(duplicateColumns(["event", "events", "person_id"])).toBeNull();
	});
});

describe("test_unsigned_transform.py", () => {
	const column = (type: string) => [{ name: "c", described: type, iceberg: icebergTypeOf(type) }];

	it.each([
		["uint8_widens_past_its_signed_max", "uint8", "200", "long", 200],
		["uint16_widens_past_its_signed_max", "uint16", "60000", "long", 60000],
		["uint32_widens_past_its_signed_max", "uint32", "4000000000", "long", 4000000000],
		["uint64_has_no_wider_signed_type", "uint64", "5000000000", "long", 5000000000],
		["list_value", "list", "[1,2]", "string", "[1,2]"],
		["large_list_value", "large_list", "[1, 2]", "string", "[1, 2]"],
		["struct_field", "struct", '{"a":250}', "string", '{"a":250}'],
		["map_value", "map", '{"k":7}', "string", '{"k":7}'],
		["a_type_delta_already_stores_is_untouched", "utf8", '"x"', "string", "x"],
	])(
		"test_unsigned_integers_become_the_type_delta_stores [%s]",
		(_row, type, raw, iceberg, value) => {
			expect(icebergTypeOf(type)).toBe(iceberg);
			expect(rowValues(`{"c":${raw}}`, column(type))).toEqual({ c: value });
		},
	);

	it("test_a_uint64_above_the_signed_maximum_names_its_column [scalar]", () => {
		const columns = [{ name: "hash_id", described: "uint64", iceberg: "long" }];
		expect(() => rowValues('{"hash_id":18446744073709551615}', columns)).toThrow(
			'Column "hash_id" has whole numbers larger than 9223372036854775807, which is the largest a materialized table can store. Wrap the column in CAST(hash_id AS VARCHAR) to store it as text.',
		);
	});

	it("test_a_uint64_above_the_signed_maximum_names_its_column [nested_in_a_list]: kept as the list's text", () => {
		expect(rowValues('{"hash_id":[18446744073709551615]}', column("list"))).toEqual({});
		const columns = [{ name: "hash_id", described: "list", iceberg: "string" }];
		expect(rowValues('{"hash_id":[18446744073709551615]}', columns)).toEqual({
			hash_id: "[18446744073709551615]",
		});
	});
});

describe("a row's values, exactly as Basin SQL wrote them", () => {
	const long = [{ name: "n", described: "int64", iceberg: "long" }];

	it.each([
		["9007199254740993", 9007199254740993n],
		["-9223372036854775808", -9223372036854775808n],
		["9223372036854775807", 9223372036854775807n],
		['"9007199254740993"', 9007199254740993n],
		["42", 42],
	])("an integer past 2^53 is a bigint, not rounded: %s", (raw, value) => {
		expect(rowValues(`{"n":${raw}}`, long)).toEqual({ n: value });
	});

	it("a decimal's digits are kept as written", () => {
		const columns = [{ name: "x", described: "decimal128(38, 10)", iceberg: "decimal(38, 10)" }];
		expect(rowValues('{"x":12345678901234567890.1234567891}', columns)).toEqual({
			x: "12345678901234567890.1234567891",
		});
	});

	it("members are read as written, whatever they hold", () => {
		expect(
			Object.fromEntries(rowMembers('{"a": "x,}y", "b" : {"c": [1, "]"]}, "d":null, "e":-1.5e3}')),
		).toEqual({ a: '"x,}y"', b: '{"c": [1, "]"]}', d: "null", e: "-1.5e3" });
	});

	it.each([
		["int64", "long"],
		["int8", "long"],
		["uint64", "long"],
		["float32", "double"],
		["float64", "double"],
		["boolean", "boolean"],
		["timestamp", "timestamptz"],
		["timestamp(microsecond, utc)", "timestamptz"],
		["date32", "date"],
		["decimal128(38, 10)", "decimal(38, 10)"],
		["decimal128(10, 2)", "decimal(38, 10)"],
		["utf8", "string"],
		["null", "string"],
		["list", "string"],
		["integer", "long"],
		["float", "double"],
	])("Basin SQL's %s is written as %s", (type, iceberg) => {
		expect(icebergTypeOf(type)).toBe(iceberg);
	});
});

describe.skipIf(!hasIceberg)("a run's types, written and read back", () => {
	it("integers past 2^53, days, decimals and times arrive exactly", async () => {
		const h = harness();
		const view = h.view("test_model");
		h.answers.set("test_model", {
			columns: [
				{ name: "big", type: "int64" },
				{ name: "day", type: "date32" },
				{ name: "money", type: "decimal128(38, 10)" },
				{ name: "seen", type: "timestamp" },
				{ name: "tags", type: "list" },
			],
			rows: [
				'{"big":9223372036854775807,"day":"2026-09-01","money":12345678901234567890.1234567891,"seen":"2026-09-01T12:34:56.789","tags":["a","b"]}',
				'{"big":-9007199254740993,"day":null,"money":"0.5","seen":null,"tags":null}',
			],
		});
		await h.run(h.params([view.id]));
		expect(h.models.state.view(view.id)?.table?.columns).toEqual([
			{ name: "big", type: "long" },
			{ name: "day", type: "date" },
			{ name: "money", type: "decimal(38, 10)" },
			{ name: "seen", type: "timestamptz" },
			{ name: "tags", type: "string" },
		]);
		expect(
			h.read(
				view,
				"big::VARCHAR AS big, day::VARCHAR AS day, money::VARCHAR AS money, strftime(seen, '%Y-%m-%dT%H:%M:%S.%g') AS seen, tags",
				"big DESC",
			),
		).toEqual([
			{
				big: "9223372036854775807",
				day: "2026-09-01",
				money: "12345678901234567890.1234567891",
				seen: "2026-09-01T12:34:56.789",
				tags: '["a","b"]',
			},
			{ big: "-9007199254740993", day: null, money: "0.5000000000", seen: null, tags: null },
		]);
	});

	it("a row a column cannot hold fails the run, never retried", async () => {
		const h = harness();
		const view = h.view("test_model");
		h.answers.set("test_model", {
			columns: [{ name: "hash_id", type: "uint64" }],
			rows: ['{"hash_id":18446744073709551615}'],
		});
		await h.run(h.params([view.id]), thrice);
		expect(h.queried).toHaveLength(1);
		expect(h.jobs(view)[0]?.error).toMatch(/^Column "hash_id" has whole numbers larger than/);
	});
});

describe.skipIf(!hasIceberg)("generations, preemption, and a step retried", () => {
	it("every slice is written as the slice that made the table wrote it", async () => {
		const h = harness();
		const view = h.view("test_model");
		h.settings.slices = () => 2;
		// The first slice's column holds nothing but nulls, so the table keeps it as text.
		h.answers.set("test_model#0", { columns: [{ name: "a", type: "null" }], rows: ['{"a":null}'] });
		h.answers.set("test_model#1", { columns: [{ name: "a", type: "int64" }], rows: ['{"a":7}'] });
		await h.run(h.params([view.id]));
		expect(h.models.state.view(view.id)?.table?.columns).toEqual([{ name: "a", type: "string" }]);
		expect(h.read(view, "a", "a NULLS FIRST")).toEqual([{ a: null }, { a: "7" }]);
	});

	it("a later slice answering other columns fails the run", async () => {
		const h = harness();
		const view = h.view("test_model");
		h.settings.slices = () => 2;
		h.answers.set("test_model#0", { columns: [{ name: "a", type: "int64" }], rows: ['{"a":1}'] });
		h.answers.set("test_model#1", { columns: [{ name: "b", type: "int64" }], rows: ['{"b":2}'] });
		await h.run(h.params([view.id]), thrice);
		expect(h.queried).toEqual(["test_model#0", "test_model#1"]);
		expect(h.jobs(view)[0]?.error).toBe(
			"The rows' columns (b) are not the table's (a): every slice of a run must answer the same columns",
		);
		expect(h.models.state.view(view.id)?.table).toBeNull();
	});

	it("a failure told twice reverts the view once, its words not repeated", async () => {
		const h = harness();
		const view = h.view("test_model");
		const opened = h.models.openJob(h.params([view.id]), view.id);
		const failure = { error: "Unknown table: `stripe_charge` is not a table here" };
		h.models.failJob(opened?.job.id as string, failure);
		h.models.failJob(opened?.job.id as string, failure);
		expect(h.jobs(view)[0]?.error).toBe(
			"This materialized view has been reverted to a view because it referenced an unknown table. Error: Unknown table: `stripe_charge` is not a table here",
		);
	});

	it("a full refresh writes a new generation, and drops the one before an hour later", async () => {
		const h = harness();
		const view = h.view("test_model");
		await h.run(h.params([view.id], "run-1"));
		vi.setSystemTime(NOW + 1000);
		h.answers.set("test_model", { columns: [{ name: "b", type: "utf8" }], rows: ['{"b":"x"}'] });
		await h.run(h.params([view.id], "run-2"));
		const table = h.models.state.view(view.id)?.table;
		// A schema change needs nothing more: the new generation has its own columns.
		expect(table).toMatchObject({ generation: 2, columns: [{ name: "b", type: "string" }] });
		expect(h.read(view)).toEqual([{ b: "x" }]);
		expect(h.models.state.dueDrops(NOW + 1000)).toEqual([]);
		expect(h.models.state.dueDrops(NOW + 1000 + 60 * 60_000)).toEqual([
			{ location: `models.${viewTableName(view.id, 1)}`, view_id: view.id },
		]);
	});

	it("a step retried after its commit commits nothing again, and asks nothing again", async () => {
		const h = harness();
		const view = h.view("test_model");
		h.settings.slices = () => 2;
		h.answers.set("test_model#0", {
			columns: [{ name: "a", type: "int64" }],
			rows: ['{"a":1}', '{"a":2}'],
		});
		h.answers.set("test_model#1", { columns: [{ name: "a", type: "int64" }], rows: ['{"a":3}'] });
		const summary = await h.run(h.params([view.id]), twice);
		expect(summary.results[0]).toMatchObject({ success: true, rows: 3 });
		expect(h.queried).toEqual(["test_model#0", "test_model#1"]);
		expect(h.read(view)).toEqual([{ a: 1 }, { a: 2 }, { a: 3 }]);
		expect(h.jobs(view)).toHaveLength(1);
		expect(h.jobs(view)[0]).toMatchObject({ status: "Completed", rows_materialized: 3 });
		// Only the table's files: none written twice.
		const table = h.models.state.view(view.id)?.table?.table as string;
		expect(h.store.under(`s3://bucket/models/${table}/data/`)).toHaveLength(2);
	});

	it("a run preempted between slices stops, its generation dropped, the view untouched", async () => {
		const h = harness();
		const view = h.view("test_model");
		h.settings.slices = () => 2;
		h.settings.beforeQuery = (plan) => {
			if (plan === "test_model#1") void h.models.beginRun(h.params([view.id], "run-2"));
		};
		const summary = await h.run(h.params([view.id], "run-1"));
		expect(summary.results[0]).toMatchObject({ success: false, error: "The run was stopped" });
		expect(h.jobs(view)[0]).toMatchObject({ status: "Failed", error: PREEMPTED_ERROR });
		expect(h.models.state.view(view.id)?.table).toBeNull();
		expect(h.models.state.dueDrops(Date.now())).toEqual([
			{ location: `models.${viewTableName(view.id, 1)}`, view_id: view.id },
		]);
	});

	it("a run cancelled stops before its next slice", async () => {
		const h = harness();
		const view = h.view("test_model");
		h.settings.slices = () => 3;
		h.settings.beforeQuery = (plan) => {
			if (plan === "test_model#1") h.models.cancel(view.id);
		};
		await h.run(h.params([view.id]));
		expect(h.queried).toEqual(["test_model#0", "test_model#1"]);
		expect(h.jobs(view)[0]).toMatchObject({ status: "Cancelled", error: "Workflow was cancelled" });
		expect(h.models.state.view(view.id)).toMatchObject({ status: "Cancelled", table: null });
	});

	it("a run cancelled between slices asks Basin SQL nothing more", async () => {
		const h = harness();
		const view = h.view("test_model");
		h.settings.slices = () => 3;
		const steps: SyncSteps = {
			do: (name, step) => {
				if (name === `slice:${view.id}:1`) h.models.cancel(view.id);
				return step();
			},
		};
		const summary = await h.run(h.params([view.id]), steps);
		expect(h.queried).toEqual(["test_model#0"]);
		expect(summary.results[0]).toMatchObject({ success: false, error: "The run was stopped" });
		expect(h.models.state.dueDrops(Date.now())).toEqual([
			{ location: `models.${viewTableName(view.id, 1)}`, view_id: view.id },
		]);
	});

	it("an answer written again under a batch already committed leaves no file behind", async () => {
		const h = harness();
		const answer = (): SliceAnswer => ({
			rows: (async function* () {
				yield '{"a":1}';
			})(),
			columns: () => [{ name: "a", type: "int64" }],
			tail: () => ({}),
		});
		const deps = { catalog: h.catalog, store: h.store, files: bufferedFiles(h.store) };
		const target = { namespace: "models", table: "view_x_g1" };
		await writeAnswer(deps, target, answer(), [], "job-0", "job:0");
		await writeAnswer(deps, target, answer(), [], "job-0-again", "job:0");
		expect(h.store.under("s3://bucket/models/view_x_g1/data/")).toHaveLength(1);
		expect(h.memory.tables.get("view_x_g1")?.snapshots).toHaveLength(1);
	});
});

describe("failures, as a job says them", () => {
	it.each([
		[
			engineError(400, "Schema error: No field named x"),
			"Basin SQL refused the query: Schema error: No field named x",
			false,
		],
		[engineError(429, "too many requests"), "Throttled: too many requests", true],
		[engineError(503, "unavailable"), "Engine failed: unavailable", true],
		[new ModelRunError("too big"), "too big", false],
		[new Error("socket hang up"), "socket hang up", true],
	])("%s", (error, message, retryable) => {
		expect(jobError(error)).toEqual({ message, retryable });
	});

	it("Basin SQL's refusal is never retried, and the job says it", async () => {
		const h = harness();
		const view = h.view("test_model");
		h.answers.set("test_model", engineError(400, "Schema error: No field named x"));
		await h.run(h.params([view.id]), thrice);
		expect(h.queried).toHaveLength(1);
		expect(h.jobs(view)[0]?.error).toBe(
			"Basin SQL refused the query: Schema error: No field named x",
		);
	});

	it("throttling is retried, then breaks no streak", async () => {
		const h = harness();
		const view = h.view("test_model");
		h.answers.set("test_model", engineError(429, "too many requests"));
		await h.run(h.params([view.id]), thrice);
		expect(h.queried).toHaveLength(3);
		expect(h.jobs(view)[0]?.error).toBe("Throttled: too many requests");
	});

	it("a view whose table is gone is reverted, in PostHog's words", async () => {
		const h = harness();
		const view = h.view("test_model");
		h.models.state.putView({
			...(h.models.state.view(view.id) as StoredView),
			sync_frequency: "24hour",
		});
		const planner = {
			plan: async () => {
				throw new ModelRunError("Unknown table: `stripe_charge` is not a table here");
			},
		};
		await runModels(
			once,
			{
				object: {
					beginModelRun: (p) => h.models.beginRun(p),
					openModelJob: async (p, v) => h.models.openJob(p, v),
					priceModelJob: async () => null,
					modelSliceCommitted: async () => true,
					modelJobRunning: async () => true,
					finishModelJob: async () => true,
					failModelJob: async (j, f) => h.models.failJob(j, f),
					skipModelJobs: async () => {},
					logModelJob: async () => {},
				},
				planner,
				query: async () => {
					throw new Error("not asked");
				},
				catalog: h.catalog,
				store: h.store,
				files: bufferedFiles(h.store),
			},
			h.params([view.id]),
		);
		expect(h.jobs(view)[0]?.error).toBe(
			"This materialized view has been reverted to a view because it referenced an unknown table. Error: Unknown table: `stripe_charge` is not a table here",
		);
		expect(h.models.state.view(view.id)).toMatchObject({
			is_materialized: false,
			sync_frequency: null,
		});
	});
});

describe("the project's daily budget (MODELING_DAILY_BYTES)", () => {
	it("a scheduled run past it is refused before it reads, and breaks no streak", async () => {
		const h = harness();
		const view = h.view("test_model");
		h.settings.dailyBytes = 1_000_000_000;
		h.settings.estimate = {
			bytes: 600_000_000,
			billed_bytes: 600_000_000,
			cost_usd: 0.0015,
			files: 1,
		};
		await h.run(h.params([view.id], "run-1"));
		expect(h.jobs(view)[0]).toMatchObject({ status: "Completed" });
		vi.setSystemTime(NOW + 1000);
		await h.run(h.params([view.id], "run-2"));
		expect(h.queried).toEqual(["test_model#0"]);
		expect(h.jobs(view)[0]?.error).toBe(
			`${DAILY_BUDGET_PREFIX}the project's runs have read about 600000000 bytes today, and this one would read about 600000000 more: MODELING_DAILY_BYTES is 1000000000`,
		);
	});

	it("a person's run is held to it too, and counts toward it", async () => {
		const h = harness();
		const view = h.view("test_model");
		h.settings.dailyBytes = 1_000_000_000;
		h.settings.estimate = {
			bytes: 600_000_000,
			billed_bytes: 600_000_000,
			cost_usd: 0.0015,
			files: 1,
		};
		await h.run(h.params([view.id], "run-1", { trigger: "manual", by: "token-1" }));
		expect(h.jobs(view)[0]).toMatchObject({
			status: "Completed",
			manually_triggered_by: "token-1",
		});
		// Whatever started them, the day's runs are counted together.
		vi.setSystemTime(NOW + 1000);
		await h.run(h.params([view.id], "run-2"));
		vi.setSystemTime(NOW + 2000);
		await h.run(h.params([view.id], "run-3", { trigger: "manual", by: "token-1" }));
		expect(h.queried).toEqual(["test_model#0"]);
		for (const job of h.jobs(view).slice(0, 2)) {
			expect(job.error).toBe(
				`${DAILY_BUDGET_PREFIX}the project's runs have read about 600000000 bytes today, and this one would read about 600000000 more: MODELING_DAILY_BYTES is 1000000000`,
			);
		}
	});

	it("a new UTC day starts the count again", async () => {
		const h = harness();
		const view = h.view("test_model");
		h.settings.dailyBytes = 1_000_000_000;
		h.settings.estimate = {
			bytes: 600_000_000,
			billed_bytes: 600_000_000,
			cost_usd: 0.0015,
			files: 1,
		};
		await h.run(h.params([view.id], "run-1"));
		vi.setSystemTime(NOW + 24 * 60 * 60_000);
		await h.run(h.params([view.id], "run-2"));
		expect(h.jobs(view)[0]).toMatchObject({ status: "Completed" });
	});
});
