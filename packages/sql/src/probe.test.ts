/**
 * An alert's rows (API.md §5.29): a query's own outermost `LIMIT` asked with
 * one row more, as PostHog's `HogQLHasMorePaginator.from_alert_query` asks an
 * SQL alert's rows (`posthog/hogql_queries/paginators.py` at `019dfc5109`),
 * so a row more than the limit says the limit cut the result; and that
 * `LIMIT` read as written, PostHog's `_explicit_limit`
 * (`products/alerts/backend/evaluation/hogql.py`). PostHog's tests first
 * (`TestAlertPaginator` in `posthog/hogql_queries/test/test_paginators.py`,
 * `test_saved_query_explicit_limit` in
 * `products/alerts/backend/evaluation/test/test_hogql_detector.py`), then
 * Plovent's own, then the probed SQL run in both engines: DuckDB, the local
 * one, and DataFusion, the one Basin SQL runs.
 */

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { LOCAL_CATALOG, type QueryPlan } from "@plovent/query";
import { type Made, madeEngine, madeFusionTables } from "@plovent/query/made";
import { afterAll, describe, expect, it } from "vitest";
import {
	datafusionWith,
	type FusionTable,
	hasDuckDb,
	hasUv,
} from "../../query/src/engines.fixture.ts";
import { type Compiled, compileSql, queryLimit, type SqlAsk, SqlError } from "./compile.ts";
import { useParser } from "./parser.ts";

useParser(
	readFileSync(
		createRequire(import.meta.url).resolve(
			"@guanmingchiu/sqlparser-ts/wasm/sqlparser_rs_wasm_bg.wasm",
		),
	),
);

const WINDOW = {
	from: new Date("2026-01-01T00:00:00Z"),
	to: new Date("2026-01-02T00:00:00Z"),
};

/** A query compiled as an alert asks it: 100 rows unless its own `LIMIT` says. */
const probed = (query: string, more: Partial<SqlAsk> = {}): Compiled =>
	compileSql({ query, project_id: "test", window: WINDOW, limit: 100, probe: true, ...more });

/** The asker's query as rewritten: the text after the tables' CTEs, where the query reads any. */
function tail(compiled: Compiled): string {
	const at = compiled.sql.lastIndexOf("\n)\n");
	return at < 0 ? compiled.sql : compiled.sql.slice(at + 3);
}

function refusal(work: () => unknown): SqlError {
	try {
		work();
	} catch (error) {
		if (error instanceof SqlError) return error;
		throw error;
	}
	throw new Error("not refused");
}

describe("TestAlertPaginator", () => {
	it.each([
		// PostHog's `LIMIT {n}`, a variable's placeholder: here a variable is spliced in before the
		// query is compiled, and a string one leaves a LIMIT that is no integer constant.
		["SELECT 1 LIMIT '5'"],
		["SELECT 1 LIMIT 0"],
		["SELECT 1 LIMIT 50000"],
		// PostHog's `LIMIT 3 WITH TIES`, which DataFusion's parser writes as a FETCH.
		["SELECT 1 ORDER BY 1 FETCH FIRST 3 ROWS WITH TIES"],
	])("test_unsupported_limits_do_not_claim_completeness %s", (sql) => {
		// Null: the alert cannot confirm the query returned every row, and stays enabled.
		const compiled = probed(sql);
		expect(compiled.probe?.limit).toBeNull();
		// Left exactly as written: no row more asked, no limit appended.
		expect(tail(compiled)).toBe(sql);
	});

	it("test_unsupported_limits_do_not_claim_completeness: `LIMIT 3 OFFSET {n}` is refused here, as Basin SQL refuses OFFSET", () => {
		expect(refusal(() => probed("SELECT 1 LIMIT 3 OFFSET 2")).message).toMatch(/OFFSET/);
	});

	it("test_unsupported_limits_do_not_claim_completeness: `SELECT 1 UNION ALL SELECT 2` is probed here, its outermost LIMIT bounding the whole", () => {
		const compiled = probed("SELECT 1 UNION ALL SELECT 2");
		expect(tail(compiled)).toBe("SELECT 1 UNION ALL SELECT 2\nLIMIT 101");
		expect(compiled.probe).toEqual({ limit: 100, explicit: null });
	});

	it("test_only_the_outer_limit_is_changed", () => {
		// PostHog's query ends `LIMIT 3 OFFSET 1`, an OFFSET this API refuses.
		const compiled = probed("SELECT value FROM (SELECT 1 AS value LIMIT 2) ORDER BY value LIMIT 3");
		// The outer LIMIT 3 gains the probe row; the subquery's own LIMIT is left as it is.
		expect(tail(compiled)).toBe(
			"SELECT value FROM (SELECT 1 AS value LIMIT 2) ORDER BY value LIMIT 4",
		);
		expect(compiled.probe).toEqual({ limit: 3, explicit: 3 });
	});
});

describe("test_saved_query_explicit_limit", () => {
	it.each([
		["SELECT 1 LIMIT 25", 25],
		["SELECT 1", null],
		// PostHog's `LIMIT {n}`: a variable, as a saved query here writes one.
		["SELECT 1 LIMIT :n", null],
		["not valid sql", null],
		["SELECT 1 LIMIT 0", 0],
	])("%s", (sql, expected) => {
		expect(queryLimit(sql)).toBe(expected);
	});
});

describe("a query's own LIMIT, read", () => {
	it.each([
		// `{n}` is no placeholder here, and the text does not parse.
		["SELECT 1 LIMIT {n}", null],
		["SELECT 1 LIMIT 50000", 50_000],
		["SELECT 1 LIMIT (5)", 5],
		["SELECT 1 LIMIT 007", 7],
		["SELECT 1 LIMIT 1 + 1", null],
		["SELECT 1 LIMIT '5'", null],
		["SELECT 1 LIMIT 2.5", null],
		["SELECT 1 LIMIT 25e0", null],
		["SELECT 1 LIMIT NULL", null],
		["SELECT 1 LIMIT 99999999999999999999", null],
		["SELECT 1 LIMIT 5 BY x", null],
		["SELECT 1 FETCH FIRST 3 ROWS ONLY", null],
		// The outermost one only: a subquery's and a CTE's are the query's own business.
		["SELECT * FROM (SELECT 1 LIMIT 3)", null],
		["WITH a AS (SELECT 1 LIMIT 3) SELECT * FROM a LIMIT 4", 4],
		["(SELECT 1 LIMIT 3)", 3],
		["SELECT 1 UNION ALL SELECT 2 LIMIT 3", 3],
		// A pipe's: the last thing the query does, or none.
		["FROM events |> LIMIT 5", 5],
		["FROM events |> LIMIT 5 |> WHERE x > 1", null],
		["SELECT * FROM events LIMIT 5 |> WHERE x > 1", null],
		["SELECT * FROM events LIMIT 5 |> LIMIT 3", 3],
		["SELECT 1; SELECT 2", null],
		["DELETE FROM events", null],
	])("%s is %s", (sql, expected) => {
		expect(queryLimit(sql)).toBe(expected);
	});

	it("is what a probe says the query's own LIMIT is", () => {
		for (const sql of [
			"SELECT uuid FROM events LIMIT 25",
			"SELECT uuid FROM events",
			"SELECT uuid FROM events LIMIT 0",
			"SELECT uuid FROM events LIMIT 50000",
			"SELECT uuid FROM events LIMIT (7)",
			"FROM events |> LIMIT 5",
		]) {
			expect(probed(sql).probe?.explicit, sql).toBe(queryLimit(sql));
		}
	});
});

describe("probing", () => {
	it("asks for one row more than the query's own LIMIT, and answers with the LIMIT", () => {
		const compiled = probed("SELECT uuid FROM events LIMIT 5");
		expect(tail(compiled)).toBe("SELECT uuid FROM events LIMIT 6");
		expect(compiled.probe).toEqual({ limit: 5, explicit: 5 });
	});

	it("keeps a LIMIT past the page's rows, where a page would lower it", () => {
		// An alert reads every row its query returns, up to the query's own LIMIT.
		const compiled = probed("SELECT uuid FROM events LIMIT 5000");
		expect(tail(compiled)).toBe("SELECT uuid FROM events LIMIT 5001");
		expect(compiled.probe).toEqual({ limit: 5000, explicit: 5000 });
		expect(tail(compileSql({ ...asked("SELECT uuid FROM events LIMIT 5000") }))).toBe(
			"SELECT uuid FROM events LIMIT 101",
		);
	});

	it("appends a row more than the page's rows to a query with no LIMIT", () => {
		const compiled = probed("SELECT uuid FROM events");
		expect(tail(compiled)).toBe("SELECT uuid FROM events\nLIMIT 101");
		expect(compiled.probe).toEqual({ limit: 100, explicit: null });
		expect(probed("SELECT uuid FROM events", { limit: 7 }).probe).toEqual({
			limit: 7,
			explicit: null,
		});
	});

	it("probes up to 49,999 rows, a row more fitting under 50,000, and not 50,000 or more", () => {
		expect(tail(probed("SELECT uuid FROM events LIMIT 49999"))).toBe(
			"SELECT uuid FROM events LIMIT 50000",
		);
		expect(probed("SELECT uuid FROM events LIMIT 49999").probe?.limit).toBe(49_999);
		for (const sql of [
			"SELECT uuid FROM events LIMIT 50000",
			"SELECT uuid FROM events LIMIT 60000",
		]) {
			const compiled = probed(sql);
			expect(tail(compiled), sql).toBe(sql);
			expect(compiled.probe?.limit, sql).toBeNull();
		}
	});

	it("leaves a LIMIT of 0 as written, and cannot tell", () => {
		const compiled = probed("SELECT uuid FROM events LIMIT 0");
		expect(tail(compiled)).toBe("SELECT uuid FROM events LIMIT 0");
		expect(compiled.probe).toEqual({ limit: null, explicit: 0 });
	});

	it.each([
		"SELECT uuid FROM events LIMIT 1 + 1",
		"SELECT uuid FROM events LIMIT '5'",
		"SELECT uuid FROM events LIMIT 2.5",
		"SELECT uuid FROM events LIMIT 25e0",
		"SELECT uuid FROM events LIMIT NULL",
		"SELECT uuid FROM events LIMIT 5 BY event",
		"SELECT uuid FROM events FETCH FIRST 3 ROWS ONLY",
		"SELECT uuid FROM events ORDER BY uuid FETCH FIRST 50 PERCENT ROWS ONLY",
	])("leaves %s as written, and cannot tell", (sql) => {
		const compiled = probed(sql);
		expect(tail(compiled)).toBe(sql);
		expect(compiled.probe).toEqual({ limit: null, explicit: null });
	});

	it("reads a constant in parentheses as the constant", () => {
		const compiled = probed("SELECT uuid FROM events LIMIT (5)");
		expect(tail(compiled)).toBe("SELECT uuid FROM events LIMIT (6)");
		expect(compiled.probe).toEqual({ limit: 5, explicit: 5 });
	});

	it("probes a set operation's LIMIT, which bounds its whole result", () => {
		const compiled = probed("SELECT event FROM events UNION ALL SELECT event FROM events LIMIT 3");
		expect(tail(compiled)).toBe(
			"SELECT event FROM events UNION ALL SELECT event FROM events LIMIT 4",
		);
		expect(compiled.probe).toEqual({ limit: 3, explicit: 3 });
	});

	it("probes a query in parentheses by its own LIMIT", () => {
		const compiled = probed("(SELECT uuid FROM events LIMIT 3)");
		expect(tail(compiled)).toBe("(SELECT uuid FROM events LIMIT 4)");
		expect(compiled.probe).toEqual({ limit: 3, explicit: 3 });
		expect(tail(probed("(SELECT uuid FROM events)"))).toBe("(SELECT uuid FROM events)\nLIMIT 101");
	});

	it("leaves a subquery's and a CTE's LIMIT to the query", () => {
		const compiled = probed(
			"WITH a AS (SELECT uuid FROM events LIMIT 3) SELECT * FROM (SELECT uuid FROM a LIMIT 2)",
		);
		expect(tail(compiled)).toMatch(
			/a AS \(SELECT uuid FROM events LIMIT 3\)\s*SELECT \* FROM \(SELECT uuid FROM a LIMIT 2\)\nLIMIT 101$/,
		);
		expect(compiled.probe).toEqual({ limit: 100, explicit: null });
	});

	it("probes a pipe's LIMIT where it is the last thing the query does", () => {
		const last = probed("FROM events |> WHERE event = 'a' |> LIMIT 5");
		expect(tail(last)).toBe("SELECT * FROM events |> WHERE event = 'a' |> LIMIT 6");
		expect(last.probe).toEqual({ limit: 5, explicit: 5 });
		// None: the page's rows, a pipe after the rest.
		const none = probed("FROM events |> WHERE event = 'a'");
		expect(tail(none)).toBe("SELECT * FROM events |> WHERE event = 'a'\n|> LIMIT 101");
		expect(none.probe).toEqual({ limit: 100, explicit: null });
		// A last pipe's LIMIT under a clause's: the last bounds the rows.
		const twice = probed("SELECT uuid FROM events LIMIT 5 |> LIMIT 3");
		expect(tail(twice)).toBe("SELECT uuid FROM events LIMIT 5 |> LIMIT 4");
		expect(twice.probe).toEqual({ limit: 3, explicit: 3 });
	});

	it.each([
		"FROM events |> LIMIT 5 |> WHERE event = 'a'",
		"SELECT uuid FROM events LIMIT 5 |> WHERE event = 'a'",
		"FROM events |> LIMIT 5 OFFSET 2",
	])("cannot tell where more is done after a LIMIT, or it skips rows: %s", (sql) => {
		const compiled = probed(sql);
		expect(compiled.probe?.limit).toBeNull();
		// Nothing raised, nothing appended.
		expect(tail(compiled)).toBe(sql.startsWith("FROM") ? `SELECT * ${sql}` : sql);
	});

	it("without the page's rows, probes only the query's own LIMIT", () => {
		const none = probed("SELECT uuid FROM events", { limit: undefined });
		expect(tail(none)).toBe("SELECT uuid FROM events");
		expect(none.probe).toEqual({ limit: null, explicit: null });
		const own = probed("SELECT uuid FROM events LIMIT 5", { limit: undefined });
		expect(tail(own)).toBe("SELECT uuid FROM events LIMIT 6");
		expect(own.probe).toEqual({ limit: 5, explicit: 5 });
	});

	it("still refuses an OFFSET", () => {
		expect(refusal(() => probed("SELECT uuid FROM events LIMIT 5 OFFSET 5")).message).toMatch(
			/OFFSET/,
		);
		expect(refusal(() => probed("SELECT uuid FROM events LIMIT 5, 5")).message).toMatch(/OFFSET/);
	});

	it("changes nothing where it is not asked for", () => {
		for (const sql of [
			"SELECT uuid FROM events",
			"SELECT uuid FROM events LIMIT 5",
			"SELECT uuid FROM events LIMIT 5000",
			"SELECT uuid FROM events LIMIT 50000",
			"SELECT uuid FROM events LIMIT 0",
			"SELECT uuid FROM events LIMIT 1 + 1",
			"SELECT uuid FROM events FETCH FIRST 3 ROWS ONLY",
			"SELECT 1 UNION ALL SELECT 2",
			"FROM events |> LIMIT 5",
			"FROM events |> WHERE event = 'a'",
		]) {
			const plain = compileSql(asked(sql));
			expect(plain.probe, sql).toBeUndefined();
			expect(compileSql({ ...asked(sql), probe: false }), sql).toEqual(plain);
		}
		// As a page has always been asked for.
		expect(tail(compileSql(asked("SELECT uuid FROM events LIMIT 5")))).toBe(
			"SELECT uuid FROM events LIMIT 5",
		);
		expect(tail(compileSql(asked("SELECT uuid FROM events")))).toBe(
			"SELECT uuid FROM events\nLIMIT 101",
		);
	});
});

/** A page's ask, as `/v0/sql` makes one: no probe. */
function asked(query: string): SqlAsk {
	return { query, project_id: "test", window: WINDOW, limit: 100 };
}

// --- Run: twelve events, so a LIMIT under twelve is cut and one at or over it is not.

const EVENTS: Made[] = Array.from({ length: 12 }, (_, i) => ({
	person: `p${i % 3}`,
	event: i % 2 === 0 ? "$pageview" : "signup",
	at: `2026-01-01 ${String(10 + (i % 10)).padStart(2, "0")}:00:00`,
}));

/** The events table as DataFusion takes it: every column the virtual table reads. */
function fusionTables(): Record<string, FusionTable> {
	const made = madeFusionTables(EVENTS);
	const events = made.events as FusionTable;
	const more: Record<string, "string" | "timestamp"> = {
		project_id: "string",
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

describe.skipIf(!hasDuckDb() || !hasUv())("the probed SQL, run in both engines", () => {
	const { engine, done } = madeEngine(EVENTS);
	afterAll(done);
	const tables = fusionTables();

	/** How many rows each engine gives back for the probed query, and how many the answer shows. */
	async function run(query: string, rows = 100) {
		const plan = (dialect: "duckdb" | "r2sql"): { plan: QueryPlan; probe: Compiled["probe"] } => {
			const compiled = compileSql(
				{ query, project_id: "test", window: WINDOW, limit: rows, probe: true },
				{ catalog: LOCAL_CATALOG, dialect },
			);
			return { plan: compiled.plan, probe: compiled.probe };
		};
		// DuckDB has no pipe syntax: a pipe's query is DataFusion's alone, as Basin SQL runs it.
		const duck = query.includes("|>") ? null : (await engine.run(plan("duckdb").plan)).rows.length;
		const fusion = datafusionWith(plan("r2sql").plan.sql, tables).length;
		return { duck, fusion, limit: plan("r2sql").probe?.limit };
	}

	it.each([
		// Cut: a row past the LIMIT comes back.
		["SELECT uuid FROM events LIMIT 5", 100, 6, 5],
		["SELECT uuid FROM events", 10, 11, 10],
		["SELECT event FROM events UNION ALL SELECT event FROM events LIMIT 20", 100, 21, 20],
		["FROM events |> LIMIT 5", 100, 6, 5],
		// Whole: exactly the LIMIT, or fewer, as PostHog's `test_exact_limit_match` has it.
		["SELECT uuid FROM events LIMIT 12", 100, 12, 12],
		["SELECT uuid FROM events LIMIT 20", 100, 12, 20],
		["SELECT uuid FROM events", 12, 12, 12],
		["SELECT event FROM events UNION ALL SELECT event FROM events LIMIT 30", 100, 24, 30],
		["(SELECT uuid FROM events LIMIT 3)", 100, 4, 3],
	] as const)("%s, %s rows a page: %s back", async (query, rows, back, limit) => {
		const ran = await run(query, rows);
		expect(ran.limit).toBe(limit);
		if (ran.duck !== null) expect(ran.duck).toBe(back);
		expect(ran.fusion).toBe(back);
		// More than the limit: the limit cut the result.
		expect(back > limit).toBe(back === limit + 1);
	});
});
