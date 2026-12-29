/**
 * Insight alerts' requests and answers (API.md §5.29), PostHog's shapes
 * (`AlertSerializer`, `AlertCheckSerializer`, `ThresholdSerializer`, the
 * simulate and test delivery serializers in
 * `products/alerts/backend/presentation/views/alert.py`, and `posthog/schema.py`'s
 * alert configs, at `6e7cc9f`), for the OpenAPI document and the MCP
 * server's tools. A request is read by `alerts.ts`, as PostHog's serializer
 * reads it: these say what it takes.
 */

import * as v from "valibot";

const describe = <T extends v.GenericSchema>(schema: T, text: string) =>
	v.pipe(schema, v.description(text));

const integer = (min: number, max?: number) =>
	max === undefined
		? v.pipe(v.number(), v.integer(), v.minValue(min))
		: v.pipe(v.number(), v.integer(), v.minValue(min), v.maxValue(max));

export const AlertCondition = describe(
	v.strictObject({
		type: v.picklist(["absolute_value", "relative_increase", "relative_decrease"]),
	}),
	"How the value is compared: as it is, or as its increase or decrease from the interval before",
);

export const InsightThreshold = describe(
	v.strictObject({
		type: describe(
			v.picklist(["absolute", "percentage"]),
			"Whether bounds are compared as absolute values or as percentage change from the previous interval.",
		),
		bounds: v.optional(
			v.nullable(
				v.strictObject({
					lower: v.optional(
						v.nullable(describe(v.number(), "Alert fires when the value drops below this number.")),
					),
					upper: v.optional(
						v.nullable(describe(v.number(), "Alert fires when the value exceeds this number.")),
					),
				}),
			),
		),
	}),
	"A percentage's bounds are fractions: 0.2 is 20%",
);

export const AlertThresholdRequest = v.strictObject({
	name: v.optional(v.pipe(v.string(), v.maxLength(255))),
	configuration: describe(
		InsightThreshold,
		"For an alert without `detector_config`, at least one of `lower` and `upper` is set",
	),
});

export const TrendsAlertConfig = v.strictObject({
	type: v.literal("TrendsAlertConfig"),
	series_index: describe(
		integer(0),
		"Zero-based index of the series in the insight's query to monitor: its formulas' where it has any. With a breakdown every line is checked.",
	),
	check_ongoing_interval: v.optional(
		v.nullable(
			describe(
				v.boolean(),
				"When true, evaluate the current (still incomplete) time interval in addition to completed ones. Only with an upper bound. Left out, it is on where the alert is checked more often than the insight's interval groups.",
			),
		),
	),
});

export const FunnelsAlertConfig = v.strictObject({
	type: v.literal("FunnelsAlertConfig"),
	metric: v.picklist(["conversion_from_start", "conversion_from_previous"]),
	funnel_step: v.optional(
		v.nullable(
			describe(
				integer(0),
				"Zero-based step index to evaluate. Null = the last step (overall conversion).",
			),
		),
	),
	check_ongoing_interval: v.optional(
		v.nullable(
			describe(
				v.boolean(),
				"A historical-trend funnel: evaluate the current (still in-progress) period; by default only completed periods are used.",
			),
		),
	),
});

export const AlertConfig = describe(
	v.variant("type", [TrendsAlertConfig, FunnelsAlertConfig]),
	"Per insight kind: a trend's `TrendsAlertConfig`, a funnel's `FunnelsAlertConfig`",
);

const Preprocessing = v.strictObject({
	diffs_n: v.optional(
		v.nullable(describe(integer(0), "Any non-zero value takes first differences, once")),
	),
	smooth_n: v.optional(v.nullable(describe(integer(0, 30), "A trailing moving average's window"))),
	lags_n: v.optional(
		v.nullable(describe(integer(0, 10), "Lag features: here they only lengthen the history read")),
	),
});

const statistical = {
	threshold: v.optional(
		v.nullable(
			describe(
				v.pipe(v.number(), v.minValue(0), v.maxValue(1)),
				"The anomaly probability a point must exceed; 0.95 by default",
			),
		),
	),
	window: v.optional(
		v.nullable(describe(integer(5, 1000), "The points a point is measured against; 30 by default")),
	),
	preprocessing: v.optional(v.nullable(Preprocessing)),
};

const ZScoreDetector = v.strictObject({ type: v.literal("zscore"), ...statistical });
const MADDetector = v.strictObject({ type: v.literal("mad"), ...statistical });
const IQRDetector = v.strictObject({
	type: v.literal("iqr"),
	multiplier: v.optional(
		v.nullable(
			describe(
				v.pipe(v.number(), v.minValue(0.5), v.maxValue(10)),
				"The fences' distance from the quartiles; 1.5 by default",
			),
		),
	),
	window: statistical.window,
	preprocessing: statistical.preprocessing,
});
const ThresholdDetector = v.strictObject({
	type: v.literal("threshold"),
	lower_bound: v.optional(v.nullable(v.number())),
	upper_bound: v.optional(v.nullable(v.number())),
	preprocessing: v.optional(v.nullable(Preprocessing)),
});
const SingleDetector = v.variant("type", [
	ZScoreDetector,
	MADDetector,
	IQRDetector,
	ThresholdDetector,
]);

export const DetectorConfig = describe(
	v.variant("type", [
		ZScoreDetector,
		MADDetector,
		IQRDetector,
		ThresholdDetector,
		v.strictObject({
			type: v.literal("ensemble"),
			operator: describe(v.picklist(["and", "or"]), "`and`: every detector fires; `or`: any"),
			detectors: v.pipe(v.array(SingleDetector), v.minLength(2)),
		}),
	]),
	"An anomaly detector in place of the threshold: `zscore`, `mad`, `iqr`, `threshold`, or an `ensemble` of them. PostHog's PyOD detectors and `llm` are refused, naming these. Always send `type`.",
);

const ScheduleRestriction = describe(
	v.strictObject({
		blocked_windows: v.pipe(
			v.array(
				v.strictObject({
					start: describe(v.string(), "Local `HH:MM`, inclusive"),
					end: describe(v.string(), "Local `HH:MM`, exclusive; `00:00` is midnight"),
				}),
			),
			v.maxLength(5),
		),
	}),
	"Quiet hours, in the project's time zone: at most five windows, each at least 30 minutes, merged where they overlap; never the whole day. A check due inside one waits for its end",
);

const CALCULATION_INTERVAL = describe(
	v.picklist(["real_time", "every_15_minutes", "hourly", "daily", "weekly", "monthly"]),
	"How often it is checked: every 2 minutes, every 15, hourly, daily, weekly or monthly; daily by default",
);

const ALERT_FIELDS = {
	insight: describe(
		v.union([integer(1), v.string()]),
		"The saved insight it watches, by id: a trend or a funnel",
	),
	name: v.optional(v.pipe(v.string(), v.maxLength(255))),
	enabled: v.optional(v.boolean()),
	condition: AlertCondition,
	config: AlertConfig,
	threshold: AlertThresholdRequest,
	detector_config: v.optional(v.nullable(DetectorConfig)),
	calculation_interval: v.optional(CALCULATION_INTERVAL),
	evaluation_delay_intervals: v.optional(
		describe(
			integer(0, 100),
			"Skip this many completed insight intervals after the ongoing one, for late data. Time-series trends only, and without `check_ongoing_interval`",
		),
	),
	skip_weekend: v.optional(
		v.nullable(describe(v.boolean(), "No checks on Saturday and Sunday, in the project's zone")),
	),
	schedule_restriction: v.optional(v.nullable(ScheduleRestriction)),
	schedule_start_time: v.optional(
		v.nullable(describe(v.string(), "Local `HH:MM` that anchors its checks")),
	),
	snoozed_until: v.optional(
		v.nullable(
			describe(
				v.string(),
				"Snooze it until then: a time from now, `2h`, `1d`, `1w` (to the hour, or midnight UTC), or an ISO 8601 date-time with an offset. Null ends a snooze",
			),
		),
	),
};

export const AlertRequest = v.strictObject(ALERT_FIELDS);

export const AlertChange = v.strictObject({
	insight: v.optional(ALERT_FIELDS.insight),
	name: ALERT_FIELDS.name,
	enabled: ALERT_FIELDS.enabled,
	condition: v.optional(AlertCondition),
	config: v.optional(AlertConfig),
	threshold: v.optional(
		describe(
			v.strictObject({
				name: AlertThresholdRequest.entries.name,
				configuration: v.optional(InsightThreshold),
			}),
			"`{}` removes it",
		),
	),
	detector_config: ALERT_FIELDS.detector_config,
	calculation_interval: ALERT_FIELDS.calculation_interval,
	evaluation_delay_intervals: ALERT_FIELDS.evaluation_delay_intervals,
	skip_weekend: ALERT_FIELDS.skip_weekend,
	schedule_restriction: ALERT_FIELDS.schedule_restriction,
	schedule_start_time: ALERT_FIELDS.schedule_start_time,
	snoozed_until: ALERT_FIELDS.snoozed_until,
});

const Instant = describe(v.string(), "ISO 8601");

/** A live alert's condition: one of four kinds (API.md §5.29, "Live alerts"). */
export const LiveCondition = describe(
	v.variant("kind", [
		v.strictObject({
			kind: v.literal("count"),
			window_minutes: describe(
				integer(1, 60),
				"The window: its last this many minutes, by arrival",
			),
			above: describe(
				integer(1),
				"Fires at this many in the window or more: events, or visitors (1,000 at most)",
			),
			of: v.optional(describe(v.picklist(["events", "visitors"]), "`events` unless given")),
		}),
		v.strictObject({
			kind: v.literal("stopped"),
			window_minutes: describe(
				integer(5, 60),
				"Fires when none arrive in the window, where this hour's rate over the last 7 days expects 3 or more",
			),
		}),
		v.strictObject({
			kind: v.literal("spike"),
			min_count: v.optional(
				describe(integer(1), "The fewest in the last 5 minutes that may spike: 50 unless given"),
			),
			multiplier: v.optional(
				describe(
					v.pipe(v.number(), v.gtValue(1), v.maxValue(1000)),
					"How many times the hour before's mean 5 minutes they must be, more than 1: 5 unless given",
				),
			),
		}),
		v.strictObject({
			kind: v.literal("first_seen"),
			property: describe(
				v.pipe(v.string(), v.maxLength(400)),
				"The property whose new values it tells, never one that names a person",
			),
			property_type: v.optional(describe(v.picklist(["event", "person"]), "`event` unless given")),
		}),
	]),
	"What it watches for: a count over a window, a stop, a spike against the hour before, or a property's value seen for the first time",
);

const LiveBlock = describe(
	v.strictObject({
		event: describe(
			v.pipe(v.string(), v.maxLength(400)),
			"The event it watches, never `$exception`",
		),
		filters: v.optional(
			v.strictObject({
				properties: v.optional(v.array(v.record(v.string(), v.unknown()))),
				filter_test_accounts: v.optional(v.boolean()),
			}),
		),
		condition: LiveCondition,
	}),
	"The event a live alert watches as it is stored, a destination's property filters, and its condition",
);

const LIVE_FIELDS = {
	calculation_interval: describe(
		v.literal("live"),
		"A live alert: judged as its events are stored",
	),
	name: ALERT_FIELDS.name,
	enabled: ALERT_FIELDS.enabled,
	live: LiveBlock,
	skip_weekend: v.optional(
		v.nullable(describe(v.boolean(), "Nothing told on Saturday and Sunday, in the project's zone")),
	),
	schedule_restriction: v.optional(
		v.nullable(
			describe(ScheduleRestriction, "Quiet hours: what it would tell inside one waits for its end"),
		),
	),
	snoozed_until: ALERT_FIELDS.snoozed_until,
	notify_resolve: v.optional(
		describe(v.boolean(), "Whether a firing's end is told: on unless set"),
	),
	renotify_interval_minutes: v.optional(
		v.nullable(
			describe(
				integer(1, 10_080),
				"How long a firing alert waits before telling again: 60 unless set; null never",
			),
		),
	),
};

export const LiveAlertRequest = v.strictObject(LIVE_FIELDS);

export const LiveAlertChange = v.strictObject({
	...LIVE_FIELDS,
	calculation_interval: v.optional(LIVE_FIELDS.calculation_interval),
	live: v.optional(LiveBlock),
});

export const LiveAlertReading = v.object({
	alert_id: v.string(),
	state: v.picklist(["Firing", "Not firing", "Errored", "Snoozed"]),
	condition: v.record(v.string(), v.unknown()),
	threshold: v.optional(describe(v.number(), "A count's `above`")),
	last_value: describe(v.nullable(v.number()), "What it was last judged on"),
	last_checked_at: v.nullable(Instant),
	observing_since: describe(
		Instant,
		"Since when it has counted: made, enabled, or its `live` changed",
	),
	first_seen_values: v.optional(describe(v.number(), "A first-seen alert's: the values it knows")),
	halted: describe(v.nullable(v.string()), "Why it no longer judges, where it does not"),
	read_at: v.optional(
		describe(
			v.nullable(Instant),
			"A first-seen alert's or a stop's: when it last read the committed table",
		),
	),
	read_error: v.optional(
		describe(v.nullable(v.string()), "Why its last reading of the committed table failed"),
	),
	expected: v.optional(
		describe(v.number(), "A stop's: the events its window expects now, from the last 7 days"),
	),
	minutes: describe(
		v.array(
			v.object({
				minute: Instant,
				count: v.number(),
				visitors: v.optional(describe(v.number(), "A count of visitors': its minute's")),
			}),
		),
		"The last 120 minutes, oldest first, by when each event was stored",
	),
	notices: describe(
		v.array(
			v.object({
				id: describe(v.string(), "The notice's internal event's uuid"),
				kind: v.picklist(["firing", "resolved", "errored", "held"]),
				at: describe(Instant, "When it was judged and written"),
				message: describe(v.nullable(v.string()), "What it said: its finding, or its error"),
				status: describe(
					v.picklist(["sent", "waiting", "retrying"]),
					"`sent` once the destinations' dispatch took it; `waiting` before its first try, as quiet hours hold one; `retrying` after a try failed",
				),
				sent_at: v.nullable(Instant),
				attempts: v.number(),
				next_at: describe(v.nullable(Instant), "When it is tried next, where it is not sent"),
			}),
		),
		"What it told, newest first: the last 50, of the week kept",
	),
	drift: describe(
		v.object({
			checked_through: describe(
				v.nullable(Instant),
				"The end of the newest hour held to the committed table; null before the first",
			),
			hours: v.array(
				v.object({
					hour: describe(Instant, "The hour's start: events that arrived in it"),
					live: describe(v.number(), "What the alert counted"),
					stored: describe(
						v.nullable(v.number()),
						"What the table holds of the same events, each once; null where its filters can't be counted there",
					),
					share: v.optional(describe(v.number(), "How far apart, as a share of `stored`")),
					error: v.optional(describe(v.nullable(v.string()), "Why the table could not count it")),
				}),
			),
		}),
		"Its hours held to the committed table each hour, a week kept: the hours whose counts differed, newest first",
	),
	provisional: describe(v.literal(true), "Counted as stored, before the table commits"),
	committed_through: v.optional(
		describe(
			Instant,
			"When the events table last took a commit, where its manifests say: the table holds the events ingested before about then",
		),
	),
});

/** An alert's own destination, a group of internal destinations sending to one place (§5.29). */
export const AlertDestinationGroup = v.object({
	hog_function_ids: describe(
		v.array(v.string()),
		"Its functions, one an event it hears: what `…/destinations/delete` takes",
	),
	type: describe(
		v.picklist(["webhook", "slack", "teams", "discord", "email"]),
		"Where it sends: a webhook, a Slack, Teams or Discord channel's incoming webhook, or email",
	),
	enabled: describe(v.boolean(), "Whether every one of its functions is on"),
	status: describe(
		v.picklist(["healthy", "degraded", "disabled", "off"]),
		"Its functions' worst: `degraded` or `disabled` where failures have throttled or stopped one, `off` where one is turned off",
	),
	webhook_url: v.optional(
		describe(
			v.string(),
			"A webhook's or a channel's, reduced to its scheme and host: the rest is its credential",
		),
	),
	email_addresses: v.optional(v.array(v.string())),
	slack_workspace_id: v.optional(v.number()),
	slack_channel_id: v.optional(v.string()),
});

export const AlertDestinationList = v.object({ destinations: v.array(AlertDestinationGroup) });

export const AlertDelivery = v.object({
	channel: v.literal("hog_function"),
	target: describe(v.string(), "The destination's name, URLs reduced to their host"),
	target_id: v.nullable(v.string()),
	template: describe(v.nullable(v.string()), "`webhook`, `slack`, `discord` or `teams`"),
	status: v.literal("accepted"),
	at: v.nullable(v.string()),
	display_label: v.string(),
});

export const AlertCheck = v.object({
	id: v.string(),
	created_at: Instant,
	calculated_value: describe(
		v.nullable(v.number()),
		"The value compared; null where there was none, or it was infinite (a change from 0)",
	),
	state: v.picklist(["Firing", "Not firing", "Errored", "Snoozed"]),
	error: describe(
		v.nullable(v.object({ code: v.optional(v.string()), message: v.string() })),
		"The reason, where it is written for the alert's owner (`invalid_configuration`); else a generic sentence",
	),
	targets_notified: describe(v.boolean(), "Whether a destination took its event"),
	anomaly_scores: v.nullable(v.array(v.nullable(v.number()))),
	triggered_points: v.nullable(v.array(v.number())),
	triggered_dates: v.nullable(v.array(v.string())),
	interval: v.nullable(v.string()),
	triggered_metadata: v.nullable(v.record(v.string(), v.unknown())),
	notification_sent_at: v.nullable(Instant),
	deliveries: describe(
		v.nullable(v.array(AlertDelivery)),
		"A receipt for each destination that took its event; null where none did",
	),
});

export const Alert = v.object({
	id: v.string(),
	created_by: describe(v.string(), "The token that made it, or `oauth:<id>`"),
	created_at: Instant,
	insight: describe(v.nullable(v.number()), "The saved insight's id; null for a live alert"),
	insight_short_id: v.nullable(v.string()),
	insight_display_name: v.nullable(v.string()),
	name: v.string(),
	threshold: v.nullable(
		v.object({
			id: v.string(),
			created_at: Instant,
			name: v.string(),
			configuration: v.record(v.string(), v.unknown()),
		}),
	),
	condition: v.nullable(v.record(v.string(), v.unknown())),
	state: describe(
		v.picklist(["Firing", "Not firing", "Errored", "Snoozed"]),
		"`Firing` notifies on every breached check; recovery is silent",
	),
	enabled: v.boolean(),
	last_notified_at: v.nullable(Instant),
	last_checked_at: v.nullable(Instant),
	schedule_start_time: v.nullable(v.string()),
	next_check_at: describe(
		v.nullable(Instant),
		"When it is next due; null before its first check, which is due at once",
	),
	checks: v.optional(
		describe(
			v.array(AlertCheck),
			"One alert's: newest first, as the checks parameters ask. A list's: those that flagged anomalous points",
		),
	),
	checks_total: v.optional(describe(v.number(), "One alert's: how many checks the dates select")),
	config: v.nullable(v.record(v.string(), v.unknown())),
	detector_config: v.nullable(v.record(v.string(), v.unknown())),
	evaluation_delay_intervals: v.number(),
	calculation_interval: describe(v.string(), "`live` for a live alert"),
	snoozed_until: v.nullable(Instant),
	skip_weekend: v.nullable(v.boolean()),
	schedule_restriction: v.nullable(v.record(v.string(), v.unknown())),
	last_value: describe(
		v.nullable(v.number()),
		"The newest check's value; a live alert's, what it was last judged on",
	),
	search_match_type: v.optional(v.picklist(["exact", "similar"])),
	live: v.optional(
		describe(
			v.object({
				event: v.string(),
				filters: v.record(v.string(), v.unknown()),
				condition: v.record(v.string(), v.unknown()),
				first_seen_values: v.optional(v.number()),
				halted: v.nullable(v.string()),
				read_at: v.optional(v.nullable(v.string())),
				read_error: v.optional(v.nullable(v.string())),
			}),
			"A live alert's event, filters and condition",
		),
	),
	notify_resolve: v.optional(
		describe(v.boolean(), "A live alert's: whether its firing's end is told"),
	),
	renotify_interval_minutes: v.optional(
		describe(v.nullable(v.number()), "A live alert's: how long a firing waits to tell again"),
	),
	provisional: v.optional(
		describe(v.literal(true), "A live alert's: counted as stored, before the table commits"),
	),
	destination_types: v.optional(
		describe(
			v.array(v.picklist(["webhook", "slack", "teams", "discord", "email"])),
			"A list's, with `destinations=true` (and `hog_function:read`): the kinds of its own destinations that are on, each once",
		),
	),
});

export const AlertList = v.object({ alerts: v.array(Alert) });

export const AlertSimulateRequest = v.strictObject({
	insight: describe(v.union([integer(1), v.string()]), "The saved insight, by id or short id"),
	detector_config: v.optional(
		describe(
			DetectorConfig,
			'Left out, a daily z-score: `{"type": "zscore", "threshold": 0.95, "window": 90, "preprocessing": {"diffs_n": 1}}`',
		),
	),
	series_index: v.optional(describe(v.number(), "Which series, without a breakdown; 0 by default")),
	date_from: v.optional(
		v.nullable(
			describe(
				v.string(),
				"How far back, a relative date such as `-30d`: the detector's own history where that reaches further",
			),
		),
	),
	config: v.optional(v.nullable(v.unknown())),
	evaluation_delay_intervals: ALERT_FIELDS.evaluation_delay_intervals,
});

const SimulatedSeries = {
	data: v.array(v.nullable(v.number())),
	dates: v.array(v.string()),
	scores: describe(v.array(v.nullable(v.number())), "Null where a point was not scored"),
	triggered_indices: v.array(v.number()),
	triggered_dates: v.array(v.string()),
	total_points: v.number(),
	anomaly_count: v.number(),
	sub_detector_scores: v.optional(
		v.array(v.object({ type: v.string(), scores: v.array(v.nullable(v.number())) })),
	),
};

export const AlertSimulation = v.object({
	...SimulatedSeries,
	interval: v.nullable(v.string()),
	breakdown_results: v.optional(
		describe(
			v.array(v.object({ label: v.string(), ...SimulatedSeries })),
			"With a breakdown: each value's, 25 at most",
		),
	),
	evaluation_delay_intervals: v.optional(v.number()),
	evaluated_interval_start: v.optional(v.string()),
	evaluated_interval_end: v.optional(v.string()),
	evaluated_interval_timezone: v.optional(v.string()),
});

export const AlertTestDelivery = v.object({
	destination_count: describe(v.number(), "The alert's active destinations it was sent to"),
	email_recipient_count: describe(v.literal(0), "Always 0: there is no email here"),
	failed_delivery_channels: v.array(v.string()),
});

export const AlertDestinationRequest = v.strictObject({
	type: describe(
		v.picklist(["webhook", "teams", "discord", "email", "slack"]),
		"`webhook`, `slack`, `teams` and `discord` (with `webhook_url`: Slack's an incoming webhook's, `https://hooks.slack.com/services/…`), `email` (with `email_addresses`, sent through the deployment's Email Service); `slack` with `slack_workspace_id` and `slack_channel_id`, reuses a channel connected via Slack OAuth in this project",
	),
	webhook_url: v.optional(
		describe(
			v.string(),
			"Where a webhook, or a Slack, Teams or Discord channel's incoming webhook, posts: kept a secret for Slack",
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

export const AlertDestinationCreated = v.object({
	hog_function_ids: describe(
		v.array(v.string()),
		"The functions made, one an event the destination hears",
	),
});

export const AlertDestinationDelete = v.strictObject({
	hog_function_ids: describe(
		v.pipe(v.array(v.string()), v.minLength(1)),
		"A destination's whole group, as a read lists it",
	),
});
