/**
 * What intake does to a request's log records before they are sent to the
 * stream (API.md §5.23), in PostHog's order less what is not built here
 * (`nodejs/src/logs/log-record-avro.ts`'s `processLogMessageBuffer` and
 * `pipeline/log-processing-pipeline.ts` at `019dfc5109`, MIT, (c) PostHog
 * Inc.; `LICENSES/posthog`): PII scrubbed where the project says, then its
 * drop, sampling and rate-limit rules, then each record kept stamped with
 * its retention. PostHog's JSON parsing, metric rules, transformations and
 * pattern masking are not built. A record dropped is never stored, nor paid
 * for: PostHog drops after capture, and bills what it dropped.
 */

import type { LogRow } from "@plovent/schema";
import { compileLogsDocument, type LogsDocument } from "./document.ts";
import { scrubLogRecord } from "./pii.ts";
import { DEFAULT_MAX_RETENTION_DAYS, DEFAULT_RETENTION_DAYS, stampRetention } from "./retention.ts";
import {
	type DropStats,
	EMPTY_DROP_STATS,
	type FilterResult,
	type RateLimiter,
	sampleRecords,
} from "./sampling.ts";

/**
 * A stage of the pipeline: one that changes records in place, or one that
 * keeps some and says what it dropped. PostHog's `PipelineStage`.
 */
export type PipelineStage<R> =
	| { kind: "mutate"; name: string; run: (records: R[]) => Promise<void> | void }
	| {
			kind: "filter";
			name: string;
			run: (records: R[]) => Promise<FilterResult<R>> | FilterResult<R>;
	  };

function mergeByRuleId(into: Map<string, number>, from: ReadonlyMap<string, number>): void {
	for (const [ruleId, n] of from) into.set(ruleId, (into.get(ruleId) ?? 0) + n);
}

/**
 * The stages run in order over the records, a filter's survivors the next
 * stage's: what is left, and what was dropped, together. Once none is left,
 * no later stage runs, and the last filter to drop is named for emptying
 * them. PostHog's `runPipelineStages`.
 */
export async function runPipelineStages<R>(
	records: R[],
	stages: readonly PipelineStage<R>[],
): Promise<{ kept: R[]; stats: DropStats }> {
	const stats = EMPTY_DROP_STATS();
	let working = records;
	for (const stage of stages) {
		if (stage.kind === "mutate") {
			await stage.run(working);
			continue;
		}
		const { kept, stats: dropped } = await stage.run(working);
		stats.recordsDropped += dropped.recordsDropped;
		stats.bytesDropped += dropped.bytesDropped;
		stats.contentBytesDropped += dropped.contentBytesDropped;
		if (dropped.contentBytesTotal > 0) stats.contentBytesTotal = dropped.contentBytesTotal;
		mergeByRuleId(stats.recordsDroppedByRuleId, dropped.recordsDroppedByRuleId);
		mergeByRuleId(stats.bytesDroppedByRuleId, dropped.bytesDroppedByRuleId);
		if (dropped.droppedBy) stats.droppedBy = dropped.droppedBy;
		working = kept;
		if (working.length === 0) break;
	}
	return { kept: working, stats };
}

/** The deployment's retention: `LOGS_RETENTION_DAYS` and `LOGS_MAX_RETENTION_DAYS`. */
export interface DeploymentRetention {
	/** What a project keeps until it says: 14 unless set. */
	days: number;
	/** The most any record is kept: 30 unless set. */
	cap: number;
}

export const DEFAULT_DEPLOYMENT_RETENTION: DeploymentRetention = {
	days: DEFAULT_RETENTION_DAYS,
	cap: DEFAULT_MAX_RETENTION_DAYS,
};

export interface LogsIntake {
	/** The project's rules and settings; null where the deployment keeps none. */
	document: LogsDocument | null;
	/** The project's rate-limit buckets; null where the deployment has none. */
	limiter: RateLimiter | null;
	retention: DeploymentRetention;
	/** The request's body as decompressed, in bytes: what a byte rate limit shares out. */
	bodyBytes: number;
}

/**
 * A request's records as stored: scrubbed where the project says, those
 * its rules keep, each stamped with its days. The rows are changed in place.
 */
export async function processLogRows(
	rows: LogRow[],
	intake: LogsIntake,
): Promise<{ kept: LogRow[]; stats: DropStats; piiReplacements: number }> {
	const { document } = intake;
	let piiReplacements = 0;
	if (document?.pii_scrub) {
		for (const row of rows) piiReplacements += scrubLogRecord(row).piiReplacements;
	}
	const compiled = document ? compileLogsDocument(document) : null;
	const stages: PipelineStage<LogRow>[] = [];
	if (compiled && compiled.sampling.rules.length > 0) {
		stages.push({
			kind: "filter",
			name: "sampling",
			run: (records) => sampleRecords(records, compiled.sampling, intake.limiter, intake.bodyBytes),
		});
	}
	const defaultDays = document?.retention_days ?? intake.retention.days;
	stages.push({
		kind: "mutate",
		name: "retention",
		run: (records) =>
			void stampRetention(records, compiled?.retention ?? null, defaultDays, intake.retention.cap),
	});
	const { kept, stats } = await runPipelineStages(rows, stages);
	return { kept, stats, piiReplacements };
}
