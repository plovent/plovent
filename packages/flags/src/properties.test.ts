/**
 * Ported from PostHog's rust/feature-flags/src/properties/property_matching.rs
 * (tests), master c298eda5, MIT, © PostHog Inc.
 *
 * One `describe` per Rust test function, its assertions one for one, against
 * `matchProperty`, or against `dates.ts` where Rust calls its date parsers
 * directly.
 * - Rust's errors are kept, as `matchProperty` keeps them: `MissingProperty`
 *   is `missing_context`, `ValidationError` is `invalid_property`, and
 *   `InvalidRegexPattern` is `invalid_regex`.
 * - Rust passes `partial_props = true` to most assertions, but it changes the
 *   answer only when the key is missing, where Rust errs before it reads the
 *   operator (`property_matching.rs:216`, so `is_not_set`'s own check at
 *   `:234` is never reached without the key). Those assertions, and the one
 *   on `is_not_set` with the key present, run with `partial` here
 *   (`partialProps`); the rest run without it.
 * - Rust's tests of `between`/`not_between` and of `person_metadata` filters
 *   are left out: Rules v2 has no such operator or property type.
 * - Rust's tests of `fancy-regex`'s lookaround and backreferences keep
 *   PostHog's answers, and assert RE2's instead (`beyondRe2`).
 * - Where Rust reads the clock, `NOW` stands in.
 */

import { Zone } from "@plovent/query";
import { describe, expect, it } from "vitest";
import { dateOf, propertyDate } from "./dates.ts";
import { type MatchError, matchProperty, type PropertyFilter } from "./properties.ts";
import { pattern } from "./regex.ts";
import type { Operator } from "./types.ts";

const NOW = Date.UTC(2026, 8, 28, 12, 34, 56, 789);
const DAY = 86_400_000;
const UTC = Zone.of("UTC");
const PACIFIC = Zone.of("America/Los_Angeles");
const TOKYO = Zone.of("Asia/Tokyo");

type Properties = Record<string, unknown>;
type Row = [properties: Properties, expected: boolean | MatchError];

/** A person filter, as the Rust tests build one; no operator is `exact`. */
const person = (key: string, value: unknown, operator?: Operator): PropertyFilter => ({
	key,
	value,
	operator,
});

/**
 * Rust's `match_property`, in UTC with explicit exact matching and full props
 * unless told otherwise.
 */
const match = (
	filter: PropertyFilter,
	properties: Properties,
	zone = UTC,
	explicit = true,
	partial = false,
) => matchProperty(filter, properties, partial, { zone, now: NOW, explicit });

/** Assertions of one filter against several property maps, an `it` each. */
function rows(name: string, filter: PropertyFilter, cases: Row[], partial = false): void {
	it.each(cases)(`${name}, %j: %s`, (properties, expected) => {
		expect(match(filter, properties, UTC, true, partial)).toBe(expected);
	});
}

/** `rows` under `partial_props = true`, where a missing key is Rust's `MissingProperty`. */
const partialProps = (name: string, filter: PropertyFilter, cases: Row[]) =>
	rows(`${name}, partial_props`, filter, cases, true);

/** Rust's `match_exact_value_with_semantics`. */
const matchExactValue = (
	filterValue: unknown,
	userValue: unknown,
	operator: Operator,
	explicit = true,
) => match(person("key", filterValue, operator), { key: userValue }, UTC, explicit);

/** chrono's `to_rfc3339` in UTC: `+00:00`, and a fraction only if there is one. */
const rfc3339 = (at: number) => new Date(at).toISOString().replace(/(?:\.000)?Z$/, "+00:00");

describe("test_match_properties_exact_with_partial_props", () => {
	const propertyA = person("key", "value");
	rows("property_a", propertyA, [
		[{ key: "value" }, true],
		[{ key: "value2" }, false],
		[{ key: "" }, false],
		[{ key: null }, false],
	]);
	// Rust's `is_err()` on the first map, then its `expect_err()`, which names
	// `MissingProperty`.
	partialProps("property_a", propertyA, [
		[{ key2: "value" }, "missing_context"],
		[{ key2: "value" }, "missing_context"],
		[{}, "missing_context"],
	]);

	rows("property_b", person("key", "value", "exact"), [
		[{ key: "value" }, true],
		[{ key: "value2" }, false],
	]);

	const propertyC = person("key", ["value1", "value2", "value3"], "exact");
	rows("property_c", propertyC, [
		[{ key: "value1" }, true],
		[{ key: "value2" }, true],
		[{ key: "value3" }, true],
		[{ key: "value4" }, false],
	]);
	partialProps("property_c", propertyC, [[{ key2: "value" }, "missing_context"]]);
});

describe("test_match_properties_exact_array_is_case_insensitive", () => {
	const property = person("country", ["US", "CA", "Uk"], "exact");
	it.each<[string, boolean]>([
		["us", true],
		["Us", true],
		["US", true],
		["ca", true],
		["uk", true],
		["UK", true],
		["de", false],
	])("user_value = %s: %s", (userValue, expected) => {
		expect(match(property, { country: userValue })).toBe(expected);
	});
});

describe("test_match_properties_exact_scalar_values_do_not_use_truthiness", () => {
	it.each<[string, unknown, unknown, boolean]>([
		["bool false matches bool false", false, false, true],
		["bool false matches uppercase false string", false, "FALSE", true],
		["mixed case false string matches bool false", "FaLsE", false, true],
		["bool true matches bool true", true, true, true],
		["bool true matches uppercase true string", true, "TRUE", true],
		["mixed case true string matches bool true", "TrUe", true, true],
		["bool false does not match bool true", false, true, false],
		["bool false does not match true string", false, "true", false],
		["zero does not coerce to false", false, 0, false],
		["null does not coerce to false", false, null, false],
		["empty string does not coerce to false", false, "", false],
		["arbitrary string does not coerce to false", false, "banana", false],
		["one does not coerce to true", true, 1, false],
		["arbitrary string does not coerce to true", true, "banana", false],
		["bool true does not match bool array", true, [true], false],
		["bool true does not match empty array", true, [], false],
	])("%s", (_name, filterValue, userValue, expected) => {
		expect(matchExactValue(filterValue, userValue, "exact")).toBe(expected);
		expect(matchExactValue(filterValue, userValue, "is_not")).toBe(!expected);
	});
});

describe("test_match_properties_exact_legacy_behavior_without_rollout", () => {
	it.each<[string, unknown, unknown]>([
		["arbitrary string remains false-like", false, "banana"],
		["zero remains false-like", false, 0],
		["null remains false-like", false, null],
		["empty string remains false-like", false, ""],
		["boolean array keeps aggregate truthiness", ["false"], "banana"],
	])("%s", (_name, filterValue, userValue) => {
		expect(matchExactValue(filterValue, userValue, "exact", false)).toBe(true);
		expect(matchExactValue(filterValue, userValue, "is_not", false)).toBe(false);
	});
});

describe("test_match_properties_exact_boolean_arrays_use_any_membership", () => {
	it.each<[string, unknown, unknown, boolean]>([
		["boolean strings contain bool true", ["true", "false"], true, true],
		["boolean strings contain uppercase true string", ["true", "false"], "TRUE", true],
		["boolean strings contain bool false", ["true", "false"], false, true],
		["boolean strings contain false string", ["true", "false"], "false", true],
		["boolean strings do not contain arbitrary string", ["true", "false"], "pro", false],
		["false string does not match arbitrary string", ["false"], "banana", false],
		["string membership is case insensitive", ["FREE", "PRO"], "pro", true],
	])("%s", (_name, filterValue, userValue, expected) => {
		expect(matchExactValue(filterValue, userValue, "exact")).toBe(expected);
		expect(matchExactValue(filterValue, userValue, "is_not")).toBe(!expected);
	});
});

describe("test_match_properties_exact_empty_array_preserves_existing_behavior", () => {
	it.each<[string, unknown, boolean]>([
		["empty filter keeps bool true match", true, true],
		["empty filter keeps true string match", "true", true],
		["empty filter keeps bool false mismatch", false, false],
		["empty filter keeps arbitrary string mismatch", "banana", false],
		["empty filter keeps empty array match", [], true],
		["empty filter keeps truthy array match", [true], true],
	])("%s", (_name, userValue, expected) => {
		expect(matchExactValue([], userValue, "exact")).toBe(expected);
		expect(matchExactValue([], userValue, "is_not")).toBe(!expected);
	});
});

describe("test_match_properties_is_not", () => {
	const propertyA = person("key", "value", "is_not");
	rows("property_a", propertyA, [
		[{ key: "value2" }, true],
		[{ key: "" }, true],
		[{ key: null }, true],
	]);
	partialProps("property_a", propertyA, [[{ key2: "value1" }, "missing_context"]]);

	const propertyC = person("key", ["value1", "value2", "value3"], "is_not");
	rows("property_c", propertyC, [
		[{ key: "value4" }, true],
		[{ key: "value5" }, true],
		[{ key: "value6" }, true],
		[{ key: "" }, true],
		[{ key: null }, true],
		[{ key: "value2" }, false],
		[{ key: "value3" }, false],
		[{ key: "value1" }, false],
	]);
	partialProps("property_c", propertyC, [[{ key2: "value1" }, "missing_context"]]);
});

describe("test_match_properties_is_set", () => {
	const propertyA = person("key", "value", "is_set");
	rows("property_a", propertyA, [
		[{ key: "value" }, true],
		[{ key: "value2" }, true],
		[{ key: "" }, true],
		[{ key: null }, true],
	]);
	partialProps("property_a", propertyA, [
		[{ key2: "value1" }, "missing_context"],
		[{}, "missing_context"],
	]);
});

describe("test_match_properties_icontains", () => {
	rows("property_a", person("key", "valUe", "icontains"), [
		[{ key: "value" }, true],
		[{ key: "value2" }, true],
		[{ key: "value3" }, true],
		[{ key: "vaLue4" }, true],
		[{ key: "343tfvalue5" }, true],
		[{ key: "Alakazam" }, false],
		[{ key: 123 }, false],
	]);

	rows("property_b", person("key", "3", "icontains"), [
		[{ key: "3" }, true],
		[{ key: 323 }, true],
		[{ key: "val3" }, true],
		[{ key: "three" }, false],
	]);
});

describe("test_match_properties_starts_with", () => {
	const propertyStartsWith = person("key", "Val", "starts_with");
	rows("property_starts_with", propertyStartsWith, [
		[{ key: "value" }, true],
		[{ key: "VALUE" }, true],
		[{ key: "prevalue" }, false],
		[{ key: "Alakazam" }, false],
	]);

	rows("property_starts_with_numeric", person("key", "3", "starts_with"), [
		[{ key: 323 }, true],
		[{ key: 123 }, false],
	]);

	const propertyNotStartsWith = person("key", "Val", "not_starts_with");
	rows("property_not_starts_with", propertyNotStartsWith, [
		[{ key: "value" }, false],
		[{ key: "Alakazam" }, true],
	]);

	// Missing property, full props.
	rows("property_starts_with", propertyStartsWith, [[{ key2: "value" }, false]]);
	rows("property_not_starts_with", propertyNotStartsWith, [[{ key2: "value" }, true]]);
});

describe("test_match_properties_ends_with", () => {
	const propertyEndsWith = person("key", "Lue", "ends_with");
	rows("property_ends_with", propertyEndsWith, [
		[{ key: "value" }, true],
		[{ key: "VALUE" }, true],
		[{ key: "valueish" }, false],
		[{ key: "Alakazam" }, false],
	]);

	rows("property_ends_with_numeric", person("key", "3", "ends_with"), [
		[{ key: 323 }, true],
		[{ key: 321 }, false],
	]);

	const propertyNotEndsWith = person("key", "Lue", "not_ends_with");
	rows("property_not_ends_with", propertyNotEndsWith, [
		[{ key: "value" }, false],
		[{ key: "Alakazam" }, true],
	]);

	// Missing property, full props.
	rows("property_ends_with", propertyEndsWith, [[{ key2: "value" }, false]]);
	rows("property_not_ends_with", propertyNotEndsWith, [[{ key2: "value" }, true]]);
});

describe("test_match_properties_regex", () => {
	rows("property_a", person("key", String.raw`\.com$`, "regex"), [
		[{ key: "value.com" }, true],
		[{ key: "value2.com" }, true],
		[{ key: ".com343tfvalue5" }, false],
		[{ key: "Alakazam" }, false],
		[{ key: 123 }, false],
	]);

	rows("property_b", person("key", "3", "regex"), [
		[{ key: "3" }, true],
		[{ key: 323 }, true],
		[{ key: "val3" }, true],
		[{ key: "three" }, false],
	]);

	// An invalid pattern.
	rows("property_c", person("key", "?*", "regex"), [
		[{ key: "value" }, false],
		[{ key: "value2" }, false],
	]);

	// A filter value that is not a string.
	rows("property_d", person("key", 4, "regex"), [
		[{ key: "4" }, true],
		[{ key: 4 }, true],
		[{ key: "value" }, false],
	]);
});

describe("test_match_properties_math_operators", () => {
	rows("property_a", person("key", 1, "gt"), [
		[{ key: 2 }, true],
		[{ key: 3 }, true],
		[{ key: 0 }, false],
		[{ key: -1 }, false],
		[{ key: "23" }, true],
	]);

	rows("property_b", person("key", 1, "lt"), [
		[{ key: 0 }, true],
		[{ key: -1 }, true],
		[{ key: -3 }, true],
		[{ key: 1 }, false],
		[{ key: "1" }, false],
		[{ key: "3" }, false],
	]);

	rows("property_c", person("key", 1, "gte"), [
		[{ key: 1 }, true],
		[{ key: 2 }, true],
		[{ key: 0 }, false],
		[{ key: -1 }, false],
		[{ key: "3" }, true],
	]);

	rows("property_d", person("key", "43", "lt"), [
		[{ key: "41" }, true],
		[{ key: "42" }, true],
		[{ key: 42 }, true],
		[{ key: "43" }, false],
		[{ key: "44" }, false],
		[{ key: 44 }, false],
	]);

	// Rust's commented-out assertions on property_e and property_f are not ported.
	rows("property_e", person("key", "30", "lt"), [
		[{ key: "29" }, true],
		[{ key: 100 }, false],
	]);
});

describe("test_none_property_value_with_all_operators", () => {
	rows("property_a", person("key", "null", "is_not"), [
		[{ key: null }, false],
		[{ key: "non" }, true],
	]);

	rows("property_b", person("key", null, "is_set"), [[{ key: null }, true]]);

	rows("property_c", person("key", "nu", "icontains"), [
		[{ key: null }, true],
		[{ key: "smh" }, false],
	]);

	rows("property_d", person("key", "Nu", "regex"), [[{ key: null }, false]]);

	rows("property_d_upper_case", person("key", "Nu", "regex"), [[{ key: null }, false]]);
});

describe("test_match_properties_all_operators_with_full_props", () => {
	rows("property_a", person("key", "value"), [
		[{ key2: "value" }, false],
		[{}, false],
	]);

	rows("property_exact", person("key", ["value1", "value2", "value3"], "exact"), [
		[{ key2: "value" }, false],
	]);

	rows("property_is_set", person("key", "value", "is_set"), [[{ key2: "value" }, false]]);

	const propertyIsNotSet = person("key", null, "is_not_set");
	rows("property_is_not_set", propertyIsNotSet, [
		[{ key2: "value" }, true],
		[{ key: "value" }, false],
	]);
	// With partial_props and the key present, Rust answers as it does without;
	// without the key, it errs before it reads the operator.
	partialProps("property_is_not_set", propertyIsNotSet, [
		[{ key: "value" }, false],
		[{ key2: "value" }, "missing_context"],
	]);

	rows("property_icontains", person("key", "valUe", "icontains"), [[{ key2: "value" }, false]]);

	rows("property_not_icontains", person("key", "valUe", "not_icontains"), [
		[{ key2: "value" }, true],
	]);

	rows("property_regex", person("key", String.raw`\.com$`, "regex"), [
		[{ key2: "value.com" }, false],
	]);

	rows("property_not_regex", person("key", String.raw`\.com$`, "not_regex"), [
		[{ key2: "value.com" }, true],
	]);

	rows("property_gt", person("key", 1, "gt"), [[{ key2: 2 }, false]]);

	rows("property_gte", person("key", 1, "gte"), [[{ key2: 2 }, false]]);

	rows("property_lt", person("key", 1, "lt"), [[{ key2: 0 }, false]]);

	rows("property_lte", person("key", 1, "lte"), [[{ key2: 0 }, false]]);

	rows("property_is_date_before", person("key", "2021-01-01", "is_date_before"), [
		[{ key2: "2021-01-02" }, false],
	]);

	rows("property_is_date_after", person("joined_at", "2023-06-04", "is_date_after"), [
		[{ joined_at: "2025-01-24T23:20:24.865148+00:00" }, true],
		[{ joined_at: "2023-01-24T23:20:24.865148+00:00" }, false],
	]);
});

describe("test_match_properties_exact_date", () => {
	const exactDate = "2024-03-21T00:00:00Z";
	rows("property_exact", person("date", exactDate, "is_date_exact"), [
		[{ date: exactDate }, true],
		[{ date: "2024-03-22T00:00:00Z" }, false],
		[{ date: 1710979200 }, true],
		[{ date: "1710979200" }, true],
		[{ date: "invalid-date" }, false],
		// Rust's `1710979200.0`, a float.
		[{ date: 1710979200.0 }, true],
	]);
});

describe("test_match_properties_date_after_with_timestamp", () => {
	const property = person("date", "2027-03-21T00:00:00Z", "is_date_after");
	it.each<[string, unknown, boolean]>([
		["numeric timestamp after target date", 1836277747, true],
		["string timestamp after target date", "1836277747", true],
		["numeric timestamp before target date", 1747793088, false],
		["string timestamp before target date", "1747793088", false],
	])("%s", (_name, inputValue, expected) => {
		expect(match(property, { date: inputValue })).toBe(expected);
	});
});

describe("test_match_properties_relative_date", () => {
	const propertyRelative = person("joined_at", "-3d", "is_date_before");
	const fourDaysAgo = NOW - 4 * DAY;
	const twoDaysAgo = NOW - 2 * DAY;
	rows("property_relative", propertyRelative, [
		[{ joined_at: rfc3339(fourDaysAgo) }, true],
		[{ joined_at: rfc3339(twoDaysAgo) }, false],
		[{ joined_at: Math.floor(fourDaysAgo / 1000) }, true],
		[{ joined_at: "invalid-date" }, false],
		[{ joined_at: null }, false],
	]);
	partialProps("property_relative", propertyRelative, [[{}, "missing_context"]]);
});

describe("test_parse_timestamp_in_seconds_as_date", () => {
	it("reads epoch seconds, as a number and as text", () => {
		const expectedDate = Date.parse("2028-03-10T05:09:07Z");
		const timestampNumber = 1836277747;
		const timestampString = String(timestampNumber);
		expect(propertyDate(timestampNumber, UTC, NOW)).toBe(expectedDate);
		expect(propertyDate(timestampString, UTC, NOW)).toBe(expectedDate);
	});
});

describe("test_parse_timestamp_with_fractional_milliseconds_as_date", () => {
	it("reads fractional epoch seconds, as a number and as text", () => {
		// The port keeps milliseconds: Rust's `07.867530107` is `07.867` here.
		const expectedDate = Date.parse("2028-03-10T05:09:07.867Z");
		expect(propertyDate(1836277747.86753, UTC, NOW)).toBe(expectedDate);
		expect(propertyDate("1836277747.86753", UTC, NOW)).toBe(expectedDate);
	});
});

describe("test_parse_iso8601_with_milliseconds_no_timezone", () => {
	it("reads a naive time with milliseconds in the team's zone", () => {
		const date = dateOf("2025-12-19T00:00:00.000", UTC, NOW);
		expect(date, "Should be able to parse ISO 8601 with milliseconds").not.toBeNull();
		const parsedDate = new Date(date as number);
		expect(parsedDate.getUTCFullYear()).toBe(2025);
		expect(parsedDate.getUTCMonth() + 1).toBe(12);
		expect(parsedDate.getUTCDate()).toBe(19);
		expect(parsedDate.getUTCHours()).toBe(0);
		expect(parsedDate.getUTCMinutes()).toBe(0);
		expect(parsedDate.getUTCSeconds()).toBe(0);
	});
});

describe("test_parse_iso8601_with_variable_millisecond_precision", () => {
	it.each(["2025-12-19T00:00:00.5", "2025-12-19T00:00:00.12", "2025-12-19T00:00:00.123"])(
		"reads %s",
		(value) => {
			expect(dateOf(value, UTC, NOW)).not.toBeNull();
		},
	);
});

describe("test_match_properties_semver_operators", () => {
	rows("property_gt", person("version", "1.0.0", "semver_gt"), [
		[{ version: "1.0.1" }, true],
		[{ version: "2.0.0" }, true],
		[{ version: "1.0.0" }, false],
		[{ version: "0.9.9" }, false],
	]);

	rows("property_minimal", person("version", "0.0.0", "semver_gte"), [
		[{ version: "0.0.0" }, true],
		[{ version: "0.0.1" }, true],
	]);

	rows("property_gte", person("version", "1.0.0", "semver_gte"), [
		[{ version: "1.0.0" }, true],
		[{ version: "1.0.1" }, true],
		[{ version: "0.9.9" }, false],
	]);

	rows("property_lt", person("version", "2.0.0", "semver_lt"), [
		[{ version: "1.9.9" }, true],
		[{ version: "1.0.0" }, true],
		[{ version: "2.0.0" }, false],
		[{ version: "2.0.1" }, false],
	]);

	rows("property_lte", person("version", "2.0.0", "semver_lte"), [
		[{ version: "2.0.0" }, true],
		[{ version: "1.9.9" }, true],
		[{ version: "2.0.1" }, false],
	]);

	rows("property_eq", person("version", "1.2.3", "semver_eq"), [
		[{ version: "1.2.3" }, true],
		[{ version: "1.2.4" }, false],
	]);

	rows("property_neq", person("version", "1.2.3", "semver_neq"), [
		[{ version: "1.2.4" }, true],
		[{ version: "1.2.3" }, false],
	]);
});

describe("test_semver_with_v_prefix", () => {
	rows("property", person("version", "1.0.0", "semver_gt"), [[{ version: "v1.0.1" }, true]]);

	rows("property_with_v", person("version", "v1.0.0", "semver_gt"), [
		[{ version: "1.0.1" }, true],
		[{ version: "v1.0.1" }, true],
	]);
});

describe("test_semver_with_prerelease", () => {
	rows("property", person("version", "1.0.0", "semver_gt"), [
		[{ version: "1.0.0-alpha.1" }, false],
		[{ version: "1.0.1-beta.2" }, true],
	]);

	rows("property_pre", person("version", "1.0.0-alpha.1", "semver_lt"), [
		[{ version: "1.0.0-alpha.0" }, true],
	]);
});

describe("test_semver_invalid_versions", () => {
	rows("property", person("version", "1.0.0", "semver_gt"), [
		[{ version: "not-a-version" }, false],
		[{ version: "1.2.abc" }, false],
		[{ version: " 1.2.3" }, true],
		[{ version: "1.2.3 " }, true],
		[{ version: "1.2.3.4" }, false],
		[{ version: "1..2.3" }, false],
		[{ version: "1.2.3." }, false],
		[{ version: ".1.2.3" }, false],
		[{ version: "1.-2.3" }, false],
	]);

	// Rust: Err(ValidationError), for each of these filters.
	rows("property_invalid_filter", person("version", "invalid-semver", "semver_gt"), [
		[{ version: "1.0.0" }, "invalid_property"],
	]);

	rows("property_invalid_tilde", person("version", "not-a-version", "semver_tilde"), [
		[{ version: "1.0.0" }, "invalid_property"],
	]);

	rows("property_invalid_wildcard", person("version", "1.*.3", "semver_wildcard"), [
		[{ version: "1.2.3" }, "invalid_property"],
	]);
});

describe("test_semver_zero_padded_and_short_form_versions", () => {
	rows("property", person("version", "1.0.0", "semver_gt"), [
		[{ version: "01.02.03" }, true],
		[{ version: "3.07" }, true],
		[{ version: "3.7" }, true],
		[{ version: "3.0" }, true],
	]);
});

describe("test_semver_mobile_version_formats", () => {
	const gte308 = person("version", "3.08", "semver_gte");
	it.each(["3.08", "3.8", "3.8.0", "3.9", "3.10", "4.0.0"])(
		"expected %s to satisfy SemverGte 3.08",
		(version) => {
			expect(match(gte308, { version })).toBe(true);
		},
	);
	it.each(["3.07", "3.7", "2.48", "3.0"])(
		"expected %s to not satisfy SemverGte 3.08",
		(version) => {
			expect(match(gte308, { version })).toBe(false);
		},
	);

	rows("gt_39", person("version", "3.9", "semver_gt"), [[{ version: "3.10" }, true]]);

	rows("tilde_308", person("version", "3.08", "semver_tilde"), [
		[{ version: "3.8.5" }, true],
		[{ version: "3.9.0" }, false],
	]);
});

describe("test_semver_missing_property", () => {
	const property = person("version", "1.0.0", "semver_gt");
	rows("property", property, [[{ other_key: "1.0.0" }, false]]);
	partialProps("property", property, [[{ other_key: "1.0.0" }, "missing_context"]]);
});

describe("test_semver_tilde_operator", () => {
	rows("property", person("version", "1.2.3", "semver_tilde"), [
		[{ version: "1.2.3" }, true],
		[{ version: "1.2.4" }, true],
		[{ version: "1.2.10" }, true],
		[{ version: "1.3.0" }, false],
		[{ version: "1.2.2" }, false],
		[{ version: "2.2.3" }, false],
	]);

	rows("property_with_v", person("version", "v1.2.3", "semver_tilde"), [
		[{ version: "v1.2.5" }, true],
	]);
});

describe("test_semver_caret_operator", () => {
	rows("property", person("version", "1.2.3", "semver_caret"), [
		[{ version: "1.2.3" }, true],
		[{ version: "1.2.4" }, true],
		[{ version: "1.3.0" }, true],
		[{ version: "1.10.5" }, true],
		[{ version: "2.0.0" }, false],
		[{ version: "1.2.2" }, false],
		[{ version: "1.1.9" }, false],
	]);
});

describe("test_semver_wildcard_operator", () => {
	rows("property_patch", person("version", "1.2.*", "semver_wildcard"), [
		[{ version: "1.2.0" }, true],
		[{ version: "1.2.5" }, true],
		[{ version: "1.2.99" }, true],
		[{ version: "1.3.0" }, false],
		[{ version: "1.1.9" }, false],
	]);

	rows("property_minor", person("version", "1.*.*", "semver_wildcard"), [
		[{ version: "1.0.0" }, true],
		[{ version: "1.5.9" }, true],
		[{ version: "1.99.99" }, true],
		[{ version: "2.0.0" }, false],
		[{ version: "0.9.9" }, false],
	]);

	rows("property_single", person("version", "1.*", "semver_wildcard"), [
		[{ version: "1.5.0" }, true],
		[{ version: "2.0.0" }, false],
	]);

	rows("property_all", person("version", "*", "semver_wildcard"), [
		[{ version: "1.0.0" }, true],
		[{ version: "99.99.99" }, true],
	]);

	// Rust: Err(ValidationError).
	rows("property_invalid", person("version", "1.*.3", "semver_wildcard"), [
		[{ version: "1.2.3" }, "invalid_property"],
	]);

	rows("property_mobile_wildcard", person("version", "3.*", "semver_wildcard"), [
		[{ version: "3.08" }, true],
		[{ version: "3.10" }, true],
		[{ version: "2.9" }, false],
	]);

	rows("property_zero_padded_filter", person("version", "3.08.*", "semver_wildcard"), [
		[{ version: "3.8.5" }, true],
		[{ version: "3.9.0" }, false],
	]);
});

describe("test_semver_range_with_prerelease", () => {
	rows("property", person("version", "1.2.3-beta.1", "semver_tilde"), [
		[{ version: "1.2.3-beta.2" }, true],
		[{ version: "1.2.3" }, true],
		[{ version: "1.2.4" }, true],
	]);

	rows("property_caret", person("version", "1.2.0-alpha", "semver_caret"), [
		[{ version: "1.2.0" }, true],
		[{ version: "1.5.0" }, true],
	]);
});

describe("test_semver_range_invalid_versions", () => {
	rows("property", person("version", "1.2.3", "semver_tilde"), [
		[{ version: "not-a-version" }, false],
	]);

	// Rust: Err(ValidationError).
	rows("property_invalid", person("version", "invalid", "semver_caret"), [
		[{ version: "1.0.0" }, "invalid_property"],
	]);
});

/**
 * Rust's tests of what only `fancy-regex` has, lookaround and backreferences:
 * PostHog's answer is kept in each row, and RE2 answers instead. The pattern
 * does not compile, so every row is false here, and `invalid_regex` under
 * Rules v2 (FLAGS.md §4).
 */
function beyondRe2(name: string, filter: PropertyFilter, cases: Row[]): void {
	it(`${name}: RE2 does not compile ${String(filter.value)}`, () => {
		expect(pattern(String(filter.value))).toBeNull();
	});
	it.each(cases)(`${name}, %j: PostHog says %s; here false`, (properties) => {
		expect(match(filter, properties)).toBe(false);
	});
}

describe("test_match_properties_regex_with_lookahead", () => {
	beyondRe2("property_positive", person("key", "foo(?=bar)", "regex"), [
		[{ key: "foobar" }, true],
		[{ key: "foobar123" }, true],
		[{ key: "foobaz" }, false],
		[{ key: "foo" }, false],
	]);

	beyondRe2("property_negative", person("key", "foo(?!bar)", "regex"), [
		[{ key: "foobaz" }, true],
		[{ key: "foo" }, true],
		[{ key: "foobar" }, false],
	]);
});

describe("test_match_properties_regex_with_lookbehind", () => {
	beyondRe2("property_positive", person("key", "(?<=foo)bar", "regex"), [
		[{ key: "foobar" }, true],
		[{ key: "123foobar456" }, true],
		[{ key: "bazbar" }, false],
		[{ key: "bar" }, false],
	]);

	beyondRe2("property_negative", person("key", "(?<!foo)bar", "regex"), [
		[{ key: "bazbar" }, true],
		[{ key: "bar" }, true],
		[{ key: "foobar" }, false],
	]);
});

describe("test_match_properties_regex_with_backreference", () => {
	beyondRe2("property", person("key", String.raw`\b(\w+)\s+\1\b`, "regex"), [
		[{ key: "the the" }, true],
		[{ key: "this is is a test" }, true],
		[{ key: "the quick brown fox" }, false],
		[{ key: "hello world" }, false],
	]);

	beyondRe2("property_tags", person("key", String.raw`<(\w+)>.*</\1>`, "regex"), [
		[{ key: "<div>content</div>" }, true],
		[{ key: "<span>text</span>" }, true],
		[{ key: "<div>content</span>" }, false],
	]);
});

describe("test_match_properties_regex_complex_patterns", () => {
	beyondRe2(
		"property",
		person("email", String.raw`^[\w.+-]+@(?=.*\.(com|org)$)[\w.-]+$`, "regex"),
		[
			[{ email: "user@example.com" }, true],
			[{ email: "test@posthog.org" }, true],
			[{ email: "user@example.net" }, false],
		],
	);

	beyondRe2(
		"password_check",
		person("password", String.raw`^(?=.*[a-z])(?=.*[A-Z])(?=.*\d).{8,}$`, "regex"),
		[
			[{ password: "Password1" }, true],
			[{ password: "SecurePass123" }, true],
			[{ password: "password" }, false],
			[{ password: "SHORT1" }, false],
		],
	);
});

describe("test_match_properties_regex_backtracking_limit", () => {
	// Rust's pattern has a backreference, which RE2 does not compile.
	beyondRe2("property", person("key", String.raw`^(a+)+\1$`, "regex"), [[{ key: "aaaa" }, true]]);

	// Where fancy-regex stops backtracking at a limit and errs, RE2 never
	// backtracks: nested repetition answers, and quickly, at any length.
	it("answers a pathological input at once, where PostHog's engine errs", () => {
		const nested = person("key", "^(a+)+$", "regex");
		const alternated = person("key", "(a|aa)+$", "regex");
		const start = performance.now();
		expect(match(nested, { key: `${"a".repeat(30)}!` })).toBe(false);
		expect(match(alternated, { key: `${"a".repeat(100_000)}!` })).toBe(false);
		expect(match(nested, { key: "a".repeat(100_000) })).toBe(true);
		expect(performance.now() - start).toBeLessThan(1000);
	});
});

describe("test_match_properties_icontains_multi", () => {
	rows("property_array", person("email", ["@gmail.com", "@yahoo.com"], "icontains_multi"), [
		[{ email: "user@gmail.com" }, true],
		[{ email: "user@yahoo.com" }, true],
		[{ email: "user@hotmail.com" }, false],
	]);

	const propertySingle = person("name", "john", "icontains_multi");
	rows("property_single", propertySingle, [
		[{ name: "John Doe" }, true],
		[{ name: "Jane Doe" }, false],
	]);
	partialProps("property_single", propertySingle, [[{ other_key: "value" }, "missing_context"]]);
});

describe("test_match_properties_not_icontains_multi", () => {
	rows("property_array", person("email", ["@gmail.com", "@yahoo.com"], "not_icontains_multi"), [
		[{ email: "user@gmail.com" }, false],
		[{ email: "user@yahoo.com" }, false],
		[{ email: "user@hotmail.com" }, true],
	]);

	rows("property_single", person("name", "spam", "not_icontains_multi"), [
		[{ name: "John Doe" }, true],
		[{ name: "Spam Email" }, false],
	]);
});

describe("test_match_properties_icontains_multi_empty_values", () => {
	rows("property_empty", person("test", [], "icontains_multi"), [
		[{ test: "any value" }, false],
		// Full props.
		[{ other_key: "value" }, false],
	]);
});

describe("test_match_properties_not_icontains_multi_empty_values", () => {
	rows("property_empty", person("test", [], "not_icontains_multi"), [
		[{ test: "any value" }, true],
		// Full props.
		[{ other_key: "value" }, true],
	]);
});

/** Rust's `date_filter`. */
const dateFilter = (value: string, operator: Operator) => person("joined_at", value, operator);

/** Rust's `match_date`. */
const matchDate = (personValue: unknown, filter: PropertyFilter, tz: Zone) =>
	match(filter, { joined_at: personValue }, tz);

describe("test_is_date_after_interpreted_in_team_tz", () => {
	it.each<[string, string, boolean]>([
		["person before pacific midnight does not match", "2024-06-01T03:00:00Z", false],
		["person after pacific midnight matches", "2024-06-01T08:00:00Z", true],
	])("%s", (_name, personIso, expectedPacific) => {
		const filter = dateFilter("2024-06-01", "is_date_after");
		expect(matchDate(personIso, filter, PACIFIC)).toBe(expectedPacific);

		if (personIso === "2024-06-01T03:00:00Z") {
			expect(matchDate(personIso, filter, UTC)).toBe(true);
			expect(matchDate(personIso, filter, PACIFIC)).not.toBe(matchDate(personIso, filter, UTC));
		}
	});
});

describe("test_is_date_before_interpreted_in_team_tz", () => {
	it.each<[string, string, boolean]>([
		["person before pacific midnight is before", "2024-06-01T03:00:00Z", true],
		["person after pacific midnight is not before", "2024-06-01T08:00:00Z", false],
	])("%s", (_name, personIso, expectedPacific) => {
		const filter = dateFilter("2024-06-01", "is_date_before");
		expect(matchDate(personIso, filter, PACIFIC)).toBe(expectedPacific);

		if (personIso === "2024-06-01T03:00:00Z") {
			expect(matchDate(personIso, filter, UTC)).toBe(false);
		}
	});
});

describe("test_is_date_exact_interpreted_in_team_tz", () => {
	it("lands on Pacific midnight in Pacific, and on UTC midnight in UTC", () => {
		const filter = dateFilter("2024-06-01", "is_date_exact");
		expect(matchDate("2024-06-01T07:00:00Z", filter, PACIFIC)).toBe(true);
		expect(matchDate("2024-06-01T00:00:00Z", filter, PACIFIC)).toBe(false);
		expect(matchDate("2024-06-01T00:00:00Z", filter, UTC)).toBe(true);
		expect(matchDate("2024-06-01T07:00:00Z", filter, UTC)).toBe(false);
	});
});

describe("test_is_date_after_with_explicit_offset_filter_ignores_team_tz", () => {
	it("honors the filter's own offset", () => {
		const filter = dateFilter("2024-06-01T00:00:00Z", "is_date_after");
		const person = "2024-06-01T03:00:00Z";
		expect(matchDate(person, filter, PACIFIC)).toBe(true);
		expect(matchDate(person, filter, PACIFIC)).toBe(matchDate(person, filter, UTC));
	});
});

describe("test_is_date_after_with_epoch_person_value", () => {
	it("compares epoch seconds with the naive filter in the team's zone", () => {
		const filter = dateFilter("2024-06-01", "is_date_after");
		expect(matchDate(1717225200, filter, PACIFIC)).toBe(false);
		expect(matchDate(1717225201, filter, PACIFIC)).toBe(true);
	});
});

describe("test_relative_date_filter_evaluates_in_team_tz_without_panicking", () => {
	it("anchors -7d to now in Tokyo", () => {
		const filter = dateFilter("-7d", "is_date_before");
		const thirtyDaysAgo = rfc3339(NOW - 30 * DAY);
		const now = rfc3339(NOW);
		expect(matchDate(thirtyDaysAgo, filter, TOKYO)).toBe(true);
		expect(matchDate(now, filter, TOKYO)).toBe(false);
	});
});

describe("test_naive_person_value_interpreted_in_team_tz", () => {
	it("reads a naive person value in the team's zone", () => {
		const filter = dateFilter("2024-06-01T14:00:00Z", "is_date_after");
		const person = "2024-06-01 08:00:00";
		expect(matchDate(person, filter, PACIFIC)).toBe(true);
		expect(matchDate(person, filter, UTC)).toBe(false);
	});
});

describe("test_naive_person_and_naive_filter_agree_across_timezones", () => {
	it("decides naive against naive the same in every zone", () => {
		const after = dateFilter("2024-06-01", "is_date_after");
		const before = dateFilter("2024-06-01", "is_date_before");
		const person = "2024-06-01 03:00:00";
		expect(matchDate(person, after, PACIFIC)).toBe(true);
		expect(matchDate(person, before, PACIFIC)).toBe(false);
		expect(matchDate(person, after, PACIFIC)).toBe(matchDate(person, after, UTC));
		expect(matchDate(person, before, PACIFIC)).toBe(matchDate(person, before, UTC));
	});
});
