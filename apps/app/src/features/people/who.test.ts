import { describe, expect, it } from "vitest";

import { labelOf, shownId } from "./who.ts";

const ID = "01a25c21-a983-7601-943e-8660656a6108";

describe("what a person is called", () => {
	it("is their email or name, else the end of their id and whether they're anonymous", () => {
		expect(labelOf({ email: "ada@example.com" }, ID, true)).toBe("ada@example.com");
		expect(labelOf({}, ID, false)).toBe("Anonymous …8660656a6108");
		expect(labelOf({}, ID, true)).toBe("Person …8660656a6108");
	});

	it("shortens an id an SDK made, never one the site chose", () => {
		expect(shownId(ID)).toBe("…8660656a6108");
		expect(shownId("customer-with-a-long-number-0123456789")).toBe(
			"customer-with-a-long-number-0123456789",
		);
	});
});
