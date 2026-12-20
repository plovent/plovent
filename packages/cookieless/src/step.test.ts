/**
 * Cookieless mode at ingest, held to PostHog's own tests of its pipeline
 * step (MIT, (c) PostHog Inc., `describe('pipeline step')` in
 * nodejs/src/ingestion/common/cookieless/cookieless-manager.test.ts at
 * d89edf9d5652f76d0145c9362afcd4e9e8a8502a), against salts and state in
 * memory; the Durable Object behind them is `object.test.ts`'s.
 *
 * Their event's `$ip` is the request's address here (`ip` below), which is
 * where Plovent reads it. Not ported, as nothing here can do them: the
 * Redis error counter's; a re-hash that fails in pass 3, and an `$identify`
 * failing there beside its batch, as the final hash takes the salt the base
 * hash did and the state is one call that fails whole; headers, which this
 * step never sees; and a missing timestamp, which a stored event always has.
 * PostHog's "legacy stateless value" test is replaced by stateless mode's
 * own, which PostHog no longer has.
 */

import type { CookielessOutcome } from "@plovent/ingest";
import { COOKIELESS_SENTINEL, type WireEvent } from "@plovent/wire-posthog";
import { beforeEach, describe, expect, it } from "vitest";
import cases from "./fixtures/posthog-test-cases.json";
import { doHash, hashToDistinctId, uuidv7 } from "./hash.ts";
import {
	CURRENT_SCHEME,
	POSTHOG_SCHEME,
	userAgentForHash,
	type VisitorNetwork,
} from "./identity.ts";
import { MemoryCookielessStore } from "./memory.ts";
import { projectSaltFor } from "./project-salt.ts";
import {
	applyCookieless,
	type CookielessMode,
	type CookielessStore,
	cookielessProcessor,
	minimized,
} from "./step.ts";

const now = new Date("2025-01-10T11:00:00Z");
const aBitLater = new Date("2025-01-10T11:10:00Z");
const muchLater = new Date("2025-01-10T19:00:00Z");
const differentDay = new Date("2025-01-11T11:00:00Z");
const userAgent = "Test User Agent";
const identifiedDistinctId = "identified@example.com";
const PROJECT = "7";

const uuidAt = (date: Date) => uuidv7(date.getTime(), crypto.getRandomValues(new Uint8Array(10)));

function cookieless(at: Date, overrides: Partial<WireEvent> = {}): WireEvent {
	return {
		event: "test event",
		distinct_id: COOKIELESS_SENTINEL,
		properties: {
			$cookieless_mode: true,
			$host: "https://example.com",
			$raw_user_agent: userAgent,
		},
		timestamp: at.toISOString(),
		uuid: uuidAt(at),
		...overrides,
	};
}

let store: MemoryCookielessStore;
let event: WireEvent;
let eventABitLater: WireEvent;
let eventMuchLater: WireEvent;
let eventDifferentDay: WireEvent;
let identifyEvent: WireEvent;
let identifyEventABitLater: WireEvent;
let postIdentifyEvent: WireEvent;
let aliasEvent: WireEvent;
let mergeDangerouslyEvent: WireEvent;
let nonCookielessEvent: WireEvent;
let eventWithExtra: WireEvent;

beforeEach(() => {
	store = new MemoryCookielessStore();
	event = Object.freeze(cookieless(now));
	eventABitLater = cookieless(aBitLater);
	eventMuchLater = cookieless(muchLater);
	eventDifferentDay = cookieless(differentDay);
	identifyEvent = {
		event: "$identify",
		distinct_id: identifiedDistinctId,
		properties: {
			$cookieless_mode: true,
			$anon_distinct_id: COOKIELESS_SENTINEL,
			$host: "https://example.com",
			$raw_user_agent: userAgent,
		},
		timestamp: now.toISOString(),
		uuid: uuidAt(now),
	};
	identifyEventABitLater = {
		...identifyEvent,
		timestamp: aBitLater.toISOString(),
		uuid: uuidAt(aBitLater),
	};
	postIdentifyEvent = { ...cookieless(now), distinct_id: identifiedDistinctId };
	aliasEvent = { ...cookieless(now), event: "$create_alias" };
	mergeDangerouslyEvent = { ...cookieless(now), event: "$merge_dangerously" };
	nonCookielessEvent = {
		...cookieless(now),
		properties: { $host: "https://example.com", $raw_user_agent: userAgent },
	};
	eventWithExtra = {
		...cookieless(now),
		properties: { ...(cookieless(now).properties as object), $cookieless_extra: "extra" },
	};
});

interface Asked {
	ip?: string | null;
	network?: VisitorNetwork | null;
	requestUserAgent?: string | null;
	at?: Date;
	/** The batch's `sent_at`, which corrects each event's clock. */
	sentAt?: Date;
	mode?: CookielessMode;
	using?: CookielessStore;
	cookie?: boolean;
	truncate?: boolean;
}

async function processBatch(events: WireEvent[], asked: Asked = {}): Promise<CookielessOutcome[]> {
	return applyCookieless(
		events,
		{
			project: PROJECT,
			mode: asked.mode ?? 2,
			timezone: "UTC",
			ip: asked.ip === undefined ? "1.2.3.4" : asked.ip,
			network: asked.network ?? null,
			userAgent: asked.requestUserAgent ?? null,
			sentAt: asked.sentAt?.toISOString() ?? null,
			now: (asked.at ?? now).getTime(),
			cookie: asked.cookie,
			truncate: asked.truncate,
		},
		asked.using ?? store,
	);
}

/** One event's outcome: the event kept, or undefined for one dropped or unsent. */
async function processEvent(given: WireEvent, asked: Asked = {}): Promise<WireEvent | undefined> {
	const outcomes = await processBatch([given], asked);
	expect(outcomes).toHaveLength(1);
	const [outcome] = outcomes;
	return outcome?.kind === "kept" ? outcome.event : undefined;
}

const props = (wire: WireEvent | undefined) => (wire?.properties ?? {}) as Record<string, unknown>;

describe("common behavior", () => {
	it("should give an event a distinct id and session id", async () => {
		const actual = await processEvent(event);
		expect(actual?.distinct_id).not.toEqual(COOKIELESS_SENTINEL);
		expect(actual?.distinct_id?.startsWith("cookieless_")).toBe(true);
		expect(props(actual).$session_id).toBeTruthy();
		expect(String(props(actual).$device_id).startsWith("cookielessd_")).toBe(true);
	});

	it("should give the same session id and distinct id to events with the same hash properties and within the same day and session timeout period", async () => {
		const actual1 = await processEvent(event);
		const actual2 = await processEvent(eventABitLater, { at: aBitLater });
		expect(actual2?.distinct_id).toEqual(actual1?.distinct_id);
		expect(props(actual1).$session_id).toBeDefined();
		expect(props(actual2).$session_id).toEqual(props(actual1).$session_id);
	});

	it("should give different distinct id and session id to a user with a different IP", async () => {
		const actual1 = await processEvent(event);
		const actual2 = await processEvent(event, { ip: "5.6.7.8" });
		expect(actual1?.distinct_id).not.toEqual(actual2?.distinct_id);
		expect(props(actual1).$session_id).not.toEqual(props(actual2).$session_id);
	});

	it("should give different distinct id and session id to events on different days", async () => {
		const actual1 = await processEvent(event);
		const actual2 = await processEvent(eventDifferentDay, { at: differentDay });
		expect(actual1?.distinct_id).not.toEqual(actual2?.distinct_id);
		expect(props(actual1).$session_id).not.toEqual(props(actual2).$session_id);
	});

	it("should strip the PII used in the hash", async () => {
		const actual = await processEvent({
			...eventWithExtra,
			ip: "1.2.3.4",
			properties: { ...props(eventWithExtra), $ip: "1.2.3.4" },
		});
		expect(actual?.ip).toBeUndefined();
		expect(props(actual).$raw_user_agent).toBeUndefined();
		expect(props(actual).$ip).toBeUndefined();
		expect(props(actual).$cookieless_extra).toBeUndefined();
	});

	it("should drop alias and merge events", async () => {
		expect(await processEvent(aliasEvent)).toBeUndefined();
		expect(await processEvent(mergeDangerouslyEvent)).toBeUndefined();
	});

	it("should pass through non-cookieless events", async () => {
		expect(await processEvent(nonCookielessEvent)).toBe(nonCookielessEvent);
	});

	it("should count as a different user if the extra value is different", async () => {
		const actual1 = await processEvent(event);
		const actual2 = await processEvent(eventWithExtra);
		expect(actual1?.distinct_id).not.toEqual(actual2?.distinct_id);
		expect(props(actual1).$session_id).not.toEqual(props(actual2).$session_id);
	});

	it("should not return dropped events but should not throw", async () => {
		expect(await processEvent(aliasEvent)).toBeUndefined();
	});
});

describe("stateful behavior", () => {
	it("should provide a different session ID after session timeout", async () => {
		const actual1 = await processEvent(event);
		const actual2 = await processEvent(eventMuchLater, { at: muchLater });
		expect(actual2?.distinct_id).toEqual(actual1?.distinct_id);
		expect(props(actual1).$session_id).toBeDefined();
		expect(props(actual2).$session_id).not.toEqual(props(actual1).$session_id);
	});

	it("should handle a user identifying", async () => {
		const actual1 = await processEvent(event);
		const actual2 = await processEvent(identifyEvent);
		const actual3 = await processEvent(postIdentifyEvent);
		expect(props(actual2).$anon_distinct_id).toEqual(actual1?.distinct_id);
		expect(actual2?.distinct_id).toBe(identifiedDistinctId);
		expect(actual3?.distinct_id).toBe(identifiedDistinctId);
		expect(props(actual1).$session_id).toBeDefined();
		expect(props(actual2).$session_id).toEqual(props(actual1).$session_id);
		expect(props(actual3).$session_id).toEqual(props(actual1).$session_id);
	});

	it("should handle identify events in an idempotent way", async () => {
		const actual1 = await processEvent(event);
		const actual2 = await processEvent(identifyEvent);
		const actual3 = await processEvent(identifyEvent);
		expect(props(actual2).$anon_distinct_id).toEqual(actual1?.distinct_id);
		expect(props(actual3).$anon_distinct_id).toEqual(actual1?.distinct_id);
		expect(props(actual2).$session_id).toEqual(props(actual1).$session_id);
		expect(props(actual3).$session_id).toEqual(props(actual1).$session_id);
	});

	it("should treat anon events after an identify as if there was a logout, and as a different person", async () => {
		const actual1 = await processEvent(event);
		const actual2 = await processEvent(identifyEvent);
		const actual3 = await processEvent(eventABitLater, { at: aBitLater });
		const actual4 = await processEvent(identifyEventABitLater, { at: aBitLater });
		expect(props(actual2).$anon_distinct_id).toEqual(actual1?.distinct_id);
		expect(actual3?.distinct_id).not.toEqual(actual1?.distinct_id);
		expect(props(actual4).$anon_distinct_id).toEqual(actual3?.distinct_id);
		expect(props(actual4).$anon_distinct_id).not.toEqual(props(actual2).$anon_distinct_id);
		expect(props(actual2).$session_id).toEqual(props(actual1).$session_id);
		expect(props(actual3).$session_id).not.toEqual(props(actual1).$session_id);
		expect(props(actual3).$session_id).toBeDefined();
		expect(props(actual4).$session_id).toEqual(props(actual3).$session_id);
	});

	it("should fail cookieless events closed when the state cannot be read, and pass the rest", async () => {
		const failing: CookielessStore = {
			salt: (day, at) => store.salt(day, at),
			track: () => Promise.reject(new Error("object unreachable")),
			identifies: () => Promise.reject(new Error("object unreachable")),
		};
		const outcomes = await processBatch([event, nonCookielessEvent], { using: failing });
		expect(outcomes[0]).toEqual({ kind: "unsent", reason: "cookieless_fail_close" });
		expect(outcomes[1]).toEqual({ kind: "kept", event: nonCookielessEvent });
	});

	it("should fail cookieless events closed when the salt cannot be read", async () => {
		const failing: CookielessStore = {
			salt: () => Promise.reject(new Error("object unreachable")),
			track: (project, day, events) => store.track(project, day, events),
			identifies: () => Promise.resolve(0),
		};
		const outcomes = await processBatch([nonCookielessEvent, event], { using: failing });
		expect(outcomes[0]).toEqual({ kind: "kept", event: nonCookielessEvent });
		expect(outcomes[1]).toEqual({ kind: "unsent", reason: "cookieless_fail_close" });
	});

	it("keeps a session going through an event that arrives late", async () => {
		const first = await processEvent(event);
		await processEvent(cookieless(new Date("2025-01-10T11:25:00Z")), { at: aBitLater });
		// Sent again, from before the last: the session's last activity stays at 11:25.
		await processEvent(cookieless(new Date("2025-01-10T11:01:00Z")), { at: aBitLater });
		const after = await processEvent(cookieless(new Date("2025-01-10T11:50:00Z")), {
			at: new Date("2025-01-10T11:50:00Z"),
		});
		expect(props(after).$session_id).toEqual(props(first).$session_id);
	});

	/**
	 * posthog-js sends `$identify` at once and the rest in batches (as its
	 * recording in conformance/cookieless.test.ts shows), so a flag read just
	 * before the identify arrives after it. PostHog counts it the next
	 * anonymous visitor's; here it stays with the visitor who read the flag.
	 */
	it("counts an event captured before an identify and sent after it as the visitor who identified", async () => {
		const read = new Date("2025-01-10T11:00:01.000Z");
		const identified = new Date("2025-01-10T11:00:01.001Z");
		const flagRead = cookieless(read, { event: "$feature_flag_called" });
		const first = await processEvent(event);
		// The identify, sent at once, 1 ms on the way; the flag read 3 s later in a batch, 20 ms
		// on the way: corrected, the flag read is the later of the two, by the device's clock not.
		const identify = await processEvent(
			{ ...identifyEvent, timestamp: identified.toISOString(), uuid: uuidAt(identified) },
			{ sentAt: identified, at: new Date(identified.getTime() + 1) },
		);
		const sent = new Date(read.getTime() + 3_000);
		const late = await processEvent(flagRead, {
			sentAt: sent,
			at: new Date(sent.getTime() + 20),
		});
		expect(props(identify).$anon_distinct_id).toBe(first?.distinct_id);
		expect(late?.distinct_id).toBe(first?.distinct_id);
		expect(props(late).$session_id).toBe(props(first).$session_id);
		// Logged out after: someone new, as before.
		const after = await processEvent(eventABitLater, { at: aBitLater });
		expect(after?.distinct_id).not.toBe(first?.distinct_id);
	});

	it("counts an identify for every event of its batch by when each happened, wherever it is in it", async () => {
		const first = await processEvent(event);
		const outcomes = await processBatch(
			[eventABitLater, identifyEvent, { ...postIdentifyEvent, timestamp: aBitLater.toISOString() }],
			{ at: aBitLater },
		);
		const [loggedOut, identify, identified] = outcomes.map((outcome) =>
			outcome.kind === "kept" ? outcome.event : undefined,
		);
		expect(props(identify).$anon_distinct_id).toBe(first?.distinct_id);
		// Ten minutes after the identify, though first in the batch: logged out, someone new.
		expect(loggedOut?.distinct_id).not.toBe(first?.distinct_id);
		expect(props(loggedOut).$session_id).not.toBe(props(first).$session_id);
		// Under the id given: the identified visitor's session, the one they began anonymous.
		expect(props(identified).$session_id).toBe(props(first).$session_id);
	});

	it("orders an event in the identify's millisecond by its batch, else by the two UUIDv7s", async () => {
		const at = new Date("2025-01-10T11:00:01.000Z");
		const uuidWith = (fill: number) => uuidv7(at.getTime(), new Uint8Array(10).fill(fill));
		const first = await processEvent(event);
		// Sent apart: posthog-js makes a millisecond's UUIDv7s in order, so the lower is first.
		await processEvent({ ...identifyEvent, timestamp: at.toISOString(), uuid: uuidWith(0x22) });
		const earlier = await processEvent(cookieless(at, { uuid: uuidWith(0x11) }));
		const later = await processEvent(cookieless(at, { uuid: uuidWith(0x33) }));
		expect(earlier?.distinct_id).toBe(first?.distinct_id);
		expect(later?.distinct_id).not.toBe(first?.distinct_id);
		// In one batch, by its order, whatever their uuids.
		const other = { ip: "5.6.7.8" };
		const [, before] = await processBatch(
			[
				{ ...identifyEvent, timestamp: at.toISOString(), uuid: uuidWith(0x22) },
				cookieless(at, { uuid: uuidWith(0x11) }),
			],
			other,
		);
		const anonymous = await processEvent(cookieless(new Date(at.getTime() - 1)), other);
		expect(before?.kind === "kept" ? before.event.distinct_id : undefined).not.toBe(
			anonymous?.distinct_id,
		);
	});

	it("asks the state once a batch for a day, however many events", async () => {
		await processBatch([event, eventABitLater, identifyEvent, postIdentifyEvent]);
		expect(store.tracks).toBe(1);
		await processBatch([nonCookielessEvent]);
		expect(store.tracks).toBe(1);
	});
});

describe("timestamp out of range", () => {
	it("should drop only the event with out-of-range timestamp, not other events in batch", async () => {
		const old = cookieless(new Date("2025-01-05T11:00:00Z"));
		const outcomes = await processBatch([old, event, nonCookielessEvent]);
		expect(outcomes[0]).toMatchObject({
			kind: "dropped",
			reason: "cookieless_timestamp_out_of_range",
		});
		expect(outcomes[1]?.kind).toBe("kept");
		expect(outcomes[2]).toEqual({ kind: "kept", event: nonCookielessEvent });
	});

	it("counts an event from the future on the day it is stored under: today", async () => {
		// PostHog's test drops an event two days ahead; its capture, as Plovent's clock does,
		// first moves anything over 23 hours ahead to now (`correctTimestamp`), and the hash
		// takes the time the event is stored with. So it is today's visitor, not dropped.
		const future = cookieless(new Date("2025-01-12T11:00:00Z"));
		const [moved, today] = await processBatch([future, event]);
		expect(moved?.kind).toBe("kept");
		expect(moved?.kind === "kept" && moved.event.distinct_id).toEqual(
			today?.kind === "kept" && today.event.distinct_id,
		);
	});

	it("should include ingestion warning for dropped events", async () => {
		const old = cookieless(new Date("2025-01-05T11:00:00Z"));
		const [outcome] = await processBatch([old]);
		expect(outcome).toMatchObject({
			kind: "dropped",
			warning: {
				type: "cookieless_timestamp_out_of_range",
				details: { eventUuid: old.uuid, event: old.event, distinctId: old.distinct_id },
			},
		});
	});
});

describe("disabled", () => {
	it("should drop all cookieless events", async () => {
		expect(await processEvent(event, { mode: 0 })).toBeUndefined();
	});

	it("should pass through non-cookieless events", async () => {
		expect(await processEvent(nonCookielessEvent, { mode: 0 })).toBe(nonCookielessEvent);
	});

	it("should emit an ingestion warning for each dropped cookieless event", async () => {
		const outcomes = await processBatch([event, nonCookielessEvent], { mode: 0 });
		expect(outcomes[0]).toEqual({
			kind: "dropped",
			reason: "cookieless_team_disabled",
			warning: {
				type: "cookieless_team_disabled",
				details: { eventUuid: event.uuid, event: event.event, distinctId: event.distinct_id },
			},
		});
		expect(outcomes[1]).toEqual({ kind: "kept", event: nonCookielessEvent });
	});
});

describe("stateless mode, which PostHog has retired", () => {
	it("gives a visitor one session a day, however long they are idle, and keeps no state", async () => {
		const actual1 = await processEvent(event, { mode: 1 });
		const actual2 = await processEvent(eventMuchLater, { mode: 1, at: muchLater });
		expect(actual1?.distinct_id?.startsWith("cookieless_")).toBe(true);
		expect(actual2?.distinct_id).toEqual(actual1?.distinct_id);
		expect(props(actual2).$session_id).toEqual(props(actual1).$session_id);
		expect(store.tracks).toBe(0);
		const tomorrow = await processEvent(eventDifferentDay, { mode: 1, at: differentDay });
		expect(tomorrow?.distinct_id).not.toEqual(actual1?.distinct_id);
		expect(props(tomorrow).$session_id).not.toEqual(props(actual1).$session_id);
	});

	it("gives the same id stateful mode gives a visitor who never identified", async () => {
		const stateless = await processEvent(event, { mode: 1 });
		const stateful = await processEvent(event, { mode: 2 });
		expect(stateless?.distinct_id).toEqual(stateful?.distinct_id);
	});

	it("drops `$identify`, which it cannot join", async () => {
		const outcomes = await processBatch([identifyEvent, postIdentifyEvent], { mode: 1 });
		expect(outcomes[0]).toEqual({ kind: "dropped", reason: "cookieless_stateless_identify" });
		expect(outcomes[1]?.kind === "kept" && outcomes[1].event.distinct_id).toBe(
			identifiedDistinctId,
		);
	});
});

describe("ingestion warnings", () => {
	it("should emit warning when user agent is missing", async () => {
		const withoutUA = { ...event, properties: { ...props(event), $raw_user_agent: undefined } };
		const [outcome] = await processBatch([withoutUA]);
		expect(outcome).toEqual({
			kind: "dropped",
			reason: "cookieless_missing_ua",
			warning: {
				type: "cookieless_missing_user_agent",
				details: {
					eventUuid: event.uuid,
					event: event.event,
					distinctId: event.distinct_id,
					missingProperty: "$raw_user_agent",
				},
			},
		});
	});

	it("should emit warning when IP is missing", async () => {
		const [outcome] = await processBatch([event], { ip: null });
		expect(outcome).toMatchObject({
			kind: "dropped",
			reason: "cookieless_missing_ip",
			warning: { type: "cookieless_missing_ip", details: { missingProperty: "$ip" } },
		});
	});

	it("should emit warning when host is missing", async () => {
		const withoutHost = { ...event, properties: { ...props(event), $host: undefined } };
		const [outcome] = await processBatch([withoutHost]);
		expect(outcome).toMatchObject({
			kind: "dropped",
			reason: "cookieless_missing_host",
			warning: { type: "cookieless_missing_host", details: { missingProperty: "$host" } },
		});
	});
});

describe("Plovent's inputs", () => {
	it("reads the address from the request, never the event's `$ip`", async () => {
		const actual1 = await processEvent({
			...event,
			properties: { ...props(event), $ip: "9.9.9.9" },
		});
		const actual2 = await processEvent({
			...event,
			properties: { ...props(event), $ip: "8.8.8.8" },
		});
		expect(actual1?.distinct_id).toEqual(actual2?.distinct_id);
	});

	it("takes the request's user agent where the event sends none, and its URL's host for `$host`", async () => {
		const sent = await processEvent(event);
		const fromRequest = await processEvent(
			{
				...event,
				properties: {
					$cookieless_mode: true,
					$current_url: "https://www.example.com/pricing?plan=pro",
				},
			},
			{ requestUserAgent: userAgent },
		);
		expect(fromRequest?.distinct_id).toEqual(sent?.distinct_id);
	});

	it("counts a site's subdomains as one site", async () => {
		const www = await processEvent({
			...event,
			properties: { ...props(event), $host: "www.example.com" },
		});
		const app = await processEvent({
			...event,
			properties: { ...props(event), $host: "app.example.com" },
		});
		expect(www?.distinct_id).toEqual(app?.distinct_id);
	});

	it("takes the user agent off the person writes, wherever the SDK put them", async () => {
		const actual = await processEvent({
			...event,
			$set: { $raw_user_agent: userAgent, plan: "pro" },
			$set_once: { $initial_raw_user_agent: userAgent },
			properties: {
				...props(event),
				$set: { $raw_user_agent: userAgent, email: "a@example.com" },
				$set_once: { $initial_raw_user_agent: userAgent, $initial_os: "Mac OS X" },
			},
		});
		expect(actual?.$set).toEqual({ plan: "pro" });
		expect(actual?.$set_once).toEqual({});
		expect(props(actual).$set).toEqual({ email: "a@example.com" });
		expect(props(actual).$set_once).toEqual({ $initial_os: "Mac OS X" });
		expect(JSON.stringify(actual)).not.toContain(userAgent);
		expect(JSON.stringify(actual)).not.toContain("1.2.3.4");
	});

	it("moves a browser SDK's `properties.distinct_id` too", async () => {
		const { distinct_id: _top, ...rest } = event;
		const actual = await processEvent({
			...rest,
			properties: { ...props(event), distinct_id: COOKIELESS_SENTINEL },
		});
		expect(actual?.distinct_id?.startsWith("cookieless_")).toBe(true);
		expect(props(actual).distinct_id).toBe(actual?.distinct_id);
	});

	it("names an event that came without a uuid, so an identify sent again counts once", async () => {
		const { uuid: _uuid, ...unnamed } = identifyEvent;
		const actual = await processEvent(unnamed);
		expect(actual?.uuid).toMatch(/^[0-9a-f-]{36}$/);
	});
});

/** posthog-js's event from a browser, its user agent `$raw_user_agent`. */
const browsing = (at: Date, agent: string): WireEvent => ({
	...cookieless(at),
	properties: { ...(cookieless(at).properties as object), $raw_user_agent: agent },
});

const CHROME_130 =
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
const CHROME_131 = CHROME_130.replace("Chrome/130", "Chrome/131");
const FIREFOX = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0";
const PRIVATE_RELAY: VisitorNetwork = { asn: 36183, asOrganization: "Akamai Technologies, Inc." };
const HOME: VisitorNetwork = { asn: 7922, asOrganization: "Comcast Cable Communications, LLC" };

describe("the visitor as hashed (identity.ts)", () => {
	it("keeps a visitor whose browser updated within the day, and their session", async () => {
		const before = await processEvent(browsing(now, CHROME_130));
		const after = await processEvent(browsing(aBitLater, CHROME_131), { at: aBitLater });
		expect(after?.distinct_id).toBe(before?.distinct_id);
		expect(props(after).$session_id).toBe(props(before).$session_id);
		expect(props(after).$device_id).toBe(props(before).$device_id);
	});

	it("still tells two browsers on one address apart", async () => {
		const chrome = await processEvent(browsing(now, CHROME_131));
		const firefox = await processEvent(browsing(now, FIREFOX));
		expect(firefox?.distinct_id).not.toBe(chrome?.distinct_id);
	});

	it("keeps a relay visitor whose address moved within its /24, and their session", async () => {
		const first = await processEvent(event, { ip: "172.224.226.9", network: PRIVATE_RELAY });
		const moved = await processEvent(eventABitLater, {
			ip: "172.224.226.77",
			network: PRIVATE_RELAY,
			at: aBitLater,
		});
		expect(moved?.distinct_id).toBe(first?.distinct_id);
		expect(props(moved).$session_id).toBe(props(first).$session_id);
		const elsewhere = await processEvent(event, { ip: "172.224.227.9", network: PRIVATE_RELAY });
		expect(elsewhere?.distinct_id).not.toBe(first?.distinct_id);
	});

	it("keeps a relay visitor whose IPv6 address moved within its /48", async () => {
		const first = await processEvent(event, {
			ip: "2a02:26f7:b380:1be0::1",
			network: PRIVATE_RELAY,
		});
		const moved = await processEvent(event, {
			ip: "2a02:26f7:b380:a32d::5",
			network: PRIVATE_RELAY,
		});
		expect(moved?.distinct_id).toBe(first?.distinct_id);
	});

	it("keeps a home's neighbours apart: its IPv4 address is exact", async () => {
		const one = await processEvent(event, { ip: "198.51.100.7", network: HOME });
		const neighbour = await processEvent(event, { ip: "198.51.100.8", network: HOME });
		const unknown = await processEvent(event, { ip: "198.51.100.8" });
		expect(neighbour?.distinct_id).not.toBe(one?.distinct_id);
		expect(unknown?.distinct_id).toBe(neighbour?.distinct_id);
	});

	it("keeps an IPv6 visitor through their device's new temporary address, and not the next link", async () => {
		const morning = await processEvent(event, {
			ip: "2001:db8:1234:5678:a1b2:c3d4:e5f6:789",
			network: HOME,
		});
		const afternoon = await processEvent(event, {
			ip: "2001:db8:1234:5678:1f2e::7988",
			network: HOME,
		});
		const nextDoor = await processEvent(event, {
			ip: "2001:db8:1234:5679:a1b2:c3d4:e5f6:789",
			network: HOME,
		});
		expect(afternoon?.distinct_id).toBe(morning?.distinct_id);
		expect(nextDoor?.distinct_id).not.toBe(morning?.distinct_id);
	});

	it("follows an identify through a relay's moved address and an update, in stateful mode", async () => {
		await processEvent(
			{ ...identifyEvent, properties: { ...props(identifyEvent), $raw_user_agent: CHROME_130 } },
			{ ip: "172.224.226.9", network: PRIVATE_RELAY },
		);
		// Logged out a minute after the identify, on the same address and browser.
		const minuteLater = new Date(now.getTime() + 60_000);
		const before = await processEvent(browsing(minuteLater, CHROME_130), {
			ip: "172.224.226.9",
			network: PRIVATE_RELAY,
			at: minuteLater,
		});
		const after = await processEvent(browsing(aBitLater, CHROME_131), {
			ip: "172.224.226.200",
			network: PRIVATE_RELAY,
			at: aBitLater,
		});
		expect(after?.distinct_id).toBe(before?.distinct_id);
	});

	it("keeps none of what it read: the stored event has no address, user agent or network", async () => {
		const actual = await processEvent(
			{
				...browsing(now, CHROME_131),
				properties: { ...props(browsing(now, CHROME_131)), $ip: "172.224.226.9" },
			},
			{ ip: "172.224.226.9", network: PRIVATE_RELAY },
		);
		const stored = JSON.stringify(actual);
		for (const part of ["172.224.226", "Chrome/", "Windows NT", "36183", "Akamai"]) {
			expect(stored).not.toContain(part);
		}
	});
});

describe("counting by country (`countingFor`)", () => {
	const COUNT_ID = "dGhpcyBpcyBhIGNvdW50IGlk";
	const counted = (id: string | undefined, at = now) =>
		cookieless(at, {
			properties: {
				...(cookieless(at).properties as object),
				...(id === undefined ? {} : { $count_id: id }),
			},
		});

	it("counts by the count cookie's id in its place, whatever the address and browser", async () => {
		const first = await processEvent(counted(COUNT_ID), { cookie: true, ip: "1.2.3.4" });
		const moved = await processEvent(counted(COUNT_ID, aBitLater), {
			cookie: true,
			ip: "5.6.7.8",
		});
		expect(first?.distinct_id).toBe(moved?.distinct_id);
		expect(props(first).$session_id).toBe(props(moved).$session_id);
		expect(String(first?.distinct_id)).not.toMatch(/^cookieless_unlinked_/u);
		// Another id is another visitor, on the same address and browser.
		const other = await processEvent(counted("YW5vdGhlciBjb3VudCBpZA"), { cookie: true });
		expect(other?.distinct_id).not.toBe(first?.distinct_id);
		// Nothing of it is kept, nor of what the device sent.
		expect(props(first)).not.toHaveProperty("$count_id");
		expect(props(first)).not.toHaveProperty("$raw_user_agent");
	});

	it("reads a count id only where the cookie counts the visitor: elsewhere as if none were sent, and keeps none", async () => {
		// The browser sends one it holds in memory before it hears how the visitor is counted.
		for (const truncate of [false, true]) {
			const plain = await processEvent(counted(undefined), { truncate, ip: "198.51.100.7" });
			const sent = await processEvent(counted(COUNT_ID), { truncate, ip: "198.51.100.7" });
			expect(sent?.distinct_id).toBe(plain?.distinct_id);
			expect(String(sent?.distinct_id)).not.toMatch(/^cookieless_unlinked_/u);
			expect(props(sent).$session_id).toBe(props(plain).$session_id);
			expect(props(sent)).not.toHaveProperty("$count_id");
			// Another id on the same address and browser is the same visitor: it is never read.
			const other = await processEvent(counted("YW5vdGhlciBjb3VudCBpZA"), {
				truncate,
				ip: "198.51.100.7",
			});
			expect(other?.distinct_id).toBe(plain?.distinct_id);
		}
	});

	it("counts an event without a count cookie's id page by page", async () => {
		for (const id of [undefined, "short", "not an id at all, with spaces"]) {
			const kept = await processEvent(counted(id), { cookie: true });
			expect(String(kept?.distinct_id)).toMatch(/^cookieless_unlinked_/u);
			expect(props(kept).$cookieless_unlinked).toBe(true);
			expect(props(kept)).not.toHaveProperty("$count_id");
		}
	});

	it("hashes the address without its last octet where it says to cut it", async () => {
		const near = await processEvent(event, { truncate: true, ip: "198.51.100.200" });
		const same = await processEvent(eventABitLater, { truncate: true, ip: "198.51.100.7" });
		expect(near?.distinct_id).toBe(same?.distinct_id);
		const exact = await processEvent(event, { ip: "198.51.100.200" });
		const apart = await processEvent(eventABitLater, { ip: "198.51.100.7" });
		expect(exact?.distinct_id).not.toBe(apart?.distinct_id);
	});

	it("names the browser from the request where the page sent no user agent, and keeps neither", async () => {
		const chrome =
			"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
		const { $raw_user_agent: _agent, ...rest } = cookieless(now).properties as Record<
			string,
			unknown
		>;
		const kept = await processEvent(cookieless(now, { properties: rest }), {
			requestUserAgent: chrome,
		});
		expect(props(kept).$browser).toBe("Chrome");
		expect(props(kept).$os).toBe("Mac OS X");
		expect(props(kept)).not.toHaveProperty("$raw_user_agent");
		// One the page named keeps its own.
		const named = await processEvent(
			cookieless(now, { properties: { ...rest, $browser: "Firefox" } }),
			{ requestUserAgent: chrome },
		);
		expect(props(named).$browser).toBe("Firefox");
	});
});

describe("the processor", () => {
	it("hashes with the request's network", async () => {
		const processorAt = (ip: string, network?: VisitorNetwork) =>
			cookielessProcessor({
				store,
				mode: async () => 2,
				timezone: () => "UTC",
				// Placed where no one is asked, so counted by the hash.
				request: { ip, userAgent: null, country: "US", ...(network ? { network } : {}) },
			});
		const tenant = { project_id: PROJECT, enabled: true, quota: null };
		const idAt = async (ip: string, network?: VisitorNetwork) => {
			const [outcome] = await processorAt(ip, network).process(
				tenant,
				[event],
				null,
				now.getTime(),
			);
			return outcome?.kind === "kept" ? outcome.event.distinct_id : undefined;
		};
		expect(await idAt("172.224.226.9", PRIVATE_RELAY)).toBe(
			await idAt("172.224.226.10", PRIVATE_RELAY),
		);
		expect(await idAt("172.224.226.9")).not.toBe(await idAt("172.224.226.10"));
	});

	it("records each warning type once an hour a project, off the batch", async () => {
		const recorded: Array<{ project: string; types: string[] }> = [];
		const processor = cookielessProcessor({
			store,
			mode: async () => 0,
			timezone: () => "UTC",
			request: { ip: "1.2.3.4", userAgent: null },
			warn: (project, warnings) =>
				void recorded.push({ project, types: warnings.map((warning) => warning.type) }),
		});
		const tenant = { project_id: "warned", enabled: true, quota: null };
		const outcomes = await processor.process(tenant, [event, event], null, now.getTime());
		expect(outcomes.map((outcome) => outcome.kind)).toEqual(["dropped", "dropped"]);
		await processor.process(tenant, [event], null, now.getTime() + 60_000);
		expect(recorded).toEqual([{ project: "warned", types: ["cookieless_team_disabled"] }]);
		await processor.process(tenant, [event], null, now.getTime() + 3_600_000);
		expect(recorded).toHaveLength(2);
	});

	it("fails cookieless events closed where the project's mode cannot be read", async () => {
		const processor = cookielessProcessor({
			store,
			mode: () => Promise.reject(new Error("flags object unreachable")),
			timezone: () => "UTC",
			request: { ip: "1.2.3.4", userAgent: null },
		});
		const outcomes = await processor.process(
			{ project_id: PROJECT, enabled: true, quota: null },
			[event, nonCookielessEvent],
			null,
			now.getTime(),
		);
		expect(outcomes).toEqual([
			{ kind: "unsent", reason: "cookieless_fail_close" },
			{ kind: "kept", event: nonCookielessEvent },
		]);
	});
});

/** A day's salt as one made before schemes were kept: read as PostHog's. */
const madeBefore = (salt = crypto.getRandomValues(new Uint8Array(16))) => ({
	salt,
	scheme: POSTHOG_SCHEME,
});
const DAY = "2025-01-10";
const NEXT_DAY = "2025-01-11";
const fromBase64 = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

describe("the scheme of the day's salt", () => {
	it("hashes PostHog's shared test cases as PostHog does under a salt made before schemes", async () => {
		for (const testCase of cases.test_cases) {
			const using = new MemoryCookielessStore();
			using.salts.set(DAY, madeBefore(fromBase64(testCase.salt)));
			const properties = {
				$cookieless_mode: true,
				$host: testCase.root_domain,
				$raw_user_agent: testCase.user_agent,
				...(testCase.hash_extra ? { $cookieless_extra: testCase.hash_extra } : {}),
			};
			// `n` is how many identifies came before: that many, sent first.
			const identifies = Array.from({ length: testCase.n }, () => ({
				...identifyEvent,
				properties: { ...props(identifyEvent), ...properties },
				uuid: uuidAt(now),
			}));
			const outcomes = await applyCookieless(
				[...identifies, { ...cookieless(now), properties }],
				{
					project: String(testCase.team_id),
					mode: 2,
					timezone: "UTC",
					ip: testCase.ip,
					network: PRIVATE_RELAY,
					userAgent: null,
					sentAt: null,
					now: now.getTime(),
				},
				using,
			);
			const last = outcomes.at(-1);
			expect(last?.kind === "kept" ? last.event.distinct_id : undefined).toBe(
				`cookieless_${testCase.expected.replace(/=+$/, "")}`,
			);
		}
	});

	it("keeps a day hashed one way: PostHog's all day where its salt was made before, the current from the next", async () => {
		store.salts.set(DAY, madeBefore());
		// Under the day's salt made before, a browser update is someone new, as it was all day.
		const before = await processEvent(browsing(now, CHROME_130));
		const after = await processEvent(browsing(aBitLater, CHROME_131), { at: aBitLater });
		expect(after?.distinct_id).not.toBe(before?.distinct_id);
		// A visitor seen before the deploy and after it, the same browser, stays one, their session too.
		const again = await processEvent(browsing(aBitLater, CHROME_130), { at: aBitLater });
		expect(again?.distinct_id).toBe(before?.distinct_id);
		expect(props(again).$session_id).toBe(props(before).$session_id);
		// The next day's salt is made under the current scheme: the update is the same visitor.
		const nextBefore = await processEvent(browsing(differentDay, CHROME_130), {
			at: differentDay,
		});
		const nextAfter = await processEvent(browsing(differentDay, CHROME_131), {
			at: differentDay,
		});
		expect(store.salts.get(NEXT_DAY)?.scheme).toBe(CURRENT_SCHEME);
		expect(nextAfter?.distinct_id).toBe(nextBefore?.distinct_id);
	});

	it("hashes a relay's address exact under a salt made before, network or none, as a batch queued before the deploy", async () => {
		store.salts.set(DAY, madeBefore());
		const queued = await processEvent(event, { ip: "172.224.226.9" });
		const carried = await processEvent(event, { ip: "172.224.226.9", network: PRIVATE_RELAY });
		expect(carried?.distinct_id).toBe(queued?.distinct_id);
		const moved = await processEvent(event, { ip: "172.224.226.77", network: PRIVATE_RELAY });
		expect(moved?.distinct_id).not.toBe(carried?.distinct_id);
	});

	it("re-hashes after an identify by the day's scheme, in a batch that spans two days' salts", async () => {
		const oldSalt = madeBefore();
		store.salts.set(DAY, oldSalt);
		const late = new Date("2025-01-10T23:50:00Z");
		const early = new Date("2025-01-11T00:10:00Z");
		const identifyAt = (when: Date) => ({
			...identifyEvent,
			timestamp: when.toISOString(),
			uuid: uuidAt(when),
			properties: { ...props(identifyEvent), $raw_user_agent: CHROME_130 },
		});
		const outcomes = await processBatch(
			[
				identifyAt(late),
				browsing(late, CHROME_130),
				identifyAt(early),
				browsing(early, CHROME_131),
			],
			{ ip: "172.224.226.9", network: PRIVATE_RELAY, at: new Date("2025-01-11T00:20:00Z") },
		);
		const [, lateAnon, , earlyAnon] = outcomes.map((outcome) =>
			outcome.kind === "kept" ? outcome.event : undefined,
		);
		const newSalt = store.salts.get(NEXT_DAY);
		expect(newSalt?.scheme).toBe(CURRENT_SCHEME);
		// Logged out after one identify, `n` is 1: each re-hashed with its own day's reading.
		expect(lateAnon?.distinct_id).toBe(
			hashToDistinctId(
				doHash(oldSalt.salt, PROJECT, "172.224.226.9", "example.com", CHROME_130, 1, ""),
			),
		);
		// The new day's keyed by the project's salt, derived from its day's (`project-salt.ts`).
		expect(earlyAnon?.distinct_id).toBe(
			hashToDistinctId(
				doHash(
					await projectSaltFor(newSalt?.salt as Uint8Array, PROJECT),
					PROJECT,
					"172.224.226.0/24",
					"example.com",
					userAgentForHash(CHROME_131),
					1,
					"",
				),
			),
		);
	});
});

describe("an event cut to what counting needs, before a yes where one is asked", () => {
	it("keeps the page without its query, the referrer's site, and no campaign, keyword or device", () => {
		const wire: WireEvent = {
			event: "$pageview",
			distinct_id: "cookieless_abc",
			properties: {
				$current_url: "https://shop.example/pricing?utm_source=mail&id=7#top",
				$pathname: "/pricing",
				$host: "shop.example",
				$referrer: "https://www.google.com/search?q=private+words",
				$referring_domain: "www.google.com",
				$search_engine: "google",
				ph_keyword: "private words",
				utm_source: "mail",
				gclid: "abc123",
				$screen_width: 1440,
				$viewport_height: 720,
				$timezone: "Europe/Paris",
				$timezone_offset: -60,
				// A site's own property of that name is the site's.
				timezone: "kept",
				$set_once: {
					$initial_current_url: "https://shop.example/?utm_campaign=autumn",
					$initial_referrer: "https://news.example.org/item?id=9",
					$initial_utm_campaign: "autumn",
					$initial_referring_domain: "news.example.org",
				},
			},
		};
		const out = minimized(wire);
		expect(out.properties).toEqual({
			$current_url: "https://shop.example/pricing",
			$pathname: "/pricing",
			$host: "shop.example",
			$referrer: "https://www.google.com",
			$referring_domain: "www.google.com",
			$search_engine: "google",
			timezone: "kept",
			$set_once: {
				$initial_current_url: "https://shop.example/",
				$initial_referrer: "https://news.example.org",
				$initial_referring_domain: "news.example.org",
			},
		});
		// A copy: what it was given is left as it was.
		expect(wire.properties?.utm_source).toBe("mail");
	});

	it("leaves a direct visit and an address that is none as they were", () => {
		const out = minimized({
			event: "$pageview",
			properties: { $referrer: "$direct", $current_url: "not a url" },
		});
		expect(out.properties).toEqual({ $referrer: "$direct", $current_url: "not a url" });
	});
});
