/**
 * Which days a Search Console read asks for: from the last day held, read
 * again, or 480 days back, whichever is later, to three days ago, Pacific;
 * a first read spread 60 days a run over the search types in order, AI
 * Overviews and AI Mode's last, from May 18, 2026. After PostHog's window
 * tests (MIT), by behaviour.
 */

import { describe, expect, it } from "vitest";
import { caughtUp, iterDays, pacificDay, planWindows, resolveWindow, shiftDay } from "./types.ts";

const TODAY = "2026-04-30";

describe("a search type's window", () => {
	it.each([
		// Never read: the whole history.
		[null, shiftDay(TODAY, -480)],
		// Read long ago: held to the history's floor.
		[shiftDay(TODAY, -10_000), shiftDay(TODAY, -480)],
		// Read recently: from that day, read again.
		[shiftDay(TODAY, -10), shiftDay(TODAY, -10)],
		["2026-04-15", "2026-04-15"],
		// A timestamp is taken as its day.
		["2026-04-15T12:00:00Z", "2026-04-15"],
	])("held through %s starts on %s and ends three days ago", (held, from) => {
		expect(resolveWindow(held, TODAY)).toEqual({ from, to: "2026-04-27" });
	});

	it("lists the days between, none where the start is after the end", () => {
		expect(iterDays("2026-04-01", "2026-04-03")).toEqual([
			"2026-04-01",
			"2026-04-02",
			"2026-04-03",
		]);
		expect(iterDays("2026-04-05", "2026-04-01")).toEqual([]);
	});

	it("counts days in Search Console's zone: Pacific", () => {
		// 05:30 UTC on the 1st is still the 30th in Los Angeles.
		expect(pacificDay(Date.parse("2026-05-01T05:30:00Z"))).toBe("2026-04-30");
	});
});

describe("a run's windows", () => {
	it("spreads a first read over runs, 60 days each, each search type in turn", () => {
		const fresh = { search_types: ["web", "image"] as const, read_through: {} };
		const first = planWindows({ ...fresh, search_types: [...fresh.search_types] }, TODAY);
		expect(first).toEqual([
			{ search_type: "web", from: shiftDay(TODAY, -480), to: shiftDay(TODAY, -421) },
		]);
		const later = planWindows(
			{ search_types: ["web", "image"], read_through: { web: "2026-04-20" } },
			TODAY,
		);
		expect(later).toEqual([
			{ search_type: "web", from: "2026-04-20", to: "2026-04-27" },
			{ search_type: "image", from: shiftDay(TODAY, -480), to: shiftDay(TODAY, -429) },
		]);
	});

	it("reads two days a day once caught up: the last one held again, and the next", () => {
		const held = { search_types: ["web" as const], read_through: { web: "2026-04-26" } };
		expect(planWindows(held, TODAY)).toEqual([
			{ search_type: "web", from: "2026-04-26", to: "2026-04-27" },
		]);
		expect(caughtUp(held, TODAY)).toBe(false);
		expect(caughtUp({ ...held, read_through: { web: "2026-04-27" } }, TODAY)).toBe(true);
	});
});

describe("AI Overviews and AI Mode's window", () => {
	const today = "2026-12-13";

	it("comes after the search types, from May 18, 2026 at the earliest, in the same days a run", () => {
		const web = { search_types: ["web" as const], read_through: { web: "2026-12-09" } };
		expect(planWindows(web, today)).toEqual([
			{ search_type: "web", from: "2026-12-09", to: "2026-12-10" },
			{ search_type: "web", scope: "generative_ai", from: "2026-05-18", to: "2026-07-14" },
		]);
		expect(caughtUp(web, today)).toBe(false);
		const held = { ...web, read_through: { web: "2026-12-10", generative_ai: "2026-12-09" } };
		expect(planWindows(held, today)).toEqual([
			{ search_type: "web", from: "2026-12-10", to: "2026-12-10" },
			{ search_type: "web", scope: "generative_ai", from: "2026-12-09", to: "2026-12-10" },
		]);
		expect(
			caughtUp(
				{ ...held, read_through: { ...held.read_through, generative_ai: "2026-12-10" } },
				today,
			),
		).toBe(true);
	});

	it("is read only with `web`, and not at all before its first day comes", () => {
		expect(
			planWindows({ search_types: ["image"], read_through: { image: "2026-12-10" } }, today),
		).toEqual([{ search_type: "image", from: "2026-12-10", to: "2026-12-10" }]);
		expect(resolveWindow(null, today, "2026-05-18")).toEqual({
			from: "2026-05-18",
			to: "2026-12-10",
		});
		// Before May 21, 2026, three days back is before the first day: nothing to read, nothing owed.
		expect(
			planWindows({ search_types: ["web"], read_through: { web: "2026-05-16" } }, "2026-05-19"),
		).toEqual([{ search_type: "web", from: "2026-05-16", to: "2026-05-16" }]);
		expect(
			caughtUp({ search_types: ["web"], read_through: { web: "2026-05-16" } }, "2026-05-19"),
		).toBe(true);
	});
});
