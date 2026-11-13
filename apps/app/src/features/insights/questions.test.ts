/**
 * The insight pages' settings as questions (API.md §5.3, §5.5, §5.11, §6),
 * their answers as the pages read them, and a saved question back into the
 * page's settings, so a saved insight opens where it was made, or, where
 * that page can't say all of it, stays shown as saved.
 */

import { describe, expect, it } from "vitest";

import { formatBytes } from "../../lib/format.ts";
import { pathsQuestion, pathsSearchOf } from "./paths.ts";
import { curveOf, retentionQuestion, retentionSearchOf } from "./retention.ts";
import { editorOf } from "./saved.ts";
import { formatCost, savedSqlOf, sqlQuestion, sqlSearchOf } from "./sql.ts";
import { linesOf, trendName, trendQuestion, trendSearchOf } from "./trend.ts";
import { rangeFrom } from "./window.ts";

describe("a trend", () => {
	it("asks its series, breakdown and comparison over the range, by its interval", () => {
		expect(
			trendQuestion(
				{
					series: [
						{ event: "$pageview", math: "dau" },
						{ event: "purchase", math: "sum", property: "revenue" },
						{ event: null, math: "total", property: "unused" },
					],
					breakdown: { type: "person", property: "plan" },
					compare: true,
				},
				"-30d",
				"day",
			),
		).toEqual({
			kind: "trend",
			window: { from: "-30d" },
			interval: "day",
			series: [
				{ event: "$pageview", math: "dau" },
				{ event: "purchase", math: "sum", math_property: "revenue" },
				{ event: null, math: "total" },
			],
			breakdowns: [{ type: "person", property: "plan" }],
			breakdown_limit: 10,
			compare: true,
		});
	});

	it("asks the window's total for a number, and page views by default", () => {
		expect(trendQuestion({ display: "number", interval: "week" }, "-7d", "day")).toMatchObject({
			interval: "total",
			series: [{ event: "$pageview", math: "total" }],
		});
		expect(trendQuestion({ interval: "week" }, "-7d", "day").interval).toBe("week");
		expect(trendName({ breakdown: { type: "event", property: "$browser" } })).toBe(
			"$pageview by $browser",
		);
	});

	it("draws a line for each value of the breakdown, against the period before's", () => {
		const lines = linesOf(
			{
				periods: ["2026-11-01T00:00:00Z", "2026-11-02T00:00:00Z"],
				series: [
					{
						series: 0,
						label: "$pageview",
						event: "$pageview",
						math: "dau",
						breakdown: ["Chrome"],
						values: [3, 4],
						total: 6,
					},
					{
						series: 0,
						label: "$pageview",
						event: "$pageview",
						math: "dau",
						breakdown: [null],
						values: [1, 0],
						total: 1,
					},
					{
						series: 0,
						label: "$pageview",
						event: "$pageview",
						math: "dau",
						breakdown: null,
						other: true,
						values: [0, 1],
						total: 1,
					},
				],
				previous: {
					periods: ["2026-10-30T00:00:00Z", "2026-10-31T00:00:00Z"],
					series: [
						{
							series: 0,
							label: "$pageview",
							event: "$pageview",
							math: "dau",
							breakdown: ["Chrome"],
							values: [2, 2],
							total: 3,
						},
					],
				},
			},
			["Unique users of $pageview"],
		);
		expect(lines.map((line) => [line.label, line.total, line.previousTotal])).toEqual([
			["Chrome", 6, 3],
			["(none)", 1, undefined],
			["Other", 1, undefined],
		]);
	});

	it("opens back into the page where the page can say all of it", () => {
		const saved = {
			v: 1,
			kind: "trend",
			window: { from: "-30d" },
			interval: "day",
			series: [{ event: "signed up", math: "avg", math_property: "seats" }],
			breakdowns: [{ type: "event", property: "$browser" }],
			breakdown_limit: 10,
			compare: true,
		};
		expect(trendSearchOf(saved, "ActionsBar")).toEqual({
			series: [{ event: "signed up", math: "avg", property: "seats" }],
			breakdown: { type: "event", property: "$browser" },
			compare: true,
			display: "bar",
			range: "30d",
		});
		// Its questions round-trip: the page asks what was saved.
		const reopened = trendSearchOf(saved, "ActionsBar");
		expect(reopened && trendQuestion(reopened, "-30d", "day")).toMatchObject({
			series: saved.series,
			breakdowns: saved.breakdowns,
		});
		// Its own limit on a breakdown's lines round-trips too: 25 where it's saved so, and where it
		// says none, as the API keeps 25 then; never the page's own 10 in its place.
		for (const [kept, limit] of [
			[{ ...saved, breakdown_limit: 25 }, 25],
			[{ ...saved, breakdown_limit: 3 }, 3],
			[{ ...saved, breakdown_limit: undefined }, 25],
		] as const) {
			const again = trendSearchOf(JSON.parse(JSON.stringify(kept)), "ActionsBar");
			expect(again?.limit).toBe(limit);
			expect(again && trendQuestion(again, "-30d", "day").breakdown_limit).toBe(limit);
		}
		// Filters, a formula, an action, a fixed window: shown as saved, not edited.
		for (const other of [
			{ ...saved, filters: [{ type: "event", key: "x", operator: "exact", value: "y" }] },
			{ ...saved, formulas: [{ formula: "A / 2" }] },
			{ ...saved, series: [{ action: 3, math: "total" }] },
			{ ...saved, series: [{ event: "x", math: "total", filters: [] }] },
			{ ...saved, window: { from: "2026-10-01", to: "2026-10-08" } },
		]) {
			expect(trendSearchOf(other), JSON.stringify(other)).toBeNull();
		}
	});
});

describe("retention", () => {
	it("asks for the cohorts of the first time, by week, eight of them, by default", () => {
		expect(retentionQuestion({})).toEqual({
			kind: "retention",
			target: { event: "$pageview" },
			returning: { event: "$pageview" },
			retention_type: "retention_first_time",
			interval: "week",
			total_intervals: 8,
		});
		expect(retentionQuestion({ returning: null, type: "recurring", period: "day" })).toMatchObject({
			returning: { event: null },
			retention_type: "retention_recurring",
			interval: "day",
		});
	});

	it("draws the share back each period, every cohort that reached it weighed by its size", () => {
		const curve = curveOf([
			{ period: "w1", persons: 100, retained: [100, 50, 20] },
			{ period: "w2", persons: 300, retained: [300, 90] },
			{ period: "w3", persons: 0, retained: [0] },
		]);
		expect(curve).toEqual([100, 35, 20]);
	});

	it("opens back into the page", () => {
		expect(
			retentionSearchOf({
				v: 1,
				kind: "retention",
				target: { event: "signed up" },
				returning: { event: null },
				retention_type: "retention_recurring",
				interval: "month",
				total_intervals: 12,
			}),
		).toEqual({
			target: "signed up",
			returning: null,
			type: "recurring",
			period: "month",
			periods: 12,
		});
		expect(
			retentionSearchOf({ kind: "retention", target: { event: "a", filters: [] }, returning: {} }),
		).toBeNull();
	});
});

describe("paths", () => {
	it("asks page views by path from an anchor, or the events picked", () => {
		expect(pathsQuestion({ start: "/pricing" }, "-7d")).toEqual({
			kind: "paths",
			window: { from: "-7d" },
			step_sources: [{ event: "$pageview", naming_property: "$pathname" }],
			max_steps: 5,
			max_rows_per_step: 5,
			anchor: { type: "start", item: { event: "$pageview", label: "/pricing" } },
		});
		expect(
			pathsQuestion(
				{ source: "events", events: ["signed up", "paid"], end: "paid", steps: 3 },
				"-30d",
			),
		).toMatchObject({
			step_sources: [{ event: "signed up" }, { event: "paid" }],
			max_steps: 3,
			anchor: { type: "end", item: { event: "paid" } },
		});
	});

	it("opens back into the page", () => {
		const asked = pathsQuestion({ source: "screens", end: "Checkout", rows: 10 }, "-30d");
		expect(pathsSearchOf(asked)).toEqual({
			source: "screens",
			end: "Checkout",
			rows: 10,
			range: "30d",
		});
		expect(
			pathsSearchOf({ ...asked, excluded_items: [{ event: "$screen", label: "x" }] }),
		).toBeNull();
	});
});

describe("SQL", () => {
	it("opens back into the page, and says what it read and cost", () => {
		expect(sqlSearchOf({ v: 1, kind: "sql", query: "SELECT 1", window: { from: "-90d" } })).toEqual(
			{
				query: "SELECT 1",
				range: "90d",
			},
		);
		expect(
			sqlSearchOf({
				kind: "sql",
				query: "SELECT :n",
				variables: { n: { type: "number", default: 1 } },
			}),
		).toBeNull();
		expect(formatBytes(8_654_524)).toBe("8.7 MB");
		expect(formatBytes(512)).toBe("512 B");
		expect(formatCost(0.00042)).toBe("$0.0004");
		expect(formatCost(1.5)).toBe("$1.50");
	});

	it("keeps a saved query's time zone: run with it, and saved back with it", () => {
		const saved = {
			v: 1,
			kind: "sql",
			query: "SELECT toDate(timestamp) AS day, count() FROM events GROUP BY day",
			window: { from: "-30d" },
			timezone: "Europe/Berlin",
		};
		const reopened = sqlSearchOf(saved);
		expect(reopened).toEqual({ query: saved.query, timezone: "Europe/Berlin", range: "30d" });
		expect(sqlQuestion(saved.query, "-30d", reopened?.timezone)).toEqual({
			query: saved.query,
			window: { from: "-30d" },
			timezone: "Europe/Berlin",
			limit: 500,
		});
		expect(savedSqlOf(saved.query, "-30d", reopened?.timezone)).toEqual({
			kind: "sql",
			query: saved.query,
			window: { from: "-30d" },
			timezone: "Europe/Berlin",
		});
		// One without a zone asks and saves none.
		expect(savedSqlOf("SELECT 1", "-7d")).toEqual({
			kind: "sql",
			query: "SELECT 1",
			window: { from: "-7d" },
		});
	});
});

describe("a saved insight", () => {
	it("opens in its page with its id, or nowhere where no page says its question", () => {
		expect(
			editorOf({
				id: 12,
				question: { v: 1, kind: "sql", query: "SELECT 1" },
				display: { chart: "ActionsTable" },
			}),
		).toEqual({ to: "/sql", search: { query: "SELECT 1", range: undefined, insight: 12 } });
		expect(editorOf({ id: 12, question: { kind: "lifecycle" }, display: null })).toBeNull();
	});

	it("keeps its window as the app's range", () => {
		expect(rangeFrom(undefined)).toBeUndefined();
		expect(rangeFrom({ from: "-7d" })).toBeUndefined();
		expect(rangeFrom({ from: "-6h" })).toBe("6h");
		expect(rangeFrom({ from: "-24h" })).toBe("24h");
		expect(rangeFrom({ from: "mStart" })).toBeNull();
		expect(rangeFrom({ from: "-30d", to: "-1d" })).toBeNull();
	});
});
