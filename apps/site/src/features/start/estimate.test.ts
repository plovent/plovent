import { describe, expect, it } from "vitest";

import { STOPS } from "../../lib/prices.gen.ts";
import { EVENTS_PER_PAGE_VIEW, estimateOf } from "./estimate.ts";

const week = (pageViews: number, botPageViews: number | null = 0) => ({
	days: 7,
	sites: [{ zone: "z", name: "example.com", pageViews, visits: pageViews / 2, botPageViews }],
});

describe("what installing would cost", () => {
	it("makes last week's page views a month's events, at each end of a page's events", () => {
		const estimate = estimateOf(week(70_000));
		expect(estimate?.all.pageViews).toBe(300_000);
		expect(estimate?.all.events).toEqual({
			low: 300_000 * EVENTS_PER_PAGE_VIEW.low,
			high: 300_000 * EVENTS_PER_PAGE_VIEW.high,
		});
	});

	it("prices a month on a stop as the calculator does, and between stops in between", () => {
		const at = (events: number) => STOPS.find((stop) => stop.events === events);
		// 10M events a month at 2 a page view.
		const onStop = estimateOf(week((10e6 / EVENTS_PER_PAGE_VIEW.low / 30) * 7));
		expect(onStop?.all.usd.low).toBeCloseTo(at(10e6)?.plovent[0]?.low ?? Number.NaN, 6);
		const between = estimateOf(week((7.5e6 / EVENTS_PER_PAGE_VIEW.low / 30) * 7));
		const low = between?.all.usd.low ?? 0;
		expect(low).toBeGreaterThan(at(5e6)?.plovent[0]?.low ?? 0);
		expect(low).toBeLessThan(at(10e6)?.plovent[0]?.low ?? 0);
		// Identified costs more, never less.
		expect(between?.all.identifiedUsd.high).toBeGreaterThanOrEqual(between?.all.usd.high ?? 0);
	});

	it("takes the smallest stop's month below it, and goes on from the last two past it", () => {
		const first = STOPS[0];
		expect(estimateOf(week(10))?.all.usd.low).toBe(first?.plovent[0]?.low);
		const last = STOPS.at(-1);
		const past = estimateOf(week((((last?.events ?? 0) * 2) / EVENTS_PER_PAGE_VIEW.low / 30) * 7));
		expect(past?.all.usd.low).toBeGreaterThan(last?.plovent[0]?.low ?? 0);
	});

	it("prices the month without verified bots' page views beside the month with them", () => {
		const estimate = estimateOf(week(70_000, 21_000));
		expect(estimate?.all.pageViews).toBe(300_000);
		expect(estimate?.people?.pageViews).toBe(210_000);
		expect(estimate?.people?.usd.high).toBeLessThanOrEqual(estimate?.all.usd.high ?? 0);
		// Where Cloudflare didn't say which were bots, there is only the month with them.
		expect(estimateOf(week(70_000, null))?.people).toBeNull();
	});

	it("has nothing to say for sites Cloudflare counted no page views on", () => {
		expect(estimateOf(week(0))).toBeNull();
		expect(estimateOf({ days: 7, sites: [] })).toBeNull();
	});
});
