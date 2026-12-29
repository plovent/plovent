/**
 * Funnel correlation's SQL in DataFusion, Basin SQL's engine, over the rows
 * DuckDB answers from, with the same answers: each kind, each order, groups
 * and an expression's values, `$autocapture`'s chains, and who each number
 * lists. PostHog's own cases are `correlation.node.test.ts`'s; the SQL is
 * held to PostHog's runner in `correlation.test.ts`.
 */

import { afterAll, describe, expect, it } from "vitest";
import { actorsPlan, matchedEvents } from "./actors.ts";
import { LOCAL_CATALOG } from "./catalog.ts";
import {
	type CorrelationCell,
	type CorrelationQuery,
	correlationActorRows,
	correlationPlan,
	readCorrelation,
} from "./correlation.ts";
import { checkDialect } from "./dialect.ts";
import {
	comparable,
	datafusionWith,
	type FusionTable,
	hasDuckDb,
	hasUv,
	projectTable,
} from "./engines.fixture.ts";
import { EXPRESSION_ROW } from "./filters.ts";
import type { FunnelQuery } from "./funnels.ts";
import {
	type Made,
	type MadeGroup,
	type MadePerson,
	madeEngine,
	madeFusionTables,
} from "./made.fixture.ts";
import type { BuildOptions, QueryPlan } from "./types.ts";
import { unkept } from "./project.fixture.ts";

const minute = (n: number) =>
	new Date(Date.parse("2024-01-02T10:00:00Z") + n * 60_000).toISOString();

/**
 * Twelve people: each signs up, views a page, clicks, and two in three pay;
 * something before and after; their own properties, a group of four, and a
 * session each.
 */
const EVENTS: Made[] = Array.from({ length: 12 }, (_, i): Made[] => {
	const person = `u${i}`;
	const at = (event: string, n: number, more: Partial<Made> = {}): Made => ({
		person,
		event,
		at: minute(i * 5 + n),
		session: `s${i}`,
		groups: { org: `o${i % 4}` },
		...more,
	});
	return [
		at("noise", -30),
		at("signup", 0, {
			properties: { source: i % 3 ? "ads" : "email", $browser: ["Chrome", "Safari"][i % 2] },
		}),
		// The same instant as the first step: not in the stretch.
		at("noise", 0),
		at("viewed", 60, {
			properties: {
				page: `p${i % 4}`,
				n: i % 3,
				flag: i % 2 === 0,
				$current_url: `https://x.com/${i % 2}`,
			},
		}),
		// An exclusion for one in four.
		...(i % 4 === 0 ? [at("oops", 90)] : []),
		at("$autocapture", 120, {
			properties: { $event_type: i % 3 ? "click" : "submit" },
			elements_chain: `a:href="/x${i % 2}"nth-child="0"nth-of-type="1"`,
		}),
		...(i % 3 === 2 ? [] : [at("paid", 180), at("noise", 240)]),
	];
}).flat();

const PERSONS: MadePerson[] = Array.from({ length: 10 }, (_, i) => ({
	key: `u${i}`,
	properties: { plan: i % 2 ? "pro" : "free", seats: i % 4 },
}));

const GROUPS: MadeGroup[] = [
	{ type: "org", key: "o0", properties: { industry: "finance" }, at: "2024-01-01" },
	{ type: "org", key: "o1", properties: { industry: "retail" }, at: "2024-01-01" },
	{ type: "org", key: "o2", properties: { industry: "finance", size: 3 }, at: "2024-01-01" },
];

const FUNNEL: FunnelQuery = {
	window: { from: new Date("2024-01-01T00:00:00Z"), to: new Date("2024-01-04T00:00:00Z") },
	steps: [{ event: "signup" }, { event: "paid" }],
	conversion_window_s: 86_400,
};

/** A session's id, as `aggregation_sql` reads it. */
const SESSIONS: NonNullable<FunnelQuery["aggregation_sql"]> = {
	expression: {
		sql: { r2sql: `${EXPRESSION_ROW}session_id`, duckdb: `${EXPRESSION_ROW}session_id` },
		columns: ["session_id"],
	},
	session: true,
};

/** Each kind, and what its funnel can be. */
function shapes(): Array<[string, CorrelationQuery]> {
	const out: Array<[string, CorrelationQuery]> = [];
	for (const order of ["ordered", "strict", "unordered"] as const) {
		const funnel = { ...FUNNEL, order };
		out.push(
			[`events, ${order}`, { funnel, correlate: "events" }],
			[
				`events of groups, ${order}`,
				{ funnel: { ...funnel, aggregation: "org" }, correlate: "events" },
			],
			[
				`event properties, ${order}`,
				{
					funnel,
					correlate: "event_properties",
					events: ["viewed", "$autocapture"],
					exclude: ["n"],
				},
			],
			[
				`properties named, ${order}`,
				{ funnel, correlate: "properties", properties: ["plan", "missing"] },
			],
			[`every property, ${order}`, { funnel, correlate: "properties", properties: "all" }],
		);
	}
	out.push(
		[
			"events of sessions",
			{ funnel: { ...FUNNEL, aggregation_sql: SESSIONS }, correlate: "events" },
		],
		[
			"events, an optional step",
			{
				funnel: {
					...FUNNEL,
					steps: [{ event: "signup" }, { event: "viewed", optional: true }, { event: "paid" }],
				},
				correlate: "events",
				exclude: ["noise"],
			},
		],
		[
			"events, an exclusion",
			{
				funnel: { ...FUNNEL, exclusions: [{ event: "oops", from: 1, to: 2 }] },
				correlate: "events",
			},
		],
		[
			"a group's properties",
			{ funnel: { ...FUNNEL, aggregation: "org" }, correlate: "properties", properties: "all" },
		],
	);
	return out;
}

/** Who each kind lists: everyone, one side, and a row of each. */
function cells(): Array<[string, CorrelationQuery, CorrelationCell]> {
	return selectors().flatMap(
		([name, query, cell]): Array<[string, CorrelationQuery, CorrelationCell]> => [
			[name, query, cell],
			[name + " with recordings", query, { ...cell, matched: true }],
		],
	);
}

function selectors(): Array<[string, CorrelationQuery, CorrelationCell]> {
	const funnel = FUNNEL;
	return [
		["everyone who entered", { funnel, correlate: "events" }, {}],
		[
			"an event's converters",
			{ funnel, correlate: "events" },
			{ row: { event: "viewed" }, converted: true },
		],
		[
			"a session's",
			{ funnel: { ...funnel, aggregation_sql: SESSIONS }, correlate: "events" },
			{ row: { event: "viewed" } },
		],
		[
			"an event property's",
			{ funnel, correlate: "event_properties", events: ["viewed"] },
			{ row: { event: "viewed", property: "page", value: "p1" }, converted: false },
		],
		[
			"an element chain's",
			{ funnel, correlate: "event_properties", events: ["$autocapture"] },
			{
				row: {
					event: "$autocapture",
					event_type: "click",
					elements_chain: 'a:href="/x1"nth-child="0"nth-of-type="1"',
				},
			},
		],
		[
			"a property's, and its nulls",
			{ funnel, correlate: "properties", properties: ["plan"] },
			{ row: { property: "plan", value: null } },
		],
		[
			"a group's",
			{ funnel: { ...funnel, aggregation: "org" }, correlate: "properties", properties: "all" },
			{ row: { property: "industry", value: "finance" }, converted: true },
		],
	];
}

/** The made rows as DataFusion takes them, with their chains, and people. */
function tables(): Record<string, FusionTable> {
	const made = madeFusionTables(EVENTS, GROUPS);
	const events = made.events as FusionTable;
	return {
		...made,
		events: {
			columns: { ...events.columns, elements_chain: "string" },
			rows: events.rows.map((row, i) => ({
				...row,
				elements_chain: EVENTS[i]?.elements_chain ?? null,
			})),
		},
		persons: projectTable({
			columns: {
				id: "string",
				key: "string",
				version: "int",
				properties: "string",
				is_deleted: "bool",
				is_identified: "bool",
				created_at: "timestamp",
			},
			rows: PERSONS.map((person) => ({
				id: person.key,
				key: person.key,
				version: 0,
				properties: JSON.stringify(person.properties ?? {}),
				is_deleted: false,
				is_identified: true,
				created_at: "2020-01-01 00:00:00",
			})),
		}),
	};
}

describe("funnel correlation's SQL, as Basin SQL takes it", () => {
	for (const [name, query] of shapes()) {
		it(name, () => {
			const plan = correlationPlan(query, { project: "test", dialect: "r2sql" });
			expect(checkDialect(plan.sql)).toEqual([]);
			// And keeps every read to its project, as the tables hold every project's.
			expect(unkept(plan)).toEqual([]);
		});
	}
	for (const [name, query, cell] of cells()) {
		it(`lists ${name}`, () => {
			const rows = correlationActorRows(query, cell, { project: "test", dialect: "r2sql" });
			const plan = actorsPlan(rows, { limit: 100 }, { project: "test", dialect: "r2sql" });
			expect(checkDialect(plan.sql)).toEqual([]);
			expect(unkept(plan)).toEqual([]);
		});
	}
});

describe.skipIf(!hasDuckDb() || !hasUv())("funnel correlation's SQL, in both engines", () => {
	const { engine, done } = madeEngine(EVENTS, GROUPS, PERSONS);
	afterAll(done);
	const local = { project: "test", catalog: LOCAL_CATALOG } as const;
	const duck: BuildOptions = { ...local, dialect: "duckdb" };
	const fusion: BuildOptions = { ...local, dialect: "r2sql" };
	const fused = tables();
	const both = async (build: (given: BuildOptions) => QueryPlan) => {
		const ducked = (await engine.run(build(duck))).rows;
		return { ducked, fusioned: datafusionWith(build(fusion).sql, fused) };
	};

	for (const [name, query] of shapes()) {
		it(name, async () => {
			const { ducked, fusioned } = await both((given) => correlationPlan(query, given));
			expect(ducked.length, "rows").toBeGreaterThan(0);
			expect(comparable(fusioned)).toEqual(comparable(ducked));
			const answer = readCorrelation(query, ducked);
			expect(answer.converted + answer.dropped, "entered").toBeGreaterThan(0);
		});
	}

	for (const [name, query, cell] of cells()) {
		it(`lists ${name}`, async () => {
			const { ducked, fusioned } = await both((given) =>
				actorsPlan(correlationActorRows(query, cell, given), { limit: 100 }, given),
			);
			expect(ducked.length, "actors").toBeGreaterThan(0);
			if (cell.matched) expect(ducked.every((row) => matchedEvents(row).length > 0)).toBe(true);
			// The people's columns are DuckDB's own JSON text: their ids and counts compared.
			const pick = (rows: Array<Record<string, unknown>>) =>
				comparable(
					rows.map((row) => ({
						actor: row.actor,
						events: row.events,
						last_seen: String(row.last_seen),
						matches: matchedEvents(row),
					})),
				);
			expect(pick(fusioned)).toEqual(pick(ducked));
		});
	}
});
