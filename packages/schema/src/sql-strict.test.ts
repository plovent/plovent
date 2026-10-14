/**
 * A Durable Object's SQL held to Cloudflare's limits where a local workerd
 * keeps looser ones: each limit at its edge, each refusal in the words a
 * local workerd refuses with (measured from workerd 1.20260815.1, offsets
 * and all), the tokenizer past literals, quoted names and comments, and its
 * calls checked against SQLite's own parser, `node:sqlite` held to the same
 * limits.
 */

// Node's types for `node:sqlite`, which only this test, run in Node, reads.
/// <reference types="node" />

import { DatabaseSync, type DatabaseSyncOptions } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { SQL_LIMITS } from "./sql-limits.ts";
import { objectSql, SQL_LIMITS_STRICT, sqlLimitRefusal, strictSql } from "./sql-strict.ts";

const numbers = (n: number) => Array.from({ length: n }, (_, i) => i);
const list = (n: number) => numbers(n).join(", ");
const marks = (n: number) =>
	numbers(n)
		.map(() => "?")
		.join(", ");
const refusal = (query: string, ...bindings: unknown[]) => sqlLimitRefusal(query, bindings);

/** A stand-in for `ctx.storage.sql` that records what it was asked to run. */
function recorder() {
	const ran: unknown[][] = [];
	return {
		ran,
		sql: {
			exec(query: string, ...bindings: unknown[]) {
				ran.push([query, ...bindings]);
				return { toArray: () => [{ ran: ran.length }] };
			},
		},
	};
}

describe("a statement's length", () => {
	const head = "SELECT 1 AS one /*";
	const statement = (bytes: number) => `${head}${"x".repeat(bytes - head.length - 2)}*/`;

	it("is 100,000 bytes at most, as workerd words a longer one", () => {
		expect(refusal(statement(SQL_LIMITS.statementBytes))).toBeNull();
		expect(refusal(statement(SQL_LIMITS.statementBytes + 1))).toBe(
			"statement too long: SQLITE_TOOBIG",
		);
	});

	it("counts UTF-8, and the whole query, however many statements it holds", () => {
		// 49,991 two-byte characters: 50,011 units, 100,002 bytes.
		expect(refusal(`${head}${"é".repeat(49_991)}*/`)).toBe("statement too long: SQLITE_TOOBIG");
		expect(refusal(`${head}${"é".repeat(49_990)}*/`)).toBeNull();
		const short = (k: number) => `SELECT ${k} AS x /*${"x".repeat(1000)}*/;`;
		expect(refusal(numbers(150).map(short).join("\n"))).toBe("statement too long: SQLITE_TOOBIG");
	});
});

describe("a statement's variables", () => {
	it("number 100 at most, the 101st refused where it stands", () => {
		expect(refusal(`SELECT 1 WHERE 1 IN (${marks(100)})`, ...numbers(100))).toBeNull();
		// workerd: `too many SQL variables at offset 321: SQLITE_ERROR`.
		expect(refusal(`SELECT 1 WHERE 1 IN (${marks(101)})`, ...numbers(101))).toBe(
			"too many SQL variables at offset 321: SQLITE_ERROR",
		);
		expect(refusal("SELECT ?100", 1)).toBeNull();
		expect(refusal("SELECT ?101", 1)).toBe(
			"variable number must be between ?1 and ?100 at offset 7: SQLITE_ERROR",
		);
		expect(refusal("SELECT ?0")).toBe(
			"variable number must be between ?1 and ?100 at offset 7: SQLITE_ERROR",
		);
	});

	it("number as SQLite numbers them: a name once, `?NNN` its own, `?` the next", () => {
		const named = numbers(100)
			.map((i) => `:v${i}`)
			.join(", ");
		expect(refusal(`SELECT ${named}, :v0, :v99`)).toBeNull();
		expect(refusal(`SELECT ${named}, @v0`)).toMatch(/^too many SQL variables at offset \d+/);
		expect(refusal(`SELECT ?100, ?`)).toBe("too many SQL variables at offset 13: SQLITE_ERROR");
		expect(refusal(`SELECT ?50, ${marks(50)}`)).toBeNull();
	});

	it("count from the statement they are in", () => {
		// workerd: the second statement's 101st, at 321 from that statement's start.
		expect(refusal(`SELECT 1; SELECT 1 WHERE 1 IN (${marks(101)})`, ...numbers(101))).toBe(
			"too many SQL variables at offset 321: SQLITE_ERROR",
		);
	});
});

describe("a call's arguments", () => {
	const call = (n: number) => `json_array(${list(n)})`;

	it("are 32 at most, the call named as written and found where it starts", () => {
		expect(refusal(`SELECT ${call(32)} AS a`)).toBeNull();
		expect(refusal(`SELECT ${call(33)} AS a`)).toBe(
			"too many arguments on function json_array at offset 7: SQLITE_ERROR",
		);
		// As workerd answered each, past 127 arguments.
		expect(refusal(`SELECT  JSON_ARRAY ( ${list(33)}) AS a`)).toBe(
			"too many arguments on function JSON_ARRAY at offset 8: SQLITE_ERROR",
		);
		expect(refusal(`SELECT "json_array"(${list(33)}) AS a`)).toBe(
			'too many arguments on function "json_array" at offset 7: SQLITE_ERROR',
		);
		// A quoted name's own quote, doubled, is part of it.
		expect(refusal(`SELECT "my""fn"(${list(33)}) AS a`)).toBe(
			'too many arguments on function "my""fn" at offset 7: SQLITE_ERROR',
		);
		expect(refusal(`SELECT max(1, ${call(33)}) AS a`)).toBe(
			"too many arguments on function json_array at offset 14: SQLITE_ERROR",
		);
		expect(refusal(`SELECT coalesce(${list(33)}) AS n`)).toBe(
			"too many arguments on function coalesce at offset 7: SQLITE_ERROR",
		);
		expect(refusal(`SELECT replace(${list(33)}) AS n`)).toBe(
			"too many arguments on function replace at offset 7: SQLITE_ERROR",
		);
		expect(refusal(`SELECT json_array(${list(32)}, (SELECT 1)) AS a`)).toBe(
			"too many arguments on function json_array at offset 7: SQLITE_ERROR",
		);
	});

	it("are found from their statement's start, as workerd counts it", () => {
		const at = (query: string) => refusal(query)?.match(/at offset (\d+)/)?.[1];
		expect(at(`   SELECT ${call(33)} AS a`)).toBe("10");
		expect(at(`/* c */ SELECT ${call(33)} AS a`)).toBe("15");
		expect(at(`-- c\nSELECT ${call(33)} AS a`)).toBe("12");
		expect(at(`SELECT 1;\n  SELECT ${call(33)} AS a`)).toBe("7");
		expect(at(`SELECT 1; /* c */ SELECT ${call(33)} AS a`)).toBe("15");
		expect(at(`SELECT 1;SELECT ${call(33)} AS a`)).toBe("7");
		// In bytes: the two-byte é before it.
		expect(at(`SELECT 'é', ${call(33)} AS a`)).toBe("13");
	});

	it("are not counted inside a literal, a quoted name or a comment", () => {
		const commas = list(40);
		expect(refusal(`SELECT 'json_array(${commas})' AS a`)).toBeNull();
		expect(refusal(`SELECT 'it''s (${commas}' AS a, json_array('a, b') AS b`)).toBeNull();
		expect(refusal(`SELECT json_array('${commas}', 'x(1, 2)', "a,b") AS a`)).toBeNull();
		expect(refusal(`SELECT "json_array(${commas})" FROM t`)).toBeNull();
		expect(refusal(`SELECT [f(${commas})] FROM t`)).toBeNull();
		expect(refusal(`SELECT \`f(${commas})\` FROM t`)).toBeNull();
		expect(refusal(`SELECT X'00ff' AS b, 1 /* json_array(${commas}) */`)).toBeNull();
		expect(refusal(`-- json_array(${commas})\nSELECT 1`)).toBeNull();
		expect(refusal(`SELECT 1 -- json_array(${commas})`)).toBeNull();
		// And a literal's own quote doubled does not end it early.
		expect(refusal(`SELECT 'a''b', ${call(33)}`)).toMatch(/^too many arguments/);
	});

	it("are not a list a statement names: a table's columns, a CTE's, an IN list, VALUES, an aggregate's ORDER BY", () => {
		const columns = numbers(40).map((i) => `c${i}`);
		expect(refusal(`CREATE TABLE t (${columns.map((c) => `${c} TEXT`).join(", ")})`)).toBeNull();
		expect(
			refusal(`CREATE TABLE IF NOT EXISTS main.t (${columns.join(", ")}, PRIMARY KEY (c0, c1))`),
		).toBeNull();
		expect(refusal(`INSERT INTO t (${columns.join(", ")}) VALUES (${list(40)})`)).toBeNull();
		expect(refusal(`INSERT OR REPLACE INTO main.t(${columns.join(", ")}) SELECT 1`)).toBeNull();
		expect(refusal(`CREATE UNIQUE INDEX i ON t (${columns.join(", ")})`)).toBeNull();
		expect(refusal(`CREATE TABLE u (a INTEGER REFERENCES t (${columns.join(", ")}))`)).toBeNull();
		expect(
			refusal(`WITH w(${columns.join(", ")}) AS (SELECT ${list(40)}) SELECT * FROM w`),
		).toBeNull();
		expect(
			refusal(`WITH w(${columns.join(", ")}) AS MATERIALIZED (SELECT ${list(40)}) SELECT 1`),
		).toBeNull();
		expect(refusal(`SELECT 1 WHERE 1 IN (${list(200)})`)).toBeNull();
		expect(refusal(`SELECT * FROM (VALUES (${list(40)}), (${list(40)}))`)).toBeNull();
		expect(refusal(`SELECT (${list(40)}) = (${list(40)})`)).toBeNull();
		expect(refusal(`SELECT group_concat(a, ',' ORDER BY ${columns.join(", ")}) FROM t`)).toBeNull();
		expect(refusal(`SELECT count(*) FILTER (WHERE 1 IN (${list(40)})) FROM t`)).toBeNull();
		// A join's condition is an expression: a call there is a call.
		expect(refusal(`SELECT 1 FROM t JOIN u ON ${call(33)}`)).toMatch(
			/^too many arguments on function json_array/,
		);
	});
});

describe("a bound value", () => {
	it("is 2,000,000 bytes at most, a string's counted in UTF-8", () => {
		expect(refusal("SELECT length(?)", "x".repeat(SQL_LIMITS.rowBytes))).toBeNull();
		expect(refusal("SELECT length(?)", "x".repeat(SQL_LIMITS.rowBytes + 1))).toBe(
			"string or blob too big: SQLITE_TOOBIG",
		);
		expect(refusal("SELECT length(?)", "é".repeat(1_000_000))).toBeNull();
		expect(refusal("SELECT length(?)", "é".repeat(1_000_001))).toBe(
			"string or blob too big: SQLITE_TOOBIG",
		);
		expect(refusal("SELECT length(?)", "😀".repeat(500_000))).toBeNull();
		expect(refusal("SELECT ?, ?, ?", 1, null, "😀".repeat(500_001))).toBe(
			"string or blob too big: SQLITE_TOOBIG",
		);
	});

	it("is a BLOB of 2,000,000 bytes at most, as a buffer or a view of one", () => {
		expect(refusal("SELECT length(?)", new ArrayBuffer(SQL_LIMITS.rowBytes))).toBeNull();
		expect(refusal("SELECT length(?)", new ArrayBuffer(SQL_LIMITS.rowBytes + 1))).toBe(
			"string or blob too big: SQLITE_TOOBIG",
		);
		expect(refusal("SELECT length(?)", new Uint8Array(SQL_LIMITS.rowBytes + 1))).toBe(
			"string or blob too big: SQLITE_TOOBIG",
		);
	});

	it("is checked after the statement, as SQLite binds after preparing", () => {
		const big = "x".repeat(SQL_LIMITS.rowBytes + 1);
		expect(refusal(`SELECT json_array(${list(33)}), ?`, big)).toMatch(/^too many arguments/);
	});
});

describe("strictSql", () => {
	it("refuses before the object's SQL runs anything", () => {
		const { ran, sql } = recorder();
		const strict = strictSql(sql);
		expect(() => strict.exec(`SELECT json_array(${list(33)})`)).toThrow(
			new Error("too many arguments on function json_array at offset 7: SQLITE_ERROR"),
		);
		expect(() => strict.exec(`SELECT 1 WHERE 1 IN (${marks(101)})`, ...numbers(101))).toThrow(
			"too many SQL variables at offset 321: SQLITE_ERROR",
		);
		expect(() => strict.exec("SELECT ?", "x".repeat(SQL_LIMITS.rowBytes + 1))).toThrow(
			"string or blob too big: SQLITE_TOOBIG",
		);
		expect(ran).toEqual([]);
	});

	it("runs what is within the limits as the object's SQL would, and is the object otherwise", () => {
		// As workerd's own: a getter and a method that read the object itself, which a proxy is not.
		class NativeSql {
			readonly ran: unknown[][] = [];
			readonly Cursor = class Cursor {
				readonly rows: unknown[] = [];
			};
			readonly #size = 4096;
			exec(query: string, ...bindings: unknown[]) {
				this.ran.push([query, ...bindings]);
				return { toArray: () => [{ ran: this.ran.length }] };
			}
			get databaseSize() {
				return this.#size;
			}
			pages() {
				return this.#size / 4096;
			}
		}
		const native = new NativeSql();
		const strict = strictSql(native);
		expect(strict.exec("SELECT ? AS a", 1).toArray()).toEqual([{ ran: 1 }]);
		expect(strict.exec(`SELECT json_array(${list(32)})`).toArray()).toEqual([{ ran: 2 }]);
		expect(native.ran).toEqual([["SELECT ? AS a", 1], [`SELECT json_array(${list(32)})`]]);
		expect(strict.databaseSize).toBe(4096);
		expect(strict.pages()).toBe(1);
		expect(strict.Cursor).toBe(native.Cursor);
	});
});

describe("objectSql", () => {
	it("holds an object's SQL to the limits only where its env says so", () => {
		for (const on of [{ [SQL_LIMITS_STRICT]: "true" }, { [SQL_LIMITS_STRICT]: true }]) {
			const { ran, sql } = recorder();
			expect(() => objectSql(sql, on).exec(`SELECT max(${list(33)})`)).toThrow(
				/^too many arguments on function max/,
			);
			expect(ran).toEqual([]);
		}
		for (const off of [
			{},
			{ [SQL_LIMITS_STRICT]: "false" },
			{ [SQL_LIMITS_STRICT]: false },
			null,
		]) {
			const { sql } = recorder();
			expect(objectSql(sql, off)).toBe(sql);
		}
	});
});

describe("calls, as SQLite's own parser finds them", () => {
	// `node:sqlite` held to Cloudflare's 32 arguments and 100 variables: what it
	// refuses as too many, strictSql must refuse, and nothing else.
	const db = new DatabaseSync(":memory:", {
		limits: { functionArg: SQL_LIMITS.functionArguments, variableNumber: SQL_LIMITS.parameters },
	} as DatabaseSyncOptions);
	const columns = numbers(40).map((i) => `c${i}`);
	db.exec(`CREATE TABLE t (${columns.join(", ")}, a, b)`);
	db.exec("CREATE TABLE u (a, b)");
	const sqliteRefuses = (query: string) => {
		try {
			db.prepare(query);
			return false;
		} catch (error) {
			const message = (error as Error).message;
			if (/too many (arguments|SQL variables)|variable number/.test(message)) return true;
			throw error;
		}
	};
	const statements = [
		`SELECT json_array(${list(32)})`,
		`SELECT json_array(${list(33)})`,
		`SELECT json_object(${numbers(16)
			.map((i) => `'k${i}', ${i}`)
			.join(", ")})`,
		`SELECT json_object(${numbers(17)
			.map((i) => `'k${i}', ${i}`)
			.join(", ")})`,
		`SELECT max(1, min(${list(33)}))`,
		`SELECT "max"(${list(33)})`,
		`SELECT "a""b"(${list(33)})`,
		`SELECT $a, @b, :c, ${marks(97)}`,
		`SELECT $a, @b, :c, ${marks(98)}`,
		`SELECT replace(${list(33)})`,
		`SELECT printf('%d', ${list(31)})`,
		`SELECT printf('%d', ${list(32)})`,
		`INSERT INTO t (${columns.join(", ")}) VALUES (${list(40)})`,
		`INSERT INTO main.t(${columns.join(", ")}) SELECT ${list(40)}`,
		`REPLACE INTO t (${columns.join(", ")}) VALUES (${list(40)})`,
		`CREATE TABLE IF NOT EXISTS v (${columns.map((c) => `${c} TEXT`).join(", ")})`,
		`CREATE INDEX IF NOT EXISTS i ON t (${columns.join(", ")})`,
		`WITH w(${columns.join(", ")}) AS (SELECT ${list(40)}) SELECT c0 FROM w`,
		`SELECT 1 WHERE 1 IN (${list(200)})`,
		`SELECT * FROM (VALUES (${list(40)}))`,
		`SELECT (${list(40)}) = (${list(40)})`,
		`SELECT group_concat(a, ',' ORDER BY ${columns.join(", ")}) FROM t`,
		`SELECT count(*) FILTER (WHERE a IN (${list(40)})) FROM t`,
		`SELECT 1 FROM t JOIN u ON u.a = coalesce(${list(33)})`,
		`SELECT 'json_array(${list(40)})', "c0" FROM t`,
		`SELECT 1 /* max(${list(40)}) */`,
		`UPDATE t SET (${columns.slice(0, 35).join(", ")}) = (${list(35)})`,
		`INSERT INTO u (a, b) VALUES (1, 2) ON CONFLICT DO UPDATE SET b = max(${list(33)})`,
		`SELECT ${marks(100)}`,
		`SELECT ${marks(101)}`,
		"SELECT ?100, ?",
		`SELECT ${numbers(101)
			.map((i) => `:v${i}`)
			.join(", ")}`,
	];

	it.each(statements.map((query) => [query.slice(0, 60), query]))("%s", (_, query) => {
		expect(sqlLimitRefusal(query, []) !== null).toBe(sqliteRefuses(query));
	});
});
