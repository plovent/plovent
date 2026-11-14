/**
 * Who a flag reaches (API.md §5.45): PostHog's user blast radius
 * (`products/feature_flags/backend/user_blast_radius.py`, MIT, at
 * 0d892228384f), on Plovent's persons and groups and Rules v2.
 *
 * As PostHog's, a condition's reach is counted from its properties: the
 * people (or, for a group flag, the groups of its type) whose properties
 * match it now, of all of them. Its rollout is a share of those, which
 * PostHog leaves to its frontend and which is applied here, the hash being
 * even. So it is an estimate, and says how it is made:
 *
 * - People are read as the persons table holds them now: each one's latest
 *   version, merged-away and erased ones left out. The table is up to about
 *   five minutes behind the person objects (§3.8): a change to someone's
 *   properties since may not be counted yet. Properties a flag is sent with
 *   a request and never kept are not there at all.
 * - A condition on another flag's value is counted as though it held, where
 *   PostHog weighs each person by the odds that it does; it is named in
 *   `neutral`. So is one on a request property, `$request.*`, which is each
 *   request's and no person's (FLAGS.md §3).
 * - `distinct_id` is any of a person's distinct ids, as PostHog joins them.
 * - A negated condition holds where its test does not: a missing property
 *   passes it, as a flag inverts a conclusive result.
 * - A flag's rules are added up, each its matches times its share, at most
 *   everyone: someone two rules both reach is counted twice before that cap,
 *   and a rule's misses that go on to the next rule are not followed.
 */

import { dateOf, isRequestKey, type StoredFlag } from "@plovent/flags";
import {
	AnswerError,
	type FilterNode,
	groupsReachPlan,
	personsReachPlan,
	type QueryPlan,
	type ReachCondition,
	Zone,
} from "@plovent/query";
import * as v from "valibot";
import { ApiError, invalid } from "./errors.ts";
import { readFilters } from "./filters.ts";
import { problemOf } from "./issues.ts";
import { type Answering, buildOf, engineError, priced } from "./question.ts";
import { BlastRadiusRequest } from "./schema.ts";

/** How a reach is worked out, said with every answer. */
export const REACH_METHOD =
	"People (or a group flag's groups) whose properties match each rule's conditions now, in the persons table, which is up to about five minutes behind; times the rule's rollout; added up and capped at everyone. A condition on another flag's value, or on a request property (`$request.*`), is counted as though it held.";

type Condition = Record<string, unknown>;

/** A condition read for counting: as a question's filter, and how it is counted. */
export interface CountedCondition {
	/** As a question's filters take it. */
	filter: Condition;
	negated: boolean;
	/** `distinct_id`: any of a person's distinct ids. */
	on?: "distinct_id";
}

/** The operators PostHog counts `$group_key` by: on the key itself, not a property. */
const GROUP_KEY_OPERATORS = new Set([
	"exact",
	"is_not",
	"icontains",
	"not_icontains",
	"starts_with",
	"not_starts_with",
	"ends_with",
	"not_ends_with",
	"regex",
	"not_regex",
]);

/** A flag's operators a question names otherwise. */
const SAME_AS: Readonly<Record<string, string>> = {
	icontains_multi: "icontains",
	not_icontains_multi: "not_icontains",
};

const DATES = new Set(["is_date_exact", "is_date_after", "is_date_before"]);

/** PostHog's 400 for a condition on another group type than the flag's. */
const WRONG_TYPE = "Invalid group type index for feature flag condition.";

/**
 * A rule's conditions as a question's filters, and what of them is not
 * counted: PostHog's `replace_proxy_properties` and the checks
 * `_get_group_blast_radius` makes. A relative date is read as a flag reads
 * it, from now, and a number compared exactly as the text it is.
 */
export function conditionsOf(
	properties: readonly Condition[],
	groupTypeIndex: number | undefined,
	clock: { zone: Zone; now: number },
): { conditions: CountedCondition[]; neutral: string[] } {
	const conditions: CountedCondition[] = [];
	const neutral: string[] = [];
	properties.forEach((condition, i) => {
		const at = `properties[${i}]`;
		const negated = condition.negation === true;
		if (condition.type === "flag") {
			neutral.push(`the value of the flag ${String(condition.key)}`);
			return;
		}
		// Each request's own, never kept on anyone: no person can be counted by it.
		if (
			condition.type === "person" &&
			typeof condition.key === "string" &&
			isRequestKey(condition.key)
		) {
			neutral.push(
				`the request property ${condition.key}, which is each request's, not a person's`,
			);
			return;
		}
		if (condition.type === "cohort") {
			// A cohort is of people: PostHog's group count refuses one as of no group type.
			if (groupTypeIndex !== undefined) throw invalid("invalid_input", WRONG_TYPE, `${at}.type`);
			const out = (condition.operator === "not_in") !== negated;
			conditions.push({
				filter: {
					type: "cohort",
					key: "id",
					value: condition.value,
					operator: out ? "not_in" : "in",
				},
				negated: false,
			});
			return;
		}
		if (condition.type !== "person" && condition.type !== "group") {
			throw invalid(
				"invalid_value",
				`a \`${String(condition.type)}\` condition is not counted`,
				`${at}.type`,
			);
		}
		const given = typeof condition.operator === "string" ? condition.operator : "exact";
		const operator = SAME_AS[given] ?? given;
		let value = condition.value;
		if (DATES.has(operator) && typeof value === "string") {
			const instant = dateOf(value, clock.zone, clock.now);
			if (instant !== null) value = new Date(instant).toISOString();
		}
		if (operator === "exact" || operator === "is_not") {
			// As PostHog's `_normalize_property_value`, and its `$group_key`: a number is compared as its text.
			value = Array.isArray(value)
				? value.map((one) => (typeof one === "number" ? String(one) : one))
				: typeof value === "number"
					? String(value)
					: value;
		}
		const compared = { key: condition.key, operator, ...(value === undefined ? {} : { value }) };
		if (condition.type === "person") {
			if (groupTypeIndex !== undefined) throw invalid("invalid_input", WRONG_TYPE, `${at}.type`);
			conditions.push(
				condition.key === "distinct_id"
					? { filter: { type: "event_metadata", ...compared }, negated, on: "distinct_id" }
					: { filter: { type: "person", ...compared }, negated },
			);
			return;
		}
		if (groupTypeIndex === undefined) {
			throw invalid(
				"invalid_value",
				"a group's property is not counted in a flag of people: which group each person is in is not kept with them",
				`${at}.type`,
			);
		}
		if (condition.key === "$group_key") {
			if (!GROUP_KEY_OPERATORS.has(operator)) {
				throw invalid(
					"invalid_input",
					`Operator '${given}' is not supported for $group_key property. Supported operators: exact, is_not, icontains, not_icontains, starts_with, not_starts_with, ends_with, not_ends_with, regex, not_regex`,
					`${at}.operator`,
				);
			}
			if (Array.isArray(value) && operator !== "exact" && operator !== "is_not") {
				throw invalid(
					"invalid_input",
					`Operator '${given}' does not support list values for $group_key property. Use a single value instead.`,
					`${at}.value`,
				);
			}
		} else {
			const index = condition.group_type_index ?? groupTypeIndex;
			if (index !== groupTypeIndex)
				throw invalid("invalid_input", WRONG_TYPE, `${at}.group_type_index`);
		}
		conditions.push({
			filter: { type: "group", ...compared, group_type_index: groupTypeIndex },
			negated,
		});
	});
	return { conditions, neutral };
}

/** An answering made ready for these filters: the cohorts they name, and the group types. */
export type Prepare = (filters: readonly Condition[], groups: boolean) => Promise<Answering>;

/** A count's plan, priced against the token's hour and the deployment's budget, then read. */
async function counted(plan: QueryPlan, answering: Answering): Promise<number> {
	await priced(plan, {}, { max_bytes: answering.maxBytes }, answering);
	try {
		const answer = await answering.engine.run(plan);
		if (answering.meter && answer.scanned_bytes) answering.meter.charge(answer.scanned_bytes);
		return Number(answer.rows[0]?.n ?? 0);
	} catch (error) {
		throw engineError(new AnswerError(plan, error));
	}
}

/** Who a set of conditions is counted over: people, or a group type's groups by name. */
type Counting = { answering: Answering; groupType: string | null };

async function countingFor(
	prepare: Prepare,
	conditions: readonly CountedCondition[],
	groupTypeIndex: number | undefined,
): Promise<Counting> {
	const answering = await prepare(
		conditions.map((condition) => condition.filter),
		groupTypeIndex !== undefined,
	);
	if (groupTypeIndex === undefined) return { answering, groupType: null };
	const groupType = answering.groupTypes?.get(groupTypeIndex);
	if (groupType === undefined) {
		throw invalid(
			"invalid_value",
			`this project has no group type ${groupTypeIndex}`,
			"group_type_index",
		);
	}
	return { answering, groupType };
}

/** What matches the conditions: none for none, so everyone. */
async function matched(
	{ answering, groupType }: Counting,
	conditions: readonly CountedCondition[],
): Promise<number | null> {
	if (conditions.length === 0) return null;
	const clock = {
		now: answering.now(),
		weekStart: answering.weekStart,
		zone: Zone.of(answering.zone),
	};
	const context = {
		...(answering.cohorts ? { cohorts: answering.cohorts } : {}),
		...(answering.groupTypes ? { groupTypes: answering.groupTypes } : {}),
	};
	const read: ReachCondition[] = conditions.map((condition) => ({
		filter: readFilters([condition.filter] as never, "properties", clock, context) as FilterNode,
		...(condition.negated ? { negated: true } : {}),
		...(condition.on ? { on: condition.on } : {}),
	}));
	const build = buildOf(answering);
	return counted(
		groupType === null ? personsReachPlan(read, build) : groupsReachPlan(read, groupType, build),
		answering,
	);
}

/** Everyone counted over: the project's people, or its groups of the type. */
function everyone({ answering, groupType }: Counting): Promise<number> {
	const build = buildOf(answering);
	return counted(
		groupType === null ? personsReachPlan([], build) : groupsReachPlan([], groupType, build),
		answering,
	);
}

/** `POST /v0/blast_radius`: PostHog's `user_blast_radius`, and the rollout's share where given. */
export async function conditionReach(
	prepare: Prepare,
	condition: { properties: readonly Condition[]; rollout_percentage?: number | null | undefined },
	groupTypeIndex: number | undefined,
	now: number,
	zone: string,
): Promise<Record<string, unknown>> {
	const { conditions, neutral } = conditionsOf(condition.properties, groupTypeIndex, {
		zone: Zone.of(zone),
		now,
	});
	const counting = await countingFor(prepare, conditions, groupTypeIndex);
	const [some, total] = await Promise.all([matched(counting, conditions), everyone(counting)]);
	const affected = Math.min(some ?? total, total);
	const share = condition.rollout_percentage;
	return {
		affected,
		total,
		...(share === undefined || share === null
			? {}
			: { reached: Math.round((affected * share) / 100) }),
		neutral,
		method: REACH_METHOD,
	};
}

/** `POST /v0/blast_radius`'s body, read: PostHog's `condition` and `group_type_index`. */
export async function conditionReachOf(
	body: unknown,
	prepare: Prepare,
	now: number,
	zone: string,
): Promise<Record<string, unknown>> {
	const parsed = v.safeParse(BlastRadiusRequest, body);
	if (!parsed.success) throw problemOf(parsed.issues, "a blast radius");
	const { condition, group_type_index } = parsed.output;
	return conditionReach(
		prepare,
		condition as unknown as { properties: Condition[]; rollout_percentage?: number | null },
		group_type_index ?? undefined,
		now,
		zone,
	);
}

type FlagLike = Pick<StoredFlag, "active" | "filters">;
type Rule = StoredFlag["filters"]["rules"][number];

/** A rule's share of its matches: none while the flag is off, none for a paused experiment. */
function shareOf(rule: Rule, active: boolean): number {
	if (!active) return 0;
	if (rule.rule_type === "targeted_release") return 100;
	if (rule.rule_type === "experiment" && rule.paused) return 0;
	return rule.rollout_percentage;
}

/** One rule's reach, as `GET /v0/flags/{key}/blast_radius` shows it. */
export interface RuleReach {
	rule_id: string;
	rule_type: string;
	/** Of everyone, those its conditions match now. */
	matched: number;
	/** Its rollout, 0 while the flag is off or the experiment paused. */
	share: number;
	reached: number;
	/** An experiment's: how many each variant reaches. */
	variants?: Record<string, number>;
}

/** Who a flag reaches, rule by rule and in all. */
export interface FlagReach {
	rules: RuleReach[];
	reached: number;
	total: number;
	/** What was not counted: conditions on other flags' values. */
	neutral: string[];
	method: string;
}

/** Each rule's matches of a flag's, by rule id, and everyone: read once, however many rule sets read them. */
interface Matches {
	byRule: Map<string, number>;
	total: number;
	neutral: string[];
}

async function matchesOf(
	prepare: Prepare,
	flags: readonly FlagLike[],
	now: number,
	zone: string,
): Promise<Matches> {
	const groupTypeIndex = flags[0]?.filters.aggregation_group_type_index;
	const clock = { zone: Zone.of(zone), now };
	// A rule its write moved keeps its id: read once, with its conditions as they will be.
	const rules = new Map<string, Rule>();
	for (const flag of flags)
		for (const rule of flag.filters.rules)
			rules.set(`${rule.id} ${JSON.stringify(rule.targeting)}`, rule);
	const read = [...rules].map(([at, rule]) => ({
		at,
		...conditionsOf(rule.targeting.properties as unknown as Condition[], groupTypeIndex, clock),
	}));
	const counting = await countingFor(
		prepare,
		read.flatMap((one) => one.conditions),
		groupTypeIndex,
	);
	const total = await everyone(counting);
	const byRule = new Map<string, number>();
	await Promise.all(
		read.map(async (one) => {
			byRule.set(one.at, Math.min((await matched(counting, one.conditions)) ?? total, total));
		}),
	);
	return { byRule, total, neutral: [...new Set(read.flatMap((one) => one.neutral))] };
}

function reachOf(flag: FlagLike, matches: Matches): Omit<FlagReach, "method"> {
	const rules = flag.filters.rules.map((rule): RuleReach => {
		const count = matches.byRule.get(`${rule.id} ${JSON.stringify(rule.targeting)}`) ?? 0;
		const share = shareOf(rule, flag.active);
		const reached = Math.round((count * share) / 100);
		return {
			rule_id: rule.id,
			rule_type: rule.rule_type,
			matched: count,
			share,
			reached,
			...(rule.rule_type === "experiment"
				? {
						variants: Object.fromEntries(
							rule.variants.map((variant) => [
								variant.key,
								Math.round((reached * variant.weight) / 100),
							]),
						),
					}
				: {}),
		};
	});
	return {
		rules,
		reached: Math.min(
			matches.total,
			rules.reduce((sum, rule) => sum + rule.reached, 0),
		),
		total: matches.total,
		neutral: matches.neutral,
	};
}

/** `GET /v0/flags/{key}/blast_radius`: who the flag reaches now, rule by rule. */
export async function flagReach(
	prepare: Prepare,
	flag: FlagLike,
	now: number,
	zone: string,
): Promise<FlagReach> {
	return { ...reachOf(flag, await matchesOf(prepare, [flag], now, zone)), method: REACH_METHOD };
}

/** What a write's dry run says of whom it reaches: now, then, and of all. */
export type WriteReach =
	| {
			available: true;
			before: number;
			after: number;
			total: number;
			/** An experiment's variants, each now and then. */
			variants?: Record<string, { before: number; after: number }>;
			neutral: string[];
			method: string;
	  }
	| { available: false; detail: string };

function variantsOf(reach: Omit<FlagReach, "method">): Record<string, number> {
	const out: Record<string, number> = {};
	for (const rule of reach.rules) {
		for (const [key, n] of Object.entries(rule.variants ?? {})) out[key] = (out[key] ?? 0) + n;
	}
	return out;
}

/**
 * Who a flag reaches now, and would once the write is made: for a dry run.
 * What cannot be counted is said, and fails nothing: the write's own answer
 * stands without it.
 */
export async function writeReach(
	prepare: Prepare,
	before: FlagLike,
	after: FlagLike,
	now: number,
	zone: string,
): Promise<WriteReach> {
	try {
		const matches = await matchesOf(prepare, [before, after], now, zone);
		const was = reachOf(before, matches);
		const will = reachOf(after, matches);
		const [from, to] = [variantsOf(was), variantsOf(will)];
		const keys = [...new Set([...Object.keys(from), ...Object.keys(to)])];
		return {
			available: true,
			before: was.reached,
			after: will.reached,
			total: matches.total,
			...(keys.length > 0
				? {
						variants: Object.fromEntries(
							keys.map((key) => [key, { before: from[key] ?? 0, after: to[key] ?? 0 }]),
						),
					}
				: {}),
			neutral: matches.neutral,
			method: REACH_METHOD,
		};
	} catch (error) {
		const detail =
			error instanceof ApiError
				? String(error.body.detail)
				: error instanceof Error
					? error.message
					: "it could not be counted";
		return { available: false, detail: `Not counted: ${detail}` };
	}
}
