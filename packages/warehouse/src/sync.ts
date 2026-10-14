/**
 * One sync of a schema, in steps a Workflow keeps, as PostHog's
 * `external-data-job` runs one (`temporal/data_imports/external_data_job.py`
 * at `6e7cc9f`, MIT):
 *
 * 1. **start**: the job is the object's to run, with the source and schema;
 * 2. **batches**, each a step: pages read from the source where the last
 *    left off, written as one data file, and — for an append or a merge —
 *    committed to the table at once, the rows reported to the object, and
 *    the watermarks moved as far as the source says its rows let them
 *    (`promote`: a newest-first source moves `last` only once it has read
 *    down to it); so a sync that fails half-way keeps what it committed, and
 *    its next run carries on from the cursor, as PostHog's chunks do;
 * 3. **commit**, for a full refresh, or the first sync of a merged table:
 *    every batch's file at once, replacing what the table held, so a reader
 *    sees the old table until the new one is whole — PostHog's readers do too,
 *    as they read a query folder it only publishes after the load;
 * 4. **finish**: the job ended, PostHog's rules applied by the object.
 *
 * A failure is PostHog's to classify: one that retrying cannot mend
 * (`Any_Source_Errors` and the source's own) ends the job and turns the
 * schema off; any other the Workflow retries, and ends the job once its
 * retries run out. Files written for a commit that never came are removed.
 */

import { compareCursorValues, resetPipelineRequested, type StoredCursor } from "./cursor.ts";
import {
	commitOnce,
	committedAs,
	describeColumns,
	ensureTable,
	prepareRows,
	rowCount,
	type TableTarget,
	writeBatch,
	writeKeys,
} from "./load.ts";
import { runDrain, type SourceRetriever } from "./drain.ts";
import type { BatchCommitted, SyncContext, SyncOutcome, SyncParams } from "./object.ts";
import type { WarehouseSchema, WarehouseSource } from "./records.ts";
import {
	linesCommitted,
	replaceAllInvoiceLines,
	replaceInvoiceLines,
	revenueLinesTable,
	stageInvoiceLines,
} from "./revenue-lines.ts";
import { keptText } from "./kept-text.ts";
import { buildTableName } from "./tables.ts";
import type { WrittenFile } from "@plovent/iceberg";

/** A step a Workflow keeps: run once, its result kept, retried where it throws. */
export interface SyncSteps {
	do<T>(name: string, run: () => Promise<T>): Promise<T>;
}

/** What a source is asked for: its next pages, from where the last call stopped. */
export interface ReadRequest {
	source: WarehouseSource;
	schema: WarehouseSchema;
	/** The source's settings, secrets opened. */
	credentials: Record<string, unknown>;
	/** The schema's watermarks, for a sync that reads above the last and below the earliest. */
	cursor: { last: StoredCursor; earliest: StoredCursor } | null;
	/** Where the last call stopped, null to begin. */
	state: unknown;
}

export interface ReadResult {
	rows: Record<string, unknown>[];
	/** Where to carry on; null once the table is read through. */
	state: unknown;
	/** The cursor values the rows carried. */
	seen: { min: StoredCursor; max: StoredCursor };
	/** The watermarks these rows, once committed, let move: only the source knows its order. None, and they move once the run is through. */
	promote?: { last?: StoredCursor; earliest?: StoredCursor };
}

export type SourceReader = (request: ReadRequest) => Promise<ReadResult>;

/** What a sync asks of the project's imports object. */
export interface SyncObject {
	startJob(jobId: string): Promise<SyncContext | null>;
	committed(jobId: string, batch: BatchCommitted): Promise<unknown>;
	finishJob(jobId: string, outcome: SyncOutcome): Promise<unknown>;
	logJob(jobId: string, level: "debug" | "info" | "warn" | "error", message: string): Promise<void>;
	/** A drain's next pending objects, after the last it claimed (`drain.ts`). */
	claimPending?(
		jobId: string,
		after: string | null,
		limit: number,
	): Promise<Array<{ object_id: string; generation: number }>>;
}

export interface SyncDeps {
	object: SyncObject;
	/** The source's settings with its secrets opened. */
	credentials(source: WarehouseSource): Promise<Record<string, unknown>>;
	/** The reader for a source type. */
	reader(source: WarehouseSource): SourceReader;
	/** Whether retrying may mend a failure, and what to tell the user (`classifySourceError`). */
	classify(
		source: WarehouseSource,
		error: unknown,
	): { retryable: boolean; userMessage: string | null };
	/** Where the source's tables live. */
	target(table: string): Omit<TableTarget, "table">;
	/** What reads a source's objects back by id, for a webhook table's drain (`drain.ts`). */
	retriever?(source: WarehouseSource): SourceRetriever;
}

/** How a sync writes: committed batch by batch, appended or merged on a key; or all at once at the end. */
type Mode = { kind: "append" } | { kind: "merge"; keys: string[] } | { kind: "replace" };

function modeOf(schema: WarehouseSchema): Mode {
	const reset = resetPipelineRequested(schema.sync_type_config);
	if (schema.sync_type === "append" && !reset) return { kind: "append" };
	if (schema.sync_type === "incremental" && schema.initial_sync_complete && !reset) {
		return { kind: "merge", keys: schema.sync_type_config.primary_key_columns ?? ["id"] };
	}
	// A full refresh, and the first sync of a merged table, which has nothing to merge into.
	return { kind: "replace" };
}

/**
 * The Iceberg table a schema's rows are written to: its name and the
 * schema's id, as PostHog's folder is the schema's own (`folder_path`). A
 * table of the same name — a deleted source's, or a deleted schema's whose
 * files were kept — is never written to by another.
 */
export function icebergTableName(tableName: string, schemaId: string): string {
	return `${tableName}_${schemaId}`.toLowerCase().replaceAll("-", "_");
}

/** Whether the schema's syncs follow a cursor. */
const followsCursor = (schema: WarehouseSchema) =>
	(schema.sync_type === "append" || schema.sync_type === "incremental") &&
	!resetPipelineRequested(schema.sync_type_config);

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export async function runSync(steps: SyncSteps, deps: SyncDeps, params: SyncParams): Promise<void> {
	const context = await steps.do("start", () => deps.object.startJob(params.jobId));
	if (!context) return;
	// A webhook table's drain: what was delivered for it, read back (`drain.ts`).
	if (context.job.drain) return runDrain(steps, deps, context);
	const { source, schema, job } = context;
	const tableName = buildTableName(
		{ sourceType: source.source_type, prefix: source.prefix },
		schema.name,
	);
	const target: TableTarget = {
		...deps.target(source.id),
		table: icebergTableName(tableName, schema.id),
	};
	// A Stripe invoice's lines, a row a month, beside it: what revenue analytics reads (`revenue-lines.ts`).
	const lines: TableTarget | null =
		source.source_type === "Stripe" && schema.name === "Invoice"
			? { ...deps.target(source.id), table: revenueLinesTable(tableName, schema.id) }
			: null;
	const mode = modeOf(schema);
	const cursor = followsCursor(schema)
		? {
				last: schema.sync_type_config.incremental_field_last_value ?? null,
				earliest: schema.sync_type_config.incremental_field_earliest_value ?? null,
			}
		: null;
	const staged: WrittenFile[] = [];
	// A full read's invoice lines, which replace the lines table whole with the invoices.
	const stagedLines: WrittenFile[] = [];
	const fieldType = schema.sync_type_config.incremental_field_type ?? null;
	// The run's lowest and highest cursor values, compared as the field's type orders them.
	const pick = (a: StoredCursor, b: StoredCursor, keep: "lower" | "higher"): StoredCursor => {
		if (a === null) return b;
		if (b === null) return a;
		const order = compareCursorValues(a, b, fieldType) ?? 0;
		return (keep === "lower" ? order <= 0 : order >= 0) ? a : b;
	};
	let seen: { min: StoredCursor; max: StoredCursor } = { min: null, max: null };
	let rows = 0;
	try {
		let state: unknown = null;
		for (let n = 0; ; n++) {
			const batch = await steps.do(`batch ${n}`, async () => {
				const read = await deps.reader(source)({
					source,
					schema,
					credentials: await deps.credentials(source),
					cursor,
					state,
				});
				const prepared = prepareRows(read.rows, mode.kind === "merge" ? mode.keys : null);
				if (prepared.length === 0)
					return { state: read.state ?? null, rows: 0, file: null, lines: null, seen: read.seen };
				const metadata = await ensureTable(target, prepared);
				const name = `${job.id}-${n}`;
				const file = await writeBatch(target, metadata, prepared, name);
				// A full read's invoice lines wait for its end, as its invoices do.
				if (mode.kind === "replace") {
					const staging = lines ? await stageInvoiceLines(lines, prepared, name) : null;
					return {
						state: read.state ?? null,
						rows: prepared.length,
						file,
						lines: staging,
						seen: read.seen,
					};
				}
				// Each invoice's lines replaced with its batch.
				if (lines) await replaceInvoiceLines(lines, prepared, `${job.id}:${n}:lines`);
				const change =
					mode.kind === "merge"
						? {
								kind: "upsert" as const,
								files: [file],
								deletes: [await writeKeys(target, metadata, prepared, mode.keys, name)],
							}
						: { kind: "append" as const, files: [file] };
				await commitOnce(target, change, `${job.id}:${n}`);
				const after = (await target.catalog.loadTable(target.namespace, target.table)).metadata;
				await deps.object.committed(job.id, {
					rows: prepared.length,
					...(cursor && read.promote ? read.promote : {}),
					table: {
						name: tableName,
						namespace: target.namespace,
						table: target.table,
						external_data_source_id: source.id,
						...describeColumns(after),
						row_count: rowCount(after),
						created_via: "source",
						...(lines ? { revenue_lines: lines.table } : {}),
					},
				});
				return {
					state: read.state ?? null,
					rows: prepared.length,
					file: null,
					lines: null,
					seen: read.seen,
				};
			});
			rows += batch.rows;
			if (batch.file) staged.push(batch.file);
			if (batch.lines) stagedLines.push(batch.lines);
			seen = {
				min: pick(seen.min, batch.seen.min, "lower"),
				max: pick(seen.max, batch.seen.max, "higher"),
			};
			state = batch.state;
			if (state === null) break;
		}
		if (mode.kind === "replace") {
			await steps.do("commit", async () => {
				const exists = await target.catalog.findTable(target.namespace, target.table);
				// A first sync of nothing registers no table, as PostHog's does not.
				if (!exists) return;
				await commitOnce(target, { kind: "overwrite", files: staged }, `${job.id}:replace`);
				// And the invoices' lines with them: an invoice no longer listed has none.
				if (lines) await replaceAllInvoiceLines(lines, stagedLines, `${job.id}:replace:lines`);
				const after = (await target.catalog.loadTable(target.namespace, target.table)).metadata;
				await deps.object.committed(job.id, {
					rows,
					...(cursor ? { last: seen.max, earliest: seen.min } : {}),
					table: {
						name: tableName,
						namespace: target.namespace,
						table: target.table,
						external_data_source_id: source.id,
						...describeColumns(after),
						row_count: rowCount(after),
						created_via: "source",
						...(lines ? { revenue_lines: lines.table } : {}),
					},
				});
			});
		}
		await steps.do("finish", async () => {
			// Read through: every row between the old watermarks and the run's extremes is in the table.
			if (cursor && mode.kind !== "replace" && (seen.max !== null || seen.min !== null)) {
				await deps.object.committed(job.id, { rows: 0, last: seen.max, earliest: seen.min });
			}
			await deps.object.finishJob(job.id, { status: "Completed" });
		});
	} catch (error) {
		const classified = deps.classify(source, error);
		await steps.do("fail", async () => {
			// Files of a replacement that never committed are part of no table.
			// The lines' are their table's once its overwrite committed, whatever failed after.
			const linesKept =
				lines !== null &&
				stagedLines.length > 0 &&
				(await linesCommitted(lines, `${job.id}:replace:lines`));
			// And the table's own, once its overwrite committed: its snapshot names them.
			const tableKept = staged.length > 0 && (await committedAs(target, `${job.id}:replace`));
			await Promise.allSettled(
				[...(tableKept ? [] : staged), ...(linesKept ? [] : stagedLines)].map((file) =>
					target.store.delete(file.path),
				),
			);
			await deps.object.finishJob(job.id, {
				status: "Failed",
				// Another system's words, cut where the failure is made (`kept-text.ts`).
				error: keptText(classified.userMessage ?? errorText(error)),
				nonRetryable: !classified.retryable,
			});
		});
	}
}
