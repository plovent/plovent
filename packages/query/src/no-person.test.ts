/**
 * No one's events, through DuckDB: what a strict country keeps of a visitor
 * before they agree, each event on its own (`@plovent/cookieless`'s strict
 * counting, `pages`), which ingest gives no person (`NO_PERSON_ID`, its key
 * `NO_PERSON_KEY`). They are counted as events, and as no visitor: a count of
 * people, a funnel, stickiness or a first time leaves them out, from the raw
 * events and from the tables built per person alike.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NO_PERSON_KEY } from "@plovent/schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LOCAL_CATALOG } from "./catalog.ts";
import { DuckDbEngine } from "./duckdb.ts";
import { funnelQuery, readFunnel, type FunnelQuery } from "./funnels.ts";
import type { Fixture, FixtureEvent } from "./questions.fixture.ts";
import { writeFixture } from "./questions.fixture.ts";
import { readRetention, retentionQuery, type RetentionQuery } from "./retention.ts";
import { readStickiness, stickinessQuery, type StickinessQuery } from "./stickiness.ts";
import { readTrend, trendQuery, type TrendMath, type TrendQuery } from "./trends.ts";
import type { BuildOptions } from "./types.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const DAY = 86_400_000;
const START = Date.parse("2026-11-02T00:00:00Z");
const at = (day: number, hour: number) => START + day * DAY + hour * 3_600_000;

let n = 0;
/** An event of a person, in a session; or of no one, in none, as a strict country keeps it. */
function event(person: string | null, name: string, when: number): FixtureEvent {
	n++;
	return {
		event_id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
		event: name,
		timestamp: when,
		person_key: person ?? NO_PERSON_KEY,
		session_id: person ? `s-${person}-${Math.floor((when - START) / DAY)}` : null,
		url: "https://example.com/",
		browser: null,
		properties: person ? {} : { $cookieless_unlinked: true, $process_person_profile: false },
		person_properties: {},
		...(person ? {} : { person_mode: "propertyless" as const }),
	};
}

/**
 * Two people over three days, and no one's events beside theirs: three page
 * views and a signup on the first day, two page views on the second.
 */
const EVENTS: FixtureEvent[] = [
	event("aaaaaaaaaaaaaaaa", "$pageview", at(0, 9)),
	event("aaaaaaaaaaaaaaaa", "signup", at(0, 10)),
	event("aaaaaaaaaaaaaaaa", "$pageview", at(1, 9)),
	event("bbbbbbbbbbbbbbbb", "$pageview", at(0, 11)),
	event("bbbbbbbbbbbbbbbb", "$pageview", at(2, 11)),
	event(null, "$pageview", at(0, 8)),
	event(null, "$pageview", at(0, 12)),
	event(null, "$pageview", at(0, 13)),
	event(null, "signup", at(0, 14)),
	event(null, "$pageview", at(1, 8)),
	event(null, "$pageview", at(1, 12)),
].sort((a, b) => a.timestamp - b.timestamp);

const FIXTURE: Fixture = {
	events: EVENTS,
	overrides: new Map(),
	overrideRows: [],
	persons: ["aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb"].map((key) => ({
		id: key,
		key,
		version: 0,
		properties: {},
		is_deleted: false,
		created_at: START,
		is_identified: true,
		last_seen_at: null,
	})),
};

const WINDOW = { from: new Date(START), to: new Date(START + 3 * DAY) };

describe.skipIf(!hasDuckDb())("no one's events", () => {
	let dir: string;
	let engine: DuckDbEngine;
	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "no-person-"));
		engine = new DuckDbEngine({ tables: writeFixture(FIXTURE, dir) });
	});
	afterAll(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	const RAW: BuildOptions = {
		project: "test",
		catalog: LOCAL_CATALOG,
		dialect: "duckdb",
		source: "raw",
	};
	const ROLLED: BuildOptions = { ...RAW, source: "rollup" };

	async function trend(math: TrendMath, given: BuildOptions, zone = "UTC") {
		const query: TrendQuery = {
			window: WINDOW,
			interval: "day",
			zone,
			week_start: "sunday",
			series: [{ event: "$pageview", math }],
		};
		const plan = trendQuery(query, given);
		const answer = readTrend(query, (await engine.run(plan)).rows);
		return {
			values: answer.lines[0]?.values,
			rolled: plan.derived?.some((read) => read.table === "rollup") ?? false,
		};
	}

	it("are counted as events", async () => {
		expect((await trend("total", RAW)).values).toEqual([5, 3, 1]);
	});

	it.each([
		["from the raw events", RAW, false],
		["from the rollup", ROLLED, true],
	] as const)("are no visitor, %s", async (_, given, rolled) => {
		const unique = await trend("dau", given);
		expect(unique.rolled).toBe(rolled);
		expect(unique.values).toEqual([2, 1, 1]);
		// Each day's people of the week up to it: the two of them.
		expect((await trend("weekly_active", given)).values).toEqual([2, 2, 2]);
	});

	it("are no visitor in another zone, from the rollup", async () => {
		const unique = await trend("dau", ROLLED, "Europe/Berlin");
		expect(unique.rolled).toBe(true);
		expect(unique.values?.reduce((sum, value) => sum + value, 0)).toBe(4);
	});

	it("are counted per person by no one", async () => {
		// Each person's page views a day, averaged: one each, no one's three not among them.
		expect((await trend("avg_count_per_actor", RAW)).values).toEqual([1, 1, 1]);
	});

	it("go through no funnel", async () => {
		const query: FunnelQuery = {
			window: WINDOW,
			steps: [{ event: "$pageview" }, { event: "signup" }],
			conversion_window_s: DAY / 1000,
		};
		const lines = readFunnel(query, (await engine.run(funnelQuery(query, RAW))).rows);
		expect(lines[0]?.persons).toEqual([2, 1]);
	});

	it("are no one stuck to the site", async () => {
		const query: StickinessQuery = {
			window: WINDOW,
			interval: "day",
			zone: "UTC",
			week_start: "sunday",
			series: [{ event: "$pageview" }],
		};
		for (const given of [RAW, ROLLED]) {
			const { lines } = readStickiness(
				query,
				(await engine.run(stickinessQuery(query, given))).rows,
			);
			// Both of them on two of the three days; no one on none.
			expect(lines[0]?.values).toEqual([0, 2, 0]);
		}
	});

	it("make no first time", async () => {
		// Each person's first page view ever, on the day it was: no one's first not among them.
		expect((await trend("first_time_for_user", RAW)).values).toEqual([2, 0, 0]);
	});

	it("are no one retained", async () => {
		const query: RetentionQuery = {
			window: WINDOW,
			interval: "day",
			zone: "UTC",
			week_start: "sunday",
			total_intervals: 3,
			target: { event: "$pageview" },
			returning: { event: "$pageview" },
		};
		for (const given of [RAW, ROLLED]) {
			const cohorts = readRetention(query, (await engine.run(retentionQuery(query, given))).rows);
			// The first day's two, one back the next day and one the day after.
			expect(cohorts[0]?.retained).toEqual([2, 1, 1]);
		}
	});
});
