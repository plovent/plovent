// @vitest-environment node
import { describe, expect, it } from "vitest";

import { deviceOf, idsOf, labelOf, nameOf, placeOf, shownId, valueText } from "./who.ts";

const ID = "0192f3c4-5d6e-7f80-9a1b-2c3d4e5f6a7b";

describe("a person, as the app says them", () => {
	it("is named by an email, else a name, else their id", () => {
		expect(nameOf({ name: "Ada", email: "ada@example.com" }, ID)).toBe("ada@example.com");
		expect(nameOf({ email: " ", $name: "Ada" }, ID)).toBe("Ada");
		expect(nameOf({ email: 7 }, ID)).toBe(ID);
	});

	it("is called by their email or name, else whether they're anonymous and the end of their id", () => {
		expect(labelOf({ email: "ada@example.com" }, ID, true)).toBe("ada@example.com");
		expect(labelOf({}, ID, false)).toBe("Anonymous …2c3d4e5f6a7b");
		expect(labelOf({}, ID, true)).toBe("Person …2c3d4e5f6a7b");
	});

	it("is placed and put on a device where the SDKs said", () => {
		expect(placeOf({ $geoip_city_name: "Lisbon", $geoip_country_name: "Portugal" })).toBe(
			"Lisbon, Portugal",
		);
		expect(placeOf({ $geoip_country_name: "Portugal" })).toBe("Portugal");
		expect(placeOf({})).toBeNull();
		expect(deviceOf({ $initial_browser: "Firefox", $browser: "Chrome", $os: "macOS" })).toBe(
			"Firefox on macOS",
		);
		expect(deviceOf({})).toBeNull();
	});

	it("has each property shown as text", () => {
		expect(valueText("pro")).toBe("pro");
		expect(valueText(3)).toBe("3");
		expect(valueText({ a: [1] })).toBe('{"a":[1]}');
		expect(valueText(null)).toBe("–");
	});
});

describe("a distinct id", () => {
	it("is shortened where an SDK made it, never where the site chose it", () => {
		expect(shownId(ID)).toBe("…2c3d4e5f6a7b");
		expect(shownId("customer-with-a-long-number-0123456789")).toBe(
			"customer-with-a-long-number-0123456789",
		);
	});
});

describe("ids pasted", () => {
	it("are split into person ids and distinct ids, each once", () => {
		expect(idsOf(`${ID.toUpperCase()}\nanon-1, ada@example.com  anon-1\n\n${ID}`)).toEqual({
			person_ids: [ID],
			distinct_ids: ["anon-1", "ada@example.com"],
		});
		expect(idsOf("  ")).toEqual({ person_ids: [], distinct_ids: [] });
	});
});
