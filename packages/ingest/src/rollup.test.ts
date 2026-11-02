/**
 * The aggregate the ingest path builds beside the events.
 *
 * These rows are additive: one request's aggregate is partial by construction,
 * and every reader sums across however many rows a key ends up with. So the
 * property that matters is not "one row per key" but **that the rows add up to
 * the events** — which is what most of this checks.
 */

import type { Event } from "@plovent/schema";
import { describe, expect, it } from "vitest";
import { rollupRows } from "./pipeline.ts";

const DAY = 86_400_000;
const NOON = Date.parse("2026-09-21T12:00:00.000Z");
const MIDNIGHT = Date.parse("2026-09-21T00:00:00.000Z");
const SLICE = Date.parse("2026-09-21T12:00:05.000Z");

function event(overrides: Partial<Event> = {}): Event {
	return {
		event_id: crypto.randomUUID(),
		project_id: "proj_1",
		event: "$pageview",
		timestamp: NOON,
		ingested_at: NOON,
		distinct_id: "visitor",
		person_id: "00000000-0000-0000-0000-000000000001",
		person_key: "0123456789abcdef",
		session_id: null,
		window_id: null,
		properties: "{}",
		person_properties: "{}",
		person_created_at: null,
		person_mode: "full",
		groups: "{}",
		elements_chain: null,
		lib: null,
		lib_version: null,
		url: null,
		host: null,
		pathname: null,
		referrer: null,
		country: null,
		region: null,
		city: null,
		browser: null,
		os: null,
		device_type: null,
		referring_domain: null,
		utm_source: null,
		utm_medium: null,
		utm_campaign: null,
		utm_term: null,
		utm_content: null,
		decision_id: null,
		sample_interval: null,
		...overrides,
	};
}

describe("rollupRows", () => {
	it("counts one row per person, day and event name", () => {
		const rows = rollupRows([event(), event(), event({ event: "signup_started" })], SLICE);
		expect(rows).toHaveLength(2);
		expect(rows.find((r) => r.event === "$pageview")?.events).toBe(2);
		expect(rows.find((r) => r.event === "signup_started")?.events).toBe(1);
	});

	it("adds up to exactly the events it was given", () => {
		const events = [
			...Array.from({ length: 7 }, () => event()),
			...Array.from({ length: 3 }, () => event({ person_key: "fedcba9876543210" })),
			...Array.from({ length: 5 }, () => event({ event: "clicked" })),
		];
		const total = rollupRows(events, SLICE).reduce((sum, row) => sum + row.events, 0);
		expect(total).toBe(events.length);
	});

	it("puts a row on the day the event happened, at midnight UTC", () => {
		const rows = rollupRows([event({ timestamp: NOON })], SLICE);
		expect(rows[0]?.day).toBe(MIDNIGHT);
		expect(new Date(rows[0]?.day ?? 0).toISOString()).toBe("2026-09-21T00:00:00.000Z");
	});

	it("splits one person's events across the days they happened on", () => {
		const rows = rollupRows(
			[event({ timestamp: NOON }), event({ timestamp: NOON + DAY }), event({ timestamp: NOON })],
			SLICE,
		);
		expect(rows).toHaveLength(2);
		expect(rows.find((r) => r.day === MIDNIGHT)?.events).toBe(2);
		expect(rows.find((r) => r.day === MIDNIGHT + DAY)?.events).toBe(1);
	});

	it("keeps the first and last moment of each group", () => {
		const rows = rollupRows(
			[
				event({ timestamp: NOON + 5_000 }),
				event({ timestamp: NOON + 1_000 }),
				event({ timestamp: NOON + 9_000 }),
			],
			SLICE,
		);
		expect(rows[0]?.first_ts).toBe(NOON + 1_000);
		expect(rows[0]?.last_ts).toBe(NOON + 9_000);
	});

	it("keeps two projects apart", () => {
		const rows = rollupRows([event(), event({ project_id: "proj_2" })], SLICE);
		expect(rows).toHaveLength(2);
		expect(new Set(rows.map((r) => r.project_id))).toEqual(new Set(["proj_1", "proj_2"]));
	});

	it("counts a personless event too, under the key it would have had", () => {
		// Every event carries a person_key, derived where there is no person, so
		// an anonymous visitor's events are aggregated rather than dropped.
		const rows = rollupRows(
			[event({ person_mode: "propertyless", person_properties: "{}" })],
			SLICE,
		);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.person_key).toBe("0123456789abcdef");
	});

	it("stamps every row with what it was aggregated from", () => {
		const rows = rollupRows([event(), event({ event: "other" })], SLICE);
		for (const row of rows) expect(row.slice).toBe(SLICE);
	});

	it("gives each event dated past the hour it arrived in a row of its own, at its time", () => {
		const HOUR = 3_600_000;
		// Sent at 12:00:05: the hour ends at 13:00.
		const within = event({ timestamp: NOON + 30 * 60_000 });
		const later = event({ timestamp: NOON + HOUR });
		const laterStill = event({ timestamp: NOON + 5 * HOUR });
		const rows = rollupRows(
			[event(), within, later, laterStill, event({ timestamp: NOON + 5 * HOUR })],
			SLICE,
		);
		expect(
			rows
				.map((r) => [r.events, r.first_ts, r.last_ts])
				.sort((a, b) => (a[1] as number) - (b[1] as number)),
		).toEqual([
			[2, NOON, NOON + 30 * 60_000],
			[1, NOON + HOUR, NOON + HOUR],
			[2, NOON + 5 * HOUR, NOON + 5 * HOUR],
		]);
		expect(rows.reduce((sum, r) => sum + r.events, 0)).toBe(5);
	});

	it("has nothing to say about an empty batch", () => {
		expect(rollupRows([], SLICE)).toEqual([]);
	});
});
