/**
 * Sessions, through DuckDB, held to PostHog's cases in
 * `posthog/hogql/database/schema/test/test_sessions_v3.py` at 6e7cc9f.
 */

import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { LOCAL_CATALOG } from "./catalog.ts";
import { built } from "./common.ts";
import type { ChannelRule } from "./channels.ts";
import { checkDialect } from "./dialect.ts";
import { type Made, madeEngine, sessionId } from "./made.fixture.ts";
import { domainSql, pathSql, sessionsCtes } from "./sessions.ts";

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const WINDOW = { from: new Date("2023-11-01T00:00:00Z"), to: new Date("2024-01-01T00:00:00Z") };

async function sessions(
	events: Made[],
	columns: string,
	options: { bounceSeconds?: number; channel?: boolean; rules?: ChannelRule[] } = {},
): Promise<Array<Record<string, unknown>>> {
	const b = built({
		project: "test",
		catalog: LOCAL_CATALOG,
		dialect: "duckdb",
		channel_rules: options.rules,
	});
	const { ctes } = sessionsCtes(WINDOW, b, options);
	const { engine, done } = madeEngine(events);
	try {
		const sql = `WITH ${ctes.join(",\n")} SELECT ${columns} FROM sessions ORDER BY sid`;
		const plan = { sql, reads: [], tables: ["events"], source: "raw" as const, scans: [] };
		return (await engine.run(plan)).rows;
	} finally {
		done();
	}
}

const view = (
	person: string,
	session: string,
	at: string,
	properties: Record<string, unknown> = {},
): Made => ({
	person,
	event: "$pageview",
	at,
	session,
	properties,
});

describe("the sessions SQL", () => {
	it("is SQL Basin SQL runs", () => {
		const b = built({ project: "test", dialect: "r2sql" });
		const { ctes } = sessionsCtes(WINDOW, b, { channel: true });
		expect(checkDialect(`WITH ${ctes.join(",\n")} SELECT * FROM sessions`)).toEqual([]);
	});

	it("is SQL Basin SQL runs with a project's own channel types", () => {
		const ops = ["exact", "is_not", "is_set", "is_not_set"] as const;
		const more = ["icontains", "not_icontains", "regex", "not_regex"] as const;
		const rules: ChannelRule[] = [
			{
				channel_type: "Mine",
				combiner: "AND",
				items: ops.map((op) => ({ key: "utm_source", op, value: "a" })),
			},
			{
				channel_type: "Theirs",
				combiner: "OR",
				items: more.map((op) => ({ key: "pathname", op, value: ["a", "b"] })),
			},
		];
		const b = built({ project: "test", dialect: "r2sql", channel_rules: rules });
		const { ctes } = sessionsCtes(WINDOW, b, { channel: true });
		expect(checkDialect(`WITH ${ctes.join(",\n")} SELECT * FROM sessions`)).toEqual([]);
	});
});

describe.skipIf(!hasDuckDb())("sessions, as PostHog's tests have them", () => {
	it("counts each kind of event: test_counts", async () => {
		const s = sessionId(1);
		const events: Made[] = [
			view("d1", s, "2023-12-02"),
			...["$autocapture", "$autocapture", "$screen", "$screen", "$screen"].map((event): Made => ({
				person: "d1",
				event,
				at: "2023-12-02",
				session: s,
			})),
		];
		expect(await sessions(events, "pageviews, autocaptures, screens")).toEqual([
			{ pageviews: 1, autocaptures: 2, screens: 3 },
		]);
	});

	it("counts an event stored five times once: test_idempotent_event_counts", async () => {
		const s = sessionId(1);
		const events: Made[] = ["$pageview", "$autocapture", "$screen"].flatMap((event) =>
			Array.from({ length: 5 }, (): Made => ({
				person: "d1",
				event,
				at: "2023-12-02",
				session: s,
				id: event,
			})),
		);
		expect(await sessions(events, "pageviews, autocaptures, screens")).toEqual([
			{ pageviews: 1, autocaptures: 1, screens: 1 },
		]);
	});

	it("counts none of other events: test_empty_counts", async () => {
		const events: Made[] = [
			{ person: "d1", event: "other_event", at: "2023-12-02", session: sessionId(1) },
		];
		expect(await sessions(events, "pageviews, autocaptures, screens")).toEqual([
			{ pageviews: 0, autocaptures: 0, screens: 0 },
		]);
	});

	it("counts views to two, and autocaptures: test_page_screen_autocapture_count_up_to", async () => {
		const at = "2023-12-02";
		const s = Array.from({ length: 6 }, (_, i) => sessionId(i + 1));
		const events: Made[] = [
			view("d1", s[0] as string, at),
			view("d1", s[0] as string, "2023-12-02T00:00:01"),
			view("d1", s[1] as string, at),
			{ person: "d1", event: "$autocapture", at, session: s[1] },
			view("d1", s[2] as string, at),
			...Array.from({ length: 4 }, (): Made => view("d1", s[3] as string, at)),
			{ person: "d1", event: "$screen", at, session: s[4] },
			{ person: "d1", event: "$autocapture", at, session: s[5] },
		];
		const rows = await sessions(
			events,
			"least(views, 2) AS up_to, autocaptures > 0 AS has_autocapture",
		);
		expect(rows.map((r) => [r.up_to, r.has_autocapture])).toEqual([
			[2, false],
			[1, true],
			[1, false],
			[2, false],
			[1, false],
			[0, true],
		]);
	});

	it("bounces as PostHog does: test_bounce_rate", async () => {
		const s = Array.from({ length: 7 }, (_, i) => sessionId(i + 1));
		const url = (n: number) => ({ $current_url: `https://example.com/${n}` });
		const events: Made[] = [
			view("d1", s[0] as string, "2023-12-02", url(1)),
			view("d1", s[0] as string, "2023-12-03", url(2)),
			view("d1", s[1] as string, "2023-12-12", url(3)),
			view("d2", s[2] as string, "2023-12-11", url(4)),
			view("d3", s[3] as string, "2023-12-11", url(5)),
			{ person: "d3", event: "$autocapture", at: "2023-12-11", session: s[3], properties: url(5) },
			view("d4", s[4] as string, "2023-12-11T12:00:00", url(6)),
			{
				person: "d4",
				event: "$pageleave",
				at: "2023-12-11T12:00:01",
				session: s[4],
				properties: url(6),
			},
			view("d5", s[5] as string, "2023-12-11T12:00:00", url(7)),
			{
				person: "d5",
				event: "$pageleave",
				at: "2023-12-11T12:00:11",
				session: s[5],
				properties: url(7),
			},
			{
				person: "d6",
				event: "autocapture",
				at: "2023-12-11T12:00:00",
				session: s[6],
				properties: url(7),
			},
		];
		expect((await sessions(events, "is_bounce")).map((r) => r.is_bounce)).toEqual([
			0,
			1,
			1,
			0,
			1,
			0,
			null,
		]);
	});

	it("bounces under a duration of its own: test_custom_bounce_rate_duration", async () => {
		const s = sessionId(1);
		const events: Made[] = [
			view("d4", s, "2023-12-11T12:00:00"),
			{ person: "d4", event: "$pageleave", at: "2023-12-11T12:00:15", session: s },
		];
		expect(await sessions(events, "is_bounce")).toEqual([{ is_bounce: 0 }]);
		expect(await sessions(events, "is_bounce", { bounceSeconds: 10 })).toEqual([{ is_bounce: 0 }]);
		expect(await sessions(events, "is_bounce", { bounceSeconds: 30 })).toEqual([{ is_bounce: 1 }]);
	});

	it("keeps the last external click: test_last_external_click_url", async () => {
		const s = sessionId(1);
		const events: Made[] = [1, 2].map((n) => ({
			person: "d1",
			event: "$autocapture",
			at: `2023-12-02T00:00:0${n}`,
			session: s,
			properties: { $external_click_url: `https://example.com/${n}` },
		}));
		expect(await sessions(events, "last_external_click_url")).toEqual([
			{ last_external_click_url: "https://example.com/2" },
		]);
	});

	it("has entry and end pages and a duration: test_can_use_v1_and_v2_fields", async () => {
		const events: Made[] = [
			view("d1", sessionId(1), "2023-12-02", {
				$current_url: "https://example.com/pathname",
				$pathname: "/pathname",
			}),
		];
		expect(await sessions(events, "duration, end_url, end_pathname, entry_pathname")).toEqual([
			{
				duration: 0,
				end_url: "https://example.com/pathname",
				end_pathname: "/pathname",
				entry_pathname: "/pathname",
			},
		]);
	});

	it("has a channel type: test_channel_type", async () => {
		const events: Made[] = [view("d1", sessionId(1), "2023-12-02", { gad_source: "1" })];
		expect(await sessions(events, "channel_type", { channel: true })).toEqual([
			{ channel_type: "Paid Search" },
		]);
	});

	it("takes its entry from its first view, before any other event", async () => {
		const s = sessionId(1);
		const events: Made[] = [
			{
				person: "d1",
				event: "$feature_flag_called",
				at: "2023-12-02T10:00:00",
				session: s,
				properties: { $referring_domain: "$direct", $current_url: "https://ex.com/flag" },
			},
			view("d1", s, "2023-12-02T10:00:05", {
				utm_source: "google",
				utm_medium: "cpc",
				gad_source: "1",
				$referring_domain: "google.com",
				$current_url: "https://ex.com/landing",
			}),
		];
		expect(
			await sessions(events, "entry_url, entry_utm_source, entry_referring_domain, channel_type", {
				channel: true,
			}),
		).toEqual([
			{
				entry_url: "https://ex.com/landing",
				entry_utm_source: "google",
				entry_referring_domain: "google.com",
				channel_type: "Paid Search",
			},
		]);
	});

	it("makes no session of an id that is not a UUIDv7", async () => {
		const events: Made[] = [
			view("d1", "legacy-session", "2023-12-02"),
			view("d1", "0190aa00-0000-4000-8000-000000000001", "2023-12-02"),
			view("d1", sessionId(1).toUpperCase(), "2023-12-02"),
		];
		expect(await sessions(events, "sid")).toEqual([{ sid: sessionId(1) }]);
	});
});

/** One rule of one condition, as PostHog's test writes most of them. */
const rule = (
	channel_type: string,
	key: ChannelRule["items"][number]["key"],
	op: ChannelRule["items"][number]["op"],
	value: string | string[],
): ChannelRule => ({ channel_type, combiner: "AND", items: [{ key, op, value }] });

describe.skipIf(!hasDuckDb())("a project's own channel types: test_custom_channel_type", () => {
	const channel = async (properties: Record<string, unknown>, rules: ChannelRule[]) => {
		const events = [view("d1", sessionId(1), "2023-12-02", properties)];
		const rows = await sessions(events, "channel_type", { channel: true, rules });
		return rows[0]?.channel_type;
	};

	it("names a UTM source's channel", async () => {
		expect(
			await channel({ utm_source: "test" }, [rule("Test", "utm_source", "exact", "test")]),
		).toBe("Test");
	});

	it("takes a list of values, any of which holds", async () => {
		const rules = [rule("Test", "utm_source", "exact", ["test", "test2"])];
		expect(await channel({ utm_source: "test" }, rules)).toBe("Test");
	});

	it("takes a list of one value", async () => {
		const rules = [rule("Test", "utm_source", "exact", ["test"])];
		expect(await channel({ utm_source: "test" }, rules)).toBe("Test");
	});

	it("holds a rule to all its conditions", async () => {
		const rules: ChannelRule[] = [
			{
				channel_type: "Test",
				combiner: "AND",
				items: [
					{ key: "utm_source", op: "exact", value: "s" },
					{ key: "utm_medium", op: "exact", value: "m" },
				],
			},
		];
		expect(await channel({ utm_source: "s", utm_medium: "m" }, rules)).toBe("Test");
		// Not PostHog's case: one condition of two is not enough, but is for `OR`.
		expect(await channel({ utm_source: "s", utm_medium: "x" }, rules)).toBe("Unknown");
		const any = [{ ...(rules[0] as ChannelRule), combiner: "OR" as const }];
		expect(await channel({ utm_source: "s", utm_medium: "x" }, any)).toBe("Test");
	});

	it("takes the first rule that holds", async () => {
		const rules = [
			rule("Test1", "utm_source", "exact", "1"),
			rule("Test2", "utm_source", "exact", "2"),
		];
		expect(await channel({ utm_source: "2" }, rules)).toBe("Test2");
	});

	it("reads the entry page's path", async () => {
		const rules = [rule("Test", "pathname", "exact", "/some/path")];
		expect(await channel({ $current_url: "https://www.google.com/some/path" }, rules)).toBe("Test");
	});

	it("reads its host, without a port", async () => {
		const rules = [rule("Test", "hostname", "exact", "google.com")];
		expect(await channel({ $current_url: "https://google.com/some/path" }, rules)).toBe("Test");
		expect(await channel({ $current_url: "https://google.com:3000/some/path" }, rules)).toBe(
			"Test",
		);
	});

	it("reads its URL", async () => {
		const rules = [rule("Test", "url", "icontains", "/some/path")];
		expect(await channel({ $current_url: "https://www.google.com/some/path" }, rules)).toBe("Test");
	});

	it("leaves the default rules where none holds", async () => {
		const rules = [rule("Test", "utm_source", "exact", "test")];
		expect(await channel({ utm_source: "google", gad_source: "1" }, rules)).toBe("Paid Search");
	});

	it("compares the source as sent, not lowercased", async () => {
		const rules = [rule("Test", "utm_source", "exact", "Test")];
		expect(await channel({ utm_source: "Test" }, rules)).toBe("Test");
		expect(await channel({ utm_source: "test" }, rules)).toBe("Unknown");
	});
});

describe.skipIf(!hasDuckDb())("ClickHouse's path() and domain()", () => {
	it("cut a URL as ClickHouse does", () => {
		const b = built({ project: "test", dialect: "duckdb" });
		const urls = [
			"https://a.com",
			"https://a.com/",
			"/landing",
			"https://a.com/x?y=1#z",
			"https://google.com:3000/x",
			"https://user@www.example.com/p",
			"example.com/path",
			"http://localhost:8000/x",
		];
		const select = urls
			.map((url, i) => `${pathSql(`'${url}'`, b)} AS p${i}, ${domainSql(`'${url}'`)} AS d${i}`)
			.join(", ");
		const [row] = JSON.parse(
			execFileSync("duckdb", ["-json"], { input: `SELECT ${select};`, encoding: "utf8" }),
		);
		expect(urls.map((_, i) => [row[`p${i}`], row[`d${i}`]])).toEqual([
			["", "a.com"],
			["/", "a.com"],
			["", ""],
			["/x", "a.com"],
			["/x", "google.com"],
			["/p", "www.example.com"],
			["", "example.com"],
			["/x", ""],
		]);
	});
});
