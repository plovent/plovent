import { describe, expect, it } from "vitest";
import { changesOf } from "./changes.ts";
import { APP_WRITES, CAP_SCOPES, capOf, FULL, oauthScopes } from "./scopes.ts";

describe("a person's cap as it stands today", () => {
	// The owner's, as an older deployment stored it: everything there was, before error_tracking:write.
	const everything = ["query:read", "feature_flag:write", ...APP_WRITES, FULL].join(" ");

	it("holds every scope there is now where it held everything", () => {
		expect(capOf(everything)).toEqual(expect.arrayContaining([...CAP_SCOPES]));
		expect(changesOf({ scopes: everything })).toEqual([
			"error_tracking:write",
			"feature_flag:write",
			FULL,
			"cohort:write",
			"person:write",
			"experiment:write",
			"insight:write",
			"dashboard:write",
		]);
	});

	it("holds erasure only where it holds everything", () => {
		const editor = ["query:read", "cohort:write", "feature_flag:write", FULL].join(" ");
		expect(changesOf({ scopes: editor })).toEqual(["feature_flag:write", FULL, "cohort:write"]);
		expect(capOf(`query:read ${APP_WRITES.join(" ")}`)).not.toContain("person:write");
		// Never named for a cap: only holding everything gives it.
		expect(oauthScopes(["person:write"]).unknown).toEqual(["person:write"]);
		expect(oauthScopes(["admin"]).scopes).not.toContain("person:write");
	});

	it("holds only what it was given otherwise", () => {
		// Full access without the app's own writes: an editor's.
		const editor = ["query:read", "feature_flag:write", FULL].join(" ");
		expect(capOf(editor)).toEqual(["query:read", "feature_flag:write", FULL]);
		expect(capOf(`query:read ${APP_WRITES.join(" ")}`)).not.toContain("error_tracking:write");
		expect(capOf(undefined)).toEqual([]);
	});
});
