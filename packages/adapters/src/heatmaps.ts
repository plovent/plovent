/**
 * Heatmap rows to the `heatmaps` stream (API.md §5.17), as the other sinks
 * send theirs: timestamps as RFC 3339, since a `timestamp` column reads a
 * bare number as seconds, milliseconds or microseconds by its magnitude.
 *
 * A row is about 300 bytes of JSON, and a page's points come a flush at a
 * time, every five seconds, so a request carries tens or hundreds. posthog-js
 * caps none, so a request is sent in chunks well inside the stream's 5 MB.
 */

import type { HeatmapSink } from "@plovent/ingest";
import type { HeatmapRow } from "@plovent/schema";

/** The wire shape the `heatmaps` stream receives. */
export interface HeatmapRecord extends Record<string, unknown> {
	project_id: string;
	session_id: string;
	distinct_id: string;
	timestamp: string;
	x: number;
	y: number;
	scale_factor: number;
	viewport_width: number;
	viewport_height: number;
	pointer_target_fixed: boolean;
	current_url: string;
	type: string;
	sample_interval: number | null;
}

/** Rows a send carries at most: a few megabytes, well inside the stream's 5 MB. */
const ROWS_PER_SEND = 5_000;

export function toHeatmapRecord(row: HeatmapRow): HeatmapRecord {
	return { ...row, timestamp: new Date(row.timestamp).toISOString() };
}

export class PipelinesHeatmapSink implements HeatmapSink {
	private readonly stream: { send(records: HeatmapRecord[]): Promise<void> };

	constructor(stream: { send(records: HeatmapRecord[]): Promise<void> }) {
		this.stream = stream;
	}

	async emit(rows: HeatmapRow[]): Promise<void> {
		for (let i = 0; i < rows.length; i += ROWS_PER_SEND) {
			await this.stream.send(rows.slice(i, i + ROWS_PER_SEND).map(toHeatmapRecord));
		}
	}
}

/** For tests, and to see what a request wrote. */
export class MemoryHeatmapSink implements HeatmapSink {
	readonly rows: HeatmapRow[] = [];
	async emit(rows: HeatmapRow[]): Promise<void> {
		// Not spread: one event may carry more points than a call takes arguments.
		for (const row of rows) this.rows.push(row);
	}
}
