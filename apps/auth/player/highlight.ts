/**
 * What a recording's preview shows (`preview.ts`), read without a page so
 * that it can be tested where there is none: the moment that says most about
 * it, and the recorded site's icon.
 *
 * The moment is a click, the one most came of: an error just after it, a
 * page reached, a form filled in before it, the same place clicked again and
 * again. With no click, a field typed in, then a scroll, then the first page
 * once it settled.
 */

import type { Line } from "./blocks.ts";
import { FULL_SNAPSHOT, INCREMENTAL_SNAPSHOT, META, type RecordedEvent } from "./events.ts";
import { SETTLE_MS } from "./still-moment.ts";

/** rrweb's custom event, a `$pageview` on a route change among them, and its plugins', the console's among them. */
const CUSTOM = 5;
const PLUGIN = 6;
/** rrweb's incremental sources: the pointer's presses, scrolling and typing. */
const MOUSE_INTERACTION = 2;
const SCROLL = 3;
const INPUT = 5;
/** Its presses: a click, and a touch's end, which a phone's app sends alone. */
const CLICK = 2;
const TOUCH_END = 9;

/** How long after a click what follows is taken as its doing. */
const AFTER_MS = 3000;
/** Presses this close, in time and place, are one place clicked again and again. */
const RAGE_MS = 1000;
const RAGE_PX = 30;
const RAGE_COUNT = 3;
/** How long before a click typing is taken as what it sent. */
const TYPED_MS = 8000;

/** The clip: from before the moment to after it. */
const LEAD_MS = 1500;
const TAIL_MS = 4500;

export interface Highlight {
	windowId: string;
	/** The moment, which the preview rests on, epoch ms. */
	at: number;
	/** What plays, epoch ms. */
	from: number;
	to: number;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const dataOf = (event: RecordedEvent) => (isObject(event.data) ? event.data : {});

const isError = (event: RecordedEvent) => {
	const { plugin, payload } = dataOf(event);
	return (
		event.type === PLUGIN &&
		typeof plugin === "string" &&
		plugin.startsWith("rrweb/console") &&
		isObject(payload) &&
		payload.level === "error"
	);
};

const isArrival = (event: RecordedEvent) =>
	event.type === META || (event.type === CUSTOM && dataOf(event).tag === "$pageview");

/** A press, and where: null for any other event. */
function pressOf(event: RecordedEvent): { at: number; x: number; y: number } | null {
	const { source, type, x, y } = dataOf(event);
	if (event.type !== INCREMENTAL_SNAPSHOT || source !== MOUSE_INTERACTION) return null;
	if (type !== CLICK && type !== TOUCH_END) return null;
	return { at: event.timestamp, x: Number(x) || 0, y: Number(y) || 0 };
}

const cameOf = (event: RecordedEvent, source: number) =>
	event.type === INCREMENTAL_SNAPSHOT && dataOf(event).source === source;

/** The moment to show of these lines, or null where none holds a full snapshot to rebuild from. */
export function highlightOf(lines: readonly Line[]): Highlight | null {
	const windows = new Map<string, RecordedEvent[]>();
	for (const { windowId, event } of lines) {
		const events = windows.get(windowId);
		if (events) events.push(event);
		else windows.set(windowId, [event]);
	}
	let best: (Highlight & { score: number }) | null = null;
	for (const [windowId, all] of windows) {
		all.sort((a, b) => a.timestamp - b.timestamp);
		const first = all.findIndex((event) => event.type === FULL_SNAPSHOT);
		if (first === -1) continue;
		// Before its first full snapshot, nothing of a window can be rebuilt.
		const events = all.slice(first);
		const built = (events[0] as RecordedEvent).timestamp;
		const last = (events.at(-1) as RecordedEvent).timestamp;
		const consider = (at: number, score: number) => {
			if (best && best.score >= score) return;
			best = {
				windowId,
				at,
				from: Math.max(built, at - LEAD_MS),
				to: Math.min(last, at + TAIL_MS),
				score,
			};
		};
		consider(Math.min(built + SETTLE_MS, last), 0);
		const errors = events.filter(isError).map((event) => event.timestamp);
		const arrivals = events.filter(isArrival).map((event) => event.timestamp);
		const typed = events.filter((event) => cameOf(event, INPUT)).map((event) => event.timestamp);
		const scrolled = events.find((event) => cameOf(event, SCROLL));
		if (scrolled) consider(scrolled.timestamp, 1);
		if (typed[0] !== undefined) consider(typed[0], 2);
		const presses = events.flatMap((event) => pressOf(event) ?? []);
		for (const { at, x, y } of presses) {
			const after = (times: readonly number[]) =>
				times.some((time) => time >= at && time - at <= AFTER_MS);
			const again = presses.filter(
				(other) =>
					Math.abs(other.at - at) <= RAGE_MS && Math.hypot(other.x - x, other.y - y) <= RAGE_PX,
			).length;
			consider(
				at,
				3 +
					(after(errors) ? 5 : 0) +
					(again >= RAGE_COUNT ? 4 : 0) +
					(typed.some((time) => time <= at && at - time <= TYPED_MS) ? 3 : 0) +
					(after(arrivals) ? 2 : 0),
			);
		}
	}
	if (!best) return null;
	const { score: _, ...highlight } = best as Highlight & { score: number };
	return highlight;
}

/** Whether a link's `rel` makes it the page's icon: `icon`, or the older `shortcut icon`. */
const iconRel = (rel: unknown) =>
	typeof rel === "string" && rel.toLowerCase().split(/\s+/).includes("icon");

/** An address the app may show as an image: over https, and no longer than one is. */
const showable = (href: string) => {
	try {
		return href.length <= 2048 && new URL(href).protocol === "https:";
	} catch {
		return false;
	}
};

/**
 * The recorded site's icon, as its page linked it in the first full snapshot
 * that has one, whose links rrweb keeps whole; else where browsers look
 * without a link, `/favicon.ico`. Null where the page was not on https.
 */
export function iconOf(lines: readonly Line[]): string | null {
	let fallback: string | null = null;
	for (const { event } of lines) {
		const data = dataOf(event);
		if (event.type === META && typeof data.href === "string") {
			if (fallback === null && showable(data.href.slice(0, 2048))) {
				fallback = new URL("/favicon.ico", data.href).href;
			}
			continue;
		}
		if (event.type !== FULL_SNAPSHOT) continue;
		// Down to the head alone: a page's links to its icon are there.
		const nodes: unknown[] = [data.node];
		while (nodes.length > 0) {
			const node = nodes.shift();
			if (!isObject(node) || node.tagName === "body") continue;
			const attributes = isObject(node.attributes) ? node.attributes : {};
			if (node.tagName === "link" && iconRel(attributes.rel)) {
				const href = attributes.href;
				if (typeof href === "string" && showable(href)) return href;
			}
			if (Array.isArray(node.childNodes)) nodes.push(...node.childNodes);
		}
	}
	return fallback;
}
