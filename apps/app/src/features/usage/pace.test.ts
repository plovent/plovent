import { describe, expect, it } from "vitest";
import { budgetReached, monthGone, quotaReached } from "./pace.ts";

const at = (iso: string) => Date.parse(iso);

describe("when the month's spend reaches the budget", () => {
	it("is a straight line through what's been spent so far", () => {
		// A third of November gone, $40 of $100 spent: $100 on the 26th at 00:00.
		expect(budgetReached(40, 100, at("2026-11-11T00:00:00Z"))).toEqual({
			kind: "on",
			at: at("2026-11-26T00:00:00Z"),
		});
	});

	it("is said as reached, past this month, or not yet known", () => {
		expect(budgetReached(100, 100, at("2026-11-11T00:00:00Z"))).toEqual({ kind: "reached" });
		expect(budgetReached(10, 100, at("2026-11-11T00:00:00Z"))).toEqual({ kind: "not-this-month" });
		expect(budgetReached(0, 100, at("2026-11-11T00:00:00Z"))).toBeNull();
		expect(budgetReached(5, 100, at("2026-11-01T00:30:00Z"))).toBeNull();
	});

	it("goes by the month the instant is in, a short one too", () => {
		// Half of February 2027 gone: half the budget lasts exactly to March, a little more doesn't.
		expect(monthGone(at("2027-02-15T00:00:00Z"))).toBeCloseTo(0.5);
		expect(budgetReached(50, 100, at("2027-02-15T00:00:00Z"))).toEqual({ kind: "not-this-month" });
		expect(budgetReached(56, 100, at("2027-02-15T00:00:00Z"))).toEqual({
			kind: "on",
			at: at("2027-02-15T00:00:00Z") + (100 / 56 - 1) * 14 * 86_400_000,
		});
	});
});

describe("when today's events reach the daily quota", () => {
	it("goes by the UTC day", () => {
		expect(quotaReached(500_000, 1_000_000, at("2026-11-04T06:00:00Z"))).toEqual({
			kind: "on",
			at: at("2026-11-04T12:00:00Z"),
		});
		expect(quotaReached(250_000, 1_000_000, at("2026-11-04T06:00:00Z"))).toEqual({
			kind: "not-today",
		});
		expect(quotaReached(1_000_000, 1_000_000, at("2026-11-04T06:00:00Z"))).toEqual({
			kind: "reached",
		});
		expect(quotaReached(10, 1_000_000, at("2026-11-04T00:10:00Z"))).toBeNull();
	});
});
