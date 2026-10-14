/**
 * Data files committed from a Worker, to a table of its own: appended,
 * replacing everything the table held, or upserted on a key — what an
 * import's full refresh, append and incremental syncs each write. And a
 * table's columns added to, as an import finds new ones.
 *
 * The caller writes the data files, Parquet, under the table's location
 * (`dataPath`); this writes what makes them part of the table, as
 * `commitEqualityDeletes` does for deletes, and commits it the same way:
 * one snapshot per call, rebuilt on whatever committed first, and an attempt
 * whose answer was lost found out by looking, never by guessing.
 *
 * - **Append**: a manifest of the new files, and a list of it and every
 *   manifest the table had.
 * - **Overwrite**: a list of the new files' manifest and, for each manifest
 *   the table had, one marking its live files deleted — which is how
 *   Iceberg's own overwrite records them, and what lets snapshot expiration
 *   find the files no snapshot needs any more.
 * - **Upsert**: Iceberg's row delta. The new files, and equality deletes of
 *   their keys, in one snapshot: a delete applies only to files of an
 *   earlier sequence number, so it removes the rows the new files replace
 *   and none of the new ones. Basin SQL honours equality deletes, and its
 *   compaction applies them (measured for erasure, DESIGN.md §7).
 */

import { readContainer } from "./avro.ts";
import type { RestCatalog, Requirement, Update } from "./catalog.ts";
import type { ObjectStore } from "./deletes.ts";
import {
	byFieldId,
	dataManifest,
	type DataFileEntry,
	type DeleteFileEntry,
	deleteManifest,
	type DeleteManifest,
	type EntryById,
	type ManifestList,
	manifestListOf,
	readManifestList,
	retiredManifest,
} from "./manifest.ts";
import {
	currentSchema,
	currentSnapshot,
	defaultSpec,
	type SchemaField,
	type Snapshot,
	type TableMetadata,
} from "./metadata.ts";

/** A Parquet file written under the table's location, by `dataPath`. */
export interface WrittenFile {
	path: string;
	size: number;
	records: number;
}

/** A file of key values: every earlier row whose columns `equality_ids` hold one of its rows is deleted. */
export interface WrittenDeleteFile extends WrittenFile {
	equality_ids: number[];
}

export type TableChange =
	| { kind: "append"; files: readonly WrittenFile[] }
	| { kind: "overwrite"; files: readonly WrittenFile[] }
	| { kind: "upsert"; files: readonly WrittenFile[]; deletes: readonly WrittenDeleteFile[] };

export interface CommitChangeOptions {
	catalog: RestCatalog;
	store: ObjectStore;
	namespace: string;
	table: string;
	change: TableChange;
	/** Tries before giving up on a table that keeps changing underneath. Default 5. */
	attempts?: number;
	now?: () => number;
	/** Added to the snapshot's summary, e.g. which sync wrote it. */
	summary?: Record<string, string>;
}

export interface ChangeCommit {
	snapshot_id: bigint;
	sequence_number: number;
	added_files: number;
	added_records: number;
	/** Files the change marked deleted: an overwrite's. */
	deleted_files: number;
	attempts: number;
}

const MAX_LONG = (1n << 63n) - 1n;

function newSnapshotId(metadata: TableMetadata): bigint {
	const taken = new Set((metadata.snapshots ?? []).map((s) => s["snapshot-id"]));
	for (;;) {
		let id = 0n;
		for (const byte of crypto.getRandomValues(new Uint8Array(8))) id = (id << 8n) | BigInt(byte);
		id &= MAX_LONG;
		if (id > 0n && !taken.has(id)) return id;
	}
}

/** Where a new data file of the table goes: its location's `data/`, as Iceberg's writers put them. */
export function dataPath(metadata: TableMetadata, name: string): string {
	return `${metadata.location.replace(/\/+$/, "")}/data/${name}`;
}

async function must(store: ObjectStore, location: string): Promise<Uint8Array> {
	const bytes = await store.get(location);
	if (!bytes) throw new Error(`iceberg: ${location} is missing`);
	return bytes;
}

/** A manifest list entry, by field id, for a manifest this commit adds. */
function listEntry(
	path: string,
	manifest: Pick<DeleteManifest, "bytes" | "files" | "records" | "partitions">,
	content: 0 | 1,
	specId: number,
	snapshotId: bigint,
	sequence: number,
): EntryById {
	return {
		500: path,
		501: BigInt(manifest.bytes.length),
		502: specId,
		517: content,
		515: BigInt(sequence),
		516: BigInt(sequence),
		503: snapshotId,
		504: manifest.files,
		505: 0,
		506: 0,
		512: BigInt(manifest.records),
		513: 0n,
		514: 0n,
		507: manifest.partitions.map((p) => ({
			509: p.contains_null,
			518: p.contains_nan,
			510: p.lower_bound,
			511: p.upper_bound,
		})),
		519: null,
	};
}

/** The snapshot's summary: what it did, and the parent's totals carried on where they are sound. */
function summaryOf(
	operation: "append" | "overwrite",
	parent: Snapshot | null,
	change: { files: number; records: number; bytes: number; deletes: number; deleteRecords: number },
	removed: { files: number; records: bigint } | null,
	extra: Record<string, string>,
): Record<string, string> {
	const summary: Record<string, string> = {
		...extra,
		operation,
		"added-data-files": String(change.files),
		"added-records": String(change.records),
		"added-files-size": String(change.bytes),
	};
	if (change.deletes > 0) {
		summary["added-delete-files"] = String(change.deletes);
		summary["added-equality-delete-files"] = String(change.deletes);
		summary["added-equality-deletes"] = String(change.deleteRecords);
	}
	if (removed) {
		summary["deleted-data-files"] = String(removed.files);
		summary["deleted-records"] = String(removed.records);
		// What an overwrite leaves is exactly what it wrote.
		summary["total-records"] = String(change.records);
		summary["total-data-files"] = String(change.files);
		summary["total-delete-files"] = "0";
		summary["total-equality-deletes"] = "0";
		summary["total-position-deletes"] = "0";
		return summary;
	}
	// As `commitEqualityDeletes`: a total missing or not a sane count is left out.
	const total = (key: string, added: number) => {
		const prior = parent === null ? "0" : parent.summary[key];
		if (prior === undefined || !/^\d+$/.test(prior) || BigInt(prior) > MAX_LONG) return;
		summary[key] = String(BigInt(prior) + BigInt(added));
	};
	total("total-records", change.records);
	total("total-files-size", change.bytes);
	total("total-data-files", change.files);
	total("total-delete-files", change.deletes);
	total("total-equality-deletes", change.deleteRecords);
	total("total-position-deletes", 0);
	return summary;
}

/**
 * Commits a change to a table in one snapshot. Throws when the table cannot
 * be committed to, having removed what it wrote — its manifests and lists,
 * never the caller's data files — wherever that is known to be safe.
 */
export async function commitChange(options: CommitChangeOptions): Promise<ChangeCommit> {
	const { catalog, store, namespace, table, change } = options;
	const attempts = options.attempts ?? 5;
	const now = options.now ?? Date.now;
	if (change.files.length === 0 && change.kind !== "overwrite") {
		throw new Error("iceberg: a change needs at least one file");
	}

	let metadata = (await catalog.loadTable(namespace, table)).metadata;
	if (metadata["format-version"] < 2) throw new Error(`iceberg: ${table} is format version 1`);
	const schema = currentSchema(metadata);
	const spec = defaultSpec(metadata);
	if (spec.fields.length > 0)
		throw new Error(`iceberg: ${table} is partitioned; only unpartitioned tables are written here`);
	const location = metadata.location.replace(/\/+$/, "");
	const snapshotId = newSnapshotId(metadata);
	const commitId = crypto.randomUUID();
	const entries = (files: readonly WrittenFile[]): DataFileEntry[] =>
		files.map((file) => ({
			path: file.path,
			size: file.size,
			records: file.records,
			partition: {},
		}));

	const written: string[] = [];
	let maybeCommitted = false;
	try {
		// The manifests of what the change adds: written once, whatever the parent.
		const data =
			change.files.length > 0
				? dataManifest(entries(change.files), snapshotId, spec, schema)
				: null;
		const dataPathOf = `${location}/metadata/${commitId}-m0.avro`;
		if (data) {
			await store.put(dataPathOf, data.bytes);
			written.push(dataPathOf);
		}
		const deletes =
			change.kind === "upsert" && change.deletes.length > 0
				? deleteManifest(
						change.deletes.map((file): DeleteFileEntry => ({
							...(entries([file])[0] as DataFileEntry),
							equality_ids: file.equality_ids,
						})),
						snapshotId,
						spec,
						schema,
					)
				: null;
		const deletesPathOf = `${location}/metadata/${commitId}-m1.avro`;
		if (deletes) {
			await store.put(deletesPathOf, deletes.bytes);
			written.push(deletesPathOf);
		}
		const marker = data ? dataPathOf : deletes ? deletesPathOf : null;
		const counts = {
			files: change.files.length,
			records: change.files.reduce((n, f) => n + f.records, 0),
			bytes: change.files.reduce((n, f) => n + f.size, 0),
			deletes: deletes?.files ?? 0,
			deleteRecords: deletes?.records ?? 0,
		};

		let reason = "";
		for (let attempt = 1; attempt <= attempts; attempt++) {
			if (attempt > 1) metadata = (await catalog.loadTable(namespace, table)).metadata;
			const parent = currentSnapshot(metadata);
			const parentList = parent
				? await readManifestList(await must(store, parent["manifest-list"]))
				: null;
			// An earlier attempt whose answer was lost, found to have committed.
			const mine = metadata.snapshots?.find((s) => s["snapshot-id"] === snapshotId);
			if (
				mine &&
				(marker === null ||
					parentList?.entries.some(
						(e) => (e as { manifest_path?: unknown }).manifest_path === marker,
					))
			) {
				return {
					snapshot_id: snapshotId,
					sequence_number: mine["sequence-number"] ?? 0,
					added_files: counts.files,
					added_records: counts.records,
					deleted_files: Number(mine.summary["deleted-data-files"] ?? 0),
					attempts: attempt - 1,
				};
			}

			const sequence = (metadata["last-sequence-number"] ?? 0) + 1;
			// What this attempt writes for its parent, which a conflict leaves unused.
			const own: string[] = [];
			const added: EntryById[] = [];
			if (data) added.push(listEntry(dataPathOf, data, 0, spec["spec-id"], snapshotId, sequence));
			if (deletes)
				added.push(listEntry(deletesPathOf, deletes, 1, spec["spec-id"], snapshotId, sequence));

			// An overwrite marks every live file of the parent deleted, a manifest for each it had.
			let removed: { files: number; records: bigint } | null = null;
			if (change.kind === "overwrite") {
				removed = { files: 0, records: 0n };
				for (const [index, entry] of (parentList?.entries ?? []).entries()) {
					const byId = byFieldId((parentList as ManifestList).schema, entry) as Record<
						number,
						unknown
					>;
					const source = await readContainer(await must(store, byId[500] as string));
					const retired = retiredManifest(source, BigInt(byId[515] as bigint | number), snapshotId);
					if (!retired) continue;
					const path = `${location}/metadata/${commitId}-${attempt}-r${index}.avro`;
					await store.put(path, retired.bytes);
					written.push(path);
					own.push(path);
					const content = Number(byId[517] ?? 0);
					if (content === 0) {
						removed.files += retired.files;
						removed.records += retired.records;
					}
					added.push({
						...byId,
						500: path,
						501: BigInt(retired.bytes.length),
						515: BigInt(sequence),
						516: retired.minSequence,
						503: snapshotId,
						504: 0,
						505: 0,
						506: retired.files,
						512: 0n,
						513: 0n,
						514: retired.records,
					});
				}
			}

			const parentId = parent?.["snapshot-id"] ?? null;
			const listPath = `${location}/metadata/snap-${snapshotId}-${attempt}-${commitId}.avro`;
			await store.put(
				listPath,
				manifestListOf(added, change.kind === "overwrite" ? null : parentList, parentList, {
					snapshotId,
					parentId,
					sequenceNumber: sequence,
				}),
			);
			written.push(listPath);
			own.push(listPath);

			const snapshot: Snapshot = {
				"snapshot-id": snapshotId,
				...(parentId === null ? {} : { "parent-snapshot-id": parentId }),
				"sequence-number": sequence,
				"timestamp-ms": now(),
				"manifest-list": listPath,
				summary: summaryOf(
					change.kind === "append" ? "append" : "overwrite",
					parent,
					counts,
					removed,
					options.summary ?? {},
				),
				"schema-id": schema["schema-id"],
			};
			const requirements: Requirement[] = [
				{ type: "assert-table-uuid", uuid: metadata["table-uuid"] },
				{ type: "assert-ref-snapshot-id", ref: "main", "snapshot-id": parentId },
			];
			const updates: Update[] = [
				{ action: "add-snapshot", snapshot },
				{
					action: "set-snapshot-ref",
					"ref-name": "main",
					type: "branch",
					"snapshot-id": snapshotId,
				},
			];
			const outcome = await catalog.commitTable(namespace, table, requirements, updates);
			if (outcome.kind === "committed") {
				return {
					snapshot_id: snapshotId,
					sequence_number: sequence,
					added_files: counts.files,
					added_records: counts.records,
					deleted_files: removed?.files ?? 0,
					attempts: attempt,
				};
			}
			reason = outcome.message;
			if (outcome.kind === "unknown") {
				maybeCommitted = true;
				continue;
			}
			// A conflict: nothing this attempt wrote for its parent is part of the table.
			if (!maybeCommitted) {
				await Promise.allSettled(own.map((path) => store.delete(path)));
				for (const path of own) written.splice(written.indexOf(path), 1);
			}
		}
		throw new Error(`iceberg: ${table} did not take the commit in ${attempts} attempts: ${reason}`);
	} catch (error) {
		if (!maybeCommitted) await Promise.allSettled(written.map((path) => store.delete(path)));
		throw error;
	}
}

/** A column to add: optional, as a column added to rows already written must be. */
export interface NewColumn {
	name: string;
	/** An Iceberg type: `string`, `long`, `double`, `boolean`, `timestamptz`, `date`, `decimal(p,s)`… */
	type: string;
	doc?: string;
}

/**
 * Adds columns to a table's schema, each optional and given the next field
 * id; a column of that name already there is left as it is. Returns the
 * table's metadata after, or as it was where nothing was new.
 */
export async function addColumns(
	catalog: RestCatalog,
	namespace: string,
	table: string,
	columns: readonly NewColumn[],
	attempts = 5,
): Promise<TableMetadata> {
	let reason = "";
	for (let attempt = 1; attempt <= attempts; attempt++) {
		const { metadata } = await catalog.loadTable(namespace, table);
		const schema = currentSchema(metadata);
		const have = new Set(schema.fields.map((f) => f.name));
		const fresh = columns.filter((c) => !have.has(c.name));
		if (fresh.length === 0) return metadata;
		const last = Math.max(
			(metadata as TableMetadata & { "last-column-id"?: number })["last-column-id"] ?? 0,
			...schema.fields.map((f) => f.id),
		);
		const fields: SchemaField[] = [
			...schema.fields,
			...fresh.map((column, i) => ({
				id: last + 1 + i,
				name: column.name,
				required: false,
				type: column.type,
				...(column.doc ? { doc: column.doc } : {}),
			})),
		];
		const nextId = Math.max(...metadata.schemas.map((s) => s["schema-id"])) + 1;
		const outcome = await catalog.commitTable(
			namespace,
			table,
			[
				{ type: "assert-table-uuid", uuid: metadata["table-uuid"] },
				{ type: "assert-current-schema-id", "current-schema-id": schema["schema-id"] },
				{ type: "assert-last-assigned-field-id", "last-assigned-field-id": last },
			],
			[
				{
					action: "add-schema",
					schema: { "schema-id": nextId, type: "struct", fields },
					"last-column-id": last + fresh.length,
				},
				{ action: "set-current-schema", "schema-id": -1 },
			],
		);
		if (outcome.kind === "committed") return outcome.metadata;
		reason = outcome.message;
	}
	throw new Error(
		`iceberg: ${table} did not take its new columns in ${attempts} attempts: ${reason}`,
	);
}
