/**
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f:
 * nodejs/src/ingestion/pipelines/ai/costs/cost-utils.test.ts, and
 * providers/manual-providers.test.ts. Each `it` names what it ports; where a
 * case tested an event with no properties at all, it tests an empty bag, which
 * is what this package takes instead.
 */

import { describe, expect, it } from "vitest";
import { finiteNumberOrUndefined, numericProperty } from "./cost-utils.ts";
import { manualCosts } from "./providers/manual-providers.ts";

describe("numericProperty()", () => {
	it.each<{ description: string; value: unknown; expected: number }>([
		{ description: "returns the value when it is a finite number", value: 100, expected: 100 },
		{ description: "preserves negative numbers", value: -50, expected: -50 },
		{ description: "returns 0 for NaN", value: Number.NaN, expected: 0 },
		{ description: "returns 0 for Infinity", value: Number.POSITIVE_INFINITY, expected: 0 },
		{ description: "parses numeric strings", value: "100", expected: 100 },
		{ description: "parses negative numeric strings", value: "-25", expected: -25 },
		{ description: "parses decimal numeric strings", value: "12.5", expected: 12.5 },
		{ description: "returns 0 for non-numeric strings", value: "not-a-number", expected: 0 },
		{ description: "returns 0 for empty strings", value: "", expected: 0 },
		{ description: "returns 0 for whitespace-only strings", value: "   ", expected: 0 },
		{ description: "returns 0 for hexadecimal literals", value: "0x10", expected: 0 },
		{ description: "returns 0 for null", value: null, expected: 0 },
		{ description: "returns 0 for undefined", value: undefined, expected: 0 },
		{ description: "returns 0 for objects", value: { foo: "bar" }, expected: 0 },
		{ description: "returns 0 for booleans", value: true, expected: 0 },
	])("$description", ({ value, expected }) => {
		expect(numericProperty({ $ai_audio_input_tokens: value }, "$ai_audio_input_tokens")).toBe(
			expected,
		);
	});

	it("returns 0 when the event has no properties", () => {
		expect(numericProperty({}, "$ai_audio_input_tokens")).toBe(0);
	});

	it("returns 0 when the property is absent", () => {
		expect(numericProperty({ other_prop: 100 }, "$ai_audio_input_tokens")).toBe(0);
	});
});

describe("finiteNumberOrUndefined()", () => {
	it.each<{ description: string; value: unknown; expected: number | undefined }>([
		{ description: "keeps a legitimate 0 distinct from absent", value: 0, expected: 0 },
		{ description: 'keeps a legitimate "0" string distinct from absent', value: "0", expected: 0 },
		{ description: "returns the value when it is a finite number", value: 0.001, expected: 0.001 },
		{ description: "parses numeric strings", value: "0.001", expected: 0.001 },
		{ description: "parses exponent notation", value: "1E-7", expected: 1e-7 },
		{ description: "parses a leading decimal point", value: ".5", expected: 0.5 },
		{ description: "trims surrounding whitespace", value: " 0.001 ", expected: 0.001 },
		{ description: "rejects whitespace-only strings", value: "   ", expected: undefined },
		{ description: "rejects empty strings", value: "", expected: undefined },
		{ description: "rejects currency-formatted strings", value: "$0.001", expected: undefined },
		{ description: "rejects hexadecimal literals", value: "0x10", expected: undefined },
		{ description: "rejects binary literals", value: "0b101", expected: undefined },
		{ description: "rejects octal literals", value: "0o17", expected: undefined },
		{ description: "rejects numeric separators", value: "1_000", expected: undefined },
		{ description: "rejects thousands separators", value: "1,000", expected: undefined },
		{ description: 'rejects the string "Infinity"', value: "Infinity", expected: undefined },
		{ description: "rejects NaN", value: Number.NaN, expected: undefined },
		{ description: "rejects Infinity", value: Number.POSITIVE_INFINITY, expected: undefined },
		{ description: "rejects null", value: null, expected: undefined },
		{ description: "rejects undefined", value: undefined, expected: undefined },
		{ description: "rejects objects", value: { value: 0.001 }, expected: undefined },
		{ description: "rejects booleans", value: true, expected: undefined },
	])("$description", ({ value, expected }) => {
		expect(finiteNumberOrUndefined(value)).toBe(expected);
	});
});

describe("manualCosts", () => {
	it.each<{
		model: string;
		expected: { prompt_token: number; completion_token: number; cache_read_token?: number };
	}>([
		{ model: "gpt-4.5", expected: { prompt_token: 0.000075, completion_token: 0.00015 } },
		{ model: "claude-2", expected: { prompt_token: 0.000008, completion_token: 0.000024 } },
		{
			model: "gemini-2.5-pro-preview:large",
			expected: {
				prompt_token: 0.0000025,
				completion_token: 0.000015,
				cache_read_token: 0.000000625,
			},
		},
		{
			model: "deepseek-v3-fireworks",
			expected: { prompt_token: 0.0000009, completion_token: 0.0000009 },
		},
		{
			model: "mistral-large-latest",
			expected: { prompt_token: 0.000002, completion_token: 0.000006 },
		},
		{
			model: "mistral-small-3.2",
			expected: { prompt_token: 0.0000001, completion_token: 0.0000003 },
		},
		{
			model: "text-embedding-3-small",
			expected: { prompt_token: 0.00000002, completion_token: 0 },
		},
		{
			model: "text-embedding-3-large",
			expected: { prompt_token: 0.00000013, completion_token: 0 },
		},
		{ model: "text-embedding-ada-002", expected: { prompt_token: 0.0000001, completion_token: 0 } },
	])("has expected costs for $model", ({ model, expected }) => {
		const modelEntry = manualCosts.find((entry) => entry.model === model);

		expect(modelEntry).toBeDefined();
		expect(modelEntry?.cost.default.prompt_token).toBe(expected.prompt_token);
		expect(modelEntry?.cost.default.completion_token).toBe(expected.completion_token);

		if (expected.cache_read_token !== undefined) {
			expect(modelEntry?.cost.default.cache_read_token).toBe(expected.cache_read_token);
		}
	});
});
