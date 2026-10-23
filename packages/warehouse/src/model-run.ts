/**
 * A run of views (API.md §5.37), a Cloudflare Workflow: PostHog's
 * `ExecuteDAG` and `MaterializeView` workflows (`posthog/temporal/
 * data_modeling/` at `938cae8f0d`, MIT) as one instance over the run's views,
 * one at a time — Basin SQL answers concurrent queries one after another
 * (API.md §3.10), so PostHog's ten at once would only queue.
 *
 * 1. **begin**: the object preempts its views' running jobs and reaps those
 *    whose run is gone, and answers the views in the order they run (Kahn's
 *    levels, `executionLevels`).
 * 2. Each view, in order, PostHog's rules: a suspended one skipped; one below
 *    a failure or a suspension skipped, a `Skipped` job saying which; a view
 *    not materialized a success that writes nothing; else
 *    - **plan**: a job, `Running`; the view's SQL as of now, compiled and
 *      priced into its write plan and slices (`ModelPlanner`), held to its
 *      `max_bytes`, its token's hour or the project's day;
 *    - **slice**, a step each: Basin SQL's answer read as text, a row at a
 *      time, its integers exact, into Parquet by the streaming writer into a
 *      new generation's table, committed once however often the step is
 *      retried (`commitSlice`);
 *    - **finish**: the view pointed at the generation, or **fail**.
 *
 * Steps are tried three times, from 10 seconds to 5 minutes, as PostHog's
 * materialize activity is — but never a refusal (`ModelRunError`): Basin
 * SQL's, a budget's, a schema's, or a result too big for one step.
 */

import {
	dataPath,
	ICEBERG_DECIMAL,
	type ObjectStore,
	type ParquetColumn,
	type ParquetType,
	ParquetWriter,
	type RestCatalog,
	type TableChange,
	type TableMetadata,
	type WrittenDeleteFile,
	type WrittenFile,
} from "@plovent/iceberg";
import {
	WorkflowEntrypoint,
	type WorkflowEvent,
	type WorkflowStep,
	type WorkflowStepConfig,
} from "cloudflare:workers";
import {
	failedUpdateReason,
	INCREMENTAL_COMPACT_FILE_THRESHOLD,
	maxWatermark,
	type Watermark,
	watermarkOf,
} from "@plovent/modeling";
import { keptText } from "./kept-text.ts";
import { BATCH_SUMMARY_KEY, commitOnce, committedAs } from "./load.ts";
import type { FinishedRun, ModelRunParams, RunStructure, SkippedNode } from "./models.ts";
import { objectWarehouse, type WarehouseDO } from "./object.ts";
import type { SyncSteps } from "./sync.ts";
import {
	downstreamOf,
	MODELS_NAMESPACE,
	type ModelJob,
	type StoredView,
	type ViewTable,
} from "./views.ts";

// ---------------------------------------------------------------------------
// What a run is given.

/** A refusal: the run fails at once, never retried, the job saying this. */
export class ModelRunError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ModelRunError";
	}
}

/** What one Basin SQL query of a slice reads, before it runs. */
export interface SliceEstimate {
	bytes: number;
	billed_bytes: number;
	cost_usd: number;
	files: number;
}

/**
 * What a run of an incremental view keeps track of (§5.37): the key whose
 * highest value is its watermark, the unique key its rows are told apart by,
 * and the definition's fingerprint they were built under.
 */
export interface Tracking {
	key: string;
	unique: string[];
	fingerprint: string | null;
}

/** How a run writes (§5.37): a new generation whole, or rows upserted into the current one. */
export type WritePlan =
	| {
			kind: "full";
			reason: string;
			/** An incremental view's: its rows held to its unique key, its watermark kept once the generation is the view's. */
			tracking?: Tracking | null;
			/** The watermark dropped before this rebuild: an update that could not be applied. */
			clear?: boolean;
	  }
	| {
			kind: "incremental";
			reason: string;
			/** The unique key the rows are upserted on. */
			keys: string[];
			tracking: Tracking;
	  };

/** What a committed slice of an update leaves: the watermark so far, and the definition it was built under. */
export interface SliceProgress {
	watermark: Watermark | null;
	fingerprint: string | null;
}

/** One query of a run, and what it reads. */
export interface SlicePlan {
	/** What the engine runs: its SQL, as a plan `query` takes. */
	plan: unknown;
	estimate: SliceEstimate | null;
}

/** A view's run, planned: how it writes, and its slices, each a query. */
export interface NodePlan {
	write: WritePlan;
	slices: SlicePlan[];
	/** Every slice's estimate together; null where the manifests could not be read. */
	estimate: SliceEstimate | null;
}

/** What plans a view's run: its SQL as of now compiled and priced, refused over its budgets. */
export interface ModelPlanner {
	/**
	 * Each slice held to the view's `max_bytes`, a person's run to their
	 * token's hour; `admitted`, a plan made again in a run already admitted —
	 * an update rebuilt — is never refused for that hour (§5.37).
	 */
	plan(view: StoredView, params: ModelRunParams, admitted?: boolean): Promise<NodePlan>;
	/** A plan the object admitted, against its daily budget: what charges a person's run to their token's hour. */
	charge?(params: ModelRunParams, estimate: SliceEstimate): Promise<void>;
	/**
	 * A view's table read whole through Basin SQL, which applies its deletes:
	 * what rewrites one past its files' threshold into a new generation.
	 */
	compaction?(view: StoredView, table: ViewTable): Promise<SlicePlan>;
}

/** Basin SQL's answer to a slice: each row's JSON text, its columns, and what it read. */
export interface SliceAnswer {
	rows: AsyncIterable<string>;
	/** As the engine describes them: known once the first row is taken, or the rows have ended. */
	columns?(): Array<{ name: string; type: string }> | null;
	tail(): { scanned_bytes?: number };
}

/** Where a file is written as it streams: its parts, then its end. */
export interface FileSink {
	write(bytes: Uint8Array): Promise<void>;
	close(): Promise<void>;
	abort(): Promise<void>;
}

/** What opens a file to stream into, at a table's location. */
export interface ModelFiles {
	open(location: string): FileSink;
}

/** What the run asks of the project's object (`objectWarehouse`). */
export interface ModelRunObject {
	beginModelRun(params: ModelRunParams): Promise<RunStructure | null>;
	openModelJob(
		params: ModelRunParams,
		viewId: string,
	): Promise<{ job: ModelJob; view: StoredView; table: string } | null>;
	/** The plan priced, and, where it may go on, how it writes kept on the job. */
	priceModelJob(
		jobId: string,
		estimate: ModelJob["estimate"],
		write?: WritePlan,
	): Promise<string | null>;
	/** A slice committed: the rows so far, and an update's watermark so far. */
	modelSliceCommitted(jobId: string, rows: number, progress?: SliceProgress): Promise<boolean>;
	/**
	 * An update that cannot be applied (§5.37): the view's watermark dropped,
	 * and the job rebuilding into a new generation instead, whose table this
	 * answers; null where it no longer runs.
	 */
	rebuildModelJob?(jobId: string, reason: string): Promise<string | null>;
	/** A table past its files' threshold, rewritten into a new generation, whose table this answers; null where the job no longer runs. */
	compactModelJob?(jobId: string): Promise<string | null>;
	modelJobRunning(jobId: string): Promise<boolean>;
	finishModelJob(jobId: string, done: FinishedRun): Promise<boolean>;
	failModelJob(jobId: string, failure: { error: string; cancelled?: boolean }): Promise<unknown>;
	skipModelJobs(params: ModelRunParams, skipped: SkippedNode[]): Promise<void>;
	logModelJob(
		jobId: string,
		level: "debug" | "info" | "warn" | "error",
		message: string,
	): Promise<void>;
}

export interface ModelRunDeps {
	object: ModelRunObject;
	planner: ModelPlanner;
	/** Basin SQL, a slice's query streamed as text. */
	query(plan: unknown): Promise<SliceAnswer>;
	/** The catalog the generations are made in, and the bucket their files are in. */
	catalog: RestCatalog;
	store: ObjectStore;
	files: ModelFiles;
	now?: () => number;
}

// ---------------------------------------------------------------------------
// Types, from Basin SQL's description to the table's.

/** Basin SQL's least bill for a query, and its price per byte read (`@plovent/query`'s `budget.ts`). */
const MIN_BILLED_BYTES = 10_000_000;
const PRICE_PER_BYTE = 2.5 / 1e12;

/** The most Parquet one slice writes: an export's limit, and a step's time. */
export const MAX_SLICE_BYTES = 2 * 1024 ** 3;

const INT64_MAX = 2n ** 63n - 1n;

/**
 * The Iceberg type a column of an answer is written as: integers of any
 * width, signed or not, `long`; floats `double`; times `timestamptz`; days
 * `date`; decimals decimal(38, 10); text, and lists, structs and maps as their
 * JSON text, `string` — as imports write objects; and anything else, a column
 * of nothing but nulls among them, `string`. Basin SQL's names (`int64`,
 * `utf8`, `timestamp`, `date32`, `decimal128(38, 10)`) and this API's
 * (`integer`, `float`, …) both.
 */
export function icebergTypeOf(type: string): string {
	const t = type.trim().toLowerCase();
	if (/^u?int(8|16|32|64)$/.test(t) || t === "integer" || t === "long") return "long";
	if (/^float(16|32|64)$/.test(t) || t === "float" || t === "double") return "double";
	if (/^bool(ean)?$/.test(t)) return "boolean";
	if (t.startsWith("timestamp")) return "timestamptz";
	if (/^date(32|64)?$/.test(t)) return "date";
	if (t.startsWith("decimal")) return ICEBERG_DECIMAL;
	return "string";
}

const PARQUET_OF: Record<string, ParquetType> = {
	long: "int64",
	double: "double",
	boolean: "bool",
	timestamptz: "timestamp_us",
	date: "date",
	[ICEBERG_DECIMAL]: "decimal",
	string: "string",
};

/** Whether an answer's column holds integers that may be past a `long`: unsigned 64-bit ones. */
const unsigned = (type: string) => /^uint64$/i.test(type.trim());

/** PostHog's refusal of a whole number a `long` cannot hold (`UnstorableIntegerError`), in Plovent SQL's words. */
export function unstorableInteger(column: string): ModelRunError {
	return new ModelRunError(
		`Column "${column}" has whole numbers larger than ${INT64_MAX}, which is the largest a materialized table can store. Wrap the column in CAST(${column} AS VARCHAR) to store it as text.`,
	);
}

/**
 * PostHog's refusal of output names that repeat, or differ only by case
 * (`DuplicateOutputColumnError`): each named once, in its first spelling and
 * the others'. Null where every name is its own.
 */
export function duplicateColumns(names: readonly string[]): ModelRunError | null {
	const first = new Map<string, string>();
	const duplicates: string[] = [];
	const seen = new Set<string>();
	for (const name of names) {
		const folded = name.toLowerCase();
		const earlier = first.get(folded);
		if (earlier === undefined) {
			first.set(folded, name);
			continue;
		}
		for (const spelling of [earlier, name]) {
			if (!seen.has(spelling)) {
				seen.add(spelling);
				duplicates.push(spelling);
			}
		}
	}
	if (duplicates.length === 0) return null;
	return new ModelRunError(
		`The query returns more than one column named ${duplicates.map((name) => `"${name}"`).join(", ")}. Names that differ only by case count as duplicates. Give each output column a unique name, for example with an alias.`,
	);
}

// ---------------------------------------------------------------------------
// An incremental view's rows: held to their unique key (PostHog's
// `posthog/temporal/data_modeling/activities/incremental_write.py`).

/** A slice that cannot be written safely (PostHog's `IncrementalWriteError`): a refusal, in words for the job. */
export class IncrementalWriteError extends ModelRunError {
	constructor(message: string) {
		super(message);
		this.name = "IncrementalWriteError";
	}
}

/**
 * The answer's columns are not the table's (PostHog's `SchemaDriftError`):
 * an upsert cannot reconcile them, so the run drops the watermark and
 * rebuilds the view into a new generation instead.
 */
export class SchemaDriftError extends IncrementalWriteError {
	constructor(message: string) {
		super(message);
		this.name = "SchemaDriftError";
	}
}

/**
 * The most bytes of keys a slice keeps to verify its unique key: PostHog's
 * 256 MiB is twice a Worker's memory, so an eighth of the Worker's, beside
 * the row group the writer holds.
 */
export const MAX_UNIQUE_KEY_CHECK_BYTES = 16 * 1024 * 1024;

/** A row's text, hashed: what tells two rows of one key alike (cyrb53, 53 bits). */
function identity(text: string): number {
	let h1 = 0xdeadbeef;
	let h2 = 0x41c6ce57;
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		h1 = Math.imul(h1 ^ c, 2654435761);
		h2 = Math.imul(h2 ^ c, 1597334677);
	}
	h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
	h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
	return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/** A value as one key's text: an integer past 2^53 kept whole. */
const keyText = (value: unknown) =>
	JSON.stringify(value, (_key, v: unknown) => (typeof v === "bigint" ? `${v}n` : v)) ?? "null";

/**
 * A unique key enforced over a slice, PostHog's `UniqueKeyTracker`: no row's
 * key null, and no key twice — but two rows alike collapse into one, as an
 * event stored twice is normal here (decision 8), and only rows that differ
 * fail. The keys seen are kept across batches, so a key split across two is
 * found; the bytes they take are held to `maxBytes`, past which the slice
 * fails loudly rather than going unverified.
 */
export class UniqueKeyTracker {
	private readonly columns: string[];
	private readonly maxBytes: number;
	/** Each key seen, and the identity of the first row of it. */
	private readonly seen = new Map<string, number>();
	private bytes = 0;

	constructor(unique: readonly string[], maxBytes = MAX_UNIQUE_KEY_CHECK_BYTES) {
		this.columns = [...unique];
		this.maxBytes = maxBytes;
	}

	/**
	 * A batch checked before it is written: each key column among its
	 * columns, none null, none a key seen before on a row that differs. What
	 * comes back says of each row whether to write it; a row alike one before
	 * it is not.
	 */
	check(batch: {
		columns: readonly string[];
		rows: ReadonlyArray<Record<string, unknown>>;
		/** Each row's text as the engine wrote it, what tells rows alike; its values' JSON where absent. */
		texts?: readonly string[];
	}): boolean[] {
		const missing = this.columns.filter((column) => !batch.columns.includes(column));
		if (missing.length > 0) {
			throw new IncrementalWriteError(
				`Unique key column(s) ${missing.join(", ")} are not in the query's output. Update the incremental configuration to match the query's columns.`,
			);
		}
		for (const column of this.columns) {
			const nulls = batch.rows.filter((row) => row[column] === null || row[column] === undefined);
			if (nulls.length > 0) {
				throw new IncrementalWriteError(
					`Unique key column "${column}" is null in ${nulls.length} row(s). A null key would add duplicate rows on every run. Wrap it in coalesce() to give it a fallback value.`,
				);
			}
		}
		const write: boolean[] = [];
		const repeats = new Map<string, number>();
		for (const [i, row] of batch.rows.entries()) {
			const key = keyText(this.columns.map((column) => row[column]));
			const id = identity(batch.texts?.[i] ?? keyText(row));
			const first = this.seen.get(key);
			if (first === undefined) {
				this.seen.set(key, id);
				this.bytes += key.length * 2 + 64;
				write.push(true);
			} else if (first === id) {
				write.push(false);
			} else {
				repeats.set(key, (repeats.get(key) ?? 1) + 1);
				write.push(false);
			}
		}
		const worst = Math.max(0, ...repeats.values());
		if (worst > 0) {
			throw new IncrementalWriteError(
				`The unique key (${this.columns.join(", ")}) does not identify a single row: one key appears ${worst} times in this run's result. Add the columns that tell those rows apart.`,
			);
		}
		if (this.bytes > this.maxBytes) {
			throw new IncrementalWriteError(
				`This query returns too many unique keys to verify (${this.seen.size} so far). Reduce the rows the query returns, or turn off incremental materialization for this view to fall back to a full refresh.`,
			);
		}
		return write;
	}
}

/**
 * PostHog's `assert_schema_matches`, for a slice upserted into the table:
 * the answer's columns, by name and type, must be the table's — a column
 * left out would be written as nulls, one more has nowhere to go, and a type
 * changed cannot be read as the old one. A column of nothing but nulls is
 * any type's.
 */
export function schemaDrift(
	answer: ReadonlyArray<{ name: string; type: string }>,
	table: ReadonlyArray<{ name: string; type: unknown }>,
): SchemaDriftError | null {
	const names = new Set(answer.map((column) => column.name));
	const kept = new Set(table.map((field) => field.name));
	const missing = [...kept].filter((name) => !names.has(name)).sort();
	const extra = [...names].filter((name) => !kept.has(name)).sort();
	if (missing.length > 0 || extra.length > 0) {
		const parts = [
			...(missing.length > 0 ? [`no longer returns ${missing.join(", ")}`] : []),
			...(extra.length > 0 ? [`now returns ${extra.join(", ")}`] : []),
		];
		return new SchemaDriftError(`The query's output changed: it ${parts.join(" and ")}.`);
	}
	const retyped: string[] = [];
	for (const field of table) {
		const column = answer.find((one) => one.name === field.name) as { name: string; type: string };
		if (column.type.trim().toLowerCase() === "null") continue;
		const type = icebergTypeOf(column.type);
		if (typeof field.type === "string" && type !== field.type)
			retyped.push(`${field.name} (${field.type} to ${type})`);
	}
	if (retyped.length > 0)
		return new SchemaDriftError(`The query's column types changed: ${retyped.join(", ")}.`);
	// Alike but in another order: each slice is written by position.
	if (answer.some((column, i) => column.name !== table[i]?.name)) {
		return new SchemaDriftError(
			`The query's output changed: it returns its columns in another order (${answer.map((column) => column.name).join(", ")}).`,
		);
	}
	return null;
}

/**
 * A row's members as written, each value's own JSON text: what keeps an
 * integer past 2^53 and a decimal's digits exact, where `JSON.parse` would
 * round them, and a list's text as it came.
 */
export function rowMembers(text: string): Map<string, string> {
	const members = new Map<string, string>();
	let i = text.indexOf("{");
	if (i < 0) throw new Error("a row is not a JSON object");
	i++;
	const space = () => {
		while (i < text.length && /\s/.test(text[i] as string)) i++;
	};
	const string = () => {
		const start = i;
		for (i++; i < text.length; i++) {
			const c = text[i];
			if (c === "\\") i++;
			else if (c === '"') break;
		}
		i++;
		return text.slice(start, i);
	};
	for (;;) {
		space();
		if (text[i] === "}" || i >= text.length) return members;
		if (text[i] === ",") {
			i++;
			continue;
		}
		const key = JSON.parse(string()) as string;
		space();
		i++; // the colon
		space();
		const start = i;
		const c = text[i];
		if (c === '"') string();
		else if (c === "{" || c === "[") {
			let depth = 0;
			for (; i < text.length; i++) {
				const d = text[i];
				if (d === '"') {
					string();
					i--;
				} else if (d === "{" || d === "[") depth++;
				else if (d === "}" || d === "]") {
					depth--;
					if (depth === 0) {
						i++;
						break;
					}
				}
			}
		} else {
			while (i < text.length && !/[,}\]\s]/.test(text[i] as string)) i++;
		}
		members.set(key, text.slice(start, i));
	}
}

/** A column of the answer, as the run writes it. */
interface WriteColumn {
	name: string;
	/** As the engine describes it. */
	described: string;
	/** As the table holds it. */
	iceberg: string;
}

/** A row's values as the table's columns take them, each exactly as Basin SQL wrote it. */
export function rowValues(text: string, columns: readonly WriteColumn[]): Record<string, unknown> {
	const members = rowMembers(text);
	const row: Record<string, unknown> = {};
	for (const column of columns) {
		const raw = members.get(column.name);
		if (raw === undefined || raw === "null") continue;
		const quoted = raw.startsWith('"');
		switch (column.iceberg) {
			case "long": {
				// Digits, bare or quoted as an engine quotes what JSON's numbers cannot hold.
				const digits = quoted ? (JSON.parse(raw) as unknown) : raw;
				if (typeof digits === "string" && /^-?\d+$/.test(digits)) {
					const big = BigInt(digits);
					if (unsigned(column.described) && big > INT64_MAX) throw unstorableInteger(column.name);
					row[column.name] =
						big >= BigInt(-Number.MAX_SAFE_INTEGER) && big <= BigInt(Number.MAX_SAFE_INTEGER)
							? Number(big)
							: big;
				} else row[column.name] = JSON.parse(raw);
				break;
			}
			case ICEBERG_DECIMAL:
				row[column.name] = quoted ? JSON.parse(raw) : raw;
				break;
			case "string":
				// A list, a struct or a map as its JSON text, as written.
				row[column.name] = quoted ? JSON.parse(raw) : raw;
				break;
			default:
				row[column.name] = JSON.parse(raw);
		}
	}
	return row;
}

// ---------------------------------------------------------------------------
// Writing.

/** Where a run writes: the catalog, the bucket, and the generation's table. */
export interface ModelTarget {
	catalog: RestCatalog;
	store: ObjectStore;
	namespace: string;
	table: string;
}

/** The generation's table, made with the answer's columns where it is not there yet. */
export async function ensureGeneration(
	target: ModelTarget,
	columns: ReadonlyArray<{ name: string; type: string }>,
): Promise<TableMetadata> {
	const found = await target.catalog.findTable(target.namespace, target.table);
	if (found) return found.metadata;
	await target.catalog.createNamespace(target.namespace);
	try {
		return (
			await target.catalog.createTable(target.namespace, target.table, {
				schema: {
					type: "struct",
					fields: columns.map((column, i) => ({
						id: i + 1,
						name: column.name,
						required: false,
						type: column.type,
					})),
				},
				properties: { "write.parquet.compression-codec": "zstd" },
			})
		).metadata;
	} catch (error) {
		// Made meanwhile by another attempt of the step: take it.
		const made = await target.catalog.findTable(target.namespace, target.table);
		if (!made) throw error;
		return made.metadata;
	}
}

/**
 * A slice's files committed to the table, once however often the step is
 * retried (`commitOnce`): appended to a new generation, or upserted on the
 * view's unique key with an equality delete of the slice's keys — Iceberg's
 * row delta, one snapshot, what an incremental run writes.
 */
export async function commitSlice(
	target: ModelTarget,
	files: readonly WrittenFile[],
	mode: { kind: "append" } | { kind: "upsert"; deletes: readonly WrittenDeleteFile[] },
	batch: string,
	/** What else the snapshot's summary keeps: an incremental slice's watermark. */
	summary: Record<string, string> = {},
): Promise<{ committed: boolean }> {
	const change: TableChange =
		mode.kind === "append"
			? { kind: "append", files }
			: { kind: "upsert", files, deletes: mode.deletes };
	return commitOnce(target, change, batch, summary);
}

/** The summary key a slice's watermark is kept under: what a step retried after its commit reads back. */
export const WATERMARK_SUMMARY_KEY = "plovent.watermark";

/**
 * A slice a step committed before it was retried, from its snapshot: its
 * rows and bytes, and the table's columns. Null where it has not been.
 */
export async function committedSlice(
	target: ModelTarget,
	batch: string,
): Promise<SliceResult | null> {
	const found = await target.catalog.findTable(target.namespace, target.table);
	const snapshot = found?.metadata.snapshots?.find(
		(one) => one.summary[BATCH_SUMMARY_KEY] === batch,
	);
	if (!found || !snapshot) return null;
	const { metadata } = found;
	const schema = metadata.schemas.find((s) => s["schema-id"] === metadata["current-schema-id"]);
	const kept = snapshot.summary[WATERMARK_SUMMARY_KEY];
	return {
		rows: Number(snapshot.summary["added-records"] ?? 0),
		bytes: Number(snapshot.summary["added-files-size"] ?? 0),
		scanned_bytes: 0,
		columns: (schema?.fields ?? []).map((field) => ({
			name: field.name,
			type: typeof field.type === "string" ? field.type : "string",
		})),
		watermark: kept === undefined ? null : (JSON.parse(kept) as Watermark | null),
	};
}

/** A file of buffered bytes, put whole when it ends: for a store without parts, as tests have. */
export function bufferedFiles(store: ObjectStore): ModelFiles {
	return {
		open(location) {
			const parts: Uint8Array[] = [];
			return {
				write: async (bytes) => void parts.push(bytes),
				close: async () => {
					const whole = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
					let at = 0;
					for (const part of parts) {
						whole.set(part, at);
						at += part.length;
					}
					await store.put(location, whole);
				},
				abort: async () => {
					parts.length = 0;
				},
			};
		},
	};
}

/** Parts of a multipart upload: R2 wants them all one size, and 5 MiB at least. */
const PART_BYTES = 8 * 1024 * 1024;

/** A file streamed into R2 a part at a time, as an export's is: memory is a part, not the file. */
export function r2Files(bucket: R2Bucket, name: string): ModelFiles {
	const prefix = `s3://${name}/`;
	return {
		open(location) {
			if (!location.startsWith(prefix))
				throw new Error(`iceberg: ${location} is not in bucket ${name}`);
			const key = location.slice(prefix.length);
			let upload: R2MultipartUpload | null = null;
			const parts: R2UploadedPart[] = [];
			let chunks: Uint8Array[] = [];
			let buffered = 0;
			const take = (n: number) => {
				const out = new Uint8Array(n);
				let at = 0;
				while (at < n) {
					const chunk = chunks[0] as Uint8Array;
					const used = Math.min(chunk.length, n - at);
					out.set(chunk.subarray(0, used), at);
					at += used;
					if (used === chunk.length) chunks.shift();
					else chunks[0] = chunk.subarray(used);
				}
				buffered -= n;
				return out;
			};
			const send = async (n: number) => {
				upload ??= await bucket.createMultipartUpload(key);
				parts.push(await upload.uploadPart(parts.length + 1, take(n)));
			};
			return {
				write: async (bytes) => {
					chunks.push(bytes);
					buffered += bytes.length;
					for (let full = Math.floor(buffered / PART_BYTES); full > 0; full--)
						await send(PART_BYTES);
				},
				close: async () => {
					if (!upload) {
						await bucket.put(key, take(buffered));
						return;
					}
					if (buffered > 0) await send(buffered);
					await upload.complete(parts);
				},
				abort: async () => {
					chunks = [];
					await upload?.abort().catch(() => undefined);
				},
			};
		},
	};
}

/** What one slice wrote. */
interface SliceResult {
	rows: number;
	bytes: number;
	scanned_bytes: number;
	columns: Array<{ name: string; type: string }>;
	/** Its rows' highest incremental key, where the view keeps one. */
	watermark?: Watermark | null;
}

/** An incremental view's keys, as a slice writes its rows: their unique key held, their watermark read. */
export interface SliceKeys {
	unique: readonly string[];
	key: string;
}

/** What the run writes in place of an answer where its plan has no slices: no rows, an empty table. */
const noRows = (): SliceAnswer => ({
	rows: (async function* () {})(),
	columns: () => null,
	tail: () => ({}),
});

/** How a slice is committed: appended, or upserted — on deletes given, or on its own unique keys, written as its rows are. */
export type SliceMode =
	| { kind: "append" }
	| { kind: "upsert"; deletes?: readonly WrittenDeleteFile[] };

/**
 * A slice: its query's answer, a row at a time, into one Parquet file of the
 * generation's table, streamed out as each row group fills, and committed.
 */
export async function writeSlice(
	deps: Pick<ModelRunDeps, "query" | "catalog" | "store" | "files">,
	target: Omit<ModelTarget, "catalog" | "store">,
	slice: SlicePlan,
	fallback: ReadonlyArray<{ name: string; type: string }>,
	name: string,
	batch: string,
	mode: SliceMode = { kind: "append" },
	keys?: SliceKeys,
): Promise<SliceResult> {
	return writeAnswer(deps, target, await deps.query(slice.plan), fallback, name, batch, mode, keys);
}

/**
 * An answer written as a slice. The table is made by the first slice, with
 * the answer's columns — Basin SQL's description, else `fallback`'s — and
 * every later slice must answer the same names, written as the table's types.
 *
 * An incremental view's slice (`keys`) is held to its unique key as it is
 * read, a batch at a time before the batch is written — a null fails it, as
 * does a key twice on rows that differ, while rows alike collapse (decision
 * 8) — and its rows' highest key is its watermark, kept in the commit's
 * summary. Upserted, it goes into the view's table as it is, and with it an
 * equality delete of each row's unique key: an update's columns must be the
 * table's (`SchemaDriftError`), and a quiet window writes nothing at all.
 */
export async function writeAnswer(
	deps: Pick<ModelRunDeps, "catalog" | "store" | "files">,
	target: Omit<ModelTarget, "catalog" | "store">,
	answer: SliceAnswer,
	fallback: ReadonlyArray<{ name: string; type: string }>,
	name: string,
	batch: string,
	mode: SliceMode = { kind: "append" },
	keys?: SliceKeys,
): Promise<SliceResult> {
	const rows = answer.rows[Symbol.asyncIterator]();
	const first = await rows.next();
	const described = answer.columns?.() ?? null;
	const given = described ?? fallback;
	const upsert = mode.kind === "upsert";
	// A quiet window is normal: nothing to upsert, no watermark to move, and no schema to check.
	if (upsert && first.done) {
		return {
			rows: 0,
			bytes: 0,
			scanned_bytes: answer.tail().scanned_bytes ?? 0,
			columns: given.map((column) => ({ name: column.name, type: icebergTypeOf(column.type) })),
			watermark: null,
		};
	}
	const duplicate = duplicateColumns(given.map((column) => column.name));
	if (duplicate) {
		await rows.return?.();
		throw duplicate;
	}
	const table = { ...target, catalog: deps.catalog, store: deps.store };
	let metadata: TableMetadata;
	try {
		if (upsert) {
			// An update writes the view's table as it is: one that is gone is rebuilt.
			const found = await deps.catalog.findTable(target.namespace, target.table);
			if (!found) throw new SchemaDriftError("The view's table is gone.");
			metadata = found.metadata;
		} else {
			metadata = await ensureGeneration(
				table,
				given.map((column) => ({ name: column.name, type: icebergTypeOf(column.type) })),
			);
		}
	} catch (error) {
		await rows.return?.();
		throw error;
	}
	const schema = metadata.schemas.find((s) => s["schema-id"] === metadata["current-schema-id"]);
	const fields = schema?.fields ?? [];
	const drift = upsert ? schemaDrift(given, fields) : null;
	if (drift) {
		await rows.return?.();
		throw drift;
	}
	if (fields.length !== given.length || fields.some((field, i) => field.name !== given[i]?.name)) {
		await rows.return?.();
		throw new ModelRunError(
			`The rows' columns (${given.map((column) => column.name).join(", ")}) are not the table's (${fields.map((field) => field.name).join(", ")}): every slice of a run must answer the same columns`,
		);
	}
	const columns: WriteColumn[] = given.map((column, i) => {
		const type = fields[i]?.type;
		return {
			name: column.name,
			described: column.type,
			iceberg: typeof type === "string" ? type : "string",
		};
	});
	const parquet: ParquetColumn[] = columns.map((column, i) => ({
		name: column.name,
		type: PARQUET_OF[column.iceberg] ?? "string",
		fieldId: fields[i]?.id as number,
	}));
	const writer = new ParquetWriter(parquet, { codec: "zstd" });
	const path = dataPath(metadata, `${name}.parquet`);
	const sink = deps.files.open(path);
	const tracker = keys ? new UniqueKeyTracker(keys.unique) : null;
	const keyColumn = keys ? columns.find((column) => column.name === keys.key) : undefined;
	let watermark: Watermark | null = null;
	// An upsert's equality deletes: each written row's unique key, streamed beside its rows.
	let deletes: { writer: ParquetWriter; path: string; sink: FileSink; ids: number[] } | null = null;
	if (mode.kind === "upsert" && !mode.deletes) {
		if (!keys) throw new Error("an upsert needs the unique key it is made on");
		const keyed = keys.unique.map((key) => {
			const i = columns.findIndex((column) => column.name === key);
			if (i < 0) {
				throw new IncrementalWriteError(
					`Unique key column(s) ${key} are not in the query's output. Update the incremental configuration to match the query's columns.`,
				);
			}
			return {
				name: key,
				type: PARQUET_OF[(columns[i] as WriteColumn).iceberg] ?? "string",
				fieldId: fields[i]?.id as number,
			};
		});
		const keysPath = dataPath(metadata, `${name}-keys.parquet`);
		deletes = {
			writer: new ParquetWriter(keyed, { codec: "zstd" }),
			path: keysPath,
			sink: deps.files.open(keysPath),
			ids: keyed.map((column) => column.fieldId),
		};
	}
	let count = 0;
	let pending: Array<Record<string, unknown>> = [];
	let texts: string[] = [];
	const flush = async () => {
		if (pending.length === 0) return;
		let batchRows = pending;
		if (tracker) {
			const keep = tracker.check({
				columns: columns.map((column) => column.name),
				rows: pending,
				texts,
			});
			batchRows = pending.filter((_, i) => keep[i]);
		}
		pending = [];
		texts = [];
		if (batchRows.length === 0) return;
		count += batchRows.length;
		if (keyColumn) {
			for (const row of batchRows)
				watermark = maxWatermark(watermark, watermarkOf(row[keyColumn.name], keyColumn.iceberg));
		}
		const out = writer.write(batchRows);
		if (out.length > 0) await sink.write(out);
		if (deletes && keys) {
			const keyRows = batchRows.map((row) =>
				Object.fromEntries(keys.unique.map((key) => [key, row[key]])),
			);
			const bytes = deletes.writer.write(keyRows);
			if (bytes.length > 0) await deletes.sink.write(bytes);
		}
		if (writer.bytes > MAX_SLICE_BYTES) {
			throw new ModelRunError(
				`The view's rows are over ${MAX_SLICE_BYTES} bytes of Parquet, the most one step writes: make it incremental, or narrow it, so that each run writes less (API.md §5.37)`,
			);
		}
	};
	try {
		let next = first;
		while (!next.done) {
			try {
				pending.push(rowValues(next.value, columns));
				if (tracker) texts.push(next.value);
			} catch (error) {
				if (error instanceof ModelRunError) throw error;
				throw new ModelRunError(
					`A row could not be read: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			if (pending.length >= 1000) await flush();
			next = await rows.next();
		}
		await flush();
		const end = writer.finish();
		if (end.length > 0) await sink.write(end);
		await sink.close();
		if (deletes) {
			const tail = deletes.writer.finish();
			if (tail.length > 0) await deletes.sink.write(tail);
			await deletes.sink.close();
		}
	} catch (error) {
		await rows.return?.();
		await sink.abort();
		await deletes?.sink.abort();
		if (error instanceof TypeError) throw new ModelRunError(error.message);
		throw error;
	}
	const file: WrittenFile = { path, size: writer.bytes, records: count };
	const written = deletes ? [path, deletes.path] : [path];
	const commitMode: { kind: "append" } | { kind: "upsert"; deletes: readonly WrittenDeleteFile[] } =
		mode.kind === "append"
			? mode
			: {
					kind: "upsert",
					deletes: mode.deletes ?? [
						{
							path: (deletes as { path: string }).path,
							size: (deletes as { writer: ParquetWriter }).writer.bytes,
							records: count,
							equality_ids: (deletes as { ids: number[] }).ids,
						},
					],
				};
	let committed: boolean;
	try {
		({ committed } = await commitSlice(
			table,
			[file],
			commitMode,
			batch,
			keys ? { [WATERMARK_SUMMARY_KEY]: JSON.stringify(watermark) } : {},
		));
	} catch (error) {
		// Kept where a commit may have taken it: a file left over costs less than a table that cannot be read.
		if (!(await committedAs(table, batch))) {
			for (const one of written) await deps.store.delete(one).catch(() => undefined);
		}
		throw error;
	}
	// Committed already, by an attempt whose answer was lost: these files are no table's.
	if (!committed) for (const one of written) await deps.store.delete(one).catch(() => undefined);
	return {
		rows: count,
		bytes: writer.bytes,
		scanned_bytes: answer.tail().scanned_bytes ?? 0,
		columns: columns.map((column) => ({ name: column.name, type: column.iceberg })),
		...(keys ? { watermark } : {}),
	};
}

// ---------------------------------------------------------------------------
// The run.

/** What became of one view of a run (`NodeResult`). */
export interface NodeResult {
	view_id: string;
	success: boolean;
	skipped: boolean;
	skip_reason: string | null;
	rows: number | null;
	error: string | null;
}

/** A run's tally (`ExecuteDAGResult`). */
export interface RunSummary {
	scheduled: number;
	successful: number;
	failed: number;
	skipped: number;
	results: NodeResult[];
	/** The views skipped below a failure or a suspension, as their jobs record them. */
	skipped_views: SkippedNode[];
}

/**
 * What an error says to a job: Basin SQL's refusals, throttling and failures
 * in their own words, cut as the object keeps another system's text
 * (`kept-text.ts`).
 */
export function jobError(error: unknown): { message: string; retryable: boolean } {
	if (error instanceof ModelRunError) return { message: keptText(error.message), retryable: false };
	const message = error instanceof Error ? error.message : String(error);
	const status = (error as { status?: unknown } | null)?.status;
	if (status === 400)
		return { message: keptText(`Basin SQL refused the query: ${message}`), retryable: false };
	if (status === 429) return { message: keptText(`Throttled: ${message}`), retryable: true };
	if (typeof status === "number")
		return { message: keptText(`Engine failed: ${message}`), retryable: true };
	return { message: keptText(message), retryable: true };
}

/**
 * Who in the run a view waits on (`ExecuteDAG`'s skip rules): suspended, it
 * is skipped for itself; below a failure or a suspension — the failures
 * first, by id, then the suspensions — it is skipped, naming the first.
 */
export function skipOf(
	id: string,
	failed: ReadonlySet<string>,
	suspended: ReadonlySet<string>,
	downstream: ReadonlyMap<string, ReadonlySet<string>>,
): { reason: string; failed: string[]; suspended: string[] } | null {
	if (suspended.has(id)) {
		return {
			reason: "Node suspended after repeated materialization failures",
			failed: [],
			suspended: [],
		};
	}
	const below = (blocker: string) => downstream.get(blocker)?.has(id) ?? false;
	const failedUp = [...failed].sort().filter(below);
	const suspendedUp = [...suspended].sort().filter(below);
	if (failedUp.length === 0 && suspendedUp.length === 0) return null;
	const reason =
		failedUp.length > 0
			? `Upstream node ${failedUp[0]} failed`
			: `Upstream node ${suspendedUp[0]} suspended`;
	return { reason, failed: failedUp, suspended: suspendedUp };
}

/** A step a run keeps: a failure it must not retry returned rather than thrown, and thrown again outside. */
type Kept<T> = { value: T } | { failed: string };

export async function runModels(
	steps: SyncSteps,
	deps: ModelRunDeps,
	params: ModelRunParams,
): Promise<RunSummary> {
	const now = deps.now ?? Date.now;
	const structure = await steps.do("begin", () => deps.object.beginModelRun(params));
	const results: NodeResult[] = [];
	const skipped: SkippedNode[] = [];
	if (structure) {
		const downstream = downstreamOf(structure.edges);
		const failed = new Set<string>();
		const suspended = new Set(
			structure.order.filter((id) => structure.views[id]?.suspended === true),
		);
		for (const id of structure.order) {
			const view = structure.views[id];
			if (!view) continue;
			const skip = skipOf(id, failed, suspended, downstream);
			if (skip) {
				results.push(result(id, { skipped: true, skip_reason: skip.reason }));
				if (view.materialized && (skip.failed.length > 0 || skip.suspended.length > 0)) {
					skipped.push({
						view_id: id,
						failed_upstream: skip.failed.slice(0, 3),
						failed_total: skip.failed.length,
						suspended_upstream: skip.suspended.slice(0, 3),
						suspended_total: skip.suspended.length,
					});
				}
				continue;
			}
			// A view not materialized is read inline: nothing to write, and nothing below it waits.
			if (!view.materialized) {
				results.push(result(id, { success: true }));
				continue;
			}
			const outcome = await runView(steps, deps, params, id, now);
			results.push(outcome);
			if (!outcome.success) failed.add(id);
		}
		if (skipped.length > 0) {
			await steps.do("skipped", () => deps.object.skipModelJobs(params, skipped));
		}
	}
	const successful = results.filter((one) => one.success && !one.skipped).length;
	const failures = results.filter((one) => !one.success && !one.skipped).length;
	return {
		scheduled: results.length,
		successful,
		failed: failures,
		skipped: results.filter((one) => one.skipped).length,
		results,
		skipped_views: skipped,
	};
}

function result(id: string, given: Partial<NodeResult>): NodeResult {
	return {
		view_id: id,
		success: false,
		skipped: false,
		skip_reason: null,
		rows: null,
		error: null,
		...given,
	};
}

/** A plan's slices written: what they added up to, or why they stopped. */
type Written =
	| {
			kind: "done";
			rows: number;
			bytes: number;
			scanned_bytes: number;
			billed_bytes: number;
			cost_usd: number;
			columns: Array<{ name: string; type: string }>;
			watermark: Watermark | null;
	  }
	| { kind: "failed"; error: string }
	/** An update that could not be applied: its columns, or its keys (§5.37). */
	| { kind: "unapplied"; error: string }
	| { kind: "stopped" };

/** Data and delete files a table's current snapshot reads: what its compaction is counted by. */
function liveFiles(metadata: TableMetadata | undefined): number {
	if (!metadata) return 0;
	const id = metadata.refs?.main?.["snapshot-id"] ?? metadata["current-snapshot-id"];
	const summary = metadata.snapshots?.find((one) => one["snapshot-id"] === id)?.summary ?? {};
	return Number(summary["total-data-files"] ?? 0) + Number(summary["total-delete-files"] ?? 0);
}

/**
 * One view's run: planned, its slices written, then finished or failed.
 *
 * An incremental view's update (§5.37) upserts each slice into the view's
 * table, the watermark moving with each slice committed; a rebuild writes a
 * new generation, the watermark kept once the view reads it. An update whose
 * columns are no longer the table's, or whose keys are null or repeat, drops
 * the watermark and rebuilds, this run, as PostHog's retried activity does;
 * and a table past its files' threshold is rewritten into a new generation
 * from itself.
 */
async function runView(
	steps: SyncSteps,
	deps: ModelRunDeps,
	params: ModelRunParams,
	viewId: string,
	now: () => number,
): Promise<NodeResult> {
	const planned = await steps.do(`plan:${viewId}`, async () => {
		const opened = await deps.object.openModelJob(params, viewId);
		if (!opened) return null;
		try {
			const plan = await deps.planner.plan(opened.view, params);
			const refused = await deps.object.priceModelJob(opened.job.id, plan.estimate, plan.write);
			if (refused === null && plan.estimate) await deps.planner.charge?.(params, plan.estimate);
			return { ...opened, plan, failure: refused };
		} catch (error) {
			const said = jobError(error);
			if (said.retryable) throw error;
			return { ...opened, plan: null, failure: said.message };
		}
	});
	if (!planned) return result(viewId, { success: true });
	const { job, view } = planned;
	const fail = async (error: string): Promise<NodeResult> => {
		await steps.do(`fail:${viewId}`, () => deps.object.failModelJob(job.id, { error }));
		return result(viewId, { error });
	};
	if (planned.failure !== null || !planned.plan)
		return fail(planned.failure ?? "The run could not be planned");
	let plan = planned.plan;
	// An update writes the view's table; anything else, the generation the job opened.
	let table = plan.write.kind === "incremental" && view.table ? view.table.table : planned.table;
	const fallback = view.columns;

	/** Each slice of `plan` written into `table`, `round` naming its steps; `counted` rows are the job's. */
	const write = async (
		plan: NodePlan,
		table: string,
		round: string,
		counted: boolean,
		before: number,
	): Promise<Written> => {
		const upsert = plan.write.kind === "incremental";
		const tracking = plan.write.tracking ?? null;
		const keys: SliceKeys | undefined = tracking
			? { unique: tracking.unique, key: tracking.key }
			: undefined;
		const total: Extract<Written, { kind: "done" }> = {
			kind: "done",
			rows: 0,
			bytes: 0,
			scanned_bytes: 0,
			billed_bytes: 0,
			cost_usd: 0,
			columns: [],
			watermark: null,
		};
		// A rebuild with nothing to read still writes its generation: an empty table, as a query of
		// no rows does. An update with nothing to read writes nothing.
		const slices: Array<SlicePlan | null> =
			plan.slices.length > 0 ? plan.slices : upsert ? [] : [null];
		for (const [i, slice] of slices.entries()) {
			let kept: Kept<SliceResult | null> | { unapplied: string };
			try {
				kept = await steps.do(
					`slice:${viewId}:${round}${i}`,
					async (): Promise<Kept<SliceResult | null> | { unapplied: string }> => {
						// Preempted or cancelled since: the slice is not written.
						if (!(await deps.object.modelJobRunning(job.id))) return { value: null };
						const batch = `${job.id}:${round}${i}`;
						try {
							// A step retried after its commit finds the slice there, and asks Basin SQL nothing.
							const written =
								(await committedSlice(
									{ catalog: deps.catalog, store: deps.store, namespace: MODELS_NAMESPACE, table },
									batch,
								)) ??
								(await writeAnswer(
									deps,
									{ namespace: MODELS_NAMESPACE, table },
									slice ? await deps.query(slice.plan) : noRows(),
									total.columns.length ? total.columns : fallback,
									`${job.id}-${round}${i}`,
									batch,
									upsert ? { kind: "upsert" } : { kind: "append" },
									keys,
								));
							// An update's watermark moves with each slice it commits, never past one it has not.
							const progress =
								upsert && tracking
									? {
											watermark: maxWatermark(total.watermark, written.watermark ?? null),
											fingerprint: tracking.fingerprint,
										}
									: undefined;
							const rows = counted ? before + total.rows + written.rows : before;
							// Ended while it wrote: its rows are in a generation the object has let go.
							if (!(await deps.object.modelSliceCommitted(job.id, rows, progress))) {
								return { value: null };
							}
							return { value: written };
						} catch (error) {
							// An update its columns or its keys cannot apply is rebuilt (PostHog's
							// `_drop_watermark_and_say_why`, then the retry that rebuilds).
							if (upsert && error instanceof IncrementalWriteError)
								return { unapplied: error.message };
							const said = jobError(error);
							if (said.retryable) throw error;
							return { failed: said.message };
						}
					},
				);
			} catch (error) {
				return { kind: "failed", error: jobError(error).message };
			}
			if ("unapplied" in kept) return { kind: "unapplied", error: kept.unapplied };
			if ("failed" in kept) return { kind: "failed", error: kept.failed };
			// Stopped: the object, told, drops what the run wrote, whatever it wrote since it ended.
			if (kept.value === null) return { kind: "stopped" };
			total.rows += kept.value.rows;
			total.bytes += kept.value.bytes;
			total.scanned_bytes += kept.value.scanned_bytes;
			total.columns = kept.value.columns;
			total.watermark = maxWatermark(total.watermark, kept.value.watermark ?? null);
			if (!slice) continue;
			// Basin SQL bills a query its bytes read, 10 MB at least, at $2.50 a terabyte (API.md §3.9).
			const billed = Math.max(
				kept.value.scanned_bytes || (slice.estimate?.bytes ?? 0),
				MIN_BILLED_BYTES,
			);
			total.billed_bytes += billed;
			total.cost_usd += billed * PRICE_PER_BYTE;
		}
		return total;
	};

	let written = await write(plan, table, "", true, 0);
	if (written.kind === "unapplied") {
		// Columns unlike the table's, or keys that are not unique: the watermark dropped, and the view
		// rebuilt, a new generation — where PostHog's activity fails and its retry rebuilds.
		const reason = failedUpdateReason(written.error);
		const rebuilt = await steps.do(`plan:${viewId}:rebuild`, async () => {
			const next = deps.object.rebuildModelJob
				? await deps.object.rebuildModelJob(job.id, reason)
				: undefined;
			if (next === undefined) return { table: null, plan: null, failure: reason };
			if (next === null) return null;
			try {
				// Admitted already: held to the day's budget again, never stopped by its person's hour.
				const plan = await deps.planner.plan(view, { ...params, fullRefresh: true }, true);
				const refused = await deps.object.priceModelJob(job.id, plan.estimate, plan.write);
				if (refused === null && plan.estimate) await deps.planner.charge?.(params, plan.estimate);
				return { table: next, plan, failure: refused };
			} catch (error) {
				const said = jobError(error);
				if (said.retryable) throw error;
				return { table: next, plan: null, failure: said.message };
			}
		});
		if (rebuilt === null) return result(viewId, { error: "The run was stopped" });
		if (rebuilt.failure !== null || !rebuilt.plan || !rebuilt.table)
			return fail(rebuilt.failure ?? "The run could not be planned");
		plan = rebuilt.plan;
		table = rebuilt.table;
		written = await write(plan, table, "r", true, 0);
	}
	if (written.kind === "failed" || written.kind === "unapplied") return fail(written.error);
	const done: FinishedRun = {
		rows: 0,
		bytes: 0,
		scanned_bytes: 0,
		billed_bytes: 0,
		cost_usd: 0,
		duration_seconds: 0,
		columns: [],
	};
	if (written.kind === "done") {
		done.rows = written.rows;
		done.bytes = written.bytes;
		done.scanned_bytes = written.scanned_bytes;
		done.billed_bytes = written.billed_bytes;
		done.cost_usd = written.cost_usd;
		done.columns = written.columns;
		const tracking = plan.write.tracking ?? null;
		// A rebuild's watermark is kept once the view reads its generation; an update's moved as it went.
		if (tracking && plan.write.kind === "full")
			done.incremental = { watermark: written.watermark, fingerprint: tracking.fingerprint };
		// Past PostHog's threshold, the table is rewritten from itself, its deletes applied.
		const planner = deps.planner;
		if (plan.write.kind === "incremental" && planner.compaction && deps.object.compactModelJob) {
			const compacting = await steps.do(`plan:${viewId}:compact`, async () => {
				const found = await deps.catalog.findTable(MODELS_NAMESPACE, table);
				const files = liveFiles(found?.metadata);
				if (files <= INCREMENTAL_COMPACT_FILE_THRESHOLD || !view.table) return null;
				const next = await deps.object.compactModelJob?.(job.id);
				if (!next || !planner.compaction) return null;
				return { table: next, slice: await planner.compaction(view, view.table), files };
			});
			if (compacting) {
				const compacted = await write(
					{
						write: { kind: "full", reason: "compaction" },
						slices: [compacting.slice],
						estimate: null,
					},
					compacting.table,
					"c",
					false,
					done.rows,
				);
				if (compacted.kind === "failed" || compacted.kind === "unapplied")
					return fail(compacted.error);
				if (compacted.kind === "done") {
					done.table_rows = compacted.rows;
					done.bytes = compacted.bytes;
					done.scanned_bytes += compacted.scanned_bytes;
					done.billed_bytes += compacted.billed_bytes;
					done.cost_usd += compacted.cost_usd;
				}
			}
		}
	}
	// From the job's start, which a replay of the run reads as it was.
	done.duration_seconds = (now() - job.created_at) / 1000;
	const finished = await steps.do(`finish:${viewId}`, () =>
		deps.object.finishModelJob(job.id, done),
	);
	if (!finished) return result(viewId, { error: "The run was stopped" });
	return result(viewId, { success: true, rows: done.rows });
}

// ---------------------------------------------------------------------------
// As a Workflow.

/** PostHog's tries of its materialize activity: three, from 10 seconds, at most 5 minutes apart. */
export function workflowModelSteps(step: WorkflowStep): SyncSteps {
	const config = (name: string): WorkflowStepConfig =>
		name.startsWith("slice:") || name.startsWith("plan:")
			? {
					retries: { limit: 2, delay: "10 seconds", backoff: "exponential" },
					timeout: "30 minutes",
				}
			: {
					retries: { limit: 10, delay: "10 seconds", backoff: "exponential" },
					timeout: "5 minutes",
				};
	return {
		do: <T>(name: string, run: () => Promise<T>) =>
			step.do(name, config(name), async () => (await run()) as never) as Promise<T>,
	};
}

export interface ModelRunEnv {
	WAREHOUSE?: DurableObjectNamespace<WarehouseDO>;
}

/**
 * The Workflow class a Worker exports: what plans and queries a view's run,
 * and where its tables are, from the Worker's bindings.
 */
export function modelRunWorkflow<Env extends ModelRunEnv>(
	deps: (env: Env, project: string) => Omit<ModelRunDeps, "object">,
) {
	return class ModelRunWorkflow extends WorkflowEntrypoint<Env, ModelRunParams> {
		override async run(
			event: WorkflowEvent<ModelRunParams>,
			step: WorkflowStep,
		): Promise<RunSummary> {
			const params = event.payload;
			const { WAREHOUSE } = this.env;
			if (!WAREHOUSE) throw new Error("a view's run needs the WAREHOUSE object");
			const object = objectWarehouse(WAREHOUSE, params.project);
			return runModels(
				workflowModelSteps(step),
				{ ...deps(this.env, params.project), object },
				params,
			);
		}
	};
}
