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

import { HEATMAP_SCALE_FACTOR, type HeatmapRow } from "@plovent/schema";
import { isDistinctIdIllegal } from "./identity.ts";

/** Why an event's points were all left out, as PostHog's step drops them. */
export type HeatmapDrop = "heatmap_invalid_distinct_id" | "heatmap_invalid_viewport_dimensions";

/** What PostHog reports, as an ingestion warning, of points it left out. */
export interface HeatmapWarning {
	type:
		| "rejecting_heatmap_data_with_invalid_url"
		| "rejecting_heatmap_data_with_invalid_items"
		| "invalid_heatmap_data";
	details: Record<string, unknown>;
}

export type HeatmapExtract =
	| { rows: HeatmapRow[]; warnings: HeatmapWarning[] }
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
const isNumber = (n: unknown): n is number => typeof n === "number" && !Number.isNaN(n);

export function heatmapRows(event: HeatmapSource): HeatmapExtract {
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
		if (!data || Object.entries(data).length === 0) return { rows: [], warnings };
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
		const rows: HeatmapRow[] = [];
		for (const [url, items] of Object.entries(data)) {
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
			for (const item of items as Array<Record<string, unknown> | null>) {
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
				});
			}
		}
		return { rows, warnings };
	} catch {
		// PostHog's: an event it cannot read gives no points at all, and a warning.
		return {
			rows: [],
			warnings: [{ type: "invalid_heatmap_data", details: { eventUuid: event.event_id } }],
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
