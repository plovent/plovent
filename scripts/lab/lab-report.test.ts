import { describe, expect, it } from "vitest";
import { emptyHistogram, record } from "../../packages/lab/src/histogram.ts";
import type { Cell, SendKind, Summary } from "../../packages/lab/src/summary.ts";
import { perMillion, priced, type ResourceUse, split } from "./cost.ts";
import { renderHtml } from "./html.ts";
import { allSends, buildReport, cellReport, readSummary } from "./model.ts";
import {
	arrivalColumn,
	byCell,
	GAPS,
	gapQuery,
	landedQuery,
	orderQuery,
	storedQuery,
	toRecords,
} from "./sql.ts";

const histogramOf = (values: number[]) => {
	const h = emptyHistogram();
	for (const v of values) record(h, v);
	return h;
};

const kinds = (first: number, teardown = 0, retry = 0, resend = 0): Record<SendKind, number> => ({
	first,
	teardown,
	retry,
	resend,
	"resend-1m": 0,
	"resend-5m": 0,
	"resend-15m": 0,
});

function cell(
	arm: string,
	scenario: string,
	latencies: number[],
	statuses: Record<string, number>,
): Cell {
	return {
		arm,
		scenario,
		visitors: 10,
		requests: kinds(80, 20),
		events: kinds(800, 200),
		distinctEvents: 100,
		abandonedEvents: 1,
		statuses,
		latency: {
			first: histogramOf(latencies),
			teardown: histogramOf(latencies.map((v) => v * 2)),
			retry: emptyHistogram(),
			resend: emptyHistogram(),
			"resend-1m": emptyHistogram(),
			"resend-5m": emptyHistogram(),
			"resend-15m": emptyHistogram(),
		},
		queue: histogramOf([0, 1, 2]),
		server: { ingest: histogramOf(latencies.map((v) => v / 2)) },
		errors: statuses["503"]
			? { http_503: { count: statuses["503"], sample: "Temporarily unavailable" } }
			: {},
	};
}

const SUMMARY: Summary = {
	version: 1,
	config: {
		run: "r1",
		target: "https://plovent-lab.example.workers.dev",
		token: "phc_x",
		arms: ["a", "c"],
		scenarios: ["mpa", "spa"],
		eventsPerCell: 100,
		stages: [{ name: "peak", eventsPerSecond: 2000, share: 1 }],
		regions: ["enam"],
		workersPerRegion: 1,
		concurrency: 10,
		seed: 1,
	},
	startedAt: "2026-10-29T10:00:00.000Z",
	finishedAt: "2026-10-29T10:10:00.000Z",
	stages: [{ name: "peak", startedAt: null, endedAt: null, eventsSent: 400 }],
	generator: { queueP95Ms: 2, saturated: false },
	warnings: [],
	cells: [
		cell("a", "mpa", [100, 200, 300, 400], { "200": 100 }),
		cell("c", "mpa", [120, 220, 320, 900], { "200": 98, "503": 2 }),
		cell("a", "spa", [50, 60], { "200": 100 }),
		cell("c", "spa", [55, 65], { "200": 100 }),
	],
	workers: {},
};

describe("the summary", () => {
	it("reads version 1 and refuses any other", () => {
		expect(readSummary(JSON.stringify(SUMMARY)).cells).toHaveLength(4);
		expect(() => readSummary(JSON.stringify({ ...SUMMARY, version: 2 }))).toThrow("version 2");
	});

	it("merges a cell's sends of every kind into one histogram", () => {
		const all = allSends(SUMMARY.cells[0] as Cell);
		expect(all.n).toBe(8);
		expect(all.max).toBe(800);
	});
});

describe("the table's questions", () => {
	it("finds a run's rows by the lab's properties, which survive a cookieless distinct id", () => {
		const sql = storedQuery("r1");
		expect(sql).toContain("WHERE properties.lab_run = 'r1'");
		expect(sql).toContain("properties.lab_arm AS arm, properties.lab_scenario AS scenario");
		expect(sql).toContain("GROUP BY arm, scenario");
		expect(sql).not.toContain("distinct_id");
	});

	it("refuses a run name that would break out of its literal", () => {
		expect(() => storedQuery("r1'; DROP")).toThrow("lab names");
	});

	it("checks each visitor's order, each event once, and reads quantiles or, failing those, means", () => {
		expect(orderQuery("r1")).toContain(
			"lag(seq) OVER (PARTITION BY visitor ORDER BY arrived, seq)",
		);
		expect(orderQuery("r1")).toContain("properties.lab_visitor AS visitor");
		expect(landedQuery("r1", "created_at", "epoch")).toContain("approx_percentile_cont(ms, 0.95)");
		expect(landedQuery("r1", "created_at", "iso", true)).toContain("avg(ms) AS mean");
		expect(() => landedQuery("r1", "x; --", "epoch")).toThrow("not a column");
	});

	it("measures to the sink's own arrival where the schema has it", () => {
		expect(arrivalColumn(["uuid", "created_at", "__ingest_ts"])).toBe("__ingest_ts");
		expect(arrivalColumn(["uuid", "created_at"])).toBe("created_at");
	});

	it("shapes an answer into records by cell, numbers as numbers", () => {
		const answer = {
			columns: ["arm", "scenario", "rows", "events"],
			rows: [["a", "mpa", "110", 98]],
		};
		expect(toRecords(answer)).toEqual([{ arm: "a", scenario: "mpa", rows: 110, events: 98 }]);
		expect(byCell(answer).get("a/mpa")?.rows).toBe(110);
	});
});

describe("a cell's report", () => {
	it("counts copies as rows past each event's first, and losses against what was taken", () => {
		const report = cellReport(SUMMARY.cells[0] as Cell, {
			stored: new Map([["a/mpa", { rows: 110, events: 98 }]]),
			order: new Map([["a/mpa", { checked: 98, by_arrival: 3, by_timestamp: 0 }]]),
		});
		expect(report.stored).toEqual({
			rows: 110,
			events: 98,
			copies: 12,
			losses: 1,
			lossesUpTo: 1,
			expected: 99,
			expectedByGenerator: false,
		});
		expect(report.order).toEqual({ checked: 98, byArrival: 3, byTimestamp: 0 });
		expect(report.landed).toBeNull();
		expect(report.cost).toBeNull();
	});

	it("counts losses as a range where restarts cut visits off, and against the generator's own expected count", () => {
		const cut = { ...(SUMMARY.cells[0] as Cell), orphanedEvents: 10, expectedEvents: 80 };
		const report = cellReport(cut, { stored: new Map([["a/mpa", { rows: 75, events: 75 }]]) });
		expect(report.stored).toMatchObject({
			losses: 0,
			lossesUpTo: 5,
			expected: 80,
			expectedByGenerator: true,
		});
		expect(
			renderHtml(
				buildReport(
					{ ...SUMMARY, cells: [cut] },
					{
						stored: new Map([["a/mpa", { rows: 75, events: 75 }]]),
					},
				),
			),
		).toContain("<td>0–5</td>");
	});

	it("counts answers other than 200 as failed", () => {
		expect(cellReport(SUMMARY.cells[1] as Cell, {}).failed).toBe(2);
	});
});

describe("cost", () => {
	const resource = (over: Partial<ResourceUse>): ResourceUse => ({
		kind: "objects",
		name: "DedupeDO",
		use: { objectRequests: 2_000_000 },
		extra: { gbSeconds: 1_000_000, rowsRead: 0, rowsWritten: 1_000_000 },
		arms: [],
		by: "requests",
		accountWide: false,
		...over,
	});
	const weights = [
		{ arm: "a", scenario: "mpa", requests: 100, events: 1000 },
		{ arm: "c", scenario: "mpa", requests: 300, events: 1000 },
	];

	it("prices Durable Objects' duration and rows beside bill.ts's meters", () => {
		// $0.15 × 2 + $12.50 × 1 + $1.00 × 1
		expect(priced(resource({}))).toBeCloseTo(13.8, 5);
	});

	it("splits a resource over its arms' cells by requests, every dollar charged once", () => {
		const { byCell: cells, unsplit } = split([resource({})], weights);
		expect(cells.get("a/mpa")?.["objects:DedupeDO"]).toBeCloseTo(13.8 * 0.25, 5);
		expect(cells.get("c/mpa")?.["objects:DedupeDO"]).toBeCloseTo(13.8 * 0.75, 5);
		expect(unsplit).toBe(0);
	});

	it("charges an arm's own resource to that arm alone, and keeps what no cell used apart", () => {
		const { byCell: cells, unsplit } = split(
			[resource({ arms: ["c"] }), resource({ arms: ["z"], name: "Other" })],
			weights,
		);
		expect(cells.get("a/mpa")).toBeUndefined();
		expect(cells.get("c/mpa")?.["objects:DedupeDO"]).toBeCloseTo(13.8, 5);
		expect(unsplit).toBeCloseTo(13.8, 5);
	});

	it("scales to a million events", () => {
		expect(perMillion(0.5, 250_000)).toBe(2);
		expect(perMillion(1, 0)).toBeNull();
	});
});

describe("the page", () => {
	const cost = split(
		[
			{
				kind: "worker",
				name: "plovent-lab",
				use: { workerRequests: 1_000_000 },
				extra: { gbSeconds: 0, rowsRead: 0, rowsWritten: 0 },
				arms: [],
				by: "requests",
				accountWide: false,
			},
		],
		SUMMARY.cells.map((c) => ({
			arm: c.arm,
			scenario: c.scenario,
			requests: 100,
			events: c.distinctEvents,
		})),
	);
	const report = buildReport(SUMMARY, {
		stored: new Map([
			["a/mpa", { rows: 100, events: 99 }],
			["c/mpa", { rows: 99, events: 99 }],
		]),
		cost,
	});

	it("names each arm's worst case and where", () => {
		const c = report.worst.find((w) => w.arm === "c");
		expect(c?.failed).toEqual({ value: 2, scenario: "mpa" });
		expect(c?.perMillionEvents).toBeCloseTo((0.3 / 2 / 200) * 1e6, 5);
	});

	it("renders every scenario's arms, marking each column's best and worst, with nothing missing shown as such", () => {
		const html = renderHtml(report);
		expect(html).toContain("<title>Ingest lab r1</title>");
		expect(html).toContain("<h2>mpa</h2>");
		expect(html).toContain("<h2>spa</h2>");
		expect(html).toContain('class="worst"');
		expect(html).toContain('class="best"');
		expect(html).not.toMatch(/undefined|NaN/);
		expect(html).toContain("Temporarily unavailable");
	});
});

describe("late copies", () => {
	it("buckets each event's copies by how late its last copy arrived", () => {
		const sql = gapQuery("r1");
		expect(GAPS.map((gap) => gap.name)).toEqual(["under 1 m", "1–5 m", "5–15 m", "over 15 m"]);
		expect(sql).toContain("GROUP BY arm, scenario, uuid");
		expect(sql).toContain("HAVING count(*) > 1");
		expect(sql).toContain("gap_ms >= 300000 AND gap_ms < 900000 THEN copies ELSE 0 END) AS gap_2");
		expect(sql).toContain("gap_ms >= 900000 THEN copies ELSE 0 END) AS gap_3");
	});

	it("reads them per cell, beside the resends the scenario sent on purpose", () => {
		const late = {
			...cell("c", "late-retry", [100], { "200": 10 }),
			requests: { ...kinds(10), "resend-1m": 4, "resend-15m": 2 },
		};
		const report = cellReport(late, {
			gaps: new Map([["c/late-retry", { gap_0: 1, gap_1: 3, gap_2: 0, gap_3: 2 }]]),
		});
		expect(report.copiesByGap).toEqual([1, 3, 0, 2]);
		expect(report.resendsSent).toEqual({ "resend-1m": 4, "resend-15m": 2 });
		expect(report.queue?.n).toBe(3);
		const html = renderHtml(
			buildReport(
				{ ...SUMMARY, config: { ...SUMMARY.config, scenarios: ["late-retry"] }, cells: [late] },
				{
					gaps: new Map([["c/late-retry", { gap_0: 1, gap_1: 3, gap_2: 0, gap_3: 2 }]]),
				},
			),
		);
		expect(html).toContain("Copies by arrival gap");
		expect(html).toContain("Sent resend-15m");
	});
});

describe("the generator's health", () => {
	const slow = (cell: Cell, p95: number): Cell => ({
		...cell,
		queue: histogramOf([p95, p95, p95]),
	});

	it("names the scenarios whose generator wait was high, their latencies loose and their arms comparable", () => {
		const report = buildReport(
			{
				...SUMMARY,
				generator: { queueP95Ms: 180, saturated: true },
				warnings: ["region apac lagged"],
				cells: SUMMARY.cells.map((one) => (one.scenario === "mpa" ? slow(one, 180) : one)),
			},
			{},
		);
		expect(report.waits.find((w) => w.scenario === "mpa")?.loose).toBe(true);
		expect(report.waits.find((w) => w.scenario === "spa")?.loose).toBe(false);
		const html = renderHtml(report);
		expect(html.indexOf("Read this first")).toBeLessThan(html.indexOf("Each arm's worst case"));
		expect(html).toMatch(/over 50 ms at p95 for a connection in mpa \(\d+ ms\)/);
		expect(html).toContain("comparisons between arms within each hold");
		expect(html).not.toContain("failed.");
		expect(html).toContain("From the load generator: region apac lagged");
		expect(html).toContain("Generator wait by scenario");
	});

	it("leaves the banner out of a healthy run", () => {
		expect(renderHtml(buildReport(SUMMARY, {}))).not.toContain("Read this first");
	});

	it("says what every arm is, i among them", () => {
		const html = renderHtml(
			buildReport({ ...SUMMARY, config: { ...SUMMARY.config, arms: ["a", "c", "i"] } }, {}),
		);
		expect(html).toContain('<code>i</code> <span class="arm">stored in the buffer');
		expect(html).toContain('<code>a</code> <span class="arm">inline, no dedupe');
	});
});
