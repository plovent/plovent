/**
 * A block dragged on the form builder: a new one from the palette, or one of
 * the form's by its handle. The label beside the pointer is moved directly,
 * with no render; React hears only when the gap it would land in changes.
 * Nothing moves until it is let go, Escape leaves all as it was, and near
 * the window's edge the page scrolls under it.
 */

import { type PointerEvent as Pressed, useEffect, useLayoutEffect, useRef, useState } from "react";

import type { BlockType } from "./form.ts";

/** What is held: a kind of block not on the form yet, or a block of its. */
export type Held = { type: BlockType } | { key: number };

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

export function useBlockDrag(drop: (held: Held, gap: number) => void) {
	const canvas = useRef<HTMLDivElement>(null);
	const label = useRef<HTMLDivElement>(null);
	const [drag, setDrag] = useState<{ held: Held; gap: number | null } | null>(null);
	/** Lets go of whatever is held, changing nothing. */
	const stop = useRef<(() => void) | null>(null);
	/** A drag just ended: the click its release makes is not a press. */
	const dragged = useRef(false);
	useEffect(() => () => stop.current?.(), []);

	const hold = (held: Held) => (event: Pressed<HTMLButtonElement>) => {
		// A finger on the palette scrolls the page or taps; a block's handle is any pointer's.
		if (event.button !== 0 || ("type" in held && event.pointerType === "touch")) return;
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
			const form = canvas.current;
			if (!form) return null;
			const box = form.getBoundingClientRect();
			// A new block lands only on the form; one of its own, at any height.
			if (
				"type" in held &&
				(at.x < box.left || at.x > box.right || at.y < box.top - 24 || at.y > box.bottom + 24)
			)
				return null;
			return gapAt(
				at.y,
				[...form.querySelectorAll("[data-block]")].map((block) => {
					const { top, height } = block.getBoundingClientRect();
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
			if (over === 0 || !canvas.current) return;
			scrollerOf(canvas.current).scrollTop += Math.max(-1, Math.min(1, over / EDGE)) * STEP;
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

	return { canvas, label, drag, hold, wasDragged: () => dragged.current };
}

/** Blocks whose order changed slide from where they stood, unless less motion is asked for. */
export function useSlides(canvas: { current: HTMLElement | null }, order: string) {
	const was = useRef<{ order: string; tops: Map<string, number> }>({ order, tops: new Map() });
	useLayoutEffect(() => {
		const tops = new Map<string, number>();
		const slides =
			was.current.order !== order && !matchMedia("(prefers-reduced-motion: reduce)").matches;
		for (const block of canvas.current?.querySelectorAll<HTMLElement>("[data-block]") ?? []) {
			const id = block.dataset.block ?? "";
			const from = was.current.tops.get(id);
			tops.set(id, block.offsetTop);
			if (slides && from !== undefined && from !== block.offsetTop)
				block.animate?.(
					{ transform: [`translateY(${from - block.offsetTop}px)`, "none"] },
					{ duration: 200, easing: "cubic-bezier(0.165, 0.84, 0.44, 1)" },
				);
		}
		was.current = { order, tops };
	});
}
