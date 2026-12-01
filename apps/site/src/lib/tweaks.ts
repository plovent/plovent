/**
 * What your agent has changed on this page. Parts of the page that can change
 * are slots, each drawn by `<Tweak>`: it shows the variant the agent has put
 * there, boxes it for a moment when it arrives, and offers an undo. Slots also
 * say whether they are on screen, so a change lands where the visitor can see
 * it. Nothing is kept past the page.
 */

import { useSyncExternalStore } from "react";

export interface Tweaked {
	/** The slot's variant: 0 is the page as written. */
	readonly variant: number;
	/** Why your agent made the change, in a line. */
	readonly why: string;
	/** Values the variant reads, as they were when it was made: a count, a name. */
	readonly vars: Readonly<Record<string, string>>;
	/** When it arrived, to box it once. */
	readonly at: number;
}

let made = new Map<string, Tweaked>();
/** The last change made, for the page's announcement of it. */
let latest: Tweaked | undefined;
const subscribers = new Set<() => void>();
const onScreen = new Set<string>();

const notify = () => {
	for (const run of subscribers) run();
};

export const tweaks = {
	subscribe: (run: () => void) => {
		subscribers.add(run);
		return () => {
			subscribers.delete(run);
		};
	},
	get: (slot: string): Tweaked | undefined => made.get(slot),
	/** How many changes are on the page now. */
	count: () => made.size,
	/** Every change on the page now, by slot, in the order they were made. Read only. */
	list: (): ReadonlyMap<string, Tweaked> => made,
	apply(slot: string, change: Omit<Tweaked, "at">) {
		latest = { ...change, at: performance.now() };
		made = new Map(made).set(slot, latest);
		notify();
	},
	undo(slot: string) {
		if (!made.has(slot)) return;
		made = new Map(made);
		made.delete(slot);
		notify();
	},
	/** A slot says whether it is on screen. */
	seen(slot: string, visible: boolean) {
		if (visible) onScreen.add(slot);
		else onScreen.delete(slot);
	},
	onScreen: (slot: string) => onScreen.has(slot),
};

/** The last change your agent made, if any. */
export const useLatestTweak = () =>
	useSyncExternalStore(
		tweaks.subscribe,
		() => latest,
		() => undefined,
	);

const NONE: ReadonlyMap<string, Tweaked> = new Map();

/** Every change your agent has made to the page and not undone, by slot. */
export const useTweaks = () => useSyncExternalStore(tweaks.subscribe, tweaks.list, () => NONE);

/** The change in `slot`, if your agent has made one. */
export const useTweak = (slot: string) =>
	useSyncExternalStore(
		tweaks.subscribe,
		() => tweaks.get(slot),
		() => undefined,
	);
