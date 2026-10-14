/**
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 6e7cc9fffbd5e1ec4e3aa947adea9de46aa962c2:
 * `nodejs/src/ingestion/pipelines/sessionreplay/segmentation.test.ts`.
 */

import { describe, expect, it } from "vitest";
import { EventType, IncrementalSource } from "./rrweb.ts";
import { activeMilliseconds, type SegmentationEvent, toSegmentationEvent } from "./segmentation.ts";

describe("activeMilliseconds", () => {
	it("is 0 for no events", () => {
		expect(activeMilliseconds([])).toBe(0);
	});

	it("is 0 when no event is active", () => {
		expect(
			activeMilliseconds([
				{ timestamp: 1000, isActive: false },
				{ timestamp: 2000, isActive: false },
			]),
		).toBe(0);
	});

	it("counts a single active event as 1 ms", () => {
		expect(activeMilliseconds([{ timestamp: 1000, isActive: true }])).toBe(1);
	});

	it("runs from the first active event to the last", () => {
		expect(
			activeMilliseconds([
				{ timestamp: 1000, isActive: true },
				{ timestamp: 2000, isActive: true },
				{ timestamp: 3000, isActive: true },
			]),
		).toBe(2000);
	});

	it("splits at an inactive period past the threshold", () => {
		const events: SegmentationEvent[] = [
			{ timestamp: 1000, isActive: true },
			{ timestamp: 2100, isActive: false },
			{ timestamp: 6001, isActive: true }, // more than 5 s after the last active event
			{ timestamp: 7001, isActive: true },
		];
		// 1100 ms, then 1000 ms.
		expect(activeMilliseconds(events)).toBe(2100);
	});

	it("sorts events first", () => {
		expect(
			activeMilliseconds([
				{ timestamp: 3000, isActive: true },
				{ timestamp: 1000, isActive: true },
				{ timestamp: 2000, isActive: true },
			]),
		).toBe(2000);
	});

	it("handles active and inactive events interleaved", () => {
		expect(
			activeMilliseconds([
				{ timestamp: 500, isActive: false },
				{ timestamp: 1000, isActive: true },
				{ timestamp: 1500, isActive: false },
				{ timestamp: 2000, isActive: true },
				{ timestamp: 2500, isActive: false },
				{ timestamp: 3000, isActive: true },
			]),
		).toBe(2000);
	});

	it("keeps one segment while inactive events stay within the threshold", () => {
		expect(
			activeMilliseconds([
				{ timestamp: 1000, isActive: true },
				{ timestamp: 2000, isActive: false },
				{ timestamp: 3000, isActive: false },
				{ timestamp: 4000, isActive: false },
				{ timestamp: 5000, isActive: false },
				{ timestamp: 6000, isActive: false },
				{ timestamp: 6001, isActive: false }, // past the threshold
			]),
		).toBe(5000);
	});

	it("returns an integer for fractional timestamps", () => {
		const result = activeMilliseconds([
			{ timestamp: 1000.25, isActive: true },
			{ timestamp: 2000.75, isActive: true },
			{ timestamp: 3000.5, isActive: true },
		]);
		expect(Number.isInteger(result)).toBe(true);
		expect(result).toBe(2000);
	});
});

describe("toSegmentationEvent", () => {
	it("marks an active incremental event active", () => {
		expect(
			toSegmentationEvent({
				type: EventType.IncrementalSnapshot,
				timestamp: 1000,
				data: { source: IncrementalSource.MouseMove },
			}),
		).toEqual({ timestamp: 1000, isActive: true });
	});

	it("marks a meta event inactive", () => {
		expect(
			toSegmentationEvent({
				type: EventType.Meta,
				timestamp: 1000,
				data: { href: "https://example.com" },
			}),
		).toEqual({ timestamp: 1000, isActive: false });
	});
});
