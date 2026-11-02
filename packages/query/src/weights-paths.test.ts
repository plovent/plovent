/**
 * Paths and journeys over a weighted project answer what they would over
 * its people copied (`weights.fixture.ts`): each edge's sessions and their
 * mean time, each step's people, its edges' and drop-offs', and an anchored
 * journey's chains.
 */

import { describe, expect, it } from "vitest";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import { hasDuckDb } from "./engines.fixture.ts";
import type { FunnelQuery } from "./funnels.ts";
import {
	journeysDetailQuery,
	type JourneysQuery,
	journeysQuery,
	readJourneys,
} from "./journeys.ts";
import { PATHS_DEFAULTS, type PathsQuery, pathsQuery, readPaths } from "./paths.ts";
import { FIXTURE_FROM, FIXTURE_TO } from "./questions.fixture.ts";
import { rounded } from "./weights-funnels.test.ts";
import { weightedAndCloned } from "./weights.fixture.ts";

const LOCAL = { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;
const WINDOW = { from: new Date(FIXTURE_FROM), to: new Date(FIXTURE_TO) };

describe.skipIf(!hasDuckDb())("paths over a weighted project and its people copied", () => {
	const { weighted, cloned } = weightedAndCloned();
	const plain = weightedAndCloned(undefined, () => 1).weighted;
	const paths = async (more: Partial<PathsQuery>) => {
		const query: PathsQuery = { window: WINDOW, ...PATHS_DEFAULTS, ...more };
		expect(checkDialect(pathsQuery(query, { project: "test" }).sql)).toEqual([]);
		const plan = pathsQuery(query, LOCAL);
		const [w, c] = await Promise.all([weighted.run(plan), cloned.run(plan)]);
		const got = readPaths(w.rows);
		expect(rounded(got)).toEqual(rounded(readPaths(c.rows)));
		return { got, plan };
	};

	it("counts each edge's sessions, and times them", async () => {
		const { got, plan } = await paths({ edge_limit: 1000 });
		expect(got.length).toBeGreaterThan(0);
		// More than the project holds unweighted: its people are counted as many as they stand for.
		const unweighted = readPaths((await plain.run(plan)).rows);
		const total = (edges: typeof got) => edges.reduce((sum, edge) => sum + edge.value, 0);
		expect(total(got)).toBeGreaterThan(total(unweighted));
		await paths({ edge_limit: 7 });
		await paths({ include_event_types: ["$pageview"], step_limit: 4 });
	});

	it("from a start, to an end, and both", async () => {
		await paths({ include_event_types: ["$pageview"], start_point: "https://ex.com/pricing" });
		await paths({ include_event_types: ["$pageview"], end_point: "https://ex.com/docs" });
		await paths({
			include_event_types: ["$pageview"],
			start_point: "https://ex.com/pricing",
			end_point: "https://ex.com/docs",
			step_limit: 3,
		});
	});

	it("keeps the edges taken as often as asked", async () => {
		const { got } = await paths({ min_edge_weight: 20, edge_limit: 1000 });
		expect(got.every((edge) => edge.value >= 20)).toBe(true);
		await paths({ max_edge_weight: 30, edge_limit: 1000 });
	});

	it("around a funnel's step", async () => {
		const funnel: FunnelQuery = {
			window: WINDOW,
			steps: [{ event: "$pageview" }, { event: "signup" }],
			conversion_window_s: 7 * 86_400,
		};
		let edges = 0;
		for (const type of ["after", "before", "between"] as const) {
			const { got } = await paths({
				funnel: { funnel, step: 2, type, conversion: { value: 7, unit: "day" } },
			});
			edges += got.length;
		}
		expect(edges).toBeGreaterThan(0);
		await paths({
			funnel: {
				funnel,
				step: 2,
				dropped: true,
				type: "after",
				conversion: { value: 7, unit: "day" },
			},
		});
	});
});

describe.skipIf(!hasDuckDb())("journeys over a weighted project and its people copied", () => {
	const { weighted, cloned } = weightedAndCloned();
	const BASE: JourneysQuery = {
		window: WINDOW,
		sources: [
			{ event: "$pageview", naming_property: "$current_url" },
			{ event: "signup" },
			{ event: "click" },
		],
		max_steps: 5,
		max_rows_per_step: 2,
		gap_s: 6 * 3600,
		collapse_repeats: true,
		window_s: 2 * 86_400,
	};
	const journeys = async (query: JourneysQuery) => {
		for (const plan of [
			journeysQuery(query, { project: "test" }),
			journeysDetailQuery(query, { project: "test" }),
		])
			expect(checkDialect(plan.sql)).toEqual([]);
		const grid = journeysQuery(query, LOCAL);
		const detail = journeysDetailQuery(query, LOCAL);
		const [wg, cg, wd, cd] = await Promise.all([
			weighted.run(grid),
			cloned.run(grid),
			weighted.run(detail),
			cloned.run(detail),
		]);
		const got = readJourneys(query, wg.rows, wd.rows);
		expect(got).toEqual(readJourneys(query, cg.rows, cd.rows));
		expect(got.steps.length).toBeGreaterThan(0);
		return got;
	};

	it("counts each step's people, its edges' and its drop-offs'", async () => {
		const got = await journeys(BASE);
		expect(got.edges.some((edge) => edge.any_step_count !== null)).toBe(true);
		await journeys({ ...BASE, collapse_repeats: false, max_steps: 3 });
		await journeys({ ...BASE, max_rows_per_step: 1, excluded: [{ event: "click", label: null }] });
	});

	it("anchored, each chain's people", async () => {
		const start = await journeys({
			...BASE,
			anchor: { type: "start", item: { event: "$pageview", label: "https://ex.com/pricing" } },
		});
		expect(start.prefixes.length).toBeGreaterThan(0);
		await journeys({
			...BASE,
			anchor: { type: "end", item: { event: "signup", label: null } },
		});
	});
});
