/**
 * Live alerts in the library object (API.md §5.29, "Live alerts"):
 * kept beside insight alerts in their own tables, published as definitions
 * to where the edge matches stored events at every write, and published
 * again by the alarm where that failed. Plovent's own.
 */

import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type LiveDefinition, type NewLiveAlert } from "./live.ts";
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

/** The object, its publishing seen and made to fail on asking. */
function setup() {
	const sql = nodeSql();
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
	const object = new Published(ctx as never, {} as never);
	const library = objectLibrary({ getByName: () => object } as never, "test");
	return {
		object,
		library,
		alarms,
		published,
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
		// Published, nothing more is due for live alerts.
		const before = alarms.length;
		await object.alarm();
		expect(published).toHaveLength(1);
		expect(alarms.length).toBe(before);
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
