/**
 * What the late index answers: which hours of arrivals can hold a window's
 * events that lie past its lag, and those hours as ranges.
 */

import { describe, expect, it } from "vitest";
import {
	ANY_DAY,
	holds,
	type LateCell,
	lateHoursOf,
	lateIndexOf,
	lateRangesOf,
	rangesOf,
	readRanges,
} from "./late.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const D = Date.parse("2026-09-20T00:00:00Z");

const cell = (arrived: number, day: number, first_ts: number): LateCell => ({
	arrived,
	day,
	first_ts,
	events: 1,
});

describe("which hours hold a window's late events", () => {
	// A window of the 20th and 21st, its lag ending an hour after.
	const ask = { from: D, to: D + 2 * DAY, after: D + 2 * DAY + HOUR };

	it("takes an hour after the lag holding an event of the window's days, dated before its end", () => {
		expect(holds(cell(D + 5 * DAY, D + DAY, D + DAY + 3 * HOUR), ask)).toBe(true);
		// Dated on a day before the window: none of its events are the window's.
		expect(holds(cell(D + 5 * DAY, D - DAY, D - DAY + 3 * HOUR), ask)).toBe(false);
		// Dated on the day after it.
		expect(holds(cell(D + 5 * DAY, D + 2 * DAY, D + 2 * DAY), ask)).toBe(false);
		// A day of the window's, but the earliest after it ends: none can be the window's.
		const partial = { ...ask, to: D + DAY + 12 * HOUR };
		expect(holds(cell(D + 5 * DAY, D + DAY, D + DAY + 13 * HOUR), partial)).toBe(false);
		expect(holds(cell(D + 5 * DAY, D + DAY, D + DAY + 11 * HOUR), partial)).toBe(true);
	});

	it("takes an hour whose events can lie past the lag: with the skew, one ending after it", () => {
		const day = D + DAY;
		const first = D + DAY + HOUR;
		// The lag's own hour, ending, with five minutes' skew, after the lag does.
		expect(holds(cell(ask.after - HOUR, day, first), ask)).toBe(true);
		// The hour before it: everything in it arrived within the lag.
		expect(holds(cell(ask.after - 2 * HOUR, day, first), ask)).toBe(false);
		// One ending just before the lag does, but for the skew.
		expect(holds(cell(ask.after - HOUR - 4 * 60_000, day, first), ask)).toBe(true);
		expect(holds(cell(ask.after - HOUR - 5 * 60_000, day, first), ask)).toBe(false);
	});

	it("takes an hour that could not be read for any day", () => {
		expect(holds(cell(D + 5 * DAY, ANY_DAY, 0), ask)).toBe(true);
		expect(holds(cell(D - 5 * DAY, ANY_DAY, 0), ask)).toBe(false);
	});

	it("lists each hour once, in order", () => {
		const cells = [
			cell(D + 5 * DAY + HOUR, D, D + HOUR),
			cell(D + 5 * DAY, D + DAY, D + DAY),
			cell(D + 5 * DAY, D, D + 2 * HOUR),
		];
		expect(lateHoursOf(cells, ask)).toEqual([D + 5 * DAY, D + 5 * DAY + HOUR]);
	});
});

describe("hours not yet settled", () => {
	it("are read only as far as the index has read them", () => {
		const ranges = [
			{ from: new Date(D), to: new Date(D + 2 * HOUR) },
			{ from: new Date(D + 5 * HOUR), to: new Date(D + 6 * HOUR) },
		];
		expect(readRanges(ranges, null)).toEqual(ranges);
		expect(readRanges(ranges, D + 6 * HOUR)).toEqual(ranges);
		expect(readRanges(ranges, D + 5 * HOUR + 600_000)).toEqual([
			ranges[0],
			{ from: new Date(D + 5 * HOUR), to: new Date(D + 5 * HOUR + 600_000) },
		]);
		expect(readRanges(ranges, D + 5 * HOUR)).toEqual([ranges[0]]);
		expect(readRanges(ranges, D + HOUR)).toEqual([{ from: new Date(D), to: new Date(D + HOUR) }]);
	});

	it("are cut so for a window's late arrivals", async () => {
		const cells = [cell(D + 5 * DAY, D, D + HOUR), cell(D + 5 * DAY + HOUR, D, D + HOUR)];
		const ask = { from: D, to: D + DAY, after: D + DAY + HOUR };
		expect(lateRangesOf(cells, ask, D + 5 * DAY + HOUR + 60_000)).toEqual([
			{ from: new Date(D + 5 * DAY), to: new Date(D + 5 * DAY + HOUR + 60_000) },
		]);
		const window = { from: new Date(D), to: new Date(D + DAY) };
		const index = lateIndexOf(cells, D + 5 * DAY + 30 * 60_000);
		expect(await index([{ window, after: ask.after }])).toEqual([
			[{ from: new Date(D + 5 * DAY), to: new Date(D + 5 * DAY + 30 * 60_000) }],
		]);
	});
});

describe("hours as ranges", () => {
	it("joins runs of hours, and keeps gaps", () => {
		expect(rangesOf([D + 3 * HOUR, D, D + HOUR, D + HOUR, D + 5 * HOUR, D + 4 * HOUR])).toEqual([
			{ from: new Date(D), to: new Date(D + 2 * HOUR) },
			{ from: new Date(D + 3 * HOUR), to: new Date(D + 6 * HOUR) },
		]);
		expect(rangesOf([])).toEqual([]);
	});

	it("answers a question's windows as the index would", async () => {
		const index = lateIndexOf([
			cell(D + 5 * DAY, D, D + HOUR),
			cell(D + 5 * DAY + HOUR, D, D + HOUR),
		]);
		const window = { from: new Date(D), to: new Date(D + DAY) };
		expect(
			await index([
				{ window, after: D + DAY + HOUR },
				{ window, after: D + 7 * DAY },
			]),
		).toEqual([[{ from: new Date(D + 5 * DAY), to: new Date(D + 5 * DAY + 2 * HOUR) }], []]);
	});
});
