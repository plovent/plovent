/**
 * A Durable Object's SQL held, where it runs locally, to the limits
 * Cloudflare documents (`SQL_LIMITS`). A local workerd keeps looser ones:
 * `SqliteDatabase::setupSecurity` (workerd's `src/workerd/util/sqlite.c++`)
 * sets SQLite's limits in code, 127 arguments to a function where Cloudflare
 * takes 32 and 2,200,000 bytes to a string, BLOB or row where it promises
 * 2,000,000 (workerd 1.20260815.1; its main branch has since raised rows to
 * 8 MiB), and neither workerd's configuration nor Miniflare's options reach
 * them. So a test in workerd, or `wrangler dev`, would pass what Cloudflare
 * refuses.
 *
 * `strictSql` refuses such a statement before workerd runs it, in the words
 * a local workerd refuses one with, measured from it:
 * - `statement too long: SQLITE_TOOBIG`, for a query over 100,000 bytes;
 * - `too many SQL variables at offset 321: SQLITE_ERROR` for a variable past
 *   the 100th, and `variable number must be between ?1 and ?100 at offset 7:
 *   SQLITE_ERROR` for `?101`, so no more than 100 values are bound;
 * - `too many arguments on function json_array at offset 7: SQLITE_ERROR`,
 *   for a call given more than 32, its name as written;
 * - `string or blob too big: SQLITE_TOOBIG`, for a bound string or BLOB over
 *   2,000,000 bytes.
 * An offset counts UTF-8 bytes from its statement's start, as workerd
 * counts: the query's start for the first, and for each after a `;` the
 * first character that is not white space.
 *
 * A call is a name and its `(`, found by a small tokenizer that skips string
 * literals, quoted names and comments, less the names a statement makes or
 * writes (`INSERT INTO t (a, b)`, `CREATE TABLE t (…)`, `REFERENCES t (id)`,
 * a CTE's `name (a, b) AS (…)`) and an aggregate's terms after `ORDER BY`.
 * It reads what SQL here writes: not a trigger's body, whose `;` it would
 * take for its statement's end, nor Tcl's `$a::b`.
 *
 * What it cannot see is a row past 2,000,000 bytes made of smaller values,
 * or a value SQL itself builds: the size guards, by `rowBytes`, keep those.
 *
 * `objectSql` turns it on where an object's env sets `SQL_LIMITS_STRICT`:
 * the workerd test projects, and `pnpm dev`. Cloudflare keeps the limits
 * itself, so a deployment leaves it unset and its objects run on
 * `ctx.storage.sql` as it is.
 */

import { SQL_LIMITS, utf8Bytes } from "./sql-limits.ts";

/** A Durable Object's `ctx.storage.sql`, as far as holding it to the limits needs. */
export interface SqlRunner {
	exec(query: string, ...bindings: unknown[]): unknown;
}

/** The env var that holds an object's SQL to Cloudflare's limits: `true`, or `"true"` as a var is given. */
export const SQL_LIMITS_STRICT = "SQL_LIMITS_STRICT";

/**
 * A Durable Object's SQL as its object should run it: through `strictSql`
 * where `env` sets `SQL_LIMITS_STRICT`, and as it is where not, as every
 * deployment runs it.
 */
export function objectSql<S extends SqlRunner>(sql: S, env: unknown): S {
	const strict =
		typeof env === "object" && env !== null
			? (env as Record<string, unknown>)[SQL_LIMITS_STRICT]
			: undefined;
	return strict === true || strict === "true" ? strictSql(sql) : sql;
}

/** `sql`, refusing what Cloudflare would before `sql` runs it. Everything else is `sql`'s own. */
export function strictSql<S extends SqlRunner>(sql: S): S {
	const exec = (query: string, ...bindings: unknown[]): unknown => {
		const refusal = sqlLimitRefusal(query, bindings);
		if (refusal !== null) throw new Error(refusal);
		return sql.exec(query, ...bindings);
	};
	return new Proxy(sql, {
		get(target, name) {
			if (name === "exec") return exec;
			// Read on the object itself, as a native getter (`databaseSize`) needs.
			const value: unknown = Reflect.get(target, name);
			// A method runs on the object too; a class it names (`Cursor`, `Statement`) is left as it is.
			return typeof value === "function" && typeof name === "string" && /^[a-z]/.test(name)
				? (value as (...args: unknown[]) => unknown).bind(target)
				: value;
		},
	});
}

/** Statements already found within the limits, by their text, so each is read once. */
const WITHIN = new Set<string>();
const WITHIN_KEPT = 2000;

/**
 * Why Cloudflare would refuse running `query` with `bindings`, in workerd's
 * words, or null where it would not: its length first, then each
 * statement's variables and calls as SQLite parses them, then the values,
 * which are bound after.
 */
export function sqlLimitRefusal(query: string, bindings: readonly unknown[]): string | null {
	if (query.length > SQL_LIMITS.statementBytes / 3 && utf8Bytes(query) > SQL_LIMITS.statementBytes)
		return "statement too long: SQLITE_TOOBIG";
	if (!WITHIN.has(query)) {
		for (const statement of statementsOf(query)) {
			const refusal = refusalIn(query, statement);
			if (refusal !== null) return refusal;
		}
		if (WITHIN.size >= WITHIN_KEPT) WITHIN.clear();
		WITHIN.add(query);
	}
	for (const value of bindings) if (tooBig(value)) return "string or blob too big: SQLITE_TOOBIG";
	return null;
}

function tooBig(value: unknown): boolean {
	const limit = SQL_LIMITS.rowBytes;
	if (typeof value === "string")
		// UTF-8 takes a byte at least and three at most for each UTF-16 unit.
		return value.length > limit || (value.length * 3 > limit && utf8Bytes(value) > limit);
	if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return value.byteLength > limit;
	return false;
}

/** SQLite's keywords (sqlite.org/lang_keywords.html). */
const KEYWORDS = new Set(
	`ABORT ACTION ADD AFTER ALL ALTER ALWAYS ANALYZE AND AS ASC ATTACH AUTOINCREMENT BEFORE BEGIN
	BETWEEN BY CASCADE CASE CAST CHECK COLLATE COLUMN COMMIT CONFLICT CONSTRAINT CREATE CROSS CURRENT
	CURRENT_DATE CURRENT_TIME CURRENT_TIMESTAMP DATABASE DEFAULT DEFERRABLE DEFERRED DELETE DESC
	DETACH DISTINCT DO DROP EACH ELSE END ESCAPE EXCEPT EXCLUDE EXCLUSIVE EXISTS EXPLAIN FAIL FILTER
	FIRST FOLLOWING FOR FOREIGN FROM FULL GENERATED GLOB GROUP GROUPS HAVING IF IGNORE IMMEDIATE IN
	INDEX INDEXED INITIALLY INNER INSERT INSTEAD INTERSECT INTO IS ISNULL JOIN KEY LAST LEFT LIKE
	LIMIT MATCH MATERIALIZED NATURAL NO NOT NOTHING NOTNULL NULL NULLS OF OFFSET ON OR ORDER OTHERS
	OUTER OVER PARTITION PLAN PRAGMA PRECEDING PRIMARY QUERY RAISE RANGE RECURSIVE REFERENCES REGEXP
	REINDEX RELEASE RENAME REPLACE RESTRICT RETURNING RIGHT ROLLBACK ROW ROWS SAVEPOINT SELECT SET
	TABLE TEMP TEMPORARY THEN TIES TO TRANSACTION TRIGGER UNBOUNDED UNION UNIQUE UPDATE USING VACUUM
	VALUES VIEW VIRTUAL WHEN WHERE WINDOW WITH WITHOUT`.split(/\s+/),
);

/** The keywords SQLite calls as functions when a `(` follows: `replace(…)`, `like(…)`, `glob(…)`, `if(…)`, and those an application defines. */
const CALLED_KEYWORDS = new Set(["GLOB", "IF", "LIKE", "MATCH", "REGEXP", "REPLACE"]);

/**
 * The words after which a name and its `(` are not a call: a table, view,
 * module or pragma named (`INSERT INTO t (…)`, `CREATE TABLE IF NOT EXISTS t
 * (…)`, `USING fts5(…)`, `PRAGMA table_info(t)`).
 */
const NAMING_WORDS = new Set(["EXISTS", "INTO", "PRAGMA", "REFERENCES", "TABLE", "USING", "VIEW"]);

interface Token {
	/** A bare name, keyword or number; a quoted name; a variable; a string; or anything else. */
	kind: "word" | "quoted" | "variable" | "literal" | "punct";
	text: string;
	/** Where it starts in the query, in UTF-16 units. */
	at: number;
}

interface Statement {
	/** Where it starts in the query, in UTF-16 units, as workerd counts its offsets from. */
	start: number;
	tokens: Token[];
}

/** What SQLite takes in a name: a letter, a digit, `_`, `$`, or anything past ASCII. */
const isNameChar = (c: number) =>
	(c >= 97 && c <= 122) ||
	(c >= 65 && c <= 90) ||
	(c >= 48 && c <= 57) ||
	c === 95 ||
	c === 36 ||
	c >= 0x80;
/** SQLite's white space. */
const isSpace = (c: number) => c === 32 || c === 9 || c === 10 || c === 12 || c === 13;

/** `query`'s statements, each a list of its tokens: white space and comments left out. */
function statementsOf(query: string): Statement[] {
	const statements: Statement[] = [];
	const n = query.length;
	let current: Statement = { start: 0, tokens: [] };
	let i = 0;
	while (i < n) {
		const c = query.charCodeAt(i);
		const next = query.charCodeAt(i + 1);
		if (isSpace(c)) {
			i++;
			continue;
		}
		if (c === 45 && next === 45) {
			// -- to the end of the line
			const end = query.indexOf("\n", i + 2);
			i = end < 0 ? n : end + 1;
			continue;
		}
		if (c === 47 && next === 42) {
			// /* to */
			const end = query.indexOf("*/", i + 2);
			i = end < 0 ? n : end + 2;
			continue;
		}
		if (c === 59) {
			// ;
			statements.push(current);
			i++;
			while (i < n && isSpace(query.charCodeAt(i))) i++;
			current = { start: i, tokens: [] };
			continue;
		}
		const at = i;
		let kind: Token["kind"];
		if (c === 39 || c === 34 || c === 96) {
			// 'text', "name", `name`; a BLOB's X'0a1b' is a word and a string, which serves.
			i = quotedEnd(query, i);
			kind = c === 39 ? "literal" : "quoted";
		} else if (c === 91) {
			// [name]
			const end = query.indexOf("]", i + 1);
			i = end < 0 ? n : end + 1;
			kind = "quoted";
		} else if (c === 63 || c === 58 || c === 64 || c === 36) {
			// ?, ?NNN, :name, @name, $name
			i++;
			while (i < n && isNameChar(query.charCodeAt(i))) i++;
			kind = "variable";
		} else if (isNameChar(c)) {
			// A name, a keyword, or a number, which serves as well.
			i++;
			while (i < n && isNameChar(query.charCodeAt(i))) i++;
			kind = "word";
		} else {
			i++;
			kind = "punct";
		}
		current.tokens.push({ kind, text: query.slice(at, i), at });
	}
	statements.push(current);
	return statements.filter((statement) => statement.tokens.length > 0);
}

/** Past a quoted literal or name opening at `from`, its quote doubled inside it. */
function quotedEnd(query: string, from: number): number {
	const quote = query.charAt(from);
	let i = from + 1;
	for (;;) {
		const end = query.indexOf(quote, i);
		if (end < 0) return query.length;
		if (query.charAt(end + 1) !== quote) return end + 1;
		i = end + 2;
	}
}

const upper = (token: Token | undefined) =>
	token?.kind === "word" ? token.text.toUpperCase() : "";

interface Group {
	/** The name called, where this `(` opens a call's arguments. */
	callee: Token | null;
	commas: number;
	/** Past an aggregate's `ORDER BY`, whose terms are not its arguments. */
	ordered: boolean;
}

/** The first of a statement's variables or calls SQLite would refuse, in workerd's words. */
function refusalIn(query: string, statement: Statement): string | null {
	const { tokens } = statement;
	const offset = (token: Token) =>
		` at offset ${utf8Bytes(query.slice(statement.start, token.at))}: SQLITE_ERROR`;
	const makesIndex =
		upper(tokens[0]) === "CREATE" &&
		(upper(tokens[1]) === "INDEX" ||
			(upper(tokens[1]) === "UNIQUE" && upper(tokens[2]) === "INDEX"));
	const named = new Map<string, number>();
	let variables = 0;
	const groups: Group[] = [];
	for (let k = 0; k < tokens.length; k++) {
		const token = tokens[k] as Token;
		if (token.kind === "punct" && token.text === ")") {
			const closed = groups.pop();
			if (
				closed?.callee &&
				closed.commas + 1 > SQL_LIMITS.functionArguments &&
				!(
					// A CTE's columns: `name (a, b) AS (…)`, or `AS [NOT] MATERIALIZED (…)`.
					upper(tokens[k + 1]) === "AS" &&
					(tokens[k + 2]?.text === "(" ||
						upper(tokens[k + 2]) === "MATERIALIZED" ||
						upper(tokens[k + 2]) === "NOT")
				)
			)
				return `too many arguments on function ${closed.callee.text}${offset(closed.callee)}`;
			continue;
		}
		const group = groups.at(-1);
		if (token.kind === "punct") {
			if (token.text === "(") groups.push(groupAt(tokens, k, makesIndex));
			else if (token.text === "," && group && !group.ordered) group.commas++;
		} else if (token.kind === "word") {
			if (group && upper(token) === "ORDER" && upper(tokens[k + 1]) === "BY") group.ordered = true;
		} else if (token.kind === "variable") {
			// As SQLite numbers them: `?` the next, `?NNN` its own, a name the number it first took.
			let number: number;
			if (token.text.startsWith("?") && token.text.length > 1) {
				number = Number(token.text.slice(1));
				if (number < 1 || number > SQL_LIMITS.parameters)
					return `variable number must be between ?1 and ?${SQL_LIMITS.parameters}${offset(token)}`;
				variables = Math.max(variables, number);
			} else if (token.text === "?") number = ++variables;
			else {
				number = named.get(token.text) ?? ++variables;
				named.set(token.text, number);
			}
			if (number > SQL_LIMITS.parameters) return `too many SQL variables${offset(token)}`;
		}
	}
	return null;
}

/** The `(` at `k`: a call's arguments where a name SQLite calls comes before it. */
function groupAt(tokens: readonly Token[], k: number, makesIndex: boolean): Group {
	const name = tokens[k - 1];
	const word = upper(name);
	const calls =
		name?.kind === "quoted" ||
		(name?.kind === "word" && (!KEYWORDS.has(word) || CALLED_KEYWORDS.has(word)));
	// What comes before the name, past a schema's: `INTO main.t (…)`.
	const before = upper(tokens[k - 2]?.text === "." ? tokens[k - 4] : tokens[k - 2]);
	const named = NAMING_WORDS.has(before) || (makesIndex && before === "ON");
	return { callee: calls && !named ? (name as Token) : null, commas: 0, ordered: false };
}
