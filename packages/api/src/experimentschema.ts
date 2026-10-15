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
		v.nullable(describe(v.unknown(), "PostHog's override of a breakdown's limit: not built (501)")),
	),
	breakdown_attribution: v.optional(
		v.nullable(describe(v.unknown(), "PostHog's funnel breakdown attribution: not built (501)")),
	),
	breakdown_attribution_step: v.optional(
		v.nullable(describe(v.unknown(), "PostHog's attribution step: not built (501)")),
	),
});

const CONCLUSION = v.picklist(["won", "lost", "inconclusive", "stopped_early", "invalid"]);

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
	excluded_variants: v.optional(v.nullable(v.array(name(400)))),
	exposure: v.optional(v.nullable(Step)),
	activation: v.optional(v.nullable(Step)),
	multiple_variants: v.optional(v.picklist(["exclude", "first_seen"])),
	cookieless: v.optional(
		describe(
			v.picklist(["control", "visit_days"]),
			"plovent's: how it treats cookieless visitors (§5.46). `control`, the default: while it runs, each gets its control, unsplit, and none is counted; its results are its stable visitors', and say how many visit days were held out. `visit_days`: each is split by their daily id, one participant a day, counted for metrics reached within the day — a conversion window of a day or less — and left out of those spanning days; results show each segment beside the verdict. Either way, a visitor who says yes keeps what they were shown. Changed at any time, from then on",
		),
	),
	filter_test_accounts: v.optional(v.boolean()),
	stats: v.optional(v.nullable(ExperimentStats)),
	baseline: v.optional(v.nullable(name(400))),
	only_matured: v.optional(v.boolean()),
	conclusion: v.optional(v.nullable(CONCLUSION)),
	conclusion_comment: v.optional(v.nullable(text(4000))),
	archived: v.optional(v.boolean()),
	tags: v.optional(describe(list(name(255), 0, 100), "Lower-cased, each once")),
};

export const ExperimentRequest = v.strictObject({
	name: name(400),
	type: v.optional(
		describe(
			v.picklist(["product", "web"]),
			"`product` unless sent; `web`, one posthog-js runs on the page (§5.21). Fixed once made",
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
});

export const ExperimentChange = v.strictObject({
	name: v.optional(name(400)),
	type: v.optional(v.picklist(["product", "web"])),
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

export const ExperimentEndRequest = v.strictObject({
	conclusion: v.optional(v.nullable(CONCLUSION)),
	conclusion_comment: v.optional(v.nullable(text(4000))),
	expected_version: ExpectedVersion,
});

export const ExperimentShipRequest = v.strictObject({
	variant_key: name(400),
	release_to_everyone: v.optional(
		describe(
			v.boolean(),
			"Its rule then targets everyone, at 100%, before the flag's other rules, its holdout kept",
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
		type: v.picklist(["product", "web"]),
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
		version: v.number(),
		created_at: v.string(),
		created_by: v.string(),
		updated_at: v.string(),
	}),
	"A saved experiment: its flag's rule as it splits people now, its metrics with their fingerprints, and its settings, PostHog's in this API's names (§5.39).",
);

export const SavedExperimentList = v.object({ experiments: v.array(Json), has_more: v.boolean() });

export const SavedExperimentResults = describe(
	v.object({
		experiment: v.object({ id: v.number(), status: v.string() }),
		results: v.array(Json),
		exposures: v.optional(Json),
		estimate: v.optional(Json),
	}),
	"Each metric's `experiment` answer, or its error in its place.",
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
	ExperimentEndRequest,
	ExperimentShipRequest,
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
	| "experiment"
	| "updateExperiment"
	| "launchExperiment"
	| "endExperiment"
	| "shipExperimentVariant"
	| "pauseExperiment"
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
				"Make an experiment: its flag's key adopted as it is, or a flag made with one experiment rule, off until it launches; a draft unless made with a start date",
			requestBody: { required: true, ...body("ExperimentRequest") },
			responses: {
				"201": answer("The experiment", "SavedExperiment"),
				...failures(400, 401, 403, 404, 409, 413, 501),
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
			"Launch a draft now: its flag on, its rule unpaused, the split it runs on kept as its snapshot",
			"ExperimentActionRequest",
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
				"Each metric's `experiment` answer, asked now as `/v0/query` asks it, each failing alone. Needs `query:read` too",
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
