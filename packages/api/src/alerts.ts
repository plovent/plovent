/**
 * Insight alerts (API.md §5.29): PostHog's alerts on saved insights
 * (`products/alerts/backend/presentation/views/alert.py` at `6e7cc9f`), in
 * PostHog's fields and words, kept in the project's library object
 * (`@plovent/library`), which also checks them against their insight and
 * keeps their schedule. Each check is a Workflow instance; an alert's owners
 * hear of it through internal destinations (`/v0/hog_functions`), its own
 * made by `POST /v0/alerts/{id}/destinations`: a webhook, Teams, Discord or
 * email, which stands in for PostHog's emails to an alert's subscribed users.
 *
 * A request's fields are read here as PostHog's serializer reads them, with
 * this API's rules where they differ: unknown fields refused —
 * `subscribed_users` among them, as there are no users here — and
 * read-only ones passed over, as DRF passes them over. What only the stored
 * state can decide (the insight, the config against it, the limits) the
 * object decides.
 *
 * Reading: an alert shows its check history, values and breach labels: what
 * its question answers. A token that may not ask the question does not see
 * the alert, PostHog's read-side gate on metrics insights made general: an
 * SQL insight's alerts need `sql:read`.
 *
 * An SQL alert's write is priced as its check would be now, and
 * refused over the deployment's budget for one question; its answer says
 * what one check would read, and its dollars a day at its cadence.
 */

import {
	ALERTS_NOT_SUPPORTED,
	AlertConfigError,
	type AlertChange,
	AlertExtractionError,
	type AlertFilter,
	type AgentAlertCaps,
	type AlertOutcome,
	type AlertRefusal,
	type AlertView,
	type AskQuestion,
	type AskSql,
	type ChecksQuery,
	conditionText,
	DEFAULT_SIMULATION_DETECTOR,
	DelayedEvaluationUnavailable,
	type DetectorConfig,
	type DetectorSimulation,
	firingEventProperties,
	INSIGHT_ALERT_FIRING_EVENT,
	insightFacts,
	isAlertCalculationInterval,
	type LibraryClient,
	MAX_EVALUATION_DELAY_INTERVALS,
	type NewAlert,
	type ScheduleRestriction,
	type StoredAlertCheck,
	simulateDetectorOnInsight,
	SNOOZE_FORMS,
	snoozedUntil,
	type ThresholdInput,
	validateAndNormalizeScheduleRestriction,
	validateAndNormalizeScheduleStartTime,
	validateDetectorConfig,
	validateEvaluationDelay,
	type Writer,
} from "@plovent/library";
import type { FlagStore } from "@plovent/flags";
import {
	ALERT_DESTINATION_TYPES,
	activeAlertDestinations,
	alertDestinations,
	clipFunctionName,
	INSIGHT_ALERT_NOTICES,
	type InternalEvent,
	type InternalEventTarget,
	LIVE_ALERT_FIRING,
	LIVE_ALERT_NOTICES,
	noticeFunction,
	type StoredHogFunction,
	urlHostname,
	WatcherState,
} from "@plovent/destinations";
import { UTC, Zone, type WeekStart } from "@plovent/query";
import { uuidT } from "@plovent/schema";
import {
	openedConfigs,
	DESTINATION_FIELDS,
	deleteGroups,
	deletedIdsOf,
	destinationGroups,
	destinationRequestOf,
	groupJson,
	keyOf,
	requestConfig,
	TEMPLATE_OF,
	writeGroup,
} from "./alertdestinations.ts";
import { channelIndex, connectedSlack, installSlack } from "./slack.ts";
import { alertCapRefusal } from "./agentpolicy.ts";
import { PolicyRefusal } from "./agentwrites.ts";
import { ApiError, conflict, invalid, notConfigured, notFound } from "./errors.ts";
import { type DestinationsDeps, statusesOf } from "./hogfunctions.ts";
import { one, readParams } from "./params.ts";
import { questionScope, readQuestion } from "./question.ts";
import { booleanParam, currentQuestion } from "./savedinsights.ts";
import type { Scope } from "./scopes.ts";
import { fieldSearch, nameField, searchTerm, type Searched } from "./search.ts";
import { iso } from "./time.ts";

/** What alerts need besides the library object: the project's internal events, for a test delivery. */
export interface AlertsDeps {
	/** An event handed to the project's internal destinations: those that took it; throws when it could not be handed over. */
	emit?: (project: string, event: InternalEvent) => Promise<InternalEventTarget[]>;
}

/** How many checks a cadence makes a day. */
const CHECKS_A_DAY: Readonly<Record<string, number>> = {
	real_time: 720,
	every_15_minutes: 96,
	hourly: 24,
	daily: 1,
	weekly: 1 / 7,
	monthly: 12 / 365,
};

/** A question's price, as `meta.estimate` says it (§3.9). */
export interface Priced {
	bytes: number;
	billed_bytes: number;
	cost_usd: number;
}

/** What an SQL alert's checks cost (§3.9): one check now, and a day of them at its cadence. */
export function checkEstimateJson(estimate: Priced, interval: string) {
	const perDay = CHECKS_A_DAY[interval] ?? 1;
	return {
		bytes: estimate.bytes,
		billed_bytes: estimate.billed_bytes,
		cost_usd: estimate.cost_usd,
		checks_per_day: perDay,
		cost_usd_per_day: estimate.cost_usd * perDay,
	};
}

/** Whether an alert on this question is priced at its writes: SQL's, which every check reads anew. */
export const pricedAtWrite = (question: Record<string, unknown> | null): boolean =>
	question?.kind === "sql";

/** PostHog's own-reason codes, whose messages a check's history shows (`AlertCheckSerializer.get_error`), and the daily budget's. */
const SHOWN_ERROR_CODES = new Set(["email_unavailable", "invalid_configuration", "daily_budget"]);
const GENERIC_ERROR =
	"This alert encountered an error. Check the alert configuration and try again.";

/** A test delivery's breach, PostHog's in Plovent's name. */
export const TEST_BREACH = "Test alert from Plovent. No action is needed.";

/** Checks a read shows unless asked: PostHog's `CHECKS_DEFAULT_LIMIT` and `CHECKS_MAX_LIMIT`. */
const CHECKS_DEFAULT_LIMIT = 5;
const CHECKS_MAX_LIMIT = 500;

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

export const noAlert = (id: string) => notFound(`there is no alert with the id ${id}`);

/** A refusal from the object, as this API answers it. */
export function refused(refusal: AlertRefusal): ApiError {
	if (refusal.status === 400) return invalid(refusal.code, refusal.detail, refusal.attr);
	if (refusal.status === 409) return conflict(refusal.detail);
	return new ApiError(refusal.status, {
		type: refusal.status === 429 ? "throttled_error" : "invalid_request",
		code: refusal.code,
		detail: refusal.detail,
		...(refusal.attr ? { attr: refusal.attr } : {}),
	});
}

/** The scope a saved question needs, as `/v0/query` would choose it: counts, unless it reads rows. */
export function savedQuestionScope(question: Record<string, unknown> | null | undefined): Scope {
	if (!question) return "query:read";
	if (question.kind === "sql") return "sql:read";
	const { v: _v, ...asked } = question;
	try {
		return questionScope(readQuestion(asked));
	} catch {
		return "query:read";
	}
}

// ---------------------------------------------------------------------------
// Answers.

/** An alert's check, PostHog's `AlertCheckSerializer`: its own-reason errors only, its receipts labelled. */
export function checkJson(check: StoredAlertCheck) {
	const error = check.error;
	let shown: Record<string, string> | null = null;
	if (error && typeof error.message === "string") {
		shown =
			error.code !== undefined && SHOWN_ERROR_CODES.has(error.code)
				? { code: error.code, message: error.message }
				: { message: GENERIC_ERROR };
	}
	const notified = check.targets_notified as {
		destinations?: Array<{ target?: string; target_id?: string | null; template?: string | null }>;
	};
	return {
		id: check.id,
		created_at: iso(check.created_at),
		calculated_value: check.calculated_value,
		state: check.state,
		error: shown,
		targets_notified: Object.keys(check.targets_notified).length > 0,
		anomaly_scores: check.anomaly_scores,
		triggered_points: check.triggered_points,
		triggered_dates: check.triggered_dates,
		interval: check.interval,
		triggered_metadata: check.triggered_metadata,
		notification_sent_at:
			check.notification_sent_at === null ? null : iso(check.notification_sent_at),
		// What it read, and Basin SQL's bill for that; null where it asked nothing (§3.9).
		scanned_bytes: check.scanned_bytes ?? null,
		cost_usd: check.cost_usd ?? null,
		// Only a destination's id, never a webhook's URL, which is its credential, tells two apart.
		deliveries:
			"destinations" in notified
				? (notified.destinations ?? []).map((row) => ({
						...row,
						display_label:
							row.target_id && row.template !== "slack"
								? `${row.target || "Destination"} · ${row.target_id.slice(-4)}`
								: row.target || "Destination",
					}))
				: null,
	};
}

/** An alert as the API answers it, in PostHog's fields and order; its checks where it has them; a write's estimate. */
export function alertJson(
	view: AlertView,
	match?: Searched<unknown>["match"],
	estimate?: ReturnType<typeof checkEstimateJson> | null,
) {
	const { alert, insight } = view;
	const at = (ms: number | null) => (ms === null ? null : iso(ms));
	return {
		id: alert.id,
		created_by: alert.created_by,
		created_at: iso(alert.created_at),
		insight: alert.insight_id,
		insight_short_id: insight.short_id,
		insight_display_name: insight.name || insight.derived_name || "Untitled insight",
		name: alert.name,
		threshold: alert.threshold
			? {
					id: alert.threshold.id,
					created_at: iso(alert.threshold.created_at),
					name: alert.threshold.name,
					configuration: alert.threshold.configuration,
				}
			: null,
		condition: alert.condition,
		state: alert.state,
		enabled: alert.enabled,
		last_notified_at: at(alert.last_notified_at),
		last_checked_at: at(alert.last_checked_at),
		schedule_start_time: alert.schedule_start_time,
		next_check_at: at(alert.next_check_at),
		...(view.checks ? { checks: view.checks.map(checkJson) } : {}),
		...(view.checks_total === undefined ? {} : { checks_total: view.checks_total }),
		config: alert.config,
		detector_config: alert.detector_config,
		evaluation_delay_intervals: alert.evaluation_delay_intervals,
		calculation_interval: alert.calculation_interval,
		snoozed_until: at(alert.snoozed_until),
		skip_weekend: alert.skip_weekend,
		schedule_restriction: alert.schedule_restriction,
		last_value: view.last_value,
		...(match ? { search_match_type: match } : {}),
		...(estimate === undefined ? {} : { estimate }),
	};
}

// ---------------------------------------------------------------------------
// Reading a request, as PostHog's serializer's fields read it.

/** What a write may send. */
const FIELDS = new Set([
	"insight",
	"name",
	"enabled",
	"condition",
	"config",
	"threshold",
	"detector_config",
	"calculation_interval",
	"evaluation_delay_intervals",
	"skip_weekend",
	"schedule_restriction",
	"schedule_start_time",
	"snoozed_until",
]);

/** What a write may send and is passed over: the answer's own, as DRF passes read-only fields over. */
const READ_ONLY = new Set([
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
]);

const MAX_NAME_LENGTH = 255;

export const typeName = (value: unknown): string =>
	value === null
		? "NoneType"
		: Array.isArray(value)
			? "list"
			: typeof value === "object"
				? "dict"
				: typeof value === "number"
					? Number.isInteger(value)
						? "int"
						: "float"
					: typeof value === "boolean"
						? "bool"
						: "str";

const bodyOf = (body: unknown, what: string): Record<string, unknown> => {
	if (!isObject(body)) {
		throw invalid(
			"invalid_value",
			`Invalid data. Expected a dictionary, but got ${typeName(body)}.`,
		);
	}
	for (const key of Object.keys(body)) {
		if (FIELDS.has(key) || READ_ONLY.has(key)) continue;
		throw invalid(
			"unknown_field",
			key === "subscribed_users"
				? "an alert has no `subscribed_users`: there are no users here, and an alert's owners hear of it through its destinations, email among them (`POST /v0/alerts/{id}/destinations`)"
				: `${what} does not take \`${key}\``,
			key,
		);
	}
	return body;
};

/** A saved insight's id: a whole number, or its digits. */
function insightIdOf(value: unknown): number {
	if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
	if (typeof value === "string" && /^[1-9][0-9]{0,14}$/.test(value.trim()))
		return Number(value.trim());
	if (typeof value === "string" || typeof value === "number") {
		throw invalid(
			"does_not_exist",
			`Invalid pk "${String(value)}" - object does not exist.`,
			"insight",
		);
	}
	throw invalid(
		"incorrect_type",
		`Incorrect type. Expected pk value, received ${typeName(value)}.`,
		"insight",
	);
}

export function nameOf(value: unknown, attr: string): string {
	if (value === null) throw invalid("invalid_value", "This field may not be null.", attr);
	if (typeof value !== "string" && typeof value !== "number")
		throw invalid("invalid_value", "Not a valid string.", attr);
	const text = String(value).trim();
	if (text.length > MAX_NAME_LENGTH) {
		throw invalid(
			"invalid_value",
			`Ensure this field has no more than ${MAX_NAME_LENGTH} characters.`,
			attr,
		);
	}
	return text;
}

export function booleanOf(value: unknown, attr: string, nullable = false): boolean | null {
	if (value === null && nullable) return null;
	if (value === null) throw invalid("invalid_value", "This field may not be null.", attr);
	if (typeof value !== "boolean") throw invalid("invalid_value", "Must be a valid boolean.", attr);
	return value;
}

/** The threshold, PostHog's `ThresholdSerializer` and `Threshold.clean()`: a name, and its configuration's bounds in order. */
function thresholdOf(value: unknown, partial: boolean): ThresholdInput {
	if (value === null) throw invalid("invalid_value", "This field may not be null.", "threshold");
	if (!isObject(value)) {
		throw invalid(
			"invalid_value",
			`Invalid data. Expected a dictionary, but got ${typeName(value)}.`,
			"threshold",
		);
	}
	for (const key of Object.keys(value)) {
		if (key === "name" || key === "configuration" || key === "id" || key === "created_at") continue;
		throw invalid("unknown_field", `a threshold does not take \`${key}\``, `threshold.${key}`);
	}
	const threshold: ThresholdInput = {};
	if (value.name !== undefined) threshold.name = nameOf(value.name, "threshold.name");
	if (value.configuration === undefined) {
		if (!partial)
			throw invalid("missing_field", "This field is required.", "threshold.configuration");
		return threshold;
	}
	const configuration = value.configuration;
	if (!isObject(configuration) || !thresholdShape(configuration)) {
		throw invalid(
			"invalid_value",
			"Invalid threshold configuration: `type` must be `absolute` or `percentage`, and `bounds`, where given, an object of numbers `lower` and `upper`.",
			"threshold.configuration",
		);
	}
	const bounds = configuration.bounds as { lower?: number | null; upper?: number | null } | null;
	if (bounds && typeof bounds.lower === "number" && typeof bounds.upper === "number") {
		if (bounds.lower > bounds.upper)
			throw invalid(
				"invalid_value",
				"Lower threshold must be less than upper threshold",
				"threshold",
			);
	}
	threshold.configuration = configuration;
	return threshold;
}

/** PostHog's `InsightThreshold`, as pydantic reads it from JSON: no other fields. */
function thresholdShape(configuration: Record<string, unknown>): boolean {
	if (configuration.type !== "absolute" && configuration.type !== "percentage") return false;
	if (Object.keys(configuration).some((key) => key !== "type" && key !== "bounds")) return false;
	const bounds = configuration.bounds;
	if (bounds === undefined || bounds === null) return true;
	if (!isObject(bounds)) return false;
	return Object.entries(bounds).every(
		([key, bound]) =>
			(key === "lower" || key === "upper") &&
			(bound === null || (typeof bound === "number" && Number.isFinite(bound))),
	);
}

function detectorOf(value: unknown): Record<string, unknown> | null {
	if (value === null) return null;
	try {
		return validateDetectorConfig(value) as unknown as Record<string, unknown>;
	} catch (error) {
		if (error instanceof AlertConfigError)
			throw invalid("invalid_value", error.message, "detector_config");
		throw error;
	}
}

function intervalOf(value: unknown): string {
	if (value === null)
		throw invalid("invalid_value", "This field may not be null.", "calculation_interval");
	if (!isAlertCalculationInterval(value)) {
		throw invalid(
			"invalid_choice",
			`"${typeof value === "string" ? value : JSON.stringify(value)}" is not a valid choice.`,
			"calculation_interval",
		);
	}
	return value;
}

/** An integer field, DRF's `IntegerField(min_value=0, max_value=100)`. */
function delayOf(value: unknown): number {
	const attr = "evaluation_delay_intervals";
	if (value === null) throw invalid("invalid_value", "This field may not be null.", attr);
	if (typeof value !== "number" || !Number.isInteger(value))
		throw invalid("invalid_value", "A valid integer is required.", attr);
	if (value < 0)
		throw invalid("invalid_value", "Ensure this value is greater than or equal to 0.", attr);
	if (value > MAX_EVALUATION_DELAY_INTERVALS) {
		throw invalid(
			"invalid_value",
			`Ensure this value is less than or equal to ${MAX_EVALUATION_DELAY_INTERVALS}.`,
			attr,
		);
	}
	return value;
}

export function restrictionOf(value: unknown): ScheduleRestriction | null {
	try {
		return validateAndNormalizeScheduleRestriction(value);
	} catch (error) {
		if (error instanceof AlertConfigError)
			throw invalid("invalid_value", "Invalid schedule restriction.", "schedule_restriction");
		throw error;
	}
}

function startTimeOf(value: unknown): string | null {
	try {
		return validateAndNormalizeScheduleStartTime(value);
	} catch (error) {
		if (error instanceof AlertConfigError)
			throw invalid("invalid_value", "Invalid schedule start time.", "schedule_start_time");
		throw error;
	}
}

/** `snoozed_until`: a time from now, or an instant; null ends a snooze. */
export function snoozeOf(value: unknown, now: number): number | null {
	if (value === null) return null;
	if (typeof value !== "string") {
		throw invalid(
			"invalid_value",
			"snoozed_until has to be passed in string format",
			"snoozed_until",
		);
	}
	const until = snoozedUntil(value, now);
	if (until === null)
		throw invalid("invalid_value", `\`snoozed_until\` must be ${SNOOZE_FORMS}`, "snoozed_until");
	return until;
}

/** A new alert's request read: its fields, and the insight it watches. */
export interface AlertRequest {
	input: Omit<NewAlert, "by" | "now">;
}

/** `POST /v0/alerts`' body, read: every field PostHog's serializer reads, its defaults filled. */
export function readNewAlert(raw: unknown, now: number): AlertRequest {
	const body = bodyOf(raw, "an alert");
	if (body.insight === undefined)
		throw invalid("missing_field", "This field is required.", "insight");
	if (body.threshold === undefined)
		throw invalid("missing_field", "This field is required.", "threshold");
	return {
		input: {
			insight: insightIdOf(body.insight),
			name: body.name === undefined ? "" : nameOf(body.name, "name"),
			enabled: body.enabled === undefined ? true : (booleanOf(body.enabled, "enabled") as boolean),
			condition: body.condition ?? null,
			config: body.config ?? null,
			threshold: thresholdOf(body.threshold, false),
			detector_config: body.detector_config === undefined ? null : detectorOf(body.detector_config),
			calculation_interval:
				body.calculation_interval === undefined ? "daily" : intervalOf(body.calculation_interval),
			evaluation_delay_intervals:
				body.evaluation_delay_intervals === undefined
					? 0
					: delayOf(body.evaluation_delay_intervals),
			skip_weekend:
				body.skip_weekend === undefined
					? false
					: booleanOf(body.skip_weekend, "skip_weekend", true),
			schedule_restriction:
				body.schedule_restriction === undefined ? null : restrictionOf(body.schedule_restriction),
			schedule_start_time:
				body.schedule_start_time === undefined ? null : startTimeOf(body.schedule_start_time),
			snoozed_until: body.snoozed_until === undefined ? null : snoozeOf(body.snoozed_until, now),
		},
	};
}

/** `PATCH /v0/alerts/{id}`' body, read: only the fields it sends. */
export function readAlertChange(raw: unknown, now: number): Omit<AlertChange, "by" | "now"> {
	const body = bodyOf(raw, "a change to an alert");
	const change: Omit<AlertChange, "by" | "now"> = {};
	if (body.insight !== undefined) change.insight = insightIdOf(body.insight);
	if (body.name !== undefined) change.name = nameOf(body.name, "name");
	if (body.enabled !== undefined) change.enabled = booleanOf(body.enabled, "enabled") as boolean;
	if (body.condition !== undefined) change.condition = body.condition;
	if (body.config !== undefined) change.config = body.config;
	if (body.threshold !== undefined) change.threshold = thresholdOf(body.threshold, true);
	if (body.detector_config !== undefined) change.detector_config = detectorOf(body.detector_config);
	if (body.calculation_interval !== undefined)
		change.calculation_interval = intervalOf(body.calculation_interval);
	if (body.evaluation_delay_intervals !== undefined)
		change.evaluation_delay_intervals = delayOf(body.evaluation_delay_intervals);
	if (body.skip_weekend !== undefined)
		change.skip_weekend = booleanOf(body.skip_weekend, "skip_weekend", true);
	if (body.schedule_restriction !== undefined)
		change.schedule_restriction = restrictionOf(body.schedule_restriction);
	if (body.schedule_start_time !== undefined)
		change.schedule_start_time = startTimeOf(body.schedule_start_time);
	if (body.snoozed_until !== undefined) change.snoozed_until = snoozeOf(body.snoozed_until, now);
	return change;
}

/** The insight a write names, for the scope its question needs: the alert's own where it names none. */
export async function questionOfWrite(
	library: LibraryClient,
	insightId: number | undefined,
	alertId?: string,
): Promise<Record<string, unknown> | null> {
	let id = insightId;
	if (id === undefined && alertId !== undefined)
		id = (await library.alert(alertId))?.alert.insight_id;
	if (id === undefined) return null;
	return (await library.insight(String(id), true))?.question ?? null;
}

const viewOf = (outcome: AlertOutcome | null, id?: string): AlertView => {
	if (!outcome) throw noAlert(id ?? "");
	if ("refused" in outcome) throw refused(outcome.refused);
	return outcome.alert;
};

/**
 * PostHog's `validate_alert_insight_query`: the insight's question must still
 * read as `/v0/query` reads it, or no check could ask it. None to read, where
 * there is no such insight: the object refuses that.
 */
function runs(question: Record<string, unknown> | null): void {
	// SQL was read as `/v0/sql` reads it when it was saved; a check it refuses disables its alert.
	if (!question || question.kind === "sql") return;
	const { v: _version, ...asked } = currentQuestion(question);
	try {
		readQuestion(asked);
	} catch (error) {
		if (error instanceof ApiError)
			throw invalid("invalid_value", `Alert's insight can't run: ${error.body.detail}`);
		throw error;
	}
}

/** `POST /v0/alerts`: an alert made. */
export async function createAlert(
	library: LibraryClient,
	request: AlertRequest,
	writer: Writer,
	options: { dry?: boolean; caps?: AgentAlertCaps } = {},
): Promise<AlertView> {
	runs(await questionOfWrite(library, request.input.insight));
	return viewOf(
		capped(
			await library.createAlert({
				...request.input,
				...writer,
				...(options.dry ? { dry: true } : {}),
				...(options.caps ? { agent_caps: options.caps } : {}),
			}),
			options.caps,
			writer.now,
		),
	);
}

/**
 * Agents' own limits refused by the library object (§5.29), as the agent
 * policy refuses: with the credential's template, a wait where it has one,
 * and never asked of a person (`agentpolicy.ts`).
 */
export function capped<O extends AlertOutcome | { refused: AlertRefusal } | object>(
	outcome: O | null,
	caps: AgentAlertCaps | undefined,
	now: number,
): O | null {
	if (!caps || !outcome || !("refused" in outcome)) return outcome;
	const policy = alertCapRefusal(outcome.refused.code, caps, outcome.refused.retry_at);
	if (policy) throw new PolicyRefusal(policy, now);
	return outcome;
}

/**
 * `PATCH /v0/alerts/{id}`: an alert changed, checked again whole against its
 * insight, as PostHog's `update` checks it; one the token may not see is not
 * there.
 */
export async function updateAlert(
	library: LibraryClient,
	id: string,
	change: Omit<AlertChange, "by" | "now">,
	writer: Writer,
	holds: (scope: Scope) => boolean,
	options: { dry?: boolean; caps?: AgentAlertCaps } = {},
): Promise<AlertView> {
	const view = await visibleAlert(library, id, holds);
	runs(
		change.insight === undefined
			? view.insight.question
			: await questionOfWrite(library, change.insight),
	);
	return viewOf(
		capped(
			await library.updateAlert(id, {
				...change,
				...writer,
				...(options.dry ? { dry: true } : {}),
				...(options.caps ? { agent_caps: options.caps } : {}),
			}),
			options.caps,
			writer.now,
		),
		id,
	);
}

/** An alert the token may see, or 404: its question's scope held. */
/** What seeing a live alert needs besides `alert:read`: counting events (§5.29). */
export const LIVE_ALERT_SCOPE: Scope = "query:read";

/**
 * The alert by this id, either kind, as its destinations and test delivery
 * see it: its name, and the notices its destinations may hear. A live alert
 * needs `LIVE_ALERT_SCOPE`; an insight alert, its question's scope.
 */
async function noticedAlert(library: LibraryClient, id: string, holds: (scope: Scope) => boolean) {
	const live = await library.liveAlert(id);
	if (live) {
		if (!holds(LIVE_ALERT_SCOPE)) throw noAlert(id);
		return {
			id,
			name: live.alert.name,
			notices: LIVE_ALERT_NOTICES,
			live: live.alert,
			insight: null,
		};
	}
	const view = await visibleAlert(library, id, holds);
	return { id, name: view.alert.name, notices: INSIGHT_ALERT_NOTICES, live: null, insight: view };
}

async function visibleAlert(
	library: LibraryClient,
	id: string,
	holds: (scope: Scope) => boolean,
	query?: ChecksQuery,
): Promise<AlertView> {
	const view = await library.alert(id, query);
	if (!view || !holds(savedQuestionScope(view.insight.question))) throw noAlert(id);
	return view;
}

// ---------------------------------------------------------------------------
// Reading alerts.

const LIST_PARAMS = [
	"search",
	"created_by",
	"insight_id",
	"insight_tag",
	"has_detector",
	// Each alert's own destinations' kinds, where asked (§5.29): read in `api.ts`.
	"destinations",
];

/**
 * `GET /v0/alerts`, PostHog's list: newest first; by `insight_id`,
 * `insight_tag`, `has_detector` and `created_by` (a token's id); with
 * `search`, PostHog's trigram search of the name, best first, only the exact
 * matches where there are any. `{"alerts": […]}`, unpaged: a project has 200
 * at most. Each alert's checks are those that flagged points, for a chart.
 */
export async function listAlerts(
	library: LibraryClient,
	url: URL,
	holds: (scope: Scope) => boolean,
	others?: (filter: AlertFilter) => Promise<ListedAlert[]>,
) {
	const params = readParams(url, LIST_PARAMS);
	const term = searchTerm(params.get("search"));
	const filter: AlertFilter = {};
	const insightId = one(params, "insight_id", 16);
	if (insightId !== undefined) {
		if (!/^[0-9]{1,15}$/.test(insightId))
			throw invalid(
				"invalid_value",
				"`insight_id` is an insight's id, a whole number",
				"insight_id",
			);
		filter.insight_id = Number(insightId);
	}
	const tag = one(params, "insight_tag", 255);
	if (tag !== undefined) filter.insight_tag = tag.trim().toLowerCase();
	const detector = booleanParam(params, "has_detector");
	if (detector !== undefined) filter.has_detector = detector;
	const createdBy = one(params, "created_by", 200);
	if (createdBy !== undefined) filter.created_by = createdBy;
	const visible: ListedAlert[] = (await library.listAlerts(filter))
		.filter((view) => holds(savedQuestionScope(view.insight.question)))
		.map((view) => ({ alert: view.alert, json: (match) => alertJson(view, match) }));
	// Another kind's, a live alert's, where the filter can name one (§5.29).
	if (others) {
		visible.push(...(await others(filter)));
		visible.sort(newestFirst);
	}
	if (term === null) return { alerts: visible.map((row) => row.json()) };
	const found = fieldSearch(
		visible,
		term,
		(row) => ({ fields: [nameField(row.alert.name)] }),
		newestFirst,
	);
	return { alerts: found.map(({ row, match }) => row.json(match)) };
}

/** A listed alert, of either kind: what it is sorted and searched by, and its answer. */
export interface ListedAlert {
	alert: { id: string; name: string; created_at: number };
	json: (match?: Searched<unknown>["match"]) => Record<string, unknown>;
}

const newestFirst = (a: ListedAlert, b: ListedAlert) =>
	b.alert.created_at - a.alert.created_at || (a.alert.id < b.alert.id ? 1 : -1);

/** PostHog's `int(raw)`: whitespace around a sign and digits; null where Python raises. */
const pythonInt = (raw: string): number | null =>
	/^\s*[+-]?[0-9]+\s*$/.test(raw) ? Number.parseInt(raw.trim(), 10) : null;

/**
 * An instant a check's date parameter names, as PostHog's
 * `relative_date_parse(value, UTC)` reads it: `-24h`, `-7d` — now less that
 * much, to the millisecond — or an instant with an offset.
 */
function checksInstant(value: string, now: number, attr: string): number {
	const relative = /^-?([0-9]{1,6})([hdwmqy])$/.exec(value.trim());
	if (relative) {
		const n = Number(relative[1]);
		const unit = relative[2] as string;
		if (unit === "h") return now - n * 3_600_000;
		if (unit === "d") return UTC.add(now, "day", -n);
		if (unit === "w") return UTC.add(now, "week", -n);
		if (unit === "m") return UTC.add(now, "month", -n);
		if (unit === "q") return UTC.add(now, "month", -3 * n);
		return UTC.add(now, "year", -n);
	}
	if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/i.test(value)) {
		const at = Date.parse(value);
		if (!Number.isNaN(at)) return at;
	}
	throw invalid(
		"invalid_value",
		`\`${attr}\` must be a relative date such as \`-24h\` or \`-7d\`, or an ISO 8601 date-time with an offset`,
		attr,
	);
}

/**
 * `GET /v0/alerts/{id}`: one alert with its checks, PostHog's `retrieve`:
 * newest first, 5 unless `checks_limit` (500 at most, and the default with a
 * date), `checks_offset` skipping the newest, `checks_date_from` and
 * `checks_date_to` (`-24h`, `-7d`; checks are kept 14 days), and
 * `checks_total`, how many the dates select.
 */
export async function alertAt(
	library: LibraryClient,
	id: string,
	url: URL,
	now: number,
	holds: (scope: Scope) => boolean,
) {
	const params = readParams(url, [
		"checks_date_from",
		"checks_date_to",
		"checks_limit",
		"checks_offset",
	]);
	const from = params.get("checks_date_from") || null;
	const to = params.get("checks_date_to") || null;
	const rawLimit = params.get("checks_limit");
	let limit = from || to ? CHECKS_MAX_LIMIT : CHECKS_DEFAULT_LIMIT;
	if (rawLimit !== null) {
		const n = pythonInt(rawLimit);
		limit = n === null ? CHECKS_DEFAULT_LIMIT : Math.max(1, Math.min(n, CHECKS_MAX_LIMIT));
	}
	const rawOffset = params.get("checks_offset");
	const offsetGiven = rawOffset === null ? null : pythonInt(rawOffset);
	const query: ChecksQuery = {
		limit,
		offset: offsetGiven === null ? 0 : Math.max(0, offsetGiven),
		...(from ? { from: checksInstant(from, now, "checks_date_from") } : {}),
		...(to ? { to: checksInstant(to, now, "checks_date_to") } : {}),
	};
	return alertJson(await visibleAlert(library, id, holds, query));
}

// ---------------------------------------------------------------------------
// Deleting, and what goes with an alert.

/**
 * The internal destinations naming these alerts soft-deleted, as PostHog's
 * `pre_delete` receiver deletes them (`activity_logging.py`): disabled and
 * deleted, kept. How many.
 */
export async function sweepAlertDestinations(
	flags: FlagStore | undefined,
	alertIds: readonly string[],
	now: number,
): Promise<number> {
	if (!flags || alertIds.length === 0) return 0;
	const functions = await flags.listHogFunctions();
	let swept = 0;
	for (const alertId of new Set(alertIds)) {
		for (const fn of alertDestinations(functions, alertId) as StoredHogFunction[]) {
			if (fn.deleted) continue;
			await flags.putHogFunction({
				...fn,
				enabled: false,
				deleted: true,
				updated_at: now,
			} as unknown as Parameters<FlagStore["putHogFunction"]>[0]);
			swept++;
		}
	}
	return swept;
}

/** `DELETE /v0/alerts/{id}`: the alert and its checks, and the destinations naming it. How many destinations went. */
export async function deleteAlert(
	library: LibraryClient,
	flags: FlagStore | undefined,
	id: string,
	now: number,
	holds: (scope: Scope) => boolean,
): Promise<number> {
	await visibleAlert(library, id, holds);
	if (!(await library.deleteAlert(id))) throw noAlert(id);
	return sweepAlertDestinations(flags, [id], now);
}

/**
 * An insight's change, and its alerts' destinations after it: those the
 * change took with it — deleted with the insight, or with a question no
 * alert can watch — have theirs soft-deleted, as PostHog's insight
 * serializer deletes an insight's alerts. How many destinations went.
 */
export async function withAlertsSwept<T>(
	library: LibraryClient,
	flags: FlagStore | undefined,
	ref: string,
	now: number,
	change: () => Promise<T>,
): Promise<{ changed: T; swept: number }> {
	const insight = await library.insight(ref, true);
	const before = insight ? await library.alertIdsOnInsight(insight.id) : [];
	const changed = await change();
	if (before.length === 0 || !insight) return { changed, swept: 0 };
	const after = new Set(await library.alertIdsOnInsight(insight.id));
	const gone = before.filter((id) => !after.has(id));
	return { changed, swept: await sweepAlertDestinations(flags, gone, now) };
}

// ---------------------------------------------------------------------------
// Test delivery.

/** Real test sends share the project's rolling minute, across alerts and error channels. */
export async function admitTestDelivery(library: LibraryClient, now: number) {
	const admitted = await library.admitAlertTestDelivery(now);
	if ("retryAt" in admitted) {
		const seconds = Math.max(1, Math.ceil((admitted.retryAt - now) / 1000));
		throw new ApiError(
			429,
			{
				type: "throttled_error",
				code: "throttled",
				detail: `Request was throttled. Expected available in ${seconds} seconds.`,
			},
			{ "retry-after": String(seconds) },
		);
	}
}

/**
 * `POST /v0/alerts/{id}/test-delivery`, PostHog's `test_delivery`: the
 * alert's `$insight_alert_firing`, its breach a test's and its name marked,
 * handed to every active destination naming the alert; nothing about the
 * alert changes, and no check is written. 409 with no active destination;
 * 503 where none took it; ten a minute a project.
 */
export async function testAlertDelivery(
	library: LibraryClient,
	flags: FlagStore | undefined,
	deps: AlertsDeps | undefined,
	id: string,
	project: string,
	now: number,
	holds: (scope: Scope) => boolean,
) {
	const noticed = await noticedAlert(library, id, holds);
	await admitTestDelivery(library, now);
	const firing = noticed.notices[0]?.event_id as string;
	const active = activeAlertDestinations(flags ? await flags.listHogFunctions() : [], id, [firing]);
	if (active.length === 0) throw conflict("Add an active destination before sending a test.");
	let event: InternalEvent;
	if (noticed.live) {
		// A live alert's firing, as its notices say it, its message a test's (§5.29).
		const live = noticed.live;
		event = {
			event: LIVE_ALERT_FIRING,
			properties: {
				alert_id: live.id,
				alert_name: `[TEST] ${live.name}`,
				watched_event: live.event,
				condition_kind: live.condition.kind,
				condition: conditionText(live.event, live.condition),
				state: "firing",
				message: TEST_BREACH,
				is_test: true,
				provisional: true,
			},
		};
	} else {
		const { alert, insight } = noticed.insight;
		event = {
			event: INSIGHT_ALERT_FIRING_EVENT,
			properties: firingEventProperties(
				{
					alert: {
						id: alert.id,
						name: alert.name,
						state: alert.state,
						last_checked_at: alert.last_checked_at,
						detector_config: alert.detector_config as { type?: string; operator?: string } | null,
					},
					projectName: project,
					insight: { name: insight.name, short_id: insight.short_id },
				},
				{ breaches: TEST_BREACH, is_test: true, alert_name: `[TEST] ${alert.name}` },
			),
		};
	}
	let taken: InternalEventTarget[] = [];
	try {
		if (deps?.emit) taken = await deps.emit(project, event);
	} catch (error) {
		console.error("alert test delivery not sent", error instanceof Error ? error.message : "error");
	}
	if (taken.length === 0) {
		throw new ApiError(503, {
			type: "server_error",
			code: "unavailable",
			detail: "Unable to start the test delivery. Check the configured channels and try again.",
		});
	}
	return {
		destination_count: active.length,
		email_recipient_count: 0,
		failed_delivery_channels: [] as string[],
	};
}

// ---------------------------------------------------------------------------
// Simulation.

const SIMULATE_FIELDS = new Set([
	"insight",
	"detector_config",
	"series_index",
	"date_from",
	"config",
	"evaluation_delay_intervals",
]);

/** A simulation asked, read: its insight's question and the detector's settings. */
export interface SimulationRequest {
	insight: { id: number; short_id: string; question: Record<string, unknown> };
	detectorConfig: DetectorConfig;
	seriesIndex: number;
	dateFrom: string | null;
	delay: number;
	/** An SQL insight's `HogQLAlertConfig`: its column and its rows' direction. */
	config?: unknown;
}

/** `POST /v0/alerts/simulate`' body, read: the insight by id or short id, the detector checked as a save checks it. */
export async function readSimulation(
	library: LibraryClient,
	raw: unknown,
): Promise<SimulationRequest> {
	if (!isObject(raw)) {
		throw invalid(
			"invalid_value",
			`Invalid data. Expected a dictionary, but got ${typeName(raw)}.`,
		);
	}
	for (const key of Object.keys(raw)) {
		if (!SIMULATE_FIELDS.has(key))
			throw invalid("unknown_field", `a simulation does not take \`${key}\``, key);
	}
	if (raw.insight === undefined || raw.insight === null)
		throw invalid("missing_field", "This field is required.", "insight");
	if (typeof raw.insight !== "string" && typeof raw.insight !== "number") {
		throw invalid(
			"incorrect_type",
			`Incorrect type. Expected pk value, received ${typeName(raw.insight)}.`,
			"insight",
		);
	}
	const ref = String(raw.insight).trim();
	const insight = ref === "" ? null : await library.insight(ref);
	if (!insight) {
		throw invalid("does_not_exist", `Invalid pk "${ref}" - object does not exist.`, "insight");
	}
	let detectorConfig = DEFAULT_SIMULATION_DETECTOR;
	if (raw.detector_config === null)
		throw invalid("invalid_value", "This field may not be null.", "detector_config");
	if (raw.detector_config !== undefined)
		detectorConfig = detectorOf(raw.detector_config) as unknown as DetectorConfig;
	let seriesIndex = 0;
	if (raw.series_index !== undefined) {
		if (typeof raw.series_index !== "number" || !Number.isInteger(raw.series_index))
			throw invalid("invalid_value", "A valid integer is required.", "series_index");
		seriesIndex = raw.series_index;
	}
	if (raw.date_from !== undefined && raw.date_from !== null && typeof raw.date_from !== "string")
		throw invalid("invalid_value", "Not a valid string.", "date_from");
	const delay =
		raw.evaluation_delay_intervals === undefined ? 0 : delayOf(raw.evaluation_delay_intervals);
	// The gate a save has, then the delay against the insight, as PostHog's serializer checks them.
	const facts = insightFacts(insight.question);
	if (!facts) throw invalid("invalid_value", ALERTS_NOT_SUPPORTED, "insight");
	try {
		validateEvaluationDelay(facts, null, delay);
	} catch (error) {
		if (error instanceof AlertConfigError)
			throw invalid("invalid_value", error.message, "evaluation_delay_intervals");
		throw error;
	}
	return {
		insight: { id: insight.id, short_id: insight.short_id, question: insight.question },
		detectorConfig,
		seriesIndex,
		dateFrom: typeof raw.date_from === "string" && raw.date_from !== "" ? raw.date_from : null,
		delay,
		...(raw.config === undefined || raw.config === null ? {} : { config: raw.config }),
	};
}

/**
 * `POST /v0/alerts/simulate`, PostHog's `simulate`: a detector over an
 * insight's history, every point scored, nothing recorded. Its question is
 * asked as `/v0/query` asks it, and refused as that refuses it; PostHog's
 * refusals are 400s with their message, any other failure "Simulation
 * failed: unable to compute results for this insight."
 */
export async function simulateAlert(
	request: SimulationRequest,
	ask: AskQuestion,
	clock: { now: number; zone: string; weekStart: WeekStart },
	askSql?: AskSql,
): Promise<DetectorSimulation> {
	try {
		return await simulateDetectorOnInsight(
			{
				insight: { id: request.insight.id, question: request.insight.question },
				detectorConfig: request.detectorConfig,
				seriesIndex: request.seriesIndex,
				dateFrom: request.dateFrom,
				delay: request.delay,
				...(request.config === undefined ? {} : { config: request.config }),
				clock: { now: clock.now, weekStart: clock.weekStart, zone: Zone.of(clock.zone) },
			},
			ask,
			askSql,
		);
	} catch (error) {
		if (error instanceof ApiError) throw error;
		if (
			error instanceof AlertConfigError ||
			error instanceof AlertExtractionError ||
			error instanceof DelayedEvaluationUnavailable ||
			error instanceof RangeError
		) {
			throw invalid("invalid_value", error.message);
		}
		console.error("alert simulation failed", error instanceof Error ? error.message : "error");
		throw invalid(
			"invalid_value",
			"Simulation failed: unable to compute results for this insight.",
		);
	}
}

// ---------------------------------------------------------------------------
// The alert's own destinations (`alertdestinations.ts`).

/** PostHog's `MAX_DESTINATIONS_PER_ALERT`: active destinations an alert may have. */
export const MAX_DESTINATIONS_PER_ALERT = 5;

/** The kinds an insight alert's destination may be: Slack (an incoming webhook's here), and Plovent's four. */
const ALERT_DESTINATION_KINDS = ["slack", "webhook", "teams", "discord", "email"] as const;

/**
 * The events an alert's destinations hear: an insight alert's firing, and for
 * email its failures too; a live alert's firing and resolving, and for email
 * its stopping too.
 */
const ALERT_EVENTS: ReadonlySet<string> = new Set(
	[...INSIGHT_ALERT_NOTICES, ...LIVE_ALERT_NOTICES].map((spec) => spec.event_id),
);

/**
 * The alert's own destinations, PostHog's `owned_alert_destinations_qs`:
 * internal destinations, on or off, not deleted, from an alert
 * destination's template, naming the alert and one of its events; oldest
 * first.
 */
function ownedAlertDestinations(functions: readonly unknown[], alertId: string) {
	return alertDestinations(functions, alertId)
		.filter(
			(fn) =>
				fn.template_id !== null &&
				ALERT_DESTINATION_TYPES[fn.template_id] !== undefined &&
				(fn.filters.events ?? []).some(
					(event) => isObject(event) && ALERT_EVENTS.has(String(event.id)),
				),
		)
		.sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** What an alert's destinations are written with: the flags object and the destinations' deps. */
export interface AlertDestinationsContext {
	library: LibraryClient;
	flags?: FlagStore | undefined;
	destinations?: DestinationsDeps | undefined;
	by: string;
	now: number;
	holds: (scope: Scope) => boolean;
	/** Called once a destination is checked, before it is made: a limited credential's is asked of a person (§5.25). */
	review?: () => void;
}

function destinationsOf(c: AlertDestinationsContext) {
	if (!c.flags || !c.destinations) {
		throw notConfigured(
			"an alert's destinations need the FLAGS and DESTINATIONS Durable Objects, which this deployment has not bound",
		);
	}
	return { flags: c.flags, deps: c.destinations };
}

function destinationBodyOf(raw: unknown, what: string, fields: ReadonlySet<string>) {
	if (!isObject(raw)) {
		throw invalid(
			"invalid_value",
			`Invalid data. Expected a dictionary, but got ${typeName(raw)}.`,
		);
	}
	for (const key of Object.keys(raw)) {
		if (!fields.has(key)) throw invalid("unknown_field", `${what} does not take \`${key}\``, key);
	}
	return raw;
}

/** A group's health, its functions' worst: off before disabled before degraded before healthy. */
function groupStatus(
	ids: readonly string[],
	owned: ReadonlyMap<string, StoredHogFunction>,
	statuses: ReadonlyMap<string, { state: number }>,
): "healthy" | "degraded" | "disabled" | "off" {
	const fns = ids.map((id) => owned.get(id)).filter((fn) => fn !== undefined);
	if (fns.some((fn) => !fn.enabled)) return "off";
	const states = fns.map((fn) => statuses.get(fn.id)?.state ?? WatcherState.healthy);
	if (
		states.some(
			(state) => state === WatcherState.disabled || state === WatcherState.forcefully_disabled,
		)
	)
		return "disabled";
	if (
		states.some(
			(state) => state === WatcherState.degraded || state === WatcherState.forcefully_degraded,
		)
	)
		return "degraded";
	return "healthy";
}

/**
 * A list's alerts, each with `destination_types`: the kinds of its own
 * destinations that are on, in the order they were made, each once. Where
 * a destination sends is not said here, only its kind.
 */
export function withDestinationTypes(
	listed: { alerts: Record<string, unknown>[] },
	functions: readonly unknown[],
) {
	return {
		alerts: listed.alerts.map((alert) => ({
			...alert,
			destination_types: [
				...new Set(
					ownedAlertDestinations(functions, String(alert.id))
						.filter((fn) => fn.enabled)
						.map((fn) => ALERT_DESTINATION_TYPES[fn.template_id as string] as string),
				),
			],
		})),
	};
}

/**
 * `GET /v0/alerts/{id}/destinations`: the alert's own destinations, in the
 * groups `…/destinations/delete` takes whole, in the order they were made:
 * each one's kind, where it sends (a webhook's URL cut to its scheme and
 * host, which carry no secret; a Slack webhook's read from its sealed
 * inputs), whether it is on, and its functions' worst health.
 */
export async function listAlertDestinations(c: AlertDestinationsContext, id: string) {
	await noticedAlert(c.library, id, c.holds);
	const { flags, deps } = destinationsOf(c);
	const owned = ownedAlertDestinations(await flags.listHogFunctions(), id);
	const configs = await openedConfigs(owned, deps.box);
	const channels = await channelIndex(deps, configs);
	for (const [key, config] of configs) {
		const url = config?.webhook_url;
		const channel = typeof url === "string" ? channels.get(url) : undefined;
		if (channel)
			configs.set(key, {
				slack_workspace_id: channel.workspace,
				slack_channel_id: channel.channel,
			});
	}
	const groups = destinationGroups(owned, configs);
	const statuses = await statusesOf(owned, deps.object);
	const byId = new Map(owned.map((fn) => [fn.id, fn]));
	return {
		destinations: groups.map((group) => ({
			...groupJson(group),
			status: groupStatus(group.ids, byId, statuses),
		})),
	};
}

/**
 * `POST /v0/alerts/{id}/destinations`: PostHog's `create_destination`, Slack
 * there, and here a webhook, Slack's, Microsoft Teams' or Discord's incoming
 * webhook, or email. A webhook hears the alert firing, with the template's
 * body, the whole event; Slack, Teams and Discord the alert firing, in
 * PostHog's sub-template's words; email the alert firing, failing and
 * turned off, which PostHog emails an alert's subscribed users. Five active
 * destinations at most, PostHog's limit; one already sending there refused.
 * Slack workspace and channel ids reuse an OAuth grant in this project.
 *
 * PostHog keeps this to Slack because `alert:write` may be granted to an
 * agent while a URL or an address is the caller's to choose; here making
 * one needs `hog_function:write` too, the scope that already sends anywhere.
 */
export async function createAlertDestination(
	c: AlertDestinationsContext,
	id: string,
	raw: unknown,
) {
	const body = destinationBodyOf(
		raw,
		"a destination",
		new Set([...DESTINATION_FIELDS, "slack_code"]),
	);
	// PostHog's serializer's default.
	const kind = body.type === undefined ? "slack" : body.type;
	if (kind === null) throw invalid("invalid_value", "This field may not be null.", "type");
	const text = typeof kind === "string" ? kind : JSON.stringify(kind);
	if (!(ALERT_DESTINATION_KINDS as readonly string[]).includes(text)) {
		throw invalid("invalid_choice", `"${text}" is not a valid choice.`, "type");
	}
	const code = body.slack_code;
	if (
		code !== undefined &&
		(text !== "slack" ||
			typeof code !== "string" ||
			Object.keys(body).some((k) => k !== "type" && k !== "slack_code"))
	)
		throw invalid(
			"invalid_value",
			"A Slack authorization code must be submitted on its own.",
			"slack_code",
		);
	const requested = code === undefined ? destinationRequestOf(body, text) : undefined;
	const view = await noticedAlert(c.library, id, c.holds);
	const { flags, deps } = destinationsOf(c);
	const functions = await flags.listHogFunctions();
	const firing = view.notices[0]?.event_id as string;
	if (activeAlertDestinations(functions, id, [firing]).length >= MAX_DESTINATIONS_PER_ALERT) {
		throw invalid(
			"invalid_value",
			`This alert already has ${MAX_DESTINATIONS_PER_ALERT} destinations. Remove one to add another.`,
		);
	}
	const owned = ownedAlertDestinations(functions, id);
	// Never redeem an expiring OAuth code on a limited credential's behalf.
	const grant = typeof code === "string" ? await installSlack(deps, code) : undefined;
	const target = grant ?? (requested?.type === "slack_app" ? requested : undefined);
	const request = target
		? {
				type: "slack" as const,
				webhook_url: grant?.url ?? (await connectedSlack(deps, functions, target)),
			}
		: requested;
	if (!request || request.type === "slack_app")
		throw invalid("invalid_value", "Missing Slack destination.");
	const template = TEMPLATE_OF[request.type] as string;
	const wanted = keyOf(template, requestConfig(request));
	const configs = await openedConfigs(owned, deps.box);
	const duplicateChannel =
		target &&
		[...(await channelIndex(deps, configs)).values()].some(
			(at) => at.workspace === target.workspace && at.channel === target.channel,
		);
	if (
		duplicateChannel ||
		owned.some((fn) => keyOf(fn.template_id as string, configs.get(fn.id) ?? null) === wanted)
	) {
		throw invalid("invalid_value", "This destination is already configured for this alert.");
	}
	const alert = { id: view.id, name: view.name };
	const properties = [{ key: "alert_id", value: alert.id, operator: "exact", type: "event" }];
	// What a webhook or a chat channel hears: an insight alert's firing; a live alert's firing and
	// resolving. Email hears every notice besides.
	const heard = view.live
		? view.notices.filter((spec) => spec.display_kind !== "errored")
		: view.notices.slice(0, 1);
	const product = view.live ? "Live alert" : "Alert";
	let bodies: Record<string, unknown>[];
	if (request.type === "webhook") {
		// PostHog's sub-template: the webhook template's own body, the whole event.
		const kinds = heard.map((spec) => spec.display_kind).join(", ");
		bodies = [
			{
				type: "internal_destination",
				enabled: true,
				filters: {
					source: "internal-events",
					events: heard.map((spec) => ({ id: spec.event_id, type: "events" })),
					properties,
				},
				name: clipFunctionName(
					`${product} — ${alert.name} (${kinds}) → Webhook ${urlHostname(request.webhook_url)}`,
				),
				description: `Sends ${kinds} notifications for ${product.toLowerCase()} "${alert.name}".`,
				template_id: "template-webhook",
				// Only a required input takes its template's default, and the template's body
				// reads `{person}`, which an internal event has none of.
				inputs: {
					url: { value: request.webhook_url },
					method: { value: "POST" },
					body: { value: { event: "{event}" } },
				},
			},
		];
	} else {
		const notices = request.type === "email" ? view.notices : heard;
		bodies = notices.map((spec) => noticeFunction(spec, request, { name: alert.name, properties }));
	}
	const writer = { by: c.by, now: c.now, newId: () => uuidT(c.now) };
	c.review?.();
	return { hog_function_ids: await writeGroup(bodies, flags, deps, writer) };
}

/**
 * `POST /v0/alerts/{id}/destinations/delete`: PostHog's `delete_destination`,
 * by whole groups, as a logs alert's. How many went.
 */
export async function deleteAlertDestinations(
	c: AlertDestinationsContext,
	id: string,
	raw: unknown,
) {
	const body = destinationBodyOf(raw, "a destination's deletion", new Set(["hog_function_ids"]));
	const ids = deletedIdsOf(body.hog_function_ids);
	await noticedAlert(c.library, id, c.holds);
	const { flags, deps } = destinationsOf(c);
	const owned = ownedAlertDestinations(await flags.listHogFunctions(), id);
	return deleteGroups(flags, owned, ids, c.now, await openedConfigs(owned, deps.box));
}
