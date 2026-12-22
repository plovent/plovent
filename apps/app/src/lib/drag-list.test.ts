/** A list put in order: where a drop lands, and which row is which after it. */

import { describe, expect, it } from "vitest";

import { gapAt, movedTo, rekeyed } from "./drag-list.ts";

describe("a row let go", () => {
	it("lands in the gap by the middles of the rows", () => {
		expect(gapAt(5, [10, 40, 90])).toBe(0);
		expect(gapAt(50, [10, 40, 90])).toBe(2);
		expect(gapAt(500, [10, 40, 90])).toBe(3);
	});

	it("is taken out, then put in, and the gaps beside it are where it stands", () => {
		expect(movedTo(["a", "b", "c"], 0, 3)).toEqual(["b", "c", "a"]);
		expect(movedTo(["a", "b", "c"], 2, 0)).toEqual(["c", "a", "b"]);
		expect(movedTo(["a", "b", "c"], 1, 1)).toEqual(["a", "b", "c"]);
		expect(movedTo(["a", "b", "c"], 1, 2)).toEqual(["a", "b", "c"]);
	});
});

describe("rows with no key of their own", () => {
	const was = { items: ["a", "b", "a"], keys: [1, 2, 3] };

	it("keep theirs as they move, though two are alike", () => {
		expect(rekeyed(was, ["b", "a", "a"])).toEqual([2, 1, 3]);
		expect(rekeyed(was, ["a", "b", "a"])).toEqual([1, 2, 3]);
	});

	it("keep their place's when changed there, and get a new one when new", () => {
		expect(rekeyed(was, ["a", "z", "a"])).toEqual([1, 2, 3]);
		expect(rekeyed(was, ["a", "b", "a", "c"])).toEqual([1, 2, 3, 4]);
		expect(rekeyed(was, ["b", "a"])).toEqual([2, 1]);
		expect(rekeyed({ items: [], keys: [] }, ["a"])).toEqual([1]);
	});
});
