/**
 * Where tiles stand on a dashboard's grid, as PostHog places them
 * (`products/dashboards/backend/api/dashboard.py` and
 * `models/dashboard_tile.py` at `6e7cc9f`): 12 columns at `sm`, one at `xs`;
 * tiles in reading order by their `sm` boxes; the gap a deleted tile leaves
 * closed upward; and the packing `reorder_tiles` does.
 */

import type { Box, Layouts } from "./dashboards.ts";

/** PostHog's `DASHBOARD_GRID_COLUMN_COUNT`, its web app's `BREAKPOINT_COLUMN_COUNTS.sm`. */
export const GRID_COLUMNS = 12;

/** A tile's size when `reorder_tiles` lays it out and it has none: PostHog's `DEFAULT_REORDER_TILE_*`. */
export const REORDER_TILE_WIDTH = 6;
export const REORDER_TILE_HEIGHT = 5;

/** `reorder_tiles`' modes: each tile's own size, or every tile the same, in rows of two, three or one. */
export const REORDER_LAYOUTS = ["preserve", "two_column", "three_column", "full_width"] as const;
export type ReorderLayout = (typeof REORDER_LAYOUTS)[number];

const TILES_PER_ROW: Partial<Record<ReorderLayout, number>> = {
	two_column: 2,
	three_column: 3,
	full_width: 1,
};

/** A box's coordinate, or where PostHog puts one without it: 100, below and right of the rest. */
const at = (box: Box | undefined, key: "x" | "y"): number => {
	const value = box?.[key];
	return typeof value === "number" ? value : 100;
};

/**
 * Tiles in reading order at a breakpoint, PostHog's `sort_tiles_by_layout`:
 * by `y`, then `x`, then id; a tile without a box as though at (100, 100).
 */
export function sortByLayout<T extends { id: number; layouts: Layouts }>(
	tiles: readonly T[],
	breakpoint: keyof Layouts = "sm",
): T[] {
	return [...tiles].sort(
		(a, b) =>
			at(a.layouts[breakpoint], "y") - at(b.layouts[breakpoint], "y") ||
			at(a.layouts[breakpoint], "x") - at(b.layouts[breakpoint], "x") ||
			a.id - b.id,
	);
}

interface Rect {
	x: number;
	y: number;
	w: number;
	h: number;
}

const overlap = (a: Rect, b: Rect) =>
	!(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y);

const number = (value: unknown, fallback: number) => (typeof value === "number" ? value : fallback);

/**
 * The tiles' boxes pulled up to the lowest free row at each breakpoint, as
 * PostHog's `_compact_tile_layouts` does after `delete_tile`, mirroring the
 * grid's vertical compaction: each keeps its `x`, `w` and `h`. The tiles
 * whose layouts moved, with their new layouts.
 */
export function compact<T extends { id: number; layouts: Layouts }>(
	tiles: readonly T[],
): Map<number, Layouts> {
	const layouts = new Map(tiles.map((tile) => [tile.id, structuredClone(tile.layouts)]));
	const changed = new Set<number>();
	const breakpoints = new Set(tiles.flatMap((tile) => Object.keys(tile.layouts))) as Set<
		keyof Layouts
	>;
	for (const breakpoint of breakpoints) {
		const placed: Rect[] = [];
		const entries = tiles.filter(
			(tile) => typeof tile.layouts[breakpoint] === "object" && tile.layouts[breakpoint] !== null,
		);
		for (const tile of sortByLayout(entries, breakpoint)) {
			const box = (layouts.get(tile.id) as Layouts)[breakpoint] as Box;
			const rect = { x: number(box.x, 0), y: 0, w: number(box.w, 1), h: number(box.h, 1) };
			// Jump past what it collides with, not row by row: a huge height cannot make it slow.
			let y = 0;
			for (;;) {
				const collisions = placed.filter((other) => overlap({ ...rect, y }, other));
				if (collisions.length === 0) break;
				y = Math.max(...collisions.map((other) => other.y + other.h));
			}
			placed.push({ ...rect, y });
			if (y !== number(box.y, 0)) {
				box.y = y;
				changed.add(tile.id);
			}
		}
	}
	return new Map([...changed].map((id) => [id, layouts.get(id) as Layouts]));
}

/**
 * New layouts for tiles in the order given, PostHog's `_apply_reorder_layout`:
 * `preserve` keeps each tile's `sm` size and puts it at the lowest stretch of
 * the grid it fits, leftmost on a tie, as its web app packs them; the other
 * modes make every tile one size, in rows. At `xs`, one column, in order.
 */
export function reorder(
	order: readonly number[],
	sizes: ReadonlyMap<number, Layouts>,
	mode: ReorderLayout,
): Map<number, Layouts> {
	const out = new Map<number, Layouts>();
	const perRow = TILES_PER_ROW[mode];
	if (perRow !== undefined) {
		const width = GRID_COLUMNS / perRow;
		for (const [index, id] of order.entries()) {
			const row = Math.floor(index / perRow);
			const column = index % perRow;
			out.set(id, {
				sm: { x: column * width, y: row * REORDER_TILE_HEIGHT, w: width, h: REORDER_TILE_HEIGHT },
				xs: { x: 0, y: index * REORDER_TILE_HEIGHT, w: 1, h: REORDER_TILE_HEIGHT },
			});
		}
		return out;
	}
	const heights: number[] = Array.from({ length: GRID_COLUMNS }, () => 0);
	let xsY = 0;
	for (const id of order) {
		const sm = sizes.get(id)?.sm;
		const w = Math.max(
			1,
			Math.min(
				Number.isInteger(sm?.w) && (sm?.w as number) > 0 ? (sm?.w as number) : REORDER_TILE_WIDTH,
				GRID_COLUMNS,
			),
		);
		const h =
			Number.isInteger(sm?.h) && (sm?.h as number) > 0 ? (sm?.h as number) : REORDER_TILE_HEIGHT;
		let bestX = 0;
		let bestY = Math.max(...heights.slice(0, w));
		for (let x = 1; x <= GRID_COLUMNS - w; x++) {
			const top = Math.max(...heights.slice(x, x + w));
			if (top < bestY) {
				bestX = x;
				bestY = top;
			}
		}
		out.set(id, { sm: { x: bestX, y: bestY, w, h }, xs: { x: 0, y: xsY, w: 1, h } });
		for (let k = bestX; k < bestX + w; k++) heights[k] = bestY + h;
		xsY += h;
	}
	return out;
}
