/**
 * Heatmaps (API.md §5.17): one row per point posthog-js's heatmaps extension
 * records — a click, rage click, dead click or resting mouse — and per page
 * view's deepest scroll, as PostHog's heatmaps ingestion writes its
 * `heatmaps` table (`nodejs/src/ingestion/pipelines/heatmaps/
 * extract-heatmap-data-step.ts` and `posthog/heatmaps/sql.py` at `6e7cc9f`).
 *
 * Coordinates and the viewport are PostHog's: divided by `scale_factor`, 16,
 * and rounded, so a point is a 16-pixel cell, as PostHog stores it, and its
 * queries read the same numbers. `__ingest_ts`, which Pipelines appends, is
 * when a row arrived. And beside PostHog's columns `sample_interval`, how
 * many points a point stands for, its visitor sampled past the project's
 * budget, as an event's (API.md §3.10); and `exposures`, the experiment arms
 * its visitor was served (`exposures.ts`), which a variant's heatmap reads.
 */

import type { StreamColumn } from "./iceberg.ts";

export const HEATMAPS_TABLE = "heatmaps" as const;

/** PostHog's `SCALE_FACTOR`: a stored coordinate is a cell of this many pixels. */
export const HEATMAP_SCALE_FACTOR = 16;

/**
 * PostHog's columns, with `project_id` for its `team_id`, and the weight,
 * optional so a kept table widens. Its `Int16`s are `int32` here: Pipelines
 * has no 16-bit type, and every value PostHog keeps fits.
 */
export const HEATMAPS_SCHEMA: readonly StreamColumn[] = [
	{ name: "project_id", type: "string", required: true, doc: "Tenant" },
	{
		name: "session_id",
		type: "string",
		required: true,
		doc: "The event's $session_id, as sent; empty without one",
	},
	{ name: "distinct_id", type: "string", required: true, doc: "The event's distinct id" },
	{ name: "timestamp", type: "timestamp", required: true, doc: "The event's, skew corrected" },
	{
		name: "x",
		type: "int32",
		required: true,
		doc: "Pixels from the page's left, or the viewport's where fixed, over scale_factor",
	},
	{
		name: "y",
		type: "int32",
		required: true,
		doc: "Pixels from the page's top, or the viewport's where fixed, over scale_factor",
	},
	{ name: "scale_factor", type: "int32", required: true, doc: "16" },
	{ name: "viewport_width", type: "int32", required: true, doc: "$viewport_width over 16" },
	{ name: "viewport_height", type: "int32", required: true, doc: "$viewport_height over 16" },
	{
		name: "pointer_target_fixed",
		type: "bool",
		required: true,
		doc: "Whether what was pointed at is fixed or sticky",
	},
	{ name: "current_url", type: "string", required: true, doc: "The page the point was on" },
	{
		name: "type",
		type: "string",
		required: true,
		doc: "click, rageclick, deadclick, mousemove or scrolldepth",
	},
	{
		name: "sample_interval",
		type: "int32",
		required: false,
		doc: "Points this one stands for, its visitor sampled past the budget; null for 1",
	},
	{
		name: "exposures",
		type: "string",
		required: false,
		doc: "JSON object: the experiment arms the visitor was served, flag to variant; null for none",
	},
] as const;

/** A row, its timestamp in epoch milliseconds; the sink writes RFC 3339. */
export interface HeatmapRow {
	project_id: string;
	session_id: string;
	distinct_id: string;
	timestamp: number;
	x: number;
	y: number;
	scale_factor: number;
	viewport_width: number;
	viewport_height: number;
	pointer_target_fixed: boolean;
	current_url: string;
	type: string;
	/**
	 * How many points this one stands for: its event's `sample_interval`, its
	 * visitor kept at one in this many past the project's budget (API.md
	 * §3.10). Null for 1; every count of points weighs a point by it.
	 */
	sample_interval: number | null;
	/**
	 * The experiment arms the point was taken in (`exposuresOf`): JSON, flag
	 * to variant, or null. Absent is null: a row written before the column.
	 */
	exposures?: string | null;
}
