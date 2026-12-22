import { expect, it } from "vitest";

import { cutAt } from "./line-chart.tsx";

it("cuts the period before off only where it would flatten this one", () => {
	expect(cutAt([2, 20], [0, 9000])).toBe(25);
	expect(cutAt([2, 20], [0, 60])).toBeNull();
	expect(cutAt([0, 0], [5, 9000])).toBeNull();
	expect(cutAt([4], [])).toBeNull();
});
