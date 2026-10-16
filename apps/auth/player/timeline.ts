/**
 * What happened in a recording, beside the player: page views, clicks,
 * errors, console errors and failed requests, from the API's
 * `GET /v0/recordings/{id}/timeline` through the auth Worker (`entries.ts`
 * reads it). A deployment whose API answers it 404 has no timeline yet, and
 * the panel is not shown.
 */

import { clock, type Entry, kindName } from "./entries.ts";

/** The panel: a button an entry, which seeks the player to it. */
export class Timeline {
	private readonly panel: HTMLElement;
	private readonly list: HTMLOListElement;
	private readonly start: number;
	private readonly seek: (at: number) => void;
	private entries: Entry[] = [];
	private buttons: HTMLButtonElement[] = [];
	private currentIndex = -1;

	constructor(panel: HTMLElement, start: number, seek: (at: number) => void) {
		this.panel = panel;
		this.list = panel.querySelector("ol") as HTMLOListElement;
		this.start = start;
		this.seek = seek;
	}

	show(entries: Entry[]): void {
		this.entries = entries;
		this.buttons = entries.map((entry) => {
			const button = document.createElement("button");
			button.type = "button";
			button.className = "entry";
			const time = document.createElement("span");
			time.className = "at";
			time.textContent = clock(entry.at - this.start);
			const kind = document.createElement("span");
			kind.className = `kind kind-${entry.kind.replace(/[^a-z]/gi, "").toLowerCase() || "other"}`;
			kind.textContent = kindName(entry.kind);
			const label = document.createElement("span");
			label.className = "label";
			label.textContent = entry.label;
			button.append(time, kind, label);
			// A second before, so that what led to it is seen too.
			button.addEventListener("click", () => this.seek(Math.max(this.start, entry.at - 1000)));
			const item = document.createElement("li");
			item.append(button);
			this.list.append(item);
			return button;
		});
		this.panel.hidden = entries.length === 0;
	}

	/** Not shown, saying why: the timeline answered, but not with entries. */
	fail(detail: string): void {
		const note = document.createElement("p");
		note.className = "muted";
		note.textContent = detail;
		this.list.replaceWith(note);
		this.panel.hidden = false;
	}

	/** The last entry reached marked as the current one. */
	at(position: number): void {
		let low = 0;
		let high = this.entries.length;
		while (low < high) {
			const mid = (low + high) >>> 1;
			if ((this.entries[mid] as Entry).at <= position) low = mid + 1;
			else high = mid;
		}
		const index = low - 1;
		if (index === this.currentIndex) return;
		this.buttons[this.currentIndex]?.removeAttribute("aria-current");
		this.buttons[index]?.setAttribute("aria-current", "true");
		this.currentIndex = index;
	}
}
