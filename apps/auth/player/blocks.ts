/**
 * A recording's blocks as the auth Worker hands them on: the API's playback
 * with `decompress=false` (API.md §5.8, REPLAY.md §4), each block gzip of
 * `[windowId, event]` lines behind its length in four bytes, big-endian. It
 * is PostHog's length-prefixed form (`parse-encoded-snapshots.ts`), gzip
 * where PostHog's blocks are Snappy, so the browser inflates them itself, as
 * PostHog's player does, and the Worker passes bytes on untouched.
 *
 * Read as they arrive: a block is inflated, split and parsed once its last
 * byte is in, without waiting for the next, and the work yields to the page
 * every 50 ms, so a large recording never holds it up.
 */

import { type RecordedEvent, readEvent } from "./events.ts";
import { ScreenshotFrames } from "./mobile/frames.ts";

/** A line of a block: the window it was recorded in, and what was recorded. */
export interface Line {
	windowId: string;
	event: RecordedEvent;
}

/**
 * Bytes as they arrive, taken from the front: each byte is copied once, into
 * the block it belongs to, however many pieces a large block came in.
 */
class Arrived {
	private chunks: Uint8Array[] = [];
	size = 0;

	push(chunk: Uint8Array): void {
		if (chunk.length === 0) return;
		this.chunks.push(chunk);
		this.size += chunk.length;
	}

	take(count: number): Uint8Array {
		const out = new Uint8Array(count);
		let filled = 0;
		while (filled < count) {
			const chunk = this.chunks[0] as Uint8Array;
			const used = Math.min(chunk.length, count - filled);
			out.set(chunk.subarray(0, used), filled);
			filled += used;
			if (used === chunk.length) this.chunks.shift();
			else this.chunks[0] = chunk.subarray(used);
		}
		this.size -= count;
		return out;
	}
}

/** Each block of a framed stream, as its bytes arrive. */
export async function* framedBlocks(body: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
	const reader = body.getReader();
	const arrived = new Arrived();
	// The next block's length, once its four bytes are in.
	let next: number | null = null;
	let read = false;
	try {
		for (;;) {
			const { value, done } = await reader.read();
			if (value) arrived.push(value);
			for (;;) {
				if (next === null && arrived.size >= 4) {
					next = new DataView(arrived.take(4).buffer).getUint32(0, false);
				}
				if (next === null || arrived.size < next) break;
				yield arrived.take(next);
				next = null;
			}
			if (done) {
				read = true;
				if (next !== null || arrived.size > 0) {
					throw new Error("the recording's last block was cut short");
				}
				return;
			}
		}
	} finally {
		// Left part way, by the reader or an error: the rest is not wanted.
		if (!read) await reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}

/** A block inflated: the browser's own gzip, off the page's script. */
export async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
	const stream = new Blob([bytes as Uint8Array<ArrayBuffer>])
		.stream()
		.pipeThrough(new DecompressionStream("gzip"));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** The page's turn: `scheduler.yield()` where there is one, else a task. */
export const yieldToPage = (): Promise<void> => {
	const scheduler = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
	return scheduler?.yield
		? scheduler.yield()
		: new Promise((resolve) => {
				setTimeout(resolve, 0);
			});
};

/** How long a run of work may hold the page: past it, a task is long. */
const SLICE_MS = 50;

/**
 * A block's lines, each event inflated and checked (`events.ts`), in time
 * order, as PostHog's player sorts a source's, and a mobile app's screenshots
 * framed (`mobile/frames.ts`; one `frames` for all of a recording's blocks):
 * a line that does not parse is passed over, as its player passes it over.
 */
export async function readBlock(
	bytes: Uint8Array,
	frames: ScreenshotFrames = new ScreenshotFrames(),
): Promise<Line[]> {
	const text = new TextDecoder().decode(await gunzip(bytes));
	const lines: Line[] = [];
	let deadline = performance.now() + SLICE_MS;
	let start = 0;
	while (start < text.length) {
		let end = text.indexOf("\n", start);
		if (end === -1) end = text.length;
		const line = text.slice(start, end);
		start = end + 1;
		if (line.trim() === "") continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			continue;
		}
		if (!Array.isArray(parsed) || typeof parsed[0] !== "string") continue;
		for (const event of readEvent(parsed[1])) lines.push({ windowId: parsed[0], event });
		if (performance.now() >= deadline) {
			await yieldToPage();
			deadline = performance.now() + SLICE_MS;
		}
	}
	// Stable: lines of the same time keep the order they were recorded in.
	return frames.block(lines.sort((a, b) => a.event.timestamp - b.event.timestamp));
}
