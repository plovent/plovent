/**
 * Every read keeps to its project (`BuildOptions.project`): a deployment's
 * projects share its tables, so a read that forgot would answer one project
 * with another's rows. Checked here of the SQL each kind of question writes,
 * as `compile.test.ts` checks the SQL compiler's (`unkept`, in
 * `project.fixture.ts`); and of the fixtures every suite answers over, which
 * hold another project's colliding rows beside the test project's, so each
 * suite's own answers say its reads keep to their project.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { actorsPlan } from "./actors.ts";
import { DEFAULT_CATALOG, LOCAL_CATALOG } from "./catalog.ts";
import type { CohortFilter, CohortPlan } from "./cohorts.ts";
import {
	eventNames,
	eventProperties,
	eventPropertyValues,
	groupProperties,
	groupPropertyValues,
	personProperties,
	personPropertyValues,
	promotedProperties,
} from "./discovery.ts";
import { boxPlotQuery, heatmapQuery } from "./displays.ts";
import { DIALECTS } from "./dialect.ts";
import { DuckDbEngine } from "./duckdb.ts";
import { duckRows, hasDuckDb } from "./engines.fixture.ts";
import type { FilterNode, PropertyFilter } from "./filters.ts";
import { firstEventPlan } from "./firsts.ts";
import { frustratedSessions } from "./frustrated.ts";
import { type FunnelQuery, funnelActorRows, funnelQuery } from "./funnels.ts";
import {
	heatmapEventsCountQuery,
	heatmapEventsQuery,
	heatmapFoldQuery,
	pageHeatmapQuery,
	scrollDepthQuery,
} from "./heatmaps.ts";
import { type LifecycleQuery, lifecycleActorRows, lifecycleQuery } from "./lifecycle.ts";
import { eventsList, personsList } from "./lists.ts";
import { type PathsQuery, pathsActorRows, pathsQuery } from "./paths.ts";
import type { RevenueReads } from "./person-revenue.ts";
import { unkept } from "./project.fixture.ts";
import { makeFixture, OTHER_PROJECT, writeFixture } from "./questions.fixture.ts";
import { recordingsList } from "./recordings.ts";
import { type RetentionQuery, retentionActorRows, retentionQuery } from "./retention.ts";
import { type StickinessQuery, stickinessActorRows, stickinessQuery } from "./stickiness.ts";
import { tallySeedSql } from "./tally.ts";
import { type TrendQuery, trendActorRows, trendQuery } from "./trends.ts";
import type { BuildOptions, QueryPlan } from "./types.ts";
import { webOverviewQuery, webStatsQuery } from "./web.ts";

const DAY = 86_400_000;
const WINDOW = { from: new Date("2026-06-01T00:00:00Z"), to: new Date("2026-06-15T00:00:00Z") };

/** Raw events; the derived tables where they answer; them up to an hour, raw events after; late arrivals. */
const RAW: BuildOptions = { project: "test", source: "raw" };
const DERIVED: BuildOptions = { project: "test", source: "rollup" };
const UNTIL: BuildOptions = { project: "test", rollup_until: new Date("2026-06-14T12:00:00Z") };
const LATE: BuildOptions = {
	project: "test",
	late: () => [{ from: new Date("2026-06-20T10:00:00Z"), to: new Date("2026-06-20T12:00:00Z") }],
};
const REVENUE: RevenueReads = {
	events: [
		{
			event: "purchase",
			revenue_property: "revenue",
			currency: { static: "EUR" },
			currency_aware_decimal: false,
			product_property: null,
			coupon_property: null,
			subscription_property: "subscription",
			subscription_dropoff_days: 45,
			subscription_dropoff_mode: "last_event",
		},
	],
	options: {
		base: "EUR",
		zone: "UTC",
		now: new Date("2026-06-15T00:00:00Z"),
		rates: null,
		test: null,
		groupTypes: ["company"],
	},
	until: Date.parse("2026-06-14T00:00:00Z"),
	sources: [],
	views: [],
	groups: ["company"],
};

const pro: PropertyFilter = { type: "person", key: "plan", operator: "exact", value: ["pro"] };
const chrome: PropertyFilter = {
	type: "event",
	key: "$browser",
	operator: "exact",
	value: ["Chrome"],
};
const finance: PropertyFilter = {
	type: "group",
	group_type: "company",
	key: "industry",
	operator: "exact",
	value: ["finance"],
};
const longSession: PropertyFilter = {
	type: "session",
	key: "$session_duration",
	operator: "gt",
	value: 10,
};
const cohort = (plan: CohortPlan, not_in = false): CohortFilter => ({
	type: "cohort",
	not_in,
	plan,
});
/** A cohort of each kind: added by hand, by properties, by what people did, and of another. */
const COHORTS: CohortFilter[] = [
	cohort({ static: ["k1", "k2"] }),
	cohort({ conditions: { all: [{ person: pro, negated: false }] } }),
	cohort({
		behaved: { kind: "performed", event: "purchase", window: WINDOW, filters: finance },
	}),
	cohort(
		{
			conditions: {
				any: [
					{ behaviour: { kind: "first_time", event: "signup", window: WINDOW }, negated: false },
					{
						behaviour: {
							kind: "restarted",
							event: "$pageview",
							before: { from: new Date(WINDOW.from.getTime() - 7 * DAY), to: WINDOW.from },
							recent: WINDOW,
						},
						negated: false,
					},
					{ cohort: { static: ["k3"] }, not_in: false, negated: true },
				],
			},
		},
		true,
	),
];
/** Filters reading what a filter can: an event's, a person's now, a group's, and cohorts. */
const FILTERS: FilterNode = { all: [chrome, pro, finance, ...COHORTS] };
/** And a session's, where a question joins sessions. */
const EVERYTHING: FilterNode = { all: [chrome, pro, finance, longSession, ...COHORTS] };

const trendOf = (overrides: Partial<TrendQuery> = {}): TrendQuery => ({
	window: WINDOW,
	interval: "day",
	zone: "UTC",
	week_start: "monday",
	series: [{ event: "$pageview", math: "total" }],
	...overrides,
});
const funnelOf = (overrides: Partial<FunnelQuery> = {}): FunnelQuery => ({
	window: WINDOW,
	steps: [{ event: "$pageview" }, { event: "signup" }],
	conversion_window_s: 14 * 86_400,
	...overrides,
});
const retentionOf = (overrides: Partial<RetentionQuery> = {}): RetentionQuery => ({
	window: WINDOW,
	interval: "day",
	zone: "UTC",
	week_start: "monday",
	total_intervals: 7,
	target: { event: "signup" },
	returning: { event: null },
	...overrides,
});
const lifecycleOf = (overrides: Partial<LifecycleQuery> = {}): LifecycleQuery => ({
	window: WINDOW,
	interval: "day",
	zone: "UTC",
	week_start: "monday",
	event: "$pageview",
	...overrides,
});
const stickinessOf = (overrides: Partial<StickinessQuery> = {}): StickinessQuery => ({
	window: WINDOW,
	interval: "day",
	zone: "UTC",
	week_start: "monday",
	series: [{ event: "$pageview" }],
	...overrides,
});
const pathsOf = (overrides: Partial<PathsQuery> = {}): PathsQuery => ({
	window: WINDOW,
	step_limit: 5,
	edge_limit: 50,
	...overrides,
});
const browser = { property: { type: "event" as const, key: "$browser" } };

/** Each kind of question's plan, in the shapes that read the most tables. */
function plans(): Array<[string, () => QueryPlan]> {
	const trends: Array<[string, () => QueryPlan]> = [
		["a trend of events", () => trendQuery(trendOf(), RAW)],
		["a trend from the count table", () => trendQuery(trendOf(), DERIVED)],
		["a trend from the count table and events since", () => trendQuery(trendOf(), UNTIL)],
		[
			"a trend of people from the rollup",
			() =>
				trendQuery(
					trendOf({
						series: [
							{ event: null, math: "dau" },
							{ event: null, math: "weekly_active" },
						],
					}),
					DERIVED,
				),
		],
		[
			"a trend of people from the rollup and events since, in a zone",
			() =>
				trendQuery(trendOf({ zone: "Asia/Tokyo", series: [{ event: null, math: "dau" }] }), UNTIL),
		],
		[
			"a trend filtered by everything, broken down, people as they are now",
			() =>
				trendQuery(
					trendOf({
						filters: EVERYTHING,
						breakdown: { parts: [browser], limit: 5, hide_other: false },
						person_properties: "current",
					}),
					RAW,
				),
		],
		[
			"a trend broken down by cohorts",
			() =>
				trendQuery(
					trendOf({
						breakdown: {
							parts: [],
							cohorts: [
								{ key: "1", plan: { static: ["k1"] } },
								{ key: "all", plan: null },
							],
							limit: 5,
							hide_other: false,
						},
					}),
					RAW,
				),
		],
		[
			"a trend of first times, from events and from the first-seen table",
			() =>
				trendQuery(
					trendOf({
						series: [
							{ event: "signup", math: "first_time_for_user" },
							{ event: "signup", math: "first_matching_event_for_user", filters: chrome },
						],
					}),
					UNTIL,
				),
		],
		[
			"a trend of a session property, and of groups",
			() =>
				trendQuery(
					trendOf({
						series: [
							{
								event: "$pageview",
								math: "avg",
								property: { type: "session", key: "$session_duration" },
							},
							{ event: "$pageview", math: "dau", group: "company" },
						],
					}),
					RAW,
				),
		],
		[
			"a trend broken down by a person's revenue and a group's",
			() =>
				trendQuery(
					trendOf({
						breakdown: {
							parts: [
								{ property: { type: "person", key: "$virt_revenue" } },
								{ property: { type: "group", group_type: "company", key: "$virt_revenue" } },
							],
							limit: 5,
							hide_other: false,
						},
					}),
					{ ...RAW, revenue: REVENUE },
				),
		],
		["a trend with late arrivals", () => trendQuery(trendOf({ filters: chrome }), LATE)],
	];
	const funnels: Array<[string, () => QueryPlan]> = [
		[
			"a funnel",
			() => funnelQuery(funnelOf({ filters: EVERYTHING, person_properties: "current" }), RAW),
		],
		[
			"a funnel with a first-time step, broken down",
			() =>
				funnelQuery(
					funnelOf({
						steps: [{ event: "$pageview", math: "first_time_for_user" }, { event: "signup" }],
						breakdown: {
							property: { type: "event", key: "$browser" },
							limit: 5,
							attribution: { type: "first_touch" },
						},
					}),
					UNTIL,
				),
		],
		[
			"a funnel of groups",
			() => funnelQuery(funnelOf({ aggregation: "company", filters: finance }), RAW),
		],
		[
			"a funnel broken down by cohorts",
			() =>
				funnelQuery(
					funnelOf({
						breakdown: {
							cohorts: [{ key: "1", plan: { static: ["k1"] } }],
							limit: 5,
							attribution: { type: "first_touch" },
						},
					}),
					RAW,
				),
		],
	];
	const retentions: Array<[string, () => QueryPlan]> = [
		["a retention", () => retentionQuery(retentionOf({ filters: FILTERS }), RAW)],
		[
			"a retention from the rollup",
			() => retentionQuery(retentionOf({ target: { event: null } }), DERIVED),
		],
		[
			"a retention of first times, broken down by cohorts",
			() =>
				retentionQuery(
					retentionOf({
						type: "retention_first_time",
						breakdown: { cohorts: [{ key: "1", plan: { static: ["k1"] } }], limit: 5 },
					}),
					UNTIL,
				),
		],
	];
	const rest: Array<[string, () => QueryPlan]> = [
		["a lifecycle", () => lifecycleQuery(lifecycleOf({ filters: FILTERS }), RAW)],
		["a lifecycle of groups", () => lifecycleQuery(lifecycleOf({ aggregation: "company" }), RAW)],
		["a stickiness", () => stickinessQuery(stickinessOf({ filters: FILTERS }), RAW)],
		["a stickiness from the rollup", () => stickinessQuery(stickinessOf(), DERIVED)],
		["paths", () => pathsQuery(pathsOf({ filters: FILTERS }), RAW)],
		[
			"paths around a funnel's step",
			() =>
				pathsQuery(
					pathsOf({
						funnel: {
							funnel: funnelOf({ filters: pro }),
							step: 2,
							type: "before",
							conversion: { value: 14, unit: "day" },
						},
					}),
					RAW,
				),
		],
		[
			"a web overview",
			() =>
				webOverviewQuery(
					{
						window: WINDOW,
						previous: { from: new Date(WINDOW.from.getTime() - 14 * DAY), to: WINDOW.from },
						filters: EVERYTHING,
						goal: { event: "signup" },
					},
					RAW,
				),
		],
		[
			"web stats by page",
			() =>
				webStatsQuery(
					{
						window: WINDOW,
						breakdown: "page",
						filters: EVERYTHING,
						include_bounce_rate: true,
						include_avg_time_on_page: true,
						goal: { event: "signup" },
						limit: 10,
						offset: 0,
					},
					RAW,
				),
		],
		[
			"web stats by channel",
			() =>
				webStatsQuery(
					{ window: WINDOW, breakdown: "initial_channel_type", limit: 10, offset: 0 },
					RAW,
				),
		],
		[
			"a box plot",
			() =>
				boxPlotQuery(
					{
						window: WINDOW,
						interval: "day",
						zone: "UTC",
						week_start: "monday",
						series: [
							{
								event: "purchase",
								property: { type: "event", key: "revenue" },
								filters: EVERYTHING,
							},
							{ event: null, property: { type: "session", key: "$session_duration" } },
							{ event: null, property: { type: "person", key: "$virt_revenue" } },
						],
						person_properties: "current",
					},
					{ ...RAW, revenue: REVENUE },
				),
		],
		[
			"a calendar heatmap",
			() =>
				heatmapQuery(
					{
						window: WINDOW,
						zone: "UTC",
						event: "$pageview",
						math: "dau",
						by_session_start: true,
						filters: EVERYTHING,
					},
					RAW,
				),
		],
		[
			"an events list",
			() =>
				eventsList(
					{
						window: WINDOW,
						events: ["$pageview"],
						person_key: "k1",
						filters: FILTERS,
						columns: [
							{ kind: "column", name: "uuid" },
							{ kind: "column", name: "person_id" },
							{ kind: "property", property: { type: "person", key: "$virt_revenue" } },
							{ kind: "property", property: { type: "group", group_type: "company", key: "name" } },
						],
						order: "desc",
						limit: 10,
						person_properties: "current",
					},
					{ ...RAW, revenue: REVENUE },
				),
		],
		[
			"a persons list",
			() =>
				personsList(
					{ window: WINDOW, filters: { all: [pro, ...COHORTS] }, order: "last_seen_at", limit: 10 },
					RAW,
				),
		],
		["event names", () => eventNames({ window: WINDOW }, LATE)],
		["event properties", () => eventProperties({ window: WINDOW, events: ["$pageview"] }, RAW)],
		["promoted properties", () => promotedProperties({ window: WINDOW }, RAW)],
		["person properties", () => personProperties(RAW)],
		["group properties", () => groupProperties("company", RAW)],
		[
			"an event property's values",
			() => eventPropertyValues({ window: WINDOW, key: "x", limit: 5 }, RAW),
		],
		["a person property's values", () => personPropertyValues({ key: "plan", limit: 5 }, RAW)],
		[
			"a group property's values",
			() => groupPropertyValues("company", { key: "industry", limit: 5 }, RAW),
		],
		[
			"recordings",
			() =>
				recordingsList(
					{
						window: WINDOW,
						now: WINDOW.to.getTime(),
						person_key: "k1",
						events: ["$pageview"],
						entities: [{ event: "signup", filters: finance }],
						properties: [chrome, pro, longSession, ...COHORTS],
						conditions: [{ kind: "visited_page", page: { operator: "icontains", value: ["/a"] } }],
						test_accounts: [
							{ type: "person", key: "email", operator: "not_icontains", value: ["@test"] },
						],
						console_logs: {
							filters: [{ type: "log_entry", key: "level", operator: "exact", value: ["error"] }],
							bounded: false,
						},
						order: "start_time",
						direction: "desc",
						limit: 10,
					},
					RAW,
				),
		],
		...(() => {
			const scope = {
				from: WINDOW.from,
				through: WINDOW.to,
				type: "click",
				aggregation: "unique_visitors" as const,
				tests: pro,
				events: [{ event: "signup", filters: finance }],
			};
			const points = [{ x: 10, y: 20, fixed: false }];
			return [
				["a page's heatmap", () => pageHeatmapQuery({ ...scope, limit: 10, offset: 0 }, RAW)],
				["a heatmap's fold", () => heatmapFoldQuery(scope, RAW)],
				["scroll depth", () => scrollDepthQuery(scope, RAW)],
				[
					"a heatmap's events",
					() => heatmapEventsQuery({ ...scope, points, limit: 10, offset: 0 }, RAW),
				],
				[
					"a heatmap's events counted",
					() => heatmapEventsCountQuery({ ...scope, points, limit: 10, offset: 0 }, RAW),
				],
			] as Array<[string, () => QueryPlan]>;
		})(),
		["frustrated sessions", () => frustratedSessions(WINDOW, RAW)],
		["the first event", () => firstEventPlan(RAW)],
		["the first event of some", () => firstEventPlan(RAW, ["$pageview", "signup"])],
	];
	// Who is behind a number: each insight's rows, and the people or groups they are.
	const actors = (rows: Parameters<typeof actorsPlan>[0]) => actorsPlan(rows, { limit: 10 }, RAW);
	const actorPlans: Array<[string, () => QueryPlan]> = [
		[
			"a trend's actors",
			() => actors(trendActorRows(trendOf({ filters: EVERYTHING }), { series: 0, period: 1 }, RAW)),
		],
		[
			"a trend's groups",
			() =>
				actors(
					trendActorRows(
						trendOf({ series: [{ event: null, math: "dau", group: "company" }] }),
						{ series: 0 },
						RAW,
					),
				),
		],
		[
			"a funnel's actors",
			() => actors(funnelActorRows(funnelOf({ filters: EVERYTHING }), { step: 2 }, RAW)),
		],
		[
			"a retention's actors",
			() => actors(retentionActorRows(retentionOf(), { cohort: 0, interval: 1 }, RAW)),
		],
		[
			"a lifecycle's actors",
			() => actors(lifecycleActorRows(lifecycleOf(), { period: 1, status: "new" }, RAW)),
		],
		[
			"a stickiness' actors",
			() => actors(stickinessActorRows(stickinessOf(), { series: 0, intervals: 2 }, RAW)),
		],
		["paths' actors", () => actors(pathsActorRows(pathsOf(), { target: "2_/b" }, RAW))],
	];
	return [...trends, ...funnels, ...retentions, ...rest, ...actorPlans];
}

describe("the check", () => {
	const plan = (sql: string, columns = ["project_id"]): QueryPlan => ({
		sql,
		reads: [],
		tables: [],
		source: "raw",
		scans: [{ table: "events", columns }],
	});

	it("finds a read with no project, an OR'd one, and one kept only outside its subquery", () => {
		expect(unkept(plan("SELECT 1 FROM plovent.events e WHERE e.event = 'x'"))).toHaveLength(1);
		expect(unkept(plan("SELECT 1 FROM plovent.events"))).toHaveLength(1);
		expect(
			unkept(plan("SELECT 1 FROM plovent.events e WHERE e.project_id = 'test' OR e.event = 'x'")),
		).toHaveLength(1);
		expect(
			unkept(
				plan(
					"SELECT 1 FROM plovent.events e WHERE e.project_id = 'test' AND e.person_key IN (SELECT key FROM plovent.persons p WHERE p.key = 'k')",
				),
			),
		).toEqual([`persons p: no p.project_id = 'test' among ["p.key = 'k'"]`]);
		expect(
			unkept(plan("SELECT 1 FROM plovent.events e WHERE e.project_id = 'other'")),
		).toHaveLength(1);
		// The wrong row's project, and a scan that leaves it out.
		expect(
			unkept(plan("SELECT 1 FROM plovent.events e JOIN x ON true WHERE x.project_id = 'test'")),
		).toHaveLength(1);
		expect(unkept(plan("SELECT 1 FROM plovent.events WHERE project_id = 'test'", []))).toEqual([
			"events: a scan without project_id, []",
		]);
	});

	it("passes reads kept to the project, aliased or not, nested, unioned, and one of nothing", () => {
		expect(
			unkept(
				plan(`SELECT 1 FROM plovent.events e
    LEFT JOIN (SELECT k FROM plovent.persons WHERE project_id = 'test' GROUP BY k) p ON p.k = e.person_key
    WHERE e.project_id = 'test'
      AND (e.__ingest_ts >= TIMESTAMP '2026-01-01 00:00:00' OR e.event = 'a(b')
      AND CASE WHEN e.event = 'x' OR e.event = 'y' THEN true END
    GROUP BY 1`),
			),
		).toEqual([]);
		expect(
			unkept(
				plan(
					"SELECT a FROM plovent.rollup WHERE project_id = 'test' UNION ALL SELECT a FROM plovent.events WHERE project_id = 'test' AND a = 1",
				),
			),
		).toEqual([]);
		expect(unkept(plan("SELECT 1 FROM plovent.persons WHERE false"))).toEqual([]);
		expect(
			unkept(plan("SELECT 1 FROM plovent.events WHERE project_id = 'o''neil'"), "o'neil"),
		).toEqual([]);
	});
});

describe("every kind of question keeps every read to its project", () => {
	it.each(plans())("%s", (_name, plan) => {
		expect(unkept(plan())).toEqual([]);
	});

	it("as the tally seed does, a trail's and a span's", () => {
		const t = {
			project: "test",
			catalog: DEFAULT_CATALOG,
			dialect: DIALECTS.r2sql,
			lag: 3_600_000,
		};
		const window = { before: WINDOW.to.getTime(), horizon: WINDOW.from.getTime() };
		const page = { after: "p1", limit: 100 };
		const trail = { kind: "trail", event: "a", filters: chrome, first: true, days: "UTC" } as const;
		const span = {
			kind: "span",
			event: null,
			filters: null,
			from: WINDOW.from.getTime(),
			to: null,
		} as const;
		for (const spec of [trail, span]) {
			const sql = tallySeedSql(spec, window, page, t);
			expect(unkept({ sql, reads: [], tables: [], source: "raw" })).toEqual([]);
		}
	});
});

describe.skipIf(!hasDuckDb())("the fixtures every suite answers over", () => {
	const dir = mkdtempSync(join(tmpdir(), "project-"));
	afterAll(() => rmSync(dir, { recursive: true, force: true }));
	const tables = writeFixture(makeFixture(), dir);

	it("hold another project's rows in every table, colliding with the test project's", () => {
		for (const [table, path] of Object.entries(tables)) {
			const rows = duckRows(
				`SELECT project_id, count(*) AS n FROM read_parquet('${path}') GROUP BY 1 ORDER BY 1`,
			);
			// A table the fixture has no rows for: the heatmaps, the distinct ids.
			if (rows.length === 0) continue;
			expect(
				rows.map((row) => row.project_id),
				table,
			).toEqual([OTHER_PROJECT, "test"]);
		}
		// The same events, people and sessions: a read that forgot its project would count them.
		const shared = duckRows(`SELECT count(*) AS n FROM (
			SELECT person_key, session_id, event, timestamp FROM read_parquet('${tables.events}') WHERE project_id = 'test'
			INTERSECT
			SELECT person_key, session_id, event, timestamp FROM read_parquet('${tables.events}') WHERE project_id = '${OTHER_PROJECT}'
		)`);
		expect(Number(shared[0]?.n)).toBeGreaterThan(100);
	});

	it("answer differently for each project, and for none: a question keeps to the one it asks of", async () => {
		const engine = new DuckDbEngine({ tables });
		const fixture = makeFixture();
		const days = {
			from: new Date(fixture.events[0]?.timestamp ?? 0),
			to: new Date(fixture.events[0]?.timestamp ?? 0),
		};
		days.from = new Date(Math.floor(days.from.getTime() / DAY) * DAY);
		days.to = new Date(days.from.getTime() + 20 * DAY);
		const query = trendOf({
			window: days,
			interval: "total",
			series: [
				{ event: null, math: "total" },
				{ event: null, math: "dau" },
			],
		});
		const totals = async (project: string) =>
			(
				await engine.run(
					trendQuery(query, { project, catalog: LOCAL_CATALOG, dialect: "duckdb", source: "raw" }),
				)
			).rows
				.map((row) => [Number(row.series), Number(row.value)])
				.sort((a, b) => (a[0] as number) - (b[0] as number));
		const mine = await totals("test");
		const theirs = await totals(OTHER_PROJECT);
		// The other project's events are the test project's twice over, and its people others.
		expect(theirs[0]?.[1]).toBe(2 * (mine[0]?.[1] as number));
		expect(theirs[1]?.[1]).not.toBe(mine[1]?.[1]);
		// A project with nothing in the tables counts nothing.
		expect((await totals("nobody")).map(([, value]) => value)).toEqual([0, 0]);
	});
});
