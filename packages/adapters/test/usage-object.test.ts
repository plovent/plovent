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

	it("counts recorded sessions toward each experiment arm's day, each once, up to its share", async () => {
		const usage = objectUsage(env.USAGE, project());
		const day = utcDay(HOUR);
		const entry = (arm: string, session: number) => `hero\u0000${arm}\u0000s${session}`;
		const first = Array.from({ length: 3 }, (_, i) => entry("test", i));
		expect(await usage.addArms?.(day, [...first, entry("control", 0)], 3)).toEqual([
			"hero\u0000test",
		]);
		// The same sessions again are counted once; past its share none more is kept.
		expect(await usage.addArms?.(day, [...first, entry("test", 9)], 3)).toEqual(["hero\u0000test"]);
		expect(await usage.addArms?.(day, [entry("control", 1), entry("control", 1)], 3)).toEqual([
			"hero\u0000test",
		]);
		expect(await usage.addArms?.(day, [entry("control", 2)], 3)).toEqual([
			"hero\u0000control",
			"hero\u0000test",
		]);
		// Past its share none was kept: four would fill a share of four.
		expect(await usage.addArms?.(day, [], 4)).toEqual([]);
		// The day says them, at the deployment's share: three are not 20.
		expect((await usage.day(day)).arms_full).toBeUndefined();
		// The next day starts again, and the day before it goes.
		expect(await usage.addArms?.("2026-10-18", [entry("test", 0)], 1)).toEqual(["hero\u0000test"]);
		expect(await usage.addArms?.(day, [], 3)).toEqual([]);
	});

	it("adds each batch's rows to its day in bytes, and says them with the day's total", async () => {
		const usage = objectUsage(env.USAGE, project());
		const day = utcDay(HOUR);
		expect(await usage.addEvents(day, 10, undefined, 0, undefined, 40_000)).toEqual({
			events: 10,
			sample: 1,
			bytes: 40_000,
		});
		// One without bytes adds none, and the day says what it had.
		expect(await usage.addEvents(day, 5)).toEqual({ events: 15, sample: 1, bytes: 40_000 });
		expect(await usage.addEvents(day, 1, undefined, 0, undefined, 2_500.4)).toMatchObject({
			bytes: 42_500,
		});
		expect(await usage.day(day)).toEqual({ events: 16, sample: 1, bytes: 42_500 });
		// Another day has none, and says none; and they go with their day, past the 92 kept.
		expect(await usage.day("2026-10-17")).toEqual({ events: 0, sample: 1 });
		await usage.addEvents("2027-06-01", 1);
		expect(await usage.day(day)).toEqual({ events: 0, sample: 1 });
	});

	it("forgets days past the bot audit's 92, which reads their totals", async () => {
		const usage = objectUsage(env.USAGE, project());
		await usage.addEvents("2026-07-01", 9);
		await usage.addEvents("2026-08-20", 2);
		await usage.addEvents("2026-10-16", 1);
		expect(await usage.events("2026-07-01")).toBe(0);
		expect(await usage.events("2026-08-20")).toBe(2);
	});

	it("adds each batch to its month too, and keeps it past the days it forgets", async () => {
		const usage = objectUsage(env.USAGE, project());
		await usage.addEvents("2026-07-01", 9);
		await usage.addEvents("2026-10-28", 1);
		await usage.addEvents("2026-11-01", 4);
		// The 1st of July forgotten as a day, kept in its month.
		expect(await usage.spending("2026-07", "2026-06-01")).toEqual({
			events: 9,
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
			names: [],
			networks: [],
			taken: [{ day, events: 21 }],
			samples: [sample("dropped", "ua_bot", HOUR)],
		});
	});

	it("adds each day's events by bot and by network, the first 50 of each and the rest together", async () => {
		const usage = objectUsage(env.USAGE, project());
		const day = utcDay(HOUR);
		const names = Array.from({ length: 49 }, (_, i) => ({
			verdict: "dropped" as const,
			name: `Bot${i}`,
			reason: "ua_bot",
			events: 1,
		}));
		await usage.addEvents(day, 100, undefined, 0, {
			counts: [{ verdict: "dropped", reason: "ua_bot", events: 52 }],
			names: [
				{ verdict: "dropped", name: "Googlebot", reason: "cloudflare_verified_bot", events: 3 },
				...names,
			],
			networks: [
				{ verdict: "dropped", asn: 15169, as_organization: "Google LLC", events: 3 },
				{ verdict: "dropped", asn: null, as_organization: null, events: 49 },
			],
			samples: [],
		});
		// A name past the day's 50 is the rest's; one already counted is still its own.
		await usage.addEvents(day, 0, undefined, 0, {
			counts: [
				{ verdict: "dropped", reason: "ua_http_client", events: 4 },
				{ verdict: "refused", reason: "rate_client", events: 9 },
			],
			names: [
				{ verdict: "dropped", name: "curl", reason: "ua_http_client", events: 4 },
				{ verdict: "dropped", name: "", reason: "ua_bot", events: 0 },
				{ verdict: "refused", name: "Googlebot", reason: "rate_client", events: 9 },
			],
			networks: [
				{ verdict: "dropped", asn: 14061, as_organization: "DigitalOcean, LLC", events: 4 },
				{ verdict: "refused", asn: 15169, as_organization: null, events: 9 },
			],
			samples: [],
		});
		const audit = await usage.bots(day);
		expect(
			audit.names.filter((row) => row.name !== null && row.name.startsWith("Bot")),
		).toHaveLength(49);
		expect(audit.names.filter((row) => !row.name?.startsWith("Bot"))).toEqual([
			{ day, verdict: "dropped", name: null, reason: "ua_http_client", events: 4 },
			{ day, verdict: "dropped", name: "Googlebot", reason: "cloudflare_verified_bot", events: 3 },
			{ day, verdict: "refused", name: "Googlebot", reason: "rate_client", events: 9 },
		]);
		// 50 networks a day too; one with no ASN is unknown, never the rest.
		expect(audit.networks).toEqual([
			{
				day,
				verdict: "dropped",
				asn: null,
				as_organization: null,
				other: false,
				events: 49,
			},
			{
				day,
				verdict: "dropped",
				asn: 14061,
				as_organization: "DigitalOcean, LLC",
				other: false,
				events: 4,
			},
			{
				day,
				verdict: "dropped",
				asn: 15169,
				as_organization: "Google LLC",
				other: false,
				events: 3,
			},
			{
				day,
				verdict: "refused",
				asn: 15169,
				as_organization: null,
				other: false,
				events: 9,
			},
		]);
		// Stored, and left out: what shares are of.
		expect(audit.taken).toEqual([{ day, events: 156 }]);
	});

	it("caps networks at 50 a day, and reads a range of days", async () => {
		const usage = objectUsage(env.USAGE, project());
		const day = utcDay(HOUR);
		const next = utcDay(HOUR + 86_400_000);
		await usage.addEvents(day, 0, undefined, 0, {
			counts: [{ verdict: "marked", reason: "datacenter", events: 55 }],
			names: [{ verdict: "marked", name: "datacenter", reason: "datacenter", events: 55 }],
			networks: Array.from({ length: 55 }, (_, i) => ({
				verdict: "marked" as const,
				asn: 64_500 + i,
				as_organization: `Host ${i}`,
				events: 1,
			})),
			samples: [],
		});
		await usage.addEvents(next, 3, undefined, 2, {
			counts: [{ verdict: "dropped", reason: "ua_bot", events: 1 }],
			names: [{ verdict: "dropped", name: "AhrefsBot", reason: "ua_bot", events: 1 }],
			networks: [{ verdict: "dropped", asn: 64_599, as_organization: "Host 99", events: 1 }],
			samples: [],
		});
		const first = await usage.bots(day, day);
		expect(first.networks.filter((row) => row.other)).toEqual([
			{ day, verdict: "marked", asn: null, as_organization: null, other: true, events: 5 },
		]);
		expect(first.networks).toHaveLength(51);
		// The next day has room of its own.
		const second = await usage.bots(next, next);
		expect(second.names).toEqual([
			{ day: next, verdict: "dropped", name: "AhrefsBot", reason: "ua_bot", events: 1 },
		]);
		expect(second.networks).toMatchObject([{ asn: 64_599, other: false, events: 1 }]);
		expect(second.taken).toEqual([{ day: next, events: 6 }]);
		expect(second.days).toHaveLength(1);
		expect((await usage.bots(day)).taken).toEqual([{ day: next, events: 6 }]);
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
