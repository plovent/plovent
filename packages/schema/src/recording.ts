/**
 * Session replay's summary rows (REPLAY.md §4): one per block a `/s/` request
 * writes to R2, as PostHog's replay consumer writes one per block to its
 * `session_replay_events`. A session is all its rows summed, at read time,
 * as PostHog reads its AggregatingMergeTree.
 */

import type { StreamColumn } from "./iceberg.ts";

export const RECORDINGS_TABLE = "session_replay_events" as const;

/**
 * PostHog's columns, less its ML ones and its Kafka bookkeeping, and with
 * `person_id`: the id the block's distinct id has as a person of its own,
 * which an erasure names for every distinct id of the person it erases, so it
 * finds their recordings as it finds their events (REPLAY.md §5). Counts are
 * `int64`, as PostHog's; `urls` is a JSON array, as `properties` is JSON:
 * Pipelines takes no list type. `__ingest_ts`, which Pipelines appends, is
 * what PostHog's `_timestamp` is: when a row arrived.
 */
export const RECORDINGS_SCHEMA: readonly StreamColumn[] = [
	{ name: "session_id", type: "string", required: true, doc: "$session_id, a UUID in lower case" },
	{ name: "project_id", type: "string", required: true, doc: "Tenant" },
	{ name: "distinct_id", type: "string", required: true, doc: "The block's first event's" },
	{
		name: "person_id",
		type: "string",
		required: true,
		doc: "The distinct id's own person id, as erasure names it; empty on a deletion's row",
	},
	{ name: "first_timestamp", type: "timestamp", required: true, doc: "The block's earliest event" },
	{ name: "last_timestamp", type: "timestamp", required: true, doc: "The block's latest event" },
	{
		name: "block_key",
		type: "string",
		required: false,
		doc: "The block's R2 object; none on a deletion's row",
	},
	{ name: "first_url", type: "string", required: false, doc: "The first page the block names" },
	{ name: "urls", type: "string", required: true, doc: "JSON array: its pages, at most 25" },
	{ name: "click_count", type: "int64", required: true, doc: "Clicks, taps and context menus" },
	{ name: "keypress_count", type: "int64", required: true, doc: "Input events" },
	{
		name: "mouse_activity_count",
		type: "int64",
		required: true,
		doc: "Moves, interactions and touch moves",
	},
	{ name: "active_milliseconds", type: "int64", required: true, doc: "Active time in the block" },
	{ name: "console_log_count", type: "int64", required: true, doc: "Console lines at info" },
	{ name: "console_warn_count", type: "int64", required: true, doc: "Console lines at warn" },
	{ name: "console_error_count", type: "int64", required: true, doc: "Console lines at error" },
	{ name: "size", type: "int64", required: true, doc: "The block's bytes, uncompressed" },
	{ name: "event_count", type: "int64", required: true, doc: "rrweb events in the block" },
	{ name: "message_count", type: "int64", required: true, doc: "Requests in the block: 1" },
	{ name: "snapshot_source", type: "string", required: false, doc: "web or mobile" },
	{ name: "snapshot_library", type: "string", required: false, doc: "$lib" },
	{
		name: "snapshot_mode",
		type: "string",
		required: false,
		doc: "Mobile: screenshot or wireframe",
	},
	{
		name: "retention_period_days",
		type: "int32",
		required: true,
		doc: "30, 90, 365 or 1825: when the session expires",
	},
	{ name: "is_deleted", type: "int32", required: true, doc: "1 on a deletion's row" },
	{
		name: "exposures",
		type: "string",
		required: false,
		doc: "JSON object: the experiment arms the block's visitor was served, flag to variant; null for none",
	},
] as const;

/** A summary row, timestamps in epoch milliseconds; the sink writes RFC 3339. */
export interface RecordingRow {
	session_id: string;
	project_id: string;
	distinct_id: string;
	person_id: string;
	first_timestamp: number;
	last_timestamp: number;
	block_key: string | null;
	first_url: string | null;
	urls: string[];
	click_count: number;
	keypress_count: number;
	mouse_activity_count: number;
	active_milliseconds: number;
	console_log_count: number;
	console_warn_count: number;
	console_error_count: number;
	size: number;
	event_count: number;
	message_count: number;
	snapshot_source: string | null;
	snapshot_library: string | null;
	snapshot_mode: string | null;
	retention_period_days: number;
	is_deleted: 0 | 1;
	/**
	 * The experiment arms the block was recorded in (`exposuresOf`, from its
	 * `$snapshot` events' properties): JSON, flag to variant, or null.
	 * Absent is null: a row written before the column.
	 */
	exposures?: string | null;
}

export const CONSOLE_LOGS_TABLE = "console_logs" as const;

/**
 * A recording's console lines, for search (REPLAY.md §4): one row per
 * distinct level and message in a block, as PostHog's replay consumer writes
 * a row per distinct line of a request to its `log_entries`
 * (`session-console-log-recorder.ts` at `6e7cc9f`). PostHog's `team_id`,
 * `log_source_id` and `level`, `message` and `timestamp`; with the block they
 * came from, and its person and retention, so that deleting and erasing a
 * recording find its lines as they find its rows.
 */
export const CONSOLE_LOGS_SCHEMA: readonly StreamColumn[] = [
	{ name: "project_id", type: "string", required: true, doc: "Tenant" },
	{ name: "session_id", type: "string", required: true, doc: "$session_id, a UUID in lower case" },
	{ name: "distinct_id", type: "string", required: true, doc: "The block's first event's" },
	{
		name: "person_id",
		type: "string",
		required: true,
		doc: "The distinct id's own person id, as erasure names it",
	},
	{ name: "timestamp", type: "timestamp", required: true, doc: "The line's, skew corrected" },
	{ name: "level", type: "string", required: true, doc: "info, warn or error" },
	{
		name: "message",
		type: "string",
		required: true,
		doc: "The line's strings, each cut to 2,999 characters, joined by spaces",
	},
	{ name: "block_key", type: "string", required: true, doc: "The block's R2 object" },
	{
		name: "retention_period_days",
		type: "int32",
		required: true,
		doc: "30, 90, 365 or 1825: when the session expires",
	},
] as const;

/** A console line's row, its timestamp in epoch milliseconds; the sink writes RFC 3339. */
export interface ConsoleLogRow {
	project_id: string;
	session_id: string;
	distinct_id: string;
	person_id: string;
	timestamp: number;
	level: "info" | "warn" | "error";
	message: string;
	block_key: string;
	retention_period_days: number;
}

/** How long a project keeps recordings: PostHog's periods. */
export type RecordingRetention = "30d" | "90d" | "1y" | "5y";

/** Every period, each a prefix of its own in R2. */
export const RETENTIONS: readonly RecordingRetention[] = ["30d", "90d", "1y", "5y"];

export const RETENTION_DAYS: Readonly<Record<RecordingRetention, number>> = {
	"30d": 30,
	"90d": 90,
	"1y": 365,
	"5y": 1825,
};

const ms13 = (ms: number) => String(Math.max(0, Math.floor(ms))).padStart(13, "0");

/**
 * Where a block is kept: retention first, so one R2 lifecycle rule a period
 * expires them; then project and session, so a session's blocks list together,
 * in order, by their 13-digit start; then their end, so playback can say where
 * each block runs without asking a table.
 */
export function recordingBlockKey(
	retention: RecordingRetention,
	projectId: string,
	sessionId: string,
	startMs: number,
	endMs: number,
	suffix: string,
): string {
	return `${recordingSessionPrefix(retention, projectId, sessionId)}${ms13(startMs)}-${ms13(endMs)}-${suffix}`;
}

/** A block key's start and end, epoch ms, or null for a key that is not one. */
export function recordingBlockSpan(key: string): { start: number; end: number } | null {
	const match = /\/(\d{13})-(\d{13})-[0-9a-f]+$/.exec(key);
	return match ? { start: Number(match[1]), end: Number(match[2]) } : null;
}

/**
 * Left where a deleted session's blocks were: a block a request was still
 * writing as it was deleted lands beside it, and is not played. It expires
 * with them.
 */
export function recordingDeletedKey(
	retention: RecordingRetention,
	projectId: string,
	sessionId: string,
): string {
	return `${recordingSessionPrefix(retention, projectId, sessionId)}deleted`;
}

/** Every block of one session, under one retention. */
export function recordingSessionPrefix(
	retention: RecordingRetention,
	projectId: string,
	sessionId: string,
): string {
	return `recordings/${retention}/${projectId}/${sessionId}/`;
}
