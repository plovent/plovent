/**
 * Saved experiments (API.md §5.39): PostHog's experiments API
 * (`products/experiments/backend` at `019dfc5109`: its service, its
 * serializers' shapes and its tests), its shared metrics and holdouts, kept
 * in the project's flags object (`@plovent/flags`' `experiments.ts`), each
 * action and its flag write one transaction.
 *
 * - **Its results** are its metrics' `experiment` questions (§5.18), made
 *   from it and asked as `/v0/query` asks them: `ask()`, its cache, its
 *   price and the token's hour. Each fails alone, its error in its place.
 * - **Day by day**, a metric's points: each day's sums as of its end, kept
 *   by the flags object's alarm through the `EXPERIMENT_POINTS` Workflow,
 *   their statistics worked out as they are read.
 * - **Checked as the question checks them**: a metric, its exposure and
 *   statistics are read by the `experiment` question's own reader on every
 *   write, so one that could not be asked is not kept.
 */

import {
	armsOf,
	type BanditDoc,
	candidatesOf,
	canonical,
	liveArms,
	OPTIMIZER,
	type ContextualDoc,
	FEATURE_COUNT,
	type OptimizerDoc,
	roomOf,
	specHash,
	triagePriors,
	cutVariantsOf,
	dayEnd,
	dayIn,
	daysBetween,
	type ExperimentFields,
	type ExperimentRead,
	type ExperimentRefusal,
	type ExperimentWritten,
	experimentQuestion,
	experimentStatus,
	type FlagStore,
	type Lifecycle,
	type MetricDoc,
	metricFingerprints,
	metricKindOf,
	metricNameOf,
	planCreate,
	planLifecycle,
	pointAnswer,
	type ResolvedMetric,
	resolvedMetrics,
	ruleOf,
	shipCutProblem,
	statsSettingsOf,
	type StoredAction,
	type StoredBackfill,
	type StoredExperiment,
	type StoredFlag,
	type StoredHoldout,
	type StoredPoint,
	type StoredSavedMetric,
	variantsOf,
	carriesLinks,
	cookielessOf,
} from "@plovent/flags";
import {
	calculatorMetricType,
	type ExperimentResults,
	type Verdict,
	type VerdictInput,
	type VerdictMetric,
	verdictOf,
	type WeekStart,
	Zone,
} from "@plovent/query";
import * as v from "valibot";
import { actionIdsIn, loadActions } from "./actions.ts";
import { noteBody } from "./apicalls.ts";
import { cohortIdsIn, loadCohorts } from "./cohorts.ts";
import { ApiError, conflict, invalid, json, notFound, notImplemented } from "./errors.ts";
import { effectOf, estimateOfSaved, runningTimeOf } from "./experimentestimate.ts";
import { checkExperiment, type EligibleAnswer } from "./experiments.ts";
import {
	ExperimentArchiveRequest,
	ExperimentBackfillRequest,
	ExperimentDuplicateRequest,
	ExperimentActionRequest,
	ExperimentLaunchRequest,
	ExperimentEndRequest,
	ExperimentChange,
	ExperimentRequest,
	HoldoutChange,
	HoldoutRequest,
	SavedMetricChange,
	SavedMetricRequest,
	ExperimentShipRequest,
	ExperimentAddArmRequest,
} from "./experimentschema.ts";
import { groupTypesOf } from "./groups.ts";
import type { ExperimentGuard } from "./agentwrites.ts";
import { problemOf } from "./issues.ts";
import { one, readParams } from "./params.ts";
import { type Answering, type Meter, readQuestion, type WholeQuestion } from "./question.ts";
import { booleanParam, pageParams, wholeParam } from "./savedinsights.ts";
import type { ExperimentQuestion } from "./schema.ts";
import { settingsOf } from "./settings.ts";
import { checkSlotFree, slotOfExperiment, slotVariants } from "./slots.ts";
import { type AssetExists, checkSlotLaunch, checkSlotVariantWrite } from "./slotlaunch.ts";
import { iso } from "./time.ts";

type Json = Record<string, unknown>;

/** What a saved experiment's handler is given by the router: its project's objects and its asking. */
export interface ExperimentsAsked {
	store: FlagStore;
	url: URL;
	request: Request;
	/** The path's `{id}`. */
	id: string;
	/** Who asks: a token's id. */
	by: string;
	now: () => number;
	/** The project's time zone and week start: its days, and its questions'. */
	zone: string;
	weekStart: WeekStart;
	/** `QUERY_MAX_BYTES`. */
	maxBytes: number;
	project: string;
	/** A question asked as `/v0/query` asks it: its cache, its price, the token's hour. */
	ask(question: WholeQuestion): Promise<unknown>;
	/** The asking token's hour, where tokens are kept: what a backfill is charged to. */
	meter?: Meter;
	/** The copies of the flags evaluation reads, dropped after a change to a flag. */
	forget(): Promise<void>;
	/** Where a backfill's Workflow instance is started; absent without `EXPERIMENT_POINTS`. */
	points?: ExperimentPointsStarter;
	/** Whether the caller holds a scope its operation lists. */
	holds?(scope: string): boolean;
	/** The agent policy, judged before a write, and the note each write is recorded with (§5.45). */
	guard?: ExperimentGuard;
	/** After an agent's launch, resume or ship: its charts marked. */
	annotate?(experiment: StoredExperiment, change: Lifecycle): Promise<void>;
	/** Whom its flag reaches now, and would after: a ship's dry run's estimate (`blastradius.ts`). */
	reach?(
		before: Pick<StoredFlag, "active" | "filters">,
		after: Pick<StoredFlag, "active" | "filters">,
	): Promise<unknown>;
	/** An estimate's eligible traffic, asked as `/v0/query` asks a question (`askEligible`). */
	eligible?(question: WholeQuestion): Promise<EligibleAnswer>;
	/** Whether the caller may read events (`query:read`), as a create's or a launch's estimate does. */
	queries?: boolean;
	/** Whether the caller is a limited credential: a slot experiment's launch reads its checks for one (§5.52). */
	limited?: boolean;
	/** Whether an image a slot variant lists is still the project's, read at its launch (§5.52). */
	assetExists?: AssetExists | undefined;
}

/** A deployment's `EXPERIMENT_POINTS` Workflow, as the API starts a backfill on it. */
export interface ExperimentPointsStarter {
	start(project: string, backfill: StoredBackfill, experimentId: number): Promise<void>;
}

/** How many of an experiment's metrics are asked at once: R2 SQL answers one query at a time anyway. */
export const METRICS_AT_ONCE = 4;

const noExperiment = (id: string) => notFound(`there is no experiment with the id ${id}`);
const noSavedMetric = (id: string) => notFound(`there is no shared metric with the id ${id}`);
const noHoldout = (id: string) => notFound(`there is no holdout with the id ${id}`);

/** An integer id from the path, or none found. */
function idOf(id: string, missing: (id: string) => ApiError): number {
	if (!/^[1-9][0-9]{0,14}$/.test(id)) throw missing(id);
	return Number(id);
}

/** The API's code for a store's problem with what was sent. */
const CODES: Record<string, string> = { required: "missing_field", invalid: "invalid_value" };

/** A refusal as the API says it: the first problem, every one where there are more; a conflict with its `extra`. */
function refusedOf(refused: ExperimentRefusal): ApiError {
	if (refused.status === 409) {
		const error = conflict(refused.detail);
		if (refused.extra) error.body.extra = refused.extra;
		return error;
	}
	const [first, ...more] = refused.problems;
	if (!first) return invalid("invalid_value", "the write was refused");
	const error = invalid(CODES[first.code] ?? first.code, first.detail, first.attr);
	if (more.length > 0) {
		error.body.extra = {
			problems: refused.problems.map((p) => ({
				code: CODES[p.code] ?? p.code,
				detail: p.detail,
				attr: p.attr,
			})),
		};
	}
	return error;
}

async function bodyOf(request: Request, max = 256 * 1024): Promise<Json> {
	const text = await request.text();
	if (text.length > max) {
		throw new ApiError(413, {
			type: "invalid_request",
			code: "too_large",
			detail: `the body is over ${max} bytes`,
		});
	}
	if (text.trim() === "") return {};
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		throw invalid("invalid_json", "the body is not JSON");
	}
	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		throw invalid("invalid_value", "the body must be a JSON object");
	}
	noteBody(request, body);
	return body as Json;
}

const isPlain = (value: unknown): value is Json =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** Breakdowns of none, PostHog's empty `breakdownFilter`, as none. */
const noneIfEmpty = (doc: Json): Json =>
	Array.isArray(doc.breakdowns) && doc.breakdowns.length === 0 ? { ...doc, breakdowns: null } : doc;

/**
 * An experiment's body as PostHog takes it before it is read: a link that
 * is a list, not an object, refused as such (PostHog's "Saved metric must
 * be an object"), where the schema would read it as an object of keys `0`,
 * `1`; and a link's or metric's breakdowns of none as none.
 */
function prereadOf(body: Json): Json {
	const read: Json = { ...body };
	if (Array.isArray(body.saved_metrics)) {
		read.saved_metrics = body.saved_metrics.map((link: unknown, i) => {
			if (!isPlain(link)) {
				throw invalid(
					"invalid_value",
					`\`saved_metrics[${i}]\` must be an object`,
					`saved_metrics[${i}]`,
				);
			}
			return noneIfEmpty(link);
		});
	}
	for (const field of ["metrics", "metrics_secondary"] as const) {
		const metrics = body[field];
		if (Array.isArray(metrics))
			read[field] = metrics.map((metric: unknown) =>
				isPlain(metric) ? noneIfEmpty(metric) : metric,
			);
	}
	return read;
}

/** PostHog's refusal of keys a write does not take: `Can't update keys: … on Experiment`. */
function knownKeys(
	body: Json,
	schema:
		| v.ObjectSchema<v.ObjectEntries, undefined>
		| v.StrictObjectSchema<v.ObjectEntries, undefined>,
	verb: string,
	what: string,
): void {
	const unknown = Object.keys(body)
		.filter((key) => !Object.hasOwn(schema.entries, key))
		.sort();
	if (unknown.length > 0) {
		throw invalid(
			"unknown_field",
			`Can't ${verb} keys: ${unknown.join(", ")} on ${what}`,
			unknown[0],
		);
	}
}

/** An instant of an experiment's, written ISO 8601: epoch ms. */
function dateOf(value: string | null | undefined, attr: string): number | null | undefined {
	if (value === undefined || value === null) return value;
	// A time without an offset is UTC's, as PostHog's API reads one: never the host's.
	const naive = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(value);
	const at = Date.parse(naive ? `${value.replace(" ", "T")}Z` : value);
	if (!Number.isFinite(at) || !/\d{4}-\d{2}-\d{2}/.test(value)) {
		throw invalid("invalid_value", `\`${attr}\` must be ISO 8601: \`2026-10-01T09:00:00Z\``, attr);
	}
	return at;
}

/** A link's override this API does not build, refused rather than dropped. */
function refuseUnbuiltOverrides(links: readonly Json[] | null | undefined): void {
	for (const [i, link] of (links ?? []).entries()) {
		for (const field of ["breakdown_attribution", "breakdown_attribution_step"]) {
			if (link[field] !== undefined && link[field] !== null) {
				throw notImplemented(
					`the \`experiment\` question has no breakdown attribution yet (§5.18): \`${field}\` is not built`,
					`saved_metrics[${i}].${field}`,
				);
			}
		}
	}
}

// ---------------------------------------------------------------------------
// Checked as the question reads them.

/** What a question is read with, nothing asked: an engine that is never run. */
const NO_ENGINE = {
	run: async (): Promise<never> => {
		throw new Error("an experiment's check asks nothing");
	},
};

/**
 * The metrics a write sends checked as the `experiment` question reads them,
 * with the experiment's exposure and statistics: each one's question made
 * and read by the question's own reader, nothing asked. Its variants, its
 * baseline and those excluded are checked against its flag by the store.
 */
async function checkMetrics(
	a: ExperimentsAsked,
	experiment: Pick<
		StoredExperiment,
		"exposure" | "activation" | "multiple_variants" | "stats" | "only_matured"
	>,
	metrics: ReadonlyArray<{ metric: Json; breakdowns?: unknown; at: string }>,
	known: ReadonlySet<number> = new Set(),
): Promise<void> {
	if (metrics.length === 0 && !experiment.exposure && !experiment.activation) return;
	const probes = (
		metrics.length > 0 ? metrics : [{ metric: { type: "mean", source: { event: null } }, at: "" }]
	).map(({ metric, breakdowns, at }) => ({
		at,
		question: {
			kind: "experiment",
			flag: "experiment",
			external: true,
			variants: ["control", "test"],
			window: { from: new Date(a.now()).toISOString() },
			timezone: a.zone,
			...(experiment.exposure ? { exposure: experiment.exposure } : {}),
			...(experiment.activation ? { activation: experiment.activation } : {}),
			multiple_variants: experiment.multiple_variants,
			filter_test_accounts: false,
			...(Array.isArray(breakdowns) && breakdowns.length > 0 ? { breakdowns } : {}),
			metric,
			...(experiment.stats && Object.keys(experiment.stats).length > 0
				? { stats: experiment.stats }
				: {}),
			...(experiment.only_matured ? { only_matured: true } : {}),
		} as Json,
	}));
	const named = probes.map((probe) => probe.question);
	const actions = actionIdsIn(named);
	const cohorts = cohortIdsIn(named);
	const answering: Answering = {
		engine: NO_ENGINE,
		project: a.project,
		now: a.now,
		weekStart: a.weekStart,
		zone: a.zone,
		maxBytes: a.maxBytes,
		settings: settingsOf(await a.store.projectSettings()),
		...(cohorts.length > 0 ? { cohorts: await loadCohorts(cohorts, a.store) } : {}),
		groupTypes: groupTypesOf(await a.store.listGroupTypes()),
	};
	if (actions.length > 0) {
		const loaded = new Map(await loadActions(actions, a.store));
		for (const action of actions) {
			if (loaded.has(action)) continue;
			// One already kept was checked when it was written, PostHog's `known_action_ids`: a
			// write is checked for the actions it adds, so a deleted one blocks no edit. It is
			// read as an action of no steps, which matches nothing.
			if (known.has(action)) {
				loaded.set(action, standInAction(action));
				continue;
			}
			throw invalid(
				"invalid_value",
				`Action(s) with ID ${action} not found or deleted. Each action must be an existing action belonging to this project.`,
				actionAttr(action, probes, experiment),
			);
		}
		answering.actions = loaded;
	}
	for (const { question, at } of probes) {
		try {
			checkExperiment(readQuestion(question) as ExperimentQuestion, answering);
		} catch (error) {
			if (!(error instanceof ApiError) || at === "") throw error;
			// Said of the metric it is: `metric.source.math` is `metrics[1].source.math`.
			const attr = error.body.attr;
			if (attr?.startsWith("metric")) error.body.attr = `${at}${attr.slice("metric".length)}`;
			else if (attr === "breakdowns" || attr?.startsWith("breakdowns"))
				error.body.attr = `${at}.${attr}`;
			throw error;
		}
	}
}

/** A kept action since deleted, as the question reads it: no steps. */
function standInAction(id: number): StoredAction {
	return {
		id,
		name: `Action ${id}`,
		description: "",
		steps: [],
		tags: [],
		pinned_at: null,
		deleted: true,
		version: 0,
		created_at: 0,
		updated_at: 0,
		created_by: "",
	};
}

/** The field a missing action is said of: the metrics' list that names it, else the exposure's or activation's. */
function actionAttr(
	action: number,
	probes: ReadonlyArray<{ at: string; question: Json }>,
	experiment: Pick<StoredExperiment, "exposure" | "activation">,
): string {
	const holder = probes.find(
		(probe) => probe.at !== "" && actionIdsIn(probe.question.metric).includes(action),
	);
	if (holder) return holder.at.replace(/\[\d+\]$/, "");
	if (actionIdsIn(experiment.exposure ?? {}).includes(action)) return "exposure";
	if (actionIdsIn(experiment.activation ?? {}).includes(action)) return "activation";
	return "metrics";
}

/** The actions a kept experiment already names: its metrics', its exposure's and its activation's. */
function keptActions(
	e: Pick<StoredExperiment, "metrics" | "metrics_secondary" | "exposure" | "activation">,
): Set<number> {
	return new Set(actionIdsIn([e.metrics, e.metrics_secondary, e.exposure, e.activation]));
}

/** A metric sent, as the question reads it: what names it left out. */
function questionMetric(doc: Json): { metric: Json; breakdowns?: unknown } {
	const {
		uuid: _uuid,
		name: _name,
		goal: _goal,
		fingerprint: _fingerprint,
		breakdowns,
		...metric
	} = doc;
	return { metric, breakdowns };
}

/** Metrics as kept: a fingerprint sent back as read is the server's, and dropped. */
function withoutFingerprints<T extends Json>(metrics: readonly T[] | null): Json[] | null {
	return metrics === null
		? null
		: metrics.map(({ fingerprint: _fingerprint, ...metric }) => metric);
}

// ---------------------------------------------------------------------------
// An experiment, as answered.

/** Each metric as answered: the question's, what names it, and its fingerprint now. */
function metricsJson(metrics: readonly MetricDoc[], fingerprints: ReadonlyMap<string, string>) {
	return metrics.map((metric) => ({
		...metric,
		fingerprint: fingerprints.get(metric.uuid) ?? null,
	}));
}

const dateJson = (at: number | null) => (at === null ? null : iso(at));

export function holdoutJson(holdout: StoredHoldout) {
	return {
		id: holdout.id,
		name: holdout.name,
		description: holdout.description,
		exclusion_percentage: holdout.exclusion_percentage,
		created_at: iso(holdout.created_at),
		created_by: holdout.created_by,
		updated_at: iso(holdout.updated_at),
	};
}

/** The versions a bandit's state shows: the last day's of an hourly one. */
const BANDIT_VERSIONS_SHOWN = 24;

/**
 * An optimizer's state (§5.59's optimizer): each arm where it stands, its
 * last update's chances against the control and of being the best, how
 * long it is protected and how many more losing updates drop it; its room
 * for a new arm, and what to do next.
 */
export function optimizerJson(
	optimizer: OptimizerDoc,
	keys: readonly string[],
	retired: readonly string[],
	slot: string | null,
): Json {
	// Its room by count alone: when the next may enter is said beside it, the reader's clock deciding.
	const room = roomOf(optimizer, keys, retired, Number.POSITIVE_INFINITY);
	const next_add_at =
		optimizer.last_added_at === null ? null : iso(optimizer.last_added_at + OPTIMIZER.replace_ms);
	const named = slot ? `the slot \`${slot}\`` : "its slot";
	return {
		max_arms: optimizer.max_arms,
		arms: optimizer.arms.map((arm) => ({
			key: arm.key,
			state: retired.includes(arm.key) && arm.state === "live" ? "cut" : arm.state,
			entered_at: arm.entered_at === null ? null : iso(arm.entered_at),
			entered_version: arm.entered_version,
			units: arm.units,
			p_control: arm.p_control,
			p_best: arm.p_best,
			protected_until: arm.entered_at === null ? null : iso(arm.entered_at + OPTIMIZER.protect_ms),
			strikes: arm.strikes,
			// Losing updates left before it drops, where it reads a loser now.
			drop_in: arm.state === "live" && arm.strikes > 0 ? OPTIMIZER.strikes - arm.strikes : null,
			...(arm.dropped_at === null ? {} : { dropped_at: iso(arm.dropped_at), reason: arm.reason }),
			...(arm.graduated_at === null
				? {}
				: { graduated_at: iso(arm.graduated_at), graduated_version: arm.graduated_version }),
		})),
		room: { arms: room.arms, next_add_at, full: room.full },
		next:
			candidatesOf(optimizer).length > 0
				? `Candidates wait (${candidatesOf(optimizer).join(", ")}): once a candidate's checks pass (\`GET /v0/slots/{key}\`), add it (\`POST /v0/experiments/{id}/add_arm\`; MCP \`update_experiment\` \`add_arm\`)${next_add_at ? `, from ${next_add_at}` : ""}.`
				: room.arms > 0
					? `Room for ${room.arms} new arm${room.arms === 1 ? "" : "s"}: propose a variant of ${named} (\`propose_variant\`), wait for its checks, then add it (\`add_arm\`)${next_add_at ? `, from ${next_add_at}` : ""}. The optimizer never writes one.`
					: (room.full ?? "No room for a new arm."),
	};
}

/** Three significant digits: an estimate as the state shows it. */
const shown = (value: number) => Number(value.toPrecision(3));

/**
 * A contextual policy's state (§5.59's contextual), said plainly: whether
 * it scores anyone yet and why not, each arm's conversions against the
 * gate, its versions, and what its last training read, the best single
 * arm against the policy always beside it.
 */
export function contextualJson(policy: ContextualDoc): Json {
	const last = policy.last;
	const current = policy.versions.at(-1);
	const estimates = last?.estimates ?? null;
	const read = (one: { value: number; interval: [number, number]; n: number } | null) =>
		one
			? { rate: shown(one.value), interval: one.interval.map(shown), n: Math.round(one.n) }
			: null;
	return {
		holdout_share: policy.holdout_share,
		uniform_share: policy.uniform_share,
		lookback_days: policy.lookback_days,
		min_conversions: policy.min_conversions,
		features: FEATURE_COUNT - 1,
		status: last?.status ?? "learning",
		said:
			last?.detail ??
			`Plain bandit until every arm has ${policy.min_conversions.toLocaleString("en-US")} conversions in the last ${policy.lookback_days} days.`,
		conversions: last?.conversions ?? null,
		scoring: current?.arms != null,
		version: current?.version ?? null,
		version_count: policy.version_count,
		versions: policy.versions.slice(-5).map((one) => ({
			version: one.version,
			from: iso(one.from),
			scoring: one.arms !== null,
		})),
		trained_at: last ? iso(last.at) : null,
		...(estimates
			? {
					policy_vs_holdout: {
						...estimates.policy_vs_holdout,
						difference:
							estimates.policy_vs_holdout.difference === null
								? null
								: shown(estimates.policy_vs_holdout.difference),
						interval: estimates.policy_vs_holdout.interval?.map(shown) ?? null,
						p_value:
							estimates.policy_vs_holdout.p_value === null
								? null
								: shown(estimates.policy_vs_holdout.p_value),
					},
					arms: estimates.arms.map((arm) => ({ key: arm.key, ...read(arm) })),
					policy: read(estimates.policy),
					best_arm: estimates.best_arm
						? { key: estimates.best_arm.key, ...read(estimates.best_arm) }
						: null,
					context_value: estimates.context_value
						? {
								difference: shown(estimates.context_value.value),
								interval: estimates.context_value.interval.map(shown),
								said: estimates.context_value.said,
							}
						: null,
				}
			: {}),
	};
}

/** A bandit's state, as an experiment shows it (§5.59): weights by variant key, times as ISO 8601. */
export function banditJson(
	bandit: BanditDoc,
	keys: readonly string[],
	optimizer?: { retired: readonly string[]; slot: string | null },
): Json {
	const byKey = (values: readonly number[] | undefined) =>
		values ? Object.fromEntries(keys.map((key, i) => [key, values[i] ?? 0])) : null;
	const current = bandit.versions.at(-1);
	return {
		control_share: bandit.control_share,
		attribution_hours: bandit.attribution_hours,
		cadence: bandit.cadence,
		paused: bandit.paused,
		priors: bandit.priors,
		version: current?.version ?? null,
		weights: byKey(current?.weights),
		version_count: bandit.versions.length,
		versions: bandit.versions.slice(-BANDIT_VERSIONS_SHOWN).map((one) => ({
			version: one.version,
			from: one.from === null ? null : iso(one.from),
			at: iso(one.at),
			reason: one.reason,
			weights: byKey(one.weights),
			...(one.p_best ? { p_best: byKey(one.p_best) } : {}),
		})),
		last: bandit.last ? { ...bandit.last, at: iso(bandit.last.at) } : null,
		next_at: bandit.next_at === null ? null : iso(bandit.next_at),
		...(bandit.optimizer
			? {
					optimizer: optimizerJson(
						bandit.optimizer,
						keys,
						optimizer?.retired ?? [],
						optimizer?.slot ?? null,
					),
				}
			: {}),
		...(bandit.contextual ? { contextual: contextualJson(bandit.contextual) } : {}),
	};
}

/**
 * An experiment as PostHog's `ExperimentSerializer` gives one, in this API's
 * names: its flag as it is, its variants its rule's, its status with its
 * pause; and, but in a list, its metrics, each with its fingerprint, and its
 * shared metrics' links, each with the metric it reads.
 */
export function experimentJson(read: ExperimentRead, zone: string, full = true): Json {
	const { experiment: e, flag, saved, holdout } = read;
	const rule = ruleOf(e, flag ?? undefined);
	const fingerprints = full
		? metricFingerprints(e, saved, flag ?? undefined, zone)
		: new Map<string, string>();
	const byId = new Map(saved.map((metric) => [metric.id, metric]));
	return {
		id: e.id,
		type: e.type,
		// Plovent's (§5.52): the slot a slot experiment renders, from its rule.
		...(e.type === "slot" ? { slot: slotOfExperiment(rule) } : {}),
		name: e.name,
		description: e.description,
		feature_flag_key: e.feature_flag_key,
		feature_flag: flag
			? { id: flag.id, key: flag.key, name: flag.name, active: flag.active, version: flag.version }
			: null,
		flag_rule_id: e.flag_rule_id,
		external: e.external,
		variants: variantsOf(e, rule),
		rollout_percentage: e.external
			? null
			: (rule?.rollout_percentage ?? e.snapshot?.rollout_percentage ?? null),
		aggregation_group_type_index: e.external
			? e.aggregation_group_type_index
			: (flag?.filters.aggregation_group_type_index ?? null),
		holdout_id: e.holdout_id,
		holdout: holdout ? holdoutJson(holdout) : null,
		start_date: dateJson(e.start_date),
		end_date: dateJson(e.end_date),
		status: experimentStatus(e, rule),
		archived: e.archived,
		deleted: e.deleted,
		conclusion: e.conclusion,
		conclusion_comment: e.conclusion_comment,
		...(full
			? {
					metrics: metricsJson(e.metrics, fingerprints),
					metrics_secondary: metricsJson(e.metrics_secondary, fingerprints),
					saved_metrics: e.saved_metrics.map((link) => {
						const metric = byId.get(link.id);
						return {
							id: link.id,
							type: link.type,
							breakdowns: link.breakdowns ?? [],
							...(link.breakdown_limit != null ? { breakdown_limit: link.breakdown_limit } : {}),
							name: metric?.name ?? null,
							metric: metric?.metric ?? null,
							fingerprint: metric ? (fingerprints.get(metric.metric.uuid) ?? null) : null,
						};
					}),
					primary_metrics_ordered_uuids: e.primary_metrics_ordered_uuids,
					secondary_metrics_ordered_uuids: e.secondary_metrics_ordered_uuids,
				}
			: {}),
		excluded_variants: e.excluded_variants,
		exposure: e.exposure,
		activation: e.activation,
		multiple_variants: e.multiple_variants,
		cookieless: carriesLinks(e) ? "links" : cookielessOf(e),
		filter_test_accounts: e.filter_test_accounts,
		stats: e.stats,
		baseline: e.baseline,
		only_matured: e.only_matured,
		running_time_calculation: e.running_time_calculation ?? {},
		max_duration_days: e.max_duration_days ?? null,
		exposure_cohort: e.exposure_cohort,
		// Plovent's (§5.45): the variants its guardrails cut, with when and why, and any restored.
		cut_variants: (e.cut_variants ?? []).map((cut) => ({
			...cut,
			at: iso(cut.at),
			restored_at: cut.restored_at === null ? null : iso(cut.restored_at),
		})),
		// Plovent's (§5.59): a bandit's state, its split now and its last versions.
		bandit: e.bandit
			? banditJson(e.bandit, rule?.variants.map((one) => one.key) ?? [], {
					retired: [...cutVariantsOf(e), ...(e.excluded_variants ?? [])],
					slot: e.type === "slot" ? slotOfExperiment(rule) : null,
				})
			: null,
		// Plovent's (§5.54): the soak its last ship started, before its flag may graduate.
		soak: e.soak
			? {
					variant: e.soak.variant,
					started_at: iso(e.soak.started_at),
					ends_at: iso(e.soak.ends_at),
				}
			: null,
		snapshot: e.snapshot,
		tags: e.tags,
		version: e.version,
		created_at: iso(e.created_at),
		created_by: e.created_by,
		updated_at: iso(e.updated_at),
	};
}

async function readOf(a: ExperimentsAsked, deleted = false): Promise<ExperimentRead> {
	const found = await a.store.experiments({ op: "get", id: idOf(a.id, noExperiment), deleted });
	if (!found) throw noExperiment(a.id);
	return found;
}

/**
 * A write's answer: the experiment, or its refusal; the flags' copies dropped
 * where a flag moved; and what `more` says of it once written.
 */
async function answered(
	a: ExperimentsAsked,
	written: ExperimentWritten | null,
	status = 200,
	more?: (read: ExperimentRead) => Promise<Json>,
): Promise<Response> {
	if (!written) throw noExperiment(a.id);
	if ("refused" in written) throw refusedOf(written.refused);
	await a.forget();
	const said = more ? await more(written.read) : {};
	return json({ ...experimentJson(written.read, a.zone), ...said }, status);
}

/** What a create's or a launch's answer says where its estimate could not be made: the write stands. */
const QUERIES_NEEDED = {
	code: "permission_denied",
	detail:
		"An estimate reads the project's events, which needs `query:read`: ask `POST /v0/experiments/{id}/estimate` with a credential that has it.",
};

/**
 * How long one kept needs (`experimentestimate.ts`), said with a create's or
 * a launch's answer: its estimate, or its error in its place. Never fails
 * the write it is said with.
 */
async function estimateSaid(a: ExperimentsAsked, read: ExperimentRead): Promise<Json> {
	if (a.queries === false) return { error: QUERIES_NEEDED };
	try {
		const said = await estimateOfSaved({ ...a, id: String(read.experiment.id) }, {}, read);
		return (said.estimate as Json | null) ?? {};
	} catch (error) {
		return { error: errorBodyOf(error) };
	}
}

// ---------------------------------------------------------------------------
// Making and changing one.

type ExperimentRequestBody = v.InferOutput<typeof ExperimentRequest>;
type ExperimentChangeBody = v.InferOutput<typeof ExperimentChange>;

/** The fields a store write takes, from a body: dates as instants, links checked. */
function fieldsOf(body: ExperimentRequestBody | ExperimentChangeBody): ExperimentFields {
	refuseUnbuiltOverrides(body.saved_metrics as Json[] | null | undefined);
	const { start_date, end_date, saved_metrics, metrics, metrics_secondary, ...rest } = body;
	return {
		...rest,
		...(metrics === undefined ? {} : { metrics: withoutFingerprints(metrics as Json[] | null) }),
		...(metrics_secondary === undefined
			? {}
			: { metrics_secondary: withoutFingerprints(metrics_secondary as Json[] | null) }),
		...(start_date === undefined ? {} : { start_date: dateOf(start_date, "start_date") }),
		...(end_date === undefined ? {} : { end_date: dateOf(end_date, "end_date") }),
		...(saved_metrics === undefined
			? {}
			: {
					saved_metrics:
						saved_metrics === null
							? null
							: saved_metrics.map((link) => ({
									id: link.id,
									type: link.type ?? "primary",
									...(link.breakdown_limit != null
										? { breakdown_limit: link.breakdown_limit }
										: {}),
									...(link.breakdowns ? { breakdowns: link.breakdowns as Json[] } : {}),
								})),
				}),
	} as ExperimentFields;
}

/** The metrics a write sends, with where each is, for their checks. */
function sentMetrics(body: ExperimentRequestBody | ExperimentChangeBody) {
	return [
		...(body.metrics ?? []).map((metric, i) => ({
			...questionMetric(metric as Json),
			at: `metrics[${i}]`,
		})),
		...(body.metrics_secondary ?? []).map((metric, i) => ({
			...questionMetric(metric as Json),
			at: `metrics_secondary[${i}]`,
		})),
	];
}

/**
 * `POST /v0/experiments`, PostHog's create: a draft unless made with a start
 * date. 201, with how long it needs (`estimate`). One that says nothing of
 * test accounts leaves them out as the project's default says (§5.16). A dry
 * run is checked and judged as the create is, planned as the flags object
 * plans it, and answered with its estimate; nothing is made. 200.
 */
export async function createExperiment(a: ExperimentsAsked): Promise<Response> {
	const sent = await bodyOf(a.request);
	knownKeys(sent, ExperimentRequest, "create", "Experiment");
	const parsed = v.safeParse(ExperimentRequest, prereadOf(sent));
	if (!parsed.success) throw problemOf(parsed.issues, "an experiment");
	const { dry_run: dry, ...body } = parsed.output;
	const fields = fieldsOf(body);
	// A slot experiment's variants' values, made from their props and checked against the catalogue (§5.52).
	const slot = body.type === "slot" ? (body.slot ?? null) : null;
	if (slot !== null) await checkSlotFree(a.store, slot);
	const variants = await slotVariants(
		a.store,
		slot,
		fields.variants as Json[] | undefined,
		body.type === "slot",
	);
	if (variants !== undefined) fields.variants = variants;
	await checkMetrics(
		a,
		{
			exposure: (body.exposure as Json | null | undefined) ?? null,
			activation: (body.activation as Json | null | undefined) ?? null,
			multiple_variants: body.multiple_variants ?? "exclude",
			stats: (body.stats as Json | null | undefined) ?? {},
			only_matured: body.only_matured ?? false,
		},
		sentMetrics(body),
	);
	if (body.filter_test_accounts === undefined) {
		fields.filter_test_accounts = settingsOf(
			await a.store.projectSettings(),
		).test_account_filters_default_checked;
	}
	const guarded = a.guard ? await a.guard.create(fields) : fields;
	if (dry) return createShown(a, guarded);
	const written = await a.store.experiments({
		op: "create",
		fields: guarded,
		by: a.by,
		now: a.now(),
		...(a.guard ? { note: a.guard.note() } : {}),
	});
	return answered(a, written, 201, async (read) => ({ estimate: await estimateSaid(a, read) }));
}

/**
 * A create's dry run: planned as the flags object plans it, over the project
 * as it is, and answered as it would be made — its id 0, a flag it makes as
 * it would make it — with its estimate. Nothing is written.
 */
async function createShown(a: ExperimentsAsked, fields: ExperimentFields): Promise<Response> {
	const [listed, { flags }] = await Promise.all([
		a.store.experiments({ op: "list" }),
		a.store.list(),
	]);
	const planned = planCreate(fields, {
		now: a.now(),
		by: a.by,
		flags,
		experiments: listed.experiments,
		savedMetrics: listed.saved,
		holdouts: listed.holdouts,
		owners: new Map(),
		nextId: 0,
		uuid: () => crypto.randomUUID(),
	});
	if ("refused" in planned) throw refusedOf(planned.refused);
	const { experiment } = planned.plan;
	const made = planned.plan.flags.find((one) => one.op === "create");
	const adopted = flags.find((one) => one.id === experiment.feature_flag_id);
	const update = planned.plan.flags.find((one) => one.op === "update" && one.id === adopted?.id);
	const flag = made
		? ({ id: 0, key: made.key, version: 0, ...made.fields } as unknown as StoredFlag)
		: adopted
			? ({ ...adopted, ...update?.fields } as StoredFlag)
			: null;
	const read: ExperimentRead = {
		experiment,
		flag,
		saved: experiment.saved_metrics.flatMap(
			(link) => listed.saved.find((one) => one.id === link.id) ?? [],
		),
		holdout: listed.holdouts.find((one) => one.id === experiment.holdout_id) ?? null,
	};
	return json({
		...experimentJson(read, a.zone),
		dry_run: true,
		estimate: await estimateSaid(a, read),
	});
}

/** `GET /v0/experiments/{id}`: a deleted one is not there. */
export async function experimentAt(a: ExperimentsAsked): Promise<Response> {
	return json(experimentJson(await readOf(a), a.zone));
}

/**
 * `PATCH /v0/experiments/{id}`, PostHog's update but for its merge:
 * `version`, where sent, must be the one kept. `deleted: false` restores
 * one; nothing else finds a deleted one.
 */
export async function updateExperiment(a: ExperimentsAsked): Promise<Response> {
	const sent = await bodyOf(a.request);
	knownKeys(sent, ExperimentChange, "update", "Experiment");
	const parsed = v.safeParse(ExperimentChange, prereadOf(sent));
	if (!parsed.success) throw problemOf(parsed.issues, "a change to an experiment");
	const id = idOf(a.id, noExperiment);
	const current = await a.store.experiments({
		op: "get",
		id,
		deleted: parsed.output.deleted === false,
	});
	if (!current) throw noExperiment(a.id);
	// A limited credential's edit is written against what it is judged on (`HeldVersions`).
	const held = heldVersions(a, current);
	const fields = fieldsOf(parsed.output);
	if (fields.variants) {
		const slot =
			current.experiment.type === "slot"
				? slotOfExperiment(ruleOf(current.experiment, current.flag ?? undefined))
				: null;
		fields.variants = await slotVariants(a.store, slot, fields.variants, false);
		// A launched slot experiment's variant changed is checked as its launch checked it (§5.52).
		if (fields.variants) {
			await checkSlotVariantWrite(a.store, current, fields.variants as Json[], {
				limited: a.limited === true,
				now: a.now(),
				assetExists: a.assetExists,
			});
		}
	}
	const metrics = sentMetrics(parsed.output);
	const touched =
		metrics.length > 0 ||
		parsed.output.exposure !== undefined ||
		parsed.output.activation !== undefined ||
		parsed.output.stats !== undefined ||
		parsed.output.only_matured !== undefined ||
		parsed.output.multiple_variants !== undefined;
	if (touched) {
		const e = current.experiment;
		const kept = (field: "exposure" | "activation") =>
			(parsed.output[field] === undefined ? e[field] : (parsed.output[field] as Json | null)) ??
			null;
		// Every metric it will ask, where its settings change: each read with them.
		const all =
			metrics.length > 0 &&
			parsed.output.stats === undefined &&
			parsed.output.exposure === undefined
				? metrics
				: [
						...(parsed.output.metrics === undefined || parsed.output.metrics === null
							? e.metrics.map((metric, i) => ({
									...questionMetric(metric as Json),
									at: `metrics[${i}]`,
								}))
							: []),
						...(parsed.output.metrics_secondary === undefined ||
						parsed.output.metrics_secondary === null
							? e.metrics_secondary.map((metric, i) => ({
									...questionMetric(metric as Json),
									at: `metrics_secondary[${i}]`,
								}))
							: []),
						...metrics,
					];
		await checkMetrics(
			a,
			{
				exposure: kept("exposure"),
				activation: kept("activation"),
				multiple_variants: parsed.output.multiple_variants ?? e.multiple_variants,
				stats:
					parsed.output.stats === undefined
						? e.stats
						: ((parsed.output.stats as Json | null) ?? {}),
				only_matured: parsed.output.only_matured ?? e.only_matured,
			},
			all,
			keptActions(e),
		);
	}
	await a.guard?.update(id, fields);
	const written = await a.store.experiments({
		op: "update",
		id,
		fields,
		now: a.now(),
		...(a.guard ? { note: a.guard.note() } : {}),
		...held,
	});
	return answered(a, written);
}

// ---------------------------------------------------------------------------
// The versions a limited credential's write is held to.

/**
 * The experiment's version and its flag's, as a write read them before
 * anything was judged on them (§5.45): what the store then writes against,
 * a conflict (409) where either moved since. The agent policy judges a
 * launch by the rollout the draft has, and an edit by whether it has
 * launched; unheld, an edit landing between a launch's judging and its
 * write launched whatever the edit set, and a launch landing before an
 * edit's write let the edit move a running experiment's split.
 */
export interface HeldVersions {
	if_version: number;
	if_flag_version: number | null;
}

/** A limited credential's write is held to what it read; full access, held to no limits, to what it names alone. */
export const heldVersions = (
	a: Pick<ExperimentsAsked, "limited">,
	read: ExperimentRead,
): HeldVersions | undefined =>
	a.limited === true
		? { if_version: read.experiment.version, if_flag_version: read.flag?.version ?? null }
		: undefined;

/** The same, read now: before a lifecycle action's first check. */
async function heldNow(a: ExperimentsAsked, id: number): Promise<HeldVersions | undefined> {
	if (a.limited !== true) return undefined;
	const read = await a.store.experiments({ op: "get", id });
	return read ? heldVersions(a, read) : undefined;
}

// ---------------------------------------------------------------------------
// Its lifecycle.

/** What a lifecycle action says besides, made once the policy allows it: a launch's estimate, and what it keeps of it. */
type Said = (id: number) => Promise<{ change: Lifecycle; more: Json }>;

async function lifecycle(
	a: ExperimentsAsked,
	change: Lifecycle,
	expectedVersion?: number,
	said?: Said,
	/** What a limited credential's action read before its own checks, where it made any. */
	read?: HeldVersions,
): Promise<Response> {
	const id = idOf(a.id, noExperiment);
	// Before the policy judges it: what it judges is what is written against.
	const held = read ?? (await heldNow(a, id));
	await a.guard?.lifecycle(id, change);
	const made = said ? await said(id) : { change, more: {} };
	// The version its writer names is the one judged, or it is stale already.
	if (held && expectedVersion !== undefined && expectedVersion !== held.if_version) {
		throw refusedOf({
			status: 409,
			detail: `The experiment is at version ${held.if_version}, not ${expectedVersion}: it changed since it was read. Read it again, and decide again.`,
			extra: { current_version: held.if_version },
		});
	}
	const written = await a.store.experiments({
		op: "lifecycle",
		id,
		change: made.change,
		now: a.now(),
		...(a.guard ? { note: a.guard.note() } : {}),
		...(held ?? (expectedVersion === undefined ? {} : { if_version: expectedVersion })),
	});
	const answer = await answered(a, written, 200, async () => made.more);
	if (written && "read" in written && a.annotate) {
		if (
			change.action === "launch" ||
			change.action === "resume" ||
			change.action === "ship_variant"
		) {
			await a.annotate(written.read.experiment, change);
		}
	}
	return answer;
}

/** A body a lifecycle action takes, read: none at all is no fields. */
async function lifecycleBody<T extends v.GenericSchema>(
	a: ExperimentsAsked,
	schema: T,
	what: string,
) {
	const parsed = v.safeParse(schema, await bodyOf(a.request));
	if (!parsed.success) throw problemOf(parsed.issues, what);
	return parsed.output as v.InferOutput<T>;
}

/** A lifecycle action that takes nothing but the version its writer read, where sent. */
async function plainAction(a: ExperimentsAsked, change: Lifecycle, what: string) {
	const body = await lifecycleBody(a, ExperimentActionRequest, what);
	return lifecycle(a, change, body.expected_version);
}

/**
 * `POST …/launch`: it starts now, said with how long it needs — its
 * estimate from the traffic before now, judged by the policy first, never
 * what decides whether it may launch — and the estimate kept in PostHog's
 * `running_time_calculation`, its effect, total sample and days, which its
 * verdict sizes by until its own control can. A dry run is judged, planned
 * and estimated alike, and writes nothing.
 */
export async function launchExperiment(a: ExperimentsAsked): Promise<Response> {
	const { expected_version, dry_run, acknowledge_unrendered } = await lifecycleBody(
		a,
		ExperimentLaunchRequest,
		"a launch",
	);
	const held = await heldNow(a, idOf(a.id, noExperiment));
	// A slot variant whose checks failed never goes live; one unchecked or not rendered, not by a
	// limited credential, nor unrendered by a person who does not say they know (§5.52).
	await checkSlotLaunch(a.store, idOf(a.id, noExperiment), {
		limited: a.limited === true,
		now: a.now(),
		launch: true,
		acknowledgeUnrendered: acknowledge_unrendered === true,
		assetExists: a.assetExists,
	});
	const said: Said = async (id) => {
		const read = await a.store.experiments({ op: "get", id });
		const estimate = read ? await estimateSaid(a, read) : { error: noExperiment(a.id).body };
		const kept = "sample_size_per_variant" in estimate ? runningTimeOf(estimate as never) : null;
		// A bandit's triage priors, where triage (§5.57) ranked its variants as they are now (§5.59).
		const rule = read?.experiment.bandit
			? ruleOf(read.experiment, read.flag ?? undefined)
			: undefined;
		const triage = rule
			? await triagePriors(
					a.store,
					id,
					Object.fromEntries(rule.variants.map((one) => [one.key, specHash(one.value)])),
					a.now(),
				)
			: {};
		return {
			change: {
				action: "launch",
				...(kept ? { running_time_calculation: kept } : {}),
				...(Object.keys(triage).length > 0 ? { triage_priors: triage } : {}),
			},
			more: { estimate },
		};
	};
	if (dry_run) return lifecycleShown(a, { action: "launch" }, expected_version, said);
	return lifecycle(a, { action: "launch" }, expected_version, said, held);
}
export const pauseExperiment = (a: ExperimentsAsked) =>
	plainAction(a, { action: "pause" }, "a pause");
export const resumeExperiment = async (a: ExperimentsAsked) => {
	// A slot experiment's variants served again: judged as its launch judges them (§5.52); an
	// optimizer's live arms alone, its candidates serving no one.
	const id = idOf(a.id, noExperiment);
	const read = await a.store.experiments({ op: "get", id });
	const optimizer = read?.experiment;
	await checkSlotLaunch(a.store, id, {
		limited: a.limited === true,
		now: a.now(),
		assetExists: a.assetExists,
		...(optimizer?.bandit?.optimizer
			? {
					only: liveArms(optimizer.bandit.optimizer, [
						...cutVariantsOf(optimizer),
						...(optimizer.excluded_variants ?? []),
					]),
				}
			: {}),
	});
	const body = await lifecycleBody(a, ExperimentActionRequest, "a resume");
	return lifecycle(
		a,
		{ action: "resume" },
		body.expected_version,
		undefined,
		read ? heldVersions(a, read) : undefined,
	);
};

/**
 * A slot variant proposed into a running or paused optimizer (§5.59's
 * optimizer), kept as a candidate: in its rule at no one's share in
 * every version, so its gates can render it, until `add_arm`. Written
 * through the lifecycle's own path, the agent policy and its record as any
 * action's, with the version its proposer read.
 */
export async function proposeCandidate(
	a: ExperimentsAsked,
	variant: string,
	value: Json,
	expectedVersion: number,
): Promise<Json> {
	const answer = await lifecycle(
		a,
		{ action: "optimizer_candidate", variant_key: variant, value },
		expectedVersion,
	);
	return (await answer.json()) as Json;
}

/**
 * `POST …/add_arm` (§5.59's optimizer): a candidate enters a running
 * optimizer's split. Its checks judged as a ship judges a variant served
 * more (failed, by no one; unchecked, pending, stale or unrendered, not by
 * a limited credential), then the agent policy, which asks a person where
 * `generated_variants_need_approval` holds; its triage prior (§5.57) taken as
 * it enters, summed with its neutral 20.
 */
export async function addExperimentArm(a: ExperimentsAsked): Promise<Response> {
	const { expected_version, dry_run, variant_key } = await lifecycleBody(
		a,
		ExperimentAddArmRequest,
		"an arm added",
	);
	const id = idOf(a.id, noExperiment);
	const held = await heldNow(a, id);
	await checkSlotLaunch(a.store, id, {
		limited: a.limited === true,
		now: a.now(),
		assetExists: a.assetExists,
		only: [variant_key],
	});
	const said: Said = async () => {
		const read = await a.store.experiments({ op: "get", id });
		const rule = read ? ruleOf(read.experiment, read.flag ?? undefined) : undefined;
		const value = rule?.variants.find((one) => one.key === variant_key)?.value;
		const triage =
			value === undefined
				? {}
				: await triagePriors(a.store, id, { [variant_key]: specHash(value) }, a.now());
		const prior = triage[variant_key];
		return {
			change: {
				action: "add_arm",
				variant_key,
				...(prior ? { prior: { key: variant_key, lift: prior.lift, n: prior.n } } : {}),
			},
			more: {},
		};
	};
	const change: Lifecycle = { action: "add_arm", variant_key };
	if (dry_run) return lifecycleShown(a, change, expected_version, said);
	return lifecycle(a, change, expected_version, said, held);
}
export const resetExperiment = (a: ExperimentsAsked) => lifecycle(a, { action: "reset" });
export const unarchiveExperiment = (a: ExperimentsAsked) => lifecycle(a, { action: "unarchive" });

export async function endExperiment(a: ExperimentsAsked): Promise<Response> {
	const { expected_version, ...body } = await lifecycleBody(a, ExperimentEndRequest, "an end");
	return lifecycle(a, { action: "end", ...body }, expected_version);
}

export async function shipVariant(a: ExperimentsAsked): Promise<Response> {
	const { expected_version, dry_run, ...body } = await lifecycleBody(
		a,
		ExperimentShipRequest,
		"a variant shipped",
	);
	const change: Lifecycle = { action: "ship_variant", ...body };
	const held = await heldNow(a, idOf(a.id, noExperiment));
	// A slot variant shipped is served to everyone: judged as its launch judged it (§5.52).
	await checkSlotLaunch(a.store, idOf(a.id, noExperiment), {
		limited: a.limited === true,
		now: a.now(),
		assetExists: a.assetExists,
		only: [body.variant_key],
	});
	// A variant its guardrails cut, before the policy: whoever ships it says they know, a limited
	// credential's request with it then asked of a person (§5.45), whose approval ships it as sent.
	const read = await a.store.experiments({ op: "get", id: idOf(a.id, noExperiment) });
	const cutProblem = read ? shipCutProblem(read.experiment, body) : null;
	if (cutProblem) {
		throw new ApiError(409, {
			type: "invalid_request",
			code: "variant_cut",
			detail: cutProblem,
			attr: "acknowledge_cut",
			extra: {
				cut: (read?.experiment.cut_variants ?? []).filter(
					(one) => one.key === body.variant_key && one.restored_at === null,
				),
			},
		});
	}
	if (dry_run) return lifecycleShown(a, change, expected_version);
	return lifecycle(a, change, expected_version, undefined, held);
}

/**
 * A ship's or a launch's dry run (§5.45): judged by the agent policy as the
 * action is, planned as the flags object plans it, and nothing written; with
 * whom its flag reaches now and would after, and what the action says
 * besides — a launch's estimate.
 */
async function lifecycleShown(
	a: ExperimentsAsked,
	asked: Lifecycle,
	expectedVersion?: number,
	said?: Said,
): Promise<Response> {
	const id = idOf(a.id, noExperiment);
	await a.guard?.lifecycle(id, asked);
	const { change, more } = said ? await said(id) : { change: asked, more: {} };
	const read = await a.store.experiments({ op: "get", id });
	if (!read) throw noExperiment(a.id);
	const { experiment, flag } = read;
	if (expectedVersion !== undefined && experiment.version !== expectedVersion) {
		throw refusedOf({
			status: 409,
			detail: `The experiment is at version ${experiment.version}, not ${expectedVersion}: it changed since it was read. Read it again, and decide again.`,
			extra: { current_version: experiment.version },
		});
	}
	// A ship or a launch reads only the experiment and its flag of the project.
	const planned = planLifecycle(experiment, change, {
		now: a.now(),
		by: a.by,
		flags: flag ? [flag] : [],
		experiments: [experiment],
		savedMetrics: read.saved,
		holdouts: read.holdout ? [read.holdout] : [],
		owners: new Map(),
		nextId: 0,
		uuid: () => crypto.randomUUID(),
	});
	if ("refused" in planned) throw refusedOf(planned.refused);
	const write = planned.plan.flags.find((one) => one.op === "update" && one.id === flag?.id);
	const shipped = flag && write ? ({ ...flag, ...write.fields } as StoredFlag) : flag;
	return json({
		...experimentJson({ ...read, experiment: planned.plan.experiment, flag: shipped }, a.zone),
		dry_run: true,
		...(a.reach && flag && shipped ? { reach: await a.reach(flag, shipped) } : {}),
		...more,
	});
}

/** Whether an archive turns its flag off too: then it needs `feature_flag:write`. */
export async function archiveDisables(request: Request): Promise<boolean> {
	const parsed = v.safeParse(ExperimentArchiveRequest, await bodyOf(request.clone()));
	return parsed.success && parsed.output.disable_feature_flag === true;
}

export async function archiveExperiment(a: ExperimentsAsked): Promise<Response> {
	const body = await lifecycleBody(a, ExperimentArchiveRequest, "an archive");
	return lifecycle(a, {
		action: "archive",
		disable_feature_flag: body.disable_feature_flag === true,
	});
}

/** `POST …/duplicate`, PostHog's: a draft copy, 201. */
export async function duplicateExperiment(a: ExperimentsAsked): Promise<Response> {
	const body = await lifecycleBody(a, ExperimentDuplicateRequest, "a duplicate");
	await a.guard?.create({});
	const id = idOf(a.id, noExperiment);
	await a.guard?.copy(id, body.feature_flag_key);
	const written = await a.store.experiments({
		op: "duplicate",
		id,
		...(body.feature_flag_key === undefined ? {} : { feature_flag_key: body.feature_flag_key }),
		...(body.name === undefined ? {} : { name: body.name }),
		by: a.by,
		now: a.now(),
		...(a.guard ? { note: a.guard.note() } : {}),
	});
	return answered(a, written, 201);
}

/** `POST …/exposure_cohort`, PostHog's `create_exposure_cohort_for_experiment`: 201, `{"cohort"}`. */
export async function exposureCohort(
	a: ExperimentsAsked,
	cohortJson: (cohort: unknown) => Json,
): Promise<Response> {
	const made = await a.store.experiments({
		op: "exposure_cohort",
		id: idOf(a.id, noExperiment),
		by: a.by,
		now: a.now(),
		// The cohort made is recorded as every cohort is (§5.45).
		...(a.guard ? { note: a.guard.note() } : {}),
	});
	if (!made) throw noExperiment(a.id);
	if ("refused" in made) throw refusedOf(made.refused);
	await a.forget();
	return json({ cohort: cohortJson(made.cohort) }, 201);
}

// ---------------------------------------------------------------------------
// The list: PostHog's `filter_experiments_queryset`.

const ORDERS = new Set([
	"created_at",
	"created_by",
	"updated_at",
	"name",
	"start_date",
	"end_date",
	"duration",
	"status",
	"conclusion",
]);

const CONCLUSION_RANK: Record<string, number> = {
	won: 1,
	lost: 2,
	inconclusive: 3,
	stopped_early: 4,
	invalid: 5,
};

/** PostHog's `_parse_tag_names`: a JSON list of names, anything else none. */
function tagNames(value: string | undefined): string[] {
	if (value === undefined) return [];
	try {
		const parsed = JSON.parse(value) as unknown;
		return Array.isArray(parsed)
			? parsed.filter((tag): tag is string => typeof tag === "string")
			: [];
	} catch {
		return [];
	}
}

/** PostHog's `parse_created_by_ids`: one, a JSON list, or a comma-separated list. */
function creators(value: string | undefined): string[] {
	if (value === undefined || value.trim() === "") return [];
	try {
		const parsed = JSON.parse(value) as unknown;
		if (Array.isArray(parsed)) return parsed.map(String);
		return [String(parsed)];
	} catch {
		return value
			.split(",")
			.map((part) => part.trim())
			.filter(Boolean);
	}
}

/** Every event a value's nodes name, and every action: PostHog's `collect_metric_events_and_action_ids`. */
function eventsAndActions(value: unknown, events: Set<string>, actions: Set<number>): void {
	if (Array.isArray(value)) {
		for (const item of value) eventsAndActions(item, events, actions);
		return;
	}
	if (typeof value !== "object" || value === null) return;
	const node = value as Json;
	if (typeof node.event === "string" && node.event !== "") events.add(node.event);
	if (typeof node.action === "number") actions.add(node.action);
	for (const [key, item] of Object.entries(node)) {
		if (key !== "event" && key !== "action") eventsAndActions(item, events, actions);
	}
}

/** Whether metrics name `event`: directly, or through an action's step. PostHog's `filter_metric_group_ids_by_event`. */
function namesEvent(
	metrics: readonly unknown[],
	event: string,
	actionEvents: ReadonlyMap<number, ReadonlySet<string>>,
): boolean {
	const events = new Set<string>();
	const actions = new Set<number>();
	eventsAndActions(metrics, events, actions);
	if (events.has(event)) return true;
	return [...actions].some((id) => actionEvents.get(id)?.has(event) === true);
}

async function actionEventsOf(store: FlagStore): Promise<Map<number, Set<string>>> {
	return new Map(
		(await store.listActions()).map((action) => [
			action.id,
			new Set(
				action.steps.flatMap((step) =>
					typeof step.event === "string" && step.event ? [step.event] : [],
				),
			),
		]),
	);
}

/** Postgres orders nulls last ascending, first descending. */
function compareNullable(
	a: number | string | null,
	b: number | string | null,
	descending: boolean,
): number {
	if (a === b) return 0;
	if (a === null) return descending ? -1 : 1;
	if (b === null) return descending ? 1 : -1;
	const order =
		typeof a === "string" ? a.localeCompare(b as string, "en") : (a as number) - (b as number);
	return descending ? -order : order;
}

/**
 * `GET /v0/experiments`: none deleted; not archived unless asked; by
 * `status`, `created_by_id`, `feature_flag_id`, `search`, `event`, `tags`,
 * `excluded_tags` and `type`; in PostHog's `order`, newest first unless
 * asked. A page of `limit` from `offset`; no metrics, as PostHog's list.
 */
export async function listExperiments(a: ExperimentsAsked): Promise<Response> {
	const params = readParams(a.url, [
		"status",
		"archived",
		"created_by_id",
		"feature_flag_id",
		"search",
		"event",
		"tags",
		"excluded_tags",
		"order",
		"type",
		"limit",
		"offset",
	]);
	const { limit, offset } = pageParams(params);
	const listed = await a.store.experiments({ op: "list" });
	const flags = new Map(listed.flags.map((flag) => [flag.id, flag]));
	const holdouts = new Map(listed.holdouts.map((holdout) => [holdout.id, holdout]));
	const savedById = new Map(listed.saved.map((metric) => [metric.id, metric]));
	const now = a.now();
	let found = listed.experiments.filter((experiment) => !experiment.deleted);
	const statusOf = (experiment: StoredExperiment) =>
		experimentStatus(
			experiment,
			ruleOf(
				experiment,
				experiment.feature_flag_id === null ? undefined : flags.get(experiment.feature_flag_id),
			),
		);

	const status = one(params, "status", 32)?.toLowerCase();
	const wanted = status === "complete" ? "stopped" : status;
	if (wanted === "exposure_frozen") found = [];
	else if (
		wanted === "draft" ||
		wanted === "running" ||
		wanted === "paused" ||
		wanted === "stopped"
	) {
		found = found.filter((experiment) => statusOf(experiment) === wanted);
	}
	const archived = one(params, "archived", 16);
	const archivedWanted = archived === undefined ? false : archived.toLowerCase() === "true";
	found = found.filter((experiment) => experiment.archived === archivedWanted);
	const by = creators(one(params, "created_by_id", 4000));
	if (by.length > 0) found = found.filter((experiment) => by.includes(experiment.created_by));
	const flagId = one(params, "feature_flag_id", 32);
	if (flagId !== undefined) {
		if (!/^-?[0-9]+$/.test(flagId))
			throw invalid("invalid_value", "feature_flag_id must be an integer", "feature_flag_id");
		found = found.filter((experiment) => experiment.feature_flag_id === Number(flagId));
	}
	const type = one(params, "type", 16);
	if (type !== undefined) {
		if (type !== "product" && type !== "web")
			throw invalid("invalid_value", "`type` is `product` or `web`", "type");
		found = found.filter((experiment) => experiment.type === type);
	}
	const event = one(params, "event", 400);
	if (event !== undefined) {
		const actionEvents = await actionEventsOf(a.store);
		found = found.filter((experiment) =>
			namesEvent(
				[
					...experiment.metrics,
					...experiment.metrics_secondary,
					...experiment.saved_metrics.flatMap((link) => savedById.get(link.id)?.metric ?? []),
				],
				event,
				actionEvents,
			),
		);
	}
	const tags = tagNames(one(params, "tags", 4000));
	if (tags.length > 0)
		found = found.filter((experiment) => experiment.tags.some((tag) => tags.includes(tag)));
	const excluded = tagNames(one(params, "excluded_tags", 4000));
	if (excluded.length > 0) {
		found = found.filter((experiment) => !experiment.tags.some((tag) => excluded.includes(tag)));
	}
	const search = one(params, "search", 400);
	if (search !== undefined) {
		found = found.filter((experiment) =>
			experiment.name.toLowerCase().includes(search.toLowerCase()),
		);
	}

	const order = one(params, "order", 32);
	if (order !== undefined && !ORDERS.has(order.replace(/^-/, ""))) {
		throw invalid("invalid_value", `Invalid order field: '${order}'`, "order");
	}
	const descending = order?.startsWith("-") ?? true;
	const field = order?.replace(/^-/, "") ?? "created_at";
	const keyOf = (e: StoredExperiment): number | string | null => {
		switch (field) {
			case "name":
				return e.name;
			case "created_by":
				return e.created_by;
			case "updated_at":
				return e.updated_at;
			case "start_date":
				return e.start_date;
			case "end_date":
				return e.end_date;
			case "duration":
				return e.start_date === null ? null : (e.end_date ?? now) - e.start_date;
			case "status":
				return e.start_date === null ? 0 : e.end_date === null ? 1 : 2;
			case "conclusion":
				return e.conclusion === null ? 6 : (CONCLUSION_RANK[e.conclusion] ?? 6);
			default:
				return e.created_at;
		}
	};
	found.sort((x, y) => compareNullable(keyOf(x), keyOf(y), descending) || x.id - y.id);
	const page = found.slice(offset, offset + limit);
	return json({
		experiments: page.map((experiment) =>
			experimentJson(
				{
					experiment,
					flag:
						experiment.feature_flag_id === null
							? null
							: (flags.get(experiment.feature_flag_id) ?? null),
					saved: experiment.saved_metrics.flatMap((link) => savedById.get(link.id) ?? []),
					holdout:
						experiment.holdout_id === null ? null : (holdouts.get(experiment.holdout_id) ?? null),
				},
				a.zone,
				false,
			),
		),
		has_more: found.length > offset + limit,
	});
}

// ---------------------------------------------------------------------------
// Its results, asked now.

/** An error as a result carries it: the API's own body, or a fault, named, not dumped. */
function errorBodyOf(error: unknown) {
	if (error instanceof ApiError) return error.body;
	console.error(
		"an experiment's metric failed",
		error instanceof Error ? `${error.name}: ${error.message}` : "error",
	);
	return {
		type: "server_error",
		code: "internal",
		detail: "something went wrong on the server; its logs say what",
	};
}

/**
 * `GET /v0/experiments/{id}/results`: each metric's `experiment` answer —
 * primary, secondary, shared — four at a time, each asked as `/v0/query`
 * asks it, cached with it, and each failing alone. `metric` asks one; `to`
 * an earlier end, clamped to the experiment's; `exposures` its exposures
 * too; `refresh`, `dry_run` and `max_bytes` are each question's. A draft
 * has none, in PostHog's words.
 */
export async function experimentResults(a: ExperimentsAsked): Promise<Response> {
	const params = readParams(a.url, [
		"metric",
		"to",
		"exposures",
		"refresh",
		"dry_run",
		"max_bytes",
	]);
	const read = await readOf(a);
	const e = read.experiment;
	if (e.start_date === null)
		throw invalid("invalid_value", "Experiment has not been started yet", "start_date");
	const arms = armsOf(e, read.flag ?? undefined);
	if (!arms) throw conflict(`the flag ${e.feature_flag_key} no longer has this experiment's rule`);
	const to = endOf(e, params, a.now());
	const run = {
		...(booleanParam(params, "refresh") ? { refresh: true } : {}),
		...(booleanParam(params, "dry_run") ? { dry_run: true } : {}),
		...((): Json => {
			const max = wholeParam(params, "max_bytes", 1, Number.MAX_SAFE_INTEGER);
			return max === undefined ? {} : { max_bytes: max };
		})(),
	};
	const only = one(params, "metric", 200);
	let metrics = resolvedMetrics(e, read.saved);
	if (only !== undefined) {
		metrics = metrics.filter((metric) => metric.uuid === only);
		if (metrics.length === 0)
			throw invalid(
				"invalid_value",
				`the experiment has no metric with the uuid ${only}`,
				"metric",
			);
	}
	const answers = Array.from<Json>({ length: metrics.length });
	let next = 0;
	const worker = async () => {
		for (let i = next++; i < metrics.length; i = next++) {
			const metric = metrics[i] as ResolvedMetric;
			const shown = {
				uuid: metric.uuid,
				name: metric.name,
				role: metric.role,
				saved_metric: metric.saved_metric,
			};
			try {
				const question = experimentQuestion(
					e,
					metric,
					arms,
					{ from: e.start_date as number, to },
					a.zone,
				);
				answers[i] = {
					...shown,
					answer: await a.ask(readQuestion({ ...question, ...run }) as WholeQuestion),
				};
			} catch (error) {
				answers[i] = { ...shown, error: errorBodyOf(error) };
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(METRICS_AT_ONCE, metrics.length) }, worker));
	let exposures: Json | undefined;
	if (booleanParam(params, "exposures")) {
		const first = metrics[0] ?? resolvedMetrics(e, read.saved)[0];
		const question = experimentQuestion(
			e,
			first ?? {
				uuid: "",
				role: "primary",
				saved_metric: null,
				name: null,
				goal: "increase",
				metric: {},
				breakdowns: null,
			},
			arms,
			{ from: e.start_date, to },
			a.zone,
		);
		const {
			metric: _metric,
			breakdowns: _breakdowns,
			stats: _stats,
			baseline: _baseline,
			only_matured: _matured,
			...scope
		} = question;
		try {
			exposures = {
				answer: await a.ask(
					readQuestion({ ...scope, kind: "experiment_exposures", ...run }) as WholeQuestion,
				),
			};
		} catch (error) {
			exposures = { error: errorBodyOf(error) };
		}
	}
	// How its guardrails judge a breach, as its verdict judges a harm (§5.45).
	const guarded = await a.store.guardrails?.({
		op: "status",
		scope: "Experiment",
		item_id: String(e.id),
	});
	const guardrails = guarded
		? {
				alpha: guarded.settings.alpha,
				min_exposures: guarded.settings.min_exposures,
				metrics: guarded.config.metrics,
			}
		: undefined;
	return json({
		experiment: { id: e.id, status: experimentStatus(e, ruleOf(e, read.flag ?? undefined)) },
		results: answers,
		...(exposures ? { exposures } : {}),
		verdict: verdictFor(
			e,
			arms,
			metrics,
			answers,
			to,
			guardrails,
			(await a.guard?.mayStop()) ?? true,
		),
	});
}

/**
 * What its results say to do (`@plovent/query`'s `experiment-verdict.ts`):
 * decided on its first primary metric, in its display order, its secondary
 * ones and those its guardrails name read for harms, early as its
 * guardrails judge a breach; sized for its minimum detectable effect, by its
 * control's sums or the sample kept at launch; held to its
 * `max_duration_days`; a harm's pause asked of a person where the caller may
 * not stop it. As of the results' end. Null where its first primary
 * metric has no answer: failed, priced only, or not asked.
 */
function verdictFor(
	e: StoredExperiment,
	arms: NonNullable<ReturnType<typeof armsOf>>,
	metrics: readonly ResolvedMetric[],
	answers: readonly Json[],
	to: number,
	guardrails: VerdictInput["guardrails"],
	mayStop: boolean,
): Verdict | null {
	const order = e.primary_metrics_ordered_uuids ?? [];
	const rank = (metric: ResolvedMetric) => {
		const i = order.indexOf(metric.uuid);
		return metric.role === "primary" ? (i === -1 ? order.length : i) : Number.MAX_SAFE_INTEGER;
	};
	const read: VerdictMetric[] = metrics
		.map((metric, i) => ({ metric, answer: answers[i] }))
		.sort((x, y) => rank(x.metric) - rank(y.metric))
		.map(({ metric, answer }) => {
			const results = (answer?.answer as { results?: ExperimentResults | null } | undefined)
				?.results;
			return {
				uuid: metric.uuid,
				name: metricNameOf(metric),
				role: metric.role,
				goal: metric.goal,
				metric_type: calculatorMetricType(metric.metric),
				kind: metricKindOf(metric.metric, []),
				results: results ?? null,
			};
		});
	const kept = (e.running_time_calculation ?? {}).recommended_sample_size;
	return verdictOf({
		metrics: read,
		settings: statsSettingsOf(e.stats ?? {}),
		minimum_detectable_effect: effectOf(e),
		start: e.start_date as number,
		now: to,
		end: e.end_date,
		max_duration_days: e.max_duration_days ?? null,
		recommended_sample_size: typeof kept === "number" ? kept : null,
		weights: Object.fromEntries(arms.keys.map((key, i) => [key, arms.weights[i] ?? 0])),
		...(guardrails ? { guardrails } : {}),
		may_stop: mayStop,
		// A bandit's statistics are by version, approximate; nothing ships before a week (§5.59).
		...(e.bandit && e.bandit.versions.length > 0 ? { bandit: true } : {}),
		// What its guardrails cut, reported as cut and never shipped (§5.45).
		...(cutVariantsOf(e).length > 0
			? {
					cut: Object.fromEntries(
						(e.cut_variants ?? [])
							.filter((cut) => cut.restored_at === null)
							.map((cut) => [cut.key, { at: new Date(cut.at).toISOString(), reason: cut.reason }]),
					),
				}
			: {}),
	});
}

/** A question's end: `to` where asked, never past the experiment's end; its end, else now. */
function endOf(e: StoredExperiment, params: URLSearchParams, now: number): number {
	const asked = one(params, "to", 64);
	const end = e.end_date ?? now;
	if (asked === undefined) return end;
	const at = Date.parse(asked);
	if (!Number.isFinite(at)) throw invalid("invalid_value", "`to` must be ISO 8601", "to");
	return Math.min(at, end);
}

// ---------------------------------------------------------------------------
// Day by day.

/** A point's day, its statistics worked out now: its answer, or why there is none. */
function dayJson(point: StoredPoint | undefined, experiment: StoredExperiment) {
	if (!point) return { answer: null, error: null };
	if (point.status === "failed" || !point.sums) return { answer: null, error: point.error };
	try {
		return { answer: pointAnswer(point.sums, experiment), error: null };
	} catch (error) {
		return {
			answer: null,
			error: { code: "statistics", detail: error instanceof Error ? error.message : String(error) },
		};
	}
}

function backfillJson(backfill: StoredBackfill | null) {
	if (!backfill) return null;
	return {
		id: backfill.id,
		status: backfill.status,
		from: backfill.from_day,
		to: backfill.to_day,
		last_day: backfill.last_day,
		estimate_bytes: backfill.estimate_bytes,
		error: backfill.error,
		created_at: iso(backfill.created_at),
		updated_at: iso(backfill.updated_at),
	};
}

/**
 * `GET /v0/experiments/{id}/timeseries?metric=`: PostHog's
 * `timeseries_results`, its days and statuses — each of the project's days
 * from the start's to the end's or today's, its point or none — each day's
 * statistics worked out from its sums with the experiment's settings now.
 * Reads no events.
 */
export async function experimentTimeseries(a: ExperimentsAsked): Promise<Response> {
	const params = readParams(a.url, ["metric"]);
	const metric = one(params, "metric", 200);
	if (metric === undefined)
		throw invalid("missing_field", "metric_uuid query parameter is required", "metric");
	const id = idOf(a.id, noExperiment);
	const found = await a.store.experiments({ op: "points", id, metric });
	if (!found) throw noExperiment(a.id);
	const e = found.read.experiment;
	if (e.start_date === null)
		throw invalid("invalid_value", "Experiment has not been started yet", "start_date");
	if (found.fingerprint === null) {
		throw invalid(
			"invalid_value",
			`the experiment has no metric with the uuid ${metric}`,
			"metric",
		);
	}
	const zone = Zone.of(a.zone);
	const days = daysBetween(dayIn(e.start_date, zone), dayIn(e.end_date ?? a.now(), zone), zone);
	const byDay = new Map(found.points.map((point) => [point.day, point]));
	let completed = 0;
	let failed = 0;
	let computed: number | null = null;
	const shown = days.map((day) => {
		const point = byDay.get(day);
		if (point?.status === "completed") completed++;
		if (point?.status === "failed") failed++;
		if (
			point &&
			point.status === "completed" &&
			(computed === null || point.computed_at > computed)
		) {
			computed = point.computed_at;
		}
		return { day, ...dayJson(point, e) };
	});
	const calculated = completed + failed;
	const status =
		calculated === 0
			? "pending"
			: completed === 0
				? "failed"
				: completed === days.length
					? "completed"
					: "partial";
	return json({
		metric,
		fingerprint: found.fingerprint,
		status,
		days: shown,
		computed_at: computed === null ? null : iso(computed),
		backfill: backfillJson(found.backfill),
	});
}

/**
 * `POST …/timeseries/backfill {"metric"}`, PostHog's
 * `recalculate_timeseries`: each day asked as of its end by the points'
 * Workflow, from where it left off. Priced first, every day's estimate
 * added up — `dry_run` answers that — and charged to the token's hour once
 * admitted. The active one is answered as it is (200); a new one, the
 * metric's points dropped, 202.
 */
export async function backfillTimeseries(a: ExperimentsAsked): Promise<Response> {
	const parsed = v.safeParse(ExperimentBackfillRequest, await bodyOf(a.request));
	if (!parsed.success) throw problemOf(parsed.issues, "a backfill");
	const { metric, dry_run, max_bytes } = parsed.output;
	const id = idOf(a.id, noExperiment);
	const read = await readOf(a);
	const e = read.experiment;
	if (e.start_date === null) {
		throw invalid(
			"invalid_value",
			"Cannot recalculate timeseries for experiment that hasn't started",
			"metric",
		);
	}
	const resolved = resolvedMetrics(e, read.saved).find((one) => one.uuid === metric);
	if (!resolved)
		throw invalid(
			"invalid_value",
			`the experiment has no metric with the uuid ${metric}`,
			"metric",
		);
	const arms = armsOf(e, read.flag ?? undefined);
	if (!arms) throw conflict(`the flag ${e.feature_flag_key} no longer has this experiment's rule`);
	const zone = Zone.of(a.zone);
	const now = a.now();
	const first = dayIn(e.start_date, zone);
	const last = dayIn(e.end_date ?? now, zone);
	const days = daysBetween(first, last, zone);
	// Every day's question priced, dry: what the backfill reads, added up. Where
	// questions cannot be priced here, it runs unpriced, as they do.
	let bytes = 0;
	let priced = true;
	for (const day of days) {
		if (!priced) break;
		const to = Math.min(dayEnd(day, zone), e.end_date ?? Number.POSITIVE_INFINITY, now);
		const question = experimentQuestion(
			e,
			resolved,
			arms,
			{ from: e.start_date, to: to === e.end_date ? to : to - 1 },
			a.zone,
		);
		let dry: { meta?: { estimate?: { bytes?: number } } };
		try {
			dry = (await a.ask(
				readQuestion({
					...question,
					dry_run: true,
					...(max_bytes === undefined ? {} : { max_bytes }),
				}) as WholeQuestion,
			)) as typeof dry;
		} catch (error) {
			if (error instanceof ApiError && error.body.code === "not_configured") {
				priced = false;
				break;
			}
			throw error;
		}
		const estimate = dry.meta?.estimate?.bytes;
		if (typeof estimate === "number") bytes += estimate;
		else priced = false;
	}
	const estimate = priced ? { bytes, days: days.length } : { bytes: null, days: days.length };
	if (dry_run) return json({ backfill: null, estimate });
	if (!a.points) {
		throw new ApiError(404, {
			type: "invalid_request",
			code: "not_configured",
			detail:
				"a backfill runs on the EXPERIMENT_POINTS Workflow, which this deployment has not bound",
		});
	}
	if (a.meter && priced && bytes > 0) {
		const used = await a.meter.used();
		if (used + bytes > a.meter.budget) {
			throw new ApiError(429, {
				type: "throttled_error",
				code: "hourly_budget",
				detail: `this token has read ${used} bytes this hour, and this backfill would take it to about ${used + bytes}: its budget is ${a.meter.budget} bytes an hour`,
				extra: { used, budget: a.meter.budget, estimate },
			});
		}
	}
	const made = await a.store.experiments({
		op: "backfill",
		id,
		metric,
		from_day: first,
		to_day: last,
		estimate_bytes: priced ? bytes : null,
		max_bytes: max_bytes ?? null,
		now,
	});
	if (!made) throw noExperiment(a.id);
	if ("refused" in made) throw refusedOf(made.refused);
	if (!made.existing) {
		if (a.meter && priced && bytes > 0) a.meter.charge(bytes);
		try {
			await a.points.start(a.project, made.backfill, id);
		} catch (error) {
			await a.store.experiments({
				op: "backfill_state",
				backfill: made.backfill.id,
				status: "failed",
				error: error instanceof Error ? error.message : "the backfill would not start",
				now: a.now(),
			});
			throw error;
		}
	}
	return json({ backfill: backfillJson(made.backfill), estimate }, made.existing ? 200 : 202);
}

// ---------------------------------------------------------------------------
// Shared metrics.

function savedMetricJson(
	metric: StoredSavedMetric,
	experiments: readonly StoredExperiment[] | null,
) {
	return {
		id: metric.id,
		name: metric.name,
		description: metric.description,
		metric: metric.metric,
		tags: metric.tags,
		linked_experiments:
			experiments === null
				? []
				: experiments
						.filter(
							(one) => !one.deleted && one.saved_metrics.some((link) => link.id === metric.id),
						)
						.map((one) => ({
							id: one.id,
							name: one.name,
							is_running: one.start_date !== null && one.end_date === null,
						})),
		created_at: iso(metric.created_at),
		created_by: metric.created_by,
		updated_at: iso(metric.updated_at),
	};
}

/** `GET /v0/experiment_saved_metrics`: newest first; `search` in names, `event` in metrics; a page. */
export async function listSavedMetrics(a: ExperimentsAsked): Promise<Response> {
	const params = readParams(a.url, ["search", "event", "limit", "offset"]);
	const { limit, offset } = pageParams(params);
	const { saved } = await a.store.experiments({ op: "saved_metrics" });
	let found = [...saved].sort((x, y) => y.created_at - x.created_at || y.id - x.id);
	const search = one(params, "search", 400);
	if (search !== undefined) {
		found = found.filter((metric) => metric.name.toLowerCase().includes(search.toLowerCase()));
	}
	const event = one(params, "event", 400);
	if (event !== undefined) {
		const actionEvents = await actionEventsOf(a.store);
		found = found.filter((metric) => namesEvent([metric.metric], event, actionEvents));
	}
	return json({
		experiment_saved_metrics: found
			.slice(offset, offset + limit)
			.map((metric) => savedMetricJson(metric, null)),
		has_more: found.length > offset + limit,
	});
}

/** A shared metric's metric checked as an experiment's: the question's reader, nothing asked. */
async function checkSharedMetric(
	a: ExperimentsAsked,
	metric: Json,
	known?: ReadonlySet<number>,
): Promise<void> {
	await checkMetrics(
		a,
		{
			exposure: null,
			activation: null,
			multiple_variants: "exclude",
			stats: {},
			only_matured: false,
		},
		[{ ...questionMetric(metric), at: "metric" }],
		known,
	);
}

/** Whether a metric sent is the one kept, as read back: not an empty one, which is never unchanged. */
function sameMetric(sent: Json, kept: MetricDoc): boolean {
	const { fingerprint: _fingerprint, ...doc } = sent;
	return Object.keys(doc).length > 0 && canonical(doc) === canonical(kept);
}

export async function createSavedMetric(a: ExperimentsAsked): Promise<Response> {
	const body = await bodyOf(a.request);
	const parsed = v.safeParse(SavedMetricRequest, body);
	if (!parsed.success) throw problemOf(parsed.issues, "a shared metric");
	await checkSharedMetric(a, parsed.output.metric as Json);
	const made = await a.store.experiments({
		op: "saved_metric_create",
		fields: { ...parsed.output, metric: parsed.output.metric as Json },
		by: a.by,
		now: a.now(),
	});
	if ("refused" in made) throw refusedOf(made.refused);
	return json(savedMetricJson(made.metric, []), 201);
}

export async function savedMetricAt(a: ExperimentsAsked): Promise<Response> {
	const id = idOf(a.id, noSavedMetric);
	const { saved, experiments } = await a.store.experiments({ op: "saved_metrics" });
	const found = saved.find((metric) => metric.id === id);
	if (!found) throw noSavedMetric(a.id);
	return json(savedMetricJson(found, experiments));
}

/** A shared metric changed: every experiment linking it reads the change, as PostHog's live reference. */
export async function updateSavedMetric(a: ExperimentsAsked): Promise<Response> {
	const sent = await bodyOf(a.request);
	knownKeys(sent, SavedMetricChange, "update", "ExperimentSavedMetric");
	const id = idOf(a.id, noSavedMetric);
	const current = (await a.store.experiments({ op: "saved_metrics" })).saved.find(
		(metric) => metric.id === id,
	);
	if (!current) throw noSavedMetric(a.id);
	// PostHog's `is_unchanged`: a metric sent back as kept is not read again, so a rule
	// newer than it blocks no rename; a changed one is checked for the actions it adds.
	const { metric: resent, ...rest } = sent;
	const body = isPlain(resent) && sameMetric(resent, current.metric) ? rest : sent;
	const parsed = v.safeParse(SavedMetricChange, body);
	if (!parsed.success) throw problemOf(parsed.issues, "a change to a shared metric");
	if (parsed.output.metric) {
		await checkSharedMetric(a, parsed.output.metric as Json, new Set(actionIdsIn(current.metric)));
		// What every experiment linking it measures, their guardrails among them (§5.45).
		await a.guard?.savedMetric(id);
	}
	const changed = await a.store.experiments({
		op: "saved_metric_update",
		id,
		fields: {
			...parsed.output,
			...(parsed.output.metric === undefined ? {} : { metric: parsed.output.metric as Json }),
		},
		now: a.now(),
	});
	if (!changed) throw noSavedMetric(a.id);
	if ("refused" in changed) throw refusedOf(changed.refused);
	const { experiments } = await a.store.experiments({ op: "saved_metrics" });
	return json(savedMetricJson(changed.metric, experiments));
}

/** A shared metric deleted, PostHog's hard delete: its links go with it. 204. */
export async function deleteSavedMetric(a: ExperimentsAsked): Promise<Response> {
	const id = idOf(a.id, noSavedMetric);
	await a.guard?.savedMetric(id);
	const deleted = await a.store.experiments({
		op: "saved_metric_delete",
		id,
		now: a.now(),
	});
	if (!deleted) throw noSavedMetric(a.id);
	return new Response(null, { status: 204 });
}

// ---------------------------------------------------------------------------
// Holdouts.

/** `GET /v0/experiment_holdouts`: in the order made; a page. */
export async function listHoldouts(a: ExperimentsAsked): Promise<Response> {
	const params = readParams(a.url, ["limit", "offset"]);
	const { limit, offset } = pageParams(params);
	const holdouts = await a.store.experiments({ op: "holdouts" });
	return json({
		experiment_holdouts: holdouts.slice(offset, offset + limit).map(holdoutJson),
		has_more: holdouts.length > offset + limit,
	});
}

export async function createHoldout(a: ExperimentsAsked): Promise<Response> {
	const parsed = v.safeParse(HoldoutRequest, await bodyOf(a.request));
	if (!parsed.success) throw problemOf(parsed.issues, "a holdout");
	const made = await a.store.experiments({
		op: "holdout_create",
		fields: parsed.output,
		by: a.by,
		now: a.now(),
	});
	if ("refused" in made) throw refusedOf(made.refused);
	return json(holdoutJson(made.holdout), 201);
}

export async function holdoutAt(a: ExperimentsAsked): Promise<Response> {
	const id = idOf(a.id, noHoldout);
	const found = (await a.store.experiments({ op: "holdouts" })).find(
		(holdout) => holdout.id === id,
	);
	if (!found) throw noHoldout(a.id);
	return json(holdoutJson(found));
}

/** A holdout changed: every rule naming it holds out its new share, in the same write. */
export async function updateHoldout(a: ExperimentsAsked): Promise<Response> {
	const parsed = v.safeParse(HoldoutChange, await bodyOf(a.request));
	if (!parsed.success) throw problemOf(parsed.issues, "a change to a holdout");
	const id = idOf(a.id, noHoldout);
	await a.guard?.holdout(id, parsed.output.exclusion_percentage);
	const changed = await a.store.experiments({
		op: "holdout_update",
		id,
		fields: parsed.output,
		now: a.now(),
		// Each flag whose rule it rewrites is recorded as changed, by whoever changed the holdout (§5.45).
		...(a.guard ? { note: a.guard.note() } : {}),
	});
	if (!changed) throw noHoldout(a.id);
	if ("refused" in changed) throw refusedOf(changed.refused);
	await a.forget();
	return json(holdoutJson(changed.holdout));
}

/** A holdout deleted: every rule naming it holds no one out. 204. */
export async function deleteHoldout(a: ExperimentsAsked): Promise<Response> {
	const id = idOf(a.id, noHoldout);
	await a.guard?.holdout(id, null);
	const deleted = await a.store.experiments({
		op: "holdout_delete",
		id,
		now: a.now(),
		...(a.guard ? { note: a.guard.note() } : {}),
	});
	if (!deleted) throw noHoldout(a.id);
	await a.forget();
	return new Response(null, { status: 204 });
}

// ---------------------------------------------------------------------------
// What a router's routes reuse (§5.62, `routers.ts`): a router is an experiment.

/** A router's metrics checked as an experiment's are, with an experiment's default settings. */
export async function checkRouterMetrics(
	a: ExperimentsAsked,
	metrics: readonly Json[] | undefined,
	secondary: readonly Json[] | undefined,
): Promise<void> {
	await checkMetrics(
		a,
		{
			exposure: null,
			activation: null,
			multiple_variants: "exclude",
			stats: {},
			only_matured: false,
		},
		[
			...(metrics ?? []).map((metric, i) => ({ ...questionMetric(metric), at: `metrics[${i}]` })),
			...(secondary ?? []).map((metric, i) => ({
				...questionMetric(metric),
				at: `metrics_secondary[${i}]`,
			})),
		],
	);
}

/** A write's experiment as kept, or its refusal said as the API says one; the flags' copies dropped. */
export async function writtenOf(
	a: ExperimentsAsked,
	written: ExperimentWritten | null,
): Promise<ExperimentRead> {
	if (!written) throw noExperiment(a.id);
	if ("refused" in written) throw refusedOf(written.refused);
	await a.forget();
	return written.read;
}

/** A failed metric's error, said in its place. */
export const metricErrorOf = errorBodyOf;
