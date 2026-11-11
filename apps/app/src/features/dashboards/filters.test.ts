import { describe as group, expect, it } from "vitest";

import {
	complete,
	DashboardSearch,
	describe,
	draftOf,
	filtersOf,
	NEW_FILTER,
	tileNote,
} from "./filters.ts";
import * as v from "valibot";

group("draftOf and filtersOf", () => {
	it("say nothing for none", () => {
		const draft = draftOf({});
		expect(draft).toEqual({
			range: "",
			filters: [],
			breakdown: undefined,
			interval: "",
			testAccounts: "",
			rest: {},
		});
		expect(filtersOf(draft)).toEqual({});
	});

	it("edit a range, property filters and one breakdown, and send them back as saved", () => {
		const saved = {
			window: { from: "-30d" },
			filters: [
				{ type: "event", key: "$browser", operator: "exact", value: "Chrome" },
				{ type: "person", key: "plan", operator: "is_set" },
			],
			breakdowns: [{ type: "event", property: "$os" }],
		};
		const draft = draftOf(saved);
		expect(draft.range).toBe("30d");
		expect(draft.filters).toEqual([
			{ kind: "property", type: "event", key: "$browser", operator: "exact", value: "Chrome" },
			{ kind: "property", type: "person", key: "plan", operator: "is_set", value: "" },
		]);
		expect(draft.breakdown).toEqual({ type: "event", property: "$os" });
		expect(filtersOf(draft)).toEqual(saved);
	});

	it("keep what the form can't say, as it was saved", () => {
		const saved = {
			window: { from: "2026-01-01", to: "2026-02-01" },
			filters: [
				{ type: "cohort", key: "id", value: 4 },
				{ all: [{ type: "event", key: "a", value: "b" }] },
				{ type: "event", key: "$current_url", operator: "between", value: [1, 2] },
			],
			breakdowns: [
				{ type: "event", property: "$os" },
				{ type: "person", property: "plan" },
			],
			breakdown_limit: 5,
		};
		const draft = draftOf(saved);
		expect(draft.range).toEqual({ kept: saved.window });
		expect(draft.filters.every((filter) => filter.kind === "kept")).toBe(true);
		expect(draft.breakdown).toEqual({ kept: saved.breakdowns });
		expect(draft.rest).toEqual({ breakdown_limit: 5 });
		expect(filtersOf(draft)).toEqual(saved);
	});

	it("edit the interval and the test accounts, each the layer below's when unset", () => {
		const draft = draftOf({ interval: "week", filter_test_accounts: true });
		expect(draft.interval).toBe("week");
		expect(draft.testAccounts).toBe("out");
		expect(filtersOf(draft)).toEqual({ interval: "week", filter_test_accounts: true });
		expect(filtersOf({ ...draft, interval: "month", testAccounts: "in" })).toEqual({
			interval: "month",
			filter_test_accounts: false,
		});
		expect(filtersOf({ ...draft, interval: "", testAccounts: "" })).toEqual({});
	});

	it("clear the insights' breakdowns with none, and type a number compared as one", () => {
		const draft = {
			...draftOf({}),
			range: "7d",
			breakdown: "none" as const,
			filters: [{ ...NEW_FILTER, key: " amount ", operator: "gt" as const, value: " 10 " }],
		};
		expect(filtersOf(draft)).toEqual({
			window: { from: "-7d" },
			filters: [{ type: "event", key: "amount", operator: "gt", value: 10 }],
			breakdowns: [],
		});
	});

	it("are complete only where every property is named", () => {
		expect(complete({ ...draftOf({}), filters: [NEW_FILTER] })).toBe(false);
		expect(complete({ ...draftOf({}), breakdown: { type: "person", property: "" } })).toBe(false);
		expect(complete(draftOf({ breakdowns: [{ type: "event", property: "$os" }] }))).toBe(true);
	});
});

group("describe", () => {
	it("says each filter in force in a few words", () => {
		expect(
			describe({
				window: { from: "-30d" },
				filters: [
					{ type: "event", key: "$browser", operator: "exact", value: "Chrome" },
					{ type: "person", key: "plan", operator: "is_not_set" },
					{ type: "cohort", key: "id", value: 4, operator: "not_in" },
				],
				breakdowns: [{ type: "event", property: "$os" }],
				filter_test_accounts: true,
			}),
		).toEqual([
			"The last 30 days",
			"$browser is Chrome",
			"plan is not set",
			"Not in cohort 4",
			"By $os",
			"Test accounts left out",
		]);
		expect(describe({ window: { from: "2026-01-01", to: "2026-02-01" }, breakdowns: [] })).toEqual([
			"2026-01-01 to 2026-02-01",
			"No breakdown",
		]);
		expect(describe({})).toEqual([]);
		expect(describe({ interval: "week", filter_test_accounts: false })).toEqual([
			"Weekly",
			"Test accounts kept in",
		]);
	});
});

group("tileNote", () => {
	it("says a tile's own filters, as its", () => {
		expect(tileNote({ window: { from: "-7d" } })).toBe("Last 7 days · this tile");
		expect(tileNote({ window: { from: "-7d" }, interval: "day" })).toBe(
			"Last 7 days · Daily · this tile",
		);
		expect(tileNote({})).toBeNull();
	});
});

group("DashboardSearch", () => {
	it("keeps a range to view over, and drops one that doesn't parse", () => {
		expect(v.parse(DashboardSearch, { over: "30d" })).toEqual({ over: "30d" });
		expect(v.parse(DashboardSearch, { over: "2w" })).toEqual({ over: "2w" });
		expect(v.parse(DashboardSearch, { over: "forever" })).toEqual({ over: undefined });
	});
});
