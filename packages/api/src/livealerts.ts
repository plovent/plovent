/**
 * Live alerts (API.md §5.29, "Live alerts"): insight alerts' own routes
 * taking `calculation_interval: "live"`, an alert that watches one event as
 * it is stored instead of an insight's answer on a schedule. Its `live`
 * block — the event, a destination's filters, and its condition — is read
 * here, its filters compiled as a destination's are, against the project's
 * actions, cohorts and test-account filters; the library object keeps it
 * and its state, and publishes it to where the edge matches stored events.
 *
 * A live alert counts events, so seeing one needs what counting events
 * needs, `query:read`, beside `alert:read`. Every answer says it is
 * provisional: counted as stored, before the table commits.
 */

import {
	type AgentAlertCaps,
	DEFAULT_RENOTIFY_MINUTES,
	driftShare,
	expectedIn,
	LIVE_INTERVAL,
	liveAlertState,
	type LiveAlertChange,
	type LiveAlertOutcome,
	type LiveAlertView,
	liveDestinationFilters,
	type LiveReading,
	LiveSpecError,
	type LiveSpec,
	type LibraryClient,
	MAX_RENOTIFY_MINUTES,
	type ScheduleRestriction,
	readLiveSpec,
	type Writer,
} from "@plovent/library";
import type { AlertFilter } from "@plovent/library";
import type { FlagStore } from "@plovent/flags";
import { DestinationValidationError, validateFilters } from "@plovent/destinations";
import {
	type ListedAlert,
	LIVE_ALERT_SCOPE,
	booleanOf,
	capped,
	nameOf,
	noAlert,
	refused,
	restrictionOf,
	snoozeOf,
	sweepAlertDestinations,
	typeName,
} from "./alerts.ts";
import { ApiError, invalid, notConfigured } from "./errors.ts";
import { filterContextOf, refusalOf } from "./hogfunctions.ts";
import type { Scope } from "./scopes.ts";
import { iso } from "./time.ts";

export { LIVE_ALERT_SCOPE } from "./alerts.ts";

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether a request's body makes or is a live alert: its `calculation_interval` says so. */
export const isLiveRequest = (body: unknown): boolean =>
	isObject(body) && body.calculation_interval === LIVE_INTERVAL;

/** What a live alert's write may send. */
const LIVE_FIELDS = new Set([
	"name",
	"enabled",
	"calculation_interval",
	"live",
	"skip_weekend",
	"schedule_restriction",
	"snoozed_until",
	"notify_resolve",
	"renotify_interval_minutes",
]);

/** What a live alert's answer has and a write passes over, as DRF passes read-only fields over. */
const LIVE_READ_ONLY = new Set([
	"id",
	"created_by",
	"created_at",
	"insight_short_id",
	"insight_display_name",
	"state",
	"last_notified_at",
	"last_checked_at",
	"next_check_at",
	"checks",
	"checks_total",
	"last_value",
	"search_match_type",
	"provisional",
]);

/** An insight alert's fields, which a live alert takes only empty, as its answer has them. */
const INSIGHT_FIELDS: Readonly<Record<string, (value: unknown) => boolean>> = {
	insight: (value) => value === null,
	threshold: (value) => value === null,
	condition: (value) => value === null,
	config: (value) => value === null,
	detector_config: (value) => value === null,
	schedule_start_time: (value) => value === null,
	evaluation_delay_intervals: (value) => value === 0,
};

function liveBodyOf(raw: unknown, what: string): Record<string, unknown> {
	if (!isObject(raw)) {
		throw invalid(
			"invalid_value",
			`Invalid data. Expected a dictionary, but got ${typeName(raw)}.`,
		);
	}
	for (const [key, value] of Object.entries(raw)) {
		if (LIVE_FIELDS.has(key) || LIVE_READ_ONLY.has(key)) continue;
		const empty = INSIGHT_FIELDS[key];
		if (empty) {
			if (empty(value)) continue;
			throw invalid(
				"invalid_value",
				`A live alert watches an event as it is stored, not an insight: it takes \`live\` (\`{event, filters, condition}\`) in place of \`${key}\`.`,
				key,
			);
		}
		throw invalid("unknown_field", `${what} does not take \`${key}\``, key);
	}
	return raw;
}

function specOf(raw: unknown): LiveSpec {
	try {
		return readLiveSpec(raw);
	} catch (error) {
		if (error instanceof LiveSpecError) throw invalid("invalid_value", error.message, error.attr);
		throw error;
	}
}

/** How long a firing alert waits to tell again: whole minutes, a week at most, or null for never. */
function renotifyOf(value: unknown): number | null {
	const attr = "renotify_interval_minutes";
	if (value === null) return null;
	if (typeof value !== "number" || !Number.isInteger(value))
		throw invalid("invalid_value", "A valid integer is required.", attr);
	if (value < 1)
		throw invalid("invalid_value", "Ensure this value is greater than or equal to 1.", attr);
	if (value > MAX_RENOTIFY_MINUTES)
		throw invalid(
			"invalid_value",
			`Ensure this value is less than or equal to ${MAX_RENOTIFY_MINUTES}.`,
			attr,
		);
	return value;
}

/** A new live alert's request, read: its fields, its defaults filled. */
export interface LiveRequest {
	name: string;
	enabled: boolean;
	spec: LiveSpec;
	skip_weekend: boolean;
	schedule_restriction: ScheduleRestriction | null;
	snoozed_until: number | null;
	notify_resolve: boolean;
	renotify_minutes: number | null;
}

/** `POST /v0/alerts`' body for a live alert, read. */
export function readNewLiveAlert(raw: unknown, now: number): LiveRequest {
	const body = liveBodyOf(raw, "a live alert");
	if (body.live === undefined) throw invalid("missing_field", "This field is required.", "live");
	return {
		name: body.name === undefined ? "" : nameOf(body.name, "name"),
		enabled: body.enabled === undefined ? true : (booleanOf(body.enabled, "enabled") as boolean),
		spec: specOf(body.live),
		skip_weekend:
			body.skip_weekend === undefined || body.skip_weekend === null
				? false
				: (booleanOf(body.skip_weekend, "skip_weekend") as boolean),
		schedule_restriction:
			body.schedule_restriction === undefined ? null : restrictionOf(body.schedule_restriction),
		snoozed_until: body.snoozed_until === undefined ? null : snoozeOf(body.snoozed_until, now),
		notify_resolve:
			body.notify_resolve === undefined
				? true
				: (booleanOf(body.notify_resolve, "notify_resolve") as boolean),
		renotify_minutes:
			body.renotify_interval_minutes === undefined
				? DEFAULT_RENOTIFY_MINUTES
				: renotifyOf(body.renotify_interval_minutes),
	};
}

/** A change to a live alert, read: only what it sends. Its `live` block is sent whole. */
export interface LiveChangeRequest extends Omit<LiveAlertChange, "by" | "now" | "live"> {
	spec?: LiveSpec;
}

/** `PATCH /v0/alerts/{id}`' body for a live alert, read. */
export function readLiveChange(raw: unknown, now: number): LiveChangeRequest {
	const body = liveBodyOf(raw, "a change to a live alert");
	if (body.calculation_interval !== undefined && body.calculation_interval !== LIVE_INTERVAL) {
		throw invalid(
			"invalid_value",
			"A live alert stays live: make an alert on an insight for one checked on a schedule.",
			"calculation_interval",
		);
	}
	const change: LiveChangeRequest = {};
	if (body.name !== undefined) change.name = nameOf(body.name, "name");
	if (body.enabled !== undefined) change.enabled = booleanOf(body.enabled, "enabled") as boolean;
	if (body.live !== undefined) change.spec = specOf(body.live);
	if (body.skip_weekend !== undefined)
		change.skip_weekend = (booleanOf(body.skip_weekend, "skip_weekend", true) ?? false) as boolean;
	if (body.schedule_restriction !== undefined)
		change.schedule_restriction = restrictionOf(body.schedule_restriction);
	if (body.snoozed_until !== undefined) change.snoozed_until = snoozeOf(body.snoozed_until, now);
	if (body.notify_resolve !== undefined)
		change.notify_resolve = booleanOf(body.notify_resolve, "notify_resolve") as boolean;
	if (body.renotify_interval_minutes !== undefined)
		change.renotify_minutes = renotifyOf(body.renotify_interval_minutes);
	return change;
}

/**
 * A live alert's event and filters compiled as a destination's are, its
 * event first: refused as a destination's filters are, at `live.filters`.
 */
export async function compileLive(
	flags: FlagStore | undefined,
	spec: LiveSpec,
): Promise<Record<string, unknown>> {
	if (!flags) {
		throw notConfigured(
			"live alerts are matched where the edge reads the project's flags: they need the FLAGS Durable Object, which this deployment has not bound",
		);
	}
	try {
		return validateFilters(liveDestinationFilters(spec), await filterContextOf(flags), {
			attr: "live.filters",
		}) as unknown as Record<string, unknown>;
	} catch (error) {
		if (error instanceof DestinationValidationError) throw refusalOf(error);
		throw error;
	}
}

const viewOf = (outcome: LiveAlertOutcome | null, id?: string): LiveAlertView => {
	if (!outcome) throw noAlert(id ?? "");
	if ("refused" in outcome) throw refused(outcome.refused);
	return outcome.alert;
};

/** `POST /v0/alerts` with `calculation_interval: "live"`: a live alert made, its filters compiled. */
export async function createLiveAlert(
	library: LibraryClient,
	flags: FlagStore | undefined,
	request: LiveRequest,
	writer: Writer,
	caps?: AgentAlertCaps,
): Promise<LiveAlertView> {
	const compiled = await compileLive(flags, request.spec);
	const { spec, ...rest } = request;
	return viewOf(
		capped(
			await library.createLiveAlert({
				...rest,
				event: spec.event,
				filters: spec.filters,
				condition: spec.condition,
				compiled,
				...writer,
				...(caps ? { agent_caps: caps } : {}),
			}),
			caps,
			writer.now,
		),
	);
}

/** `PATCH /v0/alerts/{id}` of a live alert: changed, a new `live` block compiled again. */
export async function updateLiveAlert(
	library: LibraryClient,
	flags: FlagStore | undefined,
	id: string,
	change: LiveChangeRequest,
	writer: Writer,
	caps?: AgentAlertCaps,
): Promise<LiveAlertView> {
	const { spec, ...rest } = change;
	const live = spec
		? {
				live: {
					event: spec.event,
					filters: spec.filters,
					condition: spec.condition,
					compiled: await compileLive(flags, spec),
				},
			}
		: {};
	return viewOf(
		capped(
			await library.updateLiveAlert(id, {
				...rest,
				...live,
				by: writer.by,
				now: writer.now,
				...(caps ? { agent_caps: caps } : {}),
			}),
			caps,
			writer.now,
		),
		id,
	);
}

/** `DELETE /v0/alerts/{id}` of a live alert: it, what it counted and told, and the destinations naming it. */
export async function deleteLiveAlert(
	library: LibraryClient,
	flags: FlagStore | undefined,
	id: string,
	now: number,
): Promise<number> {
	if (!(await library.deleteLiveAlert(id, now))) throw noAlert(id);
	return sweepAlertDestinations(flags, [id], now);
}

/** A live alert as the API answers it: insight alerts' fields, an insight's empty, and its `live` block. */
export function liveAlertJson(view: LiveAlertView, now: number) {
	const { alert } = view;
	const at = (ms: number | null) => (ms === null ? null : iso(ms));
	return {
		id: alert.id,
		created_by: alert.created_by,
		created_at: iso(alert.created_at),
		insight: null,
		insight_short_id: null,
		insight_display_name: null,
		name: alert.name,
		threshold: null,
		condition: null,
		state: liveAlertState(alert, now),
		enabled: alert.enabled,
		last_notified_at: at(alert.last_notified_at),
		last_checked_at: at(alert.last_judged_at),
		schedule_start_time: null,
		next_check_at: null,
		config: null,
		detector_config: null,
		evaluation_delay_intervals: 0,
		calculation_interval: LIVE_INTERVAL,
		snoozed_until: at(alert.snoozed_until),
		skip_weekend: alert.skip_weekend,
		schedule_restriction: alert.schedule_restriction,
		last_value: alert.last_value,
		live: {
			event: alert.event,
			filters: alert.filters,
			condition: alert.condition,
			...(view.first_seen_count === null ? {} : { first_seen_values: view.first_seen_count }),
			halted: alert.halted,
			...readOfTable(alert),
		},
		notify_resolve: alert.notify_resolve,
		renotify_interval_minutes: alert.renotify_minutes,
		// Counted as each event is stored, before the table commits it.
		provisional: true,
	};
}

/** A first-seen alert's or a stop's reading of the table: when it last read it, and why it could not. */
function readOfTable(alert: LiveReading["alert"]) {
	if (alert.condition.kind !== "first_seen" && alert.condition.kind !== "stopped") return {};
	return {
		read_at: alert.seeded_at === null ? null : iso(alert.seeded_at),
		read_error: alert.seed_error,
	};
}

/**
 * `GET /v0/alerts/{id}/live`: the last 120 minutes a minute at a time, by
 * arrival, oldest first, every minute named, an empty one 0; its state,
 * what it is judged against, and the last 50 notices it told, newest first:
 * `sent` once the destinations' dispatch took one, `waiting` before its
 * first try (quiet hours hold one), `retrying` after a failed one. Its hours
 * held to the committed table (`drift`), and when the table last took a
 * commit (`committed_through`), where its manifests say.
 */
export function liveReadingJson(reading: LiveReading, now: number, committed?: number) {
	const { alert } = reading;
	const minute = 60_000;
	const last = Math.floor(now / minute) * minute;
	const counted = new Map(reading.buckets.map((bucket) => [bucket.minute, bucket]));
	const visitors = alert.condition.kind === "count" && alert.condition.of === "visitors";
	const minutes = Array.from({ length: 120 }, (_, i) => {
		const start = last - (119 - i) * minute;
		const bucket = counted.get(start);
		return {
			minute: iso(start),
			count: bucket?.count ?? 0,
			...(visitors ? { visitors: bucket?.visitors ?? 0 } : {}),
		};
	});
	const condition = alert.condition;
	return {
		alert_id: alert.id,
		state: liveAlertState(alert, now),
		condition,
		...(condition.kind === "count" ? { threshold: condition.above } : {}),
		last_value: alert.last_value,
		last_checked_at: alert.last_judged_at === null ? null : iso(alert.last_judged_at),
		observing_since: iso(alert.observing_since),
		...(reading.first_seen_count === null ? {} : { first_seen_values: reading.first_seen_count }),
		halted: alert.halted,
		...readOfTable(alert),
		...(condition.kind === "stopped" && alert.expected !== null
			? {
					expected: Math.round(expectedIn(alert.expected, now, condition.window_minutes) * 10) / 10,
				}
			: {}),
		minutes,
		notices: reading.notices.map((notice) => ({
			id: notice.id,
			kind: notice.kind,
			at: iso(notice.at),
			message: notice.message,
			status: notice.sent_at !== null ? "sent" : notice.attempts > 0 ? "retrying" : "waiting",
			sent_at: notice.sent_at === null ? null : iso(notice.sent_at),
			attempts: notice.attempts,
			next_at: notice.next_at === null ? null : iso(notice.next_at),
		})),
		drift: driftJson(reading.drift),
		// Counted as each event is stored, ahead of the table, whose last commit is said where known.
		provisional: true,
		...(committed === undefined ? {} : { committed_through: iso(committed) }),
	};
}

/**
 * A live alert's hours held to the table: the end of the newest checked,
 * and the week's that differed or could not be read, newest first, each
 * how far apart as a share of the table's count.
 */
function driftJson(hours: LiveReading["drift"]) {
	const newest = hours[0];
	return {
		checked_through: newest === undefined ? null : iso(newest.hour + 3_600_000),
		hours: hours
			.filter((one) => one.stored === null || one.stored !== one.live)
			.map((one) => ({
				hour: iso(one.hour),
				live: one.live,
				stored: one.stored,
				...(one.stored === null
					? { error: one.error }
					: { share: Math.round(driftShare(one.live, one.stored) * 1000) / 1000 }),
			})),
	};
}

/** A live alert the token may see, or null where there is no live alert by that id; 404 where it may not. */
export async function visibleLiveAlert(
	library: LibraryClient,
	id: string,
	holds: (scope: Scope) => boolean,
): Promise<LiveAlertView | null> {
	const view = await library.liveAlert(id);
	if (!view) return null;
	if (!holds(LIVE_ALERT_SCOPE)) throw noAlert(id);
	return view;
}

/** `GET /v0/alerts/{id}/live` of an insight alert, or of none: 404, as nothing live is there. */
export async function liveReadingAt(
	library: LibraryClient,
	id: string,
	now: number,
	holds: (scope: Scope) => boolean,
	committed?: () => Promise<number | undefined>,
) {
	if (!holds(LIVE_ALERT_SCOPE)) throw noAlert(id);
	const [reading, through] = await Promise.all([
		library.liveReading(id, now),
		// Where the manifests can't be read, said as unknown: the reading stands.
		committed?.().catch(() => undefined),
	]);
	if (!reading) {
		if (await library.alert(id))
			throw new ApiError(404, {
				type: "invalid_request",
				code: "not_found",
				detail: `the alert ${id} checks an insight on a schedule: only a live alert has a live reading`,
			});
		throw noAlert(id);
	}
	return liveReadingJson(reading, now, through);
}

/**
 * The live alerts `GET /v0/alerts` lists beside insight alerts: where the
 * token may count events, and the filter names none by its insight or its
 * detector, which a live alert has neither of; by `created_by` as any.
 */
export function listedLiveAlerts(
	library: LibraryClient,
	holds: (scope: Scope) => boolean,
	now: number,
) {
	return async (filter: AlertFilter): Promise<ListedAlert[]> => {
		if (
			!holds(LIVE_ALERT_SCOPE) ||
			filter.insight_id !== undefined ||
			filter.insight_tag !== undefined ||
			filter.has_detector === true
		)
			return [];
		const live = await library.listLiveAlerts(
			filter.created_by === undefined ? {} : { created_by: filter.created_by },
		);
		return live.map((view) => ({
			alert: view.alert,
			json: (match) => ({
				...liveAlertJson(view, now),
				...(match ? { search_match_type: match } : {}),
			}),
		}));
	};
}
