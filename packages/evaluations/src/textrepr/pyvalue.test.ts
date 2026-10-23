/**
 * Python's values read out of text, as PostHog's formatters read them
 * (Plovent's own). PostHog's formatter tests reach `ast.literal_eval`,
 * `json.loads` and `json.dumps` only through the formatters; these hold the
 * reading itself to CPython 3.14.7, the version PostHog pins, each expected
 * value what CPython answers for the same text.
 *
 * A literal is judged as the span formatter takes it: `dumped:` and the
 * JSON `json.dumps(…, indent=2)` writes of a dict or list; `notcontainer`
 * for another value, shown as the text; `caught` for the `ValueError` or
 * `SyntaxError` it catches; `TypeError` for what it lets through to the
 * state's own catch; `dumps-` and either of the last two for what
 * `json.dumps` raises once the literal is read.
 */

import { describe, expect, it } from "vitest";
import { PySyntaxError, PyTypeError, PyValueError } from "./pytext.ts";
import { JsonDecodeError, PyDict, pyJsonDumps, pyJsonLoads, pyLiteralEval } from "./pyvalue.ts";

const kindOf = (error: unknown): string => {
	if (error instanceof PySyntaxError || error instanceof PyValueError) return "caught";
	if (error instanceof PyTypeError) return "TypeError";
	throw error;
};

function literalOutcome(text: string): string {
	let value: unknown;
	try {
		value = pyLiteralEval(text);
	} catch (error) {
		return kindOf(error);
	}
	if (!(Array.isArray(value) || value instanceof PyDict)) return "notcontainer";
	try {
		return `dumped:${pyJsonDumps(value, 2)}`;
	} catch (error) {
		return `dumps-${kindOf(error)}`;
	}
}

function loadsOutcome(text: string): string {
	let value: unknown;
	try {
		value = pyJsonLoads(text);
	} catch (error) {
		if (error instanceof JsonDecodeError) return "decode";
		if (error instanceof PyValueError) return "loads-ValueError";
		throw error;
	}
	return `ok:${pyJsonDumps(value)}|${pyJsonDumps(value, 2)}`;
}

describe("ast.literal_eval, then json.dumps (Plovent's own)", () => {
	it.each<[string, string, string]>([
		[
			"a Python SDK's str() of a dict",
			"{'messages': [{'role': 'user', 'content': 'hi'}], 'n': 1.0}",
			'dumped:{\n  "messages": [\n    {\n      "role": "user",\n      "content": "hi"\n    }\n  ],\n  "n": 1.0\n}',
		],
		[
			"a tuple, written as a list",
			"[1, 2, (3, 4)]",
			"dumped:[\n  1,\n  2,\n  [\n    3,\n    4\n  ]\n]",
		],
		["a set JSON cannot write", "{'a': {1, 2}}", "dumps-TypeError"],
		["bytes JSON cannot write", "{'a': b'x'}", "dumps-TypeError"],
		["a name is no literal", "{'a': nan}", "caught"],
		[
			"equal keys: the first kept, the last value",
			"{1: 'a', 1.0: 'b', True: 'c'}",
			'dumped:{\n  "1": "c"\n}',
		],
		[
			"keys that are no text, written as JSON writes them",
			"{-0.0: 1, None: 2, 1e100: 3}",
			'dumped:{\n  "-0.0": 1,\n  "null": 2,\n  "1e+100": 3\n}',
		],
		["an unhashable key", "{[1]: 2}", "TypeError"],
		["an unhashable key before a name", "{[1]: 2, 'a': nan}", "TypeError"],
		["a name before an unhashable key", "{'a': nan, [1]: 2}", "caught"],
		["text that is no literal", "not a literal", "caught"],
		["a str is no dict or list", "'just text'", "notcontainer"],
		["lines joined in brackets, a trailing comma", "{\n  'a': 1,\n}", 'dumped:{\n  "a": 1\n}'],
		["Ellipsis JSON cannot write", "[None, True, ...]", "dumps-TypeError"],
		["a complex number", "[1 + 2j]", "dumps-TypeError"],
		[
			"signs, radixes, underscores, infinity",
			"[-(1), +2.5, -0.0, 0x_1F, 0o17, 0b101, 1_000, 1e400]",
			"dumped:[\n  -1,\n  2.5,\n  -0.0,\n  31,\n  15,\n  5,\n  1000,\n  Infinity\n]",
		],
		// The one deliberate difference: CPython writes `["—"]`; a name needs Unicode's table.
		["a named escape, refused here", "['\\N{EM DASH}']", "caught"],
		[
			"escapes: hex, octal, unicode, an unknown one kept",
			"['\\x41\\101\\u00e9\\U0001F600\\q']",
			'dumped:[\n  "AA\\u00e9\\ud83d\\ude00\\\\q"\n]',
		],
		["raw text, bytes, a u prefix", "[r'\\n', b'\\777', u'x']", "dumps-TypeError"],
		["an f-string is no literal", "[f'x']", "caught"],
		["an indented line after it", "{'a': 1}\n  ", "caught"],
		["an indented line holding it", "\n  {'a': 1}", "caught"],
		["a blank line before it", "\n{'a': 1}", 'dumped:{\n  "a": 1\n}'],
		["a comment after it", "{'a': 1}  # trailing\n", 'dumped:{\n  "a": 1\n}'],
		["a line continued into the end", "[1]\\\n", "caught"],
		["a line continued into spaces", "[1] \\\n  ", "dumped:[\n  1\n]"],
		["set() and (set)()", "{'a': set(), 'b': (set)()}", "dumps-TypeError"],
		["a tuple key JSON cannot write", "{(): 1}", "dumps-TypeError"],
		["a conditional is no literal", "[1 if 2 else 3]", "caught"],
		["half a surrogate pair", "\ud83d", "caught"],
	])("%s", (_name, text, expected) => {
		expect(literalOutcome(text)).toBe(expected);
	});

	it("reads brackets 200 deep, and refuses 201, as Python's tokenizer does", () => {
		expect(literalOutcome(`${"[".repeat(200)}${"]".repeat(200)}`)).toMatch(/^dumped:/);
		expect(literalOutcome(`${"[".repeat(201)}${"]".repeat(201)}`)).toBe("caught");
	});

	it("reads ints to 4,300 decimal digits, and writes no longer one", () => {
		expect(literalOutcome(`[${"9".repeat(4300)}]`)).toBe(`dumped:[\n  ${"9".repeat(4300)}\n]`);
		expect(literalOutcome(`[${"9".repeat(4301)}]`)).toBe("caught");
		// A hex literal reads, but its decimal text is past the limit: json.dumps raises ValueError.
		expect(literalOutcome(`{'x': 0x${"f".repeat(3600)}}`)).toBe("dumps-caught");
	});
});

describe("json.loads, then json.dumps (Plovent's own)", () => {
	it.each<[string, string, string]>([
		[
			"a float kept a float, an int of any length",
			'{"a": 1.0, "b": 12345678901234567890, "c": -0.0, "d": 1E2}',
			'ok:{"a": 1.0, "b": 12345678901234567890, "c": -0.0, "d": 100.0}|{\n  "a": 1.0,\n  "b": 12345678901234567890,\n  "c": -0.0,\n  "d": 100.0\n}',
		],
		[
			"keys in order, a repeated one's last value in its first place",
			'{"2": 1, "1": 2, "2": 3}',
			'ok:{"2": 3, "1": 2}|{\n  "2": 3,\n  "1": 2\n}',
		],
		[
			"NaN and Infinity",
			"[NaN, Infinity, -Infinity, 1e400]",
			"ok:[NaN, Infinity, -Infinity, Infinity]|[\n  NaN,\n  Infinity,\n  -Infinity,\n  Infinity\n]",
		],
		[
			"escapes, written back as ASCII",
			'"\\ud83d\\ude00\\u00e9"',
			'ok:"\\ud83d\\ude00\\u00e9"|"\\ud83d\\ude00\\u00e9"',
		],
		["whitespace around it", " [1] ", "ok:[1]|[\n  1\n]"],
		["a trailing comma", "[1,]", "decode"],
		["a leading zero", "01", "decode"],
		["a byte order mark", "\uFEFF[1]", "decode"],
		[
			"an int past 4,300 digits: a ValueError, not a decode error",
			`[${"9".repeat(4301)}]`,
			"loads-ValueError",
		],
		[
			"null and true",
			'{"a": [1, {"b": null}], "c": true}',
			'ok:{"a": [1, {"b": null}], "c": true}|{\n  "a": [\n    1,\n    {\n      "b": null\n    }\n  ],\n  "c": true\n}',
		],
	])("%s", (_name, text, expected) => {
		expect(loadsOutcome(text)).toBe(expected);
	});

	it("reads JSON 2,000 deep, as Python does", () => {
		const deep = `${"[".repeat(2000)}${"]".repeat(2000)}`;
		expect(pyJsonDumps(pyJsonLoads(deep))).toBe(deep);
	});
});
