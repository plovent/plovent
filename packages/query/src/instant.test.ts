import { describe, expect, it } from "vitest";
import { instantAt, parseInstant, wallTimeAt } from "./instant.ts";
import { Zone } from "./zone.ts";

describe("an instant from a request", () => {
	it("is epoch milliseconds, as a number or as digits", () => {
		expect(parseInstant(1790000000000)).toBe(1790000000000);
		expect(parseInstant("1790000000000")).toBe(1790000000000);
	});

	it("is an ISO 8601 date, or a date-time with an offset", () => {
		expect(parseInstant("2026-09-21")).toBe(Date.parse("2026-09-21T00:00:00Z"));
		expect(parseInstant("2026-09-21T09:30:00+02:00")).toBe(Date.parse("2026-09-21T07:30:00Z"));
		expect(parseInstant("2026-09-21T09:30:00.250Z")).toBe(Date.parse("2026-09-21T09:30:00.250Z"));
	});

	it("is nothing without an offset, which would be two instants on two machines", () => {
		expect(parseInstant("2026-09-21T09:30:00")).toBeNull();
	});

	it("is nothing that is not a time, or past what R2 SQL can write", () => {
		for (const value of ["yesterday", "", -1, 1.5, "10000-01-01", null, undefined, {}]) {
			expect(parseInstant(value), String(value)).toBeNull();
		}
		expect(parseInstant(Date.parse("9999-12-31T23:59:59.999Z") + 1)).toBeNull();
	});
});

describe("a date-time without an offset, as a date filter reads one", () => {
	const la = { now: 0, weekStart: "sunday" as const, zone: Zone.of("America/Los_Angeles") };

	it("is a wall time in the clock's zone, as PostHog reads one in the team's", () => {
		expect(wallTimeAt("2026-03-19 07:00:00", la)).toBe(Date.parse("2026-03-19T14:00:00Z"));
		expect(wallTimeAt("2026-03-19T07:00", la)).toBe(Date.parse("2026-03-19T14:00:00Z"));
		expect(wallTimeAt("2026-03-19 07:00:00", {})).toBe(Date.parse("2026-03-19T07:00:00Z"));
	});

	it("is no instant anywhere else", () => {
		expect(instantAt("2026-03-19 07:00:00", "from", la)).toBeNull();
		expect(instantAt("2026-03-19T07:00:00", "from", la)).toBeNull();
	});

	it("is nothing with an offset, or for a wall time no calendar has", () => {
		for (const value of [
			"2026-03-19T07:00:00Z",
			"2026-03-19",
			"2026-02-30 10:00:00",
			"2026-03-19 24:00:00",
			"2026-03-19 10:60:00",
		]) {
			expect(wallTimeAt(value, la), value).toBeNull();
		}
	});
});
