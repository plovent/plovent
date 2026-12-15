/**
 * Live alerts' matching (API.md §5.29, "Live alerts"): an alert's filters,
 * compiled as a destination's, match what a destination with them would
 * hear; a batch's matches past the cap are counted without their uuids; an
 * event with no person counts as an event and never a visitor; a visitor is
 * a hash, never an id. And the dispatcher: one call to the library object a
 * batch, tried twice, its notices sent once each and said sent. Plovent's
 * own.
 */

import { type Event, NO_PERSON_ID } from "@plovent/schema";
import { describe, expect, it, vi } from "vitest";
import { matchEvents } from "./dispatch.ts";
import type { FilterContext } from "./filters.ts";
import { saveHogFunction } from "./hogfunction.ts";
import {
	type LiveMatchDefinition,
	type LiveNoticeOut,
	liveDispatcher,
	MAX_LIVE_EVENTS_A_BATCH,
	matchLive,
} from "./live.ts";
import { validateFilters } from "./validation.ts";

const NOW = Date.UTC(2026, 11, 15, 12);
const CONTEXT: FilterContext = {
	actions: new Map(),
	testAccountFilters: [
		{ key: "email", value: "@example.com", operator: "not_icontains", type: "person" },
	],
};
const SITE = { name: "Project", siteUrl: "https://plovent.example", now: NOW };

let uuids = 0;
function event(overrides: Partial<Event> = {}): Event {
	return {
		event_id: `0199a3c1-0000-7000-8000-${String(++uuids).padStart(12, "0")}`,
		project_id: "p",
		event: "checkout",
		timestamp: NOW - 5_000,
		ingested_at: NOW - 1_000,
		distinct_id: "ada",
		person_id: "0199a3c1-0000-7000-8000-0000000000aa",
		person_key: "abc",
		session_id: null,
		window_id: null,
		properties: JSON.stringify({ plan: "pro", $geoip_country_code: "FR" }),
		person_properties: JSON.stringify({ email: "ada@plovent.example", tier: "gold" }),
		person_created_at: null,
		person_mode: "full",
		groups: "{}",
		elements_chain: null,
		...overrides,
	} as Event;
}

/** A live alert's definition, its filters compiled as the API compiles them. */
function alert(
	filters: Record<string, unknown>,
	fields: Partial<LiveMatchDefinition> = {},
): LiveMatchDefinition {
	const event = fields.event ?? "checkout";
	return {
		id: fields.id ?? "alert-1",
		event,
		filters: validateFilters(
			{ events: [{ id: event, type: "events", name: event }], ...filters },
			CONTEXT,
		) as unknown as Record<string, unknown>,
		visitors: fields.visitors ?? false,
		property: fields.property ?? null,
	};
}

describe("matchLive", () => {
	it("matches what a destination with the same filters hears", async () => {
		const cases: Record<string, unknown>[] = [
			{},
			{ properties: [{ key: "plan", value: "pro", operator: "exact", type: "event" }] },
			{ properties: [{ key: "plan", value: "free", operator: "exact", type: "event" }] },
			{ properties: [{ key: "tier", value: "gold", operator: "exact", type: "person" }] },
			{ filter_test_accounts: true },
		];
		const events = [
			event(),
			event({ properties: JSON.stringify({ plan: "free" }) }),
			event({ event: "signup" }),
			event({ person_properties: JSON.stringify({ email: "bo@example.com", tier: "gold" }) }),
		];
		for (const filters of cases) {
			const live = alert(filters);
			const fn = saveHogFunction(
				{
					type: "destination",
					enabled: true,
					hog: "print(event.event)",
					filters: { events: [{ id: "checkout", type: "events", name: "checkout" }], ...filters },
				},
				{
					current: null,
					filters: CONTEXT,
					template: () => undefined,
					newId: () => "fn-1",
					by: "test",
					now: NOW,
				},
			);
			const stored = { ...fn.fn, encrypted_inputs: null };
			const heard = matchEvents("p", events, [stored], {
				...SITE,
				groupTypes: {},
				uuid: () => "inv",
			}).invocations.map((invocation) => invocation.globals?.event.uuid);
			const matched = (await matchLive("p", events, [live], SITE)).flatMap((one) =>
				one.events.map((e) => e.uuid),
			);
			expect(matched, JSON.stringify(filters)).toEqual(heard);
		}
	});

	it("carries when each was stored, and nothing about its person unless asked", async () => {
		const stored = event();
		expect(await matchLive("p", [stored], [alert({})], SITE)).toEqual([
			{
				alert_id: "alert-1",
				events: [{ uuid: stored.event_id, at: stored.ingested_at, visitor: null, value: null }],
				more: 0,
			},
		]);
	});

	it("counts visitors by a hash, and an event with no person as no one's", async () => {
		const visitors = alert({}, { visitors: true });
		const [matched] = await matchLive(
			"p",
			[event(), event(), event({ person_id: NO_PERSON_ID }), event({ person_id: "" })],
			[visitors],
			SITE,
		);
		const hashes = matched?.events.map((e) => e.visitor);
		expect(hashes?.[0]).toMatch(/^[0-9a-f]{16}$/);
		expect(hashes?.[0]).not.toContain("0199a3c1");
		expect(hashes?.[1]).toBe(hashes?.[0]);
		expect(hashes?.slice(2)).toEqual([null, null]);
		// Another project's hash of the same person differs.
		const [other] = await matchLive("q", [event()], [visitors], SITE);
		expect(other?.events[0]?.visitor).not.toBe(hashes?.[0]);
	});

	it("carries a first-seen property's value, the event's or the person's", async () => {
		const country = alert({}, { property: { name: "$geoip_country_code", type: "event" } });
		const tier = alert({}, { id: "alert-2", property: { name: "tier", type: "person" } });
		const matched = await matchLive(
			"p",
			[event(), event({ properties: JSON.stringify({ $geoip_country_code: { nested: 1 } }) })],
			[country, tier],
			SITE,
		);
		expect(matched.map((one) => one.events.map((e) => e.value))).toEqual([
			["FR", null],
			["gold", "gold"],
		]);
	});

	it("hands at most a thousand a batch with their uuids, and counts the rest", async () => {
		const events = Array.from({ length: MAX_LIVE_EVENTS_A_BATCH + 5 }, () => event());
		const [matched] = await matchLive("p", events, [alert({})], SITE);
		expect(matched?.events).toHaveLength(MAX_LIVE_EVENTS_A_BATCH);
		expect(matched?.more).toBe(5);
	});
});

describe("liveDispatcher", () => {
	const notice: LiveNoticeOut = {
		id: "0199a3c1-0000-7000-8000-00000000beef",
		event: {
			event: "$live_alert_firing",
			uuid: "0199a3c1-0000-7000-8000-00000000beef",
			properties: {},
		},
	};

	function dispatcher(observe: (call: number) => Promise<LiveNoticeOut[]>) {
		const work: Promise<unknown>[] = [];
		const emitted: Array<{ project: string; uuid: string | undefined; once: boolean }> = [];
		const sent: string[][] = [];
		let calls = 0;
		const live = liveDispatcher({
			definitions: async () => ({ liveAlerts: [alert({})] }),
			observe: () => observe(++calls),
			sent: async (_project, ids) => {
				sent.push(ids);
			},
			emit: async (project, made, options) => {
				emitted.push({ project, uuid: made.uuid, once: options.once });
			},
			waitUntil: (promise) => work.push(promise),
			project: () => ({ name: "Project", siteUrl: "" }),
			now: () => NOW,
		});
		return { live, work, emitted, sent, calls: () => calls };
	}

	it("has the matches counted in one call, sends each notice once, and says so", async () => {
		const d = dispatcher(async () => [notice]);
		d.live.dispatch("p", [event(), event(), event({ event: "signup" })]);
		await Promise.all(d.work);
		expect(d.calls()).toBe(1);
		expect(d.emitted).toEqual([{ project: "p", uuid: notice.id, once: true }]);
		expect(d.sent).toEqual([[notice.id]]);
	});

	it("tries the call once more, and logs a second failure without throwing", async () => {
		const flaky = dispatcher(async (call) => {
			if (call === 1) throw new Error("overloaded");
			return [];
		});
		flaky.live.dispatch("p", [event()]);
		await Promise.all(flaky.work);
		expect(flaky.calls()).toBe(2);
		const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
		const down = dispatcher(async () => {
			throw new Error("overloaded");
		});
		down.live.dispatch("p", [event()]);
		await Promise.all(down.work);
		expect(down.calls()).toBe(2);
		expect(quiet).toHaveBeenCalledTimes(1);
		quiet.mockRestore();
	});

	it("asks nothing where no live alert matched", async () => {
		const d = dispatcher(async () => [notice]);
		d.live.dispatch("p", [event({ event: "signup" })]);
		await Promise.all(d.work);
		expect(d.calls()).toBe(0);
	});
});
