/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser/src/__tests__/extensions/replay/sessionrecording-utils.test.ts.
 *
 * Changed for plovent: the `filterLargeDataURLs` cases are not ported, as
 * `ensureMaxMessageSize` is not; `largeString`, from upstream's test data,
 * is any string past the 2,000 characters a console line keeps.
 */

import type { eventWithTime } from "../../src/replay/rrweb-types.ts";
import {
	CONSOLE_LOG_PLUGIN_NAME,
	circularReferenceReplacer,
	estimateCompressedEventSize,
	estimateSize,
	FULL_SNAPSHOT_EVENT_TYPE,
	PLUGIN_EVENT_TYPE,
	SEVEN_MEGABYTES,
	splitBuffer,
	truncateLargeConsoleLogs,
	UNSTRINGIFIABLE_EVENT_SIZE,
} from "../../src/replay/sessionrecording-utils.ts";

const largeString = "a".repeat(5000);

describe(`SessionRecording utility functions`, () => {
	describe(`truncateLargeConsoleLogs`, () => {
		it(`should handle null data objects`, () => {
			expect(truncateLargeConsoleLogs(null as unknown as eventWithTime)).toBe(null);
		});

		it(`should not touch non plugin objects`, () => {
			expect(
				truncateLargeConsoleLogs({
					type: FULL_SNAPSHOT_EVENT_TYPE,
					data: {
						plugin: CONSOLE_LOG_PLUGIN_NAME,
						payload: {
							payload: largeString,
						},
					},
				} as unknown as eventWithTime),
			).toEqual({
				type: FULL_SNAPSHOT_EVENT_TYPE,
				data: {
					plugin: CONSOLE_LOG_PLUGIN_NAME,
					payload: {
						payload: largeString,
					},
				},
			});
		});

		it(`should not touch objects from a different plugin`, () => {
			expect(
				truncateLargeConsoleLogs({
					type: PLUGIN_EVENT_TYPE,
					data: {
						plugin: "some other plugin",
						payload: {
							payload: largeString,
						},
					},
				} as eventWithTime),
			).toEqual({
				type: PLUGIN_EVENT_TYPE,
				data: {
					plugin: "some other plugin",
					payload: {
						payload: largeString,
					},
				},
			});
		});

		it(`should truncate large strings from logs`, () => {
			expect(
				truncateLargeConsoleLogs({
					type: PLUGIN_EVENT_TYPE,
					data: {
						plugin: CONSOLE_LOG_PLUGIN_NAME,
						payload: {
							payload: ["a", largeString],
						},
					},
				} as eventWithTime),
			).toEqual({
				type: PLUGIN_EVENT_TYPE,
				data: {
					plugin: CONSOLE_LOG_PLUGIN_NAME,
					payload: {
						payload: ["a", largeString.slice(0, 2000) + "...[truncated]"],
					},
				},
			});
		});

		it(`should truncate large arrays of strings`, () => {
			expect(
				truncateLargeConsoleLogs({
					type: PLUGIN_EVENT_TYPE,
					data: {
						plugin: CONSOLE_LOG_PLUGIN_NAME,
						payload: {
							payload: Array(100).fill("a"),
						},
					},
				} as eventWithTime),
			).toEqual({
				type: PLUGIN_EVENT_TYPE,
				data: {
					plugin: CONSOLE_LOG_PLUGIN_NAME,
					payload: {
						payload: [...Array(10).fill("a"), "...[truncated]"],
					},
				},
			});
		});

		it(`should handle and not touch null or undefined elements`, () => {
			expect(
				truncateLargeConsoleLogs({
					type: PLUGIN_EVENT_TYPE,
					data: {
						plugin: CONSOLE_LOG_PLUGIN_NAME,
						payload: {
							payload: [undefined, null],
						},
					},
				} as eventWithTime),
			).toEqual({
				type: PLUGIN_EVENT_TYPE,
				data: {
					plugin: CONSOLE_LOG_PLUGIN_NAME,
					payload: {
						payload: [undefined, null],
					},
				},
			});
		});
	});

	describe("estimateSize", () => {
		it("should return the UTF-8 byte length of serialized data", () => {
			const data = { text: "€" };
			const serialized = JSON.stringify(data);

			expect(serialized).toBe('{"text":"€"}');
			expect(serialized.length).toBe(12);
			expect(estimateSize(data)).toBe(14);
		});

		it("reports a failure instead of throwing when the data is too large to stringify", () => {
			const stringifySpy = vi.spyOn(JSON, "stringify").mockImplementation(() => {
				throw new RangeError("Invalid string length");
			});

			try {
				expect(estimateSize({ text: "hello" })).toBe(UNSTRINGIFIABLE_EVENT_SIZE);
			} finally {
				stringifySpy.mockRestore();
			}
		});
	});

	describe("splitBuffer", () => {
		it("should return the same buffer if size is less than SEVEN_MEGABYTES", () => {
			const perEventSize = (5 * 1024 * 1024) / 100;
			const buffer = {
				size: 5 * 1024 * 1024,
				data: Array.from({ length: 100 }, () => 0),
				sizes: Array.from({ length: 100 }, () => perEventSize),
				sessionId: "session1",
				windowId: "window1",
			};

			const result = splitBuffer(buffer);
			expect(result).toEqual([buffer]);
		});

		it("should split the buffer into two halves if size is greater than or equal to SEVEN_MEGABYTES", () => {
			const data = Array.from({ length: 100 }, () => 0);
			const perEventSize = estimateSize(0);
			const sizes = Array.from({ length: 100 }, () => perEventSize);
			const totalSize = sizes.reduce((a: number, b: number) => a + b, 0);
			const buffer = {
				size: totalSize,
				data: data,
				sizes: sizes,
				sessionId: "session1",
				windowId: "window1",
			};

			// size limit just below the size of the buffer
			const result = splitBuffer(buffer, totalSize - 1);
			const expectedHalfSize = 50 * perEventSize;

			expect(result).toHaveLength(2);
			expect(result[0]!.data).toEqual(buffer.data.slice(0, 50));
			expect(result[0]!.size).toEqual(expectedHalfSize);
			expect(result[1]!.data).toEqual(buffer.data.slice(50));
			expect(result[1]!.size).toEqual(expectedHalfSize);
		});

		it("should recursively split the buffer until each part is smaller than SEVEN_MEGABYTES", () => {
			const largeDataArray = Array.from({ length: 100 }, () => "a".repeat(1024 * 1024));
			const perEventSize = estimateSize("a".repeat(1024 * 1024));
			const sizes = Array.from({ length: 100 }, () => perEventSize);
			const totalSize = sizes.reduce((a: number, b: number) => a + b, 0);
			const buffer = {
				size: totalSize,
				data: largeDataArray,
				sizes: sizes,
				sessionId: "session1",
				windowId: "window1",
			};

			const result = splitBuffer(buffer);

			expect(result.length).toBe(20);
			let partTotal = 0;
			let sentArray: any[] = [];
			result.forEach((part) => {
				expect(part.size).toBeLessThan(SEVEN_MEGABYTES);
				sentArray = sentArray.concat(part.data);
				partTotal += part.size;
			});

			// sum of per-event sizes equals the original total
			expect(partTotal).toEqual(totalSize);
			// we sent the same data overall
			expect(JSON.stringify(sentArray)).toEqual(JSON.stringify(largeDataArray));
		});

		it("should handle buffer with size exactly SEVEN_MEGABYTES", () => {
			const perEventSize = SEVEN_MEGABYTES / 100;
			const buffer = {
				size: SEVEN_MEGABYTES,
				data: Array.from({ length: 100 }, () => 0),
				sizes: Array.from({ length: 100 }, () => perEventSize),
				sessionId: "session1",
				windowId: "window1",
			};

			const result = splitBuffer(buffer);

			expect(result).toHaveLength(2);
			expect(result[0]!.data).toEqual(buffer.data.slice(0, 50));
			expect(result[1]!.data).toEqual(buffer.data.slice(50));
		});

		it("should not split buffer if it has only one element", () => {
			const buffer = {
				size: 10 * 1024 * 1024,
				data: [0],
				sizes: [10 * 1024 * 1024],
				sessionId: "session1",
				windowId: "window1",
			};

			const result = splitBuffer(buffer);

			expect(result).toEqual([buffer]);
		});
	});

	describe("estimateCompressedEventSize", () => {
		it.each([
			["null", null],
			["string", "hello"],
			["empty string", ""],
			["number", 42],
			["negative number", -1],
			["float", 3.14],
			["true", true],
			["false", false],
			["empty object", {}],
			["empty array", []],
			["simple object", { a: 1, b: "two" }],
			["nested object", { a: { b: { c: 3 } } }],
			["object with undefined values", { a: 1, b: undefined, c: "three" }],
			["array with elements", [1, "two", true, null]],
			["array with undefined", [1, undefined, 3]],
			[
				"compressed-event-like structure",
				{
					type: 3,
					timestamp: 1700000000000,
					cv: "2024-10",
					data: {
						source: 0,
						texts: "H4sIAAAAAAAAA8tIzcnJBwCGphA2BQAAAA==",
						attributes: "H4sIAAAAAAAAA8tIzcnJBwCGphA2BQAAAA==",
						removes: "H4sIAAAAAAAAA8tIzcnJBwCGphA2BQAAAA==",
						adds: "H4sIAAAAAAAAA0tMTgYAYKMCpQQAAAA=",
						isAttachIframe: true,
					},
				},
			],
		])("matches JSON.stringify length for %s", (_label, value) => {
			expect(estimateCompressedEventSize(value)).toBe(JSON.stringify(value)?.length ?? 0);
		});
	});

	describe("circularReferenceReplacer", () => {
		it("should handle circular references", () => {
			const obj: any = {};
			obj.obj = obj;
			const result = JSON.stringify(obj, circularReferenceReplacer());
			expect(result).toEqual('{"obj":"[Circular]"}');
		});

		it("should handle nested circular references", () => {
			const a: any = {};
			const b: any = {};
			a.b = b;
			b.a = a;
			const result = JSON.stringify(a, circularReferenceReplacer());
			expect(result).toEqual('{"b":{"a":"[Circular]"}}');
		});

		it("should handle circular references that pass through an array", () => {
			// shape seen in production: root -> queue -> plugins (array) -> element -> instance -> root
			const root: any = {};
			root.queue = { plugins: [{ instance: root }] };
			const result = JSON.stringify(root, circularReferenceReplacer());
			expect(result).toEqual('{"queue":{"plugins":[{"instance":"[Circular]"}]}}');
		});

		it("should handle a self-referencing array", () => {
			const arr: any[] = [];
			arr.push(arr);
			const result = JSON.stringify({ arr }, circularReferenceReplacer());
			expect(result).toEqual('{"arr":["[Circular]"]}');
		});

		it("should preserve shared but acyclic references", () => {
			const shared = { id: 1 };
			const result = JSON.stringify({ a: shared, b: [shared] }, circularReferenceReplacer());
			expect(result).toEqual('{"a":{"id":1},"b":[{"id":1}]}');
		});
	});
});
