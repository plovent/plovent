/**
 * Revenue over a weighted project and its people copied (`weights.fixture.ts`):
 * a person's revenue and MRR are their own, the same of each copy; a group's
 * are its people's together, so the same of both.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LOCAL_CATALOG } from "./catalog.ts";
import { built } from "./common.ts";
import { DuckDbEngine } from "./duckdb.ts";
import { comparable, datafusionWith, hasDuckDb, hasUv } from "./engines.fixture.ts";
import { type Made, madeFixture, madeFusionTables } from "./made.fixture.ts";
import { groupRevenueSql, personRevenueSql, type RevenueReads } from "./person-revenue.ts";
import { type Fixture, FIXTURE_TO, makeFixture, writeFixture } from "./questions.fixture.ts";
import type { RevenueEvent } from "./revenue-events.ts";
import type { QueryPlan } from "./types.ts";
import { weightedAndCloned } from "./weights.fixture.ts";

const PURCHASE: RevenueEvent = {
	event: "purchase",
	revenue_property: "price",
	currency: { static: "USD" },
	currency_aware_decimal: false,
	product_property: null,
	coupon_property: null,
	subscription_property: "subscription",
	subscription_dropoff_days: 45,
	subscription_dropoff_mode: "last_event",
};
const SIGNUP: RevenueEvent = {
	...PURCHASE,
	event: "signup",
	currency: { property: "currency" },
	currency_aware_decimal: true,
	subscription_property: null,
};

const REVENUE: RevenueReads = {
	events: [PURCHASE, SIGNUP],
	options: {
		base: "USD",
		zone: "UTC",
		now: new Date(FIXTURE_TO),
		rates: null,
		test: null,
		groupTypes: ["company", "team"],
	},
	until: null,
	sources: [],
	views: [],
	groups: ["company", "team"],
};

/** The fixture with each purchase of a subscription of its person's; prices as they are. */
function subscribed(fixture: Fixture): Fixture {
	return {
		...fixture,
		events: fixture.events.map((event) =>
			event.event === "purchase"
				? {
						...event,
						properties: { ...event.properties, subscription: `sub-${event.person_key}` },
					}
				: event,
		),
	};
}

const READ = built({ project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" });
const plan = (sql: string): QueryPlan => ({ sql, reads: [], tables: [], source: "raw" });

describe.skipIf(!hasDuckDb())("revenue over a weighted project and its people copied", () => {
	const { weighted: w, cloned: c } = weightedAndCloned(subscribed(makeFixture()));

	it("gives each person their own revenue and MRR, as each copy has", async () => {
		const query = plan(personRevenueSql(REVENUE, READ).sql);
		const copies = (await c.run(query)).rows;
		const weights = (await w.run(query)).rows;
		expect(weights.length).toBeGreaterThan(0);
		expect(weights.some((row) => Number(row.mrr) > 0)).toBe(true);
		// The person themselves, the first copy: every other copy is `<key>~<n>`.
		const first = copies.filter((row) => !String(row.key).includes("~"));
		expect(comparable(weights)).toEqual(comparable(first));
		expect(copies.length).toBeGreaterThan(weights.length);
	});

	for (const type of ["company", "team"]) {
		it(`sums a ${type}'s revenue and MRR across its people, as copied`, async () => {
			const query = plan(groupRevenueSql(REVENUE, READ, type).sql);
			const copies = comparable((await c.run(query)).rows);
			const weights = comparable((await w.run(query)).rows);
			expect(weights.length).toBeGreaterThan(0);
			expect(weights.some((row) => Number(row.mrr) > 0)).toBe(true);
			expect(weights).toEqual(copies);
		});
	}
});

/** Purchases of three people in one company, weighted 2, 3 and 1, as a sampler keeps them. */
const WEIGHTS: Record<string, number> = { u1: 2, u2: 3 };
const BOUGHT: Made[] = [
	["u1", "2026-10-21 10:00:00", 10.5],
	["u1", "2026-10-22 10:00:00", 4],
	["u2", "2026-10-21 11:00:00", 7.25],
	["u3", "2026-10-23 09:00:00", 100],
].map(([person, at, price]) => ({
	person: person as string,
	event: "purchase",
	at: at as string,
	properties: { price, subscription: `sub-${person}` },
	groups: { company: "c1" },
}));

describe.skipIf(!hasDuckDb() || !hasUv())("a group's weighted revenue, in both engines", () => {
	const fixture = madeFixture(BOUGHT);
	const dir = mkdtempSync(join(tmpdir(), "weights-revenue-"));
	const duck = new DuckDbEngine({
		tables: writeFixture(
			{
				...fixture,
				events: fixture.events.map((event) => ({
					...event,
					...(WEIGHTS[event.person_key] ? { sample_interval: WEIGHTS[event.person_key] } : {}),
				})),
			},
			dir,
		),
	});
	const made = madeFusionTables(BOUGHT);
	const events = made.events as NonNullable<typeof made.events>;
	const tables = {
		...made,
		// Weighted, and arrived when they happened, which the revenue rows read.
		events: {
			...events,
			columns: { ...events.columns, ingested_at: "timestamp" as const },
			rows: events.rows.map((row) => ({
				...row,
				ingested_at: row.timestamp,
				sample_interval: WEIGHTS[String(row.person_key)] ?? null,
			})),
		},
	};

	it("sums each event's amount and each person's MRR as many times as they are weighted", async () => {
		const local = { project: "test", catalog: LOCAL_CATALOG } as const;
		const answer = comparable(
			(
				await duck.run(
					plan(groupRevenueSql(REVENUE, built({ ...local, dialect: "duckdb" }), "company").sql),
				)
			).rows,
		);
		const fusion = comparable(
			datafusionWith(
				groupRevenueSql(REVENUE, built({ ...local, dialect: "r2sql" }), "company").sql,
				tables,
			),
		);
		expect(answer).toEqual([
			{ key: "c1", revenue: 2 * 14.5 + 3 * 7.25 + 100, mrr: 2 * 14.5 + 3 * 7.25 + 100 },
		]);
		expect(fusion).toEqual(answer);
	});
});
