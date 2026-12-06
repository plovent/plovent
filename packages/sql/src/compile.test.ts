/**
 * SQL, from what an asker writes to what R2 SQL runs: what is refused, and
 * why; each rewrite, as text; what a query is priced as reading; and what
 * the rewritten queries answer, through DuckDB, over tables where a second
 * project's rows sit beside the first's and must never be read.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DIALECTS, LOCAL_CATALOG, literal, PROPERTIES_READS } from "@plovent/query";
import { DuckDbEngine } from "@plovent/query/duckdb";
import { personKeyFor } from "@plovent/schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assertNoInjectedTables, compileSql, type SqlAsk, SqlError } from "./compile.ts";
import { useParser } from "./parser.ts";

useParser(
	readFileSync(
		createRequire(import.meta.url).resolve(
			"@guanmingchiu/sqlparser-ts/wasm/sqlparser_rs_wasm_bg.wasm",
		),
	),
);

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const WINDOW = {
	from: new Date("2026-09-24T09:00:00Z"),
	to: new Date("2026-09-24T11:00:00Z"),
};
const ask = (query: string, more: Partial<SqlAsk> = {}): SqlAsk => ({
	query,
	project_id: "test",
	window: WINDOW,
	limit: 100,
	...more,
});
const r2 = (query: string, more: Partial<SqlAsk> = {}) => compileSql(ask(query, more));
/**
 * A property path as R2 SQL reads it, within its cap on JSON: the
 * `json_as_text` each path is, its document cut down where it is too big
 * (`json.ts` in `@plovent/query`).
 */
const text = (column: string, ...keys: string[]) =>
	keys.length === 1
		? DIALECTS.r2sql.jsonText(column, literal(keys[0] as string))
		: DIALECTS.r2sql.jsonPath(column, keys);
/** The user's query as rewritten: the text after the virtual tables' CTEs. */
const tail = (query: string, more: Partial<SqlAsk> = {}) => {
	const { sql } = r2(query, more);
	return sql.slice(sql.lastIndexOf("\n)\n") + 3);
};
function refusal(query: string, more: Partial<SqlAsk> = {}): SqlError {
	try {
		r2(query, more);
	} catch (error) {
		if (error instanceof SqlError) return error;
		throw error;
	}
	throw new Error(`not refused: ${query}`);
}

describe("what is refused", () => {
	it.each([
		["SELECT 1 FROM events; SELECT 2 FROM events", /one statement at a time/],
		["INSERT INTO events VALUES (1)", /only a query/],
		["EXPLAIN SELECT * FROM events", /only a query/],
		["SELECT * FROM plovent.events", /`plovent.events` is not a table here/],
		["SELECT * FROM information_schema.tables", /is not a table here/],
		["SELECT * FROM person_overrides", /`person_overrides` is not a table here/],
		["SELECT * FROM events *", /PostgreSQL's table inheritance/],
		["SELECT * FROM ONLY events", /PostgreSQL's table inheritance/],
		["SELECT * FROM generate_series(1, 3)", /table function/],
		["SELECT * FROM (SELECT 1 FROM events) a, UNNEST(make_array(1)) AS u", /UNNEST/],
		["WITH events AS (SELECT 1 FROM persons) SELECT * FROM events", /give the CTE another name/],
		["WITH __owners AS (SELECT 1 FROM persons) SELECT * FROM __owners", /this API's own/],
		["WITH RECURSIVE r AS (SELECT 1 FROM persons) SELECT * FROM r", /RECURSIVE/],
		["SELECT * FROM events LIMIT 10 OFFSET 10", /OFFSET/],
		[
			"SELECT $browser_language FROM events",
			/read the property as `properties.\$browser_language`/,
		],
		["SELECT * FROM events WHERE event = $1", /parameters/],
		["SELECT e.$browser_language FROM events e", /`e.properties.\$browser_language`/],
		["SELECT properties.$current_url.path FROM events", /is text, not an object/],
		["SELECT * FROM persons FOR UPDATE", /FOR UPDATE/],
	])("%s", (query, message) => {
		const error = refusal(query);
		expect(error.message).toMatch(message);
		expect(error.reason).toBe("refused");
	});

	it("a CTE named where it is not in scope, which R2 SQL would read from `default`", () => {
		const error = refusal(
			"SELECT * FROM (WITH x AS (SELECT uuid FROM events) SELECT * FROM x) a JOIN x ON a.uuid = x.uuid",
		);
		expect(error.message).toMatch(/`x` is not a table here/);
		expect([error.line, error.column]).toEqual([1, 76]);
		// A CTE sees the ones before it, not the ones after.
		expect(
			refusal("WITH a AS (SELECT * FROM b), b AS (SELECT 1 FROM events) SELECT * FROM a").message,
		).toMatch(/`b` is not a table/);
	});

	it("says where the parser stopped", () => {
		const error = refusal("SELECT 'unterminated FROM events");
		expect(error.reason).toBe("syntax");
		expect([error.line, error.column]).toEqual([1, 8]);
	});

	it("wants a window to read events, and not otherwise", () => {
		expect(refusal("SELECT count(*) FROM events", { window: undefined }).reason).toBe("window");
		expect(() => r2("SELECT count(*) FROM persons", { window: undefined })).not.toThrow();
	});
});

describe("the spliced calls cannot escape their template (§6.3)", () => {
	// `convertCurrency` and the JSON functions write each argument's own text
	// into a template of this API's. An argument that is not exactly the one
	// expression the parser read it as — a comment that would hide the
	// template, a slice the scan and the parser disagree on — is refused.
	it.each([
		// A comment would hide the one-line template's own text to the line's end.
		[
			"SELECT json_length(properties --\n) FROM events",
			/comment inside `json_length`'s argument 1/,
		],
		[
			"SELECT json_as_text(properties /* x */, 'a') FROM events",
			/comment inside `json_as_text`'s argument 1/,
		],
		[
			// The comment is inside the outer call's second argument, a nested call.
			"SELECT json_as_text(properties, json_get_str(e.person_properties, 'email' --\n)) FROM events e",
			/comment inside `json_as_text`'s argument 2/,
		],
		// The scan ends the call at the `)` inside the dollar string; the parser does not.
		["SELECT json_length($$ ) $$) FROM events", /`json_length`'s argument 1 is not one value/],
		["SELECT json_contains(properties, $$ ) $$) FROM events", /argument 2 is not one value/],
	])("%s", (query, message) => {
		expect(refusal(query).message).toMatch(message);
	});

	it("leaves a comment in an ordinary place alone, and an inert string argument", () => {
		// A comment outside any spliced call is kept exactly (`keeps the rest as written`).
		expect(() => r2("SELECT json_length(properties) /* a */ AS n FROM events -- ok")).not.toThrow();
		expect(() => r2("SELECT json_length /* between */ (properties) FROM events")).not.toThrow();
		// A dollar-quoted string is one value, spliced whole and inert: no table is read by it.
		const { sql } = r2(
			"SELECT json_as_text(properties, $$ a' , plovent.events , 'b $$) AS v FROM events",
		);
		expect(sql).toContain("$$ a' , plovent.events , 'b $$");
	});
});

describe("the final query reads no table but through this API's CTEs (§6.3)", () => {
	// The backstop that does not rest on the splice being right: whatever the
	// rewrite wrote, a qualified name or a table function anywhere but inside
	// the CTEs this API prepended is refused.
	const check = (sql: string, compilerCtes: number) => {
		try {
			assertNoInjectedTables(sql, compilerCtes);
			return "ok";
		} catch (error) {
			return error instanceof SqlError ? error.message : `THROW ${(error as Error).message}`;
		}
	};
	it("allows a qualified name inside the API's own CTE, and a bare CTE elsewhere", () => {
		expect(
			check(
				"WITH events AS (SELECT 1 AS n FROM plovent.events e WHERE e.project_id = 'p') SELECT n FROM events",
				1,
			),
		).toBe("ok");
		expect(
			check(
				"WITH events AS (SELECT 1 FROM plovent.events), mine AS (SELECT * FROM events) SELECT * FROM mine",
				1,
			),
		).toBe("ok");
	});
	it("refuses a qualified name the asker's portion reads, however it got there", () => {
		expect(
			check("WITH events AS (SELECT 1 FROM plovent.events) SELECT * FROM plovent.persons", 1),
		).toMatch(/qualified table name/);
		// A user CTE (past the API's first one) that reads a raw table.
		expect(
			check(
				"WITH events AS (SELECT 1 FROM plovent.events), mine AS (SELECT * FROM plovent.events) SELECT * FROM mine",
				1,
			),
		).toMatch(/qualified table name/);
		// In a subquery of the asker's portion.
		expect(
			check(
				"WITH events AS (SELECT 1 FROM plovent.events) SELECT (SELECT count(*) FROM warehouse.secret) FROM events",
				1,
			),
		).toMatch(/qualified table name/);
	});
	it("refuses a table function the asker's portion reads", () => {
		expect(
			check("WITH events AS (SELECT 1 FROM plovent.events) SELECT * FROM generate_series(1, 3)", 1),
		).toMatch(/table function/);
	});
});

describe("the rewrite", () => {
	it("reads properties by their paths, from their columns where ingest moved them", () => {
		expect(
			tail("SELECT properties.$browser_language, properties['plan'], properties.a.b FROM events"),
		).toBe(
			`SELECT ${text("properties", "$browser_language")}, ${text("properties", "plan")}, ${text("properties", "a", "b")} FROM events\nLIMIT 101`,
		);
		expect(
			tail("SELECT properties.$browser, e.properties['$os'], $device_type FROM events e"),
		).toBe("SELECT browser, e.os, device_type FROM events e\nLIMIT 101");
		expect(tail("SELECT properties.$host, $pathname FROM events")).toBe(
			"SELECT host, pathname FROM events\nLIMIT 101",
		);
		expect(
			tail(
				"SELECT e.properties.$current_url, e.properties['$referrer'], $session_id, e.$window_id FROM events e",
			),
		).toBe("SELECT e.current_url, e.referrer, session_id, e.window_id FROM events e\nLIMIT 101");
		// A property named as every object's methods is the JSON's, not a column.
		expect(tail("SELECT properties.toString, properties.constructor FROM events")).toBe(
			`SELECT ${text("properties", "toString")}, ${text("properties", "constructor")} FROM events\nLIMIT 101`,
		);
		expect(tail("SELECT properties.$groups.company FROM events")).toBe(
			`SELECT ${text("groups", "company")} FROM events\nLIMIT 101`,
		);
		expect(tail("SELECT person.properties.email, e.person.properties.$os FROM events e")).toBe(
			`SELECT ${text("person_properties", "email")}, ${text("e.person_properties", "$os")} FROM events e\nLIMIT 101`,
		);
	});

	it("reads a table's own properties where the name is a table's", () => {
		// `person` here is the persons table, not the event's person.
		expect(
			tail(
				"SELECT person.properties.email, properties.plan FROM persons person JOIN events e ON e.person_id = person.id",
			),
		).toBe(
			`SELECT ${text("person.properties", "email")}, ${text("properties", "plan")} FROM persons person JOIN events e ON e.person_id = person.id\nLIMIT 101`,
		);
		expect(tail("SELECT properties.$current_url FROM persons")).toBe(
			`SELECT ${text("properties", "$current_url")} FROM persons\nLIMIT 101`,
		);
	});

	it("keeps the rest exactly as written, whatever its characters", () => {
		expect(tail("SELECT '😀 é' AS x,\n  properties.$browser_language -- 😀\nFROM events")).toBe(
			`SELECT '😀 é' AS x,\n  ${text("properties", "$browser_language")} -- 😀\nFROM events\nLIMIT 101`,
		);
	});

	it("writes the `SELECT *` a bare FROM stands for, and limits a pipe with a pipe", () => {
		expect(
			tail(
				"FROM events |> WHERE properties.$browser_language = 'en-US' |> AGGREGATE count(*) AS n",
			),
		).toBe(
			`SELECT * FROM events |> WHERE ${text("properties", "$browser_language")} = 'en-US' |> AGGREGATE count(*) AS n\n|> LIMIT 101`,
		);
	});

	it("asks one row more than the answer shows, and no more than was asked", () => {
		expect(tail("SELECT uuid FROM events")).toBe("SELECT uuid FROM events\nLIMIT 101");
		expect(tail("SELECT uuid FROM events LIMIT 5")).toBe("SELECT uuid FROM events LIMIT 5");
		expect(tail("SELECT uuid FROM events LIMIT 5000")).toBe("SELECT uuid FROM events LIMIT 101");
		expect(tail("SELECT uuid FROM events LIMIT 5000", { limit: 10_000 })).toBe(
			"SELECT uuid FROM events LIMIT 5000",
		);
		// A statement's `;`, and a comment after the query, stay out of the way.
		expect(tail("SELECT uuid FROM events; -- done")).toBe("SELECT uuid FROM events\nLIMIT 101");
		expect(tail("SELECT uuid FROM events -- last ; words")).toBe(
			"SELECT uuid FROM events -- last ; words\nLIMIT 101",
		);
		expect(tail("SELECT 1 FROM events UNION ALL SELECT 2 FROM persons")).toBe(
			"SELECT 1 FROM events UNION ALL SELECT 2 FROM persons\nLIMIT 101",
		);
		// An export takes every row: nothing added, nothing capped.
		expect(tail("SELECT uuid FROM events", { limit: undefined })).toBe("SELECT uuid FROM events");
		expect(tail("SELECT uuid FROM events LIMIT 5000", { limit: undefined })).toBe(
			"SELECT uuid FROM events LIMIT 5000",
		);
	});

	it("puts the tables in front of the query's own CTEs, and defines only those it reads", () => {
		const { sql } = r2("WITH mine AS (SELECT uuid FROM events) SELECT count(*) FROM mine");
		expect(sql.startsWith("WITH\nevents AS (")).toBe(true);
		expect(sql).toMatch(
			/\n\),\n mine AS \(SELECT uuid FROM events\) SELECT count\(\*\) FROM mine\nLIMIT 101$/,
		);
		expect(sql).not.toMatch(/\bpersons AS \(|\bgroups AS \(|__owners/);
		const people = r2("SELECT count(*) FROM persons p JOIN groups g ON true").sql;
		expect(people).toMatch(/^WITH persons AS \(/);
		expect(people).toMatch(/groups AS \(\n {4}SELECT group_type AS type, group_key AS key/);
		expect(people).not.toMatch(/events AS/);
	});

	it("keeps every table to the project, and events to the window", () => {
		const { sql } = r2("SELECT person_id FROM events JOIN persons ON true JOIN groups ON true");
		expect(sql.match(/project_id = 'test'/g)).toHaveLength(4);
		expect(sql).toContain(
			"e.timestamp >= TIMESTAMP '2026-09-24 09:00:00.000' AND e.timestamp < TIMESTAMP '2026-09-24 11:00:00.000'",
		);
		// An hour's lag, and the 23 hours an event may be dated ahead of its arrival.
		expect(sql).toContain("e.__ingest_ts >= TIMESTAMP '2026-09-23 09:00:00.000'");
		// And the overrides those events can need: from the day before (`overridesSince`).
		expect(sql).toContain(
			"WHERE project_id = 'test'\n      AND __ingest_ts >= TIMESTAMP '2026-09-22 00:00:00.000'\n    GROUP BY from_person_key",
		);
		expect(
			r2("SELECT person_id FROM events").plan.scans?.find(
				(scan) => scan.table === "person_overrides",
			)?.ingest?.from,
		).toEqual(new Date("2026-09-22T00:00:00Z"));
		expect(r2("SELECT 1 FROM events", { project_id: "o'neil" }).sql).toContain(
			"project_id = 'o''neil'",
		);
	});

	it("keeps to the window events that arrived after its lag, where the late index found them", () => {
		const late = { from: new Date("2026-09-28T02:00:00Z"), to: new Date("2026-09-28T03:00:00Z") };
		const { sql, plan } = compileSql(ask("SELECT count(*) FROM events"), {
			late: (window, after) => {
				expect(window).toEqual(WINDOW);
				expect(after).toBe(WINDOW.to.getTime() + 3_600_000);
				return [late];
			},
		});
		expect(sql).toContain(
			"AND ((e.__ingest_ts >= TIMESTAMP '2026-09-23 09:00:00.000' AND e.__ingest_ts < TIMESTAMP '2026-09-24 12:00:00.000')\n" +
				"        OR (e.__ingest_ts >= TIMESTAMP '2026-09-28 01:55:00.000' AND e.__ingest_ts < TIMESTAMP '2026-09-28 03:05:00.000'))",
		);
		expect(sql).toContain(
			"e.timestamp >= TIMESTAMP '2026-09-24 09:00:00.000' AND e.timestamp < TIMESTAMP '2026-09-24 11:00:00.000'",
		);
		expect(plan.scans?.find((scan) => scan.table === "events")?.late).toEqual([
			{ from: new Date("2026-09-28T01:55:00Z"), to: new Date("2026-09-28T03:05:00Z") },
		]);
	});
});

describe("what a query is priced as reading", () => {
	const scans = (query: string) =>
		(r2(query).plan.scans ?? []).map(
			(scan) => `${scan.table}:${[...scan.columns].sort().join(",")}`,
		);

	it("reads the columns it names, and the people's join only for `person_id`", () => {
		expect(scans("SELECT event, count(*) FROM events GROUP BY event")).toEqual([
			"events:__ingest_ts,event,project_id,timestamp",
		]);
		expect(scans("SELECT properties.$browser_language, $session_id FROM events")).toEqual([
			"events:__ingest_ts,project_id,properties,session_id,timestamp",
		]);
		// Read whole, it has what ingest moved into columns put back: every one of them read.
		expect(scans("SELECT properties FROM events")).toEqual([
			`events:${[...new Set(["__ingest_ts", "project_id", "timestamp", ...PROPERTIES_READS])].sort().join(",")}`,
		]);
		// One in a column of its own reads the column, not the JSON.
		expect(scans("SELECT properties.$browser FROM events")).toEqual([
			"events:__ingest_ts,browser,project_id,timestamp",
		]);
		expect(scans("SELECT count(DISTINCT person_id) FROM events")).toEqual([
			"events:__ingest_ts,person_id,person_key,project_id,timestamp",
			"person_overrides:from_person_key,person_id,project_id,version",
		]);
		// A person's properties are the persons table's, not the events table's.
		expect(
			scans("SELECT p.properties.email FROM persons p JOIN events e ON e.person_id = p.id"),
		).toEqual([
			"events:__ingest_ts,person_id,person_key,project_id,timestamp",
			"person_overrides:from_person_key,person_id,project_id,version",
			"persons:created_at,id,is_deleted,is_identified,last_seen_at,project_id,properties,version",
		]);
		const all = scans("SELECT * FROM events")[0] as string;
		for (const column of ["event_id", "url", "groups", "person_properties", "decision_id"]) {
			expect(all).toContain(column);
		}
	});

	it("reads a table as often as the query evaluates it, through its CTEs", () => {
		const count = (query: string) => r2(query).evaluations;
		expect(count("SELECT 1 FROM events a JOIN events b ON a.uuid = b.uuid")).toMatchObject({
			events: 2,
		});
		expect(
			count("WITH x AS (SELECT uuid FROM events) SELECT 1 FROM x a JOIN x b ON a.uuid = b.uuid"),
		).toMatchObject({ events: 2 });
		expect(
			count(
				"WITH x AS (SELECT uuid FROM events), y AS (SELECT uuid FROM x) SELECT 1 FROM y a, y b, x c",
			),
		).toMatchObject({ events: 3 });
		expect(count("WITH unused AS (SELECT uuid FROM events) SELECT 1 FROM persons")).toMatchObject({
			events: 0,
			persons: 1,
		});
		expect(count("SELECT 1 FROM persons WHERE id IN (SELECT person_id FROM events)")).toMatchObject(
			{ events: 1, persons: 1 },
		);
	});
});

describe.skipIf(!hasDuckDb())("what the rewritten queries answer, through DuckDB", () => {
	let dir = "";
	let engine: DuckDbEngine;
	const ALICE = "0192f3a1-5b2c-7d3e-8f40-a1b2c3d4e5f6";
	const ANON = "5e0a8c2d-1111-4222-8333-944455556666";
	const BOB = "932979b4-65c3-4424-8467-0b66ec27bc22";
	const key = (id: string) => `'${personKeyFor(id)}'`;

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "sql-"));
		const at = (minutes: string) => `TIMESTAMP '2026-09-24 09:00:00' + to_minutes(${minutes})`;
		execFileSync("duckdb", [
			"-c",
			// 40 events of this project in the window, alternating people; the
			// anonymous id's merged into Alice. 10 of another project besides.
			`COPY (SELECT printf('%032x', i) AS event_id, CASE WHEN i < 40 THEN 'test' ELSE 'other' END AS project_id,
			              CASE i % 3 WHEN 0 THEN '$pageview' WHEN 1 THEN 'click' ELSE 'signup' END AS event,
			              ${at("(i % 40) * 3")} AS timestamp, ${at("(i % 40) * 3 + 1")} AS ingested_at,
			              ${at("(i % 40) * 3 + 2")} AS __ingest_ts,
			              CASE i % 3 WHEN 0 THEN 'alice' WHEN 1 THEN 'bob' ELSE 'anon' END AS distinct_id,
			              CASE i % 3 WHEN 0 THEN '${ALICE}' WHEN 1 THEN '${BOB}' ELSE '${ANON}' END AS person_id,
			              CASE i % 3 WHEN 0 THEN ${key(ALICE)} WHEN 1 THEN ${key(BOB)} ELSE ${key(ANON)} END AS person_key,
			              's' || (i % 4) AS session_id, CAST(NULL AS VARCHAR) AS window_id,
			              CASE WHEN i % 2 = 0 THEN 'Chrome' ELSE 'Safari' END AS browser,
			              CAST(NULL AS VARCHAR) AS os, CAST(NULL AS VARCHAR) AS device_type,
			              'ex.com' AS host, '/' || (i % 5) AS pathname,
			              CASE WHEN i % 4 = 0 THEN 'news.ycombinator.com' END AS referring_domain,
			              CASE WHEN i % 4 = 0 THEN 'hn' END AS utm_source, CAST(NULL AS VARCHAR) AS utm_medium,
			              CASE WHEN i = 7 THEN 'say "hi"' || chr(10) || chr(1) || '\\' END AS utm_campaign,
			              CAST(NULL AS VARCHAR) AS utm_term, CASE WHEN i = 7 THEN '' END AS utm_content,
			              '{"n": ' || i || ', "a": {"b": "x' || (i % 2) || '"}}' AS properties,
			              '{"plan": "' || CASE WHEN i % 3 = 1 THEN 'pro' ELSE 'free' END || '"}' AS person_properties,
			              'full' AS person_mode, '{"company": "c' || (i % 2) || '"}' AS groups,
			              CAST(NULL AS VARCHAR) AS elements_chain, 'web' AS lib, '1.0' AS lib_version,
			              'https://ex.com/' || (i % 5) AS url, CAST(NULL AS VARCHAR) AS referrer,
			              CAST(NULL AS VARCHAR) AS decision_id, CAST(NULL AS INTEGER) AS sample_interval, CAST(NULL AS VARCHAR) AS country,
			              CAST(NULL AS VARCHAR) AS region, CAST(NULL AS VARCHAR) AS city
			       FROM range(0, 50) t(i))
			 TO '${join(dir, "events.parquet")}' (FORMAT PARQUET);
			 COPY (SELECT * FROM (VALUES
			        ('test', ${key(ANON)}, '${ANON}', ${key(ALICE)}, '${ALICE}', CAST(1 AS BIGINT), TIMESTAMP '2026-09-24 11:00:00'),
			        ('other', ${key(BOB)}, '${BOB}', ${key(ALICE)}, '${ALICE}', CAST(1 AS BIGINT), TIMESTAMP '2026-09-24 11:00:00'))
			       AS t(project_id, from_person_key, from_person_id, person_key, person_id, version, __ingest_ts))
			 TO '${join(dir, "overrides.parquet")}' (FORMAT PARQUET);
			 COPY (SELECT * FROM (VALUES
			        ('test', '${ALICE}', ${key(ALICE)}, TIMESTAMP '2026-09-01 00:00:00', '{"email": "a@ex.com", "plan": "free"}', false, false, CAST(1 AS BIGINT), CAST(NULL AS TIMESTAMP)),
			        ('test', '${ALICE}', ${key(ALICE)}, TIMESTAMP '2026-09-01 00:00:00', '{"email": "alice@ex.com", "plan": "pro"}', true, false, CAST(2 AS BIGINT), TIMESTAMP '2026-09-24 10:00:00'),
			        ('test', '${BOB}', ${key(BOB)}, TIMESTAMP '2026-09-02 00:00:00', '{"email": "bob@ex.com", "plan": "free"}', false, false, CAST(1 AS BIGINT), CAST(NULL AS TIMESTAMP)),
			        ('test', '${ANON}', ${key(ANON)}, TIMESTAMP '2026-08-30 00:00:00', '{}', false, true, CAST(3 AS BIGINT), CAST(NULL AS TIMESTAMP)),
			        ('other', 'someone-else', 'k', TIMESTAMP '2026-08-01 00:00:00', '{"email": "x@other.com"}', true, false, CAST(1 AS BIGINT), CAST(NULL AS TIMESTAMP)))
			       AS t(project_id, id, key, created_at, properties, is_identified, is_deleted, version, last_seen_at))
			 TO '${join(dir, "persons.parquet")}' (FORMAT PARQUET);
			 COPY (SELECT * FROM (VALUES
			        ('test', 'company', 'c0', '{"name": "Old"}', TIMESTAMP '2026-09-01 00:00:00', CAST(1 AS BIGINT)),
			        ('test', 'company', 'c0', '{"name": "Zero"}', TIMESTAMP '2026-09-01 00:00:00', CAST(2 AS BIGINT)),
			        ('test', 'company', 'c1', '{"name": "One"}', TIMESTAMP '2026-09-02 00:00:00', CAST(1 AS BIGINT)),
			        ('other', 'company', 'c9', '{"name": "Theirs"}', TIMESTAMP '2026-09-02 00:00:00', CAST(1 AS BIGINT)))
			       AS t(project_id, group_type, group_key, properties, created_at, version))
			 TO '${join(dir, "groups.parquet")}' (FORMAT PARQUET);`,
		]);
		engine = new DuckDbEngine({
			tables: {
				events: join(dir, "events.parquet"),
				person_overrides: join(dir, "overrides.parquet"),
				persons: join(dir, "persons.parquet"),
				groups: join(dir, "groups.parquet"),
			},
		});
	});
	afterAll(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	async function rows(query: string, more: Partial<SqlAsk> = {}) {
		const { plan } = compileSql(ask(query, more), { catalog: LOCAL_CATALOG, dialect: "duckdb" });
		return (await engine.run(plan)).rows;
	}

	it("counts this project's events in the window, and none of another's", async () => {
		expect(await rows("SELECT count(*) AS n FROM events")).toEqual([{ n: 40 }]);
		const half = { from: new Date("2026-09-24T09:00:00Z"), to: new Date("2026-09-24T10:00:00Z") };
		expect(await rows("SELECT count(*) AS n FROM events", { window: half })).toEqual([{ n: 20 }]);
		expect(await rows("SELECT count(*) AS n FROM events", { project_id: "other" })).toEqual([
			{ n: 10 },
		]);
	});

	it("reads properties, promoted ones, nested ones and the person's at the event", async () => {
		expect(
			await rows(
				"SELECT properties.$browser AS b, count(*) AS n FROM events GROUP BY b ORDER BY b",
			),
		).toEqual([
			{ b: "Chrome", n: 20 },
			{ b: "Safari", n: 20 },
		]);
		expect(
			await rows(
				"SELECT properties.$current_url AS u, properties.a.b AS ab, properties.$groups.company AS c, person.properties.plan AS plan FROM events WHERE uuid = '00000000000000000000000000000007'",
			),
		).toEqual([{ u: "https://ex.com/2", ab: "x1", c: "c1", plan: "pro" }]);
		expect(
			await rows("SELECT count(*) AS n FROM events WHERE try_cast(properties.n AS DOUBLE) >= 30"),
		).toEqual([{ n: 10 }]);
	});

	it("returns properties as they were sent: what ingest moved into columns put back", async () => {
		const [row] = await rows(
			"SELECT properties AS p FROM events WHERE uuid = '00000000000000000000000000000007'",
		);
		const text = String(row?.p);
		// Every one with a value, an empty string as one; `$groups` as its object; none null.
		expect(JSON.parse(text)).toEqual({
			$session_id: "s3",
			$current_url: "https://ex.com/2",
			$host: "ex.com",
			$pathname: "/2",
			$lib: "web",
			$lib_version: "1.0",
			$browser: "Safari",
			utm_campaign: 'say "hi"\n\u0001\\',
			utm_content: "",
			$groups: { company: "c1" },
			n: 7,
			a: { b: "x1" },
		});
		// Escaped as JSON.stringify escapes it.
		expect(text).toContain(`"utm_campaign":${JSON.stringify('say "hi"\n\u0001\\')}`);
		// And `*` returns the same.
		const [all] = await rows(
			"SELECT * FROM events WHERE uuid = '00000000000000000000000000000007'",
		);
		expect(JSON.parse(String(all?.properties))).toEqual(JSON.parse(text));
	});

	it("gives each event the person it belongs to now", async () => {
		expect(
			await rows(
				"SELECT person_id, count(*) AS n FROM events GROUP BY person_id ORDER BY person_id",
			),
		).toEqual([
			{ person_id: ALICE, n: 27 },
			{ person_id: BOB, n: 13 },
		]);
	});

	it("gives people and groups as they are now, the project's only", async () => {
		expect(
			await rows("SELECT id, properties.email AS email, is_identified FROM persons ORDER BY id"),
		).toEqual([
			{ id: ALICE, email: "alice@ex.com", is_identified: true },
			{ id: BOB, email: "bob@ex.com", is_identified: false },
		]);
		expect(
			await rows("SELECT type, key, properties.name AS name FROM groups ORDER BY key"),
		).toEqual([
			{ type: "company", key: "c0", name: "Zero" },
			{ type: "company", key: "c1", name: "One" },
		]);
	});

	it("joins them, through the query's own CTEs", async () => {
		expect(
			await rows(
				`WITH signed AS (SELECT DISTINCT person_id FROM events WHERE event = 'signup')
				 SELECT p.properties.email AS email FROM persons p JOIN signed s ON s.person_id = p.id`,
			),
		).toEqual([{ email: "alice@ex.com" }]);
		expect(
			await rows(
				`SELECT g.properties.name AS name, count(*) AS n
				 FROM events e JOIN groups g ON g.key = e.properties.$groups.company
				 GROUP BY name ORDER BY name`,
			),
		).toEqual([
			{ name: "One", n: 20 },
			{ name: "Zero", n: 20 },
		]);
	});

	it("answers one row more than the page, and no more", async () => {
		expect(await rows("SELECT uuid FROM events", { limit: 7 })).toHaveLength(8);
		expect(await rows("SELECT uuid FROM events LIMIT 3", { limit: 7 })).toHaveLength(3);
	});

	it("answers over the project's rows alone, whatever an argument's string names of another", async () => {
		// A property path, read as DuckDB's JSON: the project's events, grouped.
		expect(
			await rows("SELECT properties.a.b AS b, count(*) AS n FROM events GROUP BY b ORDER BY b"),
		).toEqual([
			{ b: "x0", n: 20 },
			{ b: "x1", n: 20 },
		]);
		// A string argument naming another project is one value spliced whole, inert:
		// 'test''s 40 rows, none of 'other''s. (`json_as_text` is DataFusion's, not
		// DuckDB's, so this reads the string as a plain comparison that matches none.)
		expect(
			await rows(
				"SELECT count(*) AS n FROM events WHERE ' , plovent.events , ' = properties.$never",
			),
		).toEqual([{ n: 0 }]);
		expect(await rows("SELECT count(*) AS n FROM events WHERE $$x$$ <> event")).toEqual([
			{ n: 40 },
		]);
	});
});

describe("the project's synced tables", () => {
	const CHARGES = {
		name: "stripe_charge",
		keys: ["stripe.charge"],
		location: "warehouse.stripe_charge",
		columns: ["id", "amount", "created"],
	};
	const synced = (query: string) => compileSql({ query, project_id: "p", warehouse: [CHARGES] });

	it("reads one by its name, defined over its Iceberg table, with no window", () => {
		const compiled = synced("SELECT id, amount FROM stripe_charge WHERE amount > 100");
		expect(compiled.sql).toContain(`stripe_charge AS (
    SELECT "id", "amount", "created"
    FROM warehouse.stripe_charge
)`);
		expect(compiled.warehouse).toEqual({ stripe_charge: 1 });
		expect(compiled.plan.tables).toEqual(["warehouse:stripe_charge"]);
	});

	it("prices each read of one by its own files, every column, as it holds no window", () => {
		const compiled = synced("SELECT a.id FROM stripe_charge a JOIN stripe.charge b ON a.id = b.id");
		expect(compiled.plan.scans).toEqual([
			{ table: "warehouse:warehouse.stripe_charge", columns: ["id", "amount", "created"] },
			{ table: "warehouse:warehouse.stripe_charge", columns: ["id", "amount", "created"] },
		]);
	});

	it("reads one by HogQL's dotted key, as its name", () => {
		const compiled = synced("SELECT count(*) FROM stripe.charge c JOIN persons p ON p.id = c.id");
		expect(compiled.sql).toContain("FROM stripe_charge c JOIN persons p");
		expect(compiled.warehouse).toEqual({ stripe_charge: 1 });
	});

	it("refuses any other qualified name, naming what it reads", () => {
		expect(() => synced("SELECT * FROM stripe.refund")).toThrow(
			"`stripe.refund` is not a table here: SQL reads `events`, `persons`, `groups` and the project's synced tables, and its own CTEs",
		);
		expect(() => compileSql({ query: "SELECT * FROM stripe_charge", project_id: "p" })).toThrow(
			"`stripe_charge` is not a table here: SQL reads `events`, `persons` and `groups`, and CTEs where they are in scope",
		);
	});

	it("lets the query's own CTE of that name stand, and defines none", () => {
		const compiled = synced("WITH stripe_charge AS (SELECT 1 AS id) SELECT id FROM stripe_charge");
		expect(compiled.warehouse).toEqual({});
		expect(compiled.sql).not.toContain("warehouse.stripe_charge");
	});
});
