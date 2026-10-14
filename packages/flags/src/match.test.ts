/**
 * Event filters run on one event against the same as SQL, through DuckDB,
 * over the question model's made-up events: every operator, on strings,
 * numbers, numbers as text, booleans, empty strings, JSON nulls, missing
 * properties, and a property promoted to a column.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DIALECTS,
	type FilterNode,
	filterSql,
	LOCAL_CATALOG,
	type PropertyFilter,
} from "@plovent/query";
import { DuckDbEngine } from "@plovent/query/duckdb";
import { ELEMENT_CASES } from "@plovent/query/elements";
import { type Fixture, makeFixture, writeFixture } from "@plovent/query/fixture";
import type { Event } from "@plovent/schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eventRow, matchEvent, runnable } from "./match.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const f = (key: string, operator: PropertyFilter["operator"], value?: unknown): PropertyFilter =>
	({ type: "event", key, operator, ...(value === undefined ? {} : { value }) }) as PropertyFilter;

const FILTERS: FilterNode[] = [
	f("$browser", "exact", ["Chrome"]),
	f("$browser", "exact", ["Chrome", "Safari", ""]),
	f("$browser", "is_not", ["Chrome"]),
	f("price", "exact", ["12"]),
	f("paid", "exact", ["true"]),
	f("note", "icontains", ["hello"]),
	f("note", "not_icontains", ["HELLO"]),
	f("note", "starts_with", ["hel"]),
	f("note", "not_starts_with", ["hel"]),
	f("note", "ends_with", ["OFF"]),
	f("note", "not_ends_with", ["off"]),
	f("note", "regex", ["^[Hh]ello"]),
	f("note", "not_regex", ["o"]),
	f("$browser", "regex", ["(?i)^chr"]),
	f("note", "icontains", ["world", "50%"]),
	f("note", "not_icontains", ["world", "50%"]),
	f("note", "not_regex", ["^h", "^H"]),
	f("app_version", "semver_eq", ["1", "2", "3"]),
	f("app_version", "semver_neq", ["1", "2", "3"]),
	f("app_version", "semver_gt", ["1", "2", "3"]),
	f("app_version", "semver_lt", ["1", "3", "0"]),
	f("app_version", "semver_lte", ["0", "9", "12"]),
	f("app_version", "semver_tilde", [
		["1", "2", "0"],
		["1", "3", "0"],
	]),
	f("app_version", "semver_wildcard", [
		["0", "0", "0"],
		["1", "0", "0"],
	]),
	f("price", "gt", 20),
	f("price", "gte", 50.5),
	f("price", "lt", 10),
	f("price", "lte", 0),
	f("price", "between", [5, 60]),
	f("price", "not_between", [5, 60]),
	f("$browser", "is_set"),
	f("$browser", "is_not_set"),
	// The same values in the JSON, where a null and an empty string are kept as sent.
	f("client", "exact", ["Chrome", "Safari", ""]),
	f("client", "is_set"),
	f("client", "is_not_set"),
	f("never_sent", "is_not_set"),
	f("never_sent", "is_not", ["x"]),
	f("$current_url", "icontains", ["pricing"]),
	f("$current_url", "is_not_set"),
	f("$current_url", "exact", ["https://ex.com/"]),
	f("$session_id", "is_set"),
	{ any: [f("price", "gt", 90), f("note", "exact", ["hello"])] },
	{ all: [f("$browser", "is_set"), { any: [f("paid", "exact", ["false"]), f("price", "lt", 5)] }] },
];

describe.skipIf(!hasDuckDb())("event filters, on one event and in SQL", () => {
	let dir: string;
	let engine: DuckDbEngine;
	let fixture: Fixture;

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "match-"));
		fixture = makeFixture();
		engine = new DuckDbEngine({ tables: writeFixture(fixture, dir) });
	});

	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	const rowOf = (e: Fixture["events"][number]) =>
		eventRow({
			event: e.event,
			timestamp: e.timestamp,
			properties: JSON.stringify(e.properties),
			url: e.url,
			session_id: e.session_id,
			browser: e.browser,
		} as Event);

	it.each(FILTERS.map((filter) => [JSON.stringify(filter), filter] as const))(
		"%s",
		async (_, filter) => {
			expect(runnable(filter)).toBe(true);
			// The test project's events: the table holds another project's too, as every read keeps to its own.
			const sql = `SELECT e.event_id, e.timestamp FROM ${LOCAL_CATALOG.events} e
				WHERE e.project_id = 'test' AND ${filterSql(filter, { dialect: DIALECTS.duckdb, events: "e." })}`;
			const { rows } = await engine.run({ sql, reads: [], tables: [], source: "raw" });
			const key = (id: unknown, at: unknown) => `${String(id)}@${String(at)}`;
			const iso = (at: number) => new Date(at).toISOString().replace("T", " ").replace("Z", "");
			const fromSql = rows.map((row) => key(row.event_id, String(row.timestamp).slice(0, 23)));
			const here = fixture.events
				.filter((e) => matchEvent(filter, rowOf(e)))
				.map((e) => key(e.event_id, iso(e.timestamp).slice(0, 23)));
			const normal = (keys: string[]) =>
				keys.map((k) => k.replace(/\.?0*$/, "")).sort((a, b) => (a < b ? -1 : 1));
			expect(normal(here)).toEqual(normal(fromSql));
			expect(here.length).toBeGreaterThan(0);
		},
	);

	it("reads a boolean as no number, in both", async () => {
		const filter = f("paid", "gt", 0);
		const sql = `SELECT count(*) AS n FROM ${LOCAL_CATALOG.events} e
			WHERE ${filterSql(filter, { dialect: DIALECTS.duckdb, events: "e." })}`;
		const { rows } = await engine.run({ sql, reads: [], tables: [], source: "raw" });
		expect(Number(rows[0]?.n)).toBe(0);
		expect(fixture.events.filter((e) => matchEvent(filter, rowOf(e)))).toEqual([]);
		expect(fixture.events.some((e) => typeof e.properties.paid === "boolean")).toBe(true);
	});
});

describe("an element filter over one event", () => {
	it.each(
		ELEMENT_CASES.map(
			([chain, filter, holds]) => [chain, JSON.stringify(filter), filter, holds] as const,
		),
	)("%j, %s", (chain, _, filter, holds) => {
		expect(runnable(filter)).toBe(true);
		expect(matchEvent(filter, eventRow({ properties: "{}", elements_chain: chain } as Event))).toBe(
			holds,
		);
	});
});

describe("which filters run on one event", () => {
	it("leaves out dates, a column of its own, person properties, and patterns RE2 cannot run", () => {
		expect(runnable(f("at", "is_date_after", 0))).toBe(false);
		expect(runnable(f("$elements_chain", "is_set"))).toBe(false);
		expect(runnable({ ...f("plan", "exact", ["pro"]), type: "person" })).toBe(false);
		expect(runnable(f("note", "regex", ["(?=x)"]))).toBe(false);
		expect(runnable({ all: [f("note", "is_set"), f("at", "is_date_before", 0)] })).toBe(false);
		expect(runnable({ any: [f("note", "is_set"), f("price", "gt", 1)] })).toBe(true);
	});

	it("reads text as a number only when all of it is one", () => {
		const row = (value: unknown) =>
			eventRow({ properties: JSON.stringify({ v: value }), url: null } as Event);
		expect(matchEvent(f("v", "gt", 1), row("2"))).toBe(true);
		expect(matchEvent(f("v", "gt", 1), row(" 2"))).toBe(false);
		expect(matchEvent(f("v", "gt", 1), row("0x10"))).toBe(false);
		expect(matchEvent(f("v", "gt", 1), row("1e3"))).toBe(true);
		expect(matchEvent(f("v", "gt", 1), row(true))).toBe(false);
		expect(matchEvent(f("v", "not_between", [0, 5]), row("free"))).toBe(true);
		expect(matchEvent(f("v", "exact", ['{"a":1}']), row({ a: 1 }))).toBe(true);
		expect(matchEvent(f("v", "is_set"), eventRow({ properties: "not json" } as Event))).toBe(false);
	});
});
