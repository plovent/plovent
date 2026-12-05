/**
 * The SQL Plovent may write, and the two engines that run it.
 *
 * R2 SQL is the engine in a deployment; DuckDB stands in for it locally, over
 * the same Parquet layout Pipelines produces. They agree on
 * nearly everything a dashboard needs — CTEs, joins, `GROUP BY`, `HAVING`,
 * window functions, `date_trunc` — so the queries are written once, and this
 * names the few places they differ.
 *
 * `checkDialect` is the other half: R2 SQL is a documented subset, and a query
 * that leaves it fails in a deployment and nowhere else. It refuses what the
 * docs refuse, so a test catches it here instead.
 *
 * All of it from Cloudflare's R2 SQL reference and troubleshooting guide,
 * read 2026-09-19 (pages last updated 2026-08-07). R2 SQL is in beta, and its
 * grammar is documented as liable to change.
 */

import {
	FIRST_KEY_PATTERN,
	JSON_CAP,
	KEYS_PATTERN,
	MEMBERS_PATTERN,
	memberPattern,
	SPLIT_PATTERN,
	stringLiteral,
	utf8Length,
} from "./json.ts";
import { perLine } from "./lines.ts";
import type { Interval, WeekStart } from "./types.ts";

/** What a period can be cut to. */
export type PeriodUnit = "hour" | "day" | "week" | "month";

export type DialectName = "r2sql" | "duckdb";

export interface Dialect {
	readonly name: DialectName;
	/**
	 * Any value of a JSON column, by key, as text: a number as its digits,
	 * `true` as `true`. Null when the key is absent. `key` is SQL — a literal,
	 * or a column, as when the keys come from `jsonPartKeys`.
	 *
	 * Every JSON read here keeps to Basin SQL's cap on a JSON function's
	 * argument, 16 MiB (`json.ts`). A literal key is read from a document
	 * of any size, exactly where its member is within the cap and null where
	 * it is not; a key from a column, from a document within the cap only.
	 */
	jsonText(column: string, key: string): string;
	/** Text at a path of keys, `properties.a.b`: the first key read as `jsonText` reads a literal one. */
	jsonPath(column: string, keys: readonly string[]): string;
	/**
	 * The keys of a JSON object column, as a list for `unnest`. Past the cap,
	 * the keys alone where they fit, `{"key":0,…}`, and none where they do not:
	 * `jsonParts` and `jsonPartKeys` read every key, and every value.
	 */
	jsonKeys(column: string): string;
	/**
	 * A call of one of Basin SQL's JSON functions (`JSON_FUNCTIONS`), its name
	 * and its arguments as SQL, as an asker wrote it in `POST /v0/sql`, made to
	 * keep to the cap as `jsonText` does: its document read by the member its
	 * first key names where that key is a literal, and within the cap where not.
	 */
	jsonCall(name: string, args: readonly string[]): string;
	/**
	 * A JSON object column as documents within the cap, as a list for
	 * `unnest`: the column itself where it is within; else one document for
	 * each member, `{"key":value}`, so that every key and every value within
	 * the cap is read; null where its members cannot be read apart.
	 */
	jsonParts(column: string): string;
	/**
	 * The keys of one of `jsonParts`' documents, as a list for `unnest`: its
	 * own, or the one key of a member over the cap, whose value reads as null;
	 * and one null where there is no document.
	 */
	jsonPartKeys(part: string): string;
	/** Whether JSON text is over the cap, so that no JSON function reads it. */
	jsonOverCap(text: string): string;
	/** Not null exactly when the value at `key` is a JSON number. */
	jsonNumber(column: string, key: string): string;
	/** Not null exactly when the value at `key` is a JSON boolean. */
	jsonBoolean(column: string, key: string): string;
	/**
	 * The value at `key` as its raw JSON text — a string with its quotes, an
	 * object as its JSON — so its type survives: `false`, `0` and `"false"`
	 * stay apart, and a JSON `null` is the text `null`. Null when the key is
	 * absent. Basin SQL's `json_get_json`, the slice of the stored text; and
	 * past the cap the same slice as the pattern finds it, at any size.
	 */
	jsonRaw(column: string, key: string): string;
	/**
	 * A `timestamp` column — UTC, without a zone — as wall time in `zone`, for
	 * `date_trunc` and `date_part` to cut in. The first `AT TIME ZONE` says the
	 * column is UTC: R2 SQL reads a bare `timestamp AT TIME ZONE 'X'` as though
	 * the column already held X's wall time, measured 2026-09-25, when
	 * Kolkata's hours came back five and a half hours early.
	 */
	local(column: string, zone: string): string;
	/**
	 * The start of the period `column` falls in, cut in `zone`, as a value
	 * whose `date_part('epoch', …)` is that instant.
	 */
	periodStart(unit: PeriodUnit, column: string, zone: string, weekStart: WeekStart): string;
	/** Whether `text` matches a regular expression anywhere: RE2's syntax in both. */
	regex(text: string, pattern: string): string;
	/**
	 * Every match of `pattern`, a regular expression itself rather than SQL,
	 * in `text` replaced by `replacement`, as ClickHouse's `replaceRegexpAll`
	 * reads it: `\1` a group, `\0` the match, and `$` as it is. Basin SQL's
	 * engine reads `$id` as a group, so there it is escaped.
	 */
	replaceAll(text: string, pattern: string, replacement: string): string;
	/**
	 * Whether a regular expression, `pattern` itself rather than SQL, matches
	 * any element's text in the elements chain `chain`: PostHog's
	 * `arrayExists(x -> x =~ pattern, elements_chain_texts)`. `unmatched`:
	 * whether any element's text does not match it, as PostHog's negative
	 * operators ask of each text: false where there is no text.
	 */
	anyText(chain: string, pattern: string, unmatched?: boolean): string;
	/** A percentile of `expr`, `fraction` from 0 to 1. Approximate in R2 SQL. */
	percentile(expr: string, fraction: number): string;
	/** `expr` from the row first by `order`, as an aggregate. */
	first(expr: string, order: string): string;
	/**
	 * The last value of `expr` that is not null, over a window: `over`, an
	 * `OVER (…)` clause. `last_value … IGNORE NULLS`, as each engine writes it.
	 */
	lastNonNull(expr: string, over: string): string;
	/** `expr` from the row last by `order`, as an aggregate. */
	last(expr: string, order: string): string;
	/**
	 * A property's text as a time: an ISO 8601 string, or a number of seconds
	 * since the epoch, as PostHog's date filters read one. Null otherwise.
	 */
	parseTime(text: string): string;
	/** A list of values. */
	array(...items: string[]): string;
	/** The start of the UTC quarter hour a `timestamp` column falls in. */
	quarterHour(column: string): string;
	/** A text's length in characters: Basin SQL documents `character_length`, not `length`. */
	textLength(text: string): string;
}

const UTC_NAMES = new Set(["UTC", "Etc/UTC"]);

/** Whether a zone is UTC, where every cut is the plain one. */
export function isUtc(zone: string): boolean {
	return UTC_NAMES.has(zone);
}

/** `truncate`, over wall time: the Sunday week is the Monday week of the next day, one day back. */
function truncLocal(unit: PeriodUnit, local: string, weekStart: WeekStart): string {
	if (unit === "week" && weekStart === "sunday") {
		return `date_trunc('week', ${local} + INTERVAL '1 day') - INTERVAL '1 day'`;
	}
	return `date_trunc(${literal(unit)}, ${local})`;
}

/** An element's text in a chain, as PostHog's `elements_chain_texts` reads them: up to the next `"`. */
export const ELEMENT_TEXT = '(?::|")text="([^"]*)"';

const localTime = (column: string, zone: string) =>
	isUtc(zone) ? column : `((${column} AT TIME ZONE 'UTC') AT TIME ZONE ${literal(zone)})`;

/**
 * Whether text of `bytes` is at most `most`, as a difference rather than
 * `octet_length(text) <= most`: Basin SQL refuses the plan of a window or a
 * sort whose key holds a `CASE` comparing a function's result by `<`, `<=`,
 * `>` or `>=` (`octet_length` and `strpos` alike, measured 2026-10-16), and
 * these reads are window keys, as a survey's submission is.
 */
const atMost = (bytes: string, most: number) => `${bytes} - ${most} <= 0`;

/** The first group of a regular expression, `pattern` itself rather than SQL: null without a match. */
const group = (text: string, pattern: string) =>
	// `regexp_match` answers every group of the first match; these patterns' one is first.
	`(regexp_match(${text}, ${literal(pattern)}))[1]`;

/** Each member a document of its own, after a `chr(1)`, which no JSON text holds bare. */
const R2_PARTS = "concat(chr(1), '{${1}}')";

/**
 * R2 SQL's JSON functions, from the scalar-function reference. Its
 * troubleshooting guide says JSON path operators (`->>`) are not implemented
 * and suggests denormalizing instead. `json_get_str` was the one function here
 * that could not be checked offline; it ran as written against a real
 * endpoint on 2026-09-22, in both cohort shapes.
 *
 * Its JSON reads are kept within `cap` bytes: Basin SQL's own (`JSON_CAP`) in
 * every query, and a smaller one only where the tests read past it
 * (`dialectsAt`).
 */
function r2sqlAt(cap: number): Dialect {
	const fits = (text: string) => atMost(`octet_length(${text})`, cap);

	/** `column` where it is within the cap; null where it is over. */
	const within = (column: string) => `CASE WHEN ${fits(column)} THEN ${column} END`;

	/**
	 * A document within the cap whose top-level `key` is `column`'s: the column
	 * itself where it is within; else its member `key` alone, `{"key":value}`,
	 * where the pattern reaches one and it fits; else null.
	 */
	function holding(column: string, key: string): string {
		const value = group(column, memberPattern(key));
		const head = `{${JSON.stringify(key)}:`;
		return `CASE WHEN ${fits(column)} THEN ${column} WHEN ${atMost(`octet_length(${value})`, cap - utf8Length(head) - 1)} THEN concat(${literal(head)}, ${value}, '}') END`;
	}

	/** The document a JSON function reads `key`, SQL, from: by its member for a literal; within the cap for a column. */
	function documentOf(column: string, key: string): string {
		const named = stringLiteral(key);
		return named === null ? within(column) : holding(column, named);
	}

	/**
	 * `column`'s value at `key`, SQL, as raw JSON: `json_get_json` where the
	 * column is within the cap; past it, the slice the pattern captures, which no
	 * JSON function reads, so whole at any size. Basin SQL evaluates a branch of
	 * a `CASE` only on its own rows, measured 2026-10-15.
	 */
	function rawJson(column: string, key: string): string {
		const named = stringLiteral(key);
		if (named === null) return `json_get_json(${within(column)}, ${key})`;
		return `CASE WHEN ${fits(column)} THEN json_get_json(${column}, ${key}) ELSE ${group(column, memberPattern(named))} END`;
	}

	/**
	 * Whether `column` has the top-level `key`, SQL a literal names, as
	 * `json_contains` answers it: past the cap, true where the pattern reaches
	 * the key, false where it steps over every member without, and null where
	 * it cannot tell. Basin SQL's `json_contains` of no document is false, so
	 * the document it reads past the cap stands for the answer, `{"key":0}` or
	 * `{}`, and the null is a `CASE`'s.
	 */
	function containsOf(column: string, key: string, named: string): string {
		const head = `{${JSON.stringify(named)}:0}`;
		const present = `regexp_like(${column}, ${literal(memberPattern(named))})`;
		const stepped = `regexp_like(${column}, ${literal(MEMBERS_PATTERN)})`;
		const doc = `CASE WHEN ${fits(column)} THEN ${column} WHEN ${present} THEN ${literal(head)} WHEN ${stepped} THEN '{}' END`;
		return `CASE WHEN ${fits(column)} OR ${present} OR ${stepped} THEN json_contains(${doc}, ${key}) END`;
	}

	/**
	 * A JSON object column's keys: past the cap, from a document of the keys
	 * alone, each value made a 0, where every member is stepped over and the
	 * keys fit.
	 */
	function keysOf(column: string): string {
		const keys = `concat('{', rtrim(regexp_replace(${column}, ${literal(KEYS_PATTERN)}, '\${1}:0,', 'g'), ','), '}')`;
		return `json_object_keys(CASE WHEN ${fits(column)} THEN ${column} WHEN regexp_like(${column}, ${literal(MEMBERS_PATTERN)}) AND ${fits(keys)} THEN ${keys} END)`;
	}

	return {
		name: "r2sql",
		// `json_get_str` is null for a number; `json_as_text` is not. And every one
		// of these takes its key from a column as readily as from a literal, which
		// is what listing a JSON column's keys needs. Both measured 2026-09-25.
		jsonText: (column, key) => `json_as_text(${documentOf(column, key)}, ${key})`,
		jsonPath: (column, keys) =>
			`json_as_text(${holding(column, keys[0] as string)}, ${keys.map(literal).join(", ")})`,
		jsonKeys: keysOf,
		jsonCall: (name, args) => {
			const [doc, key] = args;
			if (doc === undefined) return `${name}()`;
			if (name === "json_object_keys" && args.length === 1) return keysOf(doc);
			const named = key === undefined ? null : stringLiteral(key);
			if (name === "json_get_json" && named !== null && args.length === 2) {
				return rawJson(doc, key as string);
			}
			const rest = args.slice(1);
			if (name === "json_contains") {
				if (named !== null && args.length === 2) return containsOf(doc, key as string, named);
				// Within the cap, as written; past it, null rather than the false of no document.
				return `CASE WHEN ${fits(doc)} THEN json_contains(${[within(doc), ...rest].join(", ")}) END`;
			}
			const guarded = named === null ? within(doc) : holding(doc, named);
			return `${name}(${[guarded, ...rest].join(", ")})`;
		},
		// Split only where the patterns step over every member, or they would match
		// inside a nested object.
		jsonParts: (column) =>
			`CASE WHEN ${fits(column)} THEN make_array(${column}) WHEN regexp_like(${column}, ${literal(MEMBERS_PATTERN)}) THEN string_to_array(substr(regexp_replace(${column}, ${literal(SPLIT_PATTERN)}, ${R2_PARTS}, 'g'), 2), chr(1)) END`,
		// Past the cap a part is one member: its key's JSON string, read as a document of its own.
		jsonPartKeys: (part) => {
			const raw = group(part, FIRST_KEY_PATTERN);
			const name = `json_as_text(CASE WHEN ${atMost(`octet_length(${raw})`, cap - 6)} THEN concat('{"k":', ${raw}, '}') END, 'k')`;
			return `CASE WHEN ${fits(part)} THEN json_object_keys(${part}) ELSE make_array(${name}) END`;
		},
		jsonOverCap: (text) => `NOT (${fits(text)})`,
		jsonNumber: (column, key) => `json_get_float(${documentOf(column, key)}, ${key})`,
		jsonBoolean: (column, key) => `json_get_bool(${documentOf(column, key)}, ${key})`,
		jsonRaw: rawJson,
		local: localTime,
		// Wall time in R2 SQL carries its zone, so the cut is already the instant;
		// and interval arithmetic on it is calendar arithmetic, so the Sunday week
		// survives a clock change: 00:30 on the Sunday New York leaves summer time
		// went to that Sunday's midnight, measured 2026-09-25.
		periodStart: (unit, column, zone, weekStart) =>
			isUtc(zone)
				? truncate(unit, column, weekStart)
				: truncLocal(unit, localTime(column, zone), weekStart),
		regex: (text, pattern) => `regexp_like(${text}, ${pattern})`,
		replaceAll: (text, pattern, replacement) =>
			`regexp_replace(${text}, ${literal(pattern)}, ${literal(replacement.replaceAll("$", "$$$$"))}, 'g')`,
		// No function tests each item of a list: the texts go on lines of their
		// own, and the pattern is kept to one line (`lines.ts`). A line break in
		// the chain is read as a carriage return first, so the lines are the texts;
		// and `.` takes one, as ClickHouse's takes a text's own line break.
		anyText: (chain, pattern, unmatched = false) => {
			const flat = `translate(${chain}, chr(10), chr(13))`;
			const each = `regexp_replace(${flat}, ${literal(`(?s).*?${ELEMENT_TEXT}`)}, concat('\\1', chr(10)), 'g')`;
			const lines = `regexp_replace(${each}, '\\n[^\\n]*$', '')`;
			if (!unmatched) {
				return `(regexp_like(${chain}, '(?::|")text="') AND regexp_like(${lines}, ${literal(perLine(pattern))}))`;
			}
			// Fewer lines match than there are texts: each line a text, so a line
			// matches where the pattern does somewhere in it, and only once.
			const line = `(?m)^[^\\n]*?(?:${perLine(pattern)})[^\\n]*$`;
			return `(regexp_count(${chain}, ${literal(ELEMENT_TEXT)}) > regexp_count(${lines}, ${literal(line)}))`;
		},
		percentile: (expr, fraction) => `approx_percentile_cont(${expr}, ${fraction})`,
		first: (expr, order) => `first_value(${expr} ORDER BY ${order})`,
		lastNonNull: (expr, over) => `last_value(${expr}) IGNORE NULLS ${over}`,
		last: (expr, order) => `last_value(${expr} ORDER BY ${order})`,
		parseTime: (text) =>
			`coalesce(try_cast(${text} AS TIMESTAMP), to_timestamp(try_cast(${text} AS DOUBLE)))`,
		array: (...items) => `make_array(${items.join(", ")})`,
		quarterHour: (column) =>
			`date_bin(INTERVAL '15 minutes', ${column}, TIMESTAMP '1970-01-01 00:00:00')`,
		textLength: (text) => `character_length(${text})`,
	};
}

export const R2SQL: Dialect = r2sqlAt(JSON_CAP);

/**
 * A JSON pointer to one key, from SQL that names the key: `~` and `/` written
 * `~0` and `~1`, and nothing else, so any key is one, the empty one included,
 * which DuckDB's `$."…"` paths refuse.
 */
const duckPath = (key: string) => `concat('/', replace(replace(${key}, '~', '~0'), '/', '~1'))`;

/** A JSON pointer to keys, one inside another, as a literal. */
const duckKeys = (keys: readonly string[]) =>
	literal(keys.map((key) => `/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`).join(""));

/**
 * DuckDB has no cap, so it keeps to Basin SQL's the same way: no JSON function
 * is handed a document over it, and the tests' DuckDB refuses one that is
 * (`JSON_CAP_MACROS`). Past it, DuckDB reads the member itself, with its own
 * functions by their full names, `system.main`, which those macros leave be:
 * the regular expressions are Basin SQL's, run in DataFusion by the tests, and
 * DuckDB plans their long patterns slowly, 2.7 s for one funnel, measured
 * 2026-10-16.
 */
function duckdbAt(cap: number): Dialect {
	const duckFits = (text: string) => atMost(`strlen(${text})`, cap);

	const duckWithin = (column: string) => `CASE WHEN ${duckFits(column)} THEN ${column} END`;

	/** As `holding`: the column within the cap; else its member `key` alone, where that fits. */
	function duckHolding(column: string, key: string): string {
		const member = `json_object(${literal(key)}, system.main.json_extract(${column}, ${duckKeys([key])}))`;
		return `CASE WHEN ${duckFits(column)} THEN ${column} WHEN ${duckFits(member)} THEN ${member} END`;
	}

	function duckDocument(column: string, key: string): string {
		const named = stringLiteral(key);
		return named === null ? duckWithin(column) : duckHolding(column, named);
	}

	return {
		name: "duckdb",
		jsonText: (column, key) =>
			`json_extract_string(${duckDocument(column, key)}, ${duckPath(key)})`,
		jsonPath: (column, keys) =>
			`json_extract_string(${duckHolding(column, keys[0] as string)}, ${duckKeys(keys)})`,
		jsonKeys: (column) =>
			`CASE WHEN ${duckFits(column)} THEN json_keys(${column}) ELSE system.main.json_keys(${column}) END`,
		// DuckDB has none of Basin SQL's JSON functions, so a call of one runs only there.
		jsonCall: (name, args) => `${name}(${args.join(", ")})`,
		jsonParts: (column) =>
			`CASE WHEN ${duckFits(column)} THEN [${column}] ELSE list_transform(system.main.json_keys(${column}), lambda k: json_object(k, system.main.json_extract(${column}, ${duckPath("k")}))) END`,
		jsonPartKeys: (part) =>
			`CASE WHEN ${duckFits(part)} THEN json_keys(${part}) ELSE [system.main.json_keys(${part})[1]] END`,
		jsonOverCap: (text) => `NOT (${duckFits(text)})`,
		jsonNumber: (column, key) =>
			`CASE WHEN json_type(${duckDocument(column, key)}, ${duckPath(key)}) IN ('DOUBLE', 'BIGINT', 'UBIGINT') THEN 1 END`,
		jsonBoolean: (column, key) =>
			`CASE WHEN json_type(${duckDocument(column, key)}, ${duckPath(key)}) = 'BOOLEAN' THEN 1 END`,
		// Cast: DuckDB's JSON type comes out of its CLI as the value itself, a JSON
		// `null` as nothing at all.
		jsonRaw: (column, key) => {
			const read = (fn: string, doc: string) => `CAST(${fn}(${doc}, ${duckPath(key)}) AS VARCHAR)`;
			if (stringLiteral(key) === null) return read("json_extract", duckWithin(column));
			return `CASE WHEN ${duckFits(column)} THEN ${read("json_extract", column)} ELSE ${read("system.main.json_extract", column)} END`;
		},
		local: localTime,
		// DuckDB's wall time has no zone, so the cut goes back through it.
		periodStart: (unit, column, zone, weekStart) =>
			isUtc(zone)
				? truncate(unit, column, weekStart)
				: `(${truncLocal(unit, localTime(column, zone), weekStart)}) AT TIME ZONE ${literal(zone)}`,
		regex: (text, pattern) => `regexp_matches(${text}, ${pattern})`,
		replaceAll: (text, pattern, replacement) =>
			`regexp_replace(${text}, ${literal(pattern)}, ${literal(replacement)}, 'g')`,
		anyText: (chain, pattern, unmatched = false) =>
			`len(list_filter(regexp_extract_all(${chain}, ${literal(ELEMENT_TEXT)}, 1), lambda t: ${unmatched ? "NOT " : ""}regexp_matches(t, ${literal(`(?s)${pattern}`)}))) > 0`,
		percentile: (expr, fraction) => `quantile_cont(${expr}, ${fraction})`,
		first: (expr, order) => `first(${expr} ORDER BY ${order})`,
		lastNonNull: (expr, over) => `last_value(${expr} IGNORE NULLS) ${over}`,
		last: (expr, order) => `last(${expr} ORDER BY ${order})`,
		parseTime: (text) =>
			`coalesce(try_cast(${text} AS TIMESTAMP), epoch_ms(CAST(try_cast(${text} AS DOUBLE) * 1000 AS BIGINT)))`,
		array: (...items) => `[${items.join(", ")}]`,
		quarterHour: (column) => `time_bucket(INTERVAL '15 minutes', ${column})`,
		textLength: (text) => `length(${text})`,
	};
}

export const DUCKDB: Dialect = duckdbAt(JSON_CAP);

export const DIALECTS: Record<DialectName, Dialect> = { r2sql: R2SQL, duckdb: DUCKDB };

/**
 * Both dialects with their JSON reads kept within `cap` bytes instead of
 * Basin SQL's own: for the tests of the reads past the cap, which no
 * document of theirs reaches at 16 MiB.
 */
export function dialectsAt(cap: number): Record<DialectName, Dialect> {
	return { r2sql: r2sqlAt(cap), duckdb: duckdbAt(cap) };
}

/**
 * A string as SQL. Single quotes are doubled; nothing else is interpolated.
 *
 * That is the whole escape, measured against R2 SQL on 2026-09-22: `'a''b'` is
 * `a'b`, and a backslash is only a backslash — `'a\'` is `a\`, `'a\nb'` is
 * four characters, and `'a\'b'` is refused as unterminated. So a name ending
 * in a backslash cannot reach past its closing quote, and escaping backslashes
 * as well would change the name being asked for. DuckDB reads its standard
 * strings the same way. This matters since names arrive over HTTP
 * (`packages/api`).
 */
export function literal(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

/**
 * The start of the period `column` falls in. `date_trunc` starts a week on
 * Monday in both engines; a week starting on Sunday is the Monday-week of the
 * next day, one day earlier — measured on R2 SQL and DuckDB alike on
 * 2026-09-24, where a Wednesday, a Sunday and a Saturday went to the Sundays
 * before them.
 */
export function truncate(
	interval: Interval | PeriodUnit,
	column: string,
	weekStart: WeekStart = "monday",
): string {
	if (interval === "week" && weekStart === "sunday") {
		return `date_trunc('week', ${column} + INTERVAL '1 day') - INTERVAL '1 day'`;
	}
	return `date_trunc(${literal(interval)}, ${column})`;
}

/** A timestamp as SQL, to the millisecond, in UTC. */
export function timestamp(value: Date): string {
	return `TIMESTAMP '${value.toISOString().replace("T", " ").replace("Z", "")}'`;
}

/**
 * The most rows one answer is asked for. R2 SQL refused a `LIMIT` over 10,000
 * when this was written ("maximum LIMIT is 10000"); by 2026-09-26 it had no cap
 * at all. What binds now is the Worker
 * holding the answer — 128 MB, and a parsed answer takes two to three times its
 * JSON — so the limit is set by how wide a row is. This is for grouped rows and
 * ids, about 100 bytes each: an answer of about 10 MB.
 */
export const MAX_LIMIT = 100_000;

/** The same, for rows that are whole events: 1.16 KB of JSON each, about 12 MB. */
export const MAX_WHOLE_ROWS = 10_000;

/**
 * Functions Basin SQL documents, and a few it answers that it does not. A
 * query may use nothing else, because anything else is a 400 from an engine
 * we cannot run in a test.
 */
const ALLOWED_FUNCTIONS = new Set([
	// Aggregates.
	"count",
	"sum",
	"min",
	"max",
	"avg",
	"median",
	"approx_distinct",
	"array_agg",
	"bool_and",
	"bool_or",
	"first_value",
	"last_value",
	// Datetime.
	"current_date",
	"current_time",
	"date_bin",
	"date_part",
	"datepart",
	"date_trunc",
	"datetrunc",
	"from_unixtime",
	"make_date",
	"make_time",
	"now",
	"to_char",
	"to_date",
	"to_local_time",
	"to_time",
	"to_timestamp",
	"to_unixtime",
	// Core, and JSON.
	"coalesce",
	"greatest",
	"least",
	"nullif",
	"nvl",
	"nvl2",
	"json_as_text",
	"json_contains",
	"json_get",
	"json_get_array",
	"json_get_bool",
	"json_get_float",
	"json_get_int",
	"json_get_json",
	"json_get_str",
	"json_length",
	"substr",
	"concat",
	// Measured on R2 SQL on 2026-09-25, though the reference does not list
	// them: listing a JSON object's keys, and case-insensitive search.
	"json_object_keys",
	"unnest",
	"lower",
	"strpos",
	// And these, on 2026-09-25, for the question model: text operators,
	// regular expressions, numbers and dates read from JSON text, percentiles,
	// rankings, and the windows funnels and active users are counted with.
	"starts_with",
	"ends_with",
	"regexp_like",
	"try_cast",
	"to_timestamp",
	"round",
	"approx_percentile_cont",
	"row_number",
	"dense_rank",
	"lag",
	"lead",
	"grouping",
	"make_array",
	"array_prepend",
	// Documented by Basin SQL at its general availability, 2026-10-01: every
	// function its scalar, aggregate and complex-type references name, and the
	// window functions its SQL reference lists. Not yet measured here
	// (`pnpm check:r2-sql`); `length` is not among them, `character_length` is.
	"abs",
	"acos",
	"acosh",
	"approx_median",
	"approx_percentile_cont_with_weight",
	"approx_top_k",
	"array_any_value",
	"array_append",
	"array_concat",
	"array_dims",
	"array_distinct",
	"array_element",
	"array_except",
	"array_has",
	"array_has_all",
	"array_has_any",
	"array_intersect",
	"array_length",
	"array_max",
	"array_min",
	"array_ndims",
	"array_pop_back",
	"array_pop_front",
	"array_position",
	"array_positions",
	"array_remove",
	"array_remove_all",
	"array_remove_n",
	"array_repeat",
	"array_replace",
	"array_replace_all",
	"array_replace_n",
	"array_resize",
	"array_reverse",
	"array_slice",
	"array_sort",
	"array_to_string",
	"array_union",
	"arrow_cast",
	"arrow_typeof",
	"ascii",
	"asin",
	"asinh",
	"atan",
	"atan2",
	"atanh",
	"bit_and",
	"bit_length",
	"bit_or",
	"bit_xor",
	"btrim",
	"cardinality",
	"cbrt",
	"ceil",
	"character_length",
	"chr",
	"concat_ws",
	"contains",
	"corr",
	"cos",
	"cosh",
	"cot",
	"covar_pop",
	"covar_samp",
	"cume_dist",
	"decode",
	"degrees",
	"digest",
	"empty",
	"encode",
	"exp",
	"factorial",
	"find_in_set",
	"flatten",
	"floor",
	"gcd",
	"generate_series",
	"get_field",
	"initcap",
	"isnan",
	"iszero",
	"lcm",
	"left",
	"levenshtein",
	"ln",
	"log",
	"log10",
	"log2",
	"lpad",
	"ltrim",
	"map",
	"map_extract",
	"map_keys",
	"map_values",
	"md5",
	"named_struct",
	"nanvl",
	"nth_value",
	"ntile",
	"octet_length",
	"overlay",
	"percent_rank",
	"percentile_cont",
	"pi",
	"power",
	"radians",
	"random",
	"range",
	"rank",
	"regexp_count",
	"regexp_instr",
	"regexp_match",
	"regexp_replace",
	"regr_avgx",
	"regr_avgy",
	"regr_count",
	"regr_intercept",
	"regr_r2",
	"regr_slope",
	"regr_sxx",
	"regr_sxy",
	"regr_syy",
	"repeat",
	"replace",
	"reverse",
	"right",
	"rpad",
	"rtrim",
	"sha224",
	"sha256",
	"sha384",
	"sha512",
	"signum",
	"sin",
	"sinh",
	"split_part",
	"sqrt",
	"stddev",
	"stddev_pop",
	"stddev_samp",
	"string_agg",
	"string_to_array",
	"struct",
	"substr_index",
	"tan",
	"tanh",
	"to_hex",
	"to_timestamp_micros",
	"to_timestamp_millis",
	"to_timestamp_nanos",
	"to_timestamp_seconds",
	"translate",
	"trunc",
	"upper",
	"uuid",
	"var",
	"var_pop",
	"var_samp",
]);

/** Words that can precede a parenthesis and are syntax, not function calls. */
const KEYWORDS = new Set([
	"as",
	"and",
	"or",
	"not",
	"in",
	"on",
	"when",
	"then",
	"else",
	"end",
	"select",
	"from",
	"where",
	"join",
	"union",
	"intersect",
	"except",
	"group",
	"order",
	"having",
	"qualify",
	"distinct",
	"over",
	"partition",
	"values",
	"cast",
	"case",
	"exists",
	"interval",
	// `GROUP BY CUBE (…)` and `ROLLUP (…)`, as `GROUPING SETS (…)`, which Basin
	// SQL's reference documents at its general availability, 2026-10-01.
	"cube",
	"rollup",
	"limit",
	"by",
	"sets",
	"filter",
]);

/** What the troubleshooting guide names as unsupported, and where it says so. */
const REFUSED: Array<{ pattern: RegExp; why: string }> = [
	{ pattern: /\bOFFSET\b/i, why: "OFFSET is not supported" },
	// As a table only. In a select list it runs: measured on 2026-09-24.
	{ pattern: /\b(?:FROM|JOIN)\s+UNNEST\s*\(/i, why: "UNNEST as a table is not supported" },
	{ pattern: /\bLATERAL\b/i, why: "LATERAL derived tables are not supported" },
	{ pattern: /->>?/, why: "JSON path operators are not implemented; use json_get_str" },
	// `JOIN (SELECT ...)` is a derived table, which is supported; what is not is
	// a parenthesized join expression, `JOIN (a JOIN b ON ...)`.
	{
		pattern: /\bJOIN\s*\(\s*(?!SELECT\b)/i,
		why: "nested (parenthesized) joins are not supported",
	},
];

/**
 * Each `ORDER BY`'s keys in `sql`: up to the parenthesis that closes the
 * window or subquery it is in, or its query's `LIMIT`, whichever comes first.
 */
function sortKeys(sql: string): string[] {
	const keys: string[] = [];
	for (const match of sql.matchAll(/\bORDER\s+BY\b/gi)) {
		let depth = 0;
		let end = sql.length;
		for (let at = match.index + match[0].length; at < sql.length; at++) {
			const character = sql[at];
			if (character === "(") depth++;
			else if (character === ")") {
				if (depth === 0) {
					end = at;
					break;
				}
				depth--;
			} else if (
				depth === 0 &&
				/^\s(?:LIMIT|UNION|EXCEPT|INTERSECT)\b/i.test(sql.slice(at, at + 11))
			) {
				end = at;
				break;
			}
		}
		keys.push(sql.slice(match.index + match[0].length, end));
	}
	return keys;
}

/**
 * What in `sql` R2 SQL would refuse. Empty means nothing known: the subset is
 * documented, not machine-readable, so this is a floor, not a guarantee.
 */
export function checkDialect(sql: string): string[] {
	const problems: string[] = [];
	for (const { pattern, why } of REFUSED) {
		if (pattern.test(sql)) problems.push(why);
	}

	const limit = /\bLIMIT\s+(\d+)/i.exec(sql);
	if (limit && Number(limit[1]) > MAX_LIMIT) {
		problems.push(`LIMIT ${limit[1]} is over the ${MAX_LIMIT} rows one answer may hold`);
	}

	// Calls outside string literals. Quoted text is blanked first, so an event
	// name like "signed_up(trial)" is not read as a call.
	const withoutStrings = sql.replaceAll(/'(?:[^']|'')*'/g, "''");
	if (sortKeys(withoutStrings).some((keys) => /\bstrpos\s*\(/i.test(keys))) {
		problems.push(
			"a sort whose key calls strpos() is refused (measured 2026-10-15): sort by a column holding it",
		);
	}
	for (const [, name] of withoutStrings.matchAll(/\b([a-z_][a-z0-9_]*)\s*\(/gi)) {
		const lowered = (name as string).toLowerCase();
		if (KEYWORDS.has(lowered) || ALLOWED_FUNCTIONS.has(lowered)) continue;
		problems.push(`${lowered}() is not in R2 SQL's documented functions`);
	}
	return problems;
}
