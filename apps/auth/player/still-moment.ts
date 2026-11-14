/**
 * The still's decisions (`still.ts`), read without a page so that they can
 * be tested where there is none: which moment of a recording shows a page as
 * its visitor saw it, and which of the rebuilt page's elements were sized by
 * the visitor's viewport height.
 *
 * A still is one moment of a recording, rebuilt from its full snapshot and
 * the events after it, drawn whole at the recorded width so that a heatmap
 * can be laid over it (API.md §5.18, the internal plan's C3).
 */

import type { Line } from "./blocks.ts";
import { FULL_SNAPSHOT, META } from "./events.ts";

/** What a still tells the page that frames it, as `postMessage`'s `data.type`. */
export const STILL_MESSAGE = "plovent:still";

/**
 * How long after a page is reached the still is taken: its late styles,
 * images and the route's own rendering land in this, unless the visitor
 * moved on first.
 */
export const SETTLE_MS = 2000;

/** rrweb's custom event, which both recorders add a `$pageview` as on a route change. */
const CUSTOM = 5;

/** Where a window went: a page load (its meta event, then its full snapshot) or a route change. */
interface Arrival {
	windowId: string;
	/** When the page was there to show: a load's full snapshot, or the route change. */
	at: number;
	href: string | null;
}

/** The moment chosen: the window to show, when, and whether it is on the page asked. */
export interface Moment {
	windowId: string;
	at: number;
	/** False where the recording never showed the page asked, and another moment stands in. */
	matched: boolean;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Whether two addresses are the same page: the same origin, path and query,
 * a trailing slash and the fragment aside. Text that is no URL is compared
 * as it is.
 */
export function samePage(a: string, b: string): boolean {
	if (a === b) return true;
	try {
		const one = new URL(a);
		const two = new URL(b);
		const path = (url: URL) => url.pathname.replace(/\/+$/, "") || "/";
		return one.origin === two.origin && path(one) === path(two) && one.search === two.search;
	} catch {
		return false;
	}
}

/** Each window's page loads and route changes, in time order. */
function arrivalsOf(lines: readonly Line[]): Arrival[] {
	const arrivals: Arrival[] = [];
	// A load's address, from its meta event, until its full snapshot comes.
	const loading = new Map<string, string | null>();
	for (const { windowId, event } of lines) {
		const data = isObject(event.data) ? event.data : {};
		if (event.type === META) {
			loading.set(windowId, typeof data.href === "string" ? data.href : null);
		} else if (event.type === FULL_SNAPSHOT) {
			arrivals.push({ windowId, at: event.timestamp, href: loading.get(windowId) ?? null });
			loading.delete(windowId);
		} else if (event.type === CUSTOM && data.tag === "$pageview") {
			const payload = isObject(data.payload) ? data.payload : {};
			if (typeof payload.href === "string") {
				arrivals.push({ windowId, at: event.timestamp, href: payload.href });
			}
		}
	}
	return arrivals.sort((a, b) => a.at - b.at);
}

/**
 * The moment of a recording that shows `page` as its visitor saw it, from
 * `at` on (the visitor's first exposure): the page where it was already
 * showing at `at`, else the first time a window reached it after; with no
 * `page`, or none reaching it, whatever was showing at `at`, else the first
 * page after it, else the last before it. A window counts only once it has a
 * full snapshot to rebuild from. The moment is then `SETTLE_MS` on, but never
 * past the window's next page, nor the recording's end. Null where the lines
 * hold no full snapshot.
 */
export function stillMoment(
	lines: readonly Line[],
	at: number,
	page: string | null,
): Moment | null {
	const sorted = [...lines].sort((a, b) => a.event.timestamp - b.event.timestamp);
	const arrivals = arrivalsOf(sorted);
	// A window's first full snapshot: before it, nothing of the window can be rebuilt.
	const built = new Map<string, number>();
	for (const { windowId, event } of sorted) {
		if (event.type === FULL_SNAPSHOT && !built.has(windowId)) built.set(windowId, event.timestamp);
	}
	const usable = arrivals.filter((arrival) => {
		const from = built.get(arrival.windowId);
		return from !== undefined && arrival.at >= from;
	});
	if (usable.length === 0) return null;
	const matches = (arrival: Arrival) =>
		page === null || (arrival.href !== null && samePage(arrival.href, page));
	// What each window showed at `at`: its last arrival by then.
	const showing = new Map<string, Arrival>();
	for (const arrival of usable) if (arrival.at <= at) showing.set(arrival.windowId, arrival);
	const choose = (wanted: (arrival: Arrival) => boolean): Arrival | null => {
		// The window showing it at `at`, the latest arrived of those.
		const there = [...showing.values()].filter(wanted).sort((a, b) => b.at - a.at)[0];
		if (there) return { ...there, at };
		return usable.find((arrival) => arrival.at > at && wanted(arrival)) ?? null;
	};
	let chosen = choose(matches);
	const matched = chosen !== null;
	if (!chosen && page !== null) chosen = choose(() => true);
	chosen ??= usable.at(-1) ?? null;
	if (!chosen) return null;
	const { windowId, at: from } = chosen;
	const next = usable.find((arrival) => arrival.windowId === windowId && arrival.at > from);
	const last = sorted.findLast((line) => line.windowId === windowId)?.event.timestamp ?? from;
	const settled = Math.min(from + SETTLE_MS, next ? next.at - 1 : last, last);
	return { windowId, at: settled, matched };
}

/** An element's sizes as its computed style says them: what a viewport's height can move. */
export interface Measured {
	height: string;
	minHeight: string;
	maxHeight: string;
}

/** A size to hold an element at, as it was at the visitor's viewport height. */
export interface Pin {
	index: number;
	property: "height" | "min-height" | "max-height";
	value: string;
}

const PROPERTIES = [
	["height", "height"],
	["minHeight", "min-height"],
	["maxHeight", "max-height"],
] as const;

/**
 * The sizes that moved when only the frame's height did: the elements sized
 * by the viewport's height (`100vh`, `100%` of a body that is), each held at
 * what it measured at the visitor's height. Drawn whole, a page is as tall as
 * its frame, and a hero of `min-height: 100vh` would grow with it, moving
 * everything under it away from where the visitor's clicks were.
 */
export function viewportPins(before: readonly Measured[], after: readonly Measured[]): Pin[] {
	const pins: Pin[] = [];
	for (let index = 0; index < before.length; index++) {
		const was = before[index] as Measured;
		const now = after[index];
		if (!now) continue;
		for (const [key, property] of PROPERTIES) {
			if (was[key] !== now[key]) pins.push({ index, property, value: was[key] });
		}
	}
	return pins;
}
