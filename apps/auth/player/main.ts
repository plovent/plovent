/**
 * The recording page's script (`src/recordings.ts` serves the page): the
 * recording's blocks fetched through the auth Worker a batch at a time,
 * inflated here as each arrives and handed to the player; the controls and
 * their keys; and the timeline beside it. Bundled with rrweb by
 * `scripts/build-player.mjs` into the Worker's own assets.
 */

import { framedBlocks, readBlock, yieldToPage } from "./blocks.ts";
import { ScreenshotFrames } from "./mobile/frames.ts";
import { Player } from "./player.ts";
import { clock, entriesOf, tracesUrlOf } from "./entries.ts";
import { Timeline } from "./timeline.ts";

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
const seek = byId<HTMLInputElement>("seek");
const time = byId<HTMLElement>("time");
const speed = byId<HTMLSelectElement>("speed");
const skip = byId<HTMLInputElement>("skip");
const windowLabel = byId<HTMLElement>("window");
const progress = byId<HTMLElement>("progress");
const waiting = byId<HTMLElement>("waiting");
const error = byId<HTMLElement>("error");

const player = new Player(stage, start, end);
const timeline = new Timeline(byId("timeline"), start, (at) => player.seek(at));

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
function render(): void {
	const position = player.position - start;
	const length = player.end - start;
	const label = player.playing ? "Pause" : player.ended ? "Replay" : "Play";
	if (label !== shown.label) play.textContent = label;
	play.disabled = !player.ready;
	seek.disabled = !player.ready;
	const max = String(length);
	if (max !== shown.max) seek.max = max;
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

function changeSpeed(by: number): void {
	const next = SPEEDS[SPEEDS.indexOf(player.speed) + by];
	if (next === undefined) return;
	speed.value = String(next);
	player.setSpeed(next);
	remember("speed", speed.value);
}

// Keys, wherever focus is but in a field: what a video player's are.
document.addEventListener("keydown", (event) => {
	if (event.altKey || event.ctrlKey || event.metaKey || !player.ready) return;
	const target = event.target instanceof Element ? event.target : null;
	if (
		target?.closest("textarea, select, [contenteditable], input:not([type=range], [type=checkbox])")
	) {
		return;
	}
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
			if (player.ready) note.hidden = true;
			await yieldToPage();
		}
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
