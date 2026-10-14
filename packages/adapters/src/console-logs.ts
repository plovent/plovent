/**
 * Console lines to the `console_logs` stream (REPLAY.md §4), timestamps as
 * RFC 3339, as the other sinks send theirs.
 *
 * A line is its strings, each cut to 2,999 characters, and posthog-js sends
 * at most 11 of about 2,000: tens of kilobytes at the most, and a request's
 * lines may be hundreds. So a send is cut at 4 MB, well inside the stream's
 * 5 MB, as the events sink cuts one.
 */

import type { ConsoleLogSink } from "@plovent/replay";
import type { ConsoleLogRow } from "@plovent/schema";

/** The wire shape the `console_logs` stream receives. */
export interface ConsoleLogRecord extends Record<string, unknown> {
	project_id: string;
	session_id: string;
	distinct_id: string;
	person_id: string;
	timestamp: string;
	level: string;
	message: string;
	block_key: string;
	retention_period_days: number;
}

/** Bytes a send carries at most. */
const MAX_SEND_BYTES = 4_000_000;

export function toConsoleLogRecord(row: ConsoleLogRow): ConsoleLogRecord {
	return { ...row, timestamp: new Date(row.timestamp).toISOString() };
}

const encoder = new TextEncoder();

export class PipelinesConsoleLogSink implements ConsoleLogSink {
	private readonly stream: { send(records: ConsoleLogRecord[]): Promise<void> };

	constructor(stream: { send(records: ConsoleLogRecord[]): Promise<void> }) {
		this.stream = stream;
	}

	async emit(rows: readonly ConsoleLogRow[]): Promise<void> {
		let batch: ConsoleLogRecord[] = [];
		let bytes = 0;
		for (const row of rows) {
			const record = toConsoleLogRecord(row);
			// Its JSON, and the comma between it and the next.
			const size = encoder.encode(JSON.stringify(record)).length + 1;
			if (batch.length > 0 && bytes + size > MAX_SEND_BYTES) {
				await this.stream.send(batch);
				batch = [];
				bytes = 0;
			}
			batch.push(record);
			bytes += size;
		}
		if (batch.length > 0) await this.stream.send(batch);
	}
}

/** For tests, and to see what a request wrote. */
export class MemoryConsoleLogSink implements ConsoleLogSink {
	readonly rows: ConsoleLogRow[] = [];
	async emit(rows: readonly ConsoleLogRow[]): Promise<void> {
		this.rows.push(...rows);
	}
}
