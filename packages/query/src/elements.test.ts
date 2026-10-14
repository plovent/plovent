/**
 * Element filters, held to PostHog's `test_property_to_expr_element` in
 * `posthog/hogql/test/test_property.py` at `6e7cc9f`, and to what its
 * expressions mean over a chain, run in both engines.
 */

import { describe, expect, it } from "vitest";
import { checkDialect, DIALECTS, literal } from "./dialect.ts";
import { datafusion, duckRows, hasDuckDb, hasUv } from "./engines.fixture.ts";
import { filterColumns, filterSql } from "./filters.ts";
import { ELEMENT_CASES } from "./elements.fixture.ts";
import { FilterProblem, readPropertyFilter } from "./property.ts";

const CLOCK = { now: Date.parse("2026-10-02T00:00:00Z"), weekStart: "sunday" as const };

const element = (key: string, operator: string | undefined, value?: unknown) =>
	readPropertyFilter(
		{
			type: "element",
			key,
			...(operator === undefined ? {} : { operator }),
			...(value === undefined ? {} : { value: value as string }),
		},
		"filters[0]",
		CLOCK,
	);

const refusal = (key: string, operator: string | undefined, value?: unknown) => {
	try {
		element(key, operator, value);
	} catch (error) {
		if (error instanceof FilterProblem) return { attr: error.attr, message: error.message };
		throw error;
	}
	throw new Error("not refused");
};

describe("an element filter, as PostHog reads one", () => {
	it("reads `$el_text` as `text`, and `exact` by default", () => {
		expect(element("$el_text", "regex", "text-text.")).toEqual({
			type: "element",
			key: "text",
			operator: "regex",
			value: ["text-text."],
		});
		expect(element("selector", undefined, "div")).toEqual({
			type: "element",
			key: "selector",
			operator: "exact",
			value: ["div"],
		});
	});

	it("finds a selector or tag, or not, and nothing else", () => {
		expect(refusal("selector", "icontains", "div")).toEqual({
			attr: "filters[0].operator",
			message: "an element's `selector` is there or not: `exact` or `is_not`",
		});
		expect(refusal("tag_name", "regex", "div").attr).toBe("filters[0].operator");
	});

	it("compares an href or text as text", () => {
		for (const operator of ["gt", "between", "is_date_after", "semver_gt", "icontains_multi"]) {
			expect(refusal("href", operator, "1").attr).toBe("filters[0].operator");
			expect(refusal("text", operator, "1").attr).toBe("filters[0].operator");
		}
		expect(element("href", "icontains", "href-text.")).toMatchObject({ value: ["href-text."] });
		expect(element("text", "is_set")).toEqual({ type: "element", key: "text", operator: "is_set" });
	});

	it("refuses what it cannot read: another key, a tag no pattern holds, a pattern Basin cannot run a text at a time", () => {
		expect(refusal("attr_id", "exact", "x")).toEqual({
			attr: "filters[0].key",
			message: "an element filter reads `selector`, `tag_name`, `href` or `text`",
		});
		// PostHog's selector escapes what it does not read as a selector: a tag `a[href`.
		expect(element("selector", "exact", ["div", "a[href"])).toMatchObject({
			value: ["div", "a[href"],
		});
		expect(refusal("tag_name", "exact", "a(").attr).toBe("filters[0].value");
		expect(refusal("text", "regex", "(?x)a b").attr).toBe("filters[0].value");
		expect(refusal("text", "regex", "a(?=b)").attr).toBe("filters[0].value");
	});

	it("reads the chain", () => {
		expect(filterColumns(element("text", "exact", "a"), {})).toEqual(["elements_chain"]);
		expect(filterColumns(element("href", "exact", "a"), {})).toEqual(["elements_chain"]);
	});
});

describe.skipIf(!hasDuckDb() || !hasUv())("an element filter, in both engines", () => {
	function sql(dialect: "duckdb" | "r2sql"): string {
		const row = { dialect: DIALECTS[dialect], events: "" };
		const rows = ELEMENT_CASES.map(([chain, filter], i) => {
			const text = chain === null ? "CAST(NULL AS VARCHAR)" : literal(chain);
			return `SELECT ${i} AS i, ${filterSql(filter, row)} AS m FROM (SELECT ${text} AS elements_chain) e`;
		});
		return `${rows.join(" UNION ALL ")} ORDER BY i`;
	}

	it("holds where PostHog's does, in DuckDB and in DataFusion", () => {
		const want = ELEMENT_CASES.map(([, , holds]) => holds);
		expect(duckRows(sql("duckdb")).map((r) => r.m === true)).toEqual(want);
		expect(checkDialect(sql("r2sql"))).toEqual([]);
		expect(datafusion(sql("r2sql")).map((r) => r.m === true)).toEqual(want);
	});
});
