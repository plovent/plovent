/**
 * An opportunity's evidence by page (API.md §5.56): each page's friction
 * (rage and dead clicks by element, exceptions by issue) and how its
 * sessions came. Its SQL as Basin SQL takes it, run in DataFusion, its
 * engine, and in DuckDB, with the same answers; an exception's properties
 * over Basin SQL's 2,000-byte JSON cap read past it, as both engines here
 * refuse a JSON function over it.
 */

import { afterAll, describe, expect, it } from "vitest";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import { comparable, datafusionWith, hasDuckDb, hasUv } from "./engines.fixture.ts";
import { type Made, madeEngine, madeFusionTables, sessionId } from "./made.fixture.ts";
import {
	pageChannelsQuery,
	pageFrictionQuery,
	pagePath,
	readPageChannels,
	readPageFriction,
} from "./opportunities.ts";
import { unkept } from "./project.fixture.ts";
import type { BuildOptions, QueryPlan } from "./types.ts";

type FusionTables = ReturnType<typeof madeFusionTables>;

const S1 = sessionId(1, "2020-01-10");
const S2 = sessionId(2, "2020-01-10");
const S3 = sessionId(3, "2020-01-10");
const S4 = sessionId(4, "2020-01-10");

const BUY =
	'button.cta:nth-child="1"nth-of-type="1"text="Buy now"attr__class="cta";form:nth-child="1"';
const PRICE = 'span.price:nth-child="2"nth-of-type="1"text="$49"';

const page = (path: string, extra: Record<string, unknown> = {}) => ({
	$pathname: path,
	$host: "shop.test",
	$current_url: `https://shop.test${path}`,
	...extra,
});

const view = (person: string, at: string, session: string, path: string, extra = {}): Made => ({
	person,
	event: "$pageview",
	at,
	session,
	properties: page(path, extra),
});

const click = (
	person: string,
	event: "$rageclick" | "$dead_click",
	at: string,
	session: string,
	path: string,
	chain: string,
	id?: string,
): Made => ({
	person,
	event,
	at,
	session,
	properties: page(path),
	elements_chain: chain,
	...(id ? { id } : {}),
});

/** An exception as posthog-js sends one: its list of frames far over the 2,000-byte cap. */
const exception = (
	person: string,
	at: string,
	session: string,
	path: string,
	issue: string,
): Made => ({
	person,
	event: "$exception",
	at,
	session,
	properties: {
		$exception_list: [
			{
				type: "TypeError",
				value: "x is undefined",
				stacktrace: {
					frames: Array.from({ length: 30 }, (_, i) => ({
						filename: `https://shop.test/assets/app-${i}.js`,
						function: `handler${i}`,
						lineno: i,
						colno: i * 3,
					})),
				},
			},
		],
		...page(path),
		$exception_issue_id: issue,
	},
});

const EVENTS: Made[] = [
	// S1 came from a Google ad, its campaign and ad group tagged.
	view("u1", "2020-01-10 09:00:00", S1, "/", {
		utm_source: "google",
		utm_medium: "cpc",
		utm_campaign: "spring",
		utm_content: "ad-a",
		$referring_domain: "www.google.com",
	}),
	view("u1", "2020-01-10 09:01:00", S1, "/pricing/"),
	click("u1", "$rageclick", "2020-01-10 09:01:10", S1, "/pricing", BUY, "r1"),
	// The same event stored twice counts once.
	click("u1", "$rageclick", "2020-01-10 09:01:10", S1, "/pricing", BUY, "r1"),
	click("u1", "$rageclick", "2020-01-10 09:01:20", S1, "/pricing", BUY),
	click("u1", "$dead_click", "2020-01-10 09:01:30", S1, "/pricing", PRICE),
	exception("u1", "2020-01-10 09:01:40", S1, "/pricing", "issue-1"),
	// S2 came straight to /pricing, from no one.
	view("u2", "2020-01-10 10:00:00", S2, "/pricing"),
	click("u2", "$rageclick", "2020-01-10 10:00:10", S2, "/pricing", BUY),
	click("u2", "$rageclick", "2020-01-10 10:00:20", S2, "/pricing", PRICE),
	exception("u2", "2020-01-10 10:00:30", S2, "/pricing", "issue-1"),
	exception("u2", "2020-01-10 10:00:40", S2, "/pricing", "issue-2"),
	// S3, a visitor kept one in four: it stands for four of each.
	{
		...view("u3", "2020-01-10 11:00:00", S3, "/pricing", {
			$referring_domain: "news.ycombinator.com",
		}),
		sample_interval: 4,
	},
	{ ...click("u3", "$rageclick", "2020-01-10 11:00:10", S3, "/pricing", BUY), sample_interval: 4 },
	// S4 is elsewhere, and outside the window.
	view("u4", "2020-01-09 11:00:00", S4, "/pricing"),
	click("u4", "$rageclick", "2020-01-09 11:00:10", S4, "/pricing", BUY),
	view("u5", "2020-01-10 12:00:00", sessionId(5, "2020-01-10"), "/about"),
];

const WINDOW = { from: new Date("2020-01-10T00:00:00Z"), to: new Date("2020-01-11T00:00:00Z") };

function plans(given: BuildOptions): Array<[string, QueryPlan]> {
	return [
		["friction, every page", pageFrictionQuery({ window: WINDOW, per_page: 5 }, given)],
		[
			"friction, a page and one item a signal",
			pageFrictionQuery({ window: WINDOW, per_page: 1, paths: ["/pricing/"] }, given),
		],
		[
			"friction, test accounts left out",
			pageFrictionQuery(
				{
					window: WINDOW,
					per_page: 5,
					filters: { type: "person", key: "email", operator: "is_not_set" },
				},
				given,
			),
		],
		["channels", pageChannelsQuery({ window: WINDOW, per_page: 5, paths: ["/pricing"] }, given)],
	];
}

describe("an opportunity's evidence SQL, as Basin SQL takes it", () => {
	for (const [name, plan] of plans({ project: "test", dialect: "r2sql" })) {
		it(name, () => {
			expect(checkDialect(plan.sql)).toEqual([]);
			expect(unkept(plan)).toEqual([]);
		});
	}
	it("reads no page it was not asked for: none asked, none read", () => {
		const plan = pageFrictionQuery({ window: WINDOW, per_page: 1, paths: [] }, { project: "test" });
		expect(plan.sql).toContain("FALSE");
	});
});

describe("a page's path as compared", () => {
	it("is its trailing slashes, query and fragment aside, the root itself", () => {
		expect(pagePath("/pricing/")).toBe("/pricing");
		expect(pagePath("/pricing//")).toBe("/pricing");
		expect(pagePath("/pricing?plan=pro#top")).toBe("/pricing");
		expect(pagePath("/")).toBe("/");
		expect(pagePath("")).toBe("/");
	});
});

describe.skipIf(!hasDuckDb())("each page's friction and channels, in DuckDB", () => {
	const { engine, done } = madeEngine(EVENTS);
	afterAll(done);
	const given = { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;

	it("counts each page's rage and dead clicks by element, and exceptions by issue, past the JSON cap", async () => {
		expect(JSON.stringify(EVENTS[6]?.properties).length).toBeGreaterThan(2000);
		const rows = (
			await engine.run(
				pageFrictionQuery({ window: WINDOW, per_page: 5, paths: ["/pricing"] }, given),
			)
		).rows;
		const read = readPageFriction(rows);
		expect(read).toEqual([
			{
				path: "/pricing",
				signal: "deadclick",
				events: 1,
				sessions: 1,
				items: [{ item: PRICE, events: 1, sessions: 1 }],
			},
			{
				path: "/pricing",
				signal: "exception",
				events: 3,
				sessions: 2,
				items: [
					{ item: "issue-1", events: 2, sessions: 2 },
					{ item: "issue-2", events: 1, sessions: 1 },
				],
			},
			{
				path: "/pricing",
				signal: "rageclick",
				// S1's two (one stored twice), S2's one, and S3's standing for four.
				events: 8,
				sessions: 6,
				items: [
					{ item: BUY, events: 7, sessions: 6 },
					{ item: PRICE, events: 1, sessions: 1 },
				],
			},
		]);
	});

	it("keeps the most frequent items a page, its totals whole", async () => {
		const rows = (
			await engine.run(
				pageFrictionQuery({ window: WINDOW, per_page: 1, paths: ["/pricing/"] }, given),
			)
		).rows;
		const rage = readPageFriction(rows).find((one) => one.signal === "rageclick");
		expect(rage).toEqual({
			path: "/pricing",
			signal: "rageclick",
			events: 8,
			sessions: 6,
			items: [{ item: BUY, events: 7, sessions: 6 }],
		});
	});

	it("reads only the pages asked", async () => {
		const rows = (
			await engine.run(pageFrictionQuery({ window: WINDOW, per_page: 5, paths: ["/about"] }, given))
		).rows;
		expect(rows).toEqual([]);
	});

	it("counts a page's sessions by how they came, the ad's campaign and content with them", async () => {
		const rows = (
			await engine.run(
				pageChannelsQuery({ window: WINDOW, per_page: 5, paths: ["/pricing"] }, given),
			)
		).rows;
		expect(readPageChannels(rows)).toEqual([
			{
				path: "/pricing",
				sessions: 6,
				mix: [
					// Hacker News is a social site in PostHog's table.
					{ channel: "Organic Social", source: null, campaign: null, content: null, sessions: 4 },
					{
						channel: "Paid Search",
						source: "google",
						campaign: "spring",
						content: "ad-a",
						sessions: 1,
					},
					// No referrer sent at all: PostHog's `Unknown`, where `$direct` would be `Direct`.
					{ channel: "Unknown", source: null, campaign: null, content: null, sessions: 1 },
				],
			},
		]);
	});
});

describe.skipIf(!hasDuckDb() || !hasUv())("an opportunity's evidence, in both engines", () => {
	const { engine, done } = madeEngine(EVENTS);
	afterAll(done);
	const local = { project: "test", catalog: LOCAL_CATALOG } as const;
	const duckPlans = plans({ ...local, dialect: "duckdb" });
	const fusionPlans = plans({ ...local, dialect: "r2sql" });
	const made: FusionTables = madeFusionTables(EVENTS);
	const events = made.events as NonNullable<FusionTables["events"]>;
	// The chains clicks carry, in their own column, as ingest writes them.
	const tables: FusionTables = {
		...made,
		events: {
			columns: { ...events.columns, elements_chain: "string" },
			rows: events.rows.map((row, i) => ({
				...row,
				elements_chain: EVENTS[i]?.elements_chain ?? null,
			})),
		},
	};
	for (const [i, [name, plan]] of duckPlans.entries()) {
		it(name, async () => {
			const duck = comparable((await engine.run(plan)).rows);
			const fusion = comparable(
				datafusionWith((fusionPlans[i] as [string, QueryPlan])[1].sql, tables),
			);
			expect(duck.length, "rows").toBeGreaterThan(0);
			expect(fusion).toEqual(duck);
		});
	}
});
