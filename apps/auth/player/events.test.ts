/**
 * How the player reads a recorded event before rrweb's Replayer sees it
 * (`events.ts`). The decompression cases are PostHog's own
 * (common/replay-shared/src/snapshot-processing/decompress.test.ts at
 * 7010e51660030249f57b81af64b48e408be9fff5, MIT, (c) PostHog Inc.), gzip
 * alone, as the player inflates gzip alone; the rest hold its checks that
 * drop what the Replayer would throw on, and its chunking of large mutations
 * (process-all-snapshots.ts, chunk-large-mutations.ts).
 */

import { gzipSync, strFromU8, strToU8 } from "fflate";
import { describe, expect, it } from "vitest";
import {
	chunkMutation,
	decompressEvent,
	MUTATION_CHUNK_SIZE,
	playable,
	type RecordedEvent,
	readEvent,
} from "./events.ts";

const FULL_SNAPSHOT_DATA = { node: { id: 1, tag: "div" }, initialOffset: { left: 0, top: 16 } };
const TEXTS = [{ id: 5, value: "hello" }];

/** What the SDKs send: a field's JSON, gzipped, as latin1 text. */
const gzipWire = (value: unknown): string =>
	strFromU8(gzipSync(strToU8(JSON.stringify(value))), true);

describe("decompressEvent, as PostHog's player", () => {
	it("decompresses a full snapshot compressed as gzip (SDK capture format)", () => {
		const event = { cv: "2024-10", type: 2, timestamp: 1, data: gzipWire(FULL_SNAPSHOT_DATA) };
		expect((decompressEvent(event) as RecordedEvent).data).toEqual(FULL_SNAPSHOT_DATA);
	});

	it("decompresses every field of a mutation", () => {
		const event = {
			cv: "2024-10",
			type: 3,
			timestamp: 1,
			data: {
				source: 0,
				texts: gzipWire(TEXTS),
				adds: gzipWire([]),
				attributes: gzipWire([{ id: 9, attributes: { class: "a" } }]),
				removes: gzipWire([{ parentId: 1, id: 2 }]),
			},
		};
		expect((decompressEvent(event) as RecordedEvent).data).toEqual({
			source: 0,
			texts: TEXTS,
			adds: [],
			attributes: [{ id: 9, attributes: { class: "a" } }],
			removes: [{ parentId: 1, id: 2 }],
		});
	});

	it("decompresses a style sheet rule's adds and removes", () => {
		const adds = [{ rule: "a { color: red }", index: 0 }];
		const event = {
			cv: "2024-10",
			type: 3,
			timestamp: 1,
			data: { source: 8, id: 4, adds: gzipWire(adds), removes: undefined },
		};
		expect((decompressEvent(event) as RecordedEvent).data).toEqual({
			source: 8,
			id: 4,
			adds,
			removes: undefined,
		});
	});

	it("passes the event through when the payload is not gzip", () => {
		const event = { cv: "2024-10", type: 2, timestamp: 1, data: "not a compressed frame" };
		expect(decompressEvent(event)).toBe(event);
	});

	it("passes through an event that is not compressed, or of a version it does not know", () => {
		const plain = { type: 2, timestamp: 1, data: FULL_SNAPSHOT_DATA };
		expect(decompressEvent(plain)).toBe(plain);
		const unknown = { cv: "2026-01", type: 2, timestamp: 1, data: gzipWire(FULL_SNAPSHOT_DATA) };
		expect(decompressEvent(unknown)).toBe(unknown);
	});
});

describe("what the Replayer is given", () => {
	it("leaves out a full snapshot with no node to build, and an event that is not one", () => {
		expect(playable({ type: 2, timestamp: 1, data: "still gzip" })).toBe(false);
		expect(playable({ type: 2, timestamp: 1, data: { initialOffset: {} } })).toBe(false);
		expect(playable({ type: 2, timestamp: 1, data: FULL_SNAPSHOT_DATA })).toBe(true);
		expect(playable({ type: 4, data: {} })).toBe(false);
		expect(playable(["w1", { type: 4 }])).toBe(false);
		expect(playable({ type: 4, timestamp: 1, data: { width: 1, height: 1 } })).toBe(true);
	});

	it("leaves out a mutation or a style sheet rule still holding compressed text", () => {
		const mutation = { source: 0, adds: [], removes: [], texts: [], attributes: "gzip" };
		expect(playable({ type: 3, timestamp: 1, data: mutation })).toBe(false);
		expect(playable({ type: 3, timestamp: 1, data: { ...mutation, attributes: [] } })).toBe(true);
		expect(playable({ type: 3, timestamp: 1, data: { source: 8, adds: "gzip" } })).toBe(false);
		// Other sources have no compressed fields to hold.
		expect(playable({ type: 3, timestamp: 1, data: { source: 2, texts: "a" } })).toBe(true);
	});

	it("reads a compressed event whole, and drops one that would not inflate", () => {
		const good = { cv: "2024-10", type: 2, timestamp: 1, data: gzipWire(FULL_SNAPSHOT_DATA) };
		expect(readEvent(good)).toEqual([{ ...good, data: FULL_SNAPSHOT_DATA }]);
		expect(readEvent({ ...good, data: gzipWire(FULL_SNAPSHOT_DATA).slice(0, 20) })).toEqual([]);
	});
});

describe("large mutations, as PostHog's player splits them", () => {
	const adds = Array.from({ length: MUTATION_CHUNK_SIZE * 2 + 1 }, (_, id) => ({
		parentId: 1,
		nextId: null,
		node: { type: 3, id: id + 10, textContent: "x" },
	}));
	const mutation: RecordedEvent = {
		type: 3,
		timestamp: 5,
		delay: 7,
		data: {
			source: 0,
			adds,
			removes: [{ parentId: 1, id: 2 }],
			texts: TEXTS,
			attributes: [{ id: 3, attributes: { class: "b" } }],
		},
	};

	it("splits the adds, removals with the first and texts and attributes with the last", () => {
		const chunks = chunkMutation(mutation);
		expect(chunks).toHaveLength(3);
		const data = chunks.map((chunk) => chunk.data as Record<string, unknown[]>);
		expect(data.map((d) => d.adds?.length)).toEqual([MUTATION_CHUNK_SIZE, MUTATION_CHUNK_SIZE, 1]);
		expect(data.map((d) => d.removes?.length)).toEqual([1, 0, 0]);
		expect(data.map((d) => d.texts)).toEqual([[], [], TEXTS]);
		expect(data.map((d) => d.attributes?.length)).toEqual([0, 0, 1]);
		expect(chunks.every((chunk) => chunk.timestamp === 5 && chunk.delay === 7)).toBe(true);
		expect(data.flatMap((d) => d.adds)).toEqual(adds);
	});

	it("leaves one of no more than the limit alone", () => {
		const small = { ...mutation, data: { ...(mutation.data as object), adds: adds.slice(0, 3) } };
		expect(chunkMutation(small)).toEqual([small]);
	});
});
