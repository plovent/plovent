import { describe, expect, it } from "vitest";

import {
	below,
	type Box,
	canStep,
	compact,
	layoutChanges,
	lineTop,
	moveTile,
	nearestLine,
	pack,
	type Placed,
	placed,
	resizeTile,
	same,
	savedBox,
	step,
} from "./layout.ts";

const sm = (x: number, y: number, w: number, h: number) => ({ sm: { x, y, w, h } });
const at = (id: number, x: number, y: number, w: number, h: number): Placed => ({
	id,
	box: { x, y, w, h },
});
/** Each tile's box, by id, so an arrangement reads the same whatever its order. */
const boxes = (tiles: readonly Placed[]) =>
	Object.fromEntries(tiles.map(({ id, box }) => [id, [box.x, box.y, box.w, box.h]]));
const overlap = (a: Box, b: Box) =>
	a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const noneOverlap = (tiles: readonly Placed[]) =>
	tiles.every((a, i) => tiles.slice(i + 1).every((b) => !overlap(a.box, b.box)));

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
		).toEqual([at(1, 0, 0, 6, 5), at(2, 6, 0, 4, 3), at(3, 0, 5, 4, 2), at(4, 0, 7, 12, 2)]);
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
			at(1, 0, 0, 12, 5),
			at(2, 0, 5, 6, 3),
			at(3, 6, 5, 6, 3),
			at(4, 0, 8, 6, 5),
		]);
	});
});

describe("compact", () => {
	it("floats each tile up as far as it goes, in reading order", () => {
		expect(boxes(compact([at(1, 0, 3, 6, 2), at(2, 6, 9, 6, 2), at(3, 0, 8, 4, 1)]))).toEqual({
			1: [0, 0, 6, 2],
			2: [6, 0, 6, 2],
			3: [0, 2, 4, 1],
		});
	});

	it("pushes a tile below one placed before it that it overlaps", () => {
		expect(boxes(compact([at(1, 0, 0, 12, 4), at(2, 3, 1, 6, 2)]))).toEqual({
			1: [0, 0, 12, 4],
			2: [3, 4, 6, 2],
		});
	});
});

describe("moveTile", () => {
	// Row 0: 1 (6 wide), 2 (6); row 5: 3 (4), 4 (4), 5 (4).
	const grid = [
		at(1, 0, 0, 6, 5),
		at(2, 6, 0, 6, 5),
		at(3, 0, 5, 4, 3),
		at(4, 4, 5, 4, 3),
		at(5, 8, 5, 4, 3),
	];

	it("takes a tile to a free cell, floated up, nothing else moving", () => {
		// 3 taken to the bottom right-hand corner, below 5: it floats up to rest on 5.
		const next = moveTile(grid, 3, { x: 8, y: 20 });
		expect(boxes(next)).toEqual({ ...boxes(grid), 3: [8, 8, 4, 3] });
	});

	it("moves another out of the way only where they'd overlap", () => {
		// 3 laid over 4's left half: 4 goes below it, 5 stays where it was.
		const next = moveTile(grid, 3, { x: 2, y: 5 });
		expect(boxes(next)).toEqual({
			...boxes(grid),
			3: [2, 5, 4, 3],
			4: [4, 8, 4, 3],
		});
		expect(noneOverlap(next)).toBe(true);
	});

	it("swaps two stacked tiles once one is dragged past the other", () => {
		const stacked = [at(1, 0, 0, 12, 5), at(2, 0, 5, 12, 2)];
		// Down a little: back where it was.
		expect(same(moveTile(stacked, 1, { x: 0, y: 1 }), stacked)).toBe(true);
		// Down past 2: 2 takes the top.
		expect(boxes(moveTile(stacked, 1, { x: 0, y: 2 }))).toEqual({
			1: [0, 2, 12, 5],
			2: [0, 0, 12, 2],
		});
		// Up into the tile above: it goes below.
		expect(boxes(moveTile(stacked, 2, { x: 0, y: 4 }))).toEqual({
			1: [0, 2, 12, 5],
			2: [0, 0, 12, 2],
		});
	});

	it("keeps a tile on the grid", () => {
		const next = moveTile(grid, 5, { x: 11, y: -3 });
		expect(next.find((one) => one.id === 5)?.box.x).toBe(8);
		expect(noneOverlap(next)).toBe(true);
	});

	it("never overlaps, wherever a tile goes", () => {
		for (let x = 0; x < 12; x++) {
			for (let y = 0; y < 12; y++) {
				for (const { id } of grid) expect(noneOverlap(moveTile(grid, id, { x, y }))).toBe(true);
			}
		}
	});
});

describe("resizeTile", () => {
	it("grows a tile, those below it moved down", () => {
		const grid = [at(1, 0, 0, 6, 5), at(2, 0, 5, 6, 3), at(3, 6, 0, 6, 3)];
		expect(boxes(resizeTile(grid, 1, { h: 7 }))).toEqual({
			1: [0, 0, 6, 7],
			2: [0, 7, 6, 3],
			3: [6, 0, 6, 3],
		});
		// As wide as the row: 3 goes below it.
		expect(boxes(resizeTile(grid, 1, { w: 12 }))).toEqual({
			1: [0, 0, 12, 5],
			2: [0, 5, 6, 3],
			3: [6, 5, 6, 3],
		});
	});

	it("moves a tile left where it would run past the edge, and keeps it two by two at least", () => {
		const grid = [at(1, 6, 0, 6, 5)];
		expect(boxes(resizeTile(grid, 1, { w: 12 }))).toEqual({ 1: [0, 0, 12, 5] });
		expect(boxes(resizeTile(grid, 1, { w: 0, h: -2 }))).toEqual({ 1: [6, 0, 2, 2] });
	});
});

describe("step", () => {
	const stacked = [at(7, 0, 0, 12, 5), at(8, 0, 5, 6, 2)];

	it("moves up past the tile above, and down past the one below", () => {
		const up = step(stacked, 8, "up");
		expect(boxes(up)).toEqual({ 7: [0, 2, 12, 5], 8: [0, 0, 6, 2] });
		expect(boxes(step(up, 8, "down"))).toEqual({ 7: [0, 0, 12, 5], 8: [0, 5, 6, 2] });
	});

	it("moves left and right a column at a time", () => {
		expect(boxes(step(stacked, 8, "right"))).toEqual({ 7: [0, 0, 12, 5], 8: [1, 5, 6, 2] });
		const right = [at(1, 6, 0, 6, 2)];
		expect(boxes(step(right, 1, "left"))).toEqual({ 1: [5, 0, 6, 2] });
	});

	it("says where a tile can't go", () => {
		expect(canStep(stacked, 7, "up")).toBe(false);
		expect(canStep(stacked, 8, "down")).toBe(false);
		expect(canStep(stacked, 8, "left")).toBe(false);
		expect(canStep(stacked, 7, "right")).toBe(false);
		expect(canStep(stacked, 8, "up")).toBe(true);
		expect(canStep(stacked, 8, "right")).toBe(true);
	});
});

describe("rows", () => {
	// Rows drawn 56, 80 and 56 pixels high, 16 apart; one not drawn yet 56.
	const rows = { heights: [56, 80, 56], gap: 16, least: 56 };

	it("places each row line", () => {
		expect(lineTop(rows, 0)).toBe(0);
		expect(lineTop(rows, 1)).toBe(72);
		expect(lineTop(rows, 2)).toBe(168);
		expect(lineTop(rows, 4)).toBe(312);
	});

	it("finds the line nearest a point", () => {
		expect(nearestLine(rows, -40)).toBe(0);
		expect(nearestLine(rows, 30)).toBe(0);
		expect(nearestLine(rows, 40)).toBe(1);
		expect(nearestLine(rows, 160)).toBe(2);
		expect(nearestLine(rows, 1000)).toBe(14);
	});
});

describe("layoutChanges", () => {
	it("sends only the tiles whose boxes changed, in reading order", () => {
		const grid = [at(1, 0, 0, 6, 5), at(2, 6, 0, 6, 5)];
		const saved = grid.map(({ id, box }) => ({ id, layouts: { sm: box, xs: {} } }));
		expect(layoutChanges(saved, grid)).toEqual([]);
		expect(layoutChanges(saved, [at(1, 6, 0, 6, 5), at(2, 0, 0, 6, 5)])).toEqual([
			{ id: 2, layouts: { sm: { x: 0, y: 0, w: 6, h: 5 } } },
			{ id: 1, layouts: { sm: { x: 6, y: 0, w: 6, h: 5 } } },
		]);
		// A tile saved with no box gets one.
		expect(layoutChanges([{ id: 1, layouts: {} }], [at(1, 0, 0, 6, 5)])).toEqual([
			{ id: 1, layouts: { sm: { x: 0, y: 0, w: 6, h: 5 } } },
		]);
	});

	it("puts a new tile below them all", () => {
		expect(below([at(1, 0, 0, 6, 5), at(2, 0, 5, 4, 3)], { w: 6, h: 3 })).toEqual({
			x: 0,
			y: 8,
			w: 6,
			h: 3,
		});
		expect(below([], { w: 6, h: 3 })).toEqual({ x: 0, y: 0, w: 6, h: 3 });
	});
});
