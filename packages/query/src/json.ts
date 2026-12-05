/**
 * JSON text read past Basin SQL's cap on what a JSON function takes.
 *
 * Basin SQL refuses a JSON function whose JSON argument is over its cap, and
 * fails the whole query with it: `invalid query: json_as_text() argument 1
 * exceeds the maximum byte length of 16777216 (got 64000047 bytes)`. The cap
 * is 16 MiB since 2026-12-05, measured to the byte: 16,777,216 answer and
 * 16,777,217 do not. From 2026-10-15, when it was found, until then it was
 * 2,000 bytes, for `json_as_text`, `json_get_str`, `json_get_json`,
 * `json_get`, `json_contains` and `json_length`, a literal as much as a
 * column, and every `$exception` was over that, as posthog-js's events often
 * were. It is undocumented, and has moved once: `scripts/check-r2-sql.ts`
 * asks for it daily. DataFusion and DuckDB have no such cap, so the tests
 * enforce it themselves (`scripts/datafusion_sql.py`, `JSON_CAP_MACROS`).
 *
 * At 16 MiB a stored document is within it, a person's properties being
 * 512 KB at most, so every read is the first kind below. The rest is kept
 * for a document that is not, and for a cap that moves again, and is tested
 * at 2,000 bytes still (`dialectsAt`, `json-dialect.test.ts`).
 *
 * So no JSON function here is handed a document over the cap:
 *
 * - **A document within it** is read as before, exactly.
 * - **One over it** is cut down first by Basin SQL's string functions, which
 *   take any size. A regular expression finds the member asked for, and a
 *   document of that member alone, `{"key":value}`, is what the JSON function
 *   reads, so unescaping stays the JSON function's. Its size is checked too:
 *   a member over the cap on its own reads as null.
 * - **The expression is anchored** at the document's `{` and steps over whole
 *   members to the key, so a key of the same name inside `$set`, or any other
 *   object, is never taken for the top-level one. It steps over a value nested
 *   up to `DEPTH` deep, strings and brackets counted, and no further: a key
 *   behind a deeper one reads as null, never as a wrong value. Ingest writes
 *   members with scalar and flat-array values first (`storedJson` in
 *   `@plovent/schema`), so those are never behind one.
 * - **Rust's regular expressions**, which DataFusion runs, take time linear in
 *   the text whatever the pattern, so no document can make one slow: 5 µs to
 *   reach a key 2,000 bytes in, 20 µs to step over a 3,478-byte exception's
 *   nested members first, measured in DataFusion 54.
 *
 * The SQL each dialect writes with these is in `dialect.ts`.
 */

/** The most bytes of JSON text a Basin SQL JSON function takes: 16 MiB since 2026-12-05, 2,000 before. */
export const JSON_CAP = 16_777_216;

/**
 * How deep a member's value may nest, arrays and objects counted, and still
 * be stepped over to reach a key after it, or read itself. A live
 * `$exception_list` nests seven deep, its frames' `junk_drawer` the deepest.
 */
export const DEPTH = 10;

/** A JSON string, its escapes whole. */
const STRING = String.raw`"(?:[^"\\]|\\.)*"`;

/** A number, `true`, `false` or `null`: up to whatever ends a value. */
const ATOM = String.raw`[^\s,:\[\]\{\}"]+`;

/**
 * An array or object nested at most `depth` deep, by its brackets alone:
 * each string whole, so a bracket inside one is not counted. Valid JSON
 * closes each bracket with its own kind, so which closes it is not checked.
 */
function nested(depth: number): string {
	let inner = String.raw`(?:[^\[\]\{\}"]|${STRING})`;
	let group = String.raw`[\[\{]${inner}*[\]\}]`;
	for (let level = 1; level < depth; level++) {
		inner = String.raw`(?:[^\[\]\{\}"]|${STRING}|${group})`;
		group = String.raw`[\[\{]${inner}*[\]\}]`;
	}
	return group;
}

/** Any value the patterns read: a string, a number or literal, or one nested up to `DEPTH`. */
const VALUE = `(?:${STRING}|${ATOM}|${nested(DEPTH)})`;

/** One member of an object: its key, and its value. */
const MEMBER = String.raw`${STRING}\s*:\s*${VALUE}`;

/** Characters a regular expression reads as its own, in both engines' syntax. */
const SPECIAL = /[\\.+*?()|[\]{}^$]/g;

/**
 * The pattern whose one group is the value of the top-level member `key`,
 * as its JSON text: the members before it stepped over whole, as few as
 * reach it. The key as `JSON.stringify` writes it, which is how ingest
 * writes every key.
 */
export function memberPattern(key: string): string {
	const name = JSON.stringify(key).replace(SPECIAL, "\\$&");
	return String.raw`^\s*\{\s*(?:${MEMBER}\s*,\s*)*?${name}\s*:\s*(${VALUE})`;
}

/** Whether a document is an object whose every member the patterns can step over. */
export const MEMBERS_PATTERN = String.raw`^\s*\{\s*(?:${MEMBER}\s*,\s*)*${MEMBER}\s*\}\s*$`;

/**
 * Each member of a document `MEMBERS_PATTERN` matches, as group 1: matched
 * one after another from the `{`, and only in such a document, since in one
 * it cannot step over, matching resumes inside a nested object.
 */
export const SPLIT_PATTERN = String.raw`(?:^\s*\{|,)\s*(${MEMBER})\s*(?:\}\s*$)?`;

/** Each member's key, as group 1, stepped as `SPLIT_PATTERN` steps. */
export const KEYS_PATTERN = String.raw`(?:^\s*\{|,)\s*(${STRING})\s*:\s*${VALUE}\s*(?:\}\s*$)?`;

/** The first key of an object, as its JSON text. */
export const FIRST_KEY_PATTERN = String.raw`^\s*\{\s*(${STRING})`;

/**
 * Basin SQL's JSON functions whose first argument is a JSON document, from
 * its scalar-function reference, and `json_object_keys`, which it answers
 * though the reference does not list it (measured 2026-09-25).
 */
export const JSON_FUNCTIONS: ReadonlySet<string> = new Set([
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
	"json_object_keys",
]);

/** Bytes of text as UTF-8, as Basin SQL counts them against the cap. */
export function utf8Length(text: string): number {
	return new TextEncoder().encode(text).length;
}

/**
 * The text of a SQL string literal, its doubled quotes single; null where
 * `sql` is not one literal, as a key from a column is not.
 */
export function stringLiteral(sql: string): string | null {
	const found = /^'((?:[^']|'')*)'$/.exec(sql.trim());
	return found ? (found[1] as string).replaceAll("''", "'") : null;
}
