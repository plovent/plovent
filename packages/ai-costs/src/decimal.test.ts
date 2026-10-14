/**
 * The arithmetic, against the numbers binary floating point gets wrong.
 *
 * PostHog computes costs with `js-big-decimal`; this does it with `bigint`.
 * What matters is that the number stored is the same number, so each case here
 * is one where multiplying or adding as doubles gives a different answer.
 */

import { describe, expect, it } from "vitest";
import { add, multiply, NAN, subtract, toNumber } from "./decimal.ts";

describe("multiply", () => {
	it.each([
		// A rate times a million tokens, exactly.
		[0.0000025, 1_048_576, "2.62144"],
		[0.000005, 1_048_576, "5.24288"],
		[1e-7, 3, "0.0000003"],
		[0.000075, 1_234_567, "92.592525"],
		// 9e-7 * 999999 is 0.8999990999999999 as doubles.
		[0.0000009, 999_999, "0.8999991"],
		[0.00001, 333, "0.00333"],
	])("%s x %s is %s", (rate, tokens, expected) => {
		expect(multiply(rate, tokens)).toBe(expected);
	});

	it("reads a value written with an exponent, as JSON prices are", () => {
		expect(multiply("1e-7", "2e6")).toBe("0.2");
		expect(multiply(2.5e-7, 4)).toBe("0.000001");
	});

	it("keeps the sign of a negative count, which an over-reported modality gives", () => {
		expect(multiply(0.000002, -5)).toBe("-0.00001");
		expect(multiply(-0.000002, -5)).toBe("0.00001");
	});

	it("multiplies by zero and by an integer rate", () => {
		expect(multiply(0.000002, 0)).toBe("0");
		expect(multiply(2, 3)).toBe("6");
	});
});

describe("add and subtract", () => {
	it("adds the tenths doubles cannot", () => {
		expect(add(0.1, 0.2)).toBe("0.3");
		expect(toNumber(add(0.1, 0.2))).toBe(0.3);
	});

	it("sums the components of a cost without drift", () => {
		// 2.62144 + 0.00333 is 2.6247700000000003 as doubles.
		expect(add("2.62144", "0.00333")).toBe("2.62477");
	});

	it("subtracts token counts, including past zero", () => {
		expect(subtract(1000, 250)).toBe("750");
		expect(subtract(100, 250)).toBe("-150");
		expect(subtract("0.0000003", "0.0000001")).toBe("0.0000002");
	});
});

describe("what is not a number", () => {
	it.each([
		["a word", "abc"],
		["a hexadecimal literal", "0x10"],
		["an empty string", ""],
		["NaN", Number.NaN],
		["Infinity", Number.POSITIVE_INFINITY],
	])("gives NaN for %s, which the caller then refuses to store", (_name, value) => {
		expect(multiply(value as number, 2)).toBe(NAN);
		expect(add(value as number, 2)).toBe(NAN);
		expect(Number.isNaN(toNumber(multiply(value as number, 2)))).toBe(true);
	});
});

describe("what the number comes out as", () => {
	it("is the nearest double, as parseFloat gives it", () => {
		expect(toNumber("2.62144")).toBe(2.62144);
		expect(toNumber("0.0000003")).toBe(3e-7);
		expect(toNumber("0")).toBe(0);
	});
});
