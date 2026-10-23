/**
 * PostHog's evaluation templates
 * (products/ai_observability/frontend/evaluations/templates.ts at
 * 019dfc5109), which no PostHog test pins: Plovent's own, that the eight are
 * PostHog's in its order, that each Hog template runs the shared example's
 * code, and that each makes an evaluation that saves — its code compiles,
 * its prompt is a judge's.
 */

import { describe, expect, it } from "vitest";
import { compileEvaluationHog } from "./compile.ts";
import { validateEvaluationConfigs } from "./configs.ts";
import EXAMPLES from "./fixtures/hogEvalExamples.json" with { type: "json" };
import { EVALUATION_TEMPLATES } from "./templates.ts";

describe("Plovent: PostHog's evaluation templates", () => {
	it("lists the eight in PostHog's order, each kind's fields and no other", () => {
		expect(EVALUATION_TEMPLATES.map((template) => template.key)).toEqual([
			"sentiment",
			"cost_latency",
			"contains_keyword",
			"tools_called",
			"relevance",
			"helpfulness",
			"hallucination",
			"toxicity",
		]);
		for (const template of EVALUATION_TEMPLATES) {
			const own =
				template.evaluation_type === "hog"
					? ["source"]
					: template.evaluation_type === "llm_judge"
						? ["prompt"]
						: [];
			expect(Object.keys(template)).toEqual([
				"key",
				"name",
				"description",
				"evaluation_type",
				"icon",
				...own,
			]);
		}
	});

	it.each([
		["cost_latency", "cost_latency"],
		["contains_keyword", "contains_keywords"],
		["tools_called", "tools_called"],
	])("runs the shared example's code for %s", (key, example) => {
		const template = EVALUATION_TEMPLATES.find((candidate) => candidate.key === key);
		expect(template?.evaluation_type).toBe("hog");
		expect(template && "source" in template ? template.source : null).toBe(
			EXAMPLES.find((candidate) => candidate.key === example)?.source,
		);
	});

	it.each(EVALUATION_TEMPLATES.map((template) => [template.key, template] as const))(
		"makes an evaluation that saves: %s",
		(_key, template) => {
			if (template.evaluation_type === "hog") {
				expect(compileEvaluationHog(template.source)).toEqual(expect.any(Array));
				expect(() =>
					validateEvaluationConfigs("hog", "boolean", { source: template.source }, {}),
				).not.toThrow();
			} else if (template.evaluation_type === "llm_judge") {
				expect(
					validateEvaluationConfigs("llm_judge", "boolean", { prompt: template.prompt }, {})[0],
				).toEqual({ prompt: template.prompt });
			} else {
				expect(validateEvaluationConfigs("sentiment", "sentiment", {}, {})).toEqual([
					{ source: "user_messages" },
					{},
				]);
			}
		},
	);
});
