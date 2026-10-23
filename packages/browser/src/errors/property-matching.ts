/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/core/src/surveys/property-matching.ts, the
 * comparisons a suppression rule's values are matched with.
 */

/** A suppression rule's operator: those Plovent's remote config sends, and the rest posthog-js compares. */
export type PropertyOperator =
	| "exact"
	| "is_not"
	| "regex"
	| "not_regex"
	| "icontains"
	| "not_icontains"
	| "gt"
	| "lt";

export const isValidRegex = (pattern: string): boolean => {
	try {
		return new RegExp(pattern) instanceof RegExp;
	} catch {
		return false;
	}
};

export const isMatchingRegex = (value: string, pattern: string): boolean => {
	if (!isValidRegex(pattern)) {
		return false;
	}

	try {
		return new RegExp(pattern).test(value);
	} catch {
		return false;
	}
};

const toLowerCase = (value: string): string => value.toLowerCase();

export const propertyComparisons: Record<
	PropertyOperator,
	(targets: string[], values: string[]) => boolean
> = {
	exact: (targets, values) => values.some((value) => targets.some((target) => value === target)),
	is_not: (targets, values) => values.every((value) => targets.every((target) => value !== target)),
	regex: (targets, values) =>
		values.some((value) => targets.some((target) => isMatchingRegex(value, target))),
	not_regex: (targets, values) =>
		values.every((value) => targets.every((target) => !isMatchingRegex(value, target))),
	icontains: (targets, values) =>
		values
			.map(toLowerCase)
			.some((value) => targets.map(toLowerCase).some((target) => value.includes(target))),
	not_icontains: (targets, values) =>
		values
			.map(toLowerCase)
			.every((value) => targets.map(toLowerCase).every((target) => !value.includes(target))),
	gt: (targets, values) =>
		values.some((value) => {
			const numValue = parseFloat(value);
			return !isNaN(numValue) && targets.some((target) => numValue > parseFloat(target));
		}),
	lt: (targets, values) =>
		values.some((value) => {
			const numValue = parseFloat(value);
			return !isNaN(numValue) && targets.some((target) => numValue < parseFloat(target));
		}),
};
