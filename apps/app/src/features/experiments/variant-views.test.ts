// @vitest-environment node
// What the variant views work out without drawing (`variant-views.ts`): the
// control, the player's and the still's links, and points on one scale.

import { describe, expect, it } from "vitest";

import { controlOf, plainHeight, playerUrl, pointsOf, sharedScale } from "./variant-views.ts";

const row = (per1000: number | null, x: number | null = 0.5, y = 100) => ({
	count: 1,
	per_1000_sessions: per1000,
	pointer_y: y,
	pointer_relative_x: x,
	pointer_target_fixed: false,
});

describe("the variant views", () => {
	it("takes the variant keyed control as the control, else the first", () => {
		expect(controlOf(["test", "control"])).toBe("control");
		expect(controlOf(["a", "b"])).toBe("a");
	});

	it("links the player at a moment, and the still of a page, in the project", () => {
		const at = "2026-11-03T10:00:00.000+01:00";
		expect(playerUrl("shop", "s/1", at)).toBe(
			`/recordings/s%2F1?project=shop&at=${Date.parse(at)}`,
		);
		expect(playerUrl("shop", "s1", "not a time")).toBe("/recordings/s1?project=shop");
		expect(playerUrl("shop", "s1", at, { page: "https://a.example/?q=1" })).toBe(
			`/recordings/s1?project=shop&at=${Date.parse(at)}&still=1&page=https%3A%2F%2Fa.example%2F%3Fq%3D1`,
		);
	});

	it("scales every side by the strongest place of any, and places points by their share across", () => {
		const scale = sharedScale([{ rows: [row(20), row(null)] }, null, { rows: [row(80)] }]);
		expect(scale).toBe(80);
		expect(sharedScale([{ rows: [row(null)] }])).toBeNull();
		const { points, unplaced } = pointsOf(
			[row(20, 0.25, 300), row(40, null), row(120, 1.4)],
			1000,
			scale,
		);
		expect(points).toEqual([
			{ x: 250, y: 300, strength: 0.25, fixed: false },
			{ x: 1000, y: 100, strength: 1, fixed: false },
		]);
		expect(unplaced).toBe(1);
		expect(pointsOf([row(20)], 1000, null)).toEqual({ points: [], unplaced: 1 });
	});

	it("makes a plain page tall enough for its lowest point, and a screen at least", () => {
		expect(plainHeight([], 800)).toBe(800);
		expect(plainHeight([{ x: 0, y: 2000, strength: 1, fixed: false }], 800)).toBe(2080);
	});
});
