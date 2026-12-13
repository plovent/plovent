/**
 * AI visibility's prompts in the library object (API.md §5.72), over
 * `node:sqlite`: active up to the cap given, one active prompt a text in
 * any case and spacing, archived rather than deleted, and brought back
 * only within the cap.
 */

import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { Library } from "./object.ts";
import { isRefused, type Outcome } from "./refusals.ts";

const NOW = Date.parse("2026-12-14T12:00:00Z");

const made = <T>(outcome: Outcome<T> | null): T => {
	if (outcome === null || isRefused(outcome)) throw new Error(JSON.stringify(outcome));
	return outcome;
};

const refusal = <T>(outcome: Outcome<T> | null) =>
	outcome !== null && isRefused(outcome) ? outcome.refused : null;

function setup() {
	const prompts = new Library(nodeSql(), { now: NOW }).visibilityPrompts;
	const add = (id: string, text: string, cap = 2, agent = false) =>
		prompts.create({ id, text, cap, by: "tok_1", now: NOW, agent });
	return { prompts, add };
}

describe("AI visibility's prompts", () => {
	it("are added up to the cap of active prompts, oldest first", () => {
		const { prompts, add } = setup();
		made(add("p1", "best analytics tool"));
		expect(made(add("p2", "cookieless analytics", 2, true)).prompt).toMatchObject({
			agent_made: true,
			archived: false,
		});
		expect(refusal(add("p3", "third"))).toMatchObject({ status: 409, code: "too_many_prompts" });
		expect(prompts.list().map((prompt) => prompt.id)).toEqual(["p1", "p2"]);
	});

	it("are one a text, in any case and spacing", () => {
		const { add } = setup();
		made(add("p1", "Best analytics tool"));
		expect(refusal(add("p2", "  best   ANALYTICS tool "))).toMatchObject({
			code: "prompt_exists",
			attr: "text",
		});
	});

	it("archived, are left out, make room, and come back only within the cap", () => {
		const { prompts, add } = setup();
		made(add("p1", "one"));
		made(add("p2", "two"));
		made(prompts.update("p1", { archived: true, cap: 2, by: "tok_2", now: NOW + 1 }));
		expect(prompts.list().map((prompt) => prompt.id)).toEqual(["p2"]);
		expect(prompts.list(true).map((prompt) => prompt.id)).toEqual(["p1", "p2"]);
		made(add("p3", "three"));
		expect(
			refusal(prompts.update("p1", { archived: false, cap: 2, by: "tok_2", now: NOW })),
		).toMatchObject({
			code: "too_many_prompts",
		});
		expect(prompts.get("p1")).toMatchObject({ archived: true, updated_by: "tok_2" });
		expect(prompts.update("nope", { archived: true, cap: 2, by: "tok_2", now: NOW })).toBeNull();
	});
});
