/** What a recording's preview shows: the click most came of, and the site's icon. */

import { describe, expect, it } from "vitest";

import type { Line } from "./blocks.ts";
import { highlightOf, iconOf } from "./highlight.ts";

const line = (timestamp: number, type: number, data: unknown = {}, windowId = "w"): Line => ({
	windowId,
	event: { timestamp, type, data } as Line["event"],
});
const snapshot = (at: number, node: unknown = {}, windowId = "w") =>
	line(at, 2, { node }, windowId);
const click = (at: number, x = 10, y = 10, windowId = "w") =>
	line(at, 3, { source: 2, type: 2, x, y }, windowId);
const typed = (at: number) => line(at, 3, { source: 5 });
const failed = (at: number) =>
	line(at, 6, { plugin: "rrweb/console@1", payload: { level: "error" } });
const end = line(60_000, 3, { source: 0 });

describe("the moment", () => {
	it("is the click an error came of, over an earlier one nothing did", () => {
		expect(highlightOf([snapshot(1000), click(5000), click(20_000), failed(20_400), end])).toEqual({
			windowId: "w",
			at: 20_000,
			from: 18_500,
			to: 24_500,
		});
	});

	it("is the click that sent what was typed, over one that opened a page", () => {
		const lines = [
			snapshot(1000),
			click(5000),
			line(5500, 5, { tag: "$pageview" }),
			typed(20_000),
			click(22_000),
			end,
		];
		expect(highlightOf(lines)?.at).toBe(22_000);
	});

	it("is a place clicked again and again, over a click elsewhere", () => {
		const lines = [
			snapshot(1000),
			click(3000, 400, 400),
			click(9000),
			click(9200),
			click(9400),
			end,
		];
		expect(highlightOf(lines)?.at).toBe(9000);
	});

	it("falls to typing, then scrolling, then the first page settled", () => {
		const scroll = line(7000, 3, { source: 3 });
		expect(highlightOf([snapshot(1000), scroll, typed(9000), end])?.at).toBe(9000);
		expect(highlightOf([snapshot(1000), scroll, end])?.at).toBe(7000);
		expect(highlightOf([snapshot(1000), end])).toEqual({
			windowId: "w",
			at: 3000,
			from: 1500,
			to: 7500,
		});
	});

	it("is only where a window can be rebuilt, within what was recorded of it", () => {
		expect(highlightOf([click(1000)])).toBeNull();
		// A click before the full snapshot shows nothing.
		expect(highlightOf([click(500), snapshot(1000), end])?.at).toBe(3000);
		expect(highlightOf([snapshot(1000), click(1200), line(2000, 3)])).toEqual({
			windowId: "w",
			at: 1200,
			from: 1000,
			to: 2000,
		});
		expect(
			highlightOf([snapshot(1000), end, snapshot(1000, {}, "b"), click(4000, 1, 1, "b")])?.windowId,
		).toBe("b");
	});
});

describe("the icon", () => {
	const page = line(1, 4, { href: "https://shop.example/cart?x=1" });
	const head = (...links: Array<Record<string, string>>) =>
		snapshot(2, {
			childNodes: [
				{
					tagName: "html",
					childNodes: [
						{
							tagName: "head",
							childNodes: links.map((attributes) => ({ tagName: "link", attributes })),
						},
						{ tagName: "body", childNodes: [] },
					],
				},
			],
		});

	it("is the one the page links, else the site's /favicon.ico", () => {
		expect(
			iconOf([
				page,
				head(
					{ rel: "stylesheet", href: "https://shop.example/a.css" },
					{ rel: "shortcut icon", href: "https://cdn.example/icon.svg" },
				),
			]),
		).toBe("https://cdn.example/icon.svg");
		expect(iconOf([page, head()])).toBe("https://shop.example/favicon.ico");
	});

	it("is over https or none", () => {
		expect(iconOf([page, head({ rel: "icon", href: "javascript:alert(1)" })])).toBe(
			"https://shop.example/favicon.ico",
		);
		expect(iconOf([line(1, 4, { href: "http://localhost:3000/" }), head()])).toBeNull();
		expect(iconOf([])).toBeNull();
	});
});
