/**
 * A request's recordings, stored: each session's block in R2, its console
 * lines on their way to `console_logs`, and its summary row on its way to
 * `session_replay_events` (REPLAY.md §3, §4).
 */

import {
	type ConsoleLogRow,
	RETENTION_DAYS,
	type RecordingRetention,
	type RecordingRow,
	recordingBlockKey,
} from "@plovent/schema";
import { type BlockOutcome, buildBlock, compressBlock } from "./block.ts";
import type { SessionSnapshots } from "./request.ts";

/** An object under a prefix: its key, and when it was written, epoch ms. */
export interface StoredObject {
	key: string;
	uploaded: number;
}

/** Where blocks are kept: an R2 bucket, or memory in tests. */
export interface RecordingStore {
	put(key: string, bytes: Uint8Array): Promise<void>;
	get(key: string): Promise<Uint8Array | null>;
	/** Every object under a prefix, in key order. */
	list(prefix: string): Promise<StoredObject[]>;
	delete(keys: readonly string[]): Promise<void>;
}

/** Where summary rows go: the `session_replay_events` stream, or memory in tests. */
export interface RecordingRowSink {
	emit(rows: readonly RecordingRow[]): Promise<void>;
}

/** Where console lines go: the `console_logs` stream, or memory in tests. */
export interface ConsoleLogSink {
	emit(rows: readonly ConsoleLogRow[]): Promise<void>;
}

/** A project's recording, as PostHog's team settings have it. */
export interface RecordingSettings {
	retention: RecordingRetention;
	/** PostHog's `capture_console_log_opt_in`: console lines counted, and recorded. */
	console_logs: boolean;
}

export interface StoreRecordingsInput {
	projectId: string;
	/**
	 * The id a distinct id has as a person of its own — `personIdFor`, which
	 * erasure names for each of a person's distinct ids — for each row's
	 * `person_id`.
	 */
	personIdOf: (distinctId: string) => Promise<string>;
	settings: RecordingSettings;
	sessions: readonly SessionSnapshots[];
	/** Arrival, epoch ms. */
	now: number;
	/** The request's `sent_at`, epoch ms, or null. */
	sentAt: number | null;
}

export interface StoredRecordings {
	/** Blocks written, one a session. */
	blocks: number;
	events: number;
	/** Their bytes as written, gzipped, times the months they are kept: what R2 bills them for. */
	byteMonths: number;
	/** Each session a block was written for, with the experiment arms its row names (`exposures`). */
	sessions: Array<{ session_id: string; exposures: string | null }>;
	/** Why the rest were not kept, as PostHog's consumer names it, with how many. */
	dropped: Partial<Record<Extract<BlockOutcome, { kind: "dropped" }>["reason"], number>>;
}

/** 32 random hex digits, for a block whose request named no uuid. */
function randomSuffix(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(16));
	return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Each session's block, then its console lines, then the rows, in PostHog's
 * order. A block is named by its first `$snapshot` event's uuid where there
 * is one, so a request sent again — as posthog-js sends one that failed —
 * writes its blocks over themselves; a row or line sent twice names the same
 * block, and is read once (REPLAY.md §4). Without a console sink the lines
 * are counted and not kept.
 */
export async function storeRecordings(
	input: StoreRecordingsInput,
	ports: { store: RecordingStore; rows: RecordingRowSink; console?: ConsoleLogSink },
): Promise<StoredRecordings> {
	const { projectId, settings } = input;
	const result: StoredRecordings = {
		blocks: 0,
		events: 0,
		byteMonths: 0,
		sessions: [],
		dropped: {},
	};
	const rows: RecordingRow[] = [];
	const lines: ConsoleLogRow[] = [];

	await Promise.all(
		input.sessions.map(async (session) => {
			const outcome = buildBlock(session, {
				now: input.now,
				sentAt: input.sentAt,
				consoleLogs: settings.console_logs,
			});
			if (outcome.kind === "dropped") {
				result.dropped[outcome.reason] = (result.dropped[outcome.reason] ?? 0) + 1;
				return;
			}
			const { summary } = outcome;
			const suffix = session.firstUuid?.replaceAll("-", "") ?? randomSuffix();
			const key = recordingBlockKey(
				settings.retention,
				projectId,
				session.sessionId,
				summary.first_timestamp,
				summary.last_timestamp,
				suffix,
			);
			const block = await compressBlock(outcome.lines);
			await ports.store.put(key, block);
			const personId = await input.personIdOf(session.distinctId);
			const retentionDays = RETENTION_DAYS[settings.retention];
			result.byteMonths += (block.byteLength * retentionDays) / 30;
			for (const line of outcome.console) {
				lines.push({
					project_id: projectId,
					session_id: session.sessionId,
					distinct_id: session.distinctId,
					person_id: personId,
					timestamp: line.timestamp,
					level: line.level,
					message: line.message,
					block_key: key,
					retention_period_days: retentionDays,
				});
			}
			rows.push({
				session_id: session.sessionId,
				project_id: projectId,
				distinct_id: session.distinctId,
				person_id: personId,
				first_timestamp: summary.first_timestamp,
				last_timestamp: summary.last_timestamp,
				block_key: key,
				first_url: summary.first_url,
				urls: summary.urls,
				click_count: summary.click_count,
				keypress_count: summary.keypress_count,
				mouse_activity_count: summary.mouse_activity_count,
				active_milliseconds: summary.active_milliseconds,
				console_log_count: summary.console_log_count,
				console_warn_count: summary.console_warn_count,
				console_error_count: summary.console_error_count,
				size: summary.size,
				event_count: summary.event_count,
				message_count: summary.message_count,
				snapshot_source: summary.snapshot_source,
				snapshot_library: summary.snapshot_library,
				snapshot_mode: summary.snapshot_mode,
				retention_period_days: retentionDays,
				is_deleted: 0,
				exposures: session.exposures ?? null,
			});
			result.blocks += 1;
			result.events += summary.event_count;
			result.sessions.push({ session_id: session.sessionId, exposures: session.exposures ?? null });
		}),
	);
	if (lines.length > 0 && ports.console) await ports.console.emit(lines);
	if (rows.length > 0) await ports.rows.emit(rows);
	return result;
}
