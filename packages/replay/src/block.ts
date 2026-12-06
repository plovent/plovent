/**
 * One session's part of a request, as a block: its rrweb events, each moved by
 * the sender's clock skew, as `[windowId, event]` lines; and the summary row
 * PostHog's consumer writes for a block.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 6e7cc9fffbd5e1ec4e3aa947adea9de46aa962c2:
 *
 *   nodejs/src/ingestion/pipelines/sessionreplay/parse-message-step.ts
 *       which events are kept, the clock skew, the 7-day window
 *   nodejs/src/ingestion/pipelines/sessionreplay/sessions/session-block-recorder.ts
 *       the lines and every count
 *   nodejs/src/ingestion/pipelines/sessionreplay/sessions/session-console-log-recorder.ts
 *       the console counts, and the lines stored for search
 *
 * PostHog's block is a Kafka message, one request; here it is one request's
 * part for one session (REPLAY.md §2), so it holds one message.
 */

import { type ConsoleLine, consoleLineOf, distinctLines } from "./console.ts";
import type { SessionSnapshots } from "./request.ts";
import {
	hrefFrom,
	isClick,
	isKeypress,
	isMouseActivity,
	type SnapshotEvent,
	type SnapshotMode,
	snapshotModeFrom,
	withoutRouteHref,
} from "./rrweb.ts";
import { activeMilliseconds, type SegmentationEvent, toSegmentationEvent } from "./segmentation.ts";

const TIMESTAMP_DIFF_THRESHOLD_DAYS = 7;
const DAY_MS = 86_400_000;
const CLOCK_SKEW_QUANTUM_MS = 5 * 60 * 1000;
const MAX_SNAPSHOT_FIELD_LENGTH = 1000;
const MAX_URL_LENGTH = 4 * 1024;
const MAX_URLS_COUNT = 25;
/** The range of a JavaScript date, which PostHog's Luxon checks a timestamp against. */
const MAX_DATE_MS = 8.64e15;

/**
 * The sender's clock skew, `sent_at` against arrival, rounded to 5 minutes, so
 * every request of a session moves by the same amount and network latency
 * cannot reorder its events. None without a `sent_at`.
 */
export function clockSkewMs(sentAt: number | null, now: number): number {
	if (sentAt === null || !Number.isFinite(sentAt)) return 0;
	const skew = Math.round((sentAt - now) / CLOCK_SKEW_QUANTUM_MS) * CLOCK_SKEW_QUANTUM_MS;
	// A small negative skew rounds to -0.
	return skew === 0 ? 0 : skew;
}

/** A block's summary: PostHog's `session_replay_events` row, less its storage. */
export interface BlockSummary {
	/** Epoch ms, the earliest and latest of the block's events. */
	first_timestamp: number;
	last_timestamp: number;
	first_url: string | null;
	urls: string[];
	click_count: number;
	keypress_count: number;
	mouse_activity_count: number;
	active_milliseconds: number;
	console_log_count: number;
	console_warn_count: number;
	console_error_count: number;
	/** Bytes of the lines, before compression. */
	size: number;
	event_count: number;
	message_count: number;
	snapshot_source: string;
	snapshot_library: string | null;
	snapshot_mode: SnapshotMode | null;
}

export type BlockOutcome =
	| {
			kind: "block";
			lines: string;
			summary: BlockSummary;
			/** Its console lines, each level and message once: none where the project does not capture them. */
			console: ConsoleLine[];
	  }
	| {
			kind: "dropped";
			reason: "message_contained_no_valid_rrweb_events" | "message_timestamp_diff_too_large";
	  };

export interface BlockContext {
	/** Arrival, epoch ms. */
	now: number;
	/** The request's `sent_at`, epoch ms, or null. */
	sentAt: number | null;
	/** Whether the project captures console logs: counts are 0, and lines none, otherwise. */
	consoleLogs: boolean;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * The session's block, or why PostHog's consumer would drop it: no event with
 * a timestamp above 0, or events starting or ending 7 days or more from now.
 */
export function buildBlock(session: SessionSnapshots, context: BlockContext): BlockOutcome {
	const skew = clockSkewMs(context.sentAt, context.now);

	const kept: Array<readonly [string, SnapshotEvent]> = [];
	let start = Number.POSITIVE_INFINITY;
	let end = Number.NEGATIVE_INFINITY;
	for (const [windowId, item] of session.entries) {
		if (!isObject(item) || typeof item.timestamp !== "number" || item.timestamp <= 0) continue;
		// Corrected on the event itself, as it is stored that way.
		const timestamp = item.timestamp - skew;
		if (!Number.isFinite(timestamp) || Math.abs(timestamp) > MAX_DATE_MS) continue;
		item.timestamp = timestamp;
		kept.push([windowId, item as SnapshotEvent]);
		start = Math.min(start, timestamp);
		end = Math.max(end, timestamp);
	}
	if (kept.length === 0)
		return { kind: "dropped", reason: "message_contained_no_valid_rrweb_events" };

	const threshold = TIMESTAMP_DIFF_THRESHOLD_DAYS * DAY_MS;
	if (Math.abs(start - context.now) >= threshold || Math.abs(end - context.now) >= threshold) {
		return { kind: "dropped", reason: "message_timestamp_diff_too_large" };
	}

	const summary: BlockSummary = {
		first_timestamp: start,
		last_timestamp: end,
		first_url: null,
		urls: [],
		click_count: 0,
		keypress_count: 0,
		mouse_activity_count: 0,
		active_milliseconds: 0,
		console_log_count: 0,
		console_warn_count: 0,
		console_error_count: 0,
		size: 0,
		event_count: 0,
		message_count: 1,
		snapshot_source: (session.snapshotSource || "web").slice(0, MAX_SNAPSHOT_FIELD_LENGTH),
		snapshot_library: session.snapshotLibrary
			? session.snapshotLibrary.slice(0, MAX_SNAPSHOT_FIELD_LENGTH)
			: null,
		snapshot_mode: null,
	};
	const urls = new Set<string>();
	const segmentation: SegmentationEvent[] = [];
	const lines: string[] = [];
	const consoleLines: ConsoleLine[] = [];

	for (const [windowId, event] of kept) {
		if (summary.snapshot_mode === null && session.snapshotSource === "mobile") {
			summary.snapshot_mode = snapshotModeFrom(event);
		}
		// A router's routes carried in the page address (`plv_rt`, API.md §5.62) are the address's
		// alone: the page a recording names is stored, and summarized, without them.
		withoutRouteHref(event);
		lines.push(`${JSON.stringify([windowId, event])}\n`);
		segmentation.push(toSegmentationEvent(event));

		const href = hrefFrom(event);
		if (href) {
			const url = href.length > MAX_URL_LENGTH ? href.slice(0, MAX_URL_LENGTH) : href;
			summary.first_url ??= url;
			if (urls.size < MAX_URLS_COUNT) urls.add(url);
		}
		if (isClick(event)) summary.click_count += 1;
		if (isKeypress(event)) summary.keypress_count += 1;
		if (isMouseActivity(event)) summary.mouse_activity_count += 1;
		const line = context.consoleLogs ? consoleLineOf(event) : null;
		if (line) {
			if (line.level === "info") summary.console_log_count += 1;
			else if (line.level === "warn") summary.console_warn_count += 1;
			else summary.console_error_count += 1;
			consoleLines.push(line);
		}
		summary.event_count += 1;
	}

	const text = lines.join("");
	summary.urls = [...urls];
	summary.active_milliseconds = activeMilliseconds(segmentation);
	summary.size = new TextEncoder().encode(text).length;
	// Counted every one, stored once each, as PostHog does.
	return { kind: "block", lines: text, summary, console: distinctLines(consoleLines) };
}

/** A block's lines, gzipped, as it is stored. */
export async function compressBlock(lines: string): Promise<Uint8Array> {
	const stream = new Blob([lines]).stream().pipeThrough(new CompressionStream("gzip"));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** A stored block's lines. */
export async function decompressBlock(bytes: Uint8Array): Promise<string> {
	const stream = new Blob([bytes as Uint8Array<ArrayBuffer>])
		.stream()
		.pipeThrough(new DecompressionStream("gzip"));
	return new Response(stream).text();
}
