/**
 * Data modeling (API.md §5.37): PostHog's saved queries — views — their
 * lineage, materialization and runs (`products/data_warehouse/backend/
 * presentation/views/saved_query/` and `products/data_modeling/backend/` at
 * `938cae8f0d`, MIT), kept in the project's imports object
 * (`@plovent/warehouse`'s `models.ts`) beside the synced tables they read.
 *
 * A view is plovent SQL (§6) with its own window, compiled where it is read:
 * as a CTE of its own compile in front of the query, or, materialized, as a
 * read of its table. Its parents are what that compile reads, so a save that
 * does not compile is refused, and its lineage is never stale. Its runs are
 * a Workflow's (`model-run.ts`), which `viewPlanner` plans.
 *
 * Checked as PostHog's serializer checks a saved query, in its order and its
 * words: the name, then the query, then its columns, described by Basin SQL.
 * Where this differs from PostHog's, on purpose, API.md §5.37 says.
 */

import { hasIncrementalHistory, incrementalConfigOf } from "@plovent/modeling";
import {
	type TableOptions,
	type RevenueReads,
	type SqlView,
	streamOf,
	type TimeWindow,
	Zone,
	knownZone,
	estimateScans,
	type QueryPlan,
	type TableFiles,
} from "@plovent/query";
import {
	type Compiled,
	compileSql,
	placeholdersIn,
	SqlError,
	type WarehouseTableRef,
} from "@plovent/sql";
import {
	isModelRefusal,
	type ModelJob,
	type ModelPlanner,
	ModelRunError,
	type ModelRunParams,
	type ModelRefusal,
	type NodePlan,
	posthogNode,
	type StoredView,
	tableNode,
	type ViewColumn,
	type ViewQuery,
	type ViewWithRun,
	type WarehouseClient,
	duplicateColumns,
	reach,
	type SlicePlan,
	type SliceEstimate,
	type ViewTable,
} from "@plovent/warehouse";
import { ApiError, invalid, notConfigured, notFound } from "./errors.ts";
import { readParams } from "./params.ts";
import type { Answering } from "./question.ts";
import type { Scope } from "./scopes.ts";
import { refusal, typeOf } from "./sql.ts";
import { type Clock, windowOf } from "./time.ts";
import { noteRevenueLineage, withCadence } from "./view-tiers.ts";
import {
	checkIncremental,
	checkSave,
	eligibilityTables,
	incrementalStateJson,
	planIncremental,
	readIncremental,
} from "./view-incremental.ts";

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
	typeof value === "object" && value !== null && !Array.isArray(value);

// ---------------------------------------------------------------------------
// What views are read, compiled and described with.

/** A request's, or a run's: the project's object and tables, its clock, and an engine. */
export interface ViewsContext {
	store: WarehouseClient;
	project: string;
	clock: Clock;
	/** `QUERY_MAX_BYTES`: the most a view's run may read, and what `max_bytes` may only lower. */
	maxBytes: number;
	/** The synced tables, as SQL reads them. */
	warehouse: () => Promise<readonly WarehouseTableRef[]>;
	/** `exchange_rate` and the revenue views (§5.35). */
	revenue: () => Promise<readonly SqlView[]>;
	/** What reads `persons.revenue` and its kin, for a text that names them (§5.35). */
	revenueReads?: (text: string) => Promise<RevenueReads | { refused: string } | undefined>;
	/** What answers the query that describes a view's columns, and what it is built for. */
	answering?: () => Answering;
	/** Whether the deployment can materialize: `MODEL_RUNS`, `TABLES` and a writing catalog token. */
	materializes?: boolean;
}

/** The kinds of sync frequency PostHog offers a view, coarsest last (`SYNC_FREQUENCY_CHOICES`). */
export const SYNC_FREQUENCIES = [
	"never",
	"15min",
	"30min",
	"1hour",
	"6hour",
	"12hour",
	"24hour",
	"7day",
	"30day",
] as const;

/** What `materialize` enables at when none is sent (`DEFAULT_MATERIALIZE_SYNC_FREQUENCY`). */
export const DEFAULT_MATERIALIZE_FREQUENCY = "24hour";

/**
 * The most nested views one read expands: PostHog's bound
 * (`DEFAULT_RESOLUTION_MAX_VIEW_DEPTH`) is 100, but DataFusion's parser —
 * Basin SQL's, and the one a query is checked with here — takes about 40
 * views inside one another before its recursion limit refuses the text, so
 * 32, leaving the reader's own subqueries room (API.md §5.37).
 */
export const MAX_VIEW_DEPTH = 32;

/** A view's SQL: as `POST /v0/sql` takes it, and at most this long. */
const MAX_QUERY_LENGTH = 20_000;

/** The engine a materialized view is suspended on, in `suspended`: one here. */
const ENGINE = "basin_sql";

/** The built-in tables a view reads, by node. */
const BUILT_IN = new Set(["events", "persons", "groups"]);

// ---------------------------------------------------------------------------
// Views in SQL (§6.2): compiled where read.

/** A view's own window, resolved now in its zone; none where it names none. */
export function ownWindow(query: ViewQuery, clock: Clock): TimeWindow | undefined {
	if (!query.window) return undefined;
	const zone = Zone.of(
		query.timezone && knownZone(query.timezone) ? query.timezone : (clock.zone?.name ?? "UTC"),
	);
	const given = query.window.from === "all" ? { ...query.window, from: 0 } : query.window;
	return windowOf(given, "-7d", { ...clock, zone }, "query.window", false);
}

/** A column name as SQL writes it, quoted. */
const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** What compiling a view needs besides its text: the tables, the revenue views, and what it reads revenue with. */
interface Compiling {
	clock: Clock;
	warehouse: readonly WarehouseTableRef[];
	revenue: readonly SqlView[];
	revenueReads?: RevenueReads | { refused: string } | undefined;
	/** Whether a materialized view is read from its table: unless `"materialized": false`. */
	materialized: boolean;
}

/**
 * The project's views as SQL reads them (§5.37): each a CTE of its own,
 * `__view_<n>`, defined where a query reads it — its table, where it is
 * materialized and owes no rebuild; else its own query, compiled with its
 * own window as `POST /v0/sql` would compile it, the views it reads inside
 * it. `stack` is the views being compiled: one met again is a cycle, and
 * more than a hundred deep is refused, PostHog's bounds.
 */
export function viewsInSql(
	views: readonly StoredView[],
	compiling: Compiling,
	stack: readonly string[] = [],
	/** Views expanded so far, the one being saved not among them. */
	depth = 0,
): SqlView[] {
	const ordered = [...views].sort((a, b) => (a.id < b.id ? -1 : 1));
	return ordered.map((view, index): SqlView => {
		const cte = `__view_${index}`;
		const common = {
			name: view.name,
			cte,
			uses: [],
			columns: [],
			description: view.description ?? "",
		};
		const table = view.table;
		if (compiling.materialized && view.is_materialized && table && !view.owes_rebuild) {
			const columns = table.columns.map((column) => column.name);
			const sql = `SELECT ${columns.map(quoted).join(", ")} FROM ${table.namespace}.${table.table}`;
			return {
				...common,
				sql: { r2sql: sql, duckdb: sql },
				scans: [{ location: `${table.namespace}.${table.table}`, columns }],
			};
		}
		return {
			...common,
			scans: [],
			make: (made) => {
				const initial = stack[0];
				const resolving =
					initial !== undefined && initial !== view.name ? ` while resolving '${initial}'` : "";
				if (stack.includes(view.name)) {
					throw new SqlError(
						"refused",
						`Circular dependency detected in view '${view.name}'${resolving}`,
					);
				}
				if (depth + 1 > MAX_VIEW_DEPTH) {
					throw new SqlError(
						"refused",
						`View resolution depth ${depth + 1} exceeded max ${MAX_VIEW_DEPTH}${initial === undefined ? "" : ` while resolving '${initial}'`}`,
					);
				}
				const window = ownWindow(view.query, compiling.clock);
				const compiled = compileSql(
					{
						query: view.query.query,
						project_id: made.project,
						...(window ? { window } : {}),
						...(compiling.warehouse.length ? { warehouse: compiling.warehouse } : {}),
						views: [
							...compiling.revenue,
							...viewsInSql(views, compiling, [...stack, view.name], depth + 1),
						],
						...(compiling.revenueReads ? { revenue: compiling.revenueReads } : {}),
					},
					{
						catalog: made.catalog,
						dialect: made.dialect.name,
						lag_ms: made.lag,
						...(made.late ? { late: made.late } : {}),
					},
				);
				return { sql: compiled.sql, scans: compiled.plan.scans ?? [] };
			},
		};
	});
}

/** Whether any of these texts names a person's or a group's revenue, as `sqlRevenue` asks. */
const namesRevenue = (text: string) =>
	/\b(revenue|mrr)\b/i.test(text) && /\b(persons|groups)\b/i.test(text);

/**
 * Every view SQL reads (§6.2): `exchange_rate` and the revenue views, then
 * the project's own. What `POST /v0/sql`, exports and SQL endpoints read
 * with; `materialized: false` reads every view's definition.
 */
export async function sqlViewsOf(
	ctx: ViewsContext,
	options: { materialized?: boolean; query?: string } = {},
): Promise<{ views: SqlView[]; revenueReads?: RevenueReads | { refused: string } }> {
	const [revenue, stored] = await Promise.all([ctx.revenue(), ctx.store.views()]);
	if (stored.length === 0) return { views: [...revenue] };
	const warehouse = await ctx.warehouse();
	const texts = stored.map((one) => one.view.query.query);
	const revenueReads =
		ctx.revenueReads && texts.some(namesRevenue)
			? await ctx.revenueReads(texts.find(namesRevenue) as string)
			: undefined;
	const own = viewsInSql(
		stored.map((one) => one.view),
		{
			clock: ctx.clock,
			warehouse,
			revenue,
			...(revenueReads ? { revenueReads } : {}),
			materialized: options.materialized !== false,
		},
	);
	return { views: [...revenue, ...own], ...(revenueReads ? { revenueReads } : {}) };
}

// ---------------------------------------------------------------------------
// Checking a view: its name, its query, its columns.

/** PostHog's reserved namespace (`is_reserved_system_name`). */
const isSystem = (name: string) => name === "system" || name.startsWith("system.");

/** A view's name: lower-case identifiers, dotted, each part an SQL name. */
const VIEW_NAME = /^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)*$/;

/**
 * A name as PostHog's `validate_saved_query_name` and the serializer check
 * one, in their words: not PostHog's system namespace, of the characters a
 * name SQL reads may have, and not a table or view the project has.
 */
async function checkName(ctx: ViewsContext, raw: unknown, selfId?: string): Promise<string> {
	if (raw === undefined || raw === null)
		throw invalid("required", "This field is required.", "name");
	if (typeof raw !== "string") throw invalid("invalid", "Not a valid string.", "name");
	const name = raw.trim();
	if (name === "") throw invalid("blank", "This field may not be blank.", "name");
	if ([...name].length > 128)
		throw invalid("max_length", "Ensure this field has no more than 128 characters.", "name");
	if (isSystem(name)) {
		throw invalid(
			"invalid_value",
			"The system namespace is reserved for built-in tables. Choose a different view name.",
			"name",
		);
	}
	if (name.startsWith("__")) {
		throw invalid(
			"invalid_value",
			`${name} is not a valid view name. Names starting '__' are this API's own.`,
			"name",
		);
	}
	if (!VIEW_NAME.test(name)) {
		throw invalid(
			"invalid_value",
			`${name} is not a valid view name. View names can only contain lower-case letters, numbers, '_' and '.', each part starting with a letter or '_'`,
			"name",
		);
	}
	const [tables, revenue, views] = await Promise.all([
		ctx.warehouse(),
		ctx.revenue(),
		ctx.store.views(),
	]);
	const taken =
		BUILT_IN.has(name) ||
		tables.some((table) => table.name === name || table.keys.includes(name)) ||
		revenue.some((view) => view.name.toLowerCase() === name) ||
		views.some((one) => one.view.name === name && one.view.id !== selfId);
	if (taken) {
		throw invalid(
			"invalid_value",
			"A table or view with this name already exists. Choose a different name.",
			"name",
		);
	}
	return name;
}

/** A query's shape, PostHog's `validate_query`, as plovent SQL: `{kind: "sql", query, window, timezone}`. */
function readQuery(raw: unknown): ViewQuery {
	if (!isObject(raw)) {
		throw invalid(
			"invalid_value",
			`Query must be a JSON object with a "query" key, got ${raw === null ? "NoneType" : Array.isArray(raw) ? "list" : typeof raw === "string" ? "str" : typeof raw === "number" ? "int" : typeof raw === "boolean" ? "bool" : "dict"}. Example: {"kind": "sql", "query": "SELECT event, count(*) AS n FROM events GROUP BY event", "window": {"from": "-30d"}}`,
			"query",
		);
	}
	for (const key of Object.keys(raw)) {
		if (!["kind", "query", "window", "timezone"].includes(key)) {
			throw invalid(
				"unknown_field",
				`\`query.${key}\` is not a field of a view's query; it takes \`kind\`, \`query\`, \`window\` and \`timezone\``,
				`query.${key}`,
			);
		}
	}
	if (typeof raw.query !== "string" || raw.query.trim() === "") {
		throw invalid(
			"invalid_value",
			'Query object must contain a non-empty "query" key with the SQL string.',
			"query",
		);
	}
	if (raw.kind !== undefined && raw.kind !== "sql") {
		throw invalid(
			"invalid_value",
			'`query.kind` is `"sql"`: a view is plovent SQL (§6), not HogQL',
			"query.kind",
		);
	}
	if (raw.query.length > MAX_QUERY_LENGTH) {
		throw invalid(
			"invalid_value",
			`Ensure this field has no more than ${MAX_QUERY_LENGTH} characters.`,
			"query.query",
		);
	}
	const query: ViewQuery = { kind: "sql", query: raw.query };
	if (raw.window !== undefined && raw.window !== null) {
		const window = raw.window;
		const instant = (value: unknown) => typeof value === "string" || typeof value === "number";
		if (
			!isObject(window) ||
			Object.keys(window).some((key) => key !== "from" && key !== "to") ||
			(window.from !== undefined && !instant(window.from)) ||
			(window.to !== undefined && !instant(window.to))
		) {
			throw invalid(
				"invalid_value",
				'`query.window` is `{"from", "to"}`, each an instant (§3.4), or `"from": "all"`',
				"query.window",
			);
		}
		query.window = {
			...(window.from === undefined ? {} : { from: window.from as string | number }),
			...(window.to === undefined ? {} : { to: window.to as string | number }),
		};
	}
	if (raw.timezone !== undefined && raw.timezone !== null) {
		if (typeof raw.timezone !== "string" || !knownZone(raw.timezone)) {
			throw invalid(
				"invalid_value",
				`\`query.timezone\` must be an IANA time zone, such as \`Europe/Berlin\` or \`UTC\`; \`${String(raw.timezone)}\` is not one`,
				"query.timezone",
			);
		}
		query.timezone = raw.timezone;
	}
	return query;
}

/** What a view is compiled to, and what it reads as nodes. */
interface CompiledView {
	compiled: Compiled;
	parents: string[];
	window: TimeWindow | undefined;
}

/** An error about the query said as PostHog says one: "Invalid query: …", at `query`. */
function invalidQuery(error: unknown): unknown {
	const said = refusal(error);
	if (!(said instanceof ApiError)) return said;
	return new ApiError(said.status, {
		...said.body,
		detail: `Invalid query: ${said.body.detail}`,
		attr: said.body.attr === "window" ? "query.window" : "query",
	});
}

/**
 * A view's query compiled as SQL reads it, with its own window, against the
 * project's tables and views — `views` as they would be once it is saved —
 * in PostHog's order and words: placeholders refused, then the query
 * compiled ("Invalid query: …"), a cycle refused ("Model contains a cycle"),
 * and one reading `events` without a window refused.
 */
async function compileView(
	ctx: ViewsContext,
	name: string,
	query: ViewQuery,
	views: readonly StoredView[],
	/** The catalog and dialect, as SQL takes them: the project is the ask's, `ctx.project`. */
	build: TableOptions,
	/** Whether the views it reads are read from their tables, as a run reads them; a save checks their definitions. */
	materialized = false,
): Promise<CompiledView> {
	let placeholders: ReturnType<typeof placeholdersIn>;
	try {
		placeholders = placeholdersIn(query.query);
	} catch (error) {
		throw invalidQuery(error);
	}
	const variable = placeholders[0];
	if (variable) {
		throw invalid(
			"invalid_value",
			`Variables like :${variable.name} are not allowed in views`,
			"query",
		);
	}
	const window = ownWindow(query, ctx.clock);
	const [warehouse, revenue] = await Promise.all([ctx.warehouse(), ctx.revenue()]);
	const revenueReads =
		ctx.revenueReads && [query.query, ...views.map((view) => view.query.query)].some(namesRevenue)
			? await ctx.revenueReads(query.query)
			: undefined;
	const compiling: Compiling = {
		clock: ctx.clock,
		warehouse,
		revenue,
		...(revenueReads ? { revenueReads } : {}),
		materialized,
	};
	let compiled: Compiled;
	try {
		compiled = compileSql(
			{
				query: query.query,
				project_id: ctx.project,
				...(window ? { window } : {}),
				...(warehouse.length ? { warehouse } : {}),
				views: [...revenue, ...viewsInSql(views, compiling, [name])],
				...(revenueReads ? { revenue: revenueReads } : {}),
			},
			build,
		);
	} catch (error) {
		if (error instanceof SqlError) {
			if (error.message.startsWith("Circular dependency detected")) {
				throw invalid("invalid_value", "Model contains a cycle", "query");
			}
			if (error.message.startsWith("parameters are not available")) {
				throw invalid(
					"invalid_value",
					"Filters and placeholder expressions are not allowed in views",
					"query",
				);
			}
			if (error.reason === "window") {
				throw invalid(
					"missing_field",
					'A view that reads `events` keeps its own `window`, such as {"from": "-30d"}, or {"from": "all"}: its rows are its query\'s over that window, whoever reads it',
					"query.window",
				);
			}
		}
		throw invalidQuery(error);
	}
	const byName = new Map(views.map((view) => [view.name, view.id]));
	const parents = [
		...compiled.reads.tables.map(posthogNode),
		...compiled.reads.warehouse.map(tableNode),
		...compiled.reads.views.map((read) => {
			const id = byName.get(read);
			return id ?? posthogNode(read);
		}),
	];
	return { compiled, parents, window };
}

/** The window a view's columns are described over: its last five minutes, one query at Basin SQL's least bill. */
const DESCRIBE_MS = 5 * 60_000;

/**
 * A view's columns, as Basin SQL describes `SELECT * FROM (<view>) LIMIT 0`
 * over its last five minutes — what PostHog's `get_columns` runs the query
 * for. Where the engine describes no columns, one row's are read.
 */
async function describeColumns(
	ctx: ViewsContext,
	name: string,
	query: ViewQuery,
	views: readonly StoredView[],
): Promise<ViewColumn[]> {
	const answering = ctx.answering?.();
	if (!answering) {
		throw notConfigured(
			"a view's columns are described by R2 SQL: set R2_SQL_ACCOUNT_ID, R2_SQL_BUCKET and R2_SQL_TOKEN",
		);
	}
	const build = answering.build ?? {};
	const now = ctx.clock.now;
	const recent: ViewQuery = {
		...query,
		...(query.window ? { window: { from: now - DESCRIBE_MS, to: now } } : {}),
	};
	const { compiled } = await compileView(ctx, name, recent, views, build);
	const run = async (limit: number) => {
		const sql = `SELECT * FROM (${compiled.sql}) AS __described LIMIT ${limit}`;
		const answer = await streamOf(answering.engine, { ...compiled.plan, sql });
		const rows = answer.rows[Symbol.asyncIterator]();
		const first = await rows.next();
		const described = answer.columns?.() ?? null;
		await rows.return?.();
		return { described, first: first.done ? undefined : first.value };
	};
	try {
		const { described } = await run(0);
		if (described)
			return described.map((column) => ({ name: column.name, type: typeOf(column.type) }));
		const { first } = await run(1);
		return Object.entries(first ?? {}).map(([column, value]) => ({
			name: column,
			type:
				typeof value === "number"
					? Number.isInteger(value)
						? "integer"
						: "float"
					: typeof value === "boolean"
						? "boolean"
						: "string",
		}));
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw invalid("invalid_value", `Failed to retrieve types for view: ${message}`, "query");
	}
}

// ---------------------------------------------------------------------------
// Shapes.

const iso = (ms: number | null | undefined) =>
	ms === null || ms === undefined ? null : new Date(ms).toISOString();

/** A view's status, last run and error, from the run that serves it (`view_state.py`). */
function stateOf({ view, serving }: ViewWithRun) {
	if (!serving) return { status: view.status, last_run_at: null, latest_error: null };
	const edited = view.status === "Modified" && view.updated_at > serving.last_run_at;
	return {
		status: edited ? view.status : serving.status,
		last_run_at: iso(serving.last_run_at),
		latest_error: serving.error,
	};
}

const suspendedOf = (view: StoredView) =>
	view.suspended
		? {
				[ENGINE]: {
					at: iso(view.suspended.at),
					reason: view.suspended.reason,
					job_id: view.suspended.job_id,
				},
			}
		: {};

/** A view as `GET /v0/warehouse_saved_queries/{id}` answers it: PostHog's fields where it has them. */
export function viewJson(one: ViewWithRun) {
	const { view } = one;
	const state = stateOf(one);
	return {
		id: view.id,
		deleted: view.deleted,
		name: view.name,
		query: view.query,
		incremental: view.incremental,
		incremental_state: incrementalStateJson(view.incremental_state),
		has_incremental_history: hasIncrementalHistory({
			incremental_config: view.incremental,
			incremental_state: view.incremental_state,
		}),
		created_by: view.created_by,
		created_at: iso(view.created_at),
		updated_at: iso(view.updated_at),
		description: view.description,
		sync_frequency: view.sync_frequency,
		max_bytes: view.max_bytes,
		columns: view.columns,
		status: state.status,
		last_run_at: state.last_run_at,
		latest_error: state.latest_error,
		managed_viewset_kind: null,
		latest_history_id: view.query_revision,
		is_materialized: view.is_materialized,
		origin: view.origin,
		suspended: suspendedOf(view),
		table: view.table
			? {
					generation: view.table.generation,
					rows: view.table.rows,
					bytes: view.table.bytes,
					materialized_at: iso(view.table.materialized_at),
				}
			: null,
		owes_rebuild: view.owes_rebuild !== null,
		lineage_issue:
			one.unresolved.length > 0 ? { kind: "unresolved", detail: one.unresolved.join(", ") } : null,
	};
}

/** A view as the list answers it: PostHog's minimal serializer, its columns only where asked. */
function viewListJson(one: ViewWithRun, columns: boolean) {
	const { view } = one;
	const state = stateOf(one);
	return {
		id: view.id,
		deleted: view.deleted,
		name: view.name,
		created_by: view.created_by,
		created_at: iso(view.created_at),
		description: view.description,
		sync_frequency: view.sync_frequency,
		columns: columns ? view.columns : [],
		status: state.status,
		last_run_at: state.last_run_at,
		managed_viewset_kind: null,
		latest_error: state.latest_error,
		is_materialized: view.is_materialized,
		is_incremental: incrementalConfigOf(view.incremental) !== null,
		origin: view.origin,
	};
}

/** A run of a view, PostHog's `DataModelingJob` fields and what it read and cost. */
export function jobJson(job: ModelJob) {
	return {
		id: job.id,
		saved_query_id: job.view_id,
		status: job.status,
		run_mode: job.run_mode,
		full_refresh_reason: job.full_refresh_reason,
		rows_materialized: job.rows_materialized,
		error: job.error,
		created_at: iso(job.created_at),
		last_run_at: iso(job.last_run_at),
		updated_at: iso(job.updated_at),
		workflow_id: job.workflow_id,
		workflow_run_id: job.workflow_id,
		rows_expected: null,
		trigger: job.trigger,
		estimate: job.estimate,
		scanned_bytes: job.scanned_bytes,
		billed_bytes: job.billed_bytes,
		cost_usd: job.cost_usd,
	};
}

// ---------------------------------------------------------------------------
// The routes.

const noView = () => notFound("Not found.");

/** A refusal from the object, as the API says it. */
function refused(refusal: ModelRefusal): ApiError {
	const { status, code, detail, attr, extra } = refusal.refused;
	return new ApiError(status, {
		type: status >= 500 ? "server_error" : "validation_error",
		code,
		detail,
		...(attr === undefined ? {} : { attr }),
		...(extra === undefined ? {} : { extra }),
	});
}

/** A view of the project, live, with its serving run; 404 in PostHog's words otherwise. */
async function viewOf(ctx: ViewsContext, id: string): Promise<ViewWithRun> {
	const found = await ctx.store.view(id);
	if (!found) throw noView();
	return found;
}

/** `include_columns`, DRF's boolean. */
function booleanParam(value: string | null, attr: string): boolean | undefined {
	if (value === null) return undefined;
	const v = value.toLowerCase();
	if (["true", "1", "yes", "on", "t", "y"].includes(v)) return true;
	if (["false", "0", "no", "off", "f", "n"].includes(v)) return false;
	throw invalid("invalid", "Must be a valid boolean.", attr);
}

/** A whole number of a page's parameter, in DRF's words. */
function wholeOf(value: string | null, attr: string, min: number, max: number): number | undefined {
	if (value === null) return undefined;
	if (!/^\d+$/.test(value)) throw invalid("invalid", "A valid integer is required.", attr);
	return Math.min(Math.max(Number(value), min), max);
}

/** `GET /v0/warehouse_saved_queries`: the live views, newest first, PostHog's page of 1,000. */
export async function listViews(ctx: ViewsContext, url: URL) {
	const params = readParams(url, ["search", "limit", "offset", "include_columns"]);
	const columns = booleanParam(params.get("include_columns"), "include_columns") ?? true;
	const limit = wholeOf(params.get("limit"), "limit", 1, 1000) ?? 1000;
	const offset = wholeOf(params.get("offset"), "offset", 0, Number.MAX_SAFE_INTEGER) ?? 0;
	const search = params.get("search")?.trim().toLowerCase() ?? "";
	const all = (await ctx.store.views()).filter(
		(one) => !search || one.view.name.toLowerCase().includes(search),
	);
	const page = all.slice(offset, offset + limit);
	return {
		views: page.map((one) => viewListJson(one, columns)),
		count: all.length,
		has_more: offset + limit < all.length,
	};
}

/** The fields a write takes; and those PostHog reads back only, which a write of them leaves alone. */
const WRITE_FIELDS = [
	"name",
	"query",
	"description",
	"sync_frequency",
	"max_bytes",
	"edited_history_id",
	"soft_update",
	"incremental",
];
const READ_ONLY_FIELDS = new Set([
	"id",
	"deleted",
	"created_by",
	"created_at",
	"updated_at",
	"columns",
	"incremental_state",
	"has_incremental_history",
	"status",
	"last_run_at",
	"managed_viewset_kind",
	"sync_frequency_bounds",
	"latest_error",
	"latest_history_id",
	"is_materialized",
	"origin",
	"suspended",
	"table",
	"owes_rebuild",
	"lineage_issue",
]);
/** PostHog's fields not built here, refused by name (§5.37). */
const REFUSED_FIELDS: Record<string, string> = {
	folder_id: "Folders are not built here",
	dag_id: "There is one lineage graph a project here, so no DAG to place a view in",
	types:
		"A view's columns are what Basin SQL describes its query as answering, never a client's types",
	is_test: "Test views are not built here",
};

function checkFields(body: Json): void {
	for (const key of Object.keys(body)) {
		const why = REFUSED_FIELDS[key];
		if (why) throw invalid("invalid_value", `\`${key}\` is not taken: ${why}`, key);
		if (!WRITE_FIELDS.includes(key) && !READ_ONLY_FIELDS.has(key)) {
			throw invalid(
				"unknown_field",
				`\`${key}\` is not a field of a view; it takes ${WRITE_FIELDS.map((one) => `\`${one}\``).join(", ")}`,
				key,
			);
		}
	}
}

function readFrequency(value: unknown, attr = "sync_frequency"): string | null {
	if (value === null) return null;
	if (typeof value !== "string" || !(SYNC_FREQUENCIES as readonly string[]).includes(value)) {
		const shown = typeof value === "string" ? value : JSON.stringify(value);
		throw invalid("invalid_choice", `"${shown}" is not a valid choice.`, attr);
	}
	return value === "never" ? null : value;
}

function readDescription(value: unknown): string | null {
	if (value === null || value === undefined) return null;
	if (typeof value !== "string") throw invalid("invalid", "Not a valid string.", "description");
	if (value.length > 4000)
		throw invalid(
			"max_length",
			"Ensure this field has no more than 4000 characters.",
			"description",
		);
	return value === "" ? null : value;
}

function readMaxBytes(ctx: ViewsContext, value: unknown): number | null {
	if (value === null) return null;
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
		throw invalid("invalid", "A valid integer is required.", "max_bytes");
	if (value > ctx.maxBytes) {
		throw invalid(
			"invalid_value",
			`\`max_bytes\` can lower this deployment's limit, ${ctx.maxBytes} bytes, not raise it`,
			"max_bytes",
		);
	}
	return value;
}

/** Whether a write needs `sql:read`: its query, or a cadence that will run it (`assert_user_can_read_query`). */
export function writeScope(body: unknown): Scope | null {
	if (!isObject(body)) return null;
	const frequency = body.sync_frequency;
	if (body.query !== undefined || (typeof frequency === "string" && frequency !== "never"))
		return "sql:read";
	return null;
}

/**
 * `POST /v0/warehouse_saved_queries`: a view made; or, where a live view has
 * the name, that one changed instead, 200 — PostHog's upsert.
 */
export async function createView(
	ctx: ViewsContext,
	raw: unknown,
	by: string,
): Promise<{ status: 200 | 201; body: unknown }> {
	if (!isObject(raw))
		throw invalid(
			"invalid",
			`Invalid data. Expected a dictionary, but got ${Array.isArray(raw) ? "list" : typeof raw}.`,
		);
	checkFields(raw);
	const named = typeof raw.name === "string" ? raw.name.trim() : null;
	const existing =
		named === null ? undefined : (await ctx.store.views()).find((one) => one.view.name === named);
	if (existing) {
		const changed = await updateView(ctx, existing.view.id, { ...raw, name: undefined }, by);
		return { status: 200, body: changed };
	}
	const name = await checkName(ctx, raw.name);
	if (raw.query === undefined) throw invalid("required", "This field is required.", "query");
	const query = readQuery(raw.query);
	const description = readDescription(raw.description);
	const frequency = raw.sync_frequency === undefined ? null : readFrequency(raw.sync_frequency);
	const maxBytes = raw.max_bytes === undefined ? null : readMaxBytes(ctx, raw.max_bytes);
	const incremental = raw.incremental === undefined ? null : readIncremental(raw.incremental);
	const views = (await ctx.store.views()).map((one) => one.view);
	const build = ctx.answering?.().build ?? {};
	const { parents } = await compileView(ctx, name, query, views, build);
	// An incremental setting is held to what its query can serve, PostHog's `validate` (§5.37).
	await checkSave(incremental, query, () => eligibilityTables(ctx));
	const columns = raw.soft_update === true ? [] : await describeColumns(ctx, name, query, views);
	// What the revenue views it reads read, for its target's bounds (§5.37).
	await noteRevenueLineage(ctx.store, ctx.revenue, parents);
	const made = await ctx.store.createView({
		name,
		query,
		description,
		columns,
		parents,
		sync_frequency: frequency,
		max_bytes: maxBytes,
		by,
		incremental,
	});
	if (isModelRefusal(made)) throw refused(made);
	return { status: 201, body: await viewDetail(ctx, made.id) };
}

/**
 * A view as its own route, a create and a change answer it: with every
 * cadence it may take, and what withholds the rest (`sync_frequency_bounds`),
 * which the list leaves out, as PostHog's does.
 */
async function viewDetail(ctx: ViewsContext, id: string) {
	const [one, bounds] = await Promise.all([viewOf(ctx, id), ctx.store.viewFrequencyBounds(id)]);
	return { ...viewJson(one), sync_frequency_bounds: bounds };
}

/** `GET /v0/warehouse_saved_queries/{id}`. */
export async function viewAt(ctx: ViewsContext, id: string) {
	return viewDetail(ctx, id);
}

/**
 * `PATCH /v0/warehouse_saved_queries/{id}`: PostHog's `update`. A changed
 * query is checked, compiled and described before the object takes it, and
 * the object refuses it where it was changed since the revision named.
 */
export async function updateView(
	ctx: ViewsContext,
	id: string,
	raw: unknown,
	_by: string,
): Promise<unknown> {
	if (!isObject(raw))
		throw invalid(
			"invalid",
			`Invalid data. Expected a dictionary, but got ${Array.isArray(raw) ? "list" : typeof raw}.`,
		);
	checkFields(raw);
	const { view } = await viewOf(ctx, id);
	const name = raw.name === undefined ? undefined : await checkName(ctx, raw.name, id);
	const query = raw.query === undefined ? undefined : readQuery(raw.query);
	const description = raw.description === undefined ? undefined : readDescription(raw.description);
	const frequency =
		raw.sync_frequency === undefined ? undefined : readFrequency(raw.sync_frequency);
	const maxBytes = raw.max_bytes === undefined ? undefined : readMaxBytes(ctx, raw.max_bytes);
	// Read over the setting kept; the query sent, or the one kept, is held to the setting (§5.37).
	const incremental =
		raw.incremental === undefined ? undefined : readIncremental(raw.incremental, view.incremental);
	const setting = incremental === undefined ? view.incremental : incremental;
	const softUpdate = raw.soft_update === true;
	const edited =
		raw.edited_history_id === undefined || raw.edited_history_id === null
			? null
			: String(raw.edited_history_id);
	let parents: string[] | undefined;
	let columns: ViewColumn[] | undefined;
	const queryChanged =
		query !== undefined &&
		(query.query !== view.query.query ||
			JSON.stringify(query.window ?? null) !== JSON.stringify(view.query.window ?? null) ||
			(query.timezone ?? null) !== (view.query.timezone ?? null));
	if (query !== undefined) {
		// Advisory, before paying for a description: the object checks again as it writes.
		const stale =
			queryChanged &&
			!softUpdate &&
			(edited ?? "").replaceAll("-", "").toLowerCase() !==
				view.query_revision.replaceAll("-", "").toLowerCase();
		if (stale) {
			throw invalid(
				"invalid_value",
				"The query was modified by someone else.",
				"edited_history_id",
			);
		}
		const others = (await ctx.store.views()).map((one) => one.view);
		const asIfSaved = others.map((one) =>
			one.id === id ? { ...one, name: name ?? one.name, query } : one,
		);
		parents = (
			await compileView(ctx, name ?? view.name, query, asIfSaved, ctx.answering?.().build ?? {})
		).parents;
		await checkSave(setting, query, () => eligibilityTables(ctx));
		if (queryChanged && !softUpdate)
			columns = await describeColumns(ctx, name ?? view.name, query, asIfSaved);
		await noteRevenueLineage(ctx.store, ctx.revenue, parents);
	} else await checkSave(setting, view.query, () => eligibilityTables(ctx));
	const changed = await ctx.store.updateView(id, {
		...(name === undefined ? {} : { name }),
		...(query === undefined ? {} : { query }),
		...(parents === undefined ? {} : { parents }),
		...(columns === undefined ? {} : { columns }),
		edited_history_id: edited,
		soft_update: softUpdate,
		...(description === undefined ? {} : { description }),
		...(frequency === undefined ? {} : { sync_frequency: frequency }),
		...(maxBytes === undefined ? {} : { max_bytes: maxBytes }),
		...(incremental === undefined ? {} : { incremental }),
	});
	if (changed === null) throw noView();
	if (isModelRefusal(changed)) throw refused(changed);
	return viewDetail(ctx, id);
}

/** `DELETE /v0/warehouse_saved_queries/{id}`: refused while anything reads it, naming what. */
export async function deleteView(ctx: ViewsContext, id: string): Promise<void> {
	const done = await ctx.store.deleteView(id);
	if (done === null) throw noView();
	if (isModelRefusal(done)) throw refused(done);
}

/** Refused where the deployment cannot run views (§5.37): it needs the Workflow and a catalog it writes. */
function canMaterialize(ctx: ViewsContext): void {
	if (!ctx.materializes) {
		throw new ApiError(501, {
			type: "invalid_request",
			code: "not_configured",
			detail:
				"materializing a view needs the MODEL_RUNS Workflow, the TABLES bucket and a catalog token that writes, R2_CATALOG_TOKEN",
		});
	}
}

/** `POST …/{id}/materialize`: `{sync_frequency}`, `24hour` unless sent, never `never`; its first run started. */
export async function materializeView(ctx: ViewsContext, id: string, raw: unknown, by: string) {
	const body = raw === undefined || raw === null ? {} : raw;
	if (!isObject(body))
		throw invalid(
			"invalid",
			`Invalid data. Expected a dictionary, but got ${Array.isArray(body) ? "list" : typeof body}.`,
		);
	let frequency = DEFAULT_MATERIALIZE_FREQUENCY;
	if (body.sync_frequency !== undefined) {
		const given = body.sync_frequency;
		if (given === "never" || given === null) {
			throw invalid(
				"invalid_choice",
				`"${String(given)}" is not a valid choice.`,
				"sync_frequency",
			);
		}
		frequency = readFrequency(given) as string;
	}
	await viewOf(ctx, id);
	canMaterialize(ctx);
	const done = await ctx.store.materializeView(id, frequency, by);
	if (!done) throw noView();
	// A cadence its lineage withholds, refused before anything was written (§5.37).
	if (isModelRefusal(done)) throw refused(done);
	return { ...viewJson(await viewOf(ctx, id)), run_id: done.runId };
}

/** `POST …/{id}/revert_materialization`: back to a view read inline, its table dropped an hour later. */
export async function revertView(ctx: ViewsContext, id: string) {
	const reverted = await ctx.store.revertView(id);
	if (!reverted) throw noView();
	return viewJson(await viewOf(ctx, id));
}

/** `POST …/{id}/run`: `{full_refresh}`; joins a run of it going, 400 for a view never materialized. */
export async function runView(ctx: ViewsContext, id: string, raw: unknown, by: string) {
	const body = raw === undefined || raw === null ? {} : raw;
	if (!isObject(body))
		throw invalid(
			"invalid",
			`Invalid data. Expected a dictionary, but got ${Array.isArray(body) ? "list" : typeof body}.`,
		);
	const full = body.full_refresh;
	if (full !== undefined && typeof full !== "boolean")
		throw invalid("invalid", "Must be a valid boolean.", "full_refresh");
	await viewOf(ctx, id);
	canMaterialize(ctx);
	const done = await ctx.store.runView(id, full === true, by);
	if (done === null) throw noView();
	if (isModelRefusal(done)) throw refused(done);
	return { run_id: done.runId, joined: done.joined };
}

/** `POST …/{id}/cancel`: the view's running jobs cancelled; 400 where none runs. */
export async function cancelView(ctx: ViewsContext, id: string) {
	const done = await ctx.store.cancelView(id);
	if (done === null) throw noView();
	if (isModelRefusal(done)) throw refused(done);
	return done;
}

/** `POST …/{id}/resume`: `{"resumed"}`, whether it was suspended. */
export async function resumeView(ctx: ViewsContext, id: string) {
	const resumed = await ctx.store.resumeView(id);
	if (resumed === null) throw noView();
	return { resumed };
}

const UUID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

/** `POST …/resume_schedules`: `{view_ids}`; an id not live here is skipped, as PostHog's are. */
export async function resumeSchedules(ctx: ViewsContext, raw: unknown): Promise<void> {
	if (!isObject(raw))
		throw invalid(
			"invalid",
			`Invalid data. Expected a dictionary, but got ${Array.isArray(raw) ? "list" : typeof raw}.`,
		);
	const ids = raw.view_ids;
	if (ids === undefined) throw invalid("required", "This field is required.", "view_ids");
	if (!Array.isArray(ids))
		throw invalid(
			"not_a_list",
			`Expected a list of items but got type "${typeof ids}".`,
			"view_ids",
		);
	if (ids.length === 0) throw invalid("empty", "This list may not be empty.", "view_ids");
	for (const [i, id] of ids.entries()) {
		if (typeof id !== "string" || !UUID.test(id))
			throw invalid("invalid", "Must be a valid UUID.", `view_ids.${i}`);
	}
	for (const id of ids as string[]) await ctx.store.resumeView(id);
}

/**
 * `POST …/check_incremental`: whether a query can be materialized
 * incrementally, without running it — PostHog's answer, against the
 * project's tables and views (`view-incremental.ts`).
 */
export async function checkIncrementalView(ctx: ViewsContext, raw: unknown) {
	return checkIncremental(raw, () => eligibilityTables(ctx));
}

/** `level`: how many hops to walk, 1 at least; none, or null, walks the whole cone. */
function readLevel(raw: unknown): number | null {
	if (raw === undefined || raw === null) return null;
	if (!isObject(raw))
		throw invalid(
			"invalid",
			`Invalid data. Expected a dictionary, but got ${Array.isArray(raw) ? "list" : typeof raw}.`,
		);
	const level = raw.level;
	if (level === undefined || level === null) return null;
	if (typeof level !== "number" || !Number.isInteger(level))
		throw invalid("invalid", "A valid integer is required.", "level");
	if (level < 1)
		throw invalid("min_value", "Ensure this value is greater than or equal to 1.", "level");
	return level;
}

/** A node as the lineage routes name it: a view by id, a synced table by its id, a built-in by name. */
async function identifiers(ctx: ViewsContext, nodes: Iterable<string>): Promise<string[]> {
	const tables = await ctx.store.tables();
	const ids = new Map(tables.map((table) => [table.name, table.id]));
	return [...nodes].map((node) => {
		if (node.startsWith("posthog:")) return node.slice("posthog:".length);
		if (node.startsWith("table:"))
			return ids.get(node.slice("table:".length)) ?? node.slice("table:".length);
		return node;
	});
}

/** `POST …/{id}/ancestors`: what it reads, directly or through other views, within `level` hops. */
export async function ancestors(ctx: ViewsContext, id: string, raw: unknown) {
	const level = readLevel(raw);
	await viewOf(ctx, id);
	const edges = await ctx.store.viewEdges();
	return { ancestors: await identifiers(ctx, reach(edges, [id], "up", level)) };
}

/** `POST …/{id}/descendants`: the views that read it, within `level` hops. */
export async function descendants(ctx: ViewsContext, id: string, raw: unknown) {
	const level = readLevel(raw);
	await viewOf(ctx, id);
	const edges = await ctx.store.viewEdges();
	return { descendants: await identifiers(ctx, reach(edges, [id], "down", level)) };
}

/** `GET …/{id}/dependencies`: how many things it reads directly, and how many views read it. */
export async function dependencies(ctx: ViewsContext, id: string) {
	await viewOf(ctx, id);
	const edges = await ctx.store.viewEdges();
	return {
		upstream_count: reach(edges, [id], "up", 1).size,
		downstream_count: reach(edges, [id], "down", 1).size,
	};
}

/** `GET …/{id}/run_history`: its five newest runs, by when each ran. */
export async function runHistory(ctx: ViewsContext, id: string) {
	await viewOf(ctx, id);
	const { jobs } = await ctx.store.modelJobs({ viewId: id, limit: 1000 });
	const newest = [...jobs].sort((a, b) => b.last_run_at - a.last_run_at).slice(0, 5);
	return {
		run_history: newest.map((job) => ({ status: job.status, timestamp: iso(job.last_run_at) })),
	};
}

const LOG_LEVELS = new Set(["DEBUG", "LOG", "INFO", "WARN", "ERROR"]);

/** `GET …/{id}/logs`: its runs' lines, newest first, kept 30 days, read as a table's syncs' are. */
export async function viewLogs(ctx: ViewsContext, id: string, url: URL) {
	await viewOf(ctx, id);
	const params = readParams(url, ["limit", "after", "before", "level", "search", "instance_id"]);
	const limit = wholeOf(params.get("limit"), "limit", 1, 500) ?? 50;
	const time = (name: string) => {
		const value = params.get(name);
		if (value === null) return undefined;
		const at = Date.parse(value);
		if (Number.isNaN(at))
			throw invalid("invalid_value", "after and before must be ISO 8601 timestamps.", name);
		return at;
	};
	const before = time("before");
	const after = time("after") ?? (before ?? ctx.clock.now) - 7 * 24 * 3_600_000;
	const levels = (params.get("level") ?? "")
		.split(",")
		.map((level) => level.trim().toUpperCase())
		.filter(Boolean);
	for (const level of levels) {
		if (!LOG_LEVELS.has(level))
			throw invalid("invalid_choice", `"${level}" is not a valid choice.`, "level");
	}
	const search = params.get("search") ?? undefined;
	const instance = params.get("instance_id") ?? undefined;
	const results = await ctx.store.viewLogs(id, {
		limit,
		after,
		...(before === undefined ? {} : { before }),
		...(levels.length ? { levels } : {}),
		...(search ? { search } : {}),
		...(instance ? { instanceId: instance } : {}),
	});
	return { results };
}

const STATUSES = new Set(["Running", "Completed", "Failed", "Cancelled", "Skipped"]);

/** `GET /v0/data_modeling_jobs`: runs newest first, `saved_query_id` and `status`, 10 a page, 100 most. */
export async function listJobs(ctx: ViewsContext, url: URL) {
	const params = readParams(url, ["saved_query_id", "status", "limit", "offset"]);
	const status = params.get("status");
	if (status !== null && !STATUSES.has(status))
		throw invalid(
			"invalid_choice",
			`Select a valid choice. ${status} is not one of the available choices.`,
			"status",
		);
	const limit = wholeOf(params.get("limit"), "limit", 1, 100) ?? 10;
	const offset = wholeOf(params.get("offset"), "offset", 0, Number.MAX_SAFE_INTEGER) ?? 0;
	const viewId = params.get("saved_query_id") ?? undefined;
	const { jobs, count } = await ctx.store.modelJobs({
		...(viewId ? { viewId } : {}),
		...(status ? { status: status as ModelJob["status"] } : {}),
		limit,
		offset,
	});
	return { jobs: jobs.map(jobJson), count, has_more: offset + jobs.length < count };
}

/** `GET /v0/data_modeling_jobs/{id}`. */
export async function jobAt(ctx: ViewsContext, id: string) {
	const job = await ctx.store.modelJob(id);
	if (!job) throw notFound("Not found.");
	return jobJson(job);
}

/** `GET /v0/data_modeling_jobs/running`. */
export async function runningJobs(ctx: ViewsContext) {
	return { jobs: (await ctx.store.runningModelJobs()).map(jobJson) };
}

/** `GET /v0/data_modeling_jobs/recent`: each view's newest run that is not running, a skip included. */
export async function recentJobs(ctx: ViewsContext) {
	return { jobs: (await ctx.store.recentModelJobs()).map(jobJson) };
}

// ---- Nodes ---------------------------------------------------------------------

/** The graph's nodes: every live view, and every table a view reads. */
async function graph(ctx: ViewsContext) {
	const [views, edges, tables, cadences] = await Promise.all([
		ctx.store.views(),
		ctx.store.viewEdges(),
		ctx.store.tables(),
		ctx.store.viewCadences(),
	]);
	return { views, edges, tables, cadences };
}

type Graph = Awaited<ReturnType<typeof graph>>;

/** A node, PostHog's `NodeSerializer` fields but its DAG's and a metric's. */
function nodeJson(id: string, g: Graph) {
	const view = g.views.find((one) => one.view.id === id);
	const viewEdges = g.edges.filter((edge) => !edge.source.includes(":"));
	if (view) {
		const { view: v, serving } = view;
		const completed = serving ? null : v.last_run?.status === "Completed" ? v.last_run.at : null;
		return {
			id,
			name: v.name,
			type: v.is_materialized ? "matview" : "view",
			description: v.description ?? "",
			saved_query_id: v.id,
			lineage_issue:
				view.unresolved.length > 0
					? { kind: "unresolved", detail: view.unresolved.join(", "), at: null }
					: null,
			origin: null,
			warehouse_table_id: null,
			created_at: iso(v.created_at),
			updated_at: iso(v.updated_at),
			upstream_count: reach(viewEdges, [id], "up", null).size,
			downstream_count: reach(viewEdges, [id], "down", null).size,
			last_run_at: serving ? null : iso(completed),
			last_run_status: serving?.status ?? v.last_run?.status ?? null,
			last_run_error: serving?.error || null,
			sync_interval: v.sync_frequency,
			suspended: suspendedOf(v),
		};
	}
	const name = id.slice(id.indexOf(":") + 1);
	const synced = id.startsWith("table:")
		? g.tables.find((table) => table.name === name)
		: undefined;
	return {
		id,
		name,
		type: "table",
		description: "",
		saved_query_id: null,
		lineage_issue: null,
		origin: id.startsWith("table:") ? "warehouse" : "posthog",
		warehouse_table_id: synced?.id ?? null,
		created_at: iso(synced?.created_at),
		updated_at: iso(synced?.updated_at),
		upstream_count: 0,
		downstream_count: reach(viewEdges, [id], "down", null).size,
		last_run_at: null,
		last_run_status: null,
		last_run_error: null,
		sync_interval: null,
		suspended: {},
	};
}

/** A node's newest completed run, as `last_run_at` reads it: what `nodeJson` needs a view's jobs for. */
async function withLastRuns(ctx: ViewsContext, node: ReturnType<typeof nodeJson>, g: Graph) {
	const view = g.views.find((one) => one.view.id === node.id);
	// Its tier's cadence and next fire, and whether it is behind schedule (`view-tiers.ts`).
	if (!view?.serving) return withCadence(node, g.cadences, ctx.clock.now);
	const { jobs } = await ctx.store.modelJobs({ viewId: node.id, status: "Completed", limit: 1000 });
	const newest = jobs.reduce<ModelJob | null>(
		(best, job) => (!best || job.last_run_at > best.last_run_at ? job : best),
		null,
	);
	return withCadence({ ...node, last_run_at: iso(newest?.last_run_at) }, g.cadences, ctx.clock.now);
}

function nodeIds(g: Graph): string[] {
	const ids = new Set(g.views.map((one) => one.view.id));
	for (const edge of g.edges) ids.add(edge.source);
	return [...ids];
}

/** `GET /v0/data_modeling_nodes`: every node, by name, PostHog's page of 1,000; `search` by name. */
export async function listNodes(ctx: ViewsContext, url: URL) {
	const params = readParams(url, ["search", "limit", "offset"]);
	const limit = wholeOf(params.get("limit"), "limit", 1, 1000) ?? 1000;
	const offset = wholeOf(params.get("offset"), "offset", 0, Number.MAX_SAFE_INTEGER) ?? 0;
	const search = params.get("search")?.trim().toLowerCase() ?? "";
	const g = await graph(ctx);
	const nodes = await Promise.all(nodeIds(g).map((id) => withLastRuns(ctx, nodeJson(id, g), g)));
	const listed = nodes
		.filter((node) => !search || node.name.toLowerCase().includes(search))
		.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	return {
		nodes: listed.slice(offset, offset + limit),
		count: listed.length,
		has_more: offset + limit < listed.length,
	};
}

const noNode = () => notFound("Node not found");

/** `GET /v0/data_modeling_nodes/{id}`. */
export async function nodeAt(ctx: ViewsContext, id: string) {
	const g = await graph(ctx);
	if (!nodeIds(g).includes(id)) throw noNode();
	return withLastRuns(ctx, nodeJson(id, g), g);
}

/** `GET /v0/data_modeling_nodes/lineage?node_id=` (or `saved_query_id=`): the node, everything above it and below it, and the edges among them. */
export async function nodeLineage(ctx: ViewsContext, url: URL) {
	const params = readParams(url, ["node_id", "saved_query_id"]);
	const id = params.get("node_id") || params.get("saved_query_id");
	if (!id) throw invalid("required", "node_id or saved_query_id is required", "node_id");
	if (!UUID.test(id) && !/^(table|posthog):./.test(id))
		throw invalid("invalid", "Invalid UUID", "node_id");
	const g = await graph(ctx);
	if (!nodeIds(g).includes(id)) throw noNode();
	const set = new Set([
		id,
		...reach(g.edges, [id], "up", null),
		...reach(g.edges, [id], "down", null),
	]);
	const nodes = await Promise.all([...set].map((node) => withLastRuns(ctx, nodeJson(node, g), g)));
	return {
		nodes,
		edges: g.edges
			.filter((edge) => set.has(edge.source) && set.has(edge.target))
			.map((edge) => ({
				id: `${edge.source}>${edge.target}`,
				source_id: edge.source,
				target_id: edge.target,
			})),
	};
}

/** `POST /v0/data_modeling_nodes/{id}/run`: `{direction}`, it and every view above or below it, in one run. */
export async function runNode(ctx: ViewsContext, id: string, raw: unknown, by: string) {
	const body = isObject(raw) ? raw : {};
	const direction = body.direction;
	const g = await graph(ctx);
	if (!nodeIds(g).includes(id)) throw noNode();
	if (direction !== "upstream" && direction !== "downstream") {
		throw invalid("invalid_value", "direction must be 'upstream' or 'downstream'", "direction");
	}
	if (id.includes(":")) throw invalid("invalid_value", "Cannot run a table node", "id");
	canMaterialize(ctx);
	const done = await ctx.store.runViewNodes(id, direction, by);
	if (!done) throw noNode();
	return { node_ids: done.nodes, run_id: done.runId };
}

// ---------------------------------------------------------------------------
// Erasure (§5.37).

/** After an erasure: the materialized views reaching people owe a rebuild. How many. */
export async function oweRebuilds(store: WarehouseClient | undefined): Promise<number> {
	return store ? store.oweRebuilds() : 0;
}

// ---------------------------------------------------------------------------
// A run's plan (`model-run.ts`).

/** What a run's views are planned with: a run's context, and what prices and meters its queries. */
export interface PlannerDeps {
	context: () => Promise<ViewsContext>;
	/** What a run's queries are priced and metered with: a person's run, their token's hour. */
	answering: (params: ModelRunParams) => Answering;
}

/** A context whose tables and views are read once, however many slices a plan compiles. */
function readOnce(ctx: ViewsContext): ViewsContext {
	const once = <T>(read: () => Promise<T>) => {
		let kept: Promise<T> | undefined;
		return () => (kept ??= read());
	};
	const reads = new Map<string, ReturnType<NonNullable<ViewsContext["revenueReads"]>>>();
	const revenueReads = ctx.revenueReads;
	return {
		...ctx,
		warehouse: once(ctx.warehouse),
		revenue: once(ctx.revenue),
		...(revenueReads
			? {
					revenueReads: (text: string) => {
						const kept = reads.get(text) ?? revenueReads(text);
						reads.set(text, kept);
						return kept;
					},
				}
			: {}),
	};
}

type Estimate = ReturnType<typeof estimateScans>;

type TableFilesOf = NonNullable<Answering["tableFiles"]>;

/** A plan's estimate from the manifests, each table's read once a plan; null where they cannot be read. */
async function estimateWith(plan: QueryPlan, files: TableFilesOf | undefined): Promise<Estimate> {
	if (!plan.scans || !files) return null;
	try {
		const tables = [...new Set(plan.scans.map((scan) => scan.table))];
		const read = await Promise.all(
			tables.map(async (table) => [table, await files(table)] as const),
		);
		return estimateScans(plan.scans, Object.fromEntries(read));
	} catch {
		return null;
	}
}

/**
 * What plans a view's run (§5.37): its query as of now, its own window, the
 * views it reads read from their tables. A view's whole query, one slice, a
 * rebuild; an incremental view's as `view-incremental.ts` plans it — an
 * update from its watermark, or a rebuild — cut into key ranges where it is
 * keyed on event time. Each slice priced from the manifests and held to the
 * view's `max_bytes`, `QUERY_MAX_BYTES` unless lower; a person's run held to
 * their token's hour by all its slices, and charged it once admitted. The
 * project's day is the object's to hold (`priceJob`).
 */
export function viewPlanner(deps: PlannerDeps): ModelPlanner {
	return {
		async plan(view: StoredView, params: ModelRunParams, admitted = false): Promise<NodePlan> {
			const duplicate = duplicateColumns(view.columns.map((column) => column.name));
			if (duplicate) throw duplicate;
			const ctx = readOnce(await deps.context());
			const answering = deps.answering(params);
			const others = (await ctx.store.views()).map((one) => one.view);
			const said = (error: unknown) => {
				const detail =
					error instanceof ApiError
						? error.body.detail
						: error instanceof Error
							? error.message
							: String(error);
				if (/is not a table here/.test(detail))
					return new ModelRunError(`Unknown table: ${detail}`);
				return new ModelRunError(detail);
			};
			// The views it reads from their tables: those upstream in the run have run already.
			const compile = async (query: ViewQuery): Promise<QueryPlan> => {
				try {
					return (await compileView(ctx, view.name, query, others, answering.build ?? {}, true))
						.compiled.plan;
				} catch (error) {
					throw said(error);
				}
			};
			// Each table's files read once a plan, however many windows it is priced over.
			const read = answering.tableFiles;
			const files = new Map<Parameters<TableFilesOf>[0], Promise<TableFiles>>();
			const tableFiles: TableFilesOf | undefined = read
				? (table) => {
						const kept = files.get(table) ?? read(table);
						files.set(table, kept);
						return kept;
					}
				: undefined;
			let own: TimeWindow | undefined;
			try {
				own = ownWindow(view.query, ctx.clock);
			} catch (error) {
				throw said(error);
			}
			const budget = Math.min(view.max_bytes ?? ctx.maxBytes, ctx.maxBytes);
			const prices = new Map<string, Promise<number | null>>();
			let chosen: Awaited<ReturnType<typeof planIncremental>>;
			try {
				chosen = await planIncremental({
					view,
					fullRefresh: params.fullRefresh,
					window: own ? { from: own.from.getTime(), to: own.to.getTime() } : null,
					zone: ctx.clock.zone?.name ?? "UTC",
					limit: budget,
					price: (range) => {
						const key = `${range.from}:${range.to}`;
						const kept =
							prices.get(key) ??
							compile({ ...view.query, window: { from: range.from, to: range.to } }).then(
								async (plan) => (await estimateWith(plan, tableFiles))?.bytes ?? null,
							);
						prices.set(key, kept);
						return kept;
					},
				});
			} catch (error) {
				if (error instanceof SqlError) throw new ModelRunError(error.message);
				throw error;
			}
			const write = chosen?.write ?? {
				kind: "full",
				reason: view.table ? "full refresh" : "first run",
			};
			const parts = chosen?.slices ?? [{ sql: view.query.query, window: null }];
			const plans: QueryPlan[] = [];
			for (const part of parts) {
				const window = part.window
					? { from: part.window.from, to: part.window.to }
					: view.query.window;
				plans.push(
					await compile({
						...view.query,
						query: part.sql,
						...(window === undefined ? {} : { window }),
					}),
				);
			}
			// Each slice priced on its own, Basin SQL's least bill a query's, and held to the view's
			// max_bytes, QUERY_MAX_BYTES unless lower: a run of many slices may read more than one query.
			const slices = await Promise.all(
				plans.map(async (plan) => ({ plan, estimate: await estimateWith(plan, tableFiles) })),
			);
			const limit =
				view.max_bytes !== null && view.max_bytes < ctx.maxBytes
					? `the view's max_bytes, ${budget}`
					: `QUERY_MAX_BYTES, ${budget}`;
			for (const [i, { estimate: one }] of slices.entries()) {
				if (!one || one.bytes <= budget) continue;
				const which = slices.length === 1 ? "this run" : `slice ${i + 1} of ${slices.length}`;
				throw new ModelRunError(
					`Over budget: ${which} would read about ${one.bytes} bytes, over ${limit}${slices.length === 1 ? ": narrow it, or key it incrementally on its events' time to read it in slices" : ""}`,
				);
			}
			// Unpriced where the manifests cannot be read: then only Basin SQL's own limits hold.
			const estimate =
				slices.length === 0 || slices.some((slice) => !slice.estimate)
					? null
					: slices.reduce(
							(sum, { estimate: one }) => ({
								bytes: sum.bytes + (one?.bytes ?? 0),
								billed_bytes: sum.billed_bytes + (one?.billed_bytes ?? 0),
								cost_usd: sum.cost_usd + (one?.cost_usd ?? 0),
								files: sum.files + (one?.files ?? 0),
							}),
							{ bytes: 0, billed_bytes: 0, cost_usd: 0, files: 0 },
						);
			// A person's run, held to their token's hour by all it reads, and charged once the object
			// admits it (`charge`); one made again in a run admitted already is never stopped by it.
			const meter = answering.meter;
			if (params.trigger === "manual" && !admitted && meter) {
				const used = await meter.used();
				const after = used + (estimate?.bytes ?? 0);
				if (used >= meter.budget || after > meter.budget) {
					throw new ModelRunError(
						`Over budget: its token has read ${used} bytes this hour, and ${estimate ? `this run would take it to about ${after}` : "may read no more"}: the token's budget is ${meter.budget} bytes an hour, and resets at ${new Date(meter.resets).toISOString()}`,
					);
				}
			}
			return { write, slices, estimate };
		},
		/** A person's run, admitted: charged to their token's hour what all its slices are estimated to read. */
		async charge(params: ModelRunParams, estimate: SliceEstimate): Promise<void> {
			if (params.trigger !== "manual") return;
			deps.answering(params).meter?.charge(estimate.bytes);
		},
		/** A table read whole through Basin SQL, its deletes applied: what compacts an incremental view's. */
		async compaction(_view: StoredView, table: ViewTable): Promise<SlicePlan> {
			const columns = table.columns.map((column) => column.name);
			const location = `${table.namespace}.${table.table}`;
			return {
				plan: {
					sql: `SELECT ${columns.map(quoted).join(", ")} FROM ${location}`,
					reads: [],
					tables: [],
					source: "raw",
					scans: [{ table: `warehouse:${location}`, columns }],
				} satisfies QueryPlan,
				estimate: null,
			};
		},
	};
}
