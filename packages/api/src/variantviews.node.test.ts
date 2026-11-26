/**
 * An experiment's variants as their visitors saw them (API.md §5.18): a
 * saved experiment's `replays` and `heatmap` routes, their questions asked
 * through `/v0/query`, and the `exposure` filter on `heatmap` and
 * `recordings`, over DuckDB.
 */

import { execFileSync } from "node:child_process";
import { LOCAL_CATALOG, MemoryQueryCache } from "@plovent/query";
import { type Made, type MadeBlock, type MadeHeatmap, madeEngine } from "@plovent/query/made";
import { afterAll, describe, expect, it } from "vitest";
import type { Recordings } from "./recordings.ts";
import { type Json, project } from "./savedexperiments.fixture.ts";

/** A deployment that records: its blocks are never read here, its rows are the engine's. */
const RECORDINGS: Recordings = {
	store: {
		put: async () => {},
		get: async () => null,
		list: async () => [],
		delete: async () => {},
	},
	rows: { emit: async () => {} },
	hide: async () => ({ rows: 0, partitions: 0, delete_files: 0 }),
};

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const done of cleanups) done();
});

const PAGE = "https://example.com/pricing";
const called = (variant: string, extra: Json = {}) => ({
	$feature_flag: "hero",
	$feature_flag_response: variant,
	...extra,
});

/** a and b in test, a converting; c in control with an exception; d a bot's. */
const EVENTS: Made[] = [
	{
		person: "a",
		event: "$feature_flag_called",
		at: "2020-01-11 10:00:00",
		session: "a1",
		properties: called("test"),
	},
	{ person: "a", event: "purchase", at: "2020-01-11 10:05:00", session: "a1" },
	{
		person: "b",
		event: "$feature_flag_called",
		at: "2020-01-12 10:00:00",
		session: "b1",
		properties: called("test"),
	},
	{ person: "b", event: "$rageclick", at: "2020-01-12 10:01:00", session: "b1" },
	{
		person: "c",
		event: "$feature_flag_called",
		at: "2020-01-12 11:00:00",
		session: "c1",
		properties: called("control"),
	},
	{ person: "c", event: "$exception", at: "2020-01-12 11:01:00", session: "c1" },
	{
		person: "d",
		event: "$feature_flag_called",
		at: "2020-01-12 12:00:00",
		session: "d1",
		properties: called("test", { $browser_type: "bot" }),
	},
];

const point = (session: string, at: string, x: number, exposures: string | null): MadeHeatmap => ({
	session_id: session,
	distinct_id: `d-${session.slice(0, 1)}`,
	at,
	x,
	y: 10,
	scale_factor: 16,
	viewport_width: 80,
	viewport_height: 50,
	pointer_target_fixed: false,
	current_url: PAGE,
	type: "click",
	exposures,
});
const TEST = '{"hero":"test"}';
const HEATMAPS: MadeHeatmap[] = [
	point("a1", "2020-01-11 10:01:00", 40, TEST),
	point("b1", "2020-01-12 10:01:00", 40, TEST),
	point("b1", "2020-01-12 10:02:00", 60, TEST),
	point("c1", "2020-01-12 11:01:00", 40, '{"hero":"control"}'),
	point("d1", "2020-01-12 12:01:00", 40, TEST),
];
const BLOCKS: MadeBlock[] = [
	{
		session: "a1",
		block: "x1",
		first: "2020-01-11 09:59:00",
		last: "2020-01-11 10:06:00",
		urls: ["https://example.com/", PAGE],
		exposures: TEST,
	},
	{
		session: "b1",
		block: "x2",
		first: "2020-01-12 10:00:00",
		last: "2020-01-12 10:04:00",
		urls: ["https://example.com/"],
	},
	{
		session: "c1",
		block: "x3",
		first: "2020-01-12 11:00:00",
		last: "2020-01-12 11:05:00",
		urls: [PAGE],
	},
	{
		session: "d1",
		block: "x4",
		first: "2020-01-12 12:00:00",
		last: "2020-01-12 12:05:00",
		urls: [PAGE],
		exposures: TEST,
	},
];

const PURCHASES: Json = { type: "mean", source: { event: "purchase" }, name: "Purchases" };

async function launched(recordings: Recordings | null = RECORDINGS, metric: Json = PURCHASES) {
	const { engine, done } = madeEngine(EVENTS, [], [], HEATMAPS, BLOCKS);
	cleanups.push(done);
	const p = project({
		now: "2020-01-10T00:00:00Z",
		options: {
			engine,
			cache: new MemoryQueryCache(),
			build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
			...(recordings ? { recordings } : {}),
		},
	});
	const made = await p.create({
		name: "Hero",
		feature_flag_key: "hero",
		variants: [
			{ key: "control", rollout_percentage: 50 },
			{ key: "test", rollout_percentage: 50 },
		],
		metrics: [metric],
	});
	const started = await p.action(made.id, "launch");
	expect(started.status, JSON.stringify(started.body)).toBe(200);
	p.clock.now = Date.parse("2020-01-14T00:00:00Z");
	return { p, id: made.id };
}

type Answer = { answer: { results: Json } };

describe.skipIf(!hasDuckDb())("a saved experiment's variants, through the API", () => {
	it("lists a variant's recordings, said converted, filtered by an outcome", async () => {
		const { p, id } = await launched();
		const read = await p.call("GET", `/v0/experiments/${id}/replays?variant=test`);
		expect(read.status, JSON.stringify(read.body)).toBe(200);
		const rows = (read.body as unknown as Answer).answer.results.rows as Json[];
		expect(rows.map((row) => [row.session_id, row.converted, row.error, row.rageclick])).toEqual([
			["b1", false, false, true],
			["a1", true, false, false],
		]);
		expect(rows[1]?.exposures).toEqual({ hero: "test" });
		const only = async (filter: string, variant = "test") =>
			(
				(
					(await p.call("GET", `/v0/experiments/${id}/replays?variant=${variant}&filter=${filter}`))
						.body as unknown as Answer
				).answer.results.rows as Json[]
			).map((row) => row.session_id);
		expect(await only("converted")).toEqual(["a1"]);
		expect(await only("rageclick")).toEqual(["b1"]);
		expect(await only("error", "control")).toEqual(["c1"]);
		// A variant it does not have, and a filter it does not take.
		expect((await p.call("GET", `/v0/experiments/${id}/replays?variant=nope`)).status).toBe(400);
		expect(
			(await p.call("GET", `/v0/experiments/${id}/replays?variant=test&filter=bored`)).status,
		).toBe(400);
		expect((await p.call("GET", `/v0/experiments/${id}/replays`)).status).toBe(400);
		expect((await p.call("GET", "/v0/experiments/999/replays?variant=test")).status).toBe(404);
		// A deployment that does not record has none to list.
		const none = await launched(null);
		const refused = await none.p.call("GET", `/v0/experiments/${none.id}/replays?variant=test`);
		expect(refused.status).toBe(404);
		expect((refused.body as Json).code).toBe("not_configured");
	});

	it("says who converted where the first primary metric is a funnel or a ratio", async () => {
		const metrics: Json[] = [
			{ type: "funnel", steps: [{ event: "purchase" }], name: "Bought" },
			{
				type: "ratio",
				numerator: { event: "purchase" },
				denominator: { event: "$feature_flag_called" },
				name: "Purchases a call",
			},
		];
		for (const metric of metrics) {
			const { p, id } = await launched(RECORDINGS, metric);
			const read = await p.call("GET", `/v0/experiments/${id}/replays?variant=test`);
			expect(read.status, JSON.stringify(read.body)).toBe(200);
			const rows = (read.body as unknown as Answer).answer.results.rows as Json[];
			expect(
				rows.map((row) => [row.session_id, row.converted]),
				String(metric.type),
			).toEqual([
				["b1", false],
				["a1", true],
			]);
			const kept = await p.call(
				"GET",
				`/v0/experiments/${id}/replays?variant=test&filter=not_converted`,
			);
			expect(
				((kept.body as unknown as Answer).answer.results.rows as Json[]).map(
					(row) => row.session_id,
				),
			).toEqual(["b1"]);
			// Its heatmap reads no metric, and answers as before.
			const heatmap = await p.call(
				"GET",
				`/v0/experiments/${id}/heatmap?variant=test&url_exact=${encodeURIComponent(PAGE)}`,
			);
			expect(heatmap.status, JSON.stringify(heatmap.body)).toBe(200);
		}
	});

	it("counts a variant's heatmap per 1,000 of its exposed sessions, with a recording of the page to lay it over", async () => {
		const { p, id } = await launched();
		const read = await p.call(
			"GET",
			`/v0/experiments/${id}/heatmap?variant=test&url_exact=${encodeURIComponent(PAGE)}`,
		);
		expect(read.status, JSON.stringify(read.body)).toBe(200);
		const results = (read.body as unknown as Answer).answer.results;
		// a1 and b1: d1's bot is in no variant.
		expect(results.exposed_sessions).toBe(2);
		expect(results.exposed_people).toBe(2);
		expect(
			(results.rows as Json[]).map((row) => [
				row.pointer_relative_x,
				row.count,
				row.per_1000_sessions,
			]),
		).toEqual([
			[0.5, 2, 1000],
			[0.75, 1, 500],
		]);
		// a1 went to the page; b1 did not.
		expect(results.snapshot).toMatchObject({ session_id: "a1" });
		const control = await p.call("GET", `/v0/experiments/${id}/heatmap?variant=control`);
		const theirs = (control.body as unknown as Answer).answer.results;
		expect(theirs.exposed_sessions).toBe(1);
		expect((theirs.rows as Json[]).map((row) => row.per_1000_sessions)).toEqual([1000]);
		expect(theirs.snapshot).toMatchObject({ session_id: "c1" });
	});

	it("files `heatmap` and `recordings` by the column alone, reading no events", async () => {
		const { p } = await launched();
		const heatmap = await p.call("POST", "/v0/query", {
			kind: "heatmap",
			window: { from: "2020-01-10", to: "2020-01-13" },
			exposure: { flag: "hero", variant: "test" },
		});
		expect(heatmap.status, JSON.stringify(heatmap.body)).toBe(200);
		const points = (heatmap.body as unknown as { results: { rows: Json[] } }).results.rows;
		// d1's too: the column says it, and no events are read to say it was a bot's.
		expect(points.map((row) => [row.pointer_relative_x, row.count])).toEqual([
			[0.5, 3],
			[0.75, 1],
		]);
		const recordings = await p.call("POST", "/v0/query", {
			kind: "recordings",
			window: { from: "2020-01-10", to: "2020-01-13" },
			exposure: { flag: "hero", variant: "test" },
		});
		expect(recordings.status, JSON.stringify(recordings.body)).toBe(200);
		const listed = (recordings.body as unknown as { results: { recordings: Json[] } }).results;
		expect(listed.recordings.map((row) => row.id)).toEqual(["d1", "a1"]);
		const bad = await p.call("POST", "/v0/query", {
			kind: "recordings",
			exposure: { flag: "a b", variant: "test" },
		});
		expect(bad.status).toBe(400);
	});
});
