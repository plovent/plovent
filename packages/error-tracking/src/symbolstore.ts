/**
 * A project's symbol sets, releases and resolved frames, kept beside its
 * issues: PostHog's `posthog_errortrackingsymbolset`, `…release` and
 * `…stackframe` tables at `6e7cc9f`, written as its upload API
 * (`logic/symbol_sets.py`, `logic/__init__.py`) and cymbal's saving layer
 * (`symbol_store/saving.rs`, `symbol/local.rs`) write them. A symbol set's
 * bytes are in R2, under `storage_key`; a row without one is a failure, kept
 * a day so the URL is not fetched again.
 */

import type { Context, Frame } from "./frames.ts";
import { uuidV7 } from "./exceptions.ts";

/** Fields only: a type, so SQLite rows are one. */
export type StoredSymbolSet = {
	id: string;
	/** A chunk id, or the URL a script was fetched from; at most 2,048 bytes. */
	ref: string;
	storage_key: string | null;
	/** Null while an upload is unfinished, or for a failure. */
	content_hash: string | null;
	/** The frame error a failure stores, as JSON. */
	failure_reason: string | null;
	release_id: string | null;
	created_at: number;
	last_used: number | null;
	/** The SHA-256 of the secret an upload URL carries, and when it lapses. */
	upload_token: string | null;
	upload_expires: number | null;
	/** The `content_length` an upload declared, which its PUT must send. */
	upload_length: number | null;
	/** The SHA-256 of the secret a download URL carries, and when it lapses. */
	download_token: string | null;
	download_expires: number | null;
};

export interface StoredRelease {
	id: string;
	hash_id: string;
	version: string;
	project: string;
	metadata: unknown;
	created_at: number;
}

export interface StoredFrame {
	id: string;
	/** The raw frame's hash, without `/part`. */
	raw_id: string;
	part: number;
	contents: Frame;
	resolved: boolean;
	context: Context | null;
	symbol_set_id: string | null;
	created_at: number;
}

/** The tables the operations read and write. */
export interface SymbolTables {
	set(id: string): StoredSymbolSet | null;
	setByRef(ref: string): StoredSymbolSet | null;
	putSet(row: StoredSymbolSet): void;
	deleteSet(id: string): void;
	sets(): StoredSymbolSet[];
	release(id: string): StoredRelease | null;
	releaseByHash(hashId: string): StoredRelease | null;
	putRelease(row: StoredRelease): void;
	deleteRelease(id: string): void;
	releases(): StoredRelease[];
	frames(rawId: string): StoredFrame[];
	framesOfSet(symbolSetId: string): StoredFrame[];
	allFrames(limit: number): StoredFrame[];
	putFrame(row: StoredFrame): void;
	deleteFrame(rawId: string, part: number): void;
}

/** PostHog's limit on a symbol set's file: 100 MiB. */
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

/**
 * At most this much metadata, as JSON, rides on an event, and is kept with a
 * release: `MAX_RELEASE_METADATA_BYTES` (frames/releases.rs at 019dfc5109).
 */
export const MAX_RELEASE_METADATA_BYTES = 8 * 1024;
/** A release's version and project, in characters, on an event and kept: `MAX_RELEASE_TEXT_CHARS`. */
export const MAX_RELEASE_TEXT_CHARS = 255;
/**
 * A symbol set's content hash, kept: the length of the SHA-512 hex digest
 * PostHog writes for its own uploads (`hashlib.sha512(…).hexdigest()`,
 * products/error_tracking/backend/logic/symbol_sets.py at 019dfc5109).
 */
export const MAX_CONTENT_HASH_CHARS = 128;

/** Text cut to `max` characters, as Rust counts them, never inside a surrogate pair. */
function chars(value: string, max: number): string {
	let count = 0;
	for (let at = 0; at < value.length; count++) {
		if (count === max) return value.slice(0, at);
		const unit = value.charCodeAt(at);
		at +=
			unit >= 0xd800 &&
			unit <= 0xdbff &&
			at + 1 < value.length &&
			(value.charCodeAt(at + 1) & 0xfc00) === 0xdc00
				? 2
				: 1;
	}
	return value;
}

/**
 * An upload as it is kept: its chunk id cut as every ref is (`truncate_ref`),
 * and its content hash to `MAX_CONTENT_HASH_CHARS`. PostHog keeps both whole,
 * in Postgres, from bodies of any size; here each is a row of 2 MB, and cymbal
 * never finds a ref longer than its cut anyway.
 */
function keptUpload(upload: SymbolSetUpload): SymbolSetUpload {
	return {
		...upload,
		chunk_id: truncateRef(upload.chunk_id),
		...(typeof upload.content_hash === "string"
			? { content_hash: chars(upload.content_hash, MAX_CONTENT_HASH_CHARS) }
			: {}),
	};
}

/**
 * A release's fields as they are kept: its version and project at most
 * `MAX_RELEASE_TEXT_CHARS`, and metadata past `MAX_RELEASE_METADATA_BYTES`
 * not kept, as cymbal puts neither on an exception (`ReleaseInfo`). PostHog
 * keeps all three whole, in Postgres, from bodies of 4 MiB here.
 */
function keptRelease<
	T extends { version?: string | null; project?: string | null; metadata?: unknown },
>(fields: T): T {
	const kept = { ...fields };
	if (typeof kept.version === "string") kept.version = chars(kept.version, MAX_RELEASE_TEXT_CHARS);
	if (typeof kept.project === "string") kept.project = chars(kept.project, MAX_RELEASE_TEXT_CHARS);
	if (
		kept.metadata !== undefined &&
		kept.metadata !== null &&
		new TextEncoder().encode(JSON.stringify(kept.metadata)).length > MAX_RELEASE_METADATA_BYTES
	)
		kept.metadata = null;
	return kept;
}
/** How long an upload URL lasts: `PRESIGNED_MULTIPLE_UPLOAD_TIMEOUT`. */
export const UPLOAD_URL_MS = 300_000;
/** `last_used` is written at most this often: `LAST_USED_UPLOAD_REFRESH_INTERVAL`. */
export const LAST_USED_REFRESH_MS = 12 * 3_600_000;
/** How long a stored failure stands before the set is fetched again. */
export const FAILURE_RETRY_MS = 24 * 3_600_000;
const MAX_REF_BYTES = 2048;

/** A ref cut to 2,048 bytes on a character boundary: `truncate_ref`. */
export function truncateRef(ref: string): string {
	const bytes = new TextEncoder().encode(ref);
	if (bytes.length <= MAX_REF_BYTES) return ref;
	let end = MAX_REF_BYTES;
	while (end > 0 && ((bytes[end] as number) & 0xc0) === 0x80) end--;
	return new TextDecoder().decode(bytes.subarray(0, end));
}

/** A row cymbal reads: data, or a failure, but not an unfinished upload. */
const usable = (row: StoredSymbolSet) => row.content_hash !== null || row.storage_key === null;

const stale = (row: StoredSymbolSet, now: number) =>
	row.last_used === null || now - row.last_used > LAST_USED_REFRESH_MS;

// ---------------------------------------------------------------------------
// Ingest: cymbal's saving layer and frame cache.

/**
 * The usable rows of these refs, by ref; one with data marked used, at most
 * every 12 hours: `SymbolSetRecord::load` and `set_last_used`.
 */
export function lookupSymbolSets(
	tables: SymbolTables,
	refs: readonly string[],
	now: number,
): Record<string, StoredSymbolSet> {
	const found: Record<string, StoredSymbolSet> = {};
	for (const ref of refs) {
		const row = tables.setByRef(truncateRef(ref));
		if (!row || !usable(row)) continue;
		if (row.storage_key !== null && stale(row, now)) {
			row.last_used = now;
			tables.putSet(row);
		}
		found[ref] = row;
	}
	return found;
}

/**
 * Bytes a fetch found, saved under the URL they came from, unless the ref
 * has data already: `save_data_if_missing`. Saved, the set's cached frames
 * go, as they were resolved without it.
 */
export function saveFetchedSymbolSet(
	tables: SymbolTables,
	ref: string,
	storageKey: string,
	contentHash: string,
	now: number,
): { saved: boolean; id?: string } {
	const key = truncateRef(ref);
	const existing = tables.setByRef(key);
	if (existing?.storage_key) return { saved: false };
	const id = existing?.id ?? uuidV7(now);
	tables.putSet({
		id,
		ref: key,
		storage_key: storageKey,
		content_hash: contentHash,
		failure_reason: null,
		release_id: existing?.release_id ?? null,
		created_at: existing?.created_at ?? now,
		last_used: now,
		upload_token: null,
		upload_expires: null,
		upload_length: null,
		download_token: null,
		download_expires: null,
	});
	for (const frame of tables.framesOfSet(id)) tables.deleteFrame(frame.raw_id, frame.part);
	return { saved: true, id };
}

/**
 * A failure kept for a ref, unless it has data, or the same failure was kept
 * in the last 12 hours: `save_failure`.
 */
export function saveSymbolSetFailure(
	tables: SymbolTables,
	ref: string,
	reason: string,
	now: number,
): void {
	const key = truncateRef(ref);
	const existing = tables.setByRef(key);
	if (existing?.storage_key) return;
	if (existing && existing.failure_reason === reason && !stale(existing, now)) return;
	tables.putSet({
		id: existing?.id ?? uuidV7(now),
		ref: key,
		storage_key: null,
		content_hash: null,
		failure_reason: reason,
		release_id: existing?.release_id ?? null,
		created_at: existing?.created_at ?? now,
		last_used: now,
		upload_token: null,
		upload_expires: null,
		upload_length: null,
		download_token: null,
		download_expires: null,
	});
}

/**
 * A set deleted, as the model's `delete()` deletes one: its unresolved frames
 * with it, its resolved ones kept and unlinked. Its storage key, for R2.
 */
export function deleteSymbolSet(tables: SymbolTables, id: string): string | null | undefined {
	const row = tables.set(id);
	if (!row) return undefined;
	for (const frame of tables.framesOfSet(id)) {
		if (frame.resolved) tables.putFrame({ ...frame, symbol_set_id: null });
		else tables.deleteFrame(frame.raw_id, frame.part);
	}
	tables.deleteSet(id);
	return row.storage_key;
}

/** How long a symbol set lasts unused: PostHog's cleanup's `days_old`. */
export const SYMBOL_SET_RETENTION_MS = 30 * 24 * 3_600_000;

/**
 * Symbol sets unused for 30 days deleted, or, never used, made 30 days ago:
 * PostHog's symbol set cleanup, at most `limit` at a time. Their storage keys,
 * for R2.
 */
export function sweepSymbolSets(tables: SymbolTables, now: number, limit: number): string[] {
	const cutoff = now - SYMBOL_SET_RETENTION_MS;
	const keys: string[] = [];
	const stale = tables
		.sets()
		.filter((row) => (row.last_used === null ? row.created_at < cutoff : row.last_used < cutoff))
		.slice(0, limit);
	for (const row of stale) {
		const key = deleteSymbolSet(tables, row.id);
		if (key) keys.push(key);
	}
	return keys;
}

/** Each raw frame's cached frames, by hash. */
export function framesFor(
	tables: SymbolTables,
	rawIds: readonly string[],
): Record<string, StoredFrame[]> {
	const found: Record<string, StoredFrame[]> = {};
	for (const rawId of rawIds) {
		const rows = tables.frames(rawId);
		if (rows.length > 0) found[rawId] = rows.sort((a, b) => a.part - b.part);
	}
	return found;
}

/** Frames kept, each part replacing what was there; a row keeps its id. */
export function saveFrames(tables: SymbolTables, rows: readonly StoredFrame[]): void {
	for (const row of rows) {
		const existing = tables.frames(row.raw_id).find((one) => one.part === row.part);
		tables.putFrame({ ...row, id: existing?.id ?? row.id });
	}
}

/** The releases a batch's events may report: by id, by `hash_id`, and bound to each ref's set. */
export function releasesFor(
	tables: SymbolTables,
	ask: { ids: readonly string[]; hashes: readonly string[]; refs: readonly string[] },
): {
	byId: Record<string, StoredRelease>;
	byHash: Record<string, StoredRelease>;
	byRef: Record<string, StoredRelease>;
} {
	const byId: Record<string, StoredRelease> = {};
	const byHash: Record<string, StoredRelease> = {};
	const byRef: Record<string, StoredRelease> = {};
	for (const id of new Set(ask.ids)) {
		const release = tables.release(id);
		if (release) byId[id] = release;
	}
	for (const hash of new Set(ask.hashes)) {
		const release = tables.releaseByHash(hash);
		if (release) byHash[hash] = release;
	}
	for (const ref of new Set(ask.refs)) {
		const set = tables.setByRef(truncateRef(ref));
		const release = set?.release_id ? tables.release(set.release_id) : null;
		if (release) byRef[ref] = release;
	}
	return { byId, byHash, byRef };
}

// ---------------------------------------------------------------------------
// Uploads: posthog-cli's contract.

export interface SymbolSetUpload {
	chunk_id: string;
	release_id?: string | null;
	content_hash?: string | null;
	content_length?: number | null;
}

/** An upload refused, with PostHog's code and words. */
export interface UploadRefusal {
	code:
		| "invalid_chunk_ids"
		| "invalid_release_id"
		| "file_too_large"
		| "release_id_mismatch"
		| "content_hash_mismatch"
		| "content_hash_required"
		| "symbol_set_not_found"
		| "file_not_found";
	detail: string;
}

class Refusal extends Error {
	readonly refusal: UploadRefusal;
	constructor(refusal: UploadRefusal) {
		super(refusal.detail);
		this.refusal = refusal;
	}
}

/** A UUID in its canonical form, as Python's `UUID` reads one; undefined for none. */
export function canonicalUuid(raw: string): string | undefined {
	const hex = raw
		.trim()
		.replace(/^urn:uuid:/iu, "")
		.replace(/^\{(.*)\}$/u, "$1")
		.replaceAll("-", "")
		.toLowerCase();
	if (!/^[0-9a-f]{32}$/u.test(hex)) return undefined;
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** `_validate_uploads`. */
function validateUploads(tables: SymbolTables, uploads: readonly SymbolSetUpload[]) {
	const counts = new Map<string, number>();
	for (const one of uploads) counts.set(one.chunk_id, (counts.get(one.chunk_id) ?? 0) + 1);
	const duplicates = [...counts]
		.filter(([, n]) => n > 1)
		.map(([id]) => id)
		.sort();
	if (duplicates.length > 0) {
		throw new Refusal({
			code: "invalid_chunk_ids",
			detail: `Duplicate chunk IDs provided: ${duplicates.join(", ")}`,
		});
	}
	const releaseIds = [
		...new Set(uploads.flatMap((one) => (one.release_id ? [one.release_id] : []))),
	];
	const malformed = releaseIds.filter((id) => !canonicalUuid(id)).sort();
	if (malformed.length > 0) {
		throw new Refusal({
			code: "invalid_release_id",
			detail: `Invalid release ID provided: ${malformed.join(", ")}`,
		});
	}
	for (const id of releaseIds) {
		if (!tables.release(canonicalUuid(id) as string)) {
			throw new Refusal({
				code: "invalid_release_id",
				detail: `Unknown release ID provided: ${id}`,
			});
		}
	}
	const oversized = uploads
		.filter((one) => one.content_length != null && one.content_length > MAX_UPLOAD_BYTES)
		.map((one) => one.chunk_id)
		.sort();
	if (oversized.length > 0) {
		throw new Refusal({
			code: "file_too_large",
			detail: `Symbol sets larger than 100MB cannot be uploaded: ${oversized.join(", ")}`,
		});
	}
}

/** `_binds_release`: whether the upload binds a release to a set that has none. */
function bindsRelease(existing: StoredSymbolSet, upload: SymbolSetUpload): boolean {
	if (!upload.release_id) return false;
	if (existing.release_id === null) return true;
	if (existing.release_id !== canonicalUuid(upload.release_id)) {
		throw new Refusal({
			code: "release_id_mismatch",
			detail: `Symbol set ${existing.ref} already has a release ID`,
		});
	}
	return false;
}

/** `_needs_upload`. */
function needsUpload(
	existing: StoredSymbolSet,
	upload: SymbolSetUpload,
	force: boolean,
	skipOnConflict: boolean,
): boolean {
	const hash = upload.content_hash ?? null;
	if (hash === null) {
		if (existing.content_hash !== null) {
			throw new Refusal({
				code: "content_hash_required",
				detail: `Symbol set ${existing.ref} already has content; provide a content_hash to update it.`,
			});
		}
		return true;
	}
	if (existing.content_hash === null) return true;
	if (existing.content_hash === hash) return false;
	if (force) return true;
	if (skipOnConflict) return false;
	throw new Refusal({
		code: "content_hash_mismatch",
		detail: `Symbol set ${existing.ref} already exists with different content.`,
	});
}

/** `refresh_last_used`: every named set marked used, at most every 12 hours. */
function refreshLastUsed(tables: SymbolTables, chunkIds: readonly string[], now: number) {
	for (const ref of chunkIds) {
		const row = tables.setByRef(ref);
		if (row && stale(row, now)) tables.putSet({ ...row, last_used: now });
	}
}

/**
 * Which chunks still need `bulk_start_upload`: `bulk_check_symbol_sets`.
 * Nothing is made; the unchanged are marked used.
 */
export function checkUploads(
	tables: SymbolTables,
	given: readonly SymbolSetUpload[],
	force: boolean,
	skipOnConflict: boolean,
	now: number,
): { chunk_ids_to_upload: string[] } | UploadRefusal {
	const uploads = given.map(keptUpload);
	try {
		validateUploads(tables, uploads);
		const toUpload: string[] = [];
		const unchanged: string[] = [];
		for (const upload of uploads) {
			const existing = tables.setByRef(upload.chunk_id);
			if (!existing) {
				toUpload.push(upload.chunk_id);
				continue;
			}
			const binds = bindsRelease(existing, upload);
			const needs = needsUpload(existing, upload, force, skipOnConflict);
			if (binds || needs) toUpload.push(upload.chunk_id);
			else unchanged.push(upload.chunk_id);
		}
		refreshLastUsed(tables, unchanged, now);
		return { chunk_ids_to_upload: toUpload };
	} catch (error) {
		if (error instanceof Refusal) return error.refusal;
		throw error;
	}
}

/** What a started upload is given: its set, where its bytes go, and the upload URL's secret. */
export interface StartedUpload {
	symbol_set_id: string;
	storage_key: string;
	content_length: number | null;
}

/**
 * Rows for the chunks to upload, each a fresh storage key and an upload
 * secret (its hash kept): `bulk_create_symbol_sets`. Unchanged chunks get
 * nothing; every named chunk is marked used.
 */
export function startUploads(
	tables: SymbolTables,
	given: readonly SymbolSetUpload[],
	force: boolean,
	skipOnConflict: boolean,
	now: number,
	mint: () => { storageKey: string; tokenHash: string },
): Record<string, StartedUpload & { token_hash: string }> | UploadRefusal {
	const uploads = given.map(keptUpload);
	try {
		validateUploads(tables, uploads);
		const started: Record<string, StartedUpload & { token_hash: string }> = {};
		const issue = (row: StoredSymbolSet, upload: SymbolSetUpload): StoredSymbolSet => {
			const { storageKey, tokenHash } = mint();
			started[upload.chunk_id] = {
				symbol_set_id: row.id,
				storage_key: storageKey,
				content_length: upload.content_length ?? null,
				token_hash: tokenHash,
			};
			return {
				...row,
				storage_key: storageKey,
				// Stored once `bulk_finish_upload` finds the file.
				content_hash: null,
				upload_token: tokenHash,
				upload_expires: now + UPLOAD_URL_MS,
				upload_length: upload.content_length ?? null,
			};
		};
		const writes: StoredSymbolSet[] = [];
		for (const upload of uploads) {
			const existing = tables.setByRef(upload.chunk_id);
			if (!existing) {
				writes.push(
					issue(
						{
							id: uuidV7(now),
							ref: upload.chunk_id,
							storage_key: null,
							content_hash: null,
							failure_reason: null,
							release_id: upload.release_id ? (canonicalUuid(upload.release_id) ?? null) : null,
							created_at: now,
							last_used: null,
							upload_token: null,
							upload_expires: null,
							upload_length: null,
							download_token: null,
							download_expires: null,
						},
						upload,
					),
				);
				continue;
			}
			let row = existing;
			let dirty = false;
			if (bindsRelease(existing, upload)) {
				row = { ...row, release_id: canonicalUuid(upload.release_id as string) ?? null };
				dirty = true;
			}
			if (needsUpload(existing, upload, force, skipOnConflict)) {
				row = issue(row, upload);
				dirty = true;
			}
			if (dirty) writes.push(row);
		}
		for (const row of writes) tables.putSet(row);
		refreshLastUsed(
			tables,
			uploads.map((one) => one.chunk_id),
			now,
		);
		return started;
	} catch (error) {
		if (error instanceof Refusal) return error.refusal;
		throw error;
	}
}

/** Where an upload URL's PUT goes, if its secret is the set's and has not lapsed. */
export function uploadTarget(
	tables: SymbolTables,
	id: string,
	tokenHash: string,
	now: number,
): { storage_key: string; content_length: number | null } | null {
	const row = tables.set(id);
	if (
		!row?.storage_key ||
		row.content_hash !== null ||
		row.upload_token !== tokenHash ||
		row.upload_expires === null ||
		row.upload_expires < now
	) {
		return null;
	}
	return { storage_key: row.storage_key, content_length: row.upload_length };
}

/** How long a download URL lasts: PostHog's presigned GET's hour. */
export const DOWNLOAD_URL_MS = 3_600_000;

/** A download URL's secret kept for a set: its storage key, null without a file, undefined without a set. */
export function mintDownload(
	tables: SymbolTables,
	id: string,
	tokenHash: string,
	now: number,
): string | null | undefined {
	const row = tables.set(id);
	if (!row) return undefined;
	if (!row.storage_key) return null;
	tables.putSet({ ...row, download_token: tokenHash, download_expires: now + DOWNLOAD_URL_MS });
	return row.storage_key;
}

/** Where a download URL's GET reads, if its secret is the set's and has not lapsed. */
export function downloadTarget(
	tables: SymbolTables,
	id: string,
	tokenHash: string,
	now: number,
): string | null {
	const row = tables.set(id);
	if (
		!row?.storage_key ||
		row.download_token !== tokenHash ||
		row.download_expires === null ||
		row.download_expires < now
	) {
		return null;
	}
	return row.storage_key;
}

/**
 * Uploads finished, each set given its hash once its file is found, none if
 * any is missing; a file empty or past 100 MiB deletes its set:
 * `bulk_finish_upload`. `sizes` is each set's file size from R2, null for none.
 */
export function finishUploads(
	tables: SymbolTables,
	hashes: Readonly<Record<string, string>>,
	sizes: Readonly<Record<string, number | null>>,
): { deleted?: string | null } | (UploadRefusal & { deleted?: string | null }) {
	const ids = Object.keys(hashes);
	const missing = ids.filter((id) => !tables.set(id)).sort();
	if (missing.length > 0) {
		return {
			code: "symbol_set_not_found",
			detail: `Unknown symbol set IDs: ${missing.join(", ")}`,
		};
	}
	const rows = ids.map((id) => tables.set(id) as StoredSymbolSet);
	for (const row of rows) {
		const size = row.storage_key === null ? null : (sizes[row.id] ?? null);
		if (size === null) {
			return { code: "file_not_found", detail: "No file has been uploaded for the symbol set." };
		}
		if (size === 0 || size > MAX_UPLOAD_BYTES) {
			const key = deleteSymbolSet(tables, row.id);
			return {
				code: "file_too_large",
				detail: "The uploaded symbol set file was too large.",
				deleted: key ?? null,
			};
		}
	}
	for (const row of rows) {
		tables.putSet({
			...row,
			content_hash: chars(hashes[row.id] as string, MAX_CONTENT_HASH_CHARS),
			upload_token: null,
			upload_expires: null,
		});
	}
	return {};
}

// ---------------------------------------------------------------------------
// Releases: `logic/__init__.py`.

export class ReleaseHashInUse extends Error {
	readonly hashId: string;
	constructor(hashId: string) {
		super(hashId);
		this.hashId = hashId;
	}
}

/** A git remote URL without credentials, query or fragment: `_sanitize_release_remote_url`. */
export function sanitizeRemoteUrl(remote: string): string {
	const query = remote.indexOf("?");
	const fragment = remote.indexOf("#");
	const ends = [query, fragment].filter((p) => p >= 0);
	const end = ends.length > 0 ? Math.min(...ends) : remote.length;
	let authorityStart: number;
	if (remote.startsWith("//")) authorityStart = 2;
	else {
		const scheme = remote.slice(0, end).indexOf("://");
		if (scheme < 0) return remote.slice(0, end);
		authorityStart = scheme + 3;
	}
	let authorityEnd = remote.indexOf("/", authorityStart);
	if (authorityEnd < 0 || authorityEnd >= end) authorityEnd = end;
	const credentialsEnd = remote.slice(authorityStart, authorityEnd).lastIndexOf("@");
	if (credentialsEnd < 0) return remote.slice(0, end);
	return remote.slice(0, authorityStart) + remote.slice(authorityStart + credentialsEnd + 1, end);
}

/** `sanitize_release_metadata`. */
export function sanitizeReleaseMetadata(metadata: unknown): unknown {
	if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) return metadata;
	const git = (metadata as Record<string, unknown>).git;
	if (typeof git !== "object" || git === null || Array.isArray(git)) return metadata;
	const remote = (git as Record<string, unknown>).remote_url;
	if (typeof remote !== "string") return metadata;
	const sanitized = sanitizeRemoteUrl(remote);
	if (sanitized === remote) return metadata;
	return { ...metadata, git: { ...git, remote_url: sanitized } };
}

/** `create_release`: a hash already used is refused. */
export function createRelease(
	tables: SymbolTables,
	fields: { version: string; project: string; hash_id?: string | null; metadata?: unknown },
	now: number,
): StoredRelease {
	const id = uuidV7(now);
	const hashId = fields.hash_id || id;
	if (tables.releaseByHash(hashId)) throw new ReleaseHashInUse(hashId);
	const kept = keptRelease({
		...fields,
		metadata: sanitizeReleaseMetadata(fields.metadata ?? null),
	});
	const release: StoredRelease = {
		id,
		hash_id: hashId,
		version: kept.version,
		project: kept.project,
		metadata: kept.metadata,
		created_at: now,
	};
	tables.putRelease(release);
	return release;
}

/**
 * `update_release`: only what is sent and truthy changes, as it is kept
 * (`keptRelease`); metadata too large to keep changes nothing.
 */
export function updateRelease(
	tables: SymbolTables,
	id: string,
	given: {
		version?: string | null;
		project?: string | null;
		hash_id?: string | null;
		metadata?: unknown;
	},
): StoredRelease | null {
	const fields = keptRelease(given);
	const release = tables.release(id);
	if (!release) return null;
	const next = { ...release };
	if (
		fields.metadata &&
		(typeof fields.metadata !== "object" || Object.keys(fields.metadata).length > 0)
	) {
		next.metadata = sanitizeReleaseMetadata(fields.metadata);
	}
	if (fields.version) next.version = fields.version;
	if (fields.project) next.project = fields.project;
	if (fields.hash_id && fields.hash_id !== release.hash_id) {
		if (tables.releaseByHash(fields.hash_id)) throw new ReleaseHashInUse(fields.hash_id);
		next.hash_id = fields.hash_id;
	}
	tables.putRelease(next);
	return next;
}

/** `delete_release`: its symbol sets go with it, as the foreign key cascades. The sets' storage keys. */
export function deleteRelease(tables: SymbolTables, id: string): string[] | null {
	if (!tables.release(id)) return null;
	const keys: string[] = [];
	for (const row of tables.sets().filter((one) => one.release_id === id)) {
		const key = deleteSymbolSet(tables, row.id);
		if (key) keys.push(key);
	}
	tables.deleteRelease(id);
	return keys;
}

// ---------------------------------------------------------------------------
// In SQLite, in the project's issues object.

export const SYMBOL_SCHEMA = `
CREATE TABLE IF NOT EXISTS symbol_sets (
	id TEXT PRIMARY KEY,
	ref TEXT NOT NULL UNIQUE,
	storage_key TEXT,
	content_hash TEXT,
	failure_reason TEXT,
	release_id TEXT,
	created_at INTEGER NOT NULL,
	last_used INTEGER,
	upload_token TEXT,
	upload_expires INTEGER,
	upload_length INTEGER,
	download_token TEXT,
	download_expires INTEGER
);
CREATE INDEX IF NOT EXISTS symbol_sets_release ON symbol_sets (release_id);
CREATE TABLE IF NOT EXISTS releases (
	id TEXT PRIMARY KEY,
	hash_id TEXT NOT NULL UNIQUE,
	version TEXT NOT NULL,
	project TEXT NOT NULL,
	metadata TEXT,
	created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS stack_frames (
	raw_id TEXT NOT NULL,
	part INTEGER NOT NULL,
	id TEXT NOT NULL,
	contents TEXT NOT NULL,
	resolved INTEGER NOT NULL,
	context TEXT,
	symbol_set_id TEXT,
	created_at INTEGER NOT NULL,
	PRIMARY KEY (raw_id, part)
);
CREATE INDEX IF NOT EXISTS stack_frames_set ON stack_frames (symbol_set_id);
`;

type ReleaseRow = Omit<StoredRelease, "metadata"> & { metadata: string | null };
type FrameRow = {
	raw_id: string;
	part: number;
	id: string;
	contents: string;
	resolved: number;
	context: string | null;
	symbol_set_id: string | null;
	created_at: number;
};
type SetRow = StoredSymbolSet;

const releaseOf = (row: ReleaseRow): StoredRelease => ({
	...row,
	metadata: row.metadata === null ? null : JSON.parse(row.metadata),
});

const frameOf = (row: FrameRow): StoredFrame => ({
	id: row.id,
	raw_id: row.raw_id,
	part: row.part,
	contents: JSON.parse(row.contents) as Frame,
	resolved: row.resolved === 1,
	context: row.context === null ? null : (JSON.parse(row.context) as Context),
	symbol_set_id: row.symbol_set_id,
	created_at: row.created_at,
});

export class SqlSymbolTables implements SymbolTables {
	private readonly sql: SqlStorage;
	constructor(sql: SqlStorage) {
		this.sql = sql;
	}

	set(id: string) {
		return this.sql.exec<SetRow>("SELECT * FROM symbol_sets WHERE id = ?", id).toArray()[0] ?? null;
	}
	setByRef(ref: string) {
		return (
			this.sql.exec<SetRow>("SELECT * FROM symbol_sets WHERE ref = ?", ref).toArray()[0] ?? null
		);
	}
	putSet(row: StoredSymbolSet) {
		this.sql.exec(
			`INSERT INTO symbol_sets (id, ref, storage_key, content_hash, failure_reason, release_id,
			   created_at, last_used, upload_token, upload_expires, upload_length, download_token,
			   download_expires)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT (id) DO UPDATE SET ref = excluded.ref, storage_key = excluded.storage_key,
			   content_hash = excluded.content_hash, failure_reason = excluded.failure_reason,
			   release_id = excluded.release_id, last_used = excluded.last_used,
			   upload_token = excluded.upload_token, upload_expires = excluded.upload_expires,
			   upload_length = excluded.upload_length, download_token = excluded.download_token,
			   download_expires = excluded.download_expires`,
			row.id,
			row.ref,
			row.storage_key,
			row.content_hash,
			row.failure_reason,
			row.release_id,
			row.created_at,
			row.last_used,
			row.upload_token,
			row.upload_expires,
			row.upload_length,
			row.download_token,
			row.download_expires,
		);
	}
	deleteSet(id: string) {
		this.sql.exec("DELETE FROM symbol_sets WHERE id = ?", id);
	}
	sets() {
		return this.sql.exec<SetRow>("SELECT * FROM symbol_sets").toArray();
	}
	release(id: string) {
		const row = this.sql.exec<ReleaseRow>("SELECT * FROM releases WHERE id = ?", id).toArray()[0];
		return row ? releaseOf(row) : null;
	}
	releaseByHash(hashId: string) {
		const row = this.sql
			.exec<ReleaseRow>("SELECT * FROM releases WHERE hash_id = ?", hashId)
			.toArray()[0];
		return row ? releaseOf(row) : null;
	}
	putRelease(row: StoredRelease) {
		this.sql.exec(
			`INSERT INTO releases (id, hash_id, version, project, metadata, created_at) VALUES (?, ?, ?, ?, ?, ?)
			 ON CONFLICT (id) DO UPDATE SET hash_id = excluded.hash_id, version = excluded.version,
			   project = excluded.project, metadata = excluded.metadata`,
			row.id,
			row.hash_id,
			row.version,
			row.project,
			row.metadata === null ? null : JSON.stringify(row.metadata),
			row.created_at,
		);
	}
	deleteRelease(id: string) {
		this.sql.exec("DELETE FROM releases WHERE id = ?", id);
	}
	releases() {
		return this.sql.exec<ReleaseRow>("SELECT * FROM releases").toArray().map(releaseOf);
	}
	frames(rawId: string) {
		return this.sql
			.exec<FrameRow>("SELECT * FROM stack_frames WHERE raw_id = ?", rawId)
			.toArray()
			.map(frameOf);
	}
	framesOfSet(symbolSetId: string) {
		return this.sql
			.exec<FrameRow>("SELECT * FROM stack_frames WHERE symbol_set_id = ?", symbolSetId)
			.toArray()
			.map(frameOf);
	}
	allFrames(limit: number) {
		return this.sql
			.exec<FrameRow>("SELECT * FROM stack_frames ORDER BY created_at DESC LIMIT ?", limit)
			.toArray()
			.map(frameOf);
	}
	putFrame(row: StoredFrame) {
		this.sql.exec(
			`INSERT INTO stack_frames (raw_id, part, id, contents, resolved, context, symbol_set_id, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT (raw_id, part) DO UPDATE SET id = excluded.id, contents = excluded.contents,
			   resolved = excluded.resolved, context = excluded.context,
			   symbol_set_id = excluded.symbol_set_id, created_at = excluded.created_at`,
			row.raw_id,
			row.part,
			row.id,
			JSON.stringify(row.contents),
			row.resolved ? 1 : 0,
			row.context === null ? null : JSON.stringify(row.context),
			row.symbol_set_id,
			row.created_at,
		);
	}
	deleteFrame(rawId: string, part: number) {
		this.sql.exec("DELETE FROM stack_frames WHERE raw_id = ? AND part = ?", rawId, part);
	}
}

// ---------------------------------------------------------------------------
// In memory, for tests that do not need workerd.

export class MapSymbolTables implements SymbolTables {
	readonly setRows = new Map<string, StoredSymbolSet>();
	readonly releaseRows = new Map<string, StoredRelease>();
	readonly frameRows = new Map<string, StoredFrame>();

	set(id: string) {
		const row = this.setRows.get(id);
		return row ? { ...row } : null;
	}
	setByRef(ref: string) {
		for (const row of this.setRows.values()) if (row.ref === ref) return { ...row };
		return null;
	}
	putSet(row: StoredSymbolSet) {
		this.setRows.set(row.id, { ...row });
	}
	deleteSet(id: string) {
		this.setRows.delete(id);
	}
	sets() {
		return [...this.setRows.values()].map((row) => ({ ...row }));
	}
	release(id: string) {
		const row = this.releaseRows.get(id);
		return row ? structuredClone(row) : null;
	}
	releaseByHash(hashId: string) {
		for (const row of this.releaseRows.values())
			if (row.hash_id === hashId) return structuredClone(row);
		return null;
	}
	putRelease(row: StoredRelease) {
		this.releaseRows.set(row.id, structuredClone(row));
	}
	deleteRelease(id: string) {
		this.releaseRows.delete(id);
	}
	releases() {
		return [...this.releaseRows.values()].map((row) => structuredClone(row));
	}
	frames(rawId: string) {
		return [...this.frameRows.values()]
			.filter((row) => row.raw_id === rawId)
			.map((row) => structuredClone(row));
	}
	framesOfSet(symbolSetId: string) {
		return [...this.frameRows.values()]
			.filter((row) => row.symbol_set_id === symbolSetId)
			.map((row) => structuredClone(row));
	}
	allFrames(limit: number) {
		return [...this.frameRows.values()]
			.sort((a, b) => b.created_at - a.created_at)
			.slice(0, limit)
			.map((row) => structuredClone(row));
	}
	putFrame(row: StoredFrame) {
		this.frameRows.set(`${row.raw_id}/${row.part}`, structuredClone(row));
	}
	deleteFrame(rawId: string, part: number) {
		this.frameRows.delete(`${rawId}/${part}`);
	}
}
