/**
 * `UsageDO`, a project's days and hours, in workerd's SQLite under
 * Cloudflare's limits: what the daily quota and the source map budget are
 * kept in (API.md §3.10, §5.22).
 */

import { objectUsage, utcDay } from "@plovent/adapters";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const HOUR = Date.UTC(2026, 9, 16, 12);
let n = 0;
/** A project of its own per test: objects outlive a test in the pool. */
const project = () => `usage-${Date.now()}-${n++}`;

describe("UsageDO", () => {
	it("adds each batch to its day, and says the day's total", async () => {
		const usage = objectUsage(env.USAGE, project());
		const day = utcDay(HOUR);
		expect(await usage.events(day)).toBe(0);
		expect(await usage.addEvents(day, 120)).toBe(120);
		expect(await usage.addEvents(day, 5)).toBe(125);
		expect(await usage.events(day)).toBe(125);
		// Another day, its own.
		expect(await usage.addEvents("2026-10-17", 1)).toBe(1);
		expect(await usage.events(day)).toBe(125);
	});

	it("forgets days a week past", async () => {
		const usage = objectUsage(env.USAGE, project());
		await usage.addEvents("2026-10-01", 9);
		await usage.addEvents("2026-10-16", 1);
		expect(await usage.events("2026-10-01")).toBe(0);
	});

	it("takes fetches from an hour while its fetches and bytes last", async () => {
		const usage = objectUsage(env.USAGE, project());
		expect(await usage.takeFetch(HOUR, 2, 1_000)).toBe(1_000);
		await usage.addFetchBytes(HOUR, 300);
		expect(await usage.takeFetch(HOUR, 2, 1_000)).toBe(700);
		expect(await usage.takeFetch(HOUR, 2, 1_000)).toBeNull();
		// The next hour is its own.
		expect(await usage.takeFetch(HOUR + 3_600_000, 2, 1_000)).toBe(1_000);
	});

	it("refuses the rest of an hour whose bytes are spent", async () => {
		const usage = objectUsage(env.USAGE, project());
		expect(await usage.takeFetch(HOUR, 10, 100)).toBe(100);
		await usage.addFetchBytes(HOUR, 100);
		expect(await usage.takeFetch(HOUR, 10, 100)).toBeNull();
	});
});
