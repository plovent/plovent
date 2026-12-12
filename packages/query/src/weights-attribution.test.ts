/**
 * Attribution over a weighted project answers what it would over its people
 * copied (`weights.fixture.ts`): visitors, conversions, each model's credit
 * and value, and the totals, for every breakdown, both ways of counting
 * conversions and both exclusions.
 */

import { describe, expect, it } from "vitest";
import {
	ATTRIBUTION_BREAKDOWNS,
	type AttributionQuery,
	attributionQuery,
	readAttribution,
} from "./attribution.ts";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import { hasDuckDb } from "./engines.fixture.ts";
import { FIXTURE_FROM, type Fixture, makeFixture } from "./questions.fixture.ts";
import { approx, weightedAndClonedSessions } from "./weights.fixture.ts";

const DAY_MS = 86_400_000;
const given = { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;

const pick = <T>(items: readonly T[], n: number): T => items[n % items.length] as T;

/** The fixture with what a touch is read from: where some views came from, and by which campaign. */
function withSources(fixture: Fixture): Fixture {
	return {
		...fixture,
		events: fixture.events.map((event, i) => ({
			...event,
			properties: {
				...event.properties,
				...(event.url === null ? {} : { $current_url: event.url }),
				...(i % 3 === 0
					? { $referring_domain: pick(["$direct", "www.google.com", "t.co"], i) }
					: {}),
				...(i % 4 === 0
					? {
							utm_source: pick(["news", "google"], i),
							utm_medium: pick(["email", "cpc"], i),
							utm_campaign: pick(["fall", "spring", "launch"], i),
							utm_term: pick(["a", "b"], i),
							utm_content: pick(["x", "y"], i),
						}
					: {}),
			},
		})),
	};
}

const QUERY: AttributionQuery = {
	window: { from: new Date(FIXTURE_FROM + 3 * DAY_MS), to: new Date(FIXTURE_FROM + 14 * DAY_MS) },
	goal: { event: "click" },
	breakdown: "channel_type",
	lookback_days: 5,
	conversions: "all",
	value_property: "price",
	order_by: { model: "linear", field: "conversions" },
	limit: 100,
	offset: 0,
};

describe.skipIf(!hasDuckDb())("attribution over a weighted project and its people copied", () => {
	const { weighted, cloned } = weightedAndClonedSessions(withSources(makeFixture()));
	const plain = weightedAndClonedSessions(withSources(makeFixture()), () => 1).weighted;
	const same = async (query: AttributionQuery) => {
		expect(checkDialect(attributionQuery(query, { project: "test" }).sql)).toEqual([]);
		const plan = attributionQuery(query, given);
		const [w, c] = await Promise.all([weighted.run(plan), cloned.run(plan)]);
		const got = readAttribution(query, w.rows);
		const copied = readAttribution(query, c.rows);
		// Credit ties are broken by name on both sides, so the rows come in one order.
		expect(got).toEqual(approx(copied));
		return { got, plan };
	};

	it.each(ATTRIBUTION_BREAKDOWNS)("credits each %s as its copies would", async (breakdown) => {
		const { got } = await same({ ...QUERY, breakdown });
		expect(got.rows.length).toBeGreaterThan(0);
		expect(got.totals.attributed).toBeGreaterThan(0);
	});

	it("counts more than the project holds unweighted", async () => {
		const { got, plan } = await same(QUERY);
		const unweighted = readAttribution(QUERY, (await plain.run(plan)).rows);
		expect(got.totals.conversions).toBeGreaterThan(unweighted.totals.conversions);
		expect(got.rows.reduce((sum, row) => sum + row.visitors, 0)).toBeGreaterThan(
			unweighted.rows.reduce((sum, row) => sum + row.visitors, 0),
		);
	});

	it("each person's first conversion, the exclusions, and no value", async () => {
		await same({ ...QUERY, conversions: "first" });
		await same({ ...QUERY, exclude_direct: true });
		await same({ ...QUERY, breakdown: "utm_campaign", exclude_unattributed: true });
		await same({ ...QUERY, value_property: null });
		await same({ ...QUERY, order_by: { model: "time_decay", field: "value" } });
	});

	it("every model's credit sums to the attributed conversions", async () => {
		const { got } = await same({ ...QUERY, breakdown: "utm_source" });
		for (const model of got.models) {
			const credited = got.rows.reduce((sum, row) => sum + row[model].conversions, 0);
			expect(credited, model).toBeCloseTo(got.totals.attributed, 3);
			const value = got.rows.reduce((sum, row) => sum + (row[model].value ?? 0), 0);
			expect(value, model).toBeCloseTo(got.totals.attributed_value ?? 0, 2);
		}
	});
});
