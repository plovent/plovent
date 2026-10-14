/**
 * Logs alerts (API.md §5.41): PostHog's logs alerts
 * (`products/logs/backend/presentation/views/alerts_api.py`, their
 * destinations in `products/alerts/backend/logic/destinations.py` and
 * `destination_configs.py`, their checks' queries in
 * `products/logs/backend/temporal/activities.py`, at `019dfc5109`) in this
 * API's shapes. An alert counts the project's log records matching its
 * scope over a window, checked every five minutes against a threshold, fired
 * N of M with cooldown, snooze and quiet hours; kept in the project's
 * library object, checked by its `LOGS_ALERT_CHECKS` Workflow, heard through
 * the project's internal destinations.
 *
 * Read as PostHog's serializer reads it, in its words, the scope in this
 * API's names: `severity_levels`, `service_names` and §5.23's `filters` at
 * the top level, where PostHog has one `filters` object. Lists answer
 * unpaged under their name; simulate takes `from` for `date_from`;
 * `created_by` is a token's id; a write answers what its check would cost.
 */

import type { StoredHogFunction } from "@plovent/destinations";
import { ALERT_DESTINATION_TYPES, alertDestinations } from "@plovent/destinations";
import type { FlagStore } from "@plovent/flags";
import {
	AlertConfigError,
	classifyLogsAlertError,
	type CountRefusal,
	type LibraryClient,
	LOGS_ALERT_CHECK_INTERVAL_MINUTES,
	LOGS_ALERT_EVENT_KINDS,
	LOGS_ALERT_EVENTS,
	LOGS_ALERT_WINDOW_MINUTES,
	type LogsAlertCountRequest,
	type LogsAlertCountResult,
	type LogsAlertEventKind,
	type LogsAlertFields,
	type LogsAlertRefusal,
	type LogsAlertView,
	logsAlertWebhookFunctions,
	MAX_DESTINATION_IDS_PER_DELETE,
	MAX_LOGS_ALERT_EVALUATION_PERIODS,
	MAX_LOGS_SIMULATE_BUCKETS,
	MAX_LOGS_SIMULATE_LOOKBACK_DAYS,
	type NewLogsAlert,
	redactWebhookUrl,
	type ScheduleRestriction,
	simulateLogsAlert,
	type StoredLogsAlert,
	type StoredLogsAlertEvent,
	validateAndNormalizeScheduleRestriction,
} from "@plovent/library";
import {
	logsAlertBuckets,
	logsAlertBucketsQuery,
	logsAlertCounts,
	logsAlertCountsQuery,
	logsAlertLookbackMinutes,
	logsAlertRanges,
	type LogsAlertScope,
	type LogsWindow,
	newestArrival,
	resolveLogsAlertDateTo,
	type TimeWindow,
	UTC,
} from "@plovent/query";
import { uuidT } from "@plovent/schema";
import * as v from "valibot";
import { ApiError, conflict, invalid, notConfigured, notFound } from "./errors.ts";
import { type DestinationsDeps, writeHogFunction } from "./hogfunctions.ts";
import { problemOf } from "./issues.ts";
import { logFiltersOf, logsInstant } from "./logs.ts";
import { LogsAlertScope as ScopeSchema } from "./logsalertschema.ts";
import { one, readParams } from "./params.ts";
import { type Answering, answerAll, buildOf, outcomeMeta, priced, settingOf } from "./question.ts";
import { pageParams } from "./savedinsights.ts";
import type { LogFilterQuestion } from "./schema.ts";
import { iso } from "./time.ts";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const MICROS = 1000;

/** PostHog's `max_bytes_to_read` for a check, 5 GiB: `LOGS_ALERT_MAX_BYTES` unless set. */
export const DEFAULT_LOGS_ALERT_MAX_BYTES = 5 * 1024 ** 3;

/** A day of checks, one every five minutes: what a write's estimate multiplies. */
const CHECKS_A_DAY = (24 * 60) / LOGS_ALERT_CHECK_INTERVAL_MINUTES;

/** `LOGS_ALERT_MAX_BYTES`, or PostHog's 5 GiB. */
export function logsAlertMaxBytes(value: string | number | undefined): number {
	const n = Number(value ?? DEFAULT_LOGS_ALERT_MAX_BYTES);
	return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_LOGS_ALERT_MAX_BYTES;
}

/** What a logs alert route is answered with: the project's objects, who asks, and when. */
export interface LogsAlertsContext {
	library: LibraryClient;
	/** The project's flags object, where an alert's destinations are kept. Without it, an alert has none. */
	flags?: FlagStore | undefined;
	/** What a destination's functions are written with. Without it, none can be made. */
	destinations?: DestinationsDeps | undefined;
	by: string;
	now: number;
	/** The most one check may read: `LOGS_ALERT_MAX_BYTES`. */
	maxBytes: number;
	/** The project's questions, unmetered: what a write's check is priced with. Absent: not priced. */
	pricing?: Answering | undefined;
}

export const noLogsAlert = (id: string) => notFound(`there is no logs alert with the id ${id}`);

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const typeName = (value: unknown): string =>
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

/** A list as Python prints one: what PostHog's messages show. */
const pythonList = (items: readonly (string | number)[]) =>
	`[${items.map((item) => (typeof item === "string" ? `'${item}'` : String(item))).join(", ")}]`;

/** A refusal from the object, as this API answers it. */
function refusedBy(refusal: LogsAlertRefusal): ApiError {
	if (refusal.status === 404) return notFound(refusal.detail);
	if (refusal.status === 409) return conflict(refusal.detail);
	return invalid(refusal.code, refusal.detail, refusal.attr);
}

// ---------------------------------------------------------------------------
// Fields, as DRF reads them.

const notNull = (value: unknown, attr: string) => {
	if (value === null) throw invalid("invalid_value", "This field may not be null.", attr);
};

/** DRF's `IntegerField`: a whole number, or its digits, within its bounds. */
function integerOf(value: unknown, attr: string, min?: number, max?: number): number {
	notNull(value, attr);
	let n = Number.NaN;
	if (typeof value === "number") n = value;
	else if (typeof value === "string") {
		const digits = value.replace(/\.0*\s*$/, "");
		if (/^\s*[+-]?\d+\s*$/.test(digits)) n = Number(digits);
	}
	if (!Number.isSafeInteger(n))
		throw invalid("invalid_value", "A valid integer is required.", attr);
	if (min !== undefined && n < min) {
		throw invalid("invalid_value", `Ensure this value is greater than or equal to ${min}.`, attr);
	}
	if (max !== undefined && n > max) {
		throw invalid("invalid_value", `Ensure this value is less than or equal to ${max}.`, attr);
	}
	return n;
}

/** DRF's `ChoiceField`. */
function choiceOf<T extends string>(value: unknown, attr: string, choices: readonly T[]): T {
	notNull(value, attr);
	const text = typeof value === "string" ? value : JSON.stringify(value);
	if (!(choices as readonly string[]).includes(text)) {
		throw invalid("invalid_choice", `"${text}" is not a valid choice.`, attr);
	}
	return text as T;
}

/** DRF's `CharField(max_length=255, allow_blank=True)`, trimmed. */
function nameOf(value: unknown): string {
	notNull(value, "name");
	if (typeof value !== "string" && typeof value !== "number") {
		throw invalid("invalid_value", "Not a valid string.", "name");
	}
	const text = String(value).trim();
	if (text.length > 255) {
		throw invalid("invalid_value", "Ensure this field has no more than 255 characters.", "name");
	}
	return text;
}

function booleanOf(value: unknown, attr: string): boolean {
	notNull(value, attr);
	if (typeof value !== "boolean") throw invalid("invalid_value", "Must be a valid boolean.", attr);
	return value;
}

const DATETIME =
	/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,6})\d*)?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/i;
const DATETIME_FORMATS =
	"Datetime has wrong format. Use one of these formats instead: YYYY-MM-DDThh:mm[:ss[.uuuuuu]][+HH:MM|-HH:MM|Z].";

/** DRF's `DateTimeField`: ISO 8601, UTC without an offset; epoch ms. */
function datetimeOf(value: unknown, attr: string): number {
	const match = typeof value === "string" ? DATETIME.exec(value.trim()) : null;
	if (!match) throw invalid("invalid_value", DATETIME_FORMATS, attr);
	const [, y, mo, d, h, mi, s, fraction, zone] = match;
	let offset = 0;
	if (zone && zone.toUpperCase() !== "Z") {
		const digits = zone.replace(":", "");
		const sign = digits.startsWith("-") ? -1 : 1;
		offset = sign * (Number(digits.slice(1, 3)) * 60 + Number(digits.slice(3, 5) || "0"));
	}
	const local = Date.UTC(
		Number(y),
		Number(mo) - 1,
		Number(d),
		Number(h),
		Number(mi),
		Number(s ?? "0"),
		Math.floor(Number((fraction ?? "").padEnd(3, "0").slice(0, 3))),
	);
	const at = local - offset * MINUTE_MS;
	const back = new Date(local);
	if (
		Number.isNaN(at) ||
		back.getUTCMonth() !== Number(mo) - 1 ||
		back.getUTCDate() !== Number(d) ||
		Number(h) > 23 ||
		Number(mi) > 59 ||
		Number(s ?? "0") > 59
	) {
		throw invalid("invalid_value", DATETIME_FORMATS, attr);
	}
	return at;
}

const SCOPE_FIELDS = ["severity_levels", "service_names", "filters"] as const;
const OPERATORS = ["above", "below"] as const;

/** The scope's fields that were sent, as a logs question's; each filter read as a check would read it. */
function scopeOf(
	body: Record<string, unknown>,
	now: number,
): Partial<Pick<LogsAlertFields, "severity_levels" | "service_names" | "filters">> {
	const sent = Object.fromEntries(
		SCOPE_FIELDS.filter((key) => body[key] !== undefined).map((key) => [key, body[key]]),
	);
	for (const key of SCOPE_FIELDS) notNull(sent[key], key);
	const parsed = v.safeParse(ScopeSchema, sent);
	if (!parsed.success) throw problemOf(parsed.issues, "a logs alert's scope");
	const scope = parsed.output;
	// A filter the checks could not read is refused now, not found broken later.
	if (scope.filters) logFiltersOf(scope.filters as LogFilterQuestion, now);
	return {
		...(scope.severity_levels ? { severity_levels: [...scope.severity_levels] } : {}),
		...(scope.service_names ? { service_names: [...scope.service_names] } : {}),
		...(scope.filters ? { filters: scope.filters as unknown[] } : {}),
	};
}

// ---------------------------------------------------------------------------
// An alert's body.

const FIELDS = new Set([
	"name",
	"enabled",
	...SCOPE_FIELDS,
	"threshold_count",
	"threshold_operator",
	"window_minutes",
	"evaluation_periods",
	"datapoints_to_alarm",
	"cooldown_minutes",
	"schedule_restriction",
	"snooze_until",
]);

/** PostHog's read-only fields: sent, they are passed over. */
const READ_ONLY = new Set([
	"id",
	"check_interval_minutes",
	"state",
	"next_check_at",
	"last_notified_at",
	"last_checked_at",
	"consecutive_failures",
	"last_error_message",
	"state_timeline",
	"destination_types",
	"destinations",
	"first_enabled_at",
	"created_at",
	"created_by",
	"updated_at",
	"estimate",
]);

function bodyOf(raw: unknown, what: string, fields: ReadonlySet<string>, readOnly = READ_ONLY) {
	if (!isObject(raw)) {
		throw invalid(
			"invalid_value",
			`Invalid data. Expected a dictionary, but got ${typeName(raw)}.`,
		);
	}
	for (const key of Object.keys(raw)) {
		if (fields.has(key) || readOnly.has(key)) continue;
		throw invalid("unknown_field", `${what} does not take \`${key}\``, key);
	}
	return raw;
}

/** The fields a write sent, each read as PostHog's serializer reads it, in its order. */
function sentFields(raw: unknown, now: number, what: string): Partial<LogsAlertFields> {
	const body = bodyOf(raw, what, FIELDS);
	const sent: Partial<LogsAlertFields> = {};
	if (body.name !== undefined) sent.name = nameOf(body.name);
	if (body.enabled !== undefined) sent.enabled = booleanOf(body.enabled, "enabled");
	Object.assign(sent, scopeOf(body, now));
	if (body.threshold_count !== undefined) {
		sent.threshold_count = integerOf(body.threshold_count, "threshold_count", 0);
	}
	if (body.threshold_operator !== undefined) {
		sent.threshold_operator = choiceOf(body.threshold_operator, "threshold_operator", OPERATORS);
	}
	if (body.window_minutes !== undefined) {
		sent.window_minutes = integerOf(body.window_minutes, "window_minutes");
	}
	if (body.evaluation_periods !== undefined) {
		sent.evaluation_periods = integerOf(
			body.evaluation_periods,
			"evaluation_periods",
			1,
			MAX_LOGS_ALERT_EVALUATION_PERIODS,
		);
	}
	if (body.datapoints_to_alarm !== undefined) {
		sent.datapoints_to_alarm = integerOf(
			body.datapoints_to_alarm,
			"datapoints_to_alarm",
			1,
			MAX_LOGS_ALERT_EVALUATION_PERIODS,
		);
	}
	if (body.cooldown_minutes !== undefined) {
		sent.cooldown_minutes = integerOf(body.cooldown_minutes, "cooldown_minutes", 0);
	}
	if (body.schedule_restriction !== undefined) {
		sent.schedule_restriction = body.schedule_restriction as ScheduleRestriction | null;
	}
	if (body.snooze_until !== undefined) {
		sent.snooze_until =
			body.snooze_until === null ? null : datetimeOf(body.snooze_until, "snooze_until");
	}
	return sent;
}

const SCOPE_REQUIRED =
	"At least one filter is required (severity_levels, service_names, or filters).";

const hasScope = (scope: Pick<LogsAlertFields, "severity_levels" | "service_names" | "filters">) =>
	scope.severity_levels.length > 0 ||
	scope.service_names.length > 0 ||
	(scope.filters?.length ?? 0) > 0;

/** A new alert's fields, PostHog's defaults where not sent. */
const DEFAULTS: LogsAlertFields = {
	name: "",
	enabled: true,
	severity_levels: [],
	service_names: [],
	filters: [],
	threshold_count: 100,
	threshold_operator: "above",
	window_minutes: 5,
	evaluation_periods: 1,
	datapoints_to_alarm: 1,
	cooldown_minutes: 0,
	snooze_until: null,
	schedule_restriction: null,
};

/**
 * PostHog's `validate`, over the alert as it would be: its scope required
 * unless a draft (disabled), its window one of five, N no more than M, a
 * snooze in the future, and quiet hours normalized. What was sent, checked.
 */
function validated(
	sent: Partial<LogsAlertFields>,
	current: LogsAlertFields | null,
	now: number,
): Partial<LogsAlertFields> {
	const base = current ?? DEFAULTS;
	const effective = { ...base, ...sent };
	if (effective.enabled && !hasScope(effective)) {
		throw invalid("invalid_value", SCOPE_REQUIRED, "filters");
	}
	if (!(LOGS_ALERT_WINDOW_MINUTES as readonly number[]).includes(effective.window_minutes)) {
		throw invalid(
			"invalid_value",
			`Must be one of ${pythonList([...LOGS_ALERT_WINDOW_MINUTES].sort((a, b) => a - b))}.`,
			"window_minutes",
		);
	}
	if (effective.datapoints_to_alarm > effective.evaluation_periods) {
		throw invalid(
			"invalid_value",
			`Cannot exceed evaluation_periods (${effective.datapoints_to_alarm} > ${effective.evaluation_periods}).`,
			"datapoints_to_alarm",
		);
	}
	if (sent.snooze_until !== undefined && sent.snooze_until !== null && sent.snooze_until <= now) {
		throw invalid("invalid_value", "Must be a future datetime.", "snooze_until");
	}
	if (sent.schedule_restriction !== undefined) {
		try {
			return {
				...sent,
				schedule_restriction: validateAndNormalizeScheduleRestriction(sent.schedule_restriction),
			};
		} catch (error) {
			if (error instanceof AlertConfigError) {
				throw invalid("invalid_value", error.message, "schedule_restriction");
			}
			throw error;
		}
	}
	return sent;
}

// ---------------------------------------------------------------------------
// Destinations: PostHog's alert-owned hog functions.

/** The templates PostHog's alert destinations are made from, by kind. */
const DESTINATION_TEMPLATES = Object.keys(ALERT_DESTINATION_TYPES);

/** The kinds a logs alert's destination may be: PostHog's `LOGS_DESTINATION_TYPES`. */
const LOGS_DESTINATION_TYPES = ["slack", "webhook", "teams"] as const;
const DESTINATION_LABELS: Readonly<Record<string, string>> = {
	slack: "Slack",
	webhook: "Webhook",
	teams: "Microsoft Teams",
};

/** Whether a function's filters name one of a logs alert's events, as JSON containment reads them. */
function hearsLogsAlert(fn: StoredHogFunction): boolean {
	return (fn.filters.events ?? []).some(
		(event) =>
			isObject(event) &&
			event.type === "events" &&
			typeof event.id === "string" &&
			(LOGS_ALERT_EVENTS as readonly string[]).includes(event.id),
	);
}

/**
 * An alert's destinations, PostHog's `owned_alert_destinations_qs`: the
 * project's internal destinations, on or off, not deleted, from an alert
 * destination's template, naming the alert and one of its events; oldest
 * first.
 */
function ownedDestinations(functions: readonly unknown[], alertId: string): StoredHogFunction[] {
	return alertDestinations(functions, alertId)
		.filter(
			(fn) =>
				fn.template_id !== null &&
				DESTINATION_TEMPLATES.includes(fn.template_id) &&
				hearsLogsAlert(fn),
		)
		.sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** A function's input's value. */
function inputValue(fn: StoredHogFunction, key: string): unknown {
	const entry = (fn.inputs as Record<string, unknown> | null)?.[key];
	return isObject(entry) ? entry.value : undefined;
}

/** What a destination is, read back from its function (`DestinationSpec.read`): null where it cannot be. */
function configOf(fn: StoredHogFunction): Record<string, unknown> | null {
	if (fn.template_id === "template-webhook") {
		const url = inputValue(fn, "url");
		return typeof url === "string" ? { webhook_url: url } : null;
	}
	if (fn.template_id === "template-microsoft-teams" || fn.template_id === "template-discord") {
		const url = inputValue(fn, "webhookUrl");
		return typeof url === "string" ? { webhook_url: url } : null;
	}
	if (fn.template_id === "template-slack") {
		const workspace = inputValue(fn, "slack_workspace");
		const channel = inputValue(fn, "channel");
		const config = {
			...(typeof workspace === "number" && Number.isInteger(workspace)
				? { slack_workspace_id: workspace }
				: {}),
			...(typeof channel === "string" ? { slack_channel_id: channel } : {}),
		};
		return Object.keys(config).length > 0 ? config : null;
	}
	return null;
}

/** A destination's group key, PostHog's `alert_destination_group_key`: its template, and what it sends to. */
const keyOf = (template: string, config: Record<string, unknown> | null) =>
	JSON.stringify([
		template,
		config === null
			? null
			: Object.entries(config).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
	]);

interface DestinationGroup {
	type: string;
	config: Record<string, unknown> | null;
	ids: string[];
	enabled: boolean;
}

/**
 * An alert's destinations as groups, PostHog's
 * `list_alert_destination_groups`: functions of one template sending to one
 * place, a template whose any function cannot be read all one group; in
 * the order they were made, each group's ids sorted.
 */
function destinationGroups(owned: readonly StoredHogFunction[]): DestinationGroup[] {
	const unreadable = new Set(
		owned.filter((fn) => configOf(fn) === null).map((fn) => fn.template_id as string),
	);
	const groups = new Map<string, DestinationGroup>();
	for (const fn of owned) {
		const template = fn.template_id as string;
		const config = unreadable.has(template) ? null : configOf(fn);
		const key = keyOf(template, config);
		const group = groups.get(key) ?? {
			type: ALERT_DESTINATION_TYPES[template] as string,
			config,
			ids: [],
			enabled: true,
		};
		group.ids.push(fn.id);
		group.enabled &&= fn.enabled;
		groups.set(key, group);
	}
	return [...groups.values()].map((group) => ({ ...group, ids: group.ids.sort() }));
}

/** A group as a read shows it: a webhook's URL cut to its scheme and host, which carry no secret. */
function groupJson(group: DestinationGroup) {
	const config = Object.fromEntries(
		Object.entries(group.config ?? {})
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
			.map(([key, value]) => [
				key,
				key === "webhook_url" && typeof value === "string" ? redactWebhookUrl(value) : value,
			]),
	);
	return { hog_function_ids: group.ids, enabled: group.enabled, type: group.type, ...config };
}

/** PostHog's `destination_types`: the kinds a logs alert notifies, sorted. */
function destinationTypes(owned: readonly StoredHogFunction[]): string[] {
	const templates = new Set(owned.map((fn) => fn.template_id));
	return LOGS_DESTINATION_TYPES.filter((type) =>
		[...templates].some((template) => template && ALERT_DESTINATION_TYPES[template] === type),
	).sort();
}

async function functionsOf(flags: FlagStore | undefined): Promise<unknown[]> {
	return flags ? flags.listHogFunctions() : [];
}

// ---------------------------------------------------------------------------
// Answers.

/** What one check of an alert would read and cost alone, and a day of them: a write's. */
export interface LogsAlertEstimate {
	bytes: number;
	billed_bytes: number;
	cost_usd: number;
	checks_per_day: number;
	cost_usd_per_day: number;
}

/**
 * An alert as PostHog's serializer answers it, in its order, the scope in
 * this API's three fields where PostHog has `filters`; its destinations
 * where one alert is read; a write's estimate.
 */
export function logsAlertJson(
	view: LogsAlertView,
	functions: readonly unknown[],
	extra: { destinations?: boolean; estimate?: LogsAlertEstimate | null } = {},
) {
	const { alert } = view;
	const owned = ownedDestinations(functions, alert.id);
	const at = (ms: number | null) => (ms === null ? null : iso(ms));
	return {
		id: alert.id,
		name: alert.name,
		enabled: alert.enabled,
		severity_levels: alert.severity_levels,
		service_names: alert.service_names,
		filters: alert.filters ?? [],
		threshold_count: alert.threshold_count,
		threshold_operator: alert.threshold_operator,
		window_minutes: alert.window_minutes,
		check_interval_minutes: alert.check_interval_minutes,
		state: alert.state,
		evaluation_periods: alert.evaluation_periods,
		datapoints_to_alarm: alert.datapoints_to_alarm,
		cooldown_minutes: alert.cooldown_minutes,
		schedule_restriction: alert.schedule_restriction,
		snooze_until: at(alert.snooze_until),
		next_check_at: at(alert.next_check_at),
		last_notified_at: at(alert.last_notified_at),
		last_checked_at: at(alert.last_checked_at),
		consecutive_failures: alert.consecutive_failures,
		last_error_message: view.last_error_message,
		state_timeline: view.state_timeline.map((interval) => ({
			start: iso(interval.start),
			end: iso(interval.end),
			state: interval.state,
			enabled: interval.enabled,
		})),
		destination_types: destinationTypes(owned),
		first_enabled_at: at(alert.first_enabled_at),
		created_at: iso(alert.created_at),
		created_by: alert.created_by,
		updated_at: at(alert.updated_at),
		...(extra.destinations ? { destinations: destinationGroups(owned).map(groupJson) } : {}),
		...(extra.estimate === undefined ? {} : { estimate: extra.estimate }),
	};
}

/** An event row, PostHog's `LogsAlertEventSerializer`. */
export function logsAlertEventJson(event: StoredLogsAlertEvent) {
	return {
		id: event.id,
		created_at: iso(event.created_at),
		kind: event.kind,
		state_before: event.state_before,
		state_after: event.state_after,
		threshold_breached: event.threshold_breached,
		result_count: event.result_count,
		error_message: event.error_message,
		query_duration_ms: event.query_duration_ms,
	};
}

// ---------------------------------------------------------------------------
// What a check counts, and what it reads.

/** A scope as a logs question's, its filters read as one reads them. */
function scopeFor(
	alert: Pick<LogsAlertFields, "severity_levels" | "service_names" | "filters">,
	now: number,
): LogsAlertScope {
	const filters = logFiltersOf((alert.filters ?? []) as LogFilterQuestion, now);
	return {
		...(alert.severity_levels.length > 0 ? { severities: alert.severity_levels } : {}),
		...(alert.service_names.length > 0 ? { services: alert.service_names } : {}),
		...(filters ? { filters } : {}),
	};
}

/** A logs window, in µs, as a question's plumbing measures one. */
const msWindow = (window: LogsWindow): TimeWindow => ({
	from: new Date(Math.floor(window.from / MICROS)),
	to: new Date(Math.ceil(window.to / MICROS)),
});

/**
 * What a write's check would read alone and cost, and a day of them; null
 * where nothing can be priced. An enabled alert one check of which would
 * read more than `LOGS_ALERT_MAX_BYTES` is refused: every check would err.
 */
async function writeEstimate(
	c: LogsAlertsContext,
	alert: LogsAlertFields,
): Promise<LogsAlertEstimate | null> {
	if (!c.pricing) return null;
	const pricing = c.pricing;
	const ranges = logsAlertRanges(
		c.now * MICROS,
		alert.window_minutes,
		alert.evaluation_periods,
		LOGS_ALERT_CHECK_INTERVAL_MINUTES,
	);
	const plan = logsAlertCountsQuery([{ scope: scopeFor(alert, c.now), ranges }], buildOf(pricing));
	const estimate = await priced(plan, {}, { max_bytes: Number.MAX_SAFE_INTEGER }, pricing);
	if (!estimate) return null;
	if (alert.enabled && estimate.bytes > c.maxBytes) {
		throw new ApiError(422, {
			type: "invalid_request",
			code: "over_budget",
			detail: `each check of this alert would read about ${estimate.bytes} bytes, over the ${c.maxBytes} one may read (LOGS_ALERT_MAX_BYTES): narrow its filters, or shorten its window`,
			extra: { estimate, max_bytes: c.maxBytes },
		});
	}
	return {
		bytes: estimate.bytes,
		billed_bytes: estimate.billed_bytes,
		cost_usd: estimate.cost_usd,
		checks_per_day: CHECKS_A_DAY,
		cost_usd_per_day: estimate.cost_usd * CHECKS_A_DAY,
	};
}

// ---------------------------------------------------------------------------
// The routes.

/** `GET /v0/logs/alerts`: every alert, newest first; those a token made, where asked. */
export async function listLogsAlerts(c: LogsAlertsContext, url: URL) {
	const params = readParams(url, ["created_by"]);
	const createdBy = one(params, "created_by", 200);
	const [views, functions] = await Promise.all([
		c.library.listLogsAlerts(createdBy === undefined ? {} : { created_by: createdBy }, c.now),
		functionsOf(c.flags),
	]);
	return { alerts: views.map((view) => logsAlertJson(view, functions)) };
}

/** `POST /v0/logs/alerts`: PostHog's `create`, priced. */
export async function createLogsAlert(c: LogsAlertsContext, raw: unknown) {
	const sent = validated(sentFields(raw, c.now, "a logs alert"), null, c.now);
	const fields: LogsAlertFields = { ...DEFAULTS, ...sent };
	const estimate = await writeEstimate(c, fields);
	const input: NewLogsAlert = { ...fields, by: c.by, now: c.now };
	const outcome = await c.library.createLogsAlert(input);
	if ("refused" in outcome) throw refusedBy(outcome.refused);
	return logsAlertJson(outcome.alert, await functionsOf(c.flags), { estimate });
}

/** `GET /v0/logs/alerts/{id}`: with its destinations. */
export async function logsAlertAt(c: LogsAlertsContext, id: string) {
	const [view, functions] = await Promise.all([
		c.library.logsAlert(id, c.now),
		functionsOf(c.flags),
	]);
	if (!view) throw noLogsAlert(id);
	return logsAlertJson(view, functions, { destinations: true });
}

const fieldsOf = (alert: StoredLogsAlert): LogsAlertFields => ({
	name: alert.name,
	enabled: alert.enabled,
	severity_levels: alert.severity_levels,
	service_names: alert.service_names,
	filters: alert.filters ?? [],
	threshold_count: alert.threshold_count,
	threshold_operator: alert.threshold_operator,
	window_minutes: alert.window_minutes,
	evaluation_periods: alert.evaluation_periods,
	datapoints_to_alarm: alert.datapoints_to_alarm,
	cooldown_minutes: alert.cooldown_minutes,
	snooze_until: alert.snooze_until,
	schedule_restriction: alert.schedule_restriction,
});

/** `PATCH /v0/logs/alerts/{id}`: PostHog's `update`, priced. */
export async function updateLogsAlert(c: LogsAlertsContext, id: string, raw: unknown) {
	const sent = sentFields(raw, c.now, "a change to a logs alert");
	const current = await c.library.logsAlert(id, c.now);
	if (!current) throw noLogsAlert(id);
	const base = fieldsOf(current.alert);
	const change = validated(sent, base, c.now);
	const estimate = await writeEstimate(c, { ...base, ...change });
	const outcome = await c.library.updateLogsAlert(id, { ...change, by: c.by, now: c.now });
	if (!outcome) throw noLogsAlert(id);
	if ("refused" in outcome) throw refusedBy(outcome.refused);
	return logsAlertJson(outcome.alert, await functionsOf(c.flags), { estimate });
}

/**
 * An alert's destinations soft-deleted, PostHog's
 * `soft_delete_all_alert_destinations`: disabled and deleted, kept. How many.
 */
async function sweepDestinations(c: LogsAlertsContext, alertId: string): Promise<number> {
	if (!c.flags) return 0;
	const owned = ownedDestinations(await c.flags.listHogFunctions(), alertId);
	for (const fn of owned) {
		await c.flags.putHogFunction({
			...fn,
			enabled: false,
			deleted: true,
			updated_at: c.now,
		} as unknown as Parameters<FlagStore["putHogFunction"]>[0]);
	}
	return owned.length;
}

/** `DELETE /v0/logs/alerts/{id}`: its destinations first, then it and its events. How many destinations went. */
export async function deleteLogsAlert(c: LogsAlertsContext, id: string): Promise<number> {
	if (!(await c.library.logsAlert(id, c.now))) throw noLogsAlert(id);
	const swept = await sweepDestinations(c, id);
	if (!(await c.library.deleteLogsAlert(id))) throw noLogsAlert(id);
	return swept;
}

/** `GET /v0/logs/alerts/{id}/events`: PostHog's `events` action, a page newest first. */
export async function logsAlertEvents(c: LogsAlertsContext, id: string, url: URL) {
	const params = readParams(url, ["kind", "limit", "offset"]);
	const kind = one(params, "kind", 40);
	if (kind !== undefined && !(LOGS_ALERT_EVENT_KINDS as readonly string[]).includes(kind)) {
		throw invalid(
			"invalid_value",
			`Must be one of ${pythonList([...LOGS_ALERT_EVENT_KINDS].sort())}.`,
			"kind",
		);
	}
	const { limit, offset } = pageParams(params);
	const page = await c.library.logsAlertEvents(id, {
		...(kind === undefined ? {} : { kind: kind as LogsAlertEventKind }),
		limit,
		offset,
	});
	if (!page) throw noLogsAlert(id);
	return { events: page.events.map(logsAlertEventJson), has_more: page.has_more };
}

/** `POST /v0/logs/alerts/{id}/reset`: a broken alert not firing, its failures cleared, due at once. */
export async function resetLogsAlert(c: LogsAlertsContext, id: string) {
	const outcome = await c.library.resetLogsAlert(id, c.now);
	if (!outcome) throw noLogsAlert(id);
	if ("refused" in outcome) throw refusedBy(outcome.refused);
	return logsAlertJson(outcome.alert, await functionsOf(c.flags));
}

/** The flags object and what writes functions: an alert's destinations need both. */
function destinationsOf(c: LogsAlertsContext): { flags: FlagStore; deps: DestinationsDeps } {
	if (!c.flags || !c.destinations) {
		throw notConfigured(
			"an alert's destinations need the FLAGS and DESTINATIONS Durable Objects, which this deployment has not bound",
		);
	}
	return { flags: c.flags, deps: c.destinations };
}

const DESTINATION_FIELDS = new Set([
	"type",
	"slack_workspace_id",
	"slack_channel_id",
	"slack_channel_name",
	"webhook_url",
]);

/** Django's `URLValidator`, as far as a webhook needs it: a scheme it takes, and a host. */
function isUrl(value: string): boolean {
	if (/\s/.test(value)) return false;
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return false;
	}
	if (!["http:", "https:", "ftp:", "ftps:"].includes(url.protocol)) return false;
	const host = url.hostname;
	return (
		host === "localhost" ||
		/^\[[0-9a-f:.]+\]$/i.test(host) ||
		/^\d{1,3}(\.\d{1,3}){3}$/.test(host) ||
		/^([a-z0-9-]+\.)+[a-z][a-z0-9-]*\.?$/i.test(host)
	);
}

/**
 * `POST /v0/logs/alerts/{id}/destinations`' body, PostHog's
 * `LogsAlertCreateDestinationSerializer` and `validate_destination_data`:
 * a kind it takes, and what that kind needs.
 */
function destinationRequestOf(raw: unknown): { type: string; webhook_url?: string } {
	const body = bodyOf(raw, "a destination", DESTINATION_FIELDS, new Set());
	if (body.type === undefined) throw invalid("missing_field", "This field is required.", "type");
	const type = choiceOf(body.type, "type", LOGS_DESTINATION_TYPES);
	if (body.slack_workspace_id !== undefined) {
		integerOf(body.slack_workspace_id, "slack_workspace_id");
	}
	for (const key of ["slack_channel_id", "slack_channel_name"] as const) {
		const value = body[key];
		if (value === undefined) continue;
		notNull(value, key);
		if (typeof value !== "string" && typeof value !== "number") {
			throw invalid("invalid_value", "Not a valid string.", key);
		}
		if (key === "slack_channel_id" && String(value).trim() === "") {
			throw invalid("invalid_value", "This field may not be blank.", key);
		}
	}
	let webhookUrl: string | undefined;
	if (body.webhook_url !== undefined) {
		notNull(body.webhook_url, "webhook_url");
		if (typeof body.webhook_url !== "string") {
			throw invalid("invalid_value", "Not a valid string.", "webhook_url");
		}
		webhookUrl = body.webhook_url.trim();
		if (webhookUrl === "") {
			throw invalid("invalid_value", "This field may not be blank.", "webhook_url");
		}
		if (!isUrl(webhookUrl)) throw invalid("invalid_value", "Enter a valid URL.", "webhook_url");
	}
	const needs =
		type === "slack"
			? (["slack_workspace_id", "slack_channel_id"] as const)
			: (["webhook_url"] as const);
	const missing = needs.filter((field) => !body[field]);
	const label = DESTINATION_LABELS[type] as string;
	if (missing.length === 1) {
		const field = missing[0] as string;
		throw invalid("invalid_value", `${field} is required for ${label} destinations.`, field);
	}
	if (missing.length > 1) {
		throw invalid("invalid_value", `${label} destinations require ${missing.join(" and ")}.`);
	}
	return { type, ...(webhookUrl === undefined ? {} : { webhook_url: webhookUrl }) };
}

/**
 * `POST /v0/logs/alerts/{id}/destinations`: PostHog's `create_destination`,
 * for a webhook: four internal destinations, one an event, made together or
 * not at all; one already sending to that URL refused. Slack and Teams come
 * with chat destinations. The ids made.
 */
export async function createLogsAlertDestination(c: LogsAlertsContext, id: string, raw: unknown) {
	const request = destinationRequestOf(raw);
	if (request.type !== "webhook" || request.webhook_url === undefined) {
		throw new ApiError(501, {
			type: "invalid_request",
			code: "not_implemented",
			detail: `A logs alert's ${DESTINATION_LABELS[request.type] as string} destinations come with chat destinations. Make a webhook destination: \`{"type": "webhook", "webhook_url": …}\`.`,
		});
	}
	const view = await c.library.logsAlert(id, c.now);
	if (!view) throw noLogsAlert(id);
	const { flags, deps } = destinationsOf(c);
	const owned = ownedDestinations(await flags.listHogFunctions(), id);
	const wanted = keyOf("template-webhook", { webhook_url: request.webhook_url });
	if (owned.some((fn) => keyOf(fn.template_id as string, configOf(fn)) === wanted)) {
		throw invalid("invalid_value", "This destination is already configured for this alert.");
	}
	const writer = { by: c.by, now: c.now, newId: () => uuidT(c.now) };
	const made: StoredHogFunction[] = [];
	try {
		for (const body of logsAlertWebhookFunctions(view.alert, request.webhook_url)) {
			made.push(await writeHogFunction(body, null, flags, deps, writer));
		}
	} catch (error) {
		// All four or none: those already made are deleted again.
		for (const fn of made) {
			await flags.putHogFunction({
				...fn,
				enabled: false,
				deleted: true,
				updated_at: c.now,
			} as unknown as Parameters<FlagStore["putHogFunction"]>[0]);
		}
		throw error;
	}
	return { hog_function_ids: made.map((fn) => fn.id) };
}

const UUID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

/** A UUID as Python prints one: lower case, dashed. */
function uuidOf(value: unknown, attr: string): string {
	if (typeof value !== "string" || !UUID.test(value.trim())) {
		throw invalid("invalid_value", "Must be a valid UUID.", attr);
	}
	const hex = value.trim().replace(/-/g, "").toLowerCase();
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * `POST /v0/logs/alerts/{id}/destinations/delete`: PostHog's
 * `delete_destination`, by whole groups: no more ids than
 * max(100, the largest group), each the alert's, no group named in part.
 * How many went.
 */
export async function deleteLogsAlertDestinations(c: LogsAlertsContext, id: string, raw: unknown) {
	const body = bodyOf(raw, "a destination's deletion", new Set(["hog_function_ids"]), new Set());
	const listed = body.hog_function_ids;
	if (listed === undefined) {
		throw invalid("missing_field", "This field is required.", "hog_function_ids");
	}
	notNull(listed, "hog_function_ids");
	if (!Array.isArray(listed)) {
		throw invalid(
			"invalid_value",
			`Expected a list of items but got type "${typeName(listed)}".`,
			"hog_function_ids",
		);
	}
	if (listed.length === 0) {
		throw invalid("invalid_value", "This list may not be empty.", "hog_function_ids");
	}
	const ids = listed.map((one, i) => uuidOf(one, `hog_function_ids[${i}]`));
	if (!(await c.library.logsAlert(id, c.now))) throw noLogsAlert(id);
	const { flags } = destinationsOf(c);
	const owned = ownedDestinations(await flags.listHogFunctions(), id);
	const groups = destinationGroups(owned);
	const largest = Math.max(0, ...groups.map((group) => group.ids.length));
	if (ids.length > Math.max(MAX_DESTINATION_IDS_PER_DELETE, largest)) {
		throw invalid("invalid_value", "Too many destination IDs.", "hog_function_ids");
	}
	const unique = new Set(ids);
	const ownedIds = new Set(owned.map((fn) => fn.id.toLowerCase()));
	const strangers = [...unique].filter((one) => !ownedIds.has(one)).sort();
	if (strangers.length > 0) {
		throw invalid(
			"invalid_value",
			`These HogFunctions do not belong to this alert: ${strangers.join(", ")}. Refresh the alert and try again.`,
			"hog_function_ids",
		);
	}
	for (const group of groups) {
		const named = group.ids.filter((one) => unique.has(one.toLowerCase())).length;
		if (named > 0 && named < group.ids.length) {
			throw invalid(
				"invalid_value",
				group.config !== null
					? "Delete all destinations in this group together."
					: "Some destinations of this type have settings that can no longer be read. To delete any of them, remove every destination of this type together.",
				"hog_function_ids",
			);
		}
	}
	for (const fn of owned.filter((one) => unique.has(one.id.toLowerCase()))) {
		await flags.putHogFunction({
			...fn,
			enabled: false,
			deleted: true,
			updated_at: c.now,
		} as unknown as Parameters<FlagStore["putHogFunction"]>[0]);
	}
	return unique.size;
}

// ---------------------------------------------------------------------------
// Simulate.

const SIMULATE_FIELDS = new Set([
	...SCOPE_FIELDS,
	"threshold_count",
	"threshold_operator",
	"window_minutes",
	"check_interval_minutes",
	"evaluation_periods",
	"datapoints_to_alarm",
	"cooldown_minutes",
	"from",
	"dry_run",
	"max_bytes",
]);

const required = (body: Record<string, unknown>, attr: string) => {
	if (body[attr] === undefined) throw invalid("missing_field", "This field is required.", attr);
	return body[attr];
};

/**
 * `POST /v0/logs/alerts/simulate`: PostHog's `simulate`. The alert's records
 * counted a bucket of its cadence, from `from` (at most 30 days ago, at
 * most 15,000 buckets) to now, the buckets cut from midnight UTC, each
 * check's count the `window // cadence` buckets before it, replayed through
 * the machine from not firing. Priced and read as a logs question, under
 * the token's hour.
 */
export async function simulateLogsAlertHistory(answering: Answering, raw: unknown) {
	const now = answering.now();
	const body = bodyOf(raw, "a logs alert's simulation", SIMULATE_FIELDS, new Set());
	const scope = { ...DEFAULTS, ...scopeOf(body, now) };
	if (!hasScope(scope)) throw invalid("invalid_value", SCOPE_REQUIRED, "filters");
	const threshold = integerOf(required(body, "threshold_count"), "threshold_count", 0);
	const operator = choiceOf(required(body, "threshold_operator"), "threshold_operator", OPERATORS);
	const windowMinutes = integerOf(required(body, "window_minutes"), "window_minutes");
	if (!(LOGS_ALERT_WINDOW_MINUTES as readonly number[]).includes(windowMinutes)) {
		throw invalid(
			"invalid_value",
			`Must be one of ${pythonList([...LOGS_ALERT_WINDOW_MINUTES].sort((a, b) => a - b))}.`,
			"window_minutes",
		);
	}
	const most = Math.max(...LOGS_ALERT_WINDOW_MINUTES);
	const cadence =
		body.check_interval_minutes === undefined
			? LOGS_ALERT_CHECK_INTERVAL_MINUTES
			: integerOf(body.check_interval_minutes, "check_interval_minutes", 1, most);
	const periods =
		body.evaluation_periods === undefined
			? 1
			: integerOf(
					body.evaluation_periods,
					"evaluation_periods",
					1,
					MAX_LOGS_ALERT_EVALUATION_PERIODS,
				);
	const datapoints =
		body.datapoints_to_alarm === undefined
			? 1
			: integerOf(
					body.datapoints_to_alarm,
					"datapoints_to_alarm",
					1,
					MAX_LOGS_ALERT_EVALUATION_PERIODS,
				);
	const cooldown =
		body.cooldown_minutes === undefined
			? 0
			: integerOf(body.cooldown_minutes, "cooldown_minutes", 0);
	const sentFrom = required(body, "from");
	notNull(sentFrom, "from");
	let from: number;
	try {
		if (typeof sentFrom !== "string" && typeof sentFrom !== "number")
			throw new Error("not an instant");
		from = logsInstant(sentFrom, "from", now, "from");
	} catch {
		throw invalid("invalid_value", "Invalid from value.", "from");
	}
	if (from < (now - MAX_LOGS_SIMULATE_LOOKBACK_DAYS * DAY_MS) * MICROS) {
		throw invalid(
			"invalid_value",
			`from cannot be more than ${MAX_LOGS_SIMULATE_LOOKBACK_DAYS} days in the past.`,
			"from",
		);
	}
	if (datapoints > periods) {
		throw invalid("invalid_value", "Cannot exceed evaluation_periods.", "datapoints_to_alarm");
	}
	if (cadence > windowMinutes) {
		throw invalid("invalid_value", "Cannot exceed window_minutes.", "check_interval_minutes");
	}
	const dryRun = body.dry_run === undefined ? false : booleanOf(body.dry_run, "dry_run");
	const maxBytes =
		body.max_bytes === undefined ? undefined : integerOf(body.max_bytes, "max_bytes", 1);
	const window: LogsWindow = { from, to: now * MICROS };
	// PostHog counts these after reading; here they are counted before anything is read.
	const expected = Math.floor((window.to - window.from) / (cadence * MINUTE_MS * MICROS)) + 1;
	if (expected > MAX_LOGS_SIMULATE_BUCKETS) {
		throw invalid(
			"invalid_value",
			`Simulation would produce ${expected} buckets (max ${MAX_LOGS_SIMULATE_BUCKETS}). Use a shorter date range or larger window.`,
		);
	}
	const alertScope = scopeFor(scope, now);
	const setting = settingOf({ max_bytes: maxBytes }, answering);
	const [outcome] = await answerAll(
		[
			{
				build: (given) =>
					logsAlertBucketsQuery(alertScope, window, cadence, given, MAX_LOGS_SIMULATE_BUCKETS),
				window: msWindow(window),
			},
		],
		{ raw: true, dry_run: dryRun, max_bytes: maxBytes },
		setting,
		answering,
	);
	if (!outcome) throw new Error("a logs alert's simulation answered nothing");
	const meta = { ...outcomeMeta(outcome, UTC) };
	if (outcome.dry) {
		return {
			buckets: null,
			fire_count: null,
			resolve_count: null,
			total_buckets: null,
			threshold_count: threshold,
			threshold_operator: operator,
			meta,
		};
	}
	const buckets = logsAlertBuckets(outcome.answered.result.rows, window, cadence).map((bucket) => ({
		start: Math.floor(bucket.start / MICROS),
		count: bucket.count,
	}));
	return {
		...simulateLogsAlert(buckets, {
			threshold_count: threshold,
			threshold_operator: operator,
			window_minutes: windowMinutes,
			check_interval_minutes: cadence,
			evaluation_periods: periods,
			datapoints_to_alarm: datapoints,
			cooldown_minutes: cooldown,
		}),
		meta,
	};
}

// ---------------------------------------------------------------------------
// A tick's counts.

/** An error as a check keeps it: plain, its status and the API's words. */
function refusalOf(error: unknown): CountRefusal {
	if (error instanceof ApiError) {
		return { status: error.status, body: { code: error.body.code, detail: error.body.detail } };
	}
	return {
		status: 500,
		body: { code: "unknown", detail: error instanceof Error ? error.message : String(error) },
	};
}

/**
 * The newest arrival Basin SQL can read in the logs table, epoch ms: the
 * largest `__ingest_ts` bound of its live files, from the manifests the
 * estimator keeps anyway; null where they cannot be read.
 */
async function newestLogsArrival(answering: Answering): Promise<number | null> {
	if (!answering.tableFiles) return null;
	try {
		return newestArrival(await answering.tableFiles("logs"));
	} catch {
		return null;
	}
}

interface Counting {
	scope: LogsAlertScope;
	ranges: LogsWindow[];
}

/** Alerts' windows counted in one query, held to `cap`: each alert's counts, a window each, oldest first. */
async function counted(
	answering: Answering,
	alerts: readonly Counting[],
	cap: number,
): Promise<number[][]> {
	const span: LogsWindow = {
		from: Math.min(...alerts.flatMap((alert) => alert.ranges.map((range) => range.from))),
		to: Math.max(...alerts.flatMap((alert) => alert.ranges.map((range) => range.to))),
	};
	const setting = { ...settingOf({}, answering), max_bytes: Math.min(cap, answering.maxBytes) };
	const [outcome] = await answerAll(
		[{ build: (given) => logsAlertCountsQuery(alerts, given), window: msWindow(span) }],
		{ raw: true },
		setting,
		answering,
	);
	if (!outcome || outcome.dry) throw new Error("a logs alert check's plan answered nothing");
	return logsAlertCounts(outcome.answered.result.rows[0], alerts);
}

/**
 * A tick's alerts counted (§5.41), PostHog's `_run_cohort_query`: each
 * alert's windows end at its due time, or at the newest arrival where that
 * is earlier and within ten minutes of it; an alert one check of which
 * would read more than `cap` alone errs as too expensive, unread; the rest
 * are one query, held to `cap`, and where it fails other than for a
 * moment, and holds more than one alert, an alert at a time. `held` holds a
 * query to the project's daily budget for alert checks. Epoch ms.
 */
export async function countLogsAlerts(
	answering: Answering,
	requests: readonly LogsAlertCountRequest[],
	now: number,
	cap: number,
	held: <T>(work: () => Promise<T>) => Promise<T> = (work) => work(),
): Promise<LogsAlertCountResult[]> {
	const newest = await newestLogsArrival(answering);
	const { meter: _meter, ...unmetered } = answering;
	const results: LogsAlertCountResult[] = Array.from({ length: requests.length });
	const batch: Array<{
		index: number;
		alert: Counting;
		span: { date_from: number; date_to: number };
	}> = [];
	for (const [index, request] of requests.entries()) {
		const dateTo = resolveLogsAlertDateTo(request.next_check_at ?? now, newest);
		const lookback = logsAlertLookbackMinutes(
			request.window_minutes,
			request.check_interval_minutes,
			request.evaluation_periods,
		);
		const span = { date_from: dateTo - lookback * MINUTE_MS, date_to: dateTo };
		let alert: Counting;
		try {
			// A scope kept past the API's checks errs as an invalid query, not counted as some other.
			const stored = v.safeParse(ScopeSchema, {
				severity_levels: request.scope.severity_levels,
				service_names: request.scope.service_names,
				...(request.scope.filters === null ? {} : { filters: request.scope.filters }),
			});
			if (!stored.success) throw problemOf(stored.issues, "a logs alert's scope");
			alert = {
				scope: scopeFor(
					{
						severity_levels: request.scope.severity_levels,
						service_names: request.scope.service_names,
						filters: request.scope.filters,
					},
					now,
				),
				ranges: logsAlertRanges(
					dateTo * MICROS,
					request.window_minutes,
					request.evaluation_periods,
					request.check_interval_minutes,
				),
			};
			const alone = await priced(
				logsAlertCountsQuery([alert], buildOf(answering)),
				{},
				{ max_bytes: Number.MAX_SAFE_INTEGER },
				unmetered,
			);
			if (alone && alone.bytes > cap) {
				results[index] = {
					...span,
					error: {
						status: 422,
						body: {
							code: "over_budget",
							detail: `a check of this alert would read about ${alone.bytes} bytes, over the ${cap} one may read (LOGS_ALERT_MAX_BYTES)`,
						},
					},
				};
				continue;
			}
		} catch (error) {
			results[index] = { ...span, error: refusalOf(error) };
			continue;
		}
		batch.push({ index, alert, span });
	}
	const one = async (members: typeof batch) => {
		const started = Date.now();
		const counts = await held(() =>
			counted(
				answering,
				members.map((member) => member.alert),
				cap,
			),
		);
		const took = Date.now() - started;
		for (const [k, member] of members.entries()) {
			results[member.index] = {
				...member.span,
				counts: counts[k] ?? [],
				query_duration_ms: took,
			};
		}
	};
	if (batch.length > 0) {
		try {
			await one(batch);
		} catch (error) {
			const refusal = refusalOf(error);
			// A failure of the moment would fail every query alike; one alert's has nothing to split.
			if (batch.length === 1 || classifyLogsAlertError(refusal).transient) {
				for (const member of batch) results[member.index] = { ...member.span, error: refusal };
			} else {
				for (const member of batch) {
					try {
						await one([member]);
					} catch (alone) {
						results[member.index] = { ...member.span, error: refusalOf(alone) };
					}
				}
			}
		}
	}
	return results;
}
