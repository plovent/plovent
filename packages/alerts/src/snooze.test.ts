/**
 * When a snooze ends (`snooze.ts`), Plovent's own, after PostHog's reading
 * of `snoozed_until` (`relative_date_parse(value, UTC, increase=True,
 * always_truncate=True)`, `posthog/utils.py` at `6e7cc9f`): a time from now,
 * in UTC, to the hour for hours and to midnight otherwise; an instant with
 * an offset as it is. What PostHog reads as now is refused here.
 */

import { describe, expect, it } from "vitest";
import { snoozedUntil } from "./snooze.ts";

const at = (iso: string) => Date.parse(iso);
const NOW = at("2026-10-03T15:20:45Z");

describe("snoozedUntil", () => {
	it.each([
		["2h", "2026-10-03T17:00:00Z"],
		["0h", "2026-10-03T15:00:00Z"],
		["1d", "2026-10-04T00:00:00Z"],
		["7d", "2026-10-10T00:00:00Z"],
		["1w", "2026-10-10T00:00:00Z"],
		["1m", "2026-11-03T00:00:00Z"],
		["1q", "2027-01-03T00:00:00Z"],
		["1y", "2027-10-03T00:00:00Z"],
	])("reads %s from now: %s", (value, expected) => {
		expect(snoozedUntil(value, NOW)).toBe(at(expected));
	});

	it("truncates a day at 15:00 to the next midnight in UTC", () => {
		expect(snoozedUntil("1d", at("2026-10-03T15:00:00Z"))).toBe(at("2026-10-04T00:00:00Z"));
	});

	it("keeps a month's day within the month, as `relativedelta` does", () => {
		expect(snoozedUntil("1m", at("2026-01-31T10:00:00Z"))).toBe(at("2026-02-28T00:00:00Z"));
	});

	it.each([
		["2026-10-05T09:30:00+02:00", "2026-10-05T07:30:00Z"],
		["2026-10-05T09:30:00Z", "2026-10-05T09:30:00Z"],
		["2026-10-05T09:30:00.250-05:00", "2026-10-05T14:30:00.250Z"],
		["2026-10-05 09:30+00:00", "2026-10-05T09:30:00Z"],
	])("takes %s as that instant", (value, expected) => {
		expect(snoozedUntil(value, NOW)).toBe(at(expected));
	});

	it.each([
		[""],
		["soon"],
		// The sign PostHog ignores, and a backwards snooze is not one.
		["-2h"],
		["2H"],
		["in 2h"],
		// No offset: the instant it names depends on where it is read.
		["2026-10-05T09:30:00"],
		["2026-10-05"],
		["2026-10-05T09:30:00+0200"],
	])("refuses %j", (value) => {
		expect(snoozedUntil(value, NOW)).toBeNull();
	});
});
