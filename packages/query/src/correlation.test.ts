/**
 * Funnel correlation through DuckDB, against PostHog's runner ported line
 * for line (`funnel-udf.fixture.ts`, its funnel function's counted attempt
 * and `funnel_correlation_query_runner.py`'s arithmetic, PostHog at
 * `938cae8f0d`), over the made-up events (`questions.fixture.ts`): every
 * order, exclusions, optional steps, groups and windows, each kind; its unit
 * cases, `TestCorrelationFunctions`; and every number's list as long as it.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { actorsPlan } from "./actors.ts";
import { LOCAL_CATALOG } from "./catalog.ts";
import {
	type Correlation,
	type CorrelationCell,
	type CorrelationQuery,
	correlationActorRows,
	correlationPlan,
	insignificant,
	oddsRatio,
	readCorrelation,
	skewed,
	stepNames,
} from "./correlation.ts";
import { checkDialect } from "./dialect.ts";
import { DuckDbEngine } from "./duckdb.ts";
import { referenceCorrelation } from "./funnel-udf.fixture.ts";
import type { FunnelQuery } from "./funnels.ts";
import { type Made, madeEngine } from "./made.fixture.ts";
import {
	type Fixture,
	FIXTURE_FROM,
	FIXTURE_TO,
	makeFixture,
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

const LOCAL = { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;
const DAY = 86_400;

// ---------------------------------------------------------------------------
// PostHog's own unit cases.

describe("the arithmetic, as PostHog's runner has it", () => {
	// `TestCorrelationFunctions.test_are_results_insignificant`: the tables of
	// test_discarding_insignificant_events, ten converted and ten not.
	const TABLES = [
		{ event: "negatively_related", converted: 0, dropped: 5 },
		{ event: "positively_related", converted: 5, dropped: 0 },
		{ event: "low_sig_negatively_related", converted: 0, dropped: 2 },
		{ event: "low_sig_positively_related", converted: 1, dropped: 0 },
	];
	it.each([
		["both low ones by share", 0.11, 25, 2],
		["one low one by share", 0.051, 25, 3],
		["both low ones by count", 0.5, 3, 2],
		["one low one by count", 0.5, 2, 3],
		["everything by share", 0.5, 100, 0],
		["everything by count", 0.5, 6, 0],
	])("discards %s: %s and %s keep %s", (_name, share, count, kept) => {
		const left = TABLES.filter(
			(table) => !insignificant(table.converted, table.dropped, 10, 10, { count, share }),
		);
		expect(left).toHaveLength(kept);
	});

	it("rates with a prior of one in each cell, exactly 1 a failure", () => {
		// test_basic_funnel_correlation_with_events: 10 converted, 10 not.
		expect(oddsRatio(5, 0, 10, 10)).toBeCloseTo(11, 12);
		expect(oddsRatio(0, 5, 10, 10)).toBeCloseTo(1 / 11, 12);
		// test_funnel_correlation_with_events_and_groups' second ask: 1 each, of 1 and 1.
		expect(oddsRatio(1, 1, 1, 1)).toBe(1);
	});

	it("is skewed past ten to one, and with no one on a side", () => {
		expect(skewed(11, 11)).toBe(false);
		expect(skewed(10, 1)).toBe(false);
		expect(skewed(11, 1)).toBe(true);
		expect(skewed(1, 11)).toBe(true);
		expect(skewed(0, 3)).toBe(true);
		expect(skewed(3, 0)).toBe(true);
	});

	it("leaves out every name a step can be: its event, its action's steps', an OR step's children", () => {
		const funnel: FunnelQuery = {
			window: { from: new Date(FIXTURE_FROM), to: new Date(FIXTURE_TO) },
			conversion_window_s: DAY,
			steps: [
				{ event: "signup" },
				{
					event: null,
					filters: {
						type: "action",
						action: { id: 1, steps: [{ event: "paid" }, { event: null, url: "/thanks" }] },
					},
				},
				{ event: null },
			],
		};
		expect(stepNames(funnel)).toEqual(["paid", "signup"]);
	});
});

// ---------------------------------------------------------------------------
// The SQL against the runner, over the made-up events.

describe.skipIf(!hasDuckDb())(
	"funnel correlation, through DuckDB, against PostHog's runner",
	() => {
		let dir = "";
		let engine: DuckDbEngine;
		let fixture: Fixture;

		beforeAll(() => {
			dir = mkdtempSync(join(tmpdir(), "correlation-"));
			fixture = makeFixture();
			engine = new DuckDbEngine({ tables: writeFixture(fixture, dir) });
		});
		afterAll(() => {
			if (dir) rmSync(dir, { recursive: true, force: true });
		});

		const funnel = (overrides: Partial<FunnelQuery> = {}): FunnelQuery => ({
			window: { from: new Date(FIXTURE_FROM), to: new Date(FIXTURE_TO) },
			steps: [{ event: "$pageview" }, { event: "click" }, { event: "signup" }],
			conversion_window_s: 14 * DAY,
			...overrides,
		});

		/**
		 * The SQL's answer, held to the runner's, and its own ratio to PostHog's
		 * arithmetic; with people on both sides, or the answer says nothing.
		 */
		const same = async (query: CorrelationQuery) => {
			expect(checkDialect(correlationPlan(query, { project: "test" }).sql)).toEqual([]);
			const rows = (await engine.run(correlationPlan(query, LOCAL))).rows;
			expect(rows.length).toBeLessThanOrEqual(21);
			const got = readCorrelation(query, rows);
			expect(got).toEqual(referenceCorrelation(fixture, query));
			expect(got.converted, "converted").toBeGreaterThan(0);
			expect(got.dropped, "dropped").toBeGreaterThan(0);
			for (const row of rows.filter((one) => Number(one.listed) === 1)) {
				const won = Number(row.won_all);
				const lost = Number(row.all_n) - won;
				const ratio = oddsRatio(Number(row.converted), Number(row.dropped), won, lost);
				expect(Number(row.odds_ratio)).toBe(ratio);
				expect(Number(row.success)).toBe(ratio > 1 ? 1 : 0);
			}
			return got;
		};

		const ORDERS = ["ordered", "strict", "unordered"] as const;
		const WINDOWS = [14 * DAY, DAY, 3600];

		it("events, in every order and window", async () => {
			let answered = 0;
			for (const order of ORDERS) {
				for (const seconds of WINDOWS) {
					const got = await same({
						funnel: funnel({ order, conversion_window_s: seconds }),
						correlate: "events",
					});
					answered += got.correlations.length;
				}
			}
			expect(answered).toBeGreaterThan(0);
		});

		it("events, of two steps, the rest excluded by name, and an exclusion's own event a candidate", async () => {
			const two = funnel({ steps: [{ event: "signup" }, { event: "purchase" }] });
			const got = await same({ funnel: two, correlate: "events" });
			expect(got.correlations.map((row) => row.event).sort()).toEqual(
				expect.arrayContaining(["$pageview"]),
			);
			await same({ funnel: two, correlate: "events", exclude: ["$pageview", "click"] });
			for (const order of ["ordered", "strict"] as const) {
				await same({
					funnel: funnel({ order, exclusions: [{ event: "purchase", from: 1, to: 3 }] }),
					correlate: "events",
				});
			}
			await same({
				funnel: funnel({ order: "unordered", exclusions: [{ event: "purchase", from: 1, to: 3 }] }),
				correlate: "events",
			});
		});

		it("events, with optional steps: converters at the last step", async () => {
			for (const order of ["ordered", "strict"] as const) {
				for (const seconds of [14 * DAY, 3600]) {
					await same({
						funnel: funnel({
							order,
							conversion_window_s: seconds,
							steps: [
								{ event: "$pageview" },
								{ event: "click", optional: true },
								{ event: "signup" },
							],
						}),
						correlate: "events",
					});
				}
			}
		});

		/** Companies, in a window short enough that some drop. */
		const COMPANIES = { aggregation: "company", conversion_window_s: 600 } as const;

		it("events, of groups: each event's group, an event in none left out", async () => {
			let answered = 0;
			for (const order of ORDERS) {
				const got = await same({ funnel: funnel({ order, ...COMPANIES }), correlate: "events" });
				answered += got.correlations.length;
			}
			const three = [{ event: "signup" }, { event: "purchase" }, { event: "$pageleave" }];
			for (const order of ["ordered", "strict"] as const) {
				const got = await same({
					funnel: funnel({
						order,
						steps: three,
						aggregation: "company",
						conversion_window_s: 3600,
					}),
					correlate: "events",
				});
				answered += got.correlations.length;
			}
			expect(answered).toBeGreaterThan(0);
		});

		it("event properties: the JSON's and the promoted columns', the ten each way", async () => {
			const events = ["purchase", "$pageleave"];
			let listed = 0;
			for (const order of ORDERS) {
				for (const seconds of [14 * DAY, DAY]) {
					const got = await same({
						funnel: funnel({ order, conversion_window_s: seconds }),
						correlate: "event_properties",
						events,
					});
					listed = Math.max(listed, got.correlations.length);
				}
			}
			// Enough candidates that the ten each way cut some.
			expect(listed).toBeGreaterThan(10);
			await same({
				funnel: funnel(),
				correlate: "event_properties",
				events,
				exclude: ["price", "$browser"],
			});
			await same({ funnel: funnel(COMPANIES), correlate: "event_properties", events });
			// A step's event is never read for its properties.
			const got = await same({
				funnel: funnel(),
				correlate: "event_properties",
				events: ["click", "purchase"],
			});
			expect(got.correlations.every((row) => row.event === "purchase")).toBe(true);
		});

		it("properties: a person's now, named with nulls, or all; a group's", async () => {
			for (const order of ORDERS) {
				await same({
					funnel: funnel({ order }),
					correlate: "properties",
					properties: ["plan", "seats", "name"],
				});
				await same({ funnel: funnel({ order }), correlate: "properties", properties: "all" });
			}
			await same({
				funnel: funnel(),
				correlate: "properties",
				properties: "all",
				exclude: ["email", "seats"],
			});
			// The funnel's own people now, where it reads them: its CTE, read again.
			await same({
				funnel: funnel({
					person_properties: "current",
					filters: { type: "person", key: "plan", operator: "exact", value: ["pro", "team"] },
				}),
				correlate: "properties",
				properties: ["plan", "missing"],
			});
			for (const properties of [["industry", "seats"], "all"] as const) {
				await same({
					funnel: funnel(COMPANIES),
					correlate: "properties",
					properties: properties === "all" ? "all" : [...properties],
				});
			}
		});

		it("lists who each number counts, as many as it, each side and both", async () => {
			const queries: CorrelationQuery[] = [
				{ funnel: funnel(), correlate: "events" },
				{ funnel: funnel({ order: "strict", ...COMPANIES }), correlate: "events" },
				{
					funnel: funnel({ conversion_window_s: DAY }),
					correlate: "event_properties",
					events: ["purchase"],
				},
				{ funnel: funnel(), correlate: "properties", properties: ["plan", "name"] },
				{ funnel: funnel(COMPANIES), correlate: "properties", properties: "all" },
			];
			const listed = async (query: CorrelationQuery, cell: CorrelationCell) =>
				(
					await engine.run(
						actorsPlan(correlationActorRows(query, cell, LOCAL), { limit: 10_000 }, LOCAL),
					)
				).rows;
			let checked = 0;
			for (const query of queries) {
				expect(
					checkDialect(
						actorsPlan(
							correlationActorRows(query, {}, { project: "test" }),
							{ limit: 10 },
							{ project: "test" },
						).sql,
					),
				).toEqual([]);
				const answer = readCorrelation(
					query,
					(await engine.run(correlationPlan(query, LOCAL))).rows,
				);
				expect((await listed(query, { converted: true })).length).toBe(answer.converted);
				expect((await listed(query, { converted: false })).length).toBe(answer.dropped);
				expect((await listed(query, {})).length).toBe(answer.converted + answer.dropped);
				for (const row of answer.correlations) {
					const cell = { row: rowOf(row) };
					const why = `${query.correlate} ${JSON.stringify(cell.row)}`;
					expect((await listed(query, { ...cell, converted: true })).length, why).toBe(
						row.converted,
					);
					expect((await listed(query, { ...cell, converted: false })).length, why).toBe(
						row.dropped,
					);
					expect((await listed(query, cell)).length, why).toBe(row.converted + row.dropped);
					checked++;
				}
			}
			expect(checked).toBeGreaterThan(5);
		});
	},
);

/** A row of the answer as the cell that opens it. */
function rowOf(row: Correlation): NonNullable<CorrelationCell["row"]> {
	const { type: _type, converted: _c, dropped: _d, odds_ratio: _o, ...fields } = row;
	return fields;
}

// ---------------------------------------------------------------------------
// PostHog's threshold cases, through the SQL, at its own thresholds.

describe.skipIf(!hasDuckDb())("the minimum, as PostHog's tests move it", () => {
	const at = (person: string, event: string, time: string): Made => ({ person, event, at: time });
	// test_discarding_insignificant_events: ten converted and ten not, two
	// events each way held by five, two by one and two.
	const EVENTS: Made[] = [];
	for (let i = 0; i < 10; i++) {
		EVENTS.push(at(`user_${i}`, "user signed up", "2020-01-02T14:00:00Z"));
		if (i % 2 === 0) EVENTS.push(at(`user_${i}`, "positively_related", "2020-01-03T14:00:00Z"));
		if (i % 10 === 0)
			EVENTS.push(at(`user_${i}`, "low_sig_positively_related", "2020-01-03T14:20:00Z"));
		EVENTS.push(at(`user_${i}`, "paid", "2020-01-04T14:00:00Z"));
	}
	for (let i = 10; i < 20; i++) {
		EVENTS.push(at(`user_${i}`, "user signed up", "2020-01-02T14:00:00Z"));
		if (i % 2 === 0) EVENTS.push(at(`user_${i}`, "negatively_related", "2020-01-03T14:00:00Z"));
		if (i % 5 === 0)
			EVENTS.push(at(`user_${i}`, "low_sig_negatively_related", "2020-01-03T14:00:00Z"));
	}
	const FUNNEL: FunnelQuery = {
		window: { from: new Date("2020-01-01T00:00:00Z"), to: new Date("2020-01-15T00:00:00Z") },
		steps: [{ event: "user signed up" }, { event: "paid" }],
		conversion_window_s: 14 * DAY,
	};

	it.each([
		// test_discarding_insignificant_events, and its defaults.
		["0.11 and 25 discard both low ones", { count: 25, share: 0.11 }, 2],
		["the defaults keep all four", undefined, 4],
		// TestCorrelationFunctions' other pairs, over the same tables.
		["0.051 and 25 discard one by share", { count: 25, share: 0.051 }, 3],
		["0.5 and 3 discard both by count", { count: 3, share: 0.5 }, 2],
		["0.5 and 2 discard one by count", { count: 2, share: 0.5 }, 3],
		["0.5 and 100 discard everything by share", { count: 100, share: 0.5 }, 0],
		["0.5 and 6 discard everything by count", { count: 6, share: 0.5 }, 0],
	] as const)("%s", async (_name, significance, kept) => {
		const { engine, done } = madeEngine(EVENTS);
		try {
			const query: CorrelationQuery = {
				funnel: FUNNEL,
				correlate: "events",
				...(significance ? { significance } : {}),
			};
			const answer = readCorrelation(query, (await engine.run(correlationPlan(query, LOCAL))).rows);
			expect(answer.correlations).toHaveLength(kept);
		} finally {
			done();
		}
	});
});
