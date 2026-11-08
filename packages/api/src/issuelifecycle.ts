/**
 * Error tracking as exceptions arrive (API.md §5.22): the project's spike
 * detection and the spikes it found, as PostHog's error tracking API keeps
 * them (`products/error_tracking/backend/presentation/views/spike_detection_config.py`
 * and `spike_events.py` at PostHog `5593f28637`); Plovent's own threshold,
 * the occurrences and visitors in a window an issue must reach to say so;
 * each issue's counts as the issues object saw its exceptions arrive,
 * before the batched tables have them; and where an occurrence's request is
 * in Cloudflare's logs and traces.
 */

import {
	type Incident,
	incidentState,
	type IssueActivity,
	type IssueLive,
	type IssueStore,
	type IssueView,
	manualReopenEvent,
	MAX_THRESHOLD_OCCURRENCES,
	MAX_THRESHOLD_VISITORS,
	MAX_THRESHOLD_WINDOW_MINUTES,
	type SpikeDetectionConfig,
	type ThresholdConfig,
	uuidV7,
} from "@plovent/error-tracking";
import * as v from "valibot";
import { joinedOccurrences, joinSince, rayTerm, serverOccurrences } from "./cloudflareissues.ts";
import { invalid } from "./errors.ts";
import { issueJson } from "./errortracking.ts";
import { problemOf } from "./issues.ts";
import { iso } from "./time.ts";

export { rayTerm };

/**
 * Workers Observability in a person's own Cloudflare account, as
 * Cloudflare's docs link it: `:account` is filled in by the dashboard. Its
 * search finds the events holding a text, such as a Ray ID or a session id.
 */
export const CLOUDFLARE_OBSERVABILITY =
	"https://dash.cloudflare.com/?to=/:account/workers-and-pages/observability";

/**
 * An issue's counts as the issues object saw its exceptions arrive:
 * provisional, ahead of the batched tables, whose counts the `error_issues`
 * question answers.
 */
export function liveJson(live: IssueLive | undefined) {
	return {
		provisional: true as const,
		last_5_minutes: live?.last_5_minutes ?? 0,
		last_hour: live?.last_hour ?? 0,
		last_seen: live?.last_seen == null ? null : iso(live.last_seen),
	};
}

/**
 * Where an issue's latest occurrence is in Cloudflare's logs and traces:
 * the `session.id` and `user.id` `@plovent/worker` sets on the request's
 * span, and a Ray ID or trace id where the exception named one. `user.id`
 * is the visitor's anonymous id, as the helper sets it, never their distinct
 * id, which Cloudflare is never given. `search` is what to put in Workers
 * Observability's search, the most exact first. None where nothing is known.
 */
export function cloudflareJson(activity: IssueActivity | null | undefined) {
	if (!activity) return undefined;
	const search = [
		activity.ray_id ? rayTerm(activity.ray_id) : undefined,
		activity.trace_id,
		activity.session_id,
		activity.anonymous_id,
	].filter((value): value is string => typeof value === "string" && value !== "");
	if (search.length === 0) return undefined;
	return {
		...(activity.session_id ? { "session.id": activity.session_id } : {}),
		...(activity.anonymous_id ? { "user.id": activity.anonymous_id } : {}),
		...(activity.ray_id ? { ray_id: activity.ray_id } : {}),
		...(activity.trace_id ? { trace_id: activity.trace_id } : {}),
		occurred_at: iso(activity.last_occurred_at),
		search,
		observability: CLOUDFLARE_OBSERVABILITY,
	};
}

/**
 * Issues as the API answers them: each with its live counts and its
 * Cloudflare pivot, read at once; and, where the project's Cloudflare
 * connection has recorded them, the Worker's occurrences in the latest
 * occurrence's session or of its person, the week before (§5.22).
 */
export async function issuesAnswered(store: IssueStore, issues: readonly IssueView[], now: number) {
	const live =
		issues.length > 0
			? await store.live(
					issues.map((issue) => issue.id),
					now,
				)
			: {};
	// Each issue's latest incident: one issue's own, or the project's newest for a list.
	const recent =
		issues.length === 0
			? []
			: issues.length === 1
				? await store.incidents(1, (issues[0] as IssueView).id)
				: await store.incidents(INCIDENTS_LIMIT);
	const latestIncident = new Map<string, Incident>();
	for (const incident of recent)
		if (!latestIncident.has(incident.issue_id)) latestIncident.set(incident.issue_id, incident);
	const activities = issues.map((issue) => live[issue.id]?.activity ?? null);
	const present = (values: Array<string | null | undefined>) => [
		...new Set(
			values.filter((value): value is string => typeof value === "string" && value !== ""),
		),
	];
	const server = await serverOccurrences(store, {
		session_ids: present(activities.map((activity) => activity?.session_id)),
		// The Worker's occurrences are under the anonymous id its spans named; an
		// anonymous visitor's distinct id is the same id.
		distinct_ids: present(
			activities.flatMap((activity) => [activity?.anonymous_id, activity?.distinct_id]),
		),
		// The requests its exceptions came from: the exact link to the Worker's own error.
		ray_ids: present(
			issues.flatMap((issue, i) => [
				activities[i]?.ray_id,
				...(latestIncident.get(issue.id)?.ray_ids ?? []),
			]),
		),
		since: joinSince(now),
		limit: 500,
	});
	return issues.map((issue, i) => {
		const known = live[issue.id];
		const activity = activities[i];
		const cloudflare = cloudflareJson(known?.activity);
		const joined = joinedOccurrences(
			server,
			activity?.session_id,
			[activity?.anonymous_id, activity?.distinct_id],
			[activity?.ray_id, ...(latestIncident.get(issue.id)?.ray_ids ?? [])],
		);
		const incident = latestIncident.get(issue.id);
		return {
			...issueJson(issue),
			live: liveJson(known),
			incident: incident ? incidentJson(incident, now) : null,
			...(cloudflare
				? {
						cloudflare: {
							...cloudflare,
							...(joined.length > 0 ? { server_occurrences: joined } : {}),
						},
					}
				: {}),
		};
	});
}

/** The most incidents an answer lists: the project's newest. */
export const INCIDENTS_LIMIT = 100;

/**
 * An incident as the API answers it: whom it hit counted, never named, as
 * their ids are the visitors' own; its state as of now.
 */
export function incidentJson(incident: Incident, now: number) {
	return {
		id: incident.id,
		issue_id: incident.issue_id,
		state: incidentState(incident, now),
		opened_at: iso(incident.opened_at),
		last_seen: iso(incident.last_seen),
		occurrences: incident.count,
		visitors: incident.visitors.length,
		releases: [...incident.releases],
		ray_ids: [...incident.ray_ids],
		event_ids: [...incident.event_ids],
	};
}

const INCIDENT_STATES = new Set(["open", "quiet", "closed"]);

/**
 * `GET /v0/error_tracking/drift`: the hours whose exceptions linked by the
 * issues' shards and those the events table holds differed, by issue, the
 * newest hour first, a week of them, at most `limit` (100, 1,000 at most).
 */
export async function driftAnswer(store: IssueStore, url: URL) {
	const limit = Math.max(1, whole(url.searchParams.get("limit"), "limit", 100, 1000));
	const rows = await store.drift(limit);
	return {
		results: rows.map((row) => ({
			hour: iso(row.hour),
			issue_id: row.issue_id,
			linked: row.linked,
			stored: row.stored,
		})),
	};
}

/**
 * `GET /v0/error_tracking/incidents`: the project's newest incidents by when
 * last seen, at most 100, an issue's alone with `issue`, those in a `state`
 * alone with it.
 */
export async function incidentsAnswer(store: IssueStore, url: URL, now: number) {
	const params = url.searchParams;
	const issue = params.get("issue")?.trim().toLowerCase() || undefined;
	if (
		issue !== undefined &&
		!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(issue)
	) {
		throw invalid("invalid_value", "`issue` is an issue's id", "issue");
	}
	const state = params.get("state") ?? undefined;
	if (state !== undefined && !INCIDENT_STATES.has(state)) {
		throw invalid("invalid_value", "`state` is `open`, `quiet` or `closed`", "state");
	}
	const limit = Math.max(1, whole(params.get("limit"), "limit", INCIDENTS_LIMIT, INCIDENTS_LIMIT));
	const found = await store.incidents(INCIDENTS_LIMIT, issue);
	const results = found
		.map((incident) => incidentJson(incident, now))
		.filter((incident) => state === undefined || incident.state === state)
		.slice(0, limit);
	return { results };
}

/** The internal event a person's reopening sends, as PostHog's manual transitions do. */
export async function reopenedByPerson(
	store: IssueStore,
	issue: IssueView,
	now: number,
	emit: ((event: ReturnType<typeof manualReopenEvent>) => Promise<unknown>) | undefined,
): Promise<void> {
	if (!emit) return;
	const [fingerprint] = await store.fingerprints(issue.id);
	await emit(manualReopenEvent(issue, fingerprint?.fingerprint, uuidV7(now), now));
}

// ---------------------------------------------------------------------------
// Spike detection.

const atLeastOne = (what: string) =>
	v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.description(what)));

/** A change to the spike detection, PostHog's serializer with `partial=True`: each field a whole number of at least 1. */
export const SpikeDetectionConfigChange = v.strictObject({
	snooze_duration_minutes: atLeastOne(
		"Time to wait before alerting again for the same issue after a spike is detected.",
	),
	multiplier: atLeastOne(
		"The factor by which the current exception count must exceed the baseline to be considered a spike.",
	),
	threshold: atLeastOne(
		"The minimum number of exceptions required in a 5-minute window before a spike can be detected.",
	),
});

export function spikeConfigJson(config: SpikeDetectionConfig) {
	return {
		snooze_duration_minutes: config.snooze_duration_minutes,
		multiplier: config.multiplier,
		threshold: config.threshold,
	};
}

export function readSpikeConfigChange(body: unknown): Partial<SpikeDetectionConfig> {
	const parsed = v.safeParse(SpikeDetectionConfigChange, body);
	if (!parsed.success) throw problemOf(parsed.issues, "a change to spike detection");
	const change: Partial<SpikeDetectionConfig> = {};
	for (const [key, value] of Object.entries(parsed.output)) {
		if (value !== undefined) change[key as keyof SpikeDetectionConfig] = value;
	}
	return change;
}

// ---------------------------------------------------------------------------
// The threshold: Plovent's own.

const bounded = (max: number, what: string) =>
	v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(max), v.description(what)));

/** A change to the threshold: any of its fields, each whole and within its bounds. */
export const ThresholdConfigChange = v.strictObject({
	enabled: v.optional(
		v.pipe(v.boolean(), v.description("Whether issues say they reached their threshold.")),
	),
	occurrences: bounded(
		MAX_THRESHOLD_OCCURRENCES,
		"The occurrences an issue's window must reach, 1 to 1,000,000.",
	),
	visitors: bounded(
		MAX_THRESHOLD_VISITORS,
		"The distinct visitors (distinct ids, else sessions) they must come from, 1 to 100.",
	),
	window_minutes: bounded(
		MAX_THRESHOLD_WINDOW_MINUTES,
		"The window's length in minutes, from an issue's first occurrence after the last window ended, 1 to 10,080.",
	),
});

export function thresholdConfigJson(config: ThresholdConfig) {
	return {
		enabled: config.enabled,
		occurrences: config.occurrences,
		visitors: config.visitors,
		window_minutes: config.window_minutes,
	};
}

export function readThresholdConfigChange(body: unknown): Partial<ThresholdConfig> {
	const parsed = v.safeParse(ThresholdConfigChange, body);
	if (!parsed.success) throw problemOf(parsed.issues, "a change to the threshold");
	const change: Partial<ThresholdConfig> = {};
	for (const [key, value] of Object.entries(parsed.output)) {
		if (value !== undefined) (change as Record<string, unknown>)[key] = value;
	}
	return change;
}

/** The fields a spike list orders by, PostHog's model's. */
const SPIKE_ORDERS = new Set(["detected_at", "computed_baseline", "current_bucket_value", "id"]);

/** DRF's limit and offset: 100 a page unless said, at most 1,000. */
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;

const whole = (raw: string | null, name: string, fallback: number, max?: number) => {
	if (raw === null || raw === "") return fallback;
	if (!/^\d+$/.test(raw)) throw invalid("invalid_value", `\`${name}\` is a whole number`, name);
	const n = Number(raw);
	return max === undefined ? n : Math.min(n, max);
};

const instant = (raw: string | null, name: string): number | undefined => {
	if (raw === null || raw === "") return undefined;
	const at = /^\d+$/.test(raw) ? Number(raw) : Date.parse(raw);
	if (!Number.isFinite(at)) {
		throw invalid("invalid_value", `\`${name}\` is a date and time, ISO 8601`, name);
	}
	return at;
};

/**
 * `GET /v0/error_tracking/spike_events`: the spikes found, newest first
 * unless `order_by` says, filtered by `issue_ids` (comma-separated),
 * `date_from` and `date_to`, as PostHog's `ErrorTrackingSpikeEventViewSet`
 * pages them: `count`, `next`, `previous` and `results`.
 */
export async function spikeEventsAnswer(store: IssueStore, url: URL) {
	const params = url.searchParams;
	const order = params.get("order_by") ?? "-detected_at";
	if (!SPIKE_ORDERS.has(order.replace(/^-/, ""))) {
		throw invalid(
			"invalid_value",
			"`order_by` is `detected_at`, `computed_baseline`, `current_bucket_value` or `id`, a hyphen before it for descending",
			"order_by",
		);
	}
	const issueIds = (params.get("issue_ids") ?? "")
		.split(",")
		.map((id) => id.trim().toLowerCase())
		.filter((id) => id !== "");
	const limit = Math.max(1, whole(params.get("limit"), "limit", DEFAULT_LIMIT, MAX_LIMIT));
	const offset = whole(params.get("offset"), "offset", 0);
	const from = instant(params.get("date_from"), "date_from");
	const to = instant(params.get("date_to"), "date_to");
	const { results, count } = await store.spikeEvents({
		...(issueIds.length > 0 ? { issueIds } : {}),
		...(from === undefined ? {} : { from }),
		...(to === undefined ? {} : { to }),
		orderBy: order,
		limit,
		offset,
	});
	const page = (at: number) => {
		const next = new URL(url);
		next.searchParams.set("limit", String(limit));
		next.searchParams.set("offset", String(at));
		return next.toString();
	};
	return {
		count,
		next: offset + limit < count ? page(offset + limit) : null,
		previous: offset > 0 ? page(Math.max(0, offset - limit)) : null,
		results: results.map((event) => ({
			id: event.id,
			issue: {
				id: event.issue_id,
				name: event.issue_name ?? null,
				description: event.issue_description ?? null,
			},
			detected_at: iso(event.detected_at),
			computed_baseline: event.computed_baseline,
			current_bucket_value: event.current_bucket_value,
		})),
	};
}
