import type { Event } from "@plovent/schema";
import { describe, expect, it } from "vitest";
import {
	chunkRecords,
	type EventRecord,
	PartialEmitError,
	PipelinesSink,
	toRecord,
} from "./sink-pipelines.ts";

function event(overrides: Partial<Event> = {}): Event {
	return {
		event_id: "evt_1",
		project_id: "proj_1",
		event: "$pageview",
		timestamp: Date.parse("2026-09-17T12:00:00.000Z"),
		ingested_at: Date.parse("2026-09-17T12:00:01.000Z"),
		distinct_id: "visitor_1",
		person_id: "person_1",
		person_key: "0123456789abcdef",
		session_id: "sess_1",
		window_id: null,
		properties: "{}",
		person_properties: "{}",
		person_created_at: Date.parse("2026-09-01T08:30:00.000Z"),
		person_mode: "full",
		groups: "{}",
		elements_chain: null,
		lib: "web",
		lib_version: "1.0.0",
		url: "https://example.com/",
		host: "example.com",
		pathname: "/",
		referrer: null,
		country: "GB",
		region: null,
		city: null,
		browser: null,
		os: null,
		device_type: null,
		referring_domain: null,
		utm_source: null,
		utm_medium: null,
		utm_campaign: null,
		utm_term: null,
		utm_content: null,
		decision_id: null,
		sample_interval: null,
		...overrides,
	};
}

function record(bytes: number): EventRecord {
	return toRecord(event({ properties: JSON.stringify({ pad: "x".repeat(bytes) }) }));
}

describe("toRecord", () => {
	it("sends timestamps as RFC 3339 so the unit is never guessed", () => {
		const r = toRecord(event());
		expect(r.timestamp).toBe("2026-09-17T12:00:00.000Z");
		expect(r.ingested_at).toBe("2026-09-17T12:00:01.000Z");
		expect(r.person_created_at).toBe("2026-09-01T08:30:00.000Z");
	});

	it("keeps a missing person's creation time null rather than the epoch", () => {
		expect(toRecord(event({ person_created_at: null })).person_created_at).toBeNull();
	});
});

describe("chunkRecords", () => {
	it("keeps a small batch in one chunk", () => {
		const chunks = chunkRecords([record(10), record(10), record(10)], 4_000_000);
		expect(chunks).toHaveLength(1);
		expect(chunks[0]).toHaveLength(3);
	});

	it("splits a batch that would exceed the payload limit", () => {
		// Four records of ~1000 bytes each against a 2500-byte ceiling.
		const chunks = chunkRecords([record(1000), record(1000), record(1000), record(1000)], 2500);

		expect(chunks.length).toBeGreaterThan(1);
		for (const chunk of chunks) {
			const size = new TextEncoder().encode(JSON.stringify(chunk)).length;
			expect(size).toBeLessThanOrEqual(2500 + 100); // array brackets, not counted per record
		}
	});

	it("loses no records when splitting", () => {
		const input = Array.from({ length: 50 }, (_, i) =>
			toRecord(
				event({ event_id: `evt_${i}`, properties: JSON.stringify({ pad: "x".repeat(500) }) }),
			),
		);
		const chunks = chunkRecords(input, 3000);
		const flat = chunks.flat();

		expect(flat).toHaveLength(50);
		expect(flat.map((r) => r.event_id)).toEqual(input.map((r) => r.event_id));
	});

	it("isolates a single oversized record instead of poisoning a whole chunk", () => {
		const chunks = chunkRecords([record(10), record(10_000), record(10)], 2000);

		const oversized = chunks.find((c) => c.length === 1 && (c[0]?.properties.length ?? 0) > 5000);
		expect(oversized).toBeDefined();
		// The neighbours still travel normally.
		expect(chunks.flat()).toHaveLength(3);
	});

	it("returns nothing for an empty batch", () => {
		expect(chunkRecords([], 4_000_000)).toEqual([]);
	});
});

describe("PipelinesSink", () => {
	it("does not call the stream at all for an empty batch", async () => {
		const sends: EventRecord[][] = [];
		const sink = new PipelinesSink({
			stream: {
				send: async (records) => {
					sends.push(records);
				},
			},
		});

		await sink.emit([]);
		expect(sends).toHaveLength(0);
	});

	it("sends chunks sequentially so the stream's rate limit is respected", async () => {
		const order: string[] = [];
		const sink = new PipelinesSink({
			maxChunkBytes: 2000,
			stream: {
				send: async (records) => {
					order.push(`start:${records.length}`);
					await Promise.resolve();
					order.push("end");
				},
			},
		});

		await sink.emit(
			Array.from({ length: 10 }, () =>
				event({ properties: JSON.stringify({ pad: "x".repeat(500) }) }),
			),
		);

		// Every send completes before the next begins; no interleaving.
		for (let i = 0; i < order.length; i += 2) {
			expect(order[i]).toMatch(/^start:/);
			expect(order[i + 1]).toBe("end");
		}
	});

	it("reports how many events landed before a mid-batch failure", async () => {
		// The retry duplicates exactly these. An operator should not have to infer
		// that from the logs.
		let call = 0;
		const sink = new PipelinesSink({
			maxChunkBytes: 2000,
			stream: {
				send: async () => {
					call++;
					if (call > 1) throw new Error("pipeline unavailable");
				},
			},
		});

		const events = Array.from({ length: 10 }, () =>
			event({ properties: JSON.stringify({ pad: "x".repeat(500) }) }),
		);
		const error = await sink.emit(events).catch((e: unknown) => e);

		expect(error).toBeInstanceOf(PartialEmitError);
		const partial = error as PartialEmitError;
		expect(partial.delivered).toBeGreaterThan(0);
		expect(partial.delivered).toBeLessThan(10);
		expect(partial.total).toBe(10);
		expect(partial.message).toContain("will duplicate");
	});

	it("says plainly when nothing was delivered at all", async () => {
		const sink = new PipelinesSink({
			stream: {
				send: async () => {
					throw new Error("pipeline unavailable");
				},
			},
		});

		const error = (await sink.emit([event()]).catch((e: unknown) => e)) as PartialEmitError;
		expect(error.delivered).toBe(0);
		expect(error.message).toContain("none were delivered");
		expect(error.cause).toBeInstanceOf(Error);
	});

	it("throws so the edge returns 5xx and the SDK retries rather than losing events", async () => {
		const sink = new PipelinesSink({
			stream: {
				send: async () => {
					throw new Error("pipeline unavailable");
				},
			},
		});

		const error = (await sink.emit([event()]).catch((e: unknown) => e)) as PartialEmitError;

		expect(error).toBeInstanceOf(PartialEmitError);
		// Wrapped, not swallowed: the underlying failure stays reachable.
		expect((error.cause as Error).message).toBe("pipeline unavailable");
	});
});

describe("PipelinesSink, for an event too big for any request", () => {
	const huge = (id: string) =>
		event({ event_id: id, properties: JSON.stringify({ pad: "x".repeat(10_000) }) });
	const small = (id: string) =>
		event({ event_id: id, properties: JSON.stringify({ pad: "x".repeat(100) }) });

	it("never sends it, names it, and sends the rest in order", async () => {
		const sent: string[] = [];
		const sink = new PipelinesSink({
			maxChunkBytes: 2000,
			maxRequestBytes: 5000,
			stream: {
				send: async (records) => {
					sent.push(...records.map((r) => r.event_id));
				},
			},
		});

		const report = await sink.emit([small("a"), huge("b"), small("c")]);

		expect(report?.too_big).toEqual(new Set(["b"]));
		expect(sent).toEqual(["a", "c"]);
	});

	it("counts it as settled when a later chunk fails, and still names it", async () => {
		let call = 0;
		const sink = new PipelinesSink({
			maxChunkBytes: 2000,
			maxRequestBytes: 5000,
			stream: {
				send: async (records) => {
					call++;
					// The chunk after the one holding "a" fails.
					if (call > 1) throw new Error(`down at ${records[0]?.event_id}`);
				},
			},
		});
		const pad = (id: string) =>
			event({ event_id: id, properties: JSON.stringify({ pad: "x".repeat(1500) }) });

		const error = (await sink
			.emit([pad("a"), huge("b"), pad("c"), pad("d")])
			.catch((e: unknown) => e)) as PartialEmitError;

		expect(error).toBeInstanceOf(PartialEmitError);
		// "a" landed and "b" was never sendable: two settled, from the first.
		expect(error.delivered).toBe(2);
		expect(error.too_big).toEqual(new Set(["b"]));
		expect(error.message).toBe(
			"Emitted 1 of 4 events before failing; the retry will duplicate those 1",
		);
	});

	it("resolves with nothing to say when every event fits", async () => {
		const sink = new PipelinesSink({ stream: { send: async () => {} } });
		expect(await sink.emit([small("a")])).toBeUndefined();
	});

	// At the platform's real limit: 5 MB a request.
	it("sends an event of 4.9 MB alone, and drops one of 5.1 MB", async () => {
		const sizes: number[] = [];
		const sink = new PipelinesSink({
			stream: {
				send: async (records) => {
					sizes.push(new TextEncoder().encode(JSON.stringify(records)).length);
				},
			},
		});
		const sized = (id: string, bytes: number) =>
			event({ event_id: id, properties: JSON.stringify({ pad: "x".repeat(bytes) }) });

		const report = await sink.emit([sized("fits", 4_900_000), sized("too_big", 5_100_000)]);

		expect(report?.too_big).toEqual(new Set(["too_big"]));
		expect(sizes).toHaveLength(1);
		expect(sizes[0]).toBeGreaterThan(4_900_000);
		expect(sizes[0]).toBeLessThanOrEqual(5_000_000);
	});
});
