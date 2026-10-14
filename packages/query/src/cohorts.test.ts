/**
 * Who is in a cohort, through DuckDB over the question model's made-up
 * events and people, against the same worked out directly: person
 * conditions, nested cohorts, static cohorts through merges, and each of
 * PostHog's behavioural kinds.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LOCAL_CATALOG, RAW_LAG_MS } from "./catalog.ts";
import {
	type Behaviour,
	type CohortNode,
	type CohortPlan,
	type CohortTables,
	membersSql,
} from "./cohorts.ts";
import { checkDialect, DIALECTS } from "./dialect.ts";
import { DuckDbEngine } from "./duckdb.ts";
import type { ActionStep } from "./actions.ts";
import { type FilterNode, filterSql, type PropertyFilter } from "./filters.ts";
import { funnelQuery } from "./funnels.ts";
import { type LateCell, lateHoursOf, rangesOf } from "./late.ts";
import { lateCells } from "./rollup.ts";
import { trendQuery } from "./trends.ts";
import type { LateArrivals } from "./types.ts";
import {
	cohortMembers,
	type Fixture,
	FIXTURE_FROM,
	FIXTURE_TO,
	makeFixture,
	personsNow,
	writeFixture,
} from "./questions.fixture.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const DAY = 86_400_000;
const at = (ms: number) => new Date(ms);
const window = (from: number, to: number) => ({ from: at(from), to: at(to) });
const tables = (dialect: "duckdb" | "r2sql"): CohortTables => ({
	project: "test",
	catalog: LOCAL_CATALOG,
	dialect: DIALECTS[dialect],
	lag: 0,
});

const person = (
	key: string,
	operator: PropertyFilter["operator"],
	value?: unknown,
): CohortNode => ({
	person: {
		type: "person",
		key,
		operator,
		...(value === undefined ? {} : { value }),
	} as PropertyFilter,
	negated: false,
});
const did = (behaviour: Behaviour, negated = false): CohortNode => ({ behaviour, negated });
const FULL = window(FIXTURE_FROM - 5 * DAY, FIXTURE_TO + 5 * DAY);
const MIDDLE = window(FIXTURE_FROM + 5 * DAY, FIXTURE_FROM + 10 * DAY);

describe("what a cohort filter reads, for the estimate", () => {
	const performed: CohortPlan = {
		conditions: did({ kind: "performed", event: "purchase", window: MIDDLE }),
	};
	const filter = { type: "cohort", not_in: false, plan: performed } as const;
	const window = { from: new Date(FIXTURE_FROM), to: new Date(FIXTURE_TO) };

	it("adds the persons table, the overrides, and each behaviour's events, each time the rows are read", () => {
		const count = (scans: { table: string }[] | undefined, table: string) =>
			(scans ?? []).filter((scan) => scan.table === table).length;
		const plain = trendQuery(
			{
				window,
				interval: "day",
				zone: "UTC",
				week_start: "sunday",
				series: [{ event: "$pageview", math: "total" }],
			},
			{ project: "test" },
		);
		const filtered = trendQuery(
			{
				window,
				interval: "day",
				zone: "UTC",
				week_start: "sunday",
				series: [{ event: "$pageview", math: "total", filters: filter }],
			},
			{ project: "test" },
		);
		expect(count(filtered.scans, "persons") - count(plain.scans, "persons")).toBe(1);
		// The behaviour's events, over its own window rather than the question's.
		const behaviour = filtered.scans?.find(
			(scan) =>
				scan.table === "events" &&
				scan.ingest !== undefined &&
				scan.ingest.from.getTime() > window.from.getTime(),
		);
		expect(behaviour).toBeDefined();
		// A breakdown reads the rows twice, and the cohort with them.
		const broken = trendQuery(
			{
				window,
				interval: "day",
				zone: "UTC",
				week_start: "sunday",
				series: [{ event: "$pageview", math: "total", filters: filter }],
				breakdown: {
					parts: [{ property: { type: "event", key: "$browser" } }],
					limit: 3,
					hide_other: false,
				},
			},
			{ project: "test" },
		);
		expect(count(broken.scans, "persons")).toBe(2 * count(filtered.scans, "persons"));
		// A funnel joins it, once for every read of its events.
		const funnel = funnelQuery(
			{
				window,
				conversion_window_s: 86_400,
				steps: [{ event: "$pageview", filters: filter }, { event: "purchase" }],
			},
			{ project: "test" },
		);
		expect(count(funnel.scans, "persons")).toBe(1);
		expect(funnel.sql).toContain("LEFT JOIN (SELECT pn.key");
	});
});

describe.skipIf(!hasDuckDb())("cohort membership, through DuckDB", () => {
	let dir = "";
	let engine: DuckDbEngine;
	let fixture: Fixture;

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "cohorts-"));
		fixture = makeFixture();
		engine = new DuckDbEngine({ tables: writeFixture(fixture, dir) });
	});
	afterAll(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	async function members(plan: CohortPlan): Promise<Set<string>> {
		const r2 = membersSql(plan, tables("r2sql"), filterSql);
		expect(checkDialect(`SELECT key FROM (${r2}) m`)).toEqual([]);
		// R2 SQL refuses `NOT IN (SELECT …)` over a key that may be NULL.
		expect(r2).not.toContain("NOT IN (");
		const sql = `SELECT key FROM (${membersSql(plan, tables("duckdb"), filterSql)}) m ORDER BY key`;
		const { rows } = await engine.run({
			sql,
			reads: [],
			tables: [],
			source: "raw",
			scans: [],
		});
		return new Set(rows.map((row) => String((row as { key: unknown }).key)));
	}

	async function agrees(plan: CohortPlan): Promise<Set<string>> {
		const got = await members(plan);
		expect([...got].sort()).toEqual([...cohortMembers(fixture, plan)].sort());
		return got;
	}

	it("takes people as they are now, by their properties, negated as flags negate", async () => {
		const pro = await agrees({ conditions: { all: [person("plan", "exact", ["pro"])] } });
		expect(pro.size).toBeGreaterThan(0);
		const notPro = await agrees({
			conditions: {
				all: [
					{ ...(person("plan", "exact", ["pro"]) as { person: PropertyFilter }), negated: true },
				],
			},
		});
		expect(pro.size + notPro.size).toBe(personsNow(fixture).size);
		// A missing property is no match, and its negation holds.
		await agrees({
			conditions: { any: [person("name", "icontains", ["person"]), person("seats", "gte", 5)] },
		});
		await agrees({
			conditions: {
				all: [{ ...(person("name", "is_set") as { person: PropertyFilter }), negated: true }],
			},
		});
		// Negated, a condition on a property the person lacks holds.
		const unnamed = await agrees({
			conditions: {
				all: [
					{
						...(person("name", "icontains", ["person"]) as { person: PropertyFilter }),
						negated: true,
					},
				],
			},
		});
		expect(unnamed.size).toBeGreaterThan(personsNow(fixture).size / 2);
		expect((await agrees({ conditions: { all: [] } })).size).toBe(personsNow(fixture).size);
		expect((await agrees({ conditions: { any: [] } })).size).toBe(0);
	});

	it("reads another cohort's people, in it or not", async () => {
		const pro: CohortPlan = { conditions: { all: [person("plan", "exact", ["pro"])] } };
		await agrees({
			conditions: {
				all: [{ cohort: pro, not_in: true, negated: false }, person("seats", "lt", 5)],
			},
		});
		await agrees({ conditions: { any: [{ cohort: pro, not_in: false, negated: true }] } });
	});

	it("takes a static cohort's people by key, and whoever each has been merged into", async () => {
		const merged = [...fixture.overrides.keys()].slice(0, 3);
		const identified = [...personsNow(fixture).keys()].slice(0, 2);
		const got = await agrees({ static: [...merged, ...identified, "0000000000000000"] });
		expect(got.size).toBeGreaterThanOrEqual(identified.length);
		expect((await agrees({ static: [] })).size).toBe(0);
	});

	it("takes who did an event in a window, and how many times", async () => {
		await agrees({ conditions: did({ kind: "performed", event: "purchase", window: MIDDLE }) });
		await agrees({
			conditions: did({ kind: "performed", event: "purchase", window: MIDDLE }, true),
		});
		for (const operator of ["gt", "gte", "lt", "lte", "exact"] as const) {
			await agrees({
				conditions: did({
					kind: "performed",
					event: "$pageview",
					window: FULL,
					count: { operator, value: 3 },
				}),
			});
		}
		await agrees({
			conditions: did({
				kind: "performed",
				event: "click",
				window: FULL,
				filters: { type: "event", key: "$browser", operator: "exact", value: ["Chrome"] },
			}),
		});
	});

	it("takes who did an action, in each kind, as the events any of its steps match", async () => {
		const action = (id: number, steps: ActionStep[]): FilterNode => ({
			type: "action",
			action: { id, steps },
		});
		const viewed = action(1, [{ event: "$pageview", url: "pricing" }, { event: "purchase" }]);
		const clicked = action(2, [
			{
				event: "click",
				properties: { type: "event", key: "$browser", operator: "exact", value: ["Chrome"] },
			},
		]);
		const sizes = [
			await agrees({
				conditions: did({ kind: "performed", event: null, window: MIDDLE, filters: viewed }),
			}),
			await agrees({
				conditions: did({
					kind: "performed",
					event: null,
					window: FULL,
					count: { operator: "gte", value: 2 },
					filters: clicked,
				}),
			}),
			await agrees({
				conditions: did({ kind: "first_time", event: null, window: MIDDLE, filters: viewed }),
			}),
			// A sequence from one action to another, which only questions answer.
			await agrees({
				conditions: did({
					kind: "sequence",
					event: null,
					filters: viewed,
					next: null,
					next_filters: clicked,
					window: FULL,
					within_seconds: 2 * 86_400,
				}),
			}),
			await agrees({
				conditions: did({
					kind: "restarted",
					event: null,
					filters: viewed,
					before: window(FIXTURE_FROM + 4 * DAY, FIXTURE_FROM + 6 * DAY),
					recent: window(FIXTURE_FROM + 6 * DAY, FIXTURE_TO + 5 * DAY),
				}),
			}),
		].map((got) => got.size);
		expect(sizes.filter((size) => size > 0 && size < personsNow(fixture).size).length).toBe(
			sizes.length,
		);
	});

	it("reads a group's property, as it is now, where a behaviour's events are filtered by one", async () => {
		const got = await agrees({
			conditions: did({
				kind: "performed",
				event: null,
				window: FULL,
				filters: {
					type: "action",
					action: {
						id: 3,
						steps: [
							{
								event: "click",
								properties: {
									type: "group",
									group_type: "company",
									key: "industry",
									operator: "exact",
									value: ["finance"],
								},
							},
						],
					},
				},
			}),
		});
		expect(got.size).toBeGreaterThan(0);
		expect(got.size).toBeLessThan(personsNow(fixture).size);
	});

	it("takes who did it from the events alone, after the window's start, as a question's behavioral filter does", async () => {
		const performed = { kind: "performed" as const, event: "purchase", window: MIDDLE };
		const got = await agrees({ behaved: { ...performed, after: true } });
		expect(got.size).toBeGreaterThan(0);
		// After the start, not at it: an event at the start itself is left out.
		const at = fixture.events.find((e) => e.event === "purchase") as { timestamp: number };
		const from = { from: new Date(at.timestamp), to: new Date(at.timestamp + DAY) };
		await agrees({ behaved: { ...performed, window: from, after: true } });
		await agrees({ behaved: { ...performed, window: from } });
	});

	it("takes whose first such event falls in the window, of all they did", async () => {
		const got = await agrees({
			conditions: did({ kind: "first_time", event: "signup", window: MIDDLE }),
		});
		expect(got.size).toBeGreaterThan(0);
	});

	it("takes who did one event then another within a time", async () => {
		const within = await agrees({
			conditions: did({
				kind: "sequence",
				event: "$pageview",
				next: "purchase",
				window: FULL,
				within_seconds: 6 * 3600,
			}),
		});
		expect(within.size).toBeGreaterThan(0);
		// Some events share their instant: a second event at the first's is not after it.
		await agrees({
			conditions: did({
				kind: "sequence",
				event: "click",
				next: "click",
				window: FULL,
				within_seconds: 60,
			}),
		});
	});

	it("takes who stopped, and who started again", async () => {
		const stopped = await agrees({
			conditions: did({
				kind: "stopped",
				event: "$pageview",
				window: FULL,
				recent: window(FIXTURE_TO - 4 * DAY, FIXTURE_TO + 5 * DAY),
			}),
		});
		expect(stopped.size).toBeGreaterThan(0);
		const restarted = await agrees({
			conditions: did({
				kind: "restarted",
				event: "click",
				before: window(FIXTURE_FROM + 4 * DAY, FIXTURE_FROM + 6 * DAY),
				recent: window(FIXTURE_FROM + 6 * DAY, FIXTURE_TO + 5 * DAY),
			}),
		});
		expect(restarted.size).toBeGreaterThan(0);
		// Nor for the first time: those whose first was lately are left out.
		const lately = cohortMembers(fixture, {
			conditions: did({
				kind: "performed",
				event: "click",
				window: window(FIXTURE_FROM + 6 * DAY, FIXTURE_TO + 5 * DAY),
			}),
		});
		expect(restarted.size).toBeLessThan(lately.size);
	});

	it("takes who did it regularly: enough times a period, in enough periods", async () => {
		const periods = [0, 1, 2, 3, 4].map((k) =>
			window(FIXTURE_FROM + k * 3 * DAY, FIXTURE_FROM + (k + 1) * 3 * DAY),
		);
		const got = await agrees({
			conditions: did({
				kind: "regularly",
				event: "$pageview",
				periods,
				count: { operator: "gte", value: 1 },
				min_periods: 3,
			}),
		});
		expect(got.size).toBeGreaterThan(0);
		// Enough times in each period: fewer people than any time at all.
		const often = await agrees({
			conditions: did({
				kind: "regularly",
				event: "$pageview",
				periods,
				count: { operator: "gte", value: 3 },
				min_periods: 3,
			}),
		});
		expect(often.size).toBeLessThan(got.size);
	});

	it("combines them all, as a cohort's groups do", async () => {
		await agrees({
			conditions: {
				any: [
					{
						all: [
							person("plan", "exact", ["pro", "team"]),
							did({ kind: "performed", event: "purchase", window: FULL }),
						],
					},
					did({ kind: "first_time", event: "signup", window: MIDDLE }, true),
				],
			},
		});
	});
});

describe.skipIf(!hasDuckDb())(
	"cohort membership, when events arrived after the window's lag",
	() => {
		let dir = "";
		let engine: DuckDbEngine;
		let fixture: Fixture;
		let cells: LateCell[] = [];
		const instant = (value: unknown) => Date.parse(`${String(value).replace(" ", "T")}Z`);
		// The late index over the fixture, as a deployment's says it.
		const late: LateArrivals = (w, after) =>
			rangesOf(lateHoursOf(cells, { from: w.from.getTime(), to: w.to.getTime(), after }));

		beforeAll(async () => {
			dir = mkdtempSync(join(tmpdir(), "cohorts-late-"));
			fixture = makeFixture();
			// Every purchase arrived five days after it was made.
			for (const e of fixture.events) {
				if (e.event === "purchase") e.ingested_at = e.timestamp + 5 * DAY;
			}
			engine = new DuckDbEngine({ tables: writeFixture(fixture, dir) });
			const { rows } = await engine.run(
				lateCells(window(FIXTURE_FROM - DAY, FIXTURE_TO + 90 * DAY), {
					catalog: LOCAL_CATALOG,
					dialect: "duckdb",
				}),
			);
			cells = rows.map((row) => ({
				arrived: instant(row.arrived),
				day: instant(row.day),
				first_ts: instant(row.first_ts),
				events: Number(row.events),
			}));
		});
		afterAll(() => {
			if (dir) rmSync(dir, { recursive: true, force: true });
		});

		async function members(plan: CohortPlan, t: CohortTables): Promise<string[]> {
			const sql = `SELECT key FROM (${membersSql(plan, t, filterSql)}) m ORDER BY key`;
			const { rows } = await engine.run({ sql, reads: [], tables: [], source: "raw", scans: [] });
			return rows.map((row) => String((row as { key: unknown }).key)).sort();
		}

		it("takes who did an event in a window closed before it arrived, and how many times", async () => {
			const at = { ...tables("duckdb"), lag: RAW_LAG_MS };
			for (const plan of [
				{ conditions: did({ kind: "performed", event: "purchase", window: MIDDLE }) },
				{
					conditions: did({
						kind: "performed",
						event: "purchase",
						window: MIDDLE,
						count: { operator: "gte", value: 2 },
					}),
				},
			] satisfies CohortPlan[]) {
				const want = [...cohortMembers(fixture, plan)].sort();
				expect(want.length).toBeGreaterThan(0);
				// Within the lag alone, only those made in its first hour.
				expect(await members(plan, at)).not.toEqual(want);
				expect(await members(plan, { ...at, late })).toEqual(want);
			}
		});
	},
);
