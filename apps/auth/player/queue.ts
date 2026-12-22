/**
 * The list a recording was opened from, as the app's lists of recordings leave it
 * in this tab (`apps/app/src/features/replays/queue.ts` writes it): its
 * recordings in order, for Previous and Next, and the list's own address,
 * filters and all, to go back to. Opened any other way, a link pasted or a
 * new tab, there is none.
 */

/** Where the app keeps it: this tab's storage, which the two share as one origin. */
const KEY = "plovent.replays";

export interface Queue {
	/** The list's address in the app: a path of this origin's. */
	back: string;
	previous: string | null;
	next: string | null;
	/** Its place in the list, from 1, and how many the list had loaded. */
	place: number;
	of: number;
}

const SESSION = /^[A-Za-z0-9-]{1,70}$/;

/** What was kept, read for this recording: null where it is not this list's, or not as it should be. */
export function queueOf(kept: string | null, session: string, project: string): Queue | null {
	if (kept === null) return null;
	let value: unknown;
	try {
		value = JSON.parse(kept);
	} catch {
		return null;
	}
	if (typeof value !== "object" || value === null) return null;
	const { ids, back, project: of } = value as Record<string, unknown>;
	if (!Array.isArray(ids) || typeof back !== "string" || of !== project) return null;
	// A path of this origin's, never another's, as `//host` and `/\host` would be.
	if (!/^\/[A-Za-z0-9]/.test(back)) return null;
	const list = ids.filter((id): id is string => typeof id === "string" && SESSION.test(id));
	const at = list.indexOf(session);
	if (at < 0) return null;
	return {
		back,
		previous: list[at - 1] ?? null,
		next: list[at + 1] ?? null,
		place: at + 1,
		of: list.length,
	};
}

export function readQueue(session: string, project: string): Queue | null {
	try {
		return queueOf(sessionStorage.getItem(KEY), session, project);
	} catch {
		return null;
	}
}
