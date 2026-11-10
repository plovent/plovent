import { describe, expect, it } from "vitest";

import {
	arrangementOf,
	below,
	canMove,
	layoutChanges,
	move,
	moveTo,
	pack,
	placed,
	resize,
	savedBox,
	type Sized,
} from "./layout.ts";

const sm = (x: number, y: number, w: number, h: number) => ({ sm: { x, y, w, h } });
const ids = (tiles: readonly Sized[]) => tiles.map((tile) => tile.id);

describe("savedBox", () => {
	it("reads a whole box on the grid, and nothing else", () => {
		expect(savedBox(sm(6, 0, 6, 5))).toEqual({ x: 6, y: 0, w: 6, h: 5 });
		expect(savedBox({})).toBeNull();
		expect(savedBox({ sm: { x: 0, y: 0, w: 6 } })).toBeNull();
		expect(savedBox(sm(8, 0, 6, 5))).toBeNull();
		expect(savedBox(sm(0, 0, 0, 5))).toBeNull();
		expect(savedBox({ sm: { x: 0.5, y: 0, w: 6, h: 5 } })).toBeNull();
	});
});

describe("pack", () => {
	it("lays tiles left to right, a row wrapping when the next doesn't fit, as tall as its tallest", () => {
		expect(
			pack([
				{ id: 1, w: 6, h: 5 },
				{ id: 2, w: 4, h: 3 },
				{ id: 3, w: 4, h: 2 },
				{ id: 4, w: 12, h: 2 },
			]),
		).toEqual([
			{ id: 1, box: { x: 0, y: 0, w: 6, h: 5 } },
			{ id: 2, box: { x: 6, y: 0, w: 4, h: 3 } },
			{ id: 3, box: { x: 0, y: 5, w: 4, h: 2 } },
			{ id: 4, box: { x: 0, y: 7, w: 12, h: 2 } },
		]);
	});
});

describe("placed", () => {
	it("keeps each saved box, gaps and all", () => {
		const tiles = [
			{ id: 1, layouts: sm(0, 0, 4, 5) },
			{ id: 2, layouts: sm(8, 0, 4, 5) },
			{ id: 3, layouts: sm(4, 5, 8, 2) },
		];
		expect(placed(tiles).map((one) => one.box)).toEqual([
			{ x: 0, y: 0, w: 4, h: 5 },
			{ x: 8, y: 0, w: 4, h: 5 },
			{ x: 4, y: 5, w: 8, h: 2 },
		]);
	});

	it("packs below the rest a tile with no box, or one over another's", () => {
		const tiles = [
			{ id: 1, layouts: sm(0, 0, 12, 5) },
			{ id: 2, layouts: sm(0, 2, 6, 3) },
			{ id: 3, layouts: {}, text: { body: "A note" } },
			{ id: 4, layouts: {} },
		];
		expect(placed(tiles)).toEqual([
			{ id: 1, box: { x: 0, y: 0, w: 12, h: 5 } },
			{ id: 2, box: { x: 0, y: 5, w: 6, h: 3 } },
			{ id: 3, box: { x: 6, y: 5, w: 6, h: 3 } },
			{ id: 4, box: { x: 0, y: 8, w: 6, h: 5 } },
		]);
	});
});

describe("arranging", () => {
	// Row 1: 1 (6 wide), 2 (6); row 2: 3 (4), 4 (4), 5 (4).
	const tiles: Sized[] = [
		{ id: 1, w: 6, h: 5 },
		{ id: 2, w: 6, h: 5 },
		{ id: 3, w: 4, h: 3 },
		{ id: 4, w: 4, h: 3 },
		{ id: 5, w: 4, h: 3 },
	];

	it("takes the tiles in reading order at their sizes", () => {
		const boxes = pack(tiles);
		expect(arrangementOf([...boxes].reverse())).toEqual(tiles);
	});

	it("moves left and right by swapping with the tile before or after", () => {
		expect(ids(move(tiles, 2, "left"))).toEqual([2, 1, 3, 4, 5]);
		expect(ids(move(tiles, 3, "right"))).toEqual([1, 2, 4, 3, 5]);
		expect(canMove(tiles, 1, "left")).toBe(false);
		expect(canMove(tiles, 5, "right")).toBe(false);
	});

	it("moves up and down by swapping with the tile above or below where it starts", () => {
		// 5 starts at column 8, under 2 (columns 6 to 11).
		expect(ids(move(tiles, 5, "up"))).toEqual([1, 5, 3, 4, 2]);
		// 2 starts at column 6, over 4 (columns 4 to 7).
		expect(ids(move(tiles, 2, "down"))).toEqual([1, 4, 3, 2, 5]);
		expect(canMove(tiles, 1, "up")).toBe(false);
		expect(canMove(tiles, 3, "down")).toBe(false);
	});

	it("drops a tile on another's place", () => {
		expect(ids(moveTo(tiles, 5, 1))).toEqual([5, 1, 2, 3, 4]);
		expect(ids(moveTo(tiles, 1, 3))).toEqual([2, 3, 1, 4, 5]);
		expect(ids(moveTo(tiles, 1, 1))).toEqual([1, 2, 3, 4, 5]);
	});

	it("resizes one tile", () => {
		expect(resize(tiles, 3, { w: 12 })[2]).toEqual({ id: 3, w: 12, h: 3 });
		expect(resize(tiles, 3, { h: 8 })[2]).toEqual({ id: 3, w: 4, h: 8 });
	});

	it("sends only the tiles whose boxes changed", () => {
		const saved = pack(tiles).map(({ id, box }) => ({ id, layouts: { sm: box, xs: {} } }));
		expect(layoutChanges(saved, tiles)).toEqual([]);
		expect(layoutChanges(saved, move(tiles, 2, "left"))).toEqual([
			{ id: 2, layouts: { sm: { x: 0, y: 0, w: 6, h: 5 } } },
			{ id: 1, layouts: { sm: { x: 6, y: 0, w: 6, h: 5 } } },
		]);
		// A tile saved with no box gets one.
		expect(layoutChanges([{ id: 1, layouts: {} }], [{ id: 1, w: 6, h: 5 }])).toEqual([
			{ id: 1, layouts: { sm: { x: 0, y: 0, w: 6, h: 5 } } },
		]);
	});

	it("puts a new tile below them all", () => {
		expect(below(pack(tiles), { w: 6, h: 3 })).toEqual({ x: 0, y: 8, w: 6, h: 3 });
		expect(below([], { w: 6, h: 3 })).toEqual({ x: 0, y: 0, w: 6, h: 3 });
	});
});
