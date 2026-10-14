/**
 * Metrics alerts (API.md §5.29): PostHog's `MetricsExtractor`
 * (`products/alerts/backend/evaluation/metrics.py` at `019dfc5109`) over a
 * `metrics` question's answer (§5.24). Every series the question answers is
 * evaluated — each label set, each clause, or only the formula's — labelled
 * as PostHog labels them, and the first that breaches fires; no points
 * anywhere is the zero sentinel, so a lower bound on a dead metric fires.
 *
 * Anchored by time, where PostHog anchors by position (decision 2): with
 * `check_ongoing_interval`, the bucket now is in; else the latest bucket
 * that ended at least 15 minutes before the check. plovent's grid gives each
 * series every bucket any series has, 0 where it had no point, so a bucket
 * no series reached reads 0, where PostHog's second-to-last observed bucket
 * keeps reading a dead metric's last point until its window passes it.
 *
 * A check asks its trailing buckets, as a trend's check asks its last
 * intervals: the saved interval, or the one the saved window picks
 * (PostHog's `_pick_interval`), pinned; from the start of the anchor's
 * bucket, or the one before it for a relative condition, to now. When the
 * last complete bucket settles within one bucket's length of the check, the
 * check is held until it has (`late.ts`): an hourly alert due at 08:05 runs
 * at 08:15 and reads 07:00–08:00; a five-minute one due at 08:12 reads
 * 07:50–07:55 at once.
 */

import { instantAt, METRIC_INTERVALS, type MetricInterval, Zone } from "@plovent/query";
import {
	type ComparableSeries,
	type ExtractionResult,
	extractionResult,
	zeroSentinelSeries,
} from "./contract.ts";
import type { AlertCondition, MetricsAlertConfig } from "./types.ts";

/** How a metrics breach begins. */
export const METRICS_SUBJECT = "The metric value";

const SECOND_MS = 1000;
const DAY_MS = 24 * 3_600_000;

/** PostHog's `_TARGET_BUCKET_COUNT`. */
const TARGET_BUCKETS = 60;

const INTERVALS = Object.keys(METRIC_INTERVALS) as MetricInterval[];

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** PostHog's `MetricsAlertConfig`, or null where it would not validate: its type, and `check_ongoing_interval`. */
export function parseMetricsAlertConfig(raw: unknown): MetricsAlertConfig | null {
	if (
		!isObject(raw) ||
		Object.keys(raw).some((key) => key !== "type" && key !== "check_ongoing_interval")
	)
		return null;
	if (raw.type !== undefined && raw.type !== "MetricsAlertConfig") return null;
	const ongoing = raw.check_ongoing_interval;
	if (ongoing !== undefined && ongoing !== null && typeof ongoing !== "boolean") return null;
	return { type: "MetricsAlertConfig", check_ongoing_interval: ongoing ?? null };
}

// ---------------------------------------------------------------------------
// The grid: the interval and its buckets, as the metrics question cuts them.

/** PostHog's `_pick_interval`, as `metrics` picks one: the finest giving at most 60 buckets over the span. */
export function pickMetricsInterval(spanMs: number): MetricInterval {
	for (const name of INTERVALS) {
		if (spanMs / (METRIC_INTERVALS[name] * SECOND_MS) <= TARGET_BUCKETS) return name;
	}
	return "week";
}

/** PostHog's relative dates as its logs and metrics read them: `M` minutes, `m` months. */
const RELATIVE = /^-(\d{1,9})([sMhHdwmqy])$/;

const UNIT_MS: Readonly<Record<string, number>> = {
	s: SECOND_MS,
	M: 60 * SECOND_MS,
	h: 3_600_000,
	H: 3_600_000,
	d: DAY_MS,
	w: 7 * DAY_MS,
};

const MONTHS: Readonly<Record<string, number>> = { m: 1, q: 3, y: 12 };

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME =
	/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})?$/;

/** A month's arithmetic as `relativedelta` does it: the day kept, or the month's last. */
function monthsBefore(ms: number, months: number): number {
	const at = new Date(ms);
	const target = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() - months, 1));
	const last = new Date(
		Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
	).getUTCDate();
	target.setUTCDate(Math.min(at.getUTCDate(), last));
	target.setUTCHours(
		at.getUTCHours(),
		at.getUTCMinutes(),
		at.getUTCSeconds(),
		at.getUTCMilliseconds(),
	);
	return target.getTime();
}

/**
 * An end of a metrics window, epoch ms, as the metrics question reads one
 * (§5.24): epoch milliseconds; `-6h`, exactly that long before now; a date
 * its midnight UTC, or as `to` the next; a date-time, UTC without an offset;
 * anything else as any question's instant. Null where none reads.
 */
function metricsInstant(value: unknown, role: "from" | "to", now: number): number | null {
	if (typeof value === "number") return Number.isFinite(value) ? value : null;
	if (typeof value !== "string") return null;
	const text = value.trim();
	const relative = RELATIVE.exec(text);
	if (relative) {
		const count = Number(relative[1]);
		const unit = relative[2] as string;
		const months = MONTHS[unit];
		return months === undefined
			? now - count * (UNIT_MS[unit] as number)
			: monthsBefore(now, count * months);
	}
	if (DATE.test(text)) {
		const midnight = Date.parse(`${text}T00:00:00Z`);
		if (Number.isNaN(midnight)) return null;
		return role === "to" ? midnight + DAY_MS : midnight;
	}
	const match = DATE_TIME.exec(text);
	if (match) {
		const at = Date.parse(`${match[1]}T${match[2]}:${match[3] ?? "00"}${match[4] ?? "Z"}`);
		return Number.isNaN(at) ? null : at;
	}
	return instantAt(text, role, { now, weekStart: "sunday" });
}

/**
 * The interval a metrics check pins: the saved one, or the one its saved
 * window picks now — the last day unless it says, its end now unless it says.
 */
export function metricsInterval(question: Record<string, unknown>, now: number): MetricInterval {
	const saved = question.interval;
	if (typeof saved === "string" && Object.hasOwn(METRIC_INTERVALS, saved)) {
		return saved as MetricInterval;
	}
	const window = isObject(question.window) ? question.window : {};
	const to = window.to === undefined ? now : (metricsInstant(window.to, "to", now) ?? now);
	const from =
		window.from === undefined
			? to - DAY_MS
			: (metricsInstant(window.from, "from", now) ?? to - DAY_MS);
	return pickMetricsInterval(to - from);
}

/** The zone a metrics question cuts its buckets in: its own where it names one, else the project's. */
export function metricsZone(question: Record<string, unknown>, timezone: string): Zone {
	const own = typeof question.timezone === "string" ? question.timezone : null;
	for (const name of [own, timezone, "UTC"]) {
		if (name === null) continue;
		try {
			return Zone.of(name);
		} catch {
			// Not a zone this runtime knows: the next.
		}
	}
	return Zone.of("UTC");
}

/**
 * The start of the bucket an instant falls in, as the metrics question cuts
 * them (PostHog's `_align_to_interval`, the API's `alignToInterval`): a week
 * from its Monday, a day from its start, anything shorter in whole steps
 * from the day's start.
 */
export function metricsBucketStart(at: number, interval: MetricInterval, zone: Zone): number {
	if (interval === "week") return zone.startOf(at, "week", "monday");
	const day = zone.startOf(at, "day", "monday");
	if (interval === "day") return day;
	const step = METRIC_INTERVALS[interval] * SECOND_MS;
	return day + Math.floor((at - day) / step) * step;
}

/** Where a bucket ends: a step on, but never past its day's end, where the next day's buckets start. */
function metricsBucketEnd(start: number, interval: MetricInterval, zone: Zone): number {
	if (interval === "week") return zone.endOf(start, "week", "monday");
	const dayEnd = zone.endOf(start, "day", "monday");
	if (interval === "day") return dayEnd;
	return Math.min(start + METRIC_INTERVALS[interval] * SECOND_MS, dayEnd);
}

/** The bucket a check reads, and the one before it. */
export interface MetricsAnchor {
	/** The bucket read: its start, epoch ms. */
	bucket: number;
	/** The bucket before it, which a relative condition compares with. */
	previous: number;
	/** Whether it is the bucket now is in, still filling. */
	ongoing: boolean;
}

/**
 * The bucket a check now reads: the one now is in where it checks the
 * ongoing interval; else the latest that ended at least `settleMs` ago.
 */
export function metricsAnchor(
	now: number,
	interval: MetricInterval,
	zone: Zone,
	ongoing: boolean,
	settleMs: number,
): MetricsAnchor {
	let bucket = metricsBucketStart(now, interval, zone);
	if (!ongoing) {
		bucket = metricsBucketStart(bucket - 1, interval, zone);
		while (metricsBucketEnd(bucket, interval, zone) > now - settleMs) {
			bucket = metricsBucketStart(bucket - 1, interval, zone);
		}
	}
	return { bucket, previous: metricsBucketStart(bucket - 1, interval, zone), ongoing };
}

/**
 * Until when a check due now waits for its bucket to settle: where the
 * last complete bucket settles within one bucket's length of now, until it
 * has; else null, and the check reads the latest bucket settled already.
 */
export function metricsHold(
	now: number,
	interval: MetricInterval,
	zone: Zone,
	settleMs: number,
): number | null {
	const current = metricsBucketStart(now, interval, zone);
	const settled = current + settleMs;
	if (now >= settled) return null;
	const last = metricsBucketStart(current - 1, interval, zone);
	return settled - now <= current - last ? settled : null;
}

/**
 * The question a metrics check asks: the saved one, its interval pinned, its
 * window its trailing buckets — from the anchor's, or the one before it for a
 * relative condition, to now.
 */
export function metricsCheckQuestion(
	question: Record<string, unknown>,
	anchor: MetricsAnchor,
	interval: MetricInterval,
	condition: AlertCondition,
): Record<string, unknown> {
	const from = condition.type === "absolute_value" ? anchor.bucket : anchor.previous;
	return { ...question, interval, window: { from: new Date(from).toISOString() } };
}

// ---------------------------------------------------------------------------
// The answer.

/** PostHog's `_series_label`: the metric's name, else its clause's, else "metric", then its labels by key. */
export function metricsSeriesLabel(row: Record<string, unknown>): string {
	const name =
		(typeof row.metric_name === "string" && row.metric_name) ||
		(typeof row.clause === "string" && row.clause) ||
		"metric";
	const labels = isObject(row.labels) ? Object.entries(row.labels) : [];
	if (labels.length === 0) return name;
	const rendered = labels
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([key, value]) => `${key}=${typeof value === "string" ? value : String(value)}`)
		.join(", ");
	return `${name} {${rendered}}`;
}

/**
 * A metrics question's answer as the comparator reads it
 * (`MetricsExtractor`): each series with points, its anchor bucket's value
 * and the one before's — 0 for a bucket no series reached — a null value
 * passed over as PostHog passes a null anchor; several a breakdown; none,
 * the zero sentinel. Its breach is PostHog's: "The metric value (queue.depth
 * {container=big}) for previous interval (50.0) is more than upper threshold
 * (20.0)".
 */
export function metricsExtraction(results: unknown, anchor: MetricsAnchor): ExtractionResult {
	if (results === null || results === undefined) {
		throw new Error("No results found for insight");
	}
	const series: ComparableSeries[] = [];
	for (const row of Array.isArray(results) ? results : []) {
		if (!isObject(row) || !Array.isArray(row.points) || row.points.length === 0) continue;
		const values = new Map<number, number | null>();
		for (const point of row.points) {
			if (!isObject(point)) continue;
			const at = typeof point.time === "string" ? Date.parse(point.time) : Number.NaN;
			if (Number.isNaN(at)) continue;
			values.set(at, typeof point.value === "number" ? point.value : null);
		}
		const valueAt = (at: number) => (values.has(at) ? (values.get(at) as number | null) : 0);
		series.push({
			label: metricsSeriesLabel(row),
			points: [
				{ date: new Date(anchor.previous).toISOString(), value: valueAt(anchor.previous) },
				{ date: new Date(anchor.bucket).toISOString(), value: valueAt(anchor.bucket) },
			],
			currentIndex: 1,
			isCurrentInterval: anchor.ongoing,
		});
	}
	if (series.length === 0) {
		// No points anywhere: the metric is absent, read as 0 so a lower bound still fires.
		return extractionResult([zeroSentinelSeries()], {
			subject: METRICS_SUBJECT,
			emptyQueryResult: true,
		});
	}
	return extractionResult(series, { isBreakdown: series.length > 1, subject: METRICS_SUBJECT });
}
