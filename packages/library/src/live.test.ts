/**
 * Live alerts in the library object (API.md §5.29, "Live alerts"):
 * kept beside insight alerts in their own tables, published as definitions
 * to where the edge matches stored events at every write, and published
 * again by the alarm where that failed. Plovent's own.
 */

import { describe, expect, it, vi } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import {
	type LiveDefinition,
	type LiveMatched,
	type LiveNoticeMessage,
	type NewLiveAlert,
} from "./live.ts";
import { LibraryDO, objectLibrary } from "./object.ts";
import { savepoints } from "./sql.ts";

const NOW = Date.parse("2026-12-15T12:00:00Z");
const MINUTE = 60_000;

const COMPILED = { events: [{ id: "checkout", type: "events" }], bytecode: ["_H", 1, 29] };

const count = (fields: Partial<NewLiveAlert> = {}): NewLiveAlert => ({
	by: "tok_1",
	now: NOW,
	name: "Checkouts surged",
	enabled: true,
	event: "checkout",
	filters: { properties: [] },
	compiled: COMPILED,
	condition: { kind: "count", window_minutes: 5, above: 20, of: "events" },
	skip_weekend: false,
	schedule_restriction: null,
	snoozed_until: null,
	notify_resolve: true,
	renotify_minutes: 60,
	...fields,
});

/** The object, its publishing seen and made to fail on asking, its queue's messages kept. */
function setup(env: Record<string, unknown> = {}) {
	const sql = nodeSql();
	const queued: LiveNoticeMessage[] = [];
	const alarms: number[] = [];
	const published: LiveDefinition[][] = [];
	let failing = false;
	class Published extends LibraryDO {
		protected override async publishLiveAlerts(
			_project: string,
			definitions: LiveDefinition[],
		): Promise<void> {
			if (failing) throw new Error("the flags object said no");
			published.push(definitions);
		}
	}
	const ctx = {
		storage: {
			sql,
			transactionSync: savepoints(sql),
			setAlarm: async (at: number) => {
				alarms.push(at);
			},
		},
	};
	const queue = {
		send: async (message: LiveNoticeMessage) => {
			queued.push(message);
		},
	};
	const object = new Published(ctx as never, { DESTINATIONS_QUEUE: queue, ...env } as never);
	const library = objectLibrary({ getByName: () => object } as never, "test");
	return {
		sql,
		object,
		library,
		alarms,
		published,
		queued,
		fail: (on: boolean) => {
			failing = on;
		},
	};
}

describe("live alerts kept (§5.29)", () => {
	it("are made not firing, observing from their making, and read back as made", async () => {
		const { library } = setup();
		const made = await library.createLiveAlert(count());
		if (!("alert" in made)) throw new Error(JSON.stringify(made));
		expect(made.alert.alert).toMatchObject({
			name: "Checkouts surged",
			state: "not_firing",
			observing_since: NOW,
			compiled: COMPILED,
			halted: null,
		});
		expect(made.alert.first_seen_count).toBeNull();
		expect(await library.liveAlert(made.alert.alert.id)).toEqual(made.alert);
		expect(await library.listLiveAlerts()).toEqual([made.alert]);
		expect(await library.listLiveAlerts({ created_by: "tok_2" })).toEqual([]);
	});

	it("publish each enabled one's definition at every write, and none once disabled or deleted", async () => {
		const { library, published } = setup();
		const made = await library.createLiveAlert(
			count({
				condition: { kind: "first_seen", property: "$geoip_country_code", property_type: "event" },
			}),
		);
		if (!("alert" in made)) throw new Error(JSON.stringify(made));
		const id = made.alert.alert.id;
		expect(published.at(-1)).toEqual([
			{
				id,
				event: "checkout",
				filters: COMPILED,
				visitors: false,
				property: { name: "$geoip_country_code", type: "event" },
			},
		]);
		await library.updateLiveAlert(id, { by: "tok_1", now: NOW + MINUTE, enabled: false });
		expect(published.at(-1)).toEqual([]);
		await library.updateLiveAlert(id, { by: "tok_1", now: NOW + 2 * MINUTE, enabled: true });
		expect(published.at(-1)).toHaveLength(1);
		expect(await library.deleteLiveAlert(id, NOW + 3 * MINUTE)).toBe(true);
		expect(published.at(-1)).toEqual([]);
		expect(await library.deleteLiveAlert(id, NOW + 3 * MINUTE)).toBe(false);
	});

	it("start over when their condition changes or they are enabled, not when renamed", async () => {
		const { library } = setup();
		const made = await library.createLiveAlert(count());
		if (!("alert" in made)) throw new Error(JSON.stringify(made));
		const id = made.alert.alert.id;
		const renamed = await library.updateLiveAlert(id, {
			by: "tok_1",
			now: NOW + MINUTE,
			name: "Renamed",
		});
		expect(renamed && "alert" in renamed && renamed.alert.alert.observing_since).toBe(NOW);
		const changed = await library.updateLiveAlert(id, {
			by: "tok_1",
			now: NOW + 2 * MINUTE,
			live: {
				event: "checkout",
				filters: { properties: [] },
				compiled: COMPILED,
				condition: { kind: "spike", min_count: 50, multiplier: 5 },
			},
		});
		expect(changed && "alert" in changed && changed.alert.alert.observing_since).toBe(
			NOW + 2 * MINUTE,
		);
	});

	it("are held to the project's cap and to agents' own limits", async () => {
		const { library } = setup();
		for (let i = 0; i < 25; i++) {
			const made = await library.createLiveAlert(count({ now: NOW + i }));
			expect("alert" in made).toBe(true);
		}
		expect(await library.createLiveAlert(count())).toEqual({
			refused: {
				status: 400,
				code: "invalid_value",
				detail: "Your project has reached the limit of 25 live alerts.",
				attr: "calculation_interval",
			},
		});

		const other = setup();
		const caps = { per_day: 10, real_time: 2, live: 1 };
		const first = await other.library.createLiveAlert(count({ agent: true, agent_caps: caps }));
		expect("alert" in first).toBe(true);
		const second = await other.library.createLiveAlert(count({ agent: true, agent_caps: caps }));
		expect(second).toMatchObject({ refused: { status: 403, code: "agent_live_alerts" } });
		// Made off, it is within the limit, and turning it on is not.
		const off = await other.library.createLiveAlert(
			count({ agent: true, agent_caps: caps, enabled: false }),
		);
		if (!("alert" in off)) throw new Error(JSON.stringify(off));
		expect(
			await other.library.updateLiveAlert(off.alert.alert.id, {
				by: "tok_1",
				now: NOW,
				enabled: true,
				agent_caps: caps,
			}),
		).toMatchObject({ refused: { code: "agent_live_alerts" } });
	});

	it("count toward agents' alerts a day with insight alerts", async () => {
		const { library } = setup();
		const caps = { per_day: 2, real_time: 2, live: 10 };
		await library.createLiveAlert(count({ agent: true, agent_caps: caps }));
		await library.createLiveAlert(count({ agent: true, agent_caps: caps, now: NOW + MINUTE }));
		expect(
			await library.createLiveAlert(
				count({ agent: true, agent_caps: caps, now: NOW + 2 * MINUTE }),
			),
		).toMatchObject({
			refused: { status: 429, code: "agent_alert_creates", retry_at: NOW + 24 * 60 * MINUTE },
		});
	});
});

describe("publishing that fails (§5.29)", () => {
	it("keeps the write, arms the alarm a minute on, and is done again by the alarm", async () => {
		const { object, library, alarms, published, fail } = setup();
		fail(true);
		const made = await library.createLiveAlert(count({ now: Date.now() }));
		expect("alert" in made).toBe(true);
		expect(published).toEqual([]);
		expect(alarms.length).toBeGreaterThan(0);
		fail(false);
		await object.alarm();
		expect(published.at(-1)).toHaveLength(1);
		// Published, nothing more is due for live alerts but their upkeep, an hour on.
		const at = Date.now();
		await object.alarm();
		expect(published).toHaveLength(1);
		expect(alarms.at(-1)).toBeGreaterThanOrEqual(at + 60 * MINUTE);
	});
});

describe("a live alert's reading (§5.29)", () => {
	it("is null for no such alert, and its minutes from the buckets kept", async () => {
		const { library } = setup();
		expect(await library.liveReading("nope", NOW)).toBeNull();
		const made = await library.createLiveAlert(count());
		if (!("alert" in made)) throw new Error(JSON.stringify(made));
		const reading = await library.liveReading(made.alert.alert.id, NOW);
		expect(reading).toMatchObject({ buckets: [], first_seen_count: null });
	});
});

/** A batch's matches for one alert: `n` events stored at `at`, their uuids from `from`. */
function matched(
	alertId: string,
	n: number,
	at: number,
	fields: Partial<LiveMatched["events"][number]> = {},
	from = 0,
): LiveMatched {
	return {
		alert_id: alertId,
		events: Array.from({ length: n }, (_, i) => ({
			uuid: `e-${from + i}`,
			at,
			visitor: null,
			value: null,
			...fields,
		})),
		more: 0,
	};
}

async function made(library: ReturnType<typeof setup>["library"], fields: Partial<NewLiveAlert>) {
	const done = await library.createLiveAlert(count(fields));
	if (!("alert" in done)) throw new Error(JSON.stringify(done));
	return done.alert.alert.id;
}

describe("stored events counted and judged (§5.29)", () => {
	it("fires a count at its threshold, once, with a notice handed back to send", async () => {
		const { library } = setup();
		const id = await made(library, {
			condition: { kind: "count", window_minutes: 5, above: 3, of: "events" },
		});
		expect(await library.observeLive([matched(id, 2, NOW + 1_000)], NOW + 1_000)).toEqual([]);
		const notices = await library.observeLive([matched(id, 1, NOW + 2_000, {}, 2)], NOW + 2_000);
		expect(notices).toHaveLength(1);
		expect(notices[0]?.event).toMatchObject({
			event: "$live_alert_firing",
			uuid: notices[0]?.id,
			properties: {
				alert_id: id,
				alert_name: "Checkouts surged",
				watched_event: "checkout",
				value: 3,
				threshold: 3,
				window_minutes: 5,
				message:
					"3 checkout events in the last 5 minutes: the alert asks for at least 3 checkout events in 5 minutes.",
				provisional: true,
			},
		});
		const read = await library.liveAlert(id);
		expect(read?.alert).toMatchObject({
			state: "firing",
			last_value: 3,
			last_notified_at: NOW + 2_000,
		});
		// Still over, within its renotify wait: nothing more.
		expect(await library.observeLive([matched(id, 1, NOW + 3_000, {}, 3)], NOW + 3_000)).toEqual(
			[],
		);
	});

	it("counts each event once, however often its batch comes, and none stored before it watched", async () => {
		const { library } = setup();
		const id = await made(library, {});
		await library.observeLive([matched(id, 5, NOW + 1_000)], NOW + 1_000);
		await library.observeLive([matched(id, 5, NOW + 1_000)], NOW + 1_500);
		await library.observeLive([matched(id, 2, NOW - 60_000, {}, 100)], NOW + 2_000);
		const reading = await library.liveReading(id, NOW + 2_000);
		expect(reading?.buckets).toEqual([{ minute: NOW, count: 5 }]);
	});

	it("counts an event matched by two alerts for each", async () => {
		const { library } = setup();
		const one = await made(library, {});
		const two = await made(library, { now: NOW + 1 });
		await library.observeLive(
			[matched(one, 1, NOW + 1_000), matched(two, 1, NOW + 1_000)],
			NOW + 1_000,
		);
		expect((await library.liveReading(one, NOW + 1_000))?.buckets).toEqual([
			{ minute: NOW, count: 1 },
		]);
		expect((await library.liveReading(two, NOW + 1_000))?.buckets).toEqual([
			{ minute: NOW, count: 1 },
		]);
	});

	it("counts the matches past a batch's cap, without their uuids", async () => {
		const { library } = setup();
		const id = await made(library, {});
		await library.observeLive([{ ...matched(id, 1, NOW + 1_000), more: 7 }], NOW + 1_000);
		expect((await library.liveReading(id, NOW + 1_000))?.buckets).toEqual([
			{ minute: NOW, count: 8 },
		]);
	});

	it("counts each visitor once in a minute, and judges visitors across the window", async () => {
		const { library } = setup();
		const id = await made(library, {
			condition: { kind: "count", window_minutes: 2, above: 2, of: "visitors" },
		});
		await library.observeLive(
			[
				{
					alert_id: id,
					events: [
						{ uuid: "a", at: NOW + 1_000, visitor: "h1", value: null },
						{ uuid: "b", at: NOW + 1_000, visitor: "h1", value: null },
						{ uuid: "c", at: NOW + 1_000, visitor: null, value: null },
					],
					more: 0,
				},
			],
			NOW + 1_000,
		);
		expect((await library.liveReading(id, NOW + 1_000))?.buckets).toEqual([
			{ minute: NOW, count: 3, visitors: 1 },
		]);
		const notices = await library.observeLive(
			[matched(id, 1, NOW + MINUTE + 1_000, { visitor: "h2" }, 10)],
			NOW + MINUTE + 1_000,
		);
		expect(notices).toHaveLength(1);
		expect(notices[0]?.event.properties).toMatchObject({ value: 2 });
	});

	it("resolves once its count falls back, telling it where asked", async () => {
		const { library } = setup();
		const id = await made(library, {
			condition: { kind: "count", window_minutes: 1, above: 2, of: "events" },
		});
		await library.observeLive([matched(id, 2, NOW + 1_000)], NOW + 1_000);
		const later = NOW + 2 * MINUTE + 1_000;
		const notices = await library.observeLive([matched(id, 1, later, {}, 10)], later);
		expect(notices.map((notice) => notice.event.event)).toEqual(["$live_alert_resolved"]);
		expect((await library.liveAlert(id))?.alert.state).toBe("not_firing");
	});

	it("fires a spike against the hour before, once it has watched some of it", async () => {
		const { library } = setup();
		const id = await made(library, {
			condition: { kind: "spike", min_count: 10, multiplier: 5 },
		});
		// No five minutes watched whole yet: no verdict, however many.
		expect(await library.observeLive([matched(id, 50, NOW + 1_000)], NOW + 1_000)).toEqual([]);
		const later = NOW + 10 * MINUTE;
		await library.observeLive([matched(id, 1, NOW + 6 * MINUTE, {}, 100)], NOW + 6 * MINUTE);
		// The two five minutes it watched, 50 and 1: a mean of 25.5, so more than 127.5 spikes.
		expect(await library.observeLive([matched(id, 127, later, {}, 200)], later)).toEqual([]);
		const notices = await library.observeLive([matched(id, 1, later, {}, 400)], later);
		expect(notices).toHaveLength(1);
		expect(notices[0]?.event.properties).toMatchObject({ value: 128, baseline: 25.5 });
	});

	it("tells a first-seen value once the alert knows the property's past, and claims it before", async () => {
		const { library, sql } = setup();
		const id = await made(library, {
			condition: { kind: "first_seen", property: "$geoip_country_code", property_type: "event" },
		});
		// Not seeded: claimed, not told.
		expect(
			await library.observeLive([matched(id, 1, NOW + 1_000, { value: "FR" })], NOW + 1_000),
		).toEqual([]);
		sql.exec("UPDATE live_alerts SET seeded_at = ? WHERE id = ?", NOW, id);
		const notices = await library.observeLive(
			[
				{
					alert_id: id,
					events: [
						{ uuid: "x1", at: NOW + 2_000, visitor: null, value: "FR" },
						{ uuid: "x2", at: NOW + 2_000, visitor: null, value: "DE" },
						{ uuid: "x3", at: NOW + 2_000, visitor: null, value: "JP" },
						{ uuid: "x4", at: NOW + 2_000, visitor: null, value: "DE" },
					],
					more: 0,
				},
			],
			NOW + 2_000,
		);
		expect(notices).toHaveLength(1);
		expect(notices[0]?.event.properties).toMatchObject({
			values: ["DE", "JP"],
			new_values: 2,
			message: "New `$geoip_country_code` values: DE, JP.",
		});
		expect((await library.liveAlert(id))?.first_seen_count).toBe(3);
	});

	it("stops a first-seen alert past ten thousand values, says why once, and matches it no more", async () => {
		const { library, sql, published } = setup();
		const id = await made(library, {
			condition: { kind: "first_seen", property: "path", property_type: "event" },
		});
		sql.exec("UPDATE live_alerts SET seeded_at = ? WHERE id = ?", NOW, id);
		for (let i = 0; i < 10_000; i++)
			sql.exec(
				"INSERT INTO live_firsts (alert_id, value, first_at, seeded) VALUES (?, ?, ?, 1)",
				id,
				`/p/${i}`,
				NOW,
			);
		const notices = await library.observeLive(
			[matched(id, 1, NOW + 1_000, { value: "/new" })],
			NOW + 1_000,
		);
		expect(notices.map((notice) => notice.event.event)).toEqual(["$live_alert_errored"]);
		expect((await library.liveAlert(id))?.alert).toMatchObject({ state: "errored" });
		expect((await library.liveAlert(id))?.alert.halted).toMatch(/more than 10,000 values/);
		expect(published.at(-1)).toEqual([]);
	});

	it("holds what quiet hours would tell to their end, for the alarm to send", async () => {
		const { library, object, queued } = setup();
		const id = await made(library, {
			condition: { kind: "first_seen", property: "utm_source", property_type: "event" },
			schedule_restriction: { blocked_windows: [{ start: "11:00", end: "13:00" }] },
		});
		const { sql } = setupless(object);
		sql.exec("UPDATE live_alerts SET seeded_at = ? WHERE id = ?", NOW, id);
		expect(
			await library.observeLive([matched(id, 1, NOW + 1_000, { value: "news" })], NOW + 1_000),
		).toEqual([]);
		const due = sql
			.exec<{ next_at: number }>("SELECT next_at FROM live_notices WHERE alert_id = ?", id)
			.toArray();
		expect(due).toEqual([{ next_at: Date.parse("2026-12-15T13:00:00Z") }]);
		expect(queued).toEqual([]);
	});
});

/** The object's SQL, as the tests read it. */
const setupless = (object: LibraryDO) => ({
	sql: (object as unknown as { ctx: { storage: { sql: ReturnType<typeof nodeSql> } } }).ctx.storage
		.sql,
});

describe("a live alert's notices (§5.29)", () => {
	it("are sent by the alarm where the Worker did not say it sent them, and not where it did", async () => {
		const { library, object, queued } = setup();
		const at = Date.now();
		const one = await made(library, {
			now: at,
			condition: { kind: "count", window_minutes: 5, above: 1, of: "events" },
		});
		const two = await made(library, {
			now: at + 1,
			condition: { kind: "count", window_minutes: 5, above: 1, of: "events" },
		});
		const sentNow = await library.observeLive([matched(one, 1, at + 10)], at + 10);
		const unsent = await library.observeLive([matched(two, 1, at + 10, {}, 50)], at + 10);
		await library.liveNoticesSent(
			sentNow.map((notice) => notice.id),
			at + 20,
		);
		// Within the Worker's minute, nothing is the alarm's.
		await object.alarm();
		expect(queued).toEqual([]);
		vi.useFakeTimers({ now: at + 61_000, toFake: ["Date"] });
		try {
			await object.alarm();
		} finally {
			vi.useRealTimers();
		}
		expect(queued).toEqual([
			{ kind: "live_alert_notice", project: "test", event: unsent[0]?.event },
		]);
	});

	it("are its reading's record, newest first: their words, and whether each went", async () => {
		const { library } = setup();
		const at = Date.now();
		const id = await made(library, {
			now: at,
			condition: { kind: "count", window_minutes: 5, above: 1, of: "events" },
		});
		expect((await library.liveReading(id, at))?.notices).toEqual([]);
		const told = await library.observeLive([matched(id, 1, at + 10)], at + 10);
		expect(told).toHaveLength(1);
		const waiting = (await library.liveReading(id, at + 10))?.notices;
		expect(waiting).toEqual([
			{
				id: told[0]?.id,
				kind: "firing",
				at: at + 10,
				message: told[0]?.event.properties.message,
				attempts: 0,
				next_at: at + 10 + 60_000,
				sent_at: null,
			},
		]);
		expect(waiting?.[0]?.message).toMatch(/checkout/);
		await library.liveNoticesSent([told[0]?.id as string], at + 20);
		expect((await library.liveReading(id, at + 20))?.notices[0]).toMatchObject({
			sent_at: at + 20,
			next_at: null,
		});
	});

	it("past the project's budget are held, counted, and told as one once it refills", async () => {
		const { library, object, queued, sql } = setup();
		const at = Date.now();
		const id = await made(library, {
			now: at,
			condition: { kind: "first_seen", property: "utm_source", property_type: "event" },
		});
		sql.exec("UPDATE live_alerts SET seeded_at = ? WHERE id = ?", at, id);
		sql.exec("INSERT INTO live_budget (one, tokens, at) VALUES (1, 0, ?)", at);
		expect(await library.observeLive([matched(id, 1, at + 10, { value: "a" })], at + 10)).toEqual(
			[],
		);
		expect(
			await library.observeLive([matched(id, 1, at + 20, { value: "b" }, 1)], at + 20),
		).toEqual([]);
		expect((await library.liveAlert(id))?.alert.held).toBe(2);
		vi.useFakeTimers({ now: at + 2 * 60_000, toFake: ["Date"] });
		try {
			// The summary is written, then sent a minute on, as any notice the Worker did not send.
			await object.alarm();
			vi.setSystemTime(at + 4 * 60_000);
			await object.alarm();
		} finally {
			vi.useRealTimers();
		}
		expect((await library.liveAlert(id))?.alert.held).toBe(0);
		expect(queued.map((message) => message.event.properties.message)).toEqual([
			"2 more notices from this alert were held: a project's live alerts tell 60 an hour at most.",
		]);
	});
});

/** The alarm run as if at `at`. */
async function alarmAt(object: LibraryDO, at: number): Promise<void> {
	vi.useFakeTimers({ now: at, toFake: ["Date"] });
	try {
		await object.alarm();
	} finally {
		vi.useRealTimers();
	}
}

/** Every UTC hour expecting `perMinute` events a minute. */
const flat = (perMinute: number) => Array.from({ length: 24 }, () => perMinute);

describe("a live alert's reading of the table (§5.29)", () => {
	it("is started by the alarm as an alert check's Workflow, once, and again an hour on where it never reported back", async () => {
		const started: Array<{ id: string; params: Record<string, unknown> }> = [];
		const { library, object, alarms } = setup({
			ALERT_CHECKS: {
				create: async (instance: { id: string; params: Record<string, unknown> }) => {
					started.push(instance);
					return { id: instance.id };
				},
			},
		});
		const at = Date.now();
		const id = await made(library, {
			now: at,
			condition: { kind: "first_seen", property: "utm_source", property_type: "event" },
		});
		// A count reads nothing of the table.
		await made(library, { now: at + 1 });
		expect(alarms.at(-1)).toBeLessThanOrEqual(at + 1);
		await alarmAt(object, at + 10);
		await alarmAt(object, at + MINUTE);
		expect(started).toEqual([
			{
				id: `live-${id}-${at + 10}`,
				params: { project: "test", alertId: id, due: 0, live: true },
			},
		]);
		await alarmAt(object, at + 10 + 60 * MINUTE);
		expect(started).toHaveLength(2);
	});

	it("knows a first-seen alert's values, tells only new ones after, and reads again a day on", async () => {
		const { library, object } = setup({ ALERT_CHECKS: { create: async () => ({}) } });
		const at = Date.now();
		const id = await made(library, {
			now: at,
			condition: { kind: "first_seen", property: "utm_source", property_type: "event" },
		});
		const context = await library.liveSeedContext(id, at);
		expect(context?.alert).toMatchObject({ id, event: "checkout", observing_since: at });
		expect(context?.budget).toMatchObject({ spent: 0 });
		await library.recordLiveSeed(
			id,
			at,
			{ seed: { kind: "first_seen", values: ["news", "ads"], more: false }, read_bytes: 4096 },
			at + 5,
		);
		expect((await library.liveSeedContext(id, at + 6))?.budget.spent).toBe(4096);
		const notices = await library.observeLive(
			[
				{
					alert_id: id,
					events: [
						{ uuid: "a", at: at + 10, visitor: null, value: "news" },
						{ uuid: "b", at: at + 10, visitor: null, value: "social" },
					],
					more: 0,
				},
			],
			at + 10,
		);
		expect(notices.map((notice) => notice.event.properties.values)).toEqual([["social"]]);
		const read = (await library.liveAlert(id))?.alert;
		expect(read).toMatchObject({ seeded_at: at + 5, seed_error: null });
		// Read a day on, not before.
		const started: string[] = [];
		(object as unknown as { env: Record<string, unknown> }).env.ALERT_CHECKS = {
			create: async (instance: { id: string }) => {
				started.push(instance.id);
			},
		};
		await alarmAt(object, at + 23 * 60 * MINUTE);
		expect(started).toEqual([]);
		await alarmAt(object, at + 24 * 60 * MINUTE + 5);
		expect(started).toHaveLength(1);
	});

	it("writes nothing for an alert started over since it was read", async () => {
		const { library } = setup();
		const id = await made(library, {
			condition: { kind: "first_seen", property: "utm_source", property_type: "event" },
		});
		await library.updateLiveAlert(id, {
			by: "tok_1",
			now: NOW + MINUTE,
			live: {
				event: "signup",
				filters: { properties: [] },
				compiled: COMPILED,
				condition: { kind: "first_seen", property: "utm_source", property_type: "event" },
			},
		});
		await library.recordLiveSeed(
			id,
			NOW,
			{ seed: { kind: "first_seen", values: ["news"], more: false }, read_bytes: 0 },
			NOW + 2 * MINUTE,
		);
		expect(await library.liveAlert(id)).toMatchObject({
			alert: { seeded_at: null },
			first_seen_count: 0,
		});
	});

	it("stops a first-seen alert whose property has more values than a set keeps", async () => {
		const { library, published } = setup();
		const id = await made(library, {
			condition: { kind: "first_seen", property: "path", property_type: "event" },
		});
		await library.recordLiveSeed(
			id,
			NOW,
			{ seed: { kind: "first_seen", values: ["/a"], more: true }, read_bytes: 0 },
			NOW + 1,
		);
		const read = (await library.liveAlert(id))?.alert;
		expect(read).toMatchObject({ state: "errored" });
		expect(read?.halted).toMatch(/more than 10,000 values/);
		expect(published.at(-1)).toEqual([]);
	});

	it("errs on a failed reading, told once, and judges again once one succeeds", async () => {
		const { library, sql } = setup();
		const id = await made(library, {
			condition: { kind: "stopped", window_minutes: 15 },
		});
		for (const at of [NOW + 1, NOW + 60 * MINUTE]) {
			await library.recordLiveSeed(id, NOW, { error: "Over the daily budget", read_bytes: 0 }, at);
		}
		const told = sql
			.exec<{ kind: string; next_at: number }>("SELECT kind, next_at FROM live_notices")
			.toArray();
		// Told once, due at once: no Worker sends it.
		expect(told).toEqual([{ kind: "errored", next_at: NOW + 1 }]);
		expect((await library.liveAlert(id))?.alert).toMatchObject({
			state: "errored",
			seed_error: "Over the daily budget",
		});
		await library.recordLiveSeed(
			id,
			NOW,
			{ seed: { kind: "stopped", expected: flat(1) }, read_bytes: 0 },
			NOW + 2 * 60 * MINUTE,
		);
		expect((await library.liveAlert(id))?.alert).toMatchObject({
			state: "not_firing",
			seed_error: null,
			expected: flat(1),
		});
	});
});

describe("the minute alarm (§5.29)", () => {
	it("fires a stop where its window expects enough and saw nothing, and resolves it as events come", async () => {
		const { library, object, queued } = setup();
		const at = Date.now();
		const id = await made(library, {
			now: at,
			condition: { kind: "stopped", window_minutes: 15 },
		});
		await library.recordLiveSeed(
			id,
			at,
			{ seed: { kind: "stopped", expected: flat(1) }, read_bytes: 0 },
			at,
		);
		// Not yet watched for its whole window: no verdict.
		await alarmAt(object, at + 10 * MINUTE);
		expect((await library.liveAlert(id))?.alert.state).toBe("not_firing");
		const later = at + 16 * MINUTE;
		await alarmAt(object, later);
		expect((await library.liveAlert(id))?.alert.state).toBe("firing");
		expect(queued.map((message) => message.event.event)).toEqual(["$live_alert_firing"]);
		expect(queued[0]?.event.properties).toMatchObject({
			value: 0,
			expected: 15,
			window_minutes: 15,
			message:
				"No checkout events in the last 15 minutes, where the last 7 days expect about 15 in that time.",
		});
		// An event arriving ends the stop at once.
		const notices = await library.observeLive([matched(id, 1, later + 1_000)], later + 1_000);
		expect(notices.map((notice) => notice.event.event)).toEqual(["$live_alert_resolved"]);
	});

	it("leaves a stop alone where its window expects fewer than 3", async () => {
		const { library, object } = setup();
		const at = Date.now();
		const id = await made(library, {
			now: at,
			condition: { kind: "stopped", window_minutes: 15 },
		});
		await library.recordLiveSeed(
			id,
			at,
			{ seed: { kind: "stopped", expected: flat(0.1) }, read_bytes: 0 },
			at,
		);
		await alarmAt(object, at + 20 * MINUTE);
		expect((await library.liveAlert(id))?.alert).toMatchObject({
			state: "not_firing",
			last_judged_at: null,
		});
	});

	it("resolves a firing count once its window slides past what fired it, and wakes each minute while it fires", async () => {
		const { library, object, alarms, queued } = setup();
		const at = Date.now();
		const id = await made(library, {
			now: at,
			condition: { kind: "count", window_minutes: 2, above: 2, of: "events" },
		});
		const notices = await library.observeLive([matched(id, 2, at + 10)], at + 10);
		await library.liveNoticesSent(
			notices.map((notice) => notice.id),
			at + 10,
		);
		expect(alarms.at(-1)).toBe(Math.floor((at + 10) / MINUTE) * MINUTE + MINUTE);
		await alarmAt(object, at + 3 * MINUTE);
		expect((await library.liveAlert(id))?.alert.state).toBe("not_firing");
		expect(queued.map((message) => message.event.event)).toEqual(["$live_alert_resolved"]);
	});
});

describe("upkeep (§5.29)", () => {
	it("prunes minutes past 120, hours past 48, events counted past 2 hours, and notices and hours checked past a week", async () => {
		const { library, object, sql } = setup();
		const at = Date.now();
		const id = await made(library, { now: at - 3 * 24 * 60 * MINUTE });
		const minute = Math.floor(at / MINUTE) * MINUTE;
		const hour = Math.floor(at / (60 * MINUTE)) * 60 * MINUTE;
		for (const [m, n] of [
			[minute - 130 * MINUTE, 1],
			[minute - 60 * MINUTE, 2],
		])
			sql.exec("INSERT INTO live_buckets (alert_id, minute, count) VALUES (?, ?, ?)", id, m, n);
		for (const h of [hour - 50 * 60 * MINUTE, hour - 2 * 60 * MINUTE])
			sql.exec("INSERT INTO live_hours (alert_id, hour, count) VALUES (?, ?, 1)", id, h);
		sql.exec(
			"INSERT INTO live_seen (uuid, at) VALUES ('old', ?), ('new', ?)",
			at - 3 * 60 * MINUTE,
			at,
		);
		for (const h of [hour - 8 * 24 * 60 * MINUTE, hour - 3 * 60 * MINUTE])
			sql.exec(
				"INSERT INTO live_drift (alert_id, hour, live, stored, at) VALUES (?, ?, 1, 1, ?)",
				id,
				h,
				at,
			);
		sql.exec(
			"INSERT INTO live_notices (id, alert_id, kind, event, at, sent_at) VALUES ('n1', ?, 'firing', '{}', ?, ?), ('n2', ?, 'firing', '{}', ?, ?)",
			id,
			at - 8 * 24 * 60 * MINUTE,
			at - 8 * 24 * 60 * MINUTE,
			id,
			at - MINUTE,
			at - MINUTE,
		);
		await alarmAt(object, at);
		const counts = (table: string) =>
			sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${table}`).toArray()[0]?.n;
		expect(counts("live_buckets")).toBe(1);
		expect(counts("live_hours")).toBe(1);
		expect(sql.exec<{ uuid: string }>("SELECT uuid FROM live_seen").toArray()).toEqual([
			{ uuid: "new" },
		]);
		expect(sql.exec<{ id: string }>("SELECT id FROM live_notices").toArray()).toEqual([
			{ id: "n2" },
		]);
		expect(counts("live_drift")).toBe(1);
		// Kept, it is pruned again within the hour.
		expect(await library.liveAlert(id)).not.toBeNull();
	});
});

describe("hours held to the committed table (§5.29)", () => {
	const HOUR = 60 * MINUTE;

	it("names each alert that watched the whole hour, with what it counted, and none made within it", async () => {
		const { library } = setup();
		const watched = await made(library, { name: "Checkouts", now: NOW - 2 * HOUR });
		const quiet = await made(library, { name: "Signups", event: "signup", now: NOW - 2 * HOUR });
		await made(library, { name: "Too new", now: NOW - HOUR + MINUTE });
		const off = await made(library, { name: "Off", now: NOW - 2 * HOUR });
		await library.updateLiveAlert(off, { by: "tok_1", now: NOW - 2 * HOUR, enabled: false });
		await library.observeLive([matched(watched, 4, NOW - HOUR + 5 * MINUTE)], NOW);
		await library.observeLive([matched(watched, 2, NOW + MINUTE, {}, 10)], NOW + MINUTE);
		const targets = await library.liveHourTargets(NOW - HOUR);
		expect(targets.map(({ name, live }) => ({ name, live }))).toEqual([
			{ name: "Checkouts", live: 4 },
			{ name: "Signups", live: 0 },
		]);
		expect(targets.find((one) => one.id === quiet)).toMatchObject({
			event: "signup",
			filters: { properties: [] },
		});
	});

	it("keeps each hour checked for its reading, and tells the newest hour's past 5% apart", async () => {
		const { library } = setup();
		const close = await made(library, { name: "Close", now: NOW - 5 * HOUR });
		const apart = await made(library, { name: "Apart", now: NOW - 5 * HOUR });
		const unread = await made(library, { name: "Unread", now: NOW - 5 * HOUR });
		await library.recordLiveDrift(
			NOW - 3 * HOUR,
			[{ alert_id: close, live: 50, stored: 100, error: null }],
			NOW - HOUR,
		);
		expect((await library.liveDrifted()).map((one) => one.name)).toEqual(["Close"]);
		await library.recordLiveDrift(
			NOW - 2 * HOUR,
			[
				{ alert_id: close, live: 104, stored: 100, error: null },
				{ alert_id: apart, live: 3, stored: 0, error: null },
				{ alert_id: unread, live: 3, stored: null, error: "its filters read a group's properties" },
				{ alert_id: "gone", live: 1, stored: 2, error: null },
			],
			NOW,
		);
		// The newest hour's alone: 4% is close enough, and none stored of 3 counted is all of it.
		expect(await library.liveDrifted()).toEqual([
			{ alert_id: apart, name: "Apart", hour: NOW - 2 * HOUR, live: 3, stored: 0, share: 1 },
		]);
		expect((await library.liveReading(close, NOW))?.drift).toEqual([
			{ hour: NOW - 2 * HOUR, live: 104, stored: 100, error: null, at: NOW },
			{ hour: NOW - 3 * HOUR, live: 50, stored: 100, error: null, at: NOW - HOUR },
		]);
		expect((await library.liveReading(unread, NOW))?.drift).toEqual([
			{
				hour: NOW - 2 * HOUR,
				live: 3,
				stored: null,
				error: "its filters read a group's properties",
				at: NOW,
			},
		]);
		// Started over, what it was held to goes with what it counted.
		await library.updateLiveAlert(close, {
			by: "tok_1",
			now: NOW,
			live: {
				event: "checkout",
				filters: { properties: [] },
				compiled: COMPILED,
				condition: { kind: "count", window_minutes: 10, above: 20, of: "events" },
			},
		});
		expect((await library.liveReading(close, NOW))?.drift).toEqual([]);
	});
});
