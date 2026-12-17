/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 904f80264e6788cdaf4514fd225b71e59b402632,
 * common/replay-shared/src/snapshot-processing/process-all-snapshots.ts (the
 * mobile steps of processSnapshot, with extractImgNodeFromMobileIncremental,
 * isScreenshotOnlyUpdate, extractImgNodeFromScreenshotOnlyFull,
 * swapOrRememberScreenshot, createScreenshotMutation,
 * createMinimalFullSnapshot and createPushPatchedMeta) and
 * patch-meta-event.ts (extractDimensionsFromMobileSnapshot and
 * getHrefFromSnapshot).
 *
 * What a mobile recording needs once its events are rrweb's (index.ts), in a
 * block's events in time order:
 *
 * - posthog-android sends each screenshot after the first as an update, so an
 *   update holding a screenshot gets a full snapshot of it a millisecond
 *   before: playing or seeking from there never needs an earlier block.
 * - posthog-ios and Flutter send every screenshot as a full snapshot, and
 *   rebuilding the document for each flashes white in WebKit, so a frame of
 *   the same image's id and size as the window's last is a change of that
 *   image's `src`, up to 30 in a row, then a full snapshot again, so seeking
 *   stays cheap. Each block keeps its first screenshot a full snapshot.
 * - A full snapshot with no meta since the last one gets a meta with the
 *   screenshot's size, which is the app's screen, so the Replayer sizes the
 *   frame.
 *
 * Changed for Plovent: a block is PostHog's source, and the frames of one
 * recording are one `ScreenshotFrames`. The meta is patched from a mobile
 * snapshot's screenshot alone: PostHog's falls back to a viewport read from
 * the recording's events, for a web recording without its meta, where
 * Plovent's player shows the size the Replayer says. PostHog's dropping of
 * identical snapshots at one time, which is not a mobile step, and its
 * telemetry are left out; events the Replayer would throw on are already
 * dropped (`playable`, events.ts).
 */

import { FULL_SNAPSHOT, INCREMENTAL_SNAPSHOT, META, type RecordedEvent } from "../events.ts";
import { isObject } from "./support.ts";
import {
	makeScreenshotDocumentNode,
	SCREEN_CHROME_PARENT_IDS,
	SCREENSHOT_ATTRIBUTE,
} from "./transformer/transformers.ts";

/** A line of a block: the window it was recorded in, and the event. */
interface Framed {
	windowId: string;
	event: RecordedEvent;
}

/** A screenshot's serialized `img`, as far as framing reads it. */
interface Img {
	id: number;
	type: number;
	tagName: string;
	attributes: Record<string, unknown>;
}

const MUTATION = 0;

/** PostHog's `SCREENSHOT_MUTATIONS_PER_FULL_SNAPSHOT`: `src` changes before a full snapshot again. */
export const SWAPS_PER_FULL_SNAPSHOT = 30;

const isElement = (node: unknown, tagName: string): node is Img =>
	isObject(node) && node.type === 2 && node.tagName === tagName;

const isScreenshot = (node: unknown): node is Img =>
	isElement(node, "img") &&
	isObject(node.attributes) &&
	Boolean(node.attributes[SCREENSHOT_ATTRIBUTE]);

/** The screenshot an update adds, among its first three adds. */
function imgOfUpdate(event: RecordedEvent): Img | undefined {
	if (event.type !== INCREMENTAL_SNAPSHOT || !isObject(event.data)) return undefined;
	const data = event.data;
	if (data.source !== MUTATION || !Array.isArray(data.adds)) return undefined;
	for (const add of data.adds.slice(0, 3)) {
		const node: unknown = isObject(add) ? add.node : undefined;
		if (isScreenshot(node)) return node;
	}
	return undefined;
}

/** An Android screenshot update: a remove and an add of the same image, and nothing else. */
function isScreenshotOnlyUpdate(event: RecordedEvent): boolean {
	const data = event.data as Record<string, unknown>;
	const adds = data.adds as Array<{ node: Img }>;
	const removes = data.removes ?? [];
	return (
		adds.length === 1 &&
		!(data.texts as unknown[] | undefined)?.length &&
		!(data.attributes as unknown[] | undefined)?.length &&
		Array.isArray(removes) &&
		removes.every((removal: unknown) => isObject(removal) && removal.id === adds[0]?.node.id)
	);
}

const childOf = (parent: unknown, tagName: string): unknown =>
	isObject(parent) && Array.isArray(parent.childNodes)
		? parent.childNodes.find((node: unknown) => isElement(node, tagName))
		: undefined;

/**
 * The screenshot of a full snapshot that holds nothing else: its body the
 * screenshot and the empty keyboard, navigation bar and status bar the
 * transformer adds.
 */
function imgOfScreenshotOnlyFull(event: RecordedEvent): Img | undefined {
	const body = childOf(childOf((event.data as { node?: unknown }).node, "html"), "body");
	if (!isObject(body) || !Array.isArray(body.childNodes)) return undefined;
	let img: Img | undefined;
	for (const child of body.childNodes as unknown[]) {
		if (!isObject(child)) return undefined;
		if (isObject(child.attributes) && child.attributes[SCREENSHOT_ATTRIBUTE]) {
			if (img) return undefined;
			img = child as unknown as Img;
		} else if (
			!SCREEN_CHROME_PARENT_IDS.has(child.id as number) ||
			(child.childNodes as unknown[] | undefined)?.length
		) {
			return undefined;
		}
	}
	return img;
}

/** A mobile full snapshot's size and screen: its screenshot's, where it has one. */
export function dimensionsOf(
	event: RecordedEvent,
): { width: string; height: string; href: string } | undefined {
	if (event.type !== FULL_SNAPSHOT || !isObject(event.data)) return undefined;
	const data = event.data;
	const html = childOf(data.node, "html");
	const body =
		isObject(html) && Array.isArray(html.childNodes)
			? html.childNodes.find(
					(child: unknown) =>
						isElement(child, "body") &&
						isObject(child.attributes) &&
						child.attributes["data-rrweb-id"],
				)
			: undefined;
	if (!isObject(body) || !Array.isArray(body.childNodes)) return undefined;
	for (const child of body.childNodes as unknown[]) {
		if (isScreenshot(child) && child.attributes.width && child.attributes.height) {
			const payload = isObject(data.payload) ? data.payload : {};
			const href = data.href || payload.href;
			return {
				width: String(child.attributes.width),
				height: String(child.attributes.height),
				href: typeof href === "string" && href ? href : "unknown",
			};
		}
	}
	return undefined;
}

/** A frame as a change of the window's screenshot's `src`. */
function srcChange(timestamp: number, img: Img): RecordedEvent {
	const { src, width, height, style } = img.attributes;
	return {
		type: INCREMENTAL_SNAPSHOT,
		timestamp,
		data: {
			source: MUTATION,
			texts: [],
			attributes: [
				{
					id: img.id,
					// rrweb sets only attribute values that are strings.
					attributes: {
						src,
						width: String(width),
						height: String(height),
						style,
						[SCREENSHOT_ATTRIBUTE]: "true",
					},
				},
			],
			removes: [],
			adds: [],
		},
	};
}

/** A recording's screenshots framed for the Replayer, a block at a time, in order. */
export class ScreenshotFrames {
	private hasSeenMeta = false;
	private readonly seenFull = new Set<string>();
	/** Each window's last screenshot in this block, and the `src` changes since. */
	private screenshots = new Map<string, { img: Img; swaps: number }>();

	/** A block's lines, in time order. */
	block(lines: readonly Framed[]): Framed[] {
		// Each block keeps a full snapshot of its own, so seeking into it never needs another.
		this.screenshots = new Map();
		const out: Framed[] = [];
		for (const line of lines) this.frame(line, out);
		// Stable: a patched meta stays before its full snapshot.
		return out.sort((a, b) => a.event.timestamp - b.event.timestamp);
	}

	private frame(line: Framed, out: Framed[]): void {
		const { windowId, event } = line;
		const hasSeenFull = this.seenFull.has(windowId);
		if (event.type === META) {
			this.hasSeenMeta = true;
			this.screenshots.delete(windowId);
		}
		const img = imgOfUpdate(event);
		if (img) {
			// An update that changes more than the screenshot can't be a change of its `src`.
			if (
				this.swapOrRemember(
					windowId,
					event.timestamp,
					isScreenshotOnlyUpdate(event) ? img : undefined,
					out,
				)
			) {
				return;
			}
			const timestamp = Math.max(0, event.timestamp - 1);
			const full: RecordedEvent = {
				type: FULL_SNAPSHOT,
				timestamp,
				data: {
					node: makeScreenshotDocumentNode(img as never, timestamp),
					initialOffset: { top: 0, left: 0 },
				},
			};
			if (!hasSeenFull) {
				this.hasSeenMeta = this.patchMeta(timestamp, windowId, full, out) || this.hasSeenMeta;
				this.seenFull.add(windowId);
			}
			out.push({ windowId, event: full });
		} else if (
			event.type === INCREMENTAL_SNAPSHOT &&
			isObject(event.data) &&
			event.data.source === MUTATION
		) {
			// Anything else that changes the screen, such as the keyboard opening, is not in the
			// screenshot, so the next frame rebuilds the document.
			this.screenshots.delete(windowId);
		}
		if (event.type === FULL_SNAPSHOT) {
			if (this.swapOrRemember(windowId, event.timestamp, imgOfScreenshotOnlyFull(event), out))
				return;
			this.seenFull.add(windowId);
			this.patchMeta(event.timestamp, windowId, event, out);
			this.hasSeenMeta = false;
		}
		out.push(line);
	}

	/**
	 * A frame of the same image's id and size as the window's last, as a
	 * change of its `src`; anything else becomes the window's screenshot, or
	 * clears it where there is none.
	 */
	private swapOrRemember(
		windowId: string,
		timestamp: number,
		img: Img | undefined,
		out: Framed[],
	): boolean {
		const previous = this.screenshots.get(windowId);
		if (
			img &&
			previous &&
			previous.swaps < SWAPS_PER_FULL_SNAPSHOT &&
			// Without its size, the change would write "undefined" into the width and height.
			img.attributes.width != null &&
			img.attributes.height != null &&
			previous.img.id === img.id &&
			previous.img.attributes.width === img.attributes.width &&
			previous.img.attributes.height === img.attributes.height
		) {
			out.push({ windowId, event: srcChange(timestamp, img) });
			previous.swaps += 1;
			return true;
		}
		if (img) this.screenshots.set(windowId, { img, swaps: 0 });
		else this.screenshots.delete(windowId);
		return false;
	}

	/** A meta before a full snapshot that has none since the last, sized from its screenshot. */
	private patchMeta(
		timestamp: number,
		windowId: string,
		full: RecordedEvent,
		out: Framed[],
	): boolean {
		if (this.hasSeenMeta) return false;
		const viewport = dimensionsOf(full);
		if (!viewport?.width || !viewport.height) return false;
		out.push({
			windowId,
			event: {
				type: META,
				timestamp,
				data: {
					width: Number.parseInt(viewport.width, 10),
					height: Number.parseInt(viewport.height, 10),
					href: viewport.href || "unknown",
				},
			},
		});
		return true;
	}
}
