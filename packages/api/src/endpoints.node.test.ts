/**
 * Endpoints (API.md §5.36), held to PostHog's tests of them at
 * `938cae8f0d`, `products/endpoints/backend/tests/`: `test_endpoint.py`
 * (`TestEndpoint`'s create, change, delete, name, list, freshness and
 * last-run cases, `TestEndpointTags`, and one list case of
 * `TestEndpointListResilienceAndQueryCount`), `test_endpoint_versioning.py`,
 * `test_endpoint_execution.py`'s inline runs, `test_endpoint_psak_auth.py`'s
 * token cases, `test_endpoint_logs.py` and `test_openapi_spec.py`. Each test
 * is named after PostHog's, a parameterized one's rows as pytest names them.
 * They run over a project's real `LibraryDO` on `node:sqlite`, questions and
 * SQL answered by DuckDB, its clock moved by the test as PostHog's
 * `time_machine` moves its.
 *
 * Asserted as PostHog asserts, but where Plovent differs by design:
 * - HogQL is this API's SQL (§6): `{variables.x}` is `:x`, declared on the
 *   endpoint with its type and default, as there is no variable registry;
 *   `count()` is `count(*)`; a query reading `events` keeps a `window`, and
 *   `SELECT 1` reads one row of them. An insight query is a question (§11).
 * - A run's dates are its `window`, not `date_from` and `date_to`
 *   variables; `refresh` is `true` or `false`; `filters_override`,
 *   `query_override` and `client_query_id` are refused by name.
 * - Errors are this API's: `{type, code, detail, attr}` with
 *   `extra.execution_id`, never `{"error": …}`; a version not found is
 *   `extra.current_version`. An engine's refusal is 422 `engine_refused`,
 *   its failure 502 `engine_failed`, Basin SQL's throttling 429
 *   `throttled`, the token's hour 429 `hourly_budget`.
 * - A run's answer is `{"endpoint", "execution_id", "answer"}`, the answer
 *   `/v0/query`'s or `/v0/sql`'s; `meta.cached` is PostHog's `is_cached`.
 * - Successful runs are counted, by the hour, not logged; failed and
 *   refused ones are logged, in PostHog's words. Every token's runs stamp
 *   `last_executed_at`, exactly.
 * - A project secret API key is a token holding `endpoint:read`, which also
 *   reads endpoints' definitions (decision 6): `test_psak_blocked_on_non_run_actions`
 *   is not ported.
 * - `offset` is emulated: rows read to `offset + limit` and the first
 *   dropped, Basin SQL having no `OFFSET`.
 * - "Another team" is another project, its own object.
 *
 * Left out: materialization and its routes, `columns` and ClickHouse's
 * types, optional breakdown properties, the variable registry's ids,
 * `filters_override` honoured, breakdown sentinels, metrics and signals, the
 * activity log, analytics events, access control, query counts, query
 * tags, direct connections, and `last_execution_times` (folded into the
 * list's `last_executed_at`).
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import {
	LOCAL_CATALOG,
	type QueryEngine,
	QueryError,
	type QueryPlan,
	type QueryResult,
} from "@plovent/query";
import { type Made, madeEngine } from "@plovent/query/made";
import { useParser } from "@plovent/sql";
import { afterAll, describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { buildExecutionMessage, memoryEndpointCache } from "./endpoints.ts";
import { type Json, libraryProject, type ProjectOptions } from "./library.fixture.ts";

useParser(
	readFileSync(
		createRequire(import.meta.url).resolve(
			"@guanmingchiu/sqlparser-ts/wasm/sqlparser_rs_wasm_bg.wasm",
		),
	),
);

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const done of cleanups) done();
});

/** `TestEndpointExecution.setUp`'s events: `$pageview` and `$pageleave` a day, 1–10 January 2026. */
const EVENTS: Made[] = ["$pageview", "$pageleave"].flatMap((event) =>
	Array.from({ length: 10 }, (_, i) => ({
		person: "user1",
		event,
		at: `2026-01-${String(i + 1).padStart(2, "0")} 12:00:00`,
		properties: { $browser: (i + 1) % 2 === 0 ? "Chrome" : "Safari", $os: "Mac" },
	})),
);

const engines = new Map<Made[], QueryEngine>();
function engineOver(events: Made[]): QueryEngine {
	let engine = engines.get(events);
	if (!engine) {
		const made = madeEngine(events);
		cleanups.push(made.done);
		engine = made.engine;
		engines.set(events, engine);
	}
	return engine;
}

const LOCAL = { catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;

/** A project over its own `node:sqlite`, its runs answered by DuckDB, its location's cache in memory. */
function project(options: ProjectOptions = {}) {
	const sql = nodeSql();
	const p = libraryProject(sql, {
		engine: engineOver(EVENTS),
		build: LOCAL,
		at: "2026-01-11T12:00:00Z",
		endpointCache: memoryEndpointCache,
		...options,
	});
	return { ...p, sql };
}
type Project = ReturnType<typeof project>;

/** The window every SQL query here reads unless it says: the events' days. */
const WINDOW = { from: "2026-01-01", to: "2026-01-10" };

/** A HogQL query, as SQL here. */
const sqlQuery = (query: string, more: Json = {}): Json => ({
	kind: "sql",
	query,
	window: WINDOW,
	...more,
});

/** PostHog's `sample_hogql_query`, `SELECT count(1) FROM query_log`. */
const SAMPLE = sqlQuery("SELECT count(*) AS n FROM events");

/** `SELECT N AS alias`: one row, as here a query reads a table. */
const selectN = (n: number, alias = "v") => sqlQuery(`SELECT ${n} AS ${alias} FROM events LIMIT 1`);

/** PostHog's `TrendsQuery(series=[EventsNode(event="$pageview")])`. */
const TREND: Json = { kind: "trend", series: [{ event: "$pageview" }] };

/** A token, and its id: who `created_by` names. */
async function token(p: Project, scopes: string[]): Promise<{ id: string; token: string }> {
	const made = await p.call("POST", "/v0/tokens", { label: "test", scopes });
	expect(made.status, JSON.stringify(made.body)).toBe(201);
	return { id: made.body.id as string, token: made.body.token as string };
}

/**
 * PostHog's `create_endpoint_with_version`, written to the object's tables as
 * its ORM writes them: the endpoint, and one version numbered its current.
 */
function endpointRecord(
	p: Project,
	fields: {
		name: string;
		query: Json;
		description?: string;
		is_active?: boolean;
		data_freshness_seconds?: number;
		current_version?: number;
		created_by?: string;
	},
) {
	const query = fields.query.kind === "sql" ? fields.query : { v: 1, ...fields.query };
	const made = p.work.endpoints.create({
		name: fields.name,
		query,
		description: fields.description ?? "",
		is_active: fields.is_active ?? true,
		data_freshness_seconds: fields.data_freshness_seconds ?? 86400,
		max_bytes: null,
		derived_from_insight: null,
		tags: [],
		by: fields.created_by ?? "admin",
		now: p.now(),
	});
	if ("refused" in made) throw new Error(JSON.stringify(made.refused));
	const version = fields.current_version ?? 1;
	if (version !== 1) {
		p.sql.db
			.prepare("UPDATE endpoints SET current_version = ?, revision = revision + 1 WHERE id = ?")
			.run(version, made.endpoint.id);
		p.sql.db
			.prepare("UPDATE endpoint_versions SET version = ? WHERE endpoint = ?")
			.run(version, made.endpoint.id);
	}
	return made.endpoint;
}

/** A row of the object's, changed as PostHog's tests change a model, its copies elsewhere let go. */
function change(p: Project, statement: string, ...values: Array<string | number | null>) {
	p.sql.db.prepare(statement).run(...values);
	p.sql.db.prepare("UPDATE endpoints SET revision = revision + 1").run();
}

const create = (p: Project, body: Json, token?: string) =>
	p.call("POST", "/v0/endpoints", body, token);

const run = (p: Project, name: string, body: Json = {}, token?: string, query = "") =>
	p.call("POST", `/v0/endpoints/${name}/run${query}`, body, token);

const rowsOf = (body: Json) => ((body.answer as Json).results as { rows: unknown[][] }).rows;

const resultsOf = (body: Json) => (body.answer as Json).results as Json;

const metaOf = (body: Json) => (body.answer as Json).meta as Json;

/** A trend's total, every series'. */
const totalOf = (body: Json) =>
	((resultsOf(body).series as Array<{ total: number }>) ?? []).reduce(
		(n, series) => n + series.total,
		0,
	);

/** An engine standing in for Basin SQL, failing as it fails. */
function failing(status: number | null, message: string): QueryEngine {
	return {
		run: async (plan: QueryPlan): Promise<QueryResult> => {
			throw new QueryError(message, plan, status);
		},
	};
}

/** DuckDB, as Basin SQL refuses: its error a 400. */
function refusing(engine: QueryEngine): QueryEngine {
	return {
		run: async (plan) => {
			try {
				return await engine.run(plan);
			} catch (error) {
				throw new QueryError(error instanceof Error ? error.message : "refused", plan, 400);
			}
		},
	};
}

/** DuckDB, saying it read this many bytes a query, as Basin SQL says. */
function reading(engine: QueryEngine, bytes: number): QueryEngine {
	return { run: async (plan) => ({ ...(await engine.run(plan)), scanned_bytes: bytes }) };
}

/** An endpoint's hourly counts, its versions' and tokens' together. */
function usageOf(p: Project, name: string) {
	return p.sql.db
		.prepare(
			`SELECT sum(calls) AS calls, sum(cached) AS cached, sum(errors) AS errors FROM endpoint_usage
			 WHERE endpoint = (SELECT id FROM endpoints WHERE name = ? ORDER BY seq DESC LIMIT 1)`,
		)
		.get(name) as { calls: number | null; cached: number | null; errors: number | null };
}

/** An endpoint's log, as `GET …/logs` answers it. */
async function logsOf(p: Project, name: string, query = "") {
	const read = await p.call("GET", `/v0/endpoints/${name}/logs${query}`);
	expect(read.status, JSON.stringify(read.body)).toBe(200);
	return read.body.results as Json[];
}

describe.skipIf(!hasDuckDb())("test_endpoint.py: TestEndpoint", () => {
	it("test_create_hogql_endpoint", async () => {
		const p = project();
		const made = await create(p, {
			name: "test_query",
			description: "Test query description",
			query: SAMPLE,
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		expect(made.body.name).toBe("test_query");
		expect(made.body.query).toEqual(SAMPLE);
		expect(made.body.description).toBe("Test query description");
		expect(made.body.is_active).toBe(true);
		for (const field of ["id", "path", "created_at", "updated_at"])
			expect(made.body).toHaveProperty(field);
		expect(made.body.path).toBe("/v0/endpoints/test_query/run");
		expect(made.body.derived_from_insight).toBeNull();
		// Saved: its query on its version.
		const stored = p.work.endpoints.read("test_query");
		expect(stored?.version?.query).toEqual(SAMPLE);
		expect(stored?.endpoint.created_by).toBe("admin");
		expect(stored?.endpoint.derived_from_insight).toBeNull();
	});

	it("test_cannot_create_endpoint_with_invalid_sql", async () => {
		const p = project();
		const made = await create(p, {
			name: "test_query",
			description: "Test query description",
			query: sqlQuery("selet 100"),
		});
		expect(made.status).toBe(400);
		expect(made.body.type).toBe("validation_error");
	});

	it("test_cannot_create_endpoint_with_undefined_variable_placeholders", async () => {
		const p = project();
		const made = await create(p, {
			name: "test_query",
			query: sqlQuery("SELECT count(*) AS n FROM events WHERE event = :event_name"),
		});
		expect(made.status).toBe(400);
		expect(made.body.detail).toContain("event_name");
	});

	it("test_create_endpoint_with_defined_variable_placeholders", async () => {
		const p = project();
		const made = await create(p, {
			name: "test_query",
			query: sqlQuery("SELECT count(*) AS n FROM events WHERE event = :event_name", {
				variables: { event_name: { type: "string", default: "$pageview" } },
			}),
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
	});

	it("test_cannot_create_endpoint_with_partially_defined_variables", async () => {
		const p = project();
		const made = await create(p, {
			name: "test_query",
			query: sqlQuery(
				"SELECT count(*) AS n FROM events WHERE event = :event_name AND properties.os = :os",
				{ variables: { event_name: { type: "string", default: "$pageview" } } },
			),
		});
		expect(made.status).toBe(400);
		expect(made.body.detail).toContain("os");
		expect(made.body.detail).not.toContain("event_name");
	});

	it("test_cannot_update_endpoint_with_undefined_variable_placeholders", async () => {
		const p = project();
		await create(p, { name: "test_query", query: SAMPLE });
		const changed = await p.call("PATCH", "/v0/endpoints/test_query", {
			query: sqlQuery("SELECT count(*) AS n FROM events WHERE event = :event_name"),
		});
		expect(changed.status).toBe(400);
		expect(changed.body.detail).toContain("event_name");
	});

	it("test_update_endpoint_syncs_query_variables_from_placeholders", async () => {
		// PostHog syncs its stored variables to the placeholders from its registry: `browser`,
		// no longer used, dropped; `city`, newly used, added. With no registry, a declaration
		// the query does not use, or a placeholder not declared, is refused, saying which.
		const p = project();
		const made = await create(p, {
			name: "test_query",
			query: sqlQuery(
				"SELECT count(*) AS n FROM events WHERE event = :event_name AND properties.$browser = :browser",
				{
					variables: {
						event_name: { type: "string", default: "$identify" },
						browser: { type: "string", default: "Safari" },
					},
				},
			),
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const query =
			"SELECT count(*) AS n FROM events WHERE event = :event_name AND properties.$geoip_city_name = :city";
		const stale = await p.call("PATCH", "/v0/endpoints/test_query", {
			query: sqlQuery(query, {
				variables: {
					event_name: { type: "string", default: "$pageleave" },
					browser: { type: "string", default: "Firefox" },
					city: { type: "string", default: "Paris" },
				},
			}),
		});
		expect(stale.status).toBe(400);
		expect(stale.body).toMatchObject({ attr: "query.variables.browser" });
		const synced = await p.call("PATCH", "/v0/endpoints/test_query", {
			query: sqlQuery(query, {
				variables: {
					event_name: { type: "string", default: "$pageleave" },
					city: { type: "string", default: "Paris" },
				},
			}),
		});
		expect(synced.status, JSON.stringify(synced.body)).toBe(200);
		const variables = (synced.body.query as Json).variables as Record<string, Json>;
		expect(Object.keys(variables).sort()).toEqual(["city", "event_name"]);
		expect(variables.event_name?.default).toBe("$pageleave");
		expect(variables.city?.default).toBe("Paris");
	});

	it("test_create_insight_endpoint", async () => {
		const p = project();
		const made = await create(p, {
			name: "test_insight_query",
			description: "Test query description",
			query: { kind: "trend", series: [{ event: null }] },
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
	});

	it("test_update_endpoint", async () => {
		const p = project();
		endpointRecord(p, { name: "update_test", query: SAMPLE, description: "Original description" });
		const changed = await p.call("PATCH", "/v0/endpoints/update_test", {
			description: "Updated description",
			is_active: false,
			query: selectN(1),
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(changed.body.name).toBe("update_test");
		expect(changed.body.description).toBe("Updated description");
		expect(changed.body.is_active).toBe(false);
		expect(changed.body.query).toEqual(selectN(1));
		// Saved.
		const stored = p.work.endpoints.read("update_test");
		expect(stored?.version?.description).toBe("Updated description");
		expect(stored?.endpoint.is_active).toBe(false);
	});

	it("test_delete_endpoint", async () => {
		const p = project();
		endpointRecord(p, { name: "delete_test", query: SAMPLE });
		const deleted = await p.call("DELETE", "/v0/endpoints/delete_test");
		expect(deleted.status).toBe(204);
		// Kept, deleted softly.
		const row = p.sql.db
			.prepare("SELECT deleted, deleted_at FROM endpoints WHERE name = 'delete_test'")
			.get() as { deleted: number; deleted_at: number | null };
		expect(row.deleted).toBe(1);
		expect(row.deleted_at).not.toBeNull();
		// Not listed.
		const listed = await p.call("GET", "/v0/endpoints");
		expect(listed.status).toBe(200);
		expect((listed.body.endpoints as Json[]).map((one) => one.name)).not.toContain("delete_test");
		// Not read.
		expect((await p.call("GET", "/v0/endpoints/delete_test")).status).toBe(404);
	});

	it("test_create_endpoint_after_soft_delete_reuses_name", async () => {
		const p = project();
		endpointRecord(p, { name: "reusable_name", query: SAMPLE });
		expect((await p.call("DELETE", "/v0/endpoints/reusable_name")).status).toBe(204);
		const made = await create(p, { name: "reusable_name", query: SAMPLE });
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		expect(made.body.name).toBe("reusable_name");
	});

	it("test_soft_deleted_endpoint_not_runnable", async () => {
		const p = project();
		endpointRecord(p, { name: "run_deleted", query: SAMPLE });
		await p.call("DELETE", "/v0/endpoints/run_deleted");
		expect((await p.call("GET", "/v0/endpoints/run_deleted/run")).status).toBe(404);
	});

	it("test_invalid_query_name_validation", async () => {
		const p = project();
		const made = await create(p, { name: "invalid@name!", query: SAMPLE });
		expect(made.status).toBe(400);
		expect(made.body).toMatchObject({ attr: "name" });
	});

	it("test_missing_required_fields", async () => {
		const p = project();
		const noName = await create(p, { query: SAMPLE });
		expect(noName.status).toBe(400);
		expect(noName.body).toMatchObject({ attr: "name", detail: "This field is required." });
		const noQuery = await create(p, { name: "test_query" });
		expect(noQuery.status).toBe(400);
		expect(noQuery.body).toMatchObject({ attr: "query", detail: "This field is required." });
	});

	it("test_duplicate_name_in_team", async () => {
		const p = project();
		endpointRecord(p, { name: "duplicate_test", query: SAMPLE });
		const made = await create(p, { name: "duplicate_test", query: selectN(2) });
		expect(made.status).toBe(400);
		expect(made.body).toMatchObject({
			attr: "name",
			detail: "An endpoint with this name already exists for this team.",
		});
	});

	it("test_team_isolation", async () => {
		const p = project();
		const other = project({ id: "other" });
		endpointRecord(other, { name: "other_team_query", query: SAMPLE });
		expect((await p.call("GET", "/v0/endpoints/other_team_query/run")).status).toBe(404);
	});

	it("test_list_filter_by_is_active", async () => {
		const p = project();
		endpointRecord(p, { name: "active_query", query: SAMPLE, is_active: true });
		endpointRecord(p, { name: "inactive_query", query: SAMPLE, is_active: false });
		const active = await p.call("GET", "/v0/endpoints?is_active=true");
		expect(active.status).toBe(200);
		expect(active.body.endpoints).toEqual([
			expect.objectContaining({ name: "active_query", is_active: true }),
		]);
		const inactive = await p.call("GET", "/v0/endpoints?is_active=false");
		expect(inactive.body.endpoints).toEqual([
			expect.objectContaining({ name: "inactive_query", is_active: false }),
		]);
	});

	it("test_list_filter_by_created_by", async () => {
		const p = project();
		const other = await token(p, ["*"]);
		endpointRecord(p, { name: "query_by_user1", query: SAMPLE });
		endpointRecord(p, { name: "query_by_user2", query: SAMPLE, created_by: other.id });
		const first = await p.call("GET", "/v0/endpoints?created_by=admin");
		expect((first.body.endpoints as Json[]).map((one) => one.name)).toEqual(["query_by_user1"]);
		const second = await p.call("GET", `/v0/endpoints?created_by=${other.id}`);
		expect((second.body.endpoints as Json[]).map((one) => one.name)).toEqual(["query_by_user2"]);
	});

	it("test_list_filter_combined", async () => {
		const p = project();
		const other = await token(p, ["*"]);
		endpointRecord(p, { name: "active_query_user1", query: SAMPLE, is_active: true });
		endpointRecord(p, { name: "inactive_query_user1", query: SAMPLE, is_active: false });
		endpointRecord(p, {
			name: "active_query_user2",
			query: SAMPLE,
			is_active: true,
			created_by: other.id,
		});
		const listed = await p.call("GET", "/v0/endpoints?is_active=true&created_by=admin");
		expect(listed.body.endpoints).toEqual([
			expect.objectContaining({ name: "active_query_user1", is_active: true }),
		]);
	});

	it("test_list_no_filters", async () => {
		const p = project();
		endpointRecord(p, { name: "query1", query: SAMPLE, is_active: true });
		endpointRecord(p, { name: "query2", query: SAMPLE, is_active: false });
		const listed = await p.call("GET", "/v0/endpoints");
		expect(listed.status).toBe(200);
		expect(new Set((listed.body.endpoints as Json[]).map((one) => one.name))).toEqual(
			new Set(["query1", "query2"]),
		);
	});

	it("test_create_endpoint_with_comprehensive_trends_query", async () => {
		const p = project();
		const question: Json = {
			kind: "trend",
			series: [
				{
					event: "$pageview",
					label: "Page Views",
					math: "total",
					filters: [
						{ key: "$current_url", operator: "icontains", type: "event", value: "posthog.com" },
					],
				},
				{ event: "$autocapture", label: "Autocapture Events", math: "dau" },
			],
			window: { from: "2025-01-01", to: "2025-01-31" },
			interval: "week",
			breakdowns: [{ type: "event", property: "$geoip_country_code" }],
			breakdown_limit: 10,
			breakdown_hide_other: false,
			compare: true,
			compare_to: "-1m",
			formulas: [{ formula: "A + B" }],
			filters: [
				{
					key: "$browser",
					operator: "exact",
					type: "event",
					value: ["Chrome", "Firefox", "Safari"],
				},
				{ key: "email", operator: "is_set", type: "person" },
			],
			filter_test_accounts: true,
		};
		const made = await create(p, {
			name: "comprehensive_trends_test",
			description: "A comprehensive trends query with many fields populated",
			query: question,
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		expect(made.body.name).toBe("comprehensive_trends_test");
		expect(made.body.description).toBe("A comprehensive trends query with many fields populated");
		expect(made.body.is_active).toBe(true);
		const saved = made.body.query as Json;
		expect(saved.kind).toBe("trend");
		expect(saved.interval).toBe("week");
		expect(saved.series).toHaveLength(2);
		expect((saved.series as Json[])[0]).toMatchObject({ event: "$pageview", label: "Page Views" });
		expect(saved.window).toEqual({ from: "2025-01-01", to: "2025-01-31" });
		expect(saved.breakdowns).toEqual([{ type: "event", property: "$geoip_country_code" }]);
		expect(saved.breakdown_limit).toBe(10);
		expect(saved.compare).toBe(true);
		expect(saved.compare_to).toBe("-1m");
		expect(saved.formulas).toEqual([{ formula: "A + B" }]);
		expect(saved.filters).toHaveLength(2);
		expect((saved.filters as Json[])[0]).toMatchObject({
			key: "$browser",
			value: ["Chrome", "Firefox", "Safari"],
		});
		expect(saved.filter_test_accounts).toBe(true);
		const stored = p.work.endpoints.read("comprehensive_trends_test");
		expect(stored?.endpoint.created_by).toBe("admin");
		expect(stored?.version?.query.kind).toBe("trend");
	});

	it("test_get_last_execution_times_after_endpoint_execution", async () => {
		// Folded into the list: each endpoint's `last_executed_at`, stamped by any token's run.
		const p = project();
		endpointRecord(p, { name: "test_query_1", query: selectN(1) });
		endpointRecord(p, { name: "test_query_2", query: selectN(2) });
		const key = await token(p, ["endpoint:read"]);
		expect(
			(await p.call("GET", "/v0/endpoints/test_query_1/run", undefined, key.token)).status,
		).toBe(200);
		expect(
			(await p.call("GET", "/v0/endpoints/test_query_2/run", undefined, key.token)).status,
		).toBe(200);
		const listed = await p.call("GET", "/v0/endpoints");
		const stamps = Object.fromEntries(
			(listed.body.endpoints as Json[]).map((one) => [one.name, one.last_executed_at]),
		);
		expect(stamps).toEqual({
			test_query_1: "2026-01-11T12:00:00Z",
			test_query_2: "2026-01-11T12:00:00Z",
		});
		const versions = await p.call("GET", "/v0/endpoints/test_query_1/versions");
		expect((versions.body.versions as Json[])[0]?.last_executed_at).toBe("2026-01-11T12:00:00Z");
	});

	it("test_api_key_run_that_times_out_still_stamps_last_executed_at", async () => {
		const p = project({ engine: failing(504, "the query timed out") });
		endpointRecord(p, { name: "slow_query", query: selectN(1) });
		const key = await token(p, ["endpoint:read"]);
		const ran = await p.call("GET", "/v0/endpoints/slow_query/run", undefined, key.token);
		expect(ran.status).toBe(502);
		expect(ran.body).toMatchObject({ code: "engine_failed" });
		const stored = p.work.endpoints.read("slow_query");
		expect(stored?.endpoint.last_executed_at).not.toBeNull();
		expect(stored?.version?.last_executed_at).not.toBeNull();
	});

	it("test_last_execution_times_is_endpoint_level_only", async () => {
		const p = project();
		endpointRecord(p, { name: "test_query_versions", query: selectN(1), current_version: 2 });
		change(
			p,
			"UPDATE endpoints SET last_executed_at = ? WHERE name = 'test_query_versions'",
			Date.parse("2026-05-02T12:00:00Z"),
		);
		change(
			p,
			"UPDATE endpoint_versions SET last_executed_at = ? WHERE version = 2",
			Date.parse("2026-05-09T12:00:00Z"),
		);
		const listed = await p.call("GET", "/v0/endpoints");
		expect(
			(listed.body.endpoints as Json[]).map((one) => [one.name, one.last_executed_at]),
		).toEqual([["test_query_versions", "2026-05-02T12:00:00Z"]]);
	});

	it("test_versions_endpoint_reports_per_version_last_executed_at", async () => {
		const p = project();
		endpointRecord(p, { name: "v_test", query: selectN(1) });
		change(
			p,
			"UPDATE endpoints SET last_executed_at = ? WHERE name = 'v_test'",
			Date.parse("2026-05-02T12:00:00Z"),
		);
		change(
			p,
			"UPDATE endpoint_versions SET last_executed_at = ?",
			Date.parse("2026-05-09T12:00:00Z"),
		);
		const versions = await p.call("GET", "/v0/endpoints/v_test/versions");
		expect(versions.status).toBe(200);
		const rows = versions.body.versions as Json[];
		expect(rows).toHaveLength(1);
		expect(rows[0]?.last_executed_at).toBe("2026-05-09T12:00:00Z");
	});

	it("test_get_last_execution_times_of_endpoint_not_executed", async () => {
		const p = project();
		endpointRecord(p, { name: "test_query_1", query: selectN(1) });
		const listed = await p.call("GET", "/v0/endpoints");
		expect((listed.body.endpoints as Json[])[0]?.last_executed_at).toBeNull();
	});

	it.each([
		["valid_900s", 900, 201, null],
		["valid_3600s", 3600, 201, null],
		["valid_86400s", 86400, 201, null],
		["valid_604800s", 604800, 201, null],
		["invalid_off_bucket_3000s", 3000, 400, "must be one of"],
		["invalid_too_small_60s", 60, 400, "must be one of"],
		["invalid_too_large_604801s", 604801, 400, "must be one of"],
		["null_uses_default", null, 201, null],
	] as const)("test_data_freshness_validation_%s", async (name, freshness, status, text) => {
		const p = project();
		const made = await create(p, {
			name: `freshness_test_${name}`,
			query: SAMPLE,
			data_freshness_seconds: freshness,
		});
		expect(made.status).toBe(status);
		if (status === 201) expect(made.body.data_freshness_seconds).toBe(freshness ?? 86400);
		else expect(JSON.stringify(made.body)).toContain(text as string);
	});

	it.each([
		["hogql_1h", sqlQuery("SELECT 1 AS result FROM events LIMIT 1"), 3600, 50, 70],
		[
			"trends_6h",
			{
				kind: "trend",
				series: [{ event: "$pageview", math: "total" }],
				window: { from: "-7d" },
				interval: "day",
			},
			21600,
			300,
			370,
		],
	] as const)(
		"test_custom_data_freshness_behavior_%s",
		async (name, query, freshness, within, past) => {
			const p = project({ at: "2025-01-01T12:00:00Z" });
			endpointRecord(p, {
				name: `custom_freshness_${name}`,
				query: query as Json,
				data_freshness_seconds: freshness,
			});
			const path = `custom_freshness_${name}`;
			// First: computed.
			const first = await run(p, path, { debug: true });
			expect(first.status, JSON.stringify(first.body)).toBe(200);
			expect(metaOf(first.body)).toHaveProperty("computed_at");
			const computed = metaOf(first.body).computed_at;
			// Again at once: the endpoint's cache.
			const again = await run(p, path, { debug: true });
			expect(metaOf(again.body)).toMatchObject({ cached: true, computed_at: computed });
			// Still within its freshness.
			p.travel(new Date(Date.parse("2025-01-01T12:00:00Z") + within * 60_000).toISOString());
			const inside = await p.call("GET", `/v0/endpoints/${path}/run`);
			expect(inside.status).toBe(200);
			expect(metaOf(inside.body).cached, `still cached at ${within} minutes`).toBe(true);
			// Past it: asked again.
			p.travel(new Date(Date.parse("2025-01-01T12:00:00Z") + past * 60_000).toISOString());
			const outside = await p.call("GET", `/v0/endpoints/${path}/run`);
			expect(outside.status).toBe(200);
			expect(metaOf(outside.body).cached, `asked again after ${past} minutes`).toBe(false);
		},
	);

	it("test_default_data_freshness", async () => {
		const p = project({ at: "2025-01-01T12:00:00Z" });
		endpointRecord(p, { name: "default_freshness", query: selectN(2, "result") });
		const first = await p.call("GET", "/v0/endpoints/default_freshness/run");
		expect(first.status).toBe(200);
		const computed = metaOf(first.body).computed_at;
		// Five minutes on: the default is a day.
		p.travel("2025-01-01T12:05:00Z");
		const later = await p.call("GET", "/v0/endpoints/default_freshness/run");
		expect(later.status).toBe(200);
		expect(metaOf(later.body)).toMatchObject({ cached: true, computed_at: computed });
	});

	it("test_update_data_freshness_seconds", async () => {
		const p = project();
		endpointRecord(p, {
			name: "update_freshness_test",
			query: SAMPLE,
			data_freshness_seconds: 3600,
		});
		const changed = await p.call("PATCH", "/v0/endpoints/update_freshness_test", {
			data_freshness_seconds: 21600,
		});
		expect(changed.status).toBe(200);
		expect(changed.body.data_freshness_seconds).toBe(21600);
		expect(p.work.endpoints.read("update_freshness_test")?.version?.data_freshness_seconds).toBe(
			21600,
		);
	});

	it("test_create_endpoint_with_insight_reference", async () => {
		const p = project();
		const made = await create(p, {
			name: "test_with_insight",
			description: "Endpoint created from insight",
			query: SAMPLE,
			derived_from_insight: "abc123xyz",
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		expect(made.body.name).toBe("test_with_insight");
		expect(made.body.derived_from_insight).toBe("abc123xyz");
		expect(p.work.endpoints.read("test_with_insight")?.endpoint.derived_from_insight).toBe(
			"abc123xyz",
		);
	});
});

describe.skipIf(!hasDuckDb())("test_endpoint.py: TestEndpointTags", () => {
	const SELECT_1 = selectN(1);
	async function made(p: Project, name: string, more: Json = {}) {
		const answer = await create(p, { name, query: SELECT_1, ...more });
		expect(answer.status, JSON.stringify(answer.body)).toBe(201);
		return answer.body;
	}

	it("test_create_with_tags", async () => {
		const p = project();
		expect((await made(p, "ep_create_tags", { tags: ["alpha", "beta"] })).tags).toEqual([
			"alpha",
			"beta",
		]);
	});

	it("test_create_without_tags_returns_empty_list", async () => {
		const p = project();
		expect((await made(p, "ep_no_tags")).tags).toEqual([]);
	});

	it("test_patch_replaces_tags", async () => {
		const p = project();
		await made(p, "ep_patch", { tags: ["alpha", "beta"] });
		const changed = await p.call("PATCH", "/v0/endpoints/ep_patch", { tags: ["gamma"] });
		expect(changed.status).toBe(200);
		expect(changed.body.tags).toEqual(["gamma"]);
	});

	it("test_patch_with_empty_list_clears_tags", async () => {
		const p = project();
		await made(p, "ep_clear", { tags: ["alpha"] });
		const changed = await p.call("PATCH", "/v0/endpoints/ep_clear", { tags: [] });
		expect(changed.status).toBe(200);
		expect(changed.body.tags).toEqual([]);
	});

	it("test_patch_without_tags_field_keeps_tags", async () => {
		const p = project();
		await made(p, "ep_keep", { tags: ["alpha"] });
		const changed = await p.call("PATCH", "/v0/endpoints/ep_keep", { description: "updated" });
		expect(changed.status).toBe(200);
		expect(changed.body.tags).toEqual(["alpha"]);
	});

	it("test_retrieve_returns_tags", async () => {
		const p = project();
		await made(p, "ep_get", { tags: ["alpha"] });
		const read = await p.call("GET", "/v0/endpoints/ep_get");
		expect(read.status).toBe(200);
		expect(read.body.tags).toEqual(["alpha"]);
	});

	it("test_list_returns_tags", async () => {
		const p = project();
		await made(p, "ep_list_1", { tags: ["alpha"] });
		await made(p, "ep_list_2", { tags: ["beta", "gamma"] });
		const listed = await p.call("GET", "/v0/endpoints");
		expect(
			Object.fromEntries((listed.body.endpoints as Json[]).map((one) => [one.name, one.tags])),
		).toEqual({ ep_list_1: ["alpha"], ep_list_2: ["beta", "gamma"] });
	});

	it("test_tags_not_a_list_returns_400", async () => {
		const p = project();
		const answer = await create(p, { name: "ep_bad", query: SELECT_1, tags: "not-a-list" });
		expect(answer.status).toBe(400);
	});

	it("test_tags_are_scoped_per_team", async () => {
		const p = project();
		const other = project({ id: "other" });
		await made(other, "theirs", { tags: ["alpha"] });
		await made(p, "ep_scope", { tags: ["alpha"] });
		expect((await p.call("GET", "/v0/endpoints/ep_scope")).body.tags).toEqual(["alpha"]);
		expect((await other.call("GET", "/v0/endpoints/theirs")).body.tags).toEqual(["alpha"]);
		expect((await p.call("GET", "/v0/endpoints")).body.endpoints).toHaveLength(1);
	});
});

describe.skipIf(!hasDuckDb())("test_endpoint.py: TestEndpointListResilienceAndQueryCount", () => {
	it("test_list_reports_the_latest_version_and_the_full_history_count", async () => {
		const p = project();
		endpointRecord(p, { name: "versioned", query: selectN(1) });
		for (const i of [2, 3]) await p.call("PATCH", "/v0/endpoints/versioned", { query: selectN(i) });
		const listed = await p.call("GET", "/v0/endpoints");
		expect(listed.status).toBe(200);
		const result = (listed.body.endpoints as Json[])[0] as Json;
		expect(result.current_version).toBe(3);
		expect(result.versions_count).toBe(3);
		expect((result.query as Json).query).toBe("SELECT 3 AS v FROM events LIMIT 1");
	});
});

describe.skipIf(!hasDuckDb())("test_endpoint_versioning.py: TestEndpointVersioning", () => {
	it("test_create_endpoint_creates_version_1", async () => {
		const p = project();
		const made = await create(p, { name: "test_endpoint", query: SAMPLE });
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		expect(made.body.current_version).toBe(1);
		expect(made.body.versions_count).toBe(1);
		const stored = p.work.endpoints.versions("test_endpoint", 100, 0);
		expect(stored?.endpoint.current_version).toBe(1);
		expect(stored?.versions).toHaveLength(1);
		const version = stored?.versions[0];
		expect(version?.version).toBe(1);
		expect(version?.query.kind).toBe("sql");
		expect(version?.query.query).toBe(SAMPLE.query);
		expect(version?.created_by).toBe("admin");
	});

	it("test_update_query_creates_new_version", async () => {
		const p = project();
		endpointRecord(p, { name: "version_test", query: selectN(1) });
		const changed = await p.call("PATCH", "/v0/endpoints/version_test", { query: selectN(2) });
		expect(changed.status).toBe(200);
		expect(changed.body.current_version).toBe(2);
		expect(changed.body.versions_count).toBe(2);
		expect(p.work.endpoints.read("version_test", 2)?.version?.query.query).toBe(
			"SELECT 2 AS v FROM events LIMIT 1",
		);
		expect(p.work.endpoints.read("version_test", 1)?.version?.query.query).toBe(
			"SELECT 1 AS v FROM events LIMIT 1",
		);
	});

	it("test_update_metadata_does_not_create_version", async () => {
		const p = project();
		endpointRecord(p, { name: "metadata_test", query: SAMPLE });
		const changed = await p.call("PATCH", "/v0/endpoints/metadata_test", {
			description: "New description",
			is_active: false,
		});
		expect(changed.status).toBe(200);
		expect(changed.body.current_version).toBe(1);
		expect(changed.body.versions_count).toBe(1);
	});

	it("test_update_identical_query_does_not_create_version", async () => {
		const p = project();
		const query = selectN(1);
		expect((await create(p, { name: "duplicate_test", query })).status).toBe(201);
		// The same query, its keys in another order: compared as JSON with its keys sorted.
		const reordered = Object.fromEntries(Object.entries(query).reverse());
		const changed = await p.call("PATCH", "/v0/endpoints/duplicate_test", { query: reordered });
		expect(changed.status).toBe(200);
		expect(changed.body.current_version).toBe(1);
		expect(changed.body.versions_count).toBe(1);
	});

	it("test_run_latest_version_by_default", async () => {
		const p = project();
		endpointRecord(p, { name: "run_test", query: selectN(1, "v1") });
		await p.call("PATCH", "/v0/endpoints/run_test", { query: selectN(2, "v2") });
		const ran = await run(p, "run_test");
		expect(ran.status, JSON.stringify(ran.body)).toBe(200);
		expect((ran.body.endpoint as Json).version).toBe(2);
		expect(ran.body.endpoint).toHaveProperty("version_created_at");
	});

	it("test_run_specific_version", async () => {
		const p = project();
		endpointRecord(p, { name: "run_v1_test", query: selectN(1, "v1") });
		await p.call("PATCH", "/v0/endpoints/run_v1_test", { query: selectN(2, "v2") });
		const ran = await run(p, "run_v1_test", {}, undefined, "?version=1");
		expect(ran.status, JSON.stringify(ran.body)).toBe(200);
		expect((ran.body.endpoint as Json).version).toBe(1);
		expect(resultsOf(ran.body).columns).toEqual(["v1"]);
	});

	it("test_run_nonexistent_version_returns_404", async () => {
		const p = project();
		endpointRecord(p, { name: "404_test", query: SAMPLE });
		const ran = await p.call("POST", "/v0/endpoints/404_test/run?version=999");
		expect(ran.status).toBe(404);
		expect(ran.body.detail).toContain("Version 999 not found");
		expect((ran.body.extra as Json).current_version).toBe(1);
	});

	it("test_run_invalid_version_returns_400", async () => {
		const p = project();
		endpointRecord(p, { name: "invalid_version_test", query: SAMPLE });
		const ran = await p.call("GET", "/v0/endpoints/invalid_version_test/run?version=abc");
		expect(ran.status).toBe(400);
		expect(JSON.stringify(ran.body)).toContain("Invalid version parameter");
	});

	it("test_list_versions", async () => {
		const p = project();
		endpointRecord(p, { name: "list_versions_test", query: selectN(1) });
		for (const i of [2, 3])
			await p.call("PATCH", "/v0/endpoints/list_versions_test", { query: selectN(i) });
		const listed = await p.call("GET", "/v0/endpoints/list_versions_test/versions");
		expect(listed.status).toBe(200);
		expect((listed.body.versions as Json[]).map((one) => one.version)).toEqual([3, 2, 1]);
	});

	it("test_get_version_detail", async () => {
		const p = project();
		endpointRecord(p, { name: "version_detail_test", query: selectN(1) });
		const read = await p.call("GET", "/v0/endpoints/version_detail_test?version=1");
		expect(read.status).toBe(200);
		expect(read.body.version).toBe(1);
		expect((read.body.query as Json).query).toBe("SELECT 1 AS v FROM events LIMIT 1");
		expect(read.body).toHaveProperty("created_by");
		expect(read.body).toHaveProperty("created_at");
	});

	it("test_delete_endpoint_cascades_to_versions", async () => {
		const p = project();
		const endpoint = endpointRecord(p, { name: "cascade_test", query: SAMPLE });
		for (const i of [2, 3, 4])
			await p.call("PATCH", "/v0/endpoints/cascade_test", { query: selectN(i) });
		const count = () =>
			(
				p.sql.db
					.prepare("SELECT count(*) AS n FROM endpoint_versions WHERE endpoint = ?")
					.get(endpoint.id) as { n: number }
			).n;
		expect(count()).toBe(4);
		expect([200, 204]).toContain((await p.call("DELETE", "/v0/endpoints/cascade_test")).status);
		// Deleted softly, its versions kept, and gone from the API.
		expect(count()).toBe(4);
		expect((await p.call("GET", "/v0/endpoints/cascade_test")).status).toBe(404);
	});

	it("test_version_query_immutability", async () => {
		const p = project();
		endpointRecord(p, { name: "immutable_test", query: selectN(1) });
		const original = p.work.endpoints.read("immutable_test", 1)?.version?.query;
		await p.call("PATCH", "/v0/endpoints/immutable_test", { query: selectN(2) });
		expect(p.work.endpoints.read("immutable_test", 1)?.version?.query).toEqual(original);
	});

	it("test_version_activate_deactivate", async () => {
		const p = project();
		endpointRecord(p, { name: "version_activation_test", query: SAMPLE });
		expect(p.work.endpoints.read("version_activation_test")?.version?.is_active).toBe(true);
		const off = await p.call("PATCH", "/v0/endpoints/version_activation_test?version=1", {
			is_active: false,
		});
		expect(off.status).toBe(200);
		expect(off.body.is_active).toBe(false);
		expect(p.work.endpoints.read("version_activation_test")?.version?.is_active).toBe(false);
		const on = await p.call("PATCH", "/v0/endpoints/version_activation_test?version=1", {
			is_active: true,
		});
		expect(on.status).toBe(200);
		expect(on.body.is_active).toBe(true);
		expect(p.work.endpoints.read("version_activation_test")?.version?.is_active).toBe(true);
	});

	it("test_endpoint_deactivate", async () => {
		const p = project();
		endpointRecord(p, { name: "endpoint_activation_test", query: selectN(1) });
		await p.call("PATCH", "/v0/endpoints/endpoint_activation_test", { query: selectN(2) });
		expect(p.work.endpoints.read("endpoint_activation_test", 1)?.version?.is_active).toBe(true);
		expect(p.work.endpoints.read("endpoint_activation_test", 2)?.version?.is_active).toBe(true);
		// Every version of an endpoint deactivated is gone to runs: a 404, as a deleted one.
		expect(
			(await p.call("PATCH", "/v0/endpoints/endpoint_activation_test", { is_active: false }))
				.status,
		).toBe(200);
		expect((await run(p, "endpoint_activation_test")).status).toBe(404);
		expect((await run(p, "endpoint_activation_test", {}, undefined, "?version=1")).status).toBe(
			404,
		);
	});

	it("test_version_deactivate_keeps_endpoint_activated", async () => {
		const p = project();
		endpointRecord(p, { name: "endpoint_activation_test", query: selectN(1) });
		await p.call("PATCH", "/v0/endpoints/endpoint_activation_test", { query: selectN(2) });
		expect(
			(
				await p.call("PATCH", "/v0/endpoints/endpoint_activation_test?version=1", {
					is_active: false,
				})
			).status,
		).toBe(200);
		expect((await run(p, "endpoint_activation_test")).status).toBe(200);
		expect((await run(p, "endpoint_activation_test", {}, undefined, "?version=1")).status).toBe(
			400,
		);
	});

	it("test_inactive_version_cannot_be_executed", async () => {
		const p = project();
		endpointRecord(p, { name: "inactive_run_test", query: SAMPLE });
		change(p, "UPDATE endpoint_versions SET is_active = 0");
		const ran = await run(p, "inactive_run_test");
		expect(ran.status).toBe(400);
		expect(String(ran.body.detail).toLowerCase()).toContain("inactive");
	});

	it("test_list_versions_includes_is_active", async () => {
		const p = project();
		endpointRecord(p, { name: "list_with_active", query: SAMPLE });
		const listed = await p.call("GET", "/v0/endpoints/list_with_active/versions");
		expect(listed.status).toBe(200);
		const versions = listed.body.versions as Json[];
		expect(versions).toHaveLength(1);
		expect(versions[0]?.is_active).toBe(true);
	});

	it("test_update_with_version_param_updates_description_on_specific_version", async () => {
		const p = project();
		endpointRecord(p, { name: "desc_v1_update", query: selectN(1) });
		expect(
			(await p.call("PATCH", "/v0/endpoints/desc_v1_update", { query: selectN(2) })).status,
		).toBe(200);
		expect(p.work.endpoints.read("desc_v1_update")?.endpoint.current_version).toBe(2);
		expect(
			(
				await p.call("PATCH", "/v0/endpoints/desc_v1_update?version=1", {
					description: "v1 description",
				})
			).status,
		).toBe(200);
		expect(p.work.endpoints.read("desc_v1_update", 1)?.version?.description).toBe("v1 description");
		expect(p.work.endpoints.read("desc_v1_update", 2)?.version?.description).not.toBe(
			"v1 description",
		);
	});

	it("test_update_with_invalid_version_param_returns_error", async () => {
		const p = project();
		endpointRecord(p, { name: "invalid_version_update", query: selectN(1) });
		const changed = await p.call("PATCH", "/v0/endpoints/invalid_version_update?version=999", {
			description: "anything",
		});
		expect(changed.status).toBe(400);
		expect(JSON.stringify(changed.body)).toContain("999");
	});

	it("test_update_rejects_query_change_with_version_param", async () => {
		const p = project();
		endpointRecord(p, { name: "query_change_rejection", query: selectN(1) });
		const changed = await p.call("PATCH", "/v0/endpoints/query_change_rejection?version=1", {
			query: selectN(2),
		});
		expect(changed.status).toBe(400);
		expect(JSON.stringify(changed.body)).toContain("Cannot change query");
	});
});

describe.skipIf(!hasDuckDb())("test_endpoint_execution.py: TestEndpointExecution", () => {
	/** `{variables.event_name}`, declared with its default, `$pageview`. */
	const BY_EVENT = (query: string) =>
		sqlQuery(query, { variables: { event_name: { type: "string", default: "$pageview" } } });

	it("test_hogql_endpoint_executes_with_default_variable", async () => {
		const p = project();
		endpointRecord(p, {
			name: "hogql_with_default",
			query: BY_EVENT("SELECT count(*) AS n FROM events WHERE event = :event_name"),
		});
		const ran = await run(p, "hogql_with_default");
		expect(ran.status, JSON.stringify(ran.body)).toBe(200);
		// The 10 `$pageview`s.
		expect(rowsOf(ran.body)[0]?.[0]).toBe(10);
	});

	it.each([
		["hogql", 400, "HogQL column `missing_property` could not be resolved", 422, "engine_refused"],
		[
			"clickhouse",
			null,
			"DB::Exception: There is no supertype for types String, UInt64",
			502,
			"engine_failed",
		],
	] as const)(
		"test_exposed_query_errors_return_safe_detail_%s",
		async (name, status, message, expected, code) => {
			// An engine's refusal is the asker's to act on, 422; its failure, 502. Either says what the engine said.
			const p = project({ engine: failing(status, message) });
			endpointRecord(p, { name: `${name}_safe_error`, query: SAMPLE });
			const ran = await run(p, `${name}_safe_error`);
			expect(ran.status).toBe(expected);
			expect(ran.body.code).toBe(code);
			expect(ran.body.detail).toContain(message);
			expect(ran.body.detail).not.toContain("Query execution failed.");
		},
	);

	it("test_budget_refusal_does_not_count_as_an_endpoint_error", async () => {
		const p = project({
			engine: reading(engineOver(EVENTS), 5000),
			// Unpriced here, each question is taken to read its whole budget: the hour has room for one.
			env: { TOKEN_HOURLY_BYTES: "3000", QUERY_MAX_BYTES: "2000" },
		});
		endpointRecord(p, { name: "budget_refused", query: SAMPLE });
		const key = await token(p, ["endpoint:read"]);
		expect((await run(p, "budget_refused", {}, key.token)).status).toBe(200);
		const refused = await run(p, "budget_refused", { refresh: true }, key.token);
		expect(refused.status).toBe(429);
		expect(refused.body).toMatchObject({ code: "hourly_budget" });
		// Refused before it was asked: no error of the endpoint's, one run counted.
		expect(usageOf(p, "budget_refused")).toEqual({ calls: 1, cached: 0, errors: 0 });
	});

	it("test_capacity_error_preserves_retry_after", async () => {
		// Basin SQL's throttling: 429, with when to try again.
		const p = project({ engine: failing(429, "too many queries") });
		endpointRecord(p, { name: "at_capacity", query: SAMPLE });
		const ran = await run(p, "at_capacity");
		expect(ran.status).toBe(429);
		expect(ran.body).toMatchObject({ type: "throttled_error", code: "throttled" });
		expect(ran.headers.get("retry-after")).toBe("5");
	});

	it("test_hogql_endpoint_executes_with_variable_override", async () => {
		const p = project();
		endpointRecord(p, {
			name: "hogql_var_override",
			query: BY_EVENT("SELECT count(*) AS n FROM events WHERE event = :event_name"),
		});
		const ran = await run(p, "hogql_var_override", { variables: { event_name: "$pageleave" } });
		expect(ran.status, JSON.stringify(ran.body)).toBe(200);
		expect(rowsOf(ran.body)[0]?.[0]).toBe(10);
		expect(
			metaOf(
				(
					await run(p, "hogql_var_override", {
						variables: { event_name: "$pageleave" },
						debug: true,
					})
				).body,
			).sql,
		).toContain("event =  '$pageleave'");
	});

	it("test_hogql_endpoint_rejects_unknown_variable", async () => {
		const p = project();
		endpointRecord(p, {
			name: "hogql_unknown_var",
			query: BY_EVENT("SELECT count(*) AS n FROM events WHERE event = :event_name"),
		});
		const ran = await run(p, "hogql_unknown_var", { variables: { nonexistent_var: "value" } });
		expect(ran.status).toBe(400);
		expect(ran.body.detail).toContain("nonexistent_var");
	});

	it("test_hogql_endpoint_rejects_query_override", async () => {
		const p = project();
		endpointRecord(p, { name: "hogql_no_override", query: selectN(1) });
		const ran = await run(p, "hogql_no_override", { query_override: { query: "SELECT 2" } });
		expect(ran.status).toBe(400);
		expect(ran.body.attr).toBe("query_override");
	});

	it("test_hogql_endpoint_rejects_filters_override", async () => {
		const p = project();
		endpointRecord(p, { name: "hogql_no_filters", query: selectN(1) });
		const ran = await run(p, "hogql_no_filters", { filters_override: { date_from: "2026-01-01" } });
		expect(ran.status).toBe(400);
		expect(ran.body.attr).toBe("filters_override");
		expect(ran.body.detail).toContain("Not allowed. Use variables instead");
	});

	it("test_insight_endpoint_executes_with_defaults", async () => {
		const p = project();
		endpointRecord(p, { name: "trends_default", query: TREND });
		const ran = await run(p, "trends_default");
		expect(ran.status, JSON.stringify(ran.body)).toBe(200);
		expect(ran.body.answer).toHaveProperty("results");
	});

	it("test_insight_endpoint_accepts_date_from_variable", async () => {
		const p = project();
		endpointRecord(p, {
			name: "trends_date_from",
			query: { ...TREND, window: { from: "2026-01-01", to: "2026-01-10" } },
		});
		const baseline = await run(p, "trends_date_from", { refresh: true });
		expect(baseline.status).toBe(200);
		const all = totalOf(baseline.body);
		// The run's window, laid over the question's: days 5 to 10.
		const ran = await run(p, "trends_date_from", {
			window: { from: "2026-01-05", to: "2026-01-10" },
			debug: true,
			refresh: true,
		});
		expect(ran.status).toBe(200);
		expect((metaOf(ran.body).window as Json).from).toContain("2026-01-05");
		expect(totalOf(ran.body)).toBeLessThan(all);
	});

	it("test_insight_endpoint_accepts_date_to_variable", async () => {
		const p = project();
		endpointRecord(p, {
			name: "trends_date_to",
			query: { ...TREND, window: { from: "2026-01-01" } },
		});
		const ran = await run(p, "trends_date_to", {
			window: { from: "2026-01-01", to: "2026-01-05" },
			debug: true,
			refresh: true,
		});
		expect(ran.status).toBe(200);
		// A date as `to` takes its whole day: the window ends as the 6th starts.
		expect((metaOf(ran.body).window as Json).to).toContain("2026-01-06");
		expect(totalOf(ran.body)).toBeGreaterThan(0);
	});

	it("test_insight_endpoint_rejects_unknown_variable", async () => {
		const p = project();
		endpointRecord(p, { name: "trends_unknown_var", query: TREND });
		const ran = await run(p, "trends_unknown_var", { variables: { unknown_var: "value" } });
		expect(ran.status).toBe(400);
		expect(ran.body.detail).toContain("unknown_var");
	});

	it("test_insight_endpoint_rejects_query_override", async () => {
		const p = project();
		endpointRecord(p, { name: "trends_no_override", query: TREND });
		const ran = await run(p, "trends_no_override", { query_override: { interval: "hour" } });
		expect(ran.status).toBe(400);
		expect(ran.body.attr).toBe("query_override");
	});

	it("test_hogql_endpoint_without_variables_executes", async () => {
		const p = project();
		endpointRecord(p, { name: "simple_hogql", query: selectN(42, "answer") });
		const ran = await run(p, "simple_hogql");
		expect(ran.status).toBe(200);
		expect(rowsOf(ran.body)[0]?.[0]).toBe(42);
	});

	it("test_insight_endpoint_without_breakdown_executes", async () => {
		const p = project();
		endpointRecord(p, { name: "simple_trends", query: TREND });
		const ran = await run(p, "simple_trends");
		expect(ran.status).toBe(200);
		expect(ran.body.answer).toHaveProperty("results");
	});

	/** Each series' breakdown values. */
	const breakdownsOf = (body: Json) =>
		(resultsOf(body).series as Array<{ breakdown?: unknown[] }>).map((series) => series.breakdown);

	it("test_non_materialized_insight_endpoint_accepts_breakdown_variable", async () => {
		const p = project();
		endpointRecord(p, {
			name: "trends_breakdown_filter",
			query: { ...TREND, breakdowns: [{ type: "event", property: "$browser" }] },
		});
		const ran = await run(p, "trends_breakdown_filter", {
			variables: { $browser: "Chrome" },
			debug: true,
		});
		expect(ran.status, JSON.stringify(ran.body)).toBe(200);
		// Filtered to the value: Chrome's days alone, of the last week.
		expect(breakdownsOf(ran.body)).toEqual([["Chrome"]]);
		expect(totalOf(ran.body)).toBe(4);
	});

	it("test_non_materialized_insight_endpoint_accepts_breakdown_and_date_variables", async () => {
		const p = project();
		endpointRecord(p, {
			name: "trends_breakdown_dates",
			query: {
				...TREND,
				breakdowns: [{ type: "event", property: "$browser" }],
				window: { from: "-30d" },
			},
		});
		const ran = await run(p, "trends_breakdown_dates", {
			variables: { $browser: "Chrome" },
			window: { from: "2026-01-05", to: "2026-01-08" },
			debug: true,
		});
		expect(ran.status, JSON.stringify(ran.body)).toBe(200);
		const window = metaOf(ran.body).window as Json;
		expect(window.from).toContain("2026-01-05");
		expect(window.to).toContain("2026-01-09");
		expect(breakdownsOf(ran.body)).toEqual([["Chrome"]]);
		// Chrome's days 6 and 8.
		expect(totalOf(ran.body)).toBe(2);
	});

	it("test_non_materialized_insight_endpoint_accepts_multiple_breakdown_variables", async () => {
		const p = project();
		endpointRecord(p, {
			name: "trends_multi_breakdown_filter",
			query: {
				...TREND,
				breakdowns: [
					{ type: "event", property: "$browser" },
					{ type: "event", property: "$os" },
				],
			},
		});
		const ran = await run(p, "trends_multi_breakdown_filter", {
			variables: { $browser: "Chrome", $os: "Mac" },
			debug: true,
		});
		expect(ran.status, JSON.stringify(ran.body)).toBe(200);
		expect(breakdownsOf(ran.body)).toEqual([["Chrome", "Mac"]]);
	});

	it.each([
		["non_empty_value", { "properties.$browser": "Chrome" }, 5],
		["empty_value", { "properties.$browser": "" }, 0],
	] as const)(
		"test_non_materialized_insight_endpoint_accepts_hogql_breakdown_variable_%s",
		async (name, variables, total) => {
			// An expression's breakdown, PostHog's `hogql`: its variable `(expr) = value`, or `IS NULL`.
			const p = project();
			endpointRecord(p, {
				name: `trends_hogql_breakdown_${name}`,
				query: {
					...TREND,
					breakdowns: [{ type: "sql", property: "properties.$browser" }],
					window: { from: "-30d" },
				},
			});
			const ran = await run(p, `trends_hogql_breakdown_${name}`, { variables });
			expect(ran.status, JSON.stringify(ran.body)).toBe(200);
			// Chrome's five days of the month; no event without a browser.
			expect(totalOf(ran.body)).toBe(total);
		},
	);

	/** 1,100 `$pageview`s, for a page past a query's own `LIMIT 1000`. */
	const MANY: Made[] = Array.from({ length: 1100 }, (_, i) => ({
		person: `p${i % 7}`,
		event: "$pageview",
		at: `2026-01-0${1 + (i % 9)} 12:00:00`,
	}));

	it.each([
		["first_page", 1000, 100, 0, 100, true, "LIMIT 101"],
		["near_ceiling", 1000, 100, 950, 50, false, "LIMIT 1000"],
		["past_ceiling", 1000, 100, 1100, 0, false, "LIMIT 1000"],
		["no_ceiling", null, 100, 0, 100, true, "LIMIT 101"],
		["at_ceiling", 1000, 100, 1000, 0, false, "LIMIT 1000"],
	] as const)(
		"test_inline_pagination_%s",
		async (_name, sqlLimit, limit, offset, rows, hasMore, asked) => {
			// No OFFSET: the rows to `offset + limit` read, as the query's own LIMIT allows, and the first dropped.
			const p = project({ engine: engineOver(MANY) });
			const query = `SELECT event, distinct_id FROM events WHERE event = '$pageview'${sqlLimit === null ? "" : ` LIMIT ${sqlLimit}`}`;
			endpointRecord(p, { name: "pagination_test", query: sqlQuery(query) });
			const ran = await run(p, "pagination_test", { limit, offset, debug: true });
			expect(ran.status, JSON.stringify(ran.body)).toBe(200);
			expect(rowsOf(ran.body)).toHaveLength(rows);
			expect(resultsOf(ran.body).has_more).toBe(hasMore);
			const sql = String(metaOf(ran.body).sql);
			expect(sql).toContain(asked);
			expect(sql).not.toContain("OFFSET");
		},
	);

	it("test_inline_pagination_with_variables", async () => {
		const p = project();
		endpointRecord(p, {
			name: "pagination_vars_test",
			query: BY_EVENT(
				"SELECT event, count(*) AS n FROM events WHERE event = :event_name GROUP BY event LIMIT 1000",
			),
		});
		const ran = await run(p, "pagination_vars_test", {
			limit: 100,
			variables: { event_name: "$pageview" },
			debug: true,
		});
		expect(ran.status, JSON.stringify(ran.body)).toBe(200);
		const sql = String(metaOf(ran.body).sql);
		expect(sql).toContain("event =  '$pageview'");
		expect(sql).toContain("LIMIT 101");
		expect(rowsOf(ran.body)).toEqual([["$pageview", 10]]);
	});

	it.each([
		["negative_offset", { limit: 10, offset: -1 }, "Invalid offset parameter"],
		["offset_without_limit", { offset: 10 }, "offset requires limit"],
	] as const)("test_pagination_validation_errors_%s", async (_name, body, message) => {
		const p = project();
		endpointRecord(p, { name: "validation_test", query: sqlQuery("SELECT event FROM events") });
		const ran = await run(p, "validation_test", body);
		expect(ran.status).toBe(400);
		expect(ran.body.detail).toContain(message);
	});

	it("test_offset_on_insight_endpoint_returns_400", async () => {
		const p = project();
		endpointRecord(p, {
			name: "trends_offset_test",
			query: { ...TREND, window: { from: "-30d" } },
		});
		const ran = await run(p, "trends_offset_test", { limit: 10, offset: 5 });
		expect(ran.status).toBe(400);
		expect(JSON.stringify(ran.body)).toContain("only supported for SQL endpoints");
	});

	it("test_trends_with_calendar_display_create_and_run", async () => {
		const p = project();
		const made = await create(p, {
			name: "calendar-heatmap-test",
			query: {
				...TREND,
				display: "calendar_heatmap",
				window: { from: "2026-01-01", to: "2026-01-10" },
			},
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		const ran = await run(p, "calendar-heatmap-test");
		expect(ran.status, JSON.stringify(ran.body)).toBe(200);
	});

	it("test_hogql_cte_variable_inline_execution", async () => {
		const p = project();
		endpointRecord(p, {
			name: "cte_inline",
			query: BY_EVENT(
				"WITH cte AS (SELECT count(*) AS cnt, event FROM events WHERE event = :event_name GROUP BY event) SELECT cnt, event FROM cte",
			),
		});
		const ran = await run(p, "cte_inline", { variables: { event_name: "$pageview" } });
		expect(ran.status, JSON.stringify(ran.body)).toBe(200);
		expect(rowsOf(ran.body)).toEqual([[10, "$pageview"]]);
	});

	it("test_hogql_multiple_ctes_one_with_variable", async () => {
		const p = project();
		endpointRecord(p, {
			name: "multi_cte_one_var",
			query: BY_EVENT(
				"WITH cte1 AS (SELECT count(*) AS cnt FROM events GROUP BY event), cte2 AS (SELECT count(*) AS cnt2 FROM events WHERE event = :event_name GROUP BY event) SELECT cnt2 FROM cte2",
			),
		});
		const ran = await run(p, "multi_cte_one_var", { variables: { event_name: "$pageleave" } });
		expect(ran.status, JSON.stringify(ran.body)).toBe(200);
		expect(rowsOf(ran.body)).toEqual([[10]]);
	});

	it("test_hogql_endpoint_empty_string_in_breakdown_value_column_not_rewritten", async () => {
		const p = project();
		endpointRecord(p, {
			name: "hogql-breakdown-col",
			query: sqlQuery("SELECT '' AS breakdown_value, 'x' AS other FROM events LIMIT 1"),
		});
		const ran = await run(p, "hogql-breakdown-col", { refresh: true });
		expect(ran.status, JSON.stringify(ran.body)).toBe(200);
		expect(rowsOf(ran.body)[0]?.[0]).toBe("");
	});

	it("test_cache_outcome_metric_records_miss_on_first_execution", async () => {
		// Counted by the hour, as PostHog's `posthog_endpoint_cache_result_total`: a miss.
		const p = project();
		endpointRecord(p, { name: "metric_cache_outcome", query: SAMPLE });
		expect((await run(p, "metric_cache_outcome", { refresh: true })).status).toBe(200);
		expect(usageOf(p, "metric_cache_outcome")).toEqual({ calls: 1, cached: 0, errors: 0 });
	});

	it("test_cache_outcome_only_uses_hit_or_miss_labels", async () => {
		const p = project();
		endpointRecord(p, { name: "metric_no_stale_served", query: SAMPLE });
		for (let i = 0; i < 2; i++) expect((await run(p, "metric_no_stale_served")).status).toBe(200);
		// Each run a miss or a hit, and nothing else: one asked, one from the cache.
		expect(usageOf(p, "metric_no_stale_served")).toEqual({ calls: 2, cached: 1, errors: 0 });
	});
});

describe.skipIf(!hasDuckDb())("test_endpoint_psak_auth.py: TestEndpointViewSetPSAKAuth", () => {
	/** PostHog's `SAMPLE_QUERY`, `SELECT 1`, on `my_endpoint`; a project secret key is a token holding `endpoint:read`. */
	function setUp() {
		const p = project();
		endpointRecord(p, { name: "my_endpoint", query: selectN(1) });
		return p;
	}

	it("test_psak_can_run_endpoint", async () => {
		const p = setUp();
		const key = await token(p, ["endpoint:read"]);
		const ran = await run(p, "my_endpoint", {}, key.token);
		expect(ran.status, JSON.stringify(ran.body)).toBe(200);
	});

	it("test_psak_can_run_endpoint_via_get", async () => {
		const p = setUp();
		const key = await token(p, ["endpoint:read"]);
		const ran = await p.call("GET", "/v0/endpoints/my_endpoint/run", undefined, key.token);
		expect(ran.status, JSON.stringify(ran.body)).toBe(200);
	});

	it("test_psak_run_on_inactive_endpoint_returns_404", async () => {
		const p = setUp();
		change(p, "UPDATE endpoints SET is_active = 0 WHERE name = 'my_endpoint'");
		const key = await token(p, ["endpoint:read"]);
		expect((await run(p, "my_endpoint", {}, key.token)).status).toBe(404);
	});

	it("test_psak_run_updates_last_executed_at", async () => {
		const p = setUp();
		const key = await token(p, ["endpoint:read"]);
		expect(p.work.endpoints.read("my_endpoint")?.endpoint.last_executed_at).toBeNull();
		expect((await run(p, "my_endpoint", {}, key.token)).status).toBe(200);
		const stored = p.work.endpoints.read("my_endpoint");
		expect(stored?.endpoint.last_executed_at).not.toBeNull();
		expect(stored?.version?.last_executed_at).not.toBeNull();
	});

	it("test_psak_in_body_is_not_accepted", async () => {
		const p = setUp();
		const key = await token(p, ["endpoint:read"]);
		// A token is read from `Authorization` and nowhere else.
		expect((await run(p, "my_endpoint", { secret_api_key: key.token }, "")).status).toBe(401);
	});

	it("test_psak_blocked_on_create", async () => {
		const p = setUp();
		const key = await token(p, ["endpoint:read"]);
		const made = await create(p, { name: "new_endpoint", query: selectN(1) }, key.token);
		expect(made.status).toBe(403);
		expect(made.body).toMatchObject({ code: "missing_scope", extra: { scope: "endpoint:write" } });
	});

	it.each([
		["empty_list", ["query:read"]],
		["null", ["sql:read", "insight:read"]],
	] as const)("test_psak_without_endpoint_scope_returns_403_%s", async (_name, scopes) => {
		// A token holds a scope at least: one holding none of the endpoints' is refused.
		const p = setUp();
		const key = await token(p, [...scopes]);
		const ran = await run(p, "my_endpoint", {}, key.token);
		expect(ran.status).toBe(403);
		expect(ran.body).toMatchObject({ code: "missing_scope", extra: { scope: "endpoint:read" } });
	});

	it("test_unknown_psak_returns_401", async () => {
		const p = setUp();
		expect((await run(p, "my_endpoint", {}, `prc_${"z".repeat(35)}`)).status).toBe(401);
	});
});

describe("test_endpoint_logs.py: TestBuildExecutionMessage", () => {
	it.each([
		[
			"success_full",
			{
				succeeded: true,
				execution_type: "materialized",
				cache_outcome: "hit",
				duration_ms: 142,
				rows: 1024,
				version: 3,
			},
			"Endpoint executed · path=materialized cache=hit duration_ms=142 rows=1024 version=3",
		],
		[
			"failure",
			{ succeeded: false, execution_type: "inline", error: "ResolutionError", version: 3 },
			"Endpoint execution failed · path=inline version=3 error=ResolutionError",
		],
		[
			"success_partial_tokens_omitted",
			{ succeeded: true, execution_type: "inline", version: 1 },
			"Endpoint executed · path=inline version=1",
		],
	] as const)("test_build_execution_message_%s", (_name, options, expected) => {
		expect(buildExecutionMessage(options)).toBe(expected);
	});
});

describe.skipIf(!hasDuckDb())("test_endpoint_logs.py: TestEndpointExecutionLogs", () => {
	function hogqlEndpoint(p: Project, name: string, query: string) {
		return endpointRecord(p, { name, query: sqlQuery(query) });
	}

	it("test_produce_failure_is_swallowed", async () => {
		// Recording a run is best effort: a record that cannot be kept never fails the run.
		const p = project();
		hogqlEndpoint(p, "logs_swallowed", "SELECT 1 AS v FROM events LIMIT 1");
		p.sql.db.exec("DROP TABLE endpoint_usage");
		const ran = await run(p, "logs_swallowed");
		expect(ran.status, JSON.stringify(ran.body)).toBe(200);
	});

	it("test_successful_run_emits_info_log", async () => {
		// A success is counted, by the hour, not logged.
		const p = project();
		const endpoint = hogqlEndpoint(p, "logs_ok", "SELECT 1 AS v FROM events LIMIT 1");
		const ran = await run(p, "logs_ok");
		expect(ran.status).toBe(200);
		expect(rowsOf(ran.body)).toHaveLength(1);
		const row = p.sql.db
			.prepare("SELECT version, token, calls, errors FROM endpoint_usage WHERE endpoint = ?")
			.get(endpoint.id);
		expect(row).toEqual({ version: 1, token: "admin", calls: 1, errors: 0 });
		expect(await logsOf(p, "logs_ok")).toEqual([]);
	});

	it("test_failed_run_emits_error_log", async () => {
		const p = project({ engine: refusing(engineOver(EVENTS)) });
		const endpoint = hogqlEndpoint(p, "logs_fail", "SELECT nonexistent_column_xyz FROM events");
		const ran = await run(p, "logs_fail");
		expect(ran.status).toBe(422);
		const logs = await logsOf(p, "logs_fail");
		expect(logs).toHaveLength(1);
		expect(logs[0]).toMatchObject({ level: "ERROR", log_source_id: endpoint.id });
		expect(logs[0]?.message).toContain("Endpoint execution failed");
		expect(logs[0]?.message).toContain("error=");
	});

	it("test_successful_run_returns_execution_id_matching_log", async () => {
		// A run's id is said in its answer, and on its record where it failed: how it is traced.
		const p = project({ engine: refusing(engineOver(EVENTS)) });
		hogqlEndpoint(p, "logs_exec_id", "SELECT 1 AS v FROM events LIMIT 1");
		hogqlEndpoint(p, "logs_exec_id_fail", "SELECT nonexistent_column_xyz FROM events");
		const ran = await run(p, "logs_exec_id");
		expect(ran.status).toBe(200);
		expect(ran.body.execution_id).toMatch(/^[0-9a-f-]{36}$/);
		const failed = await run(p, "logs_exec_id_fail");
		const id = (failed.body.extra as Json).execution_id;
		expect(id).toMatch(/^[0-9a-f-]{36}$/);
		expect((await logsOf(p, "logs_exec_id_fail"))[0]?.instance_id).toBe(id);
	});

	it("test_invalid_refresh_mode_emits_error_log_and_clean_message", async () => {
		const p = project();
		const endpoint = hogqlEndpoint(p, "logs_bad_refresh", "SELECT 1 AS v FROM events LIMIT 1");
		const ran = await run(p, "logs_bad_refresh", { refresh: "hey" });
		expect(ran.status).toBe(400);
		const logs = await logsOf(p, "logs_bad_refresh");
		expect(logs).toHaveLength(1);
		expect(logs[0]).toMatchObject({ level: "ERROR", log_source_id: endpoint.id });
		expect(logs[0]?.message).toContain("Endpoint execution failed");
		const said = JSON.stringify(ran.body);
		expect(said).not.toContain("errors.pydantic.dev");
		expect(said).not.toContain("JSON parse error");
		expect(said).toContain("refresh");
		expect(said).toContain("cache");
	});

	it.each([
		["invalid_limit", { limit: 0 }, 400],
		["offset_without_limit", { offset: 5 }, 400],
		["version_not_found", { version: 999 }, 404],
	] as const)("test_rejected_run_params_emit_error_log_%s", async (name, body, status) => {
		const p = project();
		const endpoint = hogqlEndpoint(p, `logs_reject_${name}`, "SELECT 1 AS v FROM events LIMIT 1");
		const ran = await run(p, `logs_reject_${name}`, body);
		expect(ran.status).toBe(status);
		const logs = await logsOf(p, `logs_reject_${name}`);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toMatchObject({ level: "ERROR", log_source_id: endpoint.id, status });
		expect(logs[0]?.message).toContain("Endpoint execution failed");
	});

	it("test_validate_run_request_failure_emits_error_log", async () => {
		const p = project();
		const endpoint = hogqlEndpoint(p, "logs_bad_validate", "SELECT 1 AS v FROM events LIMIT 1");
		const ran = await run(p, "logs_bad_validate", { refresh: "direct" });
		expect(ran.status).toBe(400);
		const logs = await logsOf(p, "logs_bad_validate");
		expect(logs).toHaveLength(1);
		expect(logs[0]).toMatchObject({ level: "ERROR", log_source_id: endpoint.id });
		expect(logs[0]?.message).toContain("Endpoint execution failed");
		expect(logs[0]?.message).toContain("refresh");
	});

	it("test_logs_action_returns_endpoint_entries", async () => {
		const p = project({ at: "2026-01-02T12:00:00Z" });
		const endpoint = hogqlEndpoint(p, "logs_read", "SELECT 1 AS v FROM events LIMIT 1");
		p.work.endpoints.record({
			endpoint: endpoint.id,
			version: 1,
			token: "admin",
			at: Date.parse("2026-01-01T12:00:00Z"),
			outcome: "failed",
			ms: 5,
			scanned_bytes: 0,
			billed_bytes: 0,
			cost_usd: 0,
			failure: {
				execution_id: "exec-1",
				status: 502,
				code: "engine_failed",
				message: "Endpoint execution failed · path=inline version=1 error=engine_failed",
			},
		});
		const logs = await logsOf(p, "logs_read");
		expect(logs).toHaveLength(1);
		expect(logs[0]).toMatchObject({
			log_source_id: endpoint.id,
			instance_id: "exec-1",
			level: "ERROR",
		});
		expect(logs[0]?.message).toContain("path=inline");
	});

	it("test_logs_action_filters_by_level", async () => {
		const p = project({ engine: refusing(engineOver(EVENTS)) });
		hogqlEndpoint(p, "logs_levels", "SELECT 1 AS v FROM events LIMIT 1");
		// A success, a failure, a success: only the failure is a log's.
		expect((await run(p, "logs_levels")).status).toBe(200);
		expect((await run(p, "logs_levels", { variables: { nope: 1 } })).status).toBe(400);
		expect((await run(p, "logs_levels", { refresh: true })).status).toBe(200);
		const errors = await logsOf(p, "logs_levels", "?level=ERROR");
		expect(errors).toHaveLength(1);
		expect(errors[0]?.level).toBe("ERROR");
		expect(await logsOf(p, "logs_levels", "?level=INFO")).toEqual([]);
	});

	it("test_logs_action_isolated_across_teams", async () => {
		const p = project();
		const other = project({ id: "other" });
		const endpoint = endpointRecord(other, { name: "other_team_endpoint", query: selectN(1) });
		other.work.endpoints.record({
			endpoint: endpoint.id,
			version: 1,
			token: "admin",
			at: other.now(),
			outcome: "refused",
			ms: 1,
			scanned_bytes: 0,
			billed_bytes: 0,
			cost_usd: 0,
			failure: { execution_id: "exec-1", status: 400, code: "invalid_value", message: "no" },
		});
		expect((await p.call("GET", "/v0/endpoints/other_team_endpoint/logs")).status).toBe(404);
	});

	it("test_logs_action_rejects_invalid_limit", async () => {
		const p = project();
		hogqlEndpoint(p, "logs_bad_limit", "SELECT 1 AS v FROM events LIMIT 1");
		expect((await p.call("GET", "/v0/endpoints/logs_bad_limit/logs?limit=999")).status).toBe(400);
	});
});

describe.skipIf(!hasDuckDb())("test_openapi_spec.py: TestEndpointOpenAPISpec", () => {
	async function spec(p: Project, name: string, query = "") {
		const read = await p.call("GET", `/v0/endpoints/${name}/openapi.json${query}`);
		expect(read.status, JSON.stringify(read.body)).toBe(200);
		return read.body as {
			openapi: string;
			info: Json;
			servers: Json[];
			paths: Record<string, { post: Json }>;
			components: { schemas: Record<string, Json>; securitySchemes: Record<string, Json> };
		};
	}

	/** `{variables.x}` declared as here: its type, and a default where PostHog's stored one has a value. */
	const typed = (query: string, variables: Record<string, Json>) => sqlQuery(query, { variables });

	it("test_openapi_spec_basic", async () => {
		const p = project();
		endpointRecord(p, {
			name: "basic-endpoint",
			query: SAMPLE,
			description: "A basic test endpoint",
		});
		const doc = await spec(p, "basic-endpoint");
		expect(doc.openapi).toBe("3.1.0");
		expect(doc.info).toEqual({
			title: "basic-endpoint",
			description: "A basic test endpoint",
			version: "1",
		});
		expect(doc.servers).toHaveLength(1);
		const operation = doc.paths["/v0/endpoints/basic-endpoint/run"]?.post as Json;
		expect(operation.operationId).toBe("run_basic_endpoint");
		expect(operation).toHaveProperty("requestBody");
		expect(operation.responses).toHaveProperty("200");
		const schema = (
			(((operation.responses as Json)["200"] as Json).content as Json)["application/json"] as Json
		).schema as Json;
		expect(schema.properties).toHaveProperty("answer");
		expect((schema.properties as Json).answer).toMatchObject({ type: "object" });
	});

	it("test_openapi_spec_with_variables", async () => {
		const p = project();
		endpointRecord(p, {
			name: "endpoint-with-vars",
			query: typed("SELECT * FROM events WHERE properties.$country = :country", {
				country: { type: "string", default: "US" },
			}),
		});
		const doc = await spec(p, "endpoint-with-vars");
		expect(doc.components.schemas.EndpointRunRequest?.properties).toHaveProperty("variables");
		const variables = doc.components.schemas.Variables as Json;
		expect(variables.type).toBe("object");
		expect((variables.properties as Json).country).toMatchObject({ type: "string" });
	});

	it("test_openapi_spec_marks_hogql_variables_without_default_as_required", async () => {
		const p = project();
		endpointRecord(p, {
			name: "endpoint-required-vars",
			query: typed(
				"SELECT * FROM events WHERE properties.name = :card_name AND event <> :has_default",
				{
					has_default: { type: "string", default: "default-value" },
					card_name: { type: "string" },
				},
			),
		});
		const doc = await spec(p, "endpoint-required-vars");
		expect(doc.components.schemas.Variables?.required).toEqual(["card_name"]);
		const operation = Object.values(doc.paths)[0]?.post as Json;
		expect((operation.requestBody as Json).required).toBe(true);
		expect(doc.components.schemas.EndpointRunRequest?.required).toContain("variables");
	});

	it("test_openapi_spec_keeps_request_body_optional_when_all_variables_have_defaults", async () => {
		const p = project();
		endpointRecord(p, {
			name: "endpoint-optional-vars",
			query: typed("SELECT * FROM events WHERE properties.$country = :country", {
				country: { type: "string", default: "US" },
			}),
		});
		const doc = await spec(p, "endpoint-optional-vars");
		expect(doc.components.schemas.Variables).not.toHaveProperty("required");
		const operation = Object.values(doc.paths)[0]?.post as Json;
		expect((operation.requestBody as Json).required).toBe(false);
		expect(doc.components.schemas.EndpointRunRequest?.required ?? []).not.toContain("variables");
	});

	it.each([
		["number", { type: "number", default: 42 }, "number"],
		["boolean", { type: "boolean" }, "boolean"],
		["date", { type: "date" }, "string"],
	] as const)("test_openapi_spec_variable_types_%s", async (type, declaration, expected) => {
		const p = project();
		endpointRecord(p, {
			name: `typed-var-${type}`,
			query: typed(`SELECT * FROM events WHERE x = :test_${type}`, {
				[`test_${type}`]: declaration,
			}),
		});
		const doc = await spec(p, `typed-var-${type}`);
		const variables = doc.components.schemas.Variables as Json;
		const schema = (variables.properties as Json)[`test_${type}`] as Json;
		expect(schema.type).toBe(expected);
		// A date is an instant: PostHog's relative dates too, so not JSON Schema's `date`.
		if (type === "date") expect(schema.description).toContain("-30d");
	});

	it("test_openapi_spec_refresh_enum", async () => {
		// `refresh` is a boolean here, false unless said, where PostHog's is an enum.
		const p = project();
		endpointRecord(p, { name: "refresh-test", query: SAMPLE });
		const doc = await spec(p, "refresh-test");
		const request = doc.components.schemas.EndpointRunRequest as Json;
		expect((request.properties as Json).refresh).toMatchObject({
			type: "boolean",
			default: false,
		});
	});

	it("test_openapi_spec_includes_limit_and_debug", async () => {
		const p = project();
		endpointRecord(p, { name: "fields-test", query: SAMPLE });
		const props = (await spec(p, "fields-test")).components.schemas.EndpointRunRequest
			?.properties as Json;
		expect(props.limit).toMatchObject({ type: "integer" });
		expect(props.debug).toMatchObject({ type: "boolean" });
	});

	it("test_openapi_spec_not_found", async () => {
		const p = project();
		expect((await p.call("GET", "/v0/endpoints/nonexistent/openapi.json")).status).toBe(404);
	});

	it("test_openapi_spec_security_scheme", async () => {
		const p = project();
		endpointRecord(p, { name: "secure-endpoint", query: SAMPLE });
		const schemes = (await spec(p, "secure-endpoint")).components.securitySchemes;
		expect(schemes.bearer).toMatchObject({ type: "http", scheme: "bearer" });
	});

	it("test_openapi_spec_version_reflects_endpoint_version", async () => {
		const p = project();
		endpointRecord(p, { name: "versioned-endpoint", query: SAMPLE, current_version: 3 });
		expect((await spec(p, "versioned-endpoint")).info.version).toBe("3");
	});

	it("test_openapi_spec_insight_endpoint_with_date_variables", async () => {
		// A question's run takes a `window`, where PostHog's takes `date_from` and `date_to` variables.
		const p = project();
		endpointRecord(p, { name: "trends-endpoint", query: TREND });
		const doc = await spec(p, "trends-endpoint");
		expect(doc.components.schemas.EndpointRunRequest?.properties).toHaveProperty("window");
		expect(doc.components.schemas).toHaveProperty("Window");
	});

	it("test_openapi_spec_insight_endpoint_with_breakdown", async () => {
		const p = project();
		endpointRecord(p, {
			name: "trends-breakdown",
			query: { ...TREND, breakdowns: [{ type: "event", property: "$browser" }] },
		});
		const doc = await spec(p, "trends-breakdown");
		expect(doc.components.schemas.Variables?.properties).toHaveProperty("$browser");
		expect(doc.components.schemas.EndpointRunRequest?.properties).toHaveProperty("window");
	});

	it("test_openapi_spec_hogql_without_variables", async () => {
		const p = project();
		endpointRecord(p, { name: "simple-hogql", query: selectN(1) });
		expect((await spec(p, "simple-hogql")).components.schemas).not.toHaveProperty("Variables");
	});

	it("test_multi_breakdown_all_emitted_and_all_required_by_default", async () => {
		// Every breakdown emitted; none required, as a run filtering by none answers every value.
		const p = project();
		endpointRecord(p, {
			name: "trends_multi_breakdown",
			query: {
				kind: "trend",
				series: [{ event: null }],
				breakdowns: [
					{ type: "event", property: "$browser" },
					{ type: "event", property: "$os" },
					{ type: "event", property: "$country" },
				],
			},
		});
		const variables = (await spec(p, "trends_multi_breakdown")).components.schemas
			.Variables as Json;
		for (const prop of ["$browser", "$os", "$country"])
			expect(variables.properties).toHaveProperty(prop);
		expect(variables).not.toHaveProperty("required");
	});

	it("test_date_variables_never_required", async () => {
		const p = project();
		endpointRecord(p, {
			name: "trends_dates_not_required",
			query: {
				kind: "trend",
				series: [{ event: null }],
				breakdowns: [{ type: "event", property: "$browser" }],
			},
		});
		const doc = await spec(p, "trends_dates_not_required");
		expect(doc.components.schemas.EndpointRunRequest?.properties).toHaveProperty("window");
		expect(doc.components.schemas.EndpointRunRequest?.required ?? []).not.toContain("window");
	});

	it("test_hogql_inline_does_not_mark_variables_required", async () => {
		const p = project();
		endpointRecord(p, {
			name: "hogql_inline_no_required",
			query: typed("SELECT count(*) AS n FROM events WHERE event = :event_name", {
				event_name: { type: "string", default: "$pageview" },
			}),
		});
		const variables = (await spec(p, "hogql_inline_no_required")).components.schemas
			.Variables as Json;
		expect(variables.properties).toHaveProperty("event_name");
		expect(variables).not.toHaveProperty("required");
	});
});

describe.skipIf(!hasDuckDb())("variables on POST /v0/sql (Plovent's own)", () => {
	const ask = (p: Project, body: Json) => p.call("POST", "/v0/sql", { window: WINDOW, ...body });

	it("splices each value as the literal of its JSON type", async () => {
		const p = project();
		const asked = await ask(p, {
			query:
				"SELECT count(*) AS n, :label AS label, :k AS k, :flag AS flag, :none IS NULL AS none FROM events WHERE event IN (:events) AND properties.$browser = :browser",
			variables: {
				label: "it's",
				k: 7,
				flag: true,
				none: null,
				events: ["$pageview", "$pageleave"],
				browser: "Chrome",
			},
		});
		expect(asked.status, JSON.stringify(asked.body)).toBe(200);
		expect((asked.body.results as { rows: unknown[][] }).rows).toEqual([
			[10, "it's", 7, true, true],
		]);
	});

	it("reads a hostile value as itself: it finds no event, and changes nothing", async () => {
		const p = project();
		const asked = await ask(p, {
			query: "SELECT count(*) AS n FROM events WHERE event = :e",
			variables: { e: "' OR '1'='1" },
		});
		expect(asked.status, JSON.stringify(asked.body)).toBe(200);
		expect((asked.body.results as { rows: unknown[][] }).rows).toEqual([[0]]);
	});

	it("refuses a value without a placeholder, and a placeholder without a value, at the variable", async () => {
		const p = project();
		const extra = await ask(p, {
			query: "SELECT count(*) AS n FROM events",
			variables: { e: "x" },
		});
		expect(extra.status).toBe(400);
		expect(extra.body).toMatchObject({ attr: "variables.e" });
		const missing = await ask(p, { query: "SELECT count(*) AS n FROM events WHERE event = :e" });
		expect(missing.status).toBe(400);
		expect(missing.body).toMatchObject({
			code: "missing_field",
			attr: "variables.e",
			extra: { line: 1, column: 48 },
		});
	});

	it("refuses a list but as the whole of an IN, where its placeholder is", async () => {
		const p = project();
		const asked = await ask(p, {
			query: "SELECT count(*) AS n FROM events WHERE event = :e",
			variables: { e: ["a", "b"] },
		});
		expect(asked.status).toBe(400);
		expect(asked.body).toMatchObject({ code: "invalid_sql", extra: { line: 1, column: 48 } });
	});

	it("says where a refusal is in the query as written, past a value spliced in", async () => {
		const p = project();
		const asked = await ask(p, {
			query: "SELECT :s AS a FROM information_schema.tables",
			variables: { s: "a value much longer than its placeholder" },
		});
		expect(asked.status).toBe(400);
		expect(asked.body).toMatchObject({ code: "invalid_sql", extra: { line: 1, column: 21 } });
	});

	it("leaves `?` and `$1` refused, and an unbound `:name` named a variable", async () => {
		const p = project();
		const unbound = await p.call("POST", "/v0/sql", {
			query: "SELECT count(*) AS n FROM persons WHERE id = $1",
		});
		expect(unbound.status).toBe(400);
		expect(String(unbound.body.detail)).toContain("parameters are not available");
	});
});

describe.skipIf(!hasDuckDb())("an SQL endpoint's variables (Plovent's own)", () => {
	it("takes each of PostHog's five types, a date relative in the project's zone", async () => {
		const p = project();
		const made = await create(p, {
			name: "typed",
			query: sqlQuery(
				"SELECT count(*) AS n, :k AS k, :flag AS flag FROM events WHERE event IN (:events) AND timestamp >= :since AND properties.$os = :os",
				{
					variables: {
						k: { type: "number", default: 1 },
						flag: { type: "boolean", default: false },
						events: { type: "list", default: ["$pageview"] },
						since: { type: "date", default: "-3d" },
						os: { type: "string", default: "Mac" },
					},
				},
			),
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		// `-3d` from 11 January, 12:00: the 8th on, three pageviews.
		const ran = await run(p, "typed");
		expect(ran.status, JSON.stringify(ran.body)).toBe(200);
		expect(rowsOf(ran.body)).toEqual([[3, 1, false]]);
		const given = await run(p, "typed", {
			variables: { k: 2, flag: true, events: ["$pageview", "$pageleave"], since: "2026-01-01" },
		});
		expect(rowsOf(given.body)).toEqual([[20, 2, true]]);
	});

	it("refuses a value of the wrong type, naming the variable and never the value", async () => {
		const p = project();
		await create(p, {
			name: "typed_refusal",
			query: sqlQuery("SELECT count(*) AS n FROM events WHERE timestamp >= :since", {
				variables: { since: { type: "date", default: "-7d" } },
			}),
		});
		const ran = await run(p, "typed_refusal", { variables: { since: "my secret" } });
		expect(ran.status).toBe(400);
		expect(ran.body.attr).toBe("variables.since");
		expect(JSON.stringify(ran.body)).not.toContain("my secret");
		expect(JSON.stringify(await logsOf(p, "typed_refusal"))).not.toContain("my secret");
	});

	it("needs a value for a variable without a default; null is NULL", async () => {
		const p = project();
		await create(p, {
			name: "required",
			query: sqlQuery(
				"SELECT count(*) AS n FROM events WHERE properties.$os = :os OR :os IS NULL",
				{
					variables: { os: { type: "string" } },
				},
			),
		});
		const missing = await run(p, "required");
		expect(missing.status).toBe(400);
		expect(missing.body).toMatchObject({ code: "missing_field", attr: "variables.os" });
		expect(rowsOf((await run(p, "required", { variables: { os: null } })).body)).toEqual([[20]]);
	});

	it("refuses a declaration's default of the wrong type, and a list declared but not in an IN", async () => {
		const p = project();
		const wrong = await create(p, {
			name: "bad_default",
			query: sqlQuery("SELECT count(*) AS n FROM events WHERE event = :e", {
				variables: { e: { type: "number", default: "x" } },
			}),
		});
		expect(wrong.status).toBe(400);
		expect(wrong.body.attr).toBe("query.variables.e.default");
		const list = await create(p, {
			name: "bad_list",
			query: sqlQuery("SELECT count(*) AS n FROM events WHERE event = :e", {
				variables: { e: { type: "list" } },
			}),
		});
		expect(list.status).toBe(400);
		expect(list.body).toMatchObject({ code: "invalid_sql", attr: "query.query" });
	});

	it("keeps a window where it reads events: a run may give another (decision 5)", async () => {
		const p = project();
		const without = await create(p, {
			name: "no_window",
			query: { kind: "sql", query: "SELECT count(*) AS n FROM events" },
		});
		expect(without.status).toBe(400);
		expect(without.body).toMatchObject({ code: "missing_field", attr: "query.window" });
		await create(p, { name: "windowed", query: SAMPLE });
		expect(rowsOf((await run(p, "windowed")).body)).toEqual([[20]]);
		const narrowed = await run(p, "windowed", { window: { from: "2026-01-09", to: "2026-01-10" } });
		expect(rowsOf(narrowed.body)).toEqual([[4]]);
	});

	it("bounds a run by the least of its own budget, its version's and the deployment's", async () => {
		const FILES = {
			snapshot_id: "1",
			files: [
				{
					content: 0 as const,
					file_size: 50_000_000,
					record_count: 1_000_000,
					ingest: {
						min: Date.parse("2025-12-01T00:00:00Z"),
						max: Date.parse("2026-02-01T00:00:00Z"),
					},
					columns: {
						event: 1_000_000,
						timestamp: 2_000_000,
						__ingest_ts: 1_000_000,
						project_id: 10_000,
					},
				},
			],
		};
		const p = project({ tableFiles: async () => FILES });
		await create(p, { name: "priced", query: SAMPLE, max_bytes: 1000 });
		const over = await run(p, "priced");
		expect(over.status).toBe(422);
		expect(over.body).toMatchObject({ code: "over_budget", extra: { max_bytes: 1000 } });
		// A run lowers it further; it never raises it.
		await p.call("PATCH", "/v0/endpoints/priced", { max_bytes: null });
		const dry = await run(p, "priced", { dry_run: true });
		expect(dry.status, JSON.stringify(dry.body)).toBe(200);
		expect(resultsOf(dry.body)).toBeNull();
		expect(metaOf(dry.body).estimate).toMatchObject({ files: 1 });
		const lowered = await run(p, "priced", { max_bytes: 10 });
		expect(lowered.body).toMatchObject({ code: "over_budget", extra: { max_bytes: 10 } });
		// Over the deployment's own limit, refused when kept.
		const tooMuch = await create(p, { name: "too_much", query: SAMPLE, max_bytes: 1e12 });
		expect(tooMuch.status).toBe(400);
		expect(tooMuch.body.attr).toBe("max_bytes");
	});
});

describe.skipIf(!hasDuckDb())("the answer cache, and the definition's (Plovent's own)", () => {
	const BY_EVENT = sqlQuery("SELECT count(*) AS n FROM events WHERE event = :e", {
		variables: { e: { type: "string", default: "$pageview" } },
	});

	it("refuses a NUL in a run's input, a POST's body or a GET's parameters, saying where (§3.6)", async () => {
		const p = project();
		await create(p, { name: "nul", query: BY_EVENT });
		const posted = await run(p, "nul", { variables: { e: "page\u0000view" } });
		expect(posted.status).toBe(400);
		expect(posted.body).toMatchObject({
			type: "validation_error",
			code: "invalid_value",
			attr: "variables.e",
		});
		// A GET's `variables` is JSON in a parameter: the run's body all the same.
		const variables = encodeURIComponent(JSON.stringify({ e: "page\u0000view" }));
		const got = await p.call("GET", `/v0/endpoints/nul/run?variables=${variables}`);
		expect(got.status).toBe(400);
		expect(got.body).toMatchObject({
			type: "validation_error",
			code: "invalid_value",
			attr: "variables.e",
		});
		// Without one, the same run is answered.
		const fine = encodeURIComponent(JSON.stringify({ e: "$pageview" }));
		expect((await p.call("GET", `/v0/endpoints/nul/run?variables=${fine}`)).status).toBe(200);
	});

	it("keeps an answer a set of variables, a window and a page", async () => {
		const p = project();
		await create(p, { name: "keyed", query: BY_EVENT });
		expect(metaOf((await run(p, "keyed")).body).cached).toBe(false);
		expect(metaOf((await run(p, "keyed", { variables: { e: "$pageview" } })).body).cached).toBe(
			true,
		);
		const other = await run(p, "keyed", { variables: { e: "$other" } });
		expect(metaOf(other.body).cached).toBe(false);
		expect(rowsOf(other.body)).toEqual([[0]]);
		expect(metaOf((await run(p, "keyed", { window: { from: "-30d" } })).body).cached).toBe(false);
		expect(metaOf((await run(p, "keyed", { limit: 5 })).body).cached).toBe(false);
	});

	it("serves a kept answer only while younger than its version's freshness now: lowering it takes effect at once", async () => {
		const p = project();
		await create(p, { name: "fresh", query: BY_EVENT });
		await run(p, "fresh");
		p.travel("2026-01-11T12:20:00Z");
		expect(metaOf((await run(p, "fresh")).body).cached).toBe(true);
		await p.call("PATCH", "/v0/endpoints/fresh", { data_freshness_seconds: 900 });
		expect(metaOf((await run(p, "fresh")).body).cached).toBe(false);
	});

	it("keeps no answer past an erasure, whatever its freshness: one kept under the epoch before is asked again", async () => {
		// A week's freshness, the longest: nothing but the epoch would ask this again in time.
		let epoch: string | null = "1";
		let reads = 0;
		const p = project({
			erasureEpoch: async () => {
				reads++;
				return epoch;
			},
		});
		await create(p, { name: "erased", query: BY_EVENT, data_freshness_seconds: 604_800 });
		expect(metaOf((await run(p, "erased")).body).cached).toBe(false);
		p.travel("2026-01-13T12:00:00Z");
		expect(metaOf((await run(p, "erased")).body).cached).toBe(true);
		// A person in that count is erased: the project's epoch moves once they are hidden.
		epoch = "2";
		const after = await run(p, "erased");
		expect(metaOf(after.body)).toMatchObject({
			cached: false,
			computed_at: "2026-01-13T12:00:00Z",
		});
		expect(metaOf((await run(p, "erased")).body).cached).toBe(true);
		// Where the epoch cannot be read, the run is asked and its answer not kept.
		epoch = null;
		expect(metaOf((await run(p, "erased")).body).cached).toBe(false);
		expect(metaOf((await run(p, "erased")).body).cached).toBe(false);
		epoch = "2";
		expect(metaOf((await run(p, "erased")).body).cached).toBe(true);
		// A dry run keeps and reads nothing, and asks no epoch.
		const before = reads;
		await run(p, "erased", { dry_run: true });
		expect(reads).toBe(before);
	});

	it("asks again with `refresh`, and keeps what it asked; a dry run is never kept", async () => {
		const p = project();
		await create(p, { name: "refreshed", query: BY_EVENT });
		await run(p, "refreshed");
		p.travel("2026-01-11T12:10:00Z");
		const asked = await run(p, "refreshed", { refresh: true });
		expect(metaOf(asked.body)).toMatchObject({
			cached: false,
			computed_at: "2026-01-11T12:10:00Z",
		});
		expect(metaOf((await run(p, "refreshed")).body)).toMatchObject({
			cached: true,
			computed_at: "2026-01-11T12:10:00Z",
		});
	});

	it("keeps `meta.sql` to a run with `debug`", async () => {
		const p = project();
		await create(p, { name: "debugged", query: BY_EVENT });
		expect(metaOf((await run(p, "debugged")).body)).not.toHaveProperty("sql");
		expect(metaOf((await run(p, "debugged", { debug: true })).body)).toHaveProperty("sql");
	});

	it("reads a definition another location changed within the minute it keeps it, and its own change at once", async () => {
		const sql = nodeSql();
		const at = "2026-01-11T12:00:00Z";
		const options = {
			engine: engineOver(EVENTS),
			build: LOCAL,
			at,
			endpointCache: memoryEndpointCache,
		};
		const here = { ...libraryProject(sql, options), sql };
		const there = { ...libraryProject(sql, options), sql };
		await create(here, { name: "shared", query: BY_EVENT });
		expect((await run(there, "shared")).status).toBe(200);
		expect((await here.call("PATCH", "/v0/endpoints/shared", { is_active: false })).status).toBe(
			200,
		);
		// Here at once; there, from its copy, until the minute is out.
		expect((await run(here, "shared")).status).toBe(404);
		expect((await run(there, "shared", { refresh: true })).status).toBe(200);
		there.travel("2026-01-11T12:01:01Z");
		expect((await run(there, "shared", { refresh: true })).status).toBe(404);
	});
});

describe.skipIf(!hasDuckDb())("GET /v0/endpoint_usage (Plovent's own)", () => {
	it("counts every token's runs by the hour, split as asked, with what they read and cost", async () => {
		const p = project({ engine: reading(engineOver(EVENTS), 20_000_000) });
		await create(p, { name: "first", query: SAMPLE });
		await create(p, { name: "second", query: selectN(1) });
		const key = await token(p, ["endpoint:read"]);
		await run(p, "first");
		await run(p, "first");
		await run(p, "first", {}, key.token);
		await run(p, "second", { version: 9 });
		p.travel("2026-01-11T13:30:00Z");
		await run(p, "second", { refresh: true });
		const all = await p.call("GET", "/v0/endpoint_usage?from=2026-01-11&interval=hour");
		expect(all.status, JSON.stringify(all.body)).toBe(200);
		// Four runs asked, two from the cache, whichever token asked; the refused one only logged.
		expect(all.body.totals).toMatchObject({
			requests: 4,
			cached: 2,
			errors: 0,
			error_rate: 0,
			scanned_bytes: 40_000_000,
			billed_bytes: 40_000_000,
		});
		expect((all.body.totals as Json).cost_usd).toBeCloseTo(40_000_000 * 2.5e-12, 12);
		const series = all.body.series as Array<{ breakdown_value: unknown; points: Json[] }>;
		expect(series).toHaveLength(1);
		const hours = Object.fromEntries(
			(series[0]?.points ?? [])
				.filter((point) => (point.requests as number) > 0)
				.map((point) => [point.period, point.requests]),
		);
		expect(hours).toEqual({ "2026-01-11T12:00:00Z": 3, "2026-01-11T13:00:00Z": 1 });
		const byEndpoint = await p.call("GET", "/v0/endpoint_usage?from=2026-01-11&breakdown=endpoint");
		expect(
			Object.fromEntries(
				(byEndpoint.body.series as Json[]).map((one) => [
					one.breakdown_value,
					(one.totals as Json).requests,
				]),
			),
		).toEqual({ first: 3, second: 1 });
		const byToken = await p.call("GET", "/v0/endpoint_usage?from=2026-01-11&breakdown=token");
		expect(
			Object.fromEntries(
				(byToken.body.series as Json[]).map((one) => [
					one.breakdown_value,
					(one.totals as Json).requests,
				]),
			),
		).toEqual({ admin: 3, [key.id]: 1 });
		const byVersion = await p.call(
			"GET",
			"/v0/endpoint_usage?from=2026-01-11&breakdown=version&endpoint=second",
		);
		expect((byVersion.body.series as Json[]).map((one) => one.breakdown_value)).toEqual([
			"second v1",
		]);
	});

	it("splits by status, and compares with the window before", async () => {
		const p = project({ engine: refusing(engineOver(EVENTS)) });
		await create(p, { name: "ok", query: selectN(1) });
		await create(p, { name: "broken", query: sqlQuery("SELECT nope FROM events") });
		await run(p, "ok");
		await run(p, "broken");
		await run(p, "broken");
		const usage = await p.call(
			"GET",
			"/v0/endpoint_usage?from=2026-01-11&breakdown=status&compare=true",
		);
		expect(usage.status, JSON.stringify(usage.body)).toBe(200);
		expect(usage.body.totals).toMatchObject({ requests: 3, errors: 2 });
		expect((usage.body.totals as Json).error_rate).toBeCloseTo(2 / 3, 12);
		expect(
			Object.fromEntries(
				(usage.body.series as Json[]).map((one) => [
					one.breakdown_value,
					(one.totals as Json).requests,
				]),
			),
		).toEqual({ success: 1, error: 2 });
		expect(usage.body.previous).toMatchObject({ requests: 0 });
		expect((usage.body.totals as Json).p95_ms).toBe(10);
	});

	it("refuses what it does not take", async () => {
		const p = project();
		expect((await p.call("GET", "/v0/endpoint_usage?interval=week")).status).toBe(400);
		expect((await p.call("GET", "/v0/endpoint_usage?breakdown=person")).status).toBe(400);
		expect((await p.call("GET", "/v0/endpoint_usage?other=1")).status).toBe(400);
	});
});

describe.skipIf(!hasDuckDb())("making and changing one (Plovent's own)", () => {
	it("needs what its query needs to make or change, and only `endpoint:read` to run", async () => {
		const p = project();
		const questions = await token(p, ["endpoint:write", "query:read"]);
		const sqlToken = await token(p, ["endpoint:write", "sql:read"]);
		const sqlMade = await create(p, { name: "by_sql", query: SAMPLE }, questions.token);
		expect(sqlMade.status).toBe(403);
		expect(sqlMade.body).toMatchObject({ extra: { scope: "sql:read" } });
		expect((await create(p, { name: "by_sql", query: SAMPLE }, sqlToken.token)).status).toBe(201);
		const asked = await create(p, { name: "by_question", query: TREND }, sqlToken.token);
		expect(asked.body).toMatchObject({ extra: { scope: "query:read" } });
		expect((await create(p, { name: "by_question", query: TREND }, questions.token)).status).toBe(
			201,
		);
		const changed = await p.call(
			"PATCH",
			"/v0/endpoints/by_question",
			{ query: SAMPLE },
			questions.token,
		);
		expect(changed.body).toMatchObject({ extra: { scope: "sql:read" } });
		// A description needs no query's scope.
		expect(
			(await p.call("PATCH", "/v0/endpoints/by_sql", { description: "x" }, questions.token)).status,
		).toBe(200);
		const reader = await token(p, ["endpoint:read"]);
		expect((await run(p, "by_sql", {}, reader.token)).status).toBe(200);
		expect((await run(p, "by_question", {}, reader.token)).status).toBe(200);
	});

	it("copies an insight's question, named without a query, in the same call (decision 2)", async () => {
		const p = project();
		const insight = await p.call("POST", "/v0/insights", { question: TREND, name: "pageviews" });
		expect(insight.status).toBe(201);
		const made = await create(p, {
			name: "from_insight",
			derived_from_insight: insight.body.short_id as string,
		});
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		expect(made.body.query).toEqual({ v: 1, ...TREND });
		expect(made.body.derived_from_insight).toBe(insight.body.short_id);
		// A copy, never a reference: the insight changed later changes nothing here.
		await p.call("PATCH", `/v0/insights/${insight.body.id}`, {
			question: { kind: "trend", series: [{ event: "$pageleave" }] },
		});
		expect((await p.call("GET", "/v0/endpoints/from_insight")).body.query).toEqual({
			v: 1,
			...TREND,
		});
		const missing = await create(p, { name: "from_nothing", derived_from_insight: "nope1234" });
		expect(missing.status).toBe(400);
		expect(missing.body.attr).toBe("derived_from_insight");
	});

	it("refuses a change of name, a null query, and a field it does not know", async () => {
		const p = project();
		await create(p, { name: "fixed", query: SAMPLE });
		const renamed = await p.call("PATCH", "/v0/endpoints/fixed", { name: "moved" });
		expect(renamed.status).toBe(400);
		expect(renamed.body.attr).toBe("name");
		expect((await p.call("PATCH", "/v0/endpoints/fixed", { query: null })).body.attr).toBe("query");
		expect(
			(await p.call("PATCH", "/v0/endpoints/fixed", { is_materialized: true })).body,
		).toMatchObject({
			code: "unknown_field",
			attr: "is_materialized",
		});
	});

	it("refuses a variable a binned breakdown names: its values are not its property's", async () => {
		const p = project();
		await create(p, {
			name: "binned",
			query: { ...TREND, breakdowns: [{ type: "event", property: "$os", histogram_bin_count: 5 }] },
		});
		const ran = await run(p, "binned", { variables: { $os: "Mac" } });
		expect(ran.status).toBe(400);
		expect(ran.body.attr).toBe("variables.$os");
	});

	it("runs by GET, its objects as JSON parameters", async () => {
		const p = project();
		await create(p, {
			name: "by_get",
			query: sqlQuery("SELECT count(*) AS n FROM events WHERE event = :e", {
				variables: { e: { type: "string", default: "$pageview" } },
			}),
		});
		const variables = encodeURIComponent(JSON.stringify({ e: "$pageleave" }));
		const window = encodeURIComponent(JSON.stringify({ from: "2026-01-06", to: "2026-01-10" }));
		const ran = await p.call(
			"GET",
			`/v0/endpoints/by_get/run?variables=${variables}&window=${window}&limit=10`,
		);
		expect(ran.status, JSON.stringify(ran.body)).toBe(200);
		expect(rowsOf(ran.body)).toEqual([[5]]);
	});

	it("says it has endpoints where the library object is bound, and is not configured where it is not", async () => {
		const p = project();
		expect(((await p.call("GET", "/v0")).body.features as Json).endpoints).toBe(true);
		const without = project({ noLibrary: true });
		expect(((await without.call("GET", "/v0")).body.features as Json).endpoints).toBe(false);
		expect((await without.call("GET", "/v0/endpoints")).body).toMatchObject({
			code: "not_configured",
		});
	});
});
