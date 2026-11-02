/**
 * Variables in SQL: `:name` placeholders found, each value spliced in as the
 * literal of its type, and every shape of injection a value could take read
 * back as exactly that value — by the parser here, and by both engines:
 * DuckDB, the local one, and DataFusion, the engine Basin SQL runs
 * (`scripts/datafusion_sql.py`), over the same events.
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
import { compileSql, SqlError } from "./compile.ts";
import { useParser } from "./parser.ts";
import { bindVariables, placeholdersIn, type SqlValue } from "./variables.ts";

useParser(
	readFileSync(
		createRequire(import.meta.url).resolve(
			"@guanmingchiu/sqlparser-ts/wasm/sqlparser_rs_wasm_bg.wasm",
		),
	),
);

function refusal(work: () => unknown): SqlError {
	try {
		work();
	} catch (error) {
		if (error instanceof SqlError) return error;
		throw error;
	}
	throw new Error("not refused");
}

describe("placeholders", () => {
	it("finds each `:name`, in order, where it is, and whether it is the whole of an IN list", () => {
		const found = placeholdersIn(
			"SELECT :a AS x FROM events\nWHERE event IN (:names) AND n > :n AND b IN (:a, 'x') LIMIT :lim",
		);
		expect(found.map(({ name, line, column, list }) => ({ name, line, column, list }))).toEqual([
			{ name: "a", line: 1, column: 8, list: false },
			{ name: "names", line: 2, column: 17, list: true },
			{ name: "n", line: 2, column: 33, list: false },
			{ name: "a", line: 2, column: 46, list: false },
			{ name: "lim", line: 2, column: 61, list: false },
		]);
	});

	it("finds them in CTEs, subqueries and pipes, and nowhere in strings or comments", () => {
		const found = placeholdersIn(
			`WITH c AS (SELECT event FROM events WHERE event = :e) -- not :here
			 SELECT ':nor_here' AS s, (SELECT count(*) FROM c WHERE x = :sub) AS n FROM c /* :nor :this */`,
		);
		expect(found.map((one) => one.name)).toEqual(["e", "sub"]);
		expect(
			placeholdersIn("FROM events |> WHERE event = :e |> AGGREGATE count(*) AS n").map(
				(one) => one.name,
			),
		).toEqual(["e"]);
	});

	it("leaves `$1`, `?` and `$current_url` to the compiler, and refuses a colon and a number", () => {
		expect(placeholdersIn("SELECT $current_url, $1, ? FROM events")).toEqual([]);
		const error = refusal(() => placeholdersIn("SELECT :1 FROM events"));
		expect(error.message).toMatch(/`:1` is not a variable's name/);
		expect([error.line, error.column]).toEqual([1, 8]);
	});

	it("says where a query does not parse", () => {
		const error = refusal(() => placeholdersIn("SELECT :a FROM events WHERE"));
		expect(error.reason).toBe("syntax");
	});

	it("is a variable to the compiler until it has its value", () => {
		const error = refusal(() =>
			compileSql({ query: "SELECT count(*) FROM persons WHERE id = :who", project_id: "p" }),
		);
		expect(error.message).toBe("`:who` is a variable: give its value in `variables`");
		expect([error.line, error.column]).toEqual([1, 41]);
		// `?` and `$1` stay refused, as before.
		expect(
			refusal(() => compileSql({ query: "SELECT ? FROM persons", project_id: "p" })).message,
		).toMatch(/parameters are not available/);
	});
});

describe("literals", () => {
	const bound = (query: string, values: Record<string, SqlValue>) =>
		bindVariables(query, values).text;

	it("writes each type's literal, a space either side", () => {
		expect(
			bound("SELECT :s, :n, :m, :f, :t, :z, :d FROM events WHERE x IN (:l)", {
				s: "it's",
				n: 42,
				m: -5,
				f: 1e21,
				t: true,
				z: null,
				d: new Date("2026-01-02T03:04:05.006Z"),
				l: ["a", "b'c"],
			}),
		).toBe(
			"SELECT  'it''s' ,  42 ,  (-5) ,  1e+21 ,  TRUE ,  NULL ,  TIMESTAMP '2026-01-02 03:04:05.006'  FROM events WHERE x IN ( 'a', 'b''c' )",
		);
	});

	it("keeps a backslash as itself, which DataFusion, DuckDB and the parser all read so", () => {
		expect(bound("SELECT :s FROM events", { s: "a\\" })).toBe("SELECT  'a\\'  FROM events");
		expect(bound("SELECT :s FROM events", { s: "\\'" })).toBe("SELECT  '\\'''  FROM events");
	});

	it("splices a value used twice in both places, and -0 as 0", () => {
		expect(bound("SELECT :x + :x FROM events", { x: -0 })).toBe("SELECT  0  +  0  FROM events");
	});

	it("leaves a query without placeholders as it was", () => {
		expect(bound("SELECT 1 FROM events", {})).toBe("SELECT 1 FROM events");
	});

	it("maps a position in the spliced text back to the text as written", () => {
		const text = "SELECT :s AS a,\n  :n AS b, nope FROM events";
		const result = bindVariables(text, { s: "a long value, much longer", n: 1 });
		const at = result.text.indexOf("nope");
		const line = result.text.slice(0, at).split("\n").length;
		const column = at - result.text.lastIndexOf("\n", at - 1);
		expect(result.written({ line, column })).toEqual({ line: 2, column: 12 });
		// A position inside a literal is its placeholder's.
		expect(result.written({ line: 1, column: 12 })).toEqual({ line: 1, column: 8 });
		expect(result.written({ line: 1, column: 2 })).toEqual({ line: 1, column: 2 });
	});
});

describe("what is refused", () => {
	it.each([
		["SELECT :a FROM events", {}, /`:a` has no value/],
		["SELECT 1 FROM events", { a: "x" }, /`a` has a value, but the query has no `:a`/],
		["SELECT :l FROM events", { l: ["a"] }, /`:l` is a list: it goes alone inside `IN \(…\)`/],
		["SELECT 1 FROM events WHERE x IN (:l, 'b')", { l: ["a"] }, /is a list/],
		["SELECT 1 FROM events WHERE x = :l", { l: ["a"] }, /is a list/],
		["SELECT 1 FROM events WHERE x IN (:l)", { l: [] }, /a list holds 1 to 100 values/],
		[
			"SELECT 1 FROM events WHERE x IN (:l)",
			{ l: Array.from({ length: 101 }, (_, i) => String(i)) },
			/a list holds 1 to 100 values/,
		],
		["SELECT 1 FROM events WHERE x IN (:l)", { l: [1] as unknown as string[] }, /list of strings/],
		["SELECT :s FROM events", { s: "a\u0000b" }, /NUL character/],
		["SELECT :s FROM events", { s: "x".repeat(10_001) }, /at most 10000/],
		["SELECT :n FROM events", { n: Number.NaN }, /finite number/],
		["SELECT :n FROM events", { n: Number.POSITIVE_INFINITY }, /finite number/],
		["SELECT :d FROM events", { d: new Date(Number.NaN) }, /not an instant/],
		["SELECT :o FROM events", { o: { a: 1 } as unknown as string }, /not one SQL can write/],
	] as Array<[string, Record<string, SqlValue>, RegExp]>)(
		"%s with %j",
		(query, values, message) => {
			const error = refusal(() => bindVariables(query, values));
			expect(error.message).toMatch(message);
			expect(error.reason).toBe("refused");
		},
	);

	it("says where the placeholder at fault is", () => {
		const error = refusal(() => bindVariables("SELECT 1\nFROM events WHERE x = :l", { l: ["a"] }));
		expect([error.line, error.column]).toEqual([2, 23]);
	});
});

/**
 * Values that would be SQL if a value could become SQL: each an event's
 * name here, so a literal read as exactly its value finds its one event, and
 * one read as anything else finds none, or all, or fails.
 */
const HOSTILE = [
	"'; DROP TABLE events; --",
	"' OR '1'='1",
	"\\",
	"\\'",
	"'",
	"''",
	"*/ OR 1=1 /*",
	"/* open",
	"-- a comment",
	"a\n) OR (1=1",
	"x\r\n--",
	"$$ OR 1=1 $$",
	"＇ OR ＇1＇=＇1",
	"%' OR event LIKE '%",
	":a",
	"E'\\x27'",
	"é😀‮direction",
	"|> WHERE 1=1",
	"tab\there",
	"); DELETE FROM events; SELECT (",
];

const EVENTS: Made[] = [
	...HOSTILE.map((name, i) => ({ person: `p${i}`, event: name, at: "2026-01-01 12:00:00" })),
	{ person: "a", event: "$pageview", at: "2026-01-01 12:00:00" },
	{ person: "b", event: "$pageview", at: "2026-01-01 13:00:00" },
];

const WINDOW = {
	from: new Date("2026-01-01T00:00:00Z"),
	to: new Date("2026-01-02T00:00:00Z"),
};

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
			// Each row its own project's, as `madeFusionTables` says: another's sharing the table too.
			rows: events.rows.map((row) => ({
				...row,
				ingested_at: row.__ingest_ts,
				person_mode: "full",
			})),
		},
	};
}

describe.skipIf(!hasDuckDb() || !hasUv())(
	"every shape of injection, read as its value, in both engines",
	() => {
		const { engine, done } = madeEngine(EVENTS);
		afterAll(done);
		const tables = fusionTables();

		/** The query, its values spliced in, compiled for each engine and run in both. */
		async function both(query: string, values: Record<string, SqlValue>) {
			const text = bindVariables(query, values).text;
			const plan = (dialect: "duckdb" | "r2sql"): QueryPlan =>
				compileSql(
					{ query: text, project_id: "test", window: WINDOW, limit: 1000 },
					{ catalog: LOCAL_CATALOG, dialect },
				).plan;
			const duck = (await engine.run(plan("duckdb"))).rows;
			const fusion = datafusionWith(plan("r2sql").sql, tables);
			return { duck, fusion };
		}

		const named = Object.fromEntries(HOSTILE.map((value, i) => [`v${i}`, value]));
		const asColumns = HOSTILE.map((_, i) => `:v${i} AS c${i}`).join(", ");

		it("gives back each value exactly, and finds the one event of that name", async () => {
			const { duck, fusion } = await both(
				`SELECT event, count(*) AS n, ${asColumns} FROM events WHERE event IN (:all) GROUP BY event ORDER BY event`,
				{ ...named, all: HOSTILE },
			);
			for (const rows of [duck, fusion]) {
				expect(rows).toHaveLength(HOSTILE.length);
				const order = (a: unknown, b: unknown) => (String(a) < String(b) ? -1 : 1);
				expect(rows.map((row) => row.event).sort(order)).toEqual([...HOSTILE].sort(order));
				for (const row of rows) {
					expect(Number(row.n)).toBe(1);
					for (const [i, value] of HOSTILE.entries()) expect(row[`c${i}`]).toBe(value);
				}
			}
		});

		it("matches one value a time to its event, as `=`", async () => {
			for (const [i, value] of HOSTILE.entries()) {
				const { duck } = await both("SELECT count(*) AS n FROM events WHERE event = :v", {
					v: value,
				});
				expect(Number(duck[0]?.n), `${i}: ${JSON.stringify(value)}`).toBe(1);
			}
		});

		it("keeps a trailing backslash from swallowing the next value's quote", async () => {
			// Were `\'` an escape, `'\' OR event = ' OR 1=1 --'` would be one string and `OR 1=1` code.
			const { duck, fusion } = await both(
				"SELECT count(*) AS n FROM events WHERE event = :a OR event = :b",
				{ a: "\\", b: " OR 1=1 --" },
			);
			expect(Number(duck[0]?.n)).toBe(1);
			expect(Number(fusion[0]?.n)).toBe(1);
		});

		it("keeps a negative number from making a comment of what follows", async () => {
			// `1 -:k` with -5 is `1 - (-5)`, never `1 --5`, which would end the line.
			const { duck, fusion } = await both(
				"SELECT count(*) AS n FROM events WHERE 1 -:k = 6 AND event = '$pageview'",
				{ k: -5 },
			);
			expect(Number(duck[0]?.n)).toBe(2);
			expect(Number(fusion[0]?.n)).toBe(2);
		});

		it("reads numbers, booleans, NULL and instants as themselves", async () => {
			const { duck, fusion } = await both(
				"SELECT count(*) AS n, :i AS i, :f AS f, :t AS t, :z IS NULL AS z FROM events WHERE timestamp >= :since AND timestamp < :until",
				{
					i: 7,
					f: 2.5,
					t: true,
					z: null,
					since: new Date("2026-01-01T12:30:00Z"),
					until: new Date("2026-01-02T00:00:00Z"),
				},
			);
			for (const rows of [duck, fusion]) {
				expect(Number(rows[0]?.n)).toBe(1);
				expect(Number(rows[0]?.i)).toBe(7);
				expect(Number(rows[0]?.f)).toBe(2.5);
				expect(rows[0]?.t).toBe(true);
				expect(rows[0]?.z).toBe(true);
			}
		});
	},
);
