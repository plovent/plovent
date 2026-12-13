/**
 * Conversions credited across sessions (`attribution`, API.md §5.70), run in
 * DuckDB over events made by hand. The first cases are PostHog's
 * (`products/marketing_analytics/backend/hogql_queries/
 * test_attribution_table_query_runner.py` at 91bf421c): the same people,
 * touches and expected credit, each named for what it holds. The rest are
 * what differs here: persons through overrides, events of no one, an event
 * stored twice, a touch's time, ties, paging and what is read.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NO_PERSON_KEY } from "@plovent/schema";
import { describe, expect, it } from "vitest";
import {
	type AttributionModel,
	type AttributionQuery,
	type AttributionRead,
	ATTRIBUTION_MODELS,
	attributionQuery,
	halfLifeSeconds,
	landingKeyOf,
	readAttribution,
} from "./attribution.ts";
import { LOCAL_CATALOG } from "./catalog.ts";
import { DuckDbEngine } from "./duckdb.ts";
import { hasDuckDb } from "./engines.fixture.ts";
import type { FilterNode } from "./filters.ts";
import { type Made, madeFixture, sessionId } from "./made.fixture.ts";
import { type Fixture, writeFixture } from "./questions.fixture.ts";
import { readWebStats, webStatsQuery } from "./web.ts";

const given = { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;

// PostHog's fixture: a 4-day lookback makes time decay's half-life a day, so
// touches one, two and three days before a conversion weigh 4/7, 2/7 and 1/7.
const LOOKBACK = 4;
const CONVERSION_AT = "2023-01-10 12:00:00";
const ONE_DAY_BEFORE = "2023-01-09 12:00:00";
const TWO_DAYS_BEFORE = "2023-01-08 12:00:00";
const THREE_DAYS_BEFORE = "2023-01-07 12:00:00";
const WINDOW = { from: new Date("2023-01-01T00:00:00Z"), to: new Date("2023-02-01T00:00:00Z") };

interface SessionOptions {
	utm_campaign?: string;
	utm_source?: string;
	utm_medium?: string;
	/** `$direct` unless given: what the SDKs send with no referrer. Null for none at all. */
	referring_domain?: string | null;
	pageviews?: number;
	path?: string;
	/** The landing address's query, on the session's first view alone unless `late`. */
	query?: string;
	person_properties?: Record<string, unknown>;
}

let sessions = 0;

/** One session's page views, begun at `at`. */
function session(person: string, at: string, options: SessionOptions = {}): Made[] {
	const sid = sessionId(++sessions, at);
	const referrer = options.referring_domain === undefined ? "$direct" : options.referring_domain;
	const path = options.path ?? "/";
	return Array.from({ length: options.pageviews ?? 1 }, (_, index) => ({
		person,
		event: "$pageview",
		at,
		session: sid,
		properties: {
			$current_url: `https://example.com${path}${index === 0 && options.query ? `?${options.query}` : ""}`,
			$pathname: path,
			...(referrer === null ? {} : { $referring_domain: referrer }),
			...(options.utm_campaign ? { utm_campaign: options.utm_campaign } : {}),
			...(options.utm_source ? { utm_source: options.utm_source } : {}),
			...(options.utm_medium ? { utm_medium: options.utm_medium } : {}),
		},
		...(options.person_properties ? { person_properties: options.person_properties } : {}),
	}));
}

function conversion(
	person: string,
	at: string,
	revenue: number | null = 100,
	more: Partial<Made> = {},
): Made {
	return {
		person,
		event: "purchase",
		at,
		properties: revenue === null ? {} : { revenue },
		...more,
	};
}

const QUERY: AttributionQuery = {
	window: WINDOW,
	goal: { event: "purchase" },
	breakdown: "utm_campaign",
	lookback_days: LOOKBACK,
	conversions: "all",
	value_property: "revenue",
	order_by: { model: "last_touch", field: "conversions" },
	limit: 100,
	offset: 0,
};

async function ask(
	events: Made[],
	change: Partial<AttributionQuery> = {},
	amend: (fixture: Fixture) => Fixture = (fixture) => fixture,
): Promise<AttributionRead> {
	const dir = mkdtempSync(join(tmpdir(), "attribution-"));
	try {
		const engine = new DuckDbEngine({ tables: writeFixture(amend(madeFixture(events)), dir) });
		const query = { ...QUERY, ...change };
		return readAttribution(query, (await engine.run(attributionQuery(query, given))).rows);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** Each breakdown value's conversions under each model; a touch that names nothing as `""`. */
function byValue(read: AttributionRead): Record<string, Record<AttributionModel, number>> {
	return Object.fromEntries(
		read.rows.map((row) => [
			row.breakdown_value ?? "",
			Object.fromEntries(ATTRIBUTION_MODELS.map((model) => [model, row[model].conversions])),
		]),
	) as Record<string, Record<AttributionModel, number>>;
}

describe.skipIf(!hasDuckDb())("attribution, as PostHog's table has it", () => {
	it("every model splits one conversion its own way", async () => {
		const rows = byValue(
			await ask([
				...session("p1", THREE_DAYS_BEFORE, { utm_campaign: "early" }),
				...session("p1", TWO_DAYS_BEFORE, { utm_campaign: "middle" }),
				...session("p1", ONE_DAY_BEFORE, { utm_campaign: "late" }),
				conversion("p1", CONVERSION_AT),
			]),
		);
		expect(Object.keys(rows).sort()).toEqual(["early", "late", "middle"]);
		expect(rows.early?.first_touch).toBe(1);
		expect(rows.middle?.first_touch).toBe(0);
		expect(rows.late?.first_touch).toBe(0);
		expect(rows.early?.last_touch).toBe(0);
		expect(rows.late?.last_touch).toBe(1);
		for (const campaign of ["early", "middle", "late"]) {
			expect(rows[campaign]?.linear).toBeCloseTo(1 / 3, 4);
		}
		// exp(-ln 2 × days), over 0.5 + 0.25 + 0.125.
		expect(rows.late?.time_decay).toBeCloseTo(4 / 7, 4);
		expect(rows.middle?.time_decay).toBeCloseTo(2 / 7, 4);
		expect(rows.early?.time_decay).toBeCloseTo(1 / 7, 4);
		expect(rows.early?.position_based).toBeCloseTo(0.4, 4);
		expect(rows.middle?.position_based).toBeCloseTo(0.2, 4);
		expect(rows.late?.position_based).toBeCloseTo(0.4, 4);
	});

	it("every model conserves total credit", async () => {
		const read = await ask([
			...session("p1", THREE_DAYS_BEFORE, { utm_campaign: "a" }),
			...session("p1", TWO_DAYS_BEFORE, { utm_campaign: "b" }),
			...session("p1", ONE_DAY_BEFORE, { utm_campaign: "c" }),
			conversion("p1", CONVERSION_AT),
		]);
		for (const model of ATTRIBUTION_MODELS) {
			const total = read.rows.reduce((sum, row) => sum + row[model].conversions, 0);
			expect(total, model).toBeCloseTo(1, 4);
			const value = read.rows.reduce((sum, row) => sum + (row[model].value ?? 0), 0);
			expect(value, model).toBeCloseTo(100, 2);
		}
	});

	it("influenced counts each conversion once and overlaps across rows", async () => {
		const read = await ask([
			...session("p1", THREE_DAYS_BEFORE, { utm_campaign: "a" }),
			...session("p1", TWO_DAYS_BEFORE, { utm_campaign: "b" }),
			conversion("p1", CONVERSION_AT),
			...session("p1", "2023-01-08 18:00:00", { utm_campaign: "a" }),
			...session("p1", "2023-01-09 18:00:00", { utm_campaign: "b" }),
			conversion("p1", "2023-01-11 12:00:00"),
		]);
		const influenced = Object.fromEntries(
			read.rows.map((row) => [row.breakdown_value, row.influenced_conversions]),
		);
		expect(influenced).toEqual({ a: 2, b: 2 });
		expect(read.totals.conversions).toBe(2);
	});

	it("direct traffic earns credit", async () => {
		const rows = byValue(
			await ask([...session("p1", ONE_DAY_BEFORE), conversion("p1", CONVERSION_AT)], {
				breakdown: "channel_type",
			}),
		);
		expect(rows.Direct?.last_touch).toBe(1);
	});

	it("excluding direct redistributes its credit instead of losing it", async () => {
		const events = [
			...session("p1", TWO_DAYS_BEFORE, { utm_source: "google", utm_medium: "cpc" }),
			...session("p1", ONE_DAY_BEFORE),
			conversion("p1", CONVERSION_AT),
		];
		const withDirect = byValue(await ask(events, { breakdown: "channel_type" }));
		expect(withDirect.Direct?.linear).toBeCloseTo(0.5, 4);
		expect(withDirect["Paid Search"]?.linear).toBeCloseTo(0.5, 4);
		const without = byValue(await ask(events, { breakdown: "channel_type", exclude_direct: true }));
		expect(without.Direct).toBeUndefined();
		expect(without["Paid Search"]?.linear).toBeCloseTo(1, 4);
	});

	it("credits a campaign link by the key its landing address names", async () => {
		const events = [
			// Followed from a link, with tags and another parameter around the key.
			...session("p1", THREE_DAYS_BEFORE, {
				query: "utm_source=newsletter&plv_l=spring&ref=a",
				utm_campaign: "mail",
				pageviews: 2,
			}),
			...session("p1", TWO_DAYS_BEFORE, { query: "plv_l=partner-9#top" }),
			// No link: a parameter that only ends like one, and an empty one.
			...session("p1", ONE_DAY_BEFORE, { query: "xplv_l=nope&plv_l=" }),
			conversion("p1", CONVERSION_AT),
			...session("p2", ONE_DAY_BEFORE, { query: "plv_l=spring" }),
		];
		const read = await ask(events, { breakdown: "link" });
		expect(byValue(read)).toMatchObject({
			spring: { first_touch: 1, last_touch: 0 },
			"partner-9": { first_touch: 0, last_touch: 0 },
			"": { first_touch: 0, last_touch: 1 },
		});
		expect(byValue(read).spring?.linear).toBeCloseTo(1 / 3, 4);
		// Visitors by link, whether or not they converted.
		expect(read.rows.find((row) => row.breakdown_value === "spring")?.visitors).toBe(2);
		// Without the visits no link sent, the links share all of the credit.
		const linked = byValue(await ask(events, { breakdown: "link", exclude_unattributed: true }));
		expect(linked[""]).toBeUndefined();
		expect(linked.spring?.first_touch).toBe(1);
		expect(linked["partner-9"]?.last_touch).toBe(1);
	});

	it("excluding direct holds whatever the breakdown", async () => {
		const events = [
			...session("p1", TWO_DAYS_BEFORE, { utm_campaign: "summer", utm_medium: "email" }),
			...session("p1", ONE_DAY_BEFORE),
			conversion("p1", CONVERSION_AT),
		];
		const without = byValue(await ask(events, { exclude_direct: true }));
		expect(without).toEqual({
			summer: { first_touch: 1, last_touch: 1, linear: 1, time_decay: 1, position_based: 1 },
		});
	});

	it("excluding unattributed redistributes the none row's credit", async () => {
		const events = [
			...session("p1", TWO_DAYS_BEFORE, { utm_campaign: "summer" }),
			...session("p1", ONE_DAY_BEFORE),
			conversion("p1", CONVERSION_AT),
		];
		const withNone = byValue(await ask(events));
		expect(withNone[""]?.linear).toBeCloseTo(0.5, 4);
		expect(withNone.summer?.linear).toBeCloseTo(0.5, 4);
		const without = byValue(await ask(events, { exclude_unattributed: true }));
		expect(without[""]).toBeUndefined();
		expect(without.summer?.linear).toBeCloseTo(1, 4);
	});

	it("excluding unattributed drops unknown channels", async () => {
		const events = [
			...session("p1", TWO_DAYS_BEFORE, { utm_source: "google", utm_medium: "cpc" }),
			// No referrer at all, not even the sentinel: nothing to classify by.
			...session("p1", ONE_DAY_BEFORE, { referring_domain: null }),
			conversion("p1", CONVERSION_AT),
		];
		const withUnknown = byValue(await ask(events, { breakdown: "channel_type" }));
		expect(withUnknown.Unknown?.linear).toBeCloseTo(0.5, 4);
		const without = byValue(
			await ask(events, { breakdown: "channel_type", exclude_unattributed: true }),
		);
		expect(without.Unknown).toBeUndefined();
		expect(without["Paid Search"]?.linear).toBeCloseTo(1, 4);
	});

	it("excluding unattributed drops the direct referring domain sentinel", async () => {
		const events = [
			...session("p1", TWO_DAYS_BEFORE, { referring_domain: "google.com" }),
			...session("p1", ONE_DAY_BEFORE),
			conversion("p1", CONVERSION_AT),
		];
		const withDirect = byValue(await ask(events, { breakdown: "referring_domain" }));
		expect(withDirect.$direct?.linear).toBeCloseTo(0.5, 4);
		expect(withDirect["google.com"]?.linear).toBeCloseTo(0.5, 4);
		const without = byValue(
			await ask(events, { breakdown: "referring_domain", exclude_unattributed: true }),
		);
		expect(without.$direct).toBeUndefined();
		expect(without["google.com"]?.linear).toBeCloseTo(1, 4);
	});

	it("repeat touches on one dimension sum their weight", async () => {
		const rows = byValue(
			await ask([
				...session("p1", THREE_DAYS_BEFORE, { utm_campaign: "repeat" }),
				...session("p1", TWO_DAYS_BEFORE, { utm_campaign: "repeat" }),
				...session("p1", ONE_DAY_BEFORE, { utm_campaign: "repeat" }),
				...session("p1", "2023-01-09 18:00:00", { utm_campaign: "once" }),
				conversion("p1", CONVERSION_AT),
			]),
		);
		expect(rows.repeat?.linear).toBeCloseTo(0.75, 4);
		expect(rows.once?.linear).toBeCloseTo(0.25, 4);
	});

	it("repeated page views in one session count as a single touch", async () => {
		const rows = byValue(
			await ask([
				...session("p1", TWO_DAYS_BEFORE, { utm_campaign: "browsed", pageviews: 3 }),
				...session("p1", ONE_DAY_BEFORE, { utm_campaign: "bounced" }),
				conversion("p1", CONVERSION_AT),
			]),
		);
		expect(rows.browsed?.linear).toBeCloseTo(0.5, 4);
		expect(rows.bounced?.linear).toBeCloseTo(0.5, 4);
	});

	it("touches outside the lookback earn nothing", async () => {
		const rows = byValue(
			await ask([
				...session("p1", "2022-12-01 12:00:00", { utm_campaign: "ancient" }),
				...session("p1", ONE_DAY_BEFORE, { utm_campaign: "recent" }),
				conversion("p1", CONVERSION_AT),
			]),
		);
		expect(rows.recent?.linear).toBeCloseTo(1, 4);
		expect(rows.ancient).toBeUndefined();
	});

	it("a shorter lookback shrinks what is credited, and keeps the touch as reach", async () => {
		const read = await ask(
			[
				...session("p1", THREE_DAYS_BEFORE, { utm_campaign: "early" }),
				...session("p1", ONE_DAY_BEFORE, { utm_campaign: "late" }),
				conversion("p1", CONVERSION_AT),
			],
			{ lookback_days: 2 },
		);
		expect(read.lookback_days).toBe(2);
		const rows = byValue(read);
		expect(rows.late?.linear).toBeCloseTo(1, 4);
		expect(rows.early?.linear).toBe(0);
		expect(read.rows.find((row) => row.breakdown_value === "early")?.visitors).toBe(1);
	});

	it("conversions with no touches are reported, not dropped", async () => {
		const read = await ask([
			...session("p1", ONE_DAY_BEFORE, { utm_campaign: "a" }),
			conversion("p1", CONVERSION_AT),
			// Never browsed.
			conversion("p2", CONVERSION_AT),
		]);
		expect(read.totals).toMatchObject({
			conversions: 2,
			attributed: 1,
			unattributed: 1,
			unlinked: 0,
			value: 200,
			attributed_value: 100,
		});
	});

	it("conversions before the window are not credited", async () => {
		const read = await ask([
			...session("p1", "2022-12-20 12:00:00", { utm_campaign: "c" }),
			conversion("p1", "2022-12-21 12:00:00", 500),
			...session("p1", ONE_DAY_BEFORE, { utm_campaign: "c" }),
			conversion("p1", CONVERSION_AT, 100),
		]);
		expect(read.totals.conversions).toBe(1);
		expect(read.rows[0]?.influenced_conversions).toBe(1);
		expect(read.rows[0]?.influenced_value).toBeCloseTo(100, 2);
	});

	it("conversions in the same second stay separate", async () => {
		const read = await ask([
			...session("p1", ONE_DAY_BEFORE, { utm_campaign: "c" }),
			conversion("p1", CONVERSION_AT, 100),
			conversion("p1", CONVERSION_AT, 100),
		]);
		const row = read.rows[0];
		expect(row?.influenced_conversions).toBe(2);
		expect(row?.influenced_value).toBeCloseTo(200, 2);
		expect(row?.last_touch.conversions).toBeCloseTo(2, 4);
		expect(row?.last_touch.value).toBeCloseTo(200, 2);
	});

	it("visitors include arrivals in the lookback that can earn credit", async () => {
		const read = await ask([
			...session("p1", "2022-12-30 12:00:00", { utm_campaign: "holiday" }),
			conversion("p1", "2023-01-02 12:00:00"),
		]);
		const row = read.rows.find((one) => one.breakdown_value === "holiday");
		expect(row?.visitors).toBe(1);
		expect(row?.influenced_conversions).toBe(1);
		expect(row?.first_touch.conversion_rate).toBe(1);
	});

	it("each person's first conversion alone, where asked", async () => {
		const read = await ask(
			[
				...session("p1", THREE_DAYS_BEFORE, { utm_campaign: "early" }),
				...session("p1", ONE_DAY_BEFORE, { utm_campaign: "late" }),
				conversion("p1", CONVERSION_AT),
				conversion("p1", "2023-01-10 13:00:00"),
				conversion("p1", "2023-01-11 12:00:00"),
			],
			{ conversions: "first" },
		);
		expect(read.totals.conversions).toBe(1);
		expect(read.rows.map((row) => row.influenced_conversions)).toEqual([1, 1]);
		for (const model of ATTRIBUTION_MODELS) {
			expect(read.rows.reduce((sum, row) => sum + row[model].conversions, 0)).toBeCloseTo(1, 4);
		}
	});

	it("the conversion ceiling leaves the reported total exact", async () => {
		const read = await ask(
			[
				...session("p1", THREE_DAYS_BEFORE, { utm_campaign: "a" }),
				conversion("p1", TWO_DAYS_BEFORE),
				conversion("p1", ONE_DAY_BEFORE),
				conversion("p1", CONVERSION_AT),
			],
			{ caps: { conversions: 2 } },
		);
		expect(read.totals.conversions).toBe(3);
		expect(read.totals.attributed).toBe(2);
		expect(read.totals.unattributed).toBe(1);
	});

	it("the goal's own filters narrow the conversions counted", async () => {
		const read = await ask(
			[
				...session("p1", ONE_DAY_BEFORE, { utm_campaign: "a" }),
				conversion("p1", CONVERSION_AT, 100, { properties: { revenue: 100, plan: "pro" } }),
				conversion("p1", "2023-01-10 13:00:00", 100, {
					properties: { revenue: 100, plan: "free" },
				}),
			],
			{
				goal: {
					event: "purchase",
					filters: { type: "event", key: "plan", operator: "exact", value: ["pro"] },
				},
			},
		);
		expect(read.totals.conversions).toBe(1);
		expect(byValue(read).a?.last_touch).toBe(1);
	});

	it("a referring domain breakdown reads the session's entry field", async () => {
		const rows = byValue(
			await ask(
				[
					...session("p1", ONE_DAY_BEFORE, { referring_domain: "google.com" }),
					conversion("p1", CONVERSION_AT),
					...session("p2", ONE_DAY_BEFORE, { referring_domain: "news.ycombinator.com" }),
					conversion("p2", CONVERSION_AT),
				],
				{ breakdown: "referring_domain" },
			),
		);
		expect(rows["google.com"]?.last_touch).toBe(1);
		expect(rows["news.ycombinator.com"]?.last_touch).toBe(1);
	});

	it("a filter drops internal traffic from both sides", async () => {
		// Filtering the conversions alone would leave the internal person's
		// touches as reach; the views alone, their conversion unattributed.
		const internal: FilterNode = {
			type: "person",
			key: "email",
			operator: "not_icontains",
			value: ["@internal.example.com"],
		};
		const buyer = { email: "buyer@example.com" };
		const staff = { email: "qa@internal.example.com" };
		const events = [
			...session("customer", ONE_DAY_BEFORE, { utm_source: "google", person_properties: buyer }),
			conversion("customer", CONVERSION_AT, 100, { person_properties: buyer }),
			...session("staff", ONE_DAY_BEFORE, { utm_source: "google", person_properties: staff }),
			conversion("staff", CONVERSION_AT, 100, { person_properties: staff }),
		];
		const all = await ask(events, { breakdown: "utm_source" });
		expect(all.rows[0]).toMatchObject({ breakdown_value: "google", visitors: 2 });
		expect(all.rows[0]?.last_touch.conversions).toBe(2);
		const filtered = await ask(events, { breakdown: "utm_source", filters: internal });
		expect(filtered.rows[0]).toMatchObject({ breakdown_value: "google", visitors: 1 });
		expect(filtered.rows[0]?.last_touch.conversions).toBe(1);
		expect(filtered.totals).toMatchObject({ conversions: 1, attributed: 1, unattributed: 0 });
	});
});

describe.skipIf(!hasDuckDb())("attribution, where it is Plovent's own", () => {
	it("credits an anonymous visit to the person who later identified", async () => {
		const read = await ask(
			[
				...session("anon", "2023-01-06 12:00:00", { utm_campaign: "launch" }),
				conversion("user", CONVERSION_AT),
			],
			{ lookback_days: 30 },
			(fixture) => ({
				...fixture,
				overrides: new Map([["anon", "user"]]),
				overrideRows: [
					{
						from_person_key: "anon",
						person_key: "user",
						version: 1,
						__ingest_ts: Date.parse("2023-01-08T12:00:00Z"),
					},
				],
			}),
		);
		expect(read.totals).toMatchObject({ conversions: 1, attributed: 1, unattributed: 0 });
		expect(byValue(read).launch?.last_touch).toBe(1);
	});

	it("a conversion of no one is unlinked, and in no row", async () => {
		const read = await ask([
			...session("p1", ONE_DAY_BEFORE, { utm_campaign: "a" }),
			conversion("p1", CONVERSION_AT),
			conversion(NO_PERSON_KEY, CONVERSION_AT),
			conversion(NO_PERSON_KEY, "2023-01-10 13:00:00"),
		]);
		expect(read.totals).toMatchObject({
			conversions: 3,
			attributed: 1,
			unattributed: 0,
			unlinked: 2,
		});
		expect(read.rows).toHaveLength(1);
		expect(read.rows[0]?.last_touch.conversions).toBe(1);
	});

	it("a session of no one is no touch", async () => {
		const read = await ask([
			...session(NO_PERSON_KEY, ONE_DAY_BEFORE, { utm_campaign: "a" }),
			conversion("p1", CONVERSION_AT),
		]);
		expect(read.rows).toEqual([]);
		expect(read.totals).toMatchObject({ conversions: 1, attributed: 0, unattributed: 1 });
	});

	it("each person's first alone still counts every conversion of no one", async () => {
		const read = await ask(
			[
				conversion("p1", CONVERSION_AT),
				conversion("p1", "2023-01-11 12:00:00"),
				conversion(NO_PERSON_KEY, CONVERSION_AT),
				conversion(NO_PERSON_KEY, "2023-01-11 12:00:00"),
			],
			{ conversions: "first" },
		);
		expect(read.totals).toMatchObject({ conversions: 3, unlinked: 2, unattributed: 1 });
	});

	it("a conversion stored twice counts once", async () => {
		const read = await ask([
			...session("p1", ONE_DAY_BEFORE, { utm_campaign: "a" }),
			conversion("p1", CONVERSION_AT, 100, { id: "twice" }),
			conversion("p1", CONVERSION_AT, 100, { id: "twice" }),
		]);
		expect(read.totals).toMatchObject({ conversions: 1, value: 100 });
		expect(read.rows[0]?.last_touch).toMatchObject({ conversions: 1, value: 100 });
	});

	it("a touch's time is its first view, and it is credited up to the conversion's own instant", async () => {
		const sid = sessionId(9001, TWO_DAYS_BEFORE);
		const events: Made[] = [
			// An event before the session's first view does not make the touch earlier.
			{ person: "p1", event: "$autocapture", at: "2023-01-06 11:00:00", session: sid },
			{
				person: "p1",
				event: "$pageview",
				at: "2023-01-06 12:00:00",
				session: sid,
				properties: { utm_campaign: "edge", $referring_domain: "$direct" },
			},
			conversion("p1", CONVERSION_AT),
		];
		// Exactly four days before: inside, as both ends count.
		expect(byValue(await ask(events)).edge?.last_touch).toBe(1);
		// A second more, and it is outside.
		const late = await ask([...events.slice(0, 2), conversion("p1", "2023-01-10 12:00:01")]);
		expect(late.totals).toMatchObject({ attributed: 0, unattributed: 1 });
		// A touch at the conversion's instant counts.
		const same = await ask([
			...session("p1", CONVERSION_AT, { utm_campaign: "now" }),
			conversion("p1", CONVERSION_AT),
		]);
		expect(byValue(same).now?.last_touch).toBe(1);
		// One after it does not.
		const after = await ask([
			...session("p1", "2023-01-10 12:00:01", { utm_campaign: "after" }),
			conversion("p1", CONVERSION_AT),
		]);
		expect(after.totals).toMatchObject({ attributed: 0, unattributed: 1 });
		expect(after.rows[0]).toMatchObject({ breakdown_value: "after", visitors: 1 });
	});

	it("touches that tie on time are ordered by session id: one first, one last", async () => {
		const rows = byValue(
			await ask([
				...session("p1", ONE_DAY_BEFORE, { utm_campaign: "a" }),
				...session("p1", ONE_DAY_BEFORE, { utm_campaign: "b" }),
				conversion("p1", CONVERSION_AT),
			]),
		);
		expect(rows.a?.first_touch).toBe(1);
		expect(rows.b?.first_touch).toBe(0);
		expect(rows.a?.last_touch).toBe(0);
		expect(rows.b?.last_touch).toBe(1);
		expect(rows.a?.position_based).toBeCloseTo(0.5, 4);
	});

	it("time decay halves every quarter of the lookback", async () => {
		expect(halfLifeSeconds(28)).toBe(7 * 86_400);
		expect(halfLifeSeconds(2)).toBe(86_400);
		const rows = byValue(
			await ask(
				[
					...session("p1", "2023-01-03 12:00:00", { utm_campaign: "week" }),
					...session("p1", CONVERSION_AT, { utm_campaign: "now" }),
					conversion("p1", CONVERSION_AT),
				],
				{ lookback_days: 28 },
			),
		);
		expect(rows.week?.time_decay).toBeCloseTo(1 / 3, 4);
		expect(rows.now?.time_decay).toBeCloseTo(2 / 3, 4);
	});

	it("position based gives four touches 0.4, 0.1, 0.1 and 0.4", async () => {
		const rows = byValue(
			await ask([
				...session("p1", "2023-01-07 12:00:00", { utm_campaign: "a" }),
				...session("p1", "2023-01-08 12:00:00", { utm_campaign: "b" }),
				...session("p1", "2023-01-09 12:00:00", { utm_campaign: "c" }),
				...session("p1", "2023-01-10 11:00:00", { utm_campaign: "d" }),
				conversion("p1", CONVERSION_AT),
			]),
		);
		expect([
			rows.a?.position_based,
			rows.b?.position_based,
			rows.c?.position_based,
			rows.d?.position_based,
		]).toEqual([0.4, 0.1, 0.1, 0.4]);
	});

	it("a conversion keeps its most recent touches alone, past the ceiling", async () => {
		const read = await ask(
			[
				...session("p1", THREE_DAYS_BEFORE, { utm_campaign: "old" }),
				...session("p1", TWO_DAYS_BEFORE, { utm_campaign: "mid" }),
				...session("p1", ONE_DAY_BEFORE, { utm_campaign: "new" }),
				conversion("p1", CONVERSION_AT),
			],
			{ caps: { touches: 2 } },
		);
		const rows = byValue(read);
		expect(rows.mid).toMatchObject({ first_touch: 1, last_touch: 0, linear: 0.5 });
		expect(rows.new).toMatchObject({ first_touch: 0, last_touch: 1, linear: 0.5 });
		expect(rows.new?.time_decay).toBeCloseTo(2 / 3, 4);
		expect(rows.old).toMatchObject({ first_touch: 0, last_touch: 0, linear: 0, time_decay: 0 });
		// Still someone who arrived by it, and no part of the conversion.
		const old = read.rows.find((row) => row.breakdown_value === "old");
		expect(old).toMatchObject({ visitors: 1, influenced_conversions: 0 });
	});

	it("visitors are people, once a value, converters or not", async () => {
		const read = await ask([
			...session("p1", TWO_DAYS_BEFORE, { utm_campaign: "a" }),
			...session("p1", ONE_DAY_BEFORE, { utm_campaign: "a" }),
			...session("p2", ONE_DAY_BEFORE, { utm_campaign: "a" }),
			...session("p3", ONE_DAY_BEFORE, { utm_campaign: "b" }),
			conversion("p1", CONVERSION_AT),
			conversion("p1", "2023-01-10 13:00:00"),
		]);
		const a = read.rows.find((row) => row.breakdown_value === "a");
		expect(a).toMatchObject({ visitors: 2, influenced_conversions: 2 });
		// Two conversions of two visitors: a rate can reach, and pass, 1.
		expect(a?.last_touch).toMatchObject({ conversions: 2, conversion_rate: 1 });
		const b = read.rows.find((row) => row.breakdown_value === "b");
		expect(b).toMatchObject({ visitors: 1, influenced_conversions: 0 });
		expect(b?.last_touch).toMatchObject({ conversions: 0, conversion_rate: 0 });
	});

	it("orders by the model and figure asked, and pages", async () => {
		const events = [
			...session("p1", TWO_DAYS_BEFORE, { utm_campaign: "first" }),
			...session("p1", ONE_DAY_BEFORE, { utm_campaign: "last" }),
			conversion("p1", CONVERSION_AT, 10),
			...session("p2", ONE_DAY_BEFORE, { utm_campaign: "last" }),
			conversion("p2", CONVERSION_AT, 10),
			...session("p3", ONE_DAY_BEFORE, { utm_campaign: "rich" }),
			conversion("p3", CONVERSION_AT, 500),
			...session("p4", ONE_DAY_BEFORE),
		];
		const order = (read: AttributionRead) => read.rows.map((row) => row.breakdown_value);
		// Last touch: `last` 2, `rich` 1, then no credit: by visitors, then the value, nothing last.
		expect(order(await ask(events))).toEqual(["last", "rich", "first", null]);
		// First touch: one each, so by visitors, then by name.
		expect(
			order(await ask(events, { order_by: { model: "first_touch", field: "conversions" } })),
		).toEqual(["last", "first", "rich", null]);
		expect(order(await ask(events, { order_by: { model: "last_touch", field: "value" } }))).toEqual(
			["rich", "last", "first", null],
		);
		const one = await ask(events, { limit: 1 });
		expect(order(one)).toEqual(["last"]);
		expect(one.has_more).toBe(true);
		const next = await ask(events, { limit: 2, offset: 1 });
		expect(order(next)).toEqual(["rich", "first"]);
		expect(next.has_more).toBe(true);
		const end = await ask(events, { limit: 2, offset: 3 });
		expect(order(end)).toEqual([null]);
		expect(end.has_more).toBe(false);
		// A page past the last still says the totals.
		const past = await ask(events, { limit: 2, offset: 10 });
		expect(past.rows).toEqual([]);
		expect(past.totals).toEqual(one.totals);
		expect(past.totals).toMatchObject({ conversions: 3, attributed: 3, value: 520 });
	});

	it("says how many currencies the value mixes, and reads no value where none is asked", async () => {
		const events = [
			...session("p1", ONE_DAY_BEFORE, { utm_campaign: "a" }),
			conversion("p1", CONVERSION_AT, 100, { properties: { revenue: 100, currency: "USD" } }),
			conversion("p1", "2023-01-10 13:00:00", 80, {
				properties: { revenue: 80, currency: "EUR" },
			}),
			conversion("p1", "2023-01-10 14:00:00", null),
		];
		const read = await ask(events);
		expect(read.totals).toMatchObject({ conversions: 3, value: 180, currencies: 2 });
		const none = await ask(events, { value_property: null });
		expect(none.totals).toMatchObject({
			conversions: 3,
			value: null,
			attributed_value: null,
			currencies: 0,
		});
		expect(none.rows[0]).toMatchObject({ influenced_conversions: 3, influenced_value: null });
		expect(none.rows[0]?.last_touch).toMatchObject({ conversions: 3, value: null });
	});

	it("a value that is no number counts as none", async () => {
		const read = await ask([
			...session("p1", ONE_DAY_BEFORE, { utm_campaign: "a" }),
			conversion("p1", CONVERSION_AT, null, { properties: { revenue: "a lot" } }),
			conversion("p1", "2023-01-10 13:00:00", null, { properties: { revenue: "12.5" } }),
		]);
		expect(read.totals).toMatchObject({ conversions: 2, value: 12.5 });
	});

	it("reads only what the breakdown needs", () => {
		const plain = attributionQuery({ ...QUERY, value_property: null }, given);
		expect(plain.reads).not.toContain("properties");
		expect(plain.reads).toContain("utm_campaign");
		expect(attributionQuery(QUERY, given).reads).toContain("properties");
		// The views of the lookback, once; the conversions of the window, for the join and for the totals.
		const scans = (plain.scans ?? []).filter((scan) => scan.table === "events");
		expect(scans.map((scan) => scan.names)).toEqual([
			["purchase"],
			["purchase"],
			["$pageview", "$screen"],
		]);
		expect(scans[2]?.happened).toEqual({
			from: new Date(WINDOW.from.getTime() - LOOKBACK * 86_400_000),
			to: WINDOW.to,
		});
		expect(scans[0]?.happened).toEqual(WINDOW);
	});

	it("refuses a lookback outside its bounds, and a session filter", () => {
		expect(() => attributionQuery({ ...QUERY, lookback_days: 0 }, given)).toThrow(/1 to 90/);
		expect(() => attributionQuery({ ...QUERY, lookback_days: 91 }, given)).toThrow(/1 to 90/);
		expect(() =>
			attributionQuery(
				{
					...QUERY,
					filters: { type: "session", key: "$channel_type", operator: "exact", value: ["Direct"] },
				},
				given,
			),
		).toThrow(/session filters/);
	});

	it("a session's channel is what web analytics says of the same events", async () => {
		const events = [
			...session("p1", THREE_DAYS_BEFORE, { utm_source: "google", utm_medium: "cpc" }),
			...session("p2", TWO_DAYS_BEFORE, { referring_domain: "www.google.com" }),
			...session("p3", TWO_DAYS_BEFORE, { utm_source: "newsletter", utm_medium: "email" }),
			...session("p4", ONE_DAY_BEFORE, { referring_domain: "news.ycombinator.com" }),
			...session("p5", ONE_DAY_BEFORE),
			...session("p6", ONE_DAY_BEFORE, { referring_domain: null }),
			...session("p7", ONE_DAY_BEFORE, { referring_domain: "www.facebook.com" }),
		];
		const dir = mkdtempSync(join(tmpdir(), "attribution-"));
		try {
			const engine = new DuckDbEngine({ tables: writeFixture(madeFixture(events), dir) });
			const query = { ...QUERY, breakdown: "channel_type" as const };
			const here = readAttribution(query, (await engine.run(attributionQuery(query, given))).rows);
			const web = {
				window: WINDOW,
				breakdown: "initial_channel_type" as const,
				limit: 100,
				offset: 0,
			};
			const there = readWebStats(web, (await engine.run(webStatsQuery(web, given))).rows);
			const visitors = (rows: Array<[string, number]>) =>
				Object.fromEntries(rows.toSorted((a, b) => String(a[0]).localeCompare(String(b[0]))));
			expect(visitors(here.rows.map((row) => [String(row.breakdown_value), row.visitors]))).toEqual(
				visitors(there.rows.map((row) => [String(row.breakdown_value), row.visitors?.[0] ?? 0])),
			);
			expect(here.rows.length).toBeGreaterThan(4);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe.skipIf(!hasDuckDb())("attribution to Google organic landings", () => {
	/** One session of one view, landing on `url`, arrived by what `properties` say. */
	const landing = (
		person: string,
		at: string,
		url: string,
		properties: Record<string, unknown>,
	) => {
		const path = new URL(url).pathname;
		return {
			person,
			event: "$pageview",
			at,
			session: sessionId(++sessions, at),
			properties: { $current_url: url, $pathname: path, ...properties },
		} satisfies Made;
	};
	const google = { $referring_domain: "www.google.com" };
	const pricing = "https://example.com/pricing";

	// PostHog's case of landing pages that keep out what Google's organic results did not send
	// (`test_marketing_search_query_runner.py` at 91bf421c), each visit bought from on the day.
	const EVENTS: Made[] = [
		landing("organic", ONE_DAY_BEFORE, `${pricing}?variant=a#plans`, google),
		landing("country", ONE_DAY_BEFORE, pricing, { $referring_domain: "www.google.co.uk" }),
		landing("other-host", ONE_DAY_BEFORE, "https://shop.example.com/pricing", google),
		// Paid, by its tags or Google's click id; Bing's organic; a Microsoft Ads click from Google.
		landing("paid", ONE_DAY_BEFORE, pricing, {
			...google,
			utm_source: "google",
			utm_medium: "cpc",
		}),
		landing("auto-tagged", ONE_DAY_BEFORE, `${pricing}?gclid=g1`, { ...google, gclid: "g1" }),
		landing("bing", ONE_DAY_BEFORE, pricing, { $referring_domain: "www.bing.com" }),
		landing("msclkid", ONE_DAY_BEFORE, `${pricing}?msclkid=m1`, google),
		landing("direct", ONE_DAY_BEFORE, pricing, { $referring_domain: "$direct" }),
		// A paid touch, then an organic one: the organic is last, not first.
		landing("journey", TWO_DAYS_BEFORE, pricing, { utm_source: "google", utm_medium: "cpc" }),
		landing("journey", ONE_DAY_BEFORE, `${pricing}#plans`, google),
		// An organic visit that bought nothing, and one before the window that bought in it.
		landing("browsing", ONE_DAY_BEFORE, pricing, google),
		landing("early", "2022-12-31 12:00:00", "https://example.com/", google),
		...[
			"organic",
			"country",
			"other-host",
			"paid",
			"auto-tagged",
			"bing",
			"msclkid",
			"direct",
			"journey",
		].map((person) => conversion(person, CONVERSION_AT, null)),
		conversion("early", "2023-01-01 10:00:00", null),
	];
	const organic = { breakdown: "google_organic_landing", value_property: null } as const;

	it("credits a landing page only with what Google's organic visits to it earned", async () => {
		const read = await ask(EVENTS, organic);
		const rows = Object.fromEntries(read.rows.map((row) => [row.breakdown_value ?? "", row]));
		expect(Object.keys(rows).sort()).toEqual([
			"",
			"example.com/",
			"example.com/pricing",
			"shop.example.com/pricing",
		]);
		// The query string and fragment cut; Google's other countries counted; paid, Bing's and
		// Microsoft's clicks not; the journey's organic visit is last, not first.
		expect(rows["example.com/pricing"]).toMatchObject({
			sessions: 4,
			visitors: 4,
			last_touch: { conversions: 3, value: null },
			first_touch: { conversions: 2 },
			linear: { conversions: 2.5 },
		});
		expect(rows["shop.example.com/pricing"]).toMatchObject({
			sessions: 1,
			last_touch: { conversions: 1 },
		});
		// Begun before the window: credited, never counted among its sessions.
		expect(rows["example.com/"]).toMatchObject({ sessions: 0, last_touch: { conversions: 1 } });
		// The rest keep their share: whatever else they arrived by.
		expect(rows[""]).toMatchObject({ sessions: 6, last_touch: { conversions: 5 } });
		expect(read.totals).toMatchObject({ conversions: 10, attributed: 10 });
	});

	it("credits among Google's organic visits alone where the rest are left out", async () => {
		const read = await ask(EVENTS, { ...organic, exclude_unattributed: true });
		expect(read.rows.map((row) => row.breakdown_value)).not.toContain(null);
		expect(read.rows.find((row) => row.breakdown_value === "example.com/pricing")).toMatchObject({
			first_touch: { conversions: 3 },
			last_touch: { conversions: 3 },
		});
		expect(read.totals).toMatchObject({ attributed: 5, unattributed: 5 });
	});
});

describe("a landing page's name, as Search Console's page and a visit's entry share it", () => {
	it("is the host in lower case and the path, the query string, fragment, user and port cut", () => {
		expect(landingKeyOf("https://Example.com/Pricing?x=1#plans")).toBe("example.com/Pricing");
		expect(landingKeyOf("https://user@www.example.com:8443/a/")).toBe("www.example.com/a/");
		expect(landingKeyOf("https://example.com")).toBe("example.com/");
		expect(landingKeyOf("https://example.com/?q")).toBe("example.com/");
		expect(landingKeyOf("https://localhost/")).toBeNull();
	});
});
