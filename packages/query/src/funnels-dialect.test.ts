/**
 * Funnels' SQL in DataFusion, Basin SQL's engine, over the rows DuckDB
 * answers from, with the same answers: every order, with windows that cut
 * attempts short, with exclusions, in each view. PostHog's own cases, and
 * its funnel function's port, are `funnels.test.ts`'s.
 */

import { afterAll, describe, expect, it } from "vitest";
import { stageInput, stageOutput } from "./basin-funnel.ts";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import { comparable, datafusionWith, hasDuckDb, hasUv } from "./engines.fixture.ts";
import { actorsPlan } from "./actors.ts";
import {
	type FunnelCell,
	funnelActorRows,
	type FunnelExclusion,
	type FunnelOrder,
	type FunnelQuery,
	funnelQuery,
} from "./funnels.ts";
import { type Made, madeEngine, madeFusionTables } from "./made.fixture.ts";
import type { BuildOptions, QueryPlan } from "./types.ts";
import { unkept } from "./project.fixture.ts";

const at = (day: number, time: string) => `2020-01-0${day}T${time}:00Z`;
const did = (person: string, event: string, when: string, properties = {}): Made => ({
	person,
	event,
	at: when,
	properties,
});

/** Attempts that convert, run out of window, break a strict order, meet an exclusion, and repeat. */
const EVENTS: Made[] = [
	...["a", "b", "c"].map((event, i) => did("p1", event, at(1, `10:${i * 2}0`))),
	did("p2", "a", at(1, "10:00")),
	did("p2", "b", at(1, "11:30")),
	did("p2", "c", at(1, "11:45")),
	did("p3", "a", at(1, "10:00")),
	did("p3", "x", at(1, "10:10")),
	did("p3", "b", at(1, "10:20")),
	did("p3", "c", at(1, "10:30")),
	did("p4", "b", at(1, "09:00")),
	did("p4", "a", at(1, "10:00")),
	did("p4", "c", at(1, "10:30")),
	did("p4", "b", at(1, "10:40")),
	did("p5", "a", at(1, "23:30")),
	did("p5", "b", at(2, "00:20")),
	did("p5", "c", at(2, "23:00")),
	did("p6", "a", at(2, "00:10")),
	did("p6", "b", at(2, "00:30")),
	did("p6", "c", at(3, "11:00")),
	did("p7", "a", at(2, "10:00")),
	did("p7", "a", at(2, "10:05")),
	did("p7", "b", at(2, "10:06")),
	did("p7", "x", at(2, "10:07")),
	did("p7", "b", at(2, "10:08")),
	did("p7", "c", at(2, "10:09")),
	did("p8", "a", at(2, "10:00")),
	did("p8", "d", at(2, "10:01")),
	did("p8", "b", at(2, "10:02")),
	did("p8", "c", at(2, "10:03")),
	did("p9", "c", at(3, "10:00")),
	did("p9", "b", at(3, "10:10")),
	did("p9", "a", at(3, "10:20")),
	did("p10", "a", at(3, "10:00")),
	did("p10", "b", at(3, "10:30")),
	did("p10", "x", at(3, "11:00")),
	did("p10", "c", at(3, "12:00")),
	did("p11", "a", at(3, "08:00")),
	did("p11", "c", at(3, "08:30")),
	did("p11", "a", at(3, "09:10")),
	did("p11", "b", at(3, "09:20")),
];

const STEPS = ["a", "b", "c"].map((event) => ({ event }));
const BASE = {
	window: { from: new Date("2020-01-01T00:00:00Z"), to: new Date("2020-01-04T00:00:00Z") },
	steps: STEPS,
} as const;

/** Each order, window, exclusion and view: what a funnel's SQL can be. */
function shapes(): Array<[string, FunnelQuery]> {
	const out: Array<[string, FunnelQuery]> = [];
	const views: Array<[string, FunnelQuery["view"]]> = [
		["steps", { kind: "steps" }],
		["time to convert", { kind: "time_to_convert", from: 1, to: 3, bins: 4 }],
		[
			"trends, by day in Paris",
			{
				kind: "trends",
				from: 1,
				to: 3,
				interval: "day",
				zone: "Europe/Paris",
				week_start: "sunday",
			},
		],
	];
	out.push([
		"two overlapping unordered steps with a filtered subset",
		{
			...BASE,
			steps: [
				{ event: "a" },
				{
					event: "a",
					filters: { type: "event", key: "$browser", operator: "exact", value: ["Chrome"] },
				},
			],
			order: "unordered",
			conversion_window_s: 86400,
			exclusions: [{ event: "x", from: 1, to: 2 }],
		},
	]);
	out.push([
		"overlapping unordered with first step attribution",
		{
			...BASE,
			steps: [{ event: "a" }, { event: "a" }, { event: "b" }],
			order: "unordered",
			conversion_window_s: 86400,
			exclusions: [{ event: "x", from: 1, to: 3 }],
			breakdown: {
				property: { type: "event", key: "$browser" },
				limit: 5,
				attribution: { type: "step", step: 1 },
			},
			view: { kind: "trends", from: 1, to: 2, interval: "day", zone: "UTC", week_start: "sunday" },
		},
	]);
	for (const [name, view] of views) {
		out.push([
			`overlapping unordered ${name}`,
			{
				...BASE,
				steps: [{ event: null }, { event: "a" }, { event: "b" }],
				order: "unordered",
				conversion_window_s: 3600,
				view,
			},
		]);
	}
	for (const order of ["ordered", "strict", "unordered"] as FunnelOrder[]) {
		if (order !== "unordered") {
			out.push([
				`${order}, adjacent optional steps with an exclusion and last-step attribution`,
				{
					...BASE,
					order,
					steps: [
						{ event: "a" },
						{ event: "b", optional: true },
						{ event: "d", optional: true },
						{ event: "c" },
					],
					conversion_window_s: 86400,
					exclusions: [{ event: "x", from: 2, to: 4 }],
					breakdown: {
						property: { type: "event", key: "$browser" },
						limit: 5,
						attribution: { type: "step", step: 4 },
					},
				},
			]);
		}
		const exclusions: Array<[string, FunnelExclusion[]]> =
			order === "unordered"
				? [
						["", []],
						[", x excluded", [{ event: "x", from: 1, to: 3 }]],
					]
				: [
						["", []],
						[", x excluded from 1 to 2", [{ event: "x", from: 1, to: 2 }]],
						[", x excluded from 2 to 3", [{ event: "x", from: 2, to: 3 }]],
					];
		for (const seconds of [3600, 86_400]) {
			for (const [excluded, list] of exclusions) {
				if (order !== "unordered" && list.length)
					out.push([
						`${order}, ${seconds}s, optional b${excluded}`,
						{
							...BASE,
							steps: [{ event: "a" }, { event: "b", optional: true }, { event: "c" }],
							order,
							conversion_window_s: seconds,
							exclusions: list,
						},
					]);
				for (const [view, spec] of views) {
					out.push([
						`${order}, in ${seconds} s${excluded}: ${view}`,
						{
							...BASE,
							order,
							conversion_window_s: seconds,
							...(list.length ? { exclusions: list } : {}),
							view: spec,
						},
					]);
				}
			}
		}
	}
	return out;
}

const plans = (given: BuildOptions): Array<[string, QueryPlan]> =>
	shapes().map(([name, query]) => [name, funnelQuery(query, given)]);

describe("funnels' SQL, as Basin SQL takes it", () => {
	for (const [name, plan] of plans({ project: "test", dialect: "r2sql" })) {
		it(name, () => {
			expect(checkDialect(plan.sql)).toEqual([]);
			// And keeps every read to its project, as the tables hold every project's.
			expect(unkept(plan)).toEqual([]);
		});
	}
});

describe.skipIf(!hasDuckDb() || !hasUv())("funnels' SQL, in both engines", () => {
	const { engine, done } = madeEngine(EVENTS);
	afterAll(done);
	const local = { project: "test", catalog: LOCAL_CATALOG } as const;
	const duckPlans = plans({ ...local, dialect: "duckdb" });
	const fusionPlans = plans({ ...local, dialect: "r2sql" });
	const tables = madeFusionTables(EVENTS);

	// Run the actual two statements used by the Worker as well as the reference SQL.
	const staged = async (plan: QueryPlan) => {
		const stage = plan.funnelStage;
		if (!stage) throw new Error("Missing funnel stage");
		const inputs = datafusionWith(stageInput(plan.sql, stage), tables);
		const output = await stageOutput(stage, inputs);
		const sql = plan.sql.replace(stage.cte, () => output);
		expect(sql).not.toContain("WITH RECURSIVE");
		return comparable(datafusionWith(sql, tables));
	};

	// The medians, and a histogram's middle, are exact in both engines
	// (`weightedQuantile`), where Basin SQL's own percentiles are approximate.
	const exact = comparable;

	for (const [i, [name, plan]] of duckPlans.entries()) {
		it(name, async () => {
			const duck = exact((await engine.run(plan)).rows);
			const fusion = exact(datafusionWith((fusionPlans[i] as [string, QueryPlan])[1].sql, tables));
			expect(duck.length, "rows").toBeGreaterThan(0);
			const remote = (fusionPlans[i] as [string, QueryPlan])[1];
			if (remote.sql.includes("WITH RECURSIVE")) expect(await staged(remote)).toEqual(duck);
			expect(fusion).toEqual(duck);
		});
	}

	// Who a step counts, each with the event they are counted at (`include_recordings`),
	// carried with their attempts: every order, with exclusions, optional steps and a line.
	const matchedCases: Array<[string, FunnelQuery, FunnelCell]> = [];
	const overlap: FunnelQuery = {
		...BASE,
		order: "unordered",
		steps: [{ event: "a" }, { event: "a" }, { event: "b" }],
		conversion_window_s: 86400,
		exclusions: [{ event: "x", from: 1, to: 3 }],
	};
	matchedCases.push(["overlapping unordered steps", overlap, { step: 2 }]);
	matchedCases.push([
		"overlapping unordered trends",
		{
			...overlap,
			view: { kind: "trends", from: 1, to: 2, interval: "day", zone: "UTC", week_start: "sunday" },
		},
		{ period: 0 },
	]);
	for (const order of ["ordered", "strict", "unordered"] as FunnelOrder[]) {
		const query: FunnelQuery = { ...BASE, order, conversion_window_s: 86_400 };
		matchedCases.push([`${order}: step 2's people`, query, { step: 2 }]);
		matchedCases.push([`${order}: step 3's drop-offs`, query, { step: 3, dropped: true }]);
		matchedCases.push([`${order}: step 1's people`, query, { step: 1 }]);
		const excluded: FunnelExclusion[] = [
			{ event: "x", from: 1, to: order === "unordered" ? 3 : 2 },
		];
		for (const dropped of [false, true]) {
			for (const exclusions of [undefined, excluded]) {
				matchedCases.push([
					`${order} trends ${dropped ? "drop-offs" : "conversions"}${exclusions ? ", x excluded" : ""}`,
					{
						...query,
						exclusions,
						conversion_window_s: 3600,
						view: {
							kind: "trends",
							from: 1,
							to: 3,
							interval: "day",
							zone: "UTC",
							week_start: "sunday",
						},
					},
					{ period: 0, dropped },
				]);
			}
		}
		matchedCases.push([
			`${order}, x excluded: step 3's people`,
			{ ...query, exclusions: excluded },
			{ step: 3 },
		]);
		matchedCases.push([
			`${order}, by a property none has, each value its own: step 2's`,
			{
				...query,
				breakdown: {
					property: { type: "event", key: "$browser" },
					limit: 5,
					attribution: { type: "all_events" },
				},
			},
			{ step: 2, kind: 1 },
		]);
		if (order !== "unordered") {
			const optional = {
				...query,
				steps: [{ event: "a" }, { event: "b", optional: true }, { event: "c" }],
			};
			matchedCases.push([`${order}, b optional: step 3's people`, optional, { step: 3 }]);
			matchedCases.push([
				`${order}, b optional, x excluded: step 3's people`,
				{ ...optional, exclusions: excluded },
				{ step: 3 },
			]);
		}
	}
	for (const [name, query, asked] of matchedCases) {
		it(`${name}, each with their matched event`, async () => {
			const cell = { ...asked, matched: true };
			// The rows the actors are listed from: the persons table is not in DataFusion's tables.
			const sqlOf = (dialect: "duckdb" | "r2sql") => {
				const rows = funnelActorRows(query, cell, { ...local, dialect });
				return `WITH ${rows.ctes.join(",\n")}\nSELECT * FROM (${rows.sql}) r ORDER BY actor`;
			};
			const listed = actorsPlan(
				funnelActorRows(query, cell, { project: "test", dialect: "r2sql" }),
				{ limit: 100 },
				{ project: "test", dialect: "r2sql" },
			);
			expect(checkDialect(listed.sql)).toEqual([]);
			expect(unkept(listed)).toEqual([]);
			const duck = exact((await engine.run({ ...listed, sql: sqlOf("duckdb") })).rows);
			const fusion = exact(datafusionWith(sqlOf("r2sql"), tables));
			expect(duck.length, "rows").toBeGreaterThan(0);
			// Each with its event, carried as its key: the step's time and the event's id.
			expect(duck.every((row) => typeof row.mk === "string")).toBe(true);
			expect(new Set(duck.map((row) => row.mk)).size).toBe(duck.length);
			if (listed.sql.includes("WITH RECURSIVE"))
				expect(await staged({ ...listed, sql: sqlOf("r2sql") })).toEqual(duck);
			expect(fusion).toEqual(duck);
		});
	}
});
