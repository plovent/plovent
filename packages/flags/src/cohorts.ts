/**
 * Cohorts, for flags (FLAGS.md §5): the people who match a cohort's filters,
 * worked out as PostHog's flags service works them out
 * (`rust/feature-flags/src/cohorts/cohort_operations.rs`), or, for a static
 * cohort, the people added to it.
 * - **A group** is AND or OR over its conditions and groups, in order, and
 *   nests 64 deep at most, PostHog's guard (`MAX_COHORT_FILTER_DEPTH`). An
 *   empty AND holds, an empty OR does not.
 * - **A person condition** is matched as a flag's is, and a comparison that
 *   cannot be made counts as no match, as PostHog's cohorts count it
 *   (`unwrap_or(false)`). `negation` then inverts it.
 * - **A cohort condition** asks whether the person is `in`, or `not_in`,
 *   another cohort, then `negation` inverts it. A cohort missing, or a
 *   cycle, anywhere among those a cohort needs fails it: refused when
 *   written, and failing if met.
 * - **Behavioural conditions** ask what the person did, from their events,
 *   in PostHog's kinds and fields. Questions work them out from the events
 *   table; a flag answers from the tallies of their events the person's
 *   object keeps (`behaviour.ts`), and fails while one is not ready. The
 *   writer keeps a flag from naming a cohort whose conditions tallies cannot
 *   answer, and one reached fails.
 */

import { answerBehaviour, type TallyReading } from "./behaviour.ts";
import { type ConfigProblem, valueProblem } from "./config.ts";
import { isRequestKey } from "./request.ts";
import { type MatchContext, matchProperty } from "./properties.ts";
import {
	BEHAVIOURS,
	type Behaviour,
	type CohortCondition,
	type CohortDefinition,
	type CohortFilters,
	type CohortGroup,
	INTERVALS,
	type NamedAction,
	OPERATORS,
} from "./types.ts";

/** How deep groups may nest, counting the outermost as the first. */
export const MAX_COHORT_DEPTH = 64;

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
	value !== null && typeof value === "object" && !Array.isArray(value);

const PERSON_OPERATORS = new Set<string>(OPERATORS);

const isGroup = (item: CohortGroup | CohortCondition): item is CohortGroup =>
	item.type === "AND" || item.type === "OR";

/**
 * Checks a cohort's `filters` (attrs as the API writes them, from
 * `filters`). `writing` adds the refusals of patterns evaluation could not
 * run, as a flag's check does.
 */
export function checkCohortFilters(filters: unknown, writing: boolean): ConfigProblem[] {
	const problems: ConfigProblem[] = [];
	const add = (code: ConfigProblem["code"], attr: string, detail: string) =>
		problems.push({ code, attr, detail });
	if (!isObject(filters)) {
		add("invalid", "filters", "Must be an object.");
		return problems;
	}
	for (const name of Object.keys(filters)) {
		if (name !== "properties") add("unknown_field", `filters.${name}`, "Unknown field.");
	}
	if (!Object.hasOwn(filters, "properties")) {
		add("required", "filters.properties", "This field is required.");
		return problems;
	}
	const group = (value: unknown, path: string, depth: number): void => {
		if (depth > MAX_COHORT_DEPTH) {
			add("limit_exceeded", path, `Groups may nest ${MAX_COHORT_DEPTH} deep at most.`);
			return;
		}
		if (!isObject(value)) {
			add("invalid", path, "Must be an object.");
			return;
		}
		for (const name of Object.keys(value)) {
			if (name !== "type" && name !== "values")
				add("unknown_field", `${path}.${name}`, "Unknown field.");
		}
		if (value.type !== "AND" && value.type !== "OR")
			add("invalid", `${path}.type`, "Must be AND or OR.");
		if (!Array.isArray(value.values)) {
			add("invalid", `${path}.values`, "Must be an array.");
			return;
		}
		for (const [index, item] of value.values.entries()) {
			const at = `${path}.values[${index}]`;
			if (isObject(item) && (item.type === "AND" || item.type === "OR")) group(item, at, depth + 1);
			else condition(item, at);
		}
	};
	const condition = (value: unknown, path: string): void => {
		if (!isObject(value)) {
			add("invalid", path, "Must be an object.");
			return;
		}
		if (value.type === "behavioral") {
			behavioural(value, path);
			return;
		}
		if (value.type !== "person" && value.type !== "cohort") {
			add(
				"invalid",
				`${path}.type`,
				"Must be person, cohort or behavioral, or a group of AND or OR.",
			);
			return;
		}
		for (const name of Object.keys(value)) {
			if (!["type", "key", "value", "operator", "negation"].includes(name)) {
				add("unknown_field", `${path}.${name}`, "Unknown field.");
			}
		}
		if (
			value.negation !== undefined &&
			value.negation !== null &&
			typeof value.negation !== "boolean"
		) {
			add("invalid", `${path}.negation`, "Must be true, false or null.");
		}
		if (value.type === "cohort") {
			if (value.key !== "id")
				add("invalid", `${path}.key`, "Must be id: a cohort is named by its id.");
			if (!Number.isSafeInteger(value.value))
				add("invalid", `${path}.value`, "Must be a cohort's id.");
			const operator = value.operator ?? null;
			if (operator !== null && operator !== "in" && operator !== "not_in") {
				add("invalid", `${path}.operator`, "Must be in, not_in or null.");
			}
			return;
		}
		if (typeof value.key !== "string" || value.key === "") {
			add("invalid", `${path}.key`, "Must be a non-empty string.");
		} else if (writing && isRequestKey(value.key)) {
			// A cohort is of people; a request property is no one's, and is never kept.
			add(
				"invalid",
				`${path}.key`,
				"A request property, `$request.*`, is a request's and no person's: a flag's rule reads it, a cohort cannot.",
			);
			return;
		}
		const operator = value.operator ?? "exact";
		if (typeof operator !== "string" || !PERSON_OPERATORS.has(operator)) {
			add("invalid", `${path}.operator`, "Unknown operator.");
			return;
		}
		const problem = valueProblem(operator, value.value, writing);
		if (problem) add("invalid", `${path}.value`, problem);
	};
	/**
	 * A behavioural condition, as PostHog's cohort query reads one: each kind
	 * with the fields it needs, counts and periods positive whole numbers.
	 */
	const behavioural = (value: Json, path: string): void => {
		for (const name of Object.keys(value)) {
			if (!BEHAVIOURAL_FIELDS.has(name)) add("unknown_field", `${path}.${name}`, "Unknown field.");
		}
		const actions = value.event_type === "actions";
		if (value.event_type !== undefined && value.event_type !== "events" && !actions) {
			add("invalid", `${path}.event_type`, "Must be events or actions.");
		}
		if (
			actions ? actionIdOf(value.key) === null : typeof value.key !== "string" || value.key === ""
		) {
			add(
				"invalid",
				`${path}.key`,
				actions ? "Must be an action's id." : "Must be the event's name.",
			);
		}
		const kind = value.value;
		if (typeof kind !== "string" || !(BEHAVIOURS as readonly string[]).includes(kind)) {
			add("invalid", `${path}.value`, `Must be one of ${BEHAVIOURS.join(", ")}.`);
			return;
		}
		if (
			value.negation !== undefined &&
			value.negation !== null &&
			typeof value.negation !== "boolean"
		) {
			add("invalid", `${path}.negation`, "Must be true, false or null.");
		}
		const count = (name: string) => {
			const v = value[name];
			if (!(Number.isSafeInteger(v) && (v as number) > 0)) {
				add("invalid", `${path}.${name}`, "Must be a whole number above zero.");
			}
		};
		const interval = (name: string) => {
			if (!(INTERVALS as readonly unknown[]).includes(value[name])) {
				add("invalid", `${path}.${name}`, `Must be one of ${INTERVALS.join(", ")}.`);
			}
		};
		const text = (name: string, required: boolean) => {
			const v = value[name];
			if (v === undefined || v === null) {
				if (required) add("required", `${path}.${name}`, "This field is required.");
			} else if (typeof v !== "string" || v === "") {
				add("invalid", `${path}.${name}`, "Must be a non-empty string.");
			}
		};
		/** `time_value` `time_interval`s back, or `explicit_datetime` on. */
		const window = (explicit: boolean) => {
			if (
				explicit &&
				typeof value.explicit_datetime === "string" &&
				value.explicit_datetime !== ""
			) {
				text("explicit_datetime_to", false);
				return;
			}
			if (explicit) text("explicit_datetime", false);
			count("time_value");
			interval("time_interval");
		};
		const recent = () => {
			count("seq_time_value");
			interval("seq_time_interval");
		};
		switch (kind as Behaviour) {
			case "performed_event":
			case "performed_event_first_time":
				window(true);
				break;
			case "performed_event_multiple": {
				window(true);
				count("operator_value");
				const operator = value.operator ?? "exact";
				if (!["gt", "gte", "lt", "lte", "exact"].includes(operator as string)) {
					add("invalid", `${path}.operator`, "Must be gt, gte, lt, lte or exact.");
				}
				break;
			}
			case "performed_event_sequence":
				window(true);
				if (value.seq_event_type === "actions") {
					if (actionIdOf(value.seq_event) === null) {
						add("invalid", `${path}.seq_event`, "Must be an action's id.");
					}
				} else {
					text("seq_event", true);
					if (
						value.seq_event_type !== undefined &&
						value.seq_event_type !== null &&
						value.seq_event_type !== "events"
					) {
						add("invalid", `${path}.seq_event_type`, "Must be events or actions.");
					}
				}
				recent();
				break;
			case "performed_event_regularly": {
				window(false);
				count("operator_value");
				count("min_periods");
				count("total_periods");
				const operator = value.operator ?? "gte";
				if (!["gte", "lte", "exact"].includes(operator as string)) {
					add("invalid", `${path}.operator`, "Must be gte, lte or exact.");
				}
				if (
					Number.isSafeInteger(value.min_periods) &&
					Number.isSafeInteger(value.total_periods) &&
					(value.min_periods as number) > (value.total_periods as number)
				) {
					add("invalid", `${path}.min_periods`, "Cannot be more than total_periods.");
				}
				break;
			}
			case "stopped_performing_event":
			case "restarted_performing_event":
				window(false);
				recent();
				break;
		}
		if (value.event_filters !== undefined && value.event_filters !== null) {
			if (!FILTERED.has(kind as Behaviour)) {
				add(
					"invalid",
					`${path}.event_filters`,
					"PostHog applies event filters to performed_event, performed_event_multiple, performed_event_first_time and stopped_performing_event only.",
				);
			} else if (!Array.isArray(value.event_filters) || !value.event_filters.every(isObject)) {
				add("invalid", `${path}.event_filters`, "Must be a list of event property filters.");
			} else {
				for (const [index, filter] of value.event_filters.entries()) {
					if (filter.type !== "event") {
						add(
							"invalid",
							`${path}.event_filters[${index}].type`,
							"Must be event: they filter the events counted.",
						);
					}
				}
			}
		}
	};
	group(filters.properties, "filters.properties", 1);
	return problems;
}

/** The kinds PostHog's cohort query narrows by the event's properties. */
const FILTERED = new Set<Behaviour>([
	"performed_event",
	"performed_event_multiple",
	"performed_event_first_time",
	"stopped_performing_event",
]);

const BEHAVIOURAL_FIELDS = new Set([
	"type",
	"key",
	"value",
	"event_type",
	"negation",
	"time_value",
	"time_interval",
	"explicit_datetime",
	"explicit_datetime_to",
	"operator",
	"operator_value",
	"seq_event",
	"seq_event_type",
	"seq_time_value",
	"seq_time_interval",
	"min_periods",
	"total_periods",
	"event_filters",
]);

/** Each cohort condition in a cohort's filters: the cohort it names, and where it is. */
export function cohortConditions(filters: CohortFilters | null): { id: number; attr: string }[] {
	const found: { id: number; attr: string }[] = [];
	const walk = (group: CohortGroup, path: string) => {
		for (const [index, item] of group.values.entries()) {
			const at = `${path}.values[${index}]`;
			if (isGroup(item)) walk(item, at);
			else if (item.type === "cohort") found.push({ id: item.value, attr: `${at}.value` });
		}
	};
	if (filters) walk(filters.properties, "filters.properties");
	return found;
}

/** The ids of the cohorts a cohort's conditions name. */
export function cohortReferences(cohort: Pick<CohortDefinition, "filters">): number[] {
	return [...new Set(cohortConditions(cohort.filters).map((condition) => condition.id))];
}

/** An action's id as a condition names it: a whole number, or its digits, as PostHog's are. */
export function actionIdOf(value: unknown): number | null {
	const id =
		typeof value === "number"
			? value
			: typeof value === "string" && /^\d+$/.test(value)
				? Number(value)
				: NaN;
	return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/** Each action a cohort's behavioural conditions name, and where: `key`, or a sequence's `seq_event`. */
export function actionConditions(filters: CohortFilters | null): { id: number; attr: string }[] {
	const found: { id: number; attr: string }[] = [];
	const walk = (group: CohortGroup, path: string) => {
		for (const [index, item] of group.values.entries()) {
			const at = `${path}.values[${index}]`;
			if (isGroup(item)) walk(item, at);
			else if (item.type === "behavioral") {
				const key = item.event_type === "actions" ? actionIdOf(item.key) : null;
				if (key !== null) found.push({ id: key, attr: `${at}.key` });
				const next = item.seq_event_type === "actions" ? actionIdOf(item.seq_event) : null;
				if (next !== null) found.push({ id: next, attr: `${at}.seq_event` });
			}
		}
	};
	if (filters) walk(filters.properties, "filters.properties");
	return found;
}

/** The ids of the actions a cohort's conditions name. */
export function actionReferences(cohort: Pick<CohortDefinition, "filters">): number[] {
	return [...new Set(actionConditions(cohort.filters).map((condition) => condition.id))];
}

/**
 * A cohort as evaluation reads it: each action its conditions name filled
 * in from `actions`, by id. One not there is left out, and reading the
 * condition says so.
 */
export function withActions<T extends Pick<CohortDefinition, "filters">>(
	cohort: T,
	actions: ReadonlyMap<number, NamedAction>,
): T {
	if (!cohort.filters || actionReferences(cohort).length === 0) return cohort;
	const fill = (group: CohortGroup): CohortGroup => ({
		...group,
		values: group.values.map((item) => {
			if (isGroup(item)) return fill(item);
			if (item.type !== "behavioral") return item;
			const key = item.event_type === "actions" ? actionIdOf(item.key) : null;
			const next = item.seq_event_type === "actions" ? actionIdOf(item.seq_event) : null;
			const action = key === null ? undefined : actions.get(key);
			const seq = next === null ? undefined : actions.get(next);
			return {
				...item,
				...(action ? { action: { id: action.id, steps: action.steps } } : {}),
				...(seq ? { seq_action: { id: seq.id, steps: seq.steps } } : {}),
			};
		}),
	});
	return { ...cohort, filters: { ...cohort.filters, properties: fill(cohort.filters.properties) } };
}

/** What working out membership reads. */
export interface CohortContext {
	cohorts: ReadonlyMap<number, CohortDefinition>;
	/** The person's properties, all of them. */
	properties: Readonly<Record<string, unknown>>;
	/** The static cohorts the person was added to; null when not known. */
	staticCohorts: ReadonlySet<number> | null;
	matching: MatchContext;
	/** The project's tallies and the person's, for behavioural conditions; absent when not known. */
	behaviour?: TallyReading | null;
}

/**
 * Why membership cannot be worked out: a cohort it needs is missing or in a
 * cycle; who is in a static one is not known; it asks what the person did,
 * and a tally it reads is not ready yet (`unready`), or none can answer it.
 */
export type CohortFailure = "missing" | "cycle" | "unknown_membership" | "behavioural" | "unready";

/**
 * A missing cohort or a cycle anywhere among those `id` needs, which fails
 * it whatever its conditions would come to, as PostHog's dependency graph
 * fails it before evaluating anything.
 */
function brokenReference(
	id: number,
	cohorts: ReadonlyMap<number, CohortDefinition>,
): "missing" | "cycle" | null {
	const done = new Set<number>();
	const visit = (at: number, path: Set<number>): "missing" | "cycle" | null => {
		if (path.has(at)) return "cycle";
		if (done.has(at)) return null;
		const cohort = cohorts.get(at);
		if (!cohort) return "missing";
		path.add(at);
		for (const next of cohortReferences(cohort)) {
			const broken = visit(next, path);
			if (broken) return broken;
		}
		path.delete(at);
		done.add(at);
		return null;
	};
	return visit(id, new Set());
}

/**
 * Whether the person is in the cohort. `memo` keeps each cohort's answer
 * for the request, so a cohort named by several flags is worked out once.
 */
export function inCohort(
	id: number,
	context: CohortContext,
	memo: Map<number, boolean | CohortFailure> = new Map(),
): boolean | CohortFailure {
	const known = memo.get(id);
	if (known !== undefined) return known;
	const answer = brokenReference(id, context.cohorts) ?? member(id, context, memo);
	memo.set(id, answer);
	return answer;
}

/** Membership once every cohort it needs is known to be there, with no cycle. */
function member(
	id: number,
	context: CohortContext,
	memo: Map<number, boolean | CohortFailure>,
): boolean | CohortFailure {
	const known = memo.get(id);
	if (known !== undefined) return known;
	const cohort = context.cohorts.get(id) as CohortDefinition;
	let answer: boolean | CohortFailure;
	if (cohort.is_static) {
		answer = context.staticCohorts === null ? "unknown_membership" : context.staticCohorts.has(id);
	} else {
		answer = cohort.filters ? matchesGroup(cohort.filters.properties, context, memo) : false;
	}
	memo.set(id, answer);
	return answer;
}

/**
 * A group, its conditions in order: AND stops at the first that does not
 * hold, OR at the first that does, and a failure met before either fails it.
 */
function matchesGroup(
	group: CohortGroup,
	context: CohortContext,
	memo: Map<number, boolean | CohortFailure>,
): boolean | CohortFailure {
	for (const item of group.values) {
		let matched: boolean;
		if (isGroup(item)) {
			const inner = matchesGroup(item, context, memo);
			if (typeof inner === "string") return inner;
			matched = inner;
		} else if (item.type === "cohort") {
			const inner = member(item.value, context, memo);
			if (typeof inner === "string") return inner;
			matched = (item.operator === "not_in" ? !inner : inner) !== (item.negation ?? false);
		} else if (item.type === "behavioral") {
			const answer = context.behaviour ? answerBehaviour(item, context.behaviour) : "behavioural";
			if (typeof answer === "string") return answer;
			matched = answer !== (item.negation ?? false);
		} else {
			// A comparison that cannot be made is no match (`unwrap_or(false)`), then negated.
			const result = matchProperty(item, context.properties, false, context.matching);
			matched = (result === true) !== (item.negation ?? false);
		}
		if (group.type === "OR" && matched) return true;
		if (group.type === "AND" && !matched) return false;
	}
	return group.type === "AND";
}
