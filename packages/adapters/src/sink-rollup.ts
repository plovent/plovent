/**
 * RollupSink backed by a Cloudflare Pipelines stream.
 *
 * Far simpler than the events sink, because rollup rows are small and few: one
 * per person, day and event name in a request, so a posthog-js batch — which
 * carries one visitor — produces a handful. The 5 MB request limit that shapes
 * `sink-pipelines.ts` is not reachable here by any batch the decode limits
 * admit, so there is no chunking and no too-big handling.
 *
 * Timestamps go as RFC 3339, for the reason the events sink does: a
 * `timestamp` column reads a bare number as seconds, milliseconds or
 * microseconds depending on its magnitude, and the rollup's columns are the
 * ones every query groups and orders by.
 */

import type { RollupSink } from "@plovent/ingest";
import type { RollupRow } from "@plovent/schema";

/** The wire shape the `person_event_daily` stream receives. */
export interface RollupRecord extends Record<string, unknown> {
	project_id: string;
	day: string;
	person_key: string;
	event: string;
	events: number;
	first_ts: string;
	last_ts: string;
	slice: string;
	sample_interval: number | null;
}

export function toRollupRecord(row: RollupRow): RollupRecord {
	return {
		project_id: row.project_id,
		day: new Date(row.day).toISOString(),
		person_key: row.person_key,
		event: row.event,
		events: row.events,
		first_ts: new Date(row.first_ts).toISOString(),
		last_ts: new Date(row.last_ts).toISOString(),
		slice: new Date(row.slice).toISOString(),
		sample_interval: row.sample_interval,
	};
}

export interface PipelinesRollupSinkOptions {
	stream: { send(records: RollupRecord[]): Promise<void> };
}

export class PipelinesRollupSink implements RollupSink {
	private readonly stream: PipelinesRollupSinkOptions["stream"];

	constructor(options: PipelinesRollupSinkOptions) {
		this.stream = options.stream;
	}

	async emit(rows: RollupRow[]): Promise<void> {
		if (rows.length === 0) return;
		await this.stream.send(rows.map(toRollupRecord));
	}
}

/** For tests, and for a deployment with no rollup table. */
export class MemoryRollupSink implements RollupSink {
	readonly rows: RollupRow[] = [];
	async emit(rows: RollupRow[]): Promise<void> {
		this.rows.push(...rows);
	}
}
