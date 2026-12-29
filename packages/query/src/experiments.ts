/**
 * Experiments' results (API.md §5.18): PostHog's `ExperimentQuery`, as its
 * runner builds it (`products/experiments/backend/hogql_queries/` at
 * `6e7cc9f`), as SQL. Its statistics are `experiment-stats.ts`'s, and
 * `experiment-results.ts` brings the two together.
 *
 * ## Exposures
 *
 * Who saw which variant: each person — or group, for a group experiment — with
 * a `$feature_flag_called` event of the experiment's flag, from its start to
 * its end both included, whose `$feature_flag_response` is one of the
 * variants, the test accounts left out unless asked. Or, with a custom
 * exposure, its event or action, the variant read from `$feature/<flag>`. One
 * exposed to two variants is `$multiple`, and left out of the results; or,
 * with `first_seen`, keeps the first. Their first exposure is when their
 * metric starts.
 *
 * - A call carrying its variant's key — the Rules v2 contract's
 *   `$feature_flag_variant` — is of that variant, whatever its response:
 *   number and object variants, and variants sharing a value, are told
 *   apart by it. A call without, a v1 client's, is of the variant its
 *   response reports. One naming another experiment in
 *   `$feature_flag_experiment_id` is that experiment's.
 * - A response that is no variant is no exposure.
 * - One whose `$feature_flag_reason` says the flag was not split — a holdout,
 *   a paused experiment, a rollout's miss, no rule matched — is no exposure
 *   either: Plovent's flags give those the flag's default, which can be a
 *   variant's value, where PostHog's give `holdout-<id>` or `false`.
 * - Where Plovent's flag's variants have keys other than their values, the
 *   SDKs report the value, and each is read as its variant's key.
 * - With an activation event, one is exposed at their first activation from
 *   their first flag exposure on, in the variant the flag gave them, as
 *   PostHog's `activation_config`; one who never activates is not exposed.
 * - One whose first exposure — first flag exposure, with activation — capture
 *   bot-marked (`BOT_PROPERTY`) is not exposed, nor anything of theirs read:
 *   Plovent's. Read where they were served, before any variant was shown, so
 *   it leaves out the same of every arm; the exposures chart counts them
 *   apart, and the split is checked with them and without.
 *
 * ## Metrics
 *
 * Each exposed one's value, over the events from their first exposure — for
 * the conversion window, where one is set — then summed per variant: how
 * many, the sum of their values, and of the squares; a ratio's denominator's
 * the same, and the sum of the products.
 *
 * - **Mean:** a count, a sum, an average, a minimum or maximum of a property,
 *   distinct sessions, people or groups, or an aggregate in SQL; none is 0.
 *   Of a session property, each session's value once, of the sessions whose
 *   first metric event is from the first exposure on: one with none of those
 *   is no sample, as in PostHog.
 *   Clamped to percentiles of everyone's values — each breakdown
 *   combination's own — `$multiple` included, where asked, as PostHog's
 *   `quantileExact` takes them; or 1 at a threshold and 0 below it.
 * - **Funnel:** PostHog's funnel function (`funnels.ts`), the exposure its
 *   first step, so steps count only after it; within the conversion window,
 *   or three years.
 * - **Ratio:** two of the mean's values, each its own.
 * - **Retention:** of those who did the start event after exposure, whether
 *   they did the completion event in the retention window from it.
 *
 * Metric events are read from the start to the end plus the conversion
 * window, the end not included, where exposures include it: PostHog's. A
 * bot-marked one is none, an activation or a funnel's step neither, as a
 * page view capture marked is `$bot_pageview` and none of a `$pageview`'s.
 *
 * ## Breakdowns
 *
 * Up to three properties, each exposed one's as their first exposure — or
 * activation — had them, the null label where it had none: each row of
 * sums is a variant's in one combination of their values (PostHog's
 * `breakdown_value_N`), which `experiment-results.ts` answers each of.
 *
 * ## CUPED
 *
 * A mean without a threshold or session property, or an ordered funnel
 * without activation, can carry CUPED's
 * covariate: each exposed one's metric over the days before their first
 * exposure — a funnel's, whether they did its last step then — read from
 * the same events, from that many days before the start. Each variant's
 * sum of the covariate, of its squares, and of its products with the
 * metric: PostHog's `covariate_sum`, `covariate_sum_squares` and
 * `covariate_sum_product`.
 *
 * ## Weights
 *
 * A sampled person stands for `sample_interval` people (`weight`), so each
 * exposed person carries their weight, `weight`, their exposures' least,
 * and every sum is of their copies: `num_users` the weights' sum, each
 * value and square and product times the weight, so the sums are exactly
 * the ones over the people they stand for. A person's own value is theirs
 * unweighted, as each copy's is the same. A group is shared by the copies
 * of its people, so it is one, weighted 1; its value is over its events as
 * many times as each is weighted (`copiedRows`), as its people's copies
 * would have sent them. The clamping percentiles are the copies' too, each
 * value counted its weight's times.
 *
 * Each variant's sums also carry the sum of its weights squared,
 * `weight_sum_squares`, so the statistics take each kept person as one
 * draw, not as the copies they stand for (`effectiveSamples`,
 * `experiment-results.ts`): the copies of a person are not independent
 * samples, and read as such they would understate a variant's variance by
 * up to the weight.
 *
 * ## Cut variants
 *
 * Plovent's (API.md §5.45): a variant its guardrails cut shows whoever its
 * split gives it the control, unsplit, from its cut to a person's restore
 * (`ExperimentScope.cut`). Of each such span: no one is exposed to it in it,
 * an exposure of it there, from an edge still serving it, none; none of its
 * exposed one's events in it is counted — a mean's, a ratio's two sides', a
 * session's (by its first metric event), a funnel's step, a retention's
 * start or completion, an activation — so its metric window ends at the cut
 * and, restored, starts again at the restore, the span between left out;
 * and one exposed to it outside its spans keeps it, a call of another
 * variant in them none of their assignment (`variantSql`). CUPED's
 * covariate, before the first exposure, is unchanged. The other variants'
 * exposed, and their events, are as without the cut.
 *
 * A comparison of a cut variant with the baseline reads both over the same
 * windows: `matchedScope`'s plan, the baseline cut in the variant's spans as
 * well, whose rows of the two the results compare (`matchedVariants`), so
 * neither is counted over time the other was not.
 */

import {
	type Built,
	built,
	ONCE,
	overridesCte,
	overridesSince,
	PERSON,
	personJoins,
	projectArrivalWhere,
	someone,
	unique,
	weight,
	windowScanOf,
	copiesOf,
} from "./common.ts";
import { reportedEpochSql } from "./bandit-epochs.ts";
import { literal, timestamp } from "./dialect.ts";
import {
	CohortJoins,
	expressionSql,
	filterColumns,
	filterNames,
	type FilterNode,
	filterProperties,
	filterScans,
	filterSql,
	type Property,
	propertyColumns,
	propertyNumber,
	propertyText,
	type RowContext,
	type SqlExpression,
} from "./filters.ts";
import { funnelStage } from "./basin-funnel.ts";
import { funnelReachCtes, repeatGroups, stepsShare } from "./funnels.ts";
import { groupAliases, groupJoins, groupKeySql, groupScans, groupTypesOf } from "./groups.ts";
import { HOLDOUT_ARM, holdoutBucketSql, holdoutSizeBuckets, MEASUREMENT_ARM } from "./holdout.ts";
import { personRevenueJoin } from "./person-revenue.ts";
import { SESSION_PROPERTIES } from "./session-properties.ts";
import { sessionsCtes } from "./sessions.ts";
import { SESSION_MATHS } from "./trends.ts";
import type { BuildOptions, QueryPlan, Scan, TimeWindow } from "./types.ts";

/** One exposed to more than one variant: PostHog's `MULTIPLE_VARIANT_KEY`. */
export const MULTIPLE_VARIANT_KEY = "$multiple";

/**
 * Plovent's: the column each exposed one's bandit version is in (API.md
 * §5.59), the index among `ExperimentScope.bandit_epochs` of the one their
 * first exposure's distinct id was split by (`bandit-epochs.ts`).
 */
export const BANDIT_EPOCH = "bandit_epoch";

/**
 * Plovent's: the column each exposed one's segment is in, where an
 * experiment treats cookieless visitors apart (API.md §5.46): `cookieless`
 * where their exposure carried `$cookieless_mode`, else `stable`.
 */
export const COOKIELESS_SEGMENT = "cookieless_segment";

/**
 * The event Plovent's client sends, still cookieless, as its visitor says
 * yes and their visit is carried over to the identity they keep from then on.
 */
export const COOKIELESS_CARRIED_EVENT = "$cookieless_carried";

/** The not-split reasons and descriptions of a cookieless visitor an experiment held in its control. */
const HELD_REASONS: readonly string[] = [
	"Cookieless visitors held in the control",
	"cookieless_control",
];
const HELD_DESCRIPTION = "Rule % holds cookieless visitors in its control";

/**
 * Capture's mark on an event it kept from a bot (`markedEvent`, `@plovent/edge`'s
 * `bots.ts`), as posthog-js marks one where told to send them: `$browser_type`
 * `bot`. No result counts a unit whose first exposure carries it, nor any event
 * that does (API.md §5.18).
 */
export const BOT_PROPERTY = "$browser_type";
export const BOT_VALUE = "bot";

/** A breakdown's value where its property has none: PostHog's `BREAKDOWN_NULL_STRING_LABEL`. */
export const BREAKDOWN_NULL_LABEL = "$$_posthog_breakdown_null_$$";

/** PostHog's label for the values past the top ones: `BREAKDOWN_OTHER_STRING_LABEL`. */
export const BREAKDOWN_OTHER_LABEL = "$$_posthog_breakdown_other_$$";

/** A funnel's conversion window where none is set: three years, PostHog's. */
export const FUNNEL_DEFAULT_WINDOW_S = 3 * 365 * 24 * 60 * 60;

/**
 * `$feature_flag_reason`s, as the SDKs send them — the description, else
 * the code — of the answers that are no split: the flag's default. With the
 * Rules v2 contract's other codes that serve no variant, and OpenFeature's
 * reasons for the same, which an OpenFeature hook may send.
 */
export const NOT_SPLIT_REASONS: readonly string[] = [
	"Holdout condition value",
	"holdout_condition_value",
	"holdout",
	"Experiment paused",
	"experiment_paused",
	"Out of rollout bound",
	"out_of_rollout_bound",
	"rollout_miss",
	"No matching condition set",
	"no_condition_match",
	"no_rule_match",
	"Cookieless visitors held in the control",
	"cookieless_control",
	"Bots shown the control",
	"bot_control",
	"Control shown in place of a cut variant",
	"arm_cut",
	"Control shown to the global holdout",
	"global_holdout",
	"Control shown where a router decides the slot",
	"routed",
	"Tagged by an ad, landed off the router's pages",
	"url_expanded",
	"flag_disabled",
	"missing_group_key",
	"dependency_error",
	"error",
	"DEFAULT",
	"DISABLED",
	"ERROR",
];

/**
 * `/flags` v3's descriptions of the same, `Held out by rule 2` and the like
 * (`@plovent/edge`'s records): what `@posthog/core` sends as the reason where
 * a description is given.
 */
export const NOT_SPLIT_DESCRIPTIONS: readonly string[] = [
	"Held out by rule %",
	"Rule % holds cookieless visitors in its control",
	"Rule % shows bots its control",
	"Rule % shows its control in place of a cut variant",
	"Rule % shows its control to the global holdout",
	"Rule % shows its control: a router decides its slot",
	"Rule % rollout miss",
	"Rule %'s experiment is paused",
	"No rule matched",
	"The request names no group of the flag's group type",
];

/** A variant: its key, and what an SDK reports for it. */
export interface ExperimentArm {
	key: string;
	/**
	 * `$feature_flag_response` for it, as text: its key, for PostHog's flags.
	 * Null where no report tells it — a number's or an object's, or a value
	 * another variant shares — so only its variant key does.
	 */
	value: string | null;
}

/**
 * Where a flag call carries its variant's key: the Rules v2 contract's
 * `$feature_flag_variant` (`feature_flag_called_context.schema.json`,
 * harness `e32f08b`), which `@plovent/browser/flags` sends too.
 */
export const VARIANT_KEY_PROPERTY = "$feature_flag_variant";

/** An event, an action (among `filters`, with `event` null), or any event, and its filters. */
export interface EventSpec {
	event: string | null;
	filters?: FilterNode;
}

/** Which exposures count: PostHog's experiment and its `exposure_criteria`. */
export interface ExperimentScope {
	flag: string;
	/** In the flag's order: what results list. */
	arms: readonly ExperimentArm[];
	/**
	 * The flag's experiment rule's id: a flag call naming another experiment
	 * in `$feature_flag_experiment_id` is none of this one's exposures.
	 */
	experiment_id?: number;
	/**
	 * Plovent's (API.md §5.62): only flag calls whose deciding rule
	 * (`$feature_flag_rule_id`) is one of these are exposures, a router's
	 * route's alone. Every rule's where absent.
	 */
	rule_ids?: readonly string[];
	/**
	 * Plovent's (API.md §5.62): variants read as one arm, by the arm's key:
	 * `{routed: ["a", "b"]}` makes an exposure to `a` or to `b` one to
	 * `routed`, as a router's routed variants pooled against its holdout.
	 */
	merged?: Readonly<Record<string, readonly string[]>>;
	/** The experiment's start, and its end — or now — both included. */
	from: Date;
	to: Date;
	/** A custom exposure, its variant read from `$feature/<flag>`: `$feature_flag_called` without. */
	exposure?: EventSpec;
	/**
	 * PostHog's `activation_config`, with the flag's own exposure: one counts
	 * once they do this, from their first exposure on, and is exposed then.
	 */
	activation?: EventSpec;
	multiple_variants: "exclude" | "first_seen";
	/** The project's test account filters, on exposures only. */
	tests?: FilterNode;
	/** A group experiment's group type, by name. */
	group?: string;
	/**
	 * Up to three properties each exposed one is broken down by, as their
	 * first exposure — their first activation — had them: PostHog's
	 * `breakdownFilter.breakdowns`.
	 */
	breakdowns?: readonly Property[];
	/**
	 * PostHog's `only_count_matured_users`: only those whose conversion
	 * window has passed by `now` (`maturityWindowOf`). Plovent's: the rest
	 * are counted still, as `pending_users`, with none of their values.
	 */
	matured?: boolean;
	/**
	 * Plovent's cookieless visitors (API.md §5.46), whose exposures carry
	 * `$cookieless_mode`: with this, each exposed one is of a segment,
	 * `COOKIELESS_SEGMENT`, the results' to read apart.
	 * - `control`: the experiment held them in its control: those flag calls
	 *   are exposures of the cookieless segment, which the results count as
	 *   held out; a stable visitor's so answered is none.
	 * - `visit_days`: split like anyone, each daily id one; a visit that a
	 *   `$cookieless_carried` event says was carried over to an identity of its
	 *   own is that identity's, and left out.
	 * - `visits`: drawn and kept for each visit where the project keeps visits,
	 *   held in its control elsewhere; counted as `visit_days`, each daily id
	 *   one, a visit carried over left out the same.
	 * Absent: anyone's flag calls as they come.
	 */
	cookieless?: "control" | "visit_days" | "visits";
	/**
	 * The arm those the flag's rollout missed are counted in, by key: a plain
	 * flag's rollout against its own misses, the flag's previous state for
	 * them, split by the same hash (Plovent's guardrails, API.md §5.45). The
	 * misses are otherwise no exposures, as PostHog's are not.
	 */
	rollout_misses?: string;
	/**
	 * With `rollout_misses`: a call no rule matched is counted in that arm
	 * too. Where no rollout of the flag gives its misses the default, those it
	 * does not serve match no rule, and say so: whom a rollout passing its
	 * misses on missed, whom a release to some never targeted. What guardrails
	 * ask of such a flag (`flagArms` in `@plovent/flags`).
	 */
	rollout_misses_unmatched?: boolean;
	/**
	 * Plovent's estimate (API.md §5.39): every exposure is this one arm's,
	 * whatever the flag answered or whether it split them — the eligible
	 * traffic an experiment would read, and its metric over it, before it
	 * runs. A flag's every call is one, any reason; a custom exposure's event
	 * or action, its flag's value unread.
	 */
	everyone?: string;
	/**
	 * Plovent's (API.md §5.45): the variants its guardrails cut, by key, each
	 * with the spans it was cut, from its cut to a person's restore. Whoever
	 * its split gives one is shown the control in a span, unsplit, so:
	 * - in its spans no one is exposed to it, and of those exposed to it no
	 *   outcome is counted: its metric window ends at the cut and, restored,
	 *   starts again at the restore, the span between left out, as what they
	 *   did then was the control's doing;
	 * - one exposed to it outside its spans keeps it, a call of another
	 *   variant in them (the control shown in its place, from a client that
	 *   sends no reason) none of their assignment, so no one moves between the
	 *   other variants and their split and results are as they were.
	 */
	cut?: Readonly<Record<string, readonly CutSpan[]>>;
	/**
	 * Plovent's global holdout (API.md §5.55): its arms are its cohorts,
	 * `holdout` and `measurement`, each distinct id's by its bucket in the
	 * round's salt (`holdoutBucketSql`), never the flag's answer. Exposures
	 * are the custom `exposure` (any event, for its lift), else the flag's
	 * calls whatever they answered (a shipped flag's soak against it); a
	 * cookieless visitor's are none, as they are in neither cohort.
	 */
	holdout_cohorts?: { salt: string; size: number };
	/**
	 * The global holdout's rounds over the run (API.md §5.55): an exposure
	 * of one a round held out while it ran, by their distinct id's bucket in
	 * its salt, is none, whatever the call says, so its people leave every
	 * variant alike, whichever client made the call.
	 */
	held_out?: readonly HeldOutRound[];
	/**
	 * Plovent's bandits (API.md §5.59): the versions of its split, in order,
	 * each from when it applies to ids made, the first's null. Each exposed
	 * one is of the version their first exposure's distinct id was split by
	 * (`BANDIT_EPOCH`), a stratum the results read apart; each version's
	 * weights are what the split's check holds its stratum to.
	 */
	bandit_epochs?: readonly BanditEpoch[];
	now: Date;
}

/** A version of a bandit's split, as a scope reads it. */
export interface BanditEpoch {
	/** Ids made from when it applies; null for the first, every id before the second's. */
	from: Date | null;
	/** Each variant's share, by key. */
	weights: Readonly<Record<string, number>>;
	/** An optimizer's arms graduated with it, whose confirmatory reads start here. */
	graduated?: readonly string[];
}

/** Each version's start, as `epochSql` compares an id's time with. */
export const epochStarts = (epochs: readonly BanditEpoch[]) =>
	epochs.map((epoch) => (epoch.from === null ? null : epoch.from.getTime()));

/** A round of the global holdout, as an experiment's results leave its people out. */
export interface HeldOutRound {
	salt: string;
	/** Percent held. */
	size: number;
	from: Date;
	/** Its end, not included; null while it runs. */
	to: Date | null;
}

/** A span a variant was cut: from its cut, included, to its restore, not; null while it stays cut. */
export interface CutSpan {
	from: Date;
	to: Date | null;
}

/** The cuts a scope reads: each of its variants' with a span; none of an estimate's one arm. */
function cutsOf(
	scope: Pick<ExperimentScope, "arms" | "cut" | "everyone">,
): Array<[string, readonly CutSpan[]]> {
	if (!scope.cut || scope.everyone !== undefined) return [];
	const keys = new Set(scope.arms.map((arm) => arm.key));
	return Object.entries(scope.cut).filter(([key, spans]) => keys.has(key) && spans.length > 0);
}

/**
 * A stretch of a run in which the same variants were live, between its
 * variants' cuts and restores (API.md §5.45): from `from`, included, to `to`,
 * not, null for none, so the first starts with the run and the last never
 * ends.
 */
export interface CutPeriod {
	from: Date | null;
	to: Date | null;
	/** The variants none of whose spans it is in, in the scope's order. */
	live: string[];
}

/**
 * The stretches a scope's cuts make of its run, split at every cut and
 * restore: one, every variant live, where nothing was cut. Whoever first
 * came to the flag in one is split by its live variants' shares alone, as a
 * cut variant's people are shown the control unsplit: the split's check is
 * of each stretch's against its own (`stratifiedSampleRatioMismatch`).
 */
export function cutPeriods(scope: Pick<ExperimentScope, "arms" | "cut" | "everyone">): CutPeriod[] {
	const cuts = cutsOf(scope);
	const instants = [
		...new Set(
			cuts.flatMap(([, spans]) =>
				spans.flatMap((span) => [span.from.getTime(), ...(span.to ? [span.to.getTime()] : [])]),
			),
		),
	].sort((a, b) => a - b);
	const bounds = [null, ...instants, null];
	return bounds.slice(0, -1).map((start, i) => {
		const end = bounds[i + 1] ?? null;
		const live = scope.arms
			.map((arm) => arm.key)
			.filter((key) => {
				const spans = cuts.find(([cut]) => cut === key)?.[1] ?? [];
				// Spans begin and end at the bounds: a stretch is in one whole, or not at all.
				return !spans.some(
					(span) =>
						start !== null &&
						span.from.getTime() <= start &&
						(span.to === null || start < span.to.getTime()),
				);
			});
		return {
			from: start === null ? null : new Date(start),
			to: end === null ? null : new Date(end),
			live,
		};
	});
}

/**
 * The variants a comparison with `baseline` needs matched windows for
 * (API.md §5.45): each whose cut spans, or the baseline's, leave the two
 * live over different times. A cut variant's window ends at its cut and
 * starts again at its restore, so compared with the baseline over all of
 * its own it would be counted over less time: fewer outcomes where more is
 * better, as fewer where less is. Empty where nothing was cut.
 */
export function matchedVariants(
	scope: Pick<ExperimentScope, "arms" | "cut" | "everyone">,
	baseline: string,
): string[] {
	const cuts = cutsOf(scope);
	if (cuts.length === 0) return [];
	const cut = new Set(cuts.map(([key]) => key));
	return scope.arms
		.map((arm) => arm.key)
		.filter((key) => key !== baseline && (cut.has(key) || cut.has(baseline)));
}

/**
 * The scope a comparison of `variant` with `baseline` reads both over
 * (API.md §5.45): each cut in the spans either was, as a cut variant's are,
 * so no one is exposed to either in them and none of either's outcomes in
 * them counts. The baseline's people first exposed in those spans are left
 * out of it, as the cut variant's would have been; the other variants are
 * as they were. Its plan's rows of the two are what the comparison reads.
 */
export function matchedScope(
	scope: ExperimentScope,
	baseline: string,
	variant: string,
): ExperimentScope {
	const spans = [...(scope.cut?.[baseline] ?? []), ...(scope.cut?.[variant] ?? [])];
	return { ...scope, cut: { ...scope.cut, [baseline]: spans, [variant]: spans } };
}

/**
 * The keys a matched plan's rows are read under (`readMatchedRows`), beside
 * the variants': the baseline's over a variant's windows, and the variant's
 * own over them. Never a variant's key, as none holds a NUL; never answered.
 */
export const matchedKey = (variant: string, side: "baseline" | "variant"): string =>
	`\u0000matched\u0000${side}\u0000${variant}`;

/** Whether a key is a `matchedKey`, no variant's. */
export const isMatchedKey = (key: string): boolean => key.startsWith("\u0000matched\u0000");

/**
 * A matched plan's rows (`matchedScope`'s, for `variant` and `baseline`), as
 * `readExperimentRows` reads them: the baseline's and the variant's alone,
 * each under its `matchedKey`, which `experimentAnswer` compares.
 */
export function readMatchedRows(
	scope: Pick<ExperimentScope, "arms" | "breakdowns" | "cookieless" | "bandit_epochs">,
	metric: ExperimentMetric,
	rows: ReadonlyArray<Record<string, unknown>>,
	baseline: string,
	variant: string,
): BrokenDownSums[] {
	return readExperimentRows(scope, metric, rows).flatMap((row) => {
		const side =
			row.sums.key === baseline ? "baseline" : row.sums.key === variant ? "variant" : null;
		return side ? [{ ...row, sums: { ...row.sums, key: matchedKey(variant, side) } }] : [];
	});
}

/** Whether `time` is in one of the spans. */
function inSpansSql(spans: readonly CutSpan[], time: string): string {
	return `(${spans
		.map((span) =>
			span.to === null
				? `${time} >= ${timestamp(span.from)}`
				: `(${time} >= ${timestamp(span.from)} AND ${time} < ${timestamp(span.to)})`,
		)
		.join(" OR ")})`;
}

/**
 * Whether a row at `time` of one whose variant is `variant` counts: not in
 * that variant's cut spans. Empty where the scope has no cut, `AND`-ed on as
 * `andCut` does.
 */
function cutSql(scope: ExperimentScope, variant: string, time: string): string {
	const cuts = cutsOf(scope);
	if (cuts.length === 0) return "";
	const any = cuts
		.map(([key, spans]) => `(${variant} = ${literal(key)} AND ${inSpansSql(spans, time)})`)
		.join(" OR ");
	return `NOT coalesce(${any}, FALSE)`;
}

/** `cutSql` `AND`-ed onto a condition: the condition alone without a cut. */
function andCut(scope: ExperimentScope, variant: string, time: string, joiner = " AND "): string {
	const cut = cutSql(scope, variant, time);
	return cut ? `${joiner}${cut}` : "";
}

/** A flag call's reason, in PostHog's words or its code, for one its rollout missed. */
export const ROLLOUT_MISS_REASONS: readonly string[] = [
	"Out of rollout bound",
	"out_of_rollout_bound",
	"rollout_miss",
];
/** Its description, where a client sends one. */
const ROLLOUT_MISS_DESCRIPTION = "Rule % rollout miss";

/** A flag call's reason, in PostHog's words or its code, for one no rule matched. */
export const NO_RULE_MATCH_REASONS: readonly string[] = [
	"No matching condition set",
	"no_condition_match",
	"no_rule_match",
];
/** Its description, where a client sends one. */
const NO_RULE_MATCH_DESCRIPTION = "No rule matched";

/** What says a flag call is one of the misses a scope counts as an arm: its reasons and codes, and its descriptions. */
function missesOf(scope: Pick<ExperimentScope, "rollout_misses_unmatched">) {
	return scope.rollout_misses_unmatched
		? {
				reasons: [...ROLLOUT_MISS_REASONS, ...NO_RULE_MATCH_REASONS],
				descriptions: [ROLLOUT_MISS_DESCRIPTION, NO_RULE_MATCH_DESCRIPTION],
			}
		: { reasons: ROLLOUT_MISS_REASONS, descriptions: [ROLLOUT_MISS_DESCRIPTION] };
}

/** A mean's math: PostHog's `ExperimentMetricMathType`, `hogql` as `sql`. */
export type ExperimentMath =
	| "total"
	| "sum"
	| "avg"
	| "min"
	| "max"
	| "unique_session"
	| "dau"
	| "unique_group"
	| "sql";

/** What a mean, or one side of a ratio, takes of each exposed one's events. */
export interface ExperimentSource extends EventSpec {
	math: ExperimentMath;
	/** An event property, for `sum`, `avg`, `min` and `max`: 1 an event without. */
	property?: string;
	/** `property` is a session property's, `sessions.ts`'s: each session's value once. */
	session?: boolean;
	/** `unique_group`'s group type, by name. */
	group?: string;
	/** `sql`'s aggregate over the events; or, `sql_value`, each event's value, summed. */
	sql?: SqlExpression;
	sql_value?: boolean;
}

/** PostHog's outlier handling: percentiles to clamp to, from 0 to 1. */
export interface Outliers {
	lower?: number;
	upper?: number;
	/** The upper percentile of the values that are not 0. */
	ignore_zeros?: boolean;
}

export type RetentionUnit = "second" | "minute" | "hour" | "day" | "week" | "month";

/** CUPED's lookback, PostHog's: 14 days unless said, from 1 to 30. */
export const DEFAULT_CUPED_LOOKBACK_DAYS = 14;
export const MAX_CUPED_LOOKBACK_DAYS = 30;

/** CUPED's covariate: the metric over this many days before the first exposure. */
export interface Cuped {
	lookback_days: number;
}

export type ExperimentMetric =
	| {
			kind: "mean";
			source: ExperimentSource;
			/** Seconds from the first exposure; 0 to the end. */
			window_s: number;
			outliers?: Outliers;
			/** 1 for a value at it or above, 0 below: a proportion. */
			threshold?: number;
			cuped?: Cuped;
	  }
	| {
			kind: "funnel";
			/** Zero is the exposure or activation. Subsequent steps are one-based. */
			attribution?: "last_touch" | number;
			steps: readonly EventSpec[];
			order: "ordered" | "unordered";
			window_s: number;
			cuped?: Cuped;
	  }
	| {
			kind: "ratio";
			numerator: ExperimentSource;
			denominator: ExperimentSource;
			numerator_outliers?: Outliers;
			denominator_outliers?: Outliers;
			window_s: number;
	  }
	| {
			kind: "retention";
			/** The start event; or the exposure itself. */
			start: EventSpec | "exposure";
			completion: EventSpec;
			/** From the start, in `unit`s: day and hour by the calendar's, in `zone`. */
			retention: { start: number; end: number; unit: RetentionUnit };
			start_handling: "first_seen" | "last_seen";
			window_s: number;
			zone: string;
	  };

/** Seconds in a unit, as PostHog's `conversion_window_to_seconds`: a month 30 days. */
export const UNIT_SECONDS: Readonly<Record<RetentionUnit, number>> = {
	second: 1,
	minute: 60,
	hour: 3600,
	day: 86_400,
	week: 604_800,
	month: 2_592_000,
};

/** A day, in seconds: no cookieless visitor's daily id lasts longer. */
const VISIT_DAY_S = 86_400;

/**
 * Whether a metric is reached within a visit's day, so a cookieless
 * visitor's day can count for it (API.md §5.46): a conversion window of a day
 * or less; or a retention counted in hours or less whose window ends within a
 * day, started by the exposure or within a day of it. A metric with no window
 * reads to the experiment's end, which no daily id lasts to.
 */
export function withinVisitDay(metric: ExperimentMetric): boolean {
	const window = metric.window_s;
	if (metric.kind !== "retention") return window > 0 && window <= VISIT_DAY_S;
	const { unit, end } = metric.retention;
	if (unit === "day" || unit === "week" || unit === "month") return false;
	const started = metric.start === "exposure" || (window > 0 && window <= VISIT_DAY_S);
	return started && end * UNIT_SECONDS[unit] <= VISIT_DAY_S;
}

const MS = (date: Date, seconds: number) => new Date(date.getTime() + seconds * 1000);
const interval = (seconds: number) => `INTERVAL '${Math.round(seconds)} seconds'`;

/**
 * How long an exposed one's outcome takes to be whole, and from what
 * (API.md §5.18): a conversion window from their first exposure; a
 * retention's window's end from its start — the exposure, or its start
 * event — as PostHog's `get_maturity_window_seconds`, which ignores a
 * retention's conversion window. In the largest unit it is a whole number
 * of: a conversion window's month is 30 days, a retention's a calendar
 * month, as each is read.
 */
export interface MaturityWindow {
	anchor: "exposure" | "start";
	amount: number;
	unit: RetentionUnit;
}

/**
 * A metric's maturity window, or null where it has none: a mean, ratio or
 * funnel without a conversion window, read to the analysis's end, which
 * every one of them has reached; a retention ending where it starts.
 */
export function maturityWindowOf(metric: ExperimentMetric): MaturityWindow | null {
	if (metric.kind === "retention") {
		const { end, unit } = metric.retention;
		if (!(end > 0)) return null;
		return { anchor: metric.start === "exposure" ? "exposure" : "start", amount: end, unit };
	}
	const seconds = Math.round(metric.window_s);
	if (!(seconds > 0)) return null;
	const unit = (["day", "hour", "minute"] as const).find(
		(one) => seconds % UNIT_SECONDS[one] === 0,
	);
	return {
		anchor: "exposure",
		amount: unit ? seconds / UNIT_SECONDS[unit] : seconds,
		unit: unit ?? "second",
	};
}

/**
 * The column every plan of a metric with a maturity window answers beside
 * `num_users`: the weight of the exposed whose window had not passed by the
 * scope's `now`. Counted in `num_users`, their outcomes so far in the sums;
 * or, with `matured`, in neither (PostHog's `only_count_matured_users`).
 */
export const PENDING_USERS = "pending_users";

/** How a plan reads each unit's maturity: its window, and whether the immature are left out. */
interface Aging {
	window: MaturityWindow;
	only: boolean;
}

const agingOf = (scope: ExperimentScope, metric: ExperimentMetric): Aging | null => {
	const window = maturityWindowOf(metric);
	return window ? { window, only: scope.matured === true } : null;
};

/**
 * 1 where a unit anchored at `anchor` is still maturing at the scope's
 * `now`, else 0, as SQL: PostHog's gate, `anchor + window <= now` matured.
 * A constant 0 where no anchor, the latest at `latest`, can be: so a run
 * whose every window has passed reads no `now`, and caches as it did.
 */
function pendingFlagSql(
	scope: ExperimentScope,
	aging: Aging,
	anchor: string,
	latest: Date,
): string {
	const { amount, unit } = aging.window;
	// A calendar month is at most 31 days.
	const most = amount * (unit === "month" ? 31 * 86_400 : UNIT_SECONDS[unit]);
	if (latest.getTime() + most * 1000 <= scope.now.getTime()) return "0";
	return `CASE WHEN ${plusUnits(anchor, amount, unit)} > ${timestamp(scope.now)} THEN 1 ELSE 0 END`;
}

/**
 * A unit's weight, `weight`, and its weight while it matures, `pending`, as
 * select items: with `only`, a maturing one weighs nothing, so it is in no
 * sum, no percentile and no count but `pending_users`.
 */
function agedWeights(aging: Aging, weight: string, flag: string): string {
	const counted = aging.only ? `${weight} * (1 - ${flag})` : weight;
	return `${counted} AS weight, ${weight} * ${flag} AS pending`;
}

/** `pending_users`, added to a plan's sums where it reads maturity. */
const pendingSum = (aging: Aging | null) => (aging ? `, sum(pending) AS ${PENDING_USERS}` : "");

/** One reading of `events` with its filters: its row, and what it reads. */
export class Reading {
	readonly row: RowContext;
	readonly columns = new Set(["project_id", "event", "timestamp", "person_key", "__ingest_ts"]);
	private readonly b: Built;
	private readonly joins: CohortJoins;
	private readonly grouped: string[];
	/** A person's revenue now, joined where a breakdown reads it (§5.35). */
	private readonly revenue: ReturnType<typeof personRevenueJoin>;

	constructor(
		b: Built,
		nodes: ReadonlyArray<FilterNode | undefined>,
		properties: readonly Property[] = [],
	) {
		this.b = b;
		this.joins = new CohortJoins(PERSON, b);
		this.grouped = groupTypesOf([
			...nodes.flatMap((node) => filterProperties(node)),
			...properties,
		]);
		this.revenue = personRevenueJoin(b, properties, PERSON);
		this.row = {
			dialect: b.dialect,
			events: "e.",
			person: PERSON,
			joins: this.joins,
			groups: groupAliases(this.grouped),
			...(this.revenue ? { revenue: this.revenue.revenue } : {}),
		};
	}

	/** An event spec's condition, its columns read. */
	spec(spec: EventSpec): string {
		const parts: string[] = [];
		if (spec.event !== null) parts.push(`e.event = ${literal(spec.event)}`);
		if (spec.filters) parts.push(this.filter(spec.filters));
		if (parts.length === 0) return "TRUE";
		return parts.length === 1 ? (parts[0] as string) : `(${parts.join(" AND ")})`;
	}

	filter(node: FilterNode): string {
		for (const column of filterColumns(node, this.row)) this.columns.add(column);
		return filterSql(node, this.row);
	}

	/**
	 * Whether the row is bot-marked (`BOT_PROPERTY`): its member read as
	 * `$feature_flag_response` is, within Basin SQL's cap on JSON at any size.
	 */
	bot(): string {
		this.columns.add("properties");
		return `coalesce(${this.b.dialect.jsonText("e.properties", literal(BOT_PROPERTY))}, '') = ${literal(BOT_VALUE)}`;
	}

	/** `bot()` as 1 or 0: what an exposed one's first exposure says of them. */
	botFlag(): string {
		return `CASE WHEN ${this.bot()} THEN 1 ELSE 0 END`;
	}

	/** A metric's event spec's condition: `spec`'s, a bot-marked event none of it. */
	counted(spec: EventSpec): string {
		return `(${this.spec(spec)} AND NOT (${this.bot()}))`;
	}

	/** A breakdown's value on the row, as PostHog's: its text, or the null label. */
	breakdown(property: Property): string {
		for (const column of propertyColumns(property, this.row)) this.columns.add(column);
		return `coalesce(${propertyText(property, this.row)}, ${literal(BREAKDOWN_NULL_LABEL)})`;
	}

	/** `FROM`, with the joins the conditions so far need: call it last. */
	from(): string {
		const { catalog } = this.b;
		return `${catalog.events} e${personJoins(catalog, false)}${this.revenue?.join ?? ""}${this.joins.sql()}${groupJoins(this.b, this.grouped, this.row.groups ?? new Map(), "e.")}`;
	}

	/** What it scans, over `window`, of `names` where known. */
	scans(window: TimeWindow, names: readonly string[] | null, nodes: Array<FilterNode | undefined>) {
		const events: Scan = {
			table: "events",
			columns: [...this.columns],
			...windowScanOf(window, this.b.lag, this.b.late),
			...(names ? { names } : {}),
		};
		return [
			events,
			...nodes.flatMap((node) => filterScans(node, this.b)),
			...this.joins.scans(),
			...groupScans(this.grouped, this.b),
			...(this.revenue?.scans ?? []),
		];
	}
}

/** The event names a spec can be; null for any. */
function namesOf(specs: readonly EventSpec[]): string[] | null {
	const names: string[] = [];
	for (const spec of specs) {
		const own = spec.event === null ? filterNames(spec.filters) : [spec.event];
		if (own === null) return null;
		names.push(...own);
	}
	return unique(names);
}

/** The breakdowns' columns, PostHog's: `breakdown_value_1` on; a segment's, and a bandit's version's. */
function breakdownColumns(
	scope: Pick<ExperimentScope, "breakdowns" | "cookieless" | "bandit_epochs">,
): string[] {
	return [
		...(scope.breakdowns ?? []).map((_, i) => `breakdown_value_${i + 1}`),
		...(scope.cookieless ? [COOKIELESS_SEGMENT] : []),
		...(scope.bandit_epochs ? [BANDIT_EPOCH] : []),
	];
}

/** The columns a clamp's percentiles are each combination's of: a bandit's versions pooled, as one split's people. */
const clampColumns = (columns: readonly string[]) => columns.filter((one) => one !== BANDIT_EPOCH);

/** Whether an events row came from a cookieless visitor: its `$cookieless_mode`. */
function cookielessSql(b: Built): string {
	return `coalesce(${b.dialect.jsonText("e.properties", literal("$cookieless_mode"))}, '') = 'true'`;
}

/** The segment an events row is of, where the scope treats cookieless visitors apart. */
function segmentSql(b: Built, reading: Reading): string {
	reading.columns.add("properties");
	return `CASE WHEN ${cookielessSql(b)} THEN 'cookieless' ELSE 'stable' END`;
}

/**
 * An events row's bandit version: the one its exposure reported, else by its
 * distinct id (`reportedEpochSql`), its columns read.
 */
function epochOf(epochs: readonly BanditEpoch[], b: Built, reading: Reading): string {
	reading.columns.add("distinct_id");
	if (epochs.length > 1) reading.columns.add("properties");
	return reportedEpochSql(b.dialect, "e.distinct_id", "e.properties", epochStarts(epochs));
}

/** Columns carried into a select list or a grouping after its first: `, x.c` each. */
const carry = (columns: readonly string[], from = "") =>
	columns.map((column) => `, ${from}${column}`).join("");

/** Each breakdown's value at the row first by `order`, as `breakdown_value_N`. */
function firstBreakdowns(
	scope: ExperimentScope,
	b: Built,
	reading: Reading,
	order: string,
): string {
	const segment = scope.cookieless
		? `,\n        ${b.dialect.first(segmentSql(b, reading), order)} AS ${COOKIELESS_SEGMENT}`
		: "";
	// The version their first exposure's distinct id was split by: the evaluator's, to the id.
	const epoch = scope.bandit_epochs
		? `,\n        ${b.dialect.first(epochOf(scope.bandit_epochs, b, reading), order)} AS ${BANDIT_EPOCH}`
		: "";
	return (
		(scope.breakdowns ?? [])
			.map(
				(property, i) =>
					`,\n        ${b.dialect.first(reading.breakdown(property), order)} AS breakdown_value_${i + 1}`,
			)
			.join("") +
		segment +
		epoch
	);
}

/** Who an events row's metric belongs to: its person, or its group of the experiment's type. */
function entityOf(scope: ExperimentScope, b: Built, reading: Reading): string {
	if (scope.group === undefined) return PERSON;
	reading.columns.add("groups");
	return groupKeySql(scope.group, "e.", b.dialect);
}

/**
 * An exposed one's weight, as an aggregate over their rows whose weights
 * are `column`: a person's least, the people they stand for; a group's 1, as
 * the copies of its people share it.
 */
function entityWeight(scope: ExperimentScope, column: string): string {
	return scope.group === undefined ? `min(${column})` : "1";
}

/** An events row's weight, as SQL, its column read. */
function rowWeight(reading: Reading): string {
	reading.columns.add("sample_interval");
	return weight("e");
}

/**
 * A metric's rows, `select`, which has each row's weight as `w`, as the
 * copies of a group's people would have sent them: each row as many times
 * as it is weighted, numbered `copy`, so a group's count, sum, mean or
 * expression is over its events as they stand for. A person's are their
 * own, and `select` as it is. `distinct`: the rows' `value` is a session or
 * a person counted distinct, each copy one of its own, as its copies'
 * sessions and people are theirs: the value with its copy's number.
 */
function copiedRows(scope: ExperimentScope, select: string, distinct = false): string {
	if (scope.group === undefined) return select;
	const copies = `SELECT c.*, ${copiesOf("c.w")} AS copy FROM (${select}) c`;
	if (!distinct) return copies;
	return `SELECT d.entity_id, d.ts, d.value || '~' || CAST(d.copy AS VARCHAR) AS value FROM (${copies}) d`;
}

/** Whether a source counts sessions or people distinct: each copy's are its own. */
const countsCopies = (source: ExperimentSource) =>
	source.math === "unique_session" || source.math === "dau";

/**
 * Whether exposures are flag calls: `$feature_flag_called`, or PostHog's
 * `$experiment_exposure`, named or by default. Those carry their variant in
 * `$feature_flag_response` and their flag in `$feature_flag`, as PostHog's
 * `build_variant_property` reads them; any other event, in `$feature/<flag>`.
 */
function flagCalls(scope: ExperimentScope): boolean {
	const event = scope.exposure?.event;
	return (
		event === undefined || event === "$feature_flag_called" || event === "$experiment_exposure"
	);
}

/**
 * The variant an exposure is of, as its arm's key; null for none. A flag call
 * carrying its variant's key is of that variant, whatever it reports, as the
 * Rules v2 contract has it ("Equal-valued arms remain separate analytical
 * identities through their variant keys"); one without, a v1 client's, is of
 * the variant its response reports.
 */
function armSql(scope: ExperimentScope, b: Built): string {
	if (scope.everyone !== undefined) return literal(scope.everyone);
	if (scope.holdout_cohorts) return cohortSql(scope.holdout_cohorts);
	const calls = flagCalls(scope);
	const property = calls ? "$feature_flag_response" : `$feature/${scope.flag}`;
	const value = b.dialect.jsonText("e.properties", literal(property));
	const told = scope.arms.filter((arm) => arm.value !== null);
	const reported =
		told.length === scope.arms.length && told.every((arm) => arm.key === arm.value)
			? value
			: told.length === 0
				? "CAST(NULL AS VARCHAR)"
				: `CASE ${value} ${told.map((arm) => `WHEN ${literal(arm.value as string)} THEN ${literal(arm.key)}`).join(" ")} END`;
	const keyed = b.dialect.jsonText("e.properties", literal(VARIANT_KEY_PROPERTY));
	const variant = calls ? `coalesce(nullif(${keyed}, ''), ${reported})` : reported;
	const merged = Object.entries(scope.merged ?? {}).filter(([, keys]) => keys.length > 0);
	// Variants pooled as one arm, by their keys: a router's routed ones against its holdout.
	const served =
		merged.length === 0
			? variant
			: `CASE ${merged.map(([arm, keys]) => `WHEN ${variant} IN (${keys.map(literal).join(", ")}) THEN ${literal(arm)}`).join(" ")} ELSE ${variant} END`;
	if (scope.rollout_misses === undefined || !calls) return served;
	// Those the rollout missed are the arm named for them, whatever the flag answered them.
	return `CASE WHEN ${missedSql(scope, b)} THEN ${literal(scope.rollout_misses)} ELSE ${served} END`;
}

/** A row's cohort of the global holdout: by its distinct id's bucket, held below the size, measured the as many after. */
function cohortSql(cohorts: { salt: string; size: number }): string {
	const bucket = holdoutBucketSql(cohorts.salt, "e.distinct_id");
	const size = holdoutSizeBuckets(cohorts.size);
	return `CASE WHEN ${bucket} < ${size} THEN ${literal(HOLDOUT_ARM)} WHEN ${bucket} < ${2 * size} THEN ${literal(MEASUREMENT_ARM)} END`;
}

/**
 * Whether a row's one was held out by a round of the global holdout while it
 * ran (`held_out`): a cookieless visitor never was.
 */
function heldOutSql(rounds: readonly HeldOutRound[], b: Built): string {
	const each = rounds.map((round) => {
		const during = [
			`e.timestamp >= ${timestamp(round.from)}`,
			...(round.to === null ? [] : [`e.timestamp < ${timestamp(round.to)}`]),
		];
		return `(${[...during, `${holdoutBucketSql(round.salt, "e.distinct_id")} < ${holdoutSizeBuckets(round.size)}`].join(" AND ")})`;
	});
	return `(NOT (${cookielessSql(b)}) AND (${each.join(" OR ")}))`;
}

/**
 * Whether a flag call is one the flag's rollout missed: by its reason, its code
 * or its description; and, where the scope says so, one no rule matched.
 */
function missedSql(scope: ExperimentScope, b: Built): string {
	const missed = missesOf(scope);
	const reason = `coalesce(${b.dialect.jsonText("e.properties", literal("$feature_flag_reason"))}, '')`;
	const code = `coalesce(${b.dialect.jsonText("e.properties", literal("$feature_flag_reason_code"))}, '')`;
	const reasons = missed.reasons.map(literal).join(", ");
	const described = missed.descriptions.map((one) => ` ${reason} LIKE ${literal(one)}`).join(" OR");
	return `(${reason} IN (${reasons}) OR ${code} IN (${reasons}) OR${described})`;
}

/**
 * Whether a flag call split whoever it was made for: no reason, description
 * or code — the contract's own property, where a client sends it beside a
 * description — that says it was not.
 */
function splitSql(scope: ExperimentScope, b: Built): string {
	const { dialect } = b;
	const reason = `coalesce(${dialect.jsonText("e.properties", literal("$feature_flag_reason"))}, '')`;
	const code = `coalesce(${dialect.jsonText("e.properties", literal("$feature_flag_reason_code"))}, '')`;
	// A rollout's misses, where they are an arm, are exposures too.
	const misses = scope.rollout_misses !== undefined;
	const missed = missesOf(scope);
	const notSplit = NOT_SPLIT_REASONS.filter((one) => !(misses && missed.reasons.includes(one)));
	const descriptions = NOT_SPLIT_DESCRIPTIONS.filter(
		(pattern) => !(misses && missed.descriptions.includes(pattern)),
	);
	const split = (reasons: readonly string[], patterns: readonly string[]) =>
		[
			`${reason} NOT IN (${reasons.map(literal).join(", ")})`,
			...patterns.map((pattern) => `${reason} NOT LIKE ${literal(pattern)}`),
			`${code} NOT IN (${reasons.map(literal).join(", ")})`,
		].join(" AND ");
	if (scope.cookieless === "control") {
		// A cookieless visitor the experiment held in its control is of the cookieless segment,
		// counted as held out; a stable visitor so answered, carried over, is no exposure.
		const held = split(
			notSplit.filter((one) => !HELD_REASONS.includes(one)),
			descriptions.filter((pattern) => pattern !== HELD_DESCRIPTION),
		);
		return `((${cookielessSql(b)} AND ${held}) OR (NOT (${cookielessSql(b)}) AND ${split(notSplit, descriptions)}))`;
	}
	return split(notSplit, descriptions);
}

/**
 * An events row that is an exposure, in [from, to]. `arrival`: one that
 * says when its one first came to the flag (`arrivalsCte`): of a flag's
 * calls, any, whyever made and whatever answered, the control shown in a cut
 * variant's place too; of a custom exposure, any of its variants', a cut
 * one's in its spans too.
 */
function exposureSql(scope: ExperimentScope, b: Built, reading: Reading, arrival = false): string {
	reading.columns.add("properties");
	const { dialect } = b;
	const parts = [
		`e.timestamp >= ${timestamp(scope.from)}`,
		`e.timestamp <= ${timestamp(scope.to)}`,
	];
	// No one (`personOf`), an event kept on its own, is exposed: nothing links it to the rest.
	if (scope.group === undefined) {
		reading.columns.add("person_key");
		parts.push(someone("e"));
	}
	const calls = flagCalls(scope);
	if (scope.holdout_cohorts) {
		// The holdout's cohorts: each call of the flag whatever it answered, or the custom exposure,
		// a cookieless visitor's none; the arm is the cohort its distinct id is drawn into.
		reading.columns.add("distinct_id");
		if (calls) {
			parts.push(`e.event = ${literal(scope.exposure?.event ?? "$feature_flag_called")}`);
			parts.push(
				`${dialect.jsonText("e.properties", literal("$feature_flag"))} = ${literal(scope.flag)}`,
			);
			if (scope.exposure?.filters) parts.push(reading.filter(scope.exposure.filters));
		} else if (scope.exposure) {
			parts.push(reading.spec(scope.exposure));
		}
		parts.push(`NOT (${cookielessSql(b)})`);
		if (scope.tests) parts.push(reading.filter(scope.tests));
		parts.push(`${armSql(scope, b)} IN (${literal(HOLDOUT_ARM)}, ${literal(MEASUREMENT_ARM)})`);
		return parts.join("\n      AND ");
	}
	if (scope.everyone !== undefined && calls) {
		// Every call of the flag, whatever it answered and whyever: eligible traffic, unsplit.
		parts.push(`e.event = ${literal(scope.exposure?.event ?? "$feature_flag_called")}`);
		parts.push(
			`${dialect.jsonText("e.properties", literal("$feature_flag"))} = ${literal(scope.flag)}`,
		);
		if (scope.exposure?.filters) parts.push(reading.filter(scope.exposure.filters));
	} else if (calls) {
		parts.push(`e.event = ${literal(scope.exposure?.event ?? "$feature_flag_called")}`);
		parts.push(
			`${dialect.jsonText("e.properties", literal("$feature_flag"))} = ${literal(scope.flag)}`,
		);
		if (!arrival) parts.push(splitSql(scope, b));
		// A call naming another experiment, of another rule of the flag, is that one's.
		if (scope.experiment_id !== undefined) {
			parts.push(
				`coalesce(${dialect.jsonText("e.properties", literal("$feature_flag_experiment_id"))}, '') IN ('', ${literal(String(scope.experiment_id))})`,
			);
		}
		// A router's route: only calls its rule decided.
		if (scope.rule_ids !== undefined) parts.push(ruleIdsSql(scope.rule_ids, b));
		if (scope.exposure?.filters) parts.push(reading.filter(scope.exposure.filters));
	} else if (scope.exposure) {
		parts.push(reading.spec(scope.exposure));
	}
	if (scope.tests) parts.push(reading.filter(scope.tests));
	// Whom the global holdout held out while it ran are no one's exposures, in every variant alike.
	if (scope.held_out && scope.held_out.length > 0) {
		reading.columns.add("distinct_id");
		parts.push(`NOT ${heldOutSql(scope.held_out, b)}`);
	}
	if (scope.everyone === undefined && !(arrival && calls))
		parts.push(`${armSql(scope, b)} IN (${scope.arms.map((arm) => literal(arm.key)).join(", ")})`);
	if (scope.group !== undefined) parts.push(`${entityOf(scope, b, reading)} IS NOT NULL`);
	// No one is exposed to a variant while it is cut: whoever it would have reached was shown the control.
	const cut = arrival ? "" : cutSql(scope, armSql(scope, b), "e.timestamp");
	if (cut) parts.push(cut);
	return parts.join("\n      AND ");
}

/** Whether a flag call's deciding rule is one of `ids`: none is, of none. */
function ruleIdsSql(ids: readonly string[], b: Built): string {
	if (ids.length === 0) return "FALSE";
	const rule = b.dialect.jsonText("e.properties", literal("$feature_flag_rule_id"));
	return `coalesce(${rule}, '') IN (${ids.map(literal).join(", ")})`;
}

/** An events row that is an activation, in [from, to]: PostHog's `build_activation_predicate`. */
function activationSql(scope: ExperimentScope, b: Built, reading: Reading): string {
	const parts = [
		`e.timestamp >= ${timestamp(scope.from)}`,
		`e.timestamp <= ${timestamp(scope.to)}`,
		reading.counted(scope.activation as EventSpec),
	];
	if (scope.tests) parts.push(reading.filter(scope.tests));
	if (scope.group !== undefined) parts.push(`${entityOf(scope, b, reading)} IS NOT NULL`);
	return parts.join("\n      AND ");
}

/**
 * The variant of one exposed to some: `$multiple`, or their first. One
 * exposed to a cut variant keeps it: a call of another variant in its cut
 * spans is the control shown in its place, from a client that sends no
 * reason (one that does says `arm_cut`, and is no exposure), and decides
 * nothing of theirs. `first_seen` keeps their first, theirs already.
 */
function variantSql(scope: ExperimentScope, b: Built, arm: string, at: string): string {
	// A cohort is its MD5 bucket read with `strpos`, which Basin SQL refuses in a sort's key: its
	// tie between two of a person's distinct ids at one instant is broken by the event's id instead.
	if (scope.multiple_variants === "first_seen" && scope.holdout_cohorts)
		return b.dialect.first(arm, `${at}, e.event_id`);
	if (scope.multiple_variants === "first_seen") return b.dialect.first(arm, `${at}, ${arm}`);
	const decided = (value: string) =>
		`CASE WHEN min(${value}) <> max(${value}) THEN ${literal(MULTIPLE_VARIANT_KEY)} ELSE min(${value}) END`;
	const cuts = cutsOf(scope);
	if (cuts.length === 0) return decided(arm);
	// Exposures of a cut variant are all outside its spans (`exposureSql`): any is theirs.
	const kept = cuts.map(([key, spans]) => {
		const had = `max(CASE WHEN ${arm} = ${literal(key)} THEN 1 ELSE 0 END) = 1`;
		const own = `CASE WHEN ${inSpansSql(spans, at)} AND ${arm} <> ${literal(key)} THEN NULL ELSE ${arm} END`;
		return `WHEN ${had} THEN ${decided(own)}`;
	});
	return `CASE ${kept.join(" ")} ELSE ${decided(arm)} END`;
}

/** The event names exposures can be: null for any. */
function exposureNames(scope: ExperimentScope): string[] | null {
	if (flagCalls(scope)) return [scope.exposure?.event ?? "$feature_flag_called"];
	return namesOf([scope.exposure as EventSpec]);
}

/** The window exposures are read over: [from, to]. */
const exposureWindow = (scope: ExperimentScope): TimeWindow => ({
	from: scope.from,
	to: new Date(scope.to.getTime() + 1),
});

/**
 * `carried`: those a `$cookieless_carried` event says were carried over, in
 * the experiment's window: a cookieless visit counted as the identity it
 * became, not as a visit day as well.
 */
function carriedCte(scope: ExperimentScope, b: Built): { cte: string; scans: Scan[] } {
	const reading = new Reading(b, []);
	const entity = entityOf(scope, b, reading);
	const window = exposureWindow(scope);
	return {
		cte: `carried AS (
    SELECT DISTINCT ${entity} AS entity_id
    FROM ${reading.from()}
    WHERE ${projectArrivalWhere(window, b, "e.").join("\n      AND ")}
      AND e.event = ${literal(COOKIELESS_CARRIED_EVENT)}
      AND e.timestamp >= ${timestamp(scope.from)}
      AND e.timestamp <= ${timestamp(scope.to)}
)`,
		scans: reading.scans(window, [COOKIELESS_CARRIED_EVENT], []),
	};
}

/**
 * Whether the scope counts cookieless visit days beside the stable visitors:
 * `visits` (a `links` router's results too, which the API asks as `visits`)
 * and the retired `visit_days` it is read as, each daily id one.
 */
const countsVisitDays = (scope: Pick<ExperimentScope, "cookieless">): boolean =>
	scope.cookieless === "visit_days" || scope.cookieless === "visits";

/**
 * `exposures` less the visits carried over, where an experiment counts
 * cookieless visit days (`visits`, `visit_days`): the CTE built as
 * `exposures_all`, and `exposures` its rows whose one is not `carried`.
 */
function withoutCarried(
	scope: ExperimentScope,
	b: Built,
	built: { cte: string; scans: Scan[] },
): { cte: string; scans: Scan[] } {
	if (!countsVisitDays(scope)) return built;
	const carried = carriedCte(scope, b);
	return {
		cte: `${built.cte.replace(/(^|\n)exposures AS \(/u, "$1exposures_all AS (")},
${carried.cte},
exposures AS (
    SELECT x.* FROM exposures_all x
    LEFT JOIN carried c ON c.entity_id = x.entity_id
    WHERE c.entity_id IS NULL
)`,
		scans: [...built.scans, ...carried.scans],
	};
}

/**
 * `exposures` less the bots: the CTE built as `exposures_seen`, each exposed
 * one's `bot` 1 where their first exposure — their first flag exposure, with
 * activation — was bot-marked, and `exposures` its rows whose `bot` is 0.
 * Read at the first exposure, as it is served and before any variant is
 * shown, so it is the same for every arm; a later exposure bot-marked leaves
 * them in, as what marks it could be a variant's doing.
 * `experimentExposuresQuery` counts both.
 */
function withoutBots(built: { cte: string; scans: Scan[] }): { cte: string; scans: Scan[] } {
	return {
		cte: `${built.cte.replace(/(^|\n)exposures AS \(/u, "$1exposures_seen AS (")},
exposures AS (
    SELECT x.* FROM exposures_seen x WHERE x.bot = 0
)`,
		scans: built.scans,
	};
}

/**
 * `exposures`: one row per exposed one, its variant and its first exposure;
 * and `exposures_seen`, the bots among them too (`withoutBots`).
 */
function exposuresCte(
	scope: ExperimentScope,
	b: Built,
	aging: Aging | null,
): { cte: string; scans: Scan[] } {
	// With activation, the breakdowns are the activation's.
	const reading = new Reading(
		b,
		[scope.exposure?.filters, scope.tests],
		scope.activation ? [] : (scope.breakdowns ?? []),
	);
	const entity = entityOf(scope, b, reading);
	const where = exposureSql(scope, b, reading);
	reading.columns.add("event_id");
	const exposedWeight = entityWeight(scope, rowWeight(reading));
	const arm = armSql(scope, b);
	const window = exposureWindow(scope);
	// PostHog's maturity gate, the conversion window from the first exposure passed: each one's
	// weight while it matures beside their weight, which is none of theirs with `matured`.
	const weights = (w: string) =>
		aging
			? agedWeights(aging, w, pendingFlagSql(scope, aging, "min(e.timestamp)", scope.to))
			: `${w} AS weight`;
	const scans = reading.scans(window, exposureNames(scope), [scope.exposure?.filters, scope.tests]);
	if (scope.activation) {
		// Each one's variant and first flag exposure; then their activations from it on.
		const flags = `flag_exposures AS (
    SELECT ${entity} AS entity_id,
        ${variantSql(scope, b, arm, "e.timestamp")} AS variant,
        min(e.timestamp) AS first_flag_time,
        ${b.dialect.first(reading.botFlag(), "e.timestamp, e.event_id")} AS bot
    FROM ${reading.from()}
    WHERE ${projectArrivalWhere(window, b, "e.").join("\n      AND ")}
      AND ${where}
    GROUP BY ${entity}
)`;
		const activating = new Reading(
			b,
			[scope.activation.filters, scope.tests],
			scope.breakdowns ?? [],
		);
		const activator = entityOf(scope, b, activating);
		const activated = activationSql(scope, b, activating);
		activating.columns.add("event_id");
		const breakdowns = firstBreakdowns(scope, b, activating, "e.timestamp, e.event_id");
		const activatedWeight = entityWeight(scope, rowWeight(activating));
		return withoutBots(
			withoutCarried(scope, b, {
				cte: `${flags},
exposures AS (
    SELECT ${activator} AS entity_id, min(f.variant) AS variant,
        min(e.timestamp) AS first_exposure_time,
        ${b.dialect.first("e.event_id", "e.timestamp, e.event_id")} AS exposure_id${breakdowns},
        ${weights(activatedWeight)}, min(f.bot) AS bot
    FROM ${activating.from()}
    JOIN flag_exposures f ON f.entity_id = ${activator}
    WHERE ${projectArrivalWhere(window, b, "e.").join("\n      AND ")}
      AND ${activated}
      AND e.timestamp >= f.first_flag_time${andCut(scope, "f.variant", "e.timestamp", "\n      AND ")}
    GROUP BY ${activator}
)`,
				scans: [
					...scans,
					...activating.scans(window, namesOf([scope.activation]), [
						scope.activation.filters,
						scope.tests,
					]),
				],
			}),
		);
	}
	const breakdowns = firstBreakdowns(scope, b, reading, "e.timestamp, e.event_id");
	const cte = `exposures AS (
    SELECT ${entity} AS entity_id,
        ${variantSql(scope, b, arm, "e.timestamp")} AS variant,
        min(e.timestamp) AS first_exposure_time,
        ${b.dialect.first("e.event_id", "e.timestamp, e.event_id")} AS exposure_id${breakdowns},
        ${weights(exposedWeight)},
        ${b.dialect.first(reading.botFlag(), "e.timestamp, e.event_id")} AS bot
    FROM ${reading.from()}
    WHERE ${projectArrivalWhere(window, b, "e.").join("\n      AND ")}
      AND ${where}
    GROUP BY ${entity}
)`;
	return withoutBots(withoutCarried(scope, b, { cte, scans }));
}

/**
 * A metric's events window: from the start — CUPED's lookback before it,
 * where there is one — to the end plus its conversion window, not included.
 */
const metricWindow = (scope: ExperimentScope, window_s: number, lookback_s = 0): TimeWindow => ({
	from: MS(scope.from, -lookback_s),
	to: MS(scope.to, window_s),
});

/** CUPED's lookback, in seconds: none without. */
const lookbackOf = (cuped: Cuped | undefined) => (cuped ? cuped.lookback_days * 86_400 : 0);

/**
 * Events joined to their exposed one, `x`, from the first exposure, in the
 * window where there is one; none in their variant's cut spans.
 */
function attachSql(scope: ExperimentScope, time: string, window_s: number): string {
	const attached =
		window_s > 0
			? `${time} >= x.first_exposure_time AND ${time} < x.first_exposure_time + ${interval(window_s)}`
			: `${time} >= x.first_exposure_time`;
	return `${attached}${andCut(scope, "x.variant", time)}`;
}

/** CUPED's pre-exposure window: the lookback before the first exposure, which it does not include. */
function preSql(time: string, first: string, lookback_s: number): string {
	return `${time} >= ${first} - ${interval(lookback_s)} AND ${time} < ${first}`;
}

/** A source's value on each event, as `value`, and its columns read. */
function eventValueSql(source: ExperimentSource, b: Built, reading: Reading): string {
	switch (source.math) {
		case "total":
			return "1.0";
		case "sum":
		case "avg":
		case "min":
		case "max": {
			if (source.property === undefined) return "1.0";
			const property = { type: "event" as const, key: source.property };
			for (const column of propertyColumns(property, reading.row)) reading.columns.add(column);
			return `coalesce(${propertyNumber(property, reading.row)}, 0)`;
		}
		case "unique_session":
			reading.columns.add("session_id");
			return "CASE WHEN e.session_id IN ('', '00000000-0000-0000-0000-000000000000') THEN NULL ELSE e.session_id END";
		case "dau":
			return PERSON;
		case "unique_group":
			if (source.group === undefined) throw new Error("A `unique_group` math names its group type");
			reading.columns.add("groups");
			return groupKeySql(source.group, "e.", b.dialect);
		case "sql":
			throw new Error("A `sql` math is aggregated over its rows");
	}
}

/**
 * Whether a source's value is changed by an event stored twice: a count, a
 * sum, a mean or an expression over its events, which read each event once
 * (`ONCE`). A least or greatest value, and a count of distinct ones, are
 * not, and read no `event_id`.
 */
function readOnce(source: ExperimentSource, reading: Reading): string {
	if (!["total", "sum", "avg", "sql"].includes(source.math)) return "";
	reading.columns.add("event_id");
	return `\n    ${ONCE}`;
}

/** A source's value per exposed one, over `m.<column>`, its events' values. */
function entityValueSql(source: ExperimentSource, column: string): string {
	switch (source.math) {
		case "total":
		case "sum":
			return `coalesce(sum(${column}), 0)`;
		case "avg":
			return `coalesce(avg(${column}), 0)`;
		case "min":
			return `coalesce(min(${column}), 0)`;
		case "max":
			return `coalesce(max(${column}), 0)`;
		case "unique_session":
		case "dau":
		case "unique_group":
			return `CAST(count(DISTINCT ${column}) AS DOUBLE)`;
		case "sql":
			throw new Error("A `sql` math is aggregated over its rows");
	}
}

/**
 * One source's value per exposed one who had any of its events, as
 * `<name> (entity_id, value)`: its events, then each one's aggregate.
 */
function sourceCtes(
	name: string,
	scope: ExperimentScope,
	source: ExperimentSource,
	b: Built,
	window_s: number,
	lookback_s = 0,
): { ctes: string[]; scans: Scan[] } {
	const reading = new Reading(b, [source.filters]);
	const entity = entityOf(scope, b, reading);
	const condition = reading.counted(source);
	const window = metricWindow(scope, window_s, lookback_s);
	const select = [`${entity} AS entity_id`, "e.timestamp AS ts"];
	if (scope.group !== undefined) select.push(`${rowWeight(reading)} AS w`);
	let aggregate: string;
	if (source.math === "sql") {
		if (!source.sql) throw new Error("A `sql` math is an expression");
		for (const column of source.sql.columns) {
			select.push(`e.${column} AS ${column}`);
			reading.columns.add(column);
		}
		const expression = expressionSql(source.sql, "m.", b.dialect);
		aggregate = source.sql_value
			? `coalesce(sum(try_cast((${expression}) AS DOUBLE)), 0)`
			: `coalesce(CAST((${expression}) AS DOUBLE), 0)`;
	} else {
		select.push(`${eventValueSql(source, b, reading)} AS value`);
		aggregate = entityValueSql(source, "m.value");
	}
	const aggregated = (cte: string, on: string) => `${cte} AS (
    SELECT x.entity_id, ${aggregate} AS value
    FROM exposures x
    JOIN ${name}_events m ON m.entity_id = x.entity_id AND ${on}
    GROUP BY x.entity_id
)`;
	const ctes = [
		`${name}_events AS (
    ${copiedRows(
			scope,
			`SELECT ${select.join(", ")}
    FROM ${reading.from()}
    WHERE ${projectArrivalWhere(window, b, "e.").join("\n      AND ")}
      AND e.timestamp >= ${timestamp(window.from)}
      AND e.timestamp < ${timestamp(window.to)}
      AND ${condition}${readOnce(source, reading)}`,
			countsCopies(source),
		)}
)`,
		aggregated(name, attachSql(scope, "m.ts", window_s)),
	];
	// CUPED's covariate: the same aggregate over the pre-exposure window's events, as `<name>_pre`.
	if (lookback_s > 0) {
		ctes.push(aggregated(`${name}_pre`, preSql("m.ts", "x.first_exposure_time", lookback_s)));
	}
	return { ctes, scans: reading.scans(window, namesOf([source]), [source.filters]) };
}

/**
 * A session property's mean, as PostHog's `get_session_property_ctes`: each
 * exposed one's sessions with the metric's events, a session from its first
 * of them, which is from the first exposure on and within the window; the
 * session's value once each, 0 where it has none; then the math over them.
 * As `entity_metrics`, of those with such a session only.
 */
function sessionValuesCtes(
	scope: ExperimentScope,
	source: ExperimentSource,
	b: Built,
	window_s: number,
	pend: string,
): { ctes: string[]; scans: Scan[] } {
	const key = source.property ?? "";
	const field = SESSION_PROPERTIES[key];
	if (!field || !SESSION_MATHS.has(key) || !["sum", "avg", "min", "max"].includes(source.math)) {
		throw new Error(
			`A session property's mean is a sum, an average, a minimum or maximum of one of ${[...SESSION_MATHS].join(", ")}`,
		);
	}
	const reading = new Reading(b, [source.filters]);
	const entity = entityOf(scope, b, reading);
	const condition = reading.counted(source);
	reading.columns.add("session_id");
	const window = metricWindow(scope, window_s);
	const sessions = sessionsCtes(window, b);
	const bk = breakdownColumns(scope);
	const ctes = [
		...sessions.ctes,
		// A group's sessions each as many times as their copies'.
		`metric_sessions AS (
    ${copiedRows(
			scope,
			`SELECT ${entity} AS entity_id, e.session_id AS session_id, min(e.timestamp) AS ts${scope.group === undefined ? "" : `, min(${rowWeight(reading)}) AS w`}
    FROM ${reading.from()}
    WHERE ${projectArrivalWhere(window, b, "e.").join("\n      AND ")}
      AND e.timestamp >= ${timestamp(window.from)}
      AND e.timestamp < ${timestamp(window.to)}
      AND ${condition}
      AND e.session_id IS NOT NULL AND e.session_id <> ''
    GROUP BY ${entity}, e.session_id`,
		)}
)`,
		`entity_metrics AS (
    SELECT x.entity_id, x.variant${carry(bk, "x.")}, x.weight${pend}, ${entityValueSql(source, `CAST(coalesce(s.${field.column}, 0) AS DOUBLE)`)} AS value
    FROM exposures x
    JOIN metric_sessions m ON m.entity_id = x.entity_id AND ${attachSql(scope, "m.ts", window_s)}
    LEFT JOIN sessions s ON s.sid = lower(m.session_id)
    GROUP BY x.entity_id, x.variant${carry(bk, "x.")}, x.weight${pend}
)`,
	];
	return {
		ctes,
		scans: [...reading.scans(window, namesOf([source]), [source.filters]), sessions.scan],
	};
}

/**
 * PostHog's outlier handling: each value clamped to the percentiles of
 * everyone's — `quantileExact`'s, the value at ⌊p × n⌋ of them in order —
 * or to the least and the greatest where none is asked. `ignore_zeros`
 * takes the upper one of the values that are not 0.
 *
 * Everyone is the people the exposed stand for: each value as many times
 * as its one's `weight`, so `n` is the weights' sum, and the value at a
 * place in order the one whose run of copies holds it — the weights before
 * it and its own, summed row by row, ties apart.
 */
function clampCtes(
	source: string,
	column: string,
	outliers: Outliers,
	name: string,
	by: readonly string[] = [],
): { ctes: string[]; clamped: string; join: string } {
	const rank = (p: number, filtered: string) =>
		`CASE WHEN CAST(${p} AS DOUBLE) < 1 THEN CAST(floor(CAST(${p} AS DOUBLE) * CAST(${filtered} AS DOUBLE)) AS BIGINT) + 1 ELSE ${filtered} END`;
	// With breakdowns, each combination's own percentiles, every variant's pooled: PostHog's.
	const partition = by.length ? `PARTITION BY ${by.join(", ")}` : "";
	const upTo = (order: string) =>
		`OVER (${partition}${partition ? " " : ""}ORDER BY ${order} ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)`;
	const nonzero = `CASE WHEN ${column} = 0 THEN 0 ELSE weight END`;
	const ctes = [
		`${name}_ranked AS (
    SELECT ${by.map((c) => `${c}, `).join("")}${column} AS v, weight AS w,
        sum(weight) ${upTo(column)} AS upto,
        sum(weight) OVER (${partition}) AS n,
        sum(${nonzero}) ${upTo(`CASE WHEN ${column} = 0 THEN 1 ELSE 0 END, ${column}`)} AS nzupto,
        sum(${nonzero}) OVER (${partition}) AS nzn
    FROM ${source}
)`,
	];
	// The value whose copies, in order, hold the place.
	const at = (place: string, upto: string) => `${upto} - w < ${place} AND ${place} <= ${upto}`;
	const lower =
		outliers.lower === undefined
			? "min(v)"
			: `max(CASE WHEN ${at(rank(outliers.lower, "n"), "upto")} THEN v END)`;
	const upper =
		outliers.upper === undefined
			? "max(v)"
			: outliers.ignore_zeros
				? `max(CASE WHEN v <> 0 AND ${at(rank(outliers.upper, "nzn"), "nzupto")} THEN v END)`
				: `max(CASE WHEN ${at(rank(outliers.upper, "n"), "upto")} THEN v END)`;
	ctes.push(
		`${name}_bounds AS (SELECT ${by.map((c) => `${c}, `).join("")}${lower} AS lower_bound, ${upper} AS upper_bound FROM ${name}_ranked${by.length ? ` GROUP BY ${by.join(", ")}` : ""})`,
	);
	return {
		ctes,
		clamped: `least(greatest(${name}_bounds.lower_bound, ${source}.${column}), ${name}_bounds.upper_bound)`,
		join: by.length
			? `JOIN ${name}_bounds ON ${by.map((c) => `${name}_bounds.${c} = ${source}.${c}`).join(" AND ")}`
			: `CROSS JOIN ${name}_bounds`,
	};
}

/**
 * The sum of each exposed one's weight squared, beside `num_users`' sum of
 * the weights: what the statistics count a variant's kept people by
 * (`effectiveSamples`, `experiment-results.ts`).
 */
const WEIGHT_SQUARES = "sum(weight * weight) AS weight_sum_squares";

/** CUPED's sums, over `covariate_value` and the metric's value, each one's times their weight. */
const covariateSums = (value: string) =>
	`sum(covariate_value * weight) AS covariate_sum, sum(covariate_value * covariate_value * weight) AS covariate_sum_squares, sum((${value}) * covariate_value * weight) AS covariate_sum_product`;

/**
 * The final select over `entity_metrics (entity_id, variant, weight,
 * value)`, and `covariate_value` with CUPED: the variant's sums, of the
 * people the exposed stand for.
 */
function sumsSql(
	source: string,
	cuped: boolean,
	bk: readonly string[],
	aging: Aging | null,
): string {
	return `SELECT variant${carry(bk)}, sum(weight) AS num_users, ${WEIGHT_SQUARES}, sum(value * weight) AS total_sum, sum(value * value * weight) AS total_sum_of_squares${cuped ? `,\n    ${covariateSums("value")}` : ""}${pendingSum(aging)}
FROM ${source}
GROUP BY variant${carry(bk)}`;
}

function planOf(ctes: string[], select: string, scans: Scan[], b: Built): QueryPlan {
	const eventScans = scans.filter((scan) => scan.table === "events");
	const overrides = overridesCte(b, overridesSince(eventScans));
	return {
		sql: `WITH ${[overrides, ...ctes].join(",\n")}\n${select}`,
		reads: unique(eventScans.flatMap((scan) => scan.columns)),
		tables: unique(scans.map((scan) => scan.table)),
		source: "raw",
		scans,
	};
}

function meanPlan(
	scope: ExperimentScope,
	metric: Extract<ExperimentMetric, { kind: "mean" }>,
	b: Built,
): QueryPlan {
	if (metric.cuped && (metric.threshold !== undefined || metric.source.session)) {
		throw new Error("CUPED adjusts a mean without a threshold, of no session property");
	}
	const aging = agingOf(scope, metric);
	// Each one's weight while it matures, carried to the sums.
	const pend = aging ? ", x.pending" : "";
	const exposures = exposuresCte(scope, b, aging);
	const ctes = [exposures.cte];
	const scans = [...exposures.scans];
	const { source } = metric;
	const cuped = metric.cuped !== undefined;
	const lookback_s = lookbackOf(metric.cuped);
	const bk = breakdownColumns(scope);
	if (source.session) {
		const values = sessionValuesCtes(scope, source, b, metric.window_s, pend);
		ctes.push(...values.ctes);
		scans.push(...values.scans);
	} else if (source.math === "sql") {
		const values = sourceCtes("mv", scope, source, b, metric.window_s, lookback_s);
		ctes.push(...values.ctes);
		scans.push(...values.scans);
		ctes.push(`entity_metrics AS (
    SELECT x.entity_id, x.variant${carry(bk, "x.")}, x.weight${pend}, coalesce(mv.value, 0) AS value${cuped ? ", coalesce(mv_pre.value, 0) AS covariate_value" : ""}
    FROM exposures x
    LEFT JOIN mv ON mv.entity_id = x.entity_id${cuped ? "\n    LEFT JOIN mv_pre ON mv_pre.entity_id = x.entity_id" : ""}
)`);
	} else {
		const reading = new Reading(b, [source.filters]);
		const entity = entityOf(scope, b, reading);
		const condition = reading.counted(source);
		const value = eventValueSql(source, b, reading);
		const window = metricWindow(scope, metric.window_s, lookback_s);
		const rowWeights = scope.group === undefined ? "" : `, ${rowWeight(reading)} AS w`;
		ctes.push(`metric_events AS (
    ${copiedRows(
			scope,
			`SELECT ${entity} AS entity_id, e.timestamp AS ts, ${value} AS value${rowWeights}
    FROM ${reading.from()}
    WHERE ${projectArrivalWhere(window, b, "e.").join("\n      AND ")}
      AND e.timestamp >= ${timestamp(window.from)}
      AND e.timestamp < ${timestamp(window.to)}
      AND ${condition}${readOnce(source, reading)}`,
			countsCopies(source),
		)}
)`);
		scans.push(...reading.scans(window, namesOf([source]), [source.filters]));
		const post = attachSql(scope, "m.ts", metric.window_s);
		if (cuped) {
			// One join for both windows, each value of its own: PostHog's single scan.
			const pre = preSql("m.ts", "x.first_exposure_time", lookback_s);
			ctes.push(`entity_metrics AS (
    SELECT x.entity_id, x.variant${carry(bk, "x.")}, x.weight${pend},
        ${entityValueSql(source, `CASE WHEN ${post} THEN m.value END`)} AS value,
        ${entityValueSql(source, `CASE WHEN ${pre} THEN m.value END`)} AS covariate_value
    FROM exposures x
    LEFT JOIN metric_events m ON m.entity_id = x.entity_id AND ((${post}) OR (${pre}))
    GROUP BY x.entity_id, x.variant${carry(bk, "x.")}, x.weight${pend}
)`);
		} else {
			ctes.push(`entity_metrics AS (
    SELECT x.entity_id, x.variant${carry(bk, "x.")}, x.weight${pend}, ${entityValueSql(source, "m.value")} AS value
    FROM exposures x
    LEFT JOIN metric_events m ON m.entity_id = x.entity_id AND ${post}
    GROUP BY x.entity_id, x.variant${carry(bk, "x.")}, x.weight${pend}
)`);
		}
	}
	if (metric.threshold !== undefined) {
		const crossed = `CASE WHEN value >= ${Number(metric.threshold)} THEN 1 ELSE 0 END`;
		return planOf(
			ctes,
			`SELECT variant${carry(bk)}, sum(weight) AS num_users, ${WEIGHT_SQUARES}, sum(${crossed} * weight) AS total_sum, sum(${crossed} * weight) AS total_sum_of_squares${pendingSum(aging)}
FROM entity_metrics
GROUP BY variant${carry(bk)}`,
			scans,
			b,
		);
	}
	const outliers = metric.outliers;
	if (outliers && (outliers.lower !== undefined || outliers.upper !== undefined)) {
		const clamp = clampCtes("entity_metrics", "value", outliers, "w", clampColumns(bk));
		ctes.push(...clamp.ctes);
		// The covariate is not clamped: PostHog's.
		ctes.push(`winsorized AS (
    SELECT entity_metrics.entity_id, entity_metrics.variant${carry(bk, "entity_metrics.")}, entity_metrics.weight${aging ? ", entity_metrics.pending" : ""}, ${clamp.clamped} AS value${cuped ? ", entity_metrics.covariate_value" : ""}
    FROM entity_metrics ${clamp.join}
)`);
		return planOf(ctes, sumsSql("winsorized", cuped, bk, aging), scans, b);
	}
	return planOf(ctes, sumsSql("entity_metrics", cuped, bk, aging), scans, b);
}

function ratioPlan(
	scope: ExperimentScope,
	metric: Extract<ExperimentMetric, { kind: "ratio" }>,
	b: Built,
): QueryPlan {
	const aging = agingOf(scope, metric);
	const exposures = exposuresCte(scope, b, aging);
	const numerator = sourceCtes("num", scope, metric.numerator, b, metric.window_s);
	const denominator = sourceCtes("den", scope, metric.denominator, b, metric.window_s);
	const ctes = [exposures.cte, ...numerator.ctes, ...denominator.ctes];
	const scans = [...exposures.scans, ...numerator.scans, ...denominator.scans];
	const bk = breakdownColumns(scope);
	ctes.push(`entity_metrics AS (
    SELECT x.entity_id, x.variant${carry(bk, "x.")}, x.weight${aging ? ", x.pending" : ""}, coalesce(num.value, 0) AS nvalue, coalesce(den.value, 0) AS dvalue
    FROM exposures x
    LEFT JOIN num ON num.entity_id = x.entity_id
    LEFT JOIN den ON den.entity_id = x.entity_id
)`);
	let source = "entity_metrics";
	let n = "nvalue";
	let d = "dvalue";
	const clamps: string[] = [];
	const joins: string[] = [];
	for (const [outliers, column, name] of [
		[metric.numerator_outliers, "nvalue", "nw"],
		[metric.denominator_outliers, "dvalue", "dw"],
	] as const) {
		if (!outliers || (outliers.lower === undefined && outliers.upper === undefined)) continue;
		const clamp = clampCtes("entity_metrics", column, outliers, name, clampColumns(bk));
		ctes.push(...clamp.ctes);
		clamps.push(`${clamp.clamped} AS ${column}`);
		joins.push(clamp.join);
	}
	if (clamps.length > 0) {
		const kept = [
			"entity_id",
			"variant",
			...bk,
			"weight",
			...(aging ? ["pending"] : []),
			"nvalue",
			"dvalue",
		]
			.filter((column) => !clamps.some((clamp) => clamp.endsWith(` AS ${column}`)))
			.map((column) => `entity_metrics.${column}`);
		ctes.push(`winsorized AS (
    SELECT ${[...kept, ...clamps].join(", ")}
    FROM entity_metrics ${joins.join(" ")}
)`);
		source = "winsorized";
		n = "nvalue";
		d = "dvalue";
	}
	return planOf(
		ctes,
		`SELECT variant${carry(bk)}, sum(weight) AS num_users, ${WEIGHT_SQUARES},
    sum(${n} * weight) AS total_sum, sum(${n} * ${n} * weight) AS total_sum_of_squares,
    sum(${d} * weight) AS denominator_sum, sum(${d} * ${d} * weight) AS denominator_sum_squares,
    sum(${n} * ${d} * weight) AS numerator_denominator_sum_product${pendingSum(aging)}
FROM ${source}
GROUP BY variant${carry(bk)}`,
		scans,
		b,
	);
}

function funnelPlan(
	scope: ExperimentScope,
	metric: Extract<ExperimentMetric, { kind: "funnel" }>,
	b: Built,
): QueryPlan {
	if (metric.steps.length === 0) throw new Error("An experiment's funnel has a step");
	if (metric.cuped && (metric.order === "unordered" || scope.activation)) {
		throw new Error("CUPED adjusts an ordered funnel, without activation");
	}
	const activation = scope.activation !== undefined;
	const window_s = metric.window_s > 0 ? metric.window_s : FUNNEL_DEFAULT_WINDOW_S;
	const cuped = metric.cuped !== undefined;
	const lookback_s = lookbackOf(metric.cuped);
	const filterNodes = [
		activation ? scope.activation?.filters : scope.exposure?.filters,
		scope.tests,
		...metric.steps.map((step) => step.filters),
	];
	const touch =
		metric.attribution && scope.breakdowns?.length
			? ({
					at: metric.attribution === "last_touch" ? metric.attribution : metric.attribution + 1,
					columns: breakdownColumns({ breakdowns: scope.breakdowns }),
				} as const)
			: undefined;
	const reading = new Reading(b, filterNodes, activation && !touch ? [] : (scope.breakdowns ?? []));
	const entity = entityOf(scope, b, reading);
	// The first step: the exposure; with activation, an activation, whose exposure is `exposures`.
	const exposure = activation ? activationSql(scope, b, reading) : exposureSql(scope, b, reading);
	// A bot-marked event is no step; a bot-marked first exposure, no one's (`farm`).
	const steps = metric.steps.map((step) => reading.counted(step));
	reading.columns.add("event_id");
	const rowWeighs = rowWeight(reading);
	const bk = breakdownColumns(scope);
	// Each row's breakdowns: the first exposure's are its exposure's, PostHog's `argMinIf(…, step_0 = 1)`.
	const rowBreakdowns =
		activation && !touch
			? ""
			: (scope.breakdowns ?? [])
					.map((property, i) => `, ${reading.breakdown(property)} AS breakdown_value_${i + 1}`)
					.join("") +
				(!activation && scope.cookieless
					? `, ${segmentSql(b, reading)} AS ${COOKIELESS_SEGMENT}`
					: "") +
				(!activation && scope.bandit_epochs
					? `, ${epochOf(scope.bandit_epochs, b, reading)} AS ${BANDIT_EPOCH}`
					: "");
	const n = steps.length + 1;
	const conditions = [exposure, ...steps];
	// Steps from the start — CUPED's lookback before it — to the end plus the window, both included.
	const stepsFrom = MS(scope.from, -lookback_s);
	const stepsTo = MS(scope.to, metric.window_s > 0 ? metric.window_s : 0);
	const window: TimeWindow = { from: stepsFrom, to: new Date(stepsTo.getTime() + 1) };
	const aging = agingOf(scope, metric);
	const exposures = activation ? exposuresCte(scope, b, aging) : null;
	const ctes = [
		...(exposures ? [exposures.cte] : []),
		`fev AS (
    SELECT ${entity} AS person, e.timestamp AS ts, e.event_id AS id, ${rowWeighs} AS w${activation ? "" : `, ${armSql(scope, b)} AS arm, ${reading.botFlag()} AS bot`}${rowBreakdowns},
        ${conditions.map((condition, i) => `CASE WHEN ${condition} THEN 1 ELSE 0 END AS s${i + 1}`).join(",\n        ")},
        CASE ${conditions.map((condition, i) => `WHEN ${condition} THEN ${i + 1}`).join(" ")} ELSE 0 END AS o
    FROM ${reading.from()}
    WHERE ${projectArrivalWhere(window, b, "e.").join("\n      AND ")}
      AND ((${exposure})
        OR (e.timestamp >= ${timestamp(stepsFrom)} AND e.timestamp <= ${timestamp(stepsTo)} AND (${steps.join(" OR ")})))
)`,
	];
	let source = "fev";
	if (activation) {
		// The function cannot tell an activation from its first exposure on:
		// only events from it count, in either order, as PostHog's.
		ctes.push(
			`fsrc AS (SELECT fev.* FROM fev JOIN exposures x ON fev.person = x.entity_id WHERE fev.ts >= x.first_exposure_time)`,
		);
		source = "fsrc";
	} else if (metric.order === "unordered") {
		// The function takes an unordered funnel's steps in any order: only
		// events from the first exposure on count.
		ctes.push(
			"fexp AS (SELECT person, min(ts) AS first_ts FROM fev WHERE s1 = 1 GROUP BY person)",
			`fsrc AS (SELECT fev.* FROM fev JOIN fexp ON fev.person = fexp.person WHERE fev.ts >= fexp.first_ts)`,
		);
		source = "fsrc";
	}
	// Counting cookieless visit days, a visit carried over is the identity it became's alone.
	const dropping = !activation && countsVisitDays(scope);
	const carriedVisits = dropping ? carriedCte(scope, b) : null;
	if (activation) {
		ctes.push(
			`farm AS (SELECT entity_id AS person, variant${carry(bk)}, weight${aging ? ", pending" : ""} FROM exposures)`,
		);
	} else {
		// One whose first exposure was bot-marked is no one's, as `withoutBots` reads `exposures`;
		// one whose window from it has not passed, maturing, as `exposuresCte` weighs them.
		const weights = aging
			? agedWeights(
					aging,
					entityWeight(scope, "w"),
					pendingFlagSql(scope, aging, "min(ts)", scope.to),
				)
			: `${entityWeight(scope, "w")} AS weight`;
		ctes.push(`farm_all AS (
    SELECT person, ${variantSql(scope, b, "arm", "ts")} AS variant, ${weights}${cuped ? ", min(ts) AS first_ts" : ""}${bk.map((column) => `, ${b.dialect.first(column, "ts, id")} AS ${column}`).join("")},
        ${b.dialect.first("bot", "ts, id")} AS bot
    FROM fev
    WHERE s1 = 1
    GROUP BY person
)`);
		if (carriedVisits) ctes.push(carriedVisits.cte);
		ctes.push(`farm AS (
    SELECT f.* FROM farm_all f${carriedVisits ? "\n    LEFT JOIN carried c ON c.entity_id = f.person" : ""}
    WHERE f.bot = 0${carriedVisits ? " AND c.entity_id IS NULL" : ""}
)`);
	}
	// A cut variant's exposed reach no step in its cut spans: its funnel's window ends at the cut.
	const cut = cutSql(scope, "a.variant", "s.ts");
	if (cut) {
		ctes.push(
			`fcut AS (SELECT s.* FROM ${source} s JOIN farm a ON a.person = s.person WHERE ${cut})`,
		);
		source = "fcut";
	}
	const entry = scope.activation ?? scope.exposure ?? { event: "$feature_flag_called" };
	const specs = [entry, ...metric.steps];
	const overlap = metric.order === "unordered" && stepsShare(specs);
	// Cycling preserves times, but may permute the labels of identical steps.
	const repeated =
		overlap && typeof touch?.at !== "number" ? repeatGroups(specs, conditions) : undefined;
	ctes.push(...funnelReachCtes(n, metric.order, window_s, source, false, touch, overlap, repeated));
	// Only the requested properties move. Assignment, segment and epoch stay at exposure.
	const attributed = bk
		.map((name) =>
			touch?.columns.includes(name)
				? `, coalesce(reach.${name}, ${literal(BREAKDOWN_NULL_LABEL)}) AS ${name}`
				: `, a.${name}`,
		)
		.join("");
	if (cuped) {
		// CUPED's covariate: whether they did the last step in the lookback before their first exposure.
		ctes.push(`fcov AS (
    SELECT f.person, max(CASE WHEN f.s${n} = 1 AND ${preSql("f.ts", "a.first_ts", lookback_s)} THEN 1 ELSE 0 END) AS covariate
    FROM fev f
    JOIN farm a ON a.person = f.person
    GROUP BY f.person
)`);
	}
	ctes.push(`entity_metrics AS (
    SELECT a.person AS entity_id, a.variant${attributed}, a.weight${aging ? ", a.pending" : ""}, coalesce(reach.k, 1) AS k${cuped ? ", coalesce(c.covariate, 0) AS covariate_value" : ""}
    FROM farm a
    LEFT JOIN reach ON reach.person = a.person${cuped ? "\n    LEFT JOIN fcov c ON c.person = a.person" : ""}
)`);
	const stepCounts = Array.from(
		{ length: n - 1 },
		(_, i) => `sum(CASE WHEN k >= ${i + 2} THEN weight ELSE 0 END) AS step_${i + 1}`,
	);
	const stepNames = namesOf(metric.steps);
	const exposed = activation ? namesOf([scope.activation as EventSpec]) : exposureNames(scope);
	const names = stepNames && exposed ? unique([...exposed, ...stepNames]) : null;
	const plan = planOf(
		ctes,
		`SELECT variant${carry(bk)}, sum(weight) AS num_users, ${WEIGHT_SQUARES},
    sum(CASE WHEN k = ${n} THEN weight ELSE 0 END) AS total_sum,
    sum(CASE WHEN k = ${n} THEN weight ELSE 0 END) AS total_sum_of_squares,
    ${[...stepCounts, ...(cuped ? [covariateSums(`CASE WHEN k = ${n} THEN 1 ELSE 0 END`)] : [])].join(",\n    ")}${pendingSum(aging)}
FROM entity_metrics
WHERE variant IS NOT NULL AND variant <> ''
GROUP BY variant${carry(bk)}`,
		[
			...(exposures?.scans ?? []),
			...reading.scans(window, names, filterNodes),
			...(carriedVisits?.scans ?? []),
		],
		b,
	);
	plan.funnelStage = funnelStage(ctes, {
		n,
		seconds: Math.round(window_s),
		partition: "person",
		extra: [...(touch?.columns ?? [])],
	});
	return plan;
}

/** A time at the start of its retention unit: the day's or hour's in the zone, else itself. */
function truncSql(unit: RetentionUnit, column: string, zone: string, b: Built): string {
	return unit === "day" || unit === "hour"
		? b.dialect.periodStart(unit, column, zone, "sunday")
		: column;
}

/** A time plus `n` retention units: a calendar month's, or the unit's seconds. */
function plusUnits(column: string, n: number, unit: RetentionUnit): string {
	if (unit === "month") return `${column} + INTERVAL '${Math.trunc(n)} months'`;
	return `${column} + ${interval(n * UNIT_SECONDS[unit])}`;
}

function retentionPlan(
	scope: ExperimentScope,
	metric: Extract<ExperimentMetric, { kind: "retention" }>,
	b: Built,
): QueryPlan {
	const { retention } = metric;
	if (
		metric.start === "exposure" &&
		(metric.window_s > 0 || metric.start_handling !== "first_seen")
	) {
		throw new Error(
			"A retention started by the exposure has no conversion window, and takes the first",
		);
	}
	// Maturing from its start, PostHog's, which is no earlier than the exposure.
	const aging = agingOf(scope, metric);
	const exposures = exposuresCte(scope, b, null);
	const ctes = [exposures.cte];
	const scans = [...exposures.scans];
	const bk = breakdownColumns(scope);
	const endSeconds = retention.end * UNIT_SECONDS[retention.unit];
	const last = metric.start_handling === "last_seen";
	if (metric.start === "exposure") {
		const immature = aging
			? `, ${pendingFlagSql(scope, aging, "first_exposure_time", scope.to)} AS immature`
			: "";
		ctes.push(
			`start_events AS (SELECT entity_id, first_exposure_time AS start_ts, exposure_id AS start_id${immature} FROM exposures)`,
		);
	} else {
		const reading = new Reading(b, [metric.start.filters]);
		const entity = entityOf(scope, b, reading);
		const condition = reading.counted(metric.start);
		reading.columns.add("event_id");
		const window = metricWindow(scope, metric.window_s);
		const within =
			metric.window_s > 0
				? `\n      AND e.timestamp <= x.first_exposure_time + ${interval(metric.window_s)}`
				: "";
		// The latest a start can be: within the conversion window of an exposure, or the end.
		const immature = aging
			? `,\n        ${pendingFlagSql(scope, aging, last ? "max(e.timestamp)" : "min(e.timestamp)", MS(scope.to, metric.window_s))} AS immature`
			: "";
		ctes.push(`start_events AS (
    SELECT x.entity_id, ${last ? "max" : "min"}(e.timestamp) AS start_ts,
        ${b.dialect.first("e.event_id", last ? "e.timestamp DESC, e.event_id DESC" : "e.timestamp, e.event_id")} AS start_id${immature}
    FROM ${reading.from()}
    JOIN exposures x ON ${entity} = x.entity_id
    WHERE ${projectArrivalWhere(window, b, "e.").join("\n      AND ")}
      AND e.timestamp >= ${timestamp(window.from)}
      AND e.timestamp < ${timestamp(window.to)}
      AND ${condition}
      AND e.timestamp >= x.first_exposure_time${within}${andCut(scope, "x.variant", "e.timestamp", "\n      AND ")}
    GROUP BY x.entity_id
)`);
		scans.push(...reading.scans(window, namesOf([metric.start]), [metric.start.filters]));
	}
	const reading = new Reading(b, [metric.completion.filters]);
	const entity = entityOf(scope, b, reading);
	const condition = reading.counted(metric.completion);
	reading.columns.add("event_id");
	const completionWindow = metricWindow(scope, metric.window_s + endSeconds);
	ctes.push(`completion_events AS (
    SELECT ${entity} AS entity_id, e.event_id AS completion_id, e.timestamp AS completion_ts
    FROM ${reading.from()}
    WHERE ${projectArrivalWhere(completionWindow, b, "e.").join("\n      AND ")}
      AND e.timestamp >= ${timestamp(completionWindow.from)}
      AND e.timestamp < ${timestamp(completionWindow.to)}
      AND ${condition}
)`);
	scans.push(
		...reading.scans(completionWindow, namesOf([metric.completion]), [metric.completion.filters]),
	);
	const { unit } = retention;
	const truncated = (column: string) => truncSql(unit, column, metric.zone, b);
	// The join's bound, PostHog's: the end in seconds, a day more by the day, an hour by the hour.
	const slack = unit === "day" ? 86_400 : unit === "hour" ? 3600 : 0;
	// Each one's weight while their start's window matures: none counted, with `matured`.
	const weighed = aging
		? `${aging.only ? "x.weight * (1 - s.immature)" : "x.weight"} AS weight, x.weight * s.immature AS pending`
		: "x.weight";
	ctes.push(`entity_metrics AS (
    SELECT x.entity_id, x.variant${carry(bk, "x.")}, ${weighed},
        max(CASE WHEN c.completion_ts IS NOT NULL
            AND ${truncated("c.completion_ts")} >= ${plusUnits(truncated("s.start_ts"), retention.start, unit)}
            AND ${truncated("c.completion_ts")} <= ${plusUnits(truncated("s.start_ts"), retention.end, unit)}
            THEN 1 ELSE 0 END) AS value
    FROM exposures x
    JOIN start_events s ON s.entity_id = x.entity_id
    LEFT JOIN completion_events c ON c.entity_id = x.entity_id
        AND c.completion_ts >= s.start_ts
        AND c.completion_ts <= s.start_ts + ${interval(endSeconds + slack)}
        AND c.completion_id <> s.start_id${andCut(scope, "x.variant", "c.completion_ts", "\n        AND ")}
    GROUP BY x.entity_id, x.variant${carry(bk, "x.")}, x.weight${aging ? ", s.immature" : ""}
)`);
	return planOf(
		ctes,
		`SELECT variant${carry(bk)}, sum(weight) AS num_users, ${WEIGHT_SQUARES}, sum(value * weight) AS total_sum, sum(value * value * weight) AS total_sum_of_squares,
    sum(weight) AS denominator_sum, sum(weight) AS denominator_sum_squares, sum(value * weight) AS numerator_denominator_sum_product${pendingSum(aging)}
FROM entity_metrics
WHERE variant IS NOT NULL AND variant <> ''
GROUP BY variant${carry(bk)}`,
		scans,
		b,
	);
}

/** An experiment's metric's sums per variant, `$multiple` among them: `readExperimentRows` reads them. */
export function experimentQuery(
	scope: ExperimentScope,
	metric: ExperimentMetric,
	given: BuildOptions,
): QueryPlan {
	if (scope.arms.length === 0) throw new Error("An experiment has a variant");
	const b = built(given);
	switch (metric.kind) {
		case "mean":
			return meanPlan(scope, metric, b);
		case "ratio":
			return ratioPlan(scope, metric, b);
		case "funnel":
			return funnelPlan(scope, metric, b);
		case "retention":
			return retentionPlan(scope, metric, b);
	}
}

/** A variant's sums: PostHog's `ExperimentStatsBase`. */
export interface VariantSums {
	key: string;
	number_of_samples: number;
	sum: number;
	sum_squares: number;
	/** A funnel's: those who reached each of its steps, or further. */
	step_counts?: number[];
	denominator_sum?: number;
	denominator_sum_squares?: number;
	numerator_denominator_sum_product?: number;
	/** CUPED's, where asked. */
	covariate_sum?: number;
	covariate_sum_squares?: number;
	covariate_sum_product?: number;
	/**
	 * Where some exposed one was sampled: the sum of each one's weight
	 * squared, which `number_of_samples` sums. None where every weight is 1,
	 * as it is then `number_of_samples` itself.
	 */
	weight_sum_squares?: number;
	/**
	 * Plovent's (API.md §5.18), of a metric with a maturity window
	 * (`maturityWindowOf`): those exposed whose window had not passed when
	 * asked. Among `number_of_samples`, their outcomes so far in the sums;
	 * with `only_matured`, in neither, so its exposed are both together.
	 */
	pending_samples?: number;
}

/** A row's sums, and its breakdown's values: PostHog's `get_variant_result`. */
export interface BrokenDownSums {
	/** Each breakdown's value, as text; null without breakdowns. */
	breakdown: string[] | null;
	sums: VariantSums;
	/** Its segment, where the scope treats cookieless visitors apart (`COOKIELESS_SEGMENT`). */
	segment?: "stable" | "cookieless";
	/** A bandit's version its people were split by, where the scope reads them apart (`BANDIT_EPOCH`). */
	epoch?: number;
}

/**
 * The rows' sums, as PostHog's runner reads them: `$multiple` left out, the
 * rest in the flag's order of their variants. A variant no one saw has no
 * row: `addMissingVariants` (`experiment-results.ts`) gives it one.
 */
export function readExperimentRows(
	scope: Pick<ExperimentScope, "arms" | "breakdowns" | "cookieless" | "bandit_epochs">,
	metric: ExperimentMetric,
	rows: ReadonlyArray<Record<string, unknown>>,
): BrokenDownSums[] {
	const number = (value: unknown) => (value === null || value === undefined ? 0 : Number(value));
	const keys = scope.arms.map((arm) => arm.key);
	const columns = breakdownColumns({ breakdowns: scope.breakdowns });
	const read: BrokenDownSums[] = [];
	for (const row of rows) {
		const key = String(row.variant);
		if (!keys.includes(key)) continue;
		const sums: VariantSums = {
			key,
			number_of_samples: number(row.num_users),
			sum: number(row.total_sum),
			sum_squares: number(row.total_sum_of_squares),
		};
		if (metric.kind === "funnel") {
			sums.step_counts = metric.steps.map((_, i) => number(row[`step_${i + 1}`]));
		}
		if (metric.kind === "ratio" || metric.kind === "retention") {
			sums.denominator_sum = number(row.denominator_sum);
			sums.denominator_sum_squares = number(row.denominator_sum_squares);
			sums.numerator_denominator_sum_product = number(row.numerator_denominator_sum_product);
		}
		if ((metric.kind === "mean" || metric.kind === "funnel") && metric.cuped) {
			sums.covariate_sum = number(row.covariate_sum);
			sums.covariate_sum_squares = number(row.covariate_sum_squares);
			sums.covariate_sum_product = number(row.covariate_sum_product);
		}
		const squares = number(row.weight_sum_squares);
		if (squares !== 0 && squares !== sums.number_of_samples) sums.weight_sum_squares = squares;
		if (row[PENDING_USERS] !== undefined) sums.pending_samples = number(row[PENDING_USERS]);
		read.push({
			breakdown: columns.length ? columns.map((column) => String(row[column])) : null,
			sums,
			...(scope.cookieless
				? { segment: row[COOKIELESS_SEGMENT] === "cookieless" ? "cookieless" : "stable" }
				: {}),
			...(scope.bandit_epochs ? { epoch: number(row[BANDIT_EPOCH]) } : {}),
		});
	}
	// Stably, as PostHog sorts by the variant's place in the flag.
	return read
		.map((one, i) => ({ one, i }))
		.sort((a, b) => keys.indexOf(a.one.sums.key) - keys.indexOf(b.one.sums.key) || a.i - b.i)
		.map(({ one }) => one);
}

/**
 * `split_arrivals`: when each one first came to the flag, `first_called`,
 * whatever they were shown and whyever: a cut variant's people, shown the
 * control, came when they did, as the rest did, though none is exposed then;
 * an exposure of theirs after the restore is no later coming. Each exposed
 * one's stretch (`cutPeriods`) is the one they first came in.
 */
function arrivalsCte(scope: ExperimentScope, b: Built): { cte: string; scans: Scan[] } {
	const reading = new Reading(b, [scope.exposure?.filters, scope.tests]);
	const entity = entityOf(scope, b, reading);
	const where = exposureSql(scope, b, reading, true);
	const window = exposureWindow(scope);
	return {
		cte: `split_arrivals AS (
    SELECT ${entity} AS entity_id, min(e.timestamp) AS first_called
    FROM ${reading.from()}
    WHERE ${projectArrivalWhere(window, b, "e.").join("\n      AND ")}
      AND ${where}
    GROUP BY ${entity}
)`,
		scans: reading.scans(window, exposureNames(scope), [scope.exposure?.filters, scope.tests]),
	};
}

/**
 * The exposures chart's rows: each exposed one on the day of their first
 * exposure, by variant; the day as its start's epoch seconds, which each
 * engine renders as text in a zone of its own. And by `bot`, 1 for those
 * whose first exposure was bot-marked, whom no result counts: the split's
 * check is asked of both (API.md §5.18). Where variants were cut, by
 * `period` too, the index in `cutPeriods` of the stretch each first came to
 * the flag in (`arrivalsCte`), which the split's check reads apart.
 */
export function experimentExposuresQuery(
	scope: ExperimentScope,
	zone: string,
	given: BuildOptions,
): QueryPlan {
	const b = built(given);
	const exposures = exposuresCte(scope, b, null);
	const day = b.dialect.periodStart("day", "first_exposure_time", zone, "sunday");
	// Each segment's own, where cookieless visitors are counted apart; each bandit version's.
	const segment = `${scope.cookieless ? `, ${COOKIELESS_SEGMENT}` : ""}${scope.bandit_epochs ? `, ${BANDIT_EPOCH}` : ""}`;
	const periods = cutPeriods(scope);
	if (periods.length === 1) {
		return planOf(
			[
				exposures.cte,
				`first_exposures AS (SELECT entity_id, variant${segment}, weight, bot, ${day} AS day FROM exposures_seen)`,
			],
			`SELECT CAST(date_part('epoch', day) AS BIGINT) AS day, variant${segment}, bot, sum(weight) AS exposed_count, ${WEIGHT_SQUARES}
FROM first_exposures
WHERE variant IS NOT NULL AND variant <> ''
GROUP BY day, variant${segment}, bot
ORDER BY day, variant${segment}, bot`,
			exposures.scans,
			b,
		);
	}
	const arrivals = arrivalsCte(scope, b);
	const came = "coalesce(a.first_called, x.first_exposure_time)";
	const period = `CASE ${periods
		.slice(0, -1)
		.map((one, i) => `WHEN ${came} < ${timestamp(one.to as Date)} THEN ${i}`)
		.join(" ")} ELSE ${periods.length - 1} END`;
	return planOf(
		[
			exposures.cte,
			arrivals.cte,
			`first_exposures AS (
    SELECT x.entity_id, x.variant${carry([...(scope.cookieless ? [COOKIELESS_SEGMENT] : []), ...(scope.bandit_epochs ? [BANDIT_EPOCH] : [])], "x.")}, x.weight, x.bot,
        ${b.dialect.periodStart("day", "x.first_exposure_time", zone, "sunday")} AS day, ${period} AS period
    FROM exposures_seen x
    LEFT JOIN split_arrivals a ON a.entity_id = x.entity_id
)`,
		],
		`SELECT CAST(date_part('epoch', day) AS BIGINT) AS day, variant${segment}, bot, period, sum(weight) AS exposed_count, ${WEIGHT_SQUARES}
FROM first_exposures
WHERE variant IS NOT NULL AND variant <> ''
GROUP BY day, variant${segment}, bot, period
ORDER BY day, variant${segment}, bot, period`,
		[...exposures.scans, ...arrivals.scans],
		b,
	);
}
