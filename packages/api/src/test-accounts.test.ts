import { describe, expect, it } from "vitest";

import { DEFAULT_TEST_ACCOUNT_FILTERS, TEST_FILTERED_KINDS } from "./settings.ts";
import {
	isLocalDevelopmentFilter,
	LOCAL_DEVELOPMENT_FILTER,
	TEST_FILTERED_KIND_NAMES,
} from "./test-accounts.ts";

describe("the app's names for test accounts", () => {
	it("names every kind that takes filter_test_accounts, as the schemas say, and no other", () => {
		expect([...TEST_FILTERED_KIND_NAMES].sort()).toEqual([...TEST_FILTERED_KINDS].sort());
	});

	it("is the default's one filter", () => {
		expect(DEFAULT_TEST_ACCOUNT_FILTERS).toEqual([LOCAL_DEVELOPMENT_FILTER]);
		expect(isLocalDevelopmentFilter({ ...LOCAL_DEVELOPMENT_FILTER })).toBe(true);
		expect(isLocalDevelopmentFilter({ ...LOCAL_DEVELOPMENT_FILTER, value: "localhost" })).toBe(
			false,
		);
		expect(isLocalDevelopmentFilter(null)).toBe(false);
	});
});
