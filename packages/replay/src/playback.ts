/**
 * A recording read back and deleted (REPLAY.md §5).
 *
 * Its blocks are found by listing R2 under each period's prefix, and their
 * keys say where each runs, so playback asks no table. They are read out as
 * PostHog's recordings API reads them out
 * (`posthog/session_recordings/session_recording_api.py`, at
 * 6e7cc9fffbd5e1ec4e3aa947adea9de46aa962c2): decompressed and concatenated as
 * JSONL, the last line without its newline, or each as stored behind its
 * length, four bytes big-endian.
 *
 * Deleting one hides its rows and deletes its blocks. A session can be
 * deleted while it is still being recorded, so two things outlast it: a
 * marker beside its blocks, so a block a request was writing as it went is
 * not played, and — where its last block is recent enough that rows may
 * still be on their way to the table — a row with `is_deleted`, which hides
 * the session from lists that read it, as PostHog's tombstone row does.
 */

import {
	RETENTION_DAYS,
	RETENTIONS,
	type RecordingRetention,
	type RecordingRow,
	recordingBlockSpan,
	recordingDeletedKey,
	recordingSessionPrefix,
} from "@plovent/schema";
import type { RecordingRowSink, RecordingStore } from "./store.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/**
 * How long after a block is written its row can still be on its way to the
 * table: Pipelines' five-minute roll, as provisioned, and its commit.
 */
export const ROWS_IN_FLIGHT_MS = 10 * 60_000;

export interface SessionBlock {
	key: string;
	/** Its first and last events, epoch ms. */
	start: number;
	end: number;
	/** When it was written, epoch ms. */
	uploaded: number;
	retention: RecordingRetention;
}

export interface SessionBlocks {
	/** By start, then end, then key: PostHog's order, by start. */
	blocks: SessionBlock[];
	/** Whether it was deleted: blocks written since are not played. */
	deleted: boolean;
}

/** A session's blocks, under every period. */
export async function sessionBlocks(
	store: RecordingStore,
	projectId: string,
	sessionId: string,
): Promise<SessionBlocks> {
	const listed = await Promise.all(
		RETENTIONS.map(async (retention) => ({
			retention,
			objects: await store.list(recordingSessionPrefix(retention, projectId, sessionId)),
		})),
	);
	const blocks: SessionBlock[] = [];
	let deleted = false;
	for (const { retention, objects } of listed) {
		const marker = recordingDeletedKey(retention, projectId, sessionId);
		for (const object of objects) {
			if (object.key === marker) {
				deleted = true;
				continue;
			}
			const span = recordingBlockSpan(object.key);
			if (span) blocks.push({ key: object.key, ...span, uploaded: object.uploaded, retention });
		}
	}
	blocks.sort((a, b) => a.start - b.start || a.end - b.end || (a.key < b.key ? -1 : 1));
	return { blocks, deleted };
}

/**
 * When a recording expires, as PostHog's does: the start of the day it began,
 * UTC, plus its longest period. Null without blocks.
 */
export function recordingExpiry(blocks: readonly SessionBlock[]): number | null {
	if (blocks.length === 0) return null;
	let start = Number.POSITIVE_INFINITY;
	let days = 0;
	for (const block of blocks) {
		start = Math.min(start, block.start);
		days = Math.max(days, RETENTION_DAYS[block.retention]);
	}
	return Math.floor(start / DAY_MS) * DAY_MS + days * DAY_MS;
}

/** Blocks read ahead of the one being sent. */
const READ_AHEAD = 4;

/** The blocks' bytes, as stored, in order, a few read ahead. */
async function* stored(store: RecordingStore, keys: readonly string[]): AsyncGenerator<Uint8Array> {
	const pending: Array<Promise<Uint8Array | null>> = [];
	let next = 0;
	const fill = () => {
		while (pending.length < READ_AHEAD && next < keys.length) {
			const read = store.get(keys[next++] as string);
			// Awaited below in turn; a read abandoned with the stream must not go unhandled.
			read.catch(() => {});
			pending.push(read);
		}
	};
	fill();
	for (let i = 0; i < keys.length; i++) {
		const bytes = await pending.shift();
		fill();
		if (!bytes) throw new Error(`block ${i} of ${keys.length} is gone`);
		yield bytes;
	}
}

async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
	const stream = new Blob([bytes as Uint8Array<ArrayBuffer>])
		.stream()
		.pipeThrough(new DecompressionStream("gzip"));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

const NEWLINE = 0x0a;

/**
 * The blocks decompressed, one after another: JSONL, a `[windowId, event]` a
 * line. The last block's trailing newline is dropped, as PostHog's
 * `rstrip(b"\n")` drops it.
 */
async function* jsonl(store: RecordingStore, keys: readonly string[]): AsyncGenerator<Uint8Array> {
	let i = 0;
	for await (const block of stored(store, keys)) {
		const lines = await gunzip(block);
		if (++i < keys.length) {
			yield lines;
			continue;
		}
		let end = lines.length;
		while (end > 0 && lines[end - 1] === NEWLINE) end--;
		yield lines.subarray(0, end);
	}
}

/** Each block as stored, behind its length: PostHog's `decompress=false`. */
async function* framed(store: RecordingStore, keys: readonly string[]): AsyncGenerator<Uint8Array> {
	for await (const block of stored(store, keys)) {
		const length = new Uint8Array(4);
		new DataView(length.buffer).setUint32(0, block.length, false);
		yield length;
		yield block;
	}
}

function streamOf(chunks: AsyncGenerator<Uint8Array>): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			try {
				const { value, done } = await chunks.next();
				if (done) controller.close();
				else controller.enqueue(value);
			} catch (error) {
				controller.error(error);
			}
		},
		async cancel() {
			await chunks.return(undefined);
		},
	});
}

/** Blocks, played back: decompressed as JSONL, or framed as stored. */
export function playback(
	store: RecordingStore,
	keys: readonly string[],
	decompress: boolean,
): ReadableStream<Uint8Array> {
	return streamOf(decompress ? jsonl(store, keys) : framed(store, keys));
}

export interface DeletePorts {
	store: RecordingStore;
	rows: RecordingRowSink;
	/**
	 * Hides the session's rows and console lines that arrived in this span,
	 * epoch ms, from every query: an equality delete on `block_key`, these
	 * blocks' keys, each listed under the project's own prefix, so that only
	 * its rows are hidden whatever another project's session is called. Says
	 * what it did.
	 */
	hide(
		session: { projectId: string; sessionId: string; blockKeys: readonly string[] },
		arrivals: { from: number; to: number },
	): Promise<unknown>;
}

export interface DeletedRecording {
	blocks: number;
	hidden: unknown;
	/** Whether a row with `is_deleted` was left, for rows still on their way. */
	tombstone: boolean;
}

/**
 * Deletes a session's recording: its rows hidden, its deletion marked, its
 * blocks deleted, in that order, so that a failure part way leaves it to be
 * deleted again. Null when it has no blocks: never recorded, expired, or
 * deleted already.
 */
export async function deleteRecording(
	projectId: string,
	sessionId: string,
	ports: DeletePorts,
	now: number,
): Promise<DeletedRecording | null> {
	const { blocks } = await sessionBlocks(ports.store, projectId, sessionId);
	if (blocks.length === 0) return null;
	let first = Number.POSITIVE_INFINITY;
	let last = 0;
	for (const block of blocks) {
		first = Math.min(first, block.uploaded);
		last = Math.max(last, block.uploaded);
	}
	// A row arrives after its block is written: within the roll, give or take clocks.
	const hidden = await ports.hide(
		{ projectId, sessionId, blockKeys: blocks.map((block) => block.key) },
		{ from: first - HOUR_MS, to: last + HOUR_MS },
	);
	const retentions = [...new Set(blocks.map((block) => block.retention))];
	await Promise.all(
		retentions.map((retention) =>
			ports.store.put(recordingDeletedKey(retention, projectId, sessionId), new Uint8Array()),
		),
	);
	const tombstone = now - last < ROWS_IN_FLIGHT_MS;
	if (tombstone) {
		const days = Math.max(...retentions.map((retention) => RETENTION_DAYS[retention]));
		await ports.rows.emit([tombstoneRow(projectId, sessionId, now, days)]);
	}
	await ports.store.delete(blocks.map((block) => block.key));
	return { blocks: blocks.length, hidden, tombstone };
}

/** PostHog's deletion row: the session, now, nothing counted, `is_deleted`. */
function tombstoneRow(
	projectId: string,
	sessionId: string,
	now: number,
	retentionDays: number,
): RecordingRow {
	return {
		session_id: sessionId,
		project_id: projectId,
		distinct_id: "",
		person_id: "",
		first_timestamp: now,
		last_timestamp: now,
		block_key: null,
		first_url: null,
		urls: [],
		click_count: 0,
		keypress_count: 0,
		mouse_activity_count: 0,
		active_milliseconds: 0,
		console_log_count: 0,
		console_warn_count: 0,
		console_error_count: 0,
		size: 0,
		event_count: 0,
		message_count: 0,
		snapshot_source: null,
		snapshot_library: null,
		snapshot_mode: null,
		retention_period_days: retentionDays,
		is_deleted: 1,
	};
}
