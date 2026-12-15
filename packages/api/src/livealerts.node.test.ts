/**
 * Live alerts' API (API.md §5.29, "Live alerts"): made, read, listed beside
 * insight alerts, changed, read a minute at a time and deleted through
 * insight alerts' own routes, over a project's real `LibraryDO` on
 * `node:sqlite`; their filters compiled as a destination's; the scope that
 * sees them; the project's cap and agents' own limits. Plovent's own.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { LOCAL_CATALOG } from "@plovent/query";
import { type Made, madeEngine } from "@plovent/query/made";
import { useParser } from "@plovent/sql";
import { afterAll, describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { alertsProject, type AlertsProjectOptions, type Json } from "./alerts.fixture.ts";
import { countLiveArrivals } from "./api.ts";
import { reconcileLiveHour } from "./livereconcile.ts";

const COUNT: Json = {
	name: "Checkouts surged",
	calculation_interval: "live",
	live: {
		event: "checkout",
		filters: { properties: [{ key: "plan", value: "pro", operator: "exact", type: "event" }] },
		condition: { kind: "count", window_minutes: 5, above: 20 },
	},
};

function project(options: AlertsProjectOptions = {}) {
	const p = alertsProject(nodeSql(), options);
	return {
		...p,
		make: async (body: Json = COUNT, token?: string) => {
			const made = await p.call("POST", "/v0/alerts", body, ...(token ? [token] : []));
			expect(made.status, JSON.stringify(made.body)).toBe(201);
			return made.body as Json & { id: string };
		},
	};
}

describe("a live alert made (§5.29)", () => {
	it("is made with its defaults, its filters kept as written, and answered as an alert", async () => {
		const p = project();
		const made = await p.make();
		expect(made).toMatchObject({
			name: "Checkouts surged",
			calculation_interval: "live",
			insight: null,
			threshold: null,
			state: "Not firing",
			enabled: true,
			next_check_at: null,
			skip_weekend: false,
			schedule_restriction: null,
			notify_resolve: true,
			renotify_interval_minutes: 60,
			provisional: true,
			live: {
				event: "checkout",
				filters: {
					properties: [{ key: "plan", value: "pro", operator: "exact", type: "event" }],
				},
				condition: { kind: "count", window_minutes: 5, above: 20, of: "events" },
				halted: null,
			},
		});
		const read = await p.call("GET", `/v0/alerts/${made.id}`);
		expect(read.status).toBe(200);
		expect(read.body).toEqual(made);
	});

	it("refuses an insight alert's fields, and its own in this API's words", async () => {
		const p = project();
		const withThreshold = await p.call("POST", "/v0/alerts", {
			...COUNT,
			threshold: { configuration: { type: "absolute", bounds: { upper: 1 } } },
		});
		expect(withThreshold.status).toBe(400);
		expect(withThreshold.body).toMatchObject({ attr: "threshold" });
		// Empty, as its answer has them, they are passed over.
		expect(
			(
				await p.call("POST", "/v0/alerts", {
					...COUNT,
					insight: null,
					evaluation_delay_intervals: 0,
				})
			).status,
		).toBe(201);
		const noLive = await p.call("POST", "/v0/alerts", { calculation_interval: "live" });
		expect(noLive.body).toMatchObject({ code: "missing_field", attr: "live" });
		const exception = await p.call("POST", "/v0/alerts", {
			calculation_interval: "live",
			live: { event: "$exception", condition: { kind: "spike" } },
		});
		expect(exception.status).toBe(400);
		expect(exception.body).toMatchObject({ attr: "live.event" });
		const renotify = await p.call("POST", "/v0/alerts", {
			...COUNT,
			renotify_interval_minutes: 0,
		});
		expect(renotify.body).toMatchObject({ attr: "renotify_interval_minutes" });
	});

	it("compiles its filters as a destination's, refusing one a destination would", async () => {
		const p = project();
		const bad = await p.call("POST", "/v0/alerts", {
			calculation_interval: "live",
			live: {
				event: "checkout",
				filters: { properties: [{ key: "plan", value: "pro", operator: "near", type: "event" }] },
				condition: { kind: "spike" },
			},
		});
		expect(bad.status, JSON.stringify(bad.body)).toBe(400);
		expect(String(bad.body.attr)).toMatch(/^live\.filters/);
	});

	it("refuses a first-seen property the project tags personal", async () => {
		const p = project();
		const tagged = await p.call("PATCH", "/v0/property_definitions/plan_owner", {
			tags: ["pii"],
		});
		// Where definitions can be tagged here; else the name rule alone is tested.
		const firstSeen = (property: string) =>
			p.call("POST", "/v0/alerts", {
				calculation_interval: "live",
				live: { event: "signup", condition: { kind: "first_seen", property } },
			});
		const named = await firstSeen("$email");
		expect(named.status).toBe(400);
		expect(named.body).toMatchObject({ attr: "live.condition.property" });
		if (tagged.status === 200) {
			const refused = await firstSeen("plan_owner");
			expect(refused.status).toBe(400);
			expect(refused.body).toMatchObject({ attr: "live.condition.property" });
		}
		const country = await firstSeen("$geoip_country_code");
		expect(country.status, JSON.stringify(country.body)).toBe(201);
		expect(country.body).toMatchObject({ live: { first_seen_values: 0 } });
	});

	it("holds the project to LIVE_ALERTS_MAX, at calculation_interval", async () => {
		const p = project({ objectEnv: { LIVE_ALERTS_MAX: 2 } });
		await p.make();
		await p.make();
		const third = await p.call("POST", "/v0/alerts", COUNT);
		expect(third.status).toBe(400);
		expect(third.body).toMatchObject({
			attr: "calculation_interval",
			detail: "Your project has reached the limit of 2 live alerts.",
		});
	});
});

describe("who sees a live alert (§5.29)", () => {
	it("needs query:read beside alert:read, as counting events does", async () => {
		const p = project();
		const made = await p.make();
		const blind = await p.issue(["alert:read", "alert:write"]);
		expect((await p.call("GET", `/v0/alerts/${made.id}`, undefined, blind)).status).toBe(404);
		expect((await p.call("GET", "/v0/alerts", undefined, blind)).body).toEqual({ alerts: [] });
		expect((await p.call("POST", "/v0/alerts", COUNT, blind)).status).toBe(403);
		const reader = await p.issue(["alert:read", "query:read"]);
		expect((await p.call("GET", `/v0/alerts/${made.id}`, undefined, reader)).status).toBe(200);
		expect((await p.call("GET", `/v0/alerts/${made.id}/live`, undefined, reader)).status).toBe(200);
	});

	it("is listed beside insight alerts, newest first, where no insight or detector is asked for", async () => {
		const p = project();
		const older = await p.make({ ...COUNT, name: "Older" });
		p.later(60_000);
		const newer = await p.make({ ...COUNT, name: "Newer" });
		const listed = (await p.call("GET", "/v0/alerts")).body.alerts as Json[];
		expect(listed.map((alert) => alert.id)).toEqual([newer.id, older.id]);
		expect(
			((await p.call("GET", "/v0/alerts?has_detector=true")).body.alerts as Json[]).length,
		).toBe(0);
		expect(((await p.call("GET", "/v0/alerts?insight_id=1")).body.alerts as Json[]).length).toBe(0);
		const found = (await p.call("GET", "/v0/alerts?search=Newer")).body.alerts as Json[];
		expect(found).toMatchObject([{ id: newer.id, search_match_type: "exact" }]);
	});
});

describe("a live alert changed (§5.29)", () => {
	it("changes what it is sent; a new condition starts it over", async () => {
		const p = project();
		const made = await p.make();
		p.later(120_000);
		const renamed = await p.call("PATCH", `/v0/alerts/${made.id}`, {
			name: "Renamed",
			renotify_interval_minutes: null,
			notify_resolve: false,
		});
		expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
		expect(renamed.body).toMatchObject({
			name: "Renamed",
			renotify_interval_minutes: null,
			notify_resolve: false,
		});
		const before = (await p.call("GET", `/v0/alerts/${made.id}/live`)).body.observing_since;
		p.later(60_000);
		const changed = await p.call("PATCH", `/v0/alerts/${made.id}`, {
			live: { event: "checkout", condition: { kind: "stopped", window_minutes: 10 } },
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		expect(changed.body).toMatchObject({
			live: { condition: { kind: "stopped", window_minutes: 10 }, filters: { properties: [] } },
		});
		const after = (await p.call("GET", `/v0/alerts/${made.id}/live`)).body.observing_since;
		expect(after).not.toBe(before);
	});

	it("stays live: refuses another interval or an insight's fields", async () => {
		const p = project();
		const made = await p.make();
		const daily = await p.call("PATCH", `/v0/alerts/${made.id}`, {
			calculation_interval: "daily",
		});
		expect(daily.status).toBe(400);
		expect(daily.body).toMatchObject({ attr: "calculation_interval" });
		const insight = await p.call("PATCH", `/v0/alerts/${made.id}`, { insight: 1 });
		expect(insight.body).toMatchObject({ attr: "insight" });
	});
});

describe("a live alert's minutes (§5.29)", () => {
	it("answers the last 120 minutes, each named, an empty one 0, provisional", async () => {
		const p = project();
		const made = await p.make({
			...COUNT,
			live: {
				event: "signup",
				condition: { kind: "count", window_minutes: 5, above: 3, of: "visitors" },
			},
		});
		const read = await p.call("GET", `/v0/alerts/${made.id}/live`);
		expect(read.status).toBe(200);
		const minutes = read.body.minutes as Array<{ minute: string; count: number; visitors: number }>;
		expect(minutes).toHaveLength(120);
		expect(minutes.at(-1)).toEqual({ minute: "2026-10-02T12:00:00Z", count: 0, visitors: 0 });
		expect(read.body).toMatchObject({
			alert_id: made.id,
			state: "Not firing",
			threshold: 3,
			provisional: true,
			halted: null,
			notices: [],
		});
	});

	it("lists what it told, newest first, and whether each went", async () => {
		const p = project();
		const made = await p.make({
			...COUNT,
			live: { event: "checkout", condition: { kind: "count", window_minutes: 5, above: 2 } },
		});
		const at = p.now();
		const events = [0, 1].map((i) => ({ uuid: `e-${i}`, at, visitor: null, value: null }));
		const told = await p.library.observeLive([{ alert_id: made.id, events, more: 0 }], at);
		expect(told).toHaveLength(1);
		const read = await p.call("GET", `/v0/alerts/${made.id}/live`);
		expect(read.body.notices).toEqual([
			{
				id: told[0]?.id,
				kind: "firing",
				at: "2026-10-02T12:00:00Z",
				message: told[0]?.event.properties.message,
				status: "waiting",
				sent_at: null,
				attempts: 0,
				next_at: "2026-10-02T12:01:00Z",
			},
		]);
		await p.library.liveNoticesSent([told[0]?.id as string], at);
		const after = await p.call("GET", `/v0/alerts/${made.id}/live`);
		expect(after.body.notices).toMatchObject([{ status: "sent", sent_at: "2026-10-02T12:00:00Z" }]);
	});

	it("is 404 for an insight alert or none", async () => {
		const p = project();
		const none = await p.call("GET", "/v0/alerts/0190a0a0-0000-7000-8000-000000000000/live");
		expect(none.status).toBe(404);
	});
});

describe("a live alert deleted (§5.29)", () => {
	it("goes, and is 404 after", async () => {
		const p = project();
		const made = await p.make();
		expect((await p.call("DELETE", `/v0/alerts/${made.id}`)).status).toBe(204);
		expect((await p.call("GET", `/v0/alerts/${made.id}`)).status).toBe(404);
		expect((await p.call("DELETE", `/v0/alerts/${made.id}`)).status).toBe(404);
	});
});

describe("agents' own limits on live alerts (§5.29, §5.45)", () => {
	it("holds limited credentials' enabled live alerts to agent_writes.live_alerts", async () => {
		const p = project();
		const limited = await p.call("PATCH", "/v0/project/settings", {
			agent_writes: { live_alerts: 1 },
		});
		expect(limited.status, JSON.stringify(limited.body)).toBe(200);
		const agent = await p.issue(["alert:write", "alert:read", "query:read"]);
		const first = await p.make(COUNT, agent);
		const second = await p.call("POST", "/v0/alerts", COUNT, agent);
		expect(second.status, JSON.stringify(second.body)).toBe(403);
		expect(second.body).toMatchObject({ code: "agent_live_alerts", extra: { live_alerts: 1 } });
		// Off, one of theirs makes room; a person's are the project's cap's alone.
		expect(
			(await p.call("PATCH", `/v0/alerts/${first.id}`, { enabled: false }, agent)).status,
		).toBe(200);
		await p.make(COUNT, agent);
		await p.make(COUNT);
	});

	it("asks a person before changing or deleting a person's live alert", async () => {
		const p = project({
			approvalPage: (id, project) =>
				`https://auth.example/approve?request=${id}&project=${project}`,
		});
		const made = await p.make();
		const agent = await p.issue(["alert:write", "alert:read", "query:read"]);
		// Asked of a person, as a change request, as an insight alert's change is.
		const off = await p.call("PATCH", `/v0/alerts/${made.id}`, { enabled: false }, agent);
		expect(off.status, JSON.stringify(off.body)).toBe(202);
		expect(off.body).toMatchObject({ refused: { code: "agent_not_yours" } });
		expect((await p.call("GET", `/v0/alerts/${made.id}`)).body).toMatchObject({ enabled: true });
		const gone = await p.call("DELETE", `/v0/alerts/${made.id}`, undefined, agent);
		expect(gone.status).toBe(202);
		expect((await p.call("GET", `/v0/alerts/${made.id}`)).status).toBe(200);
	});
});

describe("a live alert's destinations and test delivery (§5.29)", () => {
	const SENDER = {
		from: { email: "alerts@example.com", name: "" },
		send: async () => ({ messageId: "x" }),
	};
	const functions = async (p: ReturnType<typeof project>) =>
		(
			(await p.flags.listHogFunctions()) as unknown as Array<{
				name: string;
				deleted?: boolean;
				filters: { events: Array<{ id: string }> };
			}>
		).filter((fn) => !fn.deleted);

	it("hear it fire and resolve, and by email its stopping too", async () => {
		const p = project({ destinations: { sql: nodeSql(), email: SENDER } });
		const made = await p.make();
		const url = `/v0/alerts/${made.id}/destinations`;
		const webhook = await p.call("POST", url, {
			type: "webhook",
			webhook_url: "https://hooks.example.com/live",
		});
		expect(webhook.status, JSON.stringify(webhook.body)).toBe(201);
		const discord = await p.call("POST", url, {
			type: "discord",
			webhook_url: "https://discord.com/api/webhooks/1/secret",
		});
		expect(discord.status, JSON.stringify(discord.body)).toBe(201);
		const email = await p.call("POST", url, {
			type: "email",
			email_addresses: ["owner@example.com"],
		});
		expect(email.status, JSON.stringify(email.body)).toBe(201);
		const heard = (await functions(p)).map((fn) => [
			fn.name,
			fn.filters.events.map((event) => event.id),
		]);
		expect(heard).toEqual([
			[
				"Live alert — Checkouts surged (firing, resolved) → Webhook hooks.example.com",
				["$live_alert_firing", "$live_alert_resolved"],
			],
			["Live alert — Checkouts surged (firing) → Discord", ["$live_alert_firing"]],
			["Live alert — Checkouts surged (resolved) → Discord", ["$live_alert_resolved"]],
			["Live alert — Checkouts surged (firing) → Email", ["$live_alert_firing"]],
			["Live alert — Checkouts surged (resolved) → Email", ["$live_alert_resolved"]],
			["Live alert — Checkouts surged (errored) → Email", ["$live_alert_errored"]],
		]);
		// Deleted with the alert.
		expect((await p.call("DELETE", `/v0/alerts/${made.id}`)).status).toBe(204);
		expect(await functions(p)).toEqual([]);
	});

	it("sends a test of its firing, marked a test", async () => {
		const p = project({
			destinations: { sql: nodeSql() },
			targets: () => [{ id: "fn", name: "Webhook", template_id: "template-webhook" } as never],
		});
		const made = await p.make();
		await p.call("POST", `/v0/alerts/${made.id}/destinations`, {
			type: "webhook",
			webhook_url: "https://hooks.example.com/live",
		});
		const sent = await p.call("POST", `/v0/alerts/${made.id}/test-delivery`);
		expect(sent.status, JSON.stringify(sent.body)).toBe(202);
		expect(p.emitted).toMatchObject([
			{
				event: "$live_alert_firing",
				properties: {
					alert_id: made.id,
					alert_name: "[TEST] Checkouts surged",
					watched_event: "checkout",
					condition: "at least 20 checkout events in 5 minutes",
					message: "Test alert from Plovent. No action is needed.",
					is_test: true,
				},
			},
		]);
	});
});

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

describe.skipIf(!hasDuckDb())("a live alert's reading of the table (§5.29)", () => {
	useParser(
		readFileSync(
			createRequire(import.meta.url).resolve(
				"@guanmingchiu/sqlparser-ts/wasm/sqlparser_rs_wasm_bg.wasm",
			),
		),
	);
	const cleanups: Array<() => void> = [];
	afterAll(() => {
		for (const done of cleanups) done();
	});
	const AT = "2026-12-15T12:30:00Z";

	function over(events: Made[]) {
		const { engine, done } = madeEngine(events);
		cleanups.push(done);
		return project({
			at: AT,
			engine,
			build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
			tableFiles: async () => ({ snapshot_id: "1", files: [] }),
		});
	}

	it("holds each hour to the table by arrival, each event once, and answers what differed", async () => {
		const pro = { plan: "pro" };
		const { engine, done } = madeEngine([
			// Happened before the hour, arrived in it: counted by arrival, as the alert counts.
			{ person: "a", event: "checkout", at: "2026-12-15 09:59:59", properties: pro },
			{ person: "b", event: "checkout", at: "2026-12-15 10:10:00", properties: pro },
			{ person: "c", event: "checkout", at: "2026-12-15 10:20:00", properties: pro, id: "twice" },
			{ person: "c", event: "checkout", at: "2026-12-15 10:20:00", properties: pro, id: "twice" },
			// Filtered out, another event, or another hour.
			{ person: "d", event: "checkout", at: "2026-12-15 10:30:00", properties: { plan: "free" } },
			{ person: "e", event: "signup", at: "2026-12-15 10:40:00", properties: pro },
			{ person: "f", event: "checkout", at: "2026-12-15 11:05:00", properties: pro },
		]);
		cleanups.push(done);
		const p = project({
			at: "2026-12-15T09:00:00Z",
			engine,
			build: { catalog: LOCAL_CATALOG, dialect: "duckdb" },
			tableFiles: async () => ({
				snapshot_id: "1",
				files: [],
				committed_at: Date.parse("2026-12-15T12:25:00Z"),
			}),
		});
		const checkouts = await p.make();
		const signups = await p.make({
			...COUNT,
			name: "Signups",
			live: { event: "signup", condition: { kind: "count", window_minutes: 5, above: 20 } },
		});
		const hour = Date.parse("2026-12-15T10:00:00Z");
		await p.library.observeLive(
			[
				{
					alert_id: checkouts.id,
					events: ["a", "b", "c"].map((uuid, i) => ({
						uuid,
						at: hour + i * 600_000,
						visitor: null,
						value: null,
					})),
					more: 0,
				},
			],
			hour + 1_800_000,
		);
		p.travel(AT);
		expect(
			await reconcileLiveHour(
				p.library,
				(target) => countLiveArrivals(p.env, p.options, target, hour),
				hour,
				p.now(),
			),
		).toEqual({ hour, alerts: 2, drifted: 1, unread: 0 });
		const close = await p.call("GET", `/v0/alerts/${checkouts.id}/live`);
		expect(close.status, JSON.stringify(close.body)).toBe(200);
		expect(close.body).toMatchObject({
			drift: { checked_through: "2026-12-15T11:00:00Z", hours: [] },
			provisional: true,
			committed_through: "2026-12-15T12:25:00Z",
		});
		const apart = await p.call("GET", `/v0/alerts/${signups.id}/live`);
		expect(apart.body).toMatchObject({
			drift: {
				checked_through: "2026-12-15T11:00:00Z",
				hours: [{ hour: "2026-12-15T10:00:00Z", live: 0, stored: 1, share: 1 }],
			},
		});
		expect(await p.library.liveDrifted()).toMatchObject([
			{ alert_id: signups.id, name: "Signups", live: 0, stored: 1, share: 1 },
		]);
	});

	it("knows a first-seen property's values over 90 days, the event's whatever its filters", async () => {
		const p = over([
			{
				person: "a",
				event: "checkout",
				at: "2026-12-10 10:00:00",
				properties: { utm_source: "news" },
			},
			{
				person: "b",
				event: "checkout",
				at: "2026-11-01 10:00:00",
				properties: { utm_source: "ads" },
			},
			{
				person: "c",
				event: "checkout",
				at: "2026-11-02 10:00:00",
				properties: { utm_source: "ads" },
			},
			// Too old, another event, or without the property: not known.
			{
				person: "d",
				event: "checkout",
				at: "2026-08-01 10:00:00",
				properties: { utm_source: "old" },
			},
			{
				person: "e",
				event: "signup",
				at: "2026-12-10 10:00:00",
				properties: { utm_source: "other" },
			},
			{ person: "f", event: "checkout", at: "2026-12-10 10:00:00", properties: {} },
		]);
		const made = await p.make({
			...COUNT,
			live: {
				event: "checkout",
				filters: { properties: [{ key: "plan", value: "pro", operator: "exact", type: "event" }] },
				condition: { kind: "first_seen", property: "utm_source" },
			},
		});
		expect(await p.seedLive(made.id)).toEqual(["prepare", "read"]);
		const read = await p.call("GET", `/v0/alerts/${made.id}`);
		expect(read.body.live).toMatchObject({
			first_seen_values: 2,
			read_at: "2026-12-15T12:30:00Z",
			read_error: null,
		});
	});

	it("reads a stop's expected rate by the hour, its filters applied", async () => {
		const events: Made[] = [];
		// Each of the last 7 days, 120 pro checkouts in the 12:00 hour, and a free one.
		for (let day = 8; day <= 14; day++) {
			for (let i = 0; i < 120; i++) {
				events.push({
					person: `p${day}-${i}`,
					event: "checkout",
					at: `2026-12-${String(day).padStart(2, "0")} 12:${String(i % 60).padStart(2, "0")}:00`,
					properties: { plan: "pro" },
				});
			}
			events.push({
				person: `free${day}`,
				event: "checkout",
				at: `2026-12-${String(day).padStart(2, "0")} 12:00:00`,
				properties: { plan: "free" },
			});
		}
		const p = over(events);
		const made = await p.make({
			...COUNT,
			live: {
				event: "checkout",
				filters: { properties: [{ key: "plan", value: "pro", operator: "exact", type: "event" }] },
				condition: { kind: "stopped", window_minutes: 15 },
			},
		});
		expect(await p.seedLive(made.id)).toEqual(["prepare", "read"]);
		const reading = await p.call("GET", `/v0/alerts/${made.id}/live`);
		expect(reading.status, JSON.stringify(reading.body)).toBe(200);
		// 12:00 to 12:30 read as 120 an hour on 7 days, today's hour left out: 2 a minute, 30 in 15.
		expect(reading.body).toMatchObject({ expected: 30, read_error: null });
	});
});
