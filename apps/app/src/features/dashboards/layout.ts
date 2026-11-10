/**
 * A dashboard's tiles on PostHog's 12-column grid (API.md §5.28): each
 * tile's box at `sm`, `x`, `y`, `w` and `h`, as a dashboard's `PATCH` saves
 * it in the tile's `layouts`. Read, each tile is where it was saved, where
 * that box is whole and overlaps none before it; the rest are packed below.
 * Arranged, the tiles are a list in reading order, each at its size, packed
 * left to right, a row wrapping when the next doesn't fit: moved by swapping
 * places, resized by width and height.
 */

export const COLUMNS = 12;

export interface Box {
	x: number;
	y: number;
	w: number;
	h: number;
}

/** A tile in an arrangement: its size, its place its order's. */
export interface Sized {
	id: number;
	w: number;
	h: number;
}

export interface Placed {
	id: number;
	box: Box;
}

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

/** The tiles as an arrangement: in reading order, each at its size. */
export const arrangementOf = (boxes: readonly Placed[]): Sized[] =>
	[...boxes].sort(byReading).map(({ id, box }) => ({ id, w: box.w, h: box.h }));

export type Direction = "up" | "down" | "left" | "right";

const swap = (tiles: readonly Sized[], a: number, b: number) => {
	const next = [...tiles];
	[next[a], next[b]] = [next[b] as Sized, next[a] as Sized];
	return next;
};

/** The rows the packed tiles fall into, each its tiles' places in the arrangement. */
function rowsOf(tiles: readonly Sized[]) {
	const rows: { y: number; at: number[] }[] = [];
	pack(tiles).forEach(({ box }, at) => {
		const last = rows.at(-1);
		if (last && last.y === box.y) last.at.push(at);
		else rows.push({ y: box.y, at: [at] });
	});
	return rows;
}

/**
 * A tile moved one place: left and right swap it with the tile before or
 * after it; up and down with the tile above or below where it starts, or
 * that row's last. Unchanged where it can't go that way.
 */
export function move(tiles: readonly Sized[], id: number, direction: Direction): Sized[] {
	const at = tiles.findIndex((tile) => tile.id === id);
	if (at < 0) return [...tiles];
	if (direction === "left") return at > 0 ? swap(tiles, at, at - 1) : [...tiles];
	if (direction === "right") return at < tiles.length - 1 ? swap(tiles, at, at + 1) : [...tiles];
	const rows = rowsOf(tiles);
	const row = rows.findIndex((one) => one.at.includes(at));
	const other = rows[direction === "up" ? row - 1 : row + 1];
	if (!other) return [...tiles];
	const boxes = pack(tiles);
	const x = boxes[at]?.box.x ?? 0;
	const target =
		other.at.find((one) => {
			const box = boxes[one]?.box;
			return box !== undefined && box.x <= x && x < box.x + box.w;
		}) ?? (other.at.at(-1) as number);
	return swap(tiles, at, target);
}

/** Whether a tile can move that way. */
export const canMove = (tiles: readonly Sized[], id: number, direction: Direction) =>
	move(tiles, id, direction).some((tile, at) => tile.id !== tiles[at]?.id);

/** A tile dropped on another's place: before it where it came from below, after it from above. */
export function moveTo(tiles: readonly Sized[], id: number, target: number): Sized[] {
	const from = tiles.findIndex((tile) => tile.id === id);
	const to = tiles.findIndex((tile) => tile.id === target);
	if (from < 0 || to < 0 || from === to) return [...tiles];
	const next = tiles.filter((tile) => tile.id !== id);
	next.splice(to, 0, tiles[from] as Sized);
	return next;
}

/** A tile resized: its width or its height. */
export const resize = (
	tiles: readonly Sized[],
	id: number,
	size: Partial<Pick<Sized, "w" | "h">>,
): Sized[] => tiles.map((tile) => (tile.id === id ? { ...tile, ...size } : tile));

/**
 * What a dashboard's `PATCH` sends for an arrangement: each tile whose
 * packed box is not the one it has saved, at its new box.
 */
export function layoutChanges(
	tiles: ReadonlyArray<{ id: number; layouts: Record<string, unknown> }>,
	arranged: readonly Sized[],
): { id: number; layouts: { sm: Box } }[] {
	const saved = new Map(tiles.map((tile) => [tile.id, savedBox(tile.layouts)]));
	return pack(arranged).flatMap(({ id, box }) => {
		const was = saved.get(id);
		const same =
			was != null && was.x === box.x && was.y === box.y && was.w === box.w && was.h === box.h;
		return same ? [] : [{ id, layouts: { sm: box } }];
	});
}

/** Where a new tile goes: below every other, at the row's start. */
export const below = (boxes: readonly Placed[], size: { w: number; h: number }): Box => ({
	x: 0,
	y: bottomOf(boxes),
	...size,
});
