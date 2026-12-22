/**
 * A recording's preview (`src/recordings.ts` serves it, `?preview=1`): the
 * moment that says most about it (`highlight.ts`), scaled to the small frame
 * the app shows it in beside the recording's name, still until the app says
 * to play, then a few seconds around it, over and over. The app and this
 * page hear each other by `postMessage`, on this origin alone.
 *
 * Only the recording's first blocks are read, one request of them, so a
 * list of previews costs a request each: a long recording's moment is the
 * best of its beginning.
 *
 * As in the player, the page is rebuilt in an iframe sandboxed
 * `allow-same-origin` alone: none of its scripts run.
 */

import { type eventWithTime, Replayer } from "rrweb";
import { framedBlocks, type Line, readBlock, yieldToPage } from "./blocks.ts";
import { highlightOf, iconOf } from "./highlight.ts";
import { ScreenshotFrames } from "./mobile/frames.ts";
import { REPLAYER_CONFIG } from "./player.ts";

/** What this page and the one framing it say to each other, as `postMessage`'s `data.type`. */
const PREVIEW_MESSAGE = "plovent:preview";
/** Blocks read, the most one request asks as the player does. */
const BLOCKS = 20;
/** What a recording shows before its viewport is known: a laptop's, as the player's. */
const DEFAULT_SIZE = { width: 1280, height: 800 };

const root = document.getElementById("recording") as HTMLElement;
const stage = document.getElementById("stage") as HTMLElement;
const session = root.dataset.session ?? "";
const project = root.dataset.project ?? "";

function tell(message: Record<string, unknown>): void {
	root.dataset.state = String(message.state);
	if (window.parent === window) return;
	window.parent.postMessage({ type: PREVIEW_MESSAGE, session, ...message }, location.origin);
}

async function load(): Promise<Line[]> {
	const params = new URLSearchParams({
		start_blob_key: "0",
		end_blob_key: String(Math.min(Number(root.dataset.blocks) || 1, BLOCKS) - 1),
		...(project ? { project } : {}),
	});
	const response = await fetch(`/recordings/${encodeURIComponent(session)}/snapshots?${params}`, {
		headers: { accept: "application/octet-stream" },
	});
	if (!response.ok || !response.body) throw new Error(`the server answered ${response.status}`);
	const lines: Line[] = [];
	const frames = new ScreenshotFrames();
	for await (const bytes of framedBlocks(response.body)) {
		lines.push(...(await readBlock(bytes, frames)));
		await yieldToPage();
	}
	return lines;
}

async function preview(): Promise<void> {
	const lines = await load();
	const icon = iconOf(lines);
	const moment = highlightOf(lines);
	if (!moment) {
		tell({ state: "empty", icon });
		return;
	}
	const events = lines
		.filter((line) => line.windowId === moment.windowId && line.event.timestamp <= moment.to)
		.map((line) => line.event)
		.sort((a, b) => a.timestamp - b.timestamp);
	// A replay is made of two events at least.
	if (events.length < 2) {
		tell({ state: "empty", icon });
		return;
	}
	const replayer = new Replayer(events as eventWithTime[], {
		...REPLAYER_CONFIG,
		root: stage,
		mouseTail: false,
	});
	replayer.iframe.tabIndex = -1;
	replayer.iframe.title = "The recorded page";
	let size = DEFAULT_SIZE;
	const fit = () => {
		// Whole, in the frame's middle: a phone's page, or a wide one, between dark bands, as a video is.
		const scale = Math.min(innerWidth / size.width, innerHeight / size.height) || 1;
		const left = (innerWidth - size.width * scale) / 2;
		const top = (innerHeight - size.height * scale) / 2;
		replayer.wrapper.style.transformOrigin = "0 0";
		replayer.wrapper.style.transform = `translate(${left}px, ${top}px) scale(${scale})`;
	};
	replayer.on("resize", (now) => {
		size = now as typeof DEFAULT_SIZE;
		fit();
	});
	addEventListener("resize", fit);
	const started = replayer.getMetaData().startTime;
	const offset = (at: number) => Math.max(0, at - started);
	const rest = () => replayer.pause(offset(moment.at));
	rest();
	fit();

	let watching = 0;
	const stop = () => {
		clearInterval(watching);
		watching = 0;
	};
	addEventListener("message", (event) => {
		if (event.origin !== location.origin || event.source !== window.parent) return;
		const data = event.data as { type?: unknown; play?: unknown } | null;
		if (data?.type !== PREVIEW_MESSAGE) return;
		if (data.play === true && !watching) {
			replayer.play(offset(moment.from));
			watching = window.setInterval(() => {
				if (replayer.getCurrentTime() >= offset(moment.to)) replayer.play(offset(moment.from));
			}, 250);
		} else if (data.play === false && watching) {
			stop();
			rest();
		}
		root.dataset.playing = String(watching !== 0);
	});
	tell({ state: "ready", icon });
}

void preview().catch(() => tell({ state: "failed", icon: null }));
