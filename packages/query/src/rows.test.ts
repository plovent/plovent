/**
 * Reading an R2 SQL answer as it arrives: whatever pieces the network splits
 * it into — inside a string, an escape, a number, a character — the rows come
 * out whole, in order, and the answer's metrics after them.
 */

import { describe, expect, it } from "vitest";
import { RowReader } from "./rows.ts";

const ROWS = [
	{
		event_id: "a",
		timestamp: "2026-09-25T12:00:00.000000Z",
		properties: '{"$browser":"Chrome","n":[1,{"x":"}"}]}',
	},
	{ event_id: 'b"q', timestamp: null, properties: "ümlaut \\u00e9 ☃ 𝄞 {[" },
	{ event_id: "c", nested: { a: [1, 2, { b: "]" }] }, n: -12.5e3, t: true },
];

function answer(rows: unknown[] = ROWS): string {
	return JSON.stringify({
		result: {
			request_id: "dqe-1",
			schema: [{ name: "rows", descriptor: { type: { name: "string" } } }],
			rows,
			metrics: { r2_requests_count: 3, files_scanned: 2, bytes_scanned: 12_345, cache_hits: 1 },
		},
		success: true,
		errors: [],
		messages: [],
	});
}

function read(pieces: string[]) {
	const reader = new RowReader();
	const rows = pieces.flatMap((piece) => reader.feed(piece));
	return { rows, end: reader.end() };
}

describe("RowReader", () => {
	it("reads a whole answer at once", () => {
		expect(read([answer()])).toEqual({
			rows: ROWS,
			end: { complete: true, scanned_bytes: 12_345, files_scanned: 2 },
		});
	});

	it("reads it a character at a time, and in every split in two", () => {
		const text = answer();
		expect(read([...text]).rows).toEqual(ROWS);
		for (let at = 0; at <= text.length; at++) {
			const { rows, end } = read([text.slice(0, at), text.slice(at)]);
			expect(rows, `split at ${at}`).toEqual(ROWS);
			expect(end.complete, `split at ${at}`).toBe(true);
		}
	});

	it("reads pieces of random sizes, row by row as each completes", () => {
		let seed = 7;
		const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
		const many = Array.from({ length: 500 }, (_, i) => ({
			i,
			text: `row ${i} "quoted" {braced} [x]`,
		}));
		const text = answer(many);
		for (let trial = 0; trial < 20; trial++) {
			const pieces: string[] = [];
			for (let at = 0; at < text.length;) {
				const size = 1 + Math.floor(random() * 300);
				pieces.push(text.slice(at, at + size));
				at += size;
			}
			expect(read(pieces).rows).toEqual(many);
		}
	});

	it("says the answer's columns once its rows start, split however it arrives", () => {
		const text = JSON.stringify({
			result: {
				request_id: "dqe-2",
				schema: [
					{ name: 'a "b" [c]', descriptor: { type: { name: "string" }, nullable: true } },
					{
						name: "t",
						descriptor: { type: { name: "timestamp", time_unit: "microsecond" }, nullable: false },
					},
				],
				rows: [],
				metrics: { bytes_scanned: 1 },
			},
			success: true,
		});
		for (let cut = 0; cut <= text.length; cut += 7) {
			const reader = new RowReader();
			reader.feed(text.slice(0, cut));
			reader.feed(text.slice(cut));
			expect(reader.columns).toEqual([
				{ name: 'a "b" [c]', type: "string" },
				{ name: "t", type: "timestamp" },
			]);
		}
		expect(new RowReader().columns).toBeNull();
	});

	it("reads an answer with no rows, and says when one ended before its rows did", () => {
		expect(read([answer([])])).toEqual({
			rows: [],
			end: { complete: true, scanned_bytes: 12_345, files_scanned: 2 },
		});
		const cut = answer().slice(0, 200);
		expect(read([cut]).end.complete).toBe(false);
	});
});
