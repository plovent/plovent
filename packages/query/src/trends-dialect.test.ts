/**
 * The events a trend's actors are counted at (`include_recordings`),
 * gathered by the actors' page as it counts them, as Basin SQL takes it, and
 * run in DataFusion, its engine, over the rows DuckDB answers from, with the
 * same answers: a count, a count broken down,
 * the active maths, a first time and a group's. Who each cell counts, and
 * its events, against the definitions, are `trends.test.ts`'s.
 */

import { afterAll, describe, expect, it } from "vitest";
import { actorsPlan, matchedEvents } from "./actors.ts";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import {
	comparable,
	datafusionWith,
	type FusionTable,
	hasDuckDb,
	hasUv,
	projectTable,
} from "./engines.fixture.ts";
import { type Made, madeEngine, madeFusionTables } from "./made.fixture.ts";
import { unkept } from "./project.fixture.ts";
import { type TrendCell, type TrendQuery, trendActorRows } from "./trends.ts";
import type { BuildOptions } from "./types.ts";

const did = (
	person: string,
	event: string,
	at: string,
	session: string | null,
	properties: Record<string, unknown> = {},
	id?: string,
): Made => ({
	person,
	event,
	at,
	session,
	properties: {
		...properties,
		...(session === null ? {} : { $session_id: session, $window_id: `w-${session}` }),
	},
	...(id ? { id } : {}),
});

/** Views in sessions and out of them, on several days, a copy stored twice, in two groups. */
const EVENTS: Made[] = [
	did("p1", "$pageview", "2020-01-01 10:00", "s1", { $browser: "Chrome" }),
	did("p1", "$pageview", "2020-01-01 10:05", "s1", { $browser: "Chrome" }),
	did("p1", "$pageview", "2020-01-02 09:00", null, { $browser: "Chrome" }),
	did("p1", "$pageview", "2020-01-03 09:00", "s2", { $browser: "Firefox" }),
	did("p2", "$pageview", "2020-01-01 12:00", "s3", { $browser: "Safari" }),
	did("p2", "$pageview", "2020-01-01 12:00", "s3", { $browser: "Safari" }, "copied"),
	did("p2", "$pageview", "2020-01-01 12:00", "s3", { $browser: "Safari" }, "copied"),
	did("p2", "$pageleave", "2020-01-01 12:30", "s3"),
	did("p3", "$pageview", "2020-01-02 08:00", "s4", { $browser: "Safari" }),
	did("p3", "$pageview", "2020-01-04 08:00", "s5", { $browser: "Safari" }),
	did("p4", "$pageview", "2020-01-04 18:00", "", { $browser: "Chrome" }),
].map((made) =>
	made.person === "p1" || made.person === "p2"
		? { ...made, groups: { company: made.person === "p1" ? "acme" : "globex" } }
		: made,
);

const trend = (overrides: Partial<TrendQuery>): TrendQuery => ({
	window: { from: new Date("2020-01-01T00:00:00Z"), to: new Date("2020-01-05T00:00:00Z") },
	interval: "day",
	zone: "UTC",
	week_start: "sunday",
	series: [{ event: "$pageview", math: "total" }],
	...overrides,
});

const BROWSER = {
	parts: [{ property: { type: "event" as const, key: "$browser" } }],
	limit: 2,
	hide_other: false,
};

const CELLS: Array<[string, TrendQuery, TrendCell]> = [
	["a count's day", trend({}), { series: 0, period: 0 }],
	["a count over the window", trend({ interval: "total" }), { series: 0 }],
	[
		"a count's line of a breakdown",
		trend({ breakdown: BROWSER }),
		{ series: 0, period: 0, kind: 0, bucket: "Safari" },
	],
	["a count's other line", trend({ breakdown: BROWSER }), { series: 0, period: 2, kind: 2 }],
	["dau's day", trend({ series: [{ event: "$pageview", math: "dau" }] }), { series: 0, period: 1 }],
	[
		"weekly actives' day",
		trend({ series: [{ event: null, math: "weekly_active" }] }),
		{ series: 0, period: 3 },
	],
	[
		"first times' day",
		trend({ series: [{ event: "$pageview", math: "first_time_for_user" }] }),
		{ series: 0, period: 0 },
	],
	[
		"first times broken down",
		trend({ series: [{ event: "$pageview", math: "first_time_for_user" }], breakdown: BROWSER }),
		{ series: 0, period: 1, kind: 0, bucket: "Safari" },
	],
	[
		"a group's dau",
		trend({ series: [{ event: "$pageview", math: "dau", group: "company" }] }),
		{ series: 0, period: 0 },
	],
];

/** A page of a cell's actors, each with its matched events, gathered in the one query. */
const page = (query: TrendQuery, cell: TrendCell, options: BuildOptions) =>
	actorsPlan(trendActorRows(query, { ...cell, matched: true }, options), { limit: 100 }, options);

/** The persons table, as DataFusion takes it: the people the events name. */
const PERSONS: FusionTable = projectTable({
	columns: {
		id: "string",
		key: "string",
		created_at: "timestamp",
		properties: "string",
		is_identified: "bool",
		is_deleted: "bool",
		version: "int",
	},
	rows: ["p1", "p2", "p3", "p4"].map((key) => ({
		id: `id-${key}`,
		key,
		created_at: "2019-12-01 00:00:00",
		properties: "{}",
		is_identified: true,
		is_deleted: false,
		version: 1,
	})),
});

describe("a trend's matched events, as Basin SQL takes them", () => {
	for (const [name, query, cell] of CELLS) {
		it(name, () => {
			const options = { project: "test", dialect: "r2sql" } as const;
			const plan = page(query, cell, options);
			expect(checkDialect(plan.sql)).toEqual([]);
			// Gathered as the actors are counted: no window function more than the
			// page without them, and the events read as often.
			const plain = actorsPlan(trendActorRows(query, cell, options), { limit: 100 }, options);
			const windows = (sql: string) => sql.match(/\bOVER\s*\(/gi)?.length ?? 0;
			expect(windows(plan.sql)).toBe(windows(plain.sql));
			const reads = (scans: typeof plan.scans) =>
				scans?.filter((scan) => scan.table === "events").length;
			expect(reads(plan.scans)).toBe(reads(plain.scans));
			// And keeps every read to its project, as the tables hold every project's.
			expect(unkept(plan)).toEqual([]);
		});
	}
});

describe.skipIf(!hasDuckDb() || !hasUv())("a trend's matched events, in both engines", () => {
	const { engine, done } = madeEngine(EVENTS);
	afterAll(done);
	const tables = { ...madeFusionTables(EVENTS), persons: PERSONS };
	const options = (dialect: "duckdb" | "r2sql"): BuildOptions => ({
		project: "test",
		catalog: LOCAL_CATALOG,
		dialect,
	});
	// Who is listed, how many events, and which: the person's own columns are the tables'.
	const listed = (rows: Array<Record<string, unknown>>) =>
		comparable(
			rows.map((row) => ({
				actor: row.actor,
				events: row.events,
				matched_events: row.matched_events ?? null,
				listed: matchedEvents(row),
			})),
		);

	for (const [name, query, cell] of CELLS) {
		it(name, async () => {
			const duck = listed((await engine.run(page(query, cell, options("duckdb")))).rows);
			const fusion = listed(datafusionWith(page(query, cell, options("r2sql")).sql, tables));
			expect(duck.length, "rows").toBeGreaterThan(0);
			expect(duck.some((row) => (row.listed as unknown[]).length > 0)).toBe(true);
			expect(fusion).toEqual(duck);
		});
	}
});
