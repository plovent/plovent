/**
 * One person property filter against a person's properties, as PostHog's
 * Rust service matches it (`match_property_input` in
 * `rust/feature-flags/src/properties/property_matching.rs`). Its errors are
 * kept: Rules v1 read them as false, and Rules v2 fails the flag on them
 * (`evaluate_v2.rs`; FLAGS.md §4).
 */

import type { Zone } from "@plovent/query";
import { dateOf, propertyDate } from "./dates.ts";
import { pattern } from "./regex.ts";
import {
	canonical,
	compare,
	normalized,
	parseRequirement,
	satisfies,
	unpadded,
	versionOf,
} from "./semver.ts";
import type { Operator } from "./types.ts";
import { asciiLower, number, text, truthy, truthyOrFalsy } from "./values.ts";

export interface MatchContext {
	zone: Zone;
	now: number;
	/** PostHog's `property_matching_version: 2`. */
	explicit: boolean;
}

/** What a filter reads: a property, an operator and the value written. */
export interface PropertyFilter {
	key: string;
	/** `exact` when absent or null. */
	operator?: Operator | null;
	value?: unknown;
}

/**
 * Why a filter has no answer:
 * - `missing_context`: the property is not in a map that may be partial;
 * - `invalid_property`: a number or version comparison cannot be made;
 * - `invalid_regex`: the pattern failed as it ran.
 */
export type MatchError = "missing_context" | "invalid_property" | "invalid_regex";

/** The operators that match a missing property. */
const NEGATIVE = new Set<Operator>([
	"is_not",
	"not_icontains",
	"not_icontains_multi",
	"not_starts_with",
	"not_ends_with",
	"not_regex",
]);

function exactly(filterValue: unknown, value: unknown, explicit: boolean): boolean {
	if (!explicit && truthyOrFalsy(filterValue)) return truthy(filterValue) === truthy(value);
	if (Array.isArray(filterValue)) {
		if (filterValue.length === 0) return truthy(value);
		const target = text(value).toLowerCase();
		return filterValue.some((v) => text(v).toLowerCase() === target);
	}
	return text(filterValue).toLowerCase() === text(value).toLowerCase();
}

/**
 * Whether the property holds. `partial` says the map may lack properties the
 * person has, so a missing one cannot count as missing.
 */
export function matchProperty(
	filter: PropertyFilter,
	properties: Readonly<Record<string, unknown>>,
	partial: boolean,
	context: MatchContext,
): boolean | MatchError {
	const key = filter.key;
	const present = Object.hasOwn(properties, key);
	if (partial && !present) return "missing_context";
	const operator: Operator = filter.operator ?? "exact";
	if (operator === "is_set") return present;
	if (operator === "is_not_set") return !present;
	const expected = filter.value;
	if (expected === undefined || expected === null) return false;
	if (!present) return NEGATIVE.has(operator);
	const value = properties[key];

	switch (operator) {
		case "exact":
			return exactly(expected, value, context.explicit);
		case "is_not":
			return !exactly(expected, value, context.explicit);
		case "icontains":
		case "not_icontains": {
			const contained = asciiLower(text(value)).includes(asciiLower(text(expected)));
			return operator === "icontains" ? contained : !contained;
		}
		case "icontains_multi":
		case "not_icontains_multi": {
			const haystack = asciiLower(text(value));
			const needles = Array.isArray(expected) ? expected : [expected];
			const any = needles.some((n) => haystack.includes(asciiLower(text(n))));
			return operator === "icontains_multi" ? any : !any;
		}
		case "starts_with":
		case "not_starts_with": {
			const prefixed = asciiLower(text(value)).startsWith(asciiLower(text(expected)));
			return operator === "starts_with" ? prefixed : !prefixed;
		}
		case "ends_with":
		case "not_ends_with": {
			const suffixed = asciiLower(text(value)).endsWith(asciiLower(text(expected)));
			return operator === "ends_with" ? suffixed : !suffixed;
		}
		case "regex":
		case "not_regex": {
			// A pattern that does not compile is false here; Rules v2 refuses it first.
			const regex = pattern(text(expected));
			if (!regex) return false;
			const found = regex.test(text(value));
			return operator === "regex" ? found : !found;
		}
		case "gt":
		case "gte":
		case "lt":
		case "lte": {
			const lhs = number(value);
			const rhs = number(expected);
			if (lhs === null || rhs === null) return "invalid_property";
			if (operator === "gt") return lhs > rhs;
			if (operator === "gte") return lhs >= rhs;
			if (operator === "lt") return lhs < rhs;
			return lhs <= rhs;
		}
		case "semver_gt":
		case "semver_gte":
		case "semver_lt":
		case "semver_lte":
		case "semver_eq":
		case "semver_neq": {
			const actual = versionOf(value);
			if (!actual) return false;
			const wanted = versionOf(expected);
			if (!wanted) return "invalid_property";
			const order = compare(actual, wanted);
			if (operator === "semver_gt") return order > 0;
			if (operator === "semver_gte") return order >= 0;
			if (operator === "semver_lt") return order < 0;
			if (operator === "semver_lte") return order <= 0;
			if (operator === "semver_eq") return order === 0;
			return order !== 0;
		}
		case "semver_tilde":
		case "semver_caret":
		case "semver_wildcard": {
			const actual = versionOf(value);
			if (!actual) return false;
			const written = normalized(text(expected));
			const requirement = parseRequirement(
				operator === "semver_tilde"
					? `~${canonical(written)}`
					: operator === "semver_caret"
						? `^${canonical(written)}`
						: written.split(".").map(unpadded).join(".").replaceAll("*", "x"),
			);
			return requirement === null ? "invalid_property" : satisfies(actual, requirement);
		}
		case "is_date_exact":
		case "is_date_after":
		case "is_date_before": {
			const actual = propertyDate(value, context.zone, context.now);
			if (actual === null || typeof expected !== "string") return false;
			const bound = dateOf(expected, context.zone, context.now);
			if (bound === null) return false;
			if (operator === "is_date_before") return actual < bound;
			if (operator === "is_date_after") return actual > bound;
			return actual === bound;
		}
	}
}
