/**
 * The activity record past its budget, moved to R2 rather than dropped: the
 * user's decision of 2026-10-08 was to keep the record "as long as Cloudflare
 * allows". The object keeps its newest entries within its budget
 * (`activity.ts`, a tenth of a Durable Object's 10 GB); where the deployment
 * gives it a bucket, its alarm moves the oldest there, a chunk at a time, as
 * JSON Lines under a prefix of their own, and indexes each chunk by the ids
 * and times it holds. The record's routes read on into the archive when a
 * page runs past what the object keeps, and an archived entry is read, and
 * put back, by the same rules as any other.
 *
 * An archived chunk is written once and never rewritten: what changes of an
 * entry after it moved (who put it back, a link) is kept beside the index as
 * a mark, and applied as it is read.
 */

import {
	type ActivityAnswer,
	activityBytes,
	type ActivityCall,
	type ActivityEntry,
	type ActivityLinks,
	type ActivityQuery,
	entriesBetween,
	matches,
	PRUNED_TO,
	summaryOf,
} from "./activity.ts";

/** Where archived chunks are kept: R2, or a test's stand-in. */
export interface ActivityArchive {
	put(key: string, body: string): Promise<void>;
	get(key: string): Promise<string | null>;
}

/** An R2 bucket as the archive, every key under `prefix`. */
export function r2ActivityArchive(bucket: R2Bucket, prefix: string): ActivityArchive {
	return {
		async put(key, body) {
			await bucket.put(`${prefix}${key}`, body, {
				httpMetadata: { contentType: "application/x-ndjson" },
			});
		},
		async get(key) {
			const object = await bucket.get(`${prefix}${key}`);
			return object ? await object.text() : null;
		},
	};
}

/** An archive in memory: what tests stand on. */
export function memoryActivityArchive(): ActivityArchive & { keys(): string[] } {
	const objects = new Map<string, string>();
	return {
		async put(key, body) {
			objects.set(key, body);
		},
		async get(key) {
			return objects.get(key) ?? null;
		},
		keys: () => [...objects.keys()].sort(),
	};
}

/** One chunk, as the object indexes it. */
interface ChunkRow extends Record<string, SqlStorageValue> {
	first_id: number;
	last_id: number;
	at_from: number;
	at_to: number;
	entries: number;
	bytes: number;
	key: string;
}

/** A chunk's most: R2 takes far more, but a page read reads one whole. */
const CHUNK_BYTES = 8 * 1024 * 1024;
const CHUNK_ENTRIES = 2_000;
/** Chunks one archiving moves at most: an alarm's work, then another alarm. */
const CHUNKS_A_RUN = 8;
/** An id past every one: where a page with no cursor starts. */
const NO_END = Number.MAX_SAFE_INTEGER;

/** Whether the record is past its budget: what the next archiving moves. */
export function archiveDue(sql: SqlStorage, budget: number): boolean {
	return activityBytes(sql) > budget;
}

/**
 * Moves the oldest entries to the archive, a chunk at a time, until the
 * record is back under its budget's mark, or a run's chunks are moved. Each
 * chunk is written before anything of it is dropped, so a write that fails
 * loses nothing: the entries stay, and the next alarm tries again. How many
 * moved.
 */
export async function archiveOldest(
	sql: SqlStorage,
	archive: ActivityArchive,
	budget: number,
): Promise<number> {
	let moved = 0;
	for (let chunk = 0; chunk < CHUNKS_A_RUN; chunk++) {
		if (activityBytes(sql) <= budget * PRUNED_TO) break;
		// The newest entry stays, however large: the record is never empty.
		const newest = sql
			.exec<{ id: number | null }>("SELECT MAX(id) AS id FROM activity")
			.toArray()[0]?.id;
		const ids = sql
			.exec<{ id: number; bytes: number }>(
				"SELECT id, bytes FROM activity ORDER BY id LIMIT ?",
				CHUNK_ENTRIES,
			)
			.toArray();
		let last: number | null = null;
		let bytes = 0;
		for (const row of ids) {
			if (row.id === newest) break;
			if (bytes > 0 && bytes + row.bytes > CHUNK_BYTES) break;
			bytes += row.bytes;
			last = row.id;
		}
		if (last === null) break;
		const first = (ids[0] as { id: number }).id;
		const entries = entriesBetween(sql, first, last);
		if (entries.length === 0) break;
		const key = `${String(first).padStart(16, "0")}-${String(last).padStart(16, "0")}.jsonl`;
		const body = `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
		await archive.put(key, body);
		// Written: indexed, then dropped from the object, in one synchronous stretch.
		// What a write changed of an entry while the chunk was out goes in as a mark.
		for (const now of entriesBetween(sql, first, last)) {
			const was = entries.find((entry) => entry.id === now.id);
			if (
				was &&
				(was.reverted_by !== now.reverted_by ||
					JSON.stringify(was.links) !== JSON.stringify(now.links))
			) {
				sql.exec(
					`INSERT INTO activity_archive_marks (id, reverted_by, links) VALUES (?, ?, ?)
					 ON CONFLICT (id) DO UPDATE SET reverted_by = excluded.reverted_by, links = excluded.links`,
					now.id,
					now.reverted_by,
					JSON.stringify(now.links),
				);
			}
		}
		const freed =
			sql
				.exec<{ freed: number | null }>(
					"SELECT SUM(bytes) AS freed FROM activity WHERE id BETWEEN ? AND ?",
					first,
					last,
				)
				.toArray()[0]?.freed ?? 0;
		sql.exec(
			`INSERT OR REPLACE INTO activity_archive (first_id, last_id, at_from, at_to, entries, bytes, key)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
			first,
			last,
			Math.min(...entries.map((entry) => entry.at)),
			Math.max(...entries.map((entry) => entry.at)),
			entries.length,
			body.length,
			key,
		);
		sql.exec("DELETE FROM activity_snapshots WHERE entry BETWEEN ? AND ?", first, last);
		sql.exec("DELETE FROM activity WHERE id BETWEEN ? AND ?", first, last);
		sql.exec("UPDATE activity_total SET bytes = MAX(0, bytes - ?) WHERE one = 1", freed);
		moved += entries.length;
	}
	return moved;
}

/** A chunk's entries, as written. */
async function readChunk(archive: ActivityArchive, key: string): Promise<ActivityEntry[]> {
	const body = await archive.get(key);
	if (body === null) return [];
	return body
		.split("\n")
		.filter((line) => line.trim() !== "")
		.map((line) => JSON.parse(line) as ActivityEntry);
}

/** An entry as it is now: its archived self, with what changed since it moved. */
function marked(sql: SqlStorage, entry: ActivityEntry): ActivityEntry {
	const mark = sql
		.exec<{ reverted_by: number | null; links: string | null }>(
			"SELECT reverted_by, links FROM activity_archive_marks WHERE id = ?",
			entry.id,
		)
		.toArray()[0];
	if (!mark) return entry;
	return {
		...entry,
		...(mark.reverted_by === null ? {} : { reverted_by: mark.reverted_by }),
		...(mark.links === null ? {} : { links: JSON.parse(mark.links) as ActivityLinks }),
	};
}

/** The archived entry with this id, whole and as it is now; null where none is archived. */
export async function archivedEntry(
	sql: SqlStorage,
	archive: ActivityArchive,
	id: number,
): Promise<ActivityEntry | null> {
	const chunk = sql
		.exec<ChunkRow>("SELECT * FROM activity_archive WHERE first_id <= ? AND last_id >= ?", id, id)
		.toArray()[0];
	if (!chunk) return null;
	const entry = (await readChunk(archive, chunk.key)).find((one) => one.id === id);
	return entry ? marked(sql, entry) : null;
}

/**
 * Archived entries for a page of the record, newest first: those `query`
 * asks for, older than `before`, at most `limit`, and the cursor of the next
 * page, where there is one.
 */
export async function archivedPage(
	sql: SqlStorage,
	archive: ActivityArchive,
	query: ActivityQuery,
	before: number,
	limit: number,
): Promise<{ entries: ActivityEntry[]; next: number | null }> {
	const found: ActivityEntry[] = [];
	const chunks = sql
		.exec<ChunkRow>(
			"SELECT * FROM activity_archive WHERE first_id < ? ORDER BY first_id DESC",
			before,
		)
		.toArray();
	for (const chunk of chunks) {
		if (found.length > limit) break;
		// Ids rise with time, so a chunk all after `until` holds none, and one all before `since` ends it.
		if (query.until !== undefined && chunk.at_from >= query.until) continue;
		if (query.since !== undefined && chunk.at_to < query.since) break;
		const entries = (await readChunk(archive, chunk.key))
			.filter((entry) => entry.id < before)
			.sort((a, b) => b.id - a.id);
		for (const entry of entries) {
			const now = marked(sql, entry);
			if (!matches(now, query)) continue;
			found.push(summaryOf(now));
			if (found.length > limit) break;
		}
	}
	const page = found.slice(0, limit);
	return { entries: page, next: found.length > limit ? (page.at(-1)?.id ?? null) : null };
}

/**
 * A call on the record answered from the object, then the archive where the
 * object's answer runs out: an entry it no longer keeps, or a page that runs
 * past its oldest.
 */
export async function withArchive<C extends ActivityCall>(
	sql: SqlStorage,
	archive: ActivityArchive,
	call: C,
	answer: ActivityAnswer<C>,
): Promise<ActivityAnswer<C>> {
	if (call.op === "get" && answer === null) {
		return (await archivedEntry(sql, archive, call.id)) as ActivityAnswer<C>;
	}
	if (call.op !== "list") return answer;
	const page = answer as { entries: ActivityEntry[]; next: number | null };
	if (page.next !== null || page.entries.length >= call.query.limit) return answer;
	const before = page.entries.at(-1)?.id ?? call.query.before_id ?? NO_END;
	const more = await archivedPage(
		sql,
		archive,
		call.query,
		before,
		call.query.limit - page.entries.length,
	);
	return { entries: [...page.entries, ...more.entries], next: more.next } as ActivityAnswer<C>;
}
