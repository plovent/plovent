/**
 * `POST /v0/sql` through `handleApi`: answers as the OpenAPI document says,
 * rows past the page said and not shown, each refusal with its status and
 * where, the scope it needs, and what R2 SQL's own answer adds — its types,
 * and the columns it cannot tell apart.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCAL_CATALOG, QueryError, type QueryEngine } from "@plovent/query";
import { DuckDbEngine } from "@plovent/query/duckdb";
import { useParser } from "@plovent/sql";
import * as v from "valibot";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ApiEnv, type ApiOptions, handleApi } from "./api.ts";
import * as schema from "./schema.ts";
import { MemoryTokenStore } from "./tokens.ts";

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

const ADMIN = "admin-secret-for-tests";
const NOW = Date.parse("2026-09-24T12:00:00Z");
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" };
const WINDOW = { from: "2026-09-24T09:00:00Z", to: "2026-09-24T11:00:00Z" };

function setup(engine: QueryEngine, extra: Partial<ApiOptions> = {}) {
	const options: ApiOptions = {
		tokens: new MemoryTokenStore(),
		now: () => NOW,
		engine,
		build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
		...extra,
	};
	const call = async (method: string, path: string, body?: unknown, token = ADMIN) => {
		const response = await handleApi(
			new Request(`https://example.com${path}`, {
				method,
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
			ENV,
			options,
		);
		if (!response) throw new Error("not an API path");
		const text = await response.text();
		return {
			status: response.status,
			body: text ? (JSON.parse(text) as Record<string, unknown>) : null,
		};
	};
	return { call };
}

const at = (value: unknown, path: string): unknown =>
	path
		.split(".")
		.reduce<unknown>((here, key) => (here as Record<string, unknown> | null)?.[key], value);

describe.skipIf(!hasDuckDb())("SQL through the API", () => {
	let dir = "";
	let engine: DuckDbEngine;

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "api-sql-"));
		const at = (minutes: string) => `TIMESTAMP '2026-09-24 09:00:00' + to_minutes(${minutes})`;
		execFileSync("duckdb", [
			"-c",
			`COPY (SELECT printf('%032x', i) AS event_id, 'test' AS project_id,
			              CASE i % 2 WHEN 0 THEN '$pageview' ELSE 'click' END AS event,
			              ${at("i * 3")} AS timestamp, ${at("i * 3 + 1")} AS ingested_at, ${at("i * 3 + 2")} AS __ingest_ts,
			              'd' || (i % 3) AS distinct_id, 'p' || (i % 3) AS person_id, 'k' || (i % 3) AS person_key,
			              CASE WHEN i % 4 = 0 THEN 'Chrome' ELSE 'Safari' END AS browser,
			              CAST(NULL AS VARCHAR) AS os, CAST(NULL AS VARCHAR) AS device_type, '{}' AS properties,
			              '{}' AS person_properties, 'full' AS person_mode, '{}' AS groups,
			              CAST(NULL AS VARCHAR) AS session_id, CAST(NULL AS VARCHAR) AS window_id,
			              CAST(NULL AS VARCHAR) AS elements_chain, 'web' AS lib, CAST(NULL AS VARCHAR) AS lib_version,
			              'https://ex.com/' || (i % 5) AS url, 'ex.com' AS host, '/' || (i % 5) AS pathname,
			              CAST(NULL AS VARCHAR) AS referring_domain, CAST(NULL AS VARCHAR) AS utm_source, CAST(NULL AS VARCHAR) AS utm_medium, CAST(NULL AS VARCHAR) AS utm_campaign, CAST(NULL AS VARCHAR) AS utm_term, CAST(NULL AS VARCHAR) AS utm_content,
			              CAST(NULL AS VARCHAR) AS referrer,
			              CAST(NULL AS VARCHAR) AS decision_id, CAST(NULL AS INTEGER) AS sample_interval, CAST(NULL AS VARCHAR) AS country,
			              CAST(NULL AS VARCHAR) AS region, CAST(NULL AS VARCHAR) AS city
			       FROM range(0, 40) t(i))
			 TO '${join(dir, "events.parquet")}' (FORMAT PARQUET);`,
		]);
		engine = new DuckDbEngine({ tables: { events: join(dir, "events.parquet") } });
	});
	afterAll(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	it("answers a query as the OpenAPI document says", async () => {
		const { call } = setup(engine);
		const { status, body } = await call("POST", "/v0/sql", {
			query:
				"SELECT properties.$browser AS browser, count(*) AS n FROM events GROUP BY browser ORDER BY n DESC",
			window: WINDOW,
		});
		expect(status, JSON.stringify(body)).toBe(200);
		expect(body).toMatchObject({
			kind: "sql",
			results: {
				columns: ["browser", "n"],
				types: ["string", "integer"],
				rows: [
					["Safari", 30],
					["Chrome", 10],
				],
				has_more: false,
			},
			meta: {
				window: { from: "2026-09-24T09:00:00Z", to: "2026-09-24T11:00:00Z" },
				source: "raw",
				// `$browser` read from its own column, not the JSON.
				sql: expect.stringContaining("SELECT browser AS browser, count(*) AS n FROM events"),
			},
		});
		expect(v.is(schema.SqlAnswer, body)).toBe(true);
	});

	it("reads from the beginning with `all`, as a view's own window does (§3.4)", async () => {
		const { call } = setup(engine);
		const asked = async (window: unknown) =>
			call("POST", "/v0/sql", { query: "SELECT count(*) AS n FROM events", window });
		const all = await asked({ from: "all", to: WINDOW.to });
		expect(all.status, JSON.stringify(all.body)).toBe(200);
		expect(all.body).toMatchObject({
			meta: { window: { from: "1970-01-01T00:00:00Z", to: WINDOW.to } },
		});
		const windowed = await asked(WINDOW);
		const count = (body: unknown) =>
			Number((body as { results: { rows: unknown[][] } }).results.rows[0]?.[0]);
		expect(count(all.body)).toBeGreaterThanOrEqual(count(windowed.body));
		// As a window's `to`, `all` is refused, as everywhere.
		expect((await asked({ from: "-7d", to: "all" })).status).toBe(400);
	});

	it("reads the window's late arrivals too, where the late index found them, counting each event once", async () => {
		// An hour of arrivals past the window's lag, and overlapping it.
		const { call } = setup(engine, {
			late_index: async (asks) =>
				asks.map(() => [
					{ from: new Date("2026-09-24T09:30:00Z"), to: new Date("2026-09-24T11:00:00Z") },
				]),
		});
		const half = { from: "2026-09-24T09:00:00Z", to: "2026-09-24T10:00:00Z" };
		const { status, body } = await call("POST", "/v0/sql", {
			query: "SELECT count(*) AS n FROM events",
			window: half,
		});
		expect(status, JSON.stringify(body)).toBe(200);
		expect(at(body, "results.rows")).toEqual([[20]]);
		expect(at(body, "meta.sql")).toContain(
			"OR (e.__ingest_ts >= TIMESTAMP '2026-09-24 09:25:00.000' AND e.__ingest_ts < TIMESTAMP '2026-09-24 11:05:00.000')",
		);
	});

	it("shows `limit` rows, and says there were more", async () => {
		const { call } = setup(engine);
		const page = await call("POST", "/v0/sql", {
			query: "SELECT uuid FROM events ORDER BY uuid",
			window: WINDOW,
			limit: 5,
		});
		expect(at(page.body, "results.rows")).toEqual(
			Array.from({ length: 5 }, (_, i) => [i.toString(16).padStart(32, "0")]),
		);
		expect(at(page.body, "results.has_more")).toBe(true);
		const all = await call("POST", "/v0/sql", {
			query: "SELECT uuid FROM events ORDER BY uuid LIMIT 40",
			window: WINDOW,
			limit: 40,
		});
		expect(at(all.body, "results.rows")).toHaveLength(40);
		expect(at(all.body, "results.has_more")).toBe(false);
		// A minute, exactly: SQL is not cached by the five minutes a question is.
		const minute = await call("POST", "/v0/sql", {
			query: "SELECT count(*) AS n FROM events",
			window: { from: "2026-09-24T09:00:00Z", to: "2026-09-24T09:01:00Z" },
		});
		expect(at(minute.body, "results.rows")).toEqual([[1]]);
		const empty = await call("POST", "/v0/sql", {
			query: "SELECT uuid FROM events WHERE event = 'nothing'",
			window: WINDOW,
		});
		expect(at(empty.body, "results")).toEqual({
			columns: [],
			types: [],
			rows: [],
			has_more: false,
		});
	});

	it("refuses, and says what and where", async () => {
		const { call } = setup(engine);
		expect(
			await call("POST", "/v0/sql", {
				query: "SELECT * FROM plovent.events",
				window: WINDOW,
			}),
		).toMatchObject({
			status: 400,
			body: {
				code: "invalid_sql",
				attr: "query",
				detail: expect.stringContaining("not a table here"),
				extra: { line: 1, column: 15 },
			},
		});
		expect(
			await call("POST", "/v0/sql", { query: "SELECT FROM WHERE 'x", window: WINDOW }),
		).toMatchObject({ status: 400, body: { code: "invalid_sql", extra: { line: 1, column: 19 } } });
		expect(await call("POST", "/v0/sql", { query: "SELECT count(*) FROM events" })).toMatchObject({
			status: 400,
			body: { code: "missing_field", attr: "window" },
		});
		expect(
			await call("POST", "/v0/sql", { query: "SELECT 1 FROM events", window: WINDOW, rows: 5 }),
		).toMatchObject({ status: 400, body: { code: "unknown_field", attr: "rows" } });
		expect(
			await call("POST", "/v0/sql", {
				query: "SELECT 1 FROM events",
				window: WINDOW,
				limit: 50_001,
			}),
		).toMatchObject({ status: 400, body: { attr: "limit" } });
	});

	it("needs `sql:read`", async () => {
		const { call } = setup(engine);
		const issued = await call("POST", "/v0/tokens", {
			label: "t",
			scopes: ["query:read", "event:read", "person:read"],
		});
		const refused = await call(
			"POST",
			"/v0/sql",
			{ query: "SELECT 1 FROM events", window: WINDOW },
			at(issued.body, "token") as string,
		);
		expect(refused).toMatchObject({ status: 403, body: { extra: { scope: "sql:read" } } });
	});

	it("describes the tables it reads, and says SQL is here", async () => {
		const { call } = setup(engine);
		const described = await call("GET", "/v0/schema");
		expect(at(described.body, "available")).toBe(true);
		const events = (
			at(described.body, "tables") as Array<{ name: string; columns: Array<{ name: string }> }>
		)[0];
		expect(events?.columns.map((column) => column.name)).toContain("current_url");
		expect(at((await call("GET", "/v0")).body, "features.sql")).toBe(true);
	});
});

describe("what R2 SQL's own answer adds", () => {
	/** An engine that answers as R2 SQL's streams do: columns described, then rows. */
	function described(
		columns: Array<{ name: string; type: string }>,
		rows: Array<Record<string, unknown>>,
		fail?: number,
	): QueryEngine {
		return {
			run: async () => ({ rows }),
			stream: async () => ({
				rows: (async function* () {
					for (const [i, row] of rows.entries()) {
						if (i === fail) throw new Error("the connection dropped");
						yield row;
					}
				})(),
				columns: () => columns,
				tail: () => ({ scanned_bytes: 1234, files_scanned: 2 }),
			}),
		};
	}

	it("names each column's type, and says what the query read", async () => {
		const { call } = setup(
			described(
				[
					{ name: "t", type: "timestamp" },
					{ name: "n", type: "int64" },
					{ name: "f", type: "float64" },
					{ name: "b", type: "bool" },
					{ name: "l", type: "list" },
				],
				[{ t: "2026-09-24T09:00:00.000000Z", n: 1, f: 1.5, b: true, l: [1] }],
			),
		);
		const { body } = await call("POST", "/v0/sql", {
			query: "SELECT 1 FROM events",
			window: WINDOW,
		});
		expect(at(body, "results.types")).toEqual(["timestamp", "integer", "float", "boolean", "list"]);
		expect(at(body, "results.rows")).toEqual([["2026-09-24T09:00:00.000000Z", 1, 1.5, true, [1]]]);
		expect(at(body, "meta")).toMatchObject({ scanned_bytes: 1234, files_scanned: 2 });
	});

	it("refuses two columns of one name, whose values R2 SQL's rows cannot both hold", async () => {
		const { call } = setup(
			described(
				[
					{ name: "id", type: "string" },
					{ name: "id", type: "string" },
				],
				[{ id: "a" }],
			),
		);
		expect(
			await call("POST", "/v0/sql", {
				query: "SELECT a.uuid, b.uuid FROM events a, events b",
				window: WINDOW,
			}),
		).toMatchObject({
			status: 400,
			body: { code: "invalid_sql", detail: expect.stringContaining("`id`") },
		});
	});

	it("answers R2 SQL's refusal as 422, quoting it, and its throttling as 429", async () => {
		const refusing = (status: number): QueryEngine => ({
			run: async () => ({ rows: [] }),
			stream: async (plan) => {
				throw new QueryError(
					`R2 SQL answered ${status}: Invalid function 'tostartofday'`,
					plan,
					status,
				);
			},
		});
		const refused = await setup(refusing(400)).call("POST", "/v0/sql", {
			query: "SELECT toStartOfDay(timestamp) FROM events",
			window: WINDOW,
		});
		expect(refused).toMatchObject({
			status: 422,
			body: { code: "engine_refused", detail: expect.stringContaining("tostartofday") },
		});
		const throttled = await setup(refusing(429)).call("POST", "/v0/sql", {
			query: "SELECT 1 FROM events",
			window: WINDOW,
		});
		expect(throttled.status).toBe(429);
	});

	it("ends with `error` when the answer fails part way", async () => {
		const { call } = setup(
			described([{ name: "n", type: "int64" }], [{ n: 1 }, { n: 2 }, { n: 3 }], 2),
		);
		const { status, body } = await call("POST", "/v0/sql", {
			query: "SELECT 1 FROM events",
			window: WINDOW,
		});
		expect(status).toBe(200);
		expect(body).toMatchObject({
			results: { rows: [[1], [2]], has_more: false },
			error: { code: "engine_failed", detail: "the connection dropped" },
		});
		expect(body).not.toHaveProperty("meta");
	});
});

describe("the project's synced tables (§5.27)", () => {
	const asked: string[] = [];
	const engine: QueryEngine = {
		run: async (plan) => {
			asked.push(plan.sql);
			return { rows: [] };
		},
	};
	const table = {
		id: "tbl-1",
		name: "stripe_charge",
		namespace: "warehouse",
		table: "stripe_charge",
		external_data_source_id: "src-1",
		columns: {},
		column_order: ["id", "amount"],
		row_count: 3,
		created_via: "source",
		created_by: null,
		created_at: 0,
		updated_at: 0,
		deleted: false,
		deleted_at: null,
	};
	const source = { id: "src-1", source_type: "Stripe", prefix: null, deleted: false };
	const warehouse = {
		store: { tables: async () => [table], sources: async () => [source], views: async () => [] },
		box: null,
		validate: async () => ({ ok: true }),
	} as unknown as NonNullable<ApiOptions["warehouse"]>;

	it("reads one by HogQL's dotted key, over its Iceberg table", async () => {
		const { call } = setup(engine, { warehouse });
		const answer = await call("POST", "/v0/sql", {
			query: "SELECT sum(amount) FROM stripe.charge",
		});
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		const sql = asked.at(-1) as string;
		expect(sql).toContain('SELECT "id", "amount"\n    FROM warehouse.stripe_charge');
		expect(sql).toContain("FROM stripe_charge");
	});

	it("prices one by its own files, each read whole", async () => {
		const priced: string[] = [];
		const { call } = setup(engine, {
			warehouse,
			tableFiles: async (table) => {
				priced.push(table);
				return {
					snapshot_id: "1",
					files: [{ content: 0, file_size: 4_096, record_count: 3, ingest: null, columns: {} }],
				};
			},
		});
		const answer = await call("POST", "/v0/sql", {
			query: "SELECT sum(amount) FROM stripe.charge",
			dry_run: true,
		});
		expect(answer.status, JSON.stringify(answer.body)).toBe(200);
		expect(priced).toEqual(["warehouse:warehouse.stripe_charge"]);
		expect(answer.body?.meta).toMatchObject({ estimate: { bytes: 4_096, files: 1 } });
	});

	it("lists them in the schema, with the keys they answer to", async () => {
		const { call } = setup(engine, { warehouse });
		const answer = await call("GET", "/v0/schema");
		expect(answer.body?.warehouse_tables).toEqual([
			{ name: "stripe_charge", keys: ["stripe.charge"], columns: ["id", "amount"] },
		]);
	});
});
