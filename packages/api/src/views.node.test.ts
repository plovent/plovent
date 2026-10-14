/**
 * Views (API.md §5.37), held to PostHog's tests of saved queries at
 * `938cae8f0d` (MIT): `products/data_warehouse/backend/tests/api/`
 * (`test_saved_query.py`, `test_saved_query_conflict_token.py`,
 * `test_saved_query_write_fields.py`, `test_view.py`),
 * `products/data_warehouse/backend/test/test_saved_query_dag_sync_integration.py`,
 * `products/data_modeling/backend/test/` (`test_saved_query_dag_sync.py`,
 * `test_node.py`), `products/data_modeling/backend/tests/api/test_node_api.py`
 * and `posthog/hogql/database/test/` (`test_view.py`, three of
 * `test_database.py`'s). Each test is named after PostHog's, a parameterized
 * one's rows as pytest names them. They run over the project's real imports
 * object, SQL answered by DuckDB as Basin SQL would answer it.
 *
 * Asserted as PostHog asserts, but where plovent differs by design (§5.37):
 * plovent SQL with a window of its own for HogQL; lower-case names; `:name`
 * for `{variables.x}` and `?` for HogQL's `{filters}`; columns `[{name,
 * type}]` described by the engine; one graph a project, so no DAGs; a view
 * another reads keeps its name; errors in this API's layout, PostHog's
 * `{"error": …}` its `detail`.
 *
 * Left out: folders, the activity log, client `types`, query counts,
 * managed viewsets (later), access control, DAG moves and placements,
 * metrics, freshness bounds and tiers (slice 3), incremental settings
 * (slice 4), PostHog's legacy v1 columns, and its throttles.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { at, hasDuckDbIceberg, type Project, viewsProject } from "./fixtures/views.ts";

const NOW = Date.parse("2026-10-01T00:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const WINDOW = { from: "2026-09-01", to: "2026-10-01" };
const Q100 = { kind: "sql", query: "select event as event from events LIMIT 100", window: WINDOW };
const sql = (query: string, window: unknown = WINDOW) => ({
	kind: "sql",
	query,
	...(window ? { window } : {}),
});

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
	const response = await p.call("POST", "/v0/warehouse_saved_queries", { name, query, ...extra });
	expect(response.status, JSON.stringify(response.body)).toBe(201);
	return response.body;
}

/** How many describing queries the engine has run: PostHog's `get_columns`. */
const described = () => p.queries.filter((query) => query.includes("AS __described LIMIT")).length;

const VIEWS = "/v0/warehouse_saved_queries";

describe.skipIf(!hasDuckDbIceberg())("test_saved_query.py: TestSavedQuery", () => {
	it("test_create", async () => {
		const body = await made("event_view");
		expect(body.name).toBe("event_view");
		expect(body.columns).toEqual([{ name: "event", type: "string" }]);
		expect(body.latest_history_id).not.toBeNull();
	});

	it("test_upsert", async () => {
		await made("event_view");
		const again = await p.call("POST", VIEWS, {
			name: "event_view",
			query: Q100,
			soft_update: true,
		});
		expect(again.status).toBe(200);
		expect((await p.call("GET", VIEWS)).body.count).toBe(1);
	});

	it("test_column_order_survives_postgres_roundtrip", async () => {
		const body = await made(
			"ordered_view",
			sql("select 1 as zebra, 2 as mm, 3 as a from persons", null),
		);
		const read = await p.call("GET", `${VIEWS}/${body.id}`);
		expect(read.status).toBe(200);
		expect((read.body.columns as Json[]).map((column) => column.name)).toEqual([
			"zebra",
			"mm",
			"a",
		]);
	});

	it("test_create_rejects_reserved_system_namespace", async () => {
		const response = await p.call("POST", VIEWS, { name: "system.accounts", query: Q100 });
		expect(response.status).toBe(400);
		expect(response.body.detail).toBe(
			"The system namespace is reserved for built-in tables. Choose a different view name.",
		);
	});

	it("test_create_name_overlap_error", async () => {
		const response = await p.call("POST", VIEWS, { name: "events", query: Q100 });
		expect(response.status).toBe(400);
		expect(response.body.detail).toBe(
			"A table or view with this name already exists. Choose a different name.",
		);
	});

	it("test_create_with_query_as_string_returns_validation_error", async () => {
		const response = await p.call("POST", VIEWS, {
			name: "event_view_bad_payload",
			query: '{"kind": "sql", "query": "SELECT 1"}',
		});
		expect(response.status).toBe(400);
		expect(String(response.body.detail)).toContain("JSON object");
	});

	it("test_create_with_query_missing_query_key_returns_validation_error", async () => {
		const response = await p.call("POST", VIEWS, {
			name: "event_view_missing_key",
			query: { kind: "sql" },
		});
		expect(response.status).toBe(400);
		expect(response.body.detail).toBe(
			'Query object must contain a non-empty "query" key with the SQL string.',
		);
	});

	it("test_create_using_placeholders", async () => {
		const response = await p.call("POST", VIEWS, {
			name: "test_1",
			query: sql("select * from events where event = ?"),
		});
		expect(response.status).toBe(400);
		expect(String(response.body.detail)).toContain(
			"Filters and placeholder expressions are not allowed in views",
		);
	});

	it("test_create_using_placeholders_foo_variable", async () => {
		const response = await p.call("POST", VIEWS, {
			name: "test_1",
			query: sql("select * from events where event = :foo"),
		});
		expect(response.status).toBe(400);
		expect(String(response.body.detail)).toContain("Variables like :foo are not allowed in views");
	});

	it("test_create_using_placeholders_custom_expr", async () => {
		const response = await p.call("POST", VIEWS, {
			name: "test_1",
			query: sql("select * from events where event = $1"),
		});
		expect(response.status).toBe(400);
		expect(String(response.body.detail)).toContain(
			"Filters and placeholder expressions are not allowed in views",
		);
	});

	it("test_create_with_malformed_query_returns_validation_error", async () => {
		const response = await p.call("POST", VIEWS, {
			name: "test_malformed",
			query: sql("select * from events *"),
		});
		expect(response.status).toBe(400);
		expect(String(response.body.detail)).toContain("Invalid query");
	});

	it("test_delete", async () => {
		const view = p.put({ name: "test_query" });
		const response = await p.call("DELETE", `${VIEWS}/${view.id}`);
		expect(response.status).toBe(204);
		const stored = p.views.view(view.id);
		expect(stored).toMatchObject({ deleted: true, deleted_name: "test_query" });
		expect(stored?.deleted_at).not.toBeNull();
		// Its name is free again: names are unique among live views.
		expect(p.views.viewNamed("test_query")).toBeNull();
	});

	it("test_a_refused_delete_names_its_dependents_and_links_their_lineage", async () => {
		const accounts = await made("accounts_view");
		await made("weekly_active_accounts", sql("select event from accounts_view", null));
		const response = await p.call("DELETE", `${VIEWS}/${accounts.id}`);
		expect(response.status).toBe(400);
		expect(response.body).toMatchObject({
			code: "has_dependents",
			detail:
				"Can't delete accounts_view yet. These read from it: weekly_active_accounts (view). Update or delete them first.",
			extra: { node_id: accounts.id },
		});
		expect((await p.call("GET", `${VIEWS}/${accounts.id}`)).status).toBe(200);
	});

	it("test_listing_deleted_queries", async () => {
		p.put({ name: "deleted_saved_query", deleted: true });
		p.put({ name: "saved_query" });
		const response = await p.call("GET", VIEWS);
		expect(response.status).toBe(200);
		expect(response.body.count).toBe(1);
	});

	it("test_listing_many_queries", async () => {
		for (let i = 0; i < 150; i++) p.put({ name: `saved_query_${i}` });
		const response = await p.call("GET", VIEWS);
		expect(response.status).toBe(200);
		expect(response.body.count).toBe(150);
		expect((response.body.views as Json[]).length).toBe(150);
	});

	it.each([
		["true", [["event"], ["event"]]],
		["false", [[], []]],
	])(
		"test_list_request_reads_neither_the_sql_body_nor_the_activity_log [include_columns=%s]",
		async (include, expected) => {
			p.put({ name: "view_a", columns: [{ name: "event", type: "string" }] });
			p.put({ name: "view_b", columns: [{ name: "event", type: "string" }] });
			const response = await p.call("GET", `${VIEWS}?include_columns=${include}`);
			expect(response.status).toBe(200);
			expect(
				(response.body.views as Json[]).map((row) => (row.columns as Json[]).map((c) => c.name)),
			).toEqual(expected);
		},
	);

	it("test_list_rejects_invalid_include_columns", async () => {
		const response = await p.call("GET", `${VIEWS}?include_columns=sometimes`);
		expect(response.status).toBe(400);
		expect(response.body.attr).toBe("include_columns");
	});

	it("test_get_deleted_query", async () => {
		const view = p.put({ name: "deleted_view", deleted: true });
		expect((await p.call("GET", `${VIEWS}/${view.id}`)).status).toBe(404);
	});

	it.each([
		["24hour", "24hour"],
		["never", null],
	])("test_update_sync_frequency_writes_target_through [%s]", async (frequency, expected) => {
		const view = await made("event_view", Q100, { sync_frequency: "12hour" });
		const response = await p.call("PATCH", `${VIEWS}/${view.id}`, { sync_frequency: frequency });
		expect(response.status).toBe(200);
		expect(response.body.sync_frequency).toBe(expected);
		expect(p.views.view(view.id as string)?.sync_frequency).toBe(expected);
	});

	it.each([
		["retrieve_tiered", "6hour", "retrieve"],
		["list_tiered", "6hour", "list"],
		["retrieve_unscheduled", null, "retrieve"],
		["list_unscheduled", null, "list"],
	])("test_sync_frequency_read_prefers_the_node_target [%s]", async (_row, target, route) => {
		const view = await made("event_view", Q100, target ? { sync_frequency: target } : {});
		const read =
			route === "retrieve"
				? (await p.call("GET", `${VIEWS}/${view.id}`)).body
				: ((await p.call("GET", VIEWS)).body.views as Json[]).find((row) => row.id === view.id);
		expect(read?.sync_frequency).toBe(target);
	});

	it("test_create_applies_the_requested_sync_frequency", async () => {
		const view = await made("event_view", sql("select event from events LIMIT 100"), {
			sync_frequency: "6hour",
		});
		expect(view.sync_frequency).toBe("6hour");
		expect(p.views.view(view.id as string)?.sync_frequency).toBe("6hour");
	});

	it("test_explicit_null_sync_frequency_clears_the_target", async () => {
		const view = await made("event_view");
		expect((await p.call("PATCH", `${VIEWS}/${view.id}`, { sync_frequency: "6hour" })).status).toBe(
			200,
		);
		const cleared = await p.call("PATCH", `${VIEWS}/${view.id}`, { sync_frequency: null });
		expect(cleared.status).toBe(200);
		expect(cleared.body.sync_frequency).toBeNull();
		expect(p.views.view(view.id as string)?.sync_frequency).toBeNull();
	});

	it.each([
		["unknown", "every_fortnight"],
		["list", []],
		["dict", {}],
		["number", 5],
		["boolean", true],
	])("test_update_sync_frequency_rejects_invalid_value [%s]", async (_row, value) => {
		const view = await made("event_view");
		const response = await p.call("PATCH", `${VIEWS}/${view.id}`, { sync_frequency: value });
		expect(response.status).toBe(400);
		expect(response.body.attr).toBe("sync_frequency");
	});

	it("test_saved_query_doesnt_exist", async () => {
		const response = await p.call("POST", VIEWS, {
			name: "event_view",
			query: sql("select event as event from event_view LIMIT 100"),
		});
		expect(response.status).toBe(400);
		expect(String(response.body.detail)).toMatch(
			/^Invalid query: `event_view` is not a table here/,
		);
	});

	it.each([
		["same_name", "event_view"],
		["renamed", "event_view_renamed"],
	])("test_view_updated [%s]", async (_row, name) => {
		const view = await made("event_view");
		later(MINUTE);
		const response = await p.call("PATCH", `${VIEWS}/${view.id}`, {
			name,
			query: sql("select distinct_id as distinct_id from events LIMIT 100"),
			edited_history_id: view.latest_history_id,
		});
		expect(response.status, JSON.stringify(response.body)).toBe(200);
		expect(response.body.name).toBe(name);
		expect(Date.parse(response.body.updated_at as string)).toBeGreaterThan(
			Date.parse(view.created_at as string),
		);
		expect(response.body.columns).toEqual([{ name: "distinct_id", type: "string" }]);
	});

	it("test_nested_view", async () => {
		await made("event_view");
		await made("outer_event_view", sql("select event from event_view LIMIT 100", null));
	});

	const PARENT_SQL =
		"select e.event as event, p.properties as properties from events as e left join persons as p on e.person_id = p.id where e.event = 'login'";

	it("test_ancestors", async () => {
		const parent = await made("event_view", sql(PARENT_SQL));
		const child = await made("event_view_2", sql("select event as event from event_view", null));
		const of = async (id: unknown, body?: unknown) => {
			const response = await p.call("POST", `${VIEWS}/${id}/ancestors`, body);
			expect(response.status).toBe(200);
			return [...(response.body.ancestors as string[])].sort();
		};
		expect(await of(parent.id)).toEqual(["events", "persons"]);
		expect(await of(child.id)).toEqual([parent.id, "events", "persons"].sort());
		expect(await of(child.id, { level: 1 })).toEqual([parent.id]);
		expect(await of(child.id, { level: 2 })).toEqual([parent.id, "events", "persons"].sort());
		expect(await of(child.id, { level: 10 })).toEqual([parent.id, "events", "persons"].sort());
	});

	it.each([
		["ancestors", 0, "Ensure this value is greater than or equal to 1."],
		["ancestors", -1, "Ensure this value is greater than or equal to 1."],
		["ancestors", "all", "A valid integer is required."],
		["ancestors", 1.5, "A valid integer is required."],
		["ancestors", true, "A valid integer is required."],
		["descendants", 0, "Ensure this value is greater than or equal to 1."],
		["descendants", -1, "Ensure this value is greater than or equal to 1."],
		["descendants", "all", "A valid integer is required."],
		["descendants", 1.5, "A valid integer is required."],
		["descendants", true, "A valid integer is required."],
	])("test_lineage_refuses_a_level_it_cannot_walk [%s %s]", async (route, level, detail) => {
		const view = await made("event_view_level", sql("select event as event from events"));
		const response = await p.call("POST", `${VIEWS}/${view.id}/${route}`, { level });
		expect(response.status).toBe(400);
		expect(response.body).toMatchObject({ attr: "level", detail });
	});

	it("test_descendants", async () => {
		const parent = await made("event_view", sql(PARENT_SQL));
		const child = await made("event_view_2", sql("select event as event from event_view", null));
		const grandchild = await made(
			"event_view_3",
			sql("select event as event from event_view_2", null),
		);
		const of = async (id: unknown, body?: unknown) =>
			[
				...((await p.call("POST", `${VIEWS}/${id}/descendants`, body)).body
					.descendants as string[]),
			].sort();
		expect(await of(parent.id)).toEqual([child.id, grandchild.id].sort());
		expect(await of(parent.id, { level: 1 })).toEqual([child.id]);
		expect(await of(parent.id, { level: 2 })).toEqual([child.id, grandchild.id].sort());
		expect(await of(child.id)).toEqual([grandchild.id]);
		expect(await of(grandchild.id)).toEqual([]);
	});

	it("test_ancestors_identify_warehouse_and_cross_dag_nodes_by_id", async () => {
		const table = await p.synced("stripe_charges", [{ id: "ch_1", amount: 10 }]);
		const consumer = await made("consumer_view", sql("select id from stripe_charges", null));
		const response = await p.call("POST", `${VIEWS}/${consumer.id}/ancestors`);
		expect(response.status).toBe(200);
		expect(response.body.ancestors).toEqual([table.id]);
	});

	it("test_update_without_query_change_doesnt_call_get_columns", async () => {
		const view = await made("event_view");
		const before = described();
		const response = await p.call("PATCH", `${VIEWS}/${view.id}`, { name: "updated_event_view" });
		expect(response.status).toBe(200);
		expect(response.body.name).toBe("updated_event_view");
		expect(described()).toBe(before);
	});

	it("test_update_with_query_change_calls_get_columns", async () => {
		const view = await made("event_view");
		const before = described();
		const response = await p.call("PATCH", `${VIEWS}/${view.id}`, {
			query: sql("select event as event from events LIMIT 10"),
			edited_history_id: view.latest_history_id,
		});
		expect(response.status).toBe(200);
		expect(described()).toBe(before + 1);
	});

	it.each([
		["direct", "select * from event_view"],
		["through_another_view", "select * from intermediate_view"],
	])("test_update_rejects_query_cycle [%s]", async (row, query) => {
		const view = await made("event_view");
		if (row === "through_another_view") {
			await made("intermediate_view", sql("select * from event_view", null));
		}
		const response = await p.call("PATCH", `${VIEWS}/${view.id}`, {
			query: sql(query, null),
			edited_history_id: view.latest_history_id,
		});
		expect(response.status).toBe(400);
		expect(response.body.detail).toBe("Model contains a cycle");
		expect(p.views.view(view.id as string)?.query.query).toBe(Q100.query);
	});

	it("test_soft_update_with_query_change_skips_get_columns", async () => {
		const view = await made("event_view");
		const before = described();
		const response = await p.call("PATCH", `${VIEWS}/${view.id}`, {
			query: sql("select event as event from events LIMIT 10"),
			soft_update: true,
		});
		expect(response.status).toBe(200);
		expect(at(response.body, "query.query")).toBe("select event as event from events LIMIT 10");
		expect(described()).toBe(before);
	});

	it("test_update_refuses_saved_query_deleted_during_inference", async () => {
		const view = await made("event_view");
		p.hooks.beforeQuery = (query) => {
			if (!query.includes("__described")) return;
			const stored = p.views.view(view.id as string);
			if (stored) p.views.putView({ ...stored, deleted: true });
		};
		const response = await p.call("PATCH", `${VIEWS}/${view.id}`, {
			name: "renamed_event_view",
			query: sql("select event as event from events LIMIT 10"),
			edited_history_id: view.latest_history_id,
		});
		expect(response.status).toBe(404);
		expect(p.views.view(view.id as string)).toMatchObject({ deleted: true, name: "event_view" });
	});

	it("test_create_with_activity_log", async () => {
		const view = await made("event_view");
		expect(view.query).toMatchObject({ kind: "sql", query: Q100.query });
		const first = await p.call("PATCH", `${VIEWS}/${view.id}`, {
			query: sql("select event as event from events LIMIT 10"),
			edited_history_id: view.latest_history_id,
		});
		expect(first.status).toBe(200);
		const before = described();
		const stale = await p.call("PATCH", `${VIEWS}/${view.id}`, {
			query: sql("select event as event from events LIMIT 1"),
			edited_history_id: view.latest_history_id,
		});
		expect(stale.status).toBe(400);
		expect(stale.body.detail).toBe("The query was modified by someone else.");
		expect(described()).toBe(before);
	});

	it("test_create_with_existing_name", async () => {
		await p.synced("some_event_table", [{ id: "x" }]);
		const response = await p.call("POST", VIEWS, { name: "some_event_table", query: Q100 });
		expect(response.status).toBe(400);
		expect(response.body.detail).toBe(
			"A table or view with this name already exists. Choose a different name.",
		);
	});

	it("test_dependencies_no_dependencies", async () => {
		const view = await made("simple_view");
		const response = await p.call("GET", `${VIEWS}/${view.id}/dependencies`);
		expect(response.status).toBe(200);
		expect(response.body).toEqual({ upstream_count: 1, downstream_count: 0 });
	});

	it("test_dependencies_with_upstream_and_downstream", async () => {
		const parent = await made("parent_view");
		const child = await made(
			"child_view",
			sql("select event as event from parent_view LIMIT 50", null),
		);
		const grandchild = await made(
			"grandchild_view",
			sql("select event as event from child_view LIMIT 25", null),
		);
		const of = async (id: unknown) => (await p.call("GET", `${VIEWS}/${id}/dependencies`)).body;
		expect(await of(parent.id)).toEqual({ upstream_count: 1, downstream_count: 1 });
		expect(await of(child.id)).toEqual({ upstream_count: 1, downstream_count: 1 });
		expect(await of(grandchild.id)).toEqual({ upstream_count: 1, downstream_count: 0 });
	});

	it("test_run_history_no_runs", async () => {
		const view = await made("view_no_runs");
		const response = await p.call("GET", `${VIEWS}/${view.id}/run_history`);
		expect(response.status).toBe(200);
		expect(response.body).toEqual({ run_history: [] });
	});

	it("test_run_history_with_runs", async () => {
		const view = await made("materialized_view");
		for (let i = 0; i < 7; i++) {
			p.job(view.id as string, {
				status: i % 2 === 0 ? "Completed" : "Failed",
				last_run_at: NOW - i * HOUR,
			});
		}
		const response = await p.call("GET", `${VIEWS}/${view.id}/run_history`);
		expect(response.status).toBe(200);
		const history = response.body.run_history as Json[];
		expect(history.map((run) => run.status)).toEqual([
			"Completed",
			"Failed",
			"Completed",
			"Failed",
			"Completed",
		]);
		for (const run of history) expect(run.timestamp).not.toBeNull();
	});

	it("test_run_history_mixed_statuses", async () => {
		const view = await made("mixed_status_view");
		(["Completed", "Failed", "Running", "Cancelled"] as const).forEach((status, i) =>
			p.job(view.id as string, { status, last_run_at: NOW - i * HOUR }),
		);
		const history = (await p.call("GET", `${VIEWS}/${view.id}/run_history`)).body
			.run_history as Json[];
		expect(history.length).toBe(4);
		expect(history.map((run) => run.status)).toEqual(
			expect.arrayContaining(["Completed", "Failed", "Running", "Cancelled"]),
		);
	});

	it("test_retrieve_exposes_earliest_suspension_across_nodes", async () => {
		const view = p.put({
			name: "suspended_view",
			suspended: {
				at: Date.parse("2026-07-01T00:00:00Z"),
				reason: "first failure",
				job_id: "job-1",
				query_fingerprint: null,
			},
		});
		const response = await p.call("GET", `${VIEWS}/${view.id}`);
		expect(response.status).toBe(200);
		expect(response.body.suspended).toEqual({
			basin_sql: { at: "2026-07-01T00:00:00.000Z", reason: "first failure", job_id: "job-1" },
		});
	});

	it("test_resume_clears_suspension_for_every_node_of_the_query", async () => {
		const token = await p.issue(["warehouse_view:write"]);
		const view = p.put({
			name: "suspended_view",
			suspended: { at: NOW, reason: "boom", job_id: "j", query_fingerprint: null },
		});
		const response = await p.call("POST", `${VIEWS}/${view.id}/resume`, undefined, token);
		expect(response.status).toBe(200);
		expect(response.body).toEqual({ resumed: true });
		expect(p.views.view(view.id)?.suspended).toBeNull();
	});

	it("test_resume_schedules_clears_suspension_for_every_listed_query", async () => {
		const suspended = { at: NOW, reason: "boom", job_id: "j", query_fingerprint: null };
		const ids = [0, 1].map((i) => p.put({ name: `bulk_suspended_${i}`, suspended }).id);
		const response = await p.call("POST", `${VIEWS}/resume_schedules`, { view_ids: ids });
		expect(response.status).toBe(202);
		for (const id of ids) expect(p.views.view(id)?.suspended).toBeNull();
	});

	it("test_resume_schedules_skips_a_deleted_view", async () => {
		const view = p.put({
			name: "bulk_deleted",
			deleted: true,
			suspended: { at: NOW, reason: "boom", job_id: "j", query_fingerprint: null },
		});
		const response = await p.call("POST", `${VIEWS}/resume_schedules`, { view_ids: [view.id] });
		expect(response.status).toBe(202);
		expect(p.views.view(view.id)?.suspended).not.toBeNull();
	});

	it("test_resume_schedules_rejects_a_malformed_view_id", async () => {
		const response = await p.call("POST", `${VIEWS}/resume_schedules`, {
			view_ids: ["not-a-uuid"],
		});
		expect(response.status).toBe(400);
	});
});

describe.skipIf(!hasDuckDbIceberg())(
	"test_saved_query.py: name, body and description rules",
	() => {
		it.each(["system", "system.accounts"])(
			"TestSavedQueryNameValidation.test_reserves_system_namespace [%s]",
			async (name) => {
				const response = await p.call("POST", VIEWS, { name, query: Q100 });
				expect(response.body.detail).toBe(
					"The system namespace is reserved for built-in tables. Choose a different view name.",
				);
			},
		);

		it.each(["Event_View", "my view", "$view", "1view", "a..b", "a-b"])(
			"a name SQL does not read unquoted is refused [%s]",
			async (name) => {
				const response = await p.call("POST", VIEWS, { name, query: Q100 });
				expect(response.status).toBe(400);
				expect(response.body.detail).toBe(
					`${name} is not a valid view name. View names can only contain lower-case letters, numbers, '_' and '.', each part starting with a letter or '_'`,
				);
			},
		);

		it("a name starting `__` is refused: such names are this API's own", async () => {
			const response = await p.call("POST", VIEWS, { name: "__view_0", query: Q100 });
			expect(response.status).toBe(400);
			expect(response.body.detail).toBe(
				"__view_0 is not a valid view name. Names starting '__' are this API's own.",
			);
		});

		it("a refused delete names three readers, and counts the rest", async () => {
			const base = await made("base_view", sql("SELECT 1 AS a", null));
			for (const name of ["r1", "r2", "r3", "r4", "r5"]) {
				later();
				await made(name, sql("SELECT a FROM base_view", null));
			}
			const response = await p.call("DELETE", `${VIEWS}/${base.id}`);
			expect(response.status).toBe(400);
			expect(response.body.detail).toBe(
				"Can't delete base_view yet. These read from it: r1 (view), r2 (view), r3 (view), and 2 more. Update or delete them first.",
			);
		});

		it.each([
			["view_ids_omitted", {}, "This field is required."],
			["view_ids_empty", { view_ids: [] }, "This list may not be empty."],
			["view_id_not_a_uuid", { view_ids: ["not-a-uuid"] }, "Must be a valid UUID."],
			["body_is_a_list", [], "Invalid data. Expected a dictionary, but got list."],
		])("TestResumeSchedulesRequestBody.test_rejected_body [%s]", async (_row, body, detail) => {
			const response = await p.call("POST", `${VIEWS}/resume_schedules`, body);
			expect(response.status).toBe(400);
			expect(response.body.detail).toBe(detail);
		});

		const PERSONS = sql("SELECT 1 AS amount FROM persons", null);

		it("TestSavedQueryDescription.test_create_with_description_writes_user_edited_annotation_and_returns_it", async () => {
			const view = await made("revenue_view", PERSONS, {
				description: "Revenue per order, one row per order.",
			});
			expect(view.description).toBe("Revenue per order, one row per order.");
		});

		it("TestSavedQueryDescription.test_get_returns_view_description", async () => {
			const view = await made("revenue_view", PERSONS, { description: "What this view means." });
			const read = await p.call("GET", `${VIEWS}/${view.id}`);
			expect(read.status).toBe(200);
			expect(read.body.description).toBe("What this view means.");
		});

		it("TestSavedQueryDescription.test_update_description_only_upserts_and_is_returned", async () => {
			const view = await made("revenue_view", PERSONS);
			expect(view.description).toBeNull();
			const changed = await p.call("PATCH", `${VIEWS}/${view.id}`, {
				description: "Set via update.",
			});
			expect(changed.status).toBe(200);
			expect(changed.body.description).toBe("Set via update.");
			expect((await p.call("GET", `${VIEWS}/${view.id}`)).body.description).toBe("Set via update.");
		});

		it("TestSavedQueryDescription.test_update_empty_description_clears_it", async () => {
			const view = await made("revenue_view", PERSONS, { description: "Initial." });
			const changed = await p.call("PATCH", `${VIEWS}/${view.id}`, { description: "" });
			expect(changed.status).toBe(200);
			expect(changed.body.description).toBeNull();
		});

		it("TestSavedQueryDescription.test_update_without_description_leaves_it_untouched", async () => {
			const view = await made("revenue_view", PERSONS, { description: "Keep me." });
			const changed = await p.call("PATCH", `${VIEWS}/${view.id}`, { name: "renamed_view" });
			expect(changed.status).toBe(200);
			expect(changed.body.description).toBe("Keep me.");
		});

		it("TestSavedQueryDescription.test_list_includes_view_description", async () => {
			const view = await made("described_view", PERSONS, { description: "Listed description." });
			const row = ((await p.call("GET", VIEWS)).body.views as Json[]).find(
				(one) => one.id === view.id,
			);
			expect(row?.description).toBe("Listed description.");
		});
	},
);

describe.skipIf(!hasDuckDbIceberg())(
	"test_saved_query.py: TestSavedQueryStateComesFromTheServingRun",
	() => {
		const detail = async (id: string) => (await p.call("GET", `${VIEWS}/${id}`)).body;

		it("test_the_newest_run_reports_the_failure_the_frozen_columns_never_saw", async () => {
			const view = p.put({ name: "blank_columns" });
			p.job(view.id, {
				status: "Failed",
				error: "Query exceeded timeout limit",
				last_run_at: NOW - MINUTE,
			});
			expect(await detail(view.id)).toMatchObject({
				status: "Failed",
				latest_error: "Query exceeded timeout limit",
			});
		});

		it("test_a_view_that_recovered_stops_reporting_its_old_failure", async () => {
			const view = p.put({ name: "recovered" });
			p.job(view.id, {
				status: "Failed",
				error: "months ago, under v1",
				last_run_at: NOW - 90 * MINUTE,
			});
			p.job(view.id, { status: "Completed", last_run_at: NOW - 5 * MINUTE });
			expect(await detail(view.id)).toMatchObject({ status: "Completed", latest_error: null });
		});

		it("test_modified_survives_while_the_edit_is_newer_than_the_run", async () => {
			const view = p.put({ name: "edited_since", status: "Modified", updated_at: NOW });
			p.job(view.id, { status: "Completed", last_run_at: NOW - 10 * MINUTE });
			expect((await detail(view.id)).status).toBe("Modified");
		});

		it("test_modified_is_answered_by_a_run_that_happened_after_the_edit", async () => {
			const view = p.put({
				name: "materialized_since",
				status: "Modified",
				updated_at: NOW - MINUTE,
			});
			p.job(view.id, { status: "Completed", last_run_at: NOW });
			expect((await detail(view.id)).status).toBe("Completed");
		});

		it("test_modified_survives_when_the_view_has_never_run", async () => {
			const view = p.put({ name: "never_ran", status: "Modified" });
			expect((await detail(view.id)).status).toBe("Modified");
		});

		it("test_cancelled_survives_when_the_view_has_never_run", async () => {
			const view = p.put({ name: "cancelled_never_ran", status: "Cancelled" });
			expect((await detail(view.id)).status).toBe("Cancelled");
		});

		it("test_the_list_route_agrees_with_the_detail_route", async () => {
			const view = p.put({ name: "both_routes" });
			p.job(view.id, { status: "Completed", last_run_at: NOW - 2 * MINUTE });
			const one = await detail(view.id);
			const row = ((await p.call("GET", VIEWS)).body.views as Json[]).find((r) => r.id === view.id);
			expect(row).toMatchObject({ status: one.status, latest_error: one.latest_error });
			expect(row?.status).toBe("Completed");
		});
	},
);

describe.skipIf(!hasDuckDbIceberg())("test_saved_query_conflict_token.py", () => {
	const create = () => made("event_view", sql("select event from events limit 100"));
	const patchQuery = (id: unknown, query: string, token: unknown) =>
		p.call("PATCH", `${VIEWS}/${id}`, { query: sql(query), edited_history_id: token });

	it("test_create_returns_a_usable_token [immediate]", async () => {
		const view = await create();
		expect(view.latest_history_id).toBe(p.views.view(view.id as string)?.query_revision);
		expect(
			(await patchQuery(view.id, "select event from events limit 10", view.latest_history_id))
				.status,
		).toBe(200);
	});

	it("test_update_returns_the_new_head_not_the_one_sent [immediate]", async () => {
		const view = await create();
		const first = await patchQuery(
			view.id,
			"select event from events limit 10",
			view.latest_history_id,
		);
		expect(first.status).toBe(200);
		const head = first.body.latest_history_id;
		expect(head).not.toBe(view.latest_history_id);
		expect(head).toBe(p.views.view(view.id as string)?.query_revision);
		expect(
			(await patchQuery(view.id, "select event from events limit 5", view.latest_history_id))
				.status,
		).toBe(400);
		expect((await patchQuery(view.id, "select event from events limit 5", head)).status).toBe(200);
	});

	it("test_non_query_update_keeps_the_token [immediate]", async () => {
		const view = await create();
		const renamed = await p.call("PATCH", `${VIEWS}/${view.id}`, { description: "kept" });
		expect(renamed.status).toBe(200);
		expect(renamed.body.latest_history_id).toBe(view.latest_history_id);
		expect(
			(await patchQuery(view.id, "select event from events limit 10", view.latest_history_id))
				.status,
		).toBe(200);
	});

	it("test_saving_the_same_query_keeps_the_token", async () => {
		const view = await create();
		const same = await p.call("PATCH", `${VIEWS}/${view.id}`, {
			query: view.query,
			edited_history_id: view.latest_history_id,
		});
		expect(same.status).toBe(200);
		expect(same.body.latest_history_id).toBe(view.latest_history_id);
	});

	it.each([
		["uppercase", (token: string) => token.toUpperCase()],
		["unhyphenated", (token: string) => token.replaceAll("-", "")],
	])("test_token_is_accepted_in_any_uuid_spelling [%s]", async (_row, spell) => {
		const view = await create();
		const response = await patchQuery(
			view.id,
			"select event from events limit 10",
			spell(view.latest_history_id as string),
		);
		expect(response.status).toBe(200);
	});

	it("test_row_without_a_revision_accepts_any_token_once", async () => {
		const view = await create();
		const response = await patchQuery(view.id, "select event from events limit 5", null);
		expect(response.status).toBe(400);
		expect(response.body.detail).toBe("The query was modified by someone else.");
	});
});

describe.skipIf(!hasDuckDbIceberg())("test_saved_query_write_fields.py", () => {
	it("test_create_tolerates_an_edited_history_id", async () => {
		await made("event_view", sql("select event from events LIMIT 100"), {
			edited_history_id: crypto.randomUUID(),
		});
	});

	it("test_create_reports_a_discarded_dag_placement_only_when_asked_for [supplied]", async () => {
		const response = await p.call("POST", VIEWS, {
			name: "event_view",
			query: Q100,
			dag_id: crypto.randomUUID(),
		});
		expect(response.status).toBe(400);
		expect(response.body.attr).toBe("dag_id");
		expect((await p.call("GET", VIEWS)).body.count).toBe(0);
	});

	it("test_managed_dag_is_rejected [update]", async () => {
		const view = await made("event_view");
		const response = await p.call("PATCH", `${VIEWS}/${view.id}`, { dag_id: crypto.randomUUID() });
		expect(response.status).toBe(400);
		expect(response.body.attr).toBe("dag_id");
	});

	it("test_deleted_cannot_be_set_through_the_write_api", async () => {
		const view = await made("event_view");
		expect((await p.call("PATCH", `${VIEWS}/${view.id}`, { deleted: true })).status).toBe(200);
		expect(p.views.view(view.id as string)?.deleted).toBe(false);
		expect((await p.call("GET", `${VIEWS}/${view.id}`)).status).toBe(200);
	});

	it("test_create_does_not_upsert_a_deleted_view", async () => {
		const old = await made("event_view", sql("select event from events LIMIT 7"));
		expect((await p.call("DELETE", `${VIEWS}/${old.id}`)).status).toBe(204);
		const fresh = await made("event_view", Q100, { edited_history_id: old.latest_history_id });
		expect(fresh.id).not.toBe(old.id);
		expect(p.views.view(old.id as string)?.query.query).toBe("select event from events LIMIT 7");
		expect((await p.call("GET", `${VIEWS}/${old.id}`)).status).toBe(404);
	});
});

describe.skipIf(!hasDuckDbIceberg())("test_view.py: TestView", () => {
	it("test_create", async () => {
		const view = await made("event_view");
		expect(view.name).toBe("event_view");
		expect(view.columns).toEqual([{ name: "event", type: "string" }]);
	});

	it("test_view_doesnt_exist", async () => {
		const response = await p.call("POST", VIEWS, {
			name: "event_view",
			query: sql("select event as event from event_view LIMIT 100"),
		});
		expect(response.status).toBe(400);
	});

	it("test_view_updated", async () => {
		const view = await made("event_view");
		const response = await p.call("PATCH", `${VIEWS}/${view.id}`, {
			query: sql("select distinct_id as distinct_id from events LIMIT 100"),
			edited_history_id: view.latest_history_id,
		});
		expect(response.status).toBe(200);
		expect(response.body.name).toBe("event_view");
		expect(response.body.columns).toEqual([{ name: "distinct_id", type: "string" }]);
	});

	it("test_view_with_external_table", async () => {
		const table = await p.synced("whatever", [{ id: "1", a_column: "x" }]);
		const view = await made(
			"event_view",
			sql("select id as id, a_column as a_column from whatever LIMIT 100", null),
		);
		p.state.putTable({ ...table, deleted: true, deleted_at: Date.now() });
		const read = await p.call("GET", `${VIEWS}/${view.id}`);
		expect(read.status).toBe(200);
		// The view survives, its lineage marked: PostHog's `unresolved`.
		expect(read.body.lineage_issue).toEqual({ kind: "unresolved", detail: "whatever" });
	});
});

/** A view's node, as the node routes answer it. */
const nodeOf = async (id: unknown) => (await p.call("GET", `/v0/data_modeling_nodes/${id}`)).body;

describe.skipIf(!hasDuckDbIceberg())("test_saved_query_dag_sync_integration.py", () => {
	it("test_create_saved_query_syncs_to_dag", async () => {
		const view = await made("dag_sync_create_test", sql("SELECT 1 AS one FROM persons", null));
		expect(await nodeOf(view.id)).toMatchObject({ name: "dag_sync_create_test", type: "view" });
	});

	it("test_update_saved_query_syncs_to_dag", async () => {
		const view = await made("dag_sync_update_test", sql("SELECT 1 AS one FROM persons", null));
		const response = await p.call("PATCH", `${VIEWS}/${view.id}`, {
			name: "dag_sync_update_test_renamed",
			query: sql("SELECT 2 AS two FROM persons", null),
			edited_history_id: view.latest_history_id,
		});
		expect(response.status).toBe(200);
		expect((await nodeOf(view.id)).name).toBe("dag_sync_update_test_renamed");
	});

	it("test_delete_saved_query_removes_from_dag", async () => {
		const view = await made("dag_sync_delete_test", sql("SELECT 1 AS one FROM persons", null));
		expect((await nodeOf(view.id)).name).toBe("dag_sync_delete_test");
		expect((await p.call("DELETE", `${VIEWS}/${view.id}`)).status).toBe(204);
		expect((await p.call("GET", `/v0/data_modeling_nodes/${view.id}`)).status).toBe(404);
	});
});

describe.skipIf(!hasDuckDbIceberg())("test_saved_query_dag_sync.py and test_node.py", () => {
	const parentsOf = (id: unknown) => p.views.parents(id as string);

	it("TestSyncSavedQueryToDag.test_sync_creates_node_for_saved_query", async () => {
		const view = await made("test_view", sql("SELECT 1 AS one FROM persons", null));
		expect(await nodeOf(view.id)).toMatchObject({ id: view.id, name: "test_view", type: "view" });
	});

	it.each([
		["asked_for_it_and_has_a_table", true, true, "matview"],
		["asked_for_it_and_lost_its_table", true, false, "matview"],
		["never_asked_for_it", false, false, "view"],
	])(
		"TestSyncSavedQueryToDag.test_node_type_follows_the_request_to_materialize [%s]",
		async (row, materialized, table, type) => {
			const view = p.put({
				name: row,
				is_materialized: materialized,
				table: table
					? {
							namespace: "models",
							table: `${row}_tbl`,
							generation: 1,
							columns: [],
							rows: 0,
							bytes: 0,
							revision: "r",
							materialized_at: NOW,
						}
					: null,
			});
			expect((await nodeOf(view.id)).type).toBe(type);
		},
	);

	it("TestSyncSavedQueryToDag.test_sync_creates_table_node_for_posthog_source", async () => {
		const view = await made("test_view", sql("SELECT * FROM events"));
		expect(await nodeOf("posthog:events")).toMatchObject({
			name: "events",
			type: "table",
			origin: "posthog",
		});
		expect(parentsOf(view.id)).toEqual(["posthog:events"]);
	});

	it("TestSyncSavedQueryToDag.test_sync_refreshes_the_table_id_when_a_warehouse_table_is_recreated", async () => {
		const old = await p.synced("orders", [{ id: "o1" }]);
		await made("order_summary", sql("SELECT * FROM orders", null));
		expect((await nodeOf("table:orders")).warehouse_table_id).toBe(old.id);
		p.state.putTable({ ...old, deleted: true, deleted_at: Date.now() });
		const fresh = await p.synced("orders_2", [{ id: "o2" }], { name: "orders" });
		expect(await nodeOf("table:orders")).toMatchObject({
			origin: "warehouse",
			warehouse_table_id: fresh.id,
		});
	});

	it("TestSyncSavedQueryToDag.test_sync_creates_edges_for_multiple_dependencies", async () => {
		const view = await made(
			"test_view",
			sql("SELECT e.event, p.id FROM events e JOIN persons p ON e.person_id = p.id"),
		);
		expect(parentsOf(view.id)).toEqual(
			expect.arrayContaining(["posthog:events", "posthog:persons"]),
		);
	});

	it("TestSyncSavedQueryToDag.test_sync_updates_existing_node", async () => {
		const view = await made("test_view", sql("SELECT 1 AS one FROM persons", null));
		expect((await p.call("PATCH", `${VIEWS}/${view.id}`, { name: "updated_view" })).status).toBe(
			200,
		);
		expect(await nodeOf(view.id)).toMatchObject({ id: view.id, name: "updated_view" });
	});

	it("TestSyncSavedQueryToDag.test_sync_deletes_old_edges_when_dependencies_change", async () => {
		const view = await made("test_view", sql("SELECT * FROM events"));
		expect(parentsOf(view.id)).toEqual(["posthog:events"]);
		const changed = await p.call("PATCH", `${VIEWS}/${view.id}`, {
			query: sql("SELECT * FROM persons", null),
			edited_history_id: view.latest_history_id,
		});
		expect(changed.status).toBe(200);
		expect(parentsOf(view.id)).toEqual(["posthog:persons"]);
	});

	it("TestSyncSavedQueryToDag.test_a_failed_resolution_leaves_the_previous_edges_in_place", async () => {
		const view = await made("test_view", sql("SELECT * FROM events"));
		// The change fails as its columns are described: nothing of it is written.
		p.hooks.beforeQuery = (query) => {
			if (query.includes("__described")) throw new Error("postgres went away");
		};
		const response = await p.call("PATCH", `${VIEWS}/${view.id}`, {
			query: sql("SELECT e.event FROM events AS e LEFT JOIN persons AS p ON e.person_id = p.id"),
			edited_history_id: view.latest_history_id,
		});
		expect(response.status).toBe(400);
		expect(parentsOf(view.id)).toEqual(["posthog:events"]);
		expect(p.views.view(view.id as string)?.query.query).toBe("SELECT * FROM events");
	});

	it("TestSyncSavedQueryToDag.test_sync_creates_edge_to_other_saved_query", async () => {
		const upstream = await made("upstream_view", sql("SELECT * FROM events"));
		const downstream = await made("downstream_view", sql("SELECT * FROM upstream_view", null));
		expect(parentsOf(downstream.id)).toEqual([upstream.id]);
	});

	it("TestSyncSavedQueryToDag.test_sync_raises_on_cycle", async () => {
		const a = await made("view_a", sql("SELECT 1 AS one FROM persons", null));
		const b = await made("view_b", sql("SELECT * FROM view_a", null));
		const response = await p.call("PATCH", `${VIEWS}/${a.id}`, {
			query: sql("SELECT * FROM view_b", null),
			edited_history_id: a.latest_history_id,
		});
		expect(response.status).toBe(400);
		expect(response.body.detail).toBe("Model contains a cycle");
		expect(parentsOf(b.id)).toEqual([a.id]);
		expect(p.views.view(a.id as string)?.query.query).toBe("SELECT 1 AS one FROM persons");
	});

	it("TestSyncSavedQueryToDag.test_sync_failure_leaves_no_node_behind", async () => {
		const response = await p.call("POST", VIEWS, {
			name: "test_view",
			query: sql("select * from nonexistent_table", null),
		});
		expect(response.status).toBe(400);
		expect((await p.call("GET", "/v0/data_modeling_nodes")).body.count).toBe(0);
	});

	it.each([
		["empty", ""],
		["null", null],
	])(
		"TestSyncSavedQueryToDag.test_sync_raises_for_empty_or_null_query [%s]",
		async (_row, query) => {
			const response = await p.call("POST", VIEWS, {
				name: "test_view",
				query: { kind: "sql", query },
			});
			expect(response.status).toBe(400);
			expect(response.body.detail).toBe(
				'Query object must contain a non-empty "query" key with the SQL string.',
			);
		},
	);

	it.each([
		["unknown_table", "select * from nonexistent_table"],
		["unknown_alias", "select nonexistent_alias.* from events"],
	])("TestSyncSavedQueryToDag.test_sync_raises_for_query_errors [%s]", async (_row, query) => {
		const response = await p.call("POST", VIEWS, { name: "test_view", query: sql(query) });
		expect(response.status).toBe(400);
		expect((await p.call("GET", VIEWS)).body.count).toBe(0);
	});

	it("TestDeleteNodeFromDag.test_delete_removes_node", async () => {
		const view = await made("test_view", sql("SELECT 1 AS one FROM persons", null));
		expect((await p.call("GET", "/v0/data_modeling_nodes")).body.count).toBe(2);
		await p.call("DELETE", `${VIEWS}/${view.id}`);
		expect((await p.call("GET", "/v0/data_modeling_nodes")).body.count).toBe(0);
	});

	it("TestDeleteNodeFromDag.test_delete_cascades_to_edges", async () => {
		const view = await made("test_view", sql("SELECT * FROM events"));
		await p.call("DELETE", `${VIEWS}/${view.id}`);
		expect(parentsOf(view.id)).toEqual([]);
	});

	it("TestDeleteNodeFromDag.test_delete_raises_error_when_has_dependents", async () => {
		const upstream = await made("upstream_view", sql("SELECT * FROM events"));
		await made("downstream_view", sql("SELECT * FROM upstream_view", null));
		const response = await p.call("DELETE", `${VIEWS}/${upstream.id}`);
		expect(response.status).toBe(400);
		expect(response.body).toMatchObject({
			code: "has_dependents",
			detail:
				"Can't delete upstream_view yet. These read from it: downstream_view (view). Update or delete them first.",
			extra: { node_id: upstream.id },
		});
		expect((await p.call("GET", `${VIEWS}/${upstream.id}`)).status).toBe(200);
	});

	it("TestDeleteNodeFromDag.test_delete_succeeds_when_no_dependents", async () => {
		const view = await made("test_view", sql("SELECT 1 AS one FROM persons", null));
		expect((await p.call("DELETE", `${VIEWS}/${view.id}`)).status).toBe(204);
		expect((await p.call("GET", "/v0/data_modeling_nodes")).body.count).toBe(0);
	});

	it("TestGetDependents.test_get_dependents_returns_empty_when_no_dependents", async () => {
		const view = await made("upstream_view", sql("SELECT * FROM events"));
		expect(
			(await p.call("POST", `${VIEWS}/${view.id}/descendants`, { level: 1 })).body.descendants,
		).toEqual([]);
	});

	it("TestGetDependents.test_get_dependents_returns_immediate_dependents", async () => {
		const upstream = await made("upstream_view", sql("SELECT * FROM events"));
		await made("downstream1", sql("SELECT * FROM upstream_view", null));
		await made("downstream2", sql("SELECT * FROM upstream_view", null));
		const response = await p.call("DELETE", `${VIEWS}/${upstream.id}`);
		expect(response.body.detail).toBe(
			"Can't delete upstream_view yet. These read from it: downstream1 (view), downstream2 (view). Update or delete them first.",
		);
	});

	it("TestGetDependents.test_get_dependents_excludes_deleted_views", async () => {
		const upstream = await made("upstream_view", sql("SELECT * FROM events"));
		const downstream = await made("downstream_view", sql("SELECT * FROM upstream_view", null));
		expect((await p.call("DELETE", `${VIEWS}/${downstream.id}`)).status).toBe(204);
		expect((await p.call("DELETE", `${VIEWS}/${upstream.id}`)).status).toBe(204);
	});

	it("TestNodeNameSync.test_node_name_syncs_from_saved_query_on_save", async () => {
		const view = await made("original_name", sql("SELECT 1 AS one FROM persons", null));
		expect((await nodeOf(view.id)).name).toBe("original_name");
	});

	it("TestNodeNameSync.test_node_name_updates_when_saved_query_name_changes", async () => {
		const view = await made("original_name", sql("SELECT 1 AS one FROM persons", null));
		await p.call("PATCH", `${VIEWS}/${view.id}`, { name: "updated_name" });
		expect((await nodeOf(view.id)).name).toBe("updated_name");
	});

	it("a view another reads keeps its name (§5.37: PostHog renames, and its readers break)", async () => {
		const upstream = await made("upstream_view", sql("SELECT * FROM events"));
		await made("consumer_view", sql("SELECT * FROM upstream_view", null));
		const response = await p.call("PATCH", `${VIEWS}/${upstream.id}`, { name: "renamed_upstream" });
		expect(response.status).toBe(400);
		expect(response.body).toMatchObject({
			code: "has_dependents",
			detail:
				"Can't rename upstream_view yet. These read from it: consumer_view (view). Update or delete them first.",
		});
		expect(p.views.view(upstream.id as string)?.name).toBe("upstream_view");
	});
});

describe.skipIf(!hasDuckDbIceberg())("test_node_api.py: TestNodeViewSet", () => {
	/** PostHog's setUp: `test_view` reading `events`. */
	const base = () => made("test_view", sql("SELECT count(*) AS n FROM events"));
	const NODES = "/v0/data_modeling_nodes";

	it("test_list_nodes", async () => {
		await base();
		const response = await p.call("GET", NODES);
		expect(response.status).toBe(200);
		expect(response.body.count).toBe(2);
		expect(new Set((response.body.nodes as Json[]).map((node) => node.name))).toEqual(
			new Set(["events", "test_view"]),
		);
	});

	it("test_the_reported_error_belongs_to_the_run_that_reported_the_status", async () => {
		const view = await base();
		p.job(view.id as string, {
			status: "Failed",
			error: "Code: 241. Memory limit exceeded",
			last_run_at: NOW,
		});
		expect(await nodeOf(view.id)).toMatchObject({
			last_run_status: "Failed",
			last_run_error: "Code: 241. Memory limit exceeded",
		});
	});

	it("test_a_model_that_last_succeeded_reports_no_error", async () => {
		const view = await base();
		p.job(view.id as string, {
			status: "Failed",
			error: "an old failure",
			last_run_at: NOW - 2 * HOUR,
		});
		p.job(view.id as string, { status: "Completed", last_run_at: NOW });
		expect((await nodeOf(view.id)).last_run_error).toBeNull();
	});

	it("test_a_skipped_run_is_reported_over_the_stored_status", async () => {
		const view = await base();
		p.job(view.id as string, { status: "Completed", last_run_at: NOW - HOUR });
		p.job(view.id as string, { status: "Skipped", last_run_at: NOW });
		expect((await nodeOf(view.id)).last_run_status).toBe("Skipped");
	});

	it("test_last_run_at_reports_the_newest_success_not_a_failed_run", async () => {
		const view = await base();
		const succeeded = NOW - 3 * HOUR;
		p.job(view.id as string, { status: "Completed", last_run_at: succeeded });
		p.job(view.id as string, { status: "Failed", last_run_at: NOW });
		const node = await nodeOf(view.id);
		expect(node.last_run_status).toBe("Failed");
		expect(String(node.last_run_at).slice(0, 16)).toBe(
			new Date(succeeded).toISOString().slice(0, 16),
		);
	});

	it("test_legacy_last_run_at_is_used_only_without_job_history [failed_history]", async () => {
		const view = await base();
		p.job(view.id as string, { status: "Failed", last_run_at: NOW });
		expect((await nodeOf(view.id)).last_run_at).toBeNull();
	});

	it.each(["list", "retrieve"])(
		"test_nodes_report_status_from_the_latest_job [%s]",
		async (route) => {
			const view = await base();
			p.job(view.id as string, { status: "Completed", last_run_at: NOW - 2 * HOUR });
			p.job(view.id as string, { status: "Failed", last_run_at: NOW });
			const nodes =
				route === "list"
					? ((await p.call("GET", NODES)).body.nodes as Json[])
					: [await nodeOf(view.id), await nodeOf("posthog:events")];
			const byName = Object.fromEntries(nodes.map((node) => [node.name, node.last_run_status]));
			expect(byName).toEqual({ test_view: "Failed", events: null });
		},
	);

	it("test_list_nodes_filters_by_team", async () => {
		await base();
		const other = await viewsProject({ id: "other" });
		try {
			await other.synced("other_table", [{ id: 1 }]);
			const response = await other.call("POST", VIEWS, {
				name: "other_view",
				query: sql("SELECT id FROM other_table", null),
			});
			expect(response.status).toBe(201);
			expect((await p.call("GET", NODES)).body.count).toBe(2);
		} finally {
			other.done();
		}
	});

	it("test_get_node", async () => {
		const view = await base();
		expect(await nodeOf(view.id)).toMatchObject({ name: "test_view", type: "view" });
	});

	it.each(["warehouse", "posthog"])(
		"test_get_node_exposes_valid_table_identity [%s]",
		async (row) => {
			if (row === "warehouse") {
				const table = await p.synced("orders", [{ id: "o" }]);
				await made("reader", sql("SELECT id FROM orders", null));
				expect(await nodeOf("table:orders")).toMatchObject({
					origin: "warehouse",
					warehouse_table_id: table.id,
				});
			} else {
				await base();
				expect(await nodeOf("posthog:events")).toMatchObject({
					origin: "posthog",
					warehouse_table_id: null,
				});
			}
		},
	);

	it("test_get_node_includes_upstream_downstream_counts", async () => {
		const view = await base();
		expect(await nodeOf(view.id)).toMatchObject({ upstream_count: 0, downstream_count: 0 });
	});

	it.each([
		["target_first", "6hour"],
		["neither", null],
	])("test_node_sync_interval_reads_target_first [%s]", async (_row, target) => {
		const view = await made(
			"test_view",
			sql("SELECT count(*) AS n FROM events"),
			target ? { sync_frequency: target } : {},
		);
		expect((await nodeOf(view.id)).sync_interval).toBe(target);
	});

	it("test_run_requires_direction", async () => {
		const view = await base();
		const response = await p.call("POST", `${NODES}/${view.id}/run`, {});
		expect(response.status).toBe(400);
		expect(String(response.body.detail)).toContain("direction");
	});

	it("test_run_rejects_invalid_direction", async () => {
		const view = await base();
		expect((await p.call("POST", `${NODES}/${view.id}/run`, { direction: "invalid" })).status).toBe(
			400,
		);
	});

	it("test_run_rejects_table_nodes", async () => {
		await base();
		const response = await p.call("POST", `${NODES}/posthog:events/run`, { direction: "upstream" });
		expect(response.status).toBe(400);
		expect(String(response.body.detail).toLowerCase()).toContain("table");
	});

	it.each(["upstream", "downstream"])("test_run_%s_starts_workflow", async (direction) => {
		const view = await base();
		const response = await p.call("POST", `${NODES}/${view.id}/run`, { direction });
		expect(response.status).toBe(200);
		expect(response.body.node_ids).toContain(view.id);
		expect(p.started.length).toBe(1);
	});

	it("test_suspended_node_reports_its_state_and_can_be_resumed", async () => {
		const view = await base();
		const stored = p.views.view(view.id as string);
		p.views.putView({
			...(stored as NonNullable<typeof stored>),
			suspended: { at: NOW, reason: "boom", job_id: "j", query_fingerprint: null },
		});
		expect(at(await nodeOf(view.id), "suspended.basin_sql.reason")).toBe("boom");
		expect((await p.call("POST", `${VIEWS}/${view.id}/resume`)).body).toEqual({ resumed: true });
		expect((await nodeOf(view.id)).suspended).toEqual({});
	});

	it("test_run_resumes_every_node_it_was_asked_to_run", async () => {
		const view = await base();
		const downstream = await made("downstream_view", sql("SELECT n FROM test_view", null));
		for (const id of [view.id, downstream.id] as string[]) {
			const stored = p.views.view(id);
			p.views.putView({
				...(stored as NonNullable<typeof stored>),
				suspended: { at: NOW, reason: "boom", job_id: "j", query_fingerprint: null },
			});
		}
		const response = await p.call("POST", `${NODES}/${view.id}/run`, { direction: "downstream" });
		expect(response.status).toBe(200);
		for (const id of [view.id, downstream.id]) expect((await nodeOf(id)).suspended).toEqual({});
	});

	it("test_run_starts_the_execute_dag_workflow", async () => {
		const view = await base();
		const downstream = await made("downstream_view", sql("SELECT n FROM test_view", null));
		await p.call("POST", `${NODES}/${downstream.id}/run`, { direction: "upstream" });
		expect(p.started).toHaveLength(1);
		expect(new Set(p.started[0]?.nodes)).toEqual(new Set([view.id, downstream.id]));
	});

	it("test_lineage_returns_subgraph", async () => {
		const view = await base();
		const response = await p.call("GET", `${NODES}/lineage?node_id=${view.id}`);
		expect(response.status).toBe(200);
		expect((response.body.nodes as Json[]).map((node) => node.id)).toEqual(
			expect.arrayContaining([view.id, "posthog:events"]),
		);
		expect((response.body.edges as Json[]).map((edge) => edge.source_id)).toContain(
			"posthog:events",
		);
	});

	it("test_lineage_by_saved_query_id", async () => {
		const view = await base();
		const response = await p.call("GET", `${NODES}/lineage?saved_query_id=${view.id}`);
		expect(response.status).toBe(200);
		expect((response.body.nodes as Json[]).length).toBe(2);
	});

	it("test_lineage_requires_node_id_or_saved_query_id", async () => {
		expect((await p.call("GET", `${NODES}/lineage`)).status).toBe(400);
	});

	it("test_lineage_invalid_uuid_returns_400 [node_id]", async () => {
		const response = await p.call("GET", `${NODES}/lineage?node_id=not-a-uuid`);
		expect(response.status).toBe(400);
		expect(response.body.detail).toBe("Invalid UUID");
	});

	it("test_lineage_does_not_leak_other_teams_nodes [node_id]", async () => {
		const other = await viewsProject({ id: "other" });
		try {
			const view = await other.call("POST", VIEWS, {
				name: "other_view",
				query: sql("SELECT id FROM persons", null),
			});
			const response = await p.call("GET", `${NODES}/lineage?node_id=${view.body.id}`);
			expect(response.status).toBe(404);
			expect(response.body.detail).toBe("Node not found");
		} finally {
			other.done();
		}
	});

	it("test_lineage_multi_level", async () => {
		const view = await base();
		const b = await made("view_b", sql("SELECT n FROM test_view", null));
		const c = await made("view_c", sql("SELECT n FROM view_b", null));
		const ids = (
			(await p.call("GET", `${NODES}/lineage?node_id=${b.id}`)).body.nodes as Json[]
		).map((n) => n.id);
		expect(ids).toEqual(expect.arrayContaining(["posthog:events", view.id, b.id, c.id]));
	});

	it("test_lineage_no_dependencies", async () => {
		const standalone = await made("standalone", sql("SELECT 1 AS one FROM persons", null));
		const response = await p.call("GET", `${NODES}/lineage?node_id=${standalone.id}`);
		// Plovent's views all read a table: `SELECT 1` reads nothing, which SQL here refuses (§6.1).
		expect((response.body.nodes as Json[]).map((node) => node.id)).toEqual(
			expect.arrayContaining([standalone.id]),
		);
	});

	it("test_lineage_filters_by_team", async () => {
		const view = await base();
		const other = await viewsProject({ id: "other" });
		try {
			await other.synced("other_table", [{ id: 1 }]);
			const theirs = await other.call("POST", VIEWS, {
				name: "other_view",
				query: sql("SELECT id FROM other_table", null),
			});
			const ids = (
				(await p.call("GET", `${NODES}/lineage?node_id=${view.id}`)).body.nodes as Json[]
			).map((n) => n.id);
			expect(ids).not.toContain(theirs.body.id);
			expect(ids).not.toContain("table:other_table");
		} finally {
			other.done();
		}
	});

	it("TestMetricNodeAPI.test_list_reports_a_lineage_issue [unresolved]", async () => {
		const gone = await p.synced("gone", [{ id: 1 }]);
		const also = await p.synced("also_gone", [{ id: 1 }]);
		const view = await made(
			"reader",
			sql("SELECT g.id FROM gone g JOIN also_gone a ON g.id = a.id", null),
		);
		for (const table of [gone, also])
			p.state.putTable({ ...table, deleted: true, deleted_at: Date.now() });
		const node = ((await p.call("GET", NODES)).body.nodes as Json[]).find((n) => n.id === view.id);
		expect(node?.lineage_issue).toMatchObject({ kind: "unresolved", detail: "also_gone, gone" });
	});
});

describe.skipIf(!hasDuckDbIceberg())("views in SQL: test_view.py and test_database.py", () => {
	it("TestView.test_view_table_select: a view is its CTE in front of the query, its rows its own", async () => {
		await p.synced("aapl_stock", [
			{ date: "2024-01-02", open: 1.5, high: 2, low: 1, close: 1.75, volume: 100, openint: 0 },
		]);
		await made("aapl_stock_view", sql("SELECT * FROM aapl_stock", null));
		const response = await p.call("POST", "/v0/sql", {
			query: "SELECT * FROM aapl_stock_view LIMIT 10",
		});
		expect(response.status, JSON.stringify(response.body)).toBe(200);
		expect(at(response.body, "results.columns")).toEqual([
			"date",
			"open",
			"high",
			"low",
			"close",
			"volume",
			"openint",
		]);
		expect(String(at(response.body, "meta.sql"))).toMatch(/__view_0 AS \(\s*WITH aapl_stock AS/);
		expect(String(at(response.body, "meta.sql"))).toContain(
			"FROM __view_0 AS aapl_stock_view LIMIT",
		);
	});

	it("TestView.test_view_with_alias", async () => {
		await p.synced("aapl_stock", [{ date: "2024-01-02", open: 1.5 }]);
		await made("aapl_stock_view", sql("SELECT * FROM aapl_stock", null));
		const response = await p.call("POST", "/v0/sql", {
			query: "SELECT * FROM aapl_stock_view AS some_alias LIMIT 10",
		});
		expect(response.status).toBe(200);
		expect(String(at(response.body, "meta.sql"))).toContain("FROM __view_0 AS some_alias LIMIT");
		expect(at(response.body, "results.rows")).toEqual([["2024-01-02", 1.5]]);
	});

	it("TestDatabase.test_serialize_database_deleted_saved_query", async () => {
		const view = await made("deleted_saved_query");
		await p.call("DELETE", `${VIEWS}/${view.id}`);
		const schema = await p.call("GET", "/v0/schema");
		expect(JSON.stringify(schema.body)).not.toContain("deleted_saved_query");
		const read = await p.call("POST", "/v0/sql", { query: "SELECT * FROM deleted_saved_query" });
		expect(read.status).toBe(400);
	});

	it("TestDatabase.test_existing_saved_query_cannot_fill_denied_system_table_name", async () => {
		const refused = await p.call("POST", VIEWS, { name: "system.accounts", query: Q100 });
		expect(refused.status).toBe(400);
		// A view written straight in under that name is still no table SQL reads: a dotted name it does not know.
		p.put({ name: "system.accounts" });
		const read = await p.call("POST", "/v0/sql", { query: "SELECT * FROM system.accounts" });
		expect(read.status).toBe(200);
	});

	it("a view reads its own window, whatever the reader's", async () => {
		await made("logins", sql("SELECT count(*) AS n FROM events WHERE event = 'login'"));
		const response = await p.call("POST", "/v0/sql", {
			query: "SELECT n, (SELECT count(*) FROM events) AS mine FROM logins",
			window: { from: "2026-09-11", to: "2026-09-12" },
		});
		expect(response.status, JSON.stringify(response.body)).toBe(200);
		// The view counts September's login; the reader's window holds only the pageview.
		expect(at(response.body, "results.rows")).toEqual([[1, 1]]);
	});

	it("a view reading events keeps a window of its own", async () => {
		const response = await p.call("POST", VIEWS, {
			name: "no_window",
			query: { kind: "sql", query: "SELECT event FROM events" },
		});
		expect(response.status).toBe(400);
		expect(response.body).toMatchObject({ code: "missing_field", attr: "query.window" });
	});

	it("GET /v0/schema lists the project's views", async () => {
		await made("event_view");
		const schema = await p.call("GET", "/v0/schema");
		expect(schema.body.views).toEqual([
			{
				name: "event_view",
				description: "",
				materialized: false,
				columns: [{ name: "event", type: "string" }],
			},
		]);
	});

	it("an SQL endpoint reads a view, and follows its edits", async () => {
		// The endpoint's write compiles its query with the project's views: here, refused without one.
		const view = await made("event_view");
		const resolved = await p.call("POST", "/v0/sql", {
			query: "SELECT count(*) AS n FROM event_view",
		});
		expect(at(resolved.body, "results.rows")).toEqual([[2]]);
		await p.call("PATCH", `${VIEWS}/${view.id}`, {
			query: sql("select event as event from events where event = 'login'"),
			edited_history_id: view.latest_history_id,
		});
		const after = await p.call("POST", "/v0/sql", {
			query: "SELECT count(*) AS n FROM event_view",
		});
		expect(at(after.body, "results.rows")).toEqual([[1]]);
	});
});
