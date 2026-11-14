/**
 * The still's decisions (`still-moment.ts`): the moment of a recording that
 * shows a page as its visitor saw it, from their first exposure on, in each
 * shape a recording reaches a page (a load's full snapshot, a route change's
 * `$pageview`, a page already showing), across windows; and the sizes the
 * viewport's height moved, held at the visitor's.
 */

import { describe, expect, it } from "vitest";
import type { Line } from "./blocks.ts";
import { SETTLE_MS, samePage, stillMoment, viewportPins } from "./still-moment.ts";

const T = Date.parse("2026-11-14T09:00:00.000Z");

/** A page load in a window: its meta event, then its full snapshot a millisecond after. */
const load = (windowId: string, at: number, href: string): Line[] => [
	{ windowId, event: { type: 4, timestamp: at, data: { href, width: 1280, height: 800 } } },
	{ windowId, event: { type: 2, timestamp: at + 1, data: { node: { type: 0, id: 1 } } } },
];
const route = (windowId: string, at: number, href: string): Line => ({
	windowId,
	event: { type: 5, timestamp: at, data: { tag: "$pageview", payload: { href } } },
});
const move = (windowId: string, at: number): Line => ({
	windowId,
	event: { type: 3, timestamp: at, data: { source: 1, positions: [] } },
});

describe("the moment a still is taken", () => {
	it("is the page already showing at the first exposure, settled a while, not past the next page", () => {
		const lines = [
			...load("w", T, "https://shop.example/pricing"),
			move("w", T + 500),
			...load("w", T + 10_000, "https://shop.example/checkout"),
			move("w", T + 20_000),
		];
		// Exposed half a second after the page loaded, as a flag is asked after the page starts.
		expect(stillMoment(lines, T + 500, "https://shop.example/pricing")).toEqual({
			windowId: "w",
			at: T + 500 + SETTLE_MS,
			matched: true,
		});
		// The next page coming before the settling ends: the moment before it.
		const quick = [
			...load("w", T, "https://shop.example/pricing"),
			...load("w", T + 800, "https://shop.example/checkout"),
		];
		expect(stillMoment(quick, T + 100, "https://shop.example/pricing")?.at).toBe(T + 801 - 1);
	});

	it("is the first time after the exposure a window reaches the page, by a load or a route change", () => {
		const lines = [
			...load("w", T, "https://shop.example/"),
			route("w", T + 5000, "https://shop.example/checkout/"),
			move("w", T + 30_000),
		];
		// The trailing slash and the fragment aside.
		expect(stillMoment(lines, T + 100, "https://shop.example/checkout#pay")).toEqual({
			windowId: "w",
			at: T + 5000 + SETTLE_MS,
			matched: true,
		});
		const loaded = [
			...load("w", T, "https://shop.example/"),
			...load("w", T + 7000, "https://shop.example/checkout"),
			move("w", T + 30_000),
		];
		expect(stillMoment(loaded, T + 100, "https://shop.example/checkout")?.at).toBe(
			T + 7001 + SETTLE_MS,
		);
	});

	it("takes the window that showed the page, where the session had several", () => {
		const lines = [
			...load("a", T, "https://shop.example/"),
			...load("b", T + 1000, "https://shop.example/checkout"),
			move("a", T + 9000),
			move("b", T + 9000),
		].sort((x, y) => x.event.timestamp - y.event.timestamp);
		expect(stillMoment(lines, T + 2000, "https://shop.example/checkout")).toMatchObject({
			windowId: "b",
			matched: true,
		});
		expect(stillMoment(lines, T + 2000, "https://shop.example/")).toMatchObject({
			windowId: "a",
			matched: true,
		});
	});

	it("stands in what was showing where the recording never reached the page, and says so", () => {
		const lines = [...load("w", T, "https://shop.example/"), move("w", T + 4000)];
		expect(stillMoment(lines, T + 100, "https://shop.example/elsewhere")).toEqual({
			windowId: "w",
			at: T + 100 + SETTLE_MS,
			matched: false,
		});
		// No page asked: what was showing at the exposure, matched.
		expect(stillMoment(lines, T + 100, null)).toMatchObject({ matched: true });
		// An exposure before the recording began: its first page.
		expect(stillMoment(lines, T - 60_000, null)?.at).toBe(T + 1 + SETTLE_MS);
		// One after it ended: the last page, at the recording's end.
		expect(stillMoment(lines, T + 60_000, null)).toMatchObject({ windowId: "w", at: T + 4000 });
	});

	it("is none without a full snapshot, and never a route change before a window's first one", () => {
		expect(stillMoment([move("w", T)], T, null)).toBeNull();
		const lines = [
			route("w", T, "https://shop.example/checkout"),
			...load("w", T + 3000, "https://shop.example/"),
			move("w", T + 9000),
		];
		expect(stillMoment(lines, T, "https://shop.example/checkout")).toMatchObject({
			matched: false,
		});
	});

	it("compares pages by origin, path and query", () => {
		expect(samePage("https://a.example/x/", "https://a.example/x")).toBe(true);
		expect(samePage("https://a.example/x?b=1", "https://a.example/x?b=2")).toBe(false);
		expect(samePage("https://a.example/x", "https://b.example/x")).toBe(false);
		expect(samePage("/x", "/x")).toBe(true);
		expect(samePage("/x", "/y")).toBe(false);
	});
});

describe("the sizes held at the visitor's viewport height", () => {
	it("holds what moved when the frame grew, and only that", () => {
		const before = [
			{ height: "800px", minHeight: "800px", maxHeight: "none" },
			{ height: "120px", minHeight: "0px", maxHeight: "none" },
			{ height: "400px", minHeight: "auto", maxHeight: "400px" },
		];
		const after = [
			{ height: "1600px", minHeight: "1600px", maxHeight: "none" },
			{ height: "120px", minHeight: "0px", maxHeight: "none" },
			{ height: "400px", minHeight: "auto", maxHeight: "800px" },
		];
		expect(viewportPins(before, after)).toEqual([
			{ index: 0, property: "height", value: "800px" },
			{ index: 0, property: "min-height", value: "800px" },
			{ index: 2, property: "max-height", value: "400px" },
		]);
	});
});
