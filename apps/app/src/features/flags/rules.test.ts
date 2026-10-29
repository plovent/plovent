import { describe, expect, it } from "vitest";

import type { FlagObject } from "../../lib/api.ts";
import { conditionOf, type Rule, summaryOf, whatOf, whoOf } from "./rules.ts";

const flag = (rules: unknown[]) =>
	({ filters: { return_type: "boolean", default_value: false, rules } }) as unknown as FlagObject;

describe("a flag's rules, said", () => {
	it("say whom each is for", () => {
		expect(
			conditionOf({ type: "person", key: "email", operator: "icontains", value: "@acme.com" }),
		).toBe('email contains "@acme.com"');
		expect(conditionOf({ type: "person", key: "plan", value: ["pro", "team"] })).toBe(
			'plan is "pro" or "team"',
		);
		expect(conditionOf({ type: "person", key: "email", operator: "is_set" })).toBe("email is set");
		expect(conditionOf({ type: "cohort", key: "id", value: 4 })).toBe("in cohort 4");
		expect(conditionOf({ type: "cohort", key: "id", value: 4, operator: "not_in" })).toBe(
			"not in cohort 4",
		);
		expect(
			conditionOf({ type: "flag", key: "beta", operator: "flag_evaluates_to", value: true }),
		).toBe("the flag beta is true");
	});

	it("say what each gives, and the flag in a line", () => {
		const rollout = {
			rule_type: "percentage_rollout",
			targeting: { properties: [] },
			rollout_percentage: 50,
			value: true,
		};
		const experiment = {
			rule_type: "experiment",
			targeting: { properties: [{ type: "person", key: "country", value: "NZ" }] },
			rollout_percentage: 100,
			paused: true,
			variants: [
				{ key: "control", weight: 50 },
				{ key: "test", weight: 50 },
			],
		};
		const [first, second] = flag([rollout, experiment]).filters.rules as Rule[];
		expect(first && whoOf(first)).toBe("Everyone");
		expect(first && whatOf(first)).toBe("50% get true");
		expect(second && whoOf(second)).toBe('country is "NZ"');
		expect(second && whatOf(second)).toBe("100% in the experiment, paused: control 50%, test 50%");
		expect(summaryOf(flag([rollout, experiment]))).toBe("Everyone: 50% get true, and 1 more rule");
		expect(summaryOf(flag([]))).toBe("No rules: everyone gets the default");
	});
});
