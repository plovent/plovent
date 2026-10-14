/**
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f:
 *
 *   nodejs/src/common/utils/elements-chain.test.ts      elementsToString,
 *                                                        extractElements
 *   nodejs/src/ingestion/common/steps/event-processing/create-event.test.ts
 *                                                        getElementsChain
 *
 * PostHog's also parse chains back into elements (`chainToElements`), which
 * ingest never needs; those assertions are left out, the string ones kept.
 */

import { describe, expect, it } from "vitest";
import { elementsToString, extractElements, takeElementsChain } from "./elements.ts";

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
