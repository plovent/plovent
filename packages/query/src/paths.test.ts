/**
 * Paths, through DuckDB: PostHog's own cases, ported from
 * `products/product_analytics/backend/hogql_queries/paths/test/test_paths_query_runner.py`
 * and `test_paths_query_runner_ee.py` (MIT, (c) PostHog Inc.; not under `ee/`)
 * at 6e7cc9fffbd5e1ec4e3aa947adea9de46aa962c2. Events PostHog's tests
 * create without a time happen in the order created; here, a second apart.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { LOCAL_CATALOG } from "./catalog.ts";
import { checkDialect } from "./dialect.ts";
import { DuckDbEngine } from "./duckdb.ts";
import type { FunnelQuery } from "./funnels.ts";
import {
	type FunnelPaths,
	PATHS_DEFAULTS,
	type PathsQuery,
	pathsActorRows,
	pathsQuery,
	readPaths,
} from "./paths.ts";
import { actorsPlan } from "./actors.ts";
import type { Fixture, FixtureEvent } from "./questions.fixture.ts";
import { writeFixture } from "./questions.fixture.ts";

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

const MINUTE = 60_000;

interface Made {
	/** The person, by any of their distinct ids. */
	person: string;
	event?: string;
	url?: string;
	screen?: string;
	/** ISO, or none for the next second. */
	at?: string;
	properties?: Record<string, unknown>;
	groups?: Record<string, string>;
}

/** PostHog's events, a person each by the distinct ids PostHog gave them. */
function fixture(made: Made[], people: Record<string, string> = {}): Fixture {
	let next = Date.parse("2024-06-01T10:00:00Z");
	const events = made.map((m, i): FixtureEvent => {
		const at = m.at
			? Date.parse(m.at.replace(" ", "T") + (m.at.endsWith("Z") ? "" : "Z"))
			: (next += 1000);
		return {
			event_id: `e${String(i).padStart(4, "0")}`,
			event: m.event ?? "$pageview",
			timestamp: at,
			person_key: people[m.person] ?? m.person,
			session_id: null,
			url: m.url ?? null,
			browser: null,
			properties: {
				...(m.screen === undefined ? {} : { $screen_name: m.screen }),
				...m.properties,
			},
			person_properties: {},
			...(m.groups ? { groups: m.groups } : {}),
		};
	});
	return { events, overrides: new Map(), overrideRows: [], persons: [] };
}

async function paths(made: Fixture, query: Partial<PathsQuery> & Pick<PathsQuery, "window">) {
	const dir = mkdtempSync(join(tmpdir(), "paths-"));
	dirs.push(dir);
	const engine = new DuckDbEngine({ tables: writeFixture(made, dir) });
	const asked: PathsQuery = { ...PATHS_DEFAULTS, ...query };
	expect(checkDialect(pathsQuery(asked, { project: "test" }).sql)).toEqual([]);
	const plan = pathsQuery(asked, { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" });
	return readPaths((await engine.run(plan)).rows);
}

const window = (from: string, to: string) => ({ from: new Date(from), to: new Date(to) });
/** Around the events made without a time. */
const AROUND = window("2024-06-01T00:00:00Z", "2024-06-02T00:00:00Z");
const pairs = (edges: Array<{ source: string; target: string; value: number }>) =>
	edges.map(({ source, target, value }) => [source, target, value]);

describe.skipIf(!hasDuckDb())("paths, as PostHog's tests have it", () => {
	it("lists who took each edge: as many times as its weight, and who left a step or reached one", async () => {
		const made = fixture([
			{ person: "person_1", url: "/", at: "2012-01-14 03:21:34" },
			{ person: "person_1", url: "/about", at: "2012-01-14 03:28:34" },
			{ person: "person_2", url: "/", at: "2012-01-14 03:21:34" },
			{ person: "person_2", url: "/pricing", at: "2012-01-14 03:28:34" },
			{ person: "person_2", url: "/about", at: "2012-01-14 03:29:34" },
			{ person: "person_3", url: "/", at: "2012-01-14 03:21:34" },
			{ person: "person_3", url: "/pricing", at: "2012-01-14 03:28:34" },
		]);
		const dir = mkdtempSync(join(tmpdir(), "paths-"));
		dirs.push(dir);
		const engine = new DuckDbEngine({ tables: writeFixture(made, dir) });
		const local = { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;
		const query: PathsQuery = {
			...PATHS_DEFAULTS,
			window: window("2012-01-08T00:00:00Z", "2012-01-15T03:21:34Z"),
		};
		const edges = readPaths((await engine.run(pathsQuery(query, local))).rows);
		expect(edges.length).toBeGreaterThan(1);
		const who = async (cell: { source?: string; target?: string }) =>
			(await engine.run(actorsPlan(pathsActorRows(query, cell, local), { limit: 100 }, local)))
				.rows;
		for (const edge of edges) {
			const actors = await who({ source: edge.source, target: edge.target });
			expect(
				actors.reduce((n, row) => n + Number(row.events), 0),
				`${edge.source} ${edge.target}`,
			).toBe(edge.value);
		}
		expect((await who({ source: "1_/" })).map((row) => row.actor).sort()).toEqual([
			"person_1",
			"person_2",
			"person_3",
		]);
		expect((await who({ target: "3_/about" })).map((row) => row.actor)).toEqual(["person_2"]);
		expect(
			checkDialect(
				actorsPlan(
					pathsActorRows(query, { source: "1_/" }, { project: "test" }),
					{ limit: 10 },
					{ project: "test" },
				).sql,
			),
		).toEqual([]);
	});

	it("joins each session's pages, a step to the next: test_current_url_paths_and_logic", async () => {
		const made = fixture(
			[
				{ person: "fake", url: "/", at: "2012-01-01 03:21:34" },
				{ person: "fake", url: "/about", at: "2012-01-01 03:21:34" },
				{ person: "person_1", url: "/", at: "2012-01-14 03:21:34" },
				{ person: "person_1", url: "/about", at: "2012-01-14 03:28:34" },
				{ person: "person_2a", url: "/", at: "2012-01-14 03:21:34" },
				{ person: "person_2b", url: "/pricing", at: "2012-01-14 03:28:34" },
				{ person: "person_2a", url: "/about", at: "2012-01-14 03:29:34" },
				{ person: "person_3", url: "/pricing", at: "2012-01-14 03:21:34" },
				{ person: "person_3", url: "/", at: "2012-01-14 03:28:34" },
				{ person: "person_4", url: "/", at: "2012-01-14 03:21:34" },
				{ person: "person_4", url: "/pricing", at: "2012-01-14 03:28:34" },
			],
			{ person_2a: "person_2", person_2b: "person_2" },
		);
		// -7d, at 2012-01-15T03:21:34.
		const got = await paths(made, {
			window: window("2012-01-08T00:00:00Z", "2012-01-15T03:21:34Z"),
		});
		expect(pairs(got)).toEqual([
			["1_/", "2_/pricing", 2],
			["1_/", "2_/about", 1],
			["1_/pricing", "2_/", 1],
			["2_/pricing", "3_/about", 1],
		]);
		// From a week after: nothing.
		expect(
			await paths(made, { window: window("2012-01-22T00:00:00Z", "2012-01-23T00:00:00Z") }),
		).toEqual([]);
	});

	it("takes custom events only: test_custom_event_paths", async () => {
		const made = fixture([
			{ person: "person_1", event: "custom_event_1" },
			{ person: "person_1", event: "custom_event_3" },
			{ person: "person_1", url: "/" },
			{ person: "person_2", event: "custom_event_1" },
			{ person: "person_2", event: "custom_event_2" },
			{ person: "person_2", event: "custom_event_3" },
			{ person: "person_3", event: "custom_event_2" },
			{ person: "person_3", event: "custom_event_1" },
			{ person: "person_4", event: "custom_event_1" },
			{ person: "person_4", event: "custom_event_2" },
		]);
		const got = await paths(made, { window: AROUND, include_event_types: ["custom_event"] });
		expect(pairs(got)).toEqual([
			["1_custom_event_1", "2_custom_event_2", 2],
			["1_custom_event_1", "2_custom_event_3", 1],
			["1_custom_event_2", "2_custom_event_1", 1],
			["2_custom_event_2", "3_custom_event_3", 1],
		]);
	});

	it("takes screens by their names: test_screen_paths", async () => {
		const made = fixture(
			[
				{ person: "person_1", event: "$screen", screen: "/" },
				{ person: "person_1", event: "$screen", screen: "/about" },
				{ person: "person_2b", event: "$screen", screen: "/" },
				{ person: "person_2a", event: "$screen", screen: "/pricing" },
				{ person: "person_2b", event: "$screen", screen: "/about" },
				{ person: "person_3", event: "$screen", screen: "/pricing" },
				{ person: "person_3", event: "$screen", screen: "/" },
				{ person: "person_4", event: "$screen", screen: "/" },
				{ person: "person_4", event: "$screen", screen: "/pricing" },
			],
			{ person_2a: "person_2", person_2b: "person_2" },
		);
		const got = await paths(made, { window: AROUND, include_event_types: ["$screen"] });
		expect(pairs(got).slice(0, 3)).toEqual([
			["1_/", "2_/pricing", 2],
			["1_/", "2_/about", 1],
			["1_/pricing", "2_/", 1],
		]);
	});

	describe("from a start point: test_paths_start", () => {
		const made = fixture(
			[
				{ person: "person_1", url: "/" },
				{ person: "person_1", url: "/about/" },
				{ person: "person_2", url: "/" },
				{ person: "person_2", url: "/pricing/" },
				{ person: "person_2", url: "/about" },
				{ person: "person_3", url: "/pricing" },
				{ person: "person_3", url: "/" },
				{ person: "person_3", url: "/about/" },
				{ person: "person_4", url: "/" },
				{ person: "person_4", url: "/pricing/" },
				{ person: "person_5a", url: "/pricing" },
				{ person: "person_5b", url: "/about" },
				{ person: "person_5a", url: "/pricing/" },
				{ person: "person_5b", url: "/help" },
			],
			{ person_5a: "person_5", person_5b: "person_5" },
		);
		const fromPricing = [
			["1_/pricing", "2_/about", 2],
			["1_/pricing", "2_/", 1],
			["2_/", "3_/about", 1],
			["2_/about", "3_/pricing", 1],
			["3_/pricing", "4_/help", 1],
		];

		it.each(["/pricing", "/pricing/"])("from %s, its trailing slash no matter", async (start) => {
			expect(pairs(await paths(made, { window: AROUND, start_point: start }))).toEqual(fromPricing);
		});

		it("from /", async () => {
			expect(pairs(await paths(made, { window: AROUND, start_point: "/" }))).toEqual([
				["1_/", "2_/about", 2],
				["1_/", "2_/pricing", 2],
				["2_/pricing", "3_/about", 1],
			]);
		});
	});

	it("to an end point, the last steps before it: test_end", async () => {
		const made = fixture([
			...["/1", "/2", "/3/", "/4/", "/5", "/about", "/after/"].map((url, i) => ({
				person: "person_1",
				url,
				at: `2021-05-01T00:0${i + 1}:00Z`,
			})),
			{ person: "person_2", url: "/5", at: "2021-05-01T00:01:00Z" },
			{ person: "person_2", url: "/about", at: "2021-05-01T00:02:00Z" },
			...["/3/", "/4", "/about/", "/after"].map((url, i) => ({
				person: "person_3",
				url,
				at: `2021-05-01T00:0${i + 1}:00Z`,
			})),
		]);
		const expected = [
			["1_/2", "2_/3", 1],
			["1_/3", "2_/4", 1],
			["1_/5", "2_/about", 1],
			["2_/3", "3_/4", 1],
			["2_/4", "3_/about", 1],
			["3_/4", "4_/5", 1],
			["4_/5", "5_/about", 1],
		];
		for (const end of ["/about", "/about/"]) {
			const got = await paths(made, {
				window: window("2021-05-01T00:00:00Z", "2021-05-07T00:00:00Z"),
				end_point: end,
			});
			expect(pairs(got)).toEqual(expected);
			expect(got.every((edge) => edge.average_conversion_time === MINUTE)).toBe(true);
		}
	});

	it("between a start and an end, a long one cut short: test_start_and_end", async () => {
		const made = fixture([
			...["/1", "/2", "/3", "/4", "/5", "/about", "/after"].map((url, i) => ({
				person: "person_1",
				url,
				at: `2021-05-01T00:0${i + 1}:00Z`,
			})),
			{ person: "person_2", url: "/5", at: "2021-05-01T00:01:00Z" },
			{ person: "person_2", url: "/about", at: "2021-05-01T00:02:00Z" },
			...["/3", "/4", "/about", "/after"].map((url, i) => ({
				person: "person_3",
				url,
				at: `2021-05-01T00:0${i + 1}:00Z`,
			})),
		]);
		const range = window("2012-05-01T00:00:00Z", "2021-05-07T00:00:00Z");
		const short = await paths(made, {
			window: range,
			include_event_types: ["$pageview"],
			start_point: "/5",
			end_point: "/about",
		});
		expect(short).toEqual([
			{ source: "1_/5", target: "2_/about", value: 2, average_conversion_time: MINUTE },
		]);
		const long = await paths(made, {
			window: range,
			include_event_types: ["$pageview"],
			start_point: "/2",
			end_point: "/about",
			step_limit: 4,
		});
		expect(long).toEqual([
			{ source: "1_/2", target: "2_/3", value: 1, average_conversion_time: MINUTE },
			{ source: "2_/3", target: "3_...", value: 1, average_conversion_time: MINUTE },
			{ source: "3_...", target: "4_/5", value: 1, average_conversion_time: MINUTE },
			{ source: "4_/5", target: "5_/about", value: 1, average_conversion_time: MINUTE },
		]);
	});

	it("takes so many steps: test_step_limit", async () => {
		const made = fixture(
			["/1", "/2", "/3", "/4"].map((url, i) => ({
				person: "fake",
				url,
				at: [
					"2012-01-01 03:21:34",
					"2012-01-01 03:22:34",
					"2012-01-01 03:24:34",
					"2012-01-01 03:27:34",
				][i],
			})),
		);
		// -7d, at 2012-01-07T03:21:34.
		const range = window("2011-12-31T00:00:00Z", "2012-01-07T03:21:34Z");
		const steps = [
			{ source: "1_/1", target: "2_/2", value: 1, average_conversion_time: MINUTE },
			{ source: "2_/2", target: "3_/3", value: 1, average_conversion_time: 2 * MINUTE },
			{ source: "3_/3", target: "4_/4", value: 1, average_conversion_time: 3 * MINUTE },
		];
		for (const limit of [2, 3, 4]) {
			expect(await paths(made, { window: range, step_limit: limit })).toEqual(
				steps.slice(0, limit - 1),
			);
		}
	});

	it("takes a run of one page as one step, its last: test_removes_duplicates", async () => {
		const made = fixture([
			{ person: "fake", url: "/1", at: "2012-01-01 03:21:34" },
			{ person: "fake", url: "/1", at: "2012-01-01 03:21:54" },
			{ person: "fake", url: "/2", at: "2012-01-01 03:22:34" },
			{ person: "fake", url: "/2/", at: "2012-01-01 03:22:54" },
			{ person: "fake", url: "/3", at: "2012-01-01 03:24:54" },
			{ person: "fake2", url: "/1", at: "2012-01-01 03:21:34" },
			{ person: "fake2", url: "/2/", at: "2012-01-01 03:23:34" },
			{ person: "fake2", url: "/3", at: "2012-01-01 03:27:34" },
		]);
		expect(
			await paths(made, { window: window("2012-01-01T00:00:00Z", "2012-01-02T00:00:00Z") }),
		).toEqual([
			{ source: "1_/1", target: "2_/2", value: 2, average_conversion_time: 1.5 * MINUTE },
			{ source: "2_/2", target: "3_/3", value: 2, average_conversion_time: 3 * MINUTE },
		]);
	});

	it("counts each session, after 30 minutes apart: test_paths_in_window", async () => {
		const made = fixture([
			{ person: "person_1", url: "/", at: "2020-04-14 03:25:34" },
			{ person: "person_1", url: "/about", at: "2020-04-14 03:30:34" },
			{ person: "person_1", url: "/", at: "2020-04-15 03:25:34" },
			{ person: "person_1", url: "/about", at: "2020-04-15 03:30:34" },
		]);
		const got = await paths(made, {
			window: window("2020-04-13T00:00:00Z", "2020-04-16T00:00:00Z"),
		});
		expect(pairs(got)).toEqual([["1_/", "2_/about", 2]]);
	});

	it.each([
		["/pricing/", "/checkout/"],
		["/pricing/", "/checkout"],
		["/pricing", "/checkout/"],
	])(
		"normalizes %s and %s as it does pages: test_paths_start_and_end_trailing_slashes",
		async (start, end) => {
			const made = fixture(
				["person_1", "person_2"].flatMap((person) =>
					["/pricing/", "/about", "/checkout/"].map((url) => ({ person, url })),
				),
			);
			const baseline = await paths(made, {
				window: AROUND,
				start_point: "/pricing",
				end_point: "/checkout",
			});
			expect(baseline.length).toBeGreaterThan(0);
			expect(await paths(made, { window: AROUND, start_point: start, end_point: end })).toEqual(
				baseline,
			);
		},
	);

	it.each([
		["/products", "/products"],
		["/products", "/products/?color=blue"],
		["/#/products", "/#/products?color=blue"],
	])(
		"cuts query strings, then a trailing slash: test_paths_strip_query_string, %s from %s",
		async (base, start) => {
			const made = fixture([
				{ person: "person_1", url: `${base}/?color=red` },
				{ person: "person_1", url: "/checkout" },
				{ person: "person_2", url: `${base}?sort=price` },
				{ person: "person_2", url: "/checkout" },
			]);
			expect(await paths(made, { window: AROUND, start_point: start })).toEqual([]);
			const merged = await paths(made, {
				window: AROUND,
				start_point: start,
				strip_query_string: true,
			});
			expect(pairs(merged)).toEqual([[`1_${base}`, "2_/checkout", 2]]);
		},
	);

	it("excludes pages as cut: test_paths_strip_query_string_excludes_events", async () => {
		const made = fixture(
			["person_1", "person_2"].flatMap((person) =>
				["/products?color=red", "/spam?ref=ad", "/checkout"].map((url) => ({ person, url })),
			),
		);
		const got = await paths(made, {
			window: AROUND,
			include_event_types: ["$pageview"],
			strip_query_string: true,
			exclude_events: ["/spam?ref=ad"],
		});
		expect(pairs(got)).toEqual([["1_/products", "2_/checkout", 2]]);
	});

	it("groups pages by wildcard: test_wildcard_groups_across_people", async () => {
		const made = fixture(
			[
				["p1", "/2/bar/1/foo"],
				["p2", "/bar/2/foo"],
				["p3", "/bar/33/foo"],
			].flatMap(([person, middle]) => [
				{ person: person as string, url: "/1", at: "2012-01-01 03:21:34" },
				{ person: person as string, url: middle, at: "2012-01-01 03:22:34" },
				{ person: person as string, url: "/3", at: "2012-01-01 03:24:34" },
			]),
		);
		const got = await paths(made, {
			window: window("2012-01-01T00:00:00Z", "2012-01-02T00:00:00Z"),
			step_limit: 4,
			include_event_types: ["$pageview"],
			groupings: ["/bar/*/foo"],
		});
		expect(got).toEqual([
			{ source: "1_/1", target: "2_/bar/*/foo", value: 3, average_conversion_time: MINUTE },
			{ source: "2_/bar/*/foo", target: "3_/3", value: 3, average_conversion_time: 2 * MINUTE },
		]);
	});

	it("cleans paths, groups and all: test_path_replacements_apply_capture_group_backreference_alias", async () => {
		const made = fixture([
			{ person: "person_1", url: "/merchant/123/dashboard", at: "2012-01-14 03:21:34" },
			{ person: "person_1", url: "/merchant/123/orders", at: "2012-01-14 03:22:34" },
		]);
		const got = await paths(made, {
			window: window("2012-01-08T00:00:00Z", "2012-01-15T03:21:34Z"),
			cleaning: [{ regex: "/merchant/(\\d+)/(\\w+)", alias: "/m/\\1/\\2" }],
		});
		expect(pairs(got)).toEqual([["1_/m/123/dashboard", "2_/m/123/orders", 1]]);
	});
});

describe("paths' edges, kept only where a first step reaches them: TestClickhousePathsEdgeValidation", () => {
	const BASIC = [
		["1_a", "2_b"],
		["2_b", "3_c"],
		["3_c", "4_d"],
	];
	const BASIC_2 = [
		["1_x", "2_y"],
		["2_y", "3_z"],
	];
	const keep = (edges: string[][]) =>
		readPaths(edges.map(([source, target]) => ({ source, target, value: 1, seconds: 0 }))).map(
			(edge) => [edge.source, edge.target],
		);
	const sorted = (edges: string[][]) => [...edges].sort((a, b) => a.join().localeCompare(b.join()));

	it("test_basic_forest", () => {
		expect(sorted(keep([...BASIC, ...BASIC_2]))).toEqual(sorted([...BASIC, ...BASIC_2]));
	});

	it("test_basic_forest_with_dangling_edges", () => {
		const dangling = [
			["2_w", "3_z"],
			["3_x", "4_d"],
			["2_xxx", "3_yyy"],
		];
		expect(sorted(keep([...BASIC, ...BASIC_2, ...dangling]))).toEqual(
			sorted([...BASIC, ...BASIC_2]),
		);
	});

	it("test_basic_forest_with_dangling_and_cross_edges", () => {
		const more = [
			["2_w", "3_z"],
			["3_x", "4_d"],
			["2_y", "3_c"],
		];
		expect(sorted(keep([...BASIC, ...BASIC_2, ...more]))).toEqual(
			sorted([...BASIC, ...BASIC_2, ["2_y", "3_c"]]),
		);
	});

	it("test_no_start_point", () => {
		const edges = [...BASIC.slice(1), ...BASIC_2, ["2_w", "3_z"], ["3_x", "4_d"]];
		expect(sorted(keep(edges))).toEqual(sorted(BASIC_2));
	});
});

describe.skipIf(!hasDuckDb())(
	"paths around a funnel's step, as PostHog's `funnelPathsFilter`",
	() => {
		// `TestClickhousePathsFunnelSource`'s events: one through both steps, a
		// page before, between and after; another through the first alone.
		const SOURCE = (group: boolean) => {
			const at = (person: string, time: string, event: string, url?: string): Made => ({
				person,
				event,
				at: `2021-05-01T${time}:00Z`,
				...(url ? { url } : {}),
				...(group ? { groups: { organization: `org:${person}` } } : {}),
			});
			return fixture([
				at("completed", "01:00", "$pageview", "/before"),
				at("completed", "01:01", "step one"),
				at("completed", "01:02", "$pageview", "/between"),
				at("completed", "01:03", "step two"),
				at("completed", "01:04", "$pageview", "/after"),
				at("incomplete", "03:00", "$pageview", "/before"),
				at("incomplete", "03:01", "step one"),
				at("incomplete", "03:02", "$pageview", "/after"),
			]);
		};
		const MAY = window("2021-05-01T00:00:00Z", "2021-05-07T23:59:59Z");
		const funnelOf = (aggregation?: string, days = 7): FunnelQuery => ({
			window: MAY,
			steps: [{ event: "step one" }, { event: "step two" }],
			conversion_window_s: days * 86_400,
			...(aggregation ? { aggregation } : {}),
		});
		const around = (
			made: Fixture,
			funnel: Omit<FunnelPaths, "funnel" | "conversion"> & Partial<FunnelPaths>,
		) =>
			paths(made, {
				window: MAY,
				include_event_types: ["$pageview", "custom_event"],
				funnel: { funnel: funnelOf(), conversion: { value: 7, unit: "day" }, ...funnel },
			});

		const CASES: Array<[FunnelPaths["type"], number, Array<[string, string, number]>]> = [
			["after", 2, [["1_step two", "2_/after", 1]]],
			// Both reach step one: the only one where the second's events are kept.
			["before", 1, [["1_/before", "2_step one", 2]]],
			[
				"between",
				2,
				[
					["1_step one", "2_/between", 1],
					["2_/between", "3_step two", 1],
				],
			],
		];
		it.each(CASES)(
			"by person, %s step %i: test_funnel_paths_session_aggregation's events",
			async (type, step, expected) => {
				expect(pairs(await around(SOURCE(false), { type, step }))).toEqual(expected);
			},
		);
		it.each(CASES)(
			"by group, %s step %i: test_funnel_paths_group_aggregation",
			async (type, step, expected) => {
				expect(
					pairs(await around(SOURCE(true), { type, step, funnel: funnelOf("organization") })),
				).toEqual(expected);
			},
		);

		it("after a drop-off, from a conversion window after the step before; a session then as long", async () => {
			const made = fixture([
				{ person: "a", event: "step one", at: "2021-05-01T00:00:00Z" },
				{ person: "a", url: "/soon", at: "2021-05-01T12:00:00Z" },
				{ person: "a", url: "/later", at: "2021-05-02T00:00:00Z" },
				// Hours apart, and still the same session: the funnel's day is the gap.
				{ person: "a", url: "/again", at: "2021-05-02T20:00:00Z" },
				{ person: "b", event: "step one", at: "2021-05-01T00:00:00Z" },
				{ person: "b", event: "step two", at: "2021-05-01T01:00:00Z" },
				{ person: "b", url: "/converted", at: "2021-05-02T02:00:00Z" },
				{ person: "b", url: "/too", at: "2021-05-02T03:00:00Z" },
			]);
			const got = await around(made, {
				type: "after",
				step: 2,
				dropped: true,
				funnel: funnelOf(undefined, 1),
				conversion: { value: 1, unit: "day" },
			});
			expect(pairs(got)).toEqual([["1_/later", "2_/again", 1]]);
		});

		it("after a drop-off, a month as ClickHouse adds one: to the same day of the next", async () => {
			const made = fixture([
				{ person: "a", event: "step one", at: "2021-01-31T00:00:00Z" },
				// February has 28 days: a month on is 2021-02-28, not 31 days on.
				{ person: "a", url: "/feb", at: "2021-02-28T00:00:00Z" },
				{ person: "a", url: "/next", at: "2021-03-01T00:00:00Z" },
			]);
			const year = window("2021-01-01T00:00:00Z", "2021-03-31T00:00:00Z");
			const got = await paths(made, {
				window: year,
				funnel: {
					funnel: { ...funnelOf(undefined, 31), window: year },
					type: "after",
					step: 2,
					dropped: true,
					conversion: { value: 1, unit: "month" },
				},
			});
			expect(pairs(got)).toEqual([["1_/feb", "2_/next", 1]]);
		});

		it("between a drop-off's two steps before it", async () => {
			const made = fixture([
				{ person: "a", url: "/first", at: "2021-05-01T00:00:00Z" },
				{ person: "a", event: "step one", at: "2021-05-01T00:01:00Z" },
				{ person: "a", url: "/mid", at: "2021-05-01T00:02:00Z" },
				{ person: "a", event: "step two", at: "2021-05-01T00:03:00Z" },
				{ person: "a", url: "/gone", at: "2021-05-01T00:04:00Z" },
			]);
			const funnel = {
				...funnelOf(),
				steps: [{ event: "step one" }, { event: "step two" }, { event: "step three" }],
			};
			const got = await around(made, { type: "between", step: 3, dropped: true, funnel });
			expect(pairs(got)).toEqual([
				["1_step one", "2_/mid", 1],
				["2_/mid", "3_step two", 1],
			]);
		});

		it("lists who took an edge, as a path's actors are", async () => {
			const made = SOURCE(false);
			const dir = mkdtempSync(join(tmpdir(), "paths-"));
			dirs.push(dir);
			const engine = new DuckDbEngine({ tables: writeFixture(made, dir) });
			const query: PathsQuery = {
				...PATHS_DEFAULTS,
				window: MAY,
				include_event_types: ["$pageview", "custom_event"],
				funnel: {
					funnel: funnelOf(),
					type: "before",
					step: 1,
					conversion: { value: 7, unit: "day" },
				},
			};
			const local = { project: "test", catalog: LOCAL_CATALOG, dialect: "duckdb" } as const;
			const plan = actorsPlan(
				pathsActorRows(query, { source: "1_/before" }, local),
				{ limit: 10 },
				local,
			);
			expect(
				checkDialect(
					actorsPlan(
						pathsActorRows(query, { source: "1_/before" }, { project: "test" }),
						{ limit: 10 },
						{ project: "test" },
					).sql,
				),
			).toEqual([]);
			const rows = (await engine.run(plan)).rows.map((row) => row.actor).sort();
			expect(rows).toEqual(["completed", "incomplete"]);
		});
	},
);
