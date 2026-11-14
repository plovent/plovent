// One the project's global holdout holds out (API.md §5.55), as this deployment's `/flags`
// says it: the control's value and key, its reason Plovent's `global_holdout`, and, whether
// an SDK sends the code or the description, read by every result as no split, so held
// people are no variant's exposures.

import { v2Details, v3Records } from "@plovent/edge/records";
import type { FlagResult } from "@plovent/flags/portable";
import { NOT_SPLIT_DESCRIPTIONS, NOT_SPLIT_REASONS } from "@plovent/query";
import { describe, expect, it } from "vitest";

const held: FlagResult = {
	key: "pricing",
	id: 3,
	version: 4,
	has_experiment: true,
	outcome: {
		reason: "global_holdout",
		value: "control",
		rule: { id: "00000000-0000-4000-8000-000000000001", rule_type: "experiment", index: 1 },
		experiment_id: 7,
		variant_key: "control",
		round: 2,
	},
};

/** A description matched as the query matches one: `%` for any run of characters. */
const matches = (pattern: string, text: string) =>
	new RegExp(
		`^${pattern
			.split("%")
			.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
			.join(".*")}$`,
	).test(text);

describe("a held person's call", () => {
	it("serves the control, by its key, and reads as no split by its code and its description", () => {
		const record = v3Records(new Map([["pricing", held]])).pricing;
		expect(record).toMatchObject({
			value: "control",
			reason: {
				code: "global_holdout",
				condition_index: 1,
				description: "Rule 2 shows its control to the global holdout",
			},
			metadata: { variant_key: "control", experiment_id: 7 },
		});
		expect(NOT_SPLIT_REASONS).toContain(record?.reason.code);
		expect(
			NOT_SPLIT_DESCRIPTIONS.some((pattern) => matches(pattern, record?.reason.description ?? "")),
		).toBe(true);
		const legacy = v2Details(new Map([["pricing", held]])).pricing;
		expect(legacy).toMatchObject({ enabled: true, variant: "control" });
		expect(NOT_SPLIT_REASONS).toContain(legacy?.reason.code);
		expect(NOT_SPLIT_REASONS).toContain(legacy?.reason.description);
	});
});
