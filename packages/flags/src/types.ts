/**
 * A flag as PostHog's Feature Flag Rules v2 stores it: its `filters`, config
 * version 2, and the fields beside them that evaluation reads (FLAGS.md §5).
 * The names are the contract's (`contracts/feature_flag_rules_v2` in
 * PostHog's SDK test harness), so a document PostHog writes reads as it is.
 */

import type { ActionStepFields } from "./actions.ts";
import type { BanditScheduleOf } from "./bandit.ts";
import type { PolicyOutcome } from "./contextual.ts";

import type { WeekStart } from "@plovent/query";
import type { TallyState } from "@plovent/schema";

/** The operators a person property filter may use (FLAGS.md §4). */
export const OPERATORS = [
	"exact",
	"is_not",
	"icontains",
	"not_icontains",
	"icontains_multi",
	"not_icontains_multi",
	"starts_with",
	"not_starts_with",
	"ends_with",
	"not_ends_with",
	"regex",
	"not_regex",
	"gt",
	"gte",
	"lt",
	"lte",
	"semver_gt",
	"semver_gte",
	"semver_lt",
	"semver_lte",
	"semver_eq",
	"semver_neq",
	"semver_tilde",
	"semver_caret",
	"semver_wildcard",
	"is_set",
	"is_not_set",
	"is_date_exact",
	"is_date_after",
	"is_date_before",
] as const;

export type Operator = (typeof OPERATORS)[number];

/**
 * A JSON object, as a flag's value: nested 20 deep at most, which the writer
 * checks. Not typed deeper, which the Workers RPC types cannot follow.
 */
export type JsonObject = Record<string, unknown>;

/**
 * A flag's value: a boolean, a non-empty string, a number within ±(2^53 − 1),
 * or an object (contract 2.3.0).
 */
export type FlagValue = boolean | string | number | JsonObject;

export type ReturnType = "boolean" | "string" | "number" | "object";

/** Presentation fields any predicate may carry. Evaluation reads none of them. */
interface Labelled {
	label?: string | null;
	cohort_name?: string | null;
	group_key_names?: Record<string, string> | null;
}

/**
 * A condition on one of the person's properties; or, its key `$request.*`,
 * on one of the request's own, read from the request alone (`request.ts`).
 */
export interface PersonPredicate extends Labelled {
	type: "person";
	key: string;
	/** `exact` when absent or null. */
	operator?: Operator | null;
	value?: unknown;
	/** Inverts a conclusive result once; absent or null is false. */
	negation?: boolean | null;
	group_type_index?: null;
}

/** A condition on another flag's value: its key, and `true`, `false` or a string value. */
export interface FlagPredicate extends Labelled {
	type: "flag";
	key: string;
	operator: "flag_evaluates_to";
	value: boolean | string;
	negation?: boolean | null;
	group_type_index?: null;
}

/** A condition on a cohort: whether the person is `in` it (`exact` and null read as `in`) or `not_in` it. */
export interface CohortPredicate extends Labelled {
	type: "cohort";
	key: "id";
	/** The cohort's id. */
	value: number;
	operator?: "in" | "not_in" | null;
	negation?: boolean | null;
	group_type_index?: null;
}

/**
 * A condition on one of a group's properties: the group of the flag's own
 * type, whose key the request names.
 */
export interface GroupPredicate extends Labelled {
	type: "group";
	key: string;
	/** `exact` when absent or null. */
	operator?: Operator | null;
	value?: unknown;
	negation?: boolean | null;
	/** The flag's `aggregation_group_type_index`, or null for the flag's. */
	group_type_index?: number | null;
}

export type Predicate = PersonPredicate | FlagPredicate | CohortPredicate | GroupPredicate;

/**
 * A cohort, in PostHog's names (FLAGS.md §5): the people who match its
 * `filters`, or, static, the people added to it by hand.
 */
export interface CohortDefinition {
	id: number;
	name: string;
	description: string;
	is_static: boolean;
	/** Null for a static cohort. */
	filters: CohortFilters | null;
	version: number;
}

/** PostHog's cohort filters: one group of conditions, nested as deep as ten. */
export interface CohortFilters {
	properties: CohortGroup;
}

export interface CohortGroup {
	type: "AND" | "OR";
	values: (CohortGroup | CohortCondition)[];
}

/** A condition in a cohort: a person property, another cohort, or what the person did. */
export type CohortCondition =
	| {
			type: "person";
			key: string;
			operator?: Operator | null;
			value?: unknown;
			negation?: boolean | null;
	  }
	| {
			type: "cohort";
			key: "id";
			value: number;
			operator?: "in" | "not_in" | null;
			negation?: boolean | null;
	  }
	| BehaviouralCondition;

/** What a behavioural condition asks of the person's events, PostHog's `BehavioralPropertyType`. */
export const BEHAVIOURS = [
	"performed_event",
	"performed_event_multiple",
	"performed_event_first_time",
	"performed_event_sequence",
	"performed_event_regularly",
	"stopped_performing_event",
	"restarted_performing_event",
] as const;

export type Behaviour = (typeof BEHAVIOURS)[number];

/** A behavioural condition's periods. PostHog also takes `minute`, which its dates read as a month. */
export const INTERVALS = ["hour", "day", "week", "month", "year"] as const;

export type Interval = (typeof INTERVALS)[number];

/**
 * A condition on what the person did, in PostHog's names and fields
 * (`posthog/hogql_queries/hogql_cohort_query.py`). Worked out from events,
 * so in questions, not in flags (FLAGS.md §5).
 */
export interface BehaviouralCondition {
	type: "behavioral";
	/** The event; or, with `event_type: "actions"`, the action's id, as PostHog's. */
	key: string | number;
	value: Behaviour;
	/** `actions`: `key` is an action's id (`/v0/actions`). */
	event_type?: "events" | "actions";
	negation?: boolean | null;
	/** The window, `time_value` `time_interval`s back from now, or `explicit_datetime` on. */
	time_value?: number | null;
	time_interval?: Interval | null;
	explicit_datetime?: string | null;
	explicit_datetime_to?: string | null;
	/** How many times: `performed_event_multiple`, and a period's for `performed_event_regularly`. */
	operator?: "gt" | "gte" | "lt" | "lte" | "exact" | null;
	operator_value?: number | null;
	/** The event after, for a sequence; or an action's id, by `seq_event_type`. */
	seq_event?: string | number | null;
	seq_event_type?: "events" | "actions" | null;
	/** A sequence's second event within this of the first; the recent window, for stopped and restarted. */
	seq_time_value?: number | null;
	seq_time_interval?: Interval | null;
	/** Regularly: in at least `min_periods` of the last `total_periods`. */
	min_periods?: number | null;
	total_periods?: number | null;
	/** The event's properties, as a question's event filters: each must hold. */
	event_filters?: Record<string, unknown>[] | null;
	/**
	 * The actions `key` and `seq_event` name, filled in where the cohort is read
	 * (`withActions`): never sent, never kept.
	 */
	action?: NamedAction;
	seq_action?: NamedAction;
}

/** An action as a cohort's condition reads it: its steps (`actions.ts`). */
export interface NamedAction {
	id: number;
	steps: ActionStepFields[];
}

interface RuleBase {
	/** A UUID the server assigns, which identifies the rule wherever it moves. */
	id: string;
	targeting: { properties: Predicate[] };
	description?: string;
	/** Opaque to evaluation. */
	metadata?: Record<string, unknown>;
}

/** How a randomized rule assigns people. */
interface Assignment {
	rollout_percentage: number;
	/** Whether a person outside the rollout goes on to the next rule or gets the default. */
	on_rollout_miss: "continue" | "return_default";
	assignment_algorithm: "sha1_60_v1";
	/** What the hash is keyed by, which the server assigns and never sends to SDKs. */
	seed: string;
	assign_by?: "person";
}

export interface TargetedRelease extends RuleBase {
	rule_type: "targeted_release";
	value: FlagValue;
}

export interface PercentageRollout extends RuleBase, Assignment {
	rule_type: "percentage_rollout";
	value: FlagValue;
}

export interface Variant {
	/** Letters, digits, `_` and `-`: what the experiment's results are grouped by. */
	key: string;
	/** A percentage of the people the rule enrolls; the weights add up to exactly 100. */
	weight: number;
	value: FlagValue;
}

export interface Holdout {
	id: number;
	/** Shared by every rule with the holdout's id, so they hold out the same people. */
	seed: string;
	exclusion_percentage: number;
}

export interface Experiment extends RuleBase, Assignment {
	rule_type: "experiment";
	experiment_id: number;
	/** A paused experiment gives everyone it targets the default. */
	paused: boolean;
	variants: Variant[];
	holdout?: Holdout;
}

export type Rule = TargetedRelease | PercentageRollout | Experiment;

export type RuleType = Rule["rule_type"];

/** A flag's `filters`: its rules, tried in order, and what it gives when none decides. */
export interface Config {
	version: 2;
	return_type: ReturnType;
	/** Null leaves the answer to the SDK caller's own default. */
	default_value: FlagValue | null;
	rules: Rule[];
	/**
	 * A group flag's group type, by index (0 to 4): it assigns groups of that
	 * type, by the key the request names, rather than people.
	 */
	aggregation_group_type_index?: number;
}

export interface FlagDefinition {
	id: number;
	key: string;
	filters: Config;
	active: boolean;
	deleted?: boolean;
	version?: number | null;
	/** `all`, `client` or `server`; absent is `all`. */
	evaluation_runtime?: string | null;
	evaluation_contexts?: string[] | null;
}

/** The rule that decided a result: where it stood when it did. */
export interface DecidingRule {
	id: string;
	rule_type: RuleType;
	index: number;
}

/**
 * Why evaluation failed. The first three are the contract's; the last two
 * are the service's, when the person's or the group's stored properties
 * could not be read.
 */
export type EvaluationError =
	| "missing_context"
	| "invalid_property"
	| "invalid_regex"
	| "person_unavailable"
	| "group_unavailable";

/** What evaluating one flag for one person came to: the contract's reason codes. */
export type Outcome =
	| { reason: "targeting_match"; value: FlagValue; rule: DecidingRule }
	| {
			reason: "experiment_split";
			value: FlagValue;
			rule: DecidingRule;
			experiment_id: number;
			variant_key: string;
			/**
			 * Plovent's (API.md §5.59): a bandit's weights version the person was
			 * split by, the one current when their distinct id was made.
			 */
			weights_version?: number;
			/**
			 * Plovent's (API.md §5.59's contextual): how a bandit's contextual
			 * policy decided it, its version, allocation, propensity and context,
			 * which the exposure logs; absent for anyone it neither scores nor logs.
			 */
			policy?: PolicyOutcome;
	  }
	| {
			reason: "rollout_miss";
			value: FlagValue | null;
			rule: DecidingRule;
			/** For an experiment's rule. */
			experiment_id?: number;
	  }
	| {
			reason: "experiment_paused";
			value: FlagValue | null;
			rule: DecidingRule;
			experiment_id: number;
	  }
	| {
			reason: "holdout";
			value: FlagValue | null;
			rule: DecidingRule;
			experiment_id: number;
			holdout_id: number;
	  }
	/**
	 * Plovent's (API.md §5.46): a running experiment's control, given without a
	 * split to a cookieless visitor where the experiment holds them out
	 * (`cookieless: "control"`), and to one carried from a cookieless visit
	 * while it ran. Not counted: no exposure.
	 */
	| {
			reason: "cookieless_control";
			value: FlagValue;
			rule: DecidingRule;
			experiment_id: number;
			variant_key: string;
	  }
	/**
	 * Plovent's (API.md §5.46): an experiment's control, given without a split
	 * to a bot, by what its request says for certain (`Subject.bot`). Not
	 * counted: no exposure.
	 */
	| {
			reason: "bot_control";
			value: FlagValue;
			rule: DecidingRule;
			experiment_id: number;
			variant_key: string;
	  }
	/**
	 * Plovent's (API.md §5.45): an experiment's control, given without a split
	 * to one whose split would give a variant its guardrails cut. Not counted:
	 * no exposure, so the cut variant keeps those exposed to it before, and no
	 * other variant gains anyone.
	 */
	| {
			reason: "arm_cut";
			value: FlagValue;
			rule: DecidingRule;
			experiment_id: number;
			/** The control's key, which is what is shown. */
			variant_key: string;
			/** The variant cut, whose share it was. */
			cut: string;
	  }
	/**
	 * Plovent's (API.md §5.55): an experiment's control, given without a split
	 * to one the project's global holdout holds out, where the rule would have
	 * split them, or shown them the variant it shipped in the round now
	 * running. Not counted: no exposure.
	 */
	| {
			reason: "global_holdout";
			value: FlagValue;
			rule: DecidingRule;
			experiment_id: number;
			/** The control's key, which is what is shown. */
			variant_key: string;
			/** The holdout's round. */
			round: number;
	  }
	/**
	 * Plovent's (API.md §5.62): a router's route decided, its holdout's
	 * control or its routed variant. Counted, both: an exposure of the router.
	 */
	| {
			reason: "router";
			value: FlagValue;
			rule: DecidingRule;
			experiment_id: number;
			variant_key: string;
			/** The route's key. */
			route: string;
			/** Held out of the router, shown the control. */
			held: boolean;
			/** The holdout that held them, where it did. */
			holdout_id?: number;
	  }
	/**
	 * Plovent's (API.md §5.62): a slot experiment's control, given without a
	 * split to one a router decides the slot for. Not counted: no exposure.
	 */
	| {
			reason: "routed";
			value: FlagValue;
			rule: DecidingRule;
			experiment_id: number;
			/** The control's key, which is what the experiment shows. */
			variant_key: string;
			/** The router's flag. */
			router: string;
	  }
	/**
	 * Plovent's (API.md §5.62): a router's request tagged by an ad that landed
	 * off every page it routes. No route decides: the default, no exposure.
	 */
	| { reason: "url_expanded"; value: FlagValue | null }
	| { reason: "no_rule_match"; value: FlagValue | null }
	/** A group flag whose group the request does not name: the SDK caller's default. */
	| { reason: "missing_group_key" }
	| { reason: "error"; error: EvaluationError }
	/**
	 * A flag or cohort this one depends on is unknown, in a cycle, or failed:
	 * the flag's key, or `cohort:` and the cohort's id.
	 */
	| { reason: "dependency_error"; dependency: string };

export type ReasonCode = Outcome["reason"];

/** A flag's outcome, and what a response says beside it. */
export interface FlagResult {
	key: string;
	id: number;
	version: number;
	/** Whether some rule is an experiment. */
	has_experiment: boolean;
	outcome: Outcome;
}

/** Who is asking, as the request and the stores describe them. */
export interface Subject {
	distinctId: string;
	/** The person's properties (`mergePersonProperties`); null when they could not be read. */
	personProperties: Record<string, unknown> | null;
	/** Whether a property missing from `personProperties` is known to be missing. */
	complete: boolean;
	/**
	 * The ids of the static cohorts the person was added to; absent or null
	 * when not known, which fails a flag that asks.
	 */
	staticCohorts?: readonly number[] | null;
	/** The groups the request names: each group type's key, as sent. */
	groups?: Readonly<Record<string, unknown>>;
	/** Each named group's properties, by group type, and whether they are all of them. */
	groupProperties?: Readonly<Record<string, GroupProperties>>;
	/**
	 * The person's tallies of their events, by key, each its incarnations
	 * newest first (`behaviour.ts`): empty for
	 * nobody stored; absent or null when not known, which fails a flag whose
	 * cohort asks what the person did.
	 */
	tallies?: Readonly<Record<string, readonly TallyState[]>> | null;
	/**
	 * A cookieless visitor (API.md §5.46): asked for posthog-js's sentinel,
	 * evaluated as the day's hash. A running experiment holding cookieless
	 * visitors out gives them its control.
	 */
	cookieless?: boolean;
	/**
	 * What a person's rules hash in place of their distinct id: the daily hash
	 * of the cookieless visit they were carried from, so that saying yes moves
	 * no bucket. Never a group flag's.
	 */
	hashKey?: string;
	/** The experiments that held them in their control when they were carried, by id. */
	held?: readonly number[];
	/**
	 * A bot, by what its request says for certain: a user agent that names a
	 * crawler, an AI agent's fetcher, an automated browser or an HTTP library,
	 * or Cloudflare's verified bot (API.md §5.46). Every experiment gives it
	 * its control, unsplit, as it gives any visitor it cannot tell apart; a
	 * release decides for it as for anyone.
	 */
	bot?: boolean;
	/**
	 * The request's own properties, each `$request.<name>` (`request.ts`):
	 * all it has, so one missing is missing. Never kept, and never read from
	 * the stored person.
	 */
	request?: Readonly<Record<string, unknown>>;
	/**
	 * A visit whose experiment variants are kept for it (API.md §5.46,
	 * `visits`): a cookieless visitor where the project keeps them
	 * (`consent_visit_countries`), whose client keeps them; or a person
	 * carried from such a visit. Absent for anyone else, whom an experiment
	 * keeping visits holds in its control while cookieless.
	 */
	visit?: SubjectVisit;
	/**
	 * The routes a cookieless visit carries in the site's own links (API.md
	 * §5.62, a router's `cookieless: "links"`): by each router's id, the
	 * route that decided it and what it showed (`route.token`, a token as a
	 * visit keeps one), from the page address's `plv_rt`. Drawn, and the
	 * draw carried, for a cookieless visitor whose client carries them; a
	 * person carried from such a visit keeps what it carried. Absent for
	 * anyone else, whom such a router holds in its control while cookieless.
	 */
	links?: SubjectVisit;
}

/**
 * What a visit kept of its experiments (API.md §5.46, `visits`), each by the
 * id its rule carries: the variant key it was shown, `~h` for its holdout,
 * `~m` for outside its rollout.
 */
export type VisitKept = Readonly<Record<string, string>>;

/** The token a visit keeps for an experiment's holdout. */
export const VISIT_HOLDOUT = "~h";
/** The token a visit keeps for an experiment's rollout missed. */
export const VISIT_MISS = "~m";

/** A visit's kept variants, and whether what it has not kept yet is drawn for it now. */
export interface SubjectVisit {
	kept: VisitKept;
	/**
	 * Whether an experiment keeping visits that the visit has not kept yet is
	 * drawn at random, and kept: a cookieless visitor's. A person carried from
	 * a visit keeps what it kept, and is split as the carry says for the rest.
	 */
	draw: boolean;
}

/** A running experiment's treatment of cookieless visitors, as evaluation reads it. */
export interface CookielessTreatmentOf {
	/**
	 * `control`: given its control, uncounted; `visit_days`: split by their
	 * daily hash; `visits`: drawn at random and kept for the visit where the
	 * project keeps visits (`consent_visit_countries`), else its control;
	 * `links`, a router's: drawn at random and carried in the site's own
	 * links (`Subject.links`) where the visitor's client carries them, else
	 * its control.
	 */
	mode: "control" | "visit_days" | "visits" | "links";
	/** The variant key its control is. */
	control: string;
	/**
	 * The variants its guardrails cut (API.md §5.45): whoever its split would
	 * give one is shown the control instead, unsplit (`arm_cut`). Absent for none.
	 */
	cut?: string[];
}

/** A group's properties as evaluation reads them; null when they could not be read. */
export interface GroupProperties {
	properties: Record<string, unknown> | null;
	/** Whether a property missing is known to be missing: the stored group was read. */
	complete: boolean;
}

export interface EvaluationContext {
	/** The project's IANA time zone, for dates without an offset. */
	timezone: string;
	now: number;
	/** PostHog's `property_matching_version: 2`; false keeps its legacy truthiness. */
	explicitExactMatching: boolean;
	/** The project's cohorts, which cohort predicates name. */
	cohorts?: readonly CohortDefinition[];
	/** The project's group types, by index: `{"0": "company"}`. */
	groupTypes?: Readonly<Record<string, string>>;
	/** The project's tallies, by key: which are ready, and their incarnations. */
	tallies?: ReadonlyMap<string, { since: number; ready: boolean }>;
	/**
	 * The zone behavioural conditions are answered in, the one those tallies
	 * count days in: `timezone` unless it changed and they are not seeded in it
	 * yet.
	 */
	tallyZone?: string;
	/** The day weeks start on, for a relative date that names a week's start. */
	weekStart?: WeekStart;
	/**
	 * The running experiments' treatment of cookieless visitors, by the id
	 * their rule carries (API.md §5.46). An experiment not here, a draft or
	 * one ended, splits everyone.
	 */
	cookielessExperiments?: Readonly<Record<string, CookielessTreatmentOf>>;
	/**
	 * The variants still cut of each experiment ended unshipped, by the id
	 * its rule carries (`endedCuts`, API.md §5.45): shown the control as a
	 * running one's cut variants are (`arm_cut`).
	 */
	endedCuts?: Readonly<Record<string, readonly string[]>>;
	/**
	 * The project's global holdout, while it runs (`globalHoldoutFor`, API.md
	 * §5.55): whom its round holds out are shown every experiment's control.
	 */
	globalHoldout?: GlobalHoldoutOf;
	/**
	 * The bandits' weights versions, by the id their rule carries (API.md
	 * §5.59): a person is split by the version current when their distinct id
	 * was made (`bandit.ts`), not by the rule's weights, which are the newest.
	 */
	bandits?: Readonly<Record<string, BanditScheduleOf>>;
}

/** What evaluation reads of the project's global holdout (`globalholdout.ts`). */
export interface GlobalHoldoutOf {
	round: number;
	salt: string;
	/** Percent held out. */
	size: number;
	/** Experiments, by the id their rule carries, shipped before the round started: everyone's. */
	released?: readonly number[];
	/** Each held experiment's control, by the id its rule carries, where the deployment keeps it. */
	controls?: Readonly<Record<string, string>>;
}
