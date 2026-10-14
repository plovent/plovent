/**
 * The package's own surface: which events it prices, and what it does to the
 * event it is handed. PostHog has no equivalent — its cost lane mutates a
 * `PluginEvent` in place — so these are this package's rules, and the pipeline
 * depends on them.
 */

import { describe, expect, it } from "vitest";
import type { Properties } from "./cost-utils.ts";
import { applyCosts, isCostedAiEvent, withCosts } from "./index.ts";

const generation = (): { event: string; properties: Properties } => ({
	event: "$ai_generation",
	properties: {
		$ai_model: "gpt-4o",
		$ai_provider: "openai",
		$ai_input_tokens: 1000,
		$ai_output_tokens: 500,
	},
});

describe("isCostedAiEvent()", () => {
	it.each(["$ai_generation", "$ai_embedding", "$ai_evaluation"])("is true for %s", (event) => {
		expect(isCostedAiEvent(event)).toBe(true);
	});

	it.each(["$ai_span", "$ai_trace", "$ai_feedback", "$pageview", "", null, undefined, 7])(
		"is false for %p",
		(event) => {
			expect(isCostedAiEvent(event)).toBe(false);
		},
	);
});

describe("withCosts()", () => {
	it("gives back a copy carrying the costs", () => {
		const wire = generation();

		const priced = withCosts(wire);

		// gpt-4o on openai: $2.50/M in, $10/M out.
		expect(priced.properties.$ai_total_cost_usd).toBeCloseTo(0.0075, 9);
		expect(priced).not.toBe(wire);
	});

	// A wire event belongs to its caller, and replaying one must give the same
	// row twice — a bag that accumulated costs from the first pass would take
	// the passthrough branch on the second and store what it computed before.
	it("never mutates the event it is given", () => {
		const wire = generation();

		const first = withCosts(wire);
		const second = withCosts(wire);

		expect(wire.properties).not.toHaveProperty("$ai_total_cost_usd");
		expect(second.properties).toEqual(first.properties);
	});

	it("returns an event that is not costed unchanged, as the same object", () => {
		const wire = { event: "$ai_span", properties: { $ai_model: "gpt-4o", $ai_input_tokens: 10 } };

		expect(withCosts(wire)).toBe(wire);
	});

	it("survives an event whose properties are missing or not an object", () => {
		for (const properties of [undefined, null, "nope", [1, 2]]) {
			const priced = withCosts({ event: "$ai_generation", properties });

			expect(priced.properties).toEqual({});
		}
	});
});

describe("applyCosts()", () => {
	it("prices in place and says it did", () => {
		const properties = generation().properties;

		expect(applyCosts("$ai_generation", properties)).toBe(true);
		expect(properties.$ai_total_cost_usd).toBeCloseTo(0.0075, 9);
	});

	it("leaves the bag alone for an event that is not costed", () => {
		const properties = generation().properties;

		expect(applyCosts("$ai_span", properties)).toBe(false);
		expect(properties).not.toHaveProperty("$ai_total_cost_usd");
	});
});
