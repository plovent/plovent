/**
 * The SQL every question writes: that R2 SQL's grammar allows it, that it
 * prunes to its window, and that it reads the tables and arrivals it should.
 * What the SQL *answers* is checked through DuckDB, in `trends.test.ts`,
 * `funnels.test.ts`, `retention.test.ts` and `run.test.ts`.
 */

import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { DEFAULT_CATALOG, LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect, truncate } from "./dialect.ts";
import { type FunnelQuery, funnelQuery } from "./funnels.ts";
import { eventsList, personsList } from "./lists.ts";
import { type RetentionQuery, retentionQuery } from "./retention.ts";
import { aggregateSlice, reconcileEvents, reconcileRollup, rollupStart } from "./rollup.ts";
import { type TrendQuery, trendQuery } from "./trends.ts";
import type { BuildOptions, LateArrivals, QueryPlan } from "./types.ts";
import { unkept } from "./project.fixture.ts";

const WINDOW = { from: new Date("2026-06-01T00:00:00Z"), to: new Date("2026-08-30T00:00:00Z") };

/**
 * `WINDOW` is day-aligned, so the builders would answer much of it from the
 * rollup by default. Tests about the raw SQL say so.
 */
const RAW: BuildOptions = { project: "test", source: "raw" };
const ROLLUP: BuildOptions = { project: "test", source: "rollup", derived: { counts: false } };

const trendOf = (overrides: Partial<TrendQuery> = {}): TrendQuery => ({
	window: WINDOW,
	interval: "day",
	zone: "UTC",
	week_start: "monday",
	series: [{ event: null, math: "total" }],
	...overrides,
});

const funnelOf = (overrides: Partial<FunnelQuery> = {}): FunnelQuery => ({
	window: WINDOW,
	steps: [{ event: "$pageview" }, { event: "signup_started" }],
	conversion_window_s: 14 * 86_400,
	...overrides,
});

const retentionOf = (overrides: Partial<RetentionQuery> = {}): RetentionQuery => ({
	window: WINDOW,
	interval: "day",
	zone: "UTC",
	week_start: "monday",
	total_intervals: 7,
	target: { event: null },
	returning: { event: null },
	...overrides,
});

/**
 * Both sources, because every invariant below — the dialect, the partition
 * predicate, the tables named — has to hold whichever table answers. The
 * shapes the rollup cannot answer read events under either.
 */
/** A window's late arrivals, as the late index would say them: two hours, a week on. */
const LATE: LateArrivals = () => [
	{ from: new Date("2026-09-06T10:00:00Z"), to: new Date("2026-09-06T12:00:00Z") },
];

const PLANS = () =>
	[
		...plansFor("raw", RAW),
		...plansFor("rollup", ROLLUP),
		...plansFor("raw, with late arrivals,", { ...RAW, late: LATE }),
		...plansFor("rollup, with late arrivals,", { ...ROLLUP, late: LATE }),
	] as Array<[string, QueryPlan]>;

function plansFor(label: string, options: BuildOptions): Array<[string, QueryPlan]> {
	return [
		[`${label} trend`, trendQuery(trendOf(), options)],
		[
			`${label} trend of persons`,
			trendQuery(
				trendOf({
					series: [
						{ event: "$pageview", math: "dau" },
						{ event: null, math: "weekly_active" },
						{ event: null, math: "p90_count_per_actor" },
					],
				}),
				options,
			),
		],
		[`${label} trend by the month`, trendQuery(trendOf({ interval: "month" }), options)],
		[`${label} trend in a time zone`, trendQuery(trendOf({ zone: "Europe/Berlin" }), options)],
		[
			`${label} trend broken down and filtered`,
			trendQuery(
				trendOf({
					filters: { type: "person", key: "plan", operator: "exact", value: ["pro"] },
					breakdown: {
						parts: [{ property: { type: "event", key: "$browser" } }],
						limit: 5,
						hide_other: false,
					},
					person_properties: "current",
				}),
				options,
			),
		],
		[
			`${label} trend deduplicated`,
			trendQuery(trendOf({ interval: "week", dedupe: true }), options),
		],
		[`${label} funnel`, funnelQuery(funnelOf(), options)],
		[
			`${label} funnel broken down by a step`,
			funnelQuery(
				funnelOf({
					breakdown: {
						property: { type: "event", key: "$browser" },
						limit: 5,
						attribution: { type: "step", step: 2 },
					},
				}),
				options,
			),
		],
		[`${label} retention by the day`, retentionQuery(retentionOf(), options)],
		[
			`${label} retention by the month`,
			retentionQuery(
				retentionOf({
					interval: "month",
					total_intervals: 3,
					window: { from: new Date("2026-06-01T00:00:00Z"), to: new Date("2026-09-01T00:00:00Z") },
				}),
				options,
			),
		],
		[
			`${label} retention of one event`,
			retentionQuery(retentionOf({ returning: { event: "signup_completed" } }), options),
		],
	];
}

describe("every query", () => {
	it.each(PLANS())("%s stays inside R2 SQL's documented surface", (_name, plan) => {
		expect(checkDialect(plan.sql)).toEqual([]);
	});

	it.each(PLANS())(
		"%s reads the partition key, so it reads the window and not the table",
		(_name, plan) => {
			expect(plan.reads).toContain("__ingest_ts");
			expect(plan.sql).toContain("__ingest_ts >=");
			expect(plan.sql).toContain("__ingest_ts <");
		},
	);

	it.each(PLANS())("%s names the tables it reads whole, and prices each", (_name, plan) => {
		for (const table of plan.tables) {
			expect(plan.sql).toContain(DEFAULT_CATALOG[table as keyof typeof DEFAULT_CATALOG]);
			expect(plan.scans?.some((scan) => scan.table === table && !scan.ingest)).toBe(true);
		}
		// Every scan is of a table the SQL reads.
		for (const scan of plan.scans ?? [])
			expect(plan.sql).toContain(DEFAULT_CATALOG[scan.table as keyof typeof DEFAULT_CATALOG]);
	});

	it.each(PLANS())("%s keeps every read to its project, raw or derived", (_name, plan) => {
		expect(unkept(plan)).toEqual([]);
	});

	it("reads a window's late arrivals beside its lag, on the partition key alone", () => {
		const plan = trendQuery(trendOf(), { ...RAW, lag_ms: 3_600_000, late: LATE });
		expect(plan.sql).toContain(
			"((e.__ingest_ts >= TIMESTAMP '2026-05-31 00:00:00.000' AND e.__ingest_ts < TIMESTAMP '2026-08-30 01:00:00.000')\n" +
				"        OR (e.__ingest_ts >= TIMESTAMP '2026-09-06 09:55:00.000' AND e.__ingest_ts < TIMESTAMP '2026-09-06 12:05:00.000'))",
		);
		expect(plan.scans?.[0]?.late).toEqual([
			{ from: new Date("2026-09-06T09:55:00Z"), to: new Date("2026-09-06T12:05:00Z") },
		]);
		// Asked of the window, and where its lag ends.
		const asked: Array<[number, number, number]> = [];
		trendQuery(trendOf(), {
			...RAW,
			late: (window, after) => {
				asked.push([window.from.getTime(), window.to.getTime(), after]);
				return [];
			},
		});
		// Once for the SQL and once for the estimate: `LateBook` answers both.
		expect([...new Set(asked.map((ask) => ask.join("/")))]).toEqual([
			[WINDOW.from.getTime(), WINDOW.to.getTime(), WINDOW.to.getTime() + 3_600_000].join("/"),
		]);
	});

	it("reads the count table's late arrivals from raw events, after the table's arrivals, in R2 SQL's surface", () => {
		const plan = trendQuery(trendOf(), { project: "test", source: "rollup", late: LATE });
		expect(plan.derived?.map((read) => read.table)).toEqual(["counts"]);
		expect(checkDialect(plan.sql)).toEqual([]);
		expect(plan.sql).toContain(
			"(__ingest_ts >= TIMESTAMP '2026-09-06 09:55:00.000' AND __ingest_ts < TIMESTAMP '2026-09-06 12:05:00.000')",
		);
		const raw = plan.scans?.find((scan) => scan.table === "events");
		expect(raw?.ingest).toEqual({
			from: new Date("2026-09-06T09:55:00Z"),
			to: new Date("2026-09-06T12:05:00Z"),
		});
	});

	it("names the events each scan's predicate reads, and a derived table's own bounds, for the estimate", () => {
		const names = (plan: QueryPlan, table = "events") =>
			(plan.scans ?? []).filter((scan) => scan.table === table).map((scan) => scan.names);
		const trend = (event: string | null, given: BuildOptions = RAW) =>
			trendQuery(trendOf({ series: [{ event, math: "total" }] }), given);
		expect(names(trend("$pageview"))).toEqual([["$pageview"]]);
		// Every event: none named, every file read.
		expect(names(trend(null))).toEqual([undefined]);
		const counted = trend("$pageview", { project: "test", source: "rollup" });
		expect(names(counted, "counts")).toEqual([["$pageview"]]);
		const countsScan = counted.scans?.find((scan) => scan.table === "counts");
		expect(Object.keys(countsScan?.bounds ?? {}).sort()).toEqual(["bucket", "slice"]);
		const rolled = trendQuery(trendOf({ series: [{ event: "$pageview", math: "dau" }] }), ROLLUP);
		expect(names(rolled, "rollup")).toEqual([["$pageview"]]);
		expect(
			Object.keys(rolled.scans?.find((scan) => scan.table === "rollup")?.bounds ?? {}).sort(),
		).toEqual(["day", "slice"]);
		expect(names(funnelQuery(funnelOf(), RAW))).toEqual([["$pageview", "signup_started"]]);
		expect(
			names(
				retentionQuery(retentionOf({ target: { event: "a" }, returning: { event: "b" } }), RAW),
			),
		).toEqual([["a", "b"]]);
		// One entity of every event: none named.
		expect(names(retentionQuery(retentionOf({ target: { event: "a" } }), RAW))).toEqual([
			undefined,
		]);
		expect(
			names(
				eventsList(
					{
						window: WINDOW,
						events: ["x", "y"],
						columns: [{ kind: "column", name: "uuid" }],
						order: "desc",
						limit: 10,
					},
					RAW,
				),
			)[0],
		).toEqual(["x", "y"]);
	});

	it("reads of the rollup only the columns its answer uses, which is all R2 SQL reads of it", () => {
		const columns = (plan: QueryPlan) =>
			plan.scans?.find((scan) => scan.table === "rollup")?.columns ?? [];
		const series = (math: TrendQuery["series"][number]["math"], zone = "UTC") =>
			columns(trendQuery(trendOf({ zone, series: [{ event: null, math }] }), ROLLUP));
		// Measured 2026-10-01: a week's people a day read 895,295 bytes with `events`, 823,002 without.
		expect(series("dau")).not.toContain("events");
		expect(series("weekly_active")).not.toContain("events");
		expect(series("total")).toContain("events");
		expect(series("avg_count_per_actor")).toContain("events");
		// Every event, so nothing tells the rows apart by their name.
		expect(series("dau")).not.toContain("event");
		expect(series("dau", "Asia/Tokyo")).not.toContain("event");
		const retention = (target: string | null, returning: string | null) =>
			columns(
				retentionQuery(
					retentionOf({ target: { event: target }, returning: { event: returning } }),
					ROLLUP,
				),
			);
		expect(retention(null, null)).not.toContain("event");
		expect(retention("a", null)).toContain("event");
		expect(retention(null, "b")).toContain("event");
		// The count table, and the raw events after its split: a quarter's
		// counts add up whatever their event, so its name only to filter on.
		const counted = (event: string | null) =>
			(
				trendQuery(trendOf({ series: [{ event, math: "total" }] }), {
					project: "test",
					source: "rollup",
					rollup_until: new Date("2026-08-29T12:00:00Z"),
				}).scans ?? []
			).map((scan) => [scan.table, scan.columns.includes("event")]);
		expect(counted(null)).toEqual([
			["counts", false],
			["events", false],
		]);
		expect(counted("$pageview")).toEqual([
			["counts", true],
			["events", true],
		]);
	});

	it("reads the overrides from the day before the first arrival its rows carrying a person have", () => {
		const since = (plan: QueryPlan) => {
			const read = new RegExp(
				`FROM ${DEFAULT_CATALOG.person_overrides.replace(".", "\\.")}\\s+WHERE (?:project_id = '[^']*'\\s+AND )?__ingest_ts >= TIMESTAMP '([^']+)'`,
			).exec(plan.sql);
			const scans = (plan.scans ?? []).filter((scan) => scan.table === "person_overrides");
			// The estimate prices what the SQL reads.
			for (const scan of scans) {
				expect(scan.ingest?.from.toISOString().replace("T", " ").replace("Z", "")).toBe(read?.[1]);
			}
			expect(scans.length).toBeGreaterThan(0);
			return read?.[1] ?? null;
		};
		const dau = { series: [{ event: "$pageview", math: "dau" as const }] };
		// The window's arrivals start a lag and 23 hours before it, on 2026-05-31; a day before that.
		expect(since(trendQuery(trendOf(dau), RAW))).toBe("2026-05-30 00:00:00.000");
		// The rollup's, five minutes earlier, for `__ingest_ts`'s skew.
		expect(since(trendQuery(trendOf(dau), ROLLUP))).toBe("2026-05-29 00:00:00.000");
		expect(since(funnelQuery(funnelOf(), RAW))).toBe("2026-05-30 00:00:00.000");
		expect(since(retentionQuery(retentionOf(), RAW))).toBe("2026-05-30 00:00:00.000");
		// Who was active in the week up to the first day reaches six days before it.
		const weekly = { series: [{ event: "$pageview", math: "weekly_active" as const }] };
		expect(since(trendQuery(trendOf(weekly), RAW))).toBe("2026-05-24 00:00:00.000");
		// Every series' rows share one `overrides`: from the first of their arrivals.
		const both = trendOf({ series: [...dau.series, ...weekly.series] });
		expect(since(trendQuery(both, RAW))).toBe("2026-05-24 00:00:00.000");
		const list = { window: WINDOW, columns: [], order: "desc" as const, limit: 10 };
		expect(since(eventsList(list, RAW))).toBe("2026-05-30 00:00:00.000");
		expect(since(personsList({ window: WINDOW, order: "last_seen_at", limit: 10 }, RAW))).toBe(
			"2026-05-30 00:00:00.000",
		);
		// A first time is a person's first ever: every override, all of history read.
		const first = { series: [{ event: "$pageview", math: "first_time_for_user" as const }] };
		const firstEver = retentionOf({ type: "retention_first_time" });
		for (const plan of [trendQuery(trendOf(first), RAW), retentionQuery(firstEver, RAW)]) {
			expect(plan.sql).toContain(
				`FROM ${DEFAULT_CATALOG.person_overrides}\n    WHERE project_id = 'test'\n    GROUP BY from_person_key`,
			);
			expect(
				plan.scans?.filter((scan) => scan.table === "person_overrides").map((scan) => scan.ingest),
			).not.toContain(expect.anything());
		}
	});

	it("widens the partition window for ingestion lag, and not the reported one", () => {
		const plan = trendQuery(trendOf(), { ...RAW, lag_ms: 3_600_000 });
		// Before the window, the lag and the 23 hours an event may be dated ahead of its arrival.
		expect(plan.sql).toContain("e.__ingest_ts >= TIMESTAMP '2026-05-31 00:00:00.000'");
		expect(plan.sql).toContain("e.__ingest_ts < TIMESTAMP '2026-08-30 01:00:00.000'");
		expect(plan.sql).toContain("e.timestamp >= TIMESTAMP '2026-06-01 00:00:00.000'");
		expect(plan.sql).toContain("e.timestamp < TIMESTAMP '2026-08-30 00:00:00.000'");
		expect(plan.scans?.[0]?.ingest).toEqual({
			from: new Date("2026-05-31T00:00:00Z"),
			to: new Date("2026-08-30T01:00:00Z"),
		});
		// Priced as R2 SQL reads it: a file that arrived in the day before holds events dated
		// before the window, and is skipped by their times.
		expect(plan.scans?.[0]?.happened).toEqual({
			from: new Date("2026-06-01T00:00:00Z"),
			to: new Date("2026-08-30T00:00:00Z"),
		});
		for (const built of [funnelQuery(funnelOf(), RAW), retentionQuery(retentionOf(), RAW)]) {
			const scan = built.scans?.find((scan) => scan.table === "events" && scan.ingest);
			expect(scan?.happened?.from.getTime()).toBe(
				scan ? (scan.ingest?.from.getTime() as number) + 24 * 3_600_000 : -1,
			);
		}
	});

	it("rounds the window down to the roll interval, so a repeat is the same SQL", () => {
		const at = Date.parse("2026-09-22T20:13:56.528Z");
		const window = (shift: number) => ({
			from: new Date(at - 7 * 864e5 + shift),
			to: new Date(at + shift),
		});
		for (const build of [
			(w: typeof WINDOW) => trendQuery(trendOf({ window: w }), RAW),
			(w: typeof WINDOW) => funnelQuery(funnelOf({ window: w }), RAW),
			(w: typeof WINDOW) => retentionQuery(retentionOf({ window: w }), RAW),
		]) {
			const plan = build(window(0));
			expect(build(window(4_000)).sql).toBe(plan.sql);
			expect(plan.sql).toContain("timestamp < TIMESTAMP '2026-09-22 20:10:00.000'");
		}
	});

	it("qualifies the tables with the catalog it is given", () => {
		expect(funnelQuery(funnelOf(), RAW).sql).toContain(`FROM ${DEFAULT_CATALOG.events} e`);
		expect(funnelQuery(funnelOf(), { ...RAW, catalog: LOCAL_CATALOG }).sql).toContain(
			"FROM events e",
		);
		expect(DEFAULT_CATALOG.events).toBe("plovent.events");
	});

	it("puts a quote in an event name through, as a quote", () => {
		const plan = trendQuery(trendOf({ series: [{ event: "it's away", math: "total" }] }), RAW);
		expect(plan.sql).toContain("e.event = 'it''s away'");
		expect(checkDialect(plan.sql)).toEqual([]);
		const rolled = trendQuery(trendOf({ series: [{ event: "it's away", math: "total" }] }), ROLLUP);
		expect(rolled.sql).toContain("event IN ('it''s away')");
	});
});

describe("what a question reads", () => {
	it("counts events without a person, and pays for event_id only to deduplicate", () => {
		const plain = trendQuery(trendOf(), RAW);
		expect(plain.reads).not.toContain("event_id");
		expect(plain.reads).not.toContain("person_key");
		const deduped = trendQuery(trendOf({ dedupe: true }), RAW);
		// Each event id once, as many as it stands for.
		expect(deduped.sql).toContain("e.event_id AS id");
		expect(deduped.sql).toContain("min(w) AS w");
		expect(deduped.reads).toContain("event_id");
	});

	it("reads a funnel's persons by key, never event_id", () => {
		// `person_key`, not `person_id`: the funnel groups by the person and never
		// needs the UUID itself, and the key is half the bytes.
		expect(funnelQuery(funnelOf(), RAW).reads).toEqual([
			"project_id",
			"person_key",
			"timestamp",
			"event",
			"__ingest_ts",
			// How many people each event's stands for (`common.ts`'s `weight`).
			"sample_interval",
		]);
	});

	it("refuses a funnel of one step", () => {
		expect(() => funnelQuery(funnelOf({ steps: [{ event: "only" }] }), RAW)).toThrow(
			"at least two steps",
		);
	});

	it("reads retention's event column only when it names an event", () => {
		expect(retentionQuery(retentionOf(), RAW).reads).not.toContain("event");
		expect(retentionQuery(retentionOf({ target: { event: "signup" } }), RAW).reads).toContain(
			"event",
		);
	});

	it("counts months as calendar months, not as a number of seconds", () => {
		const sql = retentionQuery(
			retentionOf({
				interval: "month",
				window: { from: new Date("2026-06-01T00:00:00Z"), to: new Date("2026-09-01T00:00:00Z") },
			}),
			RAW,
		).sql;
		expect(sql).toContain("date_part('year', e.timestamp) * 12 + date_part('month', e.timestamp)");
		expect(sql).not.toContain("/ 0");
	});

	it("joins people as they are now only for a person property it reads", () => {
		const filtered = trendQuery(
			trendOf({
				filters: { type: "person", key: "plan", operator: "exact", value: ["pro"] },
				person_properties: "current",
			}),
			RAW,
		);
		// The overrides from a day before the window's arrivals, and people as they are now, whole.
		expect(filtered.tables).toEqual(["persons"]);
		// Each person's latest version, the erased and merged away left out.
		expect(filtered.sql).toContain("first_value(is_deleted ORDER BY version DESC) AS is_deleted");
		expect(filtered.sql).toContain("WHERE is_deleted = false");
		const unfiltered = trendQuery(trendOf({ person_properties: "current" }), RAW);
		expect(unfiltered.tables).toEqual([]);
	});
});

describe("weeks", () => {
	it("start on Monday when asked, as date_trunc starts them", () => {
		expect(trendQuery(trendOf({ interval: "week" }), RAW).sql).toContain(
			"date_trunc('week', e.timestamp)",
		);
	});

	it("start on Sunday when asked, from either table", () => {
		const sunday = trendOf({ interval: "week", week_start: "sunday" });
		expect(trendQuery(sunday, RAW).sql).toContain(
			"date_trunc('week', e.timestamp + INTERVAL '1 day') - INTERVAL '1 day'",
		);
		expect(trendQuery(sunday, ROLLUP).sql).toContain(
			"date_trunc('week', r.day + INTERVAL '1 day') - INTERVAL '1 day'",
		);
		// Only weeks have a first day; the others are left alone.
		expect(trendQuery(trendOf({ week_start: "sunday" }), RAW).sql).toContain(
			"date_trunc('day', e.timestamp)",
		);
		expect(checkDialect(trendQuery(sunday, RAW).sql)).toEqual([]);
	});

	it.skipIf(!hasDuckDb())(
		"put a Wednesday, a Sunday and a Saturday in the Sunday weeks they belong to",
		() => {
			const at = (ts: string) => truncate("week", `TIMESTAMP '${ts}'`, "sunday");
			const out = execFileSync(
				"duckdb",
				[
					"-json",
					"-c",
					`SELECT ${at("2026-09-23 10:00:00")} AS wed, ${at("2026-09-20 10:00:00")} AS sun, ${at("2026-09-19 23:00:00")} AS sat`,
				],
				{ encoding: "utf8" },
			);
			expect(JSON.parse(out)).toEqual([
				{ wed: "2026-09-20 00:00:00", sun: "2026-09-20 00:00:00", sat: "2026-09-13 00:00:00" },
			]);
		},
	);
});

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

describe("the default catalog", () => {
	it("names the tables provisioning actually creates", async () => {
		// `infra/provision.sh` generates its sinks from the same constants, so
		// these two agreeing is what makes a deployed query resolve. They did
		// not agree once: the catalog said `default.` and provisioning made
		// `plovent.`, and every query on a real deployment 404'd.
		const schema = await import("@plovent/schema");
		expect(DEFAULT_CATALOG.events).toBe(`${schema.EVENTS_NAMESPACE}.${schema.EVENTS_TABLE}`);
		expect(DEFAULT_CATALOG.rollup).toBe(`${schema.EVENTS_NAMESPACE}.${schema.ROLLUP_TABLE}`);
		expect(DEFAULT_CATALOG.persons).toBe(`${schema.EVENTS_NAMESPACE}.${schema.PERSONS_TABLE}`);
		expect(DEFAULT_CATALOG.person_overrides).toBe(
			`${schema.EVENTS_NAMESPACE}.${schema.PERSON_OVERRIDES_TABLE}`,
		);
		expect(DEFAULT_CATALOG.groups).toBe(`${schema.EVENTS_NAMESPACE}.${schema.GROUPS_TABLE}`);
		expect(DEFAULT_CATALOG.counts).toBe(`${schema.EVENTS_NAMESPACE}.${schema.COUNTS_TABLE}`);
	});

	it("qualifies every table, since R2 SQL needs a namespace", () => {
		for (const name of Object.values(DEFAULT_CATALOG))
			expect(name).toMatch(/^[a-z_]+\.[a-z0-9_]+$/);
	});
});

describe("the rollup's readers ask for the raw query's arrivals", () => {
	// A raw query over a window reads the events that arrived within an hour
	// after it, and before it within the hour and the 23 an event may be dated
	// ahead of its arrival, because that is what its partition predicate lets
	// through. A rollup reader asking for anything else would not be answering
	// the same question.
	it.each([
		["trend", trendQuery(trendOf(), ROLLUP)],
		["trend of persons", trendQuery(trendOf({ series: [{ event: null, math: "dau" }] }), ROLLUP)],
		["retention", retentionQuery(retentionOf(), ROLLUP)],
	])("%s", (_name, plan) => {
		expect(plan.source).toBe("rollup");
		expect(plan.sql).toContain("slice >= TIMESTAMP '2026-05-31 00:00:00.000'");
		expect(plan.sql).toContain("slice < TIMESTAMP '2026-08-30 01:00:00.000'");
		expect(plan.reads).toContain("slice");
		// And prunes wide enough on the write side to find a row written late.
		expect(plan.sql).toContain("__ingest_ts < TIMESTAMP '2026-09-01 00:00:00.000'");
	});

	it("follows the raw query's lag when it is changed", () => {
		const plan = trendQuery(trendOf(), { ...ROLLUP, lag_ms: 2 * 3_600_000 });
		expect(plan.sql).toContain("slice >= TIMESTAMP '2026-05-30 23:00:00.000'");
	});
});

describe("the queries that build and check the rollup", () => {
	const ARRIVALS = {
		from: new Date("2026-09-21T19:00:00Z"),
		to: new Date("2026-09-22T19:00:00Z"),
	};

	it.each([
		["the backfill's aggregate", aggregateSlice(ARRIVALS)],
		["reconciliation's events side", reconcileEvents(ARRIVALS)],
		["reconciliation's rollup side", reconcileRollup(ARRIVALS)],
		["where reconciliation starts", rollupStart()],
	])("%s stays inside R2 SQL's documented surface", (_name, plan) => {
		expect(checkDialect(plan.sql)).toEqual([]);
	});

	it("groups the backfill by the hour its events arrived in", () => {
		const sql = aggregateSlice(ARRIVALS).sql;
		expect(sql).toContain("date_trunc('hour', ingested_at) AS arrived");
		expect(sql).toContain("GROUP BY 1, 2, 3, 4, 5");
	});

	it("cuts both sides of reconciliation on the clock they share", () => {
		// `ingested_at` for events and `slice` for rows: the same instant for a
		// request. `__ingest_ts`, another host's clock, only prunes.
		const events = reconcileEvents(ARRIVALS).sql;
		expect(events).toContain("ingested_at >= TIMESTAMP '2026-09-21 19:00:00.000'");
		expect(events).toContain("ingested_at < TIMESTAMP '2026-09-22 19:00:00.000'");
		expect(events).toContain("__ingest_ts >= TIMESTAMP '2026-09-21 18:55:00.000'");

		const rollup = reconcileRollup(ARRIVALS).sql;
		expect(rollup).toContain("slice >= TIMESTAMP '2026-09-21 19:00:00.000'");
		expect(rollup).toContain("slice < TIMESTAMP '2026-09-22 19:00:00.000'");
	});

	it("counts a row only if every reader could find it", () => {
		// Written more than the rollup's lag after the range began, a backfilled
		// row is past what some reader prunes to; counting it would vouch for
		// rows those readers cannot see.
		expect(reconcileRollup(ARRIVALS).sql).toContain(
			"__ingest_ts < TIMESTAMP '2026-09-23 19:00:00.000'",
		);
	});
});

describe("the rollup up to an hour, raw events after it", () => {
	const until = new Date("2026-07-15T13:00:00Z");
	const split = { ...ROLLUP, rollup_until: until };

	it.each([
		["trend", trendQuery(trendOf(), split)],
		["trend of persons", trendQuery(trendOf({ series: [{ event: "a", math: "dau" }] }), split)],
		["retention", retentionQuery(retentionOf({ returning: { event: "a" } }), split)],
	])("%s stays inside R2 SQL's documented surface, and splits on one clock", (_name, plan) => {
		expect(checkDialect(plan.sql)).toEqual([]);
		expect(plan.sql).toContain("UNION ALL");
		expect(plan.sql).toContain("slice < TIMESTAMP '2026-07-15 13:00:00.000'");
		expect(plan.sql).toContain("ingested_at >= TIMESTAMP '2026-07-15 13:00:00.000'");
		// The raw tail is priced as a read of the events table.
		expect(plan.scans?.some((scan) => scan.table === "events")).toBe(true);
	});

	it("reads the rollup alone when the split is past the window's arrivals", () => {
		const late = trendQuery(trendOf(), {
			...ROLLUP,
			rollup_until: new Date("2026-12-01T00:00:00Z"),
		});
		expect(late.sql).not.toContain("UNION ALL");
	});

	it("refuses a split inside an hour, where a backfilled row would be counted twice", () => {
		expect(() =>
			trendQuery(trendOf(), { ...ROLLUP, rollup_until: new Date("2026-07-15T13:30:00Z") }),
		).toThrow("hour");
	});
});
