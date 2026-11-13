/**
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f:
 *
 *   nodejs/src/common/utils/elements-chain.test.ts      elementsToString,
 *                                                        extractElements
 *   nodejs/src/ingestion/common/steps/event-processing/create-event.test.ts
 *                                                        getElementsChain
 *
 * and, at 7010e51660030249f57b81af64b48e408be9fff5, the same file's
 * assertions of `chainToElements`, which reads a chain back for a
 * recording's timeline.
 */

import { describe, expect, it } from "vitest";
import {
	asText,
	chainToElements,
	elementsToString,
	extractElements,
	takeElementsChain,
} from "./elements.ts";

describe("elementsToString", () => {
	// 'is reversible', the string half.
	it("writes each element as tag, sorted classes and sorted attributes", () => {
		const elementsString = elementsToString([
			{
				tag_name: "a",
				href: "/a-url",
				attr_class: ["small"],
				text: "bla bla",
				attributes: {
					prop: "value",
					number: 33,
					"data-attr": 'something " that; could mess up',
					style: "min-height: 100vh;",
				},
				nth_child: 1,
				nth_of_type: 0,
			},
			{ tag_name: "button", attr_class: ["btn", "btn-primary"], nth_child: 0, nth_of_type: 0 },
			{ tag_name: "div", nth_child: 0, nth_of_type: 0 },
			{ tag_name: "div", nth_child: 0, nth_of_type: 0, attr_id: "nested" },
		]);

		expect(elementsString).toEqual(
			[
				'a.small:data-attr="something \\" that; could mess up"href="/a-url"nth-child="1"nth-of-type="0"number="33"prop="value"style="min-height: 100vh;"text="bla bla"',
				'button.btn.btn-primary:nth-child="0"nth-of-type="0"',
				'div:nth-child="0"nth-of-type="0"',
				'div:attr_id="nested"nth-child="0"nth-of-type="0"',
			].join(";"),
		);
	});

	it("handles element containing quotes and colons", () => {
		const elementsString = elementsToString([
			{
				tag_name: "a",
				href: "/a-url",
				attr_class: ['small"', "xy:z"],
				attributes: { attr_class: 'xyz small"' },
			},
		]);
		expect(elementsString).toEqual(
			'a.small.xy:z:attr_class="xyz small\\""href="/a-url"nth-child="0"nth-of-type="0"',
		);
	});

	it("handles multiple classNames", () => {
		const elementsString = elementsToString([
			{ attr_class: ["something", "another"], attributes: { attr__class: "something another" } },
		]);
		expect(elementsString).toEqual(
			'.another.something:attr__class="something another"nth-child="0"nth-of-type="0"',
		);
	});

	it("handles empty attributes", () => {
		expect(elementsToString([{ tag_name: "div", attributes: { empty: "" } }])).toEqual(
			'div:empty=""nth-child="0"nth-of-type="0"',
		);
	});

	// Not PostHog's: its sort is in place.
	it("leaves the element's own class list in its order", () => {
		const classes = ["b", "a"];
		elementsToString([{ tag_name: "div", attr_class: classes }]);
		expect(classes).toEqual(["b", "a"]);
	});
});

describe("chainToElements", () => {
	// 'is reversible', the elements half.
	it("reads a chain back as its elements", () => {
		const elements = chainToElements(
			[
				'a.small:data-attr="something \\" that; could mess up"href="/a-url"nth-child="1"nth-of-type="0"number="33"prop="value"style="min-height: 100vh;"text="bla bla"',
				'button.btn.btn-primary:nth-child="0"nth-of-type="0"',
				'div:nth-child="0"nth-of-type="0"',
				'div:attr_id="nested"nth-child="0"nth-of-type="0"',
			].join(";"),
		);
		expect(elements.length).toBe(4);
		expect(elements[0]?.tag_name).toEqual("a");
		expect(elements[0]?.href).toEqual("/a-url");
		expect(elements[0]?.text).toEqual("bla bla");
		expect(elements[0]?.attr_class).toEqual(["small"]);
		expect(elements[0]?.attributes).toEqual({
			prop: "value",
			number: "33",
			// PostHog's note: the escaped quote stays escaped, for parity.
			"data-attr": 'something \\" that; could mess up',
			style: "min-height: 100vh;",
		});
		expect(elements[0]?.nth_child).toEqual(1);
		expect(elements[0]?.nth_of_type).toEqual(0);
		expect(elements[1]?.attr_class).toEqual(["btn", "btn-primary"]);
		expect(elements[3]?.attr_id).toEqual("nested");
	});

	it("handles empty strings", () => {
		expect(chainToElements("")).toEqual([]);
	});

	it("handles broken class names", () => {
		const elements = chainToElements('"a........small');
		expect(elements).not.toEqual([]);
		expect(elements[0]).toEqual(expect.objectContaining({ tag_name: "a", attr_class: ["small"] }));
	});

	it("handles element containing quotes and colons", () => {
		const elements = chainToElements(
			'a.small.xy:z:attr_class="xyz small\\""href="/a-url"nth-child="0"nth-of-type="0"',
		);
		expect(elements.length).toEqual(1);
		expect(elements[0]).toEqual(
			expect.objectContaining({
				tag_name: "a",
				href: "/a-url",
				// PostHog's kludge: not fully reversible.
				attr_class: ["small", "xy:z"],
				attributes: { attr_class: 'xyz small\\"' },
			}),
		);
	});

	it("handles multiple classNames, and empty attributes", () => {
		expect(
			chainToElements(
				'.another.something:attr__class="something another"nth-child="0"nth-of-type="0"',
			),
		).toEqual([
			expect.objectContaining({
				attr_class: ["another", "something"],
				attributes: { attr__class: "something another" },
			}),
		]);
		expect(chainToElements('div:empty=""nth-child="0"nth-of-type="0"')).toEqual([
			expect.objectContaining({ tag_name: "div", attributes: { empty: "" } }),
		]);
	});
});

describe("extractElements()", () => {
	it("parses simple elements", () => {
		const result = extractElements([
			{ tag_name: "a", nth_child: 1, nth_of_type: 2, attr__class: "btn btn-sm" },
			{ tag_name: "div", nth_child: 1, nth_of_type: 2, $el_text: "💻" },
		]);

		expect(result).toEqual([
			{
				text: undefined,
				tag_name: "a",
				href: undefined,
				attr_class: ["btn", "btn-sm"],
				attr_id: undefined,
				nth_child: 1,
				nth_of_type: 2,
				attributes: { attr__class: "btn btn-sm" },
			},
			{
				text: "💻",
				tag_name: "div",
				href: undefined,
				attr_class: undefined,
				attr_id: undefined,
				nth_child: 1,
				nth_of_type: 2,
				attributes: {},
			},
		]);
	});

	it("truncates $el_text to 400 chars and attr__href to 2048 chars", () => {
		const result = extractElements([
			{
				tag_name: "a",
				$el_text: "a".repeat(2050),
				attr__href: "a".repeat(2050),
				nth_child: 1,
				nth_of_type: 2,
				attr__class: "btn btn-sm",
			},
		]);

		expect(result[0]?.text?.length).toBe(400);
		expect(result[0]?.href?.length).toBe(2048);
	});

	it("handles arrays for attr__class", () => {
		const result = extractElements([{ attr__class: ["btn", "btn-sm"] }]);

		expect(result[0]).toEqual(
			expect.objectContaining({
				attr_class: ["btn", "btn-sm"],
				attributes: { attr__class: ["btn", "btn-sm"] },
			}),
		);
	});
});

// PostHog's returns "" for no chain; the column here is nullable, so null.
describe("getElementsChain", () => {
	it("returns empty string when neither $elements nor $elements_chain is present", () => {
		expect(takeElementsChain({ foo: "bar" })).toBeNull();
	});

	it("returns $elements_chain directly and removes it from properties", () => {
		const chain = 'div:nth-child="1"nth-of-type="2"';
		const properties: Record<string, unknown> = { $elements_chain: chain, other: "value" };

		expect(takeElementsChain(properties)).toBe(chain);
		expect(properties).not.toHaveProperty("$elements_chain");
		expect(properties).toHaveProperty("other", "value");
	});

	it("converts $elements array to chain string and removes it from properties", () => {
		const properties: Record<string, unknown> = {
			$elements: [{ tag_name: "div", nth_child: 1, nth_of_type: 2, $el_text: "text" }],
			other: "value",
		};

		expect(takeElementsChain(properties)).toBe('div:nth-child="1"nth-of-type="2"text="text"');
		expect(properties).not.toHaveProperty("$elements");
		expect(properties).toHaveProperty("other", "value");
	});

	it("prefers $elements_chain over $elements when both are present, and removes both", () => {
		const chain = 'span:nth-child="3"nth-of-type="1"';
		const properties: Record<string, unknown> = {
			$elements_chain: chain,
			$elements: [{ tag_name: "div", nth_child: 1, nth_of_type: 2, $el_text: "text" }],
		};

		expect(takeElementsChain(properties)).toBe(chain);
		expect(properties).not.toHaveProperty("$elements_chain");
		expect(properties).not.toHaveProperty("$elements");
	});

	it("returns empty string and removes both keys when $elements is an empty array", () => {
		const properties: Record<string, unknown> = { $elements: [], $elements_chain: "" };

		expect(takeElementsChain(properties)).toBeNull();
		expect(properties).not.toHaveProperty("$elements_chain");
		expect(properties).not.toHaveProperty("$elements");
	});
});

// Plovent's own: JSON can hold an object whose own `toString` is no function,
// which `String` throws on, and an event's ingest with it.
describe("a value that cannot be written as text", () => {
	const unreadable = { toString: 1 };

	it("is written as any other object is, alone or in a list", () => {
		expect(asText(unreadable)).toBe("[object Object]");
		expect(asText([unreadable])).toBe("[object Object]");
		expect(asText([[unreadable], "a"])).toBe("[object Object]");
		expect(asText({ toString: 1, valueOf: 1 })).toBe("[object Object]");
		// Everything else as `String` writes it.
		for (const value of ["a", 5, true, null, undefined, {}, [1, "b"], { valueOf: 1 }]) {
			expect(asText(value)).toBe(String(value));
		}
	});

	it("fails no chain, sent as one or as its elements", () => {
		for (const sent of [unreadable, [unreadable], [[unreadable]]]) {
			expect(typeof takeElementsChain({ $elements_chain: sent })).toBe("string");
		}
		expect(takeElementsChain({ $elements_chain: unreadable })).toBe("[object Object]");
		// Every field of an element, which a page's library sends as text or a number.
		for (const field of [
			"tag_name",
			"attr__class",
			"attr__id",
			"attr__href",
			"$el_text",
			"nth_child",
			"nth_of_type",
			"attr__data-id",
		]) {
			for (const value of [unreadable, [unreadable], [[unreadable]]]) {
				const chain = takeElementsChain({
					$elements: [{ tag_name: "a", nth_child: 1, [field]: value }, { tag_name: "div" }],
				});
				expect(chain, `${field} ${JSON.stringify(value)}`).toContain('div:nth-child="0"');
			}
		}
		// What `String` could write, it still writes as it did.
		expect(
			takeElementsChain({ $elements: [{ tag_name: 5, attr__class: [1, "b"], attr__id: {} }] }),
		).toBe(
			'5.1.b:attr__class="1,b"attr__id="[object Object]"attr_id="[object Object]"nth-child="0"nth-of-type="0"',
		);
	});
});
