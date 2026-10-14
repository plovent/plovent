/**
 * A Durable Object's SQL, on `node:sqlite`, for tests that run in Node:
 * the statements that read return their rows, the rest run.
 *
 * Held to what a Durable Object's SQLite refuses (`SQL_LIMITS`): more than
 * 100 values bound to a statement, a statement over 100,000 bytes, a SQL
 * function given more than 32 arguments, a string or row over 2,000,000
 * bytes, more than 100 columns, a LIKE pattern over 50 bytes. `node:sqlite`
 * keeps those only when told, and takes 32,766 values and a gigabyte
 * otherwise, so a test on it would pass what Cloudflare refuses. A refusal
 * reads as workerd's: `too many SQL variables: SQLITE_ERROR`, `statement
 * too long: SQLITE_TOOBIG`, `string or blob too big: SQLITE_TOOBIG` (workerd
 * names the offset too, where SQLite gives one; `node:sqlite` does not).
 */

import { DatabaseSync, type DatabaseSyncOptions, type SQLInputValue } from "node:sqlite";
import { SQL_LIMITS, utf8Bytes } from "@plovent/schema";
import type { Sql } from "./object.ts";

/** SQLite's primary result codes, by number, as workerd names them after a refusal. */
const RESULT_CODES: Record<number, string> = {
	1: "ERROR",
	2: "INTERNAL",
	3: "PERM",
	4: "ABORT",
	5: "BUSY",
	6: "LOCKED",
	7: "NOMEM",
	8: "READONLY",
	9: "INTERRUPT",
	10: "IOERR",
	11: "CORRUPT",
	13: "FULL",
	17: "SCHEMA",
	18: "TOOBIG",
	19: "CONSTRAINT",
	20: "MISMATCH",
	21: "MISUSE",
	23: "AUTH",
	25: "RANGE",
};

/** A `node:sqlite` error as workerd words it: SQLite's message, then its result code. */
function inWorkerdWords(error: unknown): unknown {
	if (!(error instanceof Error) || (error as { code?: unknown }).code !== "ERR_SQLITE_ERROR")
		return error;
	const code = Number((error as { errcode?: unknown }).errcode ?? 1) & 0xff;
	error.message = `${error.message}: SQLITE_${RESULT_CODES[code] ?? "ERROR"}`;
	return error;
}

/** Each method of `target`, its refusals in workerd's words and its result as `answer` makes it. */
function worded<T extends object>(
	target: T,
	answer: (method: string, result: unknown) => unknown,
): T {
	return new Proxy(target, {
		get(object, name) {
			const value = Reflect.get(object, name, object) as unknown;
			if (typeof value !== "function") return value;
			return (...args: unknown[]) => {
				if (
					(name === "prepare" || name === "exec") &&
					typeof args[0] === "string" &&
					utf8Bytes(args[0]) > SQL_LIMITS.statementBytes
				)
					throw new Error("statement too long: SQLITE_TOOBIG");
				try {
					return answer(String(name), (value as (...a: unknown[]) => unknown).apply(object, args));
				} catch (error) {
					throw inWorkerdWords(error);
				}
			};
		},
	});
}

/**
 * An in-memory `node:sqlite` database that refuses what a Durable Object's
 * SQLite refuses, in workerd's words: what each test's stand-in for
 * `ctx.storage.sql` runs on.
 */
export function objectDatabase(): DatabaseSync {
	const limits = {
		variableNumber: SQL_LIMITS.parameters,
		functionArg: SQL_LIMITS.functionArguments,
		sqlLength: SQL_LIMITS.statementBytes,
		length: SQL_LIMITS.rowBytes,
		column: SQL_LIMITS.columns,
		likePatternLength: SQL_LIMITS.likePatternBytes,
	};
	// `limits`, which `@types/node` does not name yet, and a Node too old for it ignores.
	const db = new DatabaseSync(":memory:", { limits } as DatabaseSyncOptions);
	const kept = (db as unknown as { limits?: Record<string, number> }).limits;
	for (const [name, limit] of Object.entries(limits))
		if (kept?.[name] !== limit)
			throw new Error(
				`this Node's node:sqlite does not keep SQLite's ${name} limit, so no test here would see a Durable Object's: run the Node package.json names`,
			);
	return worded(db, (method, result) =>
		method === "prepare" ? worded(result as object, (_, value) => value) : result,
	);
}

export function nodeSql(): Sql & { db: DatabaseSync } {
	const db = objectDatabase();
	return {
		db,
		exec<T>(query: string, ...bindings: unknown[]) {
			const statement = db.prepare(query);
			const values = bindings as SQLInputValue[];
			if (/^\s*(SELECT|WITH)\b/i.test(query)) {
				const rows = statement.all(...values) as T[];
				return { toArray: () => rows };
			}
			statement.run(...values);
			return { toArray: () => [] as T[] };
		},
	};
}
