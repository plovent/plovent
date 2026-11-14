/**
 * Heatmap rows from an event, as PostHog's heatmaps ingestion extracts them
 * (`nodejs/src/ingestion/pipelines/heatmaps/extract-heatmap-data-step.ts` at
 * `6e7cc9f`), for the `heatmaps` table (API.md §5.17).
 *
 * posthog-js sends its points in `$$heatmap` events: `$heatmap_data`, the
 * points of each page, `{url: [{x, y, target_fixed, type}]}`. Any other
 * event with `$heatmap_data`, or with both `$prev_pageview_pathname` and
 * `$current_url` — a page view or page leave after another — carries data
 * too: PostHog's capture splits it off into a `$$heatmap` of its own, and
 * here it is read in place. The previous page's deepest scroll,
 * `$prev_pageview_max_scroll` in pixels, is a `scrolldepth` point at its
 * page: `$current_url` with its path replaced by the previous page's.
 *
 * Each coordinate, and the event's viewport, is divided by 16 and rounded
 * half up, as JavaScript's `Math.round` rounds them.
 */

import { exposuresOf, HEATMAP_SCALE_FACTOR, type HeatmapRow, utf8Bytes } from "@plovent/schema";
import { isDistinctIdIllegal } from "./identity.ts";

/**
 * The most points taken from one event: five hundred, some ten times what
 * real pages send (the largest of 3,019 points from three live sites was 34
 * an event, measured 2026-11-13). posthog-js and `@plovent/browser` send
 * what a visitor did since their last flush, five seconds unless the site
 * sets it: a point a click, one more for a click the page did not answer and
 * one for the third of a rage, and one each half second the pointer rests,
 * ten a flush. A hand clicking as fast as it can makes some 150. Neither
 * caps what it sends, and each point is a row kept as long as the table
 * keeps them: an event of a few megabytes held 150,000. The points past it
 * are left out, with a warning, as PostHog's step warns of what it leaves
 * out. A departure: PostHog takes every point.
 */
export const HEATMAP_POINTS_MAX = 500;

/**
 * The most one request's points take as rows between them: 8 MB, what its
 * events carry of their persons at most (`STAMPED_MAX_BYTES`). A row carries
 * its page's URL and its session, as sent and uncut, so five hundred points
 * under one long URL are five hundred copies of it: the cap on points alone
 * leaves half a megabyte of rows for each kilobyte of URL, an event. The
 * points past it are left out with the same warning.
 */
export const HEATMAP_ROWS_MAX_BYTES = 8_000_000;

/**
 * What a row takes besides its text, as the stream is sent it: its
 * coordinates, its viewport, its time, its flags, its project and every
 * field's name, some 250 bytes of its JSON. A row of a short page is about
 * 350 in all.
 */
export const HEATMAP_ROW_FIXED_BYTES = 250;

/** A row as the limits count it (API.md §3.10): its text, in UTF-8, and `HEATMAP_ROW_FIXED_BYTES`. */
export function heatmapRowBytes(row: HeatmapRow): number {
	return (
		utf8Bytes(row.current_url) +
		utf8Bytes(row.exposures ?? "") +
		utf8Bytes(row.distinct_id) +
		utf8Bytes(row.session_id) +
		utf8Bytes(row.type) +
		HEATMAP_ROW_FIXED_BYTES
	);
}

/** Why an event's points were all left out, as PostHog's step drops them. */
export type HeatmapDrop = "heatmap_invalid_distinct_id" | "heatmap_invalid_viewport_dimensions";

/**
 * What PostHog reports, as an ingestion warning, of points it left out; and
 * `rejecting_heatmap_data_over_limit`, Plovent's own, of the points past
 * `HEATMAP_POINTS_MAX` or the room their request had left.
 */
export interface HeatmapWarning {
	type:
		| "rejecting_heatmap_data_with_invalid_url"
		| "rejecting_heatmap_data_with_invalid_items"
		| "rejecting_heatmap_data_over_limit"
		| "invalid_heatmap_data";
	details: Record<string, unknown>;
}

export type HeatmapExtract =
	| { rows: HeatmapRow[]; warnings: HeatmapWarning[]; bytes: number }
	| { dropped: HeatmapDrop };

/** What the extraction reads of an event. */
export interface HeatmapSource {
	project_id: string;
	distinct_id: string;
	/** The event's time, skew corrected, epoch ms. */
	timestamp: number;
	/** Its uuid, for a warning to name. */
	event_id: string;
	properties: Record<string, unknown>;
}

/**
 * Whether an event carries heatmap data, as PostHog's capture decides to
 * split it off (`has_heatmap_data` in `rust/capture/src/events/analytics.rs`):
 * it has `$heatmap_data`, or both `$prev_pageview_pathname` and
 * `$current_url`, whatever their values.
 */
export function carriesHeatmapData(properties: Record<string, unknown>): boolean {
	return (
		Object.hasOwn(properties, "$heatmap_data") ||
		(Object.hasOwn(properties, "$prev_pageview_pathname") &&
			Object.hasOwn(properties, "$current_url"))
	);
}

const nonBlank = (x: unknown): x is string => typeof x === "string" && x.trim().length > 0;
/** Text as a warning names it: its first 200 characters. */
const named = (text: string): string => (text.length > 200 ? text.slice(0, 200) : text);
const isNumber = (n: unknown): n is number => typeof n === "number" && !Number.isNaN(n);

/**
 * An event's points as rows, the first `HEATMAP_POINTS_MAX` of them that fit
 * in `room`, bytes of rows (`heatmapRowBytes`) its request has left; and
 * `bytes`, what those kept take.
 */
export function heatmapRows(event: HeatmapSource, room = HEATMAP_ROWS_MAX_BYTES): HeatmapExtract {
	const warnings: HeatmapWarning[] = [];
	try {
		const p = event.properties;
		const given = p.$heatmap_data;
		// The event's own points, an object copied so the event is not changed;
		// anything else as it is, which PostHog reads with `Object.entries`.
		let data: Record<string, unknown> | null =
			given !== null && typeof given === "object" && !Array.isArray(given)
				? { ...(given as Record<string, unknown>) }
				: given
					? (given as Record<string, unknown>)
					: null;
		if (p.$prev_pageview_pathname && p.$current_url) {
			data ??= {};
			const url = new URL(p.$current_url as string);
			url.pathname = p.$prev_pageview_pathname as string;
			const page = url.toString();
			const items = data[page] ?? [];
			if (!Array.isArray(items)) throw new Error("not a list of points");
			data[page] = [
				...items,
				{ x: 0, y: p.$prev_pageview_max_scroll, target_fixed: false, type: "scrolldepth" },
			];
		}
		if (!data || Object.entries(data).length === 0) return { rows: [], warnings, bytes: 0 };
		if (!nonBlank(event.distinct_id) || isDistinctIdIllegal(event.distinct_id)) {
			return { dropped: "heatmap_invalid_distinct_id" };
		}
		const height = p.$viewport_height;
		const width = p.$viewport_width;
		if (!isNumber(height) || !isNumber(width)) {
			return { dropped: "heatmap_invalid_viewport_dimensions" };
		}
		const session = p.$session_id;
		const sessionId =
			typeof session === "string" ? session : session == null ? "" : String(session);
		// The experiment arms its visitor was served, every point's (API.md §5.17).
		const exposures = exposuresOf(p);
		const rows: HeatmapRow[] = [];
		let bytes = 0;
		// Points not taken, once the event has all it may: counted, not read.
		let past = 0;
		let full = false;
		for (const [url, items] of Object.entries(data)) {
			if (full) {
				if (Array.isArray(items)) past += items.length;
				continue;
			}
			if (!nonBlank(url)) {
				warnings.push({
					type: "rejecting_heatmap_data_with_invalid_url",
					details: { heatmapUrl: url, session_id: session },
				});
				continue;
			}
			if (!Array.isArray(items)) {
				warnings.push({
					type: "rejecting_heatmap_data_with_invalid_items",
					details: { heatmapUrl: url, session_id: session },
				});
				continue;
			}
			// What every row of this page takes, whatever its point.
			const page =
				utf8Bytes(url) +
				utf8Bytes(exposures ?? "") +
				utf8Bytes(event.distinct_id) +
				utf8Bytes(sessionId) +
				HEATMAP_ROW_FIXED_BYTES;
			for (const [at, item] of (items as Array<Record<string, unknown> | null>).entries()) {
				// PostHog leaves out a point that is not one, and says nothing.
				if (
					item === null ||
					typeof item !== "object" ||
					!isNumber(item.x) ||
					!isNumber(item.y) ||
					!nonBlank(item.type) ||
					typeof item.target_fixed !== "boolean"
				) {
					continue;
				}
				const taken = page + utf8Bytes(item.type);
				if (rows.length >= HEATMAP_POINTS_MAX || bytes + taken > room) {
					full = true;
					past += items.length - at;
					break;
				}
				bytes += taken;
				rows.push({
					project_id: event.project_id,
					session_id: sessionId,
					distinct_id: event.distinct_id,
					timestamp: event.timestamp,
					x: Math.round(item.x / HEATMAP_SCALE_FACTOR),
					y: Math.round(item.y / HEATMAP_SCALE_FACTOR),
					scale_factor: HEATMAP_SCALE_FACTOR,
					viewport_width: Math.round(width / HEATMAP_SCALE_FACTOR),
					viewport_height: Math.round(height / HEATMAP_SCALE_FACTOR),
					pointer_target_fixed: item.target_fixed,
					current_url: url,
					type: item.type,
					// Set by ingest where the project samples its visitors, as an event's is.
					sample_interval: null,
					exposures,
				});
			}
		}
		if (past > 0) {
			// Kept where the project reads its warnings (API.md §4.7): each cut to
			// what names it, since an event's uuid and its session are as sent.
			warnings.push({
				type: "rejecting_heatmap_data_over_limit",
				details: {
					eventUuid: named(event.event_id),
					distinctId: named(event.distinct_id),
					session_id: named(sessionId),
					kept: rows.length,
					left_out: past,
				},
			});
		}
		return { rows, warnings, bytes };
	} catch {
		// PostHog's: an event it cannot read gives no points at all, and a warning.
		return {
			rows: [],
			warnings: [{ type: "invalid_heatmap_data", details: { eventUuid: event.event_id } }],
			bytes: 0,
		};
	}
}

/**
 * An event as it is stored: without `$heatmap_data`, which PostHog's capture
 * takes off every event before it is stored, the points going to the
 * heatmaps alone.
 */
export function withoutHeatmapData<T extends { properties?: unknown }>(wire: T): T {
	const properties = wire.properties;
	if (
		properties === null ||
		typeof properties !== "object" ||
		!Object.hasOwn(properties, "$heatmap_data")
	) {
		return wire;
	}
	const { $heatmap_data: _, ...rest } = properties as Record<string, unknown>;
	return { ...wire, properties: rest };
}
