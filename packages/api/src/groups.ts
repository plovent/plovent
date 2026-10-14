/**
 * Group analytics in questions (API.md §5.2): a question names a group type
 * by its index, as PostHog's `group_type_index`, `math_group_type_index` and
 * `aggregation_group_type_index` do, and the query reads it by name, the key
 * events' `groups` and the groups table hold (`@plovent/query`'s
 * `groups.ts`). The project's types, by index, are its flags object's
 * (FLAGS.md §4), fetched before a question naming one is read.
 */

import { invalid } from "./errors.ts";

/** A project's group types, by index: `GET /v0/group_types`. */
export type GroupTypes = ReadonlyMap<number, string>;

const FIELDS = new Set([
	"group_type_index",
	"math_group_type_index",
	"aggregation_group_type_index",
]);

/** PostHog's `$group_N`: an event's key in the group type at index N, as event metadata or a breakdown names it. */
const GROUP_COLUMN = /^\$group_[0-4]$/;

/**
 * Whether a question, or an action it names, names a group type: then the
 * project's are fetched before it is read.
 */
export function namesGroupTypes(value: unknown): boolean {
	if (Array.isArray(value)) return value.some(namesGroupTypes);
	if (value === null || typeof value !== "object") return false;
	const record = value as Record<string, unknown>;
	if (record.type === "event_metadata") {
		const named = record.key ?? record.property;
		if (typeof named === "string" && GROUP_COLUMN.test(named)) return true;
	}
	return Object.entries(record).some(
		([key, child]) => (FIELDS.has(key) && typeof child === "number") || namesGroupTypes(child),
	);
}

/** The flags object's `{"0": "company"}`, by index. */
export function groupTypesOf(types: Readonly<Record<string, string>>): GroupTypes {
	return new Map(Object.entries(types).map(([index, name]) => [Number(index), name]));
}

/** The type an index names, or the error saying there is none. `attr` is the index's field. */
export function groupTypeAt(index: number, attr: string, types: GroupTypes | undefined): string {
	const name = types?.get(index);
	if (name === undefined) {
		throw invalid(
			"invalid_value",
			`there is no group type with the index ${index}: \`GET /v0/group_types\` lists the project's`,
			attr,
		);
	}
	return name;
}

/**
 * Whether the number an `actors` question opens counts groups, whose list
 * then needs `group:read`, where people's need `person:read`: a series that
 * names `math_group_type_index`, a question that names
 * `aggregation_group_type_index`, or a correlation whose funnel does.
 */
export function countsGroups(question: {
	question: unknown;
	series?: number | undefined;
}): boolean {
	const source = question.question as {
		series?: Array<{ math_group_type_index?: number }>;
		aggregation_group_type_index?: number;
		funnel?: { aggregation_group_type_index?: number };
	};
	if (source.aggregation_group_type_index !== undefined) return true;
	if (source.funnel?.aggregation_group_type_index !== undefined) return true;
	return source.series?.[question.series ?? 0]?.math_group_type_index !== undefined;
}
