/**
 * What the experiment page's variant views (`variant-views.tsx`) work out
 * without drawing: which variant is the control, where a recording plays
 * and where its still is drawn, the filters and widths as the API takes
 * them, and a heatmap's points placed over a page, on one scale shared by
 * every side shown, so that variants of any weights compare.
 */

import type { HeatmapType, ReplayFilter, VariantHeatmap } from "../../lib/api.ts";

/** The control: the variant keyed `control`, as experiments name it, else the first. */
export const controlOf = (keys: readonly string[]): string =>
	keys.includes("control") ? "control" : (keys[0] ?? "control");

/** The recordings' filters, as the page offers them, each mapped to the API's `filter`. */
export const OUTCOMES = {
	all: { label: "All", filter: undefined },
	converted: { label: "Converted", filter: "converted" },
	not_converted: { label: "Not converted", filter: "not_converted" },
	error: { label: "Error", filter: "error" },
	rageclick: { label: "Rage click", filter: "rageclick" },
} as const satisfies Record<string, { label: string; filter: ReplayFilter | undefined }>;
export type Outcome = keyof typeof OUTCOMES;

/** What a heatmap counts, as the page offers it. */
export const TYPES = {
	click: "Clicks",
	rageclick: "Rage clicks",
	deadclick: "Dead clicks",
	mousemove: "Mouse movement",
} as const satisfies Record<HeatmapType, string>;

/**
 * The widths a heatmap is read at: the viewports its points were taken in,
 * and, where no recording shows the page, how wide a plain page to place
 * them on and the screen's height it is at least.
 */
export const WIDTHS = {
	any: { label: "Any width", min: undefined, max: undefined, page: 1280, screen: 800 },
	desktop: { label: "Desktop", min: 1024, max: undefined, page: 1280, screen: 800 },
	tablet: { label: "Tablet", min: 768, max: 1023, page: 820, screen: 1180 },
	mobile: { label: "Mobile", min: undefined, max: 767, page: 390, screen: 844 },
} as const satisfies Record<
	string,
	{
		label: string;
		min: number | undefined;
		max: number | undefined;
		page: number;
		screen: number;
	}
>;
export type Width = keyof typeof WIDTHS;

/** A moment as the player takes it: epoch ms, or none where the time is unreadable. */
const momentOf = (iso: string): number | null => {
	const ms = Date.parse(iso);
	return Number.isFinite(ms) && ms > 0 ? ms : null;
};

/**
 * Where a recording plays, on the auth Worker that serves this app: from
 * `at` (an ISO time, a variant's first exposure) where given; with `still`,
 * the still of `still.page` at that moment, drawn whole for a heatmap.
 */
export function playerUrl(
	project: string,
	session: string,
	at?: string,
	still?: { page: string | null },
): string {
	const query = new URLSearchParams({ project });
	const moment = at === undefined ? null : momentOf(at);
	if (moment !== null) query.set("at", String(moment));
	if (still) {
		query.set("still", "1");
		if (still.page) query.set("page", still.page);
	}
	return `/recordings/${encodeURIComponent(session)}?${query}`;
}

type HeatmapRow = NonNullable<VariantHeatmap["results"]>["rows"][number];

/**
 * The scale every side shares: the most points per 1,000 exposed sessions
 * any place has on any side. Null where no side has a place to draw.
 */
export function sharedScale(
	sides: ReadonlyArray<{ rows: readonly HeatmapRow[] } | null | undefined>,
): number | null {
	let most = 0;
	for (const side of sides) {
		for (const row of side?.rows ?? []) {
			if (row.per_1000_sessions !== null && row.per_1000_sessions > most) {
				most = row.per_1000_sessions;
			}
		}
	}
	return most > 0 ? most : null;
}

/** A place drawn over the page: where, and how strong on the shared scale, 0 to 1. */
export interface Point {
	x: number;
	y: number;
	strength: number;
	fixed: boolean;
}

/**
 * A side's places over a page `width` pixels wide: across by their share of
 * the visitor's viewport, down by their pixels from the page's top (a fixed
 * element's from the viewport's, so near the top), each as strong as its
 * points per 1,000 exposed sessions against the shared `scale`. A place
 * whose share across is unknown, or with no sessions to count it by, is
 * left out, and counted.
 */
export function pointsOf(
	rows: readonly HeatmapRow[],
	width: number,
	scale: number | null,
): { points: Point[]; unplaced: number } {
	const points: Point[] = [];
	let unplaced = 0;
	for (const row of rows) {
		if (row.pointer_relative_x === null || row.per_1000_sessions === null || !scale) {
			unplaced++;
			continue;
		}
		points.push({
			x: Math.min(1, Math.max(0, row.pointer_relative_x)) * width,
			y: Math.max(0, row.pointer_y),
			strength: Math.min(1, row.per_1000_sessions / scale),
			fixed: row.pointer_target_fixed,
		});
	}
	return { points, unplaced };
}

/** A plain page's height for points with no recording to lay them on: past the lowest point, and a screen's at least. */
export const plainHeight = (points: readonly Point[], screen: number): number =>
	Math.max(screen, ...points.map((point) => Math.ceil(point.y + 80)));
