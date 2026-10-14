/**
 * PostHog's compiler tests (`posthog/hogql/compiler/test/test_bytecode.py`
 * at `6e7cc9f`), ported. Left out: `test_bytecode_sql` and
 * `test_bytecode_hogqlx`, which compile HogQL syntax trees (a mode this
 * compiler does not have), and `test_bytecode_objects`, skipped upstream.
 */

import { describe, expect, it } from "vitest";
import { exec } from "../vm/execute.ts";
import { Operation as op } from "../vm/operation.ts";
import {
	createBytecode,
	HOGQL_BYTECODE_VERSION,
	HogCompileError,
	HogContext,
	HogSyntaxError,
	parseProgram,
	toBytecode,
} from "./index.ts";

const _H = "_H";
const V = HOGQL_BYTECODE_VERSION;

/** PostHog's `execute_hog`: a one-line program is a returned expression. */
function executeHog(source: string): unknown {
	let code = source.trim();
	if (!code.includes("\n")) {
		if (!code.startsWith("return") && !code.includes(":=")) code = `return ${code}`;
		if (!code.endsWith(";")) code = `${code};`;
	}
	const bytecode = createBytecode(parseProgram(code), { context: new HogContext() }).bytecode;
	return exec(bytecode, { timeout: 10_000 }).result;
}

describe("bytecode", () => {
	it("creates bytecode for expressions", () => {
		expect(toBytecode("1 + 2")).toEqual([_H, V, op.INTEGER, 2, op.INTEGER, 1, op.PLUS]);
		expect(toBytecode("1 and 2")).toEqual([_H, V, op.INTEGER, 1, op.INTEGER, 2, op.AND, 2]);
		expect(toBytecode("1 or 2")).toEqual([_H, V, op.INTEGER, 1, op.INTEGER, 2, op.OR, 2]);
		expect(toBytecode("1 or (2 and 1) or 2")).toEqual([
			_H,
			V,
			op.INTEGER,
			1,
			op.INTEGER,
			2,
			op.INTEGER,
			1,
			op.AND,
			2,
			op.INTEGER,
			2,
			op.OR,
			3,
		]);
		expect(toBytecode("(1 or 2) and (1 or 2)")).toEqual([
			_H,
			V,
			op.INTEGER,
			1,
			op.INTEGER,
			2,
			op.OR,
			2,
			op.INTEGER,
			1,
			op.INTEGER,
			2,
			op.OR,
			2,
			op.AND,
			2,
		]);
		expect(toBytecode("not true")).toEqual([_H, V, op.TRUE, op.NOT]);
		expect(toBytecode("true")).toEqual([_H, V, op.TRUE]);
		expect(toBytecode("false")).toEqual([_H, V, op.FALSE]);
		expect(toBytecode("null")).toEqual([_H, V, op.NULL]);
		expect(toBytecode("3.14")).toEqual([_H, V, op.FLOAT, 3.14]);
		expect(toBytecode("properties.bla")).toEqual([
			_H,
			V,
			op.STRING,
			"bla",
			op.STRING,
			"properties",
			op.GET_GLOBAL,
			2,
		]);
		expect(toBytecode("concat('arg', 'another')")).toEqual([
			_H,
			V,
			op.STRING,
			"arg",
			op.STRING,
			"another",
			op.CALL_GLOBAL,
			"concat",
			2,
		]);
		expect(toBytecode("ifNull(properties.email, false)")).toEqual([
			_H,
			V,
			op.STRING,
			"email",
			op.STRING,
			"properties",
			op.GET_GLOBAL,
			2,
			op.JUMP_IF_STACK_NOT_NULL,
			2,
			op.POP,
			op.FALSE,
		]);
		const binary: [string, number][] = [
			["1 = 2", op.EQ],
			["1 == 2", op.EQ],
			["1 != 2", op.NOT_EQ],
			["1 < 2", op.LT],
			["1 <= 2", op.LT_EQ],
			["1 > 2", op.GT],
			["1 >= 2", op.GT_EQ],
			["1 like 2", op.LIKE],
			["1 ilike 2", op.ILIKE],
			["1 not like 2", op.NOT_LIKE],
			["1 not ilike 2", op.NOT_ILIKE],
			["1 in 2", op.IN],
			["1 not in 2", op.NOT_IN],
		];
		for (const [source, operation] of binary) {
			expect(toBytecode(source), source).toEqual([_H, V, op.INTEGER, 2, op.INTEGER, 1, operation]);
		}
		const regex: [string, number][] = [
			["'string' ~ 'regex'", op.REGEX],
			["'string' =~ 'regex'", op.REGEX],
			["'string' !~ 'regex'", op.NOT_REGEX],
			["'string' ~* 'regex'", op.IREGEX],
			["'string' =~* 'regex'", op.IREGEX],
			["'string' !~* 'regex'", op.NOT_IREGEX],
		];
		for (const [source, operation] of regex) {
			expect(toBytecode(source), source).toEqual([
				_H,
				V,
				op.STRING,
				"regex",
				op.STRING,
				"string",
				operation,
			]);
		}
		for (const pattern of ["e.*", "^e.*", "x.*"]) {
			expect(toBytecode(`match('test', '${pattern}')`)).toEqual([
				_H,
				V,
				op.STRING,
				"test",
				op.STRING,
				pattern,
				op.CALL_GLOBAL,
				"match",
				2,
			]);
		}
		const between = (negated: boolean) => [
			_H,
			V,
			op.NULL,
			op.INTEGER,
			1,
			op.INTEGER,
			1,
			op.INTEGER,
			10,
			op.GET_LOCAL,
			2,
			op.NULL,
			op.NOT_EQ,
			op.GET_LOCAL,
			3,
			op.NULL,
			op.NOT_EQ,
			op.GET_LOCAL,
			1,
			op.NULL,
			op.NOT_EQ,
			op.AND,
			3,
			op.JUMP_IF_FALSE,
			14,
			op.GET_LOCAL,
			2,
			op.GET_LOCAL,
			1,
			negated ? op.LT : op.GT_EQ,
			op.GET_LOCAL,
			3,
			op.GET_LOCAL,
			1,
			negated ? op.GT : op.LT_EQ,
			negated ? op.OR : op.AND,
			2,
			op.JUMP,
			1,
			op.FALSE,
			op.SET_LOCAL,
			0,
			op.POP,
			op.POP,
			op.POP,
		];
		expect(toBytecode("1 between 1 and 10")).toEqual(between(false));
		expect(toBytecode("1 not between 1 and 10")).toEqual(between(true));
		expect(toBytecode("not('test')")).toEqual([_H, V, op.STRING, "test", op.NOT]);
		expect(toBytecode("not 'test'")).toEqual([_H, V, op.STRING, "test", op.NOT]);
		expect(toBytecode("or('test', 'test2')")).toEqual([
			_H,
			V,
			op.STRING,
			"test",
			op.STRING,
			"test2",
			op.OR,
			2,
		]);
		expect(toBytecode("and('test', 'test2')")).toEqual([
			_H,
			V,
			op.STRING,
			"test",
			op.STRING,
			"test2",
			op.AND,
			2,
		]);
	});

	it("refuses cohorts and assigning to globals", () => {
		expect(() => toBytecode("1 in cohort 2")).toThrow("Can't use cohorts in real-time filters.");
		expect(() => executeHog("globalVar := 1;")).toThrow(HogCompileError);
		expect(() => executeHog("globalVar := 1;")).toThrow(
			'Variable "globalVar" not declared in this scope. Can not assign to globals.',
		);
		expect(() => executeHog("globalVar.properties.bla := 1;")).toThrow(
			'Variable "globalVar" not declared in this scope. Can not assign to globals.',
		);
	});

	it.each([
		["past the top of the stack", "let output := lower(output)\nreturn output"],
		["within the stack", "let output := concat('PREFIX:', output)\nreturn output"],
	])("refuses a variable used in its own declaration: %s", (_name, source) => {
		expect(() => createBytecode(parseProgram(source))).toThrow(
			"Variable `output` cannot be used inside its own declaration. Rename the new variable.",
		);
	});

	it("lets a lambda refer to itself", () => {
		expect(executeHog("let f := (n) -> n <= 1 ? 1 : n * f(n - 1)\nreturn f(5)")).toBe(120);
	});

	it("refuses a bare throw", () => {
		expect(() => executeHog("throw")).toThrow(HogSyntaxError);
		expect(() => createBytecode(parseProgram("throw Error('boom')"))).not.toThrow();
	});

	it("executes", () => {
		expect(executeHog("1 + 2")).toBe(3);
		expect(
			executeHog(`
            fun fibonacci(number) {
                if (number < 2) {
                    return number;
                } else {
                    return fibonacci(number - 1) + fibonacci(number - 2);
                }
            }
            return fibonacci(6);
        `),
		).toBe(8);
	});

	it("keeps a REPL's locals on the stack", () => {
		expect(createBytecode(parseProgram("let a:=1"), { inRepl: false }).bytecode).toEqual([
			_H,
			V,
			op.INTEGER,
			1,
			op.POP,
		]);
		expect(createBytecode(parseProgram("let a:=1"), { inRepl: true }).bytecode).toEqual([
			_H,
			V,
			op.INTEGER,
			1,
		]);
	});
});
