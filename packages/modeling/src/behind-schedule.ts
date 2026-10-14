/**
 * When a materialized view is behind schedule, as PostHog's data modeling
 * shows it (`products/data_modeling/frontend/freshness.ts` at `938cae8f0d`,
 * MIT): stored rows older than twice the cadence it declares. A view's age
 * climbs to a whole interval between any two runs, so one interval would
 * flag every view just before its run; two means a run went missing.
 */

import { SYNC_FREQUENCY_SECONDS } from "./sync-cadence.ts";

/** A plain view runs its query when read, so stores nothing that can go stale. */
export const MATERIALIZING_TYPES: ReadonlySet<string> = new Set(["matview", "endpoint"]);

export const BEHIND_MULTIPLIER = 2;

/** What the rule reads of a node, as the nodes API gives it. */
export interface ScheduledNode {
	type: string;
	/** Its declared cadence, a `sync_frequency`; none for a paused view. */
	sync_interval?: string | null;
	/** Its last successful run, ISO 8601; null when it has never finished one. */
	last_run_at?: string | null;
	/** ISO 8601. */
	created_at: string;
}

export interface BehindScheduleModel<Node extends ScheduledNode = ScheduledNode> {
	node: Node;
	intervalSeconds: number;
	/** Seconds since the last successful run, or since creation when it has never finished one. */
	ageSeconds: number;
	/** How far past its target it has drifted: what a reader is shown. */
	overdueSeconds: number;
}

const intervalOf = (syncInterval: string): number | undefined =>
	Object.hasOwn(SYNC_FREQUENCY_SECONDS, syncInterval)
		? SYNC_FREQUENCY_SECONDS[syncInterval as keyof typeof SYNC_FREQUENCY_SECONDS]
		: undefined;

/**
 * How far one node is behind at `now` (epoch ms), null when it is not.
 * Clearing a target pauses a view on purpose, so one without is never
 * behind; one that has never run is measured from its creation, so a new
 * view is not behind before its first run was even due.
 */
export function behindSchedule<Node extends ScheduledNode>(
	node: Node,
	now: number,
): BehindScheduleModel<Node> | null {
	if (!node.sync_interval || !MATERIALIZING_TYPES.has(node.type)) return null;
	const intervalSeconds = intervalOf(node.sync_interval);
	if (!intervalSeconds) return null;
	const since = node.last_run_at ?? node.created_at;
	const ageSeconds = (now - new Date(since).getTime()) / 1000;
	if (ageSeconds <= intervalSeconds * BEHIND_MULTIPLIER) return null;
	return { node, intervalSeconds, ageSeconds, overdueSeconds: ageSeconds - intervalSeconds };
}

/** The nodes behind schedule at `now` (epoch ms), the most overdue first. */
export function modelsBehindSchedule<Node extends ScheduledNode>(
	nodes: readonly Node[],
	now: number,
): BehindScheduleModel<Node>[] {
	const behind: BehindScheduleModel<Node>[] = [];
	for (const node of nodes) {
		const model = behindSchedule(node, now);
		if (model) behind.push(model);
	}
	return behind.sort((a, b) => b.overdueSeconds - a.overdueSeconds);
}
