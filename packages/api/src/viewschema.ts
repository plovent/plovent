/**
 * Data modeling's shapes (API.md §5.37), for the OpenAPI document: views,
 * their runs, nodes and lineage, as `views.ts` answers them; and what each
 * route does, takes and answers, which `openapi.ts` lays into its paths.
 */

import * as v from "valibot";
import type { OperationId } from "./operations.ts";

const describe = <T extends v.GenericSchema>(schema: T, text: string) =>
	v.pipe(schema, v.description(text));

const Instant = v.nullable(v.string());

export const ViewQuery = describe(
	v.object({
		kind: v.literal("sql"),
		query: v.string(),
		window: v.optional(
			v.object({
				from: v.optional(v.union([v.string(), v.number()])),
				to: v.optional(v.union([v.string(), v.number()])),
			}),
		),
		timezone: v.optional(v.string()),
	}),
	'SQL as `POST /v0/sql` takes it (§6), with its own window: required where it reads `events`, `{"from": "all"}` for all of them',
);

const Column = v.object({ name: v.string(), type: v.string() });

/** PostHog's `IncrementalConfigSerializer`: how a view updates its table rather than rebuilding it. */
const INCREMENTAL_SETTING = v.object({
	enabled: describe(v.optional(v.boolean()), "Whether runs update the table; false unless sent"),
	incremental_key: describe(
		v.string(),
		"The output column whose advancing value marks rows as new: each run reads those at or past the last run's highest, less the lookback",
	),
	unique_key: describe(
		v.array(v.string()),
		"The output columns that tell rows apart, never null: every grouped column among them",
	),
	lookback_seconds: describe(
		v.optional(v.number()),
		"How far before the watermark each run reads again, for late rows: 0 to 2,592,000",
	),
});

const IncrementalSetting = describe(
	INCREMENTAL_SETTING,
	"Update the view's table in place instead of rebuilding it; checked against the query at each save",
);

/** PostHog's `IncrementalStateSerializer`: written by runs, never by this API. */
const IncrementalState = v.object({
	watermark: describe(v.nullable(v.string()), "The highest key written so far"),
	definition_fingerprint: describe(
		v.nullable(v.string()),
		"The query and keys the rows were built from: when it no longer matches, the next run rebuilds",
	),
	last_full_refresh_at: Instant,
	last_run_mode: v.nullable(v.picklist(["incremental", "full_refresh"])),
});

export const ViewRequest = describe(
	v.looseObject({
		name: describe(v.string(), "Lower-case letters, digits and `_`, dot-separated, 128 at most"),
		query: ViewQuery,
		description: v.optional(v.nullable(v.string())),
		sync_frequency: v.optional(
			v.nullable(
				v.picklist([
					"never",
					"15min",
					"30min",
					"1hour",
					"6hour",
					"12hour",
					"24hour",
					"7day",
					"30day",
				]),
			),
		),
		max_bytes: v.optional(v.nullable(v.number())),
		soft_update: v.optional(v.boolean()),
		incremental: v.optional(v.nullable(IncrementalSetting)),
	}),
	"A view: a live one of the name is changed instead, PostHog's upsert",
);

export const ViewChange = describe(
	v.looseObject({
		name: v.optional(v.string()),
		query: v.optional(ViewQuery),
		edited_history_id: v.optional(
			describe(
				v.nullable(v.string()),
				"The `latest_history_id` read: what a changed query must name",
			),
		),
		soft_update: v.optional(v.boolean()),
		description: v.optional(v.nullable(v.string())),
		sync_frequency: v.optional(v.nullable(v.string())),
		max_bytes: v.optional(v.nullable(v.number())),
		incremental: v.optional(
			describe(
				v.nullable(v.partial(INCREMENTAL_SETTING)),
				'Read over the setting kept: `{"enabled": false}` turns it off, its keys kept; null takes it away',
			),
		),
	}),
	"A change to a view, the fields sent only",
);

export const View = v.looseObject({
	id: v.string(),
	deleted: v.boolean(),
	name: v.string(),
	query: ViewQuery,
	description: v.nullable(v.string()),
	sync_frequency: v.nullable(v.string()),
	max_bytes: v.nullable(v.number()),
	columns: v.array(Column),
	status: v.nullable(v.string()),
	last_run_at: Instant,
	latest_error: v.nullable(v.string()),
	latest_history_id: v.string(),
	is_materialized: v.boolean(),
	origin: v.string(),
	suspended: v.record(
		v.string(),
		v.object({ at: Instant, reason: v.string(), job_id: v.string() }),
	),
	table: v.nullable(
		v.object({
			generation: v.pipe(v.number(), v.description("How many times it has been rebuilt whole")),
			rows: v.number(),
			bytes: v.number(),
			materialized_at: Instant,
		}),
	),
	owes_rebuild: v.boolean(),
	incremental: v.nullable(IncrementalSetting),
	incremental_state: v.nullable(IncrementalState),
	has_incremental_history: describe(
		v.boolean(),
		"Whether an incremental setting took part in a run, or is set",
	),
	lineage_issue: v.nullable(v.object({ kind: v.string(), detail: v.string() })),
	created_by: v.nullable(v.string()),
	created_at: Instant,
	updated_at: Instant,
});

export const ViewList = v.object({
	views: v.array(v.looseObject({ id: v.string(), name: v.string(), columns: v.array(Column) })),
	count: v.number(),
	has_more: v.boolean(),
});

export const MaterializeRequest = v.object({
	sync_frequency: v.optional(
		v.picklist(["15min", "30min", "1hour", "6hour", "12hour", "24hour", "7day", "30day"]),
	),
});

export const RunRequest = v.object({ full_refresh: v.optional(v.boolean()) });

export const ViewRun = v.object({ run_id: v.string(), joined: v.boolean() });

export const ViewCancelled = v.object({ cancelled: v.number() });

export const ViewResumed = v.object({ resumed: v.boolean() });

export const ResumeSchedulesRequest = v.object({ view_ids: v.array(v.string()) });

export const CheckIncrementalRequest = describe(
	v.object({
		query: describe(v.string(), "plovent SQL (§6), 256 KiB at most: parsed, never run"),
		incremental_key: v.optional(v.nullable(v.string())),
		unique_key: v.optional(v.nullable(v.array(v.string()))),
		lookback_seconds: v.optional(v.number()),
		window: v.optional(
			describe(
				v.object({
					from: v.optional(v.union([v.string(), v.number()])),
					to: v.optional(v.union([v.string(), v.number()])),
				}),
				"A view's own window, checked as a save checks it: its start must not move",
			),
		),
	}),
	"A query to check, and the keys to check it with: both, or neither",
);

export const IncrementalEligibility = v.object({
	eligible: v.boolean(),
	key_candidates: describe(v.array(v.string()), "Output columns that could be the incremental key"),
	unique_key_candidates: describe(
		v.array(v.string()),
		"Output columns the unique key may be built from",
	),
	key_candidate_types: describe(
		v.record(v.string(), v.string()),
		"A coarse type for each candidate whose type is known: `datetime`, `date`, `integer`, …",
	),
	blockers: describe(
		v.array(v.string()),
		"Why it cannot be incremental, each naming the construct",
	),
	warnings: v.array(v.string()),
});

export const LineageRequest = v.object({ level: v.optional(v.nullable(v.number())) });

export const ViewAncestors = v.object({ ancestors: v.array(v.string()) });

export const ViewDescendants = v.object({ descendants: v.array(v.string()) });

export const ViewDependencies = v.object({
	upstream_count: v.number(),
	downstream_count: v.number(),
});

export const ViewRunHistory = v.object({
	run_history: v.array(v.object({ status: v.string(), timestamp: Instant })),
});

export const ViewLogs = v.object({
	results: v.array(
		v.object({
			log_source_id: v.string(),
			instance_id: v.string(),
			timestamp: v.string(),
			level: v.string(),
			message: v.string(),
		}),
	),
});

export const ModelJob = v.looseObject({
	id: v.string(),
	saved_query_id: v.string(),
	status: v.picklist(["Running", "Completed", "Failed", "Cancelled", "Skipped"]),
	rows_materialized: v.number(),
	error: v.nullable(v.string()),
	created_at: Instant,
	last_run_at: Instant,
	workflow_id: v.nullable(v.string()),
	trigger: v.string(),
	scanned_bytes: v.number(),
	billed_bytes: v.number(),
	cost_usd: v.number(),
});

export const ModelJobList = v.object({
	jobs: v.array(ModelJob),
	count: v.number(),
	has_more: v.boolean(),
});

export const ModelJobs = v.object({ jobs: v.array(ModelJob) });

export const ModelNode = v.looseObject({
	id: describe(
		v.string(),
		"A view's id; `table:<name>` for a synced table; `posthog:<name>` for a built-in one",
	),
	name: v.string(),
	type: v.picklist(["table", "view", "matview"]),
	upstream_count: v.number(),
	downstream_count: v.number(),
	last_run_status: v.nullable(v.string()),
	sync_interval: v.nullable(v.string()),
});

export const ModelNodeList = v.object({
	nodes: v.array(ModelNode),
	count: v.number(),
	has_more: v.boolean(),
});

export const ModelLineage = v.object({
	nodes: v.array(ModelNode),
	edges: v.array(v.object({ id: v.string(), source_id: v.string(), target_id: v.string() })),
});

export const NodeRunRequest = v.object({ direction: v.picklist(["upstream", "downstream"]) });

export const NodeRun = v.object({ node_ids: v.array(v.string()), run_id: v.string() });

/** The components `openapi.ts` lists, by name. */
export const COMPONENTS = {
	ViewQuery,
	ViewRequest,
	ViewChange,
	View,
	ViewList,
	MaterializeRequest,
	RunRequest,
	ViewRun,
	ViewCancelled,
	ViewResumed,
	ResumeSchedulesRequest,
	CheckIncrementalRequest,
	IncrementalEligibility,
	LineageRequest,
	ViewAncestors,
	ViewDescendants,
	ViewDependencies,
	ViewRunHistory,
	ViewLogs,
	ModelJob,
	ModelJobList,
	ModelJobs,
	ModelNode,
	ModelNodeList,
	ModelLineage,
	NodeRunRequest,
	NodeRun,
};

type Name = keyof typeof COMPONENTS;
type Doc = Record<string, unknown>;

/** The helpers `openapi.ts` writes its operations with. */
export interface DocHelpers {
	answer: (description: string, name: Name) => Doc;
	body: (name: Name) => Doc;
	failures: (...statuses: number[]) => Doc;
	query: (name: string, description: string, schema?: Record<string, unknown>) => Doc;
	id: Doc;
}

type ViewOperation = Extract<
	OperationId,
	| "listViews"
	| "createView"
	| "resumeViewSchedules"
	| "checkIncrementalView"
	| "view"
	| "updateView"
	| "deleteView"
	| "materializeView"
	| "revertViewMaterialization"
	| "runView"
	| "cancelView"
	| "resumeView"
	| "viewAncestors"
	| "viewDescendants"
	| "viewDependencies"
	| "viewRunHistory"
	| "viewLogs"
	| "listModelJobs"
	| "runningModelJobs"
	| "recentModelJobs"
	| "modelJob"
	| "listModelNodes"
	| "modelNodeLineage"
	| "modelNode"
	| "runModelNode"
>;

/** What each data modeling route does, takes and answers. */
export function viewDocs(h: DocHelpers): Record<ViewOperation, Doc> {
	const { answer, body, failures, query, id } = h;
	return {
		listViews: {
			summary: "The project's live views, newest first: PostHog's saved queries",
			parameters: [
				query("search", "Views whose name holds this, any case"),
				query("limit", "1 to 1,000; default 1,000", { type: "integer", minimum: 1, maximum: 1000 }),
				query("offset", "Views to pass over", { type: "integer", minimum: 0 }),
				query("include_columns", "`false` leaves each view's columns out", { type: "boolean" }),
			],
			responses: { "200": answer("The views", "ViewList"), ...failures(400, 401, 403, 404) },
		},
		createView: {
			summary:
				"Make a view: plovent SQL with its own window, its name checked against every table and view, its query compiled and its columns described by R2 SQL; a live view of the name is changed instead. Needs `sql:read` too",
			requestBody: { required: true, ...body("ViewRequest") },
			responses: {
				"201": answer("The view", "View"),
				"200": answer("The view of that name, changed", "View"),
				...failures(400, 401, 403, 404, 413),
			},
		},
		resumeViewSchedules: {
			summary: "Resume several suspended views; an id not live here is passed over",
			requestBody: { required: true, ...body("ResumeSchedulesRequest") },
			responses: { "202": { description: "Resumed" }, ...failures(400, 401, 403, 404) },
		},
		checkIncrementalView: {
			summary:
				"Whether a query can be materialized incrementally, its candidates for the keys, and what stands in the way, without running it: PostHog's `check_incremental`, against the project's tables and views",
			requestBody: { required: true, ...body("CheckIncrementalRequest") },
			responses: {
				"200": answer("What it found", "IncrementalEligibility"),
				...failures(400, 401, 403, 404, 413),
			},
		},
		view: {
			summary: "A view, by id, with its state from the run that serves it",
			parameters: [id],
			responses: { "200": answer("The view", "View"), ...failures(401, 403, 404) },
		},
		updateView: {
			summary:
				"Change a view. A changed query names the `latest_history_id` it was read at, and is compiled and described again; a view another reads keeps its name. `sql:read` too for a query, or a cadence that runs it",
			parameters: [id],
			requestBody: { required: true, ...body("ViewChange") },
			responses: {
				"200": answer("The view, changed", "View"),
				...failures(400, 401, 403, 404, 413),
			},
		},
		deleteView: {
			summary: "Delete a view, softly; refused while another reads it, naming at most three",
			parameters: [id],
			responses: { "204": { description: "Deleted" }, ...failures(400, 401, 403, 404) },
		},
		materializeView: {
			summary:
				"Materialize a view at a cadence, `24hour` unless sent, and start its first run: its rows written to a table SQL reads in its place. Needs `sql:read` too",
			parameters: [id],
			requestBody: { required: false, ...body("MaterializeRequest") },
			responses: { "200": answer("The view", "View"), ...failures(400, 401, 403, 404, 501) },
		},
		revertViewMaterialization: {
			summary: "Back to a view read inline: its table, target and suspension gone",
			parameters: [id],
			responses: { "200": answer("The view", "View"), ...failures(401, 403, 404) },
		},
		runView: {
			summary:
				"Run a materialized view now, joining a run of it already going. Needs `sql:read` too",
			parameters: [id],
			requestBody: { required: false, ...body("RunRequest") },
			responses: { "200": answer("The run", "ViewRun"), ...failures(400, 401, 403, 404, 501) },
		},
		cancelView: {
			summary: "Cancel a view's running jobs; refused where none runs",
			parameters: [id],
			responses: { "200": answer("How many", "ViewCancelled"), ...failures(400, 401, 403, 404) },
		},
		resumeView: {
			summary: "Resume a view suspended after five failed runs in a row",
			parameters: [id],
			responses: {
				"200": answer("Whether it was suspended", "ViewResumed"),
				...failures(401, 403, 404),
			},
		},
		viewAncestors: {
			summary:
				"What a view reads, directly or through other views, within `level` hops: views by id, synced tables by their id, built-in tables by name",
			parameters: [id],
			requestBody: { required: false, ...body("LineageRequest") },
			responses: {
				"200": answer("Its ancestors", "ViewAncestors"),
				...failures(400, 401, 403, 404),
			},
		},
		viewDescendants: {
			summary: "The views that read a view, directly or through others, within `level` hops",
			parameters: [id],
			requestBody: { required: false, ...body("LineageRequest") },
			responses: {
				"200": answer("Its descendants", "ViewDescendants"),
				...failures(400, 401, 403, 404),
			},
		},
		viewDependencies: {
			summary: "How many things a view reads directly, and how many views read it",
			parameters: [id],
			responses: { "200": answer("The counts", "ViewDependencies"), ...failures(401, 403, 404) },
		},
		viewRunHistory: {
			summary: "A view's five newest runs",
			parameters: [id],
			responses: { "200": answer("Its runs", "ViewRunHistory"), ...failures(401, 403, 404) },
		},
		viewLogs: {
			summary: "A view's runs' logs, newest first, kept 30 days",
			parameters: [
				id,
				query("limit", "1 to 500; default 50", { type: "integer", minimum: 1, maximum: 500 }),
				query("after", "An ISO 8601 date-time; default 7 days before `before` or now"),
				query("before", "An ISO 8601 date-time"),
				query("level", "Comma-separated: `DEBUG`, `LOG`, `INFO`, `WARN`, `ERROR`"),
				query("search", "Case-insensitive text in the message"),
				query("instance_id", "One run's"),
			],
			responses: { "200": answer("The logs", "ViewLogs"), ...failures(400, 401, 403, 404) },
		},
		listModelJobs: {
			summary: "Views' runs, newest first, with what each read and cost",
			parameters: [
				query("saved_query_id", "One view's"),
				query("status", "`Running`, `Completed`, `Failed`, `Cancelled` or `Skipped`"),
				query("limit", "1 to 100; default 10", { type: "integer", minimum: 1, maximum: 100 }),
				query("offset", "Runs to pass over", { type: "integer", minimum: 0 }),
			],
			responses: { "200": answer("The runs", "ModelJobList"), ...failures(400, 401, 403, 404) },
		},
		runningModelJobs: {
			summary: "The runs going now",
			responses: { "200": answer("The runs", "ModelJobs"), ...failures(401, 403, 404) },
		},
		recentModelJobs: {
			summary: "Each view's newest run that is not going, a skip included",
			responses: { "200": answer("The runs", "ModelJobs"), ...failures(401, 403, 404) },
		},
		modelJob: {
			summary: "A run, by id",
			parameters: [id],
			responses: { "200": answer("The run", "ModelJob"), ...failures(401, 403, 404) },
		},
		listModelNodes: {
			summary: "The lineage graph's nodes, by name: each view, and each table a view reads",
			parameters: [
				query("search", "Nodes whose name holds this, any case"),
				query("limit", "1 to 1,000; default 1,000", { type: "integer", minimum: 1, maximum: 1000 }),
				query("offset", "Nodes to pass over", { type: "integer", minimum: 0 }),
			],
			responses: { "200": answer("The nodes", "ModelNodeList"), ...failures(400, 401, 403, 404) },
		},
		modelNodeLineage: {
			summary: "A node, everything above it and below it, and the edges among them",
			parameters: [
				query("node_id", "The node: a view's id, `table:<name>` or `posthog:<name>`"),
				query("saved_query_id", "Or a view's id"),
			],
			responses: { "200": answer("Its lineage", "ModelLineage"), ...failures(400, 401, 403, 404) },
		},
		modelNode: {
			summary: "A node, by id",
			parameters: [id],
			responses: { "200": answer("The node", "ModelNode"), ...failures(401, 403, 404) },
		},
		runModelNode: {
			summary:
				"Run a view and every view above it, or below it, in one run, each resumed. Needs `sql:read` too",
			parameters: [id],
			requestBody: { required: true, ...body("NodeRunRequest") },
			responses: { "200": answer("The run", "NodeRun"), ...failures(400, 401, 403, 404, 501) },
		},
	};
}
