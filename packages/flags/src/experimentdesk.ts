/**
 * Where saved experiments are kept and written (API.md §5.39): their own
 * tables in the project's flags object, beside the flags they read, and the
 * one desk both flag stores send each call to, so the object in workerd and
 * the store in memory do the same.
 *
 * A call is answered whole or not at all: everything it would write is
 * planned and checked first (`experiments.ts`), its flag writes prepared as
 * the flags API prepares one, and only then written; in the object, inside
 * one transaction. Nothing here waits: a fingerprint's SHA-256 included.
 *
 * Kept here too: each metric's points, day by day (`experimentquestions.ts`);
 * which experiment-days' Workflow instances were started; backfills; and
 * what the points have been admitted to read each UTC day.
 */

import type { ActivityNote } from "./activity.ts";
import { Zone } from "@plovent/query";
import {
	BANDIT,
	type BanditDoc,
	type BanditStep,
	banditMetricProblem,
	isBinaryMetric,
} from "./bandit.ts";
import { banditDue, directedLifecycle, withBandit } from "./banditplan.ts";
import { CONTEXTUAL, type ContextualStep, type PolicyVersion } from "./contextual.ts";
import { type ArmStat, withStats } from "./optimizer.ts";
import type { ConfigProblem } from "./config.ts";
import {
	baselineKeyOf,
	cutVariantsOf,
	type ExperimentContext,
	type ExperimentFields,
	type ExperimentFlagWrite,
	type ExperimentPlan,
	type ExperimentRefusal,
	type HoldoutFields,
	holdingExperiments,
	holdoutFlagWrites,
	isLaunched,
	type Json,
	type Lifecycle,
	newExperiment,
	nextHoldoutId,
	planCreate,
	planDuplicate,
	planLifecycle,
	planSavedMetric,
	planSavedMetricChange,
	linksProblem,
	planUpdate,
	refusal,
	ruleOf,
	type SavedMetricFields,
	snapshotOf,
	type StoredExperiment,
	type StoredHoldout,
	type StoredSavedMetric,
	exposureCohortOf,
	type VariantCut,
} from "./experiments.ts";
import {
	armsOf,
	experimentQuestion,
	fingerprintOf,
	metricFingerprints,
	type PointSums,
	pointAnswer,
	resolvedMetrics,
	significanceEvents,
} from "./experimentquestions.ts";
import { rowProblem, rowRefusal } from "./rowlimit.ts";
import { sha256Hex } from "./sha256.ts";
import type {
	CohortFields,
	CohortWritten,
	FlagFields,
	Refusal,
	StoredCohort,
	StoredFlag,
} from "./store.ts";
import type { FlagOwner } from "./surveys.ts";
import type { Config } from "./types.ts";
import {
	planWebExperiment,
	type StoredWebExperiment,
	type WebExperimentFields,
	webViewOf,
} from "./webexperiments.ts";

// ---------------------------------------------------------------------------
// What is kept.

/** A metric's point: its sums as of the end of a day of the project's, or why there are none. */
export interface StoredPoint {
	experiment_id: number;
	metric_uuid: string;
	/** The fingerprint it was asked under: a point under another is dropped. */
	fingerprint: string;
	/** The project's day, `YYYY-MM-DD`. */
	day: string;
	/** As of when, epoch ms: the day's end, or the experiment's end within it. */
	as_of: number;
	status: "completed" | "failed";
	sums: PointSums | null;
	error: { code: string; detail: string } | null;
	computed_at: number;
	/** What its question was admitted to read. */
	bytes: number;
}

/** An experiment-day whose Workflow instance was started. */
export interface StoredRun {
	experiment_id: number;
	day: string;
	as_of: number;
	instance: string;
	started_at: number;
}

/** A metric's backfill: PostHog's `ExperimentTimeseriesRecalculation`. */
export interface StoredBackfill {
	id: string;
	experiment_id: number;
	metric_uuid: string;
	fingerprint: string;
	status: "pending" | "in_progress" | "completed" | "failed";
	/** The last day asked, from which it resumes. */
	last_day: string | null;
	/** The days it asks, first and last. */
	from_day: string;
	to_day: string;
	/** Every day's estimate, added up, as it was priced. */
	estimate_bytes: number | null;
	/** Each day's question's budget, where one was asked. */
	max_bytes: number | null;
	error: string | null;
	created_at: number;
	updated_at: number;
}

export interface ExperimentState {
	experiments(): StoredExperiment[];
	experiment(id: number): StoredExperiment | null;
	putExperiment(experiment: StoredExperiment): void;
	removeExperiment(id: number): void;
	/** The last id a sequence gave. */
	lastId(sequence: Sequence): number;
	noteId(sequence: Sequence, id: number): void;
	savedMetrics(): StoredSavedMetric[];
	putSavedMetric(metric: StoredSavedMetric): void;
	removeSavedMetric(id: number): void;
	holdouts(): StoredHoldout[];
	putHoldout(holdout: StoredHoldout): void;
	removeHoldout(id: number): void;
	points(experimentId: number, metric?: string): StoredPoint[];
	putPoint(point: StoredPoint): void;
	removePoint(point: Pick<StoredPoint, "experiment_id" | "metric_uuid" | "day">): void;
	runs(experimentId?: number): StoredRun[];
	putRun(run: StoredRun): void;
	removeRun(run: Pick<StoredRun, "experiment_id" | "day">): void;
	backfills(experimentId?: number): StoredBackfill[];
	putBackfill(backfill: StoredBackfill): void;
	removeBackfill(id: string): void;
	/** What points were admitted to read on a UTC day. */
	spent(day: string): number;
	spend(day: string, bytes: number): void;
}

export type Sequence = "experiment" | "saved_metric" | "holdout";

// ---------------------------------------------------------------------------
// In the object's SQLite.

const TABLES = `
CREATE TABLE IF NOT EXISTS experiments (id INTEGER PRIMARY KEY, doc TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS experiment_sequences (name TEXT PRIMARY KEY, last INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS experiment_saved_metrics (id INTEGER PRIMARY KEY, doc TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS experiment_holdouts (id INTEGER PRIMARY KEY, doc TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS experiment_points (
	experiment_id INTEGER NOT NULL,
	metric_uuid TEXT NOT NULL,
	day TEXT NOT NULL,
	doc TEXT NOT NULL,
	PRIMARY KEY (experiment_id, metric_uuid, day)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS experiment_point_runs (
	experiment_id INTEGER NOT NULL,
	day TEXT NOT NULL,
	doc TEXT NOT NULL,
	PRIMARY KEY (experiment_id, day)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS experiment_backfills (
	id TEXT PRIMARY KEY,
	experiment_id INTEGER NOT NULL,
	doc TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS experiment_point_spend (day TEXT PRIMARY KEY, bytes INTEGER NOT NULL) WITHOUT ROWID;
`;

const made = new WeakSet<SqlStorage>();

/** The experiments' tables, made once an object; web experiments kept before them moved in. */
export function experimentTables(sql: SqlStorage, flags: readonly StoredFlag[]): void {
	if (made.has(sql)) return;
	sql.exec(TABLES);
	made.add(sql);
	moveWebExperiments(sql, flags);
}

/**
 * Web experiments kept in their own table before saved experiments, moved
 * into this one with their ids, the sequence with them: each now an
 * experiment of type `web`, reading its flag's rule by its server id.
 */
function moveWebExperiments(sql: SqlStorage, flags: readonly StoredFlag[]): void {
	const exists = sql
		.exec<{ n: number }>(
			"SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'web_experiments'",
		)
		.one().n;
	if (exists === 0) return;
	const rows = sql
		.exec<{ id: number; doc: string }>("SELECT id, doc FROM web_experiments")
		.toArray();
	const last =
		sql.exec<{ last: number }>("SELECT last FROM web_experiment_ids WHERE one = 1").toArray()[0]
			?.last ?? 0;
	if (rows.length === 0 && last === 0) return;
	const state = new SqlExperimentState(sql);
	for (const row of rows) {
		const web = JSON.parse(row.doc) as StoredWebExperiment;
		if (!state.experiment(web.id)) state.putExperiment(fromWebView(web, flags));
		state.noteId("experiment", web.id);
	}
	state.noteId("experiment", last);
	sql.exec("DELETE FROM web_experiments");
	sql.exec("DELETE FROM web_experiment_ids");
}

/** A web experiment as kept before, as an experiment of type `web`. */
export function fromWebView(
	web: StoredWebExperiment,
	flags: readonly StoredFlag[],
): StoredExperiment {
	const flag = flags.find((one) => one.id === web.feature_flag_id);
	const rule = ruleOf({ id: web.id, flag_rule_id: web.flag_rule_id ?? null }, flag);
	const experiment = newExperiment(
		{ type: "web", name: web.name, feature_flag_key: web.feature_flag_key },
		{ now: web.created_at, by: web.created_by, nextId: web.id },
	);
	return {
		...experiment,
		feature_flag_id: web.feature_flag_id,
		flag_rule_id: rule?.id ?? web.flag_rule_id ?? null,
		web_variants: structuredClone(web.variants),
		start_date: web.start_date,
		end_date: web.end_date,
		archived: web.archived ?? false,
		deleted: web.deleted ?? false,
		holdout_id: rule?.holdout?.id ?? null,
		snapshot: web.start_date !== null && rule && flag ? snapshotOf(rule, flag) : null,
	};
}

export class SqlExperimentState implements ExperimentState {
	private readonly sql: SqlStorage;

	constructor(sql: SqlStorage) {
		this.sql = sql;
	}

	private docs<T>(query: string, ...binds: SqlStorageValue[]): T[] {
		return this.sql
			.exec<{ doc: string }>(query, ...binds)
			.toArray()
			.map((row) => JSON.parse(row.doc) as T);
	}

	experiments() {
		return this.docs<StoredExperiment>("SELECT doc FROM experiments ORDER BY id");
	}
	experiment(id: number) {
		return this.docs<StoredExperiment>("SELECT doc FROM experiments WHERE id = ?", id)[0] ?? null;
	}
	putExperiment(experiment: StoredExperiment) {
		this.sql.exec(
			"INSERT INTO experiments (id, doc) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET doc = excluded.doc",
			experiment.id,
			JSON.stringify(experiment),
		);
		this.noteId("experiment", experiment.id);
	}
	removeExperiment(id: number) {
		this.sql.exec("DELETE FROM experiments WHERE id = ?", id);
	}
	lastId(sequence: Sequence) {
		return (
			this.sql
				.exec<{ last: number }>("SELECT last FROM experiment_sequences WHERE name = ?", sequence)
				.toArray()[0]?.last ?? 0
		);
	}
	noteId(sequence: Sequence, id: number) {
		this.sql.exec(
			`INSERT INTO experiment_sequences (name, last) VALUES (?, ?)
			 ON CONFLICT (name) DO UPDATE SET last = max(last, excluded.last)`,
			sequence,
			id,
		);
	}
	savedMetrics() {
		return this.docs<StoredSavedMetric>("SELECT doc FROM experiment_saved_metrics ORDER BY id");
	}
	putSavedMetric(metric: StoredSavedMetric) {
		this.sql.exec(
			"INSERT INTO experiment_saved_metrics (id, doc) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET doc = excluded.doc",
			metric.id,
			JSON.stringify(metric),
		);
		this.noteId("saved_metric", metric.id);
	}
	removeSavedMetric(id: number) {
		this.sql.exec("DELETE FROM experiment_saved_metrics WHERE id = ?", id);
	}
	holdouts() {
		return this.docs<StoredHoldout>("SELECT doc FROM experiment_holdouts ORDER BY id");
	}
	putHoldout(holdout: StoredHoldout) {
		this.sql.exec(
			"INSERT INTO experiment_holdouts (id, doc) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET doc = excluded.doc",
			holdout.id,
			JSON.stringify(holdout),
		);
		this.noteId("holdout", holdout.id);
	}
	removeHoldout(id: number) {
		this.sql.exec("DELETE FROM experiment_holdouts WHERE id = ?", id);
	}
	points(experimentId: number, metric?: string) {
		return metric === undefined
			? this.docs<StoredPoint>(
					"SELECT doc FROM experiment_points WHERE experiment_id = ? ORDER BY metric_uuid, day",
					experimentId,
				)
			: this.docs<StoredPoint>(
					"SELECT doc FROM experiment_points WHERE experiment_id = ? AND metric_uuid = ? ORDER BY day",
					experimentId,
					metric,
				);
	}
	putPoint(point: StoredPoint) {
		this.sql.exec(
			`INSERT INTO experiment_points (experiment_id, metric_uuid, day, doc) VALUES (?, ?, ?, ?)
			 ON CONFLICT (experiment_id, metric_uuid, day) DO UPDATE SET doc = excluded.doc`,
			point.experiment_id,
			point.metric_uuid,
			point.day,
			JSON.stringify(point),
		);
	}
	removePoint(point: Pick<StoredPoint, "experiment_id" | "metric_uuid" | "day">) {
		this.sql.exec(
			"DELETE FROM experiment_points WHERE experiment_id = ? AND metric_uuid = ? AND day = ?",
			point.experiment_id,
			point.metric_uuid,
			point.day,
		);
	}
	runs(experimentId?: number) {
		return experimentId === undefined
			? this.docs<StoredRun>("SELECT doc FROM experiment_point_runs ORDER BY experiment_id, day")
			: this.docs<StoredRun>(
					"SELECT doc FROM experiment_point_runs WHERE experiment_id = ? ORDER BY day",
					experimentId,
				);
	}
	putRun(run: StoredRun) {
		this.sql.exec(
			`INSERT INTO experiment_point_runs (experiment_id, day, doc) VALUES (?, ?, ?)
			 ON CONFLICT (experiment_id, day) DO UPDATE SET doc = excluded.doc`,
			run.experiment_id,
			run.day,
			JSON.stringify(run),
		);
	}
	removeRun(run: Pick<StoredRun, "experiment_id" | "day">) {
		this.sql.exec(
			"DELETE FROM experiment_point_runs WHERE experiment_id = ? AND day = ?",
			run.experiment_id,
			run.day,
		);
	}
	backfills(experimentId?: number) {
		return experimentId === undefined
			? this.docs<StoredBackfill>("SELECT doc FROM experiment_backfills")
			: this.docs<StoredBackfill>(
					"SELECT doc FROM experiment_backfills WHERE experiment_id = ?",
					experimentId,
				);
	}
	putBackfill(backfill: StoredBackfill) {
		this.sql.exec(
			`INSERT INTO experiment_backfills (id, experiment_id, doc) VALUES (?, ?, ?)
			 ON CONFLICT (id) DO UPDATE SET doc = excluded.doc`,
			backfill.id,
			backfill.experiment_id,
			JSON.stringify(backfill),
		);
	}
	removeBackfill(id: string) {
		this.sql.exec("DELETE FROM experiment_backfills WHERE id = ?", id);
	}
	spent(day: string) {
		return (
			this.sql
				.exec<{ bytes: number }>("SELECT bytes FROM experiment_point_spend WHERE day = ?", day)
				.toArray()[0]?.bytes ?? 0
		);
	}
	spend(day: string, bytes: number) {
		this.sql.exec(
			`INSERT INTO experiment_point_spend (day, bytes) VALUES (?, ?)
			 ON CONFLICT (day) DO UPDATE SET bytes = bytes + excluded.bytes`,
			day,
			bytes,
		);
		// A month of days is all an admission reads back.
		this.sql.exec("DELETE FROM experiment_point_spend WHERE day < ?", dayBefore(day, 31));
	}
}

/** `YYYY-MM-DD`, that many days before. */
function dayBefore(day: string, days: number): string {
	const [y, m, d] = day.split("-").map(Number) as [number, number, number];
	return new Date(Date.UTC(y, m - 1, d - days)).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// In memory: `MemoryFlagStore`'s.

export class MemoryExperimentState implements ExperimentState {
	private readonly kept = {
		experiments: new Map<number, StoredExperiment>(),
		sequences: new Map<Sequence, number>(),
		savedMetrics: new Map<number, StoredSavedMetric>(),
		holdouts: new Map<number, StoredHoldout>(),
		points: new Map<string, StoredPoint>(),
		runs: new Map<string, StoredRun>(),
		backfills: new Map<string, StoredBackfill>(),
		spend: new Map<string, number>(),
	};

	/** All of it, to put back where a call fails part way. */
	snapshot(): unknown {
		return structuredClone(this.kept);
	}
	restore(snapshot: unknown): void {
		Object.assign(this.kept, structuredClone(snapshot));
	}

	experiments() {
		return structuredClone([...this.kept.experiments.values()].sort((a, b) => a.id - b.id));
	}
	experiment(id: number) {
		const found = this.kept.experiments.get(id);
		return found ? structuredClone(found) : null;
	}
	putExperiment(experiment: StoredExperiment) {
		this.kept.experiments.set(experiment.id, structuredClone(experiment));
		this.noteId("experiment", experiment.id);
	}
	removeExperiment(id: number) {
		this.kept.experiments.delete(id);
	}
	lastId(sequence: Sequence) {
		return this.kept.sequences.get(sequence) ?? 0;
	}
	noteId(sequence: Sequence, id: number) {
		this.kept.sequences.set(sequence, Math.max(this.lastId(sequence), id));
	}
	savedMetrics() {
		return structuredClone([...this.kept.savedMetrics.values()].sort((a, b) => a.id - b.id));
	}
	putSavedMetric(metric: StoredSavedMetric) {
		this.kept.savedMetrics.set(metric.id, structuredClone(metric));
		this.noteId("saved_metric", metric.id);
	}
	removeSavedMetric(id: number) {
		this.kept.savedMetrics.delete(id);
	}
	holdouts() {
		return structuredClone([...this.kept.holdouts.values()].sort((a, b) => a.id - b.id));
	}
	putHoldout(holdout: StoredHoldout) {
		this.kept.holdouts.set(holdout.id, structuredClone(holdout));
		this.noteId("holdout", holdout.id);
	}
	removeHoldout(id: number) {
		this.kept.holdouts.delete(id);
	}
	points(experimentId: number, metric?: string) {
		return structuredClone(
			[...this.kept.points.values()]
				.filter(
					(point) =>
						point.experiment_id === experimentId &&
						(metric === undefined || point.metric_uuid === metric),
				)
				.sort((a, b) =>
					a.metric_uuid === b.metric_uuid
						? a.day < b.day
							? -1
							: 1
						: a.metric_uuid < b.metric_uuid
							? -1
							: 1,
				),
		);
	}
	putPoint(point: StoredPoint) {
		this.kept.points.set(
			`${point.experiment_id}/${point.metric_uuid}/${point.day}`,
			structuredClone(point),
		);
	}
	removePoint(point: Pick<StoredPoint, "experiment_id" | "metric_uuid" | "day">) {
		this.kept.points.delete(`${point.experiment_id}/${point.metric_uuid}/${point.day}`);
	}
	runs(experimentId?: number) {
		return structuredClone(
			[...this.kept.runs.values()]
				.filter((run) => experimentId === undefined || run.experiment_id === experimentId)
				.sort(
					(a, b) =>
						a.experiment_id - b.experiment_id || (a.day < b.day ? -1 : a.day > b.day ? 1 : 0),
				),
		);
	}
	putRun(run: StoredRun) {
		this.kept.runs.set(`${run.experiment_id}/${run.day}`, structuredClone(run));
	}
	removeRun(run: Pick<StoredRun, "experiment_id" | "day">) {
		this.kept.runs.delete(`${run.experiment_id}/${run.day}`);
	}
	backfills(experimentId?: number) {
		return structuredClone(
			[...this.kept.backfills.values()].filter(
				(backfill) => experimentId === undefined || backfill.experiment_id === experimentId,
			),
		);
	}
	putBackfill(backfill: StoredBackfill) {
		this.kept.backfills.set(backfill.id, structuredClone(backfill));
	}
	removeBackfill(id: string) {
		this.kept.backfills.delete(id);
	}
	spent(day: string) {
		return this.kept.spend.get(day) ?? 0;
	}
	spend(day: string, bytes: number) {
		this.kept.spend.set(day, this.spent(day) + bytes);
	}
}

// ---------------------------------------------------------------------------
// The flags a desk writes, as the store holding it writes them.

/** A flag write prepared: its filters resolved and checked. */
export type PreparedFlag = Omit<FlagFields, "filters"> & { filters?: Config };

export interface FlagsPort {
	/** The project's flags not deleted. */
	live(): StoredFlag[];
	/**
	 * A flag write's fields made whole, as the flags API's `prepare` makes
	 * them against the project's flags and cohorts now; `current` is the flag
	 * it changes, null for a new one.
	 */
	prepare(
		key: string,
		fields: FlagFields,
		current: StoredFlag | null,
	): { fields: PreparedFlag } | { refused: Refusal };
	/** What owns each flag besides experiments: surveys and early access features. */
	owners(): Map<number, FlagOwner>;
	/** A new flag's row: its id. */
	insert(key: string, fields: PreparedFlag, by: string, now: number): number;
	/** A flag's row changed, its version with it. */
	rewrite(current: StoredFlag, fields: PreparedFlag, now: number): void;
	/** A cohort made, as `POST /v0/cohorts` makes one, and recorded with `note` where given (API.md §5.45). */
	createCohort(fields: CohortFields, by: string, now: number, note?: ActivityNote): CohortWritten;
	/** A new uuid: metrics', backfills'. */
	uuid(): string;
}

// ---------------------------------------------------------------------------
// The calls.

/** An experiment as read: it, its flag, the shared metrics it links and its holdout. */
export interface ExperimentRead {
	experiment: StoredExperiment;
	/** Its flag, where it keeps one and it is not deleted. */
	flag: StoredFlag | null;
	/** The shared metrics it links, in its links' order. */
	saved: StoredSavedMetric[];
	holdout: StoredHoldout | null;
}

export interface ExperimentsListed {
	experiments: StoredExperiment[];
	/** The flags they read, not deleted. */
	flags: StoredFlag[];
	saved: StoredSavedMetric[];
	holdouts: StoredHoldout[];
}

export type ExperimentWritten = { read: ExperimentRead } | { refused: ExperimentRefusal };

/** A day's point to ask: its question, and what to keep it as. */
export interface PointAsk {
	uuid: string;
	fingerprint: string;
	question: Json;
	/** The question's metric, which its sums are read as. */
	metric: Json;
	keys: string[];
}

export interface DueRun {
	instance: string;
	experiment_id: number;
	day: string;
	as_of: number;
}

/** Each call and what it answers. */
export interface ExperimentOps {
	list: { call: Record<never, never>; answer: ExperimentsListed };
	get: { call: { id: number; deleted?: boolean }; answer: ExperimentRead | null };
	create: {
		call: { fields: ExperimentFields; by: string; now: number; note?: ActivityNote };
		answer: ExperimentWritten;
	};
	update: {
		call: {
			id: number;
			fields: ExperimentFields;
			now: number;
			note?: ActivityNote;
			/** The version the writer read; another is a conflict (409). */
			if_version?: number;
			/** Its flag's version as the writer read it, null for none; another is a conflict (409). */
			if_flag_version?: number | null;
		};
		answer: ExperimentWritten | null;
	};
	lifecycle: {
		call: {
			id: number;
			change: Lifecycle;
			now: number;
			note?: ActivityNote;
			/** The version the writer read; another is a conflict (409). */
			if_version?: number;
			/**
			 * Its flag's version as the writer read it, null for none; another is
			 * a conflict (409). A rollout moves the flag's version and leaves the
			 * experiment's, so a write judged on both names both.
			 */
			if_flag_version?: number | null;
		};
		answer: ExperimentWritten | null;
	};
	duplicate: {
		call: {
			id: number;
			feature_flag_key?: string;
			name?: string;
			by: string;
			now: number;
			note?: ActivityNote;
		};
		answer: ExperimentWritten | null;
	};
	exposure_cohort: {
		/** `note`: who asked, which the cohort's entry in the record keeps (API.md §5.45). */
		call: { id: number; by: string; now: number; note?: ActivityNote };
		answer: { read: ExperimentRead; cohort: StoredCohort } | { refused: ExperimentRefusal } | null;
	};
	/** A web experiment deleted, as `/v0/web_experiments` deletes one: gone, its points with it. */
	remove: { call: { id: number; now?: number; note?: ActivityNote }; answer: boolean };
	web_create: {
		call: { fields: WebExperimentFields; by: string; now: number; note?: ActivityNote };
		answer: ExperimentWritten;
	};
	web_update: {
		call: { id: number; fields: WebExperimentFields; now: number; note?: ActivityNote };
		answer: ExperimentWritten | null;
	};
	saved_metrics: {
		call: Record<never, never>;
		answer: { saved: StoredSavedMetric[]; experiments: StoredExperiment[] };
	};
	saved_metric_create: {
		call: { fields: SavedMetricFields; by: string; now: number };
		answer: { metric: StoredSavedMetric } | { refused: ExperimentRefusal };
	};
	saved_metric_update: {
		call: { id: number; fields: SavedMetricFields; now: number };
		answer: { metric: StoredSavedMetric } | { refused: ExperimentRefusal } | null;
	};
	saved_metric_delete: { call: { id: number; now: number }; answer: boolean };
	holdouts: { call: Record<never, never>; answer: StoredHoldout[] };
	holdout_create: {
		call: { fields: HoldoutFields; by: string; now: number };
		answer: { holdout: StoredHoldout } | { refused: ExperimentRefusal };
	};
	holdout_update: {
		/** `note`: who changes it, kept in the record with each flag its change rewrites. */
		call: { id: number; fields: HoldoutFields; now: number; note?: ActivityNote };
		answer: { holdout: StoredHoldout } | { refused: ExperimentRefusal } | null;
	};
	holdout_delete: { call: { id: number; now: number; note?: ActivityNote }; answer: boolean };
	points: {
		call: { id: number; metric: string };
		answer: {
			read: ExperimentRead;
			fingerprint: string | null;
			points: StoredPoint[];
			backfill: StoredBackfill | null;
		} | null;
	};
	backfill: {
		call: {
			id: number;
			metric: string;
			from_day: string;
			to_day: string;
			estimate_bytes: number | null;
			max_bytes: number | null;
			now: number;
		};
		answer: { backfill: StoredBackfill; existing: boolean } | { refused: ExperimentRefusal } | null;
	};
	backfill_state: {
		call: {
			backfill: string;
			status?: StoredBackfill["status"];
			last_day?: string;
			error?: string | null;
			now: number;
		};
		answer: StoredBackfill | null;
	};
	point_plan: {
		call: { id: number; as_of: number; metric?: string };
		answer: { read: ExperimentRead; asks: PointAsk[] } | null;
	};
	point_admit: {
		/** `unpriced`: its price could not be had, so it is admitted only while the day has room. */
		call: { bytes: number; limit: number; now: number; unpriced?: boolean };
		answer: { admitted: true } | { admitted: false; detail: string };
	};
	/**
	 * A point's reads, as Basin reported them, put in place of what it was
	 * admitted at: the difference added to the UTC day it was admitted on.
	 */
	point_settle: {
		call: { day: string; bytes: number };
		answer: { spent: number };
	};
	point_record: {
		call: {
			id: number;
			metric: string;
			fingerprint: string;
			day: string;
			as_of: number;
			sums: PointSums | null;
			error: { code: string; detail: string } | null;
			bytes: number;
			/** Whether a variant it makes newly significant says so: a backfill's days do not. */
			notify?: boolean;
			now: number;
		};
		answer: { recorded: boolean; events: Json[] };
	};
	runs_due: {
		call: { now: number; project: string };
		answer: { due: DueRun[]; next: number | null };
	};
	/** When the next point is due, nothing started: what the alarm is set for. */
	points_next: { call: { now: number }; answer: number | null };
	run_failed: { call: { id: number; day: string }; answer: boolean };
	/** What a bandit's update reads and asks (API.md §5.59); null where none is to run. */
	bandit_plan: { call: { id: number; now: number }; answer: BanditPlan | null };
	/** An update that wrote no version: what it came to, and when the next is due. */
	bandit_step: {
		call: {
			id: number;
			step: BanditStep;
			next_at: number | null;
			/** An optimizer's: what the update read of each live arm, its strikes among them. */
			stats?: Record<string, ArmStat>;
			/** The experiment's version its plan read: another, and nothing is written. */
			revision?: number;
		};
		answer: boolean;
	};
	/**
	 * What a contextual policy's training came to (§5.59's contextual): its
	 * step, and the version it writes, kept with the last `kept_versions`.
	 */
	contextual_step: {
		call: { id: number; step: ContextualStep; version?: PolicyVersion };
		answer: boolean;
	};
	/** The bandits whose update is due, each a Workflow instance; and when the next is. */
	bandits_due: {
		call: { now: number; project: string };
		answer: { due: BanditRun[]; next: number | null };
	};
}

/** What a bandit's update reads and asks (`banditrun.ts`). */
export interface BanditPlan {
	/** Its first primary metric's question, in its attribution window, the matured alone, by version. */
	question: Json;
	/** Its rule's variants, in order. */
	keys: string[];
	control: string;
	/** Whether its metric is a conversion, Beta's, else a mean, Normal's. */
	binary: boolean;
	/** Whether less of it is better. */
	lower: boolean;
	/** The variants none of its split: those its guardrails cut, and those excluded. */
	retired: string[];
	doc: BanditDoc;
	launched_at: number;
	/**
	 * The experiment's version as the plan read it: the update writes only
	 * while it is still that, so an arm added, a pause, a cut or a reset and
	 * launch while its question ran is never written over from a stale plan.
	 */
	revision: number;
	/** Its rule is paused: nothing is exposed, and no version is written. */
	paused: boolean;
	/** What its draws are seeded with: the same update, the same draws. */
	seed: string;
}

/** A bandit's update due: its Workflow instance, one an hour at most. */
export interface BanditRun {
	instance: string;
	experiment_id: number;
}

/** What a day's point Workflow instance is started with. */
export interface PointParams {
	project: string;
	experimentId: number;
	day: string;
	as_of: number;
	/** A backfill's id, where it is one: it asks its metric each day, from where it left off. */
	backfill?: string;
	/**
	 * A guardrail check, where it is one (`guardrails.ts`): a widening's
	 * guardrails asked now, and the change put back if one breaches. Its
	 * `experimentId` is the experiment's, or 0 for a flag; `day` is empty.
	 */
	guardrail?: { scope: "FeatureFlag" | "Experiment"; item_id: string; check: number };
	/** A bandit's update, where it is one (`banditrun.ts`): its `day` is empty. */
	bandit?: { at: number };
}

/** Where the flags object starts points: a deployment's `EXPERIMENT_POINTS` Workflow, for its project. */
export interface ExperimentPointsHook {
	workflow: { create(options: { id: string; params: PointParams }): Promise<unknown> };
	project: string;
}

export type ExperimentCall = {
	[K in keyof ExperimentOps]: { op: K } & ExperimentOps[K]["call"];
}[keyof ExperimentOps];

export type ExperimentAnswer<C extends ExperimentCall> = ExperimentOps[C["op"]]["answer"];

/** How long after a day ends its point is due: the late-data hold questions keep (API.md §5.29). */
export const POINT_HOLD_MS = 15 * 60_000;
/** How long after its start an experiment gets daily points: PostHog's `EXPERIMENT_RECALCULATION_MAX_AGE_DAYS`. */
export const POINT_HORIZON_MS = 60 * 24 * 60 * 60_000;
/** `EXPERIMENT_DAILY_BYTES` unless set: 100 GB a UTC day, as views' `MODELING_DAILY_BYTES`. */
export const DEFAULT_EXPERIMENT_DAILY_BYTES = 100_000_000_000;

/** The project's daily budget for its points, from its setting. */
export function experimentDailyBytes(setting: string | number | undefined): number {
	const n = Number(setting ?? DEFAULT_EXPERIMENT_DAILY_BYTES);
	return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_EXPERIMENT_DAILY_BYTES;
}

/** The project's day an instant falls in, `YYYY-MM-DD`. */
/**
 * The instants at which two lists of an experiment's cut variants differ:
 * each cut or restore one has and the other has not. A metric's window
 * changes only from the earliest of them on.
 */
export function cutChanges(before: readonly VariantCut[], after: readonly VariantCut[]): number[] {
	const instants = (cuts: readonly VariantCut[]) =>
		cuts.flatMap((cut) => [
			`${cut.key}@${cut.at}`,
			...(cut.restored_at === null ? [] : [`${cut.key}~${cut.restored_at}`]),
		]);
	const was = new Set(instants(before));
	const is = new Set(instants(after));
	return [...was, ...is]
		.filter((one) => !(was.has(one) && is.has(one)))
		.map((one) => Number(one.slice(one.search(/[@~]\d+$/u) + 1)));
}

export function dayIn(at: number, zone: Zone): string {
	return zone.iso(zone.startOf(at, "day", "sunday")).slice(0, 10);
}

/** The instant a day of the project's ends: the next one's start. */
export function dayEnd(day: string, zone: Zone): number {
	const [y, m, d] = day.split("-").map(Number) as [number, number, number];
	return zone.at(y, m, d + 1);
}

/** The project's days from one to another, both included. */
export function daysBetween(first: string, last: string, zone: Zone): string[] {
	const days: string[] = [];
	for (let day = first; day <= last;) {
		days.push(day);
		const next = dayIn(dayEnd(day, zone), zone);
		if (next <= day) break;
		day = next;
	}
	return days;
}

/**
 * An instance id a Workflow takes, the project's: one per experiment-day as
 * of an instant from a start. A day taken again — its experiment's end
 * moved, or its start — is another instance, where an id is never reused.
 */
export function runInstance(
	project: string,
	experimentId: number,
	day: string,
	asOf: number,
	start: number,
): string {
	return `xp-${sha256Hex(project).slice(0, 16)}-${experimentId}-${day}-${sha256Hex(`${start}/${asOf}`).slice(0, 8)}`;
}

/** A backfill's instance id. */
export function backfillInstance(project: string, backfill: string): string {
	return `xb-${sha256Hex(project).slice(0, 16)}-${backfill}`;
}

/** A problem's field said of what an experiment sent: its rule's split, rollout and holdout. */
function asExperimentAttrs(refused: ExperimentRefusal): ExperimentRefusal {
	if (refused.status === 409) return refused;
	return {
		status: 400,
		problems: refused.problems.map((problem): ConfigProblem => {
			const attr = problem.attr
				.replace(
					/^filters\.rules\[\d+\]\.variants\[(\d+)\]\.weight$/,
					"variants[$1].rollout_percentage",
				)
				.replace(/^filters\.rules\[\d+\]\.variants/, "variants")
				.replace(/^filters\.rules\[\d+\]\.rollout_percentage$/, "rollout_percentage")
				.replace(/^filters\.rules\[\d+\]\.holdout.*$/, "holdout_id")
				.replace(/^filters\.aggregation_group_type_index$/, "aggregation_group_type_index");
			return { ...problem, attr };
		}),
	};
}

const takenRefusal = (key: string): ExperimentRefusal => ({
	status: 409,
	detail: `a flag has the key ${key} already`,
});

/**
 * An experiment that would pass what one row holds, found once its flags
 * were written: thrown, so the call's transaction (the object's, or the
 * memory store's snapshot) puts them back, and answered as the call's
 * refusal. Only `keep` throws it, in calls whose answer is an
 * `ExperimentWritten`.
 */
export class ExperimentTooLarge extends Error {
	readonly refused: ExperimentRefusal;

	constructor(refused: ExperimentRefusal) {
		super("an experiment past what one row holds");
		this.refused = refused;
	}
}

/**
 * The calls, answered over a store's tables and flags. Synchronous: the
 * flags object runs each inside one transaction.
 */
export class ExperimentDesk {
	/** Whether a call wrote a flag: the store then counts a revision, and tallies follow. */
	flagsWritten = false;
	/** The flag a call made for its experiment, by its id: one it adopted or shares is not made. */
	flagMade: number | null = null;
	/** Whether a call changed what posthog-js reads of web experiments. */
	feedChanged = false;

	private readonly state: ExperimentState;
	private readonly flags: FlagsPort;
	/** The project's zone: its days, and its questions'. */
	private readonly zone: string;

	constructor(state: ExperimentState, flags: FlagsPort, zone: string) {
		this.state = state;
		this.flags = flags;
		this.zone = zone;
	}

	run<C extends ExperimentCall>(call: C): ExperimentAnswer<C> {
		return this.answer(call) as ExperimentAnswer<C>;
	}

	private answer(call: ExperimentCall): unknown {
		switch (call.op) {
			case "list":
				return this.listed();
			case "get":
				return this.read(call.id, call.deleted === true);
			case "create":
				return this.write(null, call.by, call.now, (ctx) =>
					withBandit(planCreate(call.fields, ctx), null, call.fields, ctx),
				);
			case "update": {
				const current = this.state.experiment(call.id);
				// A deleted one is found only to be restored.
				if (!current || (current.deleted && call.fields.deleted !== false)) return null;
				const moved = this.moved(current, call);
				if (moved) return moved;
				return this.write(current, current.created_by, call.now, (ctx) =>
					withBandit(planUpdate(current, call.fields, ctx), current, call.fields, ctx),
				);
			}
			case "lifecycle": {
				const current = this.live(call.id);
				if (!current) return null;
				const moved = this.moved(current, call);
				if (moved) return moved;
				return this.write(current, current.created_by, call.now, (ctx) =>
					withBandit(
						planLifecycle(current, directedLifecycle(call.change, current, ctx), ctx),
						current,
						null,
						ctx,
						call.change.action === "launch" ? call.change.triage_priors : undefined,
					),
				);
			}
			case "duplicate": {
				const source = this.live(call.id);
				if (!source) return null;
				return this.write(null, call.by, call.now, (ctx) =>
					planDuplicate(
						source,
						{
							...(call.feature_flag_key === undefined
								? {}
								: { feature_flag_key: call.feature_flag_key }),
							...(call.name === undefined ? {} : { name: call.name }),
						},
						ctx,
					),
				);
			}
			case "exposure_cohort":
				return this.exposureCohort(call.id, call.by, call.now, call.note);
			case "remove":
				return this.remove(call.id);
			case "web_create":
				return this.webCreate(call.fields, call.by, call.now);
			case "web_update":
				return this.webUpdate(call.id, call.fields, call.now);
			case "saved_metrics":
				return { saved: this.state.savedMetrics(), experiments: this.state.experiments() };
			case "saved_metric_create":
				return this.savedMetricCreate(call.fields, call.by, call.now);
			case "saved_metric_update":
				return this.savedMetricUpdate(call.id, call.fields, call.now);
			case "saved_metric_delete":
				return this.savedMetricDelete(call.id);
			case "holdouts":
				return this.state.holdouts();
			case "holdout_create":
				return this.holdoutCreate(call.fields, call.by, call.now);
			case "holdout_update":
				return this.holdoutUpdate(call.id, call.fields, call.now);
			case "holdout_delete":
				return this.holdoutDelete(call.id, call.now);
			case "points":
				return this.points(call.id, call.metric);
			case "backfill":
				return this.backfill(call);
			case "backfill_state":
				return this.backfillState(call);
			case "point_plan":
				return this.pointPlan(call.id, call.as_of, call.metric);
			case "point_admit":
				return this.admit(call.bytes, call.limit, call.now, call.unpriced === true);
			case "point_settle":
				return this.settle(call.day, call.bytes);
			case "point_record":
				return this.record(call);
			case "runs_due":
				return this.runsDue(call.now, call.project, true);
			case "points_next":
				return this.runsDue(call.now, "", false).next;
			case "run_failed": {
				this.state.removeRun({ experiment_id: call.id, day: call.day });
				return true;
			}
			case "bandit_plan":
				return this.banditPlan(call.id, call.now);
			case "bandit_step":
				return this.banditStep(call.id, call.step, call.next_at, call.stats, call.revision);
			case "bandits_due":
				return this.banditsDue(call.now, call.project);
			case "contextual_step":
				return this.contextualStep(call.id, call.step, call.version);
		}
	}

	// -------------------------------------------------------------------------
	// Bandits (§5.59).

	private banditPlan(id: number, now: number): BanditPlan | null {
		const experiment = this.live(id);
		const bandit = experiment?.bandit;
		if (!experiment || !bandit || experiment.start_date === null || experiment.end_date !== null) {
			return null;
		}
		const read = this.readOf(experiment, this.flags.live());
		const flag = read.flag ?? undefined;
		const rule = ruleOf(experiment, flag);
		const arms = armsOf(experiment, flag);
		const primary = resolvedMetrics(experiment, read.saved).find(
			(metric) => metric.role === "primary",
		);
		if (!rule || !arms || !primary || banditMetricProblem(primary.metric)) return null;
		const keys = rule.variants.map((variant) => variant.key);
		// Its attribution window over the metric's own: an outcome counts within it, and only once it closed.
		const windowed = {
			...primary,
			breakdowns: null,
			metric: {
				...primary.metric,
				conversion_window: { value: bandit.attribution_hours, unit: "hour" },
			},
		};
		const { stats: _stats, ...question } = experimentQuestion(
			experiment,
			windowed,
			arms,
			{ from: experiment.start_date },
			this.zone,
		);
		return {
			question: {
				...question,
				only_matured: true,
				// A contextual policy's cells, which its training reads (§5.59's contextual).
				...(bandit.contextual
					? { contextual: { lookback_days: bandit.contextual.lookback_days } }
					: {}),
			},
			keys,
			control: baselineKeyOf(experiment.baseline, keys),
			binary: isBinaryMetric(primary.metric),
			lower: primary.goal === "decrease",
			retired: [
				...new Set([...cutVariantsOf(experiment), ...(experiment.excluded_variants ?? [])]),
			],
			doc: structuredClone(bandit),
			launched_at: experiment.start_date,
			revision: experiment.version,
			paused: rule.paused,
			seed: `${experiment.id}:${bandit.versions.length}:${now}`,
		};
	}

	private banditStep(
		id: number,
		step: BanditStep,
		next: number | null,
		stats?: Record<string, ArmStat>,
		revision?: number,
	): boolean {
		const current = this.live(id);
		if (!current?.bandit || current.start_date === null || current.end_date !== null) return false;
		// Changed since its plan was read: its strikes and its schedule are another run's.
		if (revision !== undefined && current.version !== revision) return false;
		const experiment = structuredClone(current);
		const bandit = current.bandit as BanditDoc;
		experiment.bandit = {
			...bandit,
			last: step,
			next_at: next,
			// An optimizer's strikes count whether or not a version is written.
			...(bandit.optimizer && stats
				? { optimizer: withStats(bandit.optimizer, stats, [], null, step.at) }
				: {}),
		};
		this.keep(experiment, current);
		return true;
	}

	private contextualStep(id: number, step: ContextualStep, version?: PolicyVersion): boolean {
		const current = this.live(id);
		const policy = current?.bandit?.contextual;
		if (!current?.bandit || !policy || current.start_date === null || current.end_date !== null) {
			return false;
		}
		const experiment = structuredClone(current);
		experiment.bandit = {
			...current.bandit,
			contextual: {
				...policy,
				last: step,
				...(version
					? {
							versions: [...policy.versions, version].slice(-CONTEXTUAL.kept_versions),
							version_count: Math.max(policy.version_count, version.version),
						}
					: {}),
			},
		};
		this.keep(experiment, current);
		return true;
	}

	private banditsDue(now: number, project: string): { due: BanditRun[]; next: number | null } {
		const flags = this.flags.live();
		const due: BanditRun[] = [];
		let next: number | null = null;
		for (const experiment of this.state.experiments()) {
			const bandit = experiment.bandit;
			if (!bandit || bandit.next_at === null) continue;
			const flag = flags.find((one) => one.id === experiment.feature_flag_id);
			if (banditDue(experiment, flag, now)) {
				// One an hour: a run that never recorded is started again the next hour.
				due.push({
					instance: `xbandit-${sha256Hex(project).slice(0, 16)}-${experiment.id}-${Math.floor(now / 3_600_000)}`,
					experiment_id: experiment.id,
				});
			} else if (
				banditDue(experiment, flag, bandit.next_at) &&
				(next === null || bandit.next_at < next)
			) {
				next = bandit.next_at;
			}
		}
		return { due, next };
	}

	/**
	 * The conflict where an experiment, or its flag, is no longer at the
	 * version its writer read (`if_version`, `if_flag_version`); null where it
	 * is, or the writer named none.
	 */
	private moved(
		current: StoredExperiment,
		held: { if_version?: number; if_flag_version?: number | null },
	): { refused: ExperimentRefusal } | null {
		if (held.if_version !== undefined && current.version !== held.if_version) {
			return {
				refused: {
					status: 409,
					detail: `The experiment is at version ${current.version}, not ${held.if_version}: it changed since it was read. Read it again, and decide again.`,
					extra: { current_version: current.version },
				},
			};
		}
		if (held.if_flag_version === undefined) return null;
		const flag =
			current.feature_flag_id === null
				? undefined
				: this.flags.live().find((one) => one.id === current.feature_flag_id);
		const version = flag?.version ?? null;
		if (version === held.if_flag_version) return null;
		return {
			refused: {
				status: 409,
				detail: `The experiment's flag ${flag ? `${flag.key} is at version ${version}` : "is gone"}, not ${held.if_flag_version === null ? "absent" : `at version ${held.if_flag_version}`} as when the experiment was read: it changed since. Read the experiment again, and decide again.`,
				extra: { current_version: current.version, current_flag_version: version },
			},
		};
	}

	// -------------------------------------------------------------------------
	// Reading.

	/** An experiment not deleted. */
	private live(id: number): StoredExperiment | null {
		const found = this.state.experiment(id);
		return found && !found.deleted ? found : null;
	}

	private readOf(experiment: StoredExperiment, flags: readonly StoredFlag[]): ExperimentRead {
		const saved = this.state.savedMetrics();
		const byId = new Map(saved.map((metric) => [metric.id, metric]));
		return {
			experiment,
			flag:
				experiment.feature_flag_id === null
					? null
					: (flags.find((flag) => flag.id === experiment.feature_flag_id) ?? null),
			saved: experiment.saved_metrics.flatMap((link) => byId.get(link.id) ?? []),
			holdout:
				experiment.holdout_id === null
					? null
					: (this.state.holdouts().find((holdout) => holdout.id === experiment.holdout_id) ?? null),
		};
	}

	private read(id: number, deleted: boolean): ExperimentRead | null {
		const found = this.state.experiment(id);
		if (!found || (found.deleted && !deleted)) return null;
		return this.readOf(found, this.flags.live());
	}

	private listed(): ExperimentsListed {
		const experiments = this.state.experiments();
		const reads = new Set(experiments.map((experiment) => experiment.feature_flag_id));
		return {
			experiments,
			flags: this.flags.live().filter((flag) => reads.has(flag.id)),
			saved: this.state.savedMetrics(),
			holdouts: this.state.holdouts(),
		};
	}

	private context(by: string, now: number): ExperimentContext {
		const experiments = this.state.experiments();
		return {
			now,
			by,
			flags: this.flags.live(),
			experiments,
			savedMetrics: this.state.savedMetrics(),
			holdouts: this.state.holdouts(),
			owners: this.flags.owners(),
			nextId: this.state.lastId("experiment") + 1,
			uuid: () => this.flags.uuid(),
		};
	}

	// -------------------------------------------------------------------------
	// Writing.

	/**
	 * A planned write, done: its flag writes prepared as the flags API
	 * prepares one — every one ready, or the first refusal and none of them —
	 * then the flags and the experiment written, and the points its change
	 * leaves standing kept.
	 */
	private write(
		current: StoredExperiment | null,
		by: string,
		now: number,
		plan: (ctx: ExperimentContext) => { plan: ExperimentPlan } | { refused: ExperimentRefusal },
	): ExperimentWritten {
		const planned = plan(this.context(by, now));
		if ("refused" in planned) return planned;
		const { experiment } = planned.plan;
		const applied = this.applyFlags(planned.plan.flags, by, now, experiment, asExperimentAttrs);
		if ("refused" in applied) return applied;
		this.keep(experiment, current);
		return { read: this.readOf(experiment, this.flags.live()) };
	}

	/**
	 * Flag writes prepared, then written: a flag made for `experiment` gives
	 * it its id and its rule's.
	 */
	private applyFlags(
		writes: readonly ExperimentFlagWrite[],
		by: string,
		now: number,
		experiment: StoredExperiment | null,
		said: (refused: ExperimentRefusal) => ExperimentRefusal,
	): { done: true } | { refused: ExperimentRefusal } {
		if (writes.length === 0) return { done: true };
		const flags = this.flags.live();
		const ready: Array<
			| { op: "create"; key: string; fields: PreparedFlag }
			| { op: "update"; current: StoredFlag; fields: PreparedFlag }
		> = [];
		for (const write of writes) {
			if (write.op === "create") {
				if (flags.some((flag) => flag.key === write.key))
					return { refused: said(takenRefusal(write.key)) };
				const prepared = this.flags.prepare(write.key, write.fields, null);
				if ("refused" in prepared) return { refused: said(prepared.refused) };
				ready.push({ op: "create", key: write.key, fields: prepared.fields });
			} else {
				const current = flags.find((flag) => flag.id === write.id);
				if (!current) continue;
				const prepared = this.flags.prepare(current.key, write.fields, current);
				if ("refused" in prepared) return { refused: said(prepared.refused) };
				ready.push({ op: "update", current, fields: prepared.fields });
			}
		}
		for (const write of ready) {
			if (write.op === "create") {
				const id = this.flags.insert(write.key, write.fields, by, now);
				this.flagMade = id;
				if (experiment) {
					experiment.feature_flag_id = id;
					const rule = write.fields.filters?.rules.find(
						(one) => one.rule_type === "experiment" && one.experiment_id === experiment.id,
					);
					experiment.flag_rule_id = rule?.id ?? null;
					// Made launched: its snapshot is its new rule's.
					const made = this.flags.live().find((flag) => flag.id === id);
					const madeRule = made ? ruleOf(experiment, made) : undefined;
					if (isLaunched(experiment) && made && madeRule)
						experiment.snapshot = snapshotOf(madeRule, made);
				}
			} else this.flags.rewrite(write.current, write.fields, now);
		}
		this.flagsWritten = true;
		return { done: true };
	}

	/**
	 * The experiment kept, and its points with it: a metric whose question
	 * changed loses them, as a reset loses all, and an active backfill of it
	 * stops. A web experiment's change is what posthog-js reads.
	 */
	private keep(experiment: StoredExperiment, current: StoredExperiment | null): void {
		// Its fields merged from many writes, and its flag's snapshot: checked as it is kept.
		const tooLarge = rowRefusal(
			"An experiment",
			[experiment.id, JSON.stringify(experiment)],
			experiment,
		);
		if (tooLarge) throw new ExperimentTooLarge(tooLarge);
		this.state.putExperiment(experiment);
		if (experiment.type === "web" || current?.type === "web") this.feedChanged = true;
		// A variant cut or restored changes whom evaluation shows it (`cookielessTreatments`).
		if (
			JSON.stringify(current?.cut_variants ?? []) !== JSON.stringify(experiment.cut_variants ?? [])
		) {
			this.feedChanged = true;
		}
		// A bandit's versions are whom evaluation splits by which weights (`banditSchedules`), and a
		// contextual policy's whom it scores by which arms.
		if (
			JSON.stringify(current?.bandit?.versions ?? []) !==
				JSON.stringify(experiment.bandit?.versions ?? []) ||
			JSON.stringify(current?.bandit?.contextual?.versions ?? []) !==
				JSON.stringify(experiment.bandit?.contextual?.versions ?? []) ||
			Boolean(current?.bandit?.contextual) !== Boolean(experiment.bandit?.contextual)
		) {
			this.feedChanged = true;
		}
		if (current) this.settlePoints(experiment);
		if (current && current.start_date !== experiment.start_date) {
			for (const run of this.state.runs(experiment.id)) this.state.removeRun(run);
		}
		if (
			current &&
			current.start_date === experiment.start_date &&
			current.end_date !== experiment.end_date
		) {
			// An end set, moved or cleared: the days from its day on are taken again, as of the end
			// or of each day's, and none read past it.
			const ends = [current.end_date, experiment.end_date].filter(
				(at): at is number => at !== null,
			);
			const from = dayIn(Math.min(...ends), Zone.of(this.zone));
			for (const run of this.state.runs(experiment.id))
				if (run.day >= from) this.state.removeRun(run);
			for (const point of this.state.points(experiment.id))
				if (point.day >= from) this.state.removePoint(point);
		}
		// A variant cut or restored: its window ends or resumes then, so the days from it on are
		// taken again, as an end moved is, and those before kept (the fingerprint leaves cuts out).
		const changed = cutChanges(current?.cut_variants ?? [], experiment.cut_variants ?? []);
		if (current && changed.length > 0) {
			const from = dayIn(Math.min(...changed), Zone.of(this.zone));
			for (const run of this.state.runs(experiment.id))
				if (run.day >= from) this.state.removeRun(run);
			for (const point of this.state.points(experiment.id))
				if (point.day >= from) this.state.removePoint(point);
		}
	}

	/** Points kept under a fingerprint no longer the metric's dropped; backfills of it stopped. */
	private settlePoints(experiment: StoredExperiment): void {
		const flag = this.flags.live().find((one) => one.id === experiment.feature_flag_id);
		const fingerprints = metricFingerprints(experiment, this.state.savedMetrics(), flag, this.zone);
		for (const point of this.state.points(experiment.id)) {
			if (fingerprints.get(point.metric_uuid) !== point.fingerprint) this.state.removePoint(point);
		}
		for (const backfill of this.state.backfills(experiment.id)) {
			const active = backfill.status === "pending" || backfill.status === "in_progress";
			if (active && fingerprints.get(backfill.metric_uuid) !== backfill.fingerprint) {
				this.state.putBackfill({
					...backfill,
					status: "failed",
					error: "The metric changed since this backfill started: its points were dropped.",
				});
			}
		}
	}

	private exposureCohort(id: number, by: string, now: number, note?: ActivityNote) {
		const current = this.live(id);
		if (!current) return null;
		const planned = exposureCohortOf(current);
		if ("refused" in planned) return planned;
		const made = this.flags.createCohort({ ...planned.cohort, is_static: false }, by, now, note);
		if ("refused" in made) return { refused: made.refused };
		const experiment = { ...current, exposure_cohort: made.cohort.id, updated_at: now };
		this.state.putExperiment(experiment);
		return { read: this.readOf(experiment, this.flags.live()), cohort: made.cohort };
	}

	private remove(id: number): boolean {
		const found = this.state.experiment(id);
		if (!found) return false;
		this.state.removeExperiment(id);
		for (const point of this.state.points(id)) this.state.removePoint(point);
		for (const run of this.state.runs(id)) this.state.removeRun(run);
		for (const backfill of this.state.backfills(id)) this.state.removeBackfill(backfill.id);
		if (found.type === "web") this.feedChanged = true;
		return true;
	}

	// -------------------------------------------------------------------------
	// Web experiments (API.md §5.21), as experiments of type `web`.

	private webCreate(fields: WebExperimentFields, by: string, now: number): ExperimentWritten {
		const id = this.state.lastId("experiment") + 1;
		const planned = planWebExperiment(fields, {
			current: null,
			flags: this.flags.live(),
			now,
			by,
			id,
		});
		if ("refused" in planned) return planned;
		const experiment = fromWebView(planned.plan.experiment, []);
		const applied = this.applyFlags(
			planned.plan.flag ? [planned.plan.flag] : [],
			by,
			now,
			experiment,
			webAttrs(planned.plan.experiment.variants),
		);
		if ("refused" in applied) return applied;
		this.keep(experiment, null);
		return { read: this.readOf(experiment, this.flags.live()) };
	}

	private webUpdate(
		id: number,
		fields: WebExperimentFields,
		now: number,
	): ExperimentWritten | null {
		const current = this.state.experiment(id);
		if (!current || current.type !== "web") return null;
		const planned = planWebExperiment(fields, {
			current: webViewOf(current),
			flags: this.flags.live(),
			now,
			by: current.created_by,
			id,
		});
		if ("refused" in planned) return planned;
		const experiment: StoredExperiment = {
			...structuredClone(current),
			name: planned.plan.experiment.name,
			web_variants: planned.plan.experiment.variants,
			version: current.version + 1,
			updated_at: now,
		};
		const write = planned.plan.flag;
		const applied = this.applyFlags(
			write ? [write] : [],
			current.created_by,
			now,
			experiment,
			webAttrs(planned.plan.experiment.variants),
		);
		if ("refused" in applied) return applied;
		// A running one's own change to its split is its snapshot's.
		if (write && experiment.start_date !== null && experiment.end_date === null) {
			const flag = this.flags.live().find((one) => one.id === experiment.feature_flag_id);
			const rule = ruleOf(experiment, flag);
			if (flag && rule) experiment.snapshot = snapshotOf(rule, flag);
		}
		this.keep(experiment, current);
		return { read: this.readOf(experiment, this.flags.live()) };
	}

	// -------------------------------------------------------------------------
	// Shared metrics.

	private savedMetricCreate(fields: SavedMetricFields, by: string, now: number) {
		const planned = planSavedMetric(fields, {
			now,
			by,
			id: this.state.lastId("saved_metric") + 1,
			uuid: () => this.flags.uuid(),
			saved: this.state.savedMetrics(),
		});
		if ("refused" in planned) return planned;
		this.state.putSavedMetric(planned.metric);
		return planned;
	}

	/** A shared metric changed: a live reference, so every experiment linking it reads the change, and loses its points. */
	private savedMetricUpdate(id: number, fields: SavedMetricFields, now: number) {
		const current = this.state.savedMetrics().find((metric) => metric.id === id);
		if (!current) return null;
		const planned = planSavedMetricChange(current, fields, {
			now,
			saved: this.state.savedMetrics(),
		});
		if ("refused" in planned) return planned;
		const linking = this.linking(id);
		if (fields.metric) {
			for (const experiment of linking) {
				const problem = linksProblem(
					experiment.saved_metrics.filter((link) => link.id === id),
					[planned.metric],
				);
				if (problem) return refusal("metric.steps", `Experiment ${experiment.id}: ${problem}`);
			}
		}
		this.state.putSavedMetric(planned.metric);
		for (const experiment of linking) this.settlePoints(experiment);
		return planned;
	}

	/** A shared metric deleted, PostHog's hard delete: its links go, and the points they had. */
	private savedMetricDelete(id: number): boolean {
		if (!this.state.savedMetrics().some((metric) => metric.id === id)) return false;
		const linking = this.linking(id);
		this.state.removeSavedMetric(id);
		for (const experiment of linking) {
			const next = {
				...experiment,
				saved_metrics: experiment.saved_metrics.filter((link) => link.id !== id),
			};
			this.state.putExperiment(next);
			this.settlePoints(next);
		}
		return true;
	}

	private linking(id: number): StoredExperiment[] {
		return this.state
			.experiments()
			.filter((experiment) => experiment.saved_metrics.some((link) => link.id === id));
	}

	// -------------------------------------------------------------------------
	// Holdouts.

	private holdoutCreate(fields: HoldoutFields, by: string, now: number) {
		const holdout: StoredHoldout = {
			id: nextHoldoutId(this.state.lastId("holdout"), this.flags.live()),
			name: fields.name ?? "",
			description: fields.description ?? null,
			exclusion_percentage: fields.exclusion_percentage ?? 0,
			created_at: now,
			created_by: by,
			updated_at: now,
		};
		this.state.putHoldout(holdout);
		return { holdout };
	}

	/** A holdout changed: every rule naming it rewritten with it, in one write. */
	private holdoutUpdate(id: number, fields: HoldoutFields, now: number) {
		const current = this.state.holdouts().find((holdout) => holdout.id === id);
		if (!current) return null;
		const holdout: StoredHoldout = {
			...current,
			...(fields.name === undefined ? {} : { name: fields.name }),
			...(fields.description === undefined ? {} : { description: fields.description }),
			...(fields.exclusion_percentage === undefined
				? {}
				: { exclusion_percentage: fields.exclusion_percentage }),
			updated_at: now,
		};
		if (holdout.exclusion_percentage !== current.exclusion_percentage) {
			const writes = holdoutFlagWrites(id, holdout.exclusion_percentage, this.flags.live());
			const applied = this.applyFlags(writes, current.created_by, now, null, asExperimentAttrs);
			if ("refused" in applied) return applied;
		}
		this.state.putHoldout(holdout);
		return { holdout };
	}

	/** A holdout deleted: every rule naming it holds no one out, and its experiments have none. */
	private holdoutDelete(id: number, now: number): boolean {
		const current = this.state.holdouts().find((holdout) => holdout.id === id);
		if (!current) return false;
		const applied = this.applyFlags(
			holdoutFlagWrites(id, null, this.flags.live()),
			current.created_by,
			now,
			null,
			asExperimentAttrs,
		);
		if ("refused" in applied)
			throw new Error(`a holdout's rules could not be cleared: ${JSON.stringify(applied.refused)}`);
		this.state.removeHoldout(id);
		for (const experiment of holdingExperiments(id, this.state.experiments())) {
			this.state.putExperiment({ ...experiment, holdout_id: null, updated_at: now });
		}
		return true;
	}

	// -------------------------------------------------------------------------
	// Points.

	/** A metric's points under its fingerprint now, and its backfill, newest. */
	private points(id: number, metric: string) {
		const experiment = this.live(id);
		if (!experiment) return null;
		const read = this.readOf(experiment, this.flags.live());
		const fingerprint =
			metricFingerprints(experiment, read.saved, read.flag ?? undefined, this.zone).get(metric) ??
			null;
		const points = this.state
			.points(id, metric)
			.filter((point) => point.fingerprint === fingerprint);
		const backfill =
			this.state
				.backfills(id)
				.filter((one) => one.metric_uuid === metric)
				.sort((a, b) => b.created_at - a.created_at)[0] ?? null;
		return { read, fingerprint, points, backfill };
	}

	/**
	 * A backfill asked for: the active one where there is one; else its
	 * metric's points dropped and a new one, PostHog's
	 * `request_timeseries_recalculation`.
	 */
	private backfill(call: ExperimentOps["backfill"]["call"]) {
		const experiment = this.live(call.id);
		if (!experiment) return null;
		if (!isLaunched(experiment)) {
			return refusal("metric", "Cannot recalculate timeseries for experiment that hasn't started");
		}
		const read = this.readOf(experiment, this.flags.live());
		const fingerprint = metricFingerprints(
			experiment,
			read.saved,
			read.flag ?? undefined,
			this.zone,
		).get(call.metric);
		if (!fingerprint)
			return refusal("metric", `the experiment has no metric with the uuid ${call.metric}`);
		const active = this.state
			.backfills(call.id)
			.find(
				(one) =>
					one.metric_uuid === call.metric &&
					one.fingerprint === fingerprint &&
					(one.status === "pending" || one.status === "in_progress"),
			);
		if (active) return { backfill: active, existing: true };
		for (const point of this.state.points(call.id, call.metric)) this.state.removePoint(point);
		const backfill: StoredBackfill = {
			id: this.flags.uuid(),
			experiment_id: call.id,
			metric_uuid: call.metric,
			fingerprint,
			status: "pending",
			last_day: null,
			from_day: call.from_day,
			to_day: call.to_day,
			estimate_bytes: call.estimate_bytes,
			max_bytes: call.max_bytes,
			error: null,
			created_at: call.now,
			updated_at: call.now,
		};
		this.state.putBackfill(backfill);
		return { backfill, existing: false };
	}

	private backfillState(call: ExperimentOps["backfill_state"]["call"]): StoredBackfill | null {
		const found = this.state.backfills().find((one) => one.id === call.backfill);
		if (!found) return null;
		// A finished one stays finished: a Workflow's retry, or a stale instance, starts nothing again.
		const finished = found.status === "completed" || found.status === "failed";
		if (finished && call.status === "in_progress") return found;
		const next: StoredBackfill = {
			...found,
			...(call.status === undefined ? {} : { status: call.status }),
			...(call.last_day === undefined ? {} : { last_day: call.last_day }),
			...(call.error === undefined ? {} : { error: call.error }),
			updated_at: call.now,
		};
		this.state.putBackfill(next);
		return next;
	}

	/**
	 * What a day's point asks: each metric's question as of `as_of`, under its
	 * fingerprint now; one metric's, for a backfill. Null where the
	 * experiment has nothing to ask.
	 */
	private pointPlan(id: number, asOf: number, only?: string) {
		const experiment = this.live(id);
		if (!experiment || experiment.start_date === null) return null;
		const read = this.readOf(experiment, this.flags.live());
		const arms = armsOf(experiment, read.flag ?? undefined);
		if (!arms) return null;
		const to = Math.min(asOf, experiment.end_date ?? asOf);
		const asks: PointAsk[] = [];
		for (const metric of resolvedMetrics(experiment, read.saved)) {
			if (only !== undefined && metric.uuid !== only) continue;
			const question = experimentQuestion(
				experiment,
				metric,
				arms,
				{ from: experiment.start_date },
				this.zone,
			);
			const fingerprint = fingerprintOf(question);
			// The day's end itself is the next day's: the question ends the instant before.
			const end = to === experiment.end_date ? to : to - 1;
			asks.push({
				uuid: metric.uuid,
				fingerprint,
				question: {
					...question,
					window: { ...(question.window as Json), to: new Date(end).toISOString() },
				},
				metric: metric.metric,
				keys: arms.keys.filter((key) => !(experiment.excluded_variants ?? []).includes(key)),
			});
		}
		return { read, asks };
	}

	/**
	 * A point's question admitted against the project's UTC day,
	 * `EXPERIMENT_DAILY_BYTES`: by its price where it has one; unpriced, only
	 * while the day has room, never as nothing. Either way it is settled to
	 * what Basin reports it read (`settle`).
	 */
	private admit(bytes: number, limit: number, now: number, unpriced: boolean) {
		const day = new Date(now).toISOString().slice(0, 10);
		const spent = this.state.spent(day);
		if (unpriced ? spent >= limit : spent + bytes > limit) {
			return {
				admitted: false as const,
				detail: unpriced
					? `the project's points have read about ${spent} bytes today, and this one could not be priced, so it waits for a day with room: EXPERIMENT_DAILY_BYTES is ${limit}`
					: `the project's points have been admitted to read about ${spent} bytes today, and this one would read about ${bytes} more: EXPERIMENT_DAILY_BYTES is ${limit}`,
			};
		}
		if (bytes > 0) this.state.spend(day, bytes);
		return { admitted: true as const };
	}

	/** A point's reads in place of its admission's: the day's spend moved by the difference, never below none. */
	private settle(day: string, bytes: number) {
		const spent = this.state.spent(day);
		const by = Math.max(-spent, Math.round(bytes));
		if (by !== 0) this.state.spend(day, by);
		return { spent: spent + by };
	}

	/**
	 * A point recorded, while its fingerprint stands; and the events of a
	 * variant it makes newly significant, against the last completed point
	 * before it, both read with the experiment's statistics now.
	 */
	private record(call: ExperimentOps["point_record"]["call"]) {
		const experiment = this.live(call.id);
		if (!experiment) return { recorded: false, events: [] };
		const read = this.readOf(experiment, this.flags.live());
		const metric = resolvedMetrics(experiment, read.saved).find((one) => one.uuid === call.metric);
		const fingerprint = metricFingerprints(
			experiment,
			read.saved,
			read.flag ?? undefined,
			this.zone,
		).get(call.metric);
		if (!metric || fingerprint !== call.fingerprint) return { recorded: false, events: [] };
		let point: StoredPoint = {
			experiment_id: call.id,
			metric_uuid: call.metric,
			fingerprint,
			day: call.day,
			as_of: call.as_of,
			status: call.sums ? "completed" : "failed",
			sums: call.sums,
			error: call.sums
				? null
				: (call.error ?? { code: "failed", detail: "The point could not be computed." }),
			computed_at: call.now,
			bytes: call.bytes,
		};
		// Its breakdowns' values, or an error's words, past what its row holds: a failed point instead.
		const problem = rowProblem(
			"A day's point",
			[point.experiment_id, point.metric_uuid, point.day, JSON.stringify(point)],
			point,
		);
		if (problem) {
			const error = { code: "limit_exceeded", detail: problem.detail };
			point = { ...point, status: "failed", sums: null, error };
		}
		this.state.putPoint(point);
		if (!point.sums || call.notify === false) return { recorded: true, events: [] };
		const previous = this.state
			.points(call.id, call.metric)
			.filter(
				(one) =>
					one.fingerprint === fingerprint &&
					one.status === "completed" &&
					one.as_of < call.as_of &&
					one.sums,
			)
			.sort((a, b) => b.as_of - a.as_of)[0];
		try {
			const current = pointAnswer(point.sums, experiment);
			const before = previous?.sums ? pointAnswer(previous.sums, experiment) : null;
			return { recorded: true, events: significanceEvents(experiment, metric, current, before) };
		} catch {
			// A statistics error shows when the day is read; no event comes of it.
			return { recorded: true, events: [] };
		}
	}

	/**
	 * The experiment-days whose point is due and not started, each recorded
	 * as started; and when the next is due. Each experiment launched, not
	 * deleted, started within the last 60 days and with a metric gets a point
	 * as of the end of each of the project's days, 15 minutes after it ends —
	 * the latest such day, not the ones missed before it — and one as of its
	 * end, if it ended.
	 */
	private runsDue(now: number, project: string, starting: boolean) {
		const zone = Zone.of(this.zone);
		const due: DueRun[] = [];
		let next: number | null = null;
		const later = (at: number) => {
			if (next === null || at < next) next = at;
		};
		const saved = this.state.savedMetrics();
		for (const experiment of this.state.experiments()) {
			const start = experiment.start_date;
			// A bandit's next update is the alarm's too (§5.59), however old its run.
			const bandit = experiment.bandit;
			if (
				!experiment.deleted &&
				start !== null &&
				experiment.end_date === null &&
				bandit?.next_at !== null &&
				bandit?.next_at !== undefined &&
				!bandit.paused &&
				bandit.versions.length < BANDIT.max_versions
			) {
				// One started and not yet recorded is looked at again in five minutes, not at once.
				later(bandit.next_at > now ? bandit.next_at : now + 5 * 60_000);
			}
			if (experiment.deleted || start === null || start < now - POINT_HORIZON_MS) continue;
			if (resolvedMetrics(experiment, saved).length === 0) continue;
			const runs = new Set(this.state.runs(experiment.id).map((run) => run.day));
			const startDay = dayIn(start, zone);
			let target: { day: string; as_of: number } | null = null;
			if (experiment.end_date !== null) {
				// Its last point, as of its end.
				const day = dayIn(experiment.end_date, zone);
				if (!runs.has(day)) {
					if (experiment.end_date + POINT_HOLD_MS <= now)
						target = { day, as_of: experiment.end_date };
					else later(experiment.end_date + POINT_HOLD_MS);
				}
			} else {
				const today = dayIn(now, zone);
				const yesterday = dayIn(zone.startOf(now, "day", "sunday") - 1, zone);
				// Yesterday's, once 15 minutes into today; then today's, at its end.
				const todayDue = dayEnd(today, zone) + POINT_HOLD_MS;
				if (yesterday >= startDay && !runs.has(yesterday)) {
					const at = dayEnd(yesterday, zone) + POINT_HOLD_MS;
					if (at <= now) target = { day: yesterday, as_of: dayEnd(yesterday, zone) };
					else later(at);
				}
				later(todayDue);
			}
			if (target && !starting) later(now);
			if (target && starting) {
				const instance = runInstance(project, experiment.id, target.day, target.as_of, start);
				this.state.putRun({
					experiment_id: experiment.id,
					day: target.day,
					as_of: target.as_of,
					instance,
					started_at: now,
				});
				due.push({ instance, experiment_id: experiment.id, day: target.day, as_of: target.as_of });
			}
		}
		return { due, next };
	}
}

/** A problem with a web experiment's flag, said of its `variants` by key. */
function webAttrs(
	variants: Record<string, Json>,
): (refused: ExperimentRefusal) => ExperimentRefusal {
	const keys = Object.keys(variants);
	const at = /^filters\.rules\[\d+\]\.variants(?:\[(\d+)\](\.weight)?)?/;
	return (refused) => {
		if (refused.status === 409) return refused;
		return {
			status: 400,
			problems: refused.problems.map((problem) => {
				const found = at.exec(problem.attr);
				if (!found) return problem;
				const key = found[1] === undefined ? undefined : keys[Number(found[1])];
				const attr = key === undefined ? "variants" : `variants.${key}`;
				return {
					...problem,
					attr: found[2] && key !== undefined ? `${attr}.rollout_percentage` : attr,
				};
			}),
		};
	};
}
