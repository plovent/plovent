import { expect, it } from "vitest";

import { holds } from "./list-tools.tsx";

it("keeps a row whose texts hold every word typed, in any case and order", () => {
	expect(holds("", "anything")).toBe(true);
	expect(holds("hero NEW", "new-hero", null)).toBe(true);
	expect(holds("hero ada", "new-hero", "Ada's flag")).toBe(true);
	expect(holds("hero gone", "new-hero", undefined)).toBe(false);
});
