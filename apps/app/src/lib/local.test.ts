import { LOCAL_DEVELOPMENT_FILTER } from "@plovent/api/test-accounts";
import { describe, expect, it } from "vitest";

import {
	asShown,
	countLocal,
	leavesOutLocal,
	localNotice,
	localShown,
	showLocal,
} from "./local.ts";

const EMAILS = { type: "person", key: "email", operator: "not_icontains", value: "@example.com" };

describe("local development", () => {
	it("is left out by the default, and by any list holding its filter, while the default is on", () => {
		const local = [{ ...LOCAL_DEVELOPMENT_FILTER }];
		expect(leavesOutLocal({ test_account_filters: local })).toBe(true);
		expect(
			leavesOutLocal({
				test_account_filters: [EMAILS, ...local],
				test_account_filters_default_checked: true,
			}),
		).toBe(true);
		expect(leavesOutLocal({ test_account_filters: [EMAILS] })).toBe(false);
		expect(leavesOutLocal({ test_account_filters: [] })).toBe(false);
		expect(
			leavesOutLocal({ test_account_filters: local, test_account_filters_default_checked: false }),
		).toBe(false);
	});

	it("is counted by taking its filter out, and the project's other filters are kept", () => {
		const known = { test_account_filters: [EMAILS, { ...LOCAL_DEVELOPMENT_FILTER }] };
		expect(countLocal(known, true)).toEqual({ test_account_filters: [EMAILS] });
		expect(leavesOutLocal(countLocal(known, true))).toBe(false);
	});

	it("is left out again by putting its filter back once, and the default on where it was off", () => {
		expect(countLocal({ test_account_filters: [EMAILS] }, false)).toEqual({
			test_account_filters: [EMAILS, LOCAL_DEVELOPMENT_FILTER],
		});
		const off = {
			test_account_filters: [{ ...LOCAL_DEVELOPMENT_FILTER }],
			test_account_filters_default_checked: false,
		};
		const back = countLocal(off, false);
		expect(back).toEqual({
			test_account_filters: [LOCAL_DEVELOPMENT_FILTER],
			test_account_filters_default_checked: true,
		});
		expect(leavesOutLocal(back)).toBe(true);
	});

	it("is told of where it is all there is and left out, or counted beside a live site's", () => {
		expect(localNotice(true, 12, 0)).toBe("only-local");
		expect(localNotice(false, 12, 40)).toBe("counted");
		// Nothing local, a live site that leaves it out, or a project still only local and counting it.
		expect(localNotice(true, 0, 0)).toBeNull();
		expect(localNotice(false, 0, 40)).toBeNull();
		expect(localNotice(true, 12, 40)).toBeNull();
		expect(localNotice(false, 12, 0)).toBeNull();
	});

	it("is shown in this tab alone, for one project, in the questions that say nothing of it", () => {
		const trend = { kind: "trend", series: [] };
		expect(asShown("shop", trend)).toBe(trend);
		showLocal("shop", true);
		expect(localShown("shop")).toBe(true);
		expect(asShown("shop", trend)).toEqual({ ...trend, filter_test_accounts: false });
		// Another project's, a question that says (a dashboard's filter), and a kind that takes none.
		expect(asShown("blog", trend)).toBe(trend);
		const said = { ...trend, filter_test_accounts: true };
		expect(asShown("shop", said)).toBe(said);
		const sql = { kind: "sql", query: "select 1" };
		expect(asShown("shop", sql)).toBe(sql);
		// Kept for the tab, and taken back.
		expect(sessionStorage.getItem("plovent.local-development-shown")).toBe('["shop"]');
		showLocal("shop", false);
		expect(asShown("shop", trend)).toBe(trend);
	});
});
