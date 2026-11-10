/**
 * The timeline beside the player, as it reads the API's answer
 * (`entries.ts`): loosely, by the names the API's other answers use, so that
 * a timeline route answering in any of them fills the panel.
 */

import { describe, expect, it } from "vitest";
import { CLOUDFLARE_TRACES, clock, entriesOf, kindName, tracesUrlOf } from "./entries.ts";

const START = Date.parse("2026-10-16T09:12:05.000Z");

describe("the timeline's entries", () => {
	it("are read from a list under any of the names, in time order", () => {
		const items = [
			{ timestamp: "2026-10-16T09:12:09.000Z", kind: "click", label: "Buy" },
			{ timestamp: START + 1000, type: "$pageview", url: "https://shop.example/" },
			{ offset_ms: 2500, kind: "console_error", message: "TypeError: x is undefined" },
		];
		const want = [
			{ at: START + 1000, kind: "$pageview", label: "https://shop.example/" },
			{ at: START + 2500, kind: "console_error", label: "TypeError: x is undefined" },
			{ at: START + 4000, kind: "click", label: "Buy" },
		];
		for (const answer of [
			{ timeline: items },
			{ entries: items },
			{ events: items },
			{ items },
			items,
		]) {
			expect(entriesOf(answer, START)).toEqual(want);
		}
	});

	it("leave out what has no time, and answers that hold no list", () => {
		expect(entriesOf({ timeline: [{ kind: "click" }, "click", null] }, START)).toEqual([]);
		expect(entriesOf({ detail: "Not found." }, START)).toEqual([]);
		expect(entriesOf(null, START)).toEqual([]);
	});

	it("keep a failed request's trace id, and none that is not one", () => {
		const trace = "4bf92f3577b34da6a3ce929d0e0e4736";
		expect(
			entriesOf(
				{
					entries: [
						{ offset_ms: 1000, kind: "network", url: "/api/cart", trace_id: trace.toUpperCase() },
						{ offset_ms: 2000, kind: "network", url: "/api/stock", trace_id: "0".repeat(32) },
					],
				},
				START,
			),
		).toEqual([
			{ at: START + 1000, kind: "network", label: "/api/cart", traceId: trace },
			{ at: START + 2000, kind: "network", label: "/api/stock" },
		]);
	});

	it("open traces in the project's Cloudflare account where the API names it", () => {
		const own = "https://dash.cloudflare.com/0123456789abcdef0123456789abcdef/observability/traces";
		expect(tracesUrlOf({ traces: own })).toBe(own);
		expect(tracesUrlOf({ traces: "https://evil.example/" })).toBe(CLOUDFLARE_TRACES);
		expect(tracesUrlOf(null)).toBe(CLOUDFLARE_TRACES);
	});

	it("are named for people", () => {
		expect(kindName("$pageview")).toBe("Page view");
		expect(kindName("exception")).toBe("Error");
		expect(kindName("failed_request")).toBe("Failed request");
		expect(kindName("$web_vitals")).toBe("web vitals");
		expect(kindName("")).toBe("Event");
	});
});

describe("times on the player", () => {
	it("are minutes and seconds, and hours past an hour", () => {
		expect(clock(0)).toBe("0:00");
		expect(clock(65_400)).toBe("1:05");
		expect(clock(3_725_000)).toBe("1:02:05");
		expect(clock(-5)).toBe("0:00");
	});
});
