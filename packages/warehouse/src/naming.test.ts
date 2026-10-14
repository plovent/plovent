/**
 * PostHog's tests of its snake_case naming convention
 * (`products/warehouse_sources/backend/temporal/data_imports/tests/test_naming_convention.py`)
 * and of its column-collision renaming
 * (`pipelines/core/test/test_utils.py`, `test_normalize_table_column_names_prevents_collisions`),
 * at `6e7cc9f`.
 *
 * PostHog checks its port against dlt itself; here dlt's answers are written
 * down: the hand-verified table, which `test_hand_verified_matches_dlt`
 * proves is dlt's, and the parity cases, computed by running PostHog's
 * module under Python 3.14.7, the version PostHog pins, which
 * `test_matches_dlt` proves is dlt's. The `max_length` tests
 * (`test_max_length_matches_dlt`, `…_leaves_short_identifiers_alone`,
 * `…_tag_is_deterministic`, `…_tag_differs_for_different_inputs`) are left
 * out with the option itself, which no PostHog caller passes.
 */

import { describe, expect, it } from "vitest";
import { normalizeColumnNames, normalizeIdentifier } from "./naming.ts";

const HAND_VERIFIED_CASES: [string, string][] = [
	// simple lowercase identifiers pass through
	["name", "name"],
	["hello_world", "hello_world"],
	// whitespace is stripped
	["  padded  ", "padded"],
	// camelCase and PascalCase split on case boundaries
	["camelCase", "camel_case"],
	["CamelCase", "camel_case"],
	["HTTPRequest", "http_request"],
	["HTTPRequestID", "http_request_id"],
	["getUserByID", "get_user_by_id"],
	["parseURLParam", "parse_url_param"],
	["User2Name", "user2_name"],
	// leading digits get an underscore prefix
	["123abc", "_123abc"],
	["1col", "_1col"],
	["2024_orders", "_2024_orders"],
	// non-alphanumeric characters collapse to underscores
	["hello world", "hello_world"],
	["foo.bar.baz", "foo_bar_baz"],
	["foo/bar", "foo_bar"],
	["col#1", "col_1"],
	// trailing underscores convert to x's, one per underscore
	["name_", "namex"],
	["name__", "namexx"],
	["trailing___", "trailingxxx"],
	// trailing non-alphanumerics collapse then convert to a single x
	["col[0]", "col_0x"],
	["price$", "pricex"],
	["name (copy)", "name_copyx"],
	// multiple internal underscores collapse to one
	["foo__bar", "foo_bar"],
	["foo___bar", "foo_bar"],
	// reduced-alphabet translations happen before non-alnum substitution
	["a+b", "axb"],
	["a-b", "a_b"],
	["a*b", "axb"],
	["a@b", "aab"],
	["a|b", "alb"],
	["C++", "cxx"],
	["customer@email", "customeraemail"],
	// unicode characters are treated as non-alphanumeric
	["café", "cafx"],
	// single character and edge inputs
	["a", "a"],
	["A", "a"],
	["1", "_1"],
	["_", "x"],
	// already snake_case stays stable
	["already_snake", "already_snake"],
	["snake_case_123", "snake_case_123"],
	// realistic column names from external sources
	["Customer ID", "customer_id"],
	["createdAt", "created_at"],
];

// PostHog asserts these equal dlt's output without writing it down; this is it.
const DLT_PARITY_CASES: [string, string][] = [
	["simple", "simple"],
	["camelCase", "camel_case"],
	["HTTPResponse", "http_response"],
	["weird+name-with*chars", "weirdxname_withxchars"],
	["name with spaces and 123", "name_with_spaces_and_123"],
	["Orders (2024) ver 2", "orders_2024_ver_2"],
	["My Column-Name+42", "my_column_namex42"],
	["UserProfile.firstName", "user_profile_first_name"],
	["orders[2024]", "orders_2024x"],
	["leadingDigits123Trailing___", "leading_digits123_trailingxxx"],
	[
		"a_very_long_identifier_that_should_still_match_dlt_output_exactly",
		"a_very_long_identifier_that_should_still_match_dlt_output_exactly",
	],
	["Mix3dC4seWith_Underscores", "mix3d_c4se_with_underscores"],
	["____only_underscores____", "_only_underscoresxxxx"],
	["über", "_ber"],
	["A1B2C3", "a1_b2_c3"],
	["XMLParser", "xml_parser"],
	["IOError", "io_error"],
	["some+very-mixed*string@with|lots_of#chars!", "somexvery_mixedxstringawithllots_of_charsx"],
	["   leading and trailing   ", "leading_and_trailing"],
];

describe("TestNamingConvention", () => {
	it("test_none_raises", () => {
		expect(() => normalizeIdentifier(null as unknown as string)).toThrow("`name` is None");
	});

	it.each(["", " ", "   ", "\t\n"])("test_empty_after_strip_raises %j", (value) => {
		// An empty message would reach the user as nothing at all.
		expect(() => normalizeIdentifier(value)).toThrow(/empty/);
	});

	it.each(HAND_VERIFIED_CASES)("test_hand_verified %j", (source, expected) => {
		expect(normalizeIdentifier(source)).toBe(expected);
	});

	it.each(DLT_PARITY_CASES)("test_matches_dlt %j", (source, expected) => {
		expect(normalizeIdentifier(source)).toBe(expected);
	});

	it("test_default_no_max_length_keeps_long_names", () => {
		const longName = "a".repeat(500);
		expect(normalizeIdentifier(longName)).toBe(longName);
	});

	// Where Python's reading of the patterns differs from JavaScript's: `\d` is
	// any decimal digit, and `strip()` takes U+0085 and U+001C–U+001F but not
	// U+FEFF. Each answer is PostHog's module's under Python 3.14.7.
	it.each([
		["٣abc", "_٣abc"],
		["x١٢y", "x١٢y"],
		["𝟘lead", "_𝟘lead"],
		["emoji😀name", "emoji_name"],
		[" nbsp ", "nbsp"],
		["\u0085next\u0085", "next"],
		["\u001cfs\u001d", "fs"],
		["﻿bom", "_bom"],
		[" ls", "ls"],
		["ǅx", "_x"],
		["ﬁle", "_le"],
		["__init__", "_initxx"],
		["URLs", "ur_ls"],
		["OAuth2Token", "o_auth2_token"],
		["ABCdefGHI", "ab_cdef_ghi"],
	])("reads %j as Python does", (source, expected) => {
		expect(normalizeIdentifier(source)).toBe(expected);
	});
});

describe("normalize_table_column_names", () => {
	it("test_normalize_table_column_names_prevents_collisions", () => {
		// foo___bar normalizes onto foo_bar, which the table already has.
		expect(normalizeColumnNames(["foo___bar", "foo_bar", "another___field"])).toEqual([
			"_foo_bar",
			"foo_bar",
			"another_field",
		]);
	});

	it("keeps the plain name for the column that already has it, wherever it stands", () => {
		expect(normalizeColumnNames(["foo_bar", "fooBar", "FooBar"])).toEqual([
			"foo_bar",
			"_foo_bar",
			"__foo_bar",
		]);
		// Without the colliding column, the same name normalizes plainly.
		expect(normalizeColumnNames(["foo___bar"])).toEqual(["foo_bar"]);
		// PostHog's function, run on the same names, gives the same answers.
		expect(normalizeColumnNames(["Created At", "created_at", "createdAt", "_created_at"])).toEqual([
			"__created_at",
			"created_at",
			"___created_at",
			"_created_at",
		]);
	});
});
