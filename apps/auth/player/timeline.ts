/**
 * What happened in a recording, beside the player: page views, clicks,
 * errors, console errors, failed requests, flags and the site's own events,
 * from the API's `GET /v0/recordings/{id}/timeline` through the auth Worker
 * (`entries.ts` reads it), narrowed by kind and by a search, and following
 * playback. A deployment whose API answers it 404 has no timeline yet, and
 * the panel is not shown. A failed request with a trace id has a link beside
 * it, "Open trace in Cloudflare": Cloudflare's traces view, in the project's
 * own account once the API's `…/cloudflare` says which (`traces`). Cloudflare
 * documents no link to one trace, so the link copies the trace id as it
 * opens, to filter the view by. An error has one to its issue, in the app.
 */

import { CLOUDFLARE_TRACES, clock, type Entry, type Group, groupOf, kindName } from "./entries.ts";

/** What is about to happen counts as reached this long before it: an entry seeks to as long before. */
const LEAD_MS = 1000;

const FILTERS: ReadonlyArray<readonly [Group | "all", string]> = [
	["all", "All"],
	["page", "Pages"],
	["action", "Actions"],
	["problem", "Problems"],
	["event", "Events"],
];

/** The panel: a button an entry, which seeks the player to it. */
export class Timeline {
	private readonly panel: HTMLElement;
	private readonly list: HTMLOListElement;
	private readonly none: HTMLElement;
	private readonly start: number;
	private readonly seek: (at: number) => void;
	private readonly issueUrl: (id: string) => string;
	private entries: Entry[] = [];
	private buttons: HTMLButtonElement[] = [];
	private traceLinks: HTMLAnchorElement[] = [];
	private tracesUrl = CLOUDFLARE_TRACES;
	private currentIndex = -1;
	private group: Group | "all" = "all";
	private query = "";

	constructor(
		panel: HTMLElement,
		start: number,
		seek: (at: number) => void,
		issueUrl: (id: string) => string,
	) {
		this.panel = panel;
		this.list = panel.querySelector("ol") as HTMLOListElement;
		this.none = panel.querySelector("#timeline-none") as HTMLElement;
		this.start = start;
		this.seek = seek;
		this.issueUrl = issueUrl;
		const search = panel.querySelector("input[type=search]") as HTMLInputElement;
		search.addEventListener("input", () => {
			this.query = search.value.trim().toLowerCase();
			this.narrow();
		});
	}

	show(entries: Entry[]): void {
		this.entries = entries;
		this.buttons = entries.map((entry) => {
			const button = document.createElement("button");
			button.type = "button";
			button.className = `entry is-${groupOf(entry.kind)}`;
			const part = (name: string, text: string) => {
				const element = document.createElement("span");
				element.className = name;
				element.textContent = text;
				return element;
			};
			const kind = part(
				`kind kind-${entry.kind.replace(/[^a-z]/gi, "").toLowerCase() || "other"}`,
				kindName(entry.kind),
			);
			if (entry.count) kind.append(part("count", `×${entry.count}`));
			const label = part("label", entry.label);
			label.title = entry.label;
			button.append(part("at", clock(entry.at - this.start)), kind, label);
			// A second before, so that what led to it is seen too.
			button.addEventListener("click", () => this.seek(Math.max(this.start, entry.at - LEAD_MS)));
			const item = document.createElement("li");
			item.append(button);
			if (entry.traceId) item.append(this.traceLink(entry.traceId));
			if (entry.issueId) item.append(this.issueLink(entry.issueId));
			this.list.append(item);
			return button;
		});
		this.filters();
		this.panel.hidden = entries.length === 0;
	}

	/** The kinds the recording has, each with how many: none to choose from where it has one. */
	private filters(): void {
		const row = this.panel.querySelector(".filters") as HTMLElement;
		const chips = FILTERS.flatMap(([group, name]) => {
			const count =
				group === "all"
					? this.entries.length
					: this.entries.filter((entry) => groupOf(entry.kind) === group).length;
			if (count === 0) return [];
			const chip = document.createElement("button");
			chip.type = "button";
			chip.setAttribute("aria-pressed", String(group === this.group));
			const figure = document.createElement("span");
			figure.textContent = String(count);
			chip.append(`${name} `, figure);
			chip.addEventListener("click", () => {
				this.group = group;
				for (const other of chips) other.setAttribute("aria-pressed", String(other === chip));
				this.narrow();
			});
			return [chip];
		});
		row.hidden = chips.length <= 2;
		row.replaceChildren(...chips);
	}

	private narrow(): void {
		let shown = 0;
		for (const [i, entry] of this.entries.entries()) {
			const matches =
				(this.group === "all" || groupOf(entry.kind) === this.group) &&
				(this.query === "" ||
					`${kindName(entry.kind)} ${entry.label}`.toLowerCase().includes(this.query));
			const item = this.buttons[i]?.parentElement;
			if (item) item.hidden = !matches;
			if (matches) shown++;
		}
		this.none.hidden = shown > 0;
	}

	/** Where the trace links go: the traces view in the project's own account, once known. */
	traces(url: string): void {
		this.tracesUrl = url;
		for (const link of this.traceLinks) link.href = url;
	}

	private linkOut(href: string, text: string): HTMLAnchorElement {
		const link = document.createElement("a");
		link.className = "trace";
		link.href = href;
		link.target = "_blank";
		link.rel = "noopener noreferrer";
		link.textContent = text;
		return link;
	}

	private issueLink(id: string): HTMLAnchorElement {
		return this.linkOut(this.issueUrl(id), "Open the issue");
	}

	private traceLink(traceId: string): HTMLAnchorElement {
		const link = this.linkOut(this.tracesUrl, "Open trace in Cloudflare");
		link.title = `Trace ${traceId}: copied as Cloudflare's traces open, to filter them by`;
		link.dataset.traceId = traceId;
		// Cloudflare's view takes no trace in its link: the id goes to the clipboard, where it may.
		link.addEventListener("click", () => {
			void navigator.clipboard?.writeText(traceId).catch(() => {});
		});
		this.traceLinks.push(link);
		return link;
	}

	/** Not shown, saying why: the timeline answered, but not with entries. */
	fail(detail: string): void {
		const note = document.createElement("p");
		note.className = "muted";
		note.textContent = detail;
		this.list.replaceWith(note);
		(this.panel.querySelector("input[type=search]") as HTMLElement).hidden = true;
		this.panel.hidden = false;
	}

	/** The entry before a moment or after it, of those shown: for the keys. */
	step(position: number, by: 1 | -1): Entry | undefined {
		const shown = this.entries.filter((_, i) => !this.buttons[i]?.parentElement?.hidden);
		// An entry seeks to a second before itself, and so is passed by as much.
		return by === 1
			? shown.find((entry) => entry.at > position + LEAD_MS + 50)
			: shown.findLast((entry) => entry.at < position + LEAD_MS - 50);
	}

	/** The last entry reached marked as the current one, and kept in sight unless the pointer is in the list. */
	at(position: number): void {
		let low = 0;
		let high = this.entries.length;
		while (low < high) {
			const mid = (low + high) >>> 1;
			if ((this.entries[mid] as Entry).at <= position + LEAD_MS) low = mid + 1;
			else high = mid;
		}
		const index = low - 1;
		if (index === this.currentIndex) return;
		this.buttons[this.currentIndex]?.removeAttribute("aria-current");
		const current = this.buttons[index];
		current?.setAttribute("aria-current", "true");
		this.currentIndex = index;
		if (!current || this.list.matches(":hover, :has(:focus-visible)")) return;
		// The list's own scrolling alone: `scrollIntoView` would move the page too.
		const { top, bottom } = this.list.getBoundingClientRect();
		const place = current.getBoundingClientRect();
		if (place.top < top || place.bottom > bottom)
			this.list.scrollTop += place.top - top - (bottom - top) / 3;
	}
}
