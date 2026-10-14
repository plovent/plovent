/**
 * Session replay's storage (REPLAY.md §4): blocks in an R2 bucket under
 * `recordings/`, and summary rows to the `session_replay_events` stream.
 *
 * Rows go with their timestamps as RFC 3339, as the other sinks send them: a
 * `timestamp` column reads a bare number as seconds, milliseconds or
 * microseconds by its magnitude. `urls` goes as JSON text, as Pipelines takes
 * no list type. A request carries a session or few, so a row or few: no
 * chunking against the stream's 5 MB a request.
 */

import type { RecordingRowSink, RecordingStore, StoredObject } from "@plovent/replay";
import type { RecordingRow } from "@plovent/schema";

/** The wire shape the `session_replay_events` stream receives. */
export interface RecordingRecord extends Record<string, unknown> {
	session_id: string;
	project_id: string;
	distinct_id: string;
	person_id: string;
	first_timestamp: string;
	last_timestamp: string;
	block_key: string | null;
	first_url: string | null;
	urls: string;
	click_count: number;
	keypress_count: number;
	mouse_activity_count: number;
	active_milliseconds: number;
	console_log_count: number;
	console_warn_count: number;
	console_error_count: number;
	size: number;
	event_count: number;
	message_count: number;
	snapshot_source: string | null;
	snapshot_library: string | null;
	snapshot_mode: string | null;
	retention_period_days: number;
	is_deleted: number;
}

export function toRecordingRecord(row: RecordingRow): RecordingRecord {
	return {
		...row,
		first_timestamp: new Date(row.first_timestamp).toISOString(),
		last_timestamp: new Date(row.last_timestamp).toISOString(),
		urls: JSON.stringify(row.urls),
	};
}

export class PipelinesRecordingSink implements RecordingRowSink {
	private readonly stream: { send(records: RecordingRecord[]): Promise<void> };

	constructor(stream: { send(records: RecordingRecord[]): Promise<void> }) {
		this.stream = stream;
	}

	async emit(rows: readonly RecordingRow[]): Promise<void> {
		if (rows.length > 0) await this.stream.send(rows.map(toRecordingRecord));
	}
}

/** For tests, and to see what a request wrote. */
export class MemoryRecordingSink implements RecordingRowSink {
	readonly rows: RecordingRow[] = [];
	async emit(rows: readonly RecordingRow[]): Promise<void> {
		this.rows.push(...rows);
	}
}

/** The R2 calls the store makes: a subset of `R2Bucket`. */
export interface RecordingBucket {
	put(
		key: string,
		value: Uint8Array,
		options?: { httpMetadata?: { contentType?: string; contentEncoding?: string } },
	): Promise<unknown>;
	get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
	list(options: { prefix: string; cursor?: string }): Promise<{
		objects: Array<{ key: string; uploaded: Date }>;
		truncated: boolean;
		cursor?: string;
	}>;
	delete(keys: string[]): Promise<void>;
}

/** R2 deletes at most this many keys a call. */
const DELETE_BATCH = 1000;

export class R2RecordingStore implements RecordingStore {
	private readonly bucket: RecordingBucket;

	constructor(bucket: RecordingBucket) {
		this.bucket = bucket;
	}

	async put(key: string, bytes: Uint8Array): Promise<void> {
		// Gzip as stored, labelled as what it is rather than as an encoding of
		// it: R2 must not decompress it on the way out.
		await this.bucket.put(key, bytes, { httpMetadata: { contentType: "application/gzip" } });
	}

	async get(key: string): Promise<Uint8Array | null> {
		const object = await this.bucket.get(key);
		return object ? new Uint8Array(await object.arrayBuffer()) : null;
	}

	async list(prefix: string): Promise<StoredObject[]> {
		const objects: StoredObject[] = [];
		let cursor: string | undefined;
		do {
			const page = await this.bucket.list({ prefix, ...(cursor ? { cursor } : {}) });
			for (const object of page.objects) {
				objects.push({ key: object.key, uploaded: object.uploaded.getTime() });
			}
			cursor = page.truncated ? page.cursor : undefined;
		} while (cursor);
		return objects.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
	}

	async delete(keys: readonly string[]): Promise<void> {
		for (let i = 0; i < keys.length; i += DELETE_BATCH) {
			await this.bucket.delete(keys.slice(i, i + DELETE_BATCH));
		}
	}
}

/** For tests: blocks in memory, written at the clock's time. */
export class MemoryRecordingStore implements RecordingStore {
	readonly blocks = new Map<string, Uint8Array>();
	readonly uploaded = new Map<string, number>();
	private readonly now: () => number;

	constructor(now: () => number = Date.now) {
		this.now = now;
	}

	async put(key: string, bytes: Uint8Array): Promise<void> {
		this.blocks.set(key, bytes);
		this.uploaded.set(key, this.now());
	}

	async get(key: string): Promise<Uint8Array | null> {
		return this.blocks.get(key) ?? null;
	}

	async list(prefix: string): Promise<StoredObject[]> {
		return [...this.blocks.keys()]
			.filter((key) => key.startsWith(prefix))
			.sort()
			.map((key) => ({ key, uploaded: this.uploaded.get(key) ?? 0 }));
	}

	async delete(keys: readonly string[]): Promise<void> {
		for (const key of keys) {
			this.blocks.delete(key);
			this.uploaded.delete(key);
		}
	}
}
