/**
 * Retention, through DuckDB, against PostHog's recurring definition worked
 * directly from the made-up events (`questions.fixture.ts`), in several time
 * zones and intervals, and from the rollup where it can answer.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import { DuckDbEngine } from "./duckdb.ts";
import { actionsApart, type FilterNode } from "./filters.ts";
import { actorsPlan } from "./actors.ts";
import { type Made, madeEngine } from "./made.fixture.ts";
import {
	type Fixture,
	FIXTURE_FROM,
	type FixtureEvent,
	makeFixture,
	matches,
	groupKeyOf,
	personOf,
	personsNow,
	type Reading,
	writeFixture,
} from "./questions.fixture.ts";
import {
	type RetentionCohort,
	type RetentionEntity,
	type RetentionQuery,
	readRetention,
	retentionActorRows,
	retentionPeriods,
	retentionQuery,
} from "./retention.ts";
import { Zone } from "./zone.ts";

/** Cohorts for the filters below: by a property now, by what the person did, and by hand. */
const DAY_MS = 86_400_000;
const proCohort = (not_in = false): FilterNode => ({
	type: "cohort",
	not_in,
	plan: {
		conditions: {
			person: { type: "person", key: "plan", operator: "exact", value: ["pro"] },
			negated: false,
		},
	},
});
const buyersCohort = (not_in = false): FilterNode => ({
	type: "cohort",
	not_in,
	plan: {
		conditions: {
			behaviour: {
				kind: "performed",
				event: "purchase",
				window: { from: new Date(FIXTURE_FROM), to: new Date(FIXTURE_FROM + 7 * DAY_MS) },
			},
			negated: false,
		},
	},
});

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

function reference(fixture: Fixture, query: RetentionQuery): RetentionCohort[] {
	const read: Reading = {
		fixture,
		current: query.person_properties === "current",
		now: personsNow(fixture),
	};
	const zone = Zone.of(query.zone);
	const periods = retentionPeriods(query);
	const index = new Map(periods.map((at, i) => [at, i]));
	const starts = new Map<string, Set<number>>();
	const returns = new Map<string, Set<number>>();
	// Who is retained: the person, or the event's group; an event in none is left out.
	const actorOf = (e: FixtureEvent): string | null =>
		query.aggregation ? groupKeyOf(e, query.aggregation) : personOf(fixture, e);
	for (const e of fixture.events) {
		if (e.timestamp < query.window.from.getTime() || e.timestamp >= query.window.to.getTime())
			continue;
		if (!matches(read, query.filters, e)) continue;
		const at = index.get(zone.startOf(e.timestamp, query.interval, query.week_start));
		if (at === undefined) continue;
		const person = actorOf(e);
		if (person === null) continue;
		const is = (entity: RetentionQuery["target"]) =>
			(entity.event === null || e.event === entity.event) && matches(read, entity.filters, e);
		if (is(query.target)) starts.set(person, (starts.get(person) ?? new Set()).add(at));
		if (is(query.returning)) returns.set(person, (returns.get(person) ?? new Set()).add(at));
	}
	if ((query.type ?? "retention_recurring") !== "retention_recurring") {
		// One cohort a person at most: their first target event's, over every
		// event there is that passes the question's filters. The first ever
		// must match the target's own; the first time is the first that does.
		// The target's action is what its event is: the first is the first of it.
		const firstEver = query.type === "retention_first_ever_occurrence";
		const { actions } = actionsApart(query.target.filters);
		const named = fixture.events.filter(
			(e) =>
				(query.target.event === null || e.event === query.target.event) &&
				actorOf(e) !== null &&
				matches(read, actions, e) &&
				matches(read, query.filters, e) &&
				(firstEver || matches(read, query.target.filters, e)),
		);
		const firsts = new Map<string, number>();
		for (const e of named) {
			const person = actorOf(e) as string;
			if (e.timestamp < (firsts.get(person) ?? Number.POSITIVE_INFINITY))
				firsts.set(person, e.timestamp);
		}
		starts.clear();
		for (const [person, first] of firsts) {
			if (first < query.window.from.getTime() || first >= query.window.to.getTime()) continue;
			const matched = named.some(
				(e) =>
					e.timestamp === first && actorOf(e) === person && matches(read, query.target.filters, e),
			);
			if (!matched) continue;
			const at = index.get(zone.startOf(first, query.interval, query.week_start));
			if (at !== undefined) starts.set(person, new Set([at]));
		}
	}
	return periods.map((period, c) => {
		const cohort = [...starts].filter(([, periods]) => periods.has(c)).map(([person]) => person);
		const length = Math.max(0, Math.min(query.total_intervals, periods.length - c));
		return {
			period,
			retained: Array.from({ length }, (_, k) =>
				k === 0 ? cohort.length : cohort.filter((person) => returns.get(person)?.has(c + k)).length,
			),
		};
	});
}

describe.skipIf(!hasDuckDb())("retention, through DuckDB, against the definition", () => {
	let dir = "";
	let engine: DuckDbEngine;
	let fixture: Fixture;

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "retention-"));
		fixture = makeFixture();
		engine = new DuckDbEngine({ tables: writeFixture(fixture, dir) });
	});
	afterAll(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	const retention = (overrides: Partial<RetentionQuery>): RetentionQuery => {
		const zone = Zone.of(overrides.zone ?? "UTC");
		const interval = overrides.interval ?? "day";
		const week_start = overrides.week_start ?? "sunday";
		const from = zone.startOf(Date.parse("2026-10-20T12:00:00Z"), interval, week_start);
		const to = zone.endOf(Date.parse("2026-11-05T12:00:00Z"), interval, week_start);
		return {
			window: { from: new Date(from), to: new Date(to) },
			interval,
			zone: zone.name,
			week_start,
			total_intervals: 8,
			target: { event: "signup" },
			returning: { event: "$pageview" },
			...overrides,
		};
	};

	const same = async (query: RetentionQuery, given = {}) => {
		expect(checkDialect(retentionQuery(query, { project: "test", ...given }).sql)).toEqual([]);
		const plan = retentionQuery(query, {
			project: "test",
			catalog: LOCAL_CATALOG,
			dialect: "duckdb",
			...given,
		});
		const got = readRetention(query, (await engine.run(plan)).rows);
		expect(got).toEqual(reference(fixture, query));
		return { got, plan };
	};

	it("lists who each number counts: as many as the number, for every type, people or groups", async () => {
		const local = { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;
		let checked = 0;
		for (const query of [
			retention({}),
			retention({ type: "retention_first_time" }),
			retention({ type: "retention_first_ever_occurrence", target: { event: null } }),
			retention({ aggregation: "company", target: { event: null }, returning: { event: null } }),
		]) {
			const got = (await same(query, { source: "raw" })).got;
			for (const [cohort, row] of got.entries()) {
				for (const [interval, value] of row.retained.entries()) {
					const rows = retentionActorRows(query, { cohort, interval }, local);
					const actors = (await engine.run(actorsPlan(rows, { limit: 10_000 }, local))).rows;
					expect(actors.length, `${query.type} ${cohort}/${interval}`).toBe(value);
					checked++;
				}
			}
		}
		expect(
			checkDialect(
				actorsPlan(
					retentionActorRows(retention({}), { cohort: 0, interval: 1 }, { project: "test" }),
					{ limit: 10 },
					{ project: "test" },
				).sql,
			),
		).toEqual([]);
		expect(checked).toBeGreaterThan(50);
	});

	it("counts each period's cohort, and who came back in each later one", async () => {
		const { got, plan } = await same(retention({}), { source: "raw" });
		expect(plan.source).toBe("raw");
		expect(got[0]?.retained[0]).toBeGreaterThan(0);
		expect(got.at(-1)?.retained).toHaveLength(1);
	});

	it.each([
		["day", "America/New_York"],
		["week", "Europe/Berlin"],
		["month", "Asia/Kolkata"],
		["hour", "UTC"],
	] as const)("cuts periods by the %s in %s", async (interval, zone) => {
		const query =
			interval === "hour"
				? {
						...retention({ interval }),
						window: {
							from: new Date("2026-11-01T00:00:00Z"),
							to: new Date("2026-11-02T12:00:00Z"),
						},
						target: { event: null },
						returning: { event: null },
					}
				: retention({ interval, zone });
		await same(query, { source: "raw" });
	});

	it("takes any event, and filters", async () => {
		await same(retention({ target: { event: null }, returning: { event: null } }), {
			source: "raw",
		});
		await same(
			retention({
				target: {
					event: "$pageview",
					filters: {
						type: "event",
						key: "$current_url",
						operator: "icontains",
						value: ["pricing"],
					},
				},
				returning: { event: "click" },
				filters: { type: "person", key: "plan", operator: "is_not", value: ["free"] },
			}),
		);
		await same(
			retention({
				filters: { type: "person", key: "plan", operator: "exact", value: ["pro"] },
				person_properties: "current",
			}),
		);
	});

	it("filters by cohorts: the question's, a target's and a return's, and the first-time types'", async () => {
		await same(
			retention({
				target: { event: "$pageview", filters: proCohort() },
				returning: { event: "click", filters: buyersCohort(true) },
				filters: buyersCohort(),
			}),
		);
		for (const type of ["retention_first_ever_occurrence", "retention_first_time"] as const) {
			await same(
				retention({
					type,
					target: { event: "$pageview", filters: proCohort(true) },
					filters: buyersCohort(),
				}),
			);
		}
	});

	it("answers from the rollup exactly as from events, where it can", async () => {
		for (const query of [
			retention({}),
			retention({ interval: "week", target: { event: null }, returning: { event: "click" } }),
			retention({ interval: "month", total_intervals: 3 }),
		]) {
			const { plan } = await same(query);
			expect(plan.source).toBe("rollup");
		}
	});

	it.each([
		["day", "America/New_York"],
		["week", "Europe/Berlin"],
		["month", "Asia/Kolkata"],
	] as const)(
		"answers by the %s in %s from the rollup exactly as from events",
		async (interval, zone) => {
			const query = retention({
				interval,
				zone,
				target: { event: "$pageview" },
				returning: { event: null },
			});
			const { plan } = await same(query);
			expect(plan.source).toBe("rollup");
			expect(plan.sql).toContain("first_ts");
		},
	);

	it.each([
		["retention_first_ever_occurrence", "day", "UTC"],
		["retention_first_time", "day", "UTC"],
		["retention_first_ever_occurrence", "week", "America/New_York"],
		["retention_first_time", "month", "Asia/Kolkata"],
	] as const)(
		"puts each person in one cohort for `%s`, by the %s in %s",
		async (type, interval, zone) => {
			const query = retention({ type, interval, zone, target: { event: "click" } });
			const raw = await same(query, { source: "raw" });
			expect(raw.plan.source).toBe("raw");
			const table = await same(query);
			expect(table.plan.derived?.map((read) => read.table)).toContain("firsts");
			await same(query, { rollup_until: new Date("2026-10-27T13:00:00Z") });
			// Nobody is in two cohorts.
			const people = raw.got.reduce((n, cohort) => n + (cohort.retained[0] ?? 0), 0);
			expect(people).toBeGreaterThan(0);
			expect(people).toBeLessThanOrEqual(70);
		},
	);

	it("takes an action as the target's event, for each type, as PostHog's ActionsNode", async () => {
		const target: RetentionEntity = {
			event: null,
			filters: {
				all: [
					{
						type: "action",
						action: {
							id: 1,
							steps: [
								{ event: "signup" },
								{
									event: "$pageview",
									properties: {
										type: "event",
										key: "$browser",
										operator: "exact",
										value: ["Chrome"],
									},
								},
							],
						},
					},
					{ type: "event", key: "paid", operator: "is_not_set" },
				],
			},
		};
		for (const type of [
			"retention_recurring",
			"retention_first_time",
			"retention_first_ever_occurrence",
		] as const) {
			const { got, plan } = await same(retention({ type, target }));
			// Who are the action's people only the events can say; who returned, the rollup may.
			expect(plan.derived?.map((read) => read.table) ?? [], type).not.toContain("firsts");
			expect(got[0]?.retained[0], type).toBeGreaterThan(0);
		}
	});

	it("retains a group in place of a person, for each type, events in none left out", async () => {
		const industry = { type: "group" as const, group_type: "company", key: "industry" };
		for (const type of [
			"retention_recurring",
			"retention_first_time",
			"retention_first_ever_occurrence",
		] as const) {
			for (const aggregation of ["company", "team"]) {
				// From before the events begin: a group's first falls in its first days.
				const early = {
					from: new Date(FIXTURE_FROM - 4 * 86_400_000),
					to: new Date(FIXTURE_FROM + 12 * 86_400_000),
				};
				const { got } = await same(retention({ type, aggregation, window: early }), {
					source: "raw",
				});
				expect(got[0]?.retained[0], `${type} ${aggregation}`).toBeGreaterThanOrEqual(0);
				expect(
					got.some((cohort) => (cohort.retained[0] ?? 0) > 0),
					`${type} ${aggregation}`,
				).toBe(true);
			}
			await same(
				retention({
					type,
					aggregation: "company",
					filters: { ...industry, operator: "exact", value: ["finance", "technology"] },
					target: { event: "signup" },
				}),
				{ source: "raw" },
			);
		}
	});

	it("takes the first-time types' filters as PostHog does", async () => {
		const target: RetentionEntity = {
			event: "$pageview",
			filters: { type: "event", key: "$browser", operator: "exact", value: ["Chrome"] },
		};
		// The first ever must be a Chrome one; the first time is the first Chrome one.
		const ever = await same(retention({ type: "retention_first_ever_occurrence", target }));
		expect(ever.plan.derived?.map((read) => read.table)).toContain("firsts");
		const time = await same(retention({ type: "retention_first_time", target }));
		// Its cohorts from every event; who returned, from the rollup.
		expect(time.plan.derived?.map((read) => read.table)).toEqual(["rollup"]);
		const persons = (cohorts: RetentionCohort[]) =>
			cohorts.reduce((n, cohort) => n + (cohort.retained[0] ?? 0), 0);
		expect(persons(ever.got)).toBeLessThan(persons(time.got));
		// The question's filters decide which events count at all: every event is read.
		const filtered = await same(
			retention({
				type: "retention_first_ever_occurrence",
				target,
				filters: { type: "person", key: "plan", operator: "is_not", value: ["free"] },
			}),
		);
		expect(filtered.plan.source).toBe("raw");
		await same(
			retention({
				type: "retention_first_time",
				filters: { type: "person", key: "plan", operator: "exact", value: ["pro"] },
				person_properties: "current",
			}),
		);
	});
});

// ---------------------------------------------------------------------------
// PostHog's own group cases (`test_retention_query_runner.py`), event for
// event: `$group_0` as `organization`, `$group_1` as `company`.

describe.skipIf(!hasDuckDb())("groups, as PostHog's retention tests them", () => {
	/** `_date(day, month)`: 05:00 on 2020-06-10 plus that many months and days. */
	const date = (day: number, month = 0) =>
		new Date(Date.UTC(2020, 5 + month, 10 + day, 5)).toISOString();
	/** `_create_groups_and_events`: every event a pageview, person3's in no group. */
	const EVENTS: Made[] = (
		[
			["person1", date(0), { organization: "org:5", company: "company:1" }],
			["person2", date(0), { organization: "org:6" }],
			["person3", date(0), undefined],
			["person1", date(1), { organization: "org:5" }],
			["person2", date(1), { organization: "org:6" }],
			["person1", date(7), { organization: "org:5" }],
			["person2", date(7), { organization: "org:6" }],
			["person1", date(14), { organization: "org:5" }],
			["person1", date(-6, 1), { organization: "org:5", company: "company:1" }],
			["person2", date(-6, 1), { organization: "org:6" }],
			["person2", date(1, 1), { organization: "org:6" }],
			["person1", date(1, 1), { organization: "org:5" }],
			["person2", date(15, 1), { organization: "org:6", company: "company:1" }],
		] as const
	).map(([person, at, groups]) => ({
		person,
		event: "$pageview",
		at,
		...(groups ? { groups: { ...groups } } : {}),
	}));

	it("retains groups in place of people (`test_groups_aggregating`)", async () => {
		const { engine, done } = madeEngine(EVENTS);
		try {
			// `date_to` 2020-07-20, a Monday: seven weeks to the end of its own.
			const ask = async (aggregation: string) => {
				const query: RetentionQuery = {
					window: {
						from: new Date("2020-06-07T00:00:00Z"),
						to: new Date("2020-07-26T00:00:00Z"),
					},
					interval: "week",
					zone: "UTC",
					week_start: "sunday",
					total_intervals: 7,
					target: { event: "$pageview" },
					returning: { event: "$pageview" },
					aggregation,
				};
				const plan = retentionQuery(query, {
					project: "test",
					catalog: LOCAL_CATALOG,
					dialect: "duckdb",
				});
				return readRetention(query, (await engine.run(plan)).rows).map((c) => c.retained);
			};
			expect(await ask("organization")).toEqual([
				[2, 2, 1, 2, 2, 0, 1],
				[2, 1, 2, 2, 0, 1],
				[1, 1, 1, 0, 0],
				[2, 2, 0, 1],
				[2, 0, 1],
				[0, 0],
				[1],
			]);
			expect(await ask("company")).toEqual([
				[1, 0, 0, 1, 0, 0, 1],
				[0, 0, 0, 0, 0, 0],
				[0, 0, 0, 0, 0],
				[1, 0, 0, 1],
				[0, 0, 0],
				[0, 0],
				[1],
			]);
		} finally {
			done();
		}
	});
});
