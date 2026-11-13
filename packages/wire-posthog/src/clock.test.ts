import { describe, expect, it } from "vitest";
import { correctTimestamp, parseWireTime } from "./clock.ts";

const NOW = Date.parse("2026-09-17T12:00:00.000Z");

describe("parseWireTime", () => {
	it("parses ISO strings", () => {
		expect(parseWireTime("2026-09-17T12:00:00.000Z")).toBe(NOW);
	});

	it("treats small numbers as seconds and large ones as milliseconds", () => {
		expect(parseWireTime(NOW / 1000)).toBe(NOW);
		expect(parseWireTime(NOW)).toBe(NOW);
	});

	it("returns null for junk rather than NaN", () => {
		expect(parseWireTime("not a date")).toBeNull();
		expect(parseWireTime(Number.NaN)).toBeNull();
		expect(parseWireTime(undefined)).toBeNull();
	});

	it("reads what JSON held that is neither text nor a number as no time, and never throws", () => {
		// An object's own `toString` that is no function threw when its text was asked for.
		const unreadable = { toString: 1 };
		for (const junk of [unreadable, [unreadable], [[unreadable]], {}, [], [1], true, false]) {
			expect(parseWireTime(junk as unknown as string), JSON.stringify(junk)).toBeNull();
		}
	});
});

describe("correctTimestamp", () => {
	it("corrects a client clock that is an hour fast", () => {
		// The client thinks it is 13:00 and stamps the event at 12:59.
		// Real event time is 11:59, one minute before now.
		const corrected = correctTimestamp({
			timestamp: "2026-09-17T12:59:00.000Z",
			sent_at: "2026-09-17T13:00:00.000Z",
			now: NOW,
		});
		expect(corrected).toBe(NOW - 60_000);
	});

	it("corrects a client clock that is a day slow", () => {
		const corrected = correctTimestamp({
			timestamp: "2026-09-16T11:59:00.000Z",
			sent_at: "2026-09-16T12:00:00.000Z",
			now: NOW,
		});
		expect(corrected).toBe(NOW - 60_000);
	});

	it("uses a bare timestamp when there is nothing to correct with", () => {
		const ts = NOW - 30_000;
		expect(correctTimestamp({ timestamp: ts, sent_at: null, now: NOW })).toBe(ts);
	});

	it("falls back to now for a time, and skips a sent_at, that JSON held as an object", () => {
		const unreadable = { toString: 1 } as unknown as string;
		expect(correctTimestamp({ timestamp: unreadable, sent_at: unreadable, now: NOW })).toBe(NOW);
		const at = "2026-09-17T11:00:00.000Z";
		expect(correctTimestamp({ timestamp: at, sent_at: unreadable, now: NOW })).toBe(Date.parse(at));
	});

	it("falls back to now when the event carries no time at all", () => {
		expect(correctTimestamp({ timestamp: null, sent_at: null, now: NOW })).toBe(NOW);
	});

	it("clamps rather than drops an event from the far future", () => {
		const corrected = correctTimestamp({
			timestamp: "2030-01-01T00:00:00.000Z",
			sent_at: null,
			now: NOW,
		});
		expect(corrected).toBe(NOW);
	});

	it("preserves an event from the distant past, because backfills are real", () => {
		// Only the future is clamped. Rewriting old timestamps to "now" would
		// corrupt exactly the historical import someone took care to run.
		const ts = Date.parse("1999-01-01T00:00:00.000Z");
		expect(correctTimestamp({ timestamp: ts, sent_at: null, now: NOW })).toBe(ts);
	});

	it("ignores sent_at when the client opted out with $ignore_sent_at", () => {
		const ts = Date.parse("2026-09-17T11:59:00.000Z");
		const corrected = correctTimestamp({
			timestamp: ts,
			sent_at: "2026-09-17T14:00:00.000Z",
			now: NOW,
			ignore_sent_at: true,
		});
		expect(corrected).toBe(ts);
	});
});
