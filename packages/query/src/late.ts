/**
 * What the late index answers, and how: which hours of arrivals hold events
 * of a window that lie past its lag. The index itself is kept, and walked
 * along arrivals, by `@plovent/rollup` (`late.ts` there); a question
 * reads what it says through `BuildOptions.late`.
 */

import type { LateIndex } from "./answer.ts";
import type { TimeWindow } from "./types.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/**
 * How far `__ingest_ts` may trail `ingested_at`: an hour's events can lie past
 * a lag that ends this long after the hour does. `ARRIVAL_SKEW_MS`.
 */
const SKEW_MS = 5 * 60_000;

/** A cell standing for every day: an hour of arrivals that could not be read. */
export const ANY_DAY = -1;

/**
 * An hour of arrivals, a day its late events happened on, and the earliest
 * of them: a row of `lateCells`.
 */
export interface LateCell {
	/** The hour they arrived in, epoch ms. */
	arrived: number;
	/** Midnight UTC of the day; `ANY_DAY` where the hour could not be read. */
	day: number;
	/** The earliest of them, epoch ms. */
	first_ts: number;
	events: number;
}

/** A window asked about, epoch ms: `[from, to)`, and where its lag ends. */
export interface LateHoursAsk {
	from: number;
	to: number;
	after: number;
}

/**
 * Whether a cell's hour can hold events of a window that lie past its lag:
 * the hour ends, with the skew, after the lag does; its earliest is before
 * the window ends; and its day meets the window. A superset: the window's own
 * bounds keep what counts.
 */
export function holds(cell: LateCell, ask: LateHoursAsk): boolean {
	return (
		cell.arrived + HOUR_MS + SKEW_MS > ask.after &&
		cell.first_ts < ask.to &&
		(cell.day === ANY_DAY || (cell.day < ask.to && cell.day + DAY_MS > ask.from))
	);
}

/** Hours as ranges: each run of whole hours, in order. */
export function rangesOf(hours: readonly number[]): TimeWindow[] {
	const ranges: TimeWindow[] = [];
	let start: number | null = null;
	let end = 0;
	for (const hour of [...new Set(hours)].sort((a, b) => a - b)) {
		if (start !== null && hour === end) {
			end += HOUR_MS;
			continue;
		}
		if (start !== null) ranges.push({ from: new Date(start), to: new Date(end) });
		start = hour;
		end = hour + HOUR_MS;
	}
	if (start !== null) ranges.push({ from: new Date(start), to: new Date(end) });
	return ranges;
}

/** The hours of these cells holding a window's late events, in order. */
export function lateHoursOf(cells: readonly LateCell[], ask: LateHoursAsk): number[] {
	return [...new Set(cells.filter((cell) => holds(cell, ask)).map((cell) => cell.arrived))].sort(
		(a, b) => a - b,
	);
}

/**
 * Ranges cut where the index has read arrivals to. An hour not yet settled
 * is read again every few minutes, and a window reads it only as far as the
 * index has: so what a question reads, and the answer it caches, changes as
 * more of the hour is read, rather than once its first late event is.
 */
export function readRanges(ranges: readonly TimeWindow[], readTo: number | null): TimeWindow[] {
	if (readTo === null) return [...ranges];
	return ranges.flatMap((range) =>
		range.to.getTime() <= readTo
			? [range]
			: range.from.getTime() < readTo
				? [{ from: range.from, to: new Date(readTo) }]
				: [],
	);
}

/** The ranges of arrivals a window reads for its late events, from these cells. */
export function lateRangesOf(
	cells: readonly LateCell[],
	ask: LateHoursAsk,
	readTo: number | null = null,
): TimeWindow[] {
	return readRanges(rangesOf(lateHoursOf(cells, ask)), readTo);
}

/** A late index over cells in hand, as a question asks one. */
export function lateIndexOf(cells: readonly LateCell[], readTo: number | null = null): LateIndex {
	return async (asks) =>
		asks.map((ask) =>
			lateRangesOf(
				cells,
				{ from: ask.window.from.getTime(), to: ask.window.to.getTime(), after: ask.after },
				readTo,
			),
		);
}
