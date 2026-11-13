/**
 * Puts back from the daily backup (docs/recovery.md §6), by hand: copies, from
 * the backup bucket to the live one, what one past state of a table reads, or
 * what the activity record's archive lost. Over R2's S3 API, each object
 * streamed through and never held whole; or between two directories, for a
 * local table (`scripts/test_restore_from_backup.py`).
 *
 *   node --experimental-strip-types scripts/restore-from-backup.ts <command> \
 *     (--bucket <live> [--backup <bucket>] | --live-dir <dir> --backup-dir <dir>) ...
 *
 *   points   (--table <namespace.table> | --location <the table's directory>) [--before <time>]
 *            The table's states the buckets hold, each a metadata file: the newest
 *            written before the time (now unless given), and those around it.
 *   copy     --metadata <key> [--record <file>] [--dry-run]
 *            Copies back the state's metadata, manifest list and manifests, and every
 *            data and delete file it reads, where the live bucket lacks them; refuses
 *            a state whose files are in neither bucket. Writes what it copied to the
 *            record, for `clean`.
 *   clean    --record <file> (--table <namespace.table> | --metadata <key>) [--dry-run]
 *            Once the state is written back into the table (scripts/restore_table.py),
 *            deletes what `copy` put in the live bucket: nothing references it then, and
 *            the catalog never deletes a file no snapshot named. Never one the table's
 *            current state reads, which `--table` or `--metadata` names.
 *   activity [--project <id>] [--dry-run]
 *            Copies back the activity record's archive's chunks the live bucket lacks.
 *
 * The S3 API's keys: `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`, or made from an
 * R2 API token, as Cloudflare documents (developers.cloudflare.com/r2/api/tokens):
 * the token's id and the SHA-256 of its value. The token is `--token-file`'s,
 * `infra/.catalog-token` unless given, which reaches both buckets where it was made
 * for all of them; `--table` asks the catalog with it. The account is
 * `CLOUDFLARE_ACCOUNT_ID`'s, from the environment or `.env`. Nothing secret is printed.
 *
 * A state from before an erasure holds its people again. `copy` and `clean` end by
 * saying what takes them out once its rows are written back (`REAPPLY_ERASURES`):
 * `scripts/erase.py --reapply`, by the tombstones the deployment kept of the erasures
 * done since (docs/recovery.md §1).
 */

import { createHash, createHmac } from "node:crypto";
import {
	createReadStream,
	createWriteStream,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { parseJson, readContainer, RestCatalog } from "../packages/iceberg/src/index.ts";
import { BACKUP_PREFIXES } from "../packages/schema/src/index.ts";
import { accountId, flag } from "./r2-sql-direct.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** The activity record's archive, one of what the backup copies: `activity/<project>/…`. */
export const ACTIVITY = BACKUP_PREFIXES.find((prefix) => prefix.startsWith("activity")) as string;

// ---------------------------------------------------------------------------
// Where objects are: an R2 bucket over the S3 API, or a directory.

/** An object, as it is read to be written again: its bytes, streamed, and the headers it keeps. */
export interface Body {
	body: ReadableStream<Uint8Array>;
	size: number;
	headers: Record<string, string>;
}

export interface Store {
	/** How a table's metadata names what is here: `s3://<bucket>/`, or the directory as a file URL. */
	readonly root: string;
	/** Every key under a prefix, in key order. */
	list(prefix: string): Promise<string[]>;
	get(key: string): Promise<Body | null>;
	read(key: string): Promise<Uint8Array | null>;
	put(key: string, object: Body): Promise<void>;
	exists(key: string): Promise<boolean>;
	delete(key: string): Promise<void>;
}

/** A store's key for a location in a table's metadata, or null for one it does not hold. */
export function keyOf(store: Store, location: string): string | null {
	if (store.root.startsWith("s3://")) {
		const plain = location.replace(/^s3a:\/\//, "s3://");
		return plain.startsWith(store.root) ? plain.slice(store.root.length) : null;
	}
	// A local table names its files `file:/…`, `file:///…`, or by path alone.
	const path = location.replace(/^file:(\/\/)?/, "");
	const dir = fileURLToPath(store.root).replace(/\/$/, "");
	return path.startsWith(`${dir}/`) ? path.slice(dir.length + 1) : null;
}

/** The headers an object keeps from one bucket to the other: its HTTP metadata and its own. */
const KEPT =
	/^(content-type|content-encoding|content-language|content-disposition|cache-control|expires|x-amz-meta-.+)$/;

/** RFC 3986, as SigV4 has each part of a path and query encoded. */
const encode = (text: string) =>
	encodeURIComponent(text).replace(
		/[!'()*]/g,
		(c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
	);

const sha256 = (data: string) => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string) =>
	createHmac("sha256", key).update(data).digest();

/** A query string as SigV4 canonicalizes it, which is also how it is sent: encoded, in order. */
const queryOf = (query: Record<string, string>) =>
	Object.entries(query)
		.map(([name, value]) => `${encode(name)}=${encode(value)}`)
		.sort()
		.join("&");

export interface Credentials {
	accessKeyId: string;
	secretAccessKey: string;
}

/**
 * A request's headers, signed with AWS Signature Version 4, as R2's S3 API
 * checks them: every header sent is signed, `x-amz-content-sha256` the
 * payload's hash or `UNSIGNED-PAYLOAD`. `path` is encoded already.
 */
export function signed(
	request: {
		method: string;
		host: string;
		path: string;
		query?: Record<string, string>;
		headers?: Record<string, string>;
		payload?: string;
	},
	credentials: Credentials,
	region: string,
	at: Date,
): Record<string, string> {
	const stamp = at.toISOString().replace(/[:-]|\.\d{3}/g, "");
	const day = stamp.slice(0, 8);
	const headers: Record<string, string> = {
		host: request.host,
		"x-amz-content-sha256": request.payload ?? "UNSIGNED-PAYLOAD",
		"x-amz-date": stamp,
	};
	for (const [name, value] of Object.entries(request.headers ?? {}))
		headers[name.toLowerCase()] = value;
	const names = Object.keys(headers).sort();
	const canonical = [
		request.method,
		request.path,
		queryOf(request.query ?? {}),
		names.map((name) => `${name}:${String(headers[name]).trim().replace(/\s+/g, " ")}\n`).join(""),
		names.join(";"),
		headers["x-amz-content-sha256"],
	].join("\n");
	const scope = `${day}/${region}/s3/aws4_request`;
	const key = hmac(
		hmac(hmac(hmac(`AWS4${credentials.secretAccessKey}`, day), region), "s3"),
		"aws4_request",
	);
	const signature = createHmac("sha256", key)
		.update(["AWS4-HMAC-SHA256", stamp, scope, sha256(canonical)].join("\n"))
		.digest("hex");
	const { host: _host, ...sent } = headers;
	return {
		...sent,
		authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`,
	};
}

const XML_ENTITIES: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
};
const unescapeXml = (text: string) =>
	text.replace(/&(amp|lt|gt|quot|apos);/g, (_, name: string) => XML_ENTITIES[name] as string);

/** A ListObjectsV2 page's keys, and the token for the next page where it was cut. */
export function listedPage(xml: string): { keys: string[]; next: string | null } {
	const keys = [
		...xml.matchAll(/<Contents>[\s\S]*?<Key>([\s\S]*?)<\/Key>[\s\S]*?<\/Contents>/g),
	].map((match) => unescapeXml(match[1] as string));
	const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
	const next = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml)?.[1];
	return { keys, next: truncated && next ? unescapeXml(next) : null };
}

/** A bucket over R2's S3 API, path-style, region `auto`. */
export function s3Store(account: string, bucket: string, credentials: Credentials): Store {
	const host = `${account}.r2.cloudflarestorage.com`;
	const pathOf = (key: string) => `/${encode(bucket)}/${key.split("/").map(encode).join("/")}`;
	const call = (
		method: string,
		path: string,
		options: {
			query?: Record<string, string>;
			headers?: Record<string, string>;
			body?: ReadableStream;
		} = {},
	) => {
		const query = queryOf(options.query ?? {});
		return fetch(`https://${host}${path}${query ? `?${query}` : ""}`, {
			method,
			headers: signed(
				{
					method,
					host,
					path,
					...(options.query ? { query: options.query } : {}),
					...(options.headers ? { headers: options.headers } : {}),
				},
				credentials,
				"auto",
				new Date(),
			),
			...(options.body ? { body: options.body, duplex: "half" } : {}),
		} as RequestInit);
	};
	const failed = async (what: string, response: Response) =>
		new Error(`${what}: R2 answered ${response.status} ${(await response.text()).slice(0, 300)}`);
	const get = async (key: string): Promise<Body | null> => {
		const response = await call("GET", pathOf(key));
		if (response.status === 404) return null;
		if (!response.ok || !response.body) throw await failed(`reading ${key}`, response);
		const headers: Record<string, string> = {};
		for (const [name, value] of response.headers) if (KEPT.test(name)) headers[name] = value;
		return { body: response.body, size: Number(response.headers.get("content-length")), headers };
	};
	return {
		root: `s3://${bucket}/`,
		async list(prefix) {
			const keys: string[] = [];
			let token: string | null = null;
			do {
				const response = await call("GET", `/${encode(bucket)}`, {
					query: {
						"list-type": "2",
						prefix,
						...(token ? { "continuation-token": token } : {}),
					},
				});
				if (!response.ok) throw await failed(`listing ${bucket}/${prefix}`, response);
				const page = listedPage(await response.text());
				keys.push(...page.keys);
				token = page.next;
			} while (token);
			return keys;
		},
		get,
		async read(key) {
			const object = await get(key);
			return object ? new Uint8Array(await new Response(object.body).arrayBuffer()) : null;
		},
		async put(key, object) {
			const response = await call("PUT", pathOf(key), {
				headers: { ...object.headers, "content-length": String(object.size) },
				body: object.body,
			});
			if (!response.ok) throw await failed(`writing ${key}`, response);
		},
		async exists(key) {
			const response = await call("HEAD", pathOf(key));
			if (response.status === 404) return false;
			if (!response.ok) throw await failed(`looking for ${key}`, response);
			return true;
		},
		async delete(key) {
			const response = await call("DELETE", pathOf(key));
			if (!response.ok && response.status !== 404) throw await failed(`deleting ${key}`, response);
		},
	};
}

/** A directory as a bucket: a key is a path under it. A local table's, in the tests. */
export function dirStore(dir: string): Store {
	const root = resolve(dir);
	const pathOf = (key: string) => join(root, ...key.split("/"));
	const walk = (at: string): string[] =>
		existsSync(at)
			? readdirSync(at, { withFileTypes: true }).flatMap((entry) =>
					entry.isDirectory()
						? walk(join(at, entry.name))
						: [relative(root, join(at, entry.name)).split(sep).join("/")],
				)
			: [];
	return {
		root: pathToFileURL(`${root}/`).href,
		async list(prefix) {
			return walk(root)
				.filter((key) => key.startsWith(prefix))
				.sort();
		},
		async get(key) {
			const path = pathOf(key);
			if (!existsSync(path)) return null;
			return {
				body: Readable.toWeb(createReadStream(path)) as ReadableStream<Uint8Array>,
				size: statSync(path).size,
				headers: {},
			};
		},
		async read(key) {
			const path = pathOf(key);
			return existsSync(path) ? new Uint8Array(readFileSync(path)) : null;
		},
		async put(key, object) {
			const path = pathOf(key);
			mkdirSync(dirname(path), { recursive: true });
			await object.body.pipeTo(Writable.toWeb(createWriteStream(path)));
		},
		async exists(key) {
			return existsSync(pathOf(key));
		},
		async delete(key) {
			rmSync(pathOf(key), { force: true });
		},
	};
}

// ---------------------------------------------------------------------------
// A table's past states, and what one reads.

/** A metadata file's version: `00042-<uuid>.gz.metadata.json` as a REST catalog names it, `v42.metadata.json` as a local one does. */
export function versionOf(key: string): number | null {
	const name = key.slice(key.lastIndexOf("/") + 1);
	const match = /^(?:v(\d+)|(\d+)-[^/]*?)(?:\.gz)?\.metadata\.json$/.exec(name);
	return match ? Number(match[1] ?? match[2]) : null;
}

interface Metadata {
	location: string;
	"table-uuid": string;
	"last-updated-ms": number;
	"current-snapshot-id"?: bigint | null;
	refs?: Record<string, { "snapshot-id": bigint }>;
	snapshots?: Array<{
		"snapshot-id": bigint;
		"timestamp-ms": number;
		"manifest-list": string;
		summary?: Record<string, string>;
	}>;
}

/** A metadata file's JSON, gzipped or not, its snapshot ids exact. */
export function metadataOf(bytes: Uint8Array): Metadata {
	const plain = bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : bytes;
	return parseJson(new TextDecoder().decode(plain)) as Metadata;
}

/** A state of a table: what one metadata file says, and every object reading it takes. */
export interface RestorePoint {
	metadata: string;
	/** The table's directory, as its metadata names it. */
	location: string;
	/** When the metadata was written. */
	at: number;
	snapshot: { id: string; at: number; operation: string | null; records: string | null } | null;
	/** The metadata, its snapshot's manifest list and manifests, and their live data and delete files, as keys. */
	keys: string[];
}

/**
 * What reading the state a metadata file holds takes: every key, by walking
 * its current snapshot's manifest list and manifests, read from whichever
 * bucket has them. A manifest's entries marked deleted are not read, so not
 * needed. Throws where a manifest list or manifest is in neither.
 */
export async function restorePoint(
	metadataKey: string,
	read: (key: string) => Promise<Uint8Array | null>,
	key: (location: string) => string | null,
): Promise<RestorePoint> {
	const bytes = await read(metadataKey);
	if (!bytes) throw new Error(`${metadataKey} is in neither bucket`);
	const metadata = metadataOf(bytes);
	const id = metadata.refs?.main?.["snapshot-id"] ?? metadata["current-snapshot-id"] ?? null;
	const snapshot =
		id === null || id < 0n
			? null
			: (metadata.snapshots?.find((s) => s["snapshot-id"] === id) ?? null);
	const keys = new Set([metadataKey]);
	const need = (location: string): string => {
		const found = key(location);
		if (found === null) throw new Error(`${location} is outside the buckets this restore reads`);
		keys.add(found);
		return found;
	};
	if (snapshot) {
		const list = need(snapshot["manifest-list"]);
		const listBytes = await read(list);
		if (!listBytes) throw new Error(`the manifest list ${list} is in neither bucket`);
		for (const entry of (await readContainer(listBytes)).records) {
			const manifest = need((entry as { manifest_path: string }).manifest_path);
			const manifestBytes = await read(manifest);
			if (!manifestBytes) throw new Error(`the manifest ${manifest} is in neither bucket`);
			for (const record of (await readContainer(manifestBytes)).records) {
				const { status, data_file } = record as {
					status: number;
					data_file: { file_path: string };
				};
				if (status !== 2) need(data_file.file_path);
			}
		}
	}
	return {
		metadata: metadataKey,
		location: metadata.location,
		at: metadata["last-updated-ms"],
		snapshot: snapshot && {
			id: String(snapshot["snapshot-id"]),
			at: snapshot["timestamp-ms"],
			operation: snapshot.summary?.operation ?? null,
			records: snapshot.summary?.["total-records"] ?? null,
		},
		keys: [...keys].sort(),
	};
}

/** The metadata files under a table's directory in either store, oldest version first. */
export async function metadataFiles(dir: string, stores: readonly Store[]): Promise<string[]> {
	const found = new Set<string>();
	for (const store of stores)
		for (const key of await store.list(`${dir.replace(/\/?$/, "/")}metadata/`))
			if (versionOf(key) !== null) found.add(key);
	return [...found].sort((a, b) => (versionOf(a) as number) - (versionOf(b) as number));
}

/**
 * The newest of `files` written at or before `at`, by `last-updated-ms`, read
 * a few at a time: a table's versions are written in order, so a binary
 * search reads a few of thousands. Null where none is that old.
 */
export async function newestBefore(
	files: readonly string[],
	at: number,
	written: (key: string) => Promise<number>,
): Promise<string | null> {
	let low = 0;
	let high = files.length - 1;
	let found: string | null = null;
	while (low <= high) {
		const middle = (low + high) >> 1;
		const key = files[middle] as string;
		if ((await written(key)) <= at) {
			found = key;
			low = middle + 1;
		} else {
			high = middle - 1;
		}
	}
	return found;
}

// ---------------------------------------------------------------------------
// Putting back.

/** What a copy put in the live bucket: `clean`'s to delete once the state is written back. */
export interface CopyRecord {
	metadata: string;
	location: string;
	copied: string[];
	at: string;
}

/** Each of `items`, `limit` at a time. */
async function eachOf<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>) {
	let next = 0;
	const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (next < items.length) await work(items[next++] as T);
	});
	await Promise.all(lanes);
}

/**
 * Copies back what `keys` the live bucket lacks, from the backup, each
 * streamed through; nothing where any is in neither, which it names. A key
 * under `dir` is looked for in each bucket's listing of it, any other by
 * itself.
 */
export async function copyBack(
	keys: readonly string[],
	dir: string,
	live: Store,
	backup: Store,
	options: { dryRun?: boolean } = {},
): Promise<{ copied: string[]; present: number; missing: string[]; bytes: number }> {
	const under = dir.replace(/\/?$/, "/");
	const [inLive, inBackup] = await Promise.all([live.list(under), backup.list(under)]);
	const listed = { live: new Set(inLive), backup: new Set(inBackup) };
	const has = async (store: Store, there: ReadonlySet<string>, key: string) =>
		key.startsWith(under) ? there.has(key) : store.exists(key);
	const due: string[] = [];
	const missing: string[] = [];
	let present = 0;
	for (const key of keys) {
		if (await has(live, listed.live, key)) present++;
		else if (await has(backup, listed.backup, key)) due.push(key);
		else missing.push(key);
	}
	if (missing.length > 0 || options.dryRun) return { copied: [], present, missing, bytes: 0 };
	let bytes = 0;
	const copied: string[] = [];
	await eachOf(due, 8, async (key) => {
		const object = await backup.get(key);
		if (!object) throw new Error(`${key} left the backup while it was copied back`);
		await live.put(key, object);
		bytes += object.size;
		copied.push(key);
	});
	return { copied: copied.sort(), present, missing, bytes };
}

/** Deletes from the live bucket what a copy put there, but what the table's current state reads. */
export async function cleanUp(
	record: CopyRecord,
	live: Store,
	reads: ReadonlySet<string>,
	options: { dryRun?: boolean } = {},
): Promise<{ deleted: string[]; kept: string[] }> {
	const kept = record.copied.filter((key) => reads.has(key));
	const deleted = record.copied.filter((key) => !reads.has(key));
	if (!options.dryRun) await eachOf(deleted, 8, (key) => live.delete(key));
	return { deleted, kept };
}

/** The activity record's archive's chunks the live bucket lacks, copied back from the backup. */
export async function activityBack(
	live: Store,
	backup: Store,
	prefix: string,
	options: { dryRun?: boolean } = {},
): Promise<string[]> {
	const [inLive, inBackup] = await Promise.all([live.list(prefix), backup.list(prefix)]);
	const there = new Set(inLive);
	const due = inBackup.filter((key) => !there.has(key));
	if (!options.dryRun)
		await eachOf(due, 8, async (key) => {
			const object = await backup.get(key);
			if (object) await live.put(key, object);
		});
	return due;
}

// ---------------------------------------------------------------------------
// The command line.

/** `--name value`, or undefined. */
function optional(name: string): string | undefined {
	const at = process.argv.indexOf(`--${name}`);
	return at >= 0 ? process.argv[at + 1] : undefined;
}

const USAGE = `restore-from-backup.ts <points|copy|clean|activity> (--bucket <live> [--backup <bucket>] | --live-dir <dir> --backup-dir <dir>)
  points   (--table <namespace.table> | --location <directory>) [--before <time>]
  copy     --metadata <key> [--record <file>] [--dry-run]
  clean    --record <file> (--table <namespace.table> | --metadata <key>) [--dry-run]
  activity [--project <id>] [--dry-run]`;

function fail(message: string): never {
	console.error(`${message}\n\nusage: ${USAGE}`);
	process.exit(2);
}

/** The S3 API's keys: given, or made from an R2 API token as Cloudflare documents. Never printed. */
async function credentialsOf(account: string, token: string | null): Promise<Credentials> {
	const { R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY } = process.env;
	if (R2_ACCESS_KEY_ID && R2_SECRET_ACCESS_KEY)
		return { accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY };
	if (!token)
		fail("no S3 keys: set R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY, or give --token-file");
	// A user's token is verified at /user, an account's at its account.
	for (const path of ["/user/tokens/verify", `/accounts/${account}/tokens/verify`]) {
		const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
			headers: { authorization: `Bearer ${token}` },
		});
		const answer = (await response.json().catch(() => ({}))) as {
			success?: boolean;
			result?: { id?: string };
		};
		if (answer.success && answer.result?.id)
			return { accessKeyId: answer.result.id, secretAccessKey: sha256(token) };
	}
	return fail(
		"the token's id could not be read, to make S3 keys of it: give R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY",
	);
}

/** The table's directory in the bucket, as a key: asked of the catalog, or given. */
async function tableDir(
	live: Store,
	catalog: (() => RestCatalog) | null,
): Promise<{ dir: string; metadata: string | null }> {
	const table = optional("table");
	if (table) {
		if (!catalog) fail("--table asks the catalog, which needs --bucket and a token");
		const dot = table.indexOf(".");
		if (dot < 1) fail(`--table is <namespace>.<table>, not ${table}`);
		const loaded = await catalog().loadTable(table.slice(0, dot), table.slice(dot + 1));
		const dir = keyOf(live, loaded.metadata.location);
		const metadata = loaded["metadata-location"] ? keyOf(live, loaded["metadata-location"]) : null;
		if (dir === null) fail(`${table} lives at ${loaded.metadata.location}, outside ${live.root}`);
		return { dir, metadata };
	}
	const location = optional("location");
	if (!location) fail("name the table: --table <namespace.table>, or --location <its directory>");
	return { dir: keyOf(live, location) ?? location.replace(/\/$/, ""), metadata: null };
}

const iso = (ms: number) => new Date(ms).toISOString();

/** What a restore of a table ends with: the erasures done since its state, applied again (docs/recovery.md §1). */
export const REAPPLY_ERASURES = [
	"A state from before an erasure holds its people again. Once its rows are written back, and",
	"before anyone reads them, take them out by the tombstones the deployment kept (docs/recovery.md §1):",
	"  uv run scripts/erase.py --account <account> --bucket <live bucket> --token-file infra/.catalog-token \\",
	"    --reapply https://<worker>/_plovent/erase --queue-token-file <ERASURE_TOKEN file>",
].join("\n");

async function main(): Promise<void> {
	const command = process.argv[2];
	const dryRun = flag("dry-run");
	const bucket = optional("bucket");
	let live: Store;
	let backup: Store;
	let catalog: (() => RestCatalog) | null = null;
	if (bucket) {
		const account = accountId();
		const tokenFile = optional("token-file") ?? join(ROOT, "infra", ".catalog-token");
		const token =
			process.env.CATALOG_TOKEN ??
			(existsSync(tokenFile) ? readFileSync(tokenFile, "utf8").trim() : null);
		const credentials = await credentialsOf(account, token);
		live = s3Store(account, bucket, credentials);
		backup = s3Store(account, optional("backup") ?? `${bucket}-backup`, credentials);
		if (token)
			catalog = () =>
				new RestCatalog({
					endpoint: `https://catalog.cloudflarestorage.com/${account}/${bucket}`,
					warehouse: `${account}_${bucket}`,
					token,
				});
	} else {
		const liveDir = optional("live-dir");
		const backupDir = optional("backup-dir");
		if (!liveDir || !backupDir)
			fail("name the buckets: --bucket <live>, or --live-dir and --backup-dir");
		live = dirStore(liveDir);
		backup = dirStore(backupDir);
	}
	const read = async (key: string) => (await backup.read(key)) ?? (await live.read(key));
	const keyIn = (location: string) => keyOf(live, location);

	if (command === "points") {
		const { dir } = await tableDir(live, catalog);
		const files = await metadataFiles(dir, [backup, live]);
		if (files.length === 0) fail(`no metadata under ${dir}/metadata/ in either bucket`);
		const before = optional("before");
		const at = before ? Date.parse(before) : Date.now();
		if (Number.isNaN(at)) fail(`--before ${before} is not a time`);
		const written = async (key: string) =>
			metadataOf((await read(key)) as Uint8Array)["last-updated-ms"];
		const chosen = await newestBefore(files, at, written);
		if (chosen === null)
			fail(`no state of ${dir} was written by ${iso(at)}: the oldest is ${files[0]}`);
		const index = files.indexOf(chosen);
		console.log(
			`${files.length} states of ${dir} in the two buckets; the newest by ${iso(at)} is marked:\n`,
		);
		for (const key of files.slice(Math.max(0, index - 2), index + 3)) {
			const metadata = metadataOf((await read(key)) as Uint8Array);
			const id = metadata.refs?.main?.["snapshot-id"] ?? metadata["current-snapshot-id"];
			const snapshot = metadata.snapshots?.find((s) => s["snapshot-id"] === id);
			console.log(
				`${key === chosen ? "=>" : "  "} ${iso(metadata["last-updated-ms"])}  ${snapshot?.summary?.operation ?? "-"}  ${snapshot?.summary?.["total-records"] ?? "?"} rows  ${key}`,
			);
		}
		console.log(`\nThen: restore-from-backup.ts copy --metadata ${chosen} ... --dry-run`);
		return;
	}

	if (command === "copy") {
		const metadata =
			optional("metadata") ?? fail("copy needs --metadata <key>, as points names it");
		const point = await restorePoint(metadata, read, keyIn);
		const dir = keyIn(point.location) ?? fail(`${point.location} is outside ${live.root}`);
		const done = await copyBack(point.keys, dir, live, backup, { dryRun });
		console.log(
			`${metadata}: the table as written at ${iso(point.at)}, ${point.snapshot ? `snapshot ${point.snapshot.id}, ${point.snapshot.records ?? "?"} rows` : "never written"}.`,
		);
		console.log(`It reads ${point.keys.length} objects: ${done.present} in the live bucket still.`);
		if (done.missing.length > 0) {
			console.error(
				`REFUSED: ${done.missing.length} are in neither bucket, so it cannot be read; choose a later state. The first:\n  ${done.missing.slice(0, 10).join("\n  ")}`,
			);
			process.exit(1);
		}
		if (dryRun) {
			console.log(
				`${point.keys.length - done.present} would be copied back from the backup. Nothing was.`,
			);
			return;
		}
		const recordFile =
			optional("record") ?? `restore-${dir.split("/").pop()}-v${versionOf(metadata)}.json`;
		writeFileSync(
			recordFile,
			`${JSON.stringify({ metadata, location: point.location, copied: done.copied, at: new Date().toISOString() } satisfies CopyRecord, null, 2)}\n`,
		);
		console.log(
			`${done.copied.length} copied back, ${done.bytes} bytes; what was copied is in ${recordFile}.`,
		);
		console.log(
			`\nRead it, and write it back into the table (docs/recovery.md §6):\n  ${live.root}${metadata}`,
		);
		console.log(`\n${REAPPLY_ERASURES}`);
		return;
	}

	if (command === "clean") {
		const file = optional("record") ?? fail("clean needs --record <file>, as copy wrote it");
		const record = JSON.parse(readFileSync(file, "utf8")) as CopyRecord;
		// What the table reads now, which nothing deletes.
		const current = optional("table")
			? (await tableDir(live, catalog)).metadata
			: (optional("metadata") ?? null);
		if (current === null)
			fail("clean needs the table's current state: --table, or --metadata <key>");
		const reads = new Set((await restorePoint(current, (key) => live.read(key), keyIn)).keys);
		const { deleted, kept } = await cleanUp(record, live, reads, { dryRun });
		console.log(
			`${dryRun ? "Would delete" : "Deleted"} ${deleted.length} of the ${record.copied.length} objects copied back; ${kept.length} kept, which the table's current state reads.`,
		);
		console.log(`\n${REAPPLY_ERASURES}`);
		return;
	}

	if (command === "activity") {
		const project = optional("project");
		const prefix = project ? `${ACTIVITY}${project}/` : ACTIVITY;
		const due = await activityBack(live, backup, prefix, { dryRun });
		console.log(
			`${dryRun ? "Would copy" : "Copied"} back ${due.length} of the archive's chunks under ${prefix}.`,
		);
		return;
	}

	fail(command ? `no command ${command}` : "no command");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
