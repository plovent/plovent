import { describe, expect, it } from "vitest";
import {
	estimateScan,
	MEASURED_COLUMN_BYTES,
	MIN_BILLED_BYTES,
	WHOLE_ROW_BYTES,
	withinBudget,
} from "./budget.ts";
import { checkDialect, MAX_LIMIT } from "./dialect.ts";
import { funnelQuery } from "./funnels.ts";
import { retentionQuery } from "./retention.ts";
import { type TrendQuery, trendQuery } from "./trends.ts";
import type { BuildOptions, QueryPlan, TimeWindow } from "./types.ts";

const WINDOW = { from: new Date("2026-06-01T00:00:00Z"), to: new Date("2026-08-30T00:00:00Z") };
const PER_DAY = 100_000;

/**
 * These price the events table, so they ask for it. `WINDOW` is day-aligned,
 * so the builders would otherwise answer the trends and retention from the
 * rollup, whose columns cost something quite different.
 */
const RAW: BuildOptions = { project: "test", source: "raw" };

const trend = (overrides: Partial<TrendQuery> = {}, options: BuildOptions = RAW) =>
	trendQuery(
		{
			window: WINDOW,
			interval: "day",
			zone: "UTC",
			week_start: "sunday",
			series: [{ event: null, math: "total" }],
			...overrides,
		},
		options,
	);
const funnel = () =>
	funnelQuery(
		{
			window: WINDOW,
			steps: [{ event: "$pageview" }, { event: "signup_started" }],
			conversion_window_s: 14 * 86_400,
		},
		RAW,
	);
const retention = (options: BuildOptions = RAW) =>
	retentionQuery(
		{
			window: WINDOW,
			interval: "day",
			zone: "UTC",
			week_start: "sunday",
			total_intervals: 7,
			target: { event: null },
			returning: { event: null },
		},
		options,
	);
/** Persons with a property, as their events saw them: what a cohort was. */
const cohort = () =>
	trend({
		series: [{ event: null, math: "dau" }],
		interval: "total",
		filters: { type: "person", key: "plan", operator: "exact", value: ["enterprise"] },
	});

const scan = (plan: QueryPlan, window: TimeWindow = WINDOW) =>
	estimateScan({
		plan,
		window,
		events_per_day: PER_DAY,
		rows_in: { person_overrides: 50_000, persons: 50_000 },
	});

describe("estimateScan", () => {
	it("costs a query by the columns it reads, not by the table", () => {
		for (const plan of [trend(), funnel(), cohort(), retention()]) {
			const estimate = scan(plan);
			expect(estimate.bytes).toBeLessThan(estimate.whole_table_bytes / 3);
		}
	});

	it("makes the trend the cheapest shape, and the person queries person_key", () => {
		const cheapest = scan(trend()).bytes;
		const person = [cohort(), funnel(), retention()].map((plan) => scan(plan).bytes);
		for (const bytes of person) expect(bytes).toBeGreaterThan(cheapest);
		// person_key is 7.9 bytes an event, and the rest of what they read is
		// under 10, so the three land within a third of each other.
		expect(Math.max(...person) / Math.min(...person)).toBeLessThan(1.4);
	});

	it("charges deduplication for the largest column in the table", () => {
		const plain = scan(trend()).bytes;
		const deduped = scan(trend({ dedupe: true })).bytes;
		expect(deduped - plain).toBeCloseTo(
			90 * PER_DAY * (MEASURED_COLUMN_BYTES.event_id as number),
			-3,
		);
	});

	it("bills at least R2 SQL's minimum, and prices what it bills", () => {
		const tiny = estimateScan({
			plan: trend({ window: { from: WINDOW.from, to: WINDOW.from } }),
			window: { from: WINDOW.from, to: WINDOW.from },
			events_per_day: 0,
		});
		expect(tiny.bytes).toBe(0);
		expect(tiny.billed_bytes).toBe(MIN_BILLED_BYTES);
		expect(tiny.cost_usd).toBeCloseTo(MIN_BILLED_BYTES * (2.5 / 1e12), 12);
	});

	it("counts the overrides whole, which it cannot bound as the question does", () => {
		const plan = retention();
		// Read from a day before the window's arrivals, so not whole (`overridesSince`).
		expect(plan.tables).toEqual([]);
		expect(plan.scans?.find((scan) => scan.table === "person_overrides")?.ingest).toBeDefined();
		const withOverrides = scan(plan).bytes;
		const alone = estimateScan({ plan, window: WINDOW, events_per_day: PER_DAY }).bytes;
		expect(withOverrides - alone).toBeCloseTo(90 * 50_000, -1);
	});

	it("costs a column it has never measured as the widest one it has", () => {
		const invented = estimateScan({
			plan: { sql: "", reads: ["a_column_nobody_has_measured"], tables: [], source: "raw" },
			window: WINDOW,
			events_per_day: PER_DAY,
		});
		const widest = Math.max(...Object.values(MEASURED_COLUMN_BYTES));
		expect(invented.bytes).toBeCloseTo(90 * PER_DAY * widest, -3);
	});

	it("knows a whole row from the sum of its columns", () => {
		expect(WHOLE_ROW_BYTES).toBeCloseTo(
			Object.values(MEASURED_COLUMN_BYTES).reduce((a, b) => a + b, 0),
			6,
		);
	});
});

describe("withinBudget", () => {
	it("admits a query under the budget and refuses one over it", () => {
		const estimate = scan(trend());
		expect(withinBudget(estimate, estimate.bytes + 1)).toBe(true);
		expect(withinBudget(estimate, estimate.bytes - 1)).toBe(false);
	});
});

describe("checkDialect", () => {
	it.each([
		["SELECT a FROM t LIMIT 10 OFFSET 5", "OFFSET"],
		["SELECT x FROM t CROSS JOIN unnest(a) AS u(x)", "UNNEST"],
		["SELECT a FROM t, LATERAL (SELECT 1)", "LATERAL"],
		["SELECT json_data->>'level' FROM t", "JSON path"],
		["SELECT a FROM t JOIN (u JOIN v ON u.id = v.id) ON t.id = u.id", "parenthesized"],
		[`SELECT a FROM t LIMIT ${MAX_LIMIT + 1}`, "rows one answer may hold"],
		["SELECT datediff('week', a, b) FROM t", "datediff"],
		// Basin SQL documents `character_length`, not `length`.
		["SELECT length(a) FROM t", "length"],
		// R2 SQL refuses the plan of a sort whose key calls strpos (measured 2026-10-15).
		[
			"SELECT v, row_number() OVER (ORDER BY CASE WHEN strpos(v, chr(30)) > 0 THEN 1 ELSE 0 END, m DESC) AS r FROM t",
			"strpos",
		],
		["SELECT v FROM t ORDER BY strpos(v, 'x') LIMIT 5", "strpos"],
	])("refuses %s", (sql, reason) => {
		expect(checkDialect(sql).join(" ")).toContain(reason);
	});

	it("allows what the reference documents, and reads a derived table as one", () => {
		const sql = `WITH latest AS (SELECT id, max(version) AS version FROM default.persons GROUP BY id)
			SELECT date_trunc('week', timestamp) AS week, count(DISTINCT person_id) AS persons
			FROM default.events e
			JOIN (SELECT id FROM latest) l ON l.id = e.person_id
			WHERE json_get_str(e.person_properties, 'plan') = 'pro'
			GROUP BY 1 HAVING count(*) > 1 ORDER BY 1 LIMIT ${MAX_LIMIT}`;
		expect(checkDialect(sql)).toEqual([]);
	});

	it("allows unnest in a select list, where R2 SQL runs it, and not as a table", () => {
		expect(checkDialect("SELECT unnest(json_object_keys(properties)) AS k FROM t")).toEqual([]);
		expect(
			checkDialect("SELECT k FROM unnest(json_object_keys(properties)) AS k").join(" "),
		).toContain("UNNEST");
	});

	it("allows strpos computed as a column and sorted by, as R2 SQL runs it", () => {
		expect(
			checkDialect(
				"SELECT v, row_number() OVER (ORDER BY partial, m DESC NULLS LAST, v) AS r FROM (SELECT v, m, CASE WHEN strpos(v, chr(30)) > 0 THEN 1 ELSE 0 END AS partial FROM t) x",
			),
		).toEqual([]);
		expect(checkDialect("SELECT v FROM t WHERE strpos(v, 'x') > 0 ORDER BY v LIMIT 5")).toEqual([]);
	});

	it("does not read a function call inside a string as a call", () => {
		expect(checkDialect("SELECT a FROM t WHERE event = 'clicked(now)'")).toEqual([]);
	});
});
