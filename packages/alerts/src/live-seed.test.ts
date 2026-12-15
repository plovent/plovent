/**
 * A live alert's reading of the table (API.md §5.29, "Live alerts"): the
 * SQL and the question it asks, the values and expected rate read from
 * their answers, and which failures are written as the alert's error and
 * which are tried again. Plovent's own.
 */

import { describe, expect, it } from "vitest";
import {
	expectedIn,
	expectedOf,
	firstSeenSeedQuery,
	firstSeenValuesOf,
	seedLive,
	stopSeedQuestion,
} from "./live-seed.ts";

const NOW = Date.parse("2026-12-15T12:30:00Z");
const HOUR = 3_600_000;

describe("what a reading asks", () => {
	it("asks for a first-seen property's values over 90 days, its name a literal, the event a variable", () => {
		const asked = firstSeenSeedQuery("checkout", {
			kind: "first_seen",
			property: "it's",
			property_type: "event",
		});
		expect(asked).toEqual({
			kind: "sql",
			query:
				"SELECT DISTINCT properties['it''s'] AS value FROM events WHERE event = :event AND properties['it''s'] IS NOT NULL AND properties['it''s'] <> '' LIMIT 10001",
			window: { from: "-90d" },
			timezone: "UTC",
			variables: { event: { type: "string", default: "checkout" } },
		});
		const person = firstSeenSeedQuery("checkout", {
			kind: "first_seen",
			property: "tier",
			property_type: "person",
		});
		expect(person.query).toContain("person.properties['tier']");
	});

	it("asks for a stop's hours over 7 days in UTC, its filters applied", () => {
		const filters = [{ key: "plan", value: "pro", operator: "exact", type: "event" }];
		expect(
			stopSeedQuestion("checkout", { properties: filters, filter_test_accounts: true }),
		).toEqual({
			kind: "trend",
			window: { from: "-7d" },
			timezone: "UTC",
			interval: "hour",
			series: [{ event: "checkout", properties: filters }],
			filter_test_accounts: true,
		});
	});
});

describe("what a reading reads", () => {
	it("keeps each value once, as text, and says where there were more than a set keeps", () => {
		expect(
			firstSeenValuesOf({ results: { rows: [["FR"], ["DE"], ["FR"], [7], [null], [""]] } }),
		).toEqual({ values: ["FR", "DE", "7"], more: false });
		const many = Array.from({ length: 10_001 }, (_, i) => [`v${i}`]);
		const read = firstSeenValuesOf({ results: { rows: many } });
		expect(read.values).toHaveLength(10_000);
		expect(read.more).toBe(true);
	});

	it("reads each UTC hour's mean, a minute's share, from whole hours before now's", () => {
		const start = Date.parse("2026-12-13T00:00:00Z");
		const periods: string[] = [];
		const values: number[] = [];
		for (let at = start; at <= NOW; at += HOUR) {
			periods.push(new Date(at).toISOString());
			const hour = new Date(at).getUTCHours();
			// 12:00 reads 120 an hour on one day, 240 on the other; the current hour's is left out.
			values.push(hour === 12 ? (at < Date.parse("2026-12-14T00:00:00Z") ? 120 : 240) : 6);
		}
		values[values.length - 1] = 100_000;
		const expected = expectedOf({ results: { periods, series: [{ values }] } }, NOW);
		expect(expected).toHaveLength(24);
		expect(expected[12]).toBe(3);
		expect(expected[3]).toBe(0.1);
		// 15 minutes at 12:30 expect 45; across 13:00, its hours' shares each.
		expect(expectedIn(expected, NOW, 15)).toBe(45);
		const across = Date.parse("2026-12-15T13:04:00Z");
		expect(expectedIn(expected, across, 10)).toBeCloseTo(5 * 0.1 + 5 * 3);
	});
});

describe("seedLive", () => {
	const target = {
		event: "checkout",
		filters: { properties: [] },
		condition: {
			kind: "first_seen" as const,
			property: "utm_source",
			property_type: "event" as const,
		},
	};

	it("reads a first-seen alert's values by SQL, asking for 10,001 rows, what it read counted", async () => {
		const asked: Array<{ limit?: number }> = [];
		const seeded = await seedLive(
			target,
			{
				ask: async () => ({}),
				askSql: async (_question, options) => {
					asked.push(options?.limit === undefined ? {} : { limit: options.limit });
					options?.read?.(2048);
					return { results: { rows: [["news"], ["ads"]] } };
				},
			},
			{},
			NOW,
		);
		expect(asked).toEqual([{ limit: 10_001 }]);
		expect(seeded).toEqual({
			seed: { kind: "first_seen", values: ["news", "ads"], more: false },
			read_bytes: 2048,
		});
	});

	it("writes a refusal or a spent day as the alert's error, and throws what another try may answer", async () => {
		const refusing = (status: number, code: string) => async () => {
			throw Object.assign(new Error("refused"), { status, body: { code, detail: `${code}!` } });
		};
		const kit = (fail: () => Promise<unknown>) => ({ ask: fail, askSql: fail });
		expect(await seedLive(target, kit(refusing(400, "invalid_value")), {}, NOW)).toEqual({
			error: "invalid_value!",
			read_bytes: 0,
		});
		expect(await seedLive(target, kit(refusing(429, "daily_budget")), {}, NOW)).toEqual({
			error: "daily_budget!",
			read_bytes: 0,
		});
		await expect(seedLive(target, kit(refusing(503, "unavailable")), {}, NOW)).rejects.toThrow(
			"refused",
		);
		await expect(seedLive(target, kit(refusing(429, "hourly_budget")), {}, NOW)).rejects.toThrow(
			"refused",
		);
	});

	it("reads a stop's expected rate by a trend", async () => {
		const seeded = await seedLive(
			{ ...target, condition: { kind: "stopped", window_minutes: 15 } },
			{
				ask: async (question) => {
					expect(question).toMatchObject({ kind: "trend", interval: "hour" });
					return { results: { periods: ["2026-12-15T11:00:00Z"], series: [{ values: [60] }] } };
				},
			},
			{},
			NOW,
		);
		expect(seeded).toMatchObject({ seed: { kind: "stopped" } });
		if (!("seed" in seeded) || seeded.seed.kind !== "stopped") throw new Error("no seed");
		expect(seeded.seed.expected[11]).toBe(1);
	});
});
