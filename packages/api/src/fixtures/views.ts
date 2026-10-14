/**
 * A project for data modeling's tests (API.md §5.37): its real imports
 * object on `node:sqlite`, a stand-in for the `MODEL_RUNS` Workflow that
 * records each run and answers its status, an in-memory Iceberg catalog, and
 * DuckDB answering SQL over the events and every table of the catalog — the
 * synced tables in `warehouse`, the views' generations in `models` — as Basin
 * SQL would: each row's JSON text exactly, and its columns described. A run
 * is played through `runModels` with steps that run once.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCAL_CATALOG, type QueryEngine, type QueryPlan, textStreamOf } from "@plovent/query";
import { useParser } from "@plovent/sql";
import {
	bufferedFiles,
	commitOnce,
	describeColumns,
	ensureTable,
	type ModelJob,
	type ModelRunParams,
	objectWarehouse,
	type StoredView,
	type RunSummary,
	runModels,
	ViewsState,
	WarehouseDO,
	WarehouseState,
	type WarehouseTable,
	writeBatch,
} from "@plovent/warehouse";
import { RestCatalog, stringifyJson } from "../../../iceberg/src/index.ts";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { nodeSql } from "../../../destinations/src/sql.fixture.ts";
import { MemoryCatalog, MemoryStore } from "../../../iceberg/src/testing.ts";
import { type Made, madeFixture } from "../../../query/src/made.fixture.ts";
import { writeFixture } from "../../../query/src/questions.fixture.ts";
import { type ApiEnv, type ApiOptions, handleApi, modelPlanner } from "../api.ts";
import { MemoryTokenStore } from "../tokens.ts";
import type { WarehouseDeps } from "../warehouse.ts";

useParser(
	readFileSync(
		createRequire(import.meta.url).resolve(
			"@guanmingchiu/sqlparser-ts/wasm/sqlparser_rs_wasm_bg.wasm",
		),
	),
);

export const ADMIN = "admin-secret-for-tests";

export function hasDuckDbIceberg(): boolean {
	try {
		execFileSync("duckdb", ["-c", "LOAD iceberg"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

type Json = Record<string, unknown>;

/** A JSON value at a dotted path: `views.0.name`. */
export function at(value: unknown, path: string): unknown {
	let here = value;
	for (const key of path.split(".")) {
		if (here === null || typeof here !== "object") return undefined;
		here = (here as Record<string, unknown>)[key];
	}
	return here;
}

/** DuckDB's names for its types, as Basin SQL names its own (`rows.ts`'s descriptor). */
function basinType(duck: string): string {
	const t = duck.toUpperCase();
	if (t.endsWith("[]")) return "list";
	if (t.startsWith("STRUCT")) return "struct";
	if (t.startsWith("MAP")) return "map";
	if (t.startsWith("DECIMAL")) {
		const [, p, s] = /DECIMAL\((\d+),\s*(\d+)\)/.exec(t) ?? [];
		return `decimal128(${p ?? 38}, ${s ?? 0})`;
	}
	const named: Record<string, string> = {
		BIGINT: "int64",
		INTEGER: "int32",
		SMALLINT: "int16",
		TINYINT: "int8",
		UBIGINT: "uint64",
		UINTEGER: "uint32",
		USMALLINT: "uint16",
		UTINYINT: "uint8",
		HUGEINT: "decimal128(38, 0)",
		DOUBLE: "float64",
		FLOAT: "float32",
		BOOLEAN: "boolean",
		VARCHAR: "utf8",
		DATE: "date32",
		TIMESTAMP: "timestamp",
		"TIMESTAMP WITH TIME ZONE": "timestamp",
		JSON: "utf8",
		UUID: "utf8",
		'"NULL"': "null",
		NULL: "null",
	};
	return named[t] ?? t.toLowerCase();
}

export interface Options {
	id?: string;
	events?: Made[];
	/** When each test starts. */
	now?: number;
}

/** A project, its object, catalog and engine, and the API over them. */
export async function viewsProject(options: Options = {}) {
	const id = options.id ?? "test";
	const work = mkdtempSync(join(tmpdir(), "views-"));
	const sql = nodeSql();
	const started: ModelRunParams[] = [];
	const ran = new Set<string>();
	/** What `MODEL_RUNS.get(id).status()` answers, by run: `running` unless set, `missing` throws. */
	const statuses = new Map<string, string>();
	const bindings = {
		MODEL_RUNS: {
			create: async ({ params }: { id: string; params: ModelRunParams }) => {
				started.push(params);
			},
			get: async (runId: string) => {
				if (statuses.get(runId) === "missing") throw new Error(`instance ${runId} not found`);
				return { status: async () => ({ status: statuses.get(runId) ?? "running" }) };
			},
		},
		MODELING_DAILY_BYTES: "100000000000",
	};
	let alarm: number | null = null;
	const object = new WarehouseDO(
		{
			storage: {
				sql,
				getAlarm: async () => alarm,
				setAlarm: async (t: number) => void (alarm = t),
			},
		} as never,
		bindings as never,
	);
	const store = objectWarehouse({ getByName: () => object } as never, id);
	// The object's tables, for what a test writes straight in, as PostHog's tests write models.
	const state = new WarehouseState(sql);
	const views = new ViewsState(sql);
	const objects = new MemoryStore();
	const memory = new MemoryCatalog({}, objects);
	const catalog = new RestCatalog({
		endpoint: "https://catalog.example/a/b",
		warehouse: "a_b",
		token: "t",
		fetch: memory.fetch,
	});
	const eventsDir = join(work, "events");
	mkdirSync(eventsDir);
	const fixture = madeFixture(options.events ?? []);
	const events = writeFixture(fixture, eventsDir);
	/** Every query the engine ran, its SQL. */
	const queries: string[] = [];
	/** What a test does as a query is asked, before it is answered. */
	const hooks: { beforeQuery?: (sql: string) => void } = {};
	let rounds = 0;
	/** A script that makes every table the queries read: the events, and the catalog's tables. */
	const prelude = (): string => {
		const dir = join(work, `catalog-${rounds++}`);
		for (const [location, bytes] of objects.objects) {
			const local = join(dir, location.replace(/^s3:\/\/bucket\//, ""));
			mkdirSync(join(local, ".."), { recursive: true });
			writeFileSync(local, bytes);
		}
		const lines = [
			"LOAD iceberg;",
			"SET TimeZone = 'UTC';",
			"CREATE SCHEMA IF NOT EXISTS warehouse;",
			"CREATE SCHEMA IF NOT EXISTS models;",
		];
		for (const [name, metadata] of memory.tables) {
			if (metadata["current-snapshot-id"] === null || metadata["current-snapshot-id"] === undefined)
				continue;
			const root = join(dir, metadata.location.replace(/^s3:\/\/bucket\//, ""));
			mkdirSync(join(root, "metadata"), { recursive: true });
			writeFileSync(
				join(root, "metadata", "v9.metadata.json"),
				stringifyJson({
					...metadata,
					"last-updated-ms": 0,
					"snapshot-log": [],
					"metadata-log": [],
				}),
			);
			writeFileSync(join(root, "metadata", "version-hint.text"), "9");
			const namespace = metadata.location.split("/").at(-2) ?? "warehouse";
			lines.push(
				`CREATE TABLE ${namespace}."${name}" AS SELECT * FROM iceberg_scan('${root}', allow_moved_paths := true);`,
			);
		}
		for (const [name, path] of Object.entries(events)) {
			lines.push(
				`CREATE OR REPLACE VIEW ${name} AS SELECT * FROM read_parquet('${path}', hive_partitioning=true);`,
			);
		}
		return lines.join("\n");
	};
	const duck = (script: string): string[] => {
		const file = join(work, `q-${rounds++}.sql`);
		writeFileSync(file, script);
		const out = execFileSync("duckdb", ["-jsonlines", "-f", file], {
			encoding: "utf8",
			maxBuffer: 256 * 1024 * 1024,
		});
		return out.split("\n").filter((line) => line.trim() !== "");
	};
	/** A query's rows, each its JSON text, and its columns as Basin SQL names their types. */
	const answer = (plan: QueryPlan) => {
		queries.push(plan.sql);
		hooks.beforeQuery?.(plan.sql);
		const setup = prelude();
		const lines = duck(
			`${setup}\nCREATE TEMP VIEW __answer AS ${plan.sql};\nDESCRIBE __answer;\nSELECT 'rows' AS __marker;\nSELECT * FROM __answer;`,
		);
		const marker = lines.indexOf('{"__marker":"rows"}');
		const columns = lines.slice(0, marker).map((line) => {
			const parsed = JSON.parse(line) as Json;
			return { name: String(parsed.column_name), type: basinType(String(parsed.column_type)) };
		});
		return { columns, rows: lines.slice(marker + 1) };
	};
	const engine: QueryEngine = {
		async run(plan) {
			const { rows } = answer(plan);
			return { rows: rows.map((row) => JSON.parse(row) as Record<string, unknown>) };
		},
		async stream(plan) {
			const { rows, columns } = answer(plan);
			return {
				rows: (async function* () {
					for (const row of rows) yield JSON.parse(row) as Record<string, unknown>;
				})(),
				columns: () => columns,
				tail: () => ({ scanned_bytes: 1000 }),
			};
		},
		async streamText(plan) {
			const { rows, columns } = answer(plan);
			return {
				rows: (async function* () {
					yield* rows;
				})(),
				columns: () => columns,
				tail: () => ({ scanned_bytes: 1000 }),
			};
		},
	};
	const env: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: id };
	const tokens = new MemoryTokenStore();
	const deps: WarehouseDeps = {
		store,
		box: null,
		validate: async () => ({ ok: true }),
	};
	const api: ApiOptions = {
		tokens,
		now: () => Date.now(),
		engine,
		// Each table by its schema too, as Basin SQL's are by their namespace: a view's CTE named
		// `events` inside a query's own then never stands in for the table.
		build: {
			catalog: Object.fromEntries(
				Object.entries(LOCAL_CATALOG).map(([name, table]) => [name, `main.${table}`]),
			) as unknown as typeof LOCAL_CATALOG,
			dialect: "duckdb",
		},
		warehouse: deps,
		models: { materializes: true },
	};
	const call = async (method: string, path: string, body?: unknown, token = ADMIN) => {
		const response = await handleApi(
			new Request(`https://example.com${path}`, {
				method,
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				...(body === undefined
					? {}
					: { body: typeof body === "string" ? body : JSON.stringify(body) }),
			}),
			env,
			api,
		);
		if (!response) throw new Error(`nothing answered ${method} ${path}`);
		const text = await response.text();
		return {
			status: response.status,
			body: (text ? JSON.parse(text) : {}) as Json,
			headers: response.headers,
		};
	};
	/** A token holding only these scopes. */
	const issue = async (scopes: string[]) => {
		const made = await call("POST", "/v0/tokens", { label: "test", scopes });
		if (made.status !== 201) throw new Error(JSON.stringify(made.body));
		return made.body.token as string;
	};
	/** A synced table, as a sync leaves one: an Iceberg table in `warehouse`, and its record. */
	const synced = async (
		name: string,
		rows: Array<Record<string, unknown>>,
		extra: Partial<WarehouseTable> = {},
	) => {
		const target = { catalog, store: objects, namespace: "warehouse", table: name };
		const metadata = await ensureTable(target, rows);
		const file = await writeBatch(target, metadata, rows, `${name}-0`);
		await commitOnce(target, { kind: "append", files: [file] }, `${name}:0`);
		const after = (await catalog.loadTable("warehouse", name)).metadata;
		const now = Date.now();
		const table: WarehouseTable = {
			id: crypto.randomUUID(),
			name,
			namespace: "warehouse",
			table: name,
			external_data_source_id: null,
			...describeColumns(after),
			row_count: rows.length,
			created_via: "source",
			created_by: null,
			created_at: now,
			updated_at: now,
			deleted: false,
			deleted_at: null,
			...extra,
		};
		state.putTable(table);
		return table;
	};
	/** Every run started and not run yet, played through the run's steps, each once. */
	const runAll = async (): Promise<RunSummary[]> => {
		const summaries: RunSummary[] = [];
		for (const params of started) {
			if (ran.has(params.runId)) continue;
			ran.add(params.runId);
			summaries.push(await play(params));
		}
		return summaries;
	};
	const play = (params: ModelRunParams) =>
		runModels(
			{ do: (_name, step) => step() },
			{
				object: store,
				planner: modelPlanner(env, api),
				query: (plan) => textStreamOf(engine, plan as QueryPlan),
				catalog,
				store: objects,
				files: bufferedFiles(objects),
			},
			params,
		);
	/** A view's current table, read back by DuckDB, ordered by its first column. */
	const tableRows = (namespace: string, table: string, order = "1"): Json[] =>
		duck(`${prelude()}\nSELECT * FROM ${namespace}."${table}" ORDER BY ${order};`).map(
			(line) => JSON.parse(line) as Json,
		);
	/** A view written straight into the object, as PostHog's tests write a model: unchecked. */
	const put = (given: Partial<StoredView> & { name: string }): StoredView => {
		const now = Date.now();
		const view: StoredView = {
			id: crypto.randomUUID(),
			deleted: false,
			deleted_at: null,
			deleted_name: null,
			query: { kind: "sql", query: "SELECT id FROM persons" },
			query_revision: crypto.randomUUID(),
			description: null,
			columns: [{ name: "id", type: "string" }],
			sync_frequency: null,
			max_bytes: null,
			incremental: null,
			incremental_state: null,
			is_materialized: false,
			table: null,
			generation: 0,
			status: null,
			last_run: null,
			suspended: null,
			suspension_reset: null,
			owes_rebuild: null,
			lineage_issue: null,
			origin: "data_warehouse",
			created_by: null,
			created_at: now,
			updated_at: now,
			...given,
		};
		views.putView(view);
		return view;
	};
	/** A job written straight into the object. */
	const job = (viewId: string, given: Partial<ModelJob> = {}): ModelJob => {
		const now = Date.now();
		return views.createJob({
			id: crypto.randomUUID(),
			view_id: viewId,
			status: "Completed",
			run_mode: "full_refresh",
			full_refresh_reason: null,
			rows_materialized: 0,
			error: null,
			workflow_id: null,
			trigger: "schedule",
			manually_triggered_by: null,
			created_by: null,
			created_at: given.last_run_at ?? now,
			updated_at: now,
			last_run_at: now,
			generation: null,
			estimate: null,
			scanned_bytes: 0,
			billed_bytes: 0,
			cost_usd: 0,
			...given,
		});
	};
	return {
		id,
		call,
		put,
		job,
		hooks,
		issue,
		object,
		store,
		state,
		views,
		sql,
		memory,
		objects,
		catalog,
		engine,
		queries,
		started,
		statuses,
		synced,
		runAll,
		play,
		tableRows,
		api,
		env,
		/** The object's own bindings: `MODELING_DAILY_BYTES`, the `MODEL_RUNS` stand-in. */
		bindings,
		alarm: () => alarm,
		/** The events replaced by these, as later events arrive: what the next query reads. */
		setEvents: (made: Made[]) => void writeFixture(madeFixture(made), eventsDir),
		done: () => rmSync(work, { recursive: true, force: true }),
	};
}

export type Project = Awaited<ReturnType<typeof viewsProject>>;
