/**
 * Properties as the tables store them (`storedJson`): members with flat values
 * first, each group in its own order, every key and value what it was.
 */

import { describe, expect, it } from "vitest";
import { storedJson } from "./stored-json.ts";

const keysOf = (text: string) => Object.keys(JSON.parse(text) as Record<string, unknown>);

describe("storedJson", () => {
	it("writes what JSON.stringify writes where nothing nested comes before a flat value", () => {
		for (const object of [
			{},
			{ a: 1, b: "x", c: [1, "2", null], d: true, e: null },
			{ a: 1, set: { email: "e" } },
			{ a: 1, list: [{ x: 1 }], set: { b: 2 } },
		]) {
			expect(storedJson(object)).toBe(JSON.stringify(object));
		}
	});

	it("puts members with flat values first, then the nested ones, each in its own order", () => {
		const text = storedJson({
			$exception_list: [{ type: "Error", frames: [{ line: 1 }] }],
			$os: "Mac OS X",
			$set: { email: "a@b.c" },
			$exception_types: ["Error"],
			nested: [[1, 2]],
			$exception_fingerprint: "fp",
			n: null,
		});
		expect(keysOf(text)).toEqual([
			"$os",
			"$exception_types",
			"$exception_fingerprint",
			"n",
			"$exception_list",
			"$set",
			"nested",
		]);
	});

	it("keeps every key and value: a reader sees the same object", () => {
		const object = {
			list: [{ a: 1 }],
			'quote"key': 'a "value"',
			"back\\slash": "c:\\",
			ünïcødé: "日本語 😀",
			control: "a\u0001b\nc",
			empty: "",
			"": "an empty key",
			deep: { a: { b: { c: [1, { d: 2 }] } } },
			num: -1.5e-7,
			big: 2 ** 53,
			__proto__: "a property, not a prototype",
		};
		const own = Object.fromEntries(Object.entries(object));
		Object.defineProperty(own, "__proto__", {
			value: "a property, not a prototype",
			enumerable: true,
			writable: true,
			configurable: true,
		});
		const text = storedJson(own);
		expect(text).not.toBe(JSON.stringify(own));
		expect(JSON.parse(text)).toEqual(JSON.parse(JSON.stringify(own)));
		expect(keysOf(text).sort()).toEqual(Object.keys(own).sort());
	});

	it("leaves out what JSON.stringify leaves out, and orders an integer key as it does", () => {
		const text = storedJson({
			nested: { a: 1 },
			gone: undefined,
			fn: () => 1,
			"10": "ten",
			"2": "two",
			kept: 1,
		});
		expect(text).toBe('{"2":"two","10":"ten","kept":1,"nested":{"a":1}}');
	});

	it("writes a date, which has toJSON, as JSON.stringify does, after the flat members", () => {
		const at = new Date("2026-10-16T00:00:00Z");
		expect(JSON.parse(storedJson({ when: at, nested: {}, after: 1 }))).toEqual({
			when: "2026-10-16T00:00:00.000Z",
			nested: {},
			after: 1,
		});
	});
});
