/**
 * Per-visitor sampling past a project's budget (API.md §3.10): one visitor
 * in `n` kept whole, decided alike everywhere by their distinct id, those
 * kept at a higher `n` kept at every lower one.
 */

import { describe, expect, it } from "vitest";
import { keepsVisitor, MAX_SAMPLE, sampleOf } from "./sampling.ts";

const visitors = Array.from({ length: 20_000 }, (_, i) => `visitor-${i}`);

describe("sampling a project's visitors", () => {
	it("steps through powers of two, to one in 64", () => {
		expect([undefined, 0, 1, 1.5, 2, 3, 4, 5, 64, 500].map(sampleOf)).toEqual([
			1, 1, 1, 2, 2, 4, 4, 8, 64, 64,
		]);
		expect(MAX_SAMPLE).toBe(64);
	});

	it("keeps every visitor at 1, and about one in n past it", () => {
		expect(visitors.every((id) => keepsVisitor("p", id, 1))).toBe(true);
		for (const n of [2, 4, 16, 64]) {
			const kept = visitors.filter((id) => keepsVisitor("p", id, n)).length;
			expect(kept / visitors.length).toBeGreaterThan(0.8 / n);
			expect(kept / visitors.length).toBeLessThan(1.2 / n);
		}
	});

	it("keeps at a lower n everyone it keeps at a higher, so a rising n leaves no one out twice", () => {
		for (const [low, high] of [
			[2, 4],
			[4, 64],
		] as const) {
			for (const id of visitors.filter((one) => keepsVisitor("p", one, high))) {
				expect(keepsVisitor("p", id, low)).toBe(true);
			}
		}
	});

	it("decides each project's visitors on its own", () => {
		const here = visitors.filter((id) => keepsVisitor("a", id, 4));
		const there = visitors.filter((id) => keepsVisitor("b", id, 4));
		expect(here).not.toEqual(there);
	});
});
