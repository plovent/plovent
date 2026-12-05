/**
 * Basin SQL's JSON functions as an asker writes them (`POST /v0/sql`), kept to
 * its 2,000-byte cap on what they take (`json.ts` in `@plovent/query`): each
 * call's document read by the member its key names, and the calls run in
 * DataFusion, which refuses a document over the cap as Basin SQL does, over
 * exceptions shaped as the test deployment's were, every one past it.
 */

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { DIALECTS, LOCAL_CATALOG, literal } from "@plovent/query";
import { exceptionProperties } from "@plovent/query/big";
import { type Made, madeFusionTables } from "@plovent/query/made";
import { describe, expect, it } from "vitest";
import { datafusionWith, type FusionTable, hasUv } from "../../query/src/engines.fixture.ts";
import { compileExpression, compileSql } from "./compile.ts";
import { useParser } from "./parser.ts";

useParser(
	readFileSync(
		createRequire(import.meta.url).resolve(
			"@guanmingchiu/sqlparser-ts/wasm/sqlparser_rs_wasm_bg.wasm",
		),
	),
);

const WINDOW = { from: new Date("2026-10-15T00:00:00Z"), to: new Date("2026-10-16T00:00:00Z") };

const compiled = (query: string, dialect: "r2sql" | "duckdb" = "r2sql") =>
	compileSql(
		{ query, project_id: "test", window: WINDOW, limit: 100 },
		{ catalog: LOCAL_CATALOG, dialect },
	).sql;

/** The asker's query as rewritten: the text after the virtual tables' CTEs. */
const tail = (sql: string) => sql.slice(sql.lastIndexOf("\n)\n") + 3);
const r2 = DIALECTS.r2sql;

describe("a JSON function written into SQL", () => {
	it("reads its document by the member a literal key names, whatever the function", () => {
		expect(
			tail(
				compiled(
					"SELECT json_as_text(properties, 'plan') AS a, JSON_GET_STR(e.person_properties, 'email') AS b, json_contains(properties, 'plan') AS c FROM events e",
				),
			),
		).toBe(
			`SELECT ${r2.jsonCall("json_as_text", ["properties", "'plan'"])} AS a, ${r2.jsonCall("json_get_str", ["e.person_properties", "'email'"])} AS b, ${r2.jsonCall("json_contains", ["properties", "'plan'"])} AS c FROM events e\nLIMIT 101`,
		);
		expect(r2.jsonCall("json_as_text", ["properties", "'plan'"])).toBe(
			r2.jsonText("properties", "'plan'"),
		);
	});

	it("reads a key from a column, a path of keys and an index, from a document within the cap", () => {
		const sql = tail(
			compiled(
				"SELECT json_as_text(properties, event) AS a, json_get_int(properties, 'list', 0) AS b FROM events",
			),
		);
		expect(sql).toContain(r2.jsonCall("json_as_text", ["properties", "event"]));
		expect(sql).toContain(r2.jsonCall("json_get_int", ["properties", "'list'", "0"]));
		expect(r2.jsonCall("json_as_text", ["properties", "event"])).toBe(
			"json_as_text(CASE WHEN octet_length(properties) - 16777216 <= 0 THEN properties END, event)",
		);
	});

	it("writes a call inside another, and a path inside a call, each within the cap", () => {
		const sql = tail(
			compiled(
				"SELECT json_as_text(json_get_json(properties, '$exception_release'), 'version') AS v, json_length(properties.$exception_release, 'metadata') AS n FROM events",
			),
		);
		const inner = r2.jsonCall("json_get_json", ["properties", "'$exception_release'"]);
		expect(sql).toContain(r2.jsonCall("json_as_text", [inner, "'version'"]));
		expect(sql).toContain(
			r2.jsonCall("json_length", [r2.jsonText("properties", "'$exception_release'"), "'metadata'"]),
		);
	});

	it("lists a document's keys past the cap where the keys alone fit", () => {
		expect(tail(compiled("SELECT unnest(json_object_keys(properties)) AS k FROM events"))).toBe(
			`SELECT unnest(${r2.jsonKeys("properties")}) AS k FROM events\nLIMIT 101`,
		);
	});

	it("is written the same in an expression of a question's", () => {
		const { sql } = compileExpression("json_as_text(properties, 'plan') = 'pro'", "filter");
		expect(sql).toContain("octet_length(");
		expect(sql).toContain(literal("plan"));
		expect(sql).not.toMatch(/^json_as_text\(\(/);
	});

	it("refuses a comment in a question's expression, and a call argument that could escape (§6.3)", () => {
		// The expression is spliced whole into a question's SQL, so a comment anywhere in
		// it — the line's trailing one, or inside a spliced call — could hide what follows.
		expect(() => compileExpression("properties.plan = 'pro' -- note", "filter")).toThrow(
			/an expression holds no comment/,
		);
		expect(() =>
			compileExpression("json_as_text(properties, 'plan' /* x */) = 'pro'", "filter"),
		).toThrow(/an expression holds no comment/);
		// A call argument the scan and the parser disagree on is refused all the same.
		expect(() => compileExpression("json_length($$ ) $$)", "value")).toThrow(
			/`json_length`'s argument 1 is not one value/,
		);
	});

	it("leaves DuckDB's SQL its own: it has none of these functions", () => {
		expect(
			tail(compiled("SELECT json_as_text(properties, 'plan') AS a FROM events", "duckdb")),
		).toBe("SELECT json_as_text(properties, 'plan') AS a FROM events\nLIMIT 101");
	});
});

/** Exceptions, every one over the cap, as error tracking stored them: nested lists in the middle. */
const EVENTS: Made[] = [
	["u1", "09:00:00", "fp-1", "issue-1"],
	["u2", "09:30:00", "fp-1", "issue-1"],
	["u3", "10:00:00", "fp-2", "issue-2"],
].map(([person, time, fp, issue]) => ({
	person: person as string,
	event: "$exception",
	at: `2026-10-15 ${time}`,
	properties: { ...exceptionProperties(fp as string, issue as string), plan: "pro" },
	person_properties: { email: `${person}@example.com` },
}));

/** The events table as DataFusion takes it: every column the virtual table reads. */
function fusionTables(): Record<string, FusionTable> {
	const made = madeFusionTables(EVENTS);
	const events = made.events as FusionTable;
	const more: Record<string, "string" | "timestamp"> = {
		ingested_at: "timestamp",
		person_mode: "string",
		window_id: "string",
		elements_chain: "string",
		decision_id: "string",
		sample_interval: "string",
		lib: "string",
		lib_version: "string",
		referrer: "string",
	};
	const columns = { ...events.columns };
	for (const [name, type] of Object.entries(more)) if (!(name in columns)) columns[name] = type;
	return {
		...made,
		events: {
			columns,
			rows: events.rows.map((row) => ({
				...row,
				ingested_at: row.__ingest_ts,
				person_mode: "full",
			})),
		},
	};
}

describe.skipIf(!hasUv())("JSON functions in SQL, run as Basin SQL runs them", () => {
	const tables = fusionTables();
	const run = (query: string) => datafusionWith(compiled(query), tables);

	it("answers every exception, though each is past the cap", () => {
		const rows = run(
			`SELECT json_as_text(properties, '$exception_fingerprint') AS fp,
				json_as_text(properties, '$exception_issue_id') AS issue,
				json_get_str(properties, 'plan') AS plan,
				json_get_json(properties, '$exception_types') AS types,
				json_contains(properties, '$exception_list') AS has_list,
				json_as_text(json_get_json(properties, '$exception_release'), 'version') AS version,
				properties.$exception_release.metadata.git.branch AS branch,
				person.properties.email AS email
			FROM events ORDER BY email`,
		);
		expect(rows).toEqual(
			EVENTS.map((event) => ({
				fp: event.properties?.$exception_fingerprint,
				issue: event.properties?.$exception_issue_id,
				plan: "pro",
				types: '["Error"]',
				has_list: true,
				version: "3637cb8eaa51befb2399ed95fc5635d40e744702",
				branch: "main",
				email: event.person_properties?.email,
			})),
		);
	});

	it("groups and counts by a property past the cap", () => {
		expect(
			run(
				"SELECT properties.$exception_issue_id AS issue, count(*) AS n FROM events GROUP BY issue ORDER BY issue",
			),
		).toEqual([
			{ issue: "issue-1", n: 2 },
			{ issue: "issue-2", n: 1 },
		]);
	});

	it("lists every key of a document past the cap where they fit", () => {
		const rows = run(
			"SELECT k, count(*) AS n FROM (SELECT unnest(json_object_keys(properties)) AS k FROM events) x GROUP BY k ORDER BY k",
		);
		const keys = Object.keys(EVENTS[0]?.properties ?? {}).sort();
		expect(rows.map((row) => row.k)).toEqual(keys);
		expect(rows.every((row) => row.n === EVENTS.length)).toBe(true);
	});
});
