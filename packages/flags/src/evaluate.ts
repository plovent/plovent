/**
 * A project's flags for one person, as Rules v2 evaluates them (FLAGS.md §4):
 * - `evaluateRules` walks one flag's rules in order, as PostHog's
 *   `rust/feature-flags/src/flags/evaluate_v2.rs` does, held to the
 *   contract's person boolean corpus by `corpus.test.ts`. Experiments and
 *   holdouts follow the contract's written rules, which PostHog has no
 *   corpus or evaluator for yet;
 * - `evaluateFlags` picks the flags a request is answered with, and
 *   evaluates each after the flags it depends on.
 */

import { Zone } from "@plovent/query";
import { splitTimeOf, versionIndexFor } from "./bandit.ts";
import { type CohortContext, type CohortFailure, inCohort } from "./cohorts.ts";
import { dependenciesOf, hasExperiment } from "./config.ts";
import { choosePolicy, clipped, drawSeed, type PolicyScoring, policyFor } from "./contextual.ts";
import { hash01, inRollout, selectVariant, truncated } from "./hash.ts";
import { holdoutCohort } from "./holdoutbucket.ts";
import { type MatchContext, type MatchError, matchProperty } from "./properties.ts";
import { pattern } from "./regex.ts";
import { isRequestKey } from "./request.ts";
import { isRouterConfig, isRouterRule, routerSlotOf, urlExpanded } from "./routers.ts";
import { VISIT_HOLDOUT, VISIT_MISS } from "./types.ts";
import type {
	CohortPredicate,
	Config,
	DecidingRule,
	EvaluationContext,
	Experiment,
	FlagDefinition,
	FlagPredicate,
	FlagResult,
	FlagValue,
	GroupPredicate,
	GroupProperties,
	Outcome,
	PersonPredicate,
	Rule,
	Subject,
} from "./types.ts";

/** `sha1_60_v1`, or a stand-in for tests that need a given hash. */
export type Hasher = (prefix: string, identifier: string, salt: string) => Promise<number>;

/** A flag's value as another flag's `flag_evaluates_to` reads it; null for a flag that failed. */
export type DependencyValue = FlagValue | null;

export interface RuleContext {
	/** Whom the rules assign: the person's distinct id, or a group flag's group key. */
	identifier: string;
	/** The person's properties; null when they could not be read. */
	properties: Readonly<Record<string, unknown>> | null;
	/** Whether a property missing from `properties` is known to be missing. */
	complete: boolean;
	matching: MatchContext;
	/**
	 * The value of a flag this one depends on: undefined for a flag that is
	 * not there, null for one that failed or is in a cycle.
	 */
	dependency?: (key: string) => DependencyValue | undefined;
	/** Whether the person is in a cohort, or why that cannot be worked out. */
	cohort?: (id: number) => boolean | CohortFailure;
	/** A group flag's own group type, which a group predicate naming none reads. */
	aggregation?: number;
	/**
	 * The properties of the group the request names for a group type, by the
	 * type's index; `unknown_type` when no group type has the index.
	 */
	groupAt?: (index: number) => GroupProperties | "unknown_type";
	/**
	 * The variant key a running experiment gives this person without a split,
	 * its control, where it holds them out as cookieless or carried from a
	 * cookieless visit (API.md §5.46); null where it splits them.
	 */
	controlFor?: (experimentId: number) => string | null;
	/**
	 * A bot (`Subject.bot`): an experiment rule its targeting reaches gives it
	 * the experiment's control, unsplit, whomever the rule assigns.
	 */
	bot?: boolean;
	/** The variant key a running experiment names its control, where it is known; null elsewhere. */
	baselineFor?: (experimentId: number) => string | null;
	/**
	 * The variants a running experiment's guardrails cut (API.md §5.45): one
	 * its split gives is shown the control instead, unsplit (`arm_cut`).
	 */
	cutFor?: (experimentId: number) => readonly string[] | undefined;
	/**
	 * The request's own properties, `$request.*` (`request.ts`): all there
	 * are, so one missing is missing. A person predicate naming one reads it
	 * here, never the person's.
	 */
	request?: Readonly<Record<string, unknown>>;
	/**
	 * Where the project's global holdout holds this person out (API.md §5.55):
	 * an experiment rule that would split them shows them its control instead
	 * (`global_holdout`), unless its experiment shipped before the round.
	 */
	globalHoldout?: {
		round: number;
		/** Whether it holds the experiment whose rule carries this id. */
		holds: (experimentId: number) => boolean;
		/** That experiment's control, where the deployment keeps it. */
		controlOf: (experimentId: number) => string | undefined;
	};
	/**
	 * A bandit's split for this person (API.md §5.59): the weights of the
	 * version current when their distinct id was made, in the rule's order,
	 * and its number; undefined for an experiment that is no bandit.
	 */
	banditFor?: (experimentId: number) => { version: number; weights: readonly number[] } | undefined;
	/**
	 * How a bandit's contextual policy finds this person (API.md §5.59's
	 * contextual, `contextual.ts`): scored by its version's arms, logged on
	 * the plain bandit's split, or undefined where it neither scores nor logs.
	 */
	policyFor?: (experimentId: number, keys: readonly string[]) => PolicyScoring | undefined;
	/**
	 * The router's flag that decided a slot for this person (API.md §5.62):
	 * that slot's experiment shows them its control, unsplit (`routed`).
	 */
	routedSlot?: (slot: string) => string | undefined;
	/**
	 * A visit keeping its experiments' variants (API.md §5.46, `visits`): for
	 * an experiment it keeps, what it kept of it, the random identifier the
	 * experiment is drawn by where it kept nothing (absent: split as the
	 * person is), and where to keep what decided it. Undefined elsewhere.
	 */
	visitFor?: (experimentId: number) => VisitTurn | undefined;
	/**
	 * The route a cookieless visit carries in the site's own links for a
	 * router (API.md §5.62, `cookieless: "links"`): what it carried of the
	 * router, the random identifier the router is drawn by where it carried
	 * nothing, and where to carry what decided it. Undefined elsewhere.
	 */
	linksFor?: (experimentId: number) => LinkTurn | undefined;
}

/** One router's turn in a visit that carries its routes in links (`RuleContext.linksFor`). */
export interface LinkTurn {
	/** The route it carried, and what that route showed: a variant key, `~h` or `~m`. */
	kept: { route: string; token: string } | undefined;
	/** A random identifier to draw the router by, where it carried nothing; never anyone's id. */
	draw: string | undefined;
	/** Carries the route that decided it, and what it showed. */
	keep: (route: string, token: string) => void;
}

/** A router's route as a link carries it: `route.token` (a route key has no `.`). */
export function linkTokenOf(route: string, token: string): string {
	return `${route}.${token}`;
}

/** The route and token a link carries for a router, undefined for anything else. */
export function readLinkToken(value: string): { route: string; token: string } | undefined {
	const dot = value.indexOf(".");
	if (dot <= 0 || dot === value.length - 1) return undefined;
	const route = value.slice(0, dot);
	if (!/^[A-Za-z0-9_-]+$/u.test(route)) return undefined;
	return { route, token: value.slice(dot + 1) };
}

/** One experiment's turn in a visit that keeps its variants (`RuleContext.visitFor`). */
export interface VisitTurn {
	/** What the visit kept of it: a variant key, `~h` or `~m` (`VisitKept`). */
	kept: string | undefined;
	/** A random identifier to draw it by, where the visit kept nothing; never anyone's id. */
	draw: string | undefined;
	/** Keeps what decided it for the visit. */
	keep: (token: string) => void;
}

/**
 * What a visit kept of an experiment, shown again (API.md §5.46, `visits`):
 * its holdout, outside its rollout (or on to the next rule, where it says
 * so), or the variant it was shown, unless its guardrails cut that since,
 * which shows the control unsplit as a split would (`arm_cut`). Undefined
 * for what the rule no longer has, a variant removed or a holdout gone,
 * which is drawn again.
 */
function replayVisit(
	rule: Experiment,
	decided: DecidingRule,
	context: RuleContext,
	token: string,
	fallback: FlagValue | null,
): Outcome | "continue" | undefined {
	if (token === VISIT_MISS) {
		if (rule.on_rollout_miss === "continue") return "continue";
		return {
			reason: "rollout_miss",
			value: fallback,
			rule: decided,
			experiment_id: rule.experiment_id,
		};
	}
	if (token === VISIT_HOLDOUT) {
		return rule.holdout
			? {
					reason: "holdout",
					value: fallback,
					rule: decided,
					experiment_id: rule.experiment_id,
					holdout_id: rule.holdout.id,
				}
			: undefined;
	}
	const variant = rule.variants.find((one) => one.key === token);
	if (!variant) return undefined;
	if (context.cutFor?.(rule.experiment_id)?.includes(variant.key)) {
		const control = botVariant(rule, context);
		if (control && control.key !== variant.key) {
			return {
				reason: "arm_cut",
				value: control.value,
				rule: decided,
				experiment_id: rule.experiment_id,
				variant_key: control.key,
				cut: variant.key,
			};
		}
	}
	return {
		reason: "experiment_split",
		value: variant.value,
		rule: decided,
		experiment_id: rule.experiment_id,
		variant_key: variant.key,
	};
}

/**
 * What a router's route carried in a visit's links showed, shown again
 * (API.md §5.62, `cookieless: "links"`): its holdout's control, counted as
 * held; outside its rollout (or on to the next route, where it says so); or
 * the routed variant it showed. Undefined for what the route no longer has,
 * which is drawn again where the route holds.
 */
function replayRoute(
	rule: Experiment,
	decided: DecidingRule,
	context: RuleContext,
	route: string,
	token: string,
	fallback: FlagValue | null,
): Outcome | "continue" | undefined {
	if (token === VISIT_MISS) {
		if (rule.on_rollout_miss === "continue") return "continue";
		return {
			reason: "rollout_miss",
			value: fallback,
			rule: decided,
			experiment_id: rule.experiment_id,
		};
	}
	const control = botVariant(rule, context);
	if (!control) return undefined;
	if (token === VISIT_HOLDOUT) {
		return rule.holdout
			? {
					reason: "router",
					value: control.value,
					rule: decided,
					experiment_id: rule.experiment_id,
					variant_key: control.key,
					route,
					held: true,
					holdout_id: rule.holdout.id,
				}
			: undefined;
	}
	const variant = rule.variants.find(
		(one) => one.key === token && one.key !== control.key && one.weight > 0,
	);
	if (!variant) return undefined;
	return {
		reason: "router",
		value: variant.value,
		rule: decided,
		experiment_id: rule.experiment_id,
		variant_key: variant.key,
		route,
		held: false,
	};
}

/** What a router's links carry of its outcome: the variant routed, its holdout or its rollout missed. */
function routeTokenOf(outcome: Outcome): string | undefined {
	if (outcome.reason === "router") return outcome.held ? VISIT_HOLDOUT : outcome.variant_key;
	if (outcome.reason === "rollout_miss") return VISIT_MISS;
	return undefined;
}

/** A router's route's key, as its rule's metadata names it. */
const routeKeyOf = (rule: Experiment): string =>
	typeof rule.metadata?.route === "string" ? rule.metadata.route : "";

/** What a visit keeps of an experiment's outcome: its variant, its holdout or its rollout missed. */
function visitTokenOf(outcome: Outcome): string | undefined {
	switch (outcome.reason) {
		case "experiment_split":
			return outcome.variant_key;
		case "arm_cut":
			return outcome.cut;
		case "holdout":
			return VISIT_HOLDOUT;
		case "rollout_miss":
			return VISIT_MISS;
		default:
			return undefined;
	}
}

/**
 * The variants a rule splits a person between: a bandit's at the version
 * they are split by, where its keys are the rule's; else the rule's own.
 */
function splitOf(rule: Experiment, context: RuleContext) {
	const bandit = context.banditFor?.(rule.experiment_id);
	if (!bandit || bandit.weights.length !== rule.variants.length) {
		return { variants: rule.variants, version: undefined };
	}
	return {
		variants: rule.variants.map((one, i) => ({ ...one, weight: bandit.weights[i] as number })),
		version: bandit.version,
	};
}

/**
 * The variant an experiment's rule gives a bot: its baseline where the
 * experiment names one, else the variant keyed `control`, else the first,
 * as `baselineKeyOf` picks for an experiment that names none.
 */
function botVariant(rule: Experiment, context: RuleContext) {
	const baseline = context.baselineFor?.(rule.experiment_id) ?? null;
	return (
		(baseline === null ? undefined : rule.variants.find((one) => one.key === baseline)) ??
		rule.variants.find((one) => one.key === "control") ??
		rule.variants[0]
	);
}

type Failure = Extract<Outcome, { reason: "error" | "dependency_error" }>;

/** A person's or a group's property, compared; `properties` null when they could not be read. */
function compare(
	predicate: PersonPredicate | GroupPredicate,
	properties: Readonly<Record<string, unknown>> | null,
	complete: boolean,
	context: RuleContext,
): boolean | Failure {
	const error = (kind: MatchError): Failure => ({ reason: "error", error: kind });
	if (properties === null) return error("missing_context");
	const operator = predicate.operator ?? "exact";
	// Rules v2 refuses a pattern that does not compile wherever it is reached.
	if (
		(operator === "regex" || operator === "not_regex") &&
		(typeof predicate.value !== "string" || pattern(predicate.value) === null)
	) {
		return error("invalid_regex");
	}
	const matched = matchProperty(predicate, properties, !complete, context.matching);
	return typeof matched === "string" ? error(matched) : matched;
}

/**
 * A person's property; or, named `$request.*`, the request's, from its own
 * map alone: never the stored person's, whatever they hold, and known
 * missing where the request has none.
 */
const person = (predicate: PersonPredicate, context: RuleContext) =>
	isRequestKey(predicate.key)
		? compare(predicate, context.request ?? {}, true, context)
		: compare(predicate, context.properties, context.complete, context);

/**
 * A group's property, as PostHog's mixed targeting reads one
 * (`filter_needs_partial_props`): the group of the predicate's own type, or
 * of the flag's when it names none.
 * - Naming no type in a person flag, it reads no group: nothing is known of
 *   one, so a property is missing.
 * - A type no index names yet fails: the request may name the group under
 *   a type this copy of the definitions does not know.
 */
function group(predicate: GroupPredicate, context: RuleContext): boolean | Failure {
	const index = predicate.group_type_index ?? context.aggregation ?? null;
	if (index === null) return compare(predicate, {}, true, context);
	const found = context.groupAt?.(index) ?? "unknown_type";
	if (found === "unknown_type") return { reason: "error", error: "missing_context" };
	return compare(predicate, found.properties, found.complete, context);
}

/** `flag_evaluates_to`: `true` for any value but false and none, `false` for those, or the value. */
function dependency(predicate: FlagPredicate, context: RuleContext): boolean | Failure {
	const value = context.dependency?.(predicate.key);
	if (value === undefined || value === null) {
		return { reason: "dependency_error", dependency: predicate.key };
	}
	if (predicate.value === true) return value !== false;
	if (predicate.value === false) return value === false;
	return value === predicate.value;
}

/**
 * `in` a cohort, or `not_in` it. Membership reads every property the person
 * has, so it needs them all: with some unknown, a condition's `negation`
 * would count a missing one as a match. PostHog refuses the same.
 */
function cohort(predicate: CohortPredicate, context: RuleContext): boolean | Failure {
	if (context.properties === null || !context.complete) {
		return { reason: "error", error: "missing_context" };
	}
	const member = context.cohort?.(predicate.value) ?? "missing";
	if (member === "unknown_membership" || member === "behavioural" || member === "unready") {
		return { reason: "error", error: "missing_context" };
	}
	if (typeof member === "string") {
		return { reason: "dependency_error", dependency: `cohort:${predicate.value}` };
	}
	return predicate.operator === "not_in" ? !member : member;
}

/** Whether every predicate holds, in order, stopping at the first that does not or fails. */
function targets(rule: Rule, context: RuleContext): boolean | Failure {
	for (const predicate of rule.targeting.properties) {
		const matched =
			predicate.type === "flag"
				? dependency(predicate, context)
				: predicate.type === "cohort"
					? cohort(predicate, context)
					: predicate.type === "group"
						? group(predicate, context)
						: person(predicate, context);
		if (typeof matched !== "boolean") return matched;
		if (matched === (predicate.negation ?? false)) return false;
	}
	return true;
}

const sha1: Hasher = (prefix, identifier, salt) => hash01(prefix, identifier, salt);

/**
 * A router's route, once its conditions hold (API.md §5.62): of those its
 * rollout enrols, one the global holdout holds out is shown the control
 * uncounted, as for any experiment; then its own holdout, drawn by the
 * holdout's seed every route shares, is shown the control and counted
 * (`held`), and the rest its routed variant, split by the route's seed
 * where it has more than one. `continue` and `miss` for a rollout's miss.
 */
async function routeOf(
	rule: Experiment,
	decided: DecidingRule,
	context: RuleContext,
	assignable: boolean,
	hashOf: (prefix: string, salt: string) => Promise<number>,
): Promise<Outcome | "continue" | "miss"> {
	const prefix = `${rule.seed}.`;
	const included =
		assignable && (await inRollout(rule.rollout_percentage, () => hashOf(prefix, "")));
	if (!included) return rule.on_rollout_miss === "continue" ? "continue" : "miss";
	const route = typeof rule.metadata?.route === "string" ? rule.metadata.route : "";
	const control = botVariant(rule, context);
	if (!control) return "miss";
	const held = context.globalHoldout;
	if (held?.holds(rule.experiment_id)) {
		return {
			reason: "global_holdout",
			value: control.value,
			rule: decided,
			experiment_id: rule.experiment_id,
			variant_key: control.key,
			round: held.round,
		};
	}
	const holdout = rule.holdout;
	if (holdout && (await inRollout(holdout.exclusion_percentage, () => hashOf(holdout.seed, "")))) {
		return {
			reason: "router",
			value: control.value,
			rule: decided,
			experiment_id: rule.experiment_id,
			variant_key: control.key,
			route,
			held: true,
			holdout_id: holdout.id,
		};
	}
	const routed = rule.variants.filter(
		(variant) => variant.key !== control.key && variant.weight > 0,
	);
	if (routed.length === 0) return "miss";
	const variant =
		routed.length === 1
			? (routed[0] as (typeof routed)[number])
			: selectVariant(await hashOf(prefix, "variant"), routed);
	return {
		reason: "router",
		value: variant.value,
		rule: decided,
		experiment_id: rule.experiment_id,
		variant_key: variant.key,
		route,
		held: false,
	};
}

/** Whether a router's outcome decides its slot for the person: a route held, whatever it showed them. */
const claimsSlot = (outcome: Outcome): boolean =>
	outcome.reason === "router" ||
	outcome.reason === "global_holdout" ||
	outcome.reason === "cookieless_control" ||
	outcome.reason === "bot_control";

/**
 * One flag's rules for one person. `hash` stands in for `sha1_60_v1` only in
 * the corpus's white-box cases; it is not a way to choose an assignment.
 */
export async function evaluateRules(
	config: Config,
	context: RuleContext,
	hash: Hasher = sha1,
): Promise<Outcome> {
	const subject = truncated(context.identifier);
	const hashes = new Map<string, Promise<number>>();
	const hashOf = (prefix: string, salt: string) => {
		const key = `${prefix}\u0000${salt}`;
		let hashed = hashes.get(key);
		if (hashed === undefined) {
			hashed = hash(prefix, subject, salt);
			hashes.set(key, hashed);
		}
		return hashed;
	};
	const fallback = config.default_value;
	// A router's request tagged by an ad, landing off every page it routes: no route decides (§5.62).
	if (isRouterConfig(config) && urlExpanded(config, context.request ?? {})) {
		return { reason: "url_expanded", value: fallback };
	}
	// A route a cookieless visit carries in the site's own links (§5.62, `cookieless: "links"`):
	// shown again on the visit's later pages, whose own request no longer names the ad, while the
	// route is the router's and runs; a bot is decided as anyone it cannot tell apart is.
	if (isRouterConfig(config) && context.linksFor && !context.bot) {
		for (const [index, rule] of config.rules.entries()) {
			if (rule.rule_type !== "experiment" || !isRouterRule(rule) || rule.paused) continue;
			const link = context.linksFor(rule.experiment_id);
			const route = routeKeyOf(rule);
			if (!link?.kept || link.kept.route !== route) continue;
			const decided: DecidingRule = { id: rule.id, rule_type: rule.rule_type, index };
			const replayed = replayRoute(rule, decided, context, route, link.kept.token, fallback);
			if (replayed === undefined || replayed === "continue") break;
			link.keep(route, link.kept.token);
			return replayed;
		}
	}

	for (const [index, rule] of config.rules.entries()) {
		const targeted = targets(rule, context);
		if (targeted === false) continue;
		if (targeted !== true) return targeted;
		const decided: DecidingRule = { id: rule.id, rule_type: rule.rule_type, index };
		if (rule.rule_type === "targeted_release") {
			return { reason: "targeting_match", value: rule.value, rule: decided };
		}
		if (rule.rule_type === "experiment" && rule.paused) {
			return {
				reason: "experiment_paused",
				value: fallback,
				rule: decided,
				experiment_id: rule.experiment_id,
			};
		}
		// A router's route holds only those its rollout enrols: one it leaves out, a bot or a
		// cookieless visitor among them, is never its to show the control, nor its slot's to claim,
		// so the slot's own experiment decides them as it would with no router (API.md §5.62).
		// A router carrying its routes in links draws a cookieless visitor at random, never by
		// anyone's id, and carries what decided it (§5.62, `cookieless: "links"`).
		const link =
			rule.rule_type === "experiment" && isRouterRule(rule) && !context.bot
				? context.linksFor?.(rule.experiment_id)
				: undefined;
		const linkDraw = link?.draw === undefined ? undefined : truncated(link.draw);
		const routeHash =
			linkDraw === undefined
				? hashOf
				: (prefix: string, salt: string) => hash(prefix, linkDraw, salt);
		if (rule.rule_type === "experiment" && isRouterRule(rule)) {
			const enrolled =
				(subject !== "" || linkDraw !== undefined) &&
				(await inRollout(rule.rollout_percentage, () => routeHash(`${rule.seed}.`, "")));
			if (!enrolled) {
				link?.keep(routeKeyOf(rule), VISIT_MISS);
				if (rule.on_rollout_miss === "continue") continue;
				return {
					reason: "rollout_miss",
					value: fallback,
					rule: decided,
					experiment_id: rule.experiment_id,
				};
			}
		}
		// A bot gets the experiment's control, unsplit, as a visitor it cannot tell apart does:
		// what a person in that state sees, so no cloaking, and no exposure (API.md §5.46).
		if (rule.rule_type === "experiment" && context.bot) {
			const variant = botVariant(rule, context);
			if (variant) {
				return {
					reason: "bot_control",
					value: variant.value,
					rule: decided,
					experiment_id: rule.experiment_id,
					variant_key: variant.key,
				};
			}
		}
		// A slot a router decided for them: its experiment shows them its control, unsplit, so the
		// router picks the audience and the experiment splits the rest (API.md §5.62).
		if (rule.rule_type === "experiment" && !isRouterRule(rule)) {
			const slot = rule.metadata?.slot;
			const router = typeof slot === "string" ? context.routedSlot?.(slot) : undefined;
			const control = router === undefined ? undefined : botVariant(rule, context);
			if (router !== undefined && control) {
				return {
					reason: "routed",
					value: control.value,
					rule: decided,
					experiment_id: rule.experiment_id,
					variant_key: control.key,
					router,
				};
			}
		}
		// A cookieless visitor the experiment holds out, or one carried from a cookieless visit
		// while it ran, gets its control, unsplit: no exposure (API.md §5.46).
		if (rule.rule_type === "experiment") {
			const control = context.controlFor?.(rule.experiment_id) ?? null;
			const variant =
				control === null
					? undefined
					: (rule.variants.find((one) => one.key === control) ?? rule.variants[0]);
			if (variant) {
				return {
					reason: "cookieless_control",
					value: variant.value,
					rule: decided,
					experiment_id: rule.experiment_id,
					variant_key: variant.key,
				};
			}
		}
		// A visit that keeps this experiment's variants (API.md §5.46, `visits`): what it kept is
		// shown again; what it has not kept yet is drawn at random, never by anyone's id, and kept.
		const visit =
			rule.rule_type === "experiment" && !isRouterRule(rule)
				? context.visitFor?.(rule.experiment_id)
				: undefined;
		if (visit?.kept !== undefined && rule.rule_type === "experiment") {
			const replayed = replayVisit(rule, decided, context, visit.kept, fallback);
			if (replayed === "continue") {
				visit.keep(VISIT_MISS);
				continue;
			}
			if (replayed) {
				visit.keep(visit.kept);
				return replayed;
			}
		}
		const draw = visit?.draw === undefined ? undefined : truncated(visit.draw);
		const ruleHash =
			draw === undefined ? hashOf : (prefix: string, salt: string) => hash(prefix, draw, salt);
		const kept = <T extends Outcome>(outcome: T): T => {
			const token = visit ? visitTokenOf(outcome) : undefined;
			if (visit && token !== undefined) visit.keep(token);
			return outcome;
		};
		// No one to assign: a miss, whatever the percentage.
		const assignable = subject !== "" || draw !== undefined;
		if (rule.rule_type === "experiment" && isRouterRule(rule)) {
			const routed = await routeOf(
				rule,
				decided,
				context,
				assignable || linkDraw !== undefined,
				routeHash,
			);
			if (routed === "continue") continue;
			if (routed === "miss") {
				return {
					reason: "rollout_miss",
					value: fallback,
					rule: decided,
					experiment_id: rule.experiment_id,
				};
			}
			const token = link ? routeTokenOf(routed) : undefined;
			if (link && token !== undefined) link.keep(routeKeyOf(rule), token);
			return routed;
		}
		if (assignable && rule.rule_type === "experiment" && rule.holdout) {
			const { id, seed, exclusion_percentage } = rule.holdout;
			if (await inRollout(exclusion_percentage, () => ruleHash(seed, ""))) {
				return kept({
					reason: "holdout",
					value: fallback,
					rule: decided,
					experiment_id: rule.experiment_id,
					holdout_id: id,
				});
			}
		}
		const prefix = `${rule.seed}.`;
		const included =
			assignable && (await inRollout(rule.rollout_percentage, () => ruleHash(prefix, "")));
		if (!included) {
			if (rule.on_rollout_miss === "continue") {
				visit?.keep(VISIT_MISS);
				continue;
			}
			return rule.rule_type === "experiment"
				? kept({
						reason: "rollout_miss",
						value: fallback,
						rule: decided,
						experiment_id: rule.experiment_id,
					})
				: { reason: "rollout_miss", value: fallback, rule: decided };
		}
		if (rule.rule_type === "percentage_rollout") {
			return { reason: "targeting_match", value: rule.value, rule: decided };
		}
		// One the global holdout holds out: where the rule would split them, its control, unsplit,
		// whatever it shipped in the round; nothing else of the rule changes (API.md §5.55).
		const held = context.globalHoldout;
		if (held?.holds(rule.experiment_id)) {
			const own = held.controlOf(rule.experiment_id);
			const control =
				(own === undefined ? undefined : rule.variants.find((one) => one.key === own)) ??
				botVariant(rule, context);
			if (control) {
				return {
					reason: "global_holdout",
					value: control.value,
					rule: decided,
					experiment_id: rule.experiment_id,
					variant_key: control.key,
					round: held.round,
				};
			}
		}
		// A bandit's contextual policy (§5.59's contextual): one it scores is shown the holdout's
		// control, the uniform slice's arm, or the arm their own seeded draw scores highest.
		const scoring = context.policyFor?.(
			rule.experiment_id,
			rule.variants.map((one) => one.key),
		);
		const control = scoring ? botVariant(rule, context) : undefined;
		if (scoring?.mode === "policy" && control) {
			const chosen = choosePolicy(
				scoring,
				control.key,
				await hashOf(prefix, "variant"),
				drawSeed(rule.experiment_id, scoring.version, subject),
			);
			const shown = rule.variants.find((one) => one.key === chosen.key) ?? control;
			// An arm its guardrails cut since the version was written: the control, unlogged (§5.45).
			if (context.cutFor?.(rule.experiment_id)?.includes(shown.key) && shown.key !== control.key) {
				return {
					reason: "arm_cut",
					value: control.value,
					rule: decided,
					experiment_id: rule.experiment_id,
					variant_key: control.key,
					cut: shown.key,
				};
			}
			return {
				reason: "experiment_split",
				value: shown.value,
				rule: decided,
				experiment_id: rule.experiment_id,
				variant_key: shown.key,
				policy: {
					version: scoring.version,
					allocation: chosen.allocation,
					propensity: chosen.propensity,
					context: scoring.context,
				},
			};
		}
		const split = splitOf(rule, context);
		const variant = selectVariant(await ruleHash(prefix, "variant"), split.variants);
		// A variant its guardrails cut: its share shown the control, unsplit, no one else moved (API.md §5.45).
		if (context.cutFor?.(rule.experiment_id)?.includes(variant.key)) {
			const control = botVariant(rule, context);
			if (control && control.key !== variant.key) {
				return kept({
					reason: "arm_cut",
					value: control.value,
					rule: decided,
					experiment_id: rule.experiment_id,
					variant_key: control.key,
					cut: variant.key,
				});
			}
		}
		if (visit) visit.keep(variant.key);
		return {
			reason: "experiment_split",
			value: variant.value,
			rule: decided,
			experiment_id: rule.experiment_id,
			variant_key: variant.key,
			...(split.version === undefined ? {} : { weights_version: split.version }),
			// Split by the plain bandit, the policy not yet scoring: logged with its context and its
			// chance, its version's share, so every arm's training and reading takes it (§5.59).
			...(scoring?.mode === "plain"
				? {
						policy: {
							version: 0,
							allocation: "plain" as const,
							propensity: clipped(variant.weight / 100),
							context: scoring.context,
						},
					}
				: {}),
		};
	}
	return { reason: "no_rule_match", value: fallback };
}

/** The key every survey's targeting flag starts with (`SURVEY_TARGETING_FLAG_PREFIX`). */
export const SURVEY_TARGETING_PREFIX = "survey-targeting-";

/** Which flags a request is answered with. */
export interface Selection {
	/** Only these, and what they depend on. */
	keys?: readonly string[];
	/**
	 * Only surveys' targeting flags, which posthog-js asks for alone when it
	 * loads surveys (`only_evaluate_survey_feature_flags`).
	 */
	surveysOnly?: boolean;
	/** The caller's runtime, if known; flags for the other one are left out. */
	runtime?: "all" | "client" | "server" | null;
	/** Only flags sharing one of these tags, among flags that have tags. */
	contexts?: readonly string[];
}

export interface Evaluation {
	flags: Map<string, FlagResult>;
	/** Some flag failed. */
	errors: boolean;
	/**
	 * What a visit that draws (`Subject.visit`) kept of each experiment that
	 * keeps visits and decided it here, by the id its rule carries: for its
	 * client to keep for the visit (API.md §5.46, `visits`). Absent for anyone else.
	 */
	visit?: Record<string, string>;
	/**
	 * What a visit that carries its routes in links (`Subject.links`) carries
	 * of each router that decided it here, by the router's id: `route.token`,
	 * for its client to carry on the site's own links (API.md §5.62,
	 * `cookieless: "links"`). Absent for anyone else.
	 */
	links?: Record<string, string>;
}

/** Whether a flag is left out for the caller's runtime (`collect_excluded_by_runtime`). */
function excludedByRuntime(flag: FlagDefinition, runtime: Selection["runtime"]): boolean {
	if (runtime === "all") return false;
	const own = flag.evaluation_runtime?.toLowerCase();
	const flagRuntime = own === "client" || own === "server" ? own : null;
	if (flagRuntime === null) return false;
	return runtime === undefined || runtime === null || runtime !== flagRuntime;
}

/** Whether a flag is left out for the request's tags (`collect_excluded_by_tags`). */
function excludedByContexts(
	flag: FlagDefinition,
	contexts: readonly string[] | undefined,
): boolean {
	if (!contexts || contexts.length === 0) return false;
	const tags = flag.evaluation_contexts;
	if (!tags || tags.length === 0) return false;
	return !tags.some((tag) => contexts.includes(tag));
}

function plan(definitions: readonly FlagDefinition[], selection: Selection) {
	const live = definitions.filter((flag) => !flag.deleted);
	const byKey = new Map(live.map((flag) => [flag.key, flag]));
	const candidates = live.filter(
		(flag) =>
			flag.active &&
			(!selection.surveysOnly || flag.key.startsWith(SURVEY_TARGETING_PREFIX)) &&
			!excludedByRuntime(flag, selection.runtime) &&
			!excludedByContexts(flag, selection.contexts),
	);
	const candidateKeys = new Set(candidates.map((flag) => flag.key));

	// The flags asked for, and everything they depend on.
	let wanted = candidateKeys;
	if (selection.keys && selection.keys.length > 0) {
		wanted = new Set();
		const visit = (key: string) => {
			if (wanted.has(key) || !candidateKeys.has(key)) return;
			wanted.add(key);
			for (const next of dependenciesOf((byKey.get(key) as FlagDefinition).filters)) visit(next);
		};
		for (const key of selection.keys) visit(key);
		// A slot asked for is decided by its routers first: each router of it comes too (§5.62).
		const slots = new Set(
			[...wanted].flatMap((key) =>
				(byKey.get(key)?.filters.rules ?? []).flatMap((rule) =>
					rule.rule_type === "experiment" && typeof rule.metadata?.slot === "string"
						? [rule.metadata.slot]
						: [],
				),
			),
		);
		for (const flag of candidates) {
			const slot = routerSlotOf(flag.filters);
			if (slot !== null && slots.has(slot) && isRouterConfig(flag.filters)) visit(flag.key);
		}
	}
	const toEvaluate = candidates.filter((flag) => wanted.has(flag.key));
	return { byKey, wanted, toEvaluate };
}

/** The flags a request evaluates: live, active, for its runtime and tags, asked for or depended on. */
export function flagsFor(
	definitions: readonly FlagDefinition[],
	selection: Selection = {},
): FlagDefinition[] {
	return plan(definitions, selection).toEvaluate;
}

/**
 * A value for `flag_evaluates_to`: false for no value, so a flag given its
 * caller's default reads as off.
 */
const dependencyValueOf = (outcome: Outcome): DependencyValue =>
	outcome.reason === "error" || outcome.reason === "dependency_error"
		? null
		: "value" in outcome
			? (outcome.value ?? false)
			: false;

/**
 * The key the request names for a group type: a string, or a number taken as
 * its text, as PostHog takes it (`hashed_identifier`). Null for none.
 */
export function groupKeyOf(
	groups: Readonly<Record<string, unknown>> | undefined,
	type: string,
): string | null {
	const sent = groups && Object.hasOwn(groups, type) ? groups[type] : undefined;
	const key = typeof sent === "number" && Number.isFinite(sent) ? String(sent) : sent;
	return typeof key === "string" && key !== "" ? key : null;
}

/**
 * A group flag's group: the type its index names in the project, and the key
 * the request names for that type. Null when there is none to assign.
 */
export function groupOf(
	config: Config,
	groupTypes: Readonly<Record<string, string>> | undefined,
	groups: Readonly<Record<string, unknown>> | undefined,
): { type: string; key: string } | null {
	const index = config.aggregation_group_type_index;
	if (index === undefined) return null;
	const type = groupTypes?.[String(index)];
	if (type === undefined) return null;
	const key = groupKeyOf(groups, type);
	return key === null ? null : { type, key };
}

export async function evaluateFlags(
	definitions: readonly FlagDefinition[],
	subject: Subject,
	context: EvaluationContext,
	selection: Selection = {},
): Promise<Evaluation> {
	const { byKey, wanted, toEvaluate } = plan(definitions, selection);

	// Dependencies first; a flag in a cycle, or after one, comes last.
	const order: FlagDefinition[] = [];
	const pending = new Map(
		toEvaluate.map((flag) => [
			flag.key,
			new Set(dependenciesOf(flag.filters).filter((key) => wanted.has(key))),
		]),
	);
	let progressed = true;
	while (progressed) {
		progressed = false;
		for (const flag of toEvaluate) {
			const waiting = pending.get(flag.key);
			if (!waiting || waiting.size > 0) continue;
			order.push(flag);
			pending.delete(flag.key);
			for (const other of pending.values()) other.delete(flag.key);
			progressed = true;
		}
	}
	const cyclic = new Set(pending.keys());
	order.push(...toEvaluate.filter((flag) => cyclic.has(flag.key)));
	// Routers first, which read the request alone: a slot they decide is theirs, its experiment's
	// split the rest's (API.md §5.62).
	const first = (flag: FlagDefinition) =>
		isRouterConfig(flag.filters) && dependenciesOf(flag.filters).length === 0;
	order.sort((a, b) => Number(first(b)) - Number(first(a)));
	const claimed = new Map<string, string>();

	const matching: MatchContext = {
		zone: Zone.of(context.timezone),
		now: context.now,
		explicit: context.explicitExactMatching,
	};
	const values = new Map<string, DependencyValue>();
	// Each cohort is worked out once per request, however many flags name it.
	const cohortContext: CohortContext | null =
		subject.personProperties === null
			? null
			: {
					cohorts: new Map((context.cohorts ?? []).map((c) => [c.id, c])),
					properties: subject.personProperties,
					staticCohorts: subject.staticCohorts ? new Set(subject.staticCohorts) : null,
					matching,
					behaviour:
						context.tallies && subject.tallies
							? {
									tallies: context.tallies,
									states: subject.tallies,
									clock: {
										now: context.now,
										weekStart: context.weekStart ?? "sunday",
										zone: context.tallyZone ? Zone.of(context.tallyZone) : matching.zone,
									},
								}
							: null,
				};
	const memberships = new Map<number, boolean | CohortFailure>();
	const held = new Set(subject.held ?? []);
	const drawn: Record<string, string> = {};
	const carried: Record<string, string> = {};
	// The global holdout draws by the distinct id asked for, never a cookieless visitor's daily id,
	// which is held for no round (API.md §5.55). A bot is shown every control before it is asked.
	const holdout = context.globalHoldout;
	const heldOut =
		holdout !== undefined &&
		subject.cookieless !== true &&
		holdoutCohort(holdout, subject.distinctId) === "holdout";
	const released = new Set(holdout?.released ?? []);
	const ruleContext: RuleContext = {
		// A person carried from a cookieless visit is hashed as that visit was (API.md §5.46).
		identifier: subject.hashKey ?? subject.distinctId,
		properties: subject.personProperties,
		complete: subject.complete,
		matching,
		dependency: (key) => {
			if (cyclic.has(key)) return null;
			if (values.has(key)) return values.get(key);
			// A flag that is there but not evaluated here, inactive or another runtime's, is off.
			return byKey.has(key) ? false : undefined;
		},
		cohort: (id) => (cohortContext ? inCohort(id, cohortContext, memberships) : "missing"),
		groupAt: (index) => {
			const type = context.groupTypes?.[String(index)];
			if (type === undefined) return "unknown_type";
			// A request naming no group of the type claims none: nothing is known of one.
			if (groupKeyOf(subject.groups, type) === null) return { properties: {}, complete: true };
			return subject.groupProperties?.[type] ?? { properties: {}, complete: false };
		},
		controlFor: (experimentId) => {
			const treatment = context.cookielessExperiments?.[String(experimentId)];
			if (!treatment) return null;
			// One that keeps visits holds a cookieless visitor whose visit it may not keep.
			const holds =
				(subject.cookieless === true &&
					(treatment.mode === "control" ||
						(treatment.mode === "visits" && subject.visit?.draw !== true) ||
						(treatment.mode === "links" && subject.links?.draw !== true))) ||
				held.has(experimentId);
			return holds ? treatment.control : null;
		},
		...(subject.visit
			? {
					visitFor: (experimentId: number) => {
						const visit = subject.visit;
						const treatment = context.cookielessExperiments?.[String(experimentId)];
						if (!visit || !treatment) return undefined;
						// A cookieless visit draws only where the experiment keeps visits; a carried
						// person keeps what their visit kept while the experiment runs, whatever it says now.
						if (visit.draw && treatment.mode !== "visits") return undefined;
						const kept = Object.hasOwn(visit.kept, String(experimentId))
							? visit.kept[String(experimentId)]
							: undefined;
						if (kept === undefined && !visit.draw) return undefined;
						return {
							kept,
							draw: visit.draw ? crypto.randomUUID() : undefined,
							keep: (token: string) => {
								if (visit.draw) drawn[String(experimentId)] = token;
							},
						};
					},
				}
			: {}),
		...(subject.links
			? {
					linksFor: (experimentId: number) => {
						const links = subject.links;
						const treatment = context.cookielessExperiments?.[String(experimentId)];
						if (!links || !treatment) return undefined;
						// A cookieless visit draws only where the router carries its routes in links; a
						// carried person keeps what their visit carried while the router runs.
						if (links.draw && treatment.mode !== "links") return undefined;
						const raw = Object.hasOwn(links.kept, String(experimentId))
							? links.kept[String(experimentId)]
							: undefined;
						const kept = raw === undefined ? undefined : readLinkToken(raw);
						if (kept === undefined && !links.draw) return undefined;
						return {
							kept,
							draw: links.draw ? crypto.randomUUID() : undefined,
							keep: (route: string, token: string) => {
								if (links.draw) carried[String(experimentId)] = linkTokenOf(route, token);
							},
						};
					},
				}
			: {}),
		...(subject.bot ? { bot: true } : {}),
		request: subject.request ?? {},
		baselineFor: (experimentId) =>
			context.cookielessExperiments?.[String(experimentId)]?.control ?? null,
		cutFor: (experimentId) =>
			context.cookielessExperiments?.[String(experimentId)]?.cut ??
			context.endedCuts?.[String(experimentId)],
		...(heldOut && holdout
			? {
					globalHoldout: {
						round: holdout.round,
						holds: (experimentId: number) => !released.has(experimentId),
						controlOf: (experimentId: number) =>
							holdout.controls?.[String(experimentId)] ??
							context.cookielessExperiments?.[String(experimentId)]?.control,
					},
				}
			: {}),
		...(context.bandits
			? {
					// By the id they are hashed by: a carried visitor's is their cookieless visit's, which
					// says no time, so the version that split the visit splits them after their yes too,
					// whatever their new id says, and saying yes moves nothing (API.md §5.46). Their
					// exposure reports it (`weights_version`), which the results read before any id.
					banditFor: (experimentId: number) => {
						const schedule = context.bandits?.[String(experimentId)];
						if (!schedule || schedule.versions.length === 0) return undefined;
						const at = versionIndexFor(
							subject.hashKey ?? subject.distinctId,
							schedule,
							context.now,
						);
						const version = schedule.versions[at] ?? schedule.versions[0];
						return version ? { version: version.version, weights: version.weights } : undefined;
					},
				}
			: {}),
		routedSlot: (slot) => claimed.get(slot),
		...(context.bandits
			? {
					// By the id asked for, as the plain bandit's version: a carried or cookieless visit's
					// hash says no time, and is never scored, nor is an id ahead of the clock
					// (`splitTimeOf`), which would take each version written as the clock catches up.
					policyFor: (experimentId: number, keys: readonly string[]) => {
						const policy = context.bandits?.[String(experimentId)]?.contextual;
						if (!policy) return undefined;
						return policyFor(
							policy,
							{
								distinctId: subject.distinctId,
								request: subject.request ?? {},
								cookieless: subject.cookieless === true || subject.hashKey !== undefined,
								madeAt: splitTimeOf(subject.distinctId, context.now),
							},
							keys,
						);
					},
				}
			: {}),
	};
	const flags = new Map<string, FlagResult>();
	let errors = false;
	for (const flag of order) {
		let outcome: Outcome;
		if (flag.filters.aggregation_group_type_index === undefined) {
			outcome = await evaluateRules(flag.filters, ruleContext);
		} else {
			// A group flag assigns its group, by the key the request names for it.
			const named = groupOf(flag.filters, context.groupTypes, subject.groups);
			// Its group is split as it comes: whether a person said yes holds no group out. A bot
			// is still shown the control: what it is says nothing of whose group it names.
			const { controlFor: _person, visitFor: _visit, linksFor: _links, ...forGroups } = ruleContext;
			outcome = named
				? await evaluateRules(flag.filters, {
						...forGroups,
						identifier: named.key,
						aggregation: flag.filters.aggregation_group_type_index,
					})
				: { reason: "missing_group_key" };
		}
		if (outcome.reason === "error" || outcome.reason === "dependency_error") errors = true;
		if ("rule" in outcome && claimsSlot(outcome)) {
			const rule = flag.filters.rules[outcome.rule.index];
			const slot = rule && isRouterRule(rule) ? rule.metadata?.slot : undefined;
			if (typeof slot === "string" && !claimed.has(slot)) claimed.set(slot, flag.key);
		}
		values.set(flag.key, dependencyValueOf(outcome));
		flags.set(flag.key, {
			key: flag.key,
			id: flag.id,
			version: flag.version ?? 0,
			has_experiment: hasExperiment(flag.filters),
			outcome,
		});
	}
	return {
		flags,
		errors,
		...(subject.visit?.draw ? { visit: drawn } : {}),
		...(subject.links?.draw ? { links: carried } : {}),
	};
}

/**
 * The groups a flag's group predicates read, by the index of their type:
 * each predicate's own, or the flag's when it names none. Each with the
 * keys it reads.
 */
export function groupReads(flag: FlagDefinition): Map<number, Set<string>> {
	const reads = new Map<number, Set<string>>();
	for (const rule of flag.filters.rules) {
		for (const predicate of rule.targeting.properties) {
			if (predicate.type !== "group") continue;
			const index = predicate.group_type_index ?? flag.filters.aggregation_group_type_index;
			if (index === undefined || index === null) continue;
			const keys = reads.get(index) ?? new Set<string>();
			keys.add(predicate.key);
			reads.set(index, keys);
		}
	}
	return reads;
}

/**
 * Whether a flag needs the stored person (`requires_db_preparation`): it
 * reads a person property the request did not send, or names a cohort, whose
 * membership reads them all. A request property, `$request.*`, is the
 * request's alone: never a reason to read the person.
 */
export function needsStoredPerson(
	flag: FlagDefinition,
	overrides: Readonly<Record<string, unknown>>,
): boolean {
	return flag.filters.rules.some((rule) =>
		rule.targeting.properties.some(
			(predicate) =>
				predicate.type === "cohort" ||
				(predicate.type === "person" &&
					!isRequestKey(predicate.key) &&
					!Object.hasOwn(overrides, predicate.key)),
		),
	);
}
