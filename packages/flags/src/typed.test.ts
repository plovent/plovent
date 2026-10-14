/**
 * Number and object values (FLAGS.md §5): the contract's value domain as
 * the writer holds it (contract 2.3.0, and PostHog#107733's writer), and a
 * typed value read by a flag that depends on it. The contract's typed corpus
 * is `corpus.test.ts`'s.
 */

import { describe, expect, it } from "vitest";
import { checkConfig } from "./config.ts";
import { evaluateFlags } from "./evaluate.ts";
import type { Config, FlagDefinition, FlagValue, Rule } from "./types.ts";

const release = (value: unknown, n = 1): Rule =>
	({
		id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
		rule_type: "targeted_release",
		targeting: { properties: [] },
		value,
	}) as Rule;

const typed = (return_type: string, default_value: unknown, rules: Rule[] = []) => ({
	version: 2,
	return_type,
	default_value,
	rules,
});

const problems = (document: unknown) =>
	checkConfig(document, { writing: true }).problems.map(({ code, attr }) => `${code} ${attr}`);

const nested = (levels: number): Record<string, unknown> =>
	levels === 1 ? { leaf: 1 } : { inner: nested(levels - 1) };

describe("a number flag, as written", () => {
	it("takes any number within ±(2^53 − 1): zero, negatives, decimals and exponents", () => {
		for (const value of [
			0,
			-7,
			2.5,
			1e21 / 1e6,
			Number.MAX_SAFE_INTEGER,
			-Number.MAX_SAFE_INTEGER,
		]) {
			expect(problems(typed("number", value, [release(value)])), String(value)).toEqual([]);
		}
		expect(problems(typed("number", null, [release(3)]))).toEqual([]);
	});

	it("refuses a number past the range, and a value of another type", () => {
		expect(problems(typed("number", 2 ** 53, [release(1)]))).toEqual([
			"invalid filters.default_value",
		]);
		expect(
			problems(typed("number", 0, [release(-(2 ** 53)), release("3", 2), release(true, 3)])),
		).toEqual([
			"invalid filters.rules[0].value",
			"invalid filters.rules[1].value",
			"invalid filters.rules[2].value",
		]);
	});
});

describe("an object flag, as written", () => {
	it("takes an object, empty or nested twenty deep, its numbers within the range", () => {
		for (const value of [{}, { theme: "dark", limits: { seats: 5 } }, nested(20)]) {
			expect(problems(typed("object", value, [release(value)]))).toEqual([]);
		}
	});

	it("refuses an array, a scalar, one deeper than twenty, and a number past the range inside", () => {
		expect(
			problems(
				typed("object", {}, [
					release([1, 2]),
					release("{}", 2),
					release(nested(21), 3),
					release({ list: [{ big: 2 ** 53 }] }, 4),
				]),
			),
		).toEqual([
			"invalid filters.rules[0].value",
			"invalid filters.rules[1].value",
			"invalid filters.rules[2].value",
			"invalid filters.rules[3].value",
		]);
	});
});

describe("a string flag, as written", () => {
	it("refuses $false, which events store for a flag that is off, and only when written", () => {
		const off = typed("string", "standard", [release("$false")]);
		expect(problems(off)).toEqual(["invalid filters.rules[0].value"]);
		expect(checkConfig(off).problems).toEqual([]);
	});
});

describe("a typed value read by another flag", () => {
	const flag = (key: string, filters: Config): FlagDefinition => ({
		id: key.length,
		key,
		active: true,
		filters,
	});
	const needs = (key: string, value: boolean | string): Rule =>
		({
			id: "00000000-0000-4000-8000-000000000009",
			rule_type: "targeted_release",
			targeting: { properties: [{ type: "flag", key, operator: "flag_evaluates_to", value }] },
			value: true,
		}) as Rule;
	const boolean = (rules: Rule[]): Config => ({
		version: 2,
		return_type: "boolean",
		default_value: false,
		rules,
	});

	it("is on for zero and the empty object, as values are, and equals no string", async () => {
		const values: [string, FlagValue][] = [
			["zero", 0],
			["empty", {}],
		];
		const definitions = [
			...values.map(([key, value]) =>
				flag(
					key,
					typed(typeof value === "number" ? "number" : "object", null, [release(value)]) as Config,
				),
			),
			flag("if-zero", boolean([needs("zero", true)])),
			flag("if-empty", boolean([needs("empty", true)])),
			flag("if-zero-is-0", boolean([needs("zero", "0")])),
		];
		const { flags } = await evaluateFlags(
			definitions,
			{ distinctId: "ada", personProperties: {}, complete: true },
			{ timezone: "UTC", now: 0, explicitExactMatching: true },
		);
		expect(flags.get("zero")?.outcome).toMatchObject({ reason: "targeting_match", value: 0 });
		expect(flags.get("empty")?.outcome).toMatchObject({ reason: "targeting_match", value: {} });
		expect(flags.get("if-zero")?.outcome).toMatchObject({ value: true });
		expect(flags.get("if-empty")?.outcome).toMatchObject({ value: true });
		expect(flags.get("if-zero-is-0")?.outcome).toMatchObject({ reason: "no_rule_match" });
	});
});
