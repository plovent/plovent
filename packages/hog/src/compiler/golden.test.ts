/**
 * PostHog's golden Hog programs (`common/hogvm/__tests__` at `6e7cc9f`),
 * compiled here: each must come out exactly as PostHog's compiler wrote it
 * (`.hoge`). Bytecode compares by value, so a float opcode's operand `1.0`
 * matches `1`; the opcode before it is what tells the two apart.
 */

import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createBytecode, parseProgram } from "./index.ts";

const dir = new URL("../fixtures/golden/", import.meta.url).pathname;
// These two build HogQL syntax trees (`sql(…)`, `(select …)`, HogQLX tags),
// which only HogQL queries use: the compiler leaves that mode out.
const SQL_MODE = new Set(["hogqlx", "sql"]);
const programs = readdirSync(dir)
	.filter((name) => name.endsWith(".hog"))
	.map((name) => name.slice(0, -".hog".length))
	.filter((name) => !SQL_MODE.has(name))
	.sort();

describe("compiling PostHog's golden programs", () => {
	it("covers 36 of the 38", () => {
		expect(programs).toHaveLength(36);
	});

	for (const name of programs) {
		it(name, () => {
			const source = readFileSync(`${dir}${name}.hog`, "utf8");
			const expected = JSON.parse(readFileSync(`${dir}${name}.hoge`, "utf8"));
			expect(createBytecode(parseProgram(source)).bytecode).toEqual(expected);
		});
	}
});
