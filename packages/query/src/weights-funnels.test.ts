/**
 * Funnels and their correlations over a weighted project answer what they
 * would over its people copied (`weights.fixture.ts`): each step's people,
 * their times' means and medians, a time to convert's bins, a trend's
 * entrants and converters, by every order, window, breakdown, exclusion and
 * view.
 */

import { describe, expect, it } from "vitest";
import { LOCAL_CATALOG } from "./catalog.ts";
import type { CohortPlan } from "./cohorts.ts";
import { checkDialect } from "./dialect.ts";
import { EXPRESSION_ROW } from "./filters.ts";
import { correlationPlan, type CorrelationQuery, readCorrelation } from "./correlation.ts";
import { hasDuckDb } from "./engines.fixture.ts";
import {
	funnelPeriods,
	type FunnelQuery,
	funnelQuery,
	readFunnel,
	readFunnelTimes,
	readFunnelTotalMedian,
	readFunnelTrends,
} from "./funnels.ts";
import { FIXTURE_FROM, FIXTURE_TO } from "./questions.fixture.ts";
import { weightedAndCloned } from "./weights.fixture.ts";

const LOCAL = { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;

/** Numbers to nine places: a weighted sum and its copies' can part in the last bit. */
export function rounded(value: unknown): unknown {
	if (typeof value === "number") return Number.isFinite(value) ? Number(value.toFixed(9)) : value;
	if (Array.isArray(value)) return value.map(rounded);
	if (value !== null && typeof value === "object") {
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rounded(v)]));
	}
	return value;
}

const funnel = (more: Partial<FunnelQuery> = {}): FunnelQuery => ({
	window: { from: new Date(FIXTURE_FROM), to: new Date(FIXTURE_TO) },
	steps: [{ event: "$pageview" }, { event: "click" }, { event: "signup" }],
	conversion_window_s: 14 * 86_400,
	...more,
});

const BROWSER = { type: "event", key: "$browser" } as const;
const PLAN = { type: "person", key: "plan" } as const;
const ORDERS = [undefined, "strict", "unordered"] as const;
const PRO: CohortPlan = {
	conditions: {
		person: { type: "person", key: "plan", operator: "exact", value: ["pro"] },
		negated: false,
	},
};
const SESSION = {
	expression: {
		sql: { duckdb: `${EXPRESSION_ROW}session_id`, r2sql: `${EXPRESSION_ROW}session_id` },
		columns: ["session_id"],
	},
	session: true,
};

describe.skipIf(!hasDuckDb())("funnels over a weighted project and its people copied", () => {
	const { weighted, cloned } = weightedAndCloned();
	const both = async (query: FunnelQuery) => {
		expect(checkDialect(funnelQuery(query, { project: "test" }).sql)).toEqual([]);
		const plan = funnelQuery(query, LOCAL);
		const [w, c] = await Promise.all([weighted.run(plan), cloned.run(plan)]);
		return { w: w.rows, c: c.rows };
	};
	const steps = async (query: FunnelQuery) => {
		const { w, c } = await both(query);
		const lines = readFunnel(query, w);
		expect(rounded(lines)).toEqual(rounded(readFunnel(query, c)));
		expect(rounded(readFunnelTotalMedian(query, w))).toEqual(
			rounded(readFunnelTotalMedian(query, c)),
		);
		return lines;
	};

	it.each(ORDERS)("counts each step's people and times them, %s", async (order) => {
		for (const seconds of [3600, 86_400, 14 * 86_400]) {
			const [line] = await steps(funnel({ order, conversion_window_s: seconds }));
			expect(line?.persons[0]).toBeGreaterThan(0);
			expect(line?.median_seconds.some((m) => m !== null)).toBe(true);
		}
		await steps(
			funnel({
				order,
				steps: [
					{ event: "$pageview" },
					{ event: "click" },
					{ event: "signup" },
					{ event: "purchase" },
				],
			}),
		);
		// Steps that share an event, and an action's step of any event.
		await steps(funnel({ order, steps: [{ event: "$pageview" }, { event: "$pageview" }] }));
	});

	it("counts more people than the unweighted project holds", async () => {
		const query = funnel({});
		const plain = weightedAndCloned(undefined, () => 1).weighted;
		const plan = funnelQuery(query, LOCAL);
		const [line] = readFunnel(query, (await weighted.run(plan)).rows);
		const [unweighted] = readFunnel(query, (await plain.run(plan)).rows);
		for (const [i, persons] of (line?.persons ?? []).entries()) {
			expect(persons).toBeGreaterThan(unweighted?.persons[i] ?? 0);
		}
	});

	it.each(ORDERS)("breaks down by every attribution, %s", async (order) => {
		const attributions =
			order === "unordered"
				? ([{ type: "first_touch" }, { type: "last_touch" }, { type: "step", step: 1 }] as const)
				: ([
						{ type: "first_touch" },
						{ type: "last_touch" },
						{ type: "step", step: 2 },
						{ type: "all_events" },
					] as const);
		for (const attribution of attributions) {
			const lines = await steps(
				funnel({ order, breakdown: { property: BROWSER, limit: 2, attribution } }),
			);
			expect(lines.length).toBeGreaterThan(1);
		}
		await steps(
			funnel({
				order,
				breakdown: { property: PLAN, limit: 25, attribution: { type: "first_touch" } },
			}),
		);
		await steps(
			funnel({
				order,
				breakdown: {
					limit: 25,
					attribution: { type: "first_touch" },
					cohorts: [
						{ key: "1", plan: PRO },
						{ key: "all", plan: null },
					],
				},
			}),
		);
		await steps(
			funnel({
				order,
				breakdown: {
					limit: 25,
					attribution: { type: "first_touch" },
					cohorts: [{ key: "1", plan: PRO }],
				},
			}),
		);
	});

	it.each(ORDERS)("with exclusions, %s", async (order) => {
		await steps(
			funnel({
				order,
				exclusions: [{ event: "purchase", from: 1, to: 3 }],
				conversion_window_s: 86_400,
			}),
		);
		if (order !== "unordered") {
			await steps(funnel({ order, exclusions: [{ event: "purchase", from: 2, to: 3 }] }));
		}
	});

	it("with optional steps, and a first time's step", async () => {
		for (const order of [undefined, "strict"] as const) {
			await steps(
				funnel({
					order,
					steps: [{ event: "$pageview" }, { event: "click", optional: true }, { event: "signup" }],
				}),
			);
			await steps(
				funnel({
					order,
					steps: [{ event: "$pageview" }, { event: "click", optional: true }, { event: "signup" }],
					breakdown: { property: BROWSER, limit: 2, attribution: { type: "first_touch" } },
				}),
			);
		}
		await steps(
			funnel({ steps: [{ event: "$pageview", math: "first_time_for_user" }, { event: "click" }] }),
		);
	});

	it("counts groups once, as copies share them, and sessions as many as they stand for", async () => {
		for (const order of ORDERS) {
			await steps(funnel({ order, aggregation: "company" }));
			await steps(funnel({ order, aggregation_sql: SESSION, conversion_window_s: 3600 }));
		}
	});

	it.each(ORDERS)("bins the times to convert, and their mean and median, %s", async (order) => {
		for (const view of [
			{ kind: "time_to_convert", from: 1, to: 3 },
			{ kind: "time_to_convert", from: 1, to: 2 },
			{ kind: "time_to_convert", from: 2, to: 3, bins: 7 },
			{ kind: "time_to_convert", from: 1, to: 3, fixed: { lo: 0, width: 600, bins: 20 } },
		] as const) {
			const query = funnel({ order, view, conversion_window_s: 86_400 });
			const { w, c } = await both(query);
			const fixed = "fixed" in view ? view.fixed : undefined;
			const got = readFunnelTimes(w, fixed);
			expect(rounded(got)).toEqual(rounded(readFunnelTimes(c, fixed)));
			expect(got.bins.reduce((a, [, persons]) => a + persons, 0)).toBeGreaterThan(0);
			expect(got.median_seconds).not.toBeNull();
		}
		const excluded = funnel({
			order,
			view: { kind: "time_to_convert", from: 1, to: 3 },
			exclusions: [{ event: "purchase", from: 1, to: 3 }],
		});
		const { w, c } = await both(excluded);
		expect(rounded(readFunnelTimes(w))).toEqual(rounded(readFunnelTimes(c)));
	});

	it.each(ORDERS)("counts each period's entrants and converters, %s", async (order) => {
		const trends = async (query: FunnelQuery) => {
			const { w, c } = await both(query);
			const periods = funnelPeriods(query).length;
			const got = readFunnelTrends(query, w, periods);
			expect(got).toEqual(readFunnelTrends(query, c, periods));
			return got;
		};
		const day = {
			kind: "trends",
			from: 1,
			to: 3,
			interval: "day",
			zone: "UTC",
			week_start: "sunday",
		} as const;
		for (const seconds of [3600, 86_400]) {
			const [line] = await trends(funnel({ order, view: day, conversion_window_s: seconds }));
			expect(line?.entered.some((n) => n > 0)).toBe(true);
		}
		await trends(funnel({ order, view: { ...day, from: 2, to: 3 } }));
		await trends(funnel({ order, view: day, exclusions: [{ event: "purchase", from: 1, to: 3 }] }));
		await trends(
			funnel({
				order,
				view: day,
				breakdown: { property: BROWSER, limit: 2, attribution: { type: "first_touch" } },
			}),
		);
		await trends(
			funnel({
				order,
				view: day,
				breakdown: {
					property: BROWSER,
					limit: 2,
					attribution:
						order === "unordered" ? { type: "step", step: 1 } : { type: "step", step: 2 },
				},
			}),
		);
	});
});

describe.skipIf(!hasDuckDb())("correlation over a weighted project and its people copied", () => {
	const { weighted, cloned } = weightedAndCloned();
	const both = async (query: CorrelationQuery) => {
		expect(checkDialect(correlationPlan(query, { project: "test" }).sql)).toEqual([]);
		const plan = correlationPlan(query, LOCAL);
		const [w, c] = await Promise.all([weighted.run(plan), cloned.run(plan)]);
		const got = readCorrelation(query, w.rows);
		expect(rounded(got)).toEqual(rounded(readCorrelation(query, c.rows)));
		return got;
	};
	const few = { count: 2, share: 0.01 };

	it.each(ORDERS)(
		"counts who converted and who dropped, by events and properties, %s",
		async (order) => {
			const base = funnel({ order, steps: [{ event: "$pageview" }, { event: "signup" }] });
			const events = await both({ funnel: base, correlate: "events", significance: few });
			expect(events.converted).toBeGreaterThan(0);
			expect(events.dropped).toBeGreaterThan(0);
			expect(events.correlations.length).toBeGreaterThan(0);
			await both({
				funnel: base,
				correlate: "event_properties",
				events: ["click", "purchase"],
				// Each copy's sessions are its own: their ids are not values copies share.
				exclude: ["$session_id"],
				significance: few,
			});
			const properties = await both({
				funnel: base,
				correlate: "properties",
				properties: ["plan"],
				significance: few,
			});
			expect(properties.correlations.length).toBeGreaterThan(0);
			await both({ funnel: base, correlate: "properties", properties: "all", significance: few });
		},
	);

	it("counts groups once", async () => {
		await both({
			funnel: funnel({
				aggregation: "company",
				steps: [{ event: "$pageview" }, { event: "signup" }],
			}),
			correlate: "events",
			significance: few,
		});
	});
});
