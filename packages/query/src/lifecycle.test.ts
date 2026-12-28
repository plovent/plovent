/**
 * Lifecycle, through DuckDB: PostHog's own cases, ported from
 * `products/product_analytics/backend/hogql_queries/lifecycle/test/test_lifecycle_query_runner.py`
 * (MIT, (c) PostHog Inc.) at 6e7cc9fffbd5e1ec4e3aa947adea9de46aa962c2, and
 * the definition worked directly from the made-up events
 * (`questions.fixture.ts`), in several zones and intervals.
 *
 * PostHog's ranges end on an instant whose period is included whole; a
 * window here is half open, so where PostHog's ends on a midnight, the
 * window ends a few minutes past it, on that period.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import { DuckDbEngine } from "./duckdb.ts";
import { actorsPlan } from "./actors.ts";
import {
	LIFECYCLE_STATUSES,
	type LifecycleQuery,
	type LifecycleStatus,
	lifecyclePeriods,
	lifecycleQuery,
	lifecycleWindow,
	readLifecycle,
	lifecycleActorRows,
} from "./lifecycle.ts";
import {
	type Fixture,
	type FixtureEvent,
	makeFixture,
	matches,
	groupKeyOf,
	personOf,
	personsNow,
	type Reading,
	writeFixture,
} from "./questions.fixture.ts";
import { Zone } from "./zone.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const dirs: string[] = [];
afterAll(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function engineFor(fixture: Fixture): DuckDbEngine {
	const dir = mkdtempSync(join(tmpdir(), "lifecycle-"));
	dirs.push(dir);
	return new DuckDbEngine({ tables: writeFixture(fixture, dir) });
}

async function ask(engine: DuckDbEngine, query: LifecycleQuery) {
	expect(checkDialect(lifecycleQuery(query, { project: "test" }).sql)).toEqual([]);
	const plan = lifecycleQuery(query, {
		project: "test",
		catalog: LOCAL_CATALOG,
		dialect: "duckdb",
	});
	return readLifecycle(query, (await engine.run(plan)).rows);
}

// ---------------------------------------------------------------------------
// PostHog's cases.

/**
 * PostHog's `_create_events`: each person created at their first event, as
 * its test travels to it, and their events; `personless` ones of no person.
 */
function posthogFixture(
	data: Array<[string, string[]]>,
	event = "$pageview",
	more: Array<{ person: string; event: string; at: string; personless?: boolean }> = [],
): Fixture {
	const events: FixtureEvent[] = [];
	const add = (person: string, name: string, at: string, personless = false) =>
		events.push({
			event_id: `e${events.length}`,
			event: name,
			timestamp: Date.parse(at),
			person_key: person,
			session_id: null,
			url: null,
			browser: null,
			properties: personless ? { $process_person_profile: false } : {},
			person_properties: {},
			...(personless ? { person_mode: "propertyless" as const } : {}),
		});
	for (const [person, times] of data) for (const at of times) add(person, event, at);
	for (const extra of more) add(extra.person, extra.event, extra.at, extra.personless);
	const created = new Map<string, number>();
	for (const e of events) {
		if (e.person_mode === "propertyless") continue;
		created.set(e.person_key, Math.min(created.get(e.person_key) ?? Infinity, e.timestamp));
	}
	return {
		events,
		overrides: new Map(),
		overrideRows: [],
		persons: [...created].map(([key, at]) => ({
			id: key,
			key,
			version: 0,
			properties: { name: key },
			is_deleted: false,
			created_at: at,
			is_identified: true,
			last_seen_at: null,
		})),
	};
}

/** PostHog's `_create_test_events` and `test_lifecycle_trend`'s data. */
const TEST_DATA: Array<[string, string[]]> = [
	[
		"p1",
		[
			"2020-01-11T12:00:00Z",
			"2020-01-12T12:00:00Z",
			"2020-01-13T12:00:00Z",
			"2020-01-15T12:00:00Z",
			"2020-01-17T12:00:00Z",
			"2020-01-19T12:00:00Z",
		],
	],
	["p2", ["2020-01-09T12:00:00Z", "2020-01-12T12:00:00Z"]],
	["p3", ["2020-01-12T12:00:00Z"]],
	["p4", ["2020-01-15T12:00:00Z"]],
];

const query = (from: string, to: string, more: Partial<LifecycleQuery> = {}): LifecycleQuery => ({
	window: { from: new Date(from), to: new Date(to) },
	interval: "day",
	zone: "UTC",
	week_start: "sunday",
	event: "$pageview",
	...more,
});

/** PostHog's 12th to the 19th. */
const TWELFTH_TO_NINETEENTH = {
	dormant: [0, -2, -1, 0, -2, 0, -1, 0],
	new: [1, 0, 0, 1, 0, 0, 0, 0],
	resurrecting: [1, 0, 0, 1, 0, 1, 0, 1],
	returning: [1, 1, 0, 0, 0, 0, 0, 0],
};

const statusesOf = (got: { statuses: Record<LifecycleStatus, number[]> }) => got.statuses;

describe.skipIf(!hasDuckDb())("lifecycle, as PostHog's tests have it", () => {
	let engine: DuckDbEngine;
	beforeAll(() => {
		engine = engineFor(posthogFixture(TEST_DATA));
	});

	describe("by groups (`TestLifecycleQueryRetentionGroupAggregation`)", () => {
		/** `test_lifecycle_query_group_1`'s events: each in `org:5`, and a company. */
		const COMPANIES: Array<[string, Array<[string, string]>]> = [
			[
				"p1",
				[
					["2020-01-11T12:00:00Z", "company:1"],
					["2020-01-12T12:00:00Z", "company:2"],
					["2020-01-13T12:00:00Z", "company:2"],
					["2020-01-15T12:00:00Z", "company:2"],
					["2020-01-17T12:00:00Z", "company:2"],
					["2020-01-19T12:00:00Z", "company:1"],
				],
			],
			[
				"p2",
				[
					["2020-01-09T12:00:00Z", "company:1"],
					["2020-01-12T12:00:00Z", "company:1"],
				],
			],
			["p3", [["2020-01-12T12:00:00Z", "company:2"]]],
			[
				"p4",
				[
					["2020-01-13T12:00:00Z", "company:1"],
					["2020-01-16T12:00:00Z", "company:2"],
					["2020-01-18T12:00:00Z", "company:1"],
				],
			],
		];
		/** Events in groups, as `$group_N` named them, and the groups as `create_group` made them. */
		const grouped = (
			data: Array<[string, Array<[string, Record<string, string>]>]>,
			groups: Array<[string, string, string]>,
		): Fixture => {
			const fixture = posthogFixture(
				data.map(([person, events]) => [person, events.map(([at]) => at)]),
			);
			const byEvent = data.flatMap(([, events]) => events.map(([, named]) => named));
			return {
				...fixture,
				events: fixture.events.map((e, i) => ({ ...e, groups: byEvent[i] ?? {} })),
				groups: groups.map(([group_type, group_key, at]) => ({
					group_type,
					group_key,
					properties: {},
					created_at: Date.parse(at),
					version: 1,
				})),
			};
		};
		const ninthToNineteenth = (aggregation: string) =>
			query("2020-01-09T00:00:00Z", "2020-01-19T00:05:00Z", { aggregation });
		const inOrg5 = (
			data: Array<[string, Array<[string, string]>]>,
		): Array<[string, Array<[string, Record<string, string>]>]> =>
			data.map(([person, events]) => [
				person,
				events.map(([at, company]) => [at, { organization: "org:5", company }]),
			]);
		/** `test_lifecycle_query_group_0`'s: as group 1's, but for p4's. */
		const ORGANIZATION = inOrg5([
			...COMPANIES.slice(0, 3),
			[
				"p4",
				[
					["2020-01-15T12:00:00Z", "company:1"],
					["2020-01-18T12:00:00Z", "company:1"],
				],
			],
		]);

		it("classifies an organization: test_lifecycle_query_group_0", async () => {
			const own = engineFor(
				grouped(ORGANIZATION, [["organization", "org:5", "2020-01-09T12:00:00Z"]]),
			);
			expect(statusesOf(await ask(own, ninthToNineteenth("organization")))).toEqual({
				new: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
				returning: [0, 0, 0, 1, 1, 0, 0, 0, 0, 1, 1],
				resurrecting: [0, 0, 1, 0, 0, 0, 1, 0, 1, 0, 0],
				dormant: [0, -1, 0, 0, 0, -1, 0, -1, 0, 0, 0],
			});
		});

		it("classifies companies, each new in its own period: test_lifecycle_query_group_1", async () => {
			const own = engineFor(
				grouped(inOrg5(COMPANIES), [
					["company", "company:1", "2020-01-09T12:00:00Z"],
					["company", "company:2", "2020-01-12T12:00:00Z"],
				]),
			);
			expect(statusesOf(await ask(own, ninthToNineteenth("company")))).toEqual({
				new: [1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0],
				returning: [0, 0, 0, 1, 2, 0, 0, 1, 1, 0, 1],
				resurrecting: [0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 0],
				dormant: [0, -1, 0, 0, 0, -2, 0, 0, 0, -1, 0],
			});
		});

		it("is new when the group was made, not its people: test_lifecycle_query_group_with_different_created_at", async () => {
			const own = engineFor(
				grouped(
					[
						[
							"p1",
							[
								["2020-01-11T12:00:00Z", { organization: "org:early" }],
								["2020-01-13T12:00:00Z", { organization: "org:early" }],
							],
						],
						[
							"p2",
							[
								["2020-01-12T13:00:00Z", { organization: "org:new" }],
								["2020-01-14T12:00:00Z", { organization: "org:new" }],
							],
						],
					],
					[
						["organization", "org:early", "2020-01-05T12:00:00Z"],
						["organization", "org:new", "2020-01-12T12:00:00Z"],
					],
				),
			);
			expect(statusesOf(await ask(own, ninthToNineteenth("organization"))).new).toEqual([
				0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0,
			]);
		});
	});

	it("classifies each day's people: test_lifecycle_trend", async () => {
		const got = await ask(engine, query("2020-01-12T00:00:00Z", "2020-01-19T00:05:00Z"));
		expect(got.periods.map((at) => new Date(at).toISOString().slice(0, 10))).toEqual([
			"2020-01-12",
			"2020-01-13",
			"2020-01-14",
			"2020-01-15",
			"2020-01-16",
			"2020-01-17",
			"2020-01-18",
			"2020-01-19",
		]);
		expect(statusesOf(got)).toEqual(TWELFTH_TO_NINETEENTH);
	});

	it("takes any event: test_lifecycle_trend_all_events", async () => {
		const own = engineFor(
			posthogFixture(TEST_DATA.slice(0, 2), "$pageview", [
				{ person: "p3", event: "$other", at: "2020-01-12T12:00:00Z" },
				{ person: "p4", event: "$other", at: "2020-01-15T12:00:00Z" },
			]),
		);
		const got = await ask(
			own,
			query("2020-01-12T00:00:00Z", "2020-01-19T00:05:00Z", { event: null }),
		);
		expect(statusesOf(got)).toEqual(TWELFTH_TO_NINETEENTH);
	});

	it.each([
		[
			"sunday",
			"2020-03-09T00:00:00Z",
			["2020-02-02", "2020-02-09", "2020-02-16", "2020-02-23", "2020-03-01", "2020-03-08"],
		],
		[
			"monday",
			"2020-03-09T00:05:00Z",
			["2020-02-03", "2020-02-10", "2020-02-17", "2020-02-24", "2020-03-02", "2020-03-09"],
		],
	] as const)(
		"by the week, starting %s: test_lifecycle_trend_weeks_*",
		async (week_start, to, weeks) => {
			const own = engineFor(
				posthogFixture([
					[
						"p1",
						[
							"2020-02-01T12:00:00Z",
							"2020-02-05T12:00:00Z",
							"2020-02-10T12:00:00Z",
							"2020-02-15T12:00:00Z",
							"2020-02-27T12:00:00Z",
							"2020-03-02T12:00:00Z",
						],
					],
					["p2", ["2020-02-11T12:00:00Z", "2020-02-18T12:00:00Z"]],
					["p3", ["2020-02-12T12:00:00Z"]],
					["p4", ["2020-02-27T12:00:00Z"]],
				]),
			);
			const got = await ask(
				own,
				query("2020-02-05T00:00:00Z", to, { interval: "week", week_start }),
			);
			expect(got.periods.map((at) => new Date(at).toISOString().slice(0, 10))).toEqual(weeks);
			expect(statusesOf(got)).toEqual({
				dormant: [0, 0, -2, -1, -1, -1],
				new: [0, 2, 0, 1, 0, 0],
				resurrecting: [0, 0, 0, 1, 0, 0],
				returning: [1, 1, 1, 0, 1, 0],
			});
		},
	);

	it("by the month: test_lifecycle_trend_months", async () => {
		const own = engineFor(
			posthogFixture([
				[
					"p1",
					[
						"2020-01-11T12:00:00Z",
						"2020-02-12T12:00:00Z",
						"2020-03-13T12:00:00Z",
						"2020-05-15T12:00:00Z",
						"2020-07-17T12:00:00Z",
						"2020-09-19T12:00:00Z",
					],
				],
				["p2", ["2019-12-09T12:00:00Z", "2020-02-12T12:00:00Z"]],
				["p3", ["2020-02-12T12:00:00Z"]],
				["p4", ["2020-05-15T12:00:00Z"]],
			]),
		);
		const got = await ask(
			own,
			query("2020-02-01T00:00:00Z", "2020-09-01T00:05:00Z", { interval: "month" }),
		);
		expect(statusesOf(got)).toEqual(TWELFTH_TO_NINETEENTH);
	});

	it("cuts days in the zone: test_timezones", async () => {
		const own = engineFor(
			posthogFixture([
				[
					"p1",
					[
						"2020-01-11T23:00:00Z",
						"2020-01-12T01:00:00Z",
						"2020-01-13T12:00:00Z",
						"2020-01-15T12:00:00Z",
						"2020-01-17T12:00:00Z",
						"2020-01-19T12:00:00Z",
					],
				],
				...TEST_DATA.slice(1),
			]),
		);
		const utc = await ask(own, query("2020-01-12T00:00:00Z", "2020-01-20T00:00:00Z"));
		expect(statusesOf(utc)).toEqual(TWELFTH_TO_NINETEENTH);
		const zone = Zone.of("America/Los_Angeles");
		const pacific = await ask(
			own,
			query(
				new Date(zone.startOf(Date.parse("2020-01-12T12:00:00Z"), "day", "sunday")).toISOString(),
				new Date(zone.startOf(Date.parse("2020-01-20T12:00:00Z"), "day", "sunday")).toISOString(),
				{ zone: zone.name },
			),
		);
		expect(statusesOf(pacific)).toEqual({
			dormant: [-1, -2, -1, 0, -2, 0, -1, 0],
			new: [1, 0, 0, 1, 0, 0, 0, 0],
			resurrecting: [1, 1, 0, 1, 0, 1, 0, 1],
			returning: [0, 0, 0, 0, 0, 0, 0, 0],
		});
	});

	it("leaves out events of no person: test_excludes_personless_events", async () => {
		const own = engineFor(
			posthogFixture(
				[
					[
						"p1",
						[
							"2020-01-11T12:00:00Z",
							"2020-01-12T12:00:00Z",
							"2020-01-13T12:00:00Z",
							"2020-01-14T12:00:00Z",
						],
					],
					["p2", ["2020-01-11T12:00:00Z", "2020-01-12T12:00:00Z"]],
				],
				"$pageview",
				[
					...["11", "12", "13", "14"].map((d) => ({
						person: "p3",
						event: "$pageview",
						at: `2020-01-${d}T12:00:00Z`,
						personless: true,
					})),
					...["11", "12"].map((d) => ({
						person: "p4",
						event: "$pageview",
						at: `2020-01-${d}T12:00:00Z`,
						personless: true,
					})),
				],
			),
		);
		const got = await ask(own, query("2020-01-11T00:00:00Z", "2020-01-14T00:05:00Z"));
		expect(got.statuses.new).toEqual([2, 0, 0, 0]);
		expect(got.statuses.resurrecting).toEqual([0, 0, 0, 0]);
	});

	it("goes dormant across a change of clocks: test_dormant_on_dst", async () => {
		const own = engineFor(posthogFixture([["p1", ["2025-03-09T12:00:00Z"]]]));
		const got = await ask(
			own,
			query("2025-03-09T00:00:00Z", "2025-03-12T00:00:00Z", { zone: "America/Los_Angeles" }),
		);
		expect(got.periods.map((at) => Zone.of("America/Los_Angeles").iso(at).slice(0, 10))).toEqual([
			"2025-03-08",
			"2025-03-09",
			"2025-03-10",
			"2025-03-11",
		]);
		expect(got.statuses.new).toEqual([0, 1, 0, 0]);
		expect(got.statuses.dormant).toEqual([0, 0, -1, 0]);
	});

	it.each([
		["week", { new: [2, 0], returning: [2, 1], resurrecting: [0, 0], dormant: [0, -3] }],
		["month", { new: [4], returning: [0], resurrecting: [0], dormant: [0] }],
	] as const)(
		"reads whole periods from a window's start mid-%s: test_lifecycle_interval_boundary_filtering",
		async (interval, expected) => {
			const got = await ask(
				engine,
				query("2020-01-14T00:00:00Z", "2020-01-20T00:00:00Z", { interval }),
			);
			expect(statusesOf(got)).toEqual(expected);
		},
	);

	it("is the same with any days of the week: test_days_of_week_is_ignored", async () => {
		const own = engineFor(
			posthogFixture([["p1", ["2020-01-13T12:00:00Z", "2020-01-15T12:00:00Z"]]]),
		);
		const got = await ask(own, query("2020-01-13T00:00:00Z", "2020-01-20T00:00:00Z"));
		expect(statusesOf(got)).toEqual({
			dormant: [0, -1, 0, -1, 0, 0, 0],
			new: [1, 0, 0, 0, 0, 0, 0],
			resurrecting: [0, 0, 1, 0, 0, 0, 0],
			returning: [0, 0, 0, 0, 0, 0, 0],
		});
	});
});

// ---------------------------------------------------------------------------
// The definition, worked directly.

function reference(fixture: Fixture, query: LifecycleQuery): Record<LifecycleStatus, number[]> {
	const read: Reading = {
		fixture,
		current: query.person_properties === "current",
		now: personsNow(fixture),
	};
	const zone = Zone.of(query.zone);
	const periods = lifecyclePeriods(query);
	const base = periods[0] as number;
	const index = (at: number) => {
		const start = zone.startOf(at, query.interval, query.week_start);
		if (query.interval === "month") {
			const a = zone.wall(start);
			const b = zone.wall(base);
			return a.year * 12 + a.month - (b.year * 12 + b.month);
		}
		const unit = { hour: 3_600_000, day: 86_400_000, week: 604_800_000 }[query.interval];
		return Math.round((start - base) / unit);
	};
	const window = lifecycleWindow(query);
	const activity = new Map<string, Set<number>>();
	for (const e of fixture.events) {
		if (e.timestamp < window.from.getTime() || e.timestamp >= window.to.getTime()) continue;
		if (e.person_mode === "propertyless") continue;
		if (query.event !== null && e.event !== query.event) continue;
		if (!matches(read, query.filters, e)) continue;
		const person = query.aggregation ? groupKeyOf(e, query.aggregation) : personOf(fixture, e);
		if (person === null) continue;
		activity.set(person, (activity.get(person) ?? new Set()).add(index(e.timestamp)));
	}
	// Each person's creation, or group's, as their latest version has it.
	const created = new Map<string, { version: number; at: number }>();
	const versions = query.aggregation
		? (fixture.groups ?? [])
				.filter((group) => group.group_type === query.aggregation)
				.map((group) => ({
					key: group.group_key,
					version: group.version,
					created_at: group.created_at,
				}))
		: fixture.persons;
	for (const person of versions) {
		const known = created.get(person.key);
		if (!known || person.version > known.version)
			created.set(person.key, { version: person.version, at: person.created_at });
	}
	const counts = Object.fromEntries(
		LIFECYCLE_STATUSES.map((status) => [status, periods.map(() => new Set<string>())]),
	) as Record<LifecycleStatus, Array<Set<string>>>;
	const mark = (status: LifecycleStatus, idx: number, person: string) => {
		counts[status][idx]?.add(person);
	};
	for (const [person, set] of activity) {
		const sorted = [...set].sort((a, b) => a - b);
		const birth = created.get(person);
		sorted.forEach((idx, i) => {
			const prev = sorted[i - 1];
			const next = sorted[i + 1];
			if (prev === undefined) {
				mark(birth !== undefined && index(birth.at) === idx ? "new" : "resurrecting", idx, person);
			} else mark(prev === idx - 1 ? "returning" : "resurrecting", idx, person);
			if (next !== idx + 1) mark("dormant", idx + 1, person);
		});
	}
	return Object.fromEntries(
		LIFECYCLE_STATUSES.map((status) => [
			status,
			counts[status].map((people) =>
				status === "dormant" && people.size > 0 ? -people.size : people.size,
			),
		]),
	) as Record<LifecycleStatus, number[]>;
}

describe.skipIf(!hasDuckDb())("lifecycle, through DuckDB, against the definition", () => {
	let engine: DuckDbEngine;
	let fixture: Fixture;
	beforeAll(() => {
		fixture = makeFixture();
		engine = engineFor(fixture);
	});

	const lifecycle = (more: Partial<LifecycleQuery>): LifecycleQuery => ({
		window: { from: new Date("2026-10-22T00:00:00Z"), to: new Date("2026-11-04T00:00:00Z") },
		interval: "day",
		zone: "UTC",
		week_start: "sunday",
		event: "$pageview",
		...more,
	});

	it("lists who each number counts: as many as the number, the dormant with no events", async () => {
		const local = { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;
		let checked = 0;
		for (const query of [
			lifecycle({}),
			lifecycle({
				aggregation: "company",
				event: null,
				window: { from: new Date("2026-10-15T00:00:00Z"), to: new Date("2026-10-30T00:00:00Z") },
			}),
		]) {
			const got = await ask(engine, query);
			for (const status of LIFECYCLE_STATUSES) {
				for (const [period, value] of got.statuses[status].entries()) {
					const rows = lifecycleActorRows(query, { period, status }, local);
					const actors = (await engine.run(actorsPlan(rows, { limit: 10_000 }, local))).rows;
					expect(actors.length, `${status} ${period}`).toBe(Math.abs(value));
					for (const actor of actors) {
						expect(Number(actor.events) === 0, status).toBe(status === "dormant");
					}
					checked++;
				}
			}
		}
		for (const matched of [false, true]) {
			const given = { project: "test" };
			const rows = lifecycleActorRows(lifecycle({}), { period: 1, status: "new", matched }, given);
			const plan = actorsPlan(rows, { limit: 10 }, given);
			expect(checkDialect(plan.sql)).toEqual([]);
			expect(plan.sql.includes("AS matched_events")).toBe(matched);
			for (const scan of rows.scans.filter((scan) => scan.table === "events")) {
				for (const column of ["event_id", "session_id", "window_id"])
					expect(scan.columns.includes(column)).toBe(matched);
			}
		}
		expect(checked).toBeGreaterThan(50);
	});

	it("classifies groups, new in the period the groups table says each was made", async () => {
		for (const aggregation of ["company", "team"]) {
			// From before the events begin: a group made at its first event is new then.
			const query = lifecycle({
				aggregation,
				event: null,
				window: { from: new Date("2026-10-15T00:00:00Z"), to: new Date("2026-10-30T00:00:00Z") },
			});
			const got = await ask(engine, query);
			expect(got.statuses, aggregation).toEqual(reference(fixture, query));
			// `c1`, `c2` and `t1` were made at their first events.
			expect(
				got.statuses.new.some((n) => n > 0),
				aggregation,
			).toBe(true);
		}
	});

	it.each([
		["day", "UTC", "sunday"],
		["day", "America/New_York", "sunday"],
		["week", "Europe/Berlin", "monday"],
		["month", "Asia/Kolkata", "sunday"],
		["hour", "UTC", "sunday"],
	] as const)("classifies by the %s in %s", async (interval, zone, week_start) => {
		const query =
			interval === "hour"
				? lifecycle({
						interval,
						event: null,
						window: {
							from: new Date("2026-11-01T03:00:00Z"),
							to: new Date("2026-11-02T09:30:00Z"),
						},
					})
				: interval === "month"
					? lifecycle({
							interval,
							zone,
							window: {
								from: new Date("2026-10-01T00:00:00Z"),
								to: new Date("2026-11-06T00:00:00Z"),
							},
						})
					: lifecycle({ interval, zone, week_start });
		const got = await ask(engine, query);
		expect(got.statuses).toEqual(reference(fixture, query));
		expect(got.statuses.new.some((n) => n > 0) || got.statuses.returning.some((n) => n > 0)).toBe(
			true,
		);
	});

	it("takes any event, and filters, by properties then and now", async () => {
		for (const query of [
			lifecycle({ event: null }),
			lifecycle({
				event: "click",
				filters: { type: "person", key: "plan", operator: "is_not", value: ["free"] },
			}),
			lifecycle({
				filters: { type: "person", key: "plan", operator: "exact", value: ["pro"] },
				person_properties: "current",
			}),
		]) {
			expect((await ask(engine, query)).statuses).toEqual(reference(fixture, query));
		}
	});
});
