/**
 * The still page's script (`src/recordings.ts` serves it, `?still=1`): one
 * moment of a recording, the page as its visitor saw it, rebuilt by rrweb's
 * Replayer from the recording's full snapshot and the events after it, and
 * drawn whole at the recorded width, scale 1, from the top left, with no
 * controls. The app frames it under a variant's heatmap (API.md §5.18), and
 * hears its size by `postMessage`, to this origin alone, so that it can size
 * its frame to it and lay the points over it exactly.
 *
 * As in the player, the page is rebuilt in an iframe sandboxed
 * `allow-same-origin` alone: none of its scripts run. This script reads the
 * rebuilt page's layout from outside, as it may on the same origin.
 *
 * Drawn whole, the frame is as tall as the page, and anything sized by the
 * viewport's height would grow with it; those sizes are held at what they
 * were at the visitor's height (`viewportPins`), so the page keeps the
 * layout its clicks were made on.
 */

import { type eventWithTime, Replayer } from "rrweb";
import { framedBlocks, type Line, readBlock, yieldToPage } from "./blocks.ts";
import { ScreenshotFrames } from "./mobile/frames.ts";
import { REPLAYER_CONFIG } from "./player.ts";
import {
	type Measured,
	SETTLE_MS,
	STILL_MESSAGE,
	stillMoment,
	viewportPins,
} from "./still-moment.ts";

/** Blocks a request, as the player asks them. */
const BATCH = 20;
/** How long the page's images, styles and fonts are waited for before the still is told ready. */
const LOAD_WAIT_MS = 5000;
/** What a recording shows before its viewport is known: a laptop's, as the player's. */
const DEFAULT_SIZE = { width: 1280, height: 800 };

const root = document.getElementById("recording") as HTMLElement;
const stage = document.getElementById("stage") as HTMLElement;
const note = document.getElementById("stage-note") as HTMLElement;
const session = root.dataset.session ?? "";
const project = root.dataset.project ?? "";
const page = root.dataset.page || null;
const blocks = JSON.parse(root.dataset.blocks ?? "[]") as Array<[number, number]>;
const start = blocks.reduce((first, [from]) => Math.min(first, from), Number.POSITIVE_INFINITY);
const asked = Number(root.dataset.at);
const at = Number.isFinite(asked) && asked > 0 ? asked : start;

/** What the framing page hears: a size once the still is drawn, and again whenever it changes. */
function tell(message: Record<string, unknown>): void {
	root.dataset.state = String(message.state);
	if (window.parent === window) return;
	window.parent.postMessage({ type: STILL_MESSAGE, session, ...message }, location.origin);
}

function routeOf(query: Record<string, string>): string {
	const params = new URLSearchParams(query);
	if (project) params.set("project", project);
	return `/recordings/${encodeURIComponent(session)}/snapshots?${params}`;
}

/**
 * The recording's lines, a batch of blocks at a time, until the moment is
 * known and every block it needs has arrived: the rest is not fetched.
 */
async function load(): Promise<Line[]> {
	const lines: Line[] = [];
	const frames = new ScreenshotFrames();
	let done = 0;
	for (let from = 0; from < blocks.length; from += BATCH) {
		const to = Math.min(blocks.length, from + BATCH) - 1;
		const response = await fetch(
			routeOf({ start_blob_key: String(from), end_blob_key: String(to) }),
			{ headers: { accept: "application/octet-stream" } },
		);
		if (!response.ok || !response.body) throw new Error(`the server answered ${response.status}`);
		for await (const bytes of framedBlocks(response.body)) {
			lines.push(...(await readBlock(bytes, frames)));
			done++;
			await yieldToPage();
		}
		// Enough: a moment on the page, and the next block starting past its settling.
		const moment = stillMoment(lines, at, page);
		const next = blocks[done]?.[0];
		if (moment?.matched && next !== undefined && next > moment.at + SETTLE_MS) break;
	}
	return lines;
}

/**
 * Waits for what the rebuilt page still loads, its style sheets, fonts and
 * images, a while at most; `lazy` images too only once the frame is tall
 * enough for them to load. Elements of the frame's own realm, so told apart
 * by their tag rather than by `instanceof`.
 */
async function loaded(doc: Document, lazy: boolean): Promise<void> {
	const pending = [...doc.querySelectorAll("img, link[rel=stylesheet]")]
		.filter((element) =>
			element.tagName === "IMG"
				? !(element as HTMLImageElement).complete &&
					(lazy || (element as HTMLImageElement).loading !== "lazy")
				: !(element as HTMLLinkElement).sheet,
		)
		.map(
			(element) =>
				new Promise<void>((resolve) => {
					element.addEventListener("load", () => resolve(), { once: true });
					element.addEventListener("error", () => resolve(), { once: true });
				}),
		);
	const fonts = (doc as Document & { fonts?: FontFaceSet }).fonts?.ready.then(() => {});
	await Promise.race([
		Promise.all([...pending, fonts]),
		new Promise((resolve) => {
			setTimeout(resolve, LOAD_WAIT_MS);
		}),
	]);
}

const frame = () =>
	new Promise<void>((resolve) => {
		requestAnimationFrame(() => resolve());
	});

/** An element's sizes, as its computed style says them. */
function measure(elements: readonly Element[]): Measured[] {
	return elements.map((element) => {
		const style = getComputedStyle(element);
		return { height: style.height, minHeight: style.minHeight, maxHeight: style.maxHeight };
	});
}

async function still(): Promise<void> {
	const lines = await load();
	const moment = stillMoment(lines, at, page);
	if (!moment) {
		note.textContent = "This recording holds no full snapshot of a web page to show.";
		tell({ state: "empty" });
		return;
	}
	const events = lines
		.filter((line) => line.windowId === moment.windowId)
		.map((line) => line.event)
		.sort((a, b) => a.timestamp - b.timestamp);
	const replayer = new Replayer(events as eventWithTime[], {
		...REPLAYER_CONFIG,
		root: stage,
		mouseTail: false,
	});
	replayer.iframe.tabIndex = -1;
	replayer.iframe.title = "The recorded page";
	replayer.pause(Math.max(0, moment.at - replayer.getMetaData().startTime));
	const iframe = replayer.iframe;
	const doc = iframe.contentDocument;
	if (!doc?.documentElement) throw new Error("the recorded page was not rebuilt");
	const width = Number(iframe.getAttribute("width")) || DEFAULT_SIZE.width;
	const viewport = Number(iframe.getAttribute("height")) || DEFAULT_SIZE.height;
	iframe.setAttribute("width", String(width));
	iframe.setAttribute("height", String(viewport));
	await frame();
	// Its styles in first: the layout the visitor's clicks were made on.
	await loaded(doc, false);
	// What the viewport's height sizes, found by changing nothing else, and held at the visitor's.
	const elements = [...doc.querySelectorAll("*")];
	const before = measure(elements);
	iframe.setAttribute("height", String(viewport * 2));
	const after = measure(elements);
	for (const pin of viewportPins(before, after)) {
		(elements[pin.index] as HTMLElement).style.setProperty(pin.property, pin.value, "important");
	}
	let told = 0;
	const fit = () => {
		iframe.setAttribute("height", String(viewport));
		const height = Math.max(
			viewport,
			doc.documentElement.scrollHeight,
			doc.body?.scrollHeight ?? 0,
		);
		iframe.setAttribute("height", String(height));
		return height;
	};
	fit();
	await frame();
	await loaded(doc, true);
	const height = fit();
	note.hidden = true;
	told = height;
	tell({ state: "ready", width, height, matched: moment.matched, at: moment.at });
	// A late image or font that changes the page's height: the frame follows, and is told.
	new ResizeObserver(() => {
		const now = fit();
		if (now !== told) {
			told = now;
			tell({ state: "ready", width, height: now, matched: moment.matched, at: moment.at });
		}
	}).observe(doc.documentElement);
}

tell({ state: "loading" });
void still().catch((failure: unknown) => {
	note.hidden = false;
	note.textContent = `The page could not be rebuilt: ${failure instanceof Error ? failure.message : String(failure)}.`;
	tell({ state: "failed" });
});
