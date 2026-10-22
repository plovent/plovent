/**
 * Every tool's arguments, as its input schema names them: each a real name,
 * none of them a header. The project of a deployment of several comes from
 * the endpoint (API.md §9), so the operations' `X-Plovent-Project`, a `$ref`
 * to the document's parameters, must never become an argument, nor an
 * argument named `undefined`, as it did while `$ref`s went unread.
 */

import { describe, expect, it } from "vitest";
import { issuePropertiesParsed, movedOnly, TOOLS } from "./tools.ts";

const argumentsOf = (tool: (typeof TOOLS)[number]) =>
	Object.keys((tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {});

describe("tools' arguments", () => {
	it("are each named", () => {
		const unnamed = TOOLS.filter((tool) => argumentsOf(tool).includes("undefined")).map(
			(tool) => tool.name,
		);
		expect(unnamed).toEqual([]);
	});

	it("never take the project's header", () => {
		const headers = TOOLS.filter((tool) =>
			argumentsOf(tool).some((name) => name.toLowerCase() === "x-plovent-project"),
		).map((tool) => tool.name);
		expect(headers).toEqual([]);
	});

	it("keep an operation's query parameters", () => {
		const events = TOOLS.find((tool) => tool.name === "event_names");
		expect(events && argumentsOf(events).length).toBeGreaterThan(0);
	});
});

describe("answers an agent reads", () => {
	it("say of a write only what moved, by its path", () => {
		const rule = { id: "r1", rollout_percentage: 5, targeting: { properties: [] } };
		const answer = {
			changed: true,
			flag: { key: "f", filters: { rules: [{ ...rule, rollout_percentage: 10 }] } },
			changes: [
				{
					field: "filters",
					before: { rules: [rule] },
					after: { rules: [{ ...rule, rollout_percentage: 10 }] },
				},
				{ field: "active", before: true, after: false },
				// A rule added: the list whole, as no leaf of it stands alone.
				{ field: "rules", before: [rule], after: [rule, rule] },
				{ field: "name", before: null, after: "Named" },
			],
		};
		expect((movedOnly(answer) as { changes: unknown }).changes).toEqual([
			{ field: "filters.rules[0].rollout_percentage", before: 5, after: 10 },
			{ field: "active", before: true, after: false },
			{ field: "rules", before: [rule], after: [rule, rule] },
			{ field: "name", before: null, after: "Named" },
		]);
		expect(movedOnly({ status: 202 })).toEqual({ status: 202 });
	});

	it("give an issue's events' properties as objects, not as their JSON", () => {
		const event = {
			uuid: "u",
			distinct_id: "d",
			timestamp: "t",
			properties: '{"$browser":"Chrome"}',
		};
		const answer = {
			kind: "error_issues",
			results: { issues: [{ id: "i", first_event: event, last_event: null }], has_more: false },
		};
		expect(issuePropertiesParsed(answer)).toEqual({
			kind: "error_issues",
			results: {
				issues: [
					{
						id: "i",
						first_event: { ...event, properties: { $browser: "Chrome" } },
						last_event: null,
					},
				],
				has_more: false,
			},
		});
		const schema = JSON.stringify(TOOLS.find((tool) => tool.name === "error_issues")?.outputSchema);
		expect(schema).not.toContain("as their JSON");
	});
});
