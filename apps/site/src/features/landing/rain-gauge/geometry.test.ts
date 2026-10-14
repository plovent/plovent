import { describe, expect, it } from "vitest";

import { DATA, REST } from "./data.gen.ts";
import { prism, turnedAboutY } from "./geometry.ts";

describe("the page's port of the kit's prism", () => {
	it("draws the tipping bucket at rest as the build did", () => {
		const F = turnedAboutY(DATA.cup.pivot, DATA.cup.tilt, 1);
		DATA.cup.parts.forEach(({ polygon, s }, index) => {
			expect(prism(F, polygon, s[0], s[1], DATA.projection)).toEqual(REST.cup[index]);
		});
	});

	it("draws the closed flap as the build did", () => {
		const F = turnedAboutY(DATA.flap.hinge, 0, -1);
		DATA.flap.parts.forEach(({ polygon, s }, index) => {
			expect(prism(F, polygon, s[0], s[1], DATA.projection)).toEqual(REST.flap[index]);
		});
	});
});
