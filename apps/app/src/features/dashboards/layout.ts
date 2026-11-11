/**
 * A dashboard's tiles on PostHog's 12-column grid (API.md §5.28): each
 * tile's box at `sm`, `x`, `y`, `w` and `h`, as a dashboard's `PATCH` saves
 * it in the tile's `layouts`. Read, each tile is where it was saved, where
 * that box is whole and overlaps none before it; the rest are packed below.
 * Arranged, a tile goes to any cell and any size, and the others move out
 * of its way only where they'd overlap it, every tile then floated up as
 * far as it goes: react-grid-layout's vertical compaction, as PostHog's
 * dashboards arrange, without the library.
 */

export const COLUMNS = 12;

export interface Box {
	x: number;
	y: number;
	w: number;
	h: number;
}

/** A tile at its size, as packing takes it. */
export interface Sized {
	id: number;
	w: number;
	h: number;
}

export interface Placed {
	id: number;
	box: Box;
}

/** The smallest a tile is made by hand: two columns, two rows. */
export const LEAST = { w: 2, h: 2 } as const;

/** The widths offered: a third, a half, or the whole row. */
export const WIDTHS = [
	{ value: "4", label: "Small" },
	{ value: "6", label: "Medium" },
	{ value: "12", label: "Large" },
] as const;

/** The heights offered, in the grid's rows: each a least height, a taller answer growing it. */
export const HEIGHTS = [
	{ value: "3", label: "Short" },
	{ value: "5", label: "Medium" },
	{ value: "8", label: "Tall" },
] as const;

/** A tile with no box of its own: an insight's half the row and a chart high; a text's lower. */
export const defaultSize = (text: boolean) => ({ w: 6, h: text ? 3 : 5 });

const whole = (value: unknown, least: number): value is number =>
	typeof value === "number" && Number.isInteger(value) && value >= least;

/** A tile's saved box at `sm`, where it is a whole one on the grid; null otherwise. */
export function savedBox(layouts: Record<string, unknown>): Box | null {
	const sm = layouts.sm;
	if (typeof sm !== "object" || sm === null) return null;
	const { x, y, w, h } = sm as Record<string, unknown>;
	if (!whole(x, 0) || !whole(y, 0) || !whole(w, 1) || !whole(h, 1)) return null;
	if (x + w > COLUMNS) return null;
	return { x, y, w, h };
}

const overlaps = (a: Box, b: Box) =>
	a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

const bottomOf = (boxes: readonly Placed[]) =>
	boxes.reduce((most, { box }) => Math.max(most, box.y + box.h), 0);

/** Tiles at their sizes, in order, packed from row `top` down. */
export function pack(tiles: readonly Sized[], top = 0): Placed[] {
	const placed: Placed[] = [];
	let x = 0;
	let y = top;
	let row = 0;
	for (const { id, w, h } of tiles) {
		const width = Math.min(Math.max(w, 1), COLUMNS);
		if (x + width > COLUMNS) {
			y += row;
			x = 0;
			row = 0;
		}
		placed.push({ id, box: { x, y, w: width, h } });
		x += width;
		row = Math.max(row, h);
	}
	return placed;
}

/**
 * Where each tile is drawn: at its saved box, where it has a whole one that
 * overlaps no tile placed before it; the others, in their order, packed
 * below them all at their saved size or the default.
 */
export function placed(
	tiles: ReadonlyArray<{ id: number; layouts: Record<string, unknown>; text?: unknown }>,
): Placed[] {
	const kept: Placed[] = [];
	const rest: Sized[] = [];
	for (const tile of tiles) {
		const box = savedBox(tile.layouts);
		if (box && !kept.some((one) => overlaps(one.box, box))) kept.push({ id: tile.id, box });
		else rest.push({ id: tile.id, ...(box ?? defaultSize(Boolean(tile.text))) });
	}
	return [...kept, ...pack(rest, bottomOf(kept))];
}

/** Reading order: top to bottom, then left to right. */
const byReading = (a: Placed, b: Placed) => a.box.y - b.box.y || a.box.x - b.box.x || a.id - b.id;

/** The tiles in reading order. */
export const inReadingOrder = (boxes: readonly Placed[]): Placed[] => [...boxes].sort(byReading);

/**
 * Vertical compaction, react-grid-layout's: each tile, in reading order,
 * floated up as far as it goes without overlapping one placed before it,
 * and pushed below any it still overlaps.
 */
export function compact(boxes: readonly Placed[]): Placed[] {
	const done: Placed[] = [];
	for (const { id, box } of inReadingOrder(boxes)) {
		let y = box.y;
		const free = (at: number) => !done.some((one) => overlaps(one.box, { ...box, y: at }));
		while (y > 0 && free(y - 1)) y--;
		for (let hit = done.find((one) => overlaps(one.box, { ...box, y })); hit;) {
			y = hit.box.y + hit.box.h;
			hit = done.find((one) => overlaps(one.box, { ...box, y }));
		}
		done.push({ id, box: { ...box, y } });
	}
	return done;
}

/** A box made to lie on the grid: at least `least`, within the columns, never above the top. */
function onGrid(box: Box, least: { w: number; h: number }): Box {
	const w = Math.min(Math.max(Math.round(box.w), Math.min(least.w, COLUMNS)), COLUMNS);
	const h = Math.max(Math.round(box.h), least.h);
	const x = Math.min(Math.max(Math.round(box.x), 0), COLUMNS - w);
	const y = Math.max(Math.round(box.y), 0);
	return { x, y, w, h };
}

/**
 * One tile put at `to`, the others moving out of its way: each it overlaps
 * goes just above it where that is free (a tile dragged past another
 * swaps with it), else just below it; then all compacted.
 */
function settle(boxes: readonly Placed[], id: number, to: Box): Placed[] {
	const others = boxes.filter((one) => one.id !== id).map((one) => ({ ...one }));
	if (others.length === boxes.length) return [...boxes];
	const moved = { id, box: to };
	for (const one of inReadingOrder(others)) {
		if (!overlaps(one.box, to)) continue;
		const above = { ...one.box, y: Math.max(to.y - one.box.h, 0) };
		const free =
			!overlaps(above, to) && others.every((other) => other === one || !overlaps(other.box, above));
		one.box = free ? above : { ...one.box, y: to.y + to.h };
	}
	return compact([moved, ...others]);
}

/** The tile of that id's box, if it's there. */
export const boxOf = (boxes: readonly Placed[], id: number) =>
	boxes.find((one) => one.id === id)?.box;

/** A tile dragged to a cell: `x` its first column, `y` its first row. */
export function moveTile(boxes: readonly Placed[], id: number, to: { x: number; y: number }) {
	const box = boxOf(boxes, id);
	if (!box) return [...boxes];
	return settle(boxes, id, onGrid({ ...box, ...to }, { w: 1, h: 1 }));
}

/**
 * A tile resized, in columns and rows: at least two of each, moved left
 * where it would run past the grid's edge.
 */
export function resizeTile(
	boxes: readonly Placed[],
	id: number,
	size: Partial<Pick<Box, "w" | "h">>,
) {
	const box = boxOf(boxes, id);
	if (!box) return [...boxes];
	return settle(boxes, id, onGrid({ ...box, ...size }, LEAST));
}

/** Whether two arrangements put every tile in the same box. */
export function same(a: readonly Placed[], b: readonly Placed[]) {
	if (a.length !== b.length) return false;
	return a.every(({ id, box }) => {
		const other = boxOf(b, id);
		return (
			other !== undefined &&
			other.x === box.x &&
			other.y === box.y &&
			other.w === box.w &&
			other.h === box.h
		);
	});
}

export type Direction = "up" | "down" | "left" | "right";

/**
 * A tile moved one step from the keyboard or its arrows: the least move
 * that way that changes where anything is. Left and right a column at a
 * time; up past the tile above it; down past the tile below. Unchanged
 * where it can't go that way.
 */
export function step(boxes: readonly Placed[], id: number, direction: Direction): Placed[] {
	const box = boxOf(boxes, id);
	if (!box) return [...boxes];
	const tries: { x: number; y: number }[] = [];
	if (direction === "left") for (let x = box.x - 1; x >= 0; x--) tries.push({ x, y: box.y });
	if (direction === "right")
		for (let x = box.x + 1; x + box.w <= COLUMNS; x++) tries.push({ x, y: box.y });
	if (direction === "up") for (let y = box.y - 1; y >= 0; y--) tries.push({ x: box.x, y });
	if (direction === "down")
		for (let y = box.y + 1; y <= bottomOf(boxes); y++) tries.push({ x: box.x, y });
	for (const to of tries) {
		const next = moveTile(boxes, id, to);
		if (!same(next, boxes)) return next;
	}
	return [...boxes];
}

/** Whether a tile can move that way. */
export const canStep = (boxes: readonly Placed[], id: number, direction: Direction) =>
	!same(step(boxes, id, direction), boxes);

/**
 * The grid's rows as drawn, for a pointer's place on them: each row's
 * height in pixels, as far as they're drawn (a taller answer grows its
 * row), the gap between rows, and the height of a row not drawn yet.
 */
export interface Rows {
	heights: readonly number[];
	gap: number;
	least: number;
}

const heightOf = (rows: Rows, at: number) => rows.heights[at] ?? rows.least;

/** Where row line `line` is, in pixels from the grid's top: line 0 its top. */
export function lineTop(rows: Rows, line: number) {
	let top = 0;
	for (let at = 0; at < line; at++) top += heightOf(rows, at) + rows.gap;
	return top;
}

/** The row line nearest a point `px` pixels from the grid's top. */
export function nearestLine(rows: Rows, px: number) {
	if (px <= 0) return 0;
	let line = 0;
	let top = 0;
	for (;;) {
		const next = top + Math.max(heightOf(rows, line) + rows.gap, 1);
		if (px < (top + next) / 2) return line;
		line++;
		top = next;
	}
}

/**
 * What an arrangement's `PATCH` sends: each tile whose box is not the one it
 * has saved, at its new box, in reading order.
 */
export function layoutChanges(
	tiles: ReadonlyArray<{ id: number; layouts: Record<string, unknown> }>,
	arranged: readonly Placed[],
): { id: number; layouts: { sm: Box } }[] {
	const saved = new Map(tiles.map((tile) => [tile.id, savedBox(tile.layouts)]));
	return inReadingOrder(arranged).flatMap(({ id, box }) => {
		const was = saved.get(id);
		const unmoved =
			was != null && was.x === box.x && was.y === box.y && was.w === box.w && was.h === box.h;
		return unmoved ? [] : [{ id, layouts: { sm: box } }];
	});
}

/** Where a new tile goes: below every other, at the row's start. */
export const below = (boxes: readonly Placed[], size: { w: number; h: number }): Box => ({
	x: 0,
	y: bottomOf(boxes),
	...size,
});
