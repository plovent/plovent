/**
 * PostHog's recorded parser trees: the `_assert_ast` cases of
 * `posthog/hogql/test/_test_parser.py` whose rule is `expr`, `program` or
 * `template`, each with the tree all of PostHog's parsers must build for it,
 * positions included (`posthog/hogql/test/__snapshots__/parser_ast.ambr`).
 * Both files are PostHog's, MIT-licensed, at commit `6e7cc9f`;
 * `fixtures/parser-ast.json` holds each case's snapshot name, rule, source
 * and recorded text.
 *
 * Of the 317 such cases, 241 are here. The other 76 record a tree holding a
 * form the Hog parser refuses by design (see `parser.test.ts`): HogQLX tags
 * (37), COLUMNS(…) and `*` EXCLUDE/REPLACE (21), SELECT subqueries (15), and
 * a window function, WITHIN GROUP and ORDER BY in a call's arguments (one
 * each).
 *
 * The recorded text is `pretty_dataclasses` (`posthog/hogql/test/utils.py`)
 * of the tree: each node's dataclass fields sorted by name, the ones that are
 * None skipped, no class names; strings as `json.dumps` writes them, other
 * values as Python's `str()`. `pretty` below writes a tree the same way,
 * filling in the fields a PostHog class has that a node here leaves out, and
 * counting positions in code points, as Python does, where the tree here
 * counts UTF-16 units.
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Node } from "./ast.ts";
import { parseExpr, parseProgram, parseStringTemplate } from "./parser.ts";

interface SnapshotCase {
	name: string;
	rule: "expr" | "program" | "template";
	src: string;
	expected: string;
}

interface PostHogClass {
	/** The dataclass's fields (`posthog/hogql/ast.py`, `base.py`). */
	fields: string[];
	/** Defaults that are not None, which print where a node here leaves the field out. */
	defaults?: Record<string, unknown>;
	/** Fields typed `list[tuple[…]]`, whose items print as tuples. */
	tuples?: string[];
}

const EXPR = ["start", "end", "type"];
const STATEMENT = ["start", "end"];

const CLASSES: Record<Node["node"], PostHogClass> = {
	Constant: { fields: [...EXPR, "value", "is_sensitive", "inline_sentinel"] },
	Field: { fields: [...EXPR, "chain", "from_asterisk"], defaults: { from_asterisk: false } },
	ArithmeticOperation: { fields: [...EXPR, "left", "right", "op"] },
	CompareOperation: {
		fields: [...EXPR, "left", "right", "op", "is_null_comparison_style"],
	},
	And: { fields: [...EXPR, "exprs"] },
	Or: { fields: [...EXPR, "exprs"] },
	Not: { fields: [...EXPR, "expr"] },
	Call: {
		fields: [
			...EXPR,
			"name",
			"args",
			"params",
			"distinct",
			"within_group",
			"order_by",
			"filter_expr",
		],
		defaults: { distinct: false },
	},
	ExprCall: { fields: [...EXPR, "expr", "args"] },
	Lambda: { fields: [...EXPR, "args", "expr"] },
	Array: { fields: [...EXPR, "exprs"] },
	Tuple: { fields: [...EXPR, "exprs"] },
	Dict: { fields: [...EXPR, "items"], tuples: ["items"] },
	ArrayAccess: {
		fields: [...EXPR, "array", "property", "nullish"],
		defaults: { nullish: false },
	},
	TupleAccess: { fields: [...EXPR, "tuple", "index", "nullish"], defaults: { nullish: false } },
	ArraySlice: { fields: [...EXPR, "array", "start_expr", "end_expr"] },
	Placeholder: { fields: [...EXPR, "expr"] },
	NamedArgument: { fields: [...EXPR, "name", "value"] },
	Alias: {
		fields: [...EXPR, "alias", "expr", "hidden", "from_asterisk"],
		defaults: { hidden: false, from_asterisk: false },
	},
	TypeCast: { fields: [...EXPR, "expr", "type_name"] },
	TryCast: { fields: [...EXPR, "expr", "type_name"] },
	BetweenExpr: {
		fields: [...EXPR, "expr", "low", "high", "negated"],
		defaults: { negated: false },
	},
	IsDistinctFrom: { fields: [...EXPR, "left", "right", "negated"], defaults: { negated: false } },
	PositionalRef: { fields: [...EXPR, "index"] },
	Program: { fields: [...STATEMENT, "declarations"] },
	Block: { fields: [...STATEMENT, "declarations"] },
	ExprStatement: { fields: [...STATEMENT, "expr"] },
	VariableDeclaration: { fields: [...STATEMENT, "name", "expr"] },
	VariableAssignment: { fields: [...STATEMENT, "left", "right"] },
	IfStatement: { fields: [...STATEMENT, "expr", "then", "else_"] },
	WhileStatement: { fields: [...STATEMENT, "expr", "body"] },
	ForStatement: { fields: [...STATEMENT, "initializer", "condition", "increment", "body"] },
	ForInStatement: { fields: [...STATEMENT, "keyVar", "valueVar", "expr", "body"] },
	Function: { fields: [...STATEMENT, "name", "params", "body"] },
	ReturnStatement: { fields: [...STATEMENT, "expr"] },
	ThrowStatement: { fields: [...STATEMENT, "expr"] },
	TryCatchStatement: {
		fields: [...STATEMENT, "try_stmt", "catches", "finally_stmt"],
		tuples: ["catches"],
	},
};

/** Keys a node here carries that are not PostHog fields. */
const OWN_KEYS = new Set(["node", "float"]);

/** Python's `json.dumps` of a string: ASCII only, escapes in lowercase hex. */
function pythonJson(text: string): string {
	const named: Record<string, string> = {
		'"': '\\"',
		"\\": "\\\\",
		"\n": "\\n",
		"\r": "\\r",
		"\t": "\\t",
		"\b": "\\b",
		"\f": "\\f",
	};
	let out = '"';
	for (const unit of text.split("")) {
		const code = unit.charCodeAt(0);
		out +=
			named[unit] ??
			(code < 0x20 || code > 0x7e ? `\\u${code.toString(16).padStart(4, "0")}` : unit);
	}
	return `${out}"`;
}

/** Python's `repr` of a float: shortest round-trip digits, exponent form outside 1e-4 to 1e16. */
function pythonFloat(value: number): string {
	if (Number.isNaN(value)) return "nan";
	if (value === Number.POSITIVE_INFINITY) return "inf";
	if (value === Number.NEGATIVE_INFINITY) return "-inf";
	if (value === 0) return Object.is(value, -0) ? "-0.0" : "0.0";
	const sign = value < 0 ? "-" : "";
	const [mantissa = "", exponent = "0"] = Math.abs(value).toExponential().split("e");
	const digits = mantissa.replace(".", "");
	const power = Number(exponent);
	const point = power + 1;
	if (point <= -4 || point > 16) {
		const lead = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
		return `${sign}${lead}e${power < 0 ? "-" : "+"}${String(Math.abs(power)).padStart(2, "0")}`;
	}
	if (point <= 0) return `${sign}0.${"0".repeat(-point)}${digits}`;
	if (point >= digits.length) return `${sign}${digits}${"0".repeat(point - digits.length)}.0`;
	return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
}

/** Maps a UTF-16 offset into `source` to Python's index, which counts code points. */
function codePointIndex(source: string): (offset: number) => number {
	const index: number[] = [];
	let point = 0;
	for (let offset = 0; offset <= source.length; offset++) {
		index[offset] = point;
		// The high half of a surrogate pair is not a code point of its own.
		const pairs = (source.codePointAt(offset) ?? 0) > 0xffff;
		if (!pairs) point++;
	}
	return (offset) => {
		const mapped = index[offset];
		if (mapped === undefined) throw new Error(`position ${offset} is outside the source`);
		return mapped;
	};
}

/** `pretty_dataclasses` of a tree parsed from a source whose offsets `position` maps. */
function pretty(root: Node, position: (offset: number) => number): string {
	const seen = new Set<object>();
	const write = (value: unknown, indent: number, tuple = false, float = false): string => {
		const here = " ".repeat(indent);
		const next = " ".repeat(indent + 2);
		if (value === null || value === undefined) return "None";
		if (typeof value === "string") return pythonJson(value);
		if (typeof value === "boolean") return value ? "True" : "False";
		if (typeof value === "number") {
			if (float) return pythonFloat(value);
			if (!Number.isInteger(value)) throw new Error(`a float without \`float: true\`: ${value}`);
			return Number.isSafeInteger(value) ? String(value) : BigInt(value).toString();
		}
		if (Array.isArray(value)) {
			const [open, close] = tuple ? ["(", ")"] : ["[", "]"];
			if (value.length === 0) return `${open}${close}`;
			const items = value.map((item) => `${next}${write(item, indent + 2)}`);
			return `${open}\n${items.join(",\n")}\n${here}${close}`;
		}
		if (typeof value === "object" && "node" in value) {
			if (seen.has(value)) return "<recursion ...>";
			seen.add(value);
			const node = value as Record<string, unknown> & { node: Node["node"] };
			const spec = CLASSES[node.node];
			if (spec === undefined) throw new Error(`no PostHog class for ${node.node}`);
			for (const key of Object.keys(node)) {
				if (!spec.fields.includes(key) && !OWN_KEYS.has(key)) {
					throw new Error(`${node.node} has no PostHog field ${key}`);
				}
			}
			const lines: string[] = [];
			for (const field of [...spec.fields].sort()) {
				let item = node[field] ?? spec.defaults?.[field];
				if (item === null || item === undefined) continue;
				if (field === "start" || field === "end") item = position(item as number);
				const text = Array.isArray(item)
					? spec.tuples?.includes(field)
						? writeTuples(item, indent + 2)
						: write(item, indent + 2)
					: write(item, indent + 2, false, field === "value" && node.float === true);
				lines.push(`${next}${field}: ${text}`);
			}
			return `{\n${lines.join("\n")}\n${here}}`;
		}
		throw new Error(`cannot print ${JSON.stringify(value)}`);
	};
	const writeTuples = (items: unknown[], indent: number): string => {
		if (items.length === 0) return "[]";
		const next = " ".repeat(indent + 2);
		const rows = items.map((item) => `${next}${write(item, indent + 2, true)}`);
		return `[\n${rows.join(",\n")}\n${" ".repeat(indent)}]`;
	};
	return write(root, 0);
}

/** Parses a case as `_assert_ast` does and prints its tree, positions in the source the rule parses. */
function parseCase({ rule, src }: SnapshotCase): string {
	// Positions count from after a leading byte-order mark.
	const counted = src.startsWith("\uFEFF") ? src.slice(1) : src;
	switch (rule) {
		case "expr":
			return pretty(parseExpr(src), codePointIndex(counted));
		case "program":
			return pretty(parseProgram(src), codePointIndex(counted));
		case "template":
			// `parse_string_template` parses `F'` and the template: positions count both.
			return pretty(parseStringTemplate(src), codePointIndex(`F'${src}`));
	}
}

const fixture = new URL("./fixtures/parser-ast.json", import.meta.url).pathname;
const cases: SnapshotCase[] = JSON.parse(readFileSync(fixture, "utf8"));

describe("PostHog's recorded parser trees", () => {
	it("are all here", () => {
		expect(cases).toHaveLength(241);
	});

	for (const testCase of cases) {
		it(`${testCase.name}: ${JSON.stringify(testCase.src)}`, () => {
			expect(parseCase(testCase)).toBe(testCase.expected);
		});
	}
});
