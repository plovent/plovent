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
		expect(await usage.addEvents(day, 120)).toEqual({ events: 120, sample: 1 });
		expect(await usage.addEvents(day, 5)).toEqual({ events: 125, sample: 1 });
		expect(await usage.events(day)).toBe(125);
		// Another day, its own.
		expect(await usage.addEvents("2026-10-17", 1)).toEqual({ events: 1, sample: 1 });
		expect(await usage.events(day)).toBe(125);
	});

	it("forgets days a week past", async () => {
		const usage = objectUsage(env.USAGE, project());
		await usage.addEvents("2026-10-01", 9);
		await usage.addEvents("2026-10-16", 1);
		expect(await usage.events("2026-10-01")).toBe(0);
	});

	it("adds each batch to its month too, and keeps it past the days it forgets", async () => {
		const usage = objectUsage(env.USAGE, project());
		await usage.addEvents("2026-10-01", 9);
		await usage.addEvents("2026-10-28", 1);
		await usage.addEvents("2026-11-01", 4);
		// The 1st forgotten as a day, kept in its month.
		expect(await usage.spending("2026-10", "2026-09-01")).toEqual({
			events: 10,
			blocks: 0,
			byte_months: 0,
			ai_usd: 0,
			days: [
				{ day: "2026-10-28", events: 1 },
				{ day: "2026-11-01", events: 4 },
			],
		});
		expect(await usage.spending("2026-11", "2026-11-01")).toEqual({
			events: 4,
			blocks: 0,
			byte_months: 0,
			ai_usd: 0,
			days: [{ day: "2026-11-01", events: 4 }],
		});
		expect((await usage.spending("2026-09", "2026-11-02")).events).toBe(0);
	});

	it("adds what else was kept to its month: recordings' blocks and bytes, AI evaluations' cost", async () => {
		const usage = objectUsage(env.USAGE, project());
		await usage.addEvents("2026-11-01", 4, { blocks: 2, byte_months: 1_500.5, ai_usd: 0.125 });
		await usage.addEvents("2026-11-02", 1, { blocks: 1, byte_months: 0.5, ai_usd: 0.125 });
		await usage.addEvents("2026-11-02", 1);
		expect(await usage.spending("2026-11", "2026-11-02")).toEqual({
			events: 6,
			blocks: 3,
			byte_months: 1_501,
			ai_usd: 0.25,
			days: [{ day: "2026-11-02", events: 2 }],
		});
	});

	it("keeps one visitor in at least as many as it was told, for the rest of the day", async () => {
		const usage = objectUsage(env.USAGE, project());
		expect(await usage.day("2026-11-02")).toEqual({ events: 0, sample: 1 });
		expect(await usage.sample("2026-11-02", 4)).toBe(4);
		expect(await usage.sample("2026-11-02", 2)).toBe(4);
		expect(await usage.addEvents("2026-11-02", 3)).toEqual({ events: 3, sample: 4 });
		expect(await usage.day("2026-11-03")).toEqual({ events: 0, sample: 1 });
		// Held to a budget by the hourly check, which leaves the rate as it was.
		expect(await usage.sample("2026-11-02", 1, 250)).toBe(4);
		expect(await usage.day("2026-11-02")).toEqual({ events: 3, sample: 4, budget: 250 });
		await usage.sample("2026-11-02", 1, null);
		expect((await usage.day("2026-11-02")).budget).toBeNull();
		await usage.sample("2026-11-02", 8);
		expect(await usage.day("2026-11-02")).toEqual({ events: 3, sample: 8, budget: null });
	});

	it("holds a day's events dropped as their visitors were sampled out to its quota, not its month", async () => {
		const usage = objectUsage(env.USAGE, project());
		expect(await usage.addEvents("2026-11-02", 10, undefined, 90)).toEqual({
			events: 100,
			sample: 1,
		});
		expect(await usage.addEvents("2026-11-02", 5)).toEqual({ events: 105, sample: 1 });
		expect(await usage.events("2026-11-02")).toBe(105);
		expect(await usage.spending("2026-11", "2026-11-01")).toMatchObject({
			events: 15,
			days: [{ day: "2026-11-02", events: 15 }],
		});
	});

	it("tells of a month's mark once", async () => {
		const usage = objectUsage(env.USAGE, project());
		expect(await usage.told("2026-11", "80")).toBe(true);
		expect(await usage.told("2026-11", "80")).toBe(false);
		expect(await usage.told("2026-11", "100")).toBe(true);
		expect(await usage.told("2026-12", "80")).toBe(true);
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

describe("UsageDO's audit of what capture left out", () => {
	const sample = (verdict: "dropped" | "marked" | "refused", reason: string, at: number) => ({
		at,
		verdict,
		reasons: [reason],
		event: "$pageview",
		lib: "web",
		user_agent: "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
		host: "example.com",
		country: "US",
		asn: 15169,
		as_organization: "Google",
		cloudflare_score: null,
	});
	const DAY_MS = 86_400_000;

	it("adds each day's events by verdict and reason, those left out to the day's quota", async () => {
		const usage = objectUsage(env.USAGE, project());
		const day = utcDay(HOUR);
		expect(
			await usage.addEvents(day, 10, undefined, 0, {
				counts: [
					{ verdict: "dropped", reason: "ua_bot", events: 7 },
					{ verdict: "marked", reason: "datacenter", events: 2 },
					{ verdict: "refused", reason: "rate_client", events: 100 },
				],
				samples: [sample("dropped", "ua_bot", HOUR)],
			}),
		).toEqual({ events: 17, sample: 1 });
		await usage.addEvents(day, 0, undefined, 3, {
			counts: [{ verdict: "dropped", reason: "ua_bot", events: 1 }],
			samples: [],
		});
		// Stored, sampled out and left out as a bot's: all taken.
		expect(await usage.events(day)).toBe(21);
		expect(await usage.bots(day)).toEqual({
			days: [
				{ day, verdict: "dropped", reason: "ua_bot", events: 8 },
				{ day, verdict: "marked", reason: "datacenter", events: 2 },
				{ day, verdict: "refused", reason: "rate_client", events: 100 },
			],
			samples: [sample("dropped", "ua_bot", HOUR)],
		});
	});

	it("keeps the newest of each verdict and reason, and about three months", async () => {
		const usage = objectUsage(env.USAGE, project());
		const old = HOUR - 100 * DAY_MS;
		await usage.addEvents(utcDay(old), 0, undefined, 0, {
			counts: [{ verdict: "dropped", reason: "ua_bot", events: 4 }],
			samples: [sample("dropped", "ua_bot", old)],
		});
		const recent = HOUR - 80 * DAY_MS;
		await usage.addEvents(utcDay(recent), 0, undefined, 0, {
			counts: [{ verdict: "marked", reason: "ua_impossible", events: 1 }],
			samples: [sample("marked", "ua_impossible", recent)],
		});
		const samples = Array.from({ length: 25 }, (_, i) =>
			sample("dropped", "ua_ai_agent", HOUR + i),
		);
		await usage.addEvents(utcDay(HOUR), 0, undefined, 0, {
			counts: [{ verdict: "dropped", reason: "ua_ai_agent", events: 25 }],
			samples,
		});
		const audit = await usage.bots("2000-01-01");
		// A hundred days back is forgotten, eighty kept.
		expect(audit.days).toEqual([
			{ day: utcDay(recent), verdict: "marked", reason: "ua_impossible", events: 1 },
			{ day: utcDay(HOUR), verdict: "dropped", reason: "ua_ai_agent", events: 25 },
		]);
		expect(audit.samples.filter((s) => s.reasons[0] === "ua_ai_agent").map((s) => s.at)).toEqual(
			Array.from({ length: 20 }, (_, i) => HOUR + 24 - i),
		);
		expect(audit.samples.filter((s) => s.reasons[0] === "ua_impossible")).toHaveLength(1);
		expect(audit.samples.some((s) => s.at === old)).toBe(false);
		// Read from a day on.
		expect((await usage.bots(utcDay(HOUR))).days).toHaveLength(1);
	});
});
