/**
 * Retention over a weighted project answers what it would over its people
 * copied (`weights.fixture.ts`): each cohort's people at each interval, and
 * a property's sum or average, by every type, period, window and breakdown.
 * Read from events, and from the rollup, whose rows carry their person's
 * least weight (`retention.ts`'s `ROLLED_WEIGHT`).
 */

import { describe, expect, it } from "vitest";
import { LOCAL_CATALOG } from "./catalog.ts";
import type { CohortPlan } from "./cohorts.ts";
import { checkDialect } from "./dialect.ts";
import { hasDuckDb } from "./engines.fixture.ts";
import { FIXTURE_FROM } from "./questions.fixture.ts";
import { type RetentionQuery, retentionQuery, readRetentionLines } from "./retention.ts";
import { rounded } from "./weights-funnels.test.ts";
import { weightedAndCloned } from "./weights.fixture.ts";

const RAW = { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb", source: "raw" } as const;
const DAY_MS = 86_400_000;
const TYPES = [
	"retention_recurring",
	"retention_first_time",
	"retention_first_ever_occurrence",
] as const;
const PRO: CohortPlan = {
	conditions: {
		person: { type: "person", key: "plan", operator: "exact", value: ["pro"] },
		negated: false,
	},
};

const retention = (more: Partial<RetentionQuery> = {}): RetentionQuery => ({
	window: { from: new Date(FIXTURE_FROM), to: new Date(FIXTURE_FROM + 14 * DAY_MS) },
	interval: "day",
	zone: "UTC",
	week_start: "sunday",
	total_intervals: 8,
	target: { event: "$pageview" },
	returning: { event: "click" },
	...more,
});

describe.skipIf(!hasDuckDb())("retention over a weighted project and its people copied", () => {
	const { weighted, cloned } = weightedAndCloned();
	const plain = weightedAndCloned(undefined, () => 1).weighted;
	const same = async (query: RetentionQuery) => {
		expect(checkDialect(retentionQuery(query, { project: "test" }).sql)).toEqual([]);
		const plan = retentionQuery(query, RAW);
		const [w, c] = await Promise.all([weighted.run(plan), cloned.run(plan)]);
		const got = readRetentionLines(query, w.rows);
		expect(rounded(got)).toEqual(rounded(readRetentionLines(query, c.rows)));
		return { got, plan };
	};
	const people = (lines: Awaited<ReturnType<typeof same>>["got"]) =>
		lines
			.flatMap((line) => line.cohorts.flatMap((cohort) => cohort.retained))
			.reduce((a, b) => a + b, 0);

	it.each(TYPES)("counts each cohort's people at each interval, %s", async (type) => {
		const { got, plan } = await same(retention({ type }));
		expect(people(got)).toBeGreaterThan(0);
		// More than the project holds unweighted: its people are counted as many as they stand for.
		const unweighted = readRetentionLines(retention({ type }), (await plain.run(plan)).rows);
		expect(people(got)).toBeGreaterThan(people(unweighted));
		await same(retention({ type, interval: "week", total_intervals: 3, zone: "America/New_York" }));
		await same(retention({ type, returning: { event: "$pageview" } }));
		await same(retention({ type, target: { event: null } }));
	});

	it.each(TYPES)("cumulative, with a minimum, and in brackets, %s", async (type) => {
		await same(retention({ type, cumulative: true }));
		await same(retention({ type, minimum_occurrences: 2 }));
		await same(retention({ type, brackets: [2, 3] }));
		await same(retention({ type, brackets: [2, 3], cumulative: true, minimum_occurrences: 2 }));
	});

	it.each(TYPES)("sums a property, and averages it per person, %s", async (type) => {
		const price = { type: "event", key: "price" } as const;
		const { got } = await same(retention({ type, aggregate: { math: "sum", property: price } }));
		expect(got[0]?.cohorts.some((cohort) => cohort.values?.some((x) => x > 0))).toBe(true);
		await same(retention({ type, aggregate: { math: "avg", property: price } }));
		await same(
			retention({
				type,
				target: { event: "click" },
				aggregate: { math: "sum", property: price },
			}),
		);
	});

	it.each(TYPES)("breaks down by a value, and by cohorts, %s", async (type) => {
		const browser = { property: { type: "event", key: "$browser" } } as const;
		const { got } = await same(retention({ type, breakdown: { part: browser, limit: 2 } }));
		expect(got.length).toBeGreaterThan(2);
		await same(retention({ type, breakdown: { part: browser, limit: 2 }, cumulative: true }));
		await same(
			retention({
				type,
				breakdown: {
					cohorts: [
						{ key: "1", plan: PRO },
						{ key: "all", plan: null },
					],
					limit: 2,
				},
			}),
		);
		await same(
			retention({
				type,
				breakdown: { part: browser, limit: 5 },
				aggregate: { math: "avg", property: { type: "event", key: "price" } },
			}),
		);
	});

	it.each(TYPES)("in rolling windows, %s", async (type) => {
		const browser = { property: { type: "event", key: "$browser" } } as const;
		await same(retention({ type, windows: "rolling" }));
		await same(retention({ type, windows: "rolling", minimum_occurrences: 2 }));
		await same(retention({ type, windows: "rolling", breakdown: { part: browser, limit: 3 } }));
		await same(
			retention({
				type,
				windows: "rolling",
				breakdown: { cohorts: [{ key: "1", plan: PRO }], limit: 2 },
			}),
		);
	});

	it("reads a first time's anchors from the first-seen table, its rows weighted too", async () => {
		const given = {
			project: "test",
			catalog: LOCAL_CATALOG,
			dialect: "duckdb",
			derived: { rollup: false },
		} as const;
		for (const type of TYPES.slice(1)) {
			const query = retention({ type });
			const plan = retentionQuery(query, given);
			expect(plan.source).toBe("rollup");
			const [w, c] = await Promise.all([weighted.run(plan), cloned.run(plan)]);
			expect(readRetentionLines(query, w.rows)).toEqual(readRetentionLines(query, c.rows));
		}
	});

	it("reads the rollup's people at their weight, as from the events", async () => {
		const given = {
			project: "test",
			catalog: LOCAL_CATALOG,
			dialect: "duckdb",
			source: "rollup",
		} as const;
		for (const type of TYPES) {
			for (const interval of ["day", "week"] as const) {
				const query = retention({ type, interval });
				const plan = retentionQuery(query, given);
				expect(plan.source, `${type} by the ${interval}`).toBe("rollup");
				const [w, c] = await Promise.all([weighted.run(plan), cloned.run(plan)]);
				expect(readRetentionLines(query, w.rows)).toEqual(readRetentionLines(query, c.rows));
			}
		}
	});

	it("counts groups once, as copies share them", async () => {
		for (const type of TYPES) await same(retention({ type, aggregation: "company" }));
	});
});
