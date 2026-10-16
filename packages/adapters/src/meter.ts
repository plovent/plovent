/**
 * Usage metering. Self-deploy bills nobody, and counts each project's day
 * only to hold it to its daily quota (`usage.ts`'s `DailyQuotas`); hosted
 * writes to Analytics Engine, which is the cheapest place to put
 * high-cardinality counters that only ever get aggregated.
 */

import type { Meter, UsageRecord } from "@plovent/ingest";

/** Counts nothing: a host with no quota to hold. */
export class NoopMeter implements Meter {
	record(): void {}
}

interface AnalyticsEngineDataset {
	writeDataPoint(point: { indexes?: string[]; blobs?: string[]; doubles?: number[] }): void;
}

/**
 * Hosted. `writeDataPoint` is fire-and-forget and does not return a promise, so
 * metering never adds latency to ingest and never fails a request — a dropped
 * usage sample is worth far less than a dropped event.
 */
export class AnalyticsEngineMeter implements Meter {
	private readonly dataset: AnalyticsEngineDataset;

	constructor(dataset: AnalyticsEngineDataset) {
		this.dataset = dataset;
	}

	record(projectId: string, usage: UsageRecord): void {
		this.dataset.writeDataPoint({
			indexes: [projectId],
			blobs: [projectId],
			// Ordering is part of the schema: changing it silently rewrites history,
			// because Analytics Engine columns are positional, not named.
			doubles: [usage.events, usage.bytes_in, usage.do_touches],
		});
	}
}

/** For tests and the benchmark, where the numbers are the point. */
export class RecordingMeter implements Meter {
	readonly records: Array<{ project_id: string; usage: UsageRecord }> = [];

	record(projectId: string, usage: UsageRecord): void {
		this.records.push({ project_id: projectId, usage });
	}

	get totals(): UsageRecord {
		return this.records.reduce<UsageRecord>(
			(acc, r) => ({
				events: acc.events + r.usage.events,
				bytes_in: acc.bytes_in + r.usage.bytes_in,
				do_touches: acc.do_touches + r.usage.do_touches,
			}),
			{ events: 0, bytes_in: 0, do_touches: 0 },
		);
	}
}
