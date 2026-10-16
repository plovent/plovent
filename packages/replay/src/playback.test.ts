/**
 * A recording read back and deleted. The read-out cases are PostHog's
 * (MIT, (c) PostHog Inc.), commit 6e7cc9fffbd5e1ec4e3aa947adea9de46aa962c2:
 * `posthog/session_recordings/test/test_session_recording_snapshots_api_blob_v2.py`
 * (`test_blob_v2_decompressed_blocks_with_trailing_newlines_concatenate_cleanly`,
 * `test_blob_v2_decompress_false_returns_length_prefixed_format`), with
 * gzip where PostHog stores Snappy.
 */

import { gunzipSync } from "node:zlib";
import {
	type RecordingRetention,
	type RecordingRow,
	recordingBlockKey,
	recordingDeletedKey,
	recordingSessionPrefix,
} from "@plovent/schema";
import { describe, expect, it } from "vitest";
import { compressBlock } from "./block.ts";
import {
	type DeletePorts,
	deleteRecording,
	playback,
	ROWS_IN_FLIGHT_MS,
	recordingExpiry,
	sessionBlocks,
} from "./playback.ts";
import type { RecordingStore } from "./store.ts";

const NOW = Date.parse("2026-10-01T12:00:00Z");
const DAY = 86_400_000;
const SESSION = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";

/** Blocks in memory, each written at the clock's time, every call in order. */
function memory(clock = { now: NOW }) {
	const blocks = new Map<string, { bytes: Uint8Array; uploaded: number }>();
	const calls: string[] = [];
	const store: RecordingStore = {
		put: async (key, bytes) => {
			calls.push(`put ${key}`);
			blocks.set(key, { bytes, uploaded: clock.now });
		},
		get: async (key) => blocks.get(key)?.bytes ?? null,
		list: async (prefix) =>
			[...blocks.entries()]
				.filter(([key]) => key.startsWith(prefix))
				.sort(([a], [b]) => (a < b ? -1 : 1))
				.map(([key, { uploaded }]) => ({ key, uploaded })),
		delete: async (keys) => {
			calls.push(`delete ${keys.length}`);
			for (const key of keys) blocks.delete(key);
		},
	};
	return { blocks, calls, store, clock };
}

async function write(
	store: RecordingStore,
	lines: string,
	start: number,
	end: number,
	{
		retention = "30d",
		suffix = "a".repeat(32),
		session = SESSION,
		project = "p1",
	}: { retention?: RecordingRetention; suffix?: string; session?: string; project?: string } = {},
): Promise<string> {
	const key = recordingBlockKey(retention, project, session, start, end, suffix);
	await store.put(key, await compressBlock(lines));
	return key;
}

async function bytesOf(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

describe("sessionBlocks", () => {
	it("lists a session's blocks under every period, by start, and nobody else's", async () => {
		const { store } = memory();
		const late = await write(store, "x\n", NOW - 1000, NOW, { suffix: "b".repeat(32) });
		const early = await write(store, "x\n", NOW - 5000, NOW - 4000, { retention: "1y" });
		await write(store, "x\n", NOW - 9000, NOW, { session: "another" });
		const { blocks, deleted } = await sessionBlocks(store, "p1", SESSION);
		expect(blocks.map((b) => [b.key, b.start, b.end, b.retention])).toEqual([
			[early, NOW - 5000, NOW - 4000, "1y"],
			[late, NOW - 1000, NOW, "30d"],
		]);
		expect(deleted).toBe(false);
	});

	it("says a session was deleted, by the marker its deletion left", async () => {
		const { store } = memory();
		await store.put(recordingDeletedKey("30d", "p1", SESSION), new Uint8Array());
		const { blocks, deleted } = await sessionBlocks(store, "p1", SESSION);
		expect(blocks).toEqual([]);
		expect(deleted).toBe(true);
	});
});

describe("recordingExpiry", () => {
	it("is the start of the day it began, plus its longest period, as PostHog's", async () => {
		const { store } = memory();
		const start = Date.parse("2026-09-30T23:30:00Z");
		await write(store, "x\n", start, start + 3_600_000);
		await write(store, "x\n", start + 7_200_000, start + 7_300_000, { retention: "90d" });
		const { blocks } = await sessionBlocks(store, "p1", SESSION);
		expect(new Date(recordingExpiry(blocks) as number).toISOString()).toBe(
			"2026-12-29T00:00:00.000Z",
		);
		expect(recordingExpiry([])).toBeNull();
	});
});

describe("playback", () => {
	it("concatenates decompressed blocks cleanly, the last newline dropped (PostHog's test)", async () => {
		const { store } = memory();
		const keys = [
			await write(store, '{"timestamp": 1000}\n{"timestamp": 2000}\n', 1000, 2000),
			await write(store, '{"timestamp": 3000}\n{"timestamp": 4000}\n', 3000, 4000, {
				suffix: "b".repeat(32),
			}),
		];
		const text = new TextDecoder().decode(await bytesOf(playback(store, keys, true)));
		expect(text).toBe(
			'{"timestamp": 1000}\n{"timestamp": 2000}\n{"timestamp": 3000}\n{"timestamp": 4000}',
		);
	});

	it("frames each block as stored behind its length, big-endian (PostHog's test)", async () => {
		const { store, blocks } = memory();
		const lines = [
			'{"timestamp": 1000, "type": "snapshot1"}',
			'{"timestamp": 2000, "type": "snapshot2"}\n{"timestamp": 2500, "type": "snapshot2b"}',
			'{"timestamp": 3000, "type": "snapshot3"}',
		];
		const keys: string[] = [];
		for (const [i, text] of lines.entries()) {
			keys.push(await write(store, text, i * 1000, i * 1000 + 1, { suffix: String(i).repeat(32) }));
		}
		const bytes = await bytesOf(playback(store, keys, false));
		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		let offset = 0;
		for (const [i, key] of keys.entries()) {
			const length = view.getUint32(offset, false);
			offset += 4;
			const block = bytes.subarray(offset, offset + length);
			offset += length;
			expect(block).toEqual(blocks.get(key)?.bytes);
			expect(gunzipSync(block).toString("utf8")).toBe(lines[i]);
		}
		expect(offset).toBe(bytes.length);
	});

	it("fails the stream when a block is gone", async () => {
		const { store } = memory();
		const key = await write(store, "x\n", 1000, 2000);
		await expect(
			bytesOf(playback(store, [key, `${key.slice(0, -32)}${"f".repeat(32)}`], true)),
		).rejects.toThrow(/block 1 of 2 is gone/);
	});
});

describe("deleteRecording", () => {
	function ports(store: RecordingStore) {
		const rows: RecordingRow[] = [];
		const hidden: Array<{
			session: Parameters<DeletePorts["hide"]>[0];
			arrivals: { from: number; to: number };
		}> = [];
		const calls: string[] = [];
		const deleting: DeletePorts = {
			store,
			rows: { emit: async (r) => void rows.push(...r) },
			hide: async (session, arrivals) => {
				calls.push("hide");
				hidden.push({ session, arrivals });
				return { rows: 2, partitions: 1, delete_files: 1 };
			},
		};
		return { deleting, rows, hidden, calls };
	}

	it("hides the rows where they arrived, by its blocks, marks the deletion, then deletes them", async () => {
		const memo = memory({ now: NOW - DAY });
		const first = await write(memo.store, "x\n", NOW - DAY - 60_000, NOW - DAY);
		memo.clock.now = NOW - DAY + 30_000;
		const second = await write(memo.store, "y\n", NOW - DAY, NOW - DAY + 20_000, {
			suffix: "b".repeat(32),
		});
		// Another site's session of the same id: not this project's to hide, nor to delete.
		const elsewhere = await write(memo.store, "z\n", NOW - DAY, NOW - DAY + 1, { project: "p2" });
		memo.calls.length = 0;
		const { deleting, rows, hidden, calls } = ports(memo.store);
		const deleted = await deleteRecording("p1", SESSION, deleting, NOW);
		expect(deleted).toEqual({
			blocks: 2,
			hidden: { rows: 2, partitions: 1, delete_files: 1 },
			tombstone: false,
		});
		// The project's own blocks' keys: a delete by them reaches nobody else's rows.
		expect(hidden).toEqual([
			{
				session: { projectId: "p1", sessionId: SESSION, blockKeys: [first, second] },
				arrivals: { from: NOW - DAY - 3_600_000, to: NOW - DAY + 30_000 + 3_600_000 },
			},
		]);
		expect(memo.blocks.has(elsewhere)).toBe(true);
		expect([...calls, ...memo.calls]).toEqual([
			"hide",
			`put ${recordingDeletedKey("30d", "p1", SESSION)}`,
			"delete 2",
		]);
		// Long finished: no row can still be on its way, so no tombstone.
		expect(rows).toEqual([]);
		const after = await sessionBlocks(memo.store, "p1", SESSION);
		expect(after).toEqual({ blocks: [], deleted: true });
	});

	it("leaves PostHog's tombstone row when the session may still have rows on their way", async () => {
		const memo = memory({ now: NOW - 60_000 });
		await write(memo.store, "x\n", NOW - 120_000, NOW - 61_000, { retention: "90d" });
		const { deleting, rows } = ports(memo.store);
		const deleted = await deleteRecording("p1", SESSION, deleting, NOW);
		expect(deleted?.tombstone).toBe(true);
		expect(rows).toEqual([
			expect.objectContaining({
				session_id: SESSION,
				project_id: "p1",
				distinct_id: "",
				person_id: "",
				first_timestamp: NOW,
				last_timestamp: NOW,
				block_key: null,
				event_count: 0,
				retention_period_days: 90,
				is_deleted: 1,
			}),
		]);
		expect(NOW - (NOW - 60_000)).toBeLessThan(ROWS_IN_FLIGHT_MS);
	});

	it("finds nothing to delete in a session without blocks, and deletes what arrived after", async () => {
		const memo = memory();
		const { deleting } = ports(memo.store);
		expect(await deleteRecording("p1", SESSION, deleting, NOW)).toBeNull();

		// Deleted while recording: a block written after it lands beside the marker.
		await memo.store.put(recordingDeletedKey("30d", "p1", SESSION), new Uint8Array());
		await write(memo.store, "late\n", NOW - 1000, NOW);
		expect((await deleteRecording("p1", SESSION, deleting, NOW))?.blocks).toBe(1);
		expect([...memo.blocks.keys()]).toEqual([recordingDeletedKey("30d", "p1", SESSION)]);
		expect(recordingSessionPrefix("30d", "p1", SESSION)).toBe(`recordings/30d/p1/${SESSION}/`);
	});
});
