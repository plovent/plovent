/**
 * A Durable Object's SQL limits, and the helpers that keep a statement
 * within them: a list bound in parts beside a statement's other values, a
 * row's size as SQLite records it, and a search that fits SQLite's 50-byte
 * LIKE pattern or is found as written.
 */

import { describe, expect, it } from "vitest";
import {
	containsText,
	inParts,
	rowBytes,
	rowOverflow,
	rowOverflowDetail,
	SQL_LIMITS,
	utf8Bytes,
} from "./sql-limits.ts";

describe("a list in parts", () => {
	const ids = Array.from({ length: 250 }, (_, i) => i);

	it("binds at most 100 values a statement, and every value once, in order", () => {
		const parts = inParts(ids);
		expect(parts.map((part) => part.length)).toEqual([100, 100, 50]);
		expect(parts.flat()).toEqual(ids);
	});

	it("counts a statement's other values against its 100", () => {
		expect(inParts(ids, 2).map((part) => part.length)).toEqual([98, 98, 54]);
		expect(inParts(ids, 99).every((part) => part.length === 1)).toBe(true);
		expect(inParts([], 3)).toEqual([]);
	});

	it("refuses a statement whose other values leave no room", () => {
		expect(() => inParts(ids, SQL_LIMITS.parameters)).toThrow(/no room for a list/);
	});
});

describe("sizes", () => {
	it("count text in UTF-8, a pair of surrogates as four bytes and a lone one as three", () => {
		expect(utf8Bytes("abc")).toBe(3);
		expect(utf8Bytes("é")).toBe(2);
		expect(utf8Bytes("€")).toBe(3);
		expect(utf8Bytes("😀")).toBe(4);
		expect(utf8Bytes("\ud800x")).toBe(4);
		expect(utf8Bytes("x".repeat(1000))).toBe(1000);
	});

	it("bound a row from above: its text, its numbers at eight bytes, and a header", () => {
		expect(rowBytes()).toBe(9);
		expect(rowBytes("€€", 7, null)).toBe(9 + 9 + 6 + 9 + 8 + 9);
		expect(rowBytes(new Uint8Array(10))).toBe(9 + 9 + 10);
		expect(rowBytes("x".repeat(SQL_LIMITS.rowBytes))).toBeGreaterThan(SQL_LIMITS.rowBytes);
	});
});

describe("a row past what one row holds", () => {
	// A row of an id and a document: 9 of header, then each value's 9 and its bytes.
	const fits = (doc: string) => 9 + 9 + 8 + 9 + doc.length;

	it("fits to the byte, its room counted", () => {
		const doc = "x".repeat(SQL_LIMITS.rowBytes - fits(""));
		expect(rowOverflow([1, doc], { doc })).toBeNull();
		expect(rowOverflow([1, `${doc}x`], { doc: `${doc}x` })).toEqual({
			bytes: SQL_LIMITS.rowBytes + 1,
			field: "doc",
			fieldBytes: doc.length + 1,
		});
		expect(rowOverflow([1, doc], { doc }, 1)?.bytes).toBe(SQL_LIMITS.rowBytes + 1);
		expect(rowOverflow([1, doc.slice(1)], { doc }, 1)).toBeNull();
	});

	it("names the field that holds the most of it, a string's in UTF-8 and anything else's as JSON", () => {
		const fields = {
			name: "é".repeat(700_000),
			questions: ["x".repeat(1_300_000)],
			none: undefined,
		};
		const overflow = rowOverflow([JSON.stringify(fields)], fields);
		expect(overflow?.field).toBe("name");
		expect(overflow?.fieldBytes).toBe(1_400_000);
		expect(rowOverflow([JSON.stringify(fields)], { ...fields, name: "short" })).toMatchObject({
			field: "questions",
			fieldBytes: 1_300_004,
		});
		expect(
			rowOverflowDetail("A survey", {
				bytes: 2_100_000,
				field: "questions",
				fieldBytes: 1_300_004,
			}),
		).toBe(
			"A survey holds at most 2000000 bytes, what one row of its Durable Object holds; this one would hold 2100000, 1300004 of them in `questions`.",
		);
	});
});

describe("a search", () => {
	it("is a LIKE pattern while %search% fits SQLite's 50 bytes", () => {
		const fits = "x".repeat(48);
		expect(containsText("message", fits)).toEqual({
			sql: "lower(message) LIKE lower(?)",
			value: `%${fits}%`,
		});
	});

	it("is found as written past them, the pattern counted in bytes", () => {
		const long = "x".repeat(49);
		expect(containsText("message", long)).toEqual({
			sql: "instr(lower(message), lower(?)) > 0",
			value: long,
		});
		// Sixteen euro signs are 48 bytes, and the pattern 50; seventeen are over.
		expect(containsText("m", "€".repeat(16)).sql).toContain("LIKE");
		expect(containsText("m", "€".repeat(17)).sql).toContain("instr");
	});
});
