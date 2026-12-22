/**
 * What a list of recordings leaves in the browser as one is opened from it:
 * for the player (`apps/auth/player/queue.ts` reads it), in this tab, the
 * list's recordings and its address, so that it can go on to the next and
 * back to the list as it was; and in this browser, which were opened, so
 * the list can say so. Session ids alone: nothing of who they are.
 */

import * as v from "valibot";

const QUEUE = "plovent.replays";
const OPENED = "plovent.replays.opened";
/** The most opened ones kept: the latest. */
const MOST = 500;

const Opened = v.fallback(v.array(v.string()), []);

/** The recordings opened in this browser, by their ids. */
export function openedRecordings(): ReadonlySet<string> {
	try {
		return new Set(v.parse(Opened, JSON.parse(localStorage.getItem(OPENED) ?? "[]")));
	} catch {
		return new Set();
	}
}

/** Kept as one is opened. Storage refused, it opens all the same, without a list to go back to. */
export function openFrom(
	list: { project: string; ids: readonly string[]; back: string },
	id: string,
): void {
	try {
		sessionStorage.setItem(QUEUE, JSON.stringify(list));
		const opened = [...openedRecordings()].filter((one) => one !== id);
		localStorage.setItem(OPENED, JSON.stringify([...opened, id].slice(-MOST)));
	} catch {
		// Nothing kept.
	}
}
