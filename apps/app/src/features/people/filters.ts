/**
 * People found by their properties (API.md §5.7's `filters`, §5.2): each a
 * person property, an operator and a value, all of them to match. Which
 * properties and how each is compared go in the URL, so the page reopens
 * with them; the values stay on the page, as the search text does: an
 * email or an id is the person's, and an address is shared and kept.
 */

import * as v from "valibot";

import type { Question } from "../../lib/api.ts";
import { OPERATORS, type Operator, VALUELESS } from "../cohorts/conditions.ts";

/** At most, as the page offers them. */
export const MOST_FILTERS = 10;

/** One filter as the URL holds it: its property (empty until picked) and its operator. */
const Where = v.object({
	key: v.pipe(v.string(), v.maxLength(400)),
	op: v.picklist(Object.keys(OPERATORS) as Operator[]),
});
export type Where = v.InferOutput<typeof Where>;

/** The filters' keys and operators, in the URL: dropped whole where they don't parse. */
export const WhereSearch = v.fallback(
	v.optional(v.pipe(v.array(Where), v.maxLength(MOST_FILTERS))),
	undefined,
);

export type PersonFilter = NonNullable<Question<"persons">["filters"]>[number];

/** Whether a filter needs a value to be asked. */
export const needsValue = (op: Operator) => !VALUELESS.includes(op);

/** A value as the API compares it: a number where the operator compares numbers. */
function typedValue(op: Operator, value: string): string | number {
	const trimmed = value.trim();
	return (op === "gt" || op === "lt") && trimmed !== "" && Number.isFinite(Number(trimmed))
		? Number(trimmed)
		: trimmed;
}

/** Whether a filter is whole: a property picked, and a value where it needs one. */
export const isWhole = (where: Where, value: string | undefined) =>
	where.key.trim() !== "" && (!needsValue(where.op) || (value ?? "").trim() !== "");

/** The filters asked: each whole one, by its place's value; the rest left out until they are. */
export function filtersOf(
	where: readonly Where[],
	values: readonly (string | undefined)[],
): PersonFilter[] {
	return where.flatMap((one, i) =>
		isWhole(one, values[i])
			? [
					{
						type: "person" as const,
						key: one.key.trim(),
						operator: one.op,
						...(needsValue(one.op) ? { value: typedValue(one.op, values[i] ?? "") } : {}),
					} as PersonFilter,
				]
			: [],
	);
}
