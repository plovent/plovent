/**
 * A list put in order by hand: a form's blocks, a landing page's sections, a
 * funnel's steps, a flag's rules. A row is dragged by its handle, moved by
 * the arrow keys from it or by its buttons, and a new one may be dragged in
 * from a palette. The label beside the pointer is moved directly, with no
 * render; React hears only when the gap it would land in changes. Nothing
 * moves until it is let go, Escape leaves all as it was, and near the
 * window's edge the page scrolls under it. What moved is said to a screen
 * reader, and the focus stays on what moved it.
 */

import { type PointerEvent as Pressed, useEffect, useLayoutEffect, useRef, useState } from "react";

/** What is held: something new from the palette, or a row of the list. */
type Held<T> = { add: T } | { key: number };

/** What moved a row, which keeps the focus: its handle, or a button. */
export type Mover = "handle" | "up" | "down";

/** How far a press moves before it is a drag, in pixels. */
const SLACK = 4;
/** How near the window's edge the page scrolls, and its most a frame. */
const EDGE = 56;
const STEP = 14;

/** What scrolls the page a block is on. */
function scrollerOf(element: Element): Element {
	for (let at = element.parentElement; at; at = at.parentElement) {
		if (at.scrollHeight > at.clientHeight && /auto|scroll/.test(getComputedStyle(at).overflowY))
			return at;
	}
	return document.documentElement;
}

/** The gap a height falls in, by the middles of the blocks: 0 is before the first. */
export const gapAt = (y: number, middles: readonly number[]) =>
	middles.filter((middle) => middle < y).length;

/** The list with one row moved to a gap, as the gaps stood before it was taken out. */
export function movedTo<T>(items: readonly T[], from: number, gap: number): T[] {
	const next = [...items];
	const taken = next.splice(from, 1);
	next.splice(gap > from ? gap - 1 : gap, 0, ...taken);
	return next;
}

/**
 * Keys for rows that have none of their own: each row keeps its key wherever
 * it goes, one changed in place keeps its place's, and a new one gets a new
 * one.
 */
export function rekeyed<T>(
	was: { items: readonly T[]; keys: readonly number[] },
	items: readonly T[],
): number[] {
	const left = new Set(was.keys.keys());
	const take = (at: number) => {
		left.delete(at);
		return was.keys[at];
	};
	const keys = items.map((item, at) =>
		left.has(at) && was.items[at] === item ? take(at) : undefined,
	);
	const elsewhere = items.map((item, at) => {
		if (keys[at] !== undefined) return keys[at];
		const found = [...left].find((one) => was.items[one] === item);
		return found === undefined ? undefined : take(found);
	});
	let fresh = Math.max(0, ...was.keys);
	return elsewhere.map((key, at) => key ?? (left.has(at) ? take(at) : undefined) ?? ++fresh);
}

export function useRowKeys<T>(items: readonly T[]): readonly number[] {
	const [was, setWas] = useState(() => ({ items, keys: items.map((_, at) => at + 1) }));
	if (was.items === items) return was.keys;
	const keys = rekeyed(was, items);
	setWas({ items, keys });
	return keys;
}

/** The drag alone: what is held, the gap it would land in, and what is told once it lands. */
function useDrag<T>(drop: (held: Held<T>, gap: number) => void) {
	const list = useRef<HTMLElement>(null);
	const label = useRef<HTMLDivElement>(null);
	const [drag, setDrag] = useState<{ held: Held<T>; gap: number | null } | null>(null);
	/** Lets go of whatever is held, changing nothing. */
	const stop = useRef<(() => void) | null>(null);
	/** A drag just ended: the click its release makes is not a press. */
	const dragged = useRef(false);
	useEffect(() => () => stop.current?.(), []);

	const hold = (held: Held<T>) => (event: Pressed<HTMLButtonElement>) => {
		// A finger on the palette scrolls the page or taps; a row's handle is any pointer's.
		if (event.button !== 0 || ("add" in held && event.pointerType === "touch")) return;
		stop.current?.();
		const { pointerId, clientX, clientY } = event;
		const handle = event.currentTarget;
		const listening = new AbortController();
		const { signal } = listening;
		let at = { x: clientX, y: clientY };
		let gap: number | null = null;
		let moving = false;
		let frame = 0;

		const find = (): number | null => {
			const rows = list.current;
			if (!rows) return null;
			const box = rows.getBoundingClientRect();
			// A new one lands only on the list; one of its own, at any height.
			if (
				"add" in held &&
				(at.x < box.left || at.x > box.right || at.y < box.top - 24 || at.y > box.bottom + 24)
			)
				return null;
			return gapAt(
				at.y,
				[...rows.querySelectorAll("[data-row]")].map((row) => {
					const { top, height } = row.getBoundingClientRect();
					return top + height / 2;
				}),
			);
		};
		const place = () => {
			if (label.current)
				label.current.style.transform = `translate(${at.x + 12}px, ${at.y + 12}px)`;
			const next = find();
			if (next === gap) return;
			gap = next;
			setDrag({ held, gap });
		};
		const scroll = () => {
			frame = requestAnimationFrame(scroll);
			const over =
				at.y < EDGE ? at.y - EDGE : at.y > innerHeight - EDGE ? at.y - innerHeight + EDGE : 0;
			if (over === 0 || !list.current) return;
			scrollerOf(list.current).scrollTop += Math.max(-1, Math.min(1, over / EDGE)) * STEP;
			place();
		};
		const end = () => {
			listening.abort();
			cancelAnimationFrame(frame);
			stop.current = null;
			if (!moving) return;
			setDrag(null);
			dragged.current = true;
			setTimeout(() => (dragged.current = false), 0);
		};
		stop.current = end;
		window.addEventListener(
			"pointermove",
			(move) => {
				if (move.pointerId !== pointerId) return;
				at = { x: move.clientX, y: move.clientY };
				if (!moving) {
					if (Math.hypot(at.x - clientX, at.y - clientY) < SLACK) return;
					moving = true;
					handle.setPointerCapture?.(pointerId);
					setDrag({ held, gap });
					frame = requestAnimationFrame(scroll);
				}
				place();
			},
			{ signal },
		);
		window.addEventListener(
			"pointerup",
			(up) => {
				if (up.pointerId !== pointerId) return;
				const landed = moving ? gap : null;
				end();
				if (landed !== null) drop(held, landed);
			},
			{ signal },
		);
		window.addEventListener("pointercancel", end, { signal });
		window.addEventListener("blur", end, { signal });
		window.addEventListener(
			"keydown",
			(key) => {
				if (key.key !== "Escape" || !moving) return;
				key.preventDefault();
				end();
			},
			{ signal },
		);
	};

	return { list, label, drag, hold, wasDragged: () => dragged.current };
}

/** Rows whose order changed slide from where they stood, unless less motion is asked for. */
function useSlides(list: { current: HTMLElement | null }, order: string) {
	const was = useRef<{ order: string; tops: Map<string, number> }>({ order, tops: new Map() });
	useLayoutEffect(() => {
		const tops = new Map<string, number>();
		const slides =
			was.current.order !== order && !matchMedia("(prefers-reduced-motion: reduce)").matches;
		for (const row of list.current?.querySelectorAll<HTMLElement>("[data-row]") ?? []) {
			const id = row.dataset.row ?? "";
			const from = was.current.tops.get(id);
			tops.set(id, row.offsetTop);
			if (slides && from !== undefined && from !== row.offsetTop)
				row.animate?.(
					{ transform: [`translateY(${from - row.offsetTop}px)`, "none"] },
					{ duration: 200, easing: "cubic-bezier(0.165, 0.84, 0.44, 1)" },
				);
		}
		was.current = { order, tops };
	});
}

export function useDragList<T = never>({
	keys,
	nameOf,
	onMove,
	onAdd,
}: {
	/** Each row's key, in order. */
	keys: readonly number[];
	/** What a row is called, by its place. */
	nameOf: (at: number) => string;
	/** A row let go at a gap, which is not beside where it stands (`movedTo`). */
	onMove: (from: number, gap: number) => void;
	/** Something new let go at a gap. */
	onAdd?: (what: T, gap: number) => void;
}) {
	const order = keys.join();
	const [said, say] = useState("");
	/** What the focus goes back to; for a move, once the order is no longer `was`. */
	const focus = useRef<{ at: string; was: string | null } | null>(null);
	const move = (from: number, gap: number, by: Mover = "handle") => {
		const key = keys[from];
		if (key === undefined || gap < 0 || gap > keys.length) return;
		if (gap === from || gap === from + 1) return;
		focus.current = { at: `${by}:${key}`, was: order };
		say(`${nameOf(from)} moved, ${(gap > from ? gap - 1 : gap) + 1} of ${keys.length}.`);
		onMove(from, gap);
	};
	const { list, label, drag, hold, wasDragged } = useDrag<T>((held, gap) => {
		if ("add" in held) onAdd?.(held.add, gap);
		else move(keys.indexOf(held.key), gap);
	});
	useSlides(list, order);
	useEffect(() => {
		const to = focus.current;
		if (!to || to.was === order) return;
		focus.current = null;
		const [, key] = to.at.split(":");
		const find = (at: string) => list.current?.querySelector<HTMLElement>(`[data-move="${at}"]`);
		const mover = find(to.at);
		// A button at the end of its way takes no focus: the handle does.
		(mover?.matches(":disabled")
			? find(`handle:${key}`)
			: (mover ?? find(`handle:${key}`))
		)?.focus();
	});

	const held = drag?.held ?? null;
	const heldAt = held && "key" in held ? keys.indexOf(held.key) : -1;
	const gap = drag?.gap ?? null;
	// Beside where it already stands, letting go changes nothing: no line.
	const line = gap !== null && !(heldAt >= 0 && (gap === heldAt || gap === heldAt + 1));
	return {
		list,
		/** The label beside the pointer, and what is said of the last move: `DragEnds`. */
		ends: { label, said, name: heldAt >= 0 ? nameOf(heldAt) : null },
		say,
		/** What is being dragged in, if it is new. */
		adding: held && "add" in held ? held.add : null,
		over: gap !== null,
		/** What a row's `DragRow` needs. */
		row: (at: number) => {
			const key = keys[at] ?? 0;
			return {
				id: key,
				name: nameOf(at),
				held: heldAt === at,
				line: !line
					? null
					: gap === at
						? ("before" as const)
						: gap === keys.length && at === keys.length - 1
							? ("after" as const)
							: null,
				onHold: hold({ key }),
				onStep: (by: -1 | 1) => move(at, by < 0 ? at - 1 : at + 2),
			};
		},
		/** What a row's `MoveButtons` need. */
		steps: (at: number) => ({
			id: keys[at] ?? 0,
			name: nameOf(at),
			first: at === 0,
			last: at === keys.length - 1,
			onStep: (by: -1 | 1) => move(at, by < 0 ? at - 1 : at + 2, by < 0 ? "up" : "down"),
		}),
		/** A press on the palette: a drag, or left to be a click (`wasDragged` says which it was). */
		holdNew: (what: T) => hold({ add: what }),
		wasDragged,
		/** Gives a row's handle the focus once this render is drawn. */
		focusRow: (key: number) => {
			focus.current = { at: `handle:${key}`, was: null };
		},
	};
}
