/**
 * Journeys' SQL as Basin SQL takes it, and run in DataFusion, its engine,
 * over the rows DuckDB answers from, with the same answers: the grid, its
 * edges' counts at any step and its anchored chains, and the people behind
 * its elements. PostHog's own cases are the API's (`journeys.node.test.ts`).
 */

import { afterAll, describe, expect, it } from "vitest";
import { actorsPlan } from "./actors.ts";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import { comparable, datafusionWith, hasDuckDb, hasUv, projectTable } from "./engines.fixture.ts";
import {
	type JourneyElement,
	type JourneysQuery,
	journeysActorRows,
	journeysDetailQuery,
	journeysQuery,
} from "./journeys.ts";
import { type Made, madeEngine, madeFusionTables } from "./made.fixture.ts";
import type { BuildOptions, QueryPlan } from "./types.ts";
import { unkept } from "./project.fixture.ts";

const at = (minutes: number) =>
	new Date(Date.parse("2023-03-10T10:00:00Z") + minutes * 60_000).toISOString();
const did = (person: string, event: string, minute: number, properties = {}): Made => ({
	person,
	session: `s-${person}`,
	event,
	at: at(minute),
	properties,
});
const view = (person: string, minute: number, pathname: string) =>
	did(person, "$pageview", minute, { $pathname: pathname });

/** Journeys that repeat, split at a gap, run past the grid, and share and miss items. */
const EVENTS: Made[] = [
	view("p1", 0, "/"),
	view("p1", 5, "/item/1"),
	view("p1", 6, "/item/2"),
	view("p1", 10, "/pricing"),
	view("p1", 90, "/"),
	view("p1", 95, "/about"),
	view("p2", 0, "/"),
	view("p2", 5, "/pricing"),
	view("p2", 10, "/signup"),
	did("p2", "signed up", 12, { plan: "pro" }),
	view("p3", 0, "/about"),
	view("p3", 4, "/"),
	view("p3", 8, "/item/3"),
	view("p3", 12, "/pricing"),
	view("p3", 16, "/signup"),
	view("p3", 20, "/login"),
	view("p4", 0, "/"),
	did("p4", "signed up", 3),
	view("p4", 6, "/pricing"),
	view("p5", 0, "/pricing"),
	view("p5", 2, "/"),
	view("p5", 50, "/pricing"),
];

const BASE: JourneysQuery = {
	window: { from: new Date("2023-03-01T00:00:00Z"), to: new Date("2023-04-01T00:00:00Z") },
	sources: [{ event: "$pageview", naming_property: "$pathname" }, { event: "signed up" }],
	max_steps: 5,
	max_rows_per_step: 2,
	gap_s: 30 * 60,
	collapse_repeats: true,
	window_s: 30 * 60,
	cleaning: [{ regex: "/item/\\d+", alias: "/item/<id>" }],
};

const SHAPES: Array<[string, JourneysQuery]> = [
	["unanchored", BASE],
	["unanchored, repeats kept, three steps", { ...BASE, collapse_repeats: false, max_steps: 3 }],
	[
		"unanchored, one row, an item left out",
		{ ...BASE, max_rows_per_step: 1, excluded: [{ event: "$pageview", label: "/about" }] },
	],
	[
		"from the home page",
		{ ...BASE, anchor: { type: "start", item: { event: "$pageview", label: "/" } } },
	],
	[
		"up to the pricing page",
		{ ...BASE, anchor: { type: "end", item: { event: "$pageview", label: "/pricing" } } },
	],
];

const ELEMENTS: Array<[string, JourneyElement, number]> = [
	["a node", { type: "node", step: 2, item: { event: "$pageview", label: "/pricing" } }, 0],
	["the other row", { type: "other", step: 2 }, 0],
	["the drop-offs", { type: "drop_off", step: 3 }, 0],
	["an edge into other", { type: "edge", step: 1, source: { event: "$pageview", label: "/" } }, 0],
	[
		"an edge at any step",
		{
			type: "any_step_edge",
			source: { event: "$pageview", label: "/" },
			target: { event: "$pageview", label: "/pricing" },
		},
		0,
	],
	[
		"a chain",
		{
			type: "chain",
			chain: [
				{ event: "$pageview", label: "/" },
				{ event: "$pageview", label: "/pricing" },
			],
		},
		3,
	],
];

function plans(given: BuildOptions): Array<[string, QueryPlan]> {
	return [
		...SHAPES.flatMap(([name, query]): Array<[string, QueryPlan]> => [
			[`${name}: the grid`, journeysQuery(query, given)],
			[
				`${name}: ${query.anchor ? "the chains" : "the edges at any step"}`,
				journeysDetailQuery(query, given),
			],
		]),
		...ELEMENTS.flatMap(([name, element, shape]) =>
			[false, true].map((matched): [string, QueryPlan] => [
				`the people of ${name}${matched ? " with recordings" : ""}`,
				actorsPlan(
					journeysActorRows((SHAPES[shape] as [string, JourneysQuery])[1], element, given, matched),
					{ limit: 100 },
					given,
				),
			]),
		),
	];
}

describe("journeys' SQL, as Basin SQL takes it", () => {
	for (const [name, plan] of plans({ project: "test", dialect: "r2sql" })) {
		it(name, () => {
			expect(checkDialect(plan.sql)).toEqual([]);
			// And keeps every read to its project, as the tables hold every project's.
			expect(unkept(plan)).toEqual([]);
		});
	}
});

describe.skipIf(!hasDuckDb() || !hasUv())("journeys' SQL, in both engines", () => {
	const persons = [...new Set(EVENTS.map((event) => event.person))].map((key) => ({ key }));
	const { engine, done } = madeEngine(EVENTS, [], persons);
	afterAll(done);
	const local = { project: "test", catalog: LOCAL_CATALOG } as const;
	const duckPlans = plans({ ...local, dialect: "duckdb" });
	const fusionPlans = plans({ ...local, dialect: "r2sql" });
	const tables = {
		...madeFusionTables(EVENTS),
		persons: projectTable({
			columns: {
				id: "string" as const,
				key: "string" as const,
				version: "int" as const,
				properties: "string" as const,
				is_deleted: "bool" as const,
				created_at: "timestamp" as const,
				is_identified: "bool" as const,
				last_seen_at: "timestamp" as const,
			},
			rows: persons.map((person) => ({
				id: person.key,
				key: person.key,
				version: 0,
				properties: "{}",
				is_deleted: false,
				created_at: "2020-01-01 00:00:00",
				is_identified: true,
				last_seen_at: null,
			})),
		}),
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
