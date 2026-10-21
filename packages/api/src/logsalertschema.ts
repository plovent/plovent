/**
 * Logs alerts' requests and answers (API.md §5.41): PostHog's shapes
 * (`LogsAlertConfigurationSerializer` and its detail, event, simulate and
 * destination serializers in
 * `products/logs/backend/presentation/views/alerts_api.py` at `019dfc5109`)
 * in this API's names, for the OpenAPI document and the MCP server's tools:
 * the scope as a logs question's (§5.23) — `severity_levels`,
 * `service_names` and `filters` at the top level — where PostHog has one
 * `filters` object. A request is read by `logs-alerts.ts`, as PostHog's
 * serializer reads it: these say what it takes.
 */

import * as v from "valibot";
import type { OperationId } from "./operations.ts";
import { LogsAlertFilterList } from "./schema.ts";

const describe = <T extends v.GenericSchema>(schema: T, text: string) =>
	v.pipe(schema, v.description(text));

const integer = (min: number, max?: number) =>
	max === undefined
		? v.pipe(v.number(), v.integer(), v.minValue(min))
		: v.pipe(v.number(), v.integer(), v.minValue(min), v.maxValue(max));

const Instant = v.string();
const Json = v.unknown();

/** PostHog's `LogSeverityLevel`. */
export const LOGS_ALERT_SEVERITY_LEVELS = [
	"trace",
	"debug",
	"info",
	"warn",
	"error",
	"fatal",
] as const;

/** A logs alert's scope, as a logs question's: what `logs-alerts.ts` reads it with. */
export const LogsAlertScope = v.strictObject({
	severity_levels: v.optional(
		describe(
			v.pipe(v.array(v.picklist(LOGS_ALERT_SEVERITY_LEVELS)), v.maxLength(6)),
			"Any of these severities",
		),
	),
	service_names: v.optional(
		describe(
			v.pipe(v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(200))), v.maxLength(100)),
			"Any of these services: `service.name`",
		),
	),
	filters: v.optional(LogsAlertFilterList),
});

const ScheduleRestriction = describe(
	v.nullable(
		v.strictObject({
			blocked_windows: v.array(v.strictObject({ start: v.string(), end: v.string() })),
		}),
	),
	"Quiet hours: at most five local windows, `HH:MM` to `HH:MM` in the project's time zone, each at least 30 minutes, when the alert is not checked. Null for none",
);

const fields = {
	name: v.optional(
		describe(
			v.pipe(v.string(), v.maxLength(255)),
			"What it is called; `Untitled alert` when blank",
		),
	),
	enabled: v.optional(
		describe(
			v.boolean(),
			"Whether it is checked: true unless said. A disabled one with no filters is a draft",
		),
	),
	...LogsAlertScope.entries,
	threshold_count: v.optional(
		describe(
			integer(0),
			"How many matching records in a window make a breach: 100 unless said. 0 with `above` fires on any record",
		),
	),
	threshold_operator: v.optional(
		describe(
			v.picklist(["above", "below"]),
			"Whether a count `above` (more than) or `below` (fewer than) the threshold breaches: `above` unless said",
		),
	),
	window_minutes: v.optional(
		describe(
			v.picklist([5, 10, 15, 30, 60]),
			"The window counted, in minutes: 5, 10, 15, 30 or 60; 5 unless said",
		),
	),
	evaluation_periods: v.optional(
		describe(
			integer(1, 10),
			"M of N-of-M: how many of the latest checks are weighed, 1 to 10; 1 unless said",
		),
	),
	datapoints_to_alarm: v.optional(
		describe(
			integer(1, 10),
			"N of N-of-M: how many of them must breach to fire, at most M; 1 unless said",
		),
	),
	cooldown_minutes: v.optional(
		describe(
			integer(0),
			"The least minutes between notifications; a fire or resolve within it is not announced. 0 unless said",
		),
	),
	schedule_restriction: v.optional(ScheduleRestriction),
	snooze_until: v.optional(
		describe(
			v.nullable(Instant),
			"An ISO 8601 time in the future until which it is snoozed; null ends a snooze",
		),
	),
};

export const LogsAlertRequest = v.strictObject(fields);
export const LogsAlertChange = v.strictObject(fields);

const StateInterval = v.object({
	start: Instant,
	end: Instant,
	state: v.string(),
	enabled: v.boolean(),
});

const DestinationGroup = v.object({
	hog_function_ids: v.array(v.string()),
	enabled: v.boolean(),
	type: v.picklist(["slack", "webhook", "teams", "discord"]),
	webhook_url: v.optional(v.string()),
	slack_workspace_id: v.optional(v.number()),
	slack_channel_id: v.optional(v.string()),
});

const Estimate = describe(
	v.object({
		bytes: v.number(),
		billed_bytes: v.number(),
		cost_usd: v.number(),
		checks_per_day: v.number(),
		cost_usd_per_day: v.number(),
	}),
	"What one check would read and cost alone, and a day of them at one every five minutes: a write's. A project's alerts are counted together, so they share a check's reads and its 10 MB minimum",
);

export const LogsAlert = v.object({
	id: v.string(),
	name: v.string(),
	enabled: v.boolean(),
	severity_levels: v.array(v.string()),
	service_names: v.array(v.string()),
	filters: v.array(Json),
	threshold_count: v.number(),
	threshold_operator: v.string(),
	window_minutes: v.number(),
	check_interval_minutes: v.number(),
	state: describe(
		v.picklist(["not_firing", "firing", "snoozed", "broken"]),
		"`broken` after five failed checks in a row, until reset",
	),
	evaluation_periods: v.number(),
	datapoints_to_alarm: v.number(),
	cooldown_minutes: v.number(),
	schedule_restriction: v.nullable(Json),
	snooze_until: v.nullable(Instant),
	next_check_at: v.nullable(Instant),
	last_notified_at: v.nullable(Instant),
	last_checked_at: v.nullable(Instant),
	consecutive_failures: v.number(),
	last_error_message: v.nullable(v.string()),
	state_timeline: describe(
		v.array(StateInterval),
		"Its states over the last 24 hours, oldest first",
	),
	destination_types: describe(
		v.array(v.string()),
		"The kinds of destination it notifies: none means it notifies nothing",
	),
	first_enabled_at: v.nullable(Instant),
	created_at: Instant,
	created_by: describe(v.string(), "The token's id"),
	updated_at: v.nullable(Instant),
	destinations: v.optional(
		describe(
			v.array(DestinationGroup),
			"One read's: its destinations, each a group of hog functions deleted together, a webhook's URL cut to its scheme and host",
		),
	),
	estimate: v.optional(v.nullable(Estimate)),
});

export const LogsAlertList = v.object({ alerts: v.array(LogsAlert) });

export const LogsAlertEvent = v.object({
	id: v.string(),
	created_at: Instant,
	kind: v.picklist([
		"check",
		"reset",
		"enable",
		"disable",
		"snooze",
		"unsnooze",
		"threshold_change",
		"broken_config",
	]),
	state_before: v.string(),
	state_after: v.string(),
	threshold_breached: v.boolean(),
	result_count: v.nullable(v.number()),
	error_message: v.nullable(v.string()),
	query_duration_ms: v.nullable(v.number()),
});

export const LogsAlertEventList = v.object({
	events: v.array(LogsAlertEvent),
	has_more: v.boolean(),
});

export const LogsAlertDestinationRequest = v.strictObject({
	type: describe(
		v.picklist(["webhook", "teams", "discord", "email", "slack"]),
		"`webhook`, `teams` and `discord` (with `webhook_url`), `email` (with `email_addresses`, sent through the deployment's Email Service); `slack` is 501, needing a Slack app",
	),
	webhook_url: v.optional(
		describe(
			v.string(),
			"Where a webhook, a Teams channel's or a Discord channel's webhook, posts",
		),
	),
	email_addresses: v.optional(
		describe(
			v.pipe(v.array(v.string()), v.minLength(1), v.maxLength(50)),
			"The project's own addresses an email destination sends to: 1 to 50, never templates",
		),
	),
	slack_workspace_id: v.optional(v.number()),
	slack_channel_id: v.optional(v.string()),
	slack_channel_name: v.optional(v.string()),
});

export const LogsAlertDestinationCreated = v.object({
	hog_function_ids: describe(
		v.array(v.string()),
		"The functions made, one an event the destination hears: a logs alert's four, firing, resolved, auto-disabled and errored",
	),
});

export const LogsAlertDestinationDelete = v.strictObject({
	hog_function_ids: describe(
		v.pipe(v.array(v.string()), v.minLength(1)),
		"A destination's whole group, as a read lists it",
	),
});

export const LogsAlertSimulateRequest = v.strictObject({
	...LogsAlertScope.entries,
	threshold_count: integer(0),
	threshold_operator: v.picklist(["above", "below"]),
	window_minutes: v.picklist([5, 10, 15, 30, 60]),
	check_interval_minutes: v.optional(
		describe(integer(1, 60), "How often it would be checked, at most its window: 5 unless said"),
	),
	evaluation_periods: v.optional(integer(1, 10)),
	datapoints_to_alarm: v.optional(integer(1, 10)),
	cooldown_minutes: v.optional(integer(0)),
	from: describe(
		v.union([v.string(), v.number()]),
		"How far back: `-24h`, `-7d`, or any instant, at most 30 days ago",
	),
	dry_run: v.optional(describe(v.boolean(), "Priced, not read")),
	max_bytes: v.optional(describe(integer(1), "The most it may read")),
});

export const LogsAlertSimulation = v.object({
	buckets: v.nullable(
		v.array(
			v.object({
				timestamp: Instant,
				count: v.number(),
				threshold_breached: v.boolean(),
				state: v.string(),
				notification: v.string(),
				reason: v.string(),
			}),
		),
	),
	fire_count: v.nullable(v.number()),
	resolve_count: v.nullable(v.number()),
	total_buckets: v.nullable(v.number()),
	threshold_count: v.number(),
	threshold_operator: v.string(),
	meta: Json,
});

/** The components `openapi.ts` lists, by name. */
export const COMPONENTS = {
	LogsAlertRequest,
	LogsAlertChange,
	LogsAlert,
	LogsAlertList,
	LogsAlertEvent,
	LogsAlertEventList,
	LogsAlertDestinationRequest,
	LogsAlertDestinationCreated,
	LogsAlertDestinationDelete,
	LogsAlertSimulateRequest,
	LogsAlertSimulation,
};

type Name = keyof typeof COMPONENTS;
type Doc = Record<string, unknown>;

/** The helpers `openapi.ts` writes its operations with. */
export interface DocHelpers {
	answer: (description: string, name: Name) => Doc;
	body: (name: Name) => Doc;
	failures: (...statuses: number[]) => Doc;
	query: (name: string, description: string, schema?: Record<string, unknown>) => Doc;
	id: Doc;
}

type LogsAlertOperation = Extract<
	OperationId,
	| "listLogsAlerts"
	| "createLogsAlert"
	| "simulateLogsAlert"
	| "logsAlert"
	| "updateLogsAlert"
	| "deleteLogsAlert"
	| "logsAlertEvents"
	| "resetLogsAlert"
	| "createLogsAlertDestination"
	| "deleteLogsAlertDestinations"
>;

/** What each logs alert route does, takes and answers (API.md §5.41). */
export function logsAlertDocs(h: DocHelpers): Record<LogsAlertOperation, Doc> {
	const { answer, body, failures, query, id } = h;
	return {
		listLogsAlerts: {
			summary:
				"The project's logs alerts, newest first: each a count of matching log records over a window, checked every five minutes against a threshold",
			parameters: [query("created_by", "Only those this token made: a token's id")],
			responses: { "200": answer("The alerts", "LogsAlertList"), ...failures(400, 401, 403, 404) },
		},
		createLogsAlert: {
			summary:
				"Make a logs alert: it fires when N of its last M checks breach, resolves at the first that does not, and is heard through the project's internal destinations",
			requestBody: { required: true, ...body("LogsAlertRequest") },
			responses: {
				"201": answer("The alert, with what a check would cost", "LogsAlert"),
				...failures(400, 401, 403, 404, 422),
			},
		},
		simulateLogsAlert: {
			summary:
				"Replay an alert's rules over its records' history, a bucket a check: what it would have counted, and when it would have fired and resolved. Priced and read as a logs question",
			requestBody: { required: true, ...body("LogsAlertSimulateRequest") },
			responses: {
				"200": answer("Each check's count, state and notification", "LogsAlertSimulation"),
				...failures(400, 401, 403, 404, 422, 429),
			},
		},
		logsAlert: {
			summary: "A logs alert, by id, with its destinations",
			parameters: [id],
			responses: { "200": answer("The alert", "LogsAlert"), ...failures(401, 403, 404) },
		},
		updateLogsAlert: {
			summary:
				"Change a logs alert: enabling, disabling, a snooze, or a new threshold or scope starts it over, each noted in its events",
			parameters: [id],
			requestBody: { required: true, ...body("LogsAlertChange") },
			responses: {
				"200": answer("The alert, changed", "LogsAlert"),
				...failures(400, 401, 403, 404, 422),
			},
		},
		deleteLogsAlert: {
			summary: "Delete a logs alert, its events and its destinations",
			parameters: [id],
			responses: { "204": { description: "Deleted" }, ...failures(401, 403, 404) },
		},
		logsAlertEvents: {
			summary:
				"A logs alert's events, newest first: its state changes, failed checks and owners' changes, never a check that changed nothing",
			parameters: [
				id,
				query(
					"kind",
					"Only these: `check`, `reset`, `enable`, `disable`, `snooze`, `unsnooze`, `threshold_change` or `broken_config`",
				),
				query("limit", "1 to 1,000; default 100", { type: "integer", minimum: 1, maximum: 1000 }),
				query("offset", "How many to pass over", { type: "integer", minimum: 0 }),
			],
			responses: {
				"200": answer("A page of events", "LogsAlertEventList"),
				...failures(400, 401, 403, 404),
			},
		},
		resetLogsAlert: {
			summary: "Reset a broken logs alert: not firing, its failures cleared, checked at once",
			parameters: [id],
			responses: { "200": answer("The alert", "LogsAlert"), ...failures(400, 401, 403, 404) },
		},
		createLogsAlertDestination: {
			summary:
				"Notify a webhook, a Teams or Discord channel, or the project's own email addresses of a logs alert: four internal destinations, one for each of its events, made together. Slack is 501",
			parameters: [id],
			requestBody: { required: true, ...body("LogsAlertDestinationRequest") },
			responses: {
				"201": answer("The functions made", "LogsAlertDestinationCreated"),
				...failures(400, 401, 403, 404, 501),
			},
		},
		deleteLogsAlertDestinations: {
			summary: "Delete one of a logs alert's destinations: its whole group of functions",
			parameters: [id],
			requestBody: { required: true, ...body("LogsAlertDestinationDelete") },
			responses: { "204": { description: "Deleted" }, ...failures(400, 401, 403, 404) },
		},
	};
}
