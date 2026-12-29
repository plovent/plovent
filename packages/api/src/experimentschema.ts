/**
 * Saved experiments' requests and answers (API.md §5.39): PostHog's
 * experiment, shared metric and holdout shapes (`ExperimentSerializer`,
 * `ExperimentSavedMetric`, `ExperimentHoldout` and their OpenAPI types at
 * `019dfc5109`) in this API's names, for the OpenAPI document and the
 * readers in `savedexperiments.ts`. A metric is the `experiment` question's
 * (§5.18), with what names it.
 */

import * as v from "valibot";
import type { OperationId } from "./operations.ts";
import { Experiment as ExperimentQuestion, ExperimentMetric, ExperimentStats } from "./schema.ts";

/**
 * An experiment's `cookieless` as it may be set (§5.46): `visits` or
 * `control`; the retired `visit_days` refused, saying why.
 */
const CookielessSetting = v.pipe(
	v.picklist(["control", "visits", "visit_days"]),
	v.check(
		(mode) => mode !== "visit_days",
		"`visit_days` is retired: it split cookieless visitors by a hash of their address and browser, which needs consent where it is asked; `visits` keeps a visit's variant where the law allows, `control` holds them (§5.46)",
	),
	v.transform((mode) => mode as "control" | "visits"),
);

const describe = <T extends v.GenericSchema>(schema: T, text: string) =>
	v.pipe(schema, v.description(text));

const integer = (min: number, max?: number) =>
	max === undefined
		? v.pipe(v.number(), v.integer(), v.minValue(min))
		: v.pipe(v.number(), v.integer(), v.minValue(min), v.maxValue(max));

const text = (max: number) => v.pipe(v.string(), v.maxLength(max));
const name = (max = 400) => v.pipe(v.string(), v.minLength(1), v.maxLength(max));
const list = <T extends v.GenericSchema>(item: T, min: number, max: number) =>
	v.pipe(v.array(item), v.minLength(min), v.maxLength(max));

const Percentage = v.pipe(v.number(), v.minValue(0), v.maxValue(100));

const GroupTypeIndex = describe(integer(0, 4), "A group type, by its index");

/** An instant as an experiment's dates are written: ISO 8601, with an offset. */
const Date8601 = describe(v.string(), "ISO 8601, with an offset: `2026-10-01T09:00:00Z`");

/** The question's step: an event, an action or any event, and its filters. */
const Step = (ExperimentQuestion.entries.exposure as v.OptionalSchema<v.GenericSchema, undefined>)
	.wrapped;

/** The question's breakdowns: up to three. */
const Breakdowns = (
	ExperimentQuestion.entries.breakdowns as v.OptionalSchema<v.GenericSchema, undefined>
).wrapped;

/** What names a metric, beside the question's: its uuid, the server's, its name and goal, its breakdowns. */
const METRIC_NAMING = {
	uuid: v.optional(
		describe(
			text(200),
			"The server's: given when it is made, kept when sent back; one missing, empty or used already is given anew",
		),
	),
	name: v.optional(v.nullable(text(400))),
	goal: v.optional(
		describe(
			v.picklist(["increase", "decrease"]),
			"Whether more is better: `increase` unless said. The significance event's chance to win is turned for `decrease`.",
		),
	),
	breakdowns: v.optional(v.nullable(Breakdowns)),
	fingerprint: v.optional(
		v.nullable(
			describe(
				v.string(),
				"As answered, the server's: a metric sent back as read keeps it, and it is ignored",
			),
		),
	),
};

const metricVariant = ExperimentMetric.pipe[0];

/**
 * A metric as an experiment keeps it: one of the `experiment` question's
 * four (`mean`, `funnel`, `ratio`, `retention`, §5.18), and what names it.
 */
export const ExperimentMetricDoc = describe(
	v.variant(
		"type",
		metricVariant.options.map((option) =>
			v.strictObject({ ...option.entries, ...METRIC_NAMING }),
		) as unknown as typeof metricVariant.options,
	),
	"One of the `experiment` question's metrics (API.md §5.18): `mean`, `funnel`, `ratio` or `retention`; and its `uuid`, `name`, `goal` and `breakdowns`.",
);

/** A shared metric's metric: no breakdowns of its own, which each link sets. */
export const SharedMetricDoc = describe(
	v.variant(
		"type",
		metricVariant.options.map((option) =>
			v.strictObject({
				...option.entries,
				uuid: METRIC_NAMING.uuid,
				name: METRIC_NAMING.name,
				goal: METRIC_NAMING.goal,
			}),
		) as unknown as typeof metricVariant.options,
	),
	"One of the `experiment` question's metrics (API.md §5.18), with its `uuid`, the server's, a `name` and a `goal`: an experiment linking it sets its breakdowns.",
);

/** A variant and its share: PostHog's `{key, rollout_percentage}`, or its `split_percent`, which wins. */
export const ExperimentVariantRequest = v.strictObject({
	key: describe(name(400), "Letters, digits, `_` and `-`; `Control` in another case is `control`"),
	rollout_percentage: v.optional(describe(Percentage, "Its share of the split, 0 to 100")),
	split_percent: v.optional(describe(Percentage, "PostHog's other name for its share, which wins")),
	props: v.optional(
		describe(
			v.record(v.string(), v.unknown()),
			"A `slot` experiment's test variant's: the props its slot renders with, checked against the deployed catalogue's schema for it, no locked prop among them (§5.52). Never the control's, which is the code's own",
		),
	),
	assets: v.optional(
		describe(
			v.array(v.unknown()),
			"A `slot` experiment's test variant's: the assets it names, each `{id, sha256, w, h}`",
		),
	),
	brand: v.optional(
		v.nullable(
			describe(
				v.string(),
				"A `slot` experiment's test variant's: the brand pack's hash it was written under",
			),
		),
	),
	checks: v.optional(
		v.nullable(describe(v.string(), "A `slot` experiment's test variant's: its checks' id")),
	),
});

/** An experiment's link to a shared metric. */
export const SavedMetricLink = v.strictObject({
	id: describe(integer(1), "The shared metric's id"),
	type: v.optional(
		describe(
			v.picklist(["primary", "secondary"]),
			"Where the experiment shows it: `primary` unless said",
		),
	),
	breakdowns: v.optional(v.nullable(Breakdowns)),
	breakdown_limit: v.optional(
		v.nullable(
			describe(
				integer(1, 1000),
				"How many breakdown combinations to keep before grouping the rest under Other",
			),
		),
	),
	breakdown_attribution: v.optional(
		v.nullable(describe(v.unknown(), "PostHog's funnel breakdown attribution: not built (501)")),
	),
	breakdown_attribution_step: v.optional(
		v.nullable(describe(v.unknown(), "PostHog's attribution step: not built (501)")),
	),
});

const CONCLUSION = v.picklist(["won", "lost", "inconclusive", "stopped_early", "invalid"]);

/** A minimum detectable effect: a percentage of the baseline, as PostHog's calculator takes it. */
const Effect = describe(
	v.pipe(v.number(), v.gtValue(0), v.maxValue(10_000)),
	"The smallest change the primary metric is sized to detect, a percentage of its baseline, as PostHog's calculator takes it: 5 for a 5% lift. 30 unless set, PostHog's default",
);

/**
 * PostHog's `running_time_calculation` (`ExperimentService.RUNNING_TIME_CALCULATION_KEYS`
 * at `7010e51`): its keys and none other.
 */
export const RunningTimeCalculation = describe(
	v.strictObject({
		minimum_detectable_effect: v.optional(v.nullable(Effect)),
		recommended_running_time: v.optional(
			v.nullable(describe(v.number(), "The days it was sized to run: kept at launch")),
		),
		recommended_sample_size: v.optional(
			v.nullable(
				describe(
					v.number(),
					"The total sample, every variant's, it was sized for: kept at launch, in people, exposures as counted, a sampled project's draws counted in those they stood for (§3.10)",
				),
			),
		),
		exposure_estimate_config: v.optional(
			v.nullable(
				describe(v.record(v.string(), v.unknown()), "PostHog's interface's, kept as sent"),
			),
		),
	}),
	"PostHog's running-time calculator state: the effect its primary metric is sized for, and the sample and days its estimate gave at launch, which its verdict sizes by until its own control can (§5.39)",
);

/** Plovent's limit on how long one runs: past it, undecided, its verdict is a final `inconclusive`. */
const MaxDurationDays = describe(
	integer(1, 365),
	"Plovent's: the days it may run. Past them, a verdict not yet decided is a final `inconclusive`, and an estimate past them warns; 28 unless set",
);

/** What a create and a change take alike. */
const WRITTEN = {
	description: v.optional(v.nullable(text(3000))),
	variants: v.optional(
		describe(
			list(ExperimentVariantRequest, 0, 100),
			"Its flag's experiment rule's variants: 2 to 20, their shares adding up to 100; `control` and `test` at 50 each unless sent. On another service's flag, what it splits people into and their expected shares.",
		),
	),
	rollout_percentage: v.optional(
		describe(Percentage, "The share of the people its rule targets who enter it: 100 unless sent"),
	),
	aggregation_group_type_index: v.optional(
		v.nullable(describe(GroupTypeIndex, "Groups of this type are split, in place of people")),
	),
	holdout_id: v.optional(
		v.nullable(describe(integer(1), "A holdout of the project's: its share of people is held out")),
	),
	start_date: v.optional(v.nullable(Date8601)),
	end_date: v.optional(v.nullable(Date8601)),
	metrics: v.optional(v.nullable(v.array(ExperimentMetricDoc))),
	metrics_secondary: v.optional(v.nullable(v.array(ExperimentMetricDoc))),
	saved_metrics: v.optional(v.nullable(v.array(SavedMetricLink))),
	primary_metrics_ordered_uuids: v.optional(
		v.nullable(
			describe(
				v.array(name(200)),
				"A display hint: each uuid once; one no metric has is left alone",
			),
		),
	),
	secondary_metrics_ordered_uuids: v.optional(v.nullable(v.array(name(200)))),
	bandit: v.optional(
		v.nullable(
			describe(
				v.strictObject({
					control_share: v.optional(
						describe(
							v.number(),
							"The control's fixed share, percent, 5 to 50: the concurrent baseline the verdict rests on; even unless sent",
						),
					),
					attribution_hours: v.optional(
						describe(
							v.number(),
							"How long after their exposure an outcome counts, whole hours, 1 to 168: 1 unless sent. Only closed windows are read",
						),
					),
					cadence: v.optional(
						describe(
							v.picklist(["auto", "hourly", "daily"]),
							"How often it updates: `auto`, the default, hourly from 2,400 exposed a day, else daily",
						),
					),
					priors: v.optional(
						describe(
							list(v.strictObject({ key: name(400), lift: v.number(), n: v.number() }), 0, 20),
							"A test variant's prior, as variant triage gives it (`{lift, n}`): its rate a share above or below the control's, worth at most 10 observations",
						),
					),
					paused: v.optional(
						describe(
							v.boolean(),
							"Stops it adapting, its split held at its last version; `false` lets it go on. Once launched, the only setting that changes",
						),
					),
					optimizer: v.optional(
						v.nullable(
							describe(
								v.strictObject({
									max_arms: v.optional(
										describe(
											v.number(),
											"Arms live at once, the control among them: 3 to 6, 6 unless sent",
										),
									),
								}),
								"A slot experiment's (§5.59's optimizer): it keeps testing — an arm past its protection (5 days and 200 matured units) whose chance of beating the control is under 5%, or of being the best under 1%, three updates running is dropped (cut, its people shown the control); a proposed slot variant whose checks passed is added (`add_arm`) where it has room, one a week. `{}` for the defaults, a draft's only; null for a plain bandit",
							),
						),
					),
					contextual: v.optional(
						v.nullable(
							describe(
								v.strictObject({
									holdout_share: v.optional(v.number()),
									uniform_share: v.optional(v.number()),
									lookback_days: v.optional(v.number()),
									min_conversions: v.optional(v.number()),
								}),
								"§5.59's contextual: once every arm has `min_conversions` (1,000) conversions in `lookback_days` (14), visitors are shown the arm a per-arm logistic model of their `$request.*` context draws (Thompson); `holdout_share` (5%) held in the control, `uniform_share` (10%) random. Not in strict-consent countries. Its metric a one-step funnel; not with an optimizer. A draft's only; null for none",
							),
						),
					),
				}),
				"Plovent's (§5.59): its split adapts as a bandit — batched Thompson sampling over its first primary metric (a mean, or a conversion), the control's share fixed, each test variant floored at 2% and never more than doubled an update — after a burn-in of 100 matured units an arm and a day. Each visitor keeps the version current when their id was made. `{}` for the defaults, a draft's only; null makes it a fixed split again",
			),
		),
	),
	excluded_variants: v.optional(v.nullable(v.array(name(400)))),
	exposure: v.optional(v.nullable(Step)),
	activation: v.optional(v.nullable(Step)),
	multiple_variants: v.optional(v.picklist(["exclude", "first_seen"])),
	cookieless: v.optional(
		describe(
			CookielessSetting,
			"Plovent's: how it treats cookieless visitors, those not yet asked or who have not answered where consent is asked (§5.46). `visits`, the default: where the project keeps visits (`consent_visit_countries`: the UK, France, the Netherlands and Switzerland unless set), each visit is drawn a variant at random, kept for the visit in a first-party session cookie holding the experiment's id and the variant alone, and counted by visit day, one participant a day, for metrics reached within the day — a conversion window of a day or less — and left out of those spanning days, results showing each segment beside the verdict; elsewhere each gets its control, unsplit, uncounted. A router keeps no visit: there `visits` is `control`. `control`: while it runs, each gets its control, unsplit, and none is counted; its results are its stable visitors', and say how many visit days were held out. `visit_days`, which split them by a daily hash of their address and browser, is retired (2026-11-23) as needing consent where it is asked: refused, and an experiment saved with it is run, and read, as `visits`. Either way, a visitor who says yes keeps what they were shown. Changed at any time, from then on",
		),
	),
	filter_test_accounts: v.optional(
		describe(
			v.boolean(),
			"Its exposures leave out the project's test accounts (§5.16): as the project's `test_account_filters_default_checked` says unless sent, on unless set",
		),
	),
	stats: v.optional(v.nullable(ExperimentStats)),
	baseline: v.optional(v.nullable(name(400))),
	only_matured: v.optional(v.boolean()),
	running_time_calculation: v.optional(v.nullable(RunningTimeCalculation)),
	max_duration_days: v.optional(v.nullable(MaxDurationDays)),
	conclusion: v.optional(v.nullable(CONCLUSION)),
	conclusion_comment: v.optional(v.nullable(text(4000))),
	archived: v.optional(v.boolean()),
	tags: v.optional(describe(list(name(255), 0, 100), "Lower-cased, each once")),
};

export const ExperimentRequest = v.strictObject({
	name: name(400),
	type: v.optional(
		describe(
			v.picklist(["product", "web", "slot"]),
			"`product` unless sent; `web`, one posthog-js runs on the page (§5.21); `slot`, a Generative Slot's variants, rendered by the site from its flag's values (§5.52). Fixed once made",
		),
	),
	slot: v.optional(
		describe(
			name(100),
			"A `slot` experiment's slot, one of the deployed catalogue's (`GET /v0/slots`); it makes its own flag, its control `{slot}` and each test variant's value made from its `props`. Fixed once made",
		),
	),
	feature_flag_key: describe(
		name(400),
		"Its flag: one of the project's, adopted as it is; else made, off until it launches",
	),
	experiment_id: v.optional(
		describe(
			integer(1),
			"Which of an existing flag's experiment rules, where it has more than one",
		),
	),
	external: v.optional(
		describe(
			v.boolean(),
			"Its flag is another service's (`@plovent/openfeature`): none is kept here, and only its dates move",
		),
	),
	...WRITTEN,
	deleted: v.optional(describe(v.boolean(), "Made deleted, as PostHog's create takes it")),
	dry_run: v.optional(
		describe(
			v.boolean(),
			"Checked as it would be made, the agent policy's judgment too, with its estimate (`POST /v0/experiments/estimate`), and nothing made",
		),
	),
});

export const ExperimentChange = v.strictObject({
	name: v.optional(name(400)),
	type: v.optional(v.picklist(["product", "web", "slot"])),
	slot: v.optional(name(100)),
	feature_flag_key: v.optional(name(400)),
	...WRITTEN,
	deleted: v.optional(describe(v.boolean(), "Deletes it, or, `false`, restores it")),
	version: v.optional(
		v.nullable(
			describe(
				integer(0),
				"The version read: another kept is a conflict (409). Without it, the last write wins",
			),
		),
	),
	update_feature_flag_params: v.optional(
		describe(v.boolean(), "A running experiment's flag config is written only with this"),
	),
});

/** The version a lifecycle action's writer read: another is a conflict (409), as `PATCH`'s `version` is. */
const ExpectedVersion = v.optional(
	describe(
		v.pipe(v.number(), v.integer(), v.minValue(0)),
		"The experiment's version the writer read, 0 for one never changed: another is a conflict (409), so no change is lost",
	),
);

/** A lifecycle action that takes nothing else: its expected version, where sent. */
export const ExperimentActionRequest = v.strictObject({ expected_version: ExpectedVersion });

export const ExperimentLaunchRequest = v.strictObject({
	expected_version: ExpectedVersion,
	dry_run: v.optional(
		describe(
			v.boolean(),
			"Answer the experiment as the launch would leave it, whether the agent policy allows it, whom its flag would reach, and its estimate (§5.45), and write nothing",
		),
	),
	acknowledge_unrendered: v.optional(
		describe(
			v.boolean(),
			"A slot experiment's: launch a variant whose page was not rendered against the control, or whose render is still pending, knowing nothing showed how it looks (§5.52). A person's alone: a limited credential's launch of one is refused whatever it says",
		),
	),
});

/** PostHog's `RunningTimeBaselineStatsSerializer`: the control's sums, from which its baseline and variance are derived. */
const BaselineStats = describe(
	v.strictObject({
		number_of_samples: integer(0),
		sum: v.number(),
		sum_squares: v.optional(v.number()),
		denominator_sum: v.optional(v.nullable(v.number())),
		denominator_sum_squares: v.optional(v.nullable(v.number())),
		numerator_denominator_sum_product: v.optional(v.nullable(v.number())),
		step_counts: v.optional(v.array(v.number())),
	}),
	"Raw control-group statistics, PostHog's: the baseline and variance are derived from them",
);

const EstimateDays = describe(
	integer(1, 90),
	"How many days back its eligible traffic is read, to the hour: 14 unless said",
);
const Power = describe(
	v.pipe(v.number(), v.minValue(0.5), v.maxValue(0.99)),
	"The chance it sees the effect it is sized for, where there is one: 0.8 unless said, PostHog's",
);
const Traffic = describe(
	Step,
	'A proxy for its exposure, before its flag is asked: whose events are its eligible traffic, such as views of the pages it changes, `{"event": "$pageview", "properties": [...]}`',
);
const Run = {
	dry_run: v.optional(describe(v.boolean(), "Its measurement priced, nothing read")),
	refresh: v.optional(v.boolean()),
	max_bytes: v.optional(describe(integer(1), "Its measurement's budget")),
};

/**
 * `POST /v0/experiments/estimate`: PostHog's calculator's inputs
 * (`RunningTimeCalculationInputSerializer` at `7010e51`), or an experiment
 * as it would be written, measured over its eligible traffic.
 */
export const ExperimentEstimateRequest = v.strictObject({
	metric: v.optional(
		describe(
			ExperimentMetricDoc,
			"A metric as an experiment writes it (§5.18), measured over its eligible traffic as the experiment would read it: its baseline, and its variance",
		),
	),
	metric_type: v.optional(
		describe(
			v.picklist(["funnel", "mean_count", "mean_sum_or_avg", "ratio", "retention"]),
			"PostHog's: what `baseline_value` or `baseline_stats` is of. From `metric` where sent",
		),
	),
	minimum_detectable_effect: v.optional(Effect),
	number_of_variants: v.optional(
		describe(integer(2, 20), "Variants, the control among them: 2 unless `variants` says"),
	),
	exposure_rate_per_day: v.optional(
		v.nullable(
			describe(
				v.pipe(v.number(), v.minValue(0)),
				"PostHog's: exposures expected a day, every variant at its rollout. Without, measured",
			),
		),
	),
	baseline_value: v.optional(
		v.nullable(
			describe(
				v.number(),
				"PostHog's: a conversion rate, 0 to 1; a mean per exposed one; or a ratio",
			),
		),
	),
	variance: v.optional(
		v.nullable(
			describe(
				v.number(),
				"PostHog's: the variance per exposed one; a count's twice its mean and a sum's a quarter of its square unless sent",
			),
		),
	),
	baseline_stats: v.optional(v.nullable(BaselineStats)),
	feature_flag_key: v.optional(
		describe(name(400), "The flag whose every call is its eligible traffic, where it is asked yet"),
	),
	exposure: v.optional(v.nullable(Step)),
	traffic: v.optional(Traffic),
	days: v.optional(EstimateDays),
	variants: v.optional(list(ExperimentVariantRequest, 2, 20)),
	rollout_percentage: v.optional(
		describe(Percentage, "The share of the eligible it enrolls: 100 unless said"),
	),
	stats: v.optional(v.nullable(ExperimentStats)),
	power: v.optional(Power),
	max_duration_days: v.optional(MaxDurationDays),
	cookieless: v.optional(CookielessSetting),
	filter_test_accounts: v.optional(
		describe(
			v.boolean(),
			"As the project's `test_account_filters_default_checked` says unless sent",
		),
	),
	...Run,
});

/** `POST /v0/experiments/{id}/estimate`: its own metric, split, rollout, statistics and limit, unless said. */
export const SavedExperimentEstimateRequest = v.strictObject({
	metric: v.optional(describe(name(200), "A metric's uuid: its first primary metric unless said")),
	traffic: v.optional(Traffic),
	days: v.optional(EstimateDays),
	minimum_detectable_effect: v.optional(Effect),
	power: v.optional(Power),
	...Run,
});

export const ExperimentEndRequest = v.strictObject({
	conclusion: v.optional(v.nullable(CONCLUSION)),
	conclusion_comment: v.optional(v.nullable(text(4000))),
	expected_version: ExpectedVersion,
});

export const ExperimentAddArmRequest = v.strictObject({
	variant_key: describe(
		name(400),
		"A candidate: a slot variant proposed into the running optimizer (`POST /v0/slots/{key}/proposals`), its checks passed",
	),
	expected_version: ExpectedVersion,
	dry_run: v.optional(
		describe(
			v.boolean(),
			"Answer the experiment as the arm's entry would leave it, and whether the agent policy allows it, and write nothing",
		),
	),
});

export const ExperimentShipRequest = v.strictObject({
	variant_key: name(400),
	release_to_everyone: v.optional(
		describe(
			v.boolean(),
			"Its rule then targets everyone, at 100%, before the flag's other rules, its holdout kept",
		),
	),
	acknowledge_cut: v.optional(
		describe(
			v.boolean(),
			"Ship a variant its guardrails cut all the same: refused 409 `variant_cut` without it, and a limited credential's ship of one is a person's to decide (§5.45)",
		),
	),
	conclusion: v.optional(v.nullable(CONCLUSION)),
	conclusion_comment: v.optional(v.nullable(text(4000))),
	expected_version: ExpectedVersion,
	dry_run: v.optional(
		describe(
			v.boolean(),
			"Answer the experiment as the ship would leave it, whether the agent policy allows it, and whom its flag would reach (§5.45), and write nothing",
		),
	),
});

export const ExperimentArchiveRequest = v.strictObject({
	disable_feature_flag: v.optional(
		describe(
			v.boolean(),
			"Its flag turned off too, unless another live experiment uses it: needs `feature_flag:write`",
		),
	),
});

export const ExperimentDuplicateRequest = v.strictObject({
	feature_flag_key: v.optional(
		v.pipe(
			v.string(),
			v.maxLength(400),
			v.description(
				"A new flag's key; or an existing flag's, adopted. Without it, it reads its source's rule",
			),
		),
	),
	name: v.optional(name(400)),
});

export const ExperimentBackfillRequest = v.strictObject({
	metric: describe(name(200), "The metric's uuid"),
	dry_run: v.optional(describe(v.boolean(), "Its price, every day's added up: nothing asked")),
	max_bytes: v.optional(describe(integer(1), "Each day's question's budget")),
});

export const SavedMetricRequest = v.strictObject({
	name: name(400),
	description: v.optional(v.nullable(text(400))),
	metric: SharedMetricDoc,
	tags: v.optional(list(name(255), 0, 100)),
});

export const SavedMetricChange = v.strictObject({
	name: v.optional(name(400)),
	description: v.optional(v.nullable(text(400))),
	metric: v.optional(SharedMetricDoc),
	tags: v.optional(list(name(255), 0, 100)),
});

export const HoldoutRequest = v.strictObject({
	name: name(400),
	description: v.optional(v.nullable(text(400))),
	exclusion_percentage: describe(
		Percentage,
		"The share of people held out of every experiment whose rule names it",
	),
});

export const HoldoutChange = v.strictObject({
	name: v.optional(name(400)),
	description: v.optional(v.nullable(text(400))),
	exclusion_percentage: v.optional(Percentage),
});

// ---------------------------------------------------------------------------
// Answers, as the document shows them.

const Json = v.record(v.string(), v.unknown());

export const SavedExperiment = describe(
	v.object({
		id: v.number(),
		type: v.picklist(["product", "web", "slot"]),
		slot: v.optional(
			v.pipe(
				v.nullable(v.string()),
				v.description("A `slot` experiment's slot (§5.52); absent on another type"),
			),
		),
		name: v.string(),
		description: v.nullable(v.string()),
		feature_flag_key: v.string(),
		feature_flag: v.nullable(Json),
		external: v.boolean(),
		variants: v.array(v.object({ key: v.string(), rollout_percentage: v.number() })),
		rollout_percentage: v.nullable(v.number()),
		aggregation_group_type_index: v.nullable(v.number()),
		holdout_id: v.nullable(v.number()),
		holdout: v.nullable(Json),
		start_date: v.nullable(v.string()),
		end_date: v.nullable(v.string()),
		status: v.picklist(["draft", "running", "paused", "stopped"]),
		archived: v.boolean(),
		deleted: v.boolean(),
		conclusion: v.nullable(v.string()),
		conclusion_comment: v.nullable(v.string()),
		metrics: v.optional(v.array(Json)),
		metrics_secondary: v.optional(v.array(Json)),
		saved_metrics: v.optional(v.array(Json)),
		running_time_calculation: v.optional(Json),
		max_duration_days: v.optional(v.nullable(v.number())),
		bandit: v.optional(
			describe(
				v.nullable(Json),
				"Plovent's (§5.59), a bandit's state: its settings, its split now by variant (`weights`, version `version`), its last versions (`versions`, of `version_count`), what its last update came to (`last`: written, burn_in, unchanged, paused, failed or full, each arm's matured units, mean by version and chance of being the best) and when the next is due; null for a fixed split",
			),
		),
		soak: v.optional(
			describe(
				v.nullable(v.object({ variant: v.string(), started_at: v.string(), ends_at: v.string() })),
				"Plovent's (§5.54): the soak its last ship started, the variant served with its guardrails on for 7 days before its flag may graduate; null before a ship",
			),
		),
		version: v.number(),
		created_at: v.string(),
		created_by: v.string(),
		updated_at: v.string(),
		dry_run: v.optional(v.boolean()),
		estimate: v.optional(
			v.nullable(
				describe(
					Json,
					"A create's and a launch's, real or dry: how long it needs (`ExperimentEstimate`), or `{\"error\"}` where it could not be made; the write stands either way",
				),
			),
		),
	}),
	"A saved experiment: its flag's rule as it splits people now, its metrics with their fingerprints, and its settings, PostHog's in this API's names (§5.39).",
);

/** How long an experiment needs (§5.39): PostHog's calculator's answer, and Plovent's. */
export const ExperimentEstimate = describe(
	v.object({
		metric: v.nullable(v.object({ uuid: v.nullable(v.string()), name: v.nullable(v.string()) })),
		metric_type: v.string(),
		baseline_value: v.nullable(v.number()),
		variance: v.nullable(v.number()),
		recommended_sample_size: describe(
			v.nullable(v.number()),
			"PostHog's: the total sample, every variant's, in people, as exposures are counted",
		),
		recommended_running_time_days: describe(
			v.nullable(v.number()),
			"PostHog's: that total over exposures a day",
		),
		minimum_detectable_effect: v.number(),
		alpha: v.number(),
		power: v.number(),
		sequential: v.boolean(),
		sample_size_per_variant: describe(
			v.nullable(v.number()),
			"The people each variant needs: of a sampled project, the kept it needs, counted in the people each stands for (§3.10)",
		),
		baseline_source: v.nullable(v.picklist(["given", "measured", "results"])),
		traffic: v.nullable(Json),
		exposure_rate_per_day: v.nullable(v.number()),
		rollout_percentage: v.number(),
		weights: v.array(v.number()),
		days: describe(
			v.nullable(v.number()),
			"Days until every variant has its sample, at its rollout and split: from its start, for one running",
		),
		days_at_full_rollout: v.nullable(v.number()),
		days_elapsed: v.optional(v.number()),
		days_remaining: v.optional(v.nullable(v.number())),
		max_duration_days: v.number(),
		concludes: v.nullable(v.boolean()),
		guardrails: Json,
		recommendation: describe(
			v.nullable(v.picklist(["experiment", "guarded_rollout"])),
			"What to run: an experiment where it can conclude within its limit, else a guarded rollout",
		),
		warning: v.nullable(v.string()),
		sampled: v.optional(
			describe(
				v.object({ people_per_kept: v.number(), kept_per_variant: v.nullable(v.number()) }),
				"Of a sampled project only (§3.10): the people each kept one stands for, and the kept a variant needs, its statistics' draws, which `sample_size_per_variant` counts in people",
			),
		),
	}),
	"How long an experiment needs: the sample a variant needs for the effect it is sized for, at its level and power, and the days that takes on its eligible traffic; its guardrails' days to `min_exposures`; and which to run (§5.39)",
);

export const ExperimentEstimateAnswer = v.object({
	estimate: v.nullable(ExperimentEstimate),
	dry_run: v.optional(v.boolean()),
	meta: v.optional(Json),
});

/** What an experiment's results say to do (§5.39). */
export const ExperimentVerdict = describe(
	v.object({
		decision: v.picklist(["ship", "keep_control", "keep_running", "inconclusive"]),
		final: v.boolean(),
		reason: v.nullable(
			v.picklist([
				"trade_off",
				"not_enough_traffic",
				"past_max_duration",
				"ended",
				"early_significance",
				"harmed",
				"unsized",
				"maturing",
				"bandit_early",
			]),
		),
		variant: v.nullable(v.string()),
		metric: Json,
		difference: v.picklist(["relative", "absolute"]),
		projected_days: v.nullable(v.number()),
		sized_for: Json,
		variants: describe(
			v.array(Json),
			"Each test variant against the control: `wins`, `loses`, `flat`, `open` or `insufficient`, its lift and its interval, the effects the data still allow",
		),
		harmed: v.array(Json),
		maturity: describe(
			v.nullable(
				v.object({
					least_share: v.nullable(v.number()),
					needed: v.number(),
					only_matured: v.boolean(),
					complete_at: v.nullable(v.string()),
				}),
			),
			"Of a deciding metric with a window: the least share of an arm's exposed whose window has passed, the share it needs to decide (half; `only_matured` results need none), and, once ended, when every window from an exposure has passed. Under it the decision is `keep_running`, `maturing` (§5.18)",
		),
		bandit: v.optional(
			describe(
				v.string(),
				"A bandit's (§5.59): its effect sizes are approximate, each variant read by version against its fixed control, which ship or keep rests on; no winner before 7 days (`bandit_early`)",
			),
		),
		recommendation: v.string(),
	}),
	"The verdict on its first primary metric: ship a variant that wins, once that can be acted on; keep the control; keep running, with the days left; or inconclusive, and why (§5.39)",
);

export const SavedExperimentList = v.object({ experiments: v.array(Json), has_more: v.boolean() });

export const SavedExperimentResults = describe(
	v.object({
		experiment: v.object({ id: v.number(), status: v.string() }),
		results: v.array(Json),
		exposures: v.optional(Json),
		estimate: v.optional(Json),
		verdict: v.optional(
			v.nullable(
				describe(
					ExperimentVerdict,
					"What its results say to do; null where its first primary metric has no answer",
				),
			),
		),
	}),
	"Each metric's `experiment` answer, or its error in its place, and the verdict on them.",
);

export const SavedExperimentTimeseries = describe(
	v.object({
		metric: v.string(),
		fingerprint: v.nullable(v.string()),
		status: v.picklist(["pending", "failed", "completed", "partial"]),
		days: v.array(Json),
		computed_at: v.nullable(v.string()),
		backfill: v.nullable(Json),
	}),
	"A metric's points, a day each, its statistics worked out now.",
);

export const SavedExperimentBackfill = v.object({ backfill: Json, estimate: v.optional(Json) });

export const SavedMetricAnswer = v.object({
	id: v.number(),
	name: v.string(),
	description: v.nullable(v.string()),
	metric: Json,
	tags: v.array(v.string()),
	linked_experiments: v.array(
		v.object({ id: v.number(), name: v.string(), is_running: v.boolean() }),
	),
	created_at: v.string(),
	created_by: v.string(),
	updated_at: v.string(),
});

export const SavedMetricList = v.object({
	experiment_saved_metrics: v.array(Json),
	has_more: v.boolean(),
});

export const HoldoutAnswer = v.object({
	id: v.number(),
	name: v.string(),
	description: v.nullable(v.string()),
	exclusion_percentage: v.number(),
	created_at: v.string(),
	created_by: v.string(),
	updated_at: v.string(),
});

export const HoldoutList = v.object({ experiment_holdouts: v.array(Json), has_more: v.boolean() });

/** The components `openapi.ts` lists, by name. */
export const COMPONENTS = {
	ExperimentMetricDoc,
	SharedMetricDoc,
	ExperimentVariantRequest,
	SavedMetricLink,
	ExperimentRequest,
	ExperimentChange,
	ExperimentActionRequest,
	ExperimentLaunchRequest,
	ExperimentEstimateRequest,
	SavedExperimentEstimateRequest,
	ExperimentEstimate,
	ExperimentEstimateAnswer,
	ExperimentVerdict,
	ExperimentEndRequest,
	ExperimentShipRequest,
	ExperimentAddArmRequest,
	ExperimentArchiveRequest,
	ExperimentDuplicateRequest,
	ExperimentBackfillRequest,
	SavedMetricRequest,
	SavedMetricChange,
	HoldoutRequest,
	HoldoutChange,
	SavedExperiment,
	SavedExperimentList,
	SavedExperimentResults,
	SavedExperimentTimeseries,
	SavedExperimentBackfill,
	SavedMetricAnswer,
	SavedMetricList,
	HoldoutAnswer,
	HoldoutList,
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

type ExperimentOperation = Extract<
	OperationId,
	| "listExperiments"
	| "createExperiment"
	| "estimateExperiment"
	| "savedExperimentEstimate"
	| "experiment"
	| "updateExperiment"
	| "launchExperiment"
	| "endExperiment"
	| "shipExperimentVariant"
	| "pauseExperiment"
	| "addExperimentArm"
	| "resumeExperiment"
	| "resetExperiment"
	| "archiveExperiment"
	| "unarchiveExperiment"
	| "duplicateExperiment"
	| "experimentExposureCohort"
	| "experimentResults"
	| "experimentTimeseries"
	| "backfillExperimentTimeseries"
	| "listSavedMetrics"
	| "createSavedMetric"
	| "savedMetric"
	| "updateSavedMetric"
	| "deleteSavedMetric"
	| "listHoldouts"
	| "createHoldout"
	| "holdout"
	| "updateHoldout"
	| "deleteHoldout"
>;

/** What each saved experiment route does, takes and answers (API.md §5.39). */
export function experimentDocs(h: DocHelpers): Record<ExperimentOperation, Doc> {
	const { answer, body, failures, query, id } = h;
	const page = [
		query("limit", "1 to 1,000; default 100", { type: "integer", minimum: 1, maximum: 1000 }),
		query("offset", "How many to pass over", { type: "integer", minimum: 0 }),
	];
	const action = (summary: string, request?: Name) => ({
		summary,
		parameters: [id],
		...(request ? { requestBody: { required: false, ...body(request) } } : {}),
		responses: {
			"200": answer("The experiment", "SavedExperiment"),
			...failures(400, 401, 403, 404, 409),
		},
	});
	return {
		listExperiments: {
			summary:
				"The project's experiments, newest first, none deleted and none archived unless asked: PostHog's filters and orders",
			parameters: [
				query("status", "`draft`, `running`, `paused`, `stopped` (or `complete`), or `all`"),
				query("archived", "`true` for the archived ones; `false`, the default, for the rest"),
				query(
					"created_by_id",
					"Who made them: a token's id, a JSON list, or a comma-separated one",
				),
				query("feature_flag_id", "Those on this flag", { type: "integer" }),
				query("search", "In the name, any case"),
				query("event", "Those whose metrics count this event, directly or through an action"),
				query("tags", "A JSON list: those with any of them"),
				query("excluded_tags", "A JSON list: none of them"),
				query(
					"order",
					"`created_at`, `created_by`, `updated_at`, `name`, `start_date`, `end_date`, `duration`, `status` or `conclusion`; `-` before it for descending",
				),
				query("type", "`product` or `web`"),
				...page,
			],
			responses: {
				"200": answer("A page of experiments, without their metrics", "SavedExperimentList"),
				...failures(400, 401, 403, 404),
			},
		},
		createExperiment: {
			summary:
				"Make an experiment: its flag's key adopted as it is, or a flag made with one experiment rule, off until it launches; a draft unless made with a start date. Answers with its estimate; `dry_run` makes nothing",
			requestBody: { required: true, ...body("ExperimentRequest") },
			responses: {
				"200": answer("Its dry run: as it would be made, and its estimate", "SavedExperiment"),
				"201": answer("The experiment, and its estimate", "SavedExperiment"),
				...failures(400, 401, 403, 404, 409, 413, 501),
			},
		},
		estimateExperiment: {
			summary:
				"How long an experiment needs, PostHog's running-time calculator: from its inputs, or a metric measured over the eligible traffic of the last days — the sample a variant needs, the days at its rollout, its guardrails' days, and whether to run it or a guarded rollout. Needs `query:read` too where it measures",
			requestBody: { required: true, ...body("ExperimentEstimateRequest") },
			responses: {
				"200": answer("Its estimate", "ExperimentEstimateAnswer"),
				...failures(400, 401, 403, 404, 429),
			},
		},
		savedExperimentEstimate: {
			summary:
				"How long a kept experiment needs: a draft's from the traffic before now, one running from its own control and exposures so far. Needs `query:read` too",
			parameters: [id],
			requestBody: { required: false, ...body("SavedExperimentEstimateRequest") },
			responses: {
				"200": answer("Its estimate", "ExperimentEstimateAnswer"),
				...failures(400, 401, 403, 404, 409, 429),
			},
		},
		experiment: {
			summary:
				"An experiment, by id: its flag's rule as it splits people now, its metrics with their fingerprints",
			parameters: [id],
			responses: { "200": answer("The experiment", "SavedExperiment"), ...failures(401, 403, 404) },
		},
		updateExperiment: {
			summary:
				"Change an experiment: a draft's flag config is written to its rule, a running one's only with `update_feature_flag_params`; `version`, where sent, must be the one kept (409); `deleted` deletes or restores it",
			parameters: [id],
			requestBody: { required: true, ...body("ExperimentChange") },
			responses: {
				"200": answer("The experiment", "SavedExperiment"),
				...failures(400, 401, 403, 404, 409, 413, 501),
			},
		},
		launchExperiment: action(
			"Launch a draft now: its flag on, its rule unpaused, the split it runs on kept as its snapshot, and its estimate kept in `running_time_calculation` and answered; `dry_run` writes nothing",
			"ExperimentLaunchRequest",
		),
		endExperiment: action(
			"End a running experiment now, with a conclusion: its flag stays as it is",
			"ExperimentEndRequest",
		),
		shipExperimentVariant: action(
			"Ship a variant: its rule's weights 100 and 0, everyone's with `release_to_everyone`; a running experiment ends",
			"ExperimentShipRequest",
		),
		pauseExperiment: action(
			"Pause a running experiment: its rule's `paused`, its people given the flag's default",
			"ExperimentActionRequest",
		),
		addExperimentArm: action(
			"An optimizer's candidate enters its split (§5.59's optimizer): a version written with it at max(2%, 1/K of the test share), the others shrunk alike; its checks judged as a launch judges them, a limited credential's asked of a person where `generated_variants_need_approval` holds",
			"ExperimentAddArmRequest",
		),
		resumeExperiment: action("Resume a paused experiment", "ExperimentActionRequest"),
		resetExperiment: action(
			"Reset an experiment to a draft: its dates, conclusion, snapshot and points gone; its flag left as it is",
		),
		archiveExperiment: action(
			"Archive an ended experiment; with `disable_feature_flag`, its flag turned off too, unless another live experiment uses it",
			"ExperimentArchiveRequest",
		),
		unarchiveExperiment: action("Take an experiment out of the archive"),
		duplicateExperiment: {
			summary:
				"Copy an experiment as a draft, `<name> (Copy)`: its metrics with new uuids; its source's rule shared, or a flag made or adopted by `feature_flag_key`",
			parameters: [id],
			requestBody: { required: false, ...body("ExperimentDuplicateRequest") },
			responses: {
				"201": answer("The copy", "SavedExperiment"),
				...failures(400, 401, 403, 404, 409),
			},
		},
		experimentExposureCohort: {
			summary:
				"Make the cohort of those exposed since its start, PostHog's: who performed its exposure. Needs `cohort:write` too",
			parameters: [id],
			responses: {
				"201": { description: '`{"cohort"}`: the cohort made' },
				...failures(400, 401, 403, 404),
			},
		},
		experimentResults: {
			summary:
				"Each metric's `experiment` answer, asked now as `/v0/query` asks it, each failing alone, and the verdict on them: ship, keep the control, keep running, or inconclusive. Needs `query:read` too",
			parameters: [
				id,
				query("metric", "One metric, by its uuid"),
				query("to", "An earlier end, ISO 8601: never past its end"),
				query("exposures", "Its exposures too: `true`", { type: "boolean" }),
				query("refresh", "Each question asked again", { type: "boolean" }),
				query("dry_run", "Each question priced, nothing read", { type: "boolean" }),
				query("max_bytes", "Each question's budget", { type: "integer", minimum: 1 }),
			],
			responses: {
				"200": answer("Its results", "SavedExperimentResults"),
				...failures(400, 401, 403, 404, 409),
			},
		},
		experimentTimeseries: {
			summary:
				"A metric's points, a day each, as of each of the project's days' end, their statistics worked out now. Reads no events. Needs `query:read` too",
			parameters: [id, query("metric", "The metric, by its uuid")],
			responses: {
				"200": answer("Its days", "SavedExperimentTimeseries"),
				...failures(400, 401, 403, 404),
			},
		},
		backfillExperimentTimeseries: {
			summary:
				"Ask a metric's every day again, as of each day's end, on the points' Workflow: priced first, charged to the token's hour once. The active one is answered (200); a new one 202. Needs `query:read` too",
			parameters: [id],
			requestBody: { required: true, ...body("ExperimentBackfillRequest") },
			responses: {
				"200": answer("The backfill already asking", "SavedExperimentBackfill"),
				"202": answer("The backfill started", "SavedExperimentBackfill"),
				...failures(400, 401, 403, 404, 409, 429),
			},
		},
		listSavedMetrics: {
			summary: "The project's shared metrics, newest first",
			parameters: [
				query("search", "In the name, any case"),
				query("event", "Those counting this event"),
				...page,
			],
			responses: {
				"200": answer("A page of shared metrics", "SavedMetricList"),
				...failures(400, 401, 403, 404),
			},
		},
		createSavedMetric: {
			summary:
				"Make a shared metric: one metric, its uuid the server's, its name the project's once",
			requestBody: { required: true, ...body("SavedMetricRequest") },
			responses: {
				"201": answer("The shared metric", "SavedMetricAnswer"),
				...failures(400, 401, 403, 404, 409),
			},
		},
		savedMetric: {
			summary: "A shared metric, with the experiments linking it",
			parameters: [id],
			responses: {
				"200": answer("The shared metric", "SavedMetricAnswer"),
				...failures(401, 403, 404),
			},
		},
		updateSavedMetric: {
			summary:
				"Change a shared metric: every experiment linking it reads the change, and loses its points",
			parameters: [id],
			requestBody: { required: true, ...body("SavedMetricChange") },
			responses: {
				"200": answer("The shared metric", "SavedMetricAnswer"),
				...failures(400, 401, 403, 404, 409),
			},
		},
		deleteSavedMetric: {
			summary: "Delete a shared metric: its links go with it",
			parameters: [id],
			responses: { "204": { description: "Deleted" }, ...failures(401, 403, 404) },
		},
		listHoldouts: {
			summary: "The project's holdouts, in the order made",
			parameters: page,
			responses: {
				"200": answer("A page of holdouts", "HoldoutList"),
				...failures(400, 401, 403, 404),
			},
		},
		createHoldout: {
			summary:
				"Make a holdout: a share of the project's people held out of every experiment whose rule names it",
			requestBody: { required: true, ...body("HoldoutRequest") },
			responses: { "201": answer("The holdout", "HoldoutAnswer"), ...failures(400, 401, 403, 404) },
		},
		holdout: {
			summary: "A holdout",
			parameters: [id],
			responses: { "200": answer("The holdout", "HoldoutAnswer"), ...failures(401, 403, 404) },
		},
		updateHoldout: {
			summary: "Change a holdout: every rule naming it holds out its new share, in the same write",
			parameters: [id],
			requestBody: { required: true, ...body("HoldoutChange") },
			responses: { "200": answer("The holdout", "HoldoutAnswer"), ...failures(400, 401, 403, 404) },
		},
		deleteHoldout: {
			summary: "Delete a holdout: every rule naming it holds no one out",
			parameters: [id],
			responses: { "204": { description: "Deleted" }, ...failures(401, 403, 404) },
		},
	};
}
