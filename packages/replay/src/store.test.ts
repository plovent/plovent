/**
 * A request's recordings, stored: blocks named where REPLAY.md §4 says, rows
 * that describe them, console lines beside them, and a request sent again
 * written over itself.
 */

import type { ConsoleLogRow, RecordingRow } from "@plovent/schema";
import { describe, expect, it } from "vitest";
import { decompressBlock } from "./block.ts";
import { readRecordings, recordingEvents, recordingSentAt } from "./request.ts";
import { type RecordingStore, storeRecordings } from "./store.ts";

const NOW = Date.parse("2026-10-01T12:00:00Z");

function memory() {
	const blocks = new Map<string, Uint8Array>();
	const rows: RecordingRow[] = [];
	const store: RecordingStore = {
		put: async (key, bytes) => void blocks.set(key, bytes),
		get: async (key) => blocks.get(key) ?? null,
		list: async (prefix) =>
			[...blocks.keys()]
				.filter((key) => key.startsWith(prefix))
				.sort()
				.map((key) => ({ key, uploaded: NOW })),
		delete: async (keys) => {
			for (const key of keys) blocks.delete(key);
		},
	};
	return {
		blocks,
		rows,
		ports: { store, rows: { emit: async (r: readonly RecordingRow[]) => void rows.push(...r) } },
	};
}

const request = (
	sessions: Array<{ id: string; uuid?: string; at?: number }>,
	more: readonly unknown[] = [],
) =>
	sessions.map(({ id, uuid, at = NOW }) => ({
		event: "$snapshot",
		uuid,
		properties: {
			distinct_id: "user",
			$session_id: id,
			$window_id: `window-${id}`,
			$snapshot_data: [
				{ type: 4, timestamp: at, data: { href: "https://example.com/a" } },
				{ type: 3, timestamp: at + 1000, data: { source: 2, type: 2 } },
				...more,
			],
		},
	}));

/** A console line, as posthog-js sends one. */
const consoleLine = (level: string, text: string, timestamp: number) => ({
	type: 6,
	timestamp,
	data: {
		plugin: "rrweb/console@1",
		payload: { level, trace: [], payload: [JSON.stringify(text)] },
	},
});

async function store(body: unknown, memoryStore = memory()) {
	const events = recordingEvents(body);
	const result = await storeRecordings(
		{
			projectId: "p1",
			personIdOf: async (distinctId) => `person-of-${distinctId}`,
			settings: { retention: "30d", console_logs: false },
			sessions: readRecordings(events, null),
			now: NOW,
			sentAt: null,
		},
		memoryStore.ports,
	);
	return { result, ...memoryStore };
}

describe("storeRecordings", () => {
	it("writes a block a session, under its retention, project and session, by its start", async () => {
		const uuid = "0192e72a-1dd2-7714-8000-8b3e4c123456";
		const { result, blocks, rows } = await store(request([{ id: "s1", uuid }, { id: "s2" }]));
		expect(result).toMatchObject({ blocks: 2, events: 4, dropped: {} });
		// Each block's gzipped bytes, kept 30 days: a month each.
		expect(result.byteMonths).toBe(
			[...blocks.values()].reduce((sum, block) => sum + block.byteLength, 0),
		);
		const keys = [...blocks.keys()].sort();
		expect(keys[0]).toBe(
			`recordings/30d/p1/s1/${NOW}-${NOW + 1000}-0192e72a1dd2771480008b3e4c123456`,
		);
		expect(keys[1]).toMatch(new RegExp(`^recordings/30d/p1/s2/${NOW}-${NOW + 1000}-[0-9a-f]{32}$`));

		const lines = await decompressBlock(blocks.get(keys[0] as string) as Uint8Array);
		expect(lines.split("\n")[0]).toBe(
			JSON.stringify([
				"window-s1",
				{ type: 4, timestamp: NOW, data: { href: "https://example.com/a" } },
			]),
		);
		const row = rows.find((r) => r.session_id === "s1");
		expect(row).toMatchObject({
			project_id: "p1",
			distinct_id: "user",
			person_id: "person-of-user",
			first_timestamp: NOW,
			last_timestamp: NOW + 1000,
			block_key: keys[0],
			first_url: "https://example.com/a",
			urls: ["https://example.com/a"],
			click_count: 1,
			event_count: 2,
			message_count: 1,
			snapshot_source: "web",
			retention_period_days: 30,
			is_deleted: 0,
		});
	});

	it("writes a request sent again over itself", async () => {
		const memoryStore = memory();
		const body = request([{ id: "s1", uuid: "0192e72a-1dd2-7714-8000-8b3e4c123456" }]);
		await store(structuredClone(body), memoryStore);
		await store(structuredClone(body), memoryStore);
		expect(memoryStore.blocks.size).toBe(1);
		// Its row twice: read once, by its block (REPLAY.md §4).
		expect(new Set(memoryStore.rows.map((r) => r.block_key)).size).toBe(1);
	});

	it("sends each block's console lines, with its own fields, before its rows", async () => {
		const order: string[] = [];
		const lines: ConsoleLogRow[] = [];
		const memoryStore = memory();
		const body = request(
			[{ id: "s1", uuid: "0192e72a-1dd2-7714-8000-8b3e4c123456" }],
			[consoleLine("warn", "careful", NOW + 500)],
		);
		await storeRecordings(
			{
				projectId: "p1",
				personIdOf: async (distinctId) => `person-of-${distinctId}`,
				settings: { retention: "90d", console_logs: true },
				sessions: readRecordings(recordingEvents(body), null),
				now: NOW,
				sentAt: null,
			},
			{
				store: memoryStore.ports.store,
				rows: {
					emit: async (rows) => {
						order.push("rows");
						memoryStore.rows.push(...rows);
					},
				},
				console: {
					emit: async (given) => {
						order.push("lines");
						lines.push(...given);
					},
				},
			},
		);
		expect(order).toEqual(["lines", "rows"]);
		expect(lines).toEqual([
			{
				project_id: "p1",
				session_id: "s1",
				distinct_id: "user",
				person_id: "person-of-user",
				timestamp: NOW + 500,
				level: "warn",
				message: '"careful"',
				block_key: memoryStore.rows[0]?.block_key,
				retention_period_days: 90,
			},
		]);
		expect(memoryStore.rows[0]?.console_warn_count).toBe(1);
	});

	it("counts console lines and keeps none where nothing takes them", async () => {
		const memoryStore = memory();
		const body = request([{ id: "s1" }], [consoleLine("error", "oops", NOW)]);
		await storeRecordings(
			{
				projectId: "p1",
				personIdOf: async () => "person",
				settings: { retention: "30d", console_logs: true },
				sessions: readRecordings(recordingEvents(body), null),
				now: NOW,
				sentAt: null,
			},
			memoryStore.ports,
		);
		expect(memoryStore.rows[0]?.console_error_count).toBe(1);
	});

	it("keeps nothing of a session PostHog's consumer would drop, and says why", async () => {
		const { result, blocks, rows } = await store(
			request([{ id: "s1", at: NOW - 8 * 86_400_000 }, { id: "s2" }]),
		);
		expect(result.dropped).toEqual({ message_timestamp_diff_too_large: 1 });
		expect([blocks.size, rows.length]).toEqual([1, 1]);
	});
});

describe("recordingSentAt", () => {
	it("is the first event's, else the query's", () => {
		const iso = "2024-01-02T03:04:05.678Z";
		expect(recordingSentAt([{ sent_at: iso }], new URLSearchParams())).toBe(Date.parse(iso));
		expect(recordingSentAt([{}], new URLSearchParams("sent_at=1704164645678"))).toBe(1704164645678);
		expect(recordingSentAt([{}], new URLSearchParams("_=1704164645678"))).toBe(1704164645678);
		// A number in the body is not one capture reads.
		expect(recordingSentAt([{ sent_at: 1704164645678 }], new URLSearchParams())).toBeNull();
	});
});

describe("a block's experiment arms", () => {
	it("files each session's row under the arms its batches name, the last that names any; none from posthog-js", async () => {
		const body = request([{ id: "s1" }, { id: "s1" }, { id: "s2" }]);
		const props = (i: number) => (body[i] as { properties: Record<string, unknown> }).properties;
		props(0).$feature_variants = { hero: "control" };
		props(1).$feature_variants = { hero: "b", pricing: "test" };
		const { rows } = await store(body);
		const bySession = Object.fromEntries(rows.map((row) => [row.session_id, row.exposures]));
		expect(bySession).toEqual({ s1: '{"hero":"b","pricing":"test"}', s2: null });
	});
});
