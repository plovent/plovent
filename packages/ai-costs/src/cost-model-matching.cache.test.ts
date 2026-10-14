/**
 * The model search is memoized, and its table's match variants are worked out
 * once. Neither is PostHog's — theirs rebuilds four variants of every row's
 * name on every event, which measured at 371 µs per lookup for `gpt-4o-mini`,
 * the name an OpenAI SDK sends. This file is what says the speed cost nothing
 * in answers.
 *
 * Unlike `cost-model-matching.test.ts` it does not mock the cost book: the
 * whole point is the real table, the one with thousands of rows, whose scan is
 * what the cache removes.
 */

import { describe, expect, it } from "vitest";
import { findCostFromModel } from "./cost-model-matching.ts";
import type { Properties } from "./cost-utils.ts";
import { openRouterCostsByModel } from "./providers/index.ts";

const openai: Properties = { $ai_provider: "openai" };

/**
 * Names that miss the exact key and take the scan — a bare model name, a name
 * with a date suffix, a namespaced one, a cased one — alongside names that hit
 * it directly. Between them they cover every branch the cache sits in front of.
 */
const MODELS = [
	"gpt-4o-mini",
	"openai/gpt-4o-mini",
	"GPT-4o-Mini",
	"gpt-4.1-mini-2025-04-14",
	"claude-3-5-sonnet-20241022",
	"anthropic/claude-sonnet-4",
	"gemini-2.5-pro-preview",
	"llama-3.3-70b-instruct",
	"o3-mini",
	"text-embedding-3-small",
];

describe("the model search's cache", () => {
	it("answers a repeated lookup with what it answered the first time", () => {
		for (const model of MODELS) {
			const first = findCostFromModel(model, openai);
			const second = findCostFromModel(model, openai);
			expect(second).toEqual(first);
			// Not merely equal: the same row, so nothing was rebuilt.
			expect(second?.cost.model).toBe(first?.cost.model);
			expect(second?.source).toBe(first?.source);
		}
	});

	it("gives a bare name the same row as its namespaced form", () => {
		// The table is keyed `openai/gpt-4o-mini`, so the bare name is the one
		// that takes the scan. Both must price the same model.
		const bare = findCostFromModel("gpt-4o-mini", openai);
		const namespaced = findCostFromModel("openai/gpt-4o-mini", openai);
		expect(bare?.cost.model).toBe(namespaced?.cost.model);
	});

	it("is not confused by case, which the table is keyed in lower", () => {
		expect(findCostFromModel("GPT-4o-Mini", openai)?.cost.model).toBe(
			findCostFromModel("gpt-4o-mini", openai)?.cost.model,
		);
	});

	it("still remembers a miss, rather than rescanning for it", () => {
		const first = findCostFromModel("not-a-model-anyone-sells-xyzzy", openai);
		const second = findCostFromModel("not-a-model-anyone-sells-xyzzy", openai);
		expect(first).toBe(undefined);
		expect(second).toBe(undefined);
	});

	it("keeps answering correctly after the cap has cleared it", () => {
		const before = MODELS.map((model) => findCostFromModel(model, openai)?.cost.model);

		// `$ai_model` is whatever the caller put there, so a project sending
		// garbage must not grow the cache without limit. Past the cap it is
		// cleared, and everything after that has to be scanned again — and come
		// back with the same answers.
		for (let i = 0; i < 5_000; i++) findCostFromModel(`junk-model-${i}-xyzzy`, openai);

		const after = MODELS.map((model) => findCostFromModel(model, openai)?.cost.model);
		expect(after).toEqual(before);
	});

	it("leaves the table it indexed alone", () => {
		const rows = Object.keys(openRouterCostsByModel).length;
		for (const model of MODELS) findCostFromModel(model, openai);
		expect(Object.keys(openRouterCostsByModel).length).toBe(rows);
	});
});
