import { expect, test } from "vitest";

import {
	attributionQuestion,
	AttributionSearch,
	formatCredit,
	totalsSentence,
	likelyGoals,
} from "./question.ts";
import * as v from "valibot";

const TOTALS = {
	conversions: 120,
	attributed: 100,
	unattributed: 15,
	unlinked: 5,
	value: 5400.5,
	attributed_value: 4900,
	currencies: 1,
};

test("asks only what the URL says, so the project's own lookback and model decide the rest", () => {
	expect(attributionQuestion("purchase", {}, "-30d")).toEqual({
		kind: "attribution",
		window: { from: "-30d" },
		conversion_goal: { event: "purchase" },
		breakdown: "channel_type",
		limit: 100,
	});
	expect(
		attributionQuestion(
			"purchase",
			{ by: "utm_campaign", lookback: 30, first: true, direct: false, model: "linear" },
			"-7d",
		),
	).toEqual({
		kind: "attribution",
		window: { from: "-7d" },
		conversion_goal: { event: "purchase" },
		breakdown: "utm_campaign",
		lookback_days: 30,
		conversions: "first",
		exclude_direct: true,
		order_by: { model: "linear" },
		limit: 100,
	});
});

test("drops what a link got wrong, and keeps the rest", () => {
	expect(
		v.parse(AttributionSearch, { goal: "purchase", by: "browser", lookback: 400, model: "linear" }),
	).toEqual({ goal: "purchase", model: "linear" });
});

test("says what could be credited, and why the rest could not", () => {
	expect(totalsSentence(TOTALS, 90)).toBe(
		"120 conversions, 100 credited to a visit, 15 with no visit in the 90 days before, 5 from visitors counted without an id.",
	);
	expect(
		totalsSentence({ ...TOTALS, conversions: 1, attributed: 1, unattributed: 0, unlinked: 0 }, 1),
	).toBe("1 conversion, 1 credited to a visit.");
	expect(totalsSentence({ ...TOTALS, attributed: 119, unattributed: 1, unlinked: 0 }, 1)).toBe(
		"120 conversions, 119 credited to a visit, 1 with no visit in the day before.",
	);
	expect(totalsSentence({ ...TOTALS, conversions: 0 }, 90)).toBe("No conversions in this range.");
});

test("writes credit as parts of a conversion", () => {
	expect(formatCredit(31)).toBe("31");
	expect(formatCredit(26.4)).toBe("26.4");
	expect(formatCredit(0.333333)).toBe("0.3");
	expect(formatCredit(1234.04)).toBe("1,234");
});

test("offers the site's own events as goals, the busiest first, before an SDK's", () => {
	expect(likelyGoals(["$pageview", "$autocapture", "purchase", "signed up"])).toEqual([
		"purchase",
		"signed up",
		"$autocapture",
	]);
	expect(likelyGoals(["$pageview"])).toEqual([]);
});
