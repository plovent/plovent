/**
 * A recording's blocks read as the player reads them (`blocks.ts`), in
 * workerd: framed as the API's playback sends them with `decompress=false`,
 * however the bytes arrive, then each block inflated, split and parsed.
 *
 * Both recorders' recordings go the whole way: sent to `/s/` as the SDK sent
 * them, stored as plovent stores them (`@plovent/replay`), played back
 * framed, and read here into the events that were recorded, each compressed
 * one inflated. posthog-js's is its own recording in Chrome
 * (conformance/session-replay); `@plovent/browser`'s is compressed by its
 * recorder's own code (`packages/browser/src/replay/compression.ts`), with the
 * browser's gzip and with fflate's, from PostHog's capture fixture.
 */

import { gzipSync, strFromU8, strToU8 } from "fflate";
import { describe, expect, it } from "vitest";
import posthogJs from "../../../conformance/session-replay/posthog-js@1.435.6.json";
import {
	MemoryRecordingSink,
	MemoryRecordingStore,
} from "../../../packages/adapters/src/recordings.ts";
import {
	playback,
	readRecordings,
	recordingEvents,
	recordingSentAt,
	sessionBlocks,
	storeRecordings,
} from "../../../packages/replay/src/index.ts";
import captured from "../../../packages/replay/src/fixtures/single_replay_event_payload.json";
import { framedBlocks, type Line, readBlock } from "./blocks.ts";
import type { RecordedEvent } from "./events.ts";

/** A recorded event, as the recorder's code takes one. */
type eventWithTime = RecordedEvent & { data: unknown };

/**
 * `@plovent/browser`'s recorder, imported by a path this file's typecheck
 * does not follow: it is typed against the DOM, and this against Workers, as
 * the conformance tests import it. Typed here by what the test uses.
 */
const RECORDER = "../../../packages/browser/src/replay";
const inRecorder = (file: string) => new URL(`${RECORDER}/${file}`, import.meta.url).pathname;
const recorder = async () => {
	// Module functions, not methods: typed as properties, so that taking them out binds nothing.
	const compression = (await import(/* @vite-ignore */ inRecorder("compression.ts"))) as {
		compressEventAsync: (event: eventWithTime) => Promise<{ event: RecordedEvent }>;
		compressEventSync: (event: eventWithTime) => { event: RecordedEvent };
	};
	const gzip = (await import(/* @vite-ignore */ inRecorder("sync-gzip.ts"))) as {
		useSyncGzip: (
			gzip: { gzipSync: unknown; strToU8: unknown; strFromU8: unknown } | undefined,
		) => void;
	};
	return { ...compression, ...gzip };
};

/** Bytes as a stream, in pieces of `size`. */
function streamOf(bytes: Uint8Array, size: number): ReadableStream<Uint8Array> {
	let at = 0;
	return new ReadableStream({
		pull(controller) {
			if (at >= bytes.length) {
				controller.close();
				return;
			}
			controller.enqueue(bytes.slice(at, at + size));
			at += size;
		},
	});
}

/** Blocks behind their lengths, as the API frames them. */
function framed(blocks: Uint8Array[]): Uint8Array {
	const out = new Uint8Array(blocks.reduce((sum, block) => sum + 4 + block.length, 0));
	let at = 0;
	for (const block of blocks) {
		new DataView(out.buffer).setUint32(at, block.length, false);
		out.set(block, at + 4);
		at += 4 + block.length;
	}
	return out;
}

const block = (lines: unknown[]) =>
	gzipSync(
		strToU8(
			lines.map((line) => `${typeof line === "string" ? line : JSON.stringify(line)}\n`).join(""),
		),
	);

async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
	const out: T[] = [];
	for await (const item of items) out.push(item);
	return out;
}

/** A field as the SDKs compress it, inflated another way: the browser's own gzip. */
async function inflated(latin1: unknown): Promise<unknown> {
	if (typeof latin1 !== "string") return latin1;
	const stream = new Blob([strToU8(latin1, true) as Uint8Array<ArrayBuffer>])
		.stream()
		.pipeThrough(new DecompressionStream("gzip"));
	return JSON.parse(await new Response(stream).text());
}

/** What an event should read as: its compressed fields inflated, as PostHog's player inflates them. */
async function expected(event: Record<string, unknown>): Promise<Record<string, unknown>> {
	if (event.cv !== "2024-10") return event;
	if (event.type === 2) return { ...event, data: await inflated(event.data) };
	const data = event.data as Record<string, unknown>;
	const fields =
		data.source === 0 ? ["adds", "removes", "texts", "attributes"] : ["adds", "removes"];
	const out = { ...data };
	for (const field of fields) out[field] = await inflated(data[field]);
	return { ...event, data: out };
}

/** A request's recordings stored as `/s/` stores them, then played back framed, as the player is sent them. */
async function storedAndPlayedBack(
	requests: Array<{ body: unknown; at: number; query?: string; userAgent?: string }>,
): Promise<Uint8Array> {
	let now = 0;
	const store = new MemoryRecordingStore(() => now);
	let session = "";
	for (const request of requests) {
		now = request.at;
		const events = recordingEvents(request.body);
		const sessions = readRecordings(events, request.userAgent ?? null);
		session = sessions[0]?.sessionId ?? session;
		await storeRecordings(
			{
				projectId: "p1",
				personIdOf: async (distinctId) => `person-${distinctId}`,
				settings: { retention: "30d", console_logs: true },
				sessions,
				now: request.at,
				sentAt: recordingSentAt(events, new URLSearchParams(request.query ?? "")),
			},
			{ store, rows: new MemoryRecordingSink() },
		);
	}
	const { blocks } = await sessionBlocks(store, "p1", session);
	const stream = playback(
		store,
		blocks.map((stored) => stored.key),
		false,
	);
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function linesOf(bytes: Uint8Array, piece = 4096): Promise<Line[]> {
	const lines: Line[] = [];
	for await (const one of framedBlocks(streamOf(bytes, piece)))
		lines.push(...(await readBlock(one)));
	return lines;
}

/** An event read back, less its compression's version, which the recorder adds and rrweb ignores. */
function withoutVersion(event: RecordedEvent): RecordedEvent {
	const read = { ...event };
	delete read.cv;
	return read;
}

describe("framed blocks", () => {
	const first = block([["w1", { type: 4, timestamp: 1, data: { width: 1, height: 1 } }]]);
	const second = block([["w1", { type: 3, timestamp: 2, data: { source: 2 } }]]);
	const bytes = framed([first, second]);

	it("come out whole, however the bytes arrive", async () => {
		for (const piece of [1, 3, 7, 64, bytes.length]) {
			expect(await collect(framedBlocks(streamOf(bytes, piece)))).toEqual([first, second]);
		}
	});

	it("refuse a stream that ends inside a block", async () => {
		await expect(collect(framedBlocks(streamOf(bytes.slice(0, -1), 16)))).rejects.toThrow(
			"cut short",
		);
		await expect(
			collect(framedBlocks(streamOf(bytes.slice(0, first.length + 6), 16))),
		).rejects.toThrow("cut short");
	});
});

describe("a block's lines", () => {
	it("are read in time order, as recorded where times are equal, passing over what does not read", async () => {
		const lines = await readBlock(
			block([
				["w1", { type: 3, timestamp: 30, data: { source: 2, id: "late" } }],
				"not json",
				{ window: "w1", event: {} },
				["w2", { type: 3, timestamp: 10, data: { source: 2, id: "first" } }],
				["w1", { type: 3, timestamp: 20, data: { source: 2, id: "a" } }],
				["w1", { type: 2, timestamp: 20, data: "gzip that never was" }],
				["w2", { type: 3, timestamp: 20, data: { source: 2, id: "b" } }],
				"",
			]),
		);
		expect(
			lines.map(({ windowId, event }) => [windowId, (event.data as { id: string }).id]),
		).toEqual([
			["w2", "first"],
			["w1", "a"],
			["w2", "b"],
			["w1", "late"],
		]);
	});
});

describe("posthog-js's recording, in Chrome", () => {
	interface Request {
		at: number;
		query: string;
		headers: Record<string, string>;
		body: string;
	}
	const requests = (posthogJs as { requests: Request[] }).requests;

	/** A request's body as sent: gzip, as posthog-js sends it. */
	async function bodyOf(request: Request): Promise<unknown> {
		const bytes = Uint8Array.from(atob(request.body), (c) => c.charCodeAt(0));
		const text =
			bytes[0] === 0x1f && bytes[1] === 0x8b
				? await new Response(
						new Blob([bytes as Uint8Array<ArrayBuffer>])
							.stream()
							.pipeThrough(new DecompressionStream("gzip")),
					).text()
				: new TextDecoder().decode(bytes);
		return JSON.parse(text);
	}

	it("reads back every event it recorded, in order, each compressed one inflated", async () => {
		const bodies = await Promise.all(requests.map(bodyOf));
		const bytes = await storedAndPlayedBack(
			requests.map((request, i) => ({
				body: bodies[i],
				at: request.at,
				query: request.query,
				userAgent: request.headers["user-agent"],
			})),
		);
		const sent = (bodies as Array<Array<{ properties: Record<string, unknown> }>>)
			.flat()
			.map((event) => ({
				window: event.properties.$window_id as string,
				events: [event.properties.$snapshot_data].flat() as Array<Record<string, unknown>>,
			}));
		const want = await Promise.all(
			sent.flatMap(({ window, events }) =>
				events.map(async (event) => ({ windowId: window, event: await expected(event) })),
			),
		);
		// As played: in time order, as recorded where times are equal.
		want.sort((a, b) => (a.event.timestamp as number) - (b.event.timestamp as number));
		for (const piece of [1 << 16, 13]) {
			const lines = await linesOf(bytes, piece);
			expect(lines).toEqual(want);
		}
		// Its two pages' full snapshots were compressed, and are no longer: a document each.
		const compressed = sent
			.flatMap(({ events }) => events)
			.filter((event) => event.cv === "2024-10");
		expect(compressed.map((event) => event.type)).toEqual([2, 2]);
		const lines = await linesOf(bytes);
		const full = lines.filter(({ event }) => event.type === 2);
		expect(full.length).toBe(2);
		for (const { event } of full) {
			expect((event.data as { node: { type: number } }).node.type).toBe(0);
		}
		for (const { event } of lines.filter(({ event }) => event.type === 3)) {
			const data = event.data as Record<string, unknown>;
			if (data.source === 0) expect(Array.isArray(data.adds)).toBe(true);
		}
	});
});

describe("@plovent/browser's recording, compressed by its recorder", () => {
	const at = Date.parse("2026-10-16T09:12:05.000Z");
	// A page's meta and full snapshot, PostHog's captured mutations moved to follow them, a
	// style sheet rule and a click: every kind the recorder compresses, and one it does not.
	const mutations = (captured as { properties: { $snapshot_data: Array<Record<string, unknown>> } })
		.properties.$snapshot_data;
	const recorded = [
		{ type: 4, timestamp: at, data: { href: "https://shop.example/", width: 1280, height: 720 } },
		{
			type: 2,
			timestamp: at + 1,
			data: {
				node: {
					type: 0,
					id: 1,
					childNodes: [
						{
							type: 2,
							id: 2,
							tagName: "html",
							attributes: { lang: "en" },
							childNodes: [
								{
									type: 2,
									id: 3,
									tagName: "body",
									attributes: {},
									childNodes: [{ type: 3, id: 4, textContent: "Checkout" }],
								},
							],
						},
					],
				},
				initialOffset: { top: 0, left: 0 },
			},
		},
		...mutations.map((mutation, i) => ({ ...mutation, timestamp: at + 100 + i })),
		{
			type: 3,
			timestamp: at + 900,
			data: { source: 8, id: 7, adds: [{ rule: "body { color: red }", index: 0 }] },
		},
		{ type: 3, timestamp: at + 1000, data: { source: 2, type: 2, id: 4, x: 10, y: 10 } },
	] as unknown as eventWithTime[];

	/** The request the library sends for them, as `/s/` takes it. */
	const requestOf = (events: unknown[]) => [
		{
			event: "$snapshot",
			properties: {
				distinct_id: "visitor-1",
				$session_id: "0199b2c8-0000-7000-8000-00000000dddd",
				$window_id: "0199b2c8-0000-7000-8000-00000000eeee",
				$lib: "plovent-browser",
				$snapshot_data: events,
			},
		},
	];

	it.each([
		[
			"the browser's own gzip",
			async (event: eventWithTime) => (await (await recorder()).compressEventAsync(event)).event,
		],
		[
			"fflate's",
			async (event: eventWithTime) => {
				const { compressEventSync, useSyncGzip } = await recorder();
				useSyncGzip({ gzipSync, strToU8, strFromU8 });
				try {
					return compressEventSync(event).event;
				} finally {
					useSyncGzip(undefined);
				}
			},
		],
	])("reads back what it recorded, compressed with %s", async (_, compress) => {
		const sent = await Promise.all(recorded.map(compress));
		// Every event of a kind it compresses was: full snapshots, mutations and style sheet rules.
		const compressible = recorded.filter(
			(event) =>
				event.type === 2 ||
				(event.type === 3 && [0, 8].includes((event.data as { source: number }).source)),
		);
		expect(compressible.length).toBeGreaterThan(10);
		expect(sent.filter((event) => "cv" in event)).toHaveLength(compressible.length);
		const bytes = await storedAndPlayedBack([
			{ body: requestOf(sent), at: at + 2000, userAgent: "Mozilla/5.0" },
		]);
		const lines = await linesOf(bytes, 512);
		expect(lines.map(({ windowId }) => windowId)).toEqual(
			recorded.map(() => "0199b2c8-0000-7000-8000-00000000eeee"),
		);
		expect(lines.map(({ event }) => withoutVersion(event))).toEqual(recorded);
	});
});
