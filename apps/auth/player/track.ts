/**
 * What the position's track shows under its handle: how much has arrived,
 * the stretches nothing happened in, and a mark for each page, problem and
 * event of the timeline; and, under the pointer, the moment there and what
 * happened by it. The range input over it does the seeking.
 */

import { clock, type Entry, groupOf, kindName } from "./entries.ts";

/** As near as this to the pointer, a mark is what it points at. */
const NEAR_PX = 6;

export class Track {
	private readonly root: HTMLElement;
	private readonly start: number;
	private readonly played: HTMLElement;
	private readonly buffered: HTMLElement;
	private readonly idle: HTMLElement;
	private readonly marks: HTMLElement;
	private readonly tip: HTMLElement;
	private entries: Entry[] = [];
	private length = 1;

	constructor(root: HTMLElement, start: number) {
		this.root = root;
		this.start = start;
		const part = (name: string) => {
			const element = document.createElement("div");
			element.className = name;
			root.prepend(element);
			return element;
		};
		// Each laid over the one before it, the range input above them all.
		this.marks = part("marks");
		this.played = part("played");
		this.idle = part("idle");
		this.buffered = part("buffered");
		this.tip = part("tip");
		this.tip.hidden = true;
		// Mouse alone: a finger covers what it would say.
		root.addEventListener("pointermove", (event) => {
			if (event.pointerType === "mouse") this.point(event.clientX);
		});
		root.addEventListener("pointerleave", () => {
			this.tip.hidden = true;
		});
	}

	private share(at: number): number {
		return Math.min(1, Math.max(0, (at - this.start) / this.length));
	}

	at(position: number, buffered: number): void {
		this.played.style.transform = `scaleX(${this.share(position)})`;
		this.buffered.style.transform = `scaleX(${this.share(buffered)})`;
	}

	/** The session's length, and its stretches of nothing: drawn again as more arrives. */
	draw(end: number, idle: ReadonlyArray<readonly [number, number]>): void {
		this.length = Math.max(1, end - this.start);
		this.idle.replaceChildren(
			...idle.map(([from, to]) => {
				const stretch = document.createElement("i");
				stretch.style.insetInlineStart = `${this.share(from) * 100}%`;
				stretch.style.inlineSize = `${(this.share(to) - this.share(from)) * 100}%`;
				return stretch;
			}),
		);
		this.mark(this.entries);
	}

	/** Clicks and changes are left out: they would fill the track, and the panel lists them. */
	mark(entries: Entry[]): void {
		this.entries = entries;
		this.marks.replaceChildren(
			...entries
				.filter((entry) => groupOf(entry.kind) !== "action")
				.map((entry) => {
					const mark = document.createElement("i");
					mark.className = `is-${groupOf(entry.kind)}`;
					mark.style.insetInlineStart = `${this.share(entry.at) * 100}%`;
					return mark;
				}),
		);
	}

	private point(x: number): void {
		const { left, width } = this.root.getBoundingClientRect();
		if (width === 0) return;
		const offset = Math.min(width, Math.max(0, x - left));
		const at = this.start + (offset / width) * this.length;
		const near = (NEAR_PX / width) * this.length;
		let nearest: Entry | null = null;
		for (const entry of this.entries) {
			const away = Math.abs(entry.at - at);
			if (away <= near && (!nearest || away < Math.abs(nearest.at - at))) nearest = entry;
		}
		const time = document.createElement("b");
		time.textContent = clock(at - this.start);
		this.tip.replaceChildren(time);
		if (nearest)
			this.tip.append(` ${kindName(nearest.kind)}`, nearest.label && `: ${nearest.label}`);
		this.tip.hidden = false;
		// Held within the track, so its ends are never cut off.
		const half = this.tip.offsetWidth / 2;
		const middle = Math.min(Math.max(offset, half), Math.max(half, width - half));
		this.tip.style.transform = `translateX(${middle - half}px)`;
	}
}
