/**
 * Materialized views and their runs (API.md §5.37), held to PostHog's tests
 * at `938cae8f0d` (MIT): `products/data_warehouse/backend/tests/api/`
 * (`test_saved_query.py`'s materialize, revert, run and cancel cases and its
 * `TestSavedQueryRun`, `test_datamodelingjob.py`),
 * `products/data_warehouse/backend/test/test_saved_query_dag_sync_integration.py`'s
 * node types, and `products/data_modeling/backend/test/test_saved_query_materialized_at.py`.
 * Then plovent's own: a view over events materialized, read back and
 * rebuilt; what a run reads and costs, and the budgets that hold it; a
 * materialized view read from its table (decision 9); and erasure
 * (decision 4). Runs are played through `runModels` over the project's real
 * object, SQL answered by DuckDB as Basin SQL would answer it, tables
 * written to an in-memory catalog and read back.
 *
 * Where plovent differs by design (§5.37): `run` of a view never
 * materialized is 400; a cancel marks the view's jobs, which their run
 * stops at, rather than cancelling another run's instance, so it cannot half
 * fail; jobs are listed `{jobs, count, has_more}`, and each project's are
 * its own object's; there is no legacy `last_run_at` on a view to fall back
 * to, nor shadow engines' jobs to ignore.
 */

import type { StoredView } from "@plovent/warehouse";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { People } from "./people.ts";
import { at, hasDuckDbIceberg, type Project, viewsProject } from "./fixtures/views.ts";

const NOW = Date.parse("2026-10-01T00:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const WINDOW = { from: "2026-09-01", to: "2026-10-01" };
const sql = (query: string, window: unknown = WINDOW) => ({
	kind: "sql",
	query,
	...(window ? { window } : {}),
});
const Q100 = sql("select event as event from events LIMIT 100");
const VIEWS = "/v0/warehouse_saved_queries";
const JOBS = "/v0/data_modeling_jobs";
const NODES = "/v0/data_modeling_nodes";

type Json = Record<string, unknown>;

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

const later = (ms = 1000) => vi.setSystemTime(Date.now() + ms);

let p: Project;
beforeEach(async () => {
	p = await viewsProject({
		events: [
			{ person: "a", event: "login", at: "2026-09-10" },
			{ person: "b", event: "$pageview", at: "2026-09-11" },
		],
	});
});
afterEach(() => p.done());

/** A view made through the API, 201. */
async function made(name: string, query: unknown = Q100, extra: Json = {}) {
	const response = await p.call("POST", VIEWS, { name, query, ...extra });
	expect(response.status, JSON.stringify(response.body)).toBe(201);
	return response.body as Json & { id: string };
}

/** A view made and materialized through the API, its first run played. */
async function materialized(name: string, query: unknown = Q100) {
	const view = await made(name, query);
	const response = await p.call("POST", `${VIEWS}/${view.id}/materialize`);
	expect(response.status, JSON.stringify(response.body)).toBe(200);
	await p.runAll();
	return view;
}

const viewOf = async (id: unknown) => (await p.call("GET", `${VIEWS}/${String(id)}`)).body;
/** Where a view's generation is written: what only `meta.sql` and the object name. */
const generation = (id: string, n: number) => `models.view_${id.replaceAll("-", "")}_g${n}`;
const nodeOf = async (id: unknown) => (await p.call("GET", `${NODES}/${String(id)}`)).body;
const jobsOf = async (id: unknown) =>
	((await p.call("GET", `${JOBS}?saved_query_id=${String(id)}`)).body.jobs ?? []) as Json[];

/** `POST /v0/sql`'s rows, and the SQL the engine was asked. */
async function ask(query: string, extra: Json = {}) {
	const response = await p.call("POST", "/v0/sql", { query, window: WINDOW, ...extra });
	expect(response.status, JSON.stringify(response.body)).toBe(200);
	return {
		rows: at(response.body, "results.rows") as unknown[][],
		sql: p.queries.at(-1) as string,
	};
}

/** A manifest of one file this big: what every table read is priced from. */
const priced = (bytes: number) => {
	p.api.tableFiles = async () => ({
		snapshot_id: "1",
		files: [{ content: 0, file_size: bytes, record_count: 1000, ingest: null, columns: {} }],
	});
};

describe.skipIf(!hasDuckDbIceberg())("test_saved_query.py: materialize and revert", () => {
	it("test_materialize_view", async () => {
		const view = await made("event_view");
		const response = await p.call("POST", `${VIEWS}/${view.id}/materialize`);
		expect(response.status).toBe(200);
		expect(response.body).toMatchObject({ is_materialized: true, sync_frequency: "24hour" });
		// And its first run started (`test_materialize_on_v2_schedule_starts_initial_run`).
		expect(p.started).toMatchObject([{ nodes: [view.id], trigger: "manual", fullRefresh: false }]);
		expect(response.body.run_id).toBe(p.started[0]?.runId);
	});

	it("test_materialize_action_idempotent", async () => {
		const view = await made("event_view");
		for (let i = 0; i < 2; i++) {
			expect((await p.call("POST", `${VIEWS}/${view.id}/materialize`)).status).toBe(200);
		}
		expect(await viewOf(view.id)).toMatchObject({
			is_materialized: true,
			sync_frequency: "24hour",
		});
	});

	it("test_materialize_honors_a_requested_sync_frequency", async () => {
		const view = await made("event_view");
		const response = await p.call("POST", `${VIEWS}/${view.id}/materialize`, {
			sync_frequency: "1hour",
		});
		expect(response.status).toBe(200);
		expect((await viewOf(view.id)).sync_frequency).toBe("1hour");
	});

	it.each(["every other tuesday", "never"])(
		"test_materialize_rejects_an_unusable_sync_frequency [%s]",
		async (frequency) => {
			const view = await made("event_view");
			const response = await p.call("POST", `${VIEWS}/${view.id}/materialize`, {
				sync_frequency: frequency,
			});
			expect(response.status).toBe(400);
			expect(response.body).toMatchObject({ attr: "sync_frequency" });
			expect((await viewOf(view.id)).is_materialized).toBe(false);
			expect(p.started).toEqual([]);
		},
	);

	it("test_revert_materialization", async () => {
		const view = await materialized("event_view");
		const before = await viewOf(view.id);
		expect(before).toMatchObject({ is_materialized: true, table: { generation: 1 } });
		later();
		const response = await p.call("POST", `${VIEWS}/${view.id}/revert_materialization`);
		expect(response.status).toBe(200);
		expect(response.body).toMatchObject({
			is_materialized: false,
			sync_frequency: null,
			table: null,
		});
		// Its table is dropped, files and all, once readers in flight have finished.
		const location = generation(view.id, 1);
		expect(p.views.dueDrops(Date.now())).toEqual([]);
		expect(p.views.dueDrops(Date.now() + HOUR)).toEqual([{ location, view_id: view.id }]);
		// And it is read inline again.
		expect((await ask("select * from event_view")).sql).not.toContain("models.");
	});

	it("a deployment that cannot run views says what it needs", async () => {
		const view = await made("event_view");
		p.api.models = { materializes: false };
		const response = await p.call("POST", `${VIEWS}/${view.id}/materialize`);
		expect(response.status).toBe(501);
		expect(response.body).toMatchObject({ code: "not_configured" });
		expect(String(response.body.detail)).toContain("MODEL_RUNS");
		expect((await viewOf(view.id)).is_materialized).toBe(false);
	});
});

describe.skipIf(!hasDuckDbIceberg())("test_saved_query.py: TestSavedQueryRun", () => {
	it("test_run_materializes_node", async () => {
		const view = await materialized("v2_view");
		const response = await p.call("POST", `${VIEWS}/${view.id}/run`);
		expect(response.status).toBe(200);
		expect(response.body).toEqual({ run_id: p.started[1]?.runId, joined: false });
		expect(p.started[1]).toMatchObject({ nodes: [view.id], trigger: "manual", fullRefresh: false });
	});

	it("test_run_without_backing_node_reports_the_failure: a view never materialized is 400", async () => {
		const view = await made("orphan_view");
		const response = await p.call("POST", `${VIEWS}/${view.id}/run`);
		expect(response.status).toBe(400);
		expect(response.body.detail).toBe(
			"This view isn't materialized, so there is nothing to run. Materialize it first.",
		);
		expect(p.started).toEqual([]);
	});

	it("a run of a view already running joins it", async () => {
		const view = await materialized("v2_view");
		p.job(view.id, { status: "Running", workflow_id: "run-going" });
		const response = await p.call("POST", `${VIEWS}/${view.id}/run`, { full_refresh: true });
		expect(response.body).toEqual({ run_id: "run-going", joined: true });
		expect(p.started).toHaveLength(1);
	});

	it("`full_refresh` is a boolean", async () => {
		const view = await materialized("v2_view");
		const response = await p.call("POST", `${VIEWS}/${view.id}/run`, { full_refresh: "yes" });
		expect(response).toMatchObject({ status: 400, body: { attr: "full_refresh" } });
	});

	it.each(["v1", "v2"])(
		"test_cancel_cancels_the_workflow_recorded_on_the_running_job [%s]",
		async () => {
			const view = await materialized("cancel_view");
			const job = p.job(view.id, {
				status: "Running",
				workflow_id: "run-going",
				last_run_at: NOW + 1,
			});
			const response = await p.call("POST", `${VIEWS}/${view.id}/cancel`);
			expect(response).toMatchObject({ status: 200, body: { cancelled: 1 } });
			expect((await viewOf(view.id)).status).toBe("Cancelled");
			expect((await p.call("GET", `${JOBS}/${job.id}`)).body).toMatchObject({
				status: "Cancelled",
				error: "Workflow was cancelled",
			});
		},
	);

	it("test_cancel_is_rejected_when_no_job_is_running", async () => {
		const view = await materialized("idle_view");
		const response = await p.call("POST", `${VIEWS}/${view.id}/cancel`);
		expect(response).toMatchObject({
			status: 400,
			body: { detail: "Cannot cancel a query that is not running" },
		});
	});

	it("test_cancel_attempts_every_running_workflow_when_one_fails: every running job is cancelled", async () => {
		const view = await materialized("partial_cancel_view");
		p.job(view.id, { status: "Running", workflow_id: "run-1-unreachable" });
		p.job(view.id, { status: "Running", workflow_id: "run-2-healthy" });
		const response = await p.call("POST", `${VIEWS}/${view.id}/cancel`);
		expect(response).toMatchObject({ status: 200, body: { cancelled: 2 } });
		expect((await p.call("GET", `${JOBS}/running`)).body.jobs).toEqual([]);
	});
});

describe.skipIf(!hasDuckDbIceberg())("test_datamodelingjob.py: TestDataModelingJob", () => {
	/** PostHog's setUp: a view with a completed, a running and a failed job, the newest last. */
	async function setUp() {
		const view = await made("test_saved_query");
		const job1 = p.job(view.id, {
			status: "Completed",
			rows_materialized: 100,
			created_at: NOW - 3 * MINUTE,
		});
		const job2 = p.job(view.id, {
			status: "Running",
			rows_materialized: 50,
			created_at: NOW - 2 * MINUTE,
		});
		const job3 = p.job(view.id, {
			status: "Failed",
			rows_materialized: 0,
			error: "Something went wrong",
			created_at: NOW - MINUTE,
		});
		return { view, job1, job2, job3 };
	}

	it("test_list_data_modeling_jobs", async () => {
		const { view, job1, job2, job3 } = await setUp();
		const response = await p.call("GET", JOBS);
		expect(response.status).toBe(200);
		const jobs = response.body.jobs as Json[];
		expect(jobs.map((job) => job.id)).toEqual([job3.id, job2.id, job1.id]);
		expect(jobs[0]).toMatchObject({
			status: "Failed",
			saved_query_id: view.id,
			rows_materialized: 0,
			error: "Something went wrong",
		});
		// The run's duration and its logs' window are read from updated_at.
		expect(jobs[0]?.updated_at).not.toBeNull();
	});

	it("test_retrieve_data_modeling_job", async () => {
		const { view, job1 } = await setUp();
		const response = await p.call("GET", `${JOBS}/${job1.id}`);
		expect(response.status).toBe(200);
		expect(response.body).toMatchObject({
			id: job1.id,
			status: "Completed",
			rows_materialized: 100,
		});
		const other = await made("another_saved_query");
		const otherJob = p.job(other.id, { status: "Completed", rows_materialized: 75 });
		const ofView = (await p.call("GET", `${JOBS}?saved_query_id=${view.id}`)).body.jobs as Json[];
		expect(ofView).toHaveLength(3);
		expect(ofView.map((job) => job.id)).not.toContain(otherJob.id);
		expect(
			((await p.call("GET", `${JOBS}?saved_query_id=${other.id}`)).body.jobs as Json[]).map(
				(job) => job.id,
			),
		).toEqual([otherJob.id]);
	});

	it("test_filters_by_status", async () => {
		const { job3 } = await setUp();
		const response = await p.call("GET", `${JOBS}?status=Failed`);
		expect((response.body.jobs as Json[]).map((job) => job.id)).toEqual([job3.id]);
		expect((await p.call("GET", `${JOBS}?status=Exploded`)).status).toBe(400);
	});

	it("test_pagination_honors_offset_and_returns_count", async () => {
		await setUp();
		const paged = await made("paged_saved_query");
		for (let i = 0; i < 12; i++) p.job(paged.id, { status: "Completed", created_at: NOW + i });
		const base = `${JOBS}?saved_query_id=${paged.id}`;
		const first = (await p.call("GET", `${base}&limit=10&offset=0`)).body;
		expect(first).toMatchObject({ count: 12, has_more: true });
		expect(first.jobs).toHaveLength(10);
		const second = (await p.call("GET", `${base}&limit=10&offset=10`)).body;
		expect(second).toMatchObject({ count: 12, has_more: false });
		expect(second.jobs).toHaveLength(2);
		const ids = (page: Json) => new Set((page.jobs as Json[]).map((job) => job.id));
		expect([...ids(first)].filter((id) => ids(second).has(id))).toEqual([]);
	});

	it("test_recent_reports_a_skip_over_the_older_success", async () => {
		await setUp();
		const view = await made("blocked_saved_query");
		p.job(view.id, { status: "Completed", workflow_id: "run-abc", created_at: NOW - MINUTE });
		const skipped = p.job(view.id, {
			status: "Skipped",
			error: "Skipped because upstream view orders_daily is failing.",
			workflow_id: "run-def",
			created_at: NOW,
		});
		const response = await p.call("GET", `${JOBS}/recent`);
		expect(response.status).toBe(200);
		const forView = (response.body.jobs as Json[]).filter((job) => job.saved_query_id === view.id);
		expect(forView.map((job) => job.id)).toEqual([skipped.id]);
	});

	it("test_cannot_access_other_teams_jobs", async () => {
		const other = await viewsProject({ id: "other" });
		try {
			await other.synced("other_table", [{ id: 1 }]);
			const view = await other.call("POST", VIEWS, {
				name: "other_view",
				query: sql("SELECT id FROM other_table", null),
			});
			const job = other.job(String(view.body.id), { status: "Completed", rows_materialized: 200 });
			await setUp();
			expect((await p.call("GET", `${JOBS}/${job.id}`)).status).toBe(404);
			expect(((await p.call("GET", JOBS)).body.jobs as Json[]).map((one) => one.id)).not.toContain(
				job.id,
			);
		} finally {
			other.done();
		}
	});
});

describe.skipIf(!hasDuckDbIceberg())("test_saved_query_dag_sync_integration.py: node types", () => {
	it("test_materialize_updates_node_type", async () => {
		const view = await made("dag_sync_materialize_test", sql("SELECT 1 AS a", null));
		expect((await nodeOf(view.id)).type).toBe("view");
		expect((await p.call("POST", `${VIEWS}/${view.id}/materialize`)).status).toBe(200);
		expect((await nodeOf(view.id)).type).toBe("matview");
	});

	it("test_revert_materialization_updates_node_type", async () => {
		const view = await made("dag_sync_revert_test", sql("SELECT 1 AS a", null));
		await p.call("POST", `${VIEWS}/${view.id}/materialize`);
		expect((await nodeOf(view.id)).type).toBe("matview");
		expect((await p.call("POST", `${VIEWS}/${view.id}/revert_materialization`)).status).toBe(200);
		expect((await nodeOf(view.id)).type).toBe("view");
	});
});

describe.skipIf(!hasDuckDbIceberg())(
	"test_saved_query_materialized_at.py: test_returns_latest_successful_clickhouse_materialization, as a node's last_run_at",
	() => {
		it.each([
			["completed_job_beats_frozen_saved_query", [["Completed", 5]], 5],
			[
				"freshest_completion_wins_over_newest_created",
				[
					["Completed", 10, 60],
					["Completed", 35, 30],
				],
				10,
			],
			[
				"newest_failed_job_ignored",
				[
					["Completed", 120],
					["Failed", 5],
				],
				120,
			],
			["running_job_ignored", [["Running", 1]], null],
			["no_jobs_falls_back_to_saved_query", [], null],
			["never_materialized_returns_none", [], null],
		] as Array<[string, Array<[string, number, number?]>, number | null]>)(
			"[%s]",
			async (_row, jobs, expected) => {
				const view = await made("view", sql("SELECT 1 AS a", null));
				for (const [status, completed, created] of jobs) {
					p.job(view.id, {
						status: status as "Completed",
						last_run_at: NOW - completed * MINUTE,
						created_at: NOW - (created ?? completed) * MINUTE,
					});
				}
				expect((await nodeOf(view.id)).last_run_at).toBe(
					expected === null ? null : new Date(NOW - expected * MINUTE).toISOString(),
				);
			},
		);
	},
);

describe.skipIf(!hasDuckDbIceberg())("a run, end to end (§5.37)", () => {
	it("a view over events materialized, read back, and rebuilt", async () => {
		const view = await materialized("event_view");
		const first = await viewOf(view.id);
		expect(first).toMatchObject({
			is_materialized: true,
			status: "Completed",
			latest_error: null,
			table: { generation: 1, rows: 2 },
			owes_rebuild: false,
		});
		// Its table is never named by the view: the contract names no physical table (decision 3).
		expect(JSON.stringify(first)).not.toContain("models.");
		const table = generation(view.id, 1);
		// Read from its table (decision 9).
		const read = await ask("select event from event_view order by event");
		expect(read.sql).toContain(table);
		expect(read.rows).toEqual([["$pageview"], ["login"]]);
		// Its definition, where asked.
		const inline = await ask("select event from event_view order by event", {
			materialized: false,
		});
		expect(inline.sql).not.toContain("models.");
		expect(inline.rows).toEqual(read.rows);
		// Rebuilt: a new generation, the old dropped an hour later.
		later(MINUTE);
		const run = await p.call("POST", `${VIEWS}/${view.id}/run`, { full_refresh: true });
		expect(run.status).toBe(200);
		await p.runAll();
		const second = await viewOf(view.id);
		expect(second).toMatchObject({ table: { generation: 2, rows: 2 }, status: "Completed" });
		expect((await ask("select event from event_view")).sql).toContain("_g2");
		expect(p.views.dueDrops(Date.now() + HOUR)).toEqual([{ location: table, view_id: view.id }]);
		// Two runs, each a job saying what it read and cost.
		const jobs = await jobsOf(view.id);
		expect(jobs).toHaveLength(2);
		expect(jobs[0]).toMatchObject({
			status: "Completed",
			rows_materialized: 2,
			run_mode: "full_refresh",
			full_refresh_reason: "full refresh",
			scanned_bytes: 1000,
			billed_bytes: 10_000_000,
			cost_usd: expect.closeTo(0.000025, 12),
			trigger: "manual",
		});
		expect(jobs[1]).toMatchObject({ full_refresh_reason: "first run" });
	});

	it("GET /v0/schema lists a materialized view, and never its table", async () => {
		await materialized("event_view");
		const schema = (await p.call("GET", "/v0/schema")).body;
		expect(schema.views).toEqual([
			expect.objectContaining({ name: "event_view", materialized: true }),
		]);
		expect(JSON.stringify(schema.warehouse_tables ?? [])).not.toContain("view_");
	});

	it("a view reading a materialized view runs over its table", async () => {
		const base = await materialized("base_view");
		const top = await made("top_view", sql("select count(*) AS n from base_view", null));
		await p.call("POST", `${VIEWS}/${top.id}/materialize`);
		const before = p.queries.length;
		await p.runAll();
		expect(
			p.queries
				.slice(before)
				.some((query) => query.includes(`view_${base.id.replaceAll("-", "")}_g1`)),
		).toBe(true);
		expect(await viewOf(top.id)).toMatchObject({ table: { rows: 1 } });
		expect((await ask("select n from top_view")).rows).toEqual([[2]]);
	});

	it("a run's lines are its view's logs, by run, and its history", async () => {
		const view = await materialized("event_view");
		const runId = p.started[0]?.runId;
		const logs = (await p.call("GET", `${VIEWS}/${view.id}/logs`)).body.results as Json[];
		expect(logs.length).toBeGreaterThan(0);
		for (const line of logs)
			expect(line).toMatchObject({ log_source_id: view.id, instance_id: runId });
		expect(logs.map((line) => line.message).join("\n")).toContain("Succeeded materialization job");
		const history = (await p.call("GET", `${VIEWS}/${view.id}/run_history`)).body;
		expect(JSON.stringify(history)).toContain("Completed");
	});

	it("a view whose output names repeat is refused before Basin SQL is asked", async () => {
		const view = p.put({
			name: "repeats",
			is_materialized: true,
			query: { kind: "sql", query: "select event, event AS Event from events", window: WINDOW },
			columns: [
				{ name: "event", type: "string" },
				{ name: "Event", type: "string" },
			],
		});
		await p.play({
			project: "test",
			runId: "run-1",
			nodes: [view.id],
			trigger: "schedule",
			by: null,
			fullRefresh: false,
		});
		expect(p.queries).toEqual([]);
		expect((await jobsOf(view.id))[0]?.error).toBe(
			'The query returns more than one column named "event", "Event". Names that differ only by case count as duplicates. Give each output column a unique name, for example with an alias.',
		);
	});

	it("a view whose synced table is gone is reverted, in PostHog's words", async () => {
		const table = await p.synced("stripe_charge", [{ id: "ch_1", amount: 100 }]);
		const view = await made("charges", sql("select id, amount from stripe_charge", null));
		await p.call("POST", `${VIEWS}/${view.id}/materialize`);
		p.state.putTable({ ...table, deleted: true, deleted_at: Date.now() });
		await p.runAll();
		expect((await jobsOf(view.id))[0]?.error).toMatch(
			/^This materialized view has been reverted to a view because it referenced an unknown table\. Error: Unknown table: /,
		);
		expect(await viewOf(view.id)).toMatchObject({ is_materialized: false, sync_frequency: null });
	});

	it("an edit before a run's plan is answered by it; one made while it reads stays Modified", async () => {
		const view = await made("event_view");
		await p.call("POST", `${VIEWS}/${view.id}/materialize`);
		const current = await viewOf(view.id);
		const edited = await p.call("PATCH", `${VIEWS}/${view.id}`, {
			query: sql("select event as event from events LIMIT 50"),
			edited_history_id: current.latest_history_id,
		});
		expect(edited.body.status).toBe("Modified");
		// Started before the edit, but planned after it: it reads the edit, and answers it.
		later();
		await p.runAll();
		expect((await viewOf(view.id)).status).toBe("Completed");
		// An edit landing while the run reads: the run read the query before it.
		later();
		await p.call("POST", `${VIEWS}/${view.id}/run`);
		p.hooks.beforeQuery = () => {
			later();
			p.views.putView({
				...(p.views.view(view.id) as StoredView),
				status: "Modified",
				updated_at: Date.now(),
			});
		};
		await p.runAll();
		// Kept, for the next run to answer; the API reports the run, newer than the edit, as PostHog's does.
		expect(p.views.view(view.id)?.status).toBe("Modified");
		expect((await viewOf(view.id)).status).toBe("Completed");
	});
});

describe.skipIf(!hasDuckDbIceberg())("what a run may read (§3.9)", () => {
	it("a view's max_bytes holds its run, which fails before it reads", async () => {
		const view = await made("event_view", Q100, { max_bytes: 1_000_000 });
		priced(50_000_000);
		await p.call("POST", `${VIEWS}/${view.id}/materialize`);
		const before = p.queries.length;
		await p.runAll();
		expect(p.queries.length).toBe(before);
		expect((await jobsOf(view.id))[0]?.error).toMatch(
			/^Over budget: this run would read about \d+ bytes, over the view's max_bytes, 1000000: /,
		);
		expect((await viewOf(view.id)).table).toBeNull();
	});

	it("a scheduled run is held to the project's MODELING_DAILY_BYTES", async () => {
		const view = await materialized("event_view");
		priced(60_000_000);
		p.bindings.MODELING_DAILY_BYTES = "100000000";
		const run = (runId: string) =>
			p.play({
				project: "test",
				runId,
				nodes: [view.id],
				trigger: "schedule",
				by: null,
				fullRefresh: true,
			});
		later();
		await run("scheduled-1");
		expect((await jobsOf(view.id))[0]).toMatchObject({
			status: "Completed",
			estimate: { bytes: 60_000_000 },
		});
		later();
		await run("scheduled-2");
		// Every run counts, whatever started it: the first, a person's materialize, read 1,000 bytes.
		expect((await jobsOf(view.id))[0]?.error).toBe(
			"Over the daily budget: the project's runs have read about 60001000 bytes today, and this one would read about 60000000 more: MODELING_DAILY_BYTES is 100000000",
		);
	});

	it("a person's run is held to their token's hour, and charged to it", async () => {
		const view = await materialized("event_view");
		const token = await p.issue(["warehouse_view:read", "warehouse_view:write", "sql:read"]);
		priced(60_000_000);
		p.env.TOKEN_HOURLY_BYTES = "100000000";
		later();
		expect((await p.call("POST", `${VIEWS}/${view.id}/run`, undefined, token)).status).toBe(200);
		await p.runAll();
		expect((await jobsOf(view.id))[0]).toMatchObject({ status: "Completed", trigger: "manual" });
		later();
		expect((await p.call("POST", `${VIEWS}/${view.id}/run`, undefined, token)).status).toBe(200);
		await p.runAll();
		expect((await jobsOf(view.id))[0]?.error).toMatch(/^Over budget: /);
	});
});

describe.skipIf(!hasDuckDbIceberg())("erasure (§5.37, decision 4)", () => {
	/** People whose erasure the route asks for, in memory. */
	const people = (): People => ({
		byDistinctId: async () => null,
		byId: async () => null,
		erase: async () => ({
			person_id: "p-1",
			distinct_ids: ["a"],
			objects_erased: 1,
			request_id: "req-1",
			note: "erased",
		}),
		erasures: async () => ({ pending: 1, claimed: 0, oldest_pending_at: Date.now(), recent: [] }),
	});

	it("a materialized view reaching people owes a rebuild, read inline until it is rebuilt within a day", async () => {
		p.api.people = people();
		const view = await materialized("event_view");
		const charges = await p.synced("stripe_charge", [{ id: "ch_1", amount: 100 }]);
		const synced = await materialized("charges", sql("select id from stripe_charge", null));
		expect(charges.name).toBe("stripe_charge");
		const erased = await p.call("POST", "/v0/persons/erase", { distinct_id: "a" });
		expect(erased).toMatchObject({ status: 200, body: { views_owed: 1 } });
		expect(await viewOf(view.id)).toMatchObject({ owes_rebuild: true, table: { generation: 1 } });
		expect((await viewOf(synced.id)).owes_rebuild).toBe(false);
		// Read inline, over events the erasure has hidden, until rebuilt.
		expect((await ask("select event from event_view")).sql).not.toContain("models.");
		expect((await ask("select id from charges")).sql).toContain("models.");
		expect((await p.call("GET", "/v0/erasures")).body).toMatchObject({ views_owed: 1 });
		// The alarm rebuilds it once the hour's re-hide has run.
		const started = p.started.length;
		await p.object.alarm();
		expect(p.started.length).toBe(started);
		later(HOUR);
		await p.object.alarm();
		expect(p.started.slice(started)).toMatchObject([
			{ nodes: [view.id], trigger: "erasure", fullRefresh: true },
		]);
		await p.runAll();
		expect(await viewOf(view.id)).toMatchObject({ owes_rebuild: false, table: { generation: 2 } });
		expect((await ask("select event from event_view")).sql).toContain("_g2");
		expect((await p.call("GET", "/v0/erasures")).body).toMatchObject({ views_owed: 0 });
		// The generation that held the person is dropped, files and all, an hour later.
		expect(p.views.dueDrops(Date.now() + HOUR).map((drop) => drop.location)).toContain(
			generation(view.id, 1),
		);
		// Here no catalog can be written, so the drop waits an hour more: the alarm never loops on it.
		later(HOUR);
		await p.object.alarm();
		expect(p.views.dueDrops(Date.now())).toEqual([]);
		expect(p.alarm()).toBeGreaterThan(Date.now());
	});

	it("an erasure landing while the rebuild runs leaves the view owing another, rebuilt an hour on", async () => {
		p.api.people = people();
		const view = await materialized("event_view");
		await p.call("POST", "/v0/persons/erase", { distinct_id: "a" });
		later(HOUR);
		await p.object.alarm();
		// Erased again while the rebuild reads: what it read may hold the person still.
		p.hooks.beforeQuery = () => {
			p.hooks.beforeQuery = undefined;
			later();
			void p.object.oweRebuilds("test");
		};
		await p.runAll();
		expect(await viewOf(view.id)).toMatchObject({ owes_rebuild: true, table: { generation: 2 } });
		expect((await ask("select event from event_view")).sql).not.toContain("models.");
		// The next is due an hour after that erasure; the alarm waits for it, never firing in a loop.
		expect(p.alarm()).toBeGreaterThan(Date.now());
		const started = p.started.length;
		later(HOUR);
		await p.object.alarm();
		expect(p.started.slice(started)).toMatchObject([{ nodes: [view.id], trigger: "erasure" }]);
		await p.runAll();
		expect(await viewOf(view.id)).toMatchObject({ owes_rebuild: false, table: { generation: 3 } });
	});

	it("nothing is owed where no materialized view reads people", async () => {
		p.api.people = people();
		await made("event_view");
		const erased = await p.call("POST", "/v0/persons/erase", { distinct_id: "a" });
		expect(erased.status).toBe(200);
		expect(erased.body.views_owed).toBeUndefined();
		expect((await p.call("GET", "/v0/erasures")).body).toMatchObject({ views_owed: 0 });
	});
});
