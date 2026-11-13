/**
 * Heatmap rows to the `heatmaps` stream (API.md §5.17), as the other sinks
 * send theirs: timestamps as RFC 3339, since a `timestamp` column reads a
 * bare number as seconds, milliseconds or microseconds by its magnitude.
 *
 * A row is about 300 bytes of JSON, and a page's points come a flush at a
 * time, every five seconds, so a request carries tens or hundreds. A row
 * carries its page's URL whole, though, and ingest keeps a request's rows to
 * megabytes (`HEATMAP_ROWS_MAX_BYTES`), not to a count: so a request is sent
 * in chunks by what they take, well inside the stream's 5 MB, where chunks of
 * 5,000 rows under a long URL were past it, and refused whole.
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

/** Rows a send carries at most, and their JSON's bytes: well inside the stream's 5 MB. */
export const HEATMAP_SEND_ROWS = 5_000;
export const HEATMAP_SEND_BYTES = 4_000_000;

const encoder = new TextEncoder();

export function toHeatmapRecord(row: HeatmapRow): HeatmapRecord {
	return { ...row, timestamp: new Date(row.timestamp).toISOString() };
}

export class PipelinesHeatmapSink implements HeatmapSink {
	private readonly stream: { send(records: HeatmapRecord[]): Promise<void> };

	constructor(stream: { send(records: HeatmapRecord[]): Promise<void> }) {
		this.stream = stream;
	}

	async emit(rows: HeatmapRow[]): Promise<void> {
		let chunk: HeatmapRecord[] = [];
		let bytes = 0;
		for (const row of rows) {
			const record = toHeatmapRecord(row);
			// Its JSON and the comma after it, as the stream receives them.
			const size = encoder.encode(JSON.stringify(record)).length + 1;
			if (size > HEATMAP_SEND_BYTES) {
				// A page's URL of megabytes: no send would carry the row, and none is asked to.
				console.error("heatmap row too big to send", size);
				continue;
			}
			if (chunk.length >= HEATMAP_SEND_ROWS || bytes + size > HEATMAP_SEND_BYTES) {
				await this.stream.send(chunk);
				chunk = [];
				bytes = 0;
			}
			chunk.push(record);
			bytes += size;
		}
		if (chunk.length > 0) await this.stream.send(chunk);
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
