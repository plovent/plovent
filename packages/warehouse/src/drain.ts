/**
 * A webhook table's drain (API.md §5.27): what Stripe delivered for it, read
 * back and written. A delivery only marked `(table, object id)` pending
 * (`stripe-webhook.ts`); here each pending object is read from Stripe's API
 * and the table's row for it becomes that read, or goes where Stripe has the
 * object no more. So **a row is the newest read of its object**:
 *
 * - a table's jobs never overlap, each reads only after the last committed,
 *   and a drain claims each object once, so its commits land in the order
 *   its reads were made, and the last holds the newest;
 * - an object delivered again while it is being read keeps its pending row
 *   (its generation moved on), and the next drain reads it again;
 * - nothing of an event is written or compared, so the order deliveries
 *   arrive in, their duplicates, replays and late retries change nothing but
 *   how often an object is read.
 *
 * In steps a Workflow keeps, as `sync.ts`'s are:
 *
 * 1. **claim n**: up to 500 pending objects after the last claimed, each with
 *    its generation;
 * 2. **batch n**: each read back (`retrieveStripeObjects`, no more than 20 a
 *    second), and the reads written as JSON beside the table — a Workflow
 *    step's result is too small for 500 invoices;
 * 3. **commit n**: that JSON read back; the invoices' lines replaced, each
 *    invoice's by its read and a removed one's gone (`replaceInvoiceLines`,
 *    `removeInvoiceLines`); then the table upserted on `id`, an object gone
 *    deleted by its id, a row for it written by none. Each commit is made
 *    once per batch, so a retried step replays the same reads, and the table
 *    and its lines never come from different ones. Then the object is told,
 *    and settles the claimed objects not delivered again since;
 * 4. **finish**: the JSON removed, and how many changes it applied logged.
 *
 * A table's first read, a reset, and an Invoice table without its lines are
 * read whole instead (`Warehouse.webhookRun`), and settle what was delivered
 * before they began.
 */

import {
	commitOnce,
	describeColumns,
	ensureTable,
	prepareRows,
	rowCount,
	type TableTarget,
	writeBatch,
	writeKeys,
} from "./load.ts";
import type { SyncContext } from "./object.ts";
import type { WarehouseSchema, WarehouseSource } from "./records.ts";
import { removeInvoiceLines, replaceInvoiceLines, revenueLinesTable } from "./revenue-lines.ts";
import { keptText } from "./kept-text.ts";
import type { PendingObject } from "./store.ts";
import { STRIPE_DRAIN_BATCH } from "./stripe-webhook.ts";
import type { SyncDeps, SyncSteps } from "./sync.ts";
import { buildTableName } from "./tables.ts";

/** What a source is asked to read back: these objects of a table, by id. */
export interface RetrieveRequest {
	source: WarehouseSource;
	schema: WarehouseSchema;
	/** The source's settings, secrets opened. */
	credentials: Record<string, unknown>;
	ids: readonly string[];
}

/** One object read back: the table's row for it now, or none where the table holds none. */
export interface Retrieved {
	id: string;
	row: Record<string, unknown> | null;
}

export type SourceRetriever = (request: RetrieveRequest) => Promise<Retrieved[]>;

/** A batch's reads, as staged beside the table between its two steps. */
interface StagedReads {
	rows: Record<string, unknown>[];
	removed: string[];
}

/** The Iceberg table of a schema, as `icebergTableName` in `sync.ts` names it. */
const tableOf = (tableName: string, schemaId: string) =>
	`${tableName}_${schemaId}`.toLowerCase().replaceAll("-", "_");

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Where a batch's reads are staged: beside the table, made where there are
 * rows for it and it is not there yet. Null where there is no table and
 * nothing to put in one, so nothing to write.
 */
async function stagingRoot(
	target: TableTarget,
	rows: readonly Record<string, unknown>[],
): Promise<string | null> {
	if (rows.length > 0) {
		const metadata = await ensureTable(target, prepareRows(rows, ["id"]));
		return metadata.location.replace(/\/+$/, "");
	}
	const found = await target.catalog.findTable(target.namespace, target.table);
	return found ? found.metadata.location.replace(/\/+$/, "") : null;
}

export async function runDrain(
	steps: SyncSteps,
	deps: SyncDeps,
	context: SyncContext,
): Promise<void> {
	const { source, schema, job } = context;
	const tableName = buildTableName(
		{ sourceType: source.source_type, prefix: source.prefix },
		schema.name,
	);
	const target: TableTarget = { ...deps.target(source.id), table: tableOf(tableName, schema.id) };
	// A Stripe invoice's lines, a row a month, beside it: what revenue analytics reads (`revenue-lines.ts`).
	const lines: TableTarget | null =
		source.source_type === "Stripe" && schema.name === "Invoice"
			? { ...deps.target(source.id), table: revenueLinesTable(tableName, schema.id) }
			: null;
	const staged: string[] = [];
	let updated = 0;
	let removed = 0;
	const claim = async (from: string | null) => {
		if (!deps.object.claimPending) throw new Error("This imports object keeps no webhooks");
		return deps.object.claimPending(job.id, from, STRIPE_DRAIN_BATCH);
	};
	try {
		const retriever = deps.retriever?.(source);
		if (!retriever) throw new Error(`${source.source_type} tables cannot be read back by id here`);
		let after: string | null = null;
		for (let n = 0; ; n++) {
			const from: string | null = after;
			const claimed: PendingObject[] = await steps.do(`claim ${n}`, () => claim(from));
			if (claimed.length === 0) break;
			const batch = await steps.do(`batch ${n}`, async () => {
				const read = await retriever({
					source,
					schema,
					credentials: await deps.credentials(source),
					ids: claimed.map((one) => one.object_id),
				});
				const rows = read.flatMap((one) => (one.row ? [one.row] : []));
				const gone = read.filter((one) => one.row === null).map((one) => one.id);
				const root = await stagingRoot(target, rows);
				if (root === null) return { path: null, updated: 0, removed: 0 };
				const path = `${root}/staging/${job.id}-${n}.json`;
				const reads: StagedReads = { rows, removed: gone };
				await target.store.put(path, encoder.encode(JSON.stringify(reads)));
				return { path, updated: rows.length, removed: gone.length };
			});
			if (batch.path) staged.push(batch.path);
			await steps.do(`commit ${n}`, async () => {
				const table = batch.path
					? await commitReads(target, lines, batch.path, `${job.id}-d${n}`, `${job.id}:d${n}`)
					: null;
				await deps.object.committed(job.id, {
					rows: batch.updated + batch.removed,
					settle: claimed,
					...(table
						? {
								table: {
									name: tableName,
									namespace: target.namespace,
									table: target.table,
									external_data_source_id: source.id,
									...table,
									created_via: "source",
									...(lines ? { revenue_lines: lines.table } : {}),
								},
							}
						: {}),
				});
			});
			updated += batch.updated;
			removed += batch.removed;
			after = claimed.at(-1)?.object_id ?? null;
			if (claimed.length < STRIPE_DRAIN_BATCH) break;
		}
		await steps.do("finish", async () => {
			await Promise.allSettled(staged.map((path) => target.store.delete(path)));
			await deps.object.logJob(
				job.id,
				"info",
				`Applied ${updated + removed} changes from Stripe webhooks: ${updated} updated, ${removed} removed`,
			);
			await deps.object.finishJob(job.id, { status: "Completed" });
		});
	} catch (error) {
		const classified = deps.classify(source, error);
		await steps.do("fail", async () => {
			// The staged reads are part of no table, committed or not.
			await Promise.allSettled(staged.map((path) => target.store.delete(path)));
			await deps.object.finishJob(job.id, {
				status: "Failed",
				// Another system's words, cut where the failure is made (`kept-text.ts`).
				error: keptText(classified.userMessage ?? errorText(error)),
				nonRetryable: !classified.retryable,
			});
		});
	}
}

/**
 * A batch's staged reads committed: the lines table first, then the table,
 * each once per batch however often the step is retried. What the table is
 * now, for the object to register.
 */
async function commitReads(
	target: TableTarget,
	lines: TableTarget | null,
	path: string,
	name: string,
	batch: string,
) {
	const bytes = await target.store.get(path);
	if (!bytes) throw new Error(`The drain's staged reads are missing: ${path}`);
	const { rows, removed } = JSON.parse(decoder.decode(bytes)) as StagedReads;
	if (lines) {
		// Each invoice read replaces its lines, and one removed loses them: one commit of the lines table.
		if (rows.length > 0)
			await replaceInvoiceLines(
				lines,
				[...rows, ...removed.map((id) => ({ id, deleted: true }))],
				`${batch}:lines`,
			);
		else if (removed.length > 0) await removeInvoiceLines(lines, removed, `${batch}:lines`);
	}
	const prepared = prepareRows(rows, ["id"]);
	const metadata =
		prepared.length > 0
			? await ensureTable(target, prepared)
			: (await target.catalog.loadTable(target.namespace, target.table)).metadata;
	// Every claimed object's earlier row goes; those read are written again, those gone are not.
	const file = await writeBatch(target, metadata, prepared, name);
	const keys = await writeKeys(
		target,
		metadata,
		[...prepared, ...removed.map((id) => ({ id }))],
		["id"],
		name,
	);
	await commitOnce(target, { kind: "upsert", files: [file], deletes: [keys] }, batch);
	const after = (await target.catalog.loadTable(target.namespace, target.table)).metadata;
	return { ...describeColumns(after), row_count: rowCount(after) };
}
