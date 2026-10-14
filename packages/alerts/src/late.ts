/**
 * Late data: events reach the table some minutes after they arrive, so a
 * check reading an interval the moment it ends would read it short, and a
 * lower bound would fire on the shortfall. A check that reads a completed
 * interval is held until 15 minutes after that interval ended, batch
 * exports' rule (API.md §5.26, §5.29); a check of the ongoing interval, or
 * of an insight's own window, is not, and the schedule itself is unchanged.
 * An evaluation delay reads further back still: its interval ended at least
 * one interval ago, and is held only if that is under 15 minutes.
 *
 * An SQL check is never held: its query decides its rows, and an author who
 * wants settled data ends its window in the past. A metrics check reads the
 * latest bucket settled 15 minutes, and is held only where the last complete
 * bucket settles within one bucket's length (`metrics.ts`).
 */

import { type WeekStart, Zone, type ZoneUnit } from "@plovent/query";
import { type InsightFacts, isNonTimeSeriesTrend } from "./insight.ts";
import { metricsHold, metricsInterval, metricsZone } from "./metrics.ts";

/** How long after an interval ends a check may read it. */
export const LATE_DATA_MS = 15 * 60_000;

const UNITS: Partial<Record<string, ZoneUnit>> = {
	hour: "hour",
	day: "day",
	week: "week",
	month: "month",
	quarter: "quarter",
	year: "year",
};

export interface LateDataInput {
	insight: InsightFacts;
	/** The insight's question as saved: a metrics check's interval and zone are read off it. */
	question?: Record<string, unknown>;
	/** The alert's config, as stored: `check_ongoing_interval` is read. */
	config: unknown;
	/** The alert's condition, as stored: a trend's decrease never reads the ongoing interval. */
	condition: unknown;
	/** Whether it runs an anomaly detector, which scores the last completed interval too. */
	detector: boolean;
	delay: number;
	now: number;
	timezone: string;
	weekStart: WeekStart;
}

/**
 * Until when a check due now is held, epoch ms; null when it can run. A
 * trend's or a funnel trend's completed interval is read unless the alert
 * checks the ongoing one (a decrease never does); a total trend and a
 * steps funnel read their insight's own window, up to now.
 */
export function lateDataHold(input: LateDataInput): number | null {
	const { insight } = input;
	if (insight.kind === "HogQLQuery") return null;
	if (insight.kind === "MetricsQuery") {
		const ongoing =
			typeof input.config === "object" &&
			input.config !== null &&
			(input.config as { check_ongoing_interval?: unknown }).check_ongoing_interval === true;
		if (ongoing || !input.question) return null;
		return metricsHold(
			input.now,
			metricsInterval(input.question, input.now),
			metricsZone(input.question, input.timezone),
			LATE_DATA_MS,
		);
	}
	if (insight.kind === "TrendsQuery" && isNonTimeSeriesTrend(insight)) return null;
	if (insight.kind === "FunnelsQuery" && insight.funnelVizType !== "trends") return null;
	const decrease =
		insight.kind === "TrendsQuery" &&
		(input.condition as { type?: unknown } | null)?.type === "relative_decrease";
	const ongoing =
		!decrease &&
		typeof input.config === "object" &&
		input.config !== null &&
		(input.config as { check_ongoing_interval?: unknown }).check_ongoing_interval === true;
	if (ongoing && !input.detector) return null;
	const unit = UNITS[insight.interval ?? "day"] ?? "hour";
	const zone = Zone.of(input.timezone);
	// The interval read ends where the ongoing one starts, a delay's intervals before it.
	const end = zone.add(zone.startOf(input.now, unit, input.weekStart), unit, -input.delay);
	const until = end + LATE_DATA_MS;
	return input.now < until ? until : null;
}
