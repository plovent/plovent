/**
 * Filters as a question states them, checked and made ready for SQL. API.md
 * §5.2 says what each means; `@plovent/query`'s `filters.ts` makes the
 * SQL.
 *
 * Checked here, so the error can name the field: each operator's value is of
 * the kind it compares, a regular expression is one R2 SQL can run, and a
 * date is read on the question's clock. Where PostHog treats a filter it
 * cannot read as matching everything, this refuses it.
 */

import {
	type BehaviouralCondition,
	behaviourOf as behaviourAt,
	type CohortCondition,
	type CohortGroup,
} from "@plovent/flags";
import {
	type ActionSpec,
	allOf,
	type Behaviour,
	type CohortNode,
	type CohortPlan,
	type Count,
	DATED_AHEAD_MS,
	FilterProblem,
	type FilterNode,
	GROUP_KEY_COLUMN,
	INSTANT_FORMS,
	instantAt,
	isSessionProperty,
	type PathCleaning,
	type PropertyFilter,
	readPropertyFilter,
	type SqlExpression,
	UTC,
} from "@plovent/query";
import { type ExpressionUse, hasParser, SqlError, sqlExpression } from "@plovent/sql";
import { COLUMN_PROPERTIES } from "@plovent/schema";
import type * as v from "valibot";
import { type Actions, actionNamed } from "./actions.ts";
import { type Cohorts, MAX_STATIC_MEMBERS } from "./cohorts.ts";
import { invalid, notConfigured } from "./errors.ts";
import { groupTypeAt, type GroupTypes } from "./groups.ts";
import type { BehavioralFilterInput, CohortFilterInput, Filter, Filters } from "./schema.ts";
import { type Clock, instantOf } from "./time.ts";

type FilterInput = Exclude<v.InferOutput<typeof Filter>, { type: "cohort" | "behavioral" }>;
type CohortInput = v.InferOutput<typeof CohortFilterInput>;
type BehavioralInput = v.InferOutput<typeof BehavioralFilterInput>;

/** What filters may name beyond an event's and a person's properties, and what reading them needs. */
export interface FilterContext {
	/** The cohorts they name, fetched beforehand (`cohorts.ts`). */
	cohorts?: Cohorts | undefined;
	/** Whether session properties may be filtered: trends, funnels and web analytics questions. */
	sessions?: boolean | undefined;
	/**
	 * The project's group types, which a group property's `group_type_index`
	 * names (`groups.ts`), fetched where a question, an action or a cohort it
	 * names gives one. `"later"`: the filters are kept, to be read when a
	 * question names them, as an action's steps' are, so any index will do.
	 */
	groupTypes?: GroupTypes | "later" | undefined;
	/** The actions they name, fetched beforehand (`actions.ts`): a behavioral filter's. */
	actions?: Actions | undefined;
	/** The project's path cleaning filters (`settings.ts`), which `is_cleaned_path_exact` cleans by. */
	pathCleaning?: readonly PathCleaning[] | undefined;
}

/**
 * Refuses an event property a question would read as missing: one ingest
 * keeps in a column of its own that holds no one value to compare
 * (`COLUMN_PROPERTIES`). SQL reads it there, and so does an events list's
 * `columns`, so the refusal says where, rather than answer as if no event had
 * it. Filters, breakdowns, a series' property and property values all ask
 * here, so each is refused alike.
 */
export function askable(property: { type: string; key: string }, attr: string): void {
	if (property.type !== "event" || !Object.hasOwn(COLUMN_PROPERTIES, property.key)) return;
	throw invalid(
		"invalid_value",
		`\`${property.key}\` is kept in the events table's \`${COLUMN_PROPERTIES[property.key]}\` column, which a question does not filter, break down or count by: ask SQL (\`POST /v0/sql\`), which reads it as \`properties.${property.key}\``,
		attr,
	);
}

function one(
	filter: FilterInput,
	attr: string,
	clock: Clock,
	context: FilterContext,
): PropertyFilter {
	if (filter.type === "sql") throw new Error("a SQL filter is read by `node`");
	if (filter.type === "group") {
		const { group_type_index: index, ...rest } = filter;
		const group_type =
			context.groupTypes === "later"
				? String(index)
				: groupTypeAt(index, `${attr}.group_type_index`, context.groupTypes);
		return readable(() => readPropertyFilter({ ...rest, group_type }, attr, clock));
	}
	if (filter.type === "event_metadata") {
		// PostHog's `$group_N`: the event's key in the group type at index N.
		const index = GROUP_KEY_COLUMN.exec(filter.key)?.[1];
		if (index !== undefined) {
			const group_type =
				context.groupTypes === "later"
					? index
					: groupTypeAt(Number(index), `${attr}.key`, context.groupTypes);
			return readable(() => readPropertyFilter({ ...filter, group_type }, attr, clock));
		}
	}
	if (filter.type === "session") {
		if (!context.sessions) {
			throw invalid(
				"invalid_value",
				"a session property filters trends, funnels, recordings and web analytics questions, `web_overview` and `web_stats`",
				`${attr}.type`,
			);
		}
		if (!isSessionProperty(filter.key)) {
			throw invalid(
				"invalid_value",
				`\`${filter.key}\` is not one of PostHog's session properties, such as \`$channel_type\`, \`$entry_pathname\` or \`$session_duration\``,
				`${attr}.key`,
			);
		}
	}
	askable(filter, `${attr}.key`);
	const input = { ...filter, type: filter.type };
	const read = readable(() => readPropertyFilter(input, attr, clock));
	return read.operator === "is_cleaned_path_exact"
		? { ...read, cleaning: context.pathCleaning ?? [] }
		: read;
}

/** What reading a filter found wrong, as the API says it: naming the field. */
export function readable<T>(read: () => T): T {
	try {
		return read();
	} catch (error) {
		if (error instanceof FilterProblem) throw invalid(error.code, error.message, error.attr);
		throw error;
	}
}

type Node = FilterInput | CohortInput | BehavioralInput | { any: Node[] } | { all: Node[] };

function node(input: Node, attr: string, clock: Clock, context: FilterContext): FilterNode {
	if ("any" in input)
		return { any: input.any.map((child, i) => node(child, `${attr}.any[${i}]`, clock, context)) };
	if ("all" in input)
		return { all: input.all.map((child, i) => node(child, `${attr}.all[${i}]`, clock, context)) };
	if (input.type === "behavioral") return behavioralOf(input, attr, clock, context);
	if (input.type === "sql") return sqlFilterOf(input.key, attr);
	if (input.type === "cohort") {
		return {
			type: "cohort",
			not_in: input.operator === "not_in",
			plan: planOf(input.value, `${attr}.value`, clock, context, new Set()),
		};
	}
	return one(input, attr, clock, context);
}

/** A question's filters, all of which must hold: undefined when there are none. */
export function readFilters(
	filters: v.InferOutput<typeof Filters> | undefined,
	attr: string,
	clock: Clock,
	context: FilterContext = {},
): FilterNode | undefined {
	if (!filters || filters.length === 0) return undefined;
	const nodes = filters.map((filter, i) => node(filter as Node, `${attr}[${i}]`, clock, context));
	return nodes.length === 1 ? nodes[0] : { all: nodes };
}

/**
 * A series', step's or entity's own filters: its `filters`, and PostHog's name
 * for an EventsNode's, `properties`. Both may be sent; all must hold.
 */
export function readOwnFilters(
	given: {
		filters?: v.InferOutput<typeof Filters> | undefined;
		properties?: v.InferOutput<typeof Filters> | undefined;
	},
	at: string,
	clock: Clock,
	context: FilterContext = {},
): FilterNode | undefined {
	const nodes = [
		readFilters(given.filters, `${at}.filters`, clock, context),
		readFilters(given.properties, `${at}.properties`, clock, context),
	].filter((node): node is FilterNode => node !== undefined);
	if (nodes.length <= 1) return nodes[0];
	return { all: nodes };
}

/**
 * Filters kept to be read later, as an action's steps' and the project's
 * test account filters are: each property filter checked now as a question
 * will read it; a cohort's, when one does, against the cohorts then, and a
 * group property's type against the project's. What a person did is a
 * question's own filter: `behavioral` says why not here.
 */
export function checkFilters(
	filters: readonly unknown[],
	attr: string,
	clock: Clock,
	{
		// PostHog's own refusal: one naming the action would read the action within itself.
		behavioral = "an action's step does not filter by what its person did: a question's filters do",
		sessions = false,
	}: {
		behavioral?: string;
		/** Whether a session property may be kept: one a question reading no session refuses then. */
		sessions?: boolean;
	} = {},
): void {
	const walk = (input: Node, at: string): void => {
		if ("any" in input) return input.any.forEach((child, i) => walk(child, `${at}.any[${i}]`));
		if ("all" in input) return input.all.forEach((child, i) => walk(child, `${at}.all[${i}]`));
		if (input.type === "behavioral") throw invalid("invalid_value", behavioral, `${at}.type`);
		if (input.type === "sql") sqlFilterOf(input.key, at);
		else if (input.type !== "cohort") one(input, at, clock, { groupTypes: "later", sessions });
	};
	filters.forEach((filter, i) => walk(filter as Node, `${attr}[${i}]`));
}

/**
 * PostHog's `hogql` filter, in this API's SQL (§6): a boolean over the
 * event, its `key`. Where it cannot be read, the error says where in it.
 */
export function sqlFilterOf(text: string, attr: string): FilterNode {
	return { type: "sql", expression: expressionOf(text, "filter", `${attr}.key`) };
}

/** An expression in this API's SQL, read for a question: `attr` names it. */
export function expressionOf(text: string, use: ExpressionUse, attr: string): SqlExpression {
	if (!hasParser()) {
		throw notConfigured(
			"an expression in SQL needs SQL's parser, which this deployment has not been given",
		);
	}
	try {
		return sqlExpression(text, use);
	} catch (error) {
		if (!(error instanceof SqlError)) throw error;
		const at = error.line === undefined ? "" : ` (line ${error.line}, column ${error.column})`;
		throw invalid(
			"invalid_value",
			`\`${attr}\` is no expression this reads${at}: ${error.message}`,
			attr,
		);
	}
}

// ---------------------------------------------------------------------------
// What the person did: PostHog's inline behavioral filter
// (`_behavioral_property_to_expr` in `posthog/hogql/property.py` at
// `6e7cc9f`), as the people who did it, from the events.

/** The person whose event it is did, or did not, do something in a window. */
function behavioralOf(
	input: BehavioralInput,
	attr: string,
	clock: Clock,
	context: FilterContext,
): FilterNode {
	const zone = clock.zone ?? UTC;
	// PostHog's `relative_date_parse`: `-7d` is seven days ago, to the millisecond.
	const instant = (value: string, field: string) => {
		const at = instantAt(value, "from", clock, true);
		if (at === null) {
			throw invalid(
				"invalid_value",
				`\`${attr}.${field}\` must be ${INSTANT_FORMS}`,
				`${attr}.${field}`,
			);
		}
		return new Date(at);
	};
	let from: Date;
	if (input.explicit_datetime) from = instant(input.explicit_datetime, "explicit_datetime");
	else if (input.time_value && input.time_interval) {
		from = new Date(zone.add(clock.now, input.time_interval, -input.time_value));
	} else {
		// PostHog's: one with no window would read every event there is.
		throw invalid(
			"missing_field",
			"a behavioral filter needs a window: `time_value` and `time_interval`, or `explicit_datetime`",
			attr,
		);
	}
	// No end of its own: every event, however far ahead ingest keeps one dated.
	const to = input.explicit_datetime_to
		? instant(input.explicit_datetime_to, "explicit_datetime_to")
		: new Date(clock.now + DATED_AHEAD_MS + 1);
	let event: string | null = String(input.key);
	let own: FilterNode | undefined;
	if (input.event_type === "actions") {
		if (typeof input.key !== "number") {
			throw invalid("invalid_value", "an action is named by its id", `${attr}.key`);
		}
		if (!context.actions?.has(input.key)) {
			throw invalid(
				"invalid_value",
				`Action '${input.key}' in behavioral filter not found`,
				`${attr}.key`,
			);
		}
		own = {
			type: "action",
			action: actionNamed(input.key, `${attr}.key`, clock, context.actions, context)
				.action as ActionSpec,
		};
		event = null;
	}
	const filters = allOf(
		own,
		readFilters(input.event_filters ?? undefined, `${attr}.event_filters`, clock, context),
	);
	let count: Count | undefined;
	if (input.value === "performed_event_multiple") {
		if (!input.operator_value) {
			throw invalid(
				"missing_field",
				"`performed_event_multiple` counts: `operator_value` says how many times",
				`${attr}.operator_value`,
			);
		}
		const operator = input.operator === "eq" || !input.operator ? "exact" : input.operator;
		count = { operator, value: input.operator_value };
	}
	const behaviour: Behaviour = {
		kind: "performed",
		event,
		window: { from, to },
		after: true,
		...(count ? { count } : {}),
		...(filters ? { filters } : {}),
	};
	return { type: "cohort", not_in: input.negation === true, plan: { behaved: behaviour } };
}

/** A cohort's people, as a breakdown by cohort reads them: `attr` names it. */
export function cohortPlanOf(
	id: number,
	attr: string,
	clock: Clock,
	context: FilterContext,
): CohortPlan {
	return planOf(id, attr, clock, context, new Set());
}

// ---------------------------------------------------------------------------
// Cohorts: who is in one, as the query reads it (`@plovent/query`'s
// `cohorts.ts`), from the cohort's definition, on the question's clock.

/** A cohort's people: its conditions, or the people added to it. `attr` is the filter's, for errors. */
function planOf(
	id: number,
	attr: string,
	clock: Clock,
	context: FilterContext,
	path: Set<number>,
): CohortPlan {
	const loaded = context.cohorts?.get(id);
	if (!loaded) throw invalid("invalid_value", `there is no cohort with the id ${id}`, attr);
	if (path.has(id))
		throw invalid("invalid_value", `cohort ${id} names itself, round a cycle`, attr);
	const { definition } = loaded;
	if (definition.is_static) {
		if (loaded.tooMany || !loaded.members) {
			throw invalid(
				"invalid_value",
				`cohort ${id} has more than ${MAX_STATIC_MEMBERS.toLocaleString("en")} people, the most a question lists by hand`,
				attr,
			);
		}
		return { static: loaded.members };
	}
	if (!definition.filters) return { conditions: { all: [] } };
	const inner = new Set([...path, id]);
	return { conditions: groupOf(definition.filters.properties, id, attr, clock, context, inner) };
}

function groupOf(
	group: CohortGroup,
	id: number,
	attr: string,
	clock: Clock,
	context: FilterContext,
	path: Set<number>,
): CohortNode {
	const children = group.values.map((item) =>
		"values" in item
			? groupOf(item, id, attr, clock, context, path)
			: conditionOf(item, id, attr, clock, context, path),
	);
	return group.type === "OR" ? { any: children } : { all: children };
}

function conditionOf(
	condition: CohortCondition,
	id: number,
	attr: string,
	clock: Clock,
	context: FilterContext,
	path: Set<number>,
): CohortNode {
	const negated = condition.negation ?? false;
	if (condition.type === "cohort") {
		return {
			cohort: planOf(condition.value, attr, clock, context, path),
			not_in: condition.operator === "not_in",
			negated,
		};
	}
	if (condition.type === "behavioral") {
		return { behaviour: behaviourOf(condition, id, attr, clock, context), negated };
	}
	const operator = condition.operator ?? "exact";
	return {
		person: one(
			{
				type: "person",
				key: condition.key,
				operator,
				...(condition.value === undefined ? {} : { value: condition.value }),
			} as FilterInput,
			attr,
			clock,
			{},
		),
		negated,
	};
}

/**
 * A cohort's behavioural conditions, checked when it is written as a
 * question would read them: each date in a form a question takes, and each
 * event filter one a question can run. `attr`s are the cohort's.
 */
export function checkBehaviour(filters: unknown, clock: Clock): void {
	const walk = (item: unknown, attr: string) => {
		if (item === null || typeof item !== "object") return;
		const record = item as Record<string, unknown>;
		if (Array.isArray(record.values)) {
			record.values.forEach((child, i) => walk(child, `${attr}.values[${i}]`));
			return;
		}
		if (record.type !== "behavioral") return;
		for (const field of ["explicit_datetime", "explicit_datetime_to"]) {
			const value = record[field];
			if (typeof value === "string") instantOf(value, "from", clock, `${attr}.${field}`);
		}
		const events = Array.isArray(record.event_filters) ? record.event_filters : [];
		events.forEach((filter, i) => node(filter as Node, `${attr}.event_filters[${i}]`, clock, {}));
	};
	const properties = (filters as { properties?: unknown } | null)?.properties;
	walk(properties, "filters.properties");
}

/**
 * What a behavioural condition asks, its windows resolved as PostHog's
 * cohort query resolves them (`behaviourOf` in `@plovent/flags`, which
 * flags answer by too), its event filters read as a question's are.
 */
function behaviourOf(
	condition: BehaviouralCondition,
	id: number,
	attr: string,
	clock: Clock,
	context: FilterContext,
): Behaviour {
	// An action it names may filter by a group's properties, of the project's types.
	const reading: FilterContext = { groupTypes: context.groupTypes };
	return readable(() =>
		behaviourAt(condition, clock, {
			attr,
			id,
			filter: (filter, at) => node(filter as Node, at, clock, reading),
		}),
	);
}
