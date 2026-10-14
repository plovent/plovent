/**
 * Data modeling in the imports object (API.md §5.37): saving a view —
 * its name taken against the synced tables in the same transaction, its
 * lineage replaced, a cycle refused — deleting and renaming one only while
 * nothing reads it, and its runs: started, preempted, planned, committed,
 * finished and failed, as PostHog's `ExecuteDAG` and `MaterializeView`
 * workflows record them (`posthog/temporal/data_modeling/` at `938cae8f0d`,
 * MIT), its suspension after five failures in a row (`node_suspension.py`,
 * `activities/utils.py`), and what an erasure leaves it owing.
 *
 * Every method but those that start or ask after a Workflow is synchronous,
 * so each is one transaction of the object's SQLite: nothing interleaves.
 */

import {
	checkAnchorMinutes,
	type FrequencyGraph,
	nextTierFireTime,
	reconcileTiers,
	type SyncFrequencyBounds,
	secondsToSyncFrequency,
	syncFrequencyBounds,
	type Tier,
	type TierReconcile,
	UnsatisfiableFrequencyError,
	UnsupportedFrequencyTargetError,
	validateDeclaredTarget,
	viewTargetBounds,
} from "@plovent/modeling";
import {
	clearIncrementalState,
	recordIncrementalHistory,
	reasonToRecord,
	setIncrementalState,
} from "@plovent/modeling";
import type { SliceProgress, WritePlan } from "./model-run.ts";
import { keptText } from "./kept-text.ts";
import type { WarehouseState } from "./store.ts";
import { frequencyGraphOf, targetSecondsOf, TiersState } from "./tiers.ts";
import {
	closesCycle,
	type Edge,
	executionLevels,
	MODELS_NAMESPACE,
	type ModelJob,
	type ModelJobStatus,
	posthogNode,
	reach,
	type StoredView,
	type ViewColumn,
	type ViewQuery,
	ViewsState,
	type ViewTable,
	viewTableName,
} from "./views.ts";
import type { Sql } from "./store.ts";

/** PostHog's words for a run another run preempted, and one whose Workflow is gone (`preempt_dag_run.py`). */
export const PREEMPTED_ERROR = "Preempted: a new DAG run started before this job completed";
export const ABANDONED_ERROR = "Abandoned: the materialization workflow is no longer running";
/** PostHog's error for a run cancelled (`workflows/materialize_view.py`). */
export const CANCELLED_ERROR = "Workflow was cancelled";
/** Failed runs in a row that suspend a view (`CONSECUTIVE_FAILURES_TO_SUSPEND`). */
export const CONSECUTIVE_FAILURES_TO_SUSPEND = 5;
/** Named upstreams a skipped job's error names at most (`UPSTREAM_NAMES_IN_SKIP_REASON`). */
export const UPSTREAM_NAMES_IN_SKIP_REASON = 3;
/** How long an old generation is kept after the view stops reading it: readers in flight finish. */
export const GENERATION_GRACE_MS = 60 * 60_000;
/** How long after an erasure a view owing a rebuild is rebuilt: once the hourly re-hide has run. */
export const REBUILD_AFTER_ERASURE_MS = 60 * 60_000;
/** How long a rebuild the alarm started, which has not paid, waits before it is tried again. */
export const REBUILD_RETRY_MS = 24 * 60 * 60_000;
/** How long a table that could not be dropped waits before it is tried again. */
export const DROP_RETRY_MS = 60 * 60_000;

/**
 * Job errors that say the run was denied its chance, so a failure streak is
 * broken rather than counted (`EXTERNALLY_ABORTED_MARKERS`): preemption and
 * abandonment, Basin SQL's throttling and its failures, and the project's
 * daily budget spent. Each matches only as written, with its `: `.
 */
export const THROTTLED_PREFIX = "Throttled: ";
export const ENGINE_FAILED_PREFIX = "Engine failed: ";
export const DAILY_BUDGET_PREFIX = "Over the daily budget: ";
const EXTERNALLY_ABORTED_MARKERS = [
	"Preempted: ",
	ABANDONED_ERROR,
	THROTTLED_PREFIX,
	ENGINE_FAILED_PREFIX,
	DAILY_BUDGET_PREFIX,
];

/** What reverts a view, as PostHog's "Unknown table" does: a table its query reads is gone. */
export const UNKNOWN_TABLE_MARKER = "Unknown table";
/** PostHog's words for a view reverted so (`_revert_materialization_on_unknown_table`), before the error. */
const REVERTED_PREFIX =
	"This materialized view has been reverted to a view because it referenced an unknown table. Error: ";

export const isExternallyAborted = (error: string) =>
	EXTERNALLY_ABORTED_MARKERS.some((marker) => error.includes(marker));

/** Whether a job updates the view's own table in place, as an incremental run does (§5.37). */
const updates = (job: ModelJob, view: StoredView | null): boolean =>
	job.run_mode === "incremental" &&
	job.generation !== null &&
	view?.table?.generation === job.generation;

/** A refusal, as the API says it: its status, code and words. */
export interface ModelRefusal {
	refused: {
		status: number;
		code: string;
		detail: string;
		attr?: string;
		extra?: Record<string, string>;
	};
}

export const isModelRefusal = (value: unknown): value is ModelRefusal =>
	typeof value === "object" && value !== null && "refused" in value;

const refuse = (
	status: number,
	code: string,
	detail: string,
	extra?: { attr?: string; extra?: Record<string, string> },
): ModelRefusal => ({ refused: { status, code, detail, ...extra } });

/** PostHog's names refused: a table or view of the name, now or once. */
export const NAME_TAKEN = "A table or view with this name already exists. Choose a different name.";

/** What a run is started with: its Workflow instance's params. */
export interface ModelRunParams {
	project: string;
	/** Its Workflow instance. */
	runId: string;
	/** The views asked to run; those upstream or downstream already added, for a node's run. */
	nodes: string[];
	trigger: ModelJob["trigger"];
	/** The token that asked, on a manual run: whose hour it is held to. */
	by: string | null;
	/** Rebuild the whole table, whatever an incremental view would do (`run`'s `full_refresh`). */
	fullRefresh: boolean;
}

/** What starts a run's Workflow, and says whether one is still going. */
export interface RunStarter {
	start(params: ModelRunParams): Promise<void>;
	/** `gone` where the instance has ended or is not there; `unknown` where that cannot be told. */
	status(runId: string): Promise<"running" | "gone" | "unknown">;
}

/** A run's views, as the run reads them when it begins. */
export interface RunStructure {
	/** The views to run, in an order nothing runs before what it reads: Kahn's levels, flattened. */
	order: string[];
	views: Record<string, { id: string; name: string; materialized: boolean; suspended: boolean }>;
	/** Every edge between two views: what decides who is downstream of a failure. */
	edges: Edge[];
}

/** A view skipped by a run, and what it was skipped for (`SkippedDataModelingNode`). */
export interface SkippedNode {
	view_id: string;
	failed_upstream: string[];
	failed_total: number;
	suspended_upstream: string[];
	suspended_total: number;
}

/** What a run did, once its slices are committed. */
export interface FinishedRun {
	rows: number;
	bytes: number;
	scanned_bytes: number;
	billed_bytes: number;
	cost_usd: number;
	duration_seconds: number;
	/** The table written: its columns as Iceberg types. */
	columns: Array<{ name: string; type: string }>;
	/** A rebuild of an incremental view: its watermark, kept once the view reads the generation. */
	incremental?: SliceProgress;
	/** The rows the table holds, where the run knows them and they are not `rows`: a compaction's. */
	table_rows?: number;
}

/** A view to save, as the API has checked and compiled it. */
export interface ViewInput {
	name: string;
	query: ViewQuery;
	description: string | null;
	columns: ViewColumn[];
	/** What it reads, as nodes: what its edges come from. */
	parents: string[];
	sync_frequency: string | null;
	max_bytes: number | null;
	by: string | null;
	/** Its incremental config, as the API has checked it (§5.37). */
	incremental?: IncrementalSetting | null;
}

/** An incremental config as a view keeps it, PostHog's `incremental_config`. */
export interface IncrementalSetting {
	enabled: boolean;
	incremental_key: string;
	unique_key: string[];
	lookback_seconds: number;
}

/** A change to a view, the fields sent only. */
export interface ViewChange {
	name?: string;
	query?: ViewQuery;
	/** The revision the change was made against: what a changed query must name. */
	edited_history_id?: string | null;
	soft_update?: boolean;
	description?: string | null;
	columns?: ViewColumn[];
	parents?: string[];
	sync_frequency?: string | null;
	max_bytes?: number | null;
	incremental?: IncrementalSetting | null;
}

/** A view with the run that serves it: what its status, last run and error are read from. */
export interface ViewWithRun {
	view: StoredView;
	serving: ModelJob | null;
	/** Synced tables it reads that are gone: PostHog's `unresolved` lineage marker. */
	unresolved: string[];
}

/** Any UUID spelling, as one: PostHog compares the revision a client echoes so. */
function canonicalUuid(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const hex = value
		.trim()
		.replace(/^\{|\}$/g, "")
		.replaceAll("-", "")
		.toLowerCase();
	return /^[0-9a-f]{32}$/.test(hex) ? hex : null;
}

/** Two queries alike: their text, window and zone, keys in any order. */
const sameQuery = (a: ViewQuery, b: ViewQuery) =>
	a.query === b.query &&
	JSON.stringify(a.window ?? null) === JSON.stringify(b.window ?? null) &&
	(a.timezone ?? null) === (b.timezone ?? null);

/** The kind a dependent is named by in a refusal (`DEPENDENT_KIND_LABELS`). */
const kindOf = (view: StoredView) => (view.is_materialized ? "materialized view" : "view");

/** Names at most three, then how many more (`describe_dependents`). */
function described(views: readonly StoredView[]): string {
	const named = views.slice(0, 3);
	const listed = named.map((view) => `${view.name} (${kindOf(view)})`).join(", ");
	const remaining = views.length - named.length;
	return remaining ? `${listed}, and ${remaining} more` : listed;
}

/** PostHog's subject of a skip: at most three upstreams named, the rest counted (`_subject`). */
function subject(names: readonly string[], total: number): string {
	const shown = names.slice(0, UPSTREAM_NAMES_IN_SKIP_REASON);
	if (shown.length === 0) return total <= 1 ? "an upstream view" : `${total} upstream views`;
	const noun = total === 1 ? "upstream view" : "upstream views";
	const extra = total - shown.length;
	if (extra > 0) return `${noun} ${shown.join(", ")} and ${extra} more`;
	if (shown.length > 1) return `${noun} ${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`;
	return `${noun} ${shown[0]}`;
}

/** A skipped job's error (`_skip_reason`). */
export function skipReason(given: {
	failed: readonly string[];
	failedTotal: number;
	suspended: readonly string[];
	suspendedTotal: number;
}): string {
	const { failed, failedTotal, suspended, suspendedTotal } = given;
	if (failedTotal && suspendedTotal) {
		return `Skipped because ${subject([...failed, ...suspended], failedTotal + suspendedTotal)} are failing or suspended.`;
	}
	if (failedTotal) {
		return `Skipped because ${subject(failed, failedTotal)} ${failedTotal === 1 ? "is" : "are"} failing.`;
	}
	if (suspendedTotal) {
		return `Skipped because ${subject(suspended, suspendedTotal)} ${suspendedTotal === 1 ? "was" : "were"} suspended after repeated failures.`;
	}
	return "Skipped because an upstream view failed.";
}

export class Models {
	readonly state: ViewsState;
	/** The cadence tiers, and what revenue views read (`tiers.ts`). */
	readonly tiers: TiersState;
	private readonly tables: WarehouseState;
	private readonly project: string;
	private readonly runs: RunStarter;
	private readonly now: () => number;
	private readonly newId: () => string;
	/** The project's zone, `PROJECT_TIMEZONE`: what a spread tier's fire times are read in. */
	private readonly zone: string;

	constructor(
		sql: Sql,
		tables: WarehouseState,
		project: string,
		runs: RunStarter,
		now: () => number,
		newId: () => string,
		zone = "UTC",
	) {
		this.state = new ViewsState(sql);
		this.tiers = new TiersState(sql);
		this.tables = tables;
		this.project = project;
		this.runs = runs;
		this.now = now;
		this.newId = newId;
		this.zone = zone;
	}

	// ---- Reading -------------------------------------------------------------

	/** The live synced tables' names: what a view's `table:` parents must still name. */
	private syncedNames(): Set<string> {
		return new Set(this.tables.tables().map((table) => table.name));
	}

	private withRun(view: StoredView, synced: ReadonlySet<string>): ViewWithRun {
		const unresolved = this.state
			.parents(view.id)
			.filter((node) => node.startsWith("table:") && !synced.has(node.slice("table:".length)))
			.map((node) => node.slice("table:".length));
		return { view, serving: this.state.servingJob(view.id), unresolved };
	}

	/** The live views, newest first, each with the run that serves it. */
	list(): ViewWithRun[] {
		const synced = this.syncedNames();
		return this.state.views().map((view) => this.withRun(view, synced));
	}

	/** A live view with its serving run; null for none, or one deleted. */
	get(id: string): ViewWithRun | null {
		const view = this.state.view(id);
		if (!view || view.deleted) return null;
		return this.withRun(view, this.syncedNames());
	}

	// ---- Saving --------------------------------------------------------------

	/** Why a name cannot be taken: a live view has it, or a synced table does. */
	private nameTaken(name: string, except?: string): ModelRefusal | null {
		const view = this.state.viewNamed(name);
		if ((view && view.id !== except) || this.tables.tableNamed(name)) {
			return refuse(400, "invalid_value", NAME_TAKEN, { attr: "name" });
		}
		return null;
	}

	/** Whether the parents, as nodes, close a cycle through `id`. */
	private cycles(id: string, parents: readonly string[]): boolean {
		return closesCycle(this.state.edges(), id, parents);
	}

	/** A view made, with its lineage, in one transaction (`create`). */
	create(input: ViewInput): StoredView | ModelRefusal {
		const taken = this.nameTaken(input.name);
		if (taken) return taken;
		const now = this.now();
		const id = this.newId();
		if (this.cycles(id, input.parents)) {
			return refuse(400, "invalid_value", "Model contains a cycle", { attr: "query" });
		}
		const view: StoredView = {
			id,
			name: input.name,
			deleted: false,
			deleted_at: null,
			deleted_name: null,
			query: input.query,
			query_revision: crypto.randomUUID(),
			description: input.description,
			columns: input.columns,
			sync_frequency: input.sync_frequency,
			max_bytes: input.max_bytes,
			incremental: input.incremental ? { ...input.incremental } : null,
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
			created_by: input.by,
			created_at: now,
			updated_at: now,
		};
		// Its target checked before anything is written: one refused leaves no view behind.
		const withheld = this.targetRefusal(view, input.parents);
		if (withheld) return withheld;
		this.state.putView(view);
		this.state.replaceParents(id, input.parents);
		this.reconcileTiers();
		return view;
	}

	/**
	 * A view changed (`update`): a changed query only against the revision it
	 * was read at, in any UUID spelling, unless `soft_update`; then a new
	 * revision, its columns, `Modified`, and its suspension cleared. A new name
	 * only while nothing reads it. Null where it is not there, or deleted.
	 */
	update(id: string, change: ViewChange): StoredView | ModelRefusal | null {
		const view = this.state.view(id);
		if (!view || view.deleted) return null;
		const now = this.now();
		const queryChanged = change.query !== undefined && !sameQuery(change.query, view.query);
		if (queryChanged && !change.soft_update) {
			if (canonicalUuid(change.edited_history_id) !== canonicalUuid(view.query_revision)) {
				return refuse(400, "invalid_value", "The query was modified by someone else.", {
					attr: "edited_history_id",
				});
			}
		}
		let next: StoredView = { ...view, updated_at: now };
		if (change.name !== undefined && change.name !== view.name) {
			const readers = this.dependents(id);
			if (readers.length > 0) {
				return refuse(
					400,
					"has_dependents",
					`Can't rename ${view.name} yet. These read from it: ${described(readers)}. Update or delete them first.`,
					{ attr: "name", extra: { node_id: view.id } },
				);
			}
			const taken = this.nameTaken(change.name, id);
			if (taken) return taken;
			next.name = change.name;
		}
		if (change.parents !== undefined && this.cycles(id, change.parents)) {
			return refuse(400, "invalid_value", "Model contains a cycle", { attr: "query" });
		}
		if (change.query !== undefined) next.query = change.query;
		if (queryChanged) {
			next.query_revision = crypto.randomUUID();
			if (change.columns !== undefined) {
				next.columns = change.columns;
				next.status = "Modified";
			}
		}
		// An edit is a request to try again: failures on another query, or on one unrecorded, no longer count.
		if (next.suspended && next.suspended.query_fingerprint !== next.query_revision) {
			next = this.unsuspended(next, "query_edit", now);
		}
		if (change.description !== undefined) next.description = change.description;
		if (change.sync_frequency !== undefined) next.sync_frequency = change.sync_frequency;
		if (change.max_bytes !== undefined) next.max_bytes = change.max_bytes;
		if (change.incremental !== undefined)
			next.incremental = change.incremental ? { ...change.incremental } : null;
		// A target written is checked against the lineage as the change leaves it, before anything is.
		if (change.sync_frequency !== undefined && change.sync_frequency !== null) {
			const withheld = this.targetRefusal(next, change.parents);
			if (withheld) return withheld;
		}
		this.state.putView(next);
		if (change.parents !== undefined) this.state.replaceParents(id, change.parents);
		this.reconcileTiers();
		return next;
	}

	/** The live views reading this one directly, oldest first (`get_dependent_saved_queries`). */
	dependents(id: string): StoredView[] {
		return this.state
			.children(id)
			.map((child) => this.state.view(child))
			.filter((view): view is StoredView => view !== null && !view.deleted)
			.sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1));
	}

	/**
	 * A view deleted, softly, as PostHog's `delete_saved_query`: refused while
	 * anything reads it, naming at most three; else its table reverted, its
	 * node and edges gone, its name free again. Null where it is not there.
	 */
	delete(id: string): true | ModelRefusal | null {
		const view = this.state.view(id);
		if (!view || view.deleted) return null;
		const readers = this.dependents(id);
		if (readers.length > 0) {
			return refuse(
				400,
				"has_dependents",
				`Can't delete ${view.name} yet. These read from it: ${described(readers)}. Update or delete them first.`,
				{ extra: { node_id: view.id } },
			);
		}
		const now = this.now();
		const reverted = this.reverted(view, now);
		this.state.putView({
			...reverted,
			deleted: true,
			deleted_at: now,
			deleted_name: view.name,
			updated_at: now,
		});
		this.state.dropNode(id);
		this.reconcileTiers();
		return true;
	}

	// ---- Materializing ---------------------------------------------------------

	/** A view's table no longer read: dropped with its files once its readers have finished. */
	private retire(table: ViewTable | null, viewId: string, at: number): void {
		if (table) this.state.scheduleDrop(`${table.namespace}.${table.table}`, viewId, at);
	}

	/** A view without its table, target or suspension (`revert_materialization`). */
	private reverted(view: StoredView, now: number): StoredView {
		this.retire(view.table, view.id, now + GENERATION_GRACE_MS);
		const cleared = view.suspended ? this.unsuspended(view, "revert", now) : view;
		return {
			...cleared,
			is_materialized: false,
			sync_frequency: null,
			table: null,
			status: null,
			owes_rebuild: null,
			updated_at: now,
		};
	}

	/** `revert_materialization`: back to a view, read inline. Null where there is none. */
	revert(id: string): StoredView | null {
		const view = this.state.view(id);
		if (!view || view.deleted) return null;
		const reverted = this.state.putView(this.reverted(view, this.now()));
		// Without its target it leaves its tier, or it would go on materializing.
		this.reconcileTiers();
		return reverted;
	}

	/**
	 * `materialize`: the view asked to be materialized at a cadence, `24hour`
	 * unless sent, and its first run started. A cadence its lineage withholds
	 * is refused before anything is written. Null where there is none.
	 */
	async materialize(
		id: string,
		frequency: string,
		by: string | null,
	): Promise<{ view: StoredView; runId: string } | ModelRefusal | null> {
		const view = this.state.view(id);
		if (!view || view.deleted) return null;
		const asked: StoredView = {
			...view,
			is_materialized: true,
			sync_frequency: frequency,
			updated_at: this.now(),
		};
		const withheld = this.targetRefusal(asked);
		if (withheld) return withheld;
		const next = this.state.putView(asked);
		this.reconcileTiers();
		const started = await this.startRun([id], "manual", by, false);
		return { view: next, runId: started };
	}

	/**
	 * `run`: the view materialized now, joining a run of it already going
	 * (`WorkflowIDConflictPolicy.USE_EXISTING`). A view never materialized
	 * has nothing to run (API.md §5.37). Null where there is none.
	 */
	async run(
		id: string,
		fullRefresh: boolean,
		by: string | null,
	): Promise<{ runId: string; joined: boolean } | ModelRefusal | null> {
		const view = this.state.view(id);
		if (!view || view.deleted) return null;
		if (!view.is_materialized) {
			return refuse(
				400,
				"invalid_value",
				"This view isn't materialized, so there is nothing to run. Materialize it first.",
			);
		}
		// A full refresh's whole mechanism: no watermark left to build on, so the next run rebuilds
		// (PostHog's `run`), dropped before a run is joined or started.
		const current =
			fullRefresh && view.incremental_state
				? this.state.putView({
						...view,
						incremental_state: clearIncrementalState(
							view.incremental_state,
						) as StoredView["incremental_state"],
					})
				: view;
		const running = this.state.runningJobs(id)[0];
		if (running?.workflow_id) return { runId: running.workflow_id, joined: true };
		// An explicit run is a request to try again, so it gets a fresh failure window.
		if (current.suspended) this.state.putView(this.unsuspended(current, "manual_run", this.now()));
		return { runId: await this.startRun([id], "manual", by, fullRefresh), joined: false };
	}

	/**
	 * A node's `run`: it and every view above it, or below it, each resumed,
	 * in one run (`NodeViewSet.run`). Null where the view is not there.
	 */
	async runNodes(
		id: string,
		direction: "upstream" | "downstream",
		by: string | null,
	): Promise<{ runId: string; nodes: string[] } | null> {
		const view = this.state.view(id);
		if (!view || view.deleted) return null;
		const live = new Set(this.state.views().map((one) => one.id));
		const reached = reach(this.state.edges(), [id], direction === "upstream" ? "up" : "down", null);
		const nodes = [id, ...[...reached].filter((node) => live.has(node))];
		const now = this.now();
		for (const node of nodes) {
			const one = this.state.view(node);
			if (one?.suspended) this.state.putView(this.unsuspended(one, "manual_run", now));
		}
		return { runId: await this.startRun(nodes, "manual", by, false), nodes };
	}

	/**
	 * A run of these views started: a Workflow instance, whose id is the
	 * run's. What the object's alarm calls for a tier's fire or a rebuild,
	 * and the routes for a person's run.
	 */
	async startRun(
		nodes: readonly string[],
		trigger: ModelJob["trigger"],
		by: string | null,
		fullRefresh: boolean,
	): Promise<string> {
		const runId = this.newId();
		await this.runs.start({
			project: this.project,
			runId,
			nodes: [...nodes],
			trigger,
			by,
			fullRefresh,
		});
		return runId;
	}

	/**
	 * `cancel`: each running job of the view cancelled, as its Workflow being
	 * cancelled would end it — never another run's instance, which may be
	 * running other views; it stops at its next commit. Refused, in PostHog's
	 * words, where nothing runs.
	 */
	cancel(id: string): { cancelled: number } | ModelRefusal | null {
		const view = this.state.view(id);
		if (!view || view.deleted) return null;
		const running = this.state.runningJobs(id);
		if (running.length === 0) {
			return refuse(400, "invalid_value", "Cannot cancel a query that is not running");
		}
		const now = this.now();
		for (const job of running) {
			this.endJob(job, "Cancelled", CANCELLED_ERROR, now);
			this.state.log(job.view_id, job.workflow_id ?? job.id, "warn", "Run cancelled", now);
		}
		this.state.putView({ ...view, status: "Cancelled", updated_at: now });
		return { cancelled: running.length };
	}

	/** `resume`: a suspended view's marker cleared. Whether it was suspended; null where there is none. */
	resume(id: string, by = "api"): boolean | null {
		const view = this.state.view(id);
		if (!view || view.deleted) return null;
		if (!view.suspended) return false;
		this.state.putView(this.unsuspended(view, by, this.now()));
		return true;
	}

	/** A view's suspension cleared, and a reset stamped: failures before it no longer count. */
	private unsuspended(view: StoredView, by: string, now: number): StoredView {
		return { ...view, suspended: null, suspension_reset: { at: now, by } };
	}

	// ---- What a run reports ------------------------------------------------------

	/**
	 * A run begins (`preempt_dag_run`, `get_dag_structure`): the running jobs
	 * of its own views, another run's, marked preempted — never cancelled, as
	 * that run may have others still to do; and any other job whose run has
	 * ended without closing it, abandoned. Then its live views, in the order
	 * they run. Null where none is left.
	 */
	async beginRun(params: ModelRunParams): Promise<RunStructure | null> {
		const now = this.now();
		const own = new Set(params.nodes);
		const others: ModelJob[] = [];
		for (const job of this.state.runningJobs()) {
			if (job.workflow_id === params.runId) continue;
			if (own.has(job.view_id)) this.endJob(job, "Failed", PREEMPTED_ERROR, now);
			else others.push(job);
		}
		// Best effort: it must never undo or block the preemption above.
		const instances = new Map<string, Promise<"running" | "gone" | "unknown">>();
		for (const job of others) {
			const runId = job.workflow_id;
			if (!runId) continue;
			let status = instances.get(runId);
			if (!status) {
				status = this.runs.status(runId).catch(() => "unknown" as const);
				instances.set(runId, status);
			}
			if ((await status) === "gone") this.endJob(job, "Failed", ABANDONED_ERROR, this.now());
		}
		const views = params.nodes
			.map((id) => this.state.view(id))
			.filter((view): view is StoredView => view !== null && !view.deleted);
		if (views.length === 0) return null;
		const ids = new Set(views.map((view) => view.id));
		const live = new Set(this.state.views().map((view) => view.id));
		const edges = this.state
			.edges()
			.filter((edge) => live.has(edge.source) && live.has(edge.target));
		const order = executionLevels(
			views.map((view) => view.id),
			edges.filter((edge) => ids.has(edge.source) && ids.has(edge.target)),
		).flat();
		return {
			order,
			views: Object.fromEntries(
				views.map((view) => [
					view.id,
					{
						id: view.id,
						name: view.name,
						materialized: view.is_materialized,
						suspended: view.suspended !== null,
					},
				]),
			),
			edges,
		};
	}

	/**
	 * A view's run begins: a job, `Running`, its generation the next, and the
	 * view as it is now — what is planned. Null where the view has gone.
	 */
	openJob(
		params: ModelRunParams,
		viewId: string,
	): { job: ModelJob; view: StoredView; table: string } | null {
		const view = this.state.view(viewId);
		if (!view || view.deleted) return null;
		// A step retried after the job was opened finds it, rather than opening another.
		const open = this.state
			.runningJobs(viewId)
			.find((job) => job.workflow_id === params.runId && job.generation !== null);
		if (open) return { job: open, view, table: viewTableName(view.id, open.generation as number) };
		const now = this.now();
		const generation = view.generation + 1;
		const job = this.state.createJob({
			id: this.newId(),
			view_id: view.id,
			status: "Running",
			run_mode: "full_refresh",
			full_refresh_reason: view.table ? "full refresh" : "first run",
			rows_materialized: 0,
			error: null,
			workflow_id: params.runId,
			trigger: params.trigger,
			manually_triggered_by: params.trigger === "manual" ? params.by : null,
			created_by: view.created_by,
			created_at: now,
			updated_at: now,
			last_run_at: now,
			generation,
			estimate: null,
			scanned_bytes: 0,
			billed_bytes: 0,
			cost_usd: 0,
		});
		this.state.putView({ ...view, generation });
		this.state.log(view.id, params.runId, "info", `Created job ${job.id} for ${view.name}`, now);
		return { job, view, table: viewTableName(view.id, generation) };
	}

	/**
	 * A job's plan priced: kept on it, and held to the project's daily budget,
	 * whatever started the run — what the jobs since the day began have read
	 * or were estimated to, and this one, all its slices (§5.37). A refusal
	 * says why; null where the run may go on.
	 */
	priceJob(
		jobId: string,
		estimate: NonNullable<ModelJob["estimate"]> | null,
		dailyBytes: number,
	): string | null {
		const job = this.state.job(jobId);
		if (!job || job.status !== "Running") return null;
		this.state.updateJob(jobId, { estimate, updated_at: this.now() });
		if (!estimate) return null;
		const day = Math.floor(job.created_at / 86_400_000) * 86_400_000;
		// A run the day refused read nothing: its estimate is not the day's.
		const spent = this.state.runBytesSince(
			day,
			jobId,
			(one) => !one.error?.startsWith(DAILY_BUDGET_PREFIX),
		);
		if (spent + estimate.bytes > dailyBytes) {
			return `${DAILY_BUDGET_PREFIX}the project's runs have read about ${spent} bytes today, and this one would read about ${estimate.bytes} more: MODELING_DAILY_BYTES is ${dailyBytes}`;
		}
		return null;
	}

	/**
	 * A slice committed: `rows`, those the job has written so far, kept on it —
	 * so a step told twice counts once. False where the job is no longer
	 * running, preempted or cancelled.
	 */
	sliceCommitted(jobId: string, rows: number, progress?: SliceProgress): boolean {
		const job = this.state.job(jobId);
		if (!job || job.status !== "Running") return false;
		this.state.updateJob(jobId, { rows_materialized: rows, updated_at: this.now() });
		// An update's watermark moves with each slice committed into the view's table (§5.37).
		const view = progress && this.state.view(job.view_id);
		if (progress && view && job.run_mode === "incremental") {
			this.state.putView({
				...view,
				incremental_state: setIncrementalState(view.incremental_state, {
					watermark: progress.watermark,
					fingerprint: progress.fingerprint,
					mode: "incremental",
					now: this.now(),
				}) as StoredView["incremental_state"],
			});
		}
		return true;
	}

	/**
	 * How a job writes, once its plan may go on (§5.37): kept on it as PostHog's
	 * `run_mode` and `full_refresh_reason` — a failed update's reason kept for
	 * the rebuild after it — and an incremental view's history marked before
	 * any row is written. An update writes the view's table, its generation the
	 * job's; a rebuild after an update that could not be applied drops the
	 * watermark first.
	 */
	planJob(jobId: string, write: WritePlan): void {
		const job = this.state.job(jobId);
		if (!job || job.status !== "Running") return;
		const view = this.state.view(job.view_id);
		if (!view || view.deleted) return;
		const now = this.now();
		let state = view.incremental_state;
		if (write.tracking) state = recordIncrementalHistory(state) as StoredView["incremental_state"];
		if (write.kind === "full" && write.clear)
			state = clearIncrementalState(state) as StoredView["incremental_state"];
		if (state !== view.incremental_state) this.state.putView({ ...view, incremental_state: state });
		const update = write.kind === "incremental" && view.table !== null;
		this.state.updateJob(jobId, {
			run_mode: update ? "incremental" : "full_refresh",
			full_refresh_reason: update
				? null
				: reasonToRecord(job.full_refresh_reason, {
						incremental: false,
						reason: write.reason,
						since: null,
						fingerprint: null,
						config: null,
					}),
			...(update && view.table ? { generation: view.table.generation } : {}),
			updated_at: now,
		});
	}

	/**
	 * An update that could not be applied (§5.37, PostHog's
	 * `_drop_watermark_and_say_why`): the view's watermark dropped and the
	 * reason kept together, and the job rebuilding into a new generation. Its
	 * table's name; null where the job no longer runs.
	 */
	rebuildJob(jobId: string, reason: string): string | null {
		const job = this.state.job(jobId);
		if (!job || job.status !== "Running") return null;
		const view = this.state.view(job.view_id);
		if (!view || view.deleted) return null;
		const now = this.now();
		const generation = view.generation + 1;
		this.state.putView({
			...view,
			generation,
			incremental_state: clearIncrementalState(
				view.incremental_state,
			) as StoredView["incremental_state"],
		});
		this.state.updateJob(jobId, {
			run_mode: "full_refresh",
			full_refresh_reason: reason,
			generation,
			updated_at: now,
		});
		this.state.log(view.id, job.workflow_id ?? job.id, "warn", `Rebuilding after ${reason}`, now);
		return viewTableName(view.id, generation);
	}

	/**
	 * An updated table past PostHog's files' threshold, rewritten into a new
	 * generation from itself: the job's generation that one. Its table's name;
	 * null where the job no longer runs.
	 */
	compactJob(jobId: string): string | null {
		const job = this.state.job(jobId);
		if (!job || job.status !== "Running") return null;
		const view = this.state.view(job.view_id);
		if (!view || view.deleted) return null;
		const now = this.now();
		const generation = view.generation + 1;
		this.state.putView({ ...view, generation });
		this.state.updateJob(jobId, { generation, updated_at: now });
		this.state.log(
			view.id,
			job.workflow_id ?? job.id,
			"info",
			`Compacting ${view.name} into generation ${generation}`,
			now,
		);
		return viewTableName(view.id, generation);
	}

	/** Whether a job is still the view's to finish. */
	stillRunning(jobId: string): boolean {
		return this.state.job(jobId)?.status === "Running";
	}

	/**
	 * A job finished (`succeed_materialization`, `prepare_queryable_table`):
	 * the view pointed at the generation written, the one before dropped an
	 * hour later; its run state, its suspension cleared, `Modified` cleared
	 * where the run began after the edit, and an erasure's debt where it began
	 * after the erasure. A job that has ended already — preempted, cancelled —
	 * keeps its first ending, and its table is dropped: false comes back.
	 */
	finishJob(jobId: string, done: FinishedRun): boolean {
		const job = this.state.job(jobId);
		if (!job) return false;
		// Told twice, by a step retried after it finished the job: finished.
		if (job.status === "Completed") return true;
		const now = this.now();
		const view = this.state.view(job.view_id);
		const written =
			job.generation === null
				? null
				: `${MODELS_NAMESPACE}.${viewTableName(job.view_id, job.generation)}`;
		if (job.status !== "Running" || !view || view.deleted) {
			// An update's table is the view's own: never dropped for the update that ended.
			if (written && !updates(job, view)) this.state.scheduleDrop(written, job.view_id, now);
			if (job.status === "Running") this.endJob(job, "Failed", "The view was deleted", now);
			return false;
		}
		let next: StoredView = {
			...view,
			last_run: {
				at: now,
				status: "Completed",
				job_id: job.id,
				rows: done.rows,
				duration_seconds: done.duration_seconds,
				error: null,
			},
		};
		if (next.suspended) next = this.unsuspended(next, "materialization", now);
		if (next.status === "Modified" && view.updated_at <= job.created_at) next.status = null;
		// An update wrote into the view's table, which it keeps (§5.37).
		const upserted = updates(job, view);
		// Reverted while it ran: the table is not read, so it is not kept (API.md §5.37).
		if (view.is_materialized && job.generation !== null && upserted && view.table) {
			next.table = {
				...view.table,
				columns: done.columns.length > 0 ? done.columns : view.table.columns,
				rows: done.table_rows ?? view.table.rows,
				bytes: view.table.bytes + done.bytes,
				revision: view.query_revision,
				materialized_at: now,
			};
		} else if (view.is_materialized && job.generation !== null) {
			this.retire(view.table, view.id, now + GENERATION_GRACE_MS);
			next.table = {
				namespace: MODELS_NAMESPACE,
				table: viewTableName(view.id, job.generation),
				generation: job.generation,
				columns: done.columns,
				rows: done.table_rows ?? done.rows,
				bytes: done.bytes,
				revision: view.query_revision,
				materialized_at: now,
			};
			// A rebuild's watermark, kept now that the view reads what it wrote: none to keep without a
			// fingerprint or a key (PostHog's `_materialize_fully`).
			const kept = done.incremental;
			if (kept && kept.watermark !== null && kept.fingerprint !== null) {
				next.incremental_state = setIncrementalState(next.incremental_state, {
					watermark: kept.watermark,
					fingerprint: kept.fingerprint,
					mode: "full_refresh",
					now,
				}) as StoredView["incremental_state"];
			}
			// Only a rebuild from the query pays an erasure's debt: a table rewritten from itself, after an
			// update, still holds what it held.
			const fromQuery = job.run_mode !== "incremental";
			if (fromQuery && next.owes_rebuild && job.created_at > next.owes_rebuild.last)
				next.owes_rebuild = null;
			// Rebuilt, but erased again since it began: the next is due an hour after that erasure.
			else if (fromQuery && next.owes_rebuild && job.trigger === "erasure") {
				next.owes_rebuild = { ...next.owes_rebuild, started: null };
			}
		} else if (written) {
			this.state.scheduleDrop(written, job.view_id, now);
		}
		this.state.putView(next);
		this.state.updateJob(jobId, {
			status: "Completed",
			rows_materialized: done.rows,
			error: null,
			last_run_at: now,
			updated_at: now,
			scanned_bytes: done.scanned_bytes,
			billed_bytes: done.billed_bytes,
			cost_usd: done.cost_usd,
		});
		this.state.log(
			view.id,
			job.workflow_id ?? job.id,
			"info",
			`Succeeded materialization job: view=${view.name} job=${job.id} rows=${done.rows}`,
			now,
		);
		return true;
	}

	/** A job ended, by whatever ended it: its status and error the first time only. */
	private endJob(job: ModelJob, status: ModelJobStatus, error: string, now: number): void {
		const ended = this.state.updateJob(job.id, {
			status,
			rows_materialized: 0,
			error,
			last_run_at: now,
			updated_at: now,
		});
		// An update's table is the view's own: what it committed stays, and so does the table.
		if (ended && job.generation !== null && !updates(job, this.state.view(job.view_id))) {
			this.state.scheduleDrop(
				`${MODELS_NAMESPACE}.${viewTableName(job.view_id, job.generation)}`,
				job.view_id,
				now,
			);
		}
	}

	/**
	 * A job failed, or was cancelled (`fail_materialization`): its view's run
	 * state; the job's first ending kept; then, where a table it reads is
	 * gone, the view reverted, else suspended after five failures in a row.
	 */
	failJob(jobId: string, failure: { error: string; cancelled?: boolean }): ModelJob | null {
		const job = this.state.job(jobId);
		if (!job) return null;
		const now = this.now();
		const status: ModelJobStatus = failure.cancelled ? "Cancelled" : "Failed";
		// Basin SQL's words, cut before the job, the view and a suspension keep them (`kept-text.ts`).
		const error = keptText(failure.error);
		const view = this.state.view(job.view_id);
		if (view) {
			this.state.putView({
				...view,
				last_run: { at: now, status, job_id: job.id, error },
			});
		}
		this.endJob(job, status, error, now);
		this.state.log(
			job.view_id,
			job.workflow_id ?? job.id,
			"error",
			`Failed materialization job: view=${view?.name ?? job.view_id} job=${job.id} error=${error}`,
			now,
		);
		const ended = this.state.job(jobId);
		if (!ended || failure.cancelled || !view || view.deleted) return ended;
		if (error.includes(UNKNOWN_TABLE_MARKER)) {
			// Told twice, by a step retried after it reverted the view: reverted.
			if (ended.error?.startsWith(REVERTED_PREFIX)) return ended;
			const current = this.state.view(view.id) as StoredView;
			this.state.putView(this.reverted(current, now));
			this.reconcileTiers();
			return this.state.updateJob(jobId, { error: keptText(`${REVERTED_PREFIX}${ended.error}`) });
		}
		this.maybeSuspend(view.id, ended);
		return this.state.job(jobId);
	}

	/**
	 * Suspends a view whose last five jobs since its last reset all failed on
	 * their own merits (`maybe_suspend_node_for_engine`): skips are neither
	 * health nor failure, and a failure the run was denied its chance by
	 * breaks the streak. True only on the transition.
	 */
	maybeSuspend(viewId: string, job: ModelJob): boolean {
		const view = this.state.view(viewId);
		if (!view || view.suspended) return false;
		const since = view.suspension_reset?.at ?? null;
		let count = 0;
		for (const one of this.state.jobsSince(viewId, since, CONSECUTIVE_FAILURES_TO_SUSPEND)) {
			if (one.status !== "Failed" || isExternallyAborted(one.error ?? "")) break;
			count++;
		}
		if (count < CONSECUTIVE_FAILURES_TO_SUSPEND) return false;
		const now = this.now();
		this.state.putView({
			...view,
			suspended: {
				at: now,
				reason: job.error ?? "",
				job_id: job.id,
				query_fingerprint: view.query_revision,
			},
			// A fresh suspension supersedes the reset before it.
			suspension_reset: null,
		});
		this.state.updateJob(job.id, {
			error: keptText(
				`This model has been suspended after ${CONSECUTIVE_FAILURES_TO_SUSPEND} consecutive failed materializations. Error: ${job.error}`,
			),
		});
		return true;
	}

	/**
	 * The views a run skipped, a job each, `Skipped`, saying why
	 * (`record_skipped_data_modeling_jobs`): once a run, however often the
	 * step is retried.
	 */
	skipJobs(params: ModelRunParams, skipped: readonly SkippedNode[]): void {
		const now = this.now();
		const name = (id: string) => this.state.view(id)?.name;
		for (const one of skipped) {
			const view = this.state.view(one.view_id);
			if (!view) continue;
			const already = this.state
				.jobs({ viewId: view.id, limit: 50 })
				.some((job) => job.workflow_id === params.runId && job.status === "Skipped");
			if (already) continue;
			this.state.createJob({
				id: this.newId(),
				view_id: view.id,
				status: "Skipped",
				run_mode: null,
				full_refresh_reason: null,
				rows_materialized: 0,
				error: skipReason({
					failed: one.failed_upstream.map(name).filter((n): n is string => n !== undefined),
					failedTotal: one.failed_total,
					suspended: one.suspended_upstream.map(name).filter((n): n is string => n !== undefined),
					suspendedTotal: one.suspended_total,
				}),
				workflow_id: params.runId,
				trigger: params.trigger,
				manually_triggered_by: params.trigger === "manual" ? params.by : null,
				created_by: view.created_by,
				created_at: now,
				updated_at: now,
				last_run_at: now,
				generation: null,
				estimate: null,
				scanned_bytes: 0,
				billed_bytes: 0,
				cost_usd: 0,
			});
		}
	}

	/** A line of a job's log, under its view and its run. */
	logJob(jobId: string, level: "debug" | "info" | "warn" | "error", message: string): void {
		const job = this.state.job(jobId);
		if (job) this.state.log(job.view_id, job.workflow_id ?? job.id, level, message, this.now());
	}

	// ---- Tiers (§5.37, `tiers.ts`) ---------------------------------------------------

	/**
	 * The project's freshness graph (`build_frequency_graph`): its live views,
	 * their lineage, and what each source delivers; with a view as a write
	 * would leave it, and its parents, where given.
	 */
	frequencyGraph(as?: {
		view: StoredView;
		parents?: readonly string[] | undefined;
	}): FrequencyGraph {
		let views = this.state.views();
		let edges = this.state.edges();
		if (as) {
			views = [...views.filter((one) => one.id !== as.view.id), as.view];
			if (as.parents) {
				const target = as.view.id;
				edges = [
					...edges.filter((edge) => edge.target !== target),
					...[...new Set(as.parents)].map((source) => ({ source, target })),
				];
			}
		}
		return frequencyGraphOf({
			views,
			edges,
			tables: this.tables.tables(),
			schemas: this.tables.schemas(),
			sources: this.tables.sources(),
			revenue: this.tiers.revenue(),
		});
	}

	/**
	 * Why a view may not take its target, in PostHog's words; null where it may
	 * (`apply_saved_query_frequency_target`): a bucket, no fresher than its
	 * sources deliver nor staler than what reads it needs, a refusal naming
	 * the source or view that withholds it.
	 */
	private targetRefusal(view: StoredView, parents?: readonly string[]): ModelRefusal | null {
		const target = targetSecondsOf(view.sync_frequency);
		if (target === null) return null;
		const graph = this.frequencyGraph({ view, parents });
		try {
			validateDeclaredTarget({
				nodeId: view.id,
				target,
				edges: graph.edges,
				declaredTargets: graph.declaredTargets,
				sourceIntervals: graph.sourceIntervals,
				names: graph.names,
			});
			return null;
		} catch (error) {
			if (
				error instanceof UnsatisfiableFrequencyError ||
				error instanceof UnsupportedFrequencyTargetError
			) {
				return refuse(400, "invalid", error.message);
			}
			throw error;
		}
	}

	/**
	 * The tiers made to match the graph (`reconcile_dag_schedules`), after any
	 * change to a view, a target or a source: every tier it wants written,
	 * then those it no longer does removed, in one transaction; a new tier
	 * first fires at its next fire time. Drifted targets are logged. It never
	 * fails the write that asked: a graph it cannot reconcile is logged, and
	 * the tiers are left as they were.
	 */
	reconcileTiers(): TierReconcile | null {
		const now = this.now();
		try {
			const result = reconcileTiers(
				this.frequencyGraph(),
				this.tiers.tiers().map((one) => one.key),
			);
			for (const invalid of result.invalidTargets) {
				console.warn(
					"Declared freshness target outside its legal range",
					JSON.stringify({
						node_id: invalid.nodeId,
						declared: invalid.declared,
						source_floor: invalid.sourceFloor,
						consumer_ceiling: invalid.consumerCeiling,
					}),
				);
			}
			this.tiers.apply(result, (one) => this.fireAfter(one, now), this.zone, now);
			return result;
		} catch (error) {
			console.error(
				"Freshness schedule reconcile failed",
				error instanceof Error ? error.message : "error",
			);
			return null;
		}
	}

	/** When a tier fires next after `after`, in the project's zone where it is spread. */
	private fireAfter(t: Tier, after: number): number | null {
		return nextTierFireTime(this.project, t, this.zone, after);
	}

	/** A view's `sync_frequency_bounds`: every cadence, allowed or withheld, and by what. Null where there is none. */
	frequencyBounds(id: string): SyncFrequencyBounds | null {
		const view = this.state.view(id);
		if (!view || view.deleted) return null;
		const graph = this.frequencyGraph();
		return syncFrequencyBounds(viewTargetBounds(graph, id), graph.names);
	}

	/**
	 * A view's tier pinned to a phase, minutes past Monday 00:00 UTC, or spread
	 * again by null (`apply_saved_query_frequency_anchor`). Null where there is none.
	 */
	setAnchor(id: string, anchorMinutes: number | null): StoredView | ModelRefusal | null {
		const view = this.state.view(id);
		if (!view || view.deleted) return null;
		if (anchorMinutes !== null) {
			try {
				checkAnchorMinutes(anchorMinutes);
			} catch (error) {
				return refuse(400, "invalid_value", (error as Error).message, { attr: "anchor_minutes" });
			}
		}
		const next = this.state.putView({ ...view, anchor_minutes: anchorMinutes });
		this.reconcileTiers();
		return next;
	}

	/** What revenue views read (§5.35), as the API compiled them: kept, and the tiers made again. */
	noteRevenueLineage(lineage: Readonly<Record<string, readonly string[]>>): void {
		this.tiers.noteRevenue(lineage);
		this.reconcileTiers();
	}

	/**
	 * Each scheduled view's cadence, its tier's, as a `sync_frequency`, and when
	 * that tier next fires. A view in no tier rides with what reads it.
	 */
	cadences(): Record<string, { cadence: string | null; next_fire: number | null }> {
		const cadences: Record<string, { cadence: string | null; next_fire: number | null }> = {};
		for (const one of this.tiers.tiers()) {
			let cadence: string | null;
			try {
				cadence = secondsToSyncFrequency(one.tier.intervalSeconds);
			} catch {
				cadence = null;
			}
			for (const id of one.node_ids) cadences[id] = { cadence, next_fire: one.next_fire };
		}
		return cadences;
	}

	/**
	 * The tiers due, each fired once (§5.37): its live views in one run,
	 * `schedule`; skipped while the run its last fire started still goes on,
	 * PostHog's overlap rule, or where none of its views is materialized. Its
	 * next fire is the first after now, so an object that slept through
	 * several fires runs once, not once a fire missed. The graph is reconciled
	 * first, so a fire reads it as it is.
	 */
	private async fireTiers(now: number): Promise<string[]> {
		this.reconcileTiers();
		const started: string[] = [];
		for (const due of this.tiers.due(now)) {
			const next = this.fireAfter(due.tier, now);
			const views = due.node_ids
				.map((id) => this.state.view(id))
				.filter((view): view is StoredView => view !== null && !view.deleted);
			const busy = due.last_run !== null && (await this.runGoesOn(due.last_run));
			// Taken before the run is started, so a start that fails never fires in a loop.
			this.tiers.fired(due.key, now, next, null);
			if (busy || !views.some((view) => view.is_materialized)) continue;
			try {
				const runId = await this.startRun(
					views.map((view) => view.id),
					"schedule",
					null,
					false,
				);
				this.tiers.fired(due.key, now, next, runId);
				started.push(runId);
			} catch (error) {
				console.error(
					"a tier's run was not started",
					error instanceof Error ? error.message : "error",
				);
			}
		}
		return started;
	}

	/** Whether a run still goes on: its Workflow says so, or, where that cannot be told, a job of it runs. */
	private async runGoesOn(runId: string): Promise<boolean> {
		const status = await this.runs.status(runId).catch(() => "unknown" as const);
		if (status === "running") return true;
		if (status === "gone") return false;
		return this.state.runningJobs().some((job) => job.workflow_id === runId);
	}

	// ---- Erasure (§5.37) -------------------------------------------------------

	/**
	 * After an erasure: each materialized view whose lineage reaches the
	 * events, persons or groups owes a rebuild, and is read inline until it is
	 * rebuilt. How many owe one now.
	 */
	oweRebuilds(): number {
		const now = this.now();
		const edges = this.state.edges();
		const people = new Set(["events", "persons", "groups"].map(posthogNode));
		let owed = 0;
		for (const view of this.state.views()) {
			if (!view.is_materialized || !view.table) continue;
			const upstream = reach(edges, [view.id], "up", null);
			if (![...upstream].some((node) => people.has(node))) continue;
			this.state.putView({
				...view,
				owes_rebuild: {
					since: view.owes_rebuild?.since ?? now,
					last: now,
					started: view.owes_rebuild?.started ?? null,
				},
			});
			owed++;
		}
		return owed;
	}

	/** How many views owe a rebuild. */
	owed(): number {
		return this.state.views().filter((view) => view.owes_rebuild !== null).length;
	}

	/**
	 * When a view owing a rebuild is next due one: an hour after the newest
	 * erasure, once its re-hide has run; a day after the alarm last started
	 * one, which has not paid — failed, or never begun; and, while any run
	 * of it goes on, an hour from now, to look again. Null for none owed.
	 */
	private rebuildDueAt(view: StoredView, now: number): number | null {
		const owed = view.owes_rebuild;
		if (!owed || !view.is_materialized) return null;
		if (this.state.runningJobs(view.id).length > 0) return now + REBUILD_AFTER_ERASURE_MS;
		if (owed.started !== null) return owed.started + REBUILD_RETRY_MS;
		return owed.last + REBUILD_AFTER_ERASURE_MS;
	}

	/** The views due a rebuild now, none of them running. */
	dueRebuilds(now: number): string[] {
		return this.state
			.views()
			.filter((view) => {
				const at = this.rebuildDueAt(view, now);
				return at !== null && at <= now && this.state.runningJobs(view.id).length === 0;
			})
			.map((view) => view.id);
	}

	/**
	 * When the soonest of the object's own data modeling work is due: a drop,
	 * a tier's fire or a rebuild. Never before now, so the alarm never fires
	 * in a loop.
	 */
	nextDue(): number | null {
		const now = this.now();
		const times: number[] = [];
		const drop = this.state.nextDrop();
		if (drop !== null) times.push(drop);
		const fire = this.tiers.nextFire();
		if (fire !== null) times.push(fire);
		for (const view of this.state.views()) {
			const at = this.rebuildDueAt(view, now);
			if (at !== null) times.push(at);
		}
		return times.length ? Math.max(Math.min(...times), now) : null;
	}

	/**
	 * What the object's alarm does here: rebuilds due started, one run of
	 * every view that owes one, each marked started — tried again a day later
	 * where it does not pay, whether or not it could be started; the tiers
	 * due fired; and the tables due to be dropped, for the object to drop from
	 * the catalog.
	 */
	async tick(): Promise<{
		drops: Array<{ location: string; view_id: string }>;
		started: string[];
	}> {
		const now = this.now();
		this.state.prune(now);
		const rebuilds = this.dueRebuilds(now);
		for (const id of rebuilds) {
			const view = this.state.view(id) as StoredView;
			this.state.putView({
				...view,
				owes_rebuild: {
					...(view.owes_rebuild as NonNullable<StoredView["owes_rebuild"]>),
					started: now,
				},
			});
		}
		const started: string[] = [];
		if (rebuilds.length) {
			try {
				started.push(await this.startRun(rebuilds, "erasure", null, true));
			} catch (error) {
				console.error(
					"an erasure's rebuild was not started",
					error instanceof Error ? error.message : "error",
				);
			}
		}
		started.push(...(await this.fireTiers(now)));
		return { drops: this.state.dueDrops(now), started };
	}
}
