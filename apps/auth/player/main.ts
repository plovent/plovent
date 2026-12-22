/**
 * The recording page's script (`src/recordings.ts` serves the page): the
 * recording's blocks fetched through the auth Worker a batch at a time,
 * inflated here as each arrives and handed to the player; the controls and
 * their keys; the timeline beside it; and the recordings before and after
 * it in the list it was opened from. Bundled with rrweb by
 * `scripts/build-player.mjs` into the Worker's own assets.
 */

import { framedBlocks, readBlock, yieldToPage } from "./blocks.ts";
import { ScreenshotFrames } from "./mobile/frames.ts";
import { Player } from "./player.ts";
import { clock, entriesOf, tracesUrlOf } from "./entries.ts";
import { readQueue } from "./queue.ts";
import { Timeline } from "./timeline.ts";
import { Track } from "./track.ts";

/** Blocks a request: the API serves up to 100, and fewer start the player sooner. */
const BATCH = 20;
const SPEEDS = [0.5, 1, 2, 4, 8, 16];
/** How far the arrow keys move, and J and L. */
const STEP_MS = 5000;
const JUMP_MS = 10_000;

const byId = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const root = byId<HTMLElement>("recording");
const session = root.dataset.session ?? "";
const project = root.dataset.project ?? "";
const blocks = JSON.parse(root.dataset.blocks ?? "[]") as Array<[number, number]>;
const start = blocks.reduce((first, [from]) => Math.min(first, from), Number.POSITIVE_INFINITY);
const end = blocks.reduce((last, [, to]) => Math.max(last, to), start);
/** Where a link asks playback to begin (`?at=`, epoch ms), such as a variant's first exposure: else the start. */
const startAt = Number(root.dataset.at);
let started = !(Number.isFinite(startAt) && startAt > start);

const stage = byId<HTMLElement>("stage");
const note = byId<HTMLElement>("stage-note");
const play = byId<HTMLButtonElement>("play");
const playLabel = byId<HTMLElement>("play-label");
const seek = byId<HTMLInputElement>("seek");
const time = byId<HTMLElement>("time");
const speed = byId<HTMLSelectElement>("speed");
const skip = byId<HTMLInputElement>("skip");
const windowLabel = byId<HTMLElement>("window");
const progress = byId<HTMLElement>("progress");
const waiting = byId<HTMLElement>("waiting");
const error = byId<HTMLElement>("error");

const player = new Player(stage, start, end);
const track = new Track(byId("track"), start);
/** A page of the app's, on this origin, in this recording's project. */
const inApp = (path: string) => (project ? `${path}?${new URLSearchParams({ project })}` : path);
const timeline = new Timeline(
	byId("timeline"),
	start,
	(at) => player.seek(at),
	(id) => inApp(`/errors/${encodeURIComponent(id)}`),
);

/** A route of this recording's on the auth Worker, in its project. */
function routeOf(what: string, query: Record<string, string> = {}): string {
	const params = new URLSearchParams(query);
	if (project) params.set("project", project);
	const search = params.toString();
	return `/recordings/${encodeURIComponent(session)}/${what}${search ? `?${search}` : ""}`;
}

/** What a failed answer says, or its status. */
async function detailOf(response: Response): Promise<string> {
	const body = (await response.json().catch(() => null)) as { detail?: unknown } | null;
	return typeof body?.detail === "string" ? body.detail : `the server answered ${response.status}`;
}

// A person's speed and skipping, kept in this browser where it lets us.
const remembered = (key: string): string | null => {
	try {
		return localStorage.getItem(`plovent.player.${key}`);
	} catch {
		return null;
	}
};
const remember = (key: string, value: string): void => {
	try {
		localStorage.setItem(`plovent.player.${key}`, value);
	} catch {
		// Storage off: the choice holds for this page.
	}
};
const keptSpeed = Number(remembered("speed"));
if (SPEEDS.includes(keptSpeed)) {
	speed.value = String(keptSpeed);
	player.setSpeed(keptSpeed);
}
if (remembered("skip") === "false") {
	skip.checked = false;
	player.setSkip(false);
}

// What the controls show, set only where it changed.
let scrubbing = false;
let shown = { label: "", time: "", value: "", max: "", second: -1, windows: "", waiting: false };
const address = byId<HTMLElement>("address");
const viewport = byId<HTMLElement>("viewport");
/** The pages the timeline names, for a recorder that says an address once and changes it in place. */
let pages: Array<{ at: number; url: string }> = [];

/** The address shown now: the recorder's or the timeline's, whichever changed last. */
function addressNow(): string {
	const page = pages.findLast(({ at }) => at <= player.position);
	return page?.url ?? player.href ?? pages[0]?.url ?? "";
}

function renderPage(): void {
	const at = addressNow();
	if (address.textContent !== at) {
		address.textContent = at;
		address.title = at;
	}
	const size = player.viewport;
	const said = size ? `${size.width} × ${size.height}` : "";
	if (viewport.textContent !== said) viewport.textContent = said;
}
function render(): void {
	const position = player.position - start;
	const length = player.end - start;
	const label = player.playing ? "Pause" : player.ended ? "Replay" : "Play";
	if (label !== shown.label) {
		playLabel.textContent = label;
		play.title = `${label} (Space)`;
		root.dataset.play = label.toLowerCase();
	}
	play.disabled = !player.ready;
	seek.disabled = !player.ready;
	const max = String(length);
	if (max !== shown.max) {
		seek.max = max;
		track.draw(player.end, player.idle());
	}
	track.at(player.position, player.buffered);
	renderPage();
	if (!scrubbing) {
		const value = String(Math.round(position));
		if (value !== shown.value) seek.value = value;
		shown.value = value;
	}
	const text = `${clock(position)} / ${clock(length)}`;
	if (text !== shown.time) time.textContent = text;
	// Said once a second, not every frame.
	const second = Math.floor(position / 1000);
	if (second !== shown.second) {
		seek.setAttribute("aria-valuetext", `${clock(position)} of ${clock(length)}`);
	}
	const windows = player.window ? `Window ${player.window}` : "";
	if (windows !== shown.windows) {
		windowLabel.textContent = windows;
		windowLabel.hidden = windows === "";
	}
	if (player.waiting !== shown.waiting) waiting.hidden = !player.waiting;
	timeline.at(player.position);
	shown = { label, time: text, value: shown.value, max, second, windows, waiting: player.waiting };
}
player.onChange = render;

play.addEventListener("click", () => player.toggle());
// The picture plays and pauses too, as a video's does; the button is the one the keyboard reaches.
byId("over").addEventListener("click", () => {
	if (player.ready) player.toggle();
});
byId("back").addEventListener("click", () => player.seek(player.position - JUMP_MS));
byId("forward").addEventListener("click", () => player.seek(player.position + JUMP_MS));

// Said for a moment over the picture: a jump, a link copied, a speed changed by its key.
const flash = byId<HTMLElement>("flash");
let flashing = 0;
function say(text: string): void {
	flash.textContent = text;
	flash.classList.add("on");
	clearTimeout(flashing);
	flashing = window.setTimeout(() => flash.classList.remove("on"), 1400);
}
player.onSkip = (ms) => say(`Skipped ${clock(ms)} of inactivity`);

const full = byId<HTMLButtonElement>("full");
const screen = byId<HTMLElement>("player");
// iPhones have no fullscreen for a page's own elements: no button that does nothing.
full.hidden = !document.fullscreenEnabled;
function toggleFull(): void {
	if (document.fullscreenElement) void document.exitFullscreen();
	else void screen.requestFullscreen?.().catch(() => {});
}
full.addEventListener("click", toggleFull);
document.addEventListener("fullscreenchange", () => {
	const label = document.fullscreenElement ? "Leave full screen" : "Full screen";
	full.title = `${label} (F)`;
	full.setAttribute("aria-label", label);
});

/** A link to this recording from this moment on. */
async function copyLink(): Promise<void> {
	const link = new URL(location.href);
	link.search = new URLSearchParams({
		...(project ? { project } : {}),
		at: String(Math.round(player.position)),
	}).toString();
	try {
		await navigator.clipboard.writeText(link.href);
		say(`Link copied, from ${clock(player.position - start)}`);
	} catch {
		say("The browser refused the clipboard");
	}
}
byId("link").addEventListener("click", () => void copyLink());

const keys = byId<HTMLDialogElement>("keys");
byId("help").addEventListener("click", () => keys.showModal());
keys.addEventListener("click", (event) => {
	// Its backdrop is the dialog's own; what it holds is not.
	if (event.target === keys) keys.close();
});

// When it was, as the person's own clock says it.
for (const when of document.querySelectorAll<HTMLTimeElement>("time[data-local]"))
	when.textContent = new Intl.DateTimeFormat(undefined, {
		dateStyle: "medium",
		timeStyle: "short",
	}).format(new Date(when.dateTime));

// The list it was opened from: back to it as it was, and the recordings either side.
const queue = readQueue(session, project);
const previous = byId<HTMLAnchorElement>("previous");
const next = byId<HTMLAnchorElement>("next");
if (queue) {
	const list = byId<HTMLAnchorElement>("list");
	list.href = queue.back;
	// Another screen's list, a person's: the crumb is no longer the Replays screen's.
	if (!queue.back.startsWith("/replays") && list.lastChild) list.lastChild.textContent = "Back";
	const to = (link: HTMLAnchorElement, id: string | null) => {
		if (id) link.href = inApp(`/recordings/${encodeURIComponent(id)}`);
		else link.setAttribute("aria-disabled", "true");
	};
	to(previous, queue.previous);
	to(next, queue.next);
	byId("place").textContent = `${queue.place} of ${queue.of}`;
	byId("queue").hidden = false;
}

// Dragging the position pauses, and seeks a frame at a time; letting go plays on if it was.
let resume = false;
let pending: number | null = null;
seek.addEventListener("input", () => {
	if (!scrubbing) {
		scrubbing = true;
		resume = player.playing;
		if (resume) player.pause();
	}
	const first = pending === null;
	pending = start + Number(seek.value);
	if (first) {
		requestAnimationFrame(() => {
			if (pending !== null) player.seek(pending);
			pending = null;
		});
	}
	time.textContent = `${clock(Number(seek.value))} / ${clock(player.end - start)}`;
});
seek.addEventListener("change", () => {
	pending = null;
	scrubbing = false;
	player.seek(start + Number(seek.value));
	if (resume) player.play();
	resume = false;
});

speed.addEventListener("change", () => {
	player.setSpeed(Number(speed.value));
	remember("speed", speed.value);
});
skip.addEventListener("change", () => {
	player.setSkip(skip.checked);
	remember("skip", String(skip.checked));
});

/** To the entry before or after, of those the panel shows. */
function stepEntry(by: 1 | -1): void {
	const entry = timeline.step(player.position, by);
	if (entry) player.seek(Math.max(start, entry.at - 1000));
}

function changeSpeed(by: number): void {
	const next = SPEEDS[SPEEDS.indexOf(player.speed) + by];
	if (next === undefined) return;
	speed.value = String(next);
	player.setSpeed(next);
	remember("speed", speed.value);
	say(`${next}×`);
}

// Keys, wherever focus is but in a field: what a video player's are.
document.addEventListener("keydown", (event) => {
	if (event.altKey || event.ctrlKey || event.metaKey || keys.open) return;
	const target = event.target instanceof Element ? event.target : null;
	if (
		target?.closest("textarea, select, [contenteditable], input:not([type=range], [type=checkbox])")
	) {
		return;
	}
	if (event.key === "?") {
		keys.showModal();
		event.preventDefault();
		return;
	}
	if (event.key === "N" || event.key === "P") {
		const link = event.key === "N" ? next : previous;
		if (link.href) location.assign(link.href);
		return;
	}
	if (!player.ready) return;
	const onRange = target?.matches("input[type=range]") ?? false;
	const onControl = target?.closest("button, a, summary, input[type=checkbox]") != null;
	switch (event.key) {
		case " ":
			if (onControl) return;
			player.toggle();
			break;
		case "k":
		case "K":
			player.toggle();
			break;
		case "ArrowLeft":
			if (onRange) return;
			player.seek(player.position - STEP_MS);
			break;
		case "ArrowRight":
			if (onRange) return;
			player.seek(player.position + STEP_MS);
			break;
		case "j":
		case "J":
			player.seek(player.position - JUMP_MS);
			break;
		case "l":
		case "L":
			player.seek(player.position + JUMP_MS);
			break;
		case "Home":
			if (onRange) return;
			player.seek(player.start);
			break;
		case "End":
			if (onRange) return;
			player.seek(player.end);
			break;
		case "n":
			stepEntry(1);
			break;
		case "p":
			stepEntry(-1);
			break;
		case "f":
		case "F":
			toggleFull();
			break;
		case "s":
		case "S":
			skip.click();
			say(skip.checked ? "Skipping inactivity" : "Playing inactivity");
			break;
		case "c":
		case "C":
			void copyLink();
			break;
		case "<":
			changeSpeed(-1);
			break;
		case ">":
			changeSpeed(1);
			break;
		default:
			return;
	}
	event.preventDefault();
});

/** Every block, a batch a request, each handed to the player as it arrives. */
async function load(): Promise<void> {
	const frames = new ScreenshotFrames();
	let done = 0;
	let begun = false;
	for (let from = 0; from < blocks.length; from += BATCH) {
		const to = Math.min(blocks.length, from + BATCH) - 1;
		const response = await fetch(
			routeOf("snapshots", { start_blob_key: String(from), end_blob_key: String(to) }),
			{ headers: { accept: "application/octet-stream" } },
		);
		if (!response.ok || !response.body) throw new Error(await detailOf(response));
		for await (const bytes of framedBlocks(response.body)) {
			player.add(await readBlock(bytes, frames));
			done++;
			// Everything before the next block's first event has arrived.
			player.loaded(blocks[done]?.[0] ?? end, done === blocks.length);
			// To the moment the link names, once what it needs has arrived.
			if (
				!started &&
				player.ready &&
				(done === blocks.length || (blocks[done]?.[0] ?? end) >= startAt)
			) {
				started = true;
				player.seek(startAt);
			}
			progress.textContent =
				done === blocks.length ? "" : `Loading, ${Math.floor((done / blocks.length) * 100)}%`;
			if (player.ready) {
				note.hidden = true;
				// Opened from the list, it is to be watched: it plays, unless paused since.
				if (queue && !begun && started) {
					begun = true;
					player.play();
				}
			}
			await yieldToPage();
		}
		track.draw(player.end, player.idle());
	}
	if (done < blocks.length) throw new Error("the recording ended before all its blocks arrived");
}

async function loadTimeline(): Promise<void> {
	const response = await fetch(routeOf("timeline"), { headers: { accept: "application/json" } });
	// No timeline here yet: no panel.
	if (response.status === 404) return;
	if (!response.ok) {
		timeline.fail(`What happened is not shown: ${await detailOf(response)}.`);
		return;
	}
	const entries = entriesOf(await response.json(), start);
	timeline.show(entries);
	track.mark(entries);
	pages = entries.flatMap(({ at, url }) => (url ? [{ at, url }] : []));
	render();
	// The traces view in the project's own Cloudflare account, where a request has a trace to open.
	if (entries.some((entry) => entry.traceId)) {
		const cloudflare = await fetch(routeOf("cloudflare"), {
			headers: { accept: "application/json" },
		});
		if (cloudflare.ok) timeline.traces(tracesUrlOf(await cloudflare.json()));
	}
}

render();
void loadTimeline().catch(() => {
	// The player plays without it.
});
// Where loading is, for whoever drives the page: `loading`, `loaded` or `failed`.
root.dataset.state = "loading";
void load()
	.then(() => {
		root.dataset.state = "loaded";
	})
	.catch((failure: unknown) => {
		root.dataset.state = "failed";
		player.loaded(player.end, true);
		track.draw(player.end, player.idle());
		error.textContent = `Part of the recording did not load (${failure instanceof Error ? failure.message : String(failure)}). What arrived plays.`;
	})
	.finally(() => {
		progress.textContent = "";
		if (!player.ready) {
			note.hidden = false;
			note.textContent =
				"Nothing in this recording can be played here: it holds no full snapshot of a web page.";
		}
	});
