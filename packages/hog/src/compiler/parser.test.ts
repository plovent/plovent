/**
 * PostHog's parser tests (`posthog/hogql/test/_test_parser.py` and
 * `_test_parse_string.py` at `6e7cc9f`), ported for what the Hog parser
 * parses: programs, expressions and template strings.
 *
 * Left out: SELECT queries and subqueries, joins, CTEs, LIMIT/SAMPLE/SETTINGS
 * clauses, PIVOT/UNPIVOT, window functions (OVER, FILTER, WITHIN GROUP),
 * COLUMNS(…) and `*` EXCLUDE/REPLACE, ORDER BY in a call's arguments and
 * HogQLX tags, which the parser refuses; `parse_order_expr`; placeholder
 * substitution (`placeholders=`); the parser caches, backends and modes; and
 * the tests that only check `start`/`end`. A SELECT test whose subject is one
 * expression (a number literal, a cast, TRIM, an alias, `#1`) runs that
 * expression here instead.
 *
 * Many of PostHog's cases pin their tree to a recorded snapshot
 * (`__snapshots__/parser_ast.ambr`, not in the mirror) or to the C++
 * parser's output. Their trees here are reconstructed from the test's own
 * comments, the grammar and the C++ visitor (`common/hogql_parser/parser_json.cpp`).
 *
 * `_test_parse_string.py` tests `parse_string_literal_text`, a lenient
 * unquoting helper the Hog parser does not have: its inputs that are single
 * literals in the grammar run through `parseExpr` here.
 *
 * Python's `1.0 == 1` holds, so where PostHog writes an int for a float
 * literal the tree here says `float: true`. Integers past 2^53 compare as the
 * nearest double, which is all a JavaScript number holds.
 */

import { describe, expect, it } from "vitest";
import type {
	Alias,
	And,
	ArithmeticOp,
	ArithmeticOperation,
	ArrayAccess,
	ArrayNode,
	ArraySlice,
	BetweenExpr,
	Block,
	Call,
	CompareOp,
	CompareOperation,
	Constant,
	ConstantValue,
	Dict,
	Expr,
	ExprCall,
	ExprStatement,
	Field,
	ForInStatement,
	ForStatement,
	FunctionStatement,
	IfStatement,
	IsDistinctFrom,
	Lambda,
	NamedArgument,
	Not,
	Or,
	Placeholder,
	PositionalRef,
	Program,
	ReturnStatement,
	Statement,
	ThrowStatement,
	TryCatchStatement,
	Tuple,
	TupleAccess,
	TypeCast,
	VariableAssignment,
	VariableDeclaration,
	WhileStatement,
} from "./ast.ts";
import { HogSyntaxError } from "./errors.ts";
import { clearLocations, parseExpr, parseProgram, parseStringTemplate } from "./parser.ts";

// PostHog's `self._expr`, `self._program` and `self._string_template`: the tree without positions.
const expr = (src: string) => clearLocations(parseExpr(src));
const program = (src: string) => clearLocations(parseProgram(src));
const template = (src: string) => clearLocations(parseStringTemplate(src));

const rejectsExpr = (src: string, message?: string) => {
	expect(() => parseExpr(src), src).toThrow(HogSyntaxError);
	if (message !== undefined) expect(() => parseExpr(src), src).toThrow(message);
};
const rejectsProgram = (src: string, message?: string) => {
	expect(() => parseProgram(src), src).toThrow(HogSyntaxError);
	if (message !== undefined) expect(() => parseProgram(src), src).toThrow(message);
};

// ---- Expressions -----------------------------------------------------------

const c = (value: ConstantValue): Constant => ({ node: "Constant", value });
const fl = (value: number): Constant => ({ node: "Constant", value, float: true });
const f = (...chain: (string | number)[]): Field => ({ node: "Field", chain });
const call = (name: string, args: Expr[], params?: Expr[]): Call =>
	params === undefined ? { node: "Call", name, args } : { node: "Call", name, params, args };
const distinctCall = (name: string, args: Expr[]): Call => ({
	node: "Call",
	name,
	args,
	distinct: true,
});
const concat = (...args: Expr[]): Call => call("concat", args);
const exprCall = (callee: Expr, args: Expr[]): ExprCall => ({
	node: "ExprCall",
	expr: callee,
	args,
});
const arith = (op: ArithmeticOp, left: Expr, right: Expr): ArithmeticOperation => ({
	node: "ArithmeticOperation",
	left,
	right,
	op,
});
const cmp = (op: CompareOp, left: Expr, right: Expr): CompareOperation => ({
	node: "CompareOperation",
	left,
	right,
	op,
});
const isNull = (left: Expr, negated = false): CompareOperation => ({
	node: "CompareOperation",
	left,
	right: c(null),
	op: negated ? "!=" : "==",
	is_null_comparison_style: true,
});
const distinctFrom = (left: Expr, right: Expr, negated: boolean): IsDistinctFrom => ({
	node: "IsDistinctFrom",
	left,
	right,
	negated,
});
const and = (...exprs: Expr[]): And => ({ node: "And", exprs });
const or = (...exprs: Expr[]): Or => ({ node: "Or", exprs });
const not = (operand: Expr): Not => ({ node: "Not", expr: operand });
const lambda = (args: string[], body: Expr | Statement): Lambda => ({
	node: "Lambda",
	args,
	expr: body,
});
const array = (...exprs: Expr[]): ArrayNode => ({ node: "Array", exprs });
const tuple = (...exprs: Expr[]): Tuple => ({ node: "Tuple", exprs });
const dict = (...items: [Expr, Expr][]): Dict => ({ node: "Dict", items });
const access = (of: Expr, property: Expr): ArrayAccess => ({
	node: "ArrayAccess",
	array: of,
	property,
});
const nullAccess = (of: Expr, property: Expr): ArrayAccess => ({
	node: "ArrayAccess",
	array: of,
	property,
	nullish: true,
});
const tupleAccess = (of: Expr, index: number): TupleAccess => ({
	node: "TupleAccess",
	tuple: of,
	index,
});
const nullTupleAccess = (of: Expr, index: number): TupleAccess => ({
	node: "TupleAccess",
	tuple: of,
	index,
	nullish: true,
});
const slice = (of: Expr, start?: Expr, end?: Expr): ArraySlice => ({
	node: "ArraySlice",
	array: of,
	...(start === undefined ? {} : { start_expr: start }),
	...(end === undefined ? {} : { end_expr: end }),
});
const alias = (aliased: Expr, name: string): Alias => ({
	node: "Alias",
	expr: aliased,
	alias: name,
});
const between = (tested: Expr, low: Expr, high: Expr, negated = false): BetweenExpr => ({
	node: "BetweenExpr",
	expr: tested,
	low,
	high,
	negated,
});
const placeholder = (inner: Expr): Placeholder => ({ node: "Placeholder", expr: inner });
const named = (name: string, value: Expr): NamedArgument => ({
	node: "NamedArgument",
	name,
	value,
});
const typeCast = (cast: Expr, typeName: string): TypeCast => ({
	node: "TypeCast",
	expr: cast,
	type_name: typeName,
});
const tryCast = (cast: Expr, typeName: string): TypeCast => ({
	node: "TryCast",
	expr: cast,
	type_name: typeName,
});
const positional = (index: number): PositionalRef => ({ node: "PositionalRef", index });
const ifCall = (condition: Expr, then: Expr, otherwise: Expr): Call =>
	call("if", [condition, then, otherwise]);
const interval = (unit: string, value: Expr): Call => call(`toInterval${unit}`, [value]);

// ---- Statements ------------------------------------------------------------

const prog = (...declarations: Statement[]): Program => ({ node: "Program", declarations });
const block = (...declarations: Statement[]): Block => ({ node: "Block", declarations });
const stmt = (statement: Expr | null): ExprStatement => ({
	node: "ExprStatement",
	expr: statement,
});
const letDecl = (name: string, value: Expr | null = null): VariableDeclaration => ({
	node: "VariableDeclaration",
	name,
	expr: value,
});
const assign = (left: Expr, right: Expr): VariableAssignment => ({
	node: "VariableAssignment",
	left,
	right,
});
const ret = (value: Expr | null = null): ReturnStatement => ({
	node: "ReturnStatement",
	expr: value,
});
const throwStmt = (value: Expr): ThrowStatement => ({ node: "ThrowStatement", expr: value });
const ifStmt = (
	condition: Expr,
	then: Statement,
	otherwise: Statement | null = null,
): IfStatement => ({
	node: "IfStatement",
	expr: condition,
	// PostHog's IfStatement names its branch `then`; nothing awaits a tree.
	// oxlint-disable-next-line unicorn/no-thenable
	then,
	else_: otherwise,
});
const whileStmt = (condition: Expr, body: Statement): WhileStatement => ({
	node: "WhileStatement",
	expr: condition,
	body,
});
const forStmt = (
	initializer: Statement | Expr | null,
	condition: Expr | null,
	increment: Statement | Expr | null,
	body: Statement,
): ForStatement => ({ node: "ForStatement", initializer, condition, increment, body });
const forIn = (
	keyVar: string | null,
	valueVar: string,
	iterable: Expr,
	body: Statement,
): ForInStatement => ({
	node: "ForInStatement",
	keyVar,
	valueVar,
	expr: iterable,
	body,
});
const fn = (name: string, params: string[], body: Block): FunctionStatement => ({
	node: "Function",
	name,
	params,
	body,
});
const tryCatch = (
	tryStmt: Block,
	catches: [string | null, string | null, Block][],
	finallyStmt: Block | null = null,
): TryCatchStatement => ({
	node: "TryCatchStatement",
	try_stmt: tryStmt,
	catches,
	finally_stmt: finallyStmt,
});

describe("parser (_test_parser.py)", () => {
	it.each<[string, Expr]>([
		["1", c(1)],
		["1.2", fl(1.2)],
		["-1", c(-1)],
		["-1.1", fl(-1.1)],
		["0", c(0)],
		["0.0", fl(0)],
		["-inf", fl(Number.NEGATIVE_INFINITY)],
		["inf", fl(Number.POSITIVE_INFINITY)],
		// "nan-s don't like to be compared": `toEqual` takes NaN as equal to NaN.
		["nan", fl(Number.NaN)],
		["1e-18", fl(1e-18)],
		["2.34e+20", fl(2.34e20)],
	])("numbers: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	it.each<[string, string, Expr]>([
		["hex_positive", "0x1F", c(31)],
		["hex_zero", "0x0", c(0)],
		["hex_ff", "0xff", c(255)],
		["hex_negative", "-0x1F", c(-31)],
		["hex_positive_sign", "+0x1F", c(31)],
		["hex_with_e_digit", "0xfe", c(254)],
		["hex_negative_with_e_digit", "-0xae", c(-174)],
		["hex_breaks_double_precision", "0x100000000000000e", c(Number(0x100000000000000en))],
		["leading_zero_017_decimal", "017", c(17)],
		["leading_zero_negative_017_decimal", "-017", c(-17)],
		["leading_zero_signed_017_decimal", "+017", c(17)],
		["leading_zero_011", "011", c(11)],
		["leading_zero_018", "018", c(18)],
		["leading_zero_09", "09", c(9)],
		["leading_zero_019", "019", c(19)],
		["leading_zero_08", "08", c(8)],
		["leading_zero_099", "099", c(99)],
		["leading_zero_negative_09", "-09", c(-9)],
		["positive_inf", "+inf", fl(Number.POSITIVE_INFINITY)],
		["infinity_lowercase", "infinity", fl(Number.POSITIVE_INFINITY)],
		["infinity_titlecase", "Infinity", fl(Number.POSITIVE_INFINITY)],
		["infinity_uppercase", "INFINITY", fl(Number.POSITIVE_INFINITY)],
		["infinity_negative", "-Infinity", fl(Number.NEGATIVE_INFINITY)],
		["infinity_positive_sign", "+Infinity", fl(Number.POSITIVE_INFINITY)],
	])("signed_radix_number_literals: %s", (_name, src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	it("select_columns_leading_zero_literals", () => {
		// PostHog's `SELECT 9, 09, 011, 017, 018`, a column at a time.
		expect(["9", "09", "011", "017", "018"].map(expr)).toEqual([c(9), c(9), c(11), c(17), c(18)]);
	});

	it.each<[string, string, Expr]>([
		["binary_zero", "0b0", c(0)],
		["binary_one", "0b1", c(1)],
		["binary_two_bit", "0b10", c(2)],
		["binary_byte", "0b1010", c(10)],
		["binary_uppercase_prefix", "0B11", c(3)],
		["binary_negative", "-0b1010", c(-10)],
		["binary_positive_sign", "+0b11", c(3)],
		["binary_int64_max", `0b${"1".repeat(63)}`, c(Number(2n ** 63n - 1n))],
		["binary_uint64_max", `0b${"1".repeat(64)}`, c(Number(2n ** 64n - 1n))],
		["binary_int64_min", `-0b1${"0".repeat(63)}`, c(Number(-(2n ** 63n)))],
	])("binary_literals: %s", (_name, src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	it("select_binary_literals_in_select", () => {
		// PostHog's `SELECT 0b1010, 0b11 + 1, 0b0`, a column at a time.
		expect(expr("0b1010")).toEqual(c(10));
		expect(expr("0b11 + 1")).toEqual(arith("+", c(3), c(1)));
		expect(expr("0b0")).toEqual(c(0));
	});

	it("binary_literal_in_where", () => {
		// PostHog's `… WHERE id = 0b1010`.
		expect(expr("id = 0b1010")).toEqual(cmp("==", f("id"), c(10)));
	});

	// PostHog's `SELECT <literal>` and `… WHERE id = <literal>`.
	it.each([
		["octal_lowercase_o", "0o11"],
		["octal_uppercase_o", "0O11"],
		["octal_in_arithmetic", "0o11 + 1"],
		["octal_in_where", "id = 0o11"],
		["octal_invalid_digit", "0o9"],
		["octal_signed", "-0o11"],
	])("postgres_octal_literals_rejected: %s", (_name, src) => {
		rejectsExpr(src);
	});

	it.each([
		["invalid_digit_2", "0b22"],
		["invalid_digit_9", "0b9"],
		["partial_invalid", "0b102"],
	])("malformed_binary_literals_rejected: %s", (_name, src) => {
		rejectsExpr(src);
	});

	it.each([
		["65_bits", `0b${"1".repeat(65)}`],
		["2_to_the_64", `0b1${"0".repeat(64)}`],
		["negative_below_int64_min", `-0b${"1".repeat(64)}`],
	])("oversized_binary_literals_rejected: %s", (_name, src) => {
		rejectsExpr(src);
	});

	it.each([
		["logical_not", "let x := !y", "U+0021"],
		["logical_not_in_condition", "if (!country) { return 1 }", "U+0021"],
		["logical_and", "let x := a && b", "U+0026"],
		["bitwise_and", "let x := a & b", "U+0026"],
		["stray_at_sign", "let x := a @ b", "U+0040"],
		["zero_width_space", "let x :=​y", "U+200B"],
		["zero_width_joiner", "let x := a‍b", "U+200D"],
	])("unexpected_character_rejected: %s", (_name, src, codePoint) => {
		rejectsProgram(src, codePoint);
	});

	it("zero_width_character_allowed_inside_string", () => {
		expect(() => parseProgram("let x := 'a​b'")).not.toThrow();
	});

	it.each([
		["latin_small_e_acute", "let x := a<é", "U+00E9"],
		["cjk_unified", "let x := a<中", "U+4E2D"],
		["supplementary_plane_emoji", "let x := a<😀", "U+1F600"],
	])("non_ascii_after_lt_rejected: %s", (_name, src, codePoint) => {
		rejectsProgram(src, codePoint);
	});

	it.each([
		["not_equals", "a != b"],
		["not_regex", "a !~ b"],
		["concat", "a || b"],
		["nullish_coalesce", "a ?? b"],
	])("multi_character_operators_still_parse: %s", (_name, src) => {
		expect(() => parseExpr(src)).not.toThrow();
	});

	it.each([
		["no_break_space", " "],
		["next_line", "\u0085"],
		["ogham_space_mark", " "],
		["en_space", " "],
		["line_separator", " "],
		["paragraph_separator", " "],
		["narrow_no_break_space", " "],
		["medium_mathematical_space", " "],
		["ideographic_space", "　"],
	])("unicode_whitespace_separates_tokens: %s", (_name, space) => {
		expect(program(`let x :=${space}1`)).toEqual(program("let x := 1"));
		expect(expr(`1${space}+${space}2`)).toEqual(expr("1 + 2"));
	});

	it("byte_order_mark_does_not_break_parse", () => {
		// Its snapshot half pins the positions after the BOM.
		expect(program("﻿let x := 1")).toEqual(program("let x := 1"));
	});

	it("booleans", () => {
		expect(expr("true")).toEqual(c(true));
		expect(expr("TRUE")).toEqual(c(true));
		expect(expr("false")).toEqual(c(false));
	});

	it("null", () => {
		expect(expr("null")).toEqual(c(null));
	});

	it("nullish", () => {
		expect(expr("1 ?? 2")).toEqual(call("ifNull", [c(1), c(2)]));
	});

	it("null_property", () => {
		expect(expr("a?.b")).toEqual(nullAccess(f("a"), c("b")));
	});

	it("null_tuple", () => {
		expect(expr("a?.1")).toEqual(nullTupleAccess(f("a"), 1));
	});

	it("null_property_nested", () => {
		expect(expr("a?.b?.['c']")).toEqual(nullAccess(nullAccess(f("a"), c("b")), c("c")));
	});

	it("conditional", () => {
		expect(expr("1 > 2 ? 1 : 2")).toEqual(ifCall(cmp(">", c(1), c(2)), c(1), c(2)));
	});

	it.each<[string, Expr]>([
		["[]", array()],
		["[1]", array(c(1))],
		["[1, avg()]", array(c(1), call("avg", []))],
		["[1,]", array(c(1))],
		["[1, avg(),]", array(c(1), call("avg", []))],
		["properties['value']", access(f("properties"), c("value"))],
		["[1,2,3][1]", access(array(c(1), c(2), c(3)), c(1))],
		["arr[1:3]", slice(f("arr"), c(1), c(3))],
		["arr[:3]", slice(f("arr"), undefined, c(3))],
		["arr[1:]", slice(f("arr"), c(1))],
		["arr[:]", slice(f("arr"))],
		["arr[(1 + 2):(-3)]", slice(f("arr"), arith("+", c(1), c(2)), c(-3))],
		["arr[-5:]", slice(f("arr"), c(-5))],
	])("arrays: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	it.each<[string, Expr]>([
		["(1, avg())", tuple(c(1), call("avg", []))],
		["(1, avg(),)", tuple(c(1), call("avg", []))],
		["(1,)", tuple(c(1))],
		// Needs at least two values to be a tuple.
		["(1)", c(1)],
	])("tuples: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	it.each<[string, Expr]>([
		["(x, y) -> x * y", lambda(["x", "y"], arith("*", f("x"), f("y")))],
		["x, y -> x * y", lambda(["x", "y"], arith("*", f("x"), f("y")))],
		["(x) -> x * y", lambda(["x"], arith("*", f("x"), f("y")))],
		["x -> x * y", lambda(["x"], arith("*", f("x"), f("y")))],
		["lambda x: x * 2", lambda(["x"], arith("*", f("x"), c(2)))],
		["lambda x, y: x * y", lambda(["x", "y"], arith("*", f("x"), f("y")))],
		["arrayMap(x -> x * 2)", call("arrayMap", [lambda(["x"], arith("*", f("x"), c(2)))])],
		["arrayMap((x) -> x * 2)", call("arrayMap", [lambda(["x"], arith("*", f("x"), c(2)))])],
		[
			"arrayMap((x, y) -> x * y)",
			call("arrayMap", [lambda(["x", "y"], arith("*", f("x"), f("y")))]),
		],
	])("lambdas: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	it("lambda_blocks", () => {
		expect(expr("(x, y) -> { print('hello'); return x * y }")).toEqual(
			lambda(["x", "y"], block(stmt(call("print", [c("hello")])), ret(arith("*", f("x"), f("y"))))),
		);
	});

	it("try_cast", () => {
		expect(expr("try_cast(1 AS Int64)")).toEqual(tryCast(c(1), "int64"));
	});

	it.each<[string, Expr]>([
		["asd.asd(123)", exprCall(f("asd", "asd"), [c(123)])],
		["asd['asd'](123)", exprCall(access(f("asd"), c("asd")), [c(123)])],
		["(x -> x * 2)(3)", exprCall(lambda(["x"], arith("*", f("x"), c(2))), [c(3)])],
	])("call_expr: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	it.each<[string, Expr]>([
		["'null'", c("null")],
		["'n''ull'", c("n'ull")],
		["'n''''ull'", c("n''ull")],
		// A newline passed into the string.
		["'n\null'", c("n\null")],
		// A backslash and an `n`.
		["'n\\null'", c("n\null")],
		["'n\\\\ull'", c("n\\ull")],
		["'\\x41'", c("\\x41")],
		["'\\x61\\x62'", c("\\x61\\x62")],
		["'\\x5a'", c("\\x5a")],
		// Special float names stay strings.
		["'Infinity'", c("Infinity")],
		["'-Infinity'", c("-Infinity")],
		["'NaN'", c("NaN")],
	])("strings: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	it.each<[string, Expr]>([
		["1 + 2", arith("+", c(1), c(2))],
		["1 + -2", arith("+", c(1), c(-2))],
		["1 - 2", arith("-", c(1), c(2))],
		["1 * 2", arith("*", c(1), c(2))],
		["1 / 2", arith("/", c(1), c(2))],
		["1 % 2", arith("%", c(1), c(2))],
		["1 + 2 + 2", arith("+", arith("+", c(1), c(2)), c(2))],
		["1 * 1 * 2", arith("*", arith("*", c(1), c(1)), c(2))],
		["1 + 1 * 2", arith("+", c(1), arith("*", c(1), c(2)))],
		["1 * 1 + 2", arith("+", arith("*", c(1), c(1)), c(2))],
	])("arithmetic_operations: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	it.each<[string, Expr]>([
		["1 = 2", cmp("==", c(1), c(2))],
		["1 == 2", cmp("==", c(1), c(2))],
		["1 != 2", cmp("!=", c(1), c(2))],
		["1 < 2", cmp("<", c(1), c(2))],
		["1 <= 2", cmp("<=", c(1), c(2))],
		["1 > 2", cmp(">", c(1), c(2))],
		["1 >= 2", cmp(">=", c(1), c(2))],
		["1 is distinct from 2", distinctFrom(c(1), c(2), false)],
		["1 is not distinct from 2", distinctFrom(c(1), c(2), true)],
		// MySQL's null-safe equality is sugar for IS NOT DISTINCT FROM.
		["1 <=> 2", distinctFrom(c(1), c(2), true)],
	])("math_comparison_operations: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	it("mysql_hash_comments", () => {
		// PostHog's `select 1 # mysql comment` and `select #1`.
		expect(expr("1 # mysql comment")).toEqual(c(1));
		// `#<digit>` stays a positional reference, not a comment.
		expect(expr("#1")).toEqual(positional(1));
	});

	it("null_comparison_operations", () => {
		expect(expr("1 is null")).toEqual(isNull(c(1)));
		expect(expr("1 is not null")).toEqual(isNull(c(1), true));
	});

	it.each<[string, Expr]>([
		["1 like 'a%sd'", cmp("like", c(1), c("a%sd"))],
		["1 not like 'a%sd'", cmp("not like", c(1), c("a%sd"))],
		["1 ilike 'a%sd'", cmp("ilike", c(1), c("a%sd"))],
		["1 not ilike 'a%sd'", cmp("not ilike", c(1), c("a%sd"))],
	])("like_comparison_operations: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	it.each<[string, Expr]>([
		["true or false", or(c(true), c(false))],
		["true and false", and(c(true), c(false))],
		["true and not false", and(c(true), not(c(false)))],
		["true or false or not true or 2", or(c(true), c(false), not(c(true)), c(2))],
		["true or false and not true or 2", or(c(true), and(c(false), not(c(true))), c(2))],
	])("and_or: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	it("unary_operations", () => {
		expect(expr("not true")).toEqual(not(c(true)));
	});

	it.each<[string, Expr]>([
		["(1)", c(1)],
		["(1 + 1)", arith("+", c(1), c(1))],
		["1 + (1 + 1)", arith("+", c(1), arith("+", c(1), c(1)))],
	])("parens: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	it("field_access", () => {
		expect(expr("event")).toEqual(f("event"));
		expect(expr("event like '$%'")).toEqual(cmp("like", f("event"), c("$%")));
	});

	it.each<[string, Expr]>([
		["properties.something == 1", cmp("==", f("properties", "something"), c(1))],
		["properties.something", f("properties", "something")],
		["properties.$something", f("properties", "$something")],
		["person.properties.something", f("person", "properties", "something")],
		["this.can.go.on.for.miles", f("this", "can", "go", "on", "for", "miles")],
	])("property_access: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	it("calls", () => {
		expect(expr("avg()")).toEqual(call("avg", []));
		expect(expr("avg(1,2,3)")).toEqual(call("avg", [c(1), c(2), c(3)]));
	});

	it("calls_with_params", () => {
		expect(expr("quantile(0.95)(foo)")).toEqual(call("quantile", [f("foo")], [fl(0.95)]));
	});

	it("keyword_named_function_call", () => {
		expect(expr("if(1, 2, 3)")).toEqual(call("if", [c(1), c(2), c(3)]));
	});

	it.each<[string, Expr]>([
		["1 as asd", alias(c(1), "asd")],
		["1 as `asd`", alias(c(1), "asd")],
		["1 as `🍄`", alias(c(1), "🍄")],
		["(1 as b) as `🍄`", alias(alias(c(1), "b"), "🍄")],
	])("alias: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	it("reserved_keyword_alias_error", () => {
		// PostHog's `SELECT 0 AS trUE FROM events`, whose error spans the aliased column: 7..16 there.
		let error: unknown;
		try {
			parseExpr("0 AS trUE");
		} catch (thrown) {
			error = thrown;
		}
		expect(error).toBeInstanceOf(HogSyntaxError);
		expect((error as HogSyntaxError).message).toContain(
			`"trUE" cannot be an alias or identifier, as it's a reserved keyword`,
		);
		expect([(error as HogSyntaxError).start, (error as HogSyntaxError).end]).toEqual([0, 9]);
	});

	it.each<[string, Expr]>([
		["1 -- asd", c(1)],
		["1 -- 'asd'", c(1)],
		["1 -- '🍄'", c(1)],
	])("expr_with_ignored_sql_comment: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	it("placeholders", () => {
		// The rest of this test substitutes `placeholders=`, which this parser does not take.
		expect(expr("{foo}")).toEqual(placeholder(f("foo")));
	});

	it.each<[string, Expr]>([
		["interval 1 month", interval("Month", c(1))],
		["interval '1 month'", interval("Month", c(1))],
		["now() - interval 1 week", arith("-", call("now", []), interval("Week", c(1)))],
		["now() - interval '1 week'", arith("-", call("now", []), interval("Week", c(1)))],
		["interval event year", interval("Year", f("event"))],
	])("intervals: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	it("ignore_nulls_expr", () => {
		expect(expr("event IGNORE NULLS")).toEqual(f("event"));
	});

	// PostHog's `select <column> from …`, the column alone. Its sixth case,
	// `(count(*))::int num_events`, aliases implicitly, which only a SELECT can.
	it.each<[string, string, Expr]>([
		[
			"count_cast_with_as",
			"count(*)::int as num_events",
			alias(typeCast(call("count", [f("*")]), "int"), "num_events"),
		],
		[
			"qualified_field_cast",
			"e.event::text as event_name",
			alias(typeCast(f("e", "event"), "text"), "event_name"),
		],
		[
			"compound_type_cast",
			"now()::timestamp with time zone as ts",
			alias(typeCast(call("now", []), "timestamp with time zone"), "ts"),
		],
		["interval_cast", "1::interval as i", alias(typeCast(c(1), "interval"), "i")],
		["int_cast_with_as", "1::int as value", alias(typeCast(c(1), "int"), "value")],
		["literal_cast", "'123'::int as x", alias(typeCast(c("123"), "int"), "x")],
	])("type_cast_alias_parsing: %s", (_name, src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	it.each([
		["with_alone", "1::with"],
		["zone_alone", "1::zone"],
		["local_alone", "1::local"],
	])("type_cast_rejects_partial_with_time_zone_keywords: %s", (_name, src) => {
		rejectsExpr(src);
	});

	// Its SELECT case is left out.
	it.each([
		["1500 parens", parseExpr, `${"(".repeat(1500)}1${")".repeat(1500)}`],
		["1500 blocks", parseProgram, `${"{".repeat(1500)}${"}".repeat(1500)}`],
		["1500 minuses", parseExpr, `${"- ".repeat(1500)}1`],
	])("deeply_nested_input_does_not_stack_overflow: %s", (_name, parse, src) => {
		expect(() => parse(src)).toThrow(HogSyntaxError);
		expect(() => parse(src)).toThrow(/too deeply nested/i);
	});

	it("case_when", () => {
		expect(expr("case when 1 then 2 else 3 end")).toEqual(call("if", [c(1), c(2), c(3)]));
	});

	it("case_when_many", () => {
		expect(expr("case when 1 then 2 when 3 then 4 else 5 end")).toEqual(
			call("multiIf", [c(1), c(2), c(3), c(4), c(5)]),
		);
	});

	it("case_when_case", () => {
		expect(expr("case 0 when 1 then 2 when 3 then 4 else 5 end")).toEqual(
			call("_caseWithExpression", [c(0), c(1), c(2), c(3), c(4), c(5)]),
		);
	});

	it.each<[string, string, Expr]>([
		["searched_case", "case when 1 then 2 end", call("if", [c(1), c(2), c(null)])],
		[
			"simple_case",
			"case 0 when 1 then 2 end",
			call("_caseWithExpression", [c(0), c(1), c(2), c(null)]),
		],
	])("case_without_else: %s", (_name, src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	it("return_hogqlx_tag_value", () => {
		// The rest of this test returns HogQLX tags. `return < 5` is a less-than, not a return.
		expect(parseProgram("return < 5").declarations[0]?.node).not.toBe("ReturnStatement");
	});

	it("lt_vs_tags_and_comments", () => {
		// A plain operator, no whitespace.
		expect(expr("a<b")).toEqual(cmp("<", f("a"), f("b")));
		// Unusual spacing: `b +c` is parsed first.
		expect(expr("a <b +c")).toEqual(cmp("<", f("a"), arith("+", f("b"), f("c"))));
		// Trailing whitespace after the right-hand side.
		expect(expr("a < timestamp ")).toEqual(cmp("<", f("a"), f("timestamp")));
		// An end-of-line comment.
		expect(expr("a < timestamp // comment\n")).toEqual(cmp("<", f("a"), f("timestamp")));
		// `<b …` is a tag: it fails to parse.
		rejectsExpr("a <b c");
	});

	it("program_while_lt_with_space_and_comment", () => {
		expect(
			program(`
                while (a < timestamp // comment
                ) {
                    let c := 3;
                }
            `),
		).toEqual(prog(whileStmt(cmp("<", f("a"), f("timestamp")), block(letDecl("c", c(3))))));
	});

	it("select_extract_as_function", () => {
		// PostHog's `select extract('string', 'other string') from events`.
		expect(expr("extract('string', 'other string')")).toEqual(
			call("extract", [c("string"), c("other string")]),
		);
	});

	it("trim_leading_trailing_both", () => {
		// PostHog compares SELECTs of these columns: each keyword form is its function call.
		expect(expr("trim(LEADING 'fish' FROM event)")).toEqual(expr("trimLeft(event, 'fish')"));
		expect(expr("trim(TRAILING 'fish' FROM event)")).toEqual(expr("trimRight(event, 'fish')"));
		expect(expr("trim(BOTH 'fish' FROM event)")).toEqual(expr("trim(event, 'fish')"));
		expect(expr("TRIM (LEADING 'fish' FROM event)")).toEqual(
			expr("trim(LEADING 'fish' FROM event)"),
		);
		expect(expr("TRIM (TRAILING 'fish' FROM event)")).toEqual(
			expr("trim(TRAILING 'fish' FROM event)"),
		);
		expect(expr("TRIM (BOTH 'fish' FROM event)")).toEqual(expr("trim(BOTH 'fish' FROM event)"));
		expect(expr("TRIM (LEADING f'fi{'a'}sh' FROM event)")).toEqual(
			call("trimLeft", [f("event"), concat(c("fi"), c("a"), c("sh"))]),
		);
	});

	it("template_strings", () => {
		expect(expr("f'hello {event}'")).toEqual(concat(c("hello "), f("event")));
	});

	it("template_strings_nested_strings", () => {
		expect(expr("a = f'aa {1 + call('string')}aa'")).toEqual(
			cmp("==", f("a"), concat(c("aa "), arith("+", c(1), call("call", [c("string")])), c("aa"))),
		);
	});

	it("template_strings_multiple_levels", () => {
		expect(expr("a = f'aa {1 + call(f'fi{one(more, time, 'stringy')}sh')}aa'")).toEqual(
			cmp(
				"==",
				f("a"),
				concat(
					c("aa "),
					arith(
						"+",
						c(1),
						call("call", [
							concat(c("fi"), call("one", [f("more"), f("time"), c("stringy")]), c("sh")),
						]),
					),
					c("aa"),
				),
			),
		);
	});

	it("template_strings_full", () => {
		expect(template("hello {event}")).toEqual(concat(c("hello "), f("event")));
		expect(template("we're ready to open {person.properties.email}")).toEqual(
			concat(c("we're ready to open "), f("person", "properties", "email")),
		);
		const strings = template("strings' to {'strings'}");
		expect(strings).toEqual(concat(c("strings' to "), c("strings")));
		expect(expr("f'strings\\' to {'strings'}'")).toEqual(strings);
		const brace = template("strings\\{ to {'strings'}");
		expect(brace).toEqual(concat(c("strings{ to "), c("strings")));
		expect(expr("f'strings\\{ to {'strings'}'")).toEqual(brace);
	});

	it("template_strings_full_multiline", () => {
		expect(template("hello \n{event}")).toEqual(concat(c("hello \n"), f("event")));
		expect(template("we're ready to \n\nopen {\nperson.properties.email\n}")).toEqual(
			concat(c("we're ready to \n\nopen "), f("person", "properties", "email")),
		);
	});

	it("program_variable_declarations", () => {
		expect(program("let a := '123'; let b := a - 2; print(b);")).toEqual(
			prog(
				letDecl("a", c("123")),
				letDecl("b", arith("-", f("a"), c(2))),
				stmt(call("print", [f("b")])),
			),
		);
	});

	it("program_variable_reassignment", () => {
		expect(program("let a := 3; a := 4;")).toEqual(prog(letDecl("a", c(3)), assign(f("a"), c(4))));
	});

	it("program_exprstmt_routes_assignment_vs_expression", () => {
		// `:=` makes a VariableAssignment of any target; otherwise an ExprStatement.
		const { declarations } = program("a := 1; o.a := 2; arr[1] := 3; (x) := 9; foo();");
		expect(declarations.map((declaration) => declaration.node)).toEqual([
			"VariableAssignment",
			"VariableAssignment",
			"VariableAssignment",
			"VariableAssignment",
			"ExprStatement",
		]);
	});

	it("named_argument_in_call_not_treated_as_assignment", () => {
		// A named argument in a call stays one; only a statement-level one is promoted.
		expect(expr("f(x := 1)")).toEqual(call("f", [named("x", c(1))]));
		expect(program("f(x := 1);").declarations[0]?.node).toBe("ExprStatement");
	});

	it.each(["(x := 9);", "((y := 2));"])(
		"parenthesized_named_arg_is_an_expression_statement: %s",
		(src) => {
			expect(program(src).declarations[0]?.node).toBe("ExprStatement");
		},
	);

	it("program_if", () => {
		expect(
			program(`
                if (a) {
                    let c := 3;
                }
                else
                    print(d);
            `),
		).toEqual(prog(ifStmt(f("a"), block(letDecl("c", c(3))), stmt(call("print", [f("d")])))));
	});

	it("program_while", () => {
		expect(
			program(`
                while (a < 5) {
                    let c := 3;
                }
            `),
		).toEqual(prog(whileStmt(cmp("<", f("a"), c(5)), block(letDecl("c", c(3))))));
	});

	it("program_function", () => {
		expect(
			program(`
                fun query(a, b) {
                    let c := 3;
                }
            `),
		).toEqual(prog(fn("query", ["a", "b"], block(letDecl("c", c(3))))));
	});

	it("program_functions", () => {
		// Both `fn` (deprecated) and `fun`.
		expect(
			program(`
                fn query(a, b) {
                    let c := 3;
                }

                fun read(a, b) {
                    print(3);
                    let b := 4;
                }
            `),
		).toEqual(
			prog(
				fn("query", ["a", "b"], block(letDecl("c", c(3)))),
				fn("read", ["a", "b"], block(stmt(call("print", [c(3)])), letDecl("b", c(4)))),
			),
		);
	});

	it("program_quoted_identifiers", () => {
		// Quoted identifiers in name positions are unquoted.
		expect(program('fn "my fn"("a b", "c d") { return 1; }')).toEqual(
			prog(fn("my fn", ["a b", "c d"], block(ret(c(1))))),
		);
		expect(program('let "my var" := 1;')).toEqual(prog(letDecl("my var", c(1))));
		expect(program('for (let "key", "val" in [1]) {}')).toEqual(
			prog(forIn("key", "val", array(c(1)), block())),
		);
	});

	it.each(["throw", "throw;"])("program_bare_throw_rejected: %s", (src) => {
		// `throwStmt` requires an expression: Hog has no bare re-throw.
		rejectsProgram(src);
	});

	it("program_array", () => {
		expect(program("let a := [1, 2, 3];")).toEqual(prog(letDecl("a", array(c(1), c(2), c(3)))));
	});

	it("program_dict", () => {
		expect(program("let a := {};")).toEqual(prog(letDecl("a", dict())));
		expect(program("let a := {1: 2, 'a': [3, 4], g: true};")).toEqual(
			prog(letDecl("a", dict([c(1), c(2)], [c("a"), array(c(3), c(4))], [f("g"), c(true)]))),
		);
	});

	it("program_simple_return", () => {
		expect(program("return")).toEqual(prog(ret()));
	});

	it("program_simple_return_twice", () => {
		expect(program("return;return")).toEqual(prog(ret(), ret()));
	});

	it("program_exceptions_throw_simple", () => {
		expect(program("return")).toEqual(prog(ret()));
	});

	it("program_exceptions_try_catch_blocks", () => {
		expect(program("try { 1 } catch (e) { 2 }")).toEqual(
			prog(tryCatch(block(stmt(c(1))), [["e", null, block(stmt(c(2)))]])),
		);
	});

	it("program_exceptions_try_finally_simple", () => {
		expect(program("try {1 } finally { 2 }")).toEqual(
			prog(tryCatch(block(stmt(c(1))), [], block(stmt(c(2))))),
		);
	});

	it("program_exceptions_try_catch_finally", () => {
		expect(program("try {1} catch (e) {2} finally {3}")).toEqual(
			prog(tryCatch(block(stmt(c(1))), [["e", null, block(stmt(c(2)))]], block(stmt(c(3))))),
		);
	});

	it("program_exceptions_try_alone", () => {
		// It parses, and fails later in the compiler.
		expect(program("try {1}")).toEqual(prog(tryCatch(block(stmt(c(1))), [])));
	});

	it("program_exceptions_try_catch_type", () => {
		expect(program("try {1} catch (e: DodgyError) {2}")).toEqual(
			prog(tryCatch(block(stmt(c(1))), [["e", "DodgyError", block(stmt(c(2)))]])),
		);
	});

	it("program_exceptions_try_catch_multiple", () => {
		expect(program("try {1} catch (e: DodgyError) {2}  catch (e: FishyError) {3}")).toEqual(
			prog(
				tryCatch(block(stmt(c(1))), [
					["e", "DodgyError", block(stmt(c(2)))],
					["e", "FishyError", block(stmt(c(3)))],
				]),
			),
		);
	});

	it("program_exceptions_try_catch_multiple_plain", () => {
		expect(
			program("try {1} catch (e: DodgyError) {2}  catch (e: FishyError) {3} catch {4}"),
		).toEqual(
			prog(
				tryCatch(block(stmt(c(1))), [
					["e", "DodgyError", block(stmt(c(2)))],
					["e", "FishyError", block(stmt(c(3)))],
					[null, null, block(stmt(c(4)))],
				]),
			),
		);
	});

	it("for_in_loops", () => {
		const body = block(stmt(call("print", [f("a")])));
		expect(
			program(`
                for (let i in [1, 2, 3]) {
                    print(a);
                }
            `),
		).toEqual(prog(forIn(null, "i", array(c(1), c(2), c(3)), body)));
		expect(
			program(`
                for (let key, value in [1, 2, 3]) {
                    print(a);
                }
            `),
		).toEqual(prog(forIn("key", "value", array(c(1), c(2), c(3)), body)));
	});

	it.each<[string, Expr]>([
		["x::int", typeCast(f("x"), "int")],
		["'123'::int", typeCast(c("123"), "int")],
		["x::integer", typeCast(f("x"), "integer")],
		["x::text", typeCast(f("x"), "text")],
		["x::float", typeCast(f("x"), "float")],
		["x::boolean", typeCast(f("x"), "boolean")],
		["x::INT", typeCast(f("x"), "int")],
		["x::Text", typeCast(f("x"), "text")],
		["a.b::int", typeCast(f("a", "b"), "int")],
		["x::int + 1", arith("+", typeCast(f("x"), "int"), c(1))],
	])("postgres_style_cast: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	it.each<[string, Expr]>([
		["CAST(x AS STRUCT(a INTEGER, b VARCHAR))", typeCast(f("x"), "struct(a integer, b varchar)")],
		["CAST(x AS DECIMAL(10, 2))", typeCast(f("x"), "decimal(10, 2)")],
		["CAST(x AS INTEGER[])", typeCast(f("x"), "integer[]")],
		["CAST(x AS VARCHAR[3])", typeCast(f("x"), "varchar[3]")],
		["CAST(x AS ARRAY(INTEGER))", typeCast(f("x"), "array(integer)")],
		["CAST(x AS TUPLE(INTEGER, VARCHAR))", typeCast(f("x"), "tuple(integer, varchar)")],
	])("cast_with_nested_and_parametric_types: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	it("select_positional_refs", () => {
		// PostHog's `SELECT #1, #2 FROM events`, a column at a time.
		expect(expr("#1")).toEqual(positional(1));
		expect(expr("#2")).toEqual(positional(2));
	});

	it.each(["fn", "fun", "let", "while", "throw", "try", "catch", "finally"])(
		"statement_keywords_rejected_as_expressions: %s",
		(keyword) => {
			// Hog's statement keywords are not in the `keyword` rule, unlike `if`, `for` and `return`.
			rejectsExpr(keyword);
		},
	);

	it.each<[string, number]>([
		["1.e5", 100000],
		["1.E5", 100000],
		["1.e+5", 100000],
		["1.e-5", 1e-5],
		["12.e2", 1200],
	])("exponent_float_without_fractional_digits: %s", (src, expected) => {
		// FLOATING_LITERAL's fractional digits are optional: `1.e5` is one number.
		expect(expr(src)).toEqual(fl(expected));
	});

	// `exprStmt: expression (COLONEQUALS expression)?`: `:=` takes any expression as its target.
	it.each<[string, Program]>([
		["1 := 1", prog(assign(c(1), c(1)))],
		["[] := 1", prog(assign(array(), c(1)))],
		["{} := 1", prog(assign(dict(), c(1)))],
		["'s' := 1", prog(assign(c("s"), c(1)))],
		["return 1 := 1", prog(ret(), assign(c(1), c(1)))],
		["for (let m in 488614) 1 := 1", prog(forIn(null, "m", c(488614), assign(c(1), c(1))))],
	])("assignment_lhs_is_any_expression: %s", (src, expected) => {
		expect(program(src)).toEqual(expected);
	});

	// A statement's leading expression folds its postfix `(…)` even with `:=` after.
	it.each<[string, Program]>([
		["f() := 1", prog(assign(call("f", []), c(1)))],
		["f(x) := 1", prog(assign(call("f", [f("x")]), c(1)))],
		["f()(g) := h", prog(assign(call("f", [f("g")], []), f("h")))],
		["if(x) := y", prog(assign(call("if", [f("x")]), f("y")))],
		// The right-hand side's `(c)` opens the next statement.
		["(a) := (b) (c) := (d)", prog(assign(f("a"), f("b")), assign(f("c"), f("d")))],
	])("call_as_assignment_target: %s", (src, expected) => {
		expect(program(src)).toEqual(expected);
	});

	// The `:=` form is an `exprStmt`, which takes its trailing `;`.
	it.each<[string, Program]>([
		["if (c) a := b ; else d", prog(ifStmt(f("c"), assign(f("a"), f("b")), stmt(f("d"))))],
		["if (c) (a) := b ; else d", prog(ifStmt(f("c"), assign(f("a"), f("b")), stmt(f("d"))))],
		[
			"if (c) a := b ;; else d",
			prog(ifStmt(f("c"), assign(f("a"), f("b"))), stmt(f("else")), stmt(f("d"))),
		],
	])("assignment_statement_consumes_trailing_semicolon: %s", (src, expected) => {
		expect(program(src)).toEqual(expected);
	});

	it.each<[string, bigint]>([
		["9223372036854775808", 9223372036854775808n],
		["18446744073709551615", 18446744073709551615n],
		["18446744073709551616", 18446744073709551616n],
		["99999999999999999999999999", 99999999999999999999999999n],
		["-9223372036854775809", -9223372036854775809n],
		["0x8000000000000000", 0x8000000000000000n],
		["0xFFFFFFFFFFFFFFFFFF", 0xffffffffffffffffffn],
	])("integer_literal_above_i64_max: %s", (src, expected) => {
		// An integer (no `float`), as near the value as a double gets.
		expect(expr(src)).toEqual(c(Number(expected)));
	});

	// `\0` is dropped, `\a` is BEL and `\v` a vertical tab, in quoted identifiers too.
	it.each<[string, Expr]>([
		["'a\\0b'", c("ab")],
		["'\\a'", c("\u0007")],
		["'\\v'", c("\u000b")],
		["`a\\0b`", f("ab")],
		['"a\\0b"', f("ab")],
	])("string_escape_nul_bel_vtab: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	it("reserved_keyword_alias_rejected", () => {
		// PostHog's `select 1 as team_id from t` and its quoted forms; the
		// implicit, alias-before and table aliases are SELECT's alone.
		rejectsExpr("1 as team_id");
		expect(() => parseExpr('1 as "team_id"')).not.toThrow();
	});

	it.each<[string, Expr]>([
		// `true`/`false` are identifiers in the grammar, so their calls are named calls.
		["true(1)", call("true", [c(1)])],
		["false(1)", call("false", [c(1)])],
		// `NULL` is a lexer keyword: this calls the Constant.
		["null(1)", exprCall(c(null), [c(1)])],
		["true", c(true)],
		["false", c(false)],
		["null", c(null)],
	])("boolean_keyword_as_call_name: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	it.each<[string, number]>([
		["0x0", 0],
		["0x1", 1],
		["0xff", 255],
		["0xFF", 255],
		["0XFF", 255],
		// `e` is a hex digit here, not an exponent.
		["0xe", 14],
		["0xE", 14],
		["0x1e", 30],
		["0x1E", 30],
		["0x1e5", 485],
		["0xabc", 2748],
		["0xABC", 2748],
		["0xfe", 254],
		["0xae", 174],
		["-0x1", -1],
		["+0xff", 255],
		["-0xff", -255],
		["0xFFFFFFFFFFFFFFFF", Number(0xffffffffffffffffn)],
		["0xFFFFFFFFFFFFFFFFFF", Number(0xffffffffffffffffffn)],
	])("hex_integer_literal_baseline: %s", (src, expected) => {
		expect(expr(src)).toEqual(c(expected));
	});

	// C99 hex floats: `p` is the only exponent marker.
	it.each<[string, number]>([
		["0x1p4", 16],
		["0x1p+4", 16],
		["0x1p-4", 0.0625],
		["0xAp1", 20],
		["0xap1", 20],
		["0x0p0", 0],
		["0xffp10", 0xff * 2 ** 10],
		["0x1.8p3", 1.5 * 2 ** 3],
		["0x1.0p3", 8],
		["0xab.cdp4", (0xab + 0xcd / 256) * 2 ** 4],
		["0xff.fp-4", (0xff + 0xf / 16) * 2 ** -4],
		// `e` is a hex digit even next to `p`.
		["0xep1", 28],
		["0xEp1", 28],
		["0xeep1", 0xee * 2],
		["-0x1p4", -16],
		["+0x1p4", 16],
	])("hex_float_literal_c99: %s", (src, expected) => {
		expect(expr(src)).toEqual(fl(expected));
	});

	it.each<[string, ArithmeticOp, number, number]>([
		["0x1e+4", "+", 30, 4],
		["0x1e-4", "-", 30, 4],
		["0x1E+4", "+", 30, 4],
		["0xe+5", "+", 14, 5],
		["0xff-1", "-", 255, 1],
	])("hex_e_is_hex_digit_not_exponent_marker: %s", (src, op, left, right) => {
		expect(expr(src)).toEqual(arith(op, c(left), c(right)));
	});

	it.each<[string, Expr]>([
		["0x1p4 + 1", arith("+", fl(16), c(1))],
		["1 + 0x1p4", arith("+", c(1), fl(16))],
		["0x1p4 * 2", arith("*", fl(16), c(2))],
	])("hex_float_in_expression_context: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	it("hex_float_no_integer_part_rejected", () => {
		rejectsExpr("0x.8p3");
	});

	// A ColumnTypeExprParam item is its text as written, whitespace dropped (ANTLR's `getText()`).
	it.each<[string, Expr]>([
		["cast(x as a((b)))", typeCast(f("x"), "a((b))")],
		["cast(x as a(case when (c) then d end))", typeCast(f("x"), "a(casewhen(c)thendend)")],
		["cast(x as a(if((c), d, e)))", typeCast(f("x"), "a(if((c), d, e))")],
	])("cast_type_arg_with_parenthesized_expr: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	it.each([
		["a between 1 and 2 and c", "(a between 1 and 2) and c"],
		["a between 1 and 2 and 3 and 4", "(a between 1 and 2) and 3 and 4"],
		["x = 1 and a between 1 and 2 and c = 3", "(x = 1) and (a between 1 and 2) and (c = 3)"],
		["a between b and c or d", "(a between b and c) or d"],
		["a not between 1 and 2 and c", "(a not between 1 and 2) and c"],
		[
			"timestamp between 'x' and 'y' and uuid in ('u1', 'u2')",
			"(timestamp between 'x' and 'y') and (uuid in ('u1', 'u2'))",
		],
	])("between_binds_tighter_than_and_or: %s", (src, parenthesized) => {
		expect(expr(src)).toEqual(expr(parenthesized));
	});

	it("between_binds_tighter_than_and_or: not", () => {
		// BETWEEN binds tighter than a prefix NOT.
		const tested = expr("a between 1 and 2");
		expect(expr("not a between 1 and 2")).toEqual(not(tested));
		expect(expr("not a between 1 and 2 and c")).toEqual(and(not(tested), f("c")));
	});

	it.each([
		"x between lambda a : a and b",
		"x between a -> a and b",
		"x between (a, b) -> a and c",
		"x between p := 1 and b",
		"x between not lambda a : a and b",
		"x between - lambda a : a and b",
		"x between not not lambda a : a and b",
		"x between not p := 1 and b",
	])("between_bound_rejects_lambda_and_named_argument: rejects %s", (src) => {
		rejectsExpr(src);
	});

	it.each<[string, Expr]>([
		["x between (lambda a : a) and b", between(f("x"), lambda(["a"], f("a")), f("b"))],
		["x between 1 and lambda a : a", between(f("x"), c(1), lambda(["a"], f("a")))],
		["x between 1 and p := 2", between(f("x"), c(1), named("p", c(2)))],
		[
			"x between interval 1 day and interval 2 day",
			between(f("x"), interval("Day", c(1)), interval("Day", c(2))),
		],
		[
			"x between case when a then b else c end and d",
			between(f("x"), ifCall(f("a"), f("b"), f("c")), f("d")),
		],
	])("between_bound_rejects_lambda_and_named_argument: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	// `y := 1 as x [1]` is one ExprStatement: the trailing operator takes the NamedArgument.
	it.each<[string, Program]>([
		["y := 1 as x [1]", prog(stmt(access(named("y", alias(c(1), "x")), c(1))))],
		["y := 1 as x :: Int", prog(stmt(typeCast(named("y", alias(c(1), "x")), "int")))],
		["y := 1 as x + 2", prog(stmt(arith("+", named("y", alias(c(1), "x")), c(2))))],
		["y := 1 as x between 1 and 2", prog(stmt(between(named("y", alias(c(1), "x")), c(1), c(2))))],
		[
			"y := 1 as x not in (1,2)",
			prog(stmt(cmp("not in", named("y", alias(c(1), "x")), tuple(c(1), c(2))))),
		],
		[
			"for (y := 1 as x [1]; a; b) {}",
			prog(forStmt(access(named("y", alias(c(1), "x")), c(1)), f("a"), f("b"), block())),
		],
		["y := 1", prog(assign(f("y"), c(1)))],
		["y := 1 as x", prog(assign(f("y"), alias(c(1), "x")))],
		["y := 1 as x and 2", prog(assign(f("y"), and(alias(c(1), "x"), c(2))))],
		["y := x *= 2", prog(assign(f("y"), f("x")), stmt(cmp("==", f("*"), c(2))))],
		["a := 1 := 2", prog(assign(named("a", c(1)), c(2)))],
	])("named_argument_reroots_trailing_value_operator: %s", (src, expected) => {
		expect(program(src)).toEqual(expected);
	});

	it.each<[string, Expr]>([
		["f(y := 1 as x [1])", call("f", [access(named("y", alias(c(1), "x")), c(1))])],
		["f(y := 1 [1])", call("f", [named("y", access(c(1), c(1)))])],
		["f(y := 1 as x + 2, z)", call("f", [arith("+", named("y", alias(c(1), "x")), c(2)), f("z")])],
		["(y := 1 as x [1])", access(named("y", alias(c(1), "x")), c(1))],
		["arr[w := 1 as x + 2]", access(f("arr"), arith("+", named("w", alias(c(1), "x")), c(2)))],
	])("named_argument_reroots_trailing_value_operator: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	// An alias, a ternary or an OR takes the whole BetweenExpr.
	it.each<[string, Expr]>([
		["1 between 2 and 3 as l", alias(between(c(1), c(2), c(3)), "l")],
		["1 between 2 and 3 as l or w", or(alias(between(c(1), c(2), c(3)), "l"), f("w"))],
		[
			"1 between 2 and 3 as l ? x : y",
			ifCall(alias(between(c(1), c(2), c(3)), "l"), f("x"), f("y")),
		],
		["x between (1) and (2) or y", or(between(f("x"), c(1), c(2)), f("y"))],
		["1 between 2 and (3) and 4", and(between(c(1), c(2), c(3)), c(4))],
		["x between 1 and (2) * (3) and 4", and(between(f("x"), c(1), arith("*", c(2), c(3))), c(4))],
	])("between_alias_ternary_and_paren_grouping: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	// `{expr}` leading a statement is a placeholder when a postfix follows it.
	it.each<[string, Program]>([
		["{1}()", prog(stmt(exprCall(placeholder(c(1)), [])))],
		["{1}.x", prog(stmt(access(placeholder(c(1)), c("x"))))],
		["{a}()", prog(stmt(exprCall(placeholder(f("a")), [])))],
		["{ {1}() }", prog(block(stmt(exprCall(placeholder(c(1)), []))))],
	])("placeholder_statement_then_postfix_call_or_property: %s", (src, expected) => {
		expect(program(src)).toEqual(expected);
	});

	it.each<[string, Expr]>([
		["has({x} as a)", call("has", [alias(placeholder(f("x")), "a")])],
		["has({x} as a, y)", call("has", [alias(placeholder(f("x")), "a"), f("y")])],
		[
			"f({x} as a, {y} as b)",
			call("f", [alias(placeholder(f("x")), "a"), alias(placeholder(f("y")), "b")]),
		],
		[
			"if(has({x} as _x, {y}), _x, [])",
			call("if", [
				call("has", [alias(placeholder(f("x")), "_x"), placeholder(f("y"))]),
				f("_x"),
				array(),
			]),
		],
	])("placeholder_as_alias_inside_call_args: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	// `IS` is only `IS [NOT] NULL` and `IS [NOT] DISTINCT FROM`; otherwise a program splits per token.
	it.each<[string, Program]>([
		["this is a string", prog(stmt(f("this")), stmt(f("is")), stmt(f("a")), stmt(f("string")))],
		[
			"this is a {event} string",
			prog(
				stmt(f("this")),
				stmt(f("is")),
				stmt(f("a")),
				block(stmt(f("event"))),
				stmt(f("string")),
			),
		],
		[
			"this is a {NONO()} string",
			prog(
				stmt(f("this")),
				stmt(f("is")),
				stmt(f("a")),
				block(stmt(call("NONO", []))),
				stmt(f("string")),
			),
		],
		["x is null", prog(stmt(isNull(f("x"))))],
		["x is not null", prog(stmt(isNull(f("x"), true)))],
		["x is distinct from y", prog(stmt(distinctFrom(f("x"), f("y"), false)))],
		["x is not distinct from y", prog(stmt(distinctFrom(f("x"), f("y"), true)))],
	])("is_only_consumes_known_tails: %s", (src, expected) => {
		expect(program(src)).toEqual(expected);
	});

	it.each([
		"TRIM(BOTH x FROM y)",
		"TRIM(BOTH 1 FROM y)",
		"TRIM(BOTH f() FROM y)",
		"TRIM(LEADING (a) FROM y)",
	])("trim_substring_must_be_string_literal: rejects %s", (src) => {
		rejectsExpr(src);
	});

	it.each<[string, Expr]>([
		["TRIM(BOTH 'x' FROM y)", call("trim", [f("y"), c("x")])],
		["TRIM(LEADING f'x' FROM y)", call("trimLeft", [f("y"), c("x")])],
	])("trim_substring_must_be_string_literal: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	it("unterminated_block_comment_lexes_as_div_asterisk", () => {
		// An unterminated `/*` lexes as `/` and `*`.
		expect(expr("1 /*")).toEqual(arith("/", c(1), f("*")));
		expect(expr("1 /* ")).toEqual(arith("/", c(1), f("*")));
		rejectsExpr("1 /* unclosed");
		rejectsExpr("a /* unclosed");
		expect(expr("1 /* ok */ + 2")).toEqual(arith("+", c(1), c(2)));
	});

	// `true.x` is a Field chain: booleans are identifiers in chain position.
	it.each<[string, Expr]>([
		["true.x", f("true", "x")],
		["false.x", f("false", "x")],
		["TRUE.x", f("TRUE", "x")],
		["true.x.y", f("true", "x", "y")],
		["false.foo.bar", f("false", "foo", "bar")],
		["true", c(true)],
		["false", c(false)],
		["true(1)", call("true", [c(1)])],
	])("boolean_dot_chain_is_field_not_array_access: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	it.each<[string, Expr]>([
		['"\\""', f('"')],
		['"a\\"b"', f('a"b')],
		['"\\\\"', f("\\")],
		['"a"', f("a")],
	])("quoted_identifier_backslash_escapes: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	// `identifier` excludes NULL, INF, NAN, EXCEPT, INTERSECT and Hog's statement keywords.
	it.each([
		"a.except",
		"a.intersect",
		"a.null",
		"a.inf",
		"a.nan",
		"a.fn",
		"a.fun",
		"a.let",
		"a.while",
		"a.throw",
		"a.try",
		"a.catch",
		"a.finally",
		"a.b.except",
		"a?.except",
		"a?.null",
		"a?.inf",
	])("reserved_keywords_rejected_as_identifiers: rejects %s", (src) => {
		rejectsExpr(src);
	});

	it.each(["a.case", "a.day", "day.minute", "select.from"])(
		"reserved_keywords_rejected_as_identifiers: %s",
		(src) => {
			expect(() => parseExpr(src)).not.toThrow();
		},
	);

	// `+` is a sign on a number, INF or NAN, not a unary operator.
	it.each(["+a", "+(a)", "+(+a)", "+f(x)"])(
		"unary_plus_only_on_numeric_literal: rejects %s",
		(src) => {
			rejectsExpr(src);
		},
	);

	it.each<[string, Expr]>([
		["+1", c(1)],
		["+1.5", fl(1.5)],
		["+inf", fl(Number.POSITIVE_INFINITY)],
	])("unary_plus_only_on_numeric_literal: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	it("unary_plus_only_on_numeric_literal: +nan", () => {
		expect(parseExpr("+nan")).not.toBeNull();
	});

	// `return <expr> := …` takes the shortest value that leaves `:=` a statement.
	// The cases with `columns(…)` are left out.
	it.each<[string, Program]>([
		["fn f() { return * x := y }", prog(fn("f", [], block(ret(f("*")), assign(f("x"), f("y")))))],
		["fn f() { return *x := y }", prog(fn("f", [], block(ret(f("*")), assign(f("x"), f("y")))))],
		// A NamedArgument in the return.
		["fn f() { return X := Y }", prog(fn("f", [], block(ret(named("X", f("Y"))))))],
		// No valid prefix: a bare return.
		["fn f() { return a.b := c }", prog(fn("f", [], block(ret(), assign(f("a", "b"), f("c")))))],
		["fn f() { return * }", prog(fn("f", [], block(ret(f("*")))))],
	])("return_expr_prefix_shortened_when_assignment_follows: %s", (src, expected) => {
		expect(program(src)).toEqual(expected);
	});

	// A `date ''` in a ColumnTypeExprParam is raw text, never visited.
	it.each<[string, Expr]>([
		["cast(0 as a(date ''))", typeCast(c(0), "a(date'')")],
		["cast(0 as a(date '', date '', ))", typeCast(c(0), "a(date'', date'')")],
		["cast(0 as a(a(date '', date '', ), ))", typeCast(c(0), "a(a(date'', date''))")],
		["cast(0 as a(timestamp ''))", typeCast(c(0), "a(timestamp'')")],
	])("cast_type_param_admits_date_literal_as_raw_text: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	it.each(["cast(0 as a(f''=0))", "cast(0 as a('x'=1))", "cast(0 as date '')"])(
		"cast_type_param_admits_date_literal_as_raw_text: rejects %s",
		(src) => {
			rejectsExpr(src);
		},
	);

	it.each(["'\\x'", "'\\g'", "'\\u00AB'", "'\\1'", "'\\999'"])(
		"string_literal_unknown_backslash_escapes_rejected: rejects %s",
		(src) => {
			rejectsExpr(src);
		},
	);

	it.each<[string, Expr]>([
		["'\\n'", c("\n")],
		["'\\t'", c("\t")],
		["'\\\\'", c("\\")],
		["'\\''", c("'")],
		["'\\xAB'", c("\\xAB")],
		["'\\b'", c("\b")],
		["'\\xFF'", c("\\xFF")],
	])("string_literal_unknown_backslash_escapes_rejected: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	// `F'…'` is only the full-template entry rule's.
	it.each(["F'hello'", "F''", "F'{1+2}'"])(
		"capital_F_template_string_only_in_full_template_context: rejects %s",
		(src) => {
			rejectsExpr(src);
		},
	);

	it.each<[string, Expr]>([
		["f'hello'", c("hello")],
		["f'{1+2}'", arith("+", c(1), c(2))],
	])("capital_F_template_string_only_in_full_template_context: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	// An `IDENT(…)` type is Param (each item's text as written, run together)
	// where any top-level item is an expression; else Complex or Nested (each
	// item a type, lowercased and joined with `, `).
	it.each<[string, Expr]>([
		["cast(x as DateTime64(3, 'UTC'))", typeCast(f("x"), "datetime64(3, 'UTC')")],
		['cast(x as DateTime64(3, "UTC"))', typeCast(f("x"), 'datetime64(3, "UTC")')],
		["cast(x as Foo(#1, ABC))", typeCast(f("x"), "foo(#1, ABC)")],
		["cast(x as Foo(#1, Bar(a, b)))", typeCast(f("x"), "foo(#1, Bar(a,b))")],
		["cast(x as Foo(Bar(a, b), #1))", typeCast(f("x"), "foo(Bar(a,b), #1)")],
		["cast(x as Foo(#1, f(g(a, b), h(c, d))))", typeCast(f("x"), "foo(#1, f(g(a,b),h(c,d)))")],
		["cast(x as Foo(FixedString(8)))", typeCast(f("x"), "foo(fixedstring(8))")],
		["cast(x as Foo(g(#1)))", typeCast(f("x"), "foo(g(#1))")],
		["cast(x as Foo(a(b, c), d))", typeCast(f("x"), "foo(a(b, c), d)")],
		["cast(x as Tuple(a Int, b Int))", typeCast(f("x"), "tuple(a int, b int)")],
		["cast(x as Foo(a, b*c))", typeCast(f("x"), "foo(a, b*c)")],
		["cast(x as Foo(case when (c) then d end))", typeCast(f("x"), "foo(casewhen(c)thendend)")],
	])("cast_type_param_group_mode_classification: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	it("float_subnormal_preserved_not_flattened_to_infinity", () => {
		const value = (src: string) => (parseExpr(src) as Constant).value;
		expect(value("1e-310")).toBe(1e-310);
		expect(value("5e-324")).toBe(5e-324);
		expect(value("-1e-310")).toBe(-1e-310);
		// Below the smallest subnormal is zero: Python's `== 0.0` holds for -0.0 too.
		expect(Math.abs(value("1e-325") as number)).toBe(0);
		expect(Math.abs(value("-1e-400") as number)).toBe(0);
		expect(value("1e+400")).toBe(Number.POSITIVE_INFINITY);
		expect(value("-1e+400")).toBe(Number.NEGATIVE_INFINITY);
	});

	// Where an operator's right-hand side fails, the operator opens the next statement.
	it.each<[string, Program]>([
		["let x := {} * ()", prog(letDecl("x", dict()), stmt(exprCall(f("*"), [])))],
		["{ let x := {} * () }", prog(block(letDecl("x", dict()), stmt(exprCall(f("*"), []))))],
		["a := {} * ()", prog(assign(f("a"), dict()), stmt(exprCall(f("*"), [])))],
		["return {} * ()", prog(ret(dict()), stmt(exprCall(f("*"), [])))],
		["let x := f() * ()", prog(letDecl("x", call("f", [])), stmt(exprCall(f("*"), [])))],
		["let x := {} * (1)", prog(letDecl("x", arith("*", dict(), c(1))))],
		["let x := 1 + 2", prog(letDecl("x", arith("+", c(1), c(2))))],
		["let x := 1", prog(letDecl("x", c(1)))],
	])("stmt_rhs_pratt_recovers_on_infix_rhs_failure: %s", (src, expected) => {
		expect(program(src)).toEqual(expected);
	});

	// `NOT <keyword infix> <rhs>` is the Field `not` where the infix's right-hand side parses.
	it.each<[string, Expr]>([
		["NOT BETWEEN 1 AND 2", between(f("NOT"), c(1), c(2))],
		["NOT LIKE 'a'", cmp("like", f("NOT"), c("a"))],
		["NOT IS NULL", isNull(f("NOT"))],
		["NOT ILIKE 'a'", cmp("ilike", f("NOT"), c("a"))],
		["NOT IS NOT NULL", isNull(f("NOT"), true)],
		["NOT x", not(f("x"))],
		// No right-hand side: NOT of the Field `like`.
		["not like", not(f("like"))],
		// IN takes a parenthesised list: NOT of the call `in(…)`.
		["not in (1,2)", not(call("in", [c(1), c(2)]))],
		["NOT IN (1)", not(call("IN", [c(1)]))],
	])("not_with_keyword_infix_treats_not_as_field: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	it.each([
		"cast(x as Enum('a' = 1))",
		"cast(x as Enum8('a' = 1, 'b' = 2))",
		"cast(x as Enum16('a' = 1))",
		"cast(x as Enum8('a' = 1, 'b' = 2,))",
	])("enum_cast_rejected_as_unsupported: %s", (src) => {
		rejectsExpr(src, "ColumnTypeExprEnum");
	});

	it.each([
		"cast(x as Tuple(Int NULL))",
		"cast(x as Array(Int NULL))",
		"cast(x as Map(String NULL, Int))",
		"cast(x as Nested(a Int NULL, b String))",
		"cast(x as FixedString(16 NULL))",
		"cast(x as FixedString(16 INF))",
		"cast(x as FixedString(16 NAN))",
		"cast(x as Decimal(10 NULL, 2))",
		"cast(x as LowCardinality(String NULL))",
	])("raw_type_param_text_rejects_null_inf_nan_keywords: rejects %s", (src) => {
		rejectsExpr(src);
	});

	it.each<[string, Expr]>([
		["cast(x as Tuple(Int, String))", typeCast(f("x"), "tuple(int, string)")],
		["cast(x as Array(Int))", typeCast(f("x"), "array(int)")],
		["cast(x as Map(String, Int))", typeCast(f("x"), "map(string, int)")],
		["cast(x as Nested(a Int, b String))", typeCast(f("x"), "nested(a int, b string)")],
		["cast(x as FixedString(16))", typeCast(f("x"), "fixedstring(16)")],
		["cast(x as Decimal(10, 2))", typeCast(f("x"), "decimal(10, 2)")],
	])("raw_type_param_text_rejects_null_inf_nan_keywords: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	// `x *= 2` has no `*=`: it is `x` and then `* = 2`, a comparison of the Field `*`.
	it.each<[string, Program]>([
		["x *= 2", prog(stmt(f("x")), stmt(cmp("==", f("*"), c(2))))],
		["x * = 2", prog(stmt(f("x")), stmt(cmp("==", f("*"), c(2))))],
		["let x := 1; x *= 2;", prog(letDecl("x", c(1)), stmt(f("x")), stmt(cmp("==", f("*"), c(2))))],
		["* = 2", prog(stmt(cmp("==", f("*"), c(2))))],
		["* 2", prog(stmt(f("*")), stmt(c(2)))],
		["x * y", prog(stmt(arith("*", f("x"), f("y"))))],
		["x = 2", prog(stmt(cmp("==", f("x"), c(2))))],
	])("stmt_expression_pratt_recovers_at_statement_level: %s", (src, expected) => {
		expect(program(src)).toEqual(expected);
	});

	// `LET ident := <expr>` has no slot for a trailing `:=`: the value shortens to its leading primary.
	it.each<[string, Program]>([
		["let x := 1 * 2 := 3", prog(letDecl("x", c(1)), stmt(f("*")), assign(c(2), c(3)))],
		["let x := y * (z) := 3", prog(letDecl("x", f("y")), assign(exprCall(f("*"), [f("z")]), c(3)))],
		["let x := (1) * (2) := 3", prog(letDecl("x", c(1)), assign(exprCall(f("*"), [c(2)]), c(3)))],
		["let x := y", prog(letDecl("x", f("y")))],
		["let x := 1 + 2", prog(letDecl("x", arith("+", c(1), c(2))))],
		["let x := y * z", prog(letDecl("x", arith("*", f("y"), f("z"))))],
		// An identifier-led right-hand side keeps the whole expression, through a NamedArgument.
		["let x := y * z := 1", prog(letDecl("x", arith("*", f("y"), named("z", c(1)))))],
		["let x := y * z := 1;", prog(letDecl("x", arith("*", f("y"), named("z", c(1)))))],
	])("let_decl_shortens_rhs_when_trailing_colon_equals: %s", (src, expected) => {
		expect(program(src)).toEqual(expected);
	});

	// `IDENT := <rhs> := <outer>`: the second `:=` is the assignment, the first pair its target.
	it.each<[string, Program]>([
		["a := 1 := 2", prog(assign(named("a", c(1)), c(2)))],
		["a := 1 * 2 := 3", prog(assign(named("a", arith("*", c(1), c(2))), c(3)))],
		["a := 1 + 2 := 3", prog(assign(named("a", arith("+", c(1), c(2))), c(3)))],
		["a := {} := 2", prog(assign(named("a", dict()), c(2)))],
		["a := 'str' := 2", prog(assign(named("a", c("str")), c(2)))],
		["a := 1", prog(assign(f("a"), c(1)))],
		["a := b", prog(assign(f("a"), f("b")))],
		["a := b := c", prog(assign(f("a"), named("b", f("c"))))],
		['a := "str" := 2', prog(assign(f("a"), named("str", c(2))))],
		["a := b := c := d", prog(assign(f("a"), named("b", named("c", f("d")))))],
		["if (c) a := b", prog(ifStmt(f("c"), assign(f("a"), f("b"))))],
		["if (c) a := b ; else d", prog(ifStmt(f("c"), assign(f("a"), f("b")), stmt(f("d"))))],
	])("bare_assignment_lead_chains_through_second_colon_equals: %s", (src, expected) => {
		expect(program(src)).toEqual(expected);
	});

	// A leading keyword is a shortening head too. `return * columns('a') := 1`,
	// whose tree keeps a COLUMNS(…), is left out.
	it.each<[string, Program]>([
		[
			"return return * ( 'e' ) := { }",
			prog(ret(f("return")), assign(exprCall(f("*"), [c("e")]), dict())),
		],
		[
			"return return * ( 'e' ) := ( 'e' )",
			prog(ret(f("return")), assign(exprCall(f("*"), [c("e")]), c("e"))),
		],
		// The COLUMNS(…) the longer value would read is given up with it.
		["return columns('a') := 1", prog(ret(f("columns")), assign(c("a"), c(1)))],
		["return a := 1", prog(ret(named("a", c(1))))],
		["return a.b := 1", prog(ret(), assign(f("a", "b"), c(1)))],
		["return", prog(ret())],
		["return x", prog(ret(f("x")))],
		["return 1 + 2", prog(ret(arith("+", c(1), c(2))))],
	])("return_expr_prefix_shortening_admits_keyword_head: %s", (src, expected) => {
		expect(program(src)).toEqual(expected);
	});

	it.each([
		["INTERVAL 'twenty days'", "Unsupported interval count: 'twenty' is not a valid integer"],
		["INTERVAL '-1 day'", "Unsupported interval count: '-1' is not a valid integer"],
		["INTERVAL '1.5 days'", "Unsupported interval count: '1.5' is not a valid integer"],
		["INTERVAL ' '", "Unsupported interval count: '' is not a valid integer"],
		["INTERVAL ' day'", "Unsupported interval count: '' is not a valid integer"],
		[
			"INTERVAL '9223372036854775808 day'",
			"Unsupported interval count: '9223372036854775808' is too large",
		],
		[
			"INTERVAL '99999999999999999999 day'",
			"Unsupported interval count: '99999999999999999999' is too large",
		],
		["INTERVAL '1 SECOND'", "Unsupported interval unit: SECOND"],
		["INTERVAL '1 dayss'", "Unsupported interval unit: dayss"],
		["INTERVAL '1 secondss'", "Unsupported interval unit: secondss"],
		["INTERVAL ''", "Unsupported interval type: must be in the format '<count> <unit>'"],
		["INTERVAL 'x'", "Unsupported interval type: must be in the format '<count> <unit>'"],
		["now() - INTERVAL ''", "Unsupported interval type: must be in the format '<count> <unit>'"],
		["INTERVAL INTERVAL ' day' MONTH", "Unsupported interval count: '' is not a valid integer"],
		[
			"INTERVAL INTERVAL '9223372036854775808 day' MONTH",
			"Unsupported interval count: '9223372036854775808' is too large",
		],
		["INTERVAL INTERVAL '1 dayss' MONTH", "Unsupported interval unit: dayss"],
	])("interval_combined_string_validates_count_and_unit: rejects %s", (src, message) => {
		rejectsExpr(src, message);
	});

	it.each<[string, Expr]>([
		["INTERVAL '1 day'", interval("Day", c(1))],
		["INTERVAL '5 days'", interval("Day", c(5))],
		["INTERVAL 1 day", interval("Day", c(1))],
		["INTERVAL 1 DAY", interval("Day", c(1))],
		// A string without a space that heads a unit-terminated value.
		["INTERVAL 'a' || 'b' hour", interval("Hour", concat(c("a"), c("b")))],
		["INTERVAL 'x' day", interval("Day", c("x"))],
		// Counts up to Int64's maximum.
		["INTERVAL '2147483648 day'", interval("Day", c(2147483648))],
		["INTERVAL '9223372036854775807 day'", interval("Day", c(Number(9223372036854775807n)))],
	])("interval_combined_string_validates_count_and_unit: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	// `IN COHORT` commits only where a value follows; else `cohort` is IN's right-hand side.
	it.each<[string, Expr]>([
		["a IN COHORT", cmp("in", f("a"), f("COHORT"))],
		["a NOT IN COHORT", cmp("not in", f("a"), f("COHORT"))],
		["a IN cohort", cmp("in", f("a"), f("cohort"))],
		["a IN COHORT 1", cmp("in cohort", f("a"), c(1))],
		["a IN COHORT t.id", cmp("in cohort", f("a"), f("t", "id"))],
		["a NOT IN COHORT 1", cmp("not in cohort", f("a"), c(1))],
		["a IN cohort + 1", cmp("in cohort", f("a"), c(1))],
	])("in_cohort_falls_back_to_identifier_when_rhs_missing: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	// A tuple index is a DECIMAL_LITERAL: a leading zero lexes as octal.
	it.each(["a.0123", "a.01", "a.000123", "a?.0123", "a?.01"])(
		"tuple_access_rejects_leading_zero_index: rejects %s",
		(src) => {
			rejectsExpr(src);
		},
	);

	it.each<[string, Expr]>([
		["a.0", tupleAccess(f("a"), 0)],
		["a.1", tupleAccess(f("a"), 1)],
		["a.999", tupleAccess(f("a"), 999)],
		["a.1.5", tupleAccess(tupleAccess(f("a"), 1), 5)],
		["a.0.5", tupleAccess(tupleAccess(f("a"), 0), 5)],
		["a?.0", nullTupleAccess(f("a"), 0)],
		["a?.1", nullTupleAccess(f("a"), 1)],
	])("tuple_access_rejects_leading_zero_index: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	// A compound type is `identifier identifier+`, which NULL, INF and NAN are not.
	it.each([
		"cast(x as Int NULL)",
		"cast(x as Int NOT NULL)",
		"cast(x as Int32 NULL)",
		"cast(x as UInt64 NOT NULL)",
		"try_cast(x as Int NULL)",
	])("cast_type_compound_loop_stops_at_non_identifier_keyword: rejects %s", (src) => {
		rejectsExpr(src);
	});

	it.each<[string, Expr]>([
		["cast(x as Int)", typeCast(f("x"), "int")],
		["cast(x as Decimal(10, 2))", typeCast(f("x"), "decimal(10, 2)")],
		["cast(x as Array(Int))", typeCast(f("x"), "array(int)")],
		["cast(x as Time With Time Zone)", typeCast(f("x"), "time with time zone")],
		["cast(x as Foo Bar Baz)", typeCast(f("x"), "foo bar baz")],
		["cast(x as Foo Not Bar)", typeCast(f("x"), "foo not bar")],
	])("cast_type_compound_loop_stops_at_non_identifier_keyword: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	it.each<[string, Expr]>([
		["f(true := 1)", call("f", [named("true", c(1))])],
		["f(false := 1)", call("f", [named("false", c(1))])],
		["f(select := 1)", call("f", [named("select", c(1))])],
		["f(return := 1)", call("f", [named("return", c(1))])],
		['f("x" := 1)', call("f", [named("x", c(1))])],
		["f(x := 1)", call("f", [named("x", c(1))])],
	])("named_argument_admits_identifier_shaped_keywords: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	it.each(["f(null := 1)", "f(inf := 1)", "f(nan := 1)"])(
		"named_argument_admits_identifier_shaped_keywords: rejects %s",
		(src) => {
			rejectsExpr(src);
		},
	);

	// Variable, function, parameter, catch and lambda names are `identifier`s.
	it.each([
		"let null := 1",
		"let inf := 1",
		"let nan := 1",
		"for (let null in xs) {}",
		"for (let a, null in xs) {}",
		"fn null() {}",
		"fn f(null) {}",
		"fn f(inf) {}",
		"fn f(nan) {}",
		"fun null() {}",
		"fun f(null) {}",
		"try {} catch (null) {}",
		"try {} catch (e: null) {}",
		"try {} catch (null: T) {}",
		"try {} catch (inf) {}",
		"(null) -> 1",
		"(a, null) -> 1",
		"null -> 1",
		"lambda null: 1",
		"lambda a, null: 1",
	])("null_inf_nan_rejected_in_hog_identifier_slots: rejects %s", (src) => {
		rejectsProgram(src);
	});

	it.each<[string, Program]>([
		["let true := 1", prog(letDecl("true", c(1)))],
		["let select := 1", prog(letDecl("select", c(1)))],
		["for (let k, v in xs) {}", prog(forIn("k", "v", f("xs"), block()))],
		["fn f(x, y) {}", prog(fn("f", ["x", "y"], block()))],
		["try {} catch (e) {}", prog(tryCatch(block(), [["e", null, block()]]))],
		["try {} catch (e: T) {}", prog(tryCatch(block(), [["e", "T", block()]]))],
	])("null_inf_nan_rejected_in_hog_identifier_slots: %s", (src, expected) => {
		expect(program(src)).toEqual(expected);
	});

	it.each<[string, Expr]>([
		["(x, y) -> x + y", lambda(["x", "y"], arith("+", f("x"), f("y")))],
		["x -> x", lambda(["x"], f("x"))],
		["lambda x: x", lambda(["x"], f("x"))],
	])("null_inf_nan_rejected_in_hog_identifier_slots: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	it.each<[string, Expr]>([
		["x.true", f("x", "true")],
		["x.false", f("x", "false")],
		["x.true.false", f("x", "true", "false")],
	])("true_false_admitted_as_identifier_in_chain_and_table_positions: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	it("invalid_interval_in_block_body_rejected", () => {
		// Followed by a primary value, `interval` commits: a missing unit is an error, not a Field.
		rejectsExpr("x -> { interval 'ln' }");
	});

	it.each(["x -> { date 'ddg' }", "x -> { timestamp 'x' }"])(
		"date_timestamp_literal_in_block_body_rejected: %s",
		(src) => {
			rejectsExpr(src);
		},
	);

	// A parametric type's parameters are expressions.
	it.each([
		"cast(1 as d(()))",
		"cast(1 as d(a() b))",
		"cast(1 as d((),1))",
		"cast(1 as Tuple(()))",
	])("invalid_cast_type_param_rejected: rejects %s", (src) => {
		rejectsExpr(src);
	});

	it.each(["cast(1 as d())", "cast(1 as d(#1))", "cast(1 as d([1]))", "cast(1 as Array(Int))"])(
		"invalid_cast_type_param_rejected: %s",
		(src) => {
			expect(() => parseExpr(src)).not.toThrow();
		},
	);

	it.each(["x.materialized", "materialized"])(
		"materialized_keyword_rejected_as_identifier: %s",
		(src) => {
			// The `columns(…)` and SELECT cases are left out.
			rejectsExpr(src);
		},
	);

	// A block body ends at its `}`: a trailing postfix applies to the Lambda.
	it.each<[string, Expr]>([
		["x -> { throw 0 } . 1", tupleAccess(lambda(["x"], block(throwStmt(c(0)))), 1)],
		["x, y -> { throw 0 } . 2", tupleAccess(lambda(["x", "y"], block(throwStmt(c(0)))), 2)],
		[
			"(a, b) -> { let z := 1 return z } . 1",
			tupleAccess(lambda(["a", "b"], block(letDecl("z", c(1)), ret(f("z")))), 1),
		],
		["x -> { throw 0 } [ 1 ]", access(lambda(["x"], block(throwStmt(c(0)))), c(1))],
		["x -> { throw 0 } :: Int", typeCast(lambda(["x"], block(throwStmt(c(0)))), "int")],
		["x -> { throw 0 }", lambda(["x"], block(throwStmt(c(0))))],
		["x -> 1", lambda(["x"], c(1))],
		["f(x -> { throw 0 })", call("f", [lambda(["x"], block(throwStmt(c(0))))])],
	])("arrow_lambda_block_body_span_with_trailing_postfix: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	// A statement-leading `{…}` is a Block unless a `.` or an empty `()` follows it.
	it.each<[string, Program]>([
		["{1} (a)", prog(block(stmt(c(1))), stmt(f("a")))],
		["{} ('b')", prog(block(), stmt(c("b")))],
		["{x} ('b')", prog(block(stmt(f("x"))), stmt(c("b")))],
		["{1}(a, b)", prog(block(stmt(c(1))), stmt(tuple(f("a"), f("b"))))],
		["{1} ('b') ('c')", prog(block(stmt(c(1))), stmt(exprCall(c("b"), [c("c")])))],
		["{1}(a).b", prog(block(stmt(c(1))), stmt(access(f("a"), c("b"))))],
		["{1}()", prog(stmt(exprCall(placeholder(c(1)), [])))],
		["{}()", prog(stmt(exprCall(dict(), [])))],
		["{1}.x", prog(stmt(access(placeholder(c(1)), c("x"))))],
		["{1:2} ('b')", prog(stmt(exprCall(dict([c(1), c(2)]), [c("b")])))],
		["{1}[1]", prog(block(stmt(c(1))), stmt(array(c(1))))],
		// `.x` forces the call parse; a leading-dot number is a statement of its own.
		["{} .x", prog(stmt(access(dict(), c("x"))))],
		["{ } .5", prog(block(), stmt(fl(0.5)))],
		["{ } .5.5", prog(block(), stmt(tupleAccess(fl(0.5), 5)))],
	])("statement_leading_brace_block_vs_call: %s", (src, expected) => {
		expect(program(src)).toEqual(expected);
	});

	// WITHIN is only `within group (…)`'s. The `columns(within.*)` case is left out.
	it.each(["within", "within()", "within + 1", "x.within", "1 as within"])(
		"within_keyword_rejected_as_identifier: %s",
		(src) => {
			rejectsExpr(src);
		},
	);

	it.each(["f() within ()", "within ()", "within"])(
		"within_keyword_rejected_as_identifier: program %s",
		(src) => {
			rejectsProgram(src);
		},
	);

	// `#N`, `a.N` and `a?.N` take a DECIMAL_LITERAL: `08` and `019` are decimal, `017` is octal.
	it.each([
		"#0x6",
		"#0X6",
		"#00",
		"#06",
		"#017",
		"#007",
		"#1e3",
		"a.0x6",
		"a.00",
		"a.06",
		"a.017",
		"a.1e3",
		"a?.06",
		"a?.00",
	])("positional_and_tuple_index_decimal_literal_parity: rejects %s", (src) => {
		rejectsExpr(src);
	});

	it.each<[string, Expr]>([
		["#0", positional(0)],
		["#6", positional(6)],
		["#08", positional(8)],
		["#019", positional(19)],
		["#10", positional(10)],
		["a.0", tupleAccess(f("a"), 0)],
		["a.8", tupleAccess(f("a"), 8)],
		["a.08", tupleAccess(f("a"), 8)],
		["a.019", tupleAccess(f("a"), 19)],
		["a.10", tupleAccess(f("a"), 10)],
		["a?.0", nullTupleAccess(f("a"), 0)],
		["a?.08", nullTupleAccess(f("a"), 8)],
		["a?.019", nullTupleAccess(f("a"), 19)],
	])("positional_and_tuple_index_decimal_literal_parity: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	// A nested INTERVAL leaves the trailing unit to the outer one: it is a
	// string-only interval, or `interval` is a Field or a call.
	it.each<[string, Expr]>([
		["interval interval second", interval("Second", f("interval"))],
		["interval interval - x second", interval("Second", arith("-", f("interval"), f("x")))],
		["interval interval '5 day' month", interval("Month", interval("Day", c(5)))],
		["interval interval (1) second", interval("Second", call("interval", [c(1)]))],
		["interval (interval '5 day') month", interval("Month", interval("Day", c(5)))],
		["interval (interval '5 day' month) second", interval("Second", interval("Month", c("5 day")))],
	])("nested_interval_reserves_unit_for_outer: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	it.each(["interval interval 'jihi' month", "interval interval x second"])(
		"nested_interval_reserves_unit_for_outer: rejects %s",
		(src) => {
			rejectsExpr(src);
		},
	);

	it("nested_interval_reserves_unit_for_outer: rejects the program interval interval 'jihi' month", () => {
		// The inner string interval fails outright: no split into `interval` and an interval.
		rejectsProgram("interval interval 'jihi' month");
	});

	// `interval <value>` without a unit is the Field `interval`: an error in an
	// expression, two statements in a program.
	it.each<[string, Program]>([
		["interval 1", prog(stmt(f("interval")), stmt(c(1)))],
		["interval x", prog(stmt(f("interval")), stmt(f("x")))],
		['interval "a"', prog(stmt(f("interval")), stmt(f("a")))],
	])("interval_without_unit_does_not_over_commit: %s", (src, expected) => {
		expect(program(src)).toEqual(expected);
		rejectsExpr(src);
	});

	it("interval_without_unit_does_not_over_commit: a string commits", () => {
		rejectsProgram("interval 'a'");
		expect(expr("interval 1 day")).toEqual(interval("Day", c(1)));
		expect(expr('interval "a" day')).toEqual(interval("Day", f("a")));
		expect(expr("interval x day")).toEqual(interval("Day", f("x")));
	});

	// At a statement boundary an incomplete LIKE, BETWEEN, IN, IS or `[` ends the statement.
	it.each<[string, Program]>([
		["week like", prog(stmt(f("week")), stmt(f("like")))],
		['"_" between "_"', prog(stmt(f("_")), stmt(f("between")), stmt(f("_")))],
		["[ ] [ ]", prog(stmt(array()), stmt(array()))],
		["[ ] [ ] [ ]", prog(stmt(array()), stmt(array()), stmt(array()))],
		["week and", prog(stmt(f("week")), stmt(f("and")))],
		["a in", prog(stmt(f("a")), stmt(f("in")))],
		["a is", prog(stmt(f("a")), stmt(f("is")))],
	])("statement_boundary_splits_incomplete_special_infix_and_postfix: %s", (src, expected) => {
		expect(program(src)).toEqual(expected);
	});

	it.each(["week like", "[ ] [ ]", "a between b", '"_" between "_"'])(
		"statement_boundary_splits_incomplete_special_infix_and_postfix: expression %s",
		(src) => {
			rejectsExpr(src);
		},
	);

	it.each<[string, Expr]>([
		["a like b", cmp("like", f("a"), f("b"))],
		["a between b and c", between(f("a"), f("b"), f("c"))],
		["a[b]", access(f("a"), f("b"))],
		["a in (1, 2)", cmp("in", f("a"), tuple(c(1), c(2)))],
		["a is null", isNull(f("a"))],
		["a not like b", cmp("not like", f("a"), f("b"))],
	])("statement_boundary_splits_incomplete_special_infix_and_postfix: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	// Its HogQLX-tag cases are left out; a plain less-than and modulo are unchanged.
	it.each<[string, Expr]>([
		["not < 2", cmp("<", f("not"), c(2))],
		["1 % 2", arith("%", c(1), c(2))],
		["1 % x", arith("%", c(1), f("x"))],
	])("not_and_modulo_accept_hogqlx_tag_operand: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	it.each<[string, Expr]>([
		["true.1", tupleAccess(c(true), 1)],
		["false.0", tupleAccess(c(false), 0)],
		["true.1.2", tupleAccess(tupleAccess(c(true), 1), 2)],
		["true.x", f("true", "x")],
		["true(1)", call("true", [c(1)])],
		["true", c(true)],
		["null.1", tupleAccess(c(null), 1)],
	])("boolean_literal_numeric_tuple_access_keeps_constant: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	// `return` is an identifier too: a pure infix or postfix operator takes it as its left-hand side.
	it.each<[string, Program]>([
		["return -> y", prog(stmt(lambda(["return"], f("y"))))],
		["return :: date", prog(stmt(typeCast(f("return"), "date")))],
		["return . x", prog(stmt(f("return", "x")))],
		["return ?. x", prog(stmt(nullAccess(f("return"), c("x"))))],
		["return = 1", prog(stmt(cmp("==", f("return"), c(1))))],
		["return / 2", prog(stmt(arith("/", f("return"), c(2))))],
		["return || x", prog(stmt(concat(f("return"), f("x"))))],
		["return < 2", prog(stmt(cmp("<", f("return"), c(2))))],
		["return != 1", prog(stmt(cmp("!=", f("return"), c(1))))],
		["return ?? x", prog(stmt(call("ifNull", [f("return"), f("x")])))],
		["return 1", prog(ret(c(1)))],
		["return + 1", prog(ret(c(1)))],
		["return [1]", prog(ret(array(c(1))))],
		["return", prog(ret())],
		["return like x", prog(ret(f("like")), stmt(f("x")))],
		["return * 2", prog(ret(f("*")), stmt(c(2)))],
		// A leading-dot float is a return value; a `.`-chain makes `return` a Field.
		["return .5", prog(ret(fl(0.5)))],
		["return .5.5", prog(ret(tupleAccess(fl(0.5), 5)))],
		["return . 5", prog(ret(fl(0.5)))],
		["return .x", prog(stmt(f("return", "x")))],
	])("return_keyword_as_identifier_before_infix_postfix: %s", (src, expected) => {
		expect(program(src)).toEqual(expected);
	});

	it.each<[string, Program]>([
		["not let x", prog(stmt(f("not")), letDecl("x"))],
		["not throw x", prog(stmt(f("not")), throwStmt(f("x")))],
	])("not_before_statement_keyword_falls_back_to_field: %s", (src, expected) => {
		expect(program(src)).toEqual(expected);
	});

	it.each(["not let", "not while x", "not fn x"])(
		"not_before_statement_keyword_falls_back_to_field: rejects %s",
		(src) => {
			rejectsProgram(src);
		},
	);

	// `{…} ()` calls a dict or placeholder; `{…} () -> body` is a Block and a lambda.
	it.each<[string, Program]>([
		["{ } () -> 1", prog(block(), stmt(lambda([], c(1))))],
		["{ let q := 1; } () -> 1;", prog(block(letDecl("q", c(1))), stmt(lambda([], c(1))))],
		["{ if (1) {} } () -> 1", prog(block(ifStmt(c(1), block())), stmt(lambda([], c(1))))],
		["{ } ()", prog(stmt(exprCall(dict(), [])))],
		["{ 1 } ()", prog(stmt(exprCall(placeholder(c(1)), [])))],
		["{ } (a) -> 1", prog(block(), stmt(lambda(["a"], c(1))))],
		["{ } () + 1", prog(stmt(arith("+", exprCall(dict(), []), c(1))))],
		["{1: 2}", prog(stmt(dict([c(1), c(2)])))],
		["{ let x := 1; }", prog(block(letDecl("x", c(1))))],
	])("block_then_empty_param_lambda_is_two_statements: %s", (src, expected) => {
		expect(program(src)).toEqual(expected);
	});

	// In an expression a NOT whose operand fails is the Field `not`.
	it.each<[string, Expr]>([
		["not < a", cmp("<", f("not"), f("a"))],
		["not + a", arith("+", f("not"), f("a"))],
		["not in a", cmp("in", f("not"), f("a"))],
		["not as", not(f("as"))],
		["not as x", alias(f("not"), "x")],
		["not as date", alias(f("not"), "date")],
		["not like 'a'", cmp("like", f("not"), c("a"))],
		["not in (1,2)", not(call("in", [c(1), c(2)]))],
		["not x", not(f("x"))],
		["a not in b", cmp("not in", f("a"), f("b"))],
	])("not_falls_back_to_field_when_operand_invalid: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	// At a statement boundary the shortest leading statement wins: `not <keyword>`, then the rest.
	it.each<[string, Program]>([
		["not in a", prog(stmt(not(f("in"))), stmt(f("a")))],
		["not like 'a'", prog(stmt(not(f("like"))), stmt(c("a")))],
		["not and a", prog(stmt(not(f("and"))), stmt(f("a")))],
		["not is null", prog(stmt(not(f("is"))), stmt(c(null)))],
		["not * a", prog(stmt(not(f("*"))), stmt(f("a")))],
		["not ignore nulls", prog(stmt(not(f("ignore"))), stmt(f("nulls")))],
	])("not_falls_back_to_field_when_operand_invalid: program %s", (src, expected) => {
		expect(program(src)).toEqual(expected);
	});

	// COHORT is a marker only before a complete value. Its HogQLX-tag case is left out.
	it.each<[string, Expr]>([
		["a in cohort < b", cmp("<", cmp("in", f("a"), f("cohort")), f("b"))],
		["a in cohort + b", cmp("in", f("a"), arith("+", f("cohort"), f("b")))],
		["a in cohort * b", cmp("in", f("a"), arith("*", f("cohort"), f("b")))],
		["a in cohort like b", cmp("like", cmp("in", f("a"), f("cohort")), f("b"))],
		["a in cohort is null", isNull(cmp("in", f("a"), f("cohort")))],
		["a not in cohort < b", cmp("<", cmp("not in", f("a"), f("cohort")), f("b"))],
		["a not in cohort * b", cmp("not in", f("a"), arith("*", f("cohort"), f("b")))],
		["a in cohort 1", cmp("in cohort", f("a"), c(1))],
		["a in cohort x", cmp("in cohort", f("a"), f("x"))],
		["a in cohort *", cmp("in cohort", f("a"), f("*"))],
		["a in cohort -1", cmp("in cohort", f("a"), c(-1))],
		["a in cohort (1)", cmp("in cohort", f("a"), c(1))],
		["a in cohort [1]", cmp("in cohort", f("a"), array(c(1)))],
		["a in cohort 1 < b", cmp("<", cmp("in cohort", f("a"), c(1)), f("b"))],
		["a not in cohort 1", cmp("not in cohort", f("a"), c(1))],
	])("in_cohort_marker_only_before_a_complete_value: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	// `distinct()` with empty parens is a call, not the arguments' DISTINCT. Its SELECT cases are left out.
	it.each<[string, Expr]>([
		["count(distinct())", call("count", [call("distinct", [])])],
		["f(distinct())", call("f", [call("distinct", [])])],
		["count(distinct() + 1)", call("count", [arith("+", call("distinct", []), c(1))])],
		["count(distinct(x))", distinctCall("count", [f("x")])],
		["count(distinct x)", distinctCall("count", [f("x")])],
		["f(x, distinct())", call("f", [f("x"), call("distinct", [])])],
	])("distinct_with_empty_parens_is_a_function_call: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	// `AS lambda` is a plain alias. Its SELECT cases are left out.
	it.each<[string, Expr]>([
		["1 as lambda", alias(c(1), "lambda")],
		["x as lambda", alias(f("x"), "lambda")],
		["(1) as lambda", alias(c(1), "lambda")],
		["1 + 1 as lambda", alias(arith("+", c(1), c(1)), "lambda")],
		["[1 as lambda]", array(alias(c(1), "lambda"))],
		["f(1 as lambda)", call("f", [alias(c(1), "lambda")])],
	])("lambda_keyword_is_a_plain_alias_after_as: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	// A lambda body after `AS` is no alias; nor can a value-tier operator take a bare alias.
	it.each([
		"1 as lambda: 2",
		"1 as lambda x: x",
		"1 as lambda x",
		"1 as lambda()",
		"1 as lambda + 2",
	])("lambda_keyword_is_a_plain_alias_after_as: rejects %s", (src) => {
		rejectsExpr(src);
	});

	// An unknown `\X` in a template drops the backslash and the character, a multibyte one whole.
	it.each<[string, Expr]>([
		["f'\\é'", c("")],
		["f'\\😀z'", c("z")],
		["f'\\éxyz'", c("xyz")],
		["f'ab\\écd'", concat(c("ab"), c("cd"))],
		["f'\\é{1}\\😀'", c(1)],
	])("template_unknown_escape_with_multibyte_char: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	it("date_literal_tolerated_in_discarded_set_decorators", () => {
		// Its tolerated cases are SELECT clauses; a bare and a block date literal reject.
		rejectsExpr("date 'x'");
		rejectsProgram("{ date 'x' }");
	});

	it("interval_string_without_unit_tolerated_in_unvisited_clause", () => {
		// Its tolerated cases are SELECT clauses; a bare and a block string interval reject.
		rejectsExpr("interval 'pk'");
		rejectsProgram("{ interval 'ln' }");
	});

	it.each<[string, Expr]>([
		["interval + interval '5 day' month", arith("+", f("interval"), interval("Month", c("5 day")))],
		// `INTERVAL (-(INTERVAL '5 day')) MONTH`: ColumnExprInterval comes before the Field.
		[
			"interval - interval '5 day' month",
			interval("Month", arith("-", c(0), interval("Day", c(5)))),
		],
		["interval * interval '2 hour' day", arith("*", f("interval"), interval("Day", c("2 hour")))],
		["x + interval '5 day' month", arith("+", f("x"), interval("Month", c("5 day")))],
		["1 + interval '5 day' month", arith("+", c(1), interval("Month", c("5 day")))],
	])("interval_value_pending_flag_does_not_leak: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	// The outer unit is found past the inner interval's postfix operators.
	it.each<[string, Expr]>([
		["interval interval 0 week week", interval("Week", interval("Week", c(0)))],
		["interval interval 0 hour () hour", interval("Hour", exprCall(interval("Hour", c(0)), []))],
	])("nested_interval_value_skips_postfix_run_for_unit: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	// One trailing unit is the outer's (the inner string is self-contained);
	// two make the string the inner's value. Its window FILTER cases are left out.
	it.each<[string, Expr]>([
		["interval interval '' day month", interval("Month", interval("Day", c("")))],
		["interval interval '5 day' hour month", interval("Month", interval("Hour", c("5 day")))],
		["interval interval '5 day' month", interval("Month", interval("Day", c(5)))],
	])("nested_string_interval_dispatches_on_trailing_unit_count: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	it("nested_string_interval_dispatches_on_trailing_unit_count: rejects", () => {
		rejectsExpr("interval interval 'bm ' day");
	});

	// A parenthesised group is one operand; an `and` after BETWEEN wraps it.
	// The C++ visitor folds a parenthesised And into the outer one.
	it.each<[string, Expr]>([
		["1 between a and (b and c)", between(c(1), f("a"), and(f("b"), f("c")))],
		["1 between a and ((b) and (c))", between(c(1), f("a"), and(f("b"), f("c")))],
		["1 between a and (b and c and d)", between(c(1), f("a"), and(f("b"), f("c"), f("d")))],
		["1 between x and y and (b and c)", and(between(c(1), f("x"), f("y")), f("b"), f("c"))],
		["1 between a and (b or c)", between(c(1), f("a"), or(f("b"), f("c")))],
		["1 between (a and b) and c", between(c(1), and(f("a"), f("b")), f("c"))],
		["1 between a and (b and c) or d", or(between(c(1), f("a"), and(f("b"), f("c"))), f("d"))],
	])("between_parenthesized_group_high: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	// `return ()` is the call `return()`; `return (expr)` returns.
	it.each<[string, Program]>([
		["return ()", prog(stmt(call("return", [])))],
		["return ( )", prog(stmt(call("return", [])))],
		["return () + 1", prog(stmt(arith("+", call("return", []), c(1))))],
		["x := return ()", prog(assign(f("x"), call("return", [])))],
		["return () ()", prog(stmt(call("return", [], [])))],
		["return (1)", prog(ret(c(1)))],
		["return (1, 2)", prog(ret(tuple(c(1), c(2))))],
		["return []", prog(ret(array()))],
		["return {}", prog(ret(dict()))],
		["return", prog(ret())],
	])("return_empty_parens_is_a_call: %s", (src, expected) => {
		expect(program(src)).toEqual(expected);
	});

	// `q(…)` is ColumnTypeExprEnum only where every entry is `string = numberLiteral`.
	it.each<[string, Expr]>([
		["cast(1 as q('a' = ''))", typeCast(c(1), "q('a'='')")],
		["cast(1 as q('a' = 'b'))", typeCast(c(1), "q('a'='b')")],
		["cast(1 as q('a' = x))", typeCast(c(1), "q('a'=x)")],
		["cast(1 as q('a' = 1 + 2))", typeCast(c(1), "q('a'=1+2)")],
		["cast(1 as q('a' == 1))", typeCast(c(1), "q('a'==1)")],
		["cast(1 as q('a' = 1, 'b' = ''))", typeCast(c(1), "q('a'=1, 'b'='')")],
		["try_cast(1 as q('a' = ''))", tryCast(c(1), "q('a'='')")],
		["cast(1 as q(w('k' = '')))", typeCast(c(1), "q(w('k'=''))")],
		["cast(1 as q(w('k' = x)))", typeCast(c(1), "q(w('k'=x))")],
		["cast(1 as Decimal(10, 2))", typeCast(c(1), "decimal(10, 2)")],
		["cast(1 as FixedString(5))", typeCast(c(1), "fixedstring(5)")],
		["cast(1 as Array(Int))", typeCast(c(1), "array(int)")],
		["cast(1 as Tuple(UInt8, String))", typeCast(c(1), "tuple(uint8, string)")],
		["cast(1 as Array(Tuple(UInt8, String)))", typeCast(c(1), "array(tuple(uint8, string))")],
	])("cast_type_enum_vs_param_fallback: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});

	it.each([
		...["1", "-1", "1.5", "1.5e3", "2447.9157e+17", "inf", "nan", "0x1f", ".5"].map(
			(value) => `cast(1 as q('a' = ${value}))`,
		),
		...["1", "inf", "nan", "0x1f"].flatMap((value) => [
			`cast(1 as q(w('k' = ${value})))`,
			`cast(1 as q(w('a' = 1, 'b' = ${value})))`,
		]),
	])("cast_type_enum_vs_param_fallback: rejects %s", (src) => {
		rejectsExpr(src);
	});

	// An `f'…'` key makes an enum value too.
	it.each([
		"cast(0 as a(f''=0))",
		"cast(0 as a(f'x'=1))",
		"cast(0 as a(f'{1}'=2))",
		"cast(0 as a('k'=1, f''=2))",
		"try_cast(0 as a(f''=0))",
	])("cast_type_enum_template_string_key_rejected: rejects %s", (src) => {
		rejectsExpr(src);
	});

	it.each<[string, Expr]>([
		["cast(0 as a(b))", typeCast(c(0), "a(b)")],
		["cast(0 as a(f''))", typeCast(c(0), "a(f'')")],
	])("cast_type_enum_template_string_key_rejected: %s", (src, expected) => {
		expect(expr(src)).toEqual(expected);
	});
});

// `parse_string_literal_text`'s inputs that are one literal in the grammar.
// Left out: `{…}` quoting, quote runs and escapes no literal admits
// (`'a'''b'`, `` `a\`sd` ``, `\x` without hex digits, `\y`, `\o`, `\s`).
describe("parse_string (_test_parse_string.py)", () => {
	it("quote_types", () => {
		expect(expr("`asd`")).toEqual(f("asd"));
		expect(expr("'asd'")).toEqual(c("asd"));
		expect(expr('"asd"')).toEqual(f("asd"));
	});

	it("escaped_quotes", () => {
		expect(expr("`a``sd`")).toEqual(f("a`sd"));
		expect(expr("'a''sd'")).toEqual(c("a'sd"));
		expect(expr('"a""sd"')).toEqual(f('a"sd'));
	});

	it("quote_run_collapse", () => {
		expect(expr("''''''")).toEqual(c("''"));
	});

	it("escaped_quotes_slash", () => {
		expect(expr("'a\\'sd'")).toEqual(c("a'sd"));
		expect(expr('"a\\"sd"')).toEqual(f('a"sd'));
	});

	it.each<[string, string]>([
		["`a\nsd`", "a\nsd"],
		["`a\\bsd`", "a\bsd"],
		["`a\\fsd`", "a\fsd"],
		["`a\\rsd`", "a\rsd"],
		["`a\\nsd`", "a\nsd"],
		["`a\\tsd`", "a\tsd"],
		["`a\\asd`", "a\u0007sd"],
		["`a\\vsd`", "a\u000bsd"],
		["`a\\\\sd`", "a\\sd"],
		["`a\\0sd`", "asd"],
	])("slash_escape: %s", (src, expected) => {
		expect(expr(src)).toEqual(f(expected));
	});

	it("slash_escape_slash_multiple", () => {
		expect(expr("`a\\\\nsd`")).toEqual(f("a\\nsd"));
		expect(expr("`a\\\\n\\\\tsd`")).toEqual(f("a\\n\\tsd"));
	});

	it("raises_on_mismatched_quotes", () => {
		rejectsExpr("`asd'");
	});
});

describe("plovent", () => {
	it("refuses what HogQL reads as COLUMNS(…), which Hog cannot compile", () => {
		for (const source of [
			"columns('a')",
			"COLUMNS(a, b)",
			"columns(*)",
			"columns(t.*)",
			"columns(* exclude (a))",
		]) {
			expect(() => parseExpr(source), source).toThrow("COLUMNS(…) is not supported in Hog");
		}
		expect(() => parseProgram("return columns('a')")).toThrow("COLUMNS(…) is not supported in Hog");
		expect(() => parseStringTemplate("{columns('a')}")).toThrow(
			"COLUMNS(…) is not supported in Hog",
		);
	});

	it("keeps a call to `columns` that is no COLUMNS expression", () => {
		expect(clearLocations(parseExpr("columns()"))).toEqual({
			node: "Call",
			name: "columns",
			args: [],
		});
		expect(parseExpr("columns(distinct x)")).toMatchObject({
			node: "Call",
			name: "columns",
			distinct: true,
		});
		expect(clearLocations(parseExpr("columns"))).toEqual({ node: "Field", chain: ["columns"] });
	});

	it("refuses nesting deeper than the stack holds", () => {
		expect(() => parseProgram("{".repeat(5000) + "}".repeat(5000))).toThrow("too deeply nested");
	});
});
