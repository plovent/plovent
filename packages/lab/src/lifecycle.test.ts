import { describe, expect, it } from "vitest";
import { MAX_HELD_EVENTS } from "./driver.ts";
import { PARTIAL_EVERY_MS, partialDue, restartWarnings } from "./lifecycle.ts";
import type { Restart, Summary } from "./summary.ts";

const worker = (restarts: Restart[] = []): Summary["workers"][string] => ({
	region: "wnam",
	requests: 1,
	events: 1,
	ticks: 1,
	lostState: restarts.length,
	restarts,
});
const restart = (at: number, heldEvents = 100): Restart => ({
	at,
	lastTickAt: at - 30_000,
	scenario: "browser-bounce",
	stage: 0,
	heldVisits: 10,
	heldEvents,
});

describe("a load object's partials", () => {
	it("are due a minute after the last, so a restart loses at most that", () => {
		expect(partialDue(0, 1_000)).toBe(false);
		expect(partialDue(0, PARTIAL_EVERY_MS)).toBe(true);
		expect(PARTIAL_EVERY_MS).toBe(60_000);
	});
});

describe("what restarts say of their cause", () => {
	const minute = Date.parse("2026-10-29T18:40:00Z");

	it("says nothing where nothing restarted", () => {
		expect(restartWarnings({ a: worker() })).toEqual([]);
	});

	it("calls many objects restarting together Cloudflare's doing", () => {
		const workers: Summary["workers"] = {};
		for (let i = 0; i < 100; i++)
			workers[`w${i}`] = worker(i < 30 ? [restart(minute + i * 100)] : []);
		const warnings = restartWarnings(workers);
		expect(
			warnings.some((one) => one.includes("30 of 100 load objects restarted within the minute")),
		).toBe(true);
	});

	it("points at memory where restarts held close to the cap", () => {
		const warnings = restartWarnings({ a: worker([restart(minute, MAX_HELD_EVENTS)]) });
		expect(warnings.some((one) => one.includes("memory is the likely cause"))).toBe(true);
	});
});
