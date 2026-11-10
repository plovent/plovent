// @vitest-environment node
import { describe, expect, it } from "vitest";

import {
	complete,
	type Conditions,
	describe as said,
	fromFilters,
	toFilters,
} from "./conditions.ts";

const edited: Conditions = {
	match: "OR",
	conditions: [
		{ kind: "property", key: " plan ", operator: "exact", value: "pro" },
		{ kind: "property", key: "seats", operator: "gt", value: "10" },
		{ kind: "property", key: "email", operator: "is_set", value: "ignored" },
		{ kind: "event", event: "signed_up", did: true, count: 30, period: "day" },
		{ kind: "event", event: "$pageview", did: false, count: 2, period: "week" },
	],
};

describe("a cohort's conditions", () => {
	it("are written as one group of the API's conditions", () => {
		expect(toFilters(edited)).toEqual({
			properties: {
				type: "OR",
				values: [
					{ type: "person", key: "plan", operator: "exact", value: "pro" },
					{ type: "person", key: "seats", operator: "gt", value: 10 },
					{ type: "person", key: "email", operator: "is_set" },
					{
						type: "behavioral",
						key: "signed_up",
						value: "performed_event",
						event_type: "events",
						time_value: 30,
						time_interval: "day",
					},
					{
						type: "behavioral",
						key: "$pageview",
						value: "performed_event",
						event_type: "events",
						time_value: 2,
						time_interval: "week",
						negation: true,
					},
				],
			},
		});
	});

	it("are read back as they were written, and from PostHog's group in a group", () => {
		const back = fromFilters(toFilters(edited));
		expect(back?.match).toBe("OR");
		expect(back?.conditions).toEqual([
			{ kind: "property", key: "plan", operator: "exact", value: "pro" },
			{ kind: "property", key: "seats", operator: "gt", value: "10" },
			{ kind: "property", key: "email", operator: "is_set", value: "" },
			edited.conditions[3],
			edited.conditions[4],
		]);
		const posthogs = {
			properties: {
				type: "OR" as const,
				values: [{ type: "AND", values: [{ type: "person", key: "plan", value: "pro" }] }],
			},
		};
		expect(fromFilters(posthogs)).toEqual({
			match: "AND",
			conditions: [{ kind: "property", key: "plan", operator: "exact", value: "pro" }],
		});
	});

	it("are not edited where they're more than the app edits, so none is lost", () => {
		const more = (item: Record<string, unknown>) =>
			fromFilters({ properties: { type: "AND", values: [item] } });
		expect(more({ type: "cohort", key: "id", value: 3 })).toBeNull();
		expect(more({ type: "person", key: "plan", value: "pro", negation: true })).toBeNull();
		expect(more({ type: "person", key: "v", operator: "semver_gt", value: "1.0.0" })).toBeNull();
		expect(more({ type: "person", key: "plan", value: ["pro", "team"] })).toBeNull();
		expect(
			more({
				type: "behavioral",
				key: "x",
				value: "performed_event_multiple",
				time_value: 1,
				time_interval: "day",
			}),
		).toBeNull();
		expect(
			more({
				type: "behavioral",
				key: 4,
				value: "performed_event",
				event_type: "actions",
				time_value: 1,
				time_interval: "day",
			}),
		).toBeNull();
		expect(
			more({
				type: "behavioral",
				key: "x",
				value: "performed_event",
				time_value: 1,
				time_interval: "day",
				event_filters: [{ type: "event", key: "$browser", value: "Chrome" }],
			}),
		).toBeNull();
		// Two groups side by side.
		expect(
			fromFilters({
				properties: {
					type: "OR",
					values: [
						{ type: "AND", values: [] },
						{ type: "AND", values: [] },
					],
				},
			}),
		).toBeNull();
		expect(fromFilters(null)).toBeNull();
	});

	it("are whole only when each names what it compares, and a value where one is needed", () => {
		expect(complete(edited)).toBe(true);
		expect(complete({ match: "AND", conditions: [] })).toBe(false);
		expect(
			complete({
				match: "AND",
				conditions: [{ kind: "property", key: "plan", operator: "exact", value: " " }],
			}),
		).toBe(false);
		expect(
			complete({
				match: "AND",
				conditions: [{ kind: "event", event: "", did: true, count: 1, period: "day" }],
			}),
		).toBe(false);
		expect(
			complete({
				match: "AND",
				conditions: [{ kind: "event", event: "x", did: true, count: 0, period: "day" }],
			}),
		).toBe(false);
	});

	it("are said in words, whatever they hold", () => {
		expect(
			said({
				properties: {
					type: "AND",
					values: [
						{ type: "person", key: "plan", operator: "exact", value: "pro" },
						{
							type: "OR",
							values: [
								{ type: "cohort", key: "id", value: 7, operator: "not_in" },
								{
									type: "behavioral",
									key: "signed_up",
									value: "performed_event",
									time_value: 30,
									time_interval: "day",
								},
								{
									type: "behavioral",
									key: "paid",
									value: "performed_event",
									negation: true,
									time_value: 1,
									time_interval: "month",
								},
							],
						},
					],
				},
			}),
		).toEqual([
			"All of:",
			"  plan is “pro”",
			"  Any of:",
			"    not in cohort 7",
			"    did signed_up in the last 30 days",
			"    didn't do paid in the last 1 month",
		]);
	});
});
