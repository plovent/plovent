import { describe, expect, it } from "vitest";
import { firstPartyPathOf } from "./plugin.ts";

describe("where the site serves capture", () => {
	it("is /_p where the deployment is bound, the path given, or nowhere", () => {
		expect(firstPartyPathOf({ binding: "PLOVENT" })).toBe("/_p");
		expect(firstPartyPathOf({ binding: "PLOVENT", firstParty: { path: "stats" } })).toBe("/stats");
		expect(firstPartyPathOf({ binding: "PLOVENT", firstParty: false })).toBeUndefined();
		expect(firstPartyPathOf({})).toBeUndefined();
		expect(firstPartyPathOf(undefined)).toBeUndefined();
	});
});
