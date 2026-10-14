/**
 * How a person's tallies fold: live counts and a seed's, each once, into
 * their incarnation, the two newest kept, and two people's joined as a merge
 * joins them.
 */

import { describe, expect, it } from "vitest";
import {
	addCounts,
	foldLive,
	foldSeed,
	joinTallies,
	settleCounts,
	TALLY_HORIZON_DAYS,
	type TallyState,
	tidyTallies,
} from "./tally.ts";

describe("counts", () => {
	it("keep the earliest first and the latest last, and sum days and spans", () => {
		expect(
			addCounts(
				{ first: 5, last: 9, days: { "10": 1, "11": 2 }, n: 3 },
				{ first: 4, last: 8, days: { "11": 1, "12": 4 }, n: 1 },
			),
		).toEqual({ first: 4, last: 9, days: { "10": 1, "11": 3, "12": 4 }, n: 4 });
		expect(addCounts({ last: 3 }, { first: 2 })).toEqual({ first: 2, last: 3 });
		expect(addCounts({}, {})).toEqual({});
	});
});

describe("live counts", () => {
	it("start an incarnation, and add to it", () => {
		const started = foldLive(undefined, 100, { last: 7, days: { "3": 1 } });
		expect(started).toEqual([{ since: 100, last: 7, days: { "3": 1 } }]);
		expect(foldLive(started as TallyState[], 100, { last: 9, days: { "3": 2 } })).toEqual([
			{ since: 100, last: 9, days: { "3": 3 } },
		]);
	});

	it("keep the two newest incarnations, newest first, while one replaces the other", () => {
		const one = foldLive(undefined, 100, { n: 1 }) as TallyState[];
		const two = foldLive(one, 200, { n: 2 }) as TallyState[];
		expect(two).toEqual([
			{ since: 200, n: 2 },
			{ since: 100, n: 1 },
		]);
		// Each counts what it is told, the older too, until a third comes.
		expect(foldLive(two, 100, { n: 5 })).toEqual([
			{ since: 200, n: 2 },
			{ since: 100, n: 6 },
		]);
		expect(foldLive(two, 300, { n: 3 })).toEqual([
			{ since: 300, n: 3 },
			{ since: 200, n: 2 },
		]);
	});

	it("change nothing when they are for an incarnation older than both kept, and keep who was seeded", () => {
		const two: TallyState[] = [
			{ since: 300, n: 1 },
			{ since: 200, n: 1 },
		];
		expect(foldLive(two, 100, { n: 9 })).toBeNull();
		// With one kept, an older one is kept beside it.
		expect(foldLive([{ since: 300, n: 1 }], 100, { n: 9 })).toEqual([
			{ since: 300, n: 1 },
			{ since: 100, n: 9 },
		]);
		expect(foldLive([{ since: 100, seeded: ["a"], n: 1 }], 100, { n: 2 })).toEqual([
			{ since: 100, seeded: ["a"], n: 3 },
		]);
	});
});

describe("seeds", () => {
	it("fold once for each person, into their incarnation, beside live counts", () => {
		const live: TallyState[] = [{ since: 100, days: { "5": 1 } }];
		const seeded = foldSeed(live, 100, { days: { "4": 2, "5": 1 } }, "a");
		expect(seeded).toEqual([{ since: 100, days: { "4": 2, "5": 2 }, seeded: ["a"] }]);
		expect(foldSeed(seeded as TallyState[], 100, { days: { "4": 9 } }, "a")).toBeNull();
		expect(foldSeed(seeded as TallyState[], 100, { days: { "4": 1 } }, "b")).toEqual([
			{ since: 100, days: { "4": 3, "5": 2 }, seeded: ["a", "b"] },
		]);
	});

	it("seed a new incarnation beside the one answering, and nothing older than both kept", () => {
		const answering: TallyState[] = [{ since: 100, n: 5, seeded: ["a"] }];
		expect(foldSeed(answering, 200, { n: 6 }, "a")).toEqual([
			{ since: 200, n: 6, seeded: ["a"] },
			{ since: 100, n: 5, seeded: ["a"] },
		]);
		expect(
			foldSeed(
				[
					{ since: 300, n: 1 },
					{ since: 200, n: 1 },
				],
				100,
				{ n: 1 },
				"a",
			),
		).toBeNull();
	});
});

describe("a merge", () => {
	it("sums each incarnation, keeping both people's seeds, and the two newest", () => {
		expect(
			joinTallies(
				[{ since: 1, first: 3, days: { "1": 1 }, seeded: ["a"] }],
				[{ since: 1, first: 2, last: 5, days: { "1": 2 }, seeded: ["b", "a"] }],
			),
		).toEqual([{ since: 1, first: 2, last: 5, days: { "1": 3 }, seeded: ["a", "b"] }]);
		expect(joinTallies([{ since: 1, n: 1 }], [{ since: 1, n: 2 }])).toEqual([{ since: 1, n: 3 }]);
		expect(
			joinTallies(
				[
					{ since: 3, n: 1 },
					{ since: 1, n: 9 },
				],
				[
					{ since: 2, n: 4 },
					{ since: 3, n: 2 },
				],
			),
		).toEqual([
			{ since: 3, n: 3 },
			{ since: 2, n: 4 },
		]);
	});
});

describe("events dated ahead", () => {
	it("add up, and wait until their time comes", () => {
		expect(addCounts({ ahead: [{ at: 9 }] }, { last: 3, ahead: [{ at: 7, day: 1 }] })).toEqual({
			last: 3,
			ahead: [{ at: 9 }, { at: 7, day: 1 }],
		});
		const counts = {
			last: 3,
			first: 2,
			days: { "1": 1 },
			ahead: [
				{ at: 5, day: 1 },
				{ at: 8, day: 2 },
			],
		};
		// Not before their time, nor at it: a question's window ends before now.
		expect(settleCounts(counts, 5)).toBe(counts);
		expect(settleCounts(counts, 6)).toEqual({
			last: 5,
			first: 2,
			days: { "1": 2 },
			ahead: [{ at: 8, day: 2 }],
		});
		expect(settleCounts(counts, 9)).toEqual({ last: 8, first: 2, days: { "1": 2, "2": 1 } });
	});

	it("settle into a span's count, or a trail's earliest and latest", () => {
		expect(
			settleCounts(
				{
					ahead: [
						{ at: 4, n: 1 },
						{ at: 5, n: 1 },
					],
				},
				10,
			),
		).toEqual({ n: 2 });
		expect(settleCounts({ n: 3, ahead: [{ at: 4, n: 1 }] }, 10)).toEqual({ n: 4 });
		expect(settleCounts({ ahead: [{ at: 4 }] }, 10)).toEqual({ last: 4, first: 4 });
		expect(settleCounts({ first: 1, last: 9, ahead: [{ at: 4 }] }, 10)).toEqual({
			first: 1,
			last: 9,
		});
	});

	it("are settled as a person's object writes, beside the rest of the tidying", () => {
		expect(tidyTallies([{ since: 1, last: 2, ahead: [{ at: 5 }, { at: 50 }] }], 10)).toEqual([
			{ since: 1, last: 5, first: 5, ahead: [{ at: 50 }] },
		]);
	});
});

describe("pruning", () => {
	it("drops days past the horizon, with a day to spare", () => {
		const now = Date.parse("2026-09-30T12:00:00Z");
		const today = Math.floor(now / 86_400_000);
		const oldest = today - TALLY_HORIZON_DAYS - 2;
		expect(
			tidyTallies(
				[
					{ since: 2, days: { [oldest - 1]: 1, [oldest]: 2, [today]: 3 }, last: 4 },
					{ since: 1, n: 1 },
				],
				now,
			),
		).toEqual([
			{ since: 2, days: { [oldest]: 2, [today]: 3 }, last: 4 },
			{ since: 1, n: 1 },
		]);
	});
});
