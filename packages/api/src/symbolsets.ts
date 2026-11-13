/**
 * Error tracking's symbol sets, releases and resolved frames (API.md
 * §5.22): posthog-cli's upload contract, as PostHog's API keeps it
 * (`products/error_tracking/backend/presentation/views/{symbol_sets,releases,
 * stack_frames}.py` and `logic/symbol_sets.py` at `6e7cc9f`), with the bytes
 * in R2. PostHog hands the CLI presigned S3 URLs; here the Worker is the
 * upload URL and the download URL, each with a secret of its own that lasts
 * as long as PostHog's: five minutes to upload, an hour to download.
 */

import {
	canonicalUuid,
	type IssueStore,
	MAX_UPLOAD_BYTES,
	type StoredFrame,
	type StoredRelease,
	type StoredSymbolSet,
	type SymbolSetUpload,
	type UploadRefusal,
	uuidV7,
} from "@plovent/error-tracking";
import { noteBody } from "./apicalls.ts";
import { ApiError, invalid, json, notConfigured, notFound, tooLarge } from "./errors.ts";
import { iso } from "./time.ts";

/** What a handler here reads of the request. */
export interface SymbolAsked {
	request: Request;
	url: URL;
	id: string;
	options: { issues?: IssueStore; symbolSets?: R2Bucket };
	now: () => number;
	/** The project, which the URLs it gives name, where the deployment has several (API.md §3.2). */
	project?: { id: string } | null;
}

/** A URL of this deployment's for a symbol set, its project named where it has several. */
function urlFor(a: SymbolAsked, path: string, token: string): URL {
	const url = new URL(path, a.url.origin);
	if (a.project) url.searchParams.set("project", a.project.id);
	url.searchParams.set("token", token);
	return url;
}

/** posthog-cli's batches are larger than a question: 1,000 sets a check. */
const MAX_BODY_BYTES = 4 * 1024 * 1024;

/** `bulk_check_upload`'s cap: `BULK_CHECK_UPLOAD_MAX_SYMBOL_SETS`. */
const MAX_CHECKED = 1000;

const MAX_HASH_ID_LENGTH = 128;

const storeOf = (a: SymbolAsked): IssueStore => {
	if (!a.options.issues) {
		throw notConfigured(
			"error tracking needs the ISSUES Durable Object, which this deployment has not bound",
		);
	}
	return a.options.issues;
};

const bucketOf = (a: SymbolAsked): R2Bucket => {
	if (!a.options.symbolSets) {
		throw notConfigured(
			"symbol sets need the SYMBOL_SETS R2 bucket, which this deployment has not bound",
		);
	}
	return a.options.symbolSets;
};

async function readJson(request: Request): Promise<unknown> {
	const text = await request.text();
	if (text.length > MAX_BODY_BYTES) throw tooLarge(MAX_BODY_BYTES);
	if (text.trim() === "") return {};
	let body: unknown;
	try {
		body = JSON.parse(text) as unknown;
	} catch {
		throw invalid("invalid_json", "the body is not JSON");
	}
	noteBody(request, body);
	return body;
}

const objectBody = (body: unknown): Record<string, unknown> => {
	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		throw invalid("invalid_input", "the body must be a JSON object");
	}
	return body as Record<string, unknown>;
};

/** An upload refused, as PostHog's 400 with its code. */
const refusal = (r: UploadRefusal) => invalid(r.code, r.detail);

async function sha256Hex(text: string): Promise<string> {
	const digest = new Uint8Array(
		await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
	);
	return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

function secret(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------------------------------------------------------------------------
// As PostHog's serializers write them.

export function releaseJson(release: StoredRelease) {
	return {
		id: release.id,
		hash_id: release.hash_id,
		created_at: iso(release.created_at),
		metadata: release.metadata ?? null,
		version: release.version,
		project: release.project,
	};
}

export function symbolSetJson(row: StoredSymbolSet, release: StoredRelease | null) {
	return {
		id: row.id,
		ref: row.ref,
		created_at: iso(row.created_at),
		last_used: row.last_used === null ? null : iso(row.last_used),
		failure_reason: row.failure_reason,
		has_uploaded_file: row.storage_key !== null,
		release: release ? releaseJson(release) : null,
	};
}

function frameJson(row: StoredFrame, set: StoredSymbolSet | null, release: StoredRelease | null) {
	return {
		id: row.id,
		raw_id: `${row.raw_id}/${row.part}`,
		created_at: iso(row.created_at),
		contents: row.contents,
		resolved: row.resolved,
		context: row.context,
		symbol_set_ref: set?.ref ?? null,
		release: release ? releaseJson(release) : null,
	};
}

/** DRF's `LimitOffsetPagination`: a page, and the links either side. */
function paginate<T>(a: SymbolAsked, rows: readonly T[], maxLimit: number) {
	const rawLimit = a.url.searchParams.get("limit");
	const rawOffset = a.url.searchParams.get("offset");
	const parsedLimit = rawLimit === null ? 100 : Number(rawLimit);
	const limit =
		Number.isInteger(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, maxLimit) : 100;
	const parsedOffset = rawOffset === null ? 0 : Number(rawOffset);
	const offset = Number.isInteger(parsedOffset) && parsedOffset > 0 ? parsedOffset : 0;
	const link = (at: number | null) => {
		const url = new URL(a.url.href);
		url.searchParams.set("limit", String(limit));
		if (at === null || at <= 0) url.searchParams.delete("offset");
		else url.searchParams.set("offset", String(at));
		return url.href;
	};
	return {
		count: rows.length,
		next: offset + limit < rows.length ? link(offset + limit) : null,
		previous: offset > 0 ? link(offset - limit) : null,
		results: rows.slice(offset, offset + limit),
	};
}

const notAChoice = (value: string, attr: string) =>
	invalid("invalid_choice", `"${value}" is not a valid choice.`, attr);

async function releasesById(store: IssueStore): Promise<Map<string, StoredRelease>> {
	return new Map((await store.releases()).map((release) => [release.id, release]));
}

// ---------------------------------------------------------------------------
// Symbol sets.

const ORDERINGS: Record<string, (a: StoredSymbolSet, b: StoredSymbolSet) => number> = {
	created_at: (a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
	"-created_at": (a, b) => b.created_at - a.created_at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
	last_used: (a, b) =>
		nullsLast(a.last_used, b.last_used) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
	"-last_used": (a, b) =>
		nullsFirstDescending(a.last_used, b.last_used) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
	ref: (a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0),
	"-ref": (a, b) => (a.ref < b.ref ? 1 : a.ref > b.ref ? -1 : 0),
};

/** Postgres orders NULL last ascending, first descending. */
function nullsLast(a: number | null, b: number | null): number {
	if (a === b) return 0;
	if (a === null) return 1;
	if (b === null) return -1;
	return a - b;
}

function nullsFirstDescending(a: number | null, b: number | null): number {
	if (a === b) return 0;
	if (a === null) return -1;
	if (b === null) return 1;
	return b - a;
}

/** `GET symbol_sets`: `ref`, `search`, `status`, `order_by`, and a page. */
export async function listSymbolSets(a: SymbolAsked): Promise<Response> {
	const store = storeOf(a);
	const params = a.url.searchParams;
	const status = params.get("status") ?? "all";
	if (!["all", "valid", "invalid"].includes(status)) throw notAChoice(status, "status");
	const orderBy = params.get("order_by");
	if (orderBy !== null && !(orderBy in ORDERINGS)) throw notAChoice(orderBy, "order_by");
	const ref = params.get("ref");
	const search = params.get("search")?.toLowerCase();
	const releases = await releasesById(store);
	const releaseMatches = (row: StoredSymbolSet) => {
		const release = row.release_id ? releases.get(row.release_id) : undefined;
		if (!release || search === undefined) return false;
		const commit = (release.metadata as { git?: { commit_id?: unknown } } | null)?.git?.commit_id;
		return (
			release.version.toLowerCase().includes(search) ||
			release.project.toLowerCase().includes(search) ||
			(typeof commit === "string" && commit.toLowerCase().includes(search))
		);
	};
	const rows = (await store.symbolSets())
		.filter((row) => !ref || row.ref === ref)
		.filter(
			(row) =>
				search === undefined ||
				search === "" ||
				row.ref.toLowerCase().includes(search) ||
				releaseMatches(row),
		)
		.filter((row) =>
			status === "valid"
				? row.storage_key !== null
				: status === "invalid"
					? row.storage_key === null
					: true,
		)
		.sort(ORDERINGS[orderBy ?? "-created_at"]);
	const page = paginate(a, rows, 100);
	return json({
		...page,
		results: page.results.map((row) =>
			symbolSetJson(row, row.release_id ? (releases.get(row.release_id) ?? null) : null),
		),
	});
}

const noSymbolSet = (id: string) => notFound(`there is no symbol set with the id ${id}`);

async function setAt(a: SymbolAsked): Promise<StoredSymbolSet> {
	const id = canonicalUuid(a.id);
	const row = id ? await storeOf(a).symbolSet(id) : null;
	if (!row) throw noSymbolSet(a.id);
	return row;
}

/** `GET symbol_sets/{id}`; a `PUT` or `PATCH` answers it unchanged, as PostHog's read-only serializer does. */
export async function symbolSet(a: SymbolAsked): Promise<Response> {
	const row = await setAt(a);
	const release = row.release_id ? await storeOf(a).release(row.release_id) : null;
	return json(symbolSetJson(row, release));
}

/** `DELETE symbol_sets/{id}`: its file with it. */
export async function deleteSymbolSet(a: SymbolAsked): Promise<Response> {
	const id = canonicalUuid(a.id);
	const key = id ? await storeOf(a).deleteSymbolSet(id) : undefined;
	if (key === undefined) throw noSymbolSet(a.id);
	if (key !== null && a.options.symbolSets) await a.options.symbolSets.delete(key);
	return new Response(null, { status: 204 });
}

/** `POST symbol_sets/bulk_delete`. */
export async function bulkDeleteSymbolSets(a: SymbolAsked): Promise<Response> {
	const body = objectBody(await readJson(a.request));
	const ids = body.ids;
	if (ids === undefined || ids === null || (Array.isArray(ids) && ids.length === 0) || ids === "") {
		throw invalid("required", "ids is required", "ids");
	}
	if (!Array.isArray(ids)) throw invalid("invalid_input", "ids must be a list", "ids");
	const store = storeOf(a);
	let deleted = 0;
	for (const raw of ids) {
		const id = typeof raw === "string" ? canonicalUuid(raw) : undefined;
		if (!id) continue;
		const key = await store.deleteSymbolSet(id);
		if (key === undefined) continue;
		deleted++;
		if (key !== null && a.options.symbolSets) await a.options.symbolSets.delete(key);
	}
	return json({ deleted });
}

/** `GET symbol_sets/{id}/download`: a URL for its file, an hour long. */
export async function downloadSymbolSet(a: SymbolAsked): Promise<Response> {
	const row = await setAt(a);
	const token = secret();
	const key = await storeOf(a).mintDownload(row.id, await sha256Hex(token), a.now());
	if (!key) return json({ detail: "Symbol set has no uploaded file." }, 404);
	const url = urlFor(a, `/v0/error_tracking/symbol_sets/${row.id}/file`, token);
	return json({ url: url.href });
}

/** `GET symbol_sets/{id}/file?token=`: the file, for the URL `download` gave. */
export async function symbolSetFile(a: SymbolAsked): Promise<Response> {
	const id = canonicalUuid(a.id);
	const token = a.url.searchParams.get("token") ?? "";
	const key = id ? await storeOf(a).downloadTarget(id, await sha256Hex(token), a.now()) : null;
	if (!key) throw expired("download");
	const object = await bucketOf(a).get(key);
	if (!object) throw notFound("the symbol set's file is gone");
	return new Response(object.body, {
		headers: { "content-type": "application/octet-stream", "content-length": String(object.size) },
	});
}

const expired = (what: "upload" | "download") =>
	new ApiError(403, {
		type: "permission_denied",
		code: "url_expired",
		detail: `this ${what} URL is wrong or has expired: ask for another`,
	});

/** A symbol set entry as PostHog's `ErrorTrackingSymbolSetUploadSerializer` reads it. */
function uploadsOf(body: Record<string, unknown>, required: boolean): SymbolSetUpload[] {
	const raw = body.symbol_sets;
	if (raw === undefined || raw === null) {
		if (required) throw invalid("required", "This field is required.", "symbol_sets");
		return [];
	}
	if (!Array.isArray(raw)) {
		throw invalid(
			"not_a_list",
			`Expected a list of items but got type "${typeof raw}".`,
			"symbol_sets",
		);
	}
	return raw.map((entry, i) => {
		const at = `symbol_sets[${i}]`;
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
			throw invalid("invalid", "Invalid data. Expected a dictionary.", at);
		}
		const { chunk_id, release_id, content_hash, content_length } = entry as Record<string, unknown>;
		if (chunk_id === undefined || chunk_id === null) {
			throw invalid("required", "This field is required.", `${at}.chunk_id`);
		}
		if (typeof chunk_id !== "string" || chunk_id.trim() === "") {
			throw invalid("blank", "This field may not be blank.", `${at}.chunk_id`);
		}
		const text = (value: unknown, name: string) => {
			if (value === undefined || value === null) return null;
			if (typeof value !== "string" && typeof value !== "number") {
				throw invalid("invalid", "Not a valid string.", `${at}.${name}`);
			}
			return String(value);
		};
		let length: number | null = null;
		if (content_length !== undefined && content_length !== null) {
			const n = typeof content_length === "string" ? Number(content_length) : content_length;
			if (typeof n !== "number" || !Number.isInteger(n)) {
				throw invalid("invalid", "A valid integer is required.", `${at}.content_length`);
			}
			if (n < 0) {
				throw invalid(
					"min_value",
					"Ensure this value is greater than or equal to 0.",
					`${at}.content_length`,
				);
			}
			length = n;
		}
		return {
			chunk_id: chunk_id.trim(),
			release_id: text(release_id, "release_id"),
			content_hash: text(content_hash, "content_hash"),
			content_length: length,
		};
	});
}

function conflictFlags(body: Record<string, unknown>): { force: boolean; skip: boolean } {
	const flag = (name: string) => {
		const value = body[name];
		if (value === undefined || value === null) return false;
		if (typeof value !== "boolean") throw invalid("invalid", "Must be a valid boolean.", name);
		return value;
	};
	const force = flag("force");
	const skip = flag("skip_on_conflict");
	if (force && skip) {
		throw invalid("invalid_conflict_handling", "Use either force or skip_on_conflict, not both.");
	}
	return { force, skip };
}

/** `POST symbol_sets/bulk_check_upload`. */
export async function bulkCheckUpload(a: SymbolAsked): Promise<Response> {
	const body = objectBody(await readJson(a.request));
	const uploads = uploadsOf(body, true);
	if (uploads.length > MAX_CHECKED) {
		throw invalid(
			"max_length",
			`Ensure this field has no more than ${MAX_CHECKED} elements.`,
			"symbol_sets",
		);
	}
	const { force, skip } = conflictFlags(body);
	const checked = await storeOf(a).checkUploads(uploads, force, skip, a.now());
	if ("code" in checked) throw refusal(checked);
	return json(checked);
}

/** `POST symbol_sets/bulk_start_upload`: each chunk to upload, its set and its upload URL. */
export async function bulkStartUpload(a: SymbolAsked): Promise<Response> {
	const body = objectBody(await readJson(a.request));
	const uploads = uploadsOf(body, false);
	const { force, skip } = conflictFlags(body);
	bucketOf(a);
	const now = a.now();
	const tokens = new Map<string, string>();
	const minted = await Promise.all(
		uploads.map(async () => {
			const token = secret();
			const storageKey = `symbolsets/${uuidV7(now)}`;
			tokens.set(storageKey, token);
			return { storageKey, tokenHash: await sha256Hex(token) };
		}),
	);
	const started = await storeOf(a).startUploads(uploads, force, skip, now, minted);
	if ("code" in started) throw refusal(started as UploadRefusal);
	const idMap: Record<string, unknown> = {};
	for (const [chunk, entry] of Object.entries(started)) {
		const url = urlFor(
			a,
			`/v0/error_tracking/symbol_sets/${entry.symbol_set_id}/upload`,
			tokens.get(entry.storage_key) as string,
		);
		idMap[chunk] = {
			symbol_set_id: entry.symbol_set_id,
			// A form POST is AWS's alone: the CLI PUTs, as it does to R2.
			presigned_url: { url: url.href, fields: { key: entry.storage_key } },
			...(entry.content_length === null ? {} : { presigned_put_url: url.href }),
		};
	}
	return json({ id_map: idMap }, 201);
}

/** `PUT symbol_sets/{id}/upload?token=`: an upload's bytes, into R2. */
export async function uploadSymbolSet(a: SymbolAsked): Promise<Response> {
	const id = canonicalUuid(a.id);
	const token = a.url.searchParams.get("token") ?? "";
	const target = id ? await storeOf(a).uploadTarget(id, await sha256Hex(token), a.now()) : null;
	if (!target) throw expired("upload");
	const header = a.request.headers.get("content-length");
	const length = header === null ? Number.NaN : Number(header);
	if (!Number.isInteger(length) || length < 0) {
		throw new ApiError(411, {
			type: "invalid_request",
			code: "length_required",
			detail: "send the file with its Content-Length",
		});
	}
	if (target.content_length !== null && length !== target.content_length) {
		throw invalid(
			"content_length_mismatch",
			`the upload declared ${target.content_length} bytes, and sent ${length}`,
		);
	}
	if (length > MAX_UPLOAD_BYTES) throw tooLarge(MAX_UPLOAD_BYTES);
	await bucketOf(a).put(target.storage_key, a.request.body ?? new Uint8Array());
	return new Response(null, { status: 200 });
}

/** `POST symbol_sets/bulk_finish_upload`: each upload given its hash once its file is found. */
export async function bulkFinishUpload(a: SymbolAsked): Promise<Response> {
	const body = objectBody(await readJson(a.request));
	const hashes = body.content_hashes;
	if (hashes === undefined || hashes === null) {
		throw invalid("required", "content_hashes are required", "content_hashes");
	}
	if (typeof hashes !== "object" || Array.isArray(hashes)) {
		throw invalid("invalid", "content_hashes must be an object", "content_hashes");
	}
	const entries = Object.entries(hashes as Record<string, unknown>);
	if (entries.length === 0) return json({ success: true }, 201);
	const store = storeOf(a);
	const bucket = bucketOf(a);
	const byId: Record<string, string> = {};
	const sizes: Record<string, number | null> = {};
	const unknown: string[] = [];
	for (const [raw, hash] of entries) {
		const id = canonicalUuid(raw);
		const row = id ? await store.symbolSet(id) : null;
		if (!id || !row) {
			unknown.push(raw);
			continue;
		}
		byId[id] = String(hash);
		const object = row.storage_key ? await bucket.head(row.storage_key) : null;
		sizes[id] = object ? object.size : null;
	}
	if (unknown.length > 0) {
		throw invalid("symbol_set_not_found", `Unknown symbol set IDs: ${unknown.sort().join(", ")}`);
	}
	const finished = await store.finishUploads(byId, sizes);
	if (finished.deleted) await bucket.delete(finished.deleted);
	if ("code" in finished) throw refusal(finished);
	return json({ success: true }, 201);
}

// ---------------------------------------------------------------------------
// Releases.

const noRelease = (id: string) => notFound(`there is no release with the id ${id}`);

function hashIdOf(raw: unknown): string | null {
	if (raw === undefined || raw === null || raw === "") return null;
	const hash = String(raw);
	if (hash.length > MAX_HASH_ID_LENGTH) {
		throw invalid("invalid", "Hash id length cannot exceed 128 bytes", "hash_id");
	}
	return hash;
}

const hashInUse = (hash: string) =>
	invalid("release_hash_in_use", `Hash id ${hash} already in use`, "hash_id");

/** `GET releases`: newest first. */
export async function listReleases(a: SymbolAsked): Promise<Response> {
	const rows = (await storeOf(a).releases()).sort(
		(x, y) => y.created_at - x.created_at || (x.id < y.id ? 1 : x.id > y.id ? -1 : 0),
	);
	const page = paginate(a, rows, 1000);
	return json({ ...page, results: page.results.map(releaseJson) });
}

/** `POST releases`. */
export async function createRelease(a: SymbolAsked): Promise<Response> {
	const body = objectBody(await readJson(a.request));
	if (!body.version) throw invalid("invalid", "Version is required", "version");
	if (!body.project) throw invalid("invalid", "Project is required", "project");
	const hashId = hashIdOf(body.hash_id);
	const made = await storeOf(a).createRelease(
		{
			version: String(body.version),
			project: String(body.project),
			hash_id: hashId,
			metadata: body.metadata ?? null,
		},
		a.now(),
	);
	if ("hash_in_use" in made) throw hashInUse(made.hash_in_use);
	return json(releaseJson(made), 201);
}

export async function release(a: SymbolAsked): Promise<Response> {
	const id = canonicalUuid(a.id);
	const found = id ? await storeOf(a).release(id) : null;
	if (!found) throw noRelease(a.id);
	return json(releaseJson(found));
}

/** `PUT` or `PATCH releases/{id}`: only what is sent, and not empty, changes. */
export async function updateRelease(a: SymbolAsked): Promise<Response> {
	const id = canonicalUuid(a.id);
	if (!id) throw noRelease(a.id);
	const body = objectBody(await readJson(a.request));
	const changed = await storeOf(a).updateRelease(id, {
		version: body.version === undefined || body.version === null ? null : String(body.version),
		project: body.project === undefined || body.project === null ? null : String(body.project),
		hash_id: hashIdOf(body.hash_id),
		metadata: body.metadata ?? null,
	});
	if (changed === null) throw noRelease(a.id);
	if ("hash_in_use" in changed) throw hashInUse(changed.hash_in_use);
	return new Response(null, { status: 204 });
}

/** `DELETE releases/{id}`: its symbol sets, and their files, with it. */
export async function deleteRelease(a: SymbolAsked): Promise<Response> {
	const id = canonicalUuid(a.id);
	const keys = id ? await storeOf(a).deleteRelease(id) : null;
	if (keys === null) throw noRelease(a.id);
	if (a.options.symbolSets) for (const key of keys) await a.options.symbolSets.delete(key);
	return new Response(null, { status: 204 });
}

/** `GET releases/hash/{hash_id}`: how the CLI finds the release it made. */
export async function releaseByHash(a: SymbolAsked): Promise<Response> {
	const found = await storeOf(a).releaseByHash(a.id);
	if (!found) throw noRelease(a.id);
	return json(releaseJson(found));
}

// ---------------------------------------------------------------------------
// Stack frames.

/** The most frames one `batch_get` answers. */
const MAX_FRAMES = 1000;

/** `POST stack_frames/batch_get`: frames by `hash/part`, or by set, as resolved at ingest. */
export async function batchGetFrames(a: SymbolAsked): Promise<Response> {
	const body = objectBody(await readJson(a.request));
	const rawIds = body.raw_ids;
	if (rawIds !== undefined && rawIds !== null && !Array.isArray(rawIds)) {
		throw invalid("not_a_list", "Expected a list of items.", "raw_ids");
	}
	const ids = Array.isArray(rawIds) ? rawIds.map(String) : undefined;
	const setRaw = body.symbol_set;
	const setId = typeof setRaw === "string" && setRaw !== "" ? canonicalUuid(setRaw) : undefined;
	if (typeof setRaw === "string" && setRaw !== "" && !setId) return json({ results: [] });
	const store = storeOf(a);
	const rows = await store.batchGetFrames(ids, setId, MAX_FRAMES);
	const sets = new Map<string, StoredSymbolSet | null>();
	const releases = new Map<string, StoredRelease | null>();
	const results = [];
	for (const row of rows) {
		let set: StoredSymbolSet | null = null;
		if (row.symbol_set_id) {
			if (!sets.has(row.symbol_set_id))
				sets.set(row.symbol_set_id, await store.symbolSet(row.symbol_set_id));
			set = sets.get(row.symbol_set_id) ?? null;
		}
		let rel: StoredRelease | null = null;
		if (set?.release_id) {
			if (!releases.has(set.release_id))
				releases.set(set.release_id, await store.release(set.release_id));
			rel = releases.get(set.release_id) ?? null;
		}
		results.push(frameJson(row, set, rel));
	}
	return json({ results });
}

// ---------------------------------------------------------------------------
// PostHog's paths, for posthog-cli.

const POSTHOG_PATH =
	/^(?:\/posthog)?\/api\/(?:projects|environments)\/[^/]+\/error_tracking\/((?:symbol_sets|releases|stack_frames)(?:\/.*)?)$/u;

/** Whether a path is one of PostHog's that `fromPostHogPath` takes as the API's own. */
export const isPostHogPath = (pathname: string): boolean =>
	POSTHOG_PATH.test(pathname.replace(/\/+$/u, ""));

/**
 * A request to PostHog's paths as the API's own: posthog-cli calls
 * `/api/projects/{id}/error_tracking/…` under its host, and insists its key
 * start with `phx_`, so a token is given to it with `phx_` before it. Null
 * for any other path.
 */
export async function fromPostHogPath(request: Request): Promise<Request | null> {
	const url = new URL(request.url);
	const match = POSTHOG_PATH.exec(url.pathname.replace(/\/+$/u, ""));
	if (!match) return null;
	url.pathname = `/v0/error_tracking/${match[1]}`;
	const headers = new Headers(request.headers);
	const auth = headers.get("authorization");
	if (auth?.startsWith("Bearer phx_")) headers.set("authorization", `Bearer ${auth.slice(11)}`);
	const bodied = request.method !== "GET" && request.method !== "HEAD";
	// Its body passed on unread, as it came: nothing of it is held before a credential is
	// checked, and its route then reads it to what that takes. `duplex` is what Node asks of a
	// streamed body, and workerd lets be.
	return new Request(url, {
		method: request.method,
		headers,
		...(bodied ? { body: request.body, duplex: "half" } : {}),
	} as RequestInit);
}
