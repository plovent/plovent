/**
 * A NUL found in what a request sends, and refused: where it was, as `attr`
 * says it, in a body; and the engine that is asked no SQL holding one. The
 * routes that refuse by them are `api.test.ts`'s.
 */

import { describe, expect, it } from "vitest";
import type { QueryEngine, QueryPlan } from "@plovent/query";
import { ApiError } from "./errors.ts";
import { nulFreeEngine, nulIn, refuseNul } from "./nul.ts";

const NUL = "\u0000";

/** What a call threw, as the API would answer it. */
function refusal(call: () => void): { status: number; body: ApiError["body"] } | null {
	try {
		call();
		return null;
	} catch (error) {
		if (!(error instanceof ApiError)) throw error;
		return { status: error.status, body: error.body };
	}
}

describe("a NUL in a JSON value", () => {
	it("is found wherever a string holds one, and said by its path", () => {
		const cases: Array<[unknown, string]> = [
			[`a${NUL}b`, ""],
			[{ event: `sign${NUL}up` }, ".event"],
			[{ filters: [{ key: "plan", value: ["free", `pr${NUL}o`] }] }, ".filters[0].value[1]"],
			[{ series: [{ event: "a" }, { filters: [{ key: NUL }] }] }, ".series[1].filters[0].key"],
			[[{ a: 1 }, { b: NUL }], "[1].b"],
			// A name that is no plain one is quoted, as a path writes it.
			[{ properties: { "$set once": NUL } }, '.properties["$set once"]'],
		];
		for (const [value, at] of cases) expect(nulIn(value)).toEqual({ at, name: false });
	});

	it("is found in a field's name, said by what holds the field", () => {
		expect(nulIn({ [`we${NUL}ird`]: 1 })).toEqual({ at: "", name: true });
		expect(nulIn({ filters: [{ [NUL]: "x" }] })).toEqual({ at: ".filters[0]", name: true });
	});

	it("is the first there is, as the value reads", () => {
		expect(nulIn({ a: [NUL, NUL], b: NUL })).toEqual({ at: ".a[0]", name: false });
		expect(nulIn({ a: { b: "fine", c: NUL }, d: NUL })).toEqual({ at: ".a.c", name: false });
	});

	it("is not found where there is none: other control characters, the text `\\u0000`, numbers, nulls", () => {
		for (const value of [
			null,
			0,
			true,
			"",
			"a\u0001b\u007f\n\t",
			"\\u0000",
			"%00",
			{ a: [1, null, { b: "c" }], d: {} },
			[],
		]) {
			expect(nulIn(value), JSON.stringify(value)).toBeNull();
		}
	});

	it("is found at any depth, without the stack a body's nesting would take", () => {
		let deep: unknown = NUL;
		for (let i = 0; i < 100_000; i++) deep = [deep];
		expect(nulIn(deep)?.name).toBe(false);
		let clean: unknown = "fine";
		for (let i = 0; i < 100_000; i++) clean = { a: clean };
		expect(nulIn(clean)).toBeNull();
	});
});

describe("refusing a body that holds one", () => {
	it("answers as a malformed body is answered, 400 and a validation error, with where it was", () => {
		expect(refusal(() => refuseNul({ filters: [{ value: `x${NUL}` }] }))).toEqual({
			status: 400,
			body: {
				type: "validation_error",
				code: "invalid_value",
				detail:
					"`filters[0].value` holds a NUL character (U+0000), which nothing sent here may hold",
				attr: "filters[0].value",
			},
		});
	});

	it("names no field for a body that is itself the string, or a name at its top", () => {
		expect(refusal(() => refuseNul(NUL))?.body).toEqual({
			type: "validation_error",
			code: "invalid_value",
			detail: "the body holds a NUL character (U+0000), which nothing sent here may hold",
		});
		expect(refusal(() => refuseNul({ [NUL]: 1 }))?.body).toEqual({
			type: "validation_error",
			code: "invalid_value",
			detail:
				"a field's name in the body holds a NUL character (U+0000), which nothing sent here may hold",
		});
		expect(refusal(() => refuseNul({ series: [{ [NUL]: 1 }] }))?.body).toMatchObject({
			attr: "series[0]",
			detail:
				"a field's name in `series[0]` holds a NUL character (U+0000), which nothing sent here may hold",
		});
	});

	it("never says the value back", () => {
		const said = JSON.stringify(refusal(() => refuseNul({ secret: `hunter2${NUL}` }))?.body);
		expect(said).not.toContain("hunter2");
		expect(said).not.toContain(NUL);
		expect(said).not.toContain("\\u0000");
	});

	it("lets every other body be", () => {
		expect(refusal(() => refuseNul({ event: "$pageview", n: 1, list: ["a"] }))).toBeNull();
		expect(refusal(() => refuseNul(undefined))).toBeNull();
	});
});

describe("the engine, asked nothing that holds one", () => {
	// What a body's check cannot see: a GET's parameter, a path's id, a value a cursor
	// carries. Whatever SQL they become leaves by the engine, and none with a NUL does.
	const plan = (sql: string): QueryPlan => ({ sql, reads: [], tables: [], source: "raw" });
	const asked: string[] = [];
	const rows = async function* () {
		yield { n: 1 };
	};
	const inner: QueryEngine = {
		run: async (given) => {
			asked.push(`run ${given.sql}`);
			return { rows: [{ n: 1 }] };
		},
		stream: async (given) => {
			asked.push(`stream ${given.sql}`);
			return { rows: rows(), tail: () => ({}) };
		},
		streamText: async (given) => {
			asked.push(`text ${given.sql}`);
			return { rows: (async function* () {})(), tail: () => ({}) };
		},
	};

	it("refuses SQL holding a NUL before the engine is asked, by each way it is asked", async () => {
		asked.length = 0;
		const engine = nulFreeEngine(inner);
		const sql = `SELECT count(*) FROM events WHERE event = 'sign${NUL}up'`;
		for (const ask of [
			() => engine.run(plan(sql)),
			() => engine.stream?.(plan(sql)),
			() => engine.streamText?.(plan(sql)),
		]) {
			const refused = await Promise.resolve(ask()).then(
				() => null,
				(error: unknown) => error,
			);
			expect(refused).toBeInstanceOf(ApiError);
			expect((refused as ApiError).status).toBe(400);
			expect((refused as ApiError).body).toEqual({
				type: "validation_error",
				code: "invalid_value",
				detail:
					"a name or a value this question reads by holds a NUL character (U+0000), in the request's URL or in what it names: Basin SQL is asked nothing that holds one",
			});
		}
		expect(asked).toEqual([]);
	});

	it("asks every other plan as it is, by the engine's own ways and no others", async () => {
		asked.length = 0;
		const engine = nulFreeEngine(inner);
		expect((await engine.run(plan("SELECT 1"))).rows).toEqual([{ n: 1 }]);
		await engine.stream?.(plan("SELECT 2"));
		await engine.streamText?.(plan("SELECT 3"));
		expect(asked).toEqual(["run SELECT 1", "stream SELECT 2", "text SELECT 3"]);
		// An engine that only runs is given no stream it has not.
		const plain = nulFreeEngine({ run: inner.run });
		expect(plain.stream).toBeUndefined();
		expect(plain.streamText).toBeUndefined();
		// The text `\\u0000`, as a regular expression may write a NUL, is no NUL.
		await engine.run(plan("SELECT regexp_like(x, '\\u0000')"));
		expect(asked.at(-1)).toContain("regexp_like");
	});
});
