/**
 * Versions as PostHog's questions compare them, held to
 * `posthog/hogql/test/test_property.py` at `6e7cc9f`
 * (`test_property_to_expr_semver_*`), and run in both engines.
 */

import { describe, expect, it } from "vitest";
import { checkDialect, DIALECTS, literal } from "./dialect.ts";
import { datafusion, duckRows, hasDuckDb, hasUv } from "./engines.fixture.ts";
import { filterSql, type PropertyFilter } from "./filters.ts";
import { FilterProblem, readPropertyFilter } from "./property.ts";
import { rangeOf, SEMVER, versionOf } from "./semver.ts";

const CLOCK = { now: Date.parse("2026-10-02T00:00:00Z"), weekStart: "sunday" as const };

const read = (operator: string, value: unknown) =>
	readPropertyFilter(
		{ type: "person", key: "app_version", operator, value: value as string },
		"filters[0]",
		CLOCK,
	);

const refusal = (operator: string, value: unknown) => {
	try {
		read(operator, value);
	} catch (error) {
		if (error instanceof FilterProblem) return error.message;
		throw error;
	}
	throw new Error("not refused");
};

describe("a version, as PostHog's sortableSemver reads one", () => {
	it.each([
		["1.2.3", ["1", "2", "3"]],
		["v1.2.3", ["1", "2", "3"]],
		["1.2.3-alpha", ["1", "2", "3"]],
		["1.2.3+build.5", ["1", "2", "3"]],
		[" 1.2.3 ", ["1", "2", "3"]],
		["0.0.0", ["0", "0", "0"]],
		["10.20.30", ["10", "20", "30"]],
	])("reads %j", (text, numbers) => {
		expect(versionOf(text)).toEqual(numbers);
	});

	it.each(["01.2.3", "1.2", "1.2.3.4", "V1.2.3", "1..2.3", "1.2.3.", ".1.2.3", "1.-2.3", "", "x"])(
		"reads %j as none, as STRICT_SEMVER_REGEX does",
		(text) => {
			expect(versionOf(text)).toBeNull();
		},
	);

	it("is PostHog's pattern, with RE2's classes spelled out", () => {
		expect(SEMVER).toBe(
			"^[\\t\\n\\f\\r ]*v?(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)(?:[-+][^\\t\\n\\f\\r ]*)?[\\t\\n\\f\\r ]*$",
		);
	});
});

describe("a semver filter's value, as PostHog's operators take it", () => {
	it.each([
		["semver_eq", "1.2.3", ["1", "2", "3"]],
		["semver_gt", "1.2.3", ["1", "2", "3"]],
		["semver_gte", "1.2.3", ["1", "2", "3"]],
		["semver_lt", "1.2.3", ["1", "2", "3"]],
		["semver_lte", "1.2.3", ["1", "2", "3"]],
		["semver_neq", "1.2.3", ["1", "2", "3"]],
		// test_property_to_expr_semver_edge_cases: what sortableSemver reads of the value.
		["semver_eq", "0.0.0", ["0", "0", "0"]],
		["semver_eq", "1.2.3-alpha", ["1", "2", "3"]],
		["semver_eq", "v1.2.3", ["1", "2", "3"]],
		["semver_eq", " 1.2.3", ["1", "2", "3"]],
		["semver_eq", "1.2.3 ", ["1", "2", "3"]],
	])(
		"%s %j compares with %j: test_property_to_expr_semver_operators",
		(operator, value, numbers) => {
			expect(read(operator, value)).toMatchObject({ operator, value: numbers });
		},
	);

	it.each([
		["semver_tilde", "1.2.3", ["1.2.3", "1.3.0"]],
		["semver_caret", "1.2.3", ["1.2.3", "2.0.0"]],
		["semver_caret", "0.2.3", ["0.2.3", "0.3.0"]],
		["semver_caret", "0.0.3", ["0.0.3", "0.0.4"]],
		["semver_wildcard", "1.2.*", ["1.2.0", "1.3.0"]],
		["semver_wildcard", "1.*", ["1.0.0", "2.0.0"]],
		// test_property_to_expr_semver_validation, test_property_to_expr_semver_edge_cases.
		["semver_tilde", "1", ["1.0.0", "2.0.0"]],
		["semver_tilde", "0", ["0.0.0", "1.0.0"]],
		["semver_caret", "01.02.03", ["01.02.03", "2.0.0"]],
		["semver_wildcard", "1.2.3.*", ["1.2.3.0", "1.2.4.0"]],
	] as const)("%s %j is from %j: PostHog's bounds", (operator, value, bounds) => {
		expect(rangeOf(operator, value)).toEqual(bounds);
	});

	it.each([
		[
			"semver_tilde",
			"1.2.3",
			[
				["1", "2", "3"],
				["1", "3", "0"],
			],
		],
		[
			"semver_caret",
			"0.0.3",
			[
				["0", "0", "3"],
				["0", "0", "4"],
			],
		],
		[
			"semver_wildcard",
			"1.*",
			[
				["1", "0", "0"],
				["2", "0", "0"],
			],
		],
	])("%s %j compares with the range %j", (operator, value, range) => {
		expect(read(operator, value)).toMatchObject({ operator, value: range });
	});

	it.each([
		["semver_caret", "abc.def", "Caret operator requires a valid semver string (e.g., '1.2.3')"],
		["semver_wildcard", "*", "Wildcard operator requires a valid semver string (e.g., '1.2.3')"],
		["semver_wildcard", ".*", "Wildcard operator requires a valid semver string (e.g., '1.2.3')"],
	])(
		"refuses %s %j in PostHog's words: test_property_to_expr_semver_validation",
		(operator, value, message) => {
			expect(refusal(operator, value)).toBe(message);
		},
	);

	it.each([
		// PostHog compares with these, and with ranges whose bounds are not versions,
		// which matches nothing, or every version below or above, by how ClickHouse
		// orders an array holding a NULL: refused here instead.
		["semver_eq", "01.02.03"],
		["semver_eq", "1.2.3.4"],
		["semver_eq", "1..2.3"],
		["semver_gt", "1.2.3."],
		["semver_lt", ".1.2.3"],
		["semver_lte", "1.-2.3"],
		["semver_neq", "1.2"],
		["semver_caret", "01.02.03"],
		["semver_wildcard", "1.2.3.*"],
	])("refuses %s %j, which is no version to compare with", (operator, value) => {
		expect(refusal(operator, value)).toMatch(/version/);
	});

	it("takes one version, as text", () => {
		expect(refusal("semver_gt", ["1.2.3", "1.3.0"])).toBe("`semver_gt` takes one version, as text");
		expect(refusal("semver_gt", 1)).toBe("`semver_gt` takes one version, as text");
		expect(read("semver_gt", ["1.2.3"])).toMatchObject({ value: ["1", "2", "3"] });
	});
});

describe.skipIf(!hasDuckDb() || !hasUv())("a semver filter, in both engines", () => {
	// Each a text, a filter, and whether PostHog's gated comparison holds. The
	// text is in a column of its own, `url`, as DataFusion here has no JSON functions.
	const at = (operator: string, value: string) =>
		({ ...read(operator, value), type: "event", key: "$current_url" }) as PropertyFilter;
	const CASES: Array<[string | null, PropertyFilter, boolean]> = [
		["1.2.3", at("semver_eq", "1.2.3"), true],
		["v1.2.3-beta+7", at("semver_eq", "1.2.3"), true],
		["1.2.4", at("semver_eq", "1.2.3"), false],
		["1.10.0", at("semver_gt", "1.9.0"), true],
		["1.9.10", at("semver_gt", "1.10.0"), false],
		["10.0.0", at("semver_gte", "9.99.99"), true],
		["1.2.3", at("semver_lt", "1.2.3"), false],
		["1.2.3", at("semver_lte", "1.2.3"), true],
		["1.2.3", at("semver_neq", "1.2.4"), true],
		// No version, and none at all: no semver operator holds, `semver_neq` included.
		["1.2", at("semver_neq", "1.2.4"), false],
		["01.2.3", at("semver_lt", "9.0.0"), false],
		["V1.2.3", at("semver_lt", "9.0.0"), false],
		[null, at("semver_neq", "1.2.4"), false],
		[" 2.0.0 \n", at("semver_gte", "2.0.0"), true],
		["1.2.9", at("semver_tilde", "1.2.3"), true],
		["1.3.0", at("semver_tilde", "1.2.3"), false],
		["1.9.9", at("semver_caret", "1.2.3"), true],
		["2.0.0", at("semver_caret", "1.2.3"), false],
		["0.0.4", at("semver_caret", "0.0.3"), false],
		["1.2.0", at("semver_wildcard", "1.2.*"), true],
		["1.1.99", at("semver_wildcard", "1.2.*"), false],
		["12345678901234567890.0.0", at("semver_gt", "9.0.0"), true],
	];

	function sql(dialect: "duckdb" | "r2sql"): string {
		const row = { dialect: DIALECTS[dialect], events: "" };
		const rows = CASES.map(([text, filter], i) => {
			const url = text === null ? "CAST(NULL AS VARCHAR)" : literal(text);
			return `SELECT ${i} AS i, ${filterSql(filter, row)} AS m FROM (SELECT ${url} AS url) t`;
		});
		return `${rows.join(" UNION ALL ")} ORDER BY i`;
	}

	it("holds where PostHog's does, in DuckDB and in DataFusion", () => {
		const want = CASES.map(([, , holds]) => holds);
		expect(duckRows(sql("duckdb")).map((r) => r.m === true)).toEqual(want);
		expect(checkDialect(sql("r2sql"))).toEqual([]);
		expect(datafusion(sql("r2sql")).map((r) => r.m === true)).toEqual(want);
	});
});
