/**
 * Formulas, held to PostHog's `test_formula_ast.py` at `6e7cc9f`, and to
 * Python's arithmetic where PostHog leaves it to Python.
 */

import { describe, expect, it } from "vitest";
import { evaluate, FormulaError, parseFormula } from "./formula.ts";

/** PostHog's fixture: two series, `[1, 2, 3, 4]` each, read a period at a time. */
const call = (
	text: string,
	data: number[][] = [
		[1, 2, 3, 4],
		[1, 2, 3, 4],
	],
) => {
	const formula = parseFormula(text, data.length);
	return (data[0] ?? []).map((_, i) =>
		evaluate(
			formula,
			data.map((series) => series[i] ?? 0),
		),
	);
};

describe("a formula, as PostHog's FormulaAST runs it", () => {
	it.each([
		["test_addition", "A+1", [2, 3, 4, 5]],
		["test_subtraction", "A-1", [0, 1, 2, 3]],
		["test_multiplication", "A*2", [2, 4, 6, 8]],
		["test_division", "A/2", [0.5, 1, 1.5, 2]],
		["test_division_zero", "A/0", [0, 0, 0, 0]],
		["test_modulo", "A%2", [1, 0, 1, 0]],
		["test_power", "A**2", [1, 4, 9, 16]],
		["test_constants", "1", [1, 1, 1, 1]],
		["test_named_values", "A+B", [2, 4, 6, 8]],
		["test_named_values_lower_case", "a+b", [2, 4, 6, 8]],
		["test_unary_minus", "-A", [-1, -2, -3, -4]],
		["test_unary_plus", "+A", [1, 2, 3, 4]],
	])("%s", (_name, text, expected) => {
		expect(call(text)).toEqual(expected);
	});

	it.each([" A/B*100", "A/B*100 ", "  A/B*100  ", "\nA/B*100", "\tA/B*100"])(
		"reads a formula padded with whitespace: test_whitespace_padded_formula, %j",
		(text) => {
			expect(call(text)).toEqual([100, 100, 100, 100]);
		},
	);

	it.each(["AVG(A+B)", "A + SUM(B)"])(
		"refuses a function call with PostHog's words: test_unsupported_operations_raise_exposed_error, %s",
		(text) => {
			expect(() => call(text)).toThrow(FormulaError);
			expect(() => call(text)).toThrow(/not (AVG|SUM)\(\)/);
		},
	);

	it("names the series a formula wants that are not there, as PostHog does", () => {
		expect(() => parseFormula("A + C", 2)).toThrow(
			"Formula references series C, but only 2 series are defined (A, B)",
		);
		expect(() => parseFormula("A + AB", 1)).toThrow(
			"Formula references series AB, but only 1 series is defined (A)",
		);
	});

	it("refuses an operator PostHog's op_map lacks, naming it as Python's ast does", () => {
		expect(() => parseFormula("A // B", 2)).toThrow("not FloorDiv");
		expect(() => parseFormula("A > B", 2)).toThrow("not Compare");
		expect(() => parseFormula("A & B", 2)).toThrow("not BitAnd");
		expect(() => parseFormula("~A", 1)).toThrow("not Invert");
	});

	it("refuses what is not one expression", () => {
		for (const text of ["", "A +", "(A + B", "A B", "2A", "A; B", "'A'", "[A]"]) {
			expect(() => parseFormula(text, 2), text).toThrow(FormulaError);
		}
	});
});

describe("a formula's arithmetic, as Python's", () => {
	it.each([
		["-A ** 2", [3], -9],
		["(-A) ** 2", [3], 9],
		["2 ** 3 ** 2", [0], 512],
		["2 ** -1", [0], 0.5],
		["-7 % 3", [0], 2],
		["7 % -3", [0], -2],
		["-7.5 % 2", [0], 0.5],
		["A % 0", [5], 0],
		["0 ** -1", [0], 0],
		["7 / 2", [0], 3.5],
		["1e3 + .5 + 1.", [0], 1001.5],
		["(A + B) / 2", [3, 5], 4],
		["(A/3600)/B", [1800, 750], 1 / 1500],
		["(-8) ** (1/3)", [0], 0],
	])("%s of %j is %d", (text, values, expected) => {
		const formula = parseFormula(text, Math.max(1, values.length));
		expect(evaluate(formula, values)).toBeCloseTo(expected, 12);
	});
});
