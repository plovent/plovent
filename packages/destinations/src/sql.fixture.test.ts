/**
 * The stand-in every Node test runs a Durable Object's SQL on: `node:sqlite`
 * held to what a Durable Object's SQLite refuses, each refusal in workerd's
 * words, and everything within the limits taken as it was. What this fails,
 * a test over the stand-in would pass and Cloudflare refuse.
 */

import { containsText, SQL_LIMITS } from "@plovent/schema";
import { describe, expect, it } from "vitest";
import { nodeSql } from "./sql.fixture.ts";

const numbers = (n: number) => Array.from({ length: n }, (_, i) => i);
const marks = (n: number) =>
	numbers(n)
		.map(() => "?")
		.join(", ");

function table() {
	const sql = nodeSql();
	sql.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT, b TEXT)");
	return sql;
}

describe("the stand-in for a Durable Object's SQL", () => {
	it("binds 100 values to a statement, and refuses 101", () => {
		const sql = table();
		expect(
			sql.exec(`SELECT id FROM t WHERE id IN (${marks(100)})`, ...numbers(100)).toArray(),
		).toEqual([]);
		expect(() => sql.exec(`SELECT id FROM t WHERE id IN (${marks(101)})`, ...numbers(101))).toThrow(
			"too many SQL variables: SQLITE_ERROR",
		);
		expect(() => sql.exec("SELECT ?101 AS one", 1)).toThrow(/SQLITE_ERROR$/);
	});

	it("runs a statement of 100,000 bytes, and refuses one more, as workerd does", () => {
		const sql = table();
		const head = "SELECT 1 AS one /*";
		const statement = (bytes: number) => `${head}${"x".repeat(bytes - head.length - 2)}*/`;
		expect(sql.exec(statement(SQL_LIMITS.statementBytes)).toArray()).toEqual([{ one: 1 }]);
		expect(() => sql.exec(statement(SQL_LIMITS.statementBytes + 1))).toThrow(
			"statement too long: SQLITE_TOOBIG",
		);
		// Counted in UTF-8: 50,001 two-byte characters are over.
		expect(() => sql.exec(`${head}${"é".repeat(50_001)}*/`)).toThrow("statement too long");
		expect(() => sql.db.exec(statement(SQL_LIMITS.statementBytes + 1))).toThrow(
			"statement too long: SQLITE_TOOBIG",
		);
	});

	it("calls a SQL function with 32 arguments, and refuses 33", () => {
		const sql = table();
		expect(sql.exec(`SELECT max(${numbers(32).join(", ")}) AS m`).toArray()).toEqual([{ m: 31 }]);
		expect(() => sql.exec(`SELECT max(${numbers(33).join(", ")}) AS m`)).toThrow(
			"too many arguments on function max: SQLITE_ERROR",
		);
		const pairs = (n: number) =>
			numbers(n)
				.map((i) => `'k${i}', ${i}`)
				.join(", ");
		expect(() => sql.exec(`SELECT json_object(${pairs(16)}) AS o`).toArray()).not.toThrow();
		expect(() => sql.exec(`SELECT json_object(${pairs(17)}) AS o`)).toThrow(
			"too many arguments on function json_object: SQLITE_ERROR",
		);
	});

	it("keeps a row of 2,000,000 bytes at most, a string or one of several columns", () => {
		const sql = table();
		sql.exec("INSERT INTO t (a) VALUES (?)", "x".repeat(1_999_000));
		expect(() => sql.exec("INSERT INTO t (a) VALUES (?)", "x".repeat(3_000_000))).toThrow(
			"string or blob too big: SQLITE_TOOBIG",
		);
		expect(() =>
			sql.exec("INSERT INTO t (a, b) VALUES (?, ?)", "x".repeat(1_100_000), "y".repeat(1_100_000)),
		).toThrow("string or blob too big: SQLITE_TOOBIG");
		expect(() =>
			sql.exec("SELECT length(? || ?) AS n", "x".repeat(1_100_000), "y".repeat(1_100_000)),
		).toThrow("string or blob too big");
		expect(sql.exec<{ n: number }>("SELECT count(*) AS n FROM t").toArray()).toEqual([{ n: 1 }]);
	});

	it("answers 100 columns, and refuses 101", () => {
		const sql = table();
		expect(
			Object.keys(sql.exec(`SELECT ${numbers(100).join(", ")}`).toArray()[0] ?? {}),
		).toHaveLength(100);
		expect(() => sql.exec(`SELECT ${numbers(101).join(", ")}`)).toThrow(
			"too many columns in result set: SQLITE_ERROR",
		);
	});

	it("matches a LIKE pattern of 50 bytes, and refuses 51", () => {
		const sql = table();
		expect(sql.exec("SELECT 'a' LIKE ? AS m", "%".repeat(50)).toArray()).toEqual([{ m: 1 }]);
		expect(() => sql.exec("SELECT 'a' LIKE ? AS m", "%".repeat(51))).toThrow(
			"LIKE or GLOB pattern too complex: SQLITE_ERROR",
		);
	});

	it("words SQLite's other refusals as workerd does too", () => {
		const sql = nodeSql();
		sql.exec("CREATE TABLE u (a TEXT UNIQUE)");
		sql.exec("INSERT INTO u (a) VALUES ('x')");
		expect(() => sql.exec("INSERT INTO u (a) VALUES ('x')")).toThrow(
			"UNIQUE constraint failed: u.a: SQLITE_CONSTRAINT",
		);
		expect(() => sql.exec("SELECT * FROM nowhere")).toThrow("no such table: nowhere: SQLITE_ERROR");
	});
});

describe("a search past SQLite's LIKE pattern", () => {
	it("finds what a short one finds, and runs where a pattern would be refused", () => {
		const sql = table();
		const long = `request ${"0123456789".repeat(6)} failed`;
		sql.exec("INSERT INTO t (a) VALUES (?), (?), (?)", `Log: ${long.toUpperCase()}`, "other", long);
		const found = (search: string) => {
			const where = containsText("a", search);
			return sql
				.exec<{ id: number }>(`SELECT id FROM t WHERE ${where.sql} ORDER BY id`, where.value)
				.toArray()
				.map((row) => row.id);
		};
		expect(found("REQUEST")).toEqual([1, 3]);
		expect(found(long)).toEqual([1, 3]);
		expect(() => sql.exec("SELECT id FROM t WHERE lower(a) LIKE lower(?)", `%${long}%`)).toThrow(
			"LIKE or GLOB pattern too complex",
		);
	});
});
