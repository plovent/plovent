/**
 * Equality deletes, committed from a Worker: rows hidden from every reader
 * that honours Iceberg's deletes, without reading a data file.
 *
 * An equality delete is a file of values — person ids — and a rule: every row
 * of the same partition, written before it, whose column holds one of them is
 * deleted. Writing one needs no scan, only the partitions the rows are in, so
 * a Worker can do it the moment a person is erased; R2 SQL and Spark were
 * both measured honouring it (research/data-residency.md §6b).
 *
 * It hides; it does not erase. The rows stay in their data files until a
 * rewrite applies the delete — the daily job's `rewrite_data_files` — and the
 * delete file itself, which holds the ids, stays until that rewrite leaves it
 * applying to nothing and the job retires it.
 *
 * ## The commit
 *
 * One snapshot per call, however many partitions: a Parquet file per
 * partition and column, one manifest naming them, and a manifest list naming
 * every manifest of the current snapshot plus that one. The files are written
 * once. The list depends on the snapshot it builds on, so if anything commits
 * first — Pipelines does every few minutes — the list is rebuilt on the new
 * snapshot and the commit tried again.
 *
 * Whether an attempt whose answer was lost committed is decided by looking,
 * not guessing: a later attempt that finds this commit's manifest already in
 * the table stops there, so no delete is ever added twice. Files are removed
 * again only when nothing that was written can have been committed.
 */

import type { RestCatalog, Requirement, Update } from "./catalog.ts";
import {
	type DeleteFileEntry,
	deleteManifest,
	type EntryById,
	manifestList,
	type PartitionValue,
	readManifestList,
} from "./manifest.ts";
import {
	currentSchema,
	currentSnapshot,
	defaultSpec,
	type PartitionSpec,
	type Snapshot,
	type TableMetadata,
} from "./metadata.ts";
import { stringColumnFile } from "./parquet.ts";

/** Where the table's files live: `s3://bucket/key` locations, read and written. */
export interface ObjectStore {
	get(location: string): Promise<Uint8Array | null>;
	put(location: string, bytes: Uint8Array): Promise<void>;
	delete(location: string): Promise<void>;
}

export interface EqualityDelete {
	/** The partition the rows are in, by partition field name: `{ __ingest_ts_day: 20717 }`. */
	partition: Record<string, PartitionValue>;
	/** The column to match, by the table's name for it. A string column. */
	column: string;
	values: readonly string[];
}

export interface DeleteCommit {
	snapshot_id: bigint;
	sequence_number: number;
	delete_files: number;
	/** Values written, over every file. */
	values: number;
	/** Bytes of delete files written. */
	bytes: number;
	attempts: number;
}

export interface CommitDeletesOptions {
	catalog: RestCatalog;
	store: ObjectStore;
	namespace: string;
	table: string;
	deletes: readonly EqualityDelete[];
	/** Tries before giving up on a table that keeps changing underneath. Default 5. */
	attempts?: number;
	now?: () => number;
	/** Added to the snapshot's summary, e.g. who committed it. Never anyone's id. */
	summary?: Record<string, string>;
}

const MAX_LONG = (1n << 63n) - 1n;

/** A random positive 63-bit id no snapshot of the table has, as Iceberg makes them. */
function newSnapshotId(metadata: TableMetadata): bigint {
	const taken = new Set((metadata.snapshots ?? []).map((s) => s["snapshot-id"]));
	for (;;) {
		let id = 0n;
		for (const byte of crypto.getRandomValues(new Uint8Array(8))) id = (id << 8n) | BigInt(byte);
		id &= MAX_LONG;
		if (id > 0n && !taken.has(id)) return id;
	}
}

/** Iceberg's partition directory, `__ingest_ts_day=2026-09-21`, for people reading the bucket. */
function partitionPath(spec: PartitionSpec, partition: Record<string, PartitionValue>): string {
	return spec.fields
		.map((field) => {
			const value = partition[field.name];
			if (value === undefined)
				throw new Error(`iceberg: no value for partition field ${field.name}`);
			const at = (units: number) => new Date(Number(value) * units).toISOString();
			const human =
				field.transform === "day"
					? at(86_400_000).slice(0, 10)
					: field.transform === "hour"
						? at(3_600_000).slice(0, 13).replace("T", "-")
						: String(value);
			return `${field.name}=${encodeURIComponent(human)}`;
		})
		.join("/");
}

/** The snapshot's summary: what it added, and the parent's totals carried on where they are sound. */
function summaryOf(
	parent: Snapshot | null,
	files: readonly DeleteFileEntry[],
	extra: Record<string, string>,
): Record<string, string> {
	const bytes = files.reduce((n, f) => n + f.size, 0);
	const values = files.reduce((n, f) => n + f.records, 0);
	const summary: Record<string, string> = {
		...extra,
		operation: "delete",
		"added-delete-files": String(files.length),
		"added-equality-delete-files": String(files.length),
		"added-equality-deletes": String(values),
		"added-files-size": String(bytes),
		"changed-partition-count": String(new Set(files.map((f) => JSON.stringify(f.partition))).size),
	};
	// A total that is missing or not a sane count is left out, as Iceberg's
	// own writer does — and R2 Data Catalog's compaction has been measured
	// writing `total-data-files` as 2^64 - 3, which is not one.
	const total = (key: string, added: number) => {
		const prior = parent === null ? "0" : parent.summary[key];
		if (prior === undefined || !/^\d+$/.test(prior) || BigInt(prior) > MAX_LONG) return;
		summary[key] = String(BigInt(prior) + BigInt(added));
	};
	total("total-records", 0);
	total("total-files-size", bytes);
	total("total-data-files", 0);
	total("total-delete-files", files.length);
	total("total-position-deletes", 0);
	total("total-equality-deletes", values);
	return summary;
}

/**
 * Commits equality deletes to a table in one snapshot. Returns null when
 * there is nothing to delete; throws when the table cannot be committed to,
 * having removed what it wrote whenever that is known to be safe.
 */
export async function commitEqualityDeletes(
	options: CommitDeletesOptions,
): Promise<DeleteCommit | null> {
	const deletes = options.deletes.filter((d) => d.values.length > 0);
	if (deletes.length === 0) return null;
	const { catalog, store, namespace, table } = options;
	const attempts = options.attempts ?? 5;
	const now = options.now ?? Date.now;

	let metadata = (await catalog.loadTable(namespace, table)).metadata;
	if (metadata["format-version"] < 2)
		throw new Error(`iceberg: ${table} is format version 1, which has no deletes`);
	const schema = currentSchema(metadata);
	const spec = defaultSpec(metadata);
	const location = metadata.location.replace(/\/+$/, "");
	const snapshotId = newSnapshotId(metadata);
	const commitId = crypto.randomUUID();

	const written: string[] = [];
	// Set once an attempt's outcome is unknown: from then on, anything written
	// may be part of the table, and is left alone.
	let maybeCommitted = false;
	try {
		const files: DeleteFileEntry[] = [];
		for (const [index, del] of deletes.entries()) {
			const field = schema.fields.find((f) => f.name === del.column);
			if (!field || field.type !== "string") {
				throw new Error(`iceberg: ${table} has no string column ${del.column}`);
			}
			const values = [...new Set(del.values)].sort();
			const bytes = stringColumnFile({ name: field.name, field_id: field.id, values });
			const path = `${location}/data/${partitionPath(spec, del.partition)}/${commitId}-${index}-deletes.parquet`;
			await store.put(path, bytes);
			written.push(path);
			files.push({
				path,
				size: bytes.length,
				records: values.length,
				partition: del.partition,
				equality_ids: [field.id],
			});
		}
		const manifest = deleteManifest(files, snapshotId, spec, schema);
		const manifestPath = `${location}/metadata/${commitId}-m0.avro`;
		await store.put(manifestPath, manifest.bytes);
		written.push(manifestPath);

		const done = (sequence: number, attempt: number): DeleteCommit => ({
			snapshot_id: snapshotId,
			sequence_number: sequence,
			delete_files: files.length,
			values: manifest.records,
			bytes: files.reduce((n, f) => n + f.size, 0),
			attempts: attempt,
		});

		let reason = "";
		for (let attempt = 1; attempt <= attempts; attempt++) {
			if (attempt > 1) metadata = (await catalog.loadTable(namespace, table)).metadata;
			const parent = currentSnapshot(metadata);
			const parentList = parent
				? await readManifestList(await must(store, parent["manifest-list"]))
				: null;
			// An earlier attempt whose answer was lost, found to have committed.
			if (
				parentList?.entries.some(
					(e) => (e as { manifest_path?: unknown }).manifest_path === manifestPath,
				)
			) {
				const mine = metadata.snapshots?.find((s) => s["snapshot-id"] === snapshotId);
				return done(mine?.["sequence-number"] ?? 0, attempt - 1);
			}

			const sequence = (metadata["last-sequence-number"] ?? 0) + 1;
			const added: EntryById = {
				500: manifestPath,
				501: BigInt(manifest.bytes.length),
				502: spec["spec-id"],
				517: 1,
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
			const parentId = parent?.["snapshot-id"] ?? null;
			const listPath = `${location}/metadata/snap-${snapshotId}-${attempt}-${commitId}.avro`;
			await store.put(
				listPath,
				manifestList(added, parentList, { snapshotId, parentId, sequenceNumber: sequence }),
			);
			written.push(listPath);

			const snapshot: Snapshot = {
				"snapshot-id": snapshotId,
				...(parentId === null ? {} : { "parent-snapshot-id": parentId }),
				"sequence-number": sequence,
				"timestamp-ms": now(),
				"manifest-list": listPath,
				summary: summaryOf(parent, files, options.summary ?? {}),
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
			if (outcome.kind === "committed") return done(sequence, attempt);
			reason = outcome.message;
			if (outcome.kind === "unknown") {
				maybeCommitted = true;
				continue;
			}
			// A conflict: this list was never part of the table. The next attempt
			// writes its own.
			if (!maybeCommitted) {
				await store.delete(listPath).catch(() => {});
				written.pop();
			}
		}
		throw new Error(`iceberg: ${table} did not take the commit in ${attempts} attempts: ${reason}`);
	} catch (error) {
		if (!maybeCommitted) await Promise.allSettled(written.map((path) => store.delete(path)));
		throw error;
	}
}

async function must(store: ObjectStore, location: string): Promise<Uint8Array> {
	const bytes = await store.get(location);
	if (!bytes) throw new Error(`iceberg: ${location} is missing`);
	return bytes;
}

/**
 * An `ObjectStore` over a Worker's R2 binding to the bucket the tables live
 * in. Locations are `s3://<bucket>/<key>`; one in any other bucket is refused
 * rather than written somewhere it does not belong.
 */
export function r2ObjectStore(bucket: R2Bucket, name: string): ObjectStore {
	const prefix = `s3://${name}/`;
	const key = (location: string) => {
		if (!location.startsWith(prefix))
			throw new Error(`iceberg: ${location} is not in bucket ${name}`);
		return location.slice(prefix.length);
	};
	return {
		async get(location) {
			const object = await bucket.get(key(location));
			return object ? new Uint8Array(await object.arrayBuffer()) : null;
		},
		async put(location, bytes) {
			await bucket.put(key(location), bytes);
		},
		async delete(location) {
			await bucket.delete(key(location));
		},
	};
}
