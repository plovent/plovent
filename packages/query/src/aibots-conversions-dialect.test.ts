/**
 * The visits AI assistants sent, and what they did (the internal plan
 * plan's G2): each session begun in the window by channel type and AI
 * source, converted or not by the goal's event, as Basin SQL takes it, run
 * in DuckDB with exact counts and in DataFusion, its engine, with the same
 * rows; and the rates read from them, each with its Wilson interval.
 */

import { afterAll, describe, expect, it } from "vitest";
import {
	aiConversionsQuery,
	type AiConversionsQuery,
	conversionRate,
	readAiConversions,
} from "./aibots.ts";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import { comparable, datafusionWith, hasDuckDb, hasUv } from "./engines.fixture.ts";
import { type Made, madeEngine, madeFusionTables, sessionId } from "./made.fixture.ts";
import { unkept } from "./project.fixture.ts";
import type { BuildOptions, QueryPlan } from "./types.ts";

const S = (n: number, day = "2026-10-02") => sessionId(n, day);

const view = (
	person: string,
	at: string,
	session: string,
	extra: Record<string, unknown> = {},
): Made => ({
	person,
	event: "$pageview",
	at,
	session,
	properties: { $current_url: "https://shop.test/", $host: "shop.test", ...extra },
});

const signup = (person: string, at: string, session: string, id?: string): Made => ({
	person,
	event: "signed_up",
	at,
	session,
	properties: {},
	...(id ? { id } : {}),
});

const EVENTS: Made[] = [
	// ChatGPT's tag, converted; the sign-up stored twice counts once.
	view("p1", "2026-10-02 10:00:00", S(1), {
		utm_source: "chatgpt.com",
		$referring_domain: "$direct",
	}),
	signup("p1", "2026-10-02 10:05:00", S(1), "s1"),
	signup("p1", "2026-10-02 10:05:00", S(1), "s1"),
	// Perplexity, by referrer, not converted.
	view("p2", "2026-10-02 11:00:00", S(2), { $referring_domain: "www.perplexity.ai" }),
	// Claude, a visitor kept one in four: four sessions, four conversions.
	{
		...view("p3", "2026-10-03 09:00:00", S(3, "2026-10-03"), { $referring_domain: "claude.ai" }),
		sample_interval: 4,
	},
	{ ...signup("p3", "2026-10-03 09:30:00", S(3, "2026-10-03")), sample_interval: 4 },
	// Google search, converted; direct, not; Hacker News, not.
	view("p4", "2026-10-03 12:00:00", S(4, "2026-10-03"), { $referring_domain: "www.google.com" }),
	signup("p4", "2026-10-03 12:10:00", S(4, "2026-10-03")),
	view("p5", "2026-10-04 08:00:00", S(5, "2026-10-04"), { $referring_domain: "$direct" }),
	view("p6", "2026-10-04 08:30:00", S(6, "2026-10-04"), {
		$referring_domain: "news.ycombinator.com",
	}),
	// A sign-up with no view in its session is no visit.
	signup("p7", "2026-10-04 09:00:00", S(7, "2026-10-04")),
	// Begun before the window: not counted, though it converts inside it.
	view("p8", "2026-09-30 23:59:00", S(8, "2026-09-30"), { $referring_domain: "claude.ai" }),
	signup("p8", "2026-10-01 00:10:00", S(8, "2026-09-30")),
];

const WINDOW = { from: new Date("2026-10-01T00:00:00Z"), to: new Date("2026-10-08T00:00:00Z") };
const QUERY: AiConversionsQuery = { window: WINDOW, goal: { event: "signed_up" } };
const GOAL = { event: "signed_up", source: "question" };

function plans(given: BuildOptions): Array<[string, QueryPlan]> {
	return [
		["the goal's sessions by channel and AI source", aiConversionsQuery(QUERY, given)],
		[
			"with a filter on the events",
			aiConversionsQuery(
				{
					...QUERY,
					filters: { type: "event", key: "$host", operator: "exact", value: ["shop.test"] },
				},
				given,
			),
		],
		[
			"with a filter on the session",
			aiConversionsQuery(
				{
					...QUERY,
					filters: {
						type: "session",
						key: "$entry_pathname",
						operator: "exact",
						value: ["/"],
					},
				},
				given,
			),
		],
		[
			"with a filter on the session's channel",
			aiConversionsQuery(
				{
					...QUERY,
					filters: { type: "session", key: "$channel_type", operator: "exact", value: ["AI"] },
				},
				given,
			),
		],
	];
}

describe("the AI conversions read, as Basin SQL takes it", () => {
	for (const [name, plan] of plans({ project: "test", dialect: "r2sql" })) {
		it(name, () => {
			expect(checkDialect(plan.sql)).toEqual([]);
			expect(unkept(plan)).toEqual([]);
		});
	}
	it("reads only the views and the goal's event, by name", () => {
		expect(aiConversionsQuery(QUERY, { project: "test" }).scans?.[0]?.names).toEqual([
			"$pageview",
			"$screen",
			"signed_up",
		]);
	});
});

describe.skipIf(!hasDuckDb())("the AI conversions read, in DuckDB", () => {
	const { engine, done } = madeEngine(EVENTS);
	afterAll(done);

	it("counts each session begun in the window once, by channel and source, converted by the goal", async () => {
		const plan = aiConversionsQuery(QUERY, {
			project: "test",
			catalog: LOCAL_CATALOG,
			dialect: "duckdb",
		});
		const read = readAiConversions((await engine.run(plan)).rows, GOAL);
		// ChatGPT 1 of 1, Perplexity 0 of 1, Claude 4 of 4: 5 of 6.
		expect(read.ai).toMatchObject({ sessions: 6, conversions: 5, rate: 0.8333 });
		// Google 1, direct 0, Hacker News 0: 1 of 3.
		expect(read.rest).toMatchObject({ sessions: 3, conversions: 1, rate: 0.3333 });
		expect(read.ratio).toBe(2.5);
		expect(
			read.sources.map(({ source, sessions, conversions }) => [source, sessions, conversions]),
		).toEqual([
			["claude.ai", 4, 4],
			["chatgpt.com", 1, 1],
			["perplexity.ai", 1, 0],
		]);
		expect(read.sources[0]).toMatchObject({ operator: "Anthropic", product: "Claude" });
		expect(
			Object.fromEntries(
				read.channels.map((one) => [one.channel, [one.sessions, one.conversions]]),
			),
		).toEqual({
			AI: [6, 5],
			"Organic Search": [1, 1],
			Direct: [1, 0],
			"Organic Social": [1, 0],
		});
		// The channels sum to the whole.
		expect(read.channels.reduce((x, one) => x + one.sessions, 0)).toBe(
			read.ai.sessions + read.rest.sessions,
		);
	});

	it("keeps the sessions a session filter passes, beside the goal", async () => {
		const read = async (name: string) => {
			const plan = plans({ project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" }).find(
				([n]) => n === name,
			) as [string, QueryPlan];
			return readAiConversions((await engine.run(plan[1])).rows, GOAL);
		};
		// Every session entered at `/`: as unfiltered.
		const entered = await read("with a filter on the session");
		expect(entered.ai).toMatchObject({ sessions: 6, conversions: 5 });
		expect(entered.rest).toMatchObject({ sessions: 3, conversions: 1 });
		// The AI channel's alone.
		const channel = await read("with a filter on the session's channel");
		expect(channel.ai).toMatchObject({ sessions: 6, conversions: 5 });
		expect(channel.rest).toMatchObject({ sessions: 0, conversions: 0 });
	});
});

describe.skipIf(!hasDuckDb() || !hasUv())("the AI conversions read, in both engines", () => {
	const { engine, done } = madeEngine(EVENTS);
	afterAll(done);
	const local = { project: "test", catalog: LOCAL_CATALOG } as const;
	const duckPlans = plans({ ...local, dialect: "duckdb" });
	const fusionPlans = plans({ ...local, dialect: "r2sql" });
	const tables = madeFusionTables(EVENTS);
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

describe("a conversion rate", () => {
	it("is Wilson's interval about the rate, none without sessions", () => {
		expect(conversionRate(0, 0)).toEqual({
			sessions: 0,
			conversions: 0,
			rate: null,
			interval: null,
		});
		const half = conversionRate(100, 50);
		expect(half.rate).toBe(0.5);
		expect(half.interval).toEqual([0.4038, 0.5962]);
		expect(conversionRate(10, 0).interval?.[0]).toBe(0);
		expect(conversionRate(10, 10).interval?.[1]).toBe(1);
	});

	it("says no ratio where the rest converted none", () => {
		const read = readAiConversions(
			[
				{ channel: "AI", ai_source: "claude.ai", sessions: 2, conversions: 1 },
				{ channel: "Direct", ai_source: null, sessions: 5, conversions: 0 },
			],
			GOAL,
		);
		expect(read.ratio).toBeNull();
		expect(read.ai.rate).toBe(0.5);
	});
});
