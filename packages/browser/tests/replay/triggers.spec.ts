/**
 * @vitest-environment jsdom
 *
 * The recorder with triggers: a session buffers until its URL, event or
 * linked-flag trigger matches, all of them or any one, then ships what it
 * held; version 2's trigger groups each decide with their own conditions,
 * properties and sample; and `startRecording`'s overrides.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser/src/__tests__/extensions/replay/lazy-sessionrecording.test.ts,
 * its "URL blocking", "Event triggering", "linked flags", "trigger activation
 * re-entry guard" and "V2 Trigger Groups Integration" tests.
 *
 * Changed for Plovent: remote config reaches the recorder through
 * `resolveReplayConfig` as the replay entry reads it; captured events come
 * from the client's `onEvent`; flags from the flags extension
 * (`fakeFlags`); the person's properties from the replay's own storage, where
 * posthog-js reads its persistence's `$stored_person_properties`; and what
 * ships is what reaches `/s/`.
 */

import { type ReplayConfig, resolveReplayConfig } from "../../src/replay/config.ts";
import { SessionRecorder } from "../../src/replay/recorder.ts";
import { PERSON_PROPERTIES_KEY } from "../../src/replay/session-props.ts";
import { GROUP_SAMPLING_PREFIX, URL_TRIGGER_ACTIVATED_SESSION } from "../../src/replay/triggers.ts";
import { fakeClient, fakeFlags, fakeRrweb, fullSnapshot, meta } from "./support.ts";
import { ALL_PARTS } from "./parts-support.ts";

type Recorder = SessionRecorder & Record<string, any>;

const incremental = (source: number, timestamp = Date.now()) => ({
	type: 3,
	data: { source },
	timestamp,
});
const custom = (tag: string, payload: unknown = {}, timestamp = Date.now()) => ({
	type: 5,
	data: { tag, payload },
	timestamp,
});

/** A recorder over a stand-in client and a quiet rrweb, as posthog-js's tests stub it. */
function setup(options: { flags?: boolean; triggerPendingBufferIntervalMs?: number } = {}) {
	const flags = fakeFlags();
	const fake = fakeClient({
		extensions: options.flags === false ? {} : { featureFlags: flags.extension },
	});
	const rrweb = fakeRrweb({ quiet: true });
	const recorder = new SessionRecorder(
		fake.client,
		{
			compressEvents: false,
			...(options.triggerPendingBufferIntervalMs === undefined
				? {}
				: { triggerPendingBufferIntervalMs: options.triggerPendingBufferIntervalMs }),
		},
		true,
		rrweb.record,
		ALL_PARTS,
	) as Recorder;
	const start = (block: Record<string, unknown>) =>
		recorder.start(
			resolveReplayConfig(
				{ endpoint: "/s/", ...block },
				{ compressEvents: false },
				fake.client.logger,
			) as ReplayConfig,
		);
	const shipped = () =>
		fake.sent.flatMap((request) =>
			request.events.flatMap((event) => event.properties.$snapshot_data),
		);
	return { fake, flags, rrweb, recorder, start, shipped };
}

/** posthog-js's `fakeNavigateTo`: the page moves, and the next rrweb event sees it. */
const navigate = (path: string) => window.history.pushState({}, "", path);

beforeEach(() => {
	navigate("/");
});

afterEach(() => {
	vi.useRealTimers();
});

describe("URL blocking", () => {
	it("does not flush buffer and includes pause event when hitting blocked URL", () => {
		const { recorder, rrweb, start, fake } = setup();
		start({ urlBlocklist: [{ matching: "regex", url: "/blocked" }] });
		// Emit some events before hitting blocked URL
		rrweb.emit(incremental(1) as never);
		rrweb.emit(incremental(2) as never);

		// Simulate URL change to blocked URL
		navigate("/blocked");

		// Verify subsequent events are not captured while on blocked URL
		rrweb.emit(incremental(3) as never);
		rrweb.emit(incremental(4) as never);

		expect(fake.sent).toEqual([]);
		expect(recorder["_buffer"].data.map((event: any) => event.data.source)).toEqual([1, 2]);

		// Simulate URL change to allowed URL, and the recording resumes with a full snapshot
		navigate("/allowed");
		rrweb.emit(incremental(5) as never);
		expect(rrweb.record.takeFullSnapshot).toHaveBeenCalled();
		expect(rrweb.record.addCustomEvent).toHaveBeenCalledWith("recording resumed", {
			reason: "left blocked url",
		});
		expect(recorder["_buffer"].data.map((event: any) => event.data.source)).toEqual([1, 2, 5]);
	});

	it("only pauses once when sampling determines session should not record", () => {
		const { recorder, rrweb, start, fake } = setup();
		start({ sampleRate: "0.00", urlBlocklist: [{ matching: "regex", url: "/blocked" }] });
		vi.mocked(rrweb.record.addCustomEvent).mockClear();
		expect(recorder.status).toBe("disabled");
		expect(recorder["_urlTriggerMatching"].urlBlocked).toBe(false);
		expect(recorder["_buffer"].data).toHaveLength(0);

		navigate("/blocked");
		// check is trigger by rrweb emit, not the navigation per se, so...
		rrweb.emit(fullSnapshot({ source: 1 }));

		expect(fake.sent).toEqual([]);
		expect(recorder.status).toBe("paused");
		expect(recorder["_urlTriggerMatching"].urlBlocked).toBe(true);
		expect(recorder["_buffer"].data).toHaveLength(0);
		expect(rrweb.record.addCustomEvent).toHaveBeenCalledWith("recording paused", {
			reason: "url blocker",
		});
		vi.mocked(rrweb.record.addCustomEvent).mockClear();

		rrweb.emit(incremental(1) as never);
		// regression: to check we've not accidentally got stuck in a pausing loop
		expect(rrweb.record.addCustomEvent).not.toHaveBeenCalledWith("recording paused", {
			reason: "url blocker",
		});
	});
});

describe("Event triggering", () => {
	it("uses the active snapshot interval immediately after a trigger matches", () => {
		vi.useFakeTimers();
		const { recorder, fake, rrweb } = setup();
		recorder.start({
			...(resolveReplayConfig(
				{ endpoint: "/s/", eventTriggers: ["$exception"] },
				{},
				fake.client.logger,
			) as ReplayConfig),
		});
		recorder["_options"].fullSnapshotIntervalMs = 30_000;

		fake.capturedEvent("$exception");
		expect(recorder.status).toBe("active");

		vi.mocked(rrweb.record.takeFullSnapshot).mockClear();
		vi.advanceTimersByTime(30_000);
		expect(rrweb.record.takeFullSnapshot).toHaveBeenCalledTimes(1);
	});

	it("does not restart the snapshot timer when a trigger matches on a blocked URL", () => {
		vi.useFakeTimers();
		const { recorder, rrweb, start, fake } = setup();
		navigate("/blocked");
		start({
			eventTriggers: ["$exception"],
			urlBlocklist: [{ url: "/blocked", matching: "regex" }],
		});

		rrweb.emit(fullSnapshot());
		expect(recorder.status).toBe("paused");
		expect(recorder["_fullSnapshotTimer"]).toBeUndefined();

		fake.capturedEvent("$exception");

		expect(recorder.status).toBe("paused");
		expect(recorder["_fullSnapshotTimer"]).toBeUndefined();
	});

	it.each([
		[undefined, 60_000],
		[120_000, 120_000],
		[1000, 1000],
		[3_600_000, 3_600_000],
		[0, 60_000],
		[-1, 60_000],
		[999, 60_000],
		[3_600_001, 60_000],
		[Number.NaN, 60_000],
		[Number.POSITIVE_INFINITY, 60_000],
	])("uses pending trigger buffer interval %s as %s", (configuredInterval, expectedInterval) => {
		const { recorder, start } = setup(
			configuredInterval === undefined
				? {}
				: { triggerPendingBufferIntervalMs: configuredInterval },
		);
		start({ eventTriggers: ["$exception"] });

		expect(recorder.status).toBe("buffering");
		expect(recorder["_fullSnapshotIntervalMillis"]).toBe(expectedInterval);
	});

	it("flushes buffer and starts when sees event", () => {
		const { recorder, rrweb, start, fake, shipped } = setup();
		start({ eventTriggers: ["$exception"] });
		expect(recorder.status).toBe("buffering");
		const events = [incremental(1), incremental(2)];
		for (const event of events) rrweb.emit(event as never);
		expect(recorder["_buffer"].data).toEqual(events);
		fake.capturedEvent("not-$exception");
		expect(recorder.status).toBe("buffering");
		fake.capturedEvent("$exception");
		expect(recorder.status).toBe("active");
		expect(recorder["_buffer"].data).toHaveLength(0);
		expect(shipped()).toEqual(events);
		expect(fake.values[`event_trigger_activated_session`]).toBe("session-1");
	});

	it("starts if sees an event but still waiting for a URL when in OR", () => {
		const { recorder, rrweb, start, fake } = setup();
		start({
			eventTriggers: ["$exception"],
			urlTriggers: [{ url: "start-on-me", matching: "regex" }],
			triggerMatchType: "any",
		});

		expect(recorder.status).toBe("buffering");
		rrweb.emit(incremental(1) as never);
		rrweb.emit(incremental(2) as never);
		expect(recorder["_buffer"].data).toHaveLength(2);

		fake.capturedEvent("not-$exception");
		expect(recorder.status).toBe("buffering");

		fake.capturedEvent("$exception");
		// even though still waiting for URL to trigger
		expect(recorder.status).toBe("active");
	});

	it("does not start if sees an event but still waiting for a URL when in AND", () => {
		const { recorder, rrweb, start, fake } = setup();
		start({
			eventTriggers: ["$exception"],
			urlTriggers: [{ url: "start-on-me", matching: "regex" }],
			triggerMatchType: "all",
		});

		expect(recorder.status).toBe("buffering");
		rrweb.emit(incremental(1) as never);
		rrweb.emit(incremental(2) as never);
		expect(recorder["_buffer"].data).toHaveLength(2);

		fake.capturedEvent("not-$exception");
		expect(recorder.status).toBe("buffering");

		fake.capturedEvent("$exception");
		// because still waiting for URL to trigger
		expect(recorder.status).toBe("buffering");

		// and we can name which leg is still pending so a customer can debug the buffering
		expect((recorder["_strategy"] as any).getPendingTriggerConditions(recorder.sessionId)).toEqual([
			"URL condition not matched",
		]);
	});

	it("starts once the page matches a URL trigger, without releasing the interaction hold", () => {
		const { recorder, rrweb, start, fake } = setup();
		start({ urlTriggers: [{ url: "/checkout", matching: "regex" }] });
		expect(recorder.status).toBe("buffering");

		navigate("/checkout/step-1");
		// a mutation, not a user's input
		rrweb.emit(incremental(0) as never);

		expect(recorder.status).toBe("active");
		expect(fake.values[URL_TRIGGER_ACTIVATED_SESSION]).toBe("session-1");
		expect(rrweb.record.addCustomEvent).toHaveBeenCalledWith("$recording_started", {
			reason: "url_trigger_matched",
			matchedUrl: window.location.href,
		});
		// URL triggers only scope where recording is allowed: nobody has interacted yet
		expect(recorder.flushHoldReason).toBe("no_interaction_since_recording_started");
	});

	it("evaluates recording status once per active flush", () => {
		const { recorder, start } = setup();
		start({});
		recorder["_holdFlushUntilInteraction"] = false;
		expect(recorder.status).toBe("active");
		const getStatus = vi.spyOn(recorder["_strategy"] as any, "getStatus");

		recorder["_flushBuffer"]();

		expect(getStatus).toHaveBeenCalledTimes(1);
	});

	it("reports a pending condition once per change, and again after leaving buffering", () => {
		const { recorder, start, fake } = setup();
		const info = vi.spyOn(fake.client.logger, "info");
		start({ urlTriggers: [{ url: "start-on-me", matching: "regex" }] });
		// A fresh recorder holds all flushes until interaction; this test targets trigger buffering.
		recorder["_holdFlushUntilInteraction"] = false;
		const reported = () =>
			info.mock.calls.flatMap(([message]) =>
				typeof message === "string" && message.startsWith("buffering:") ? [message] : [],
			);

		recorder["_flushBuffer"]();
		recorder["_flushBuffer"]();
		expect(reported()).toEqual(["buffering: URL condition not matched"]);
		expect(fake.values.session_props).toMatchObject({
			props: { $sdk_debug_replay_pending_trigger_conditions: ["URL condition not matched"] },
		});

		recorder.overrideTrigger("url");
		recorder["_flushBuffer"]();
		expect(fake.values.session_props).toMatchObject({
			props: { $sdk_debug_replay_pending_trigger_conditions: [] },
		});
		delete fake.values[URL_TRIGGER_ACTIVATED_SESSION];
		recorder["_flushBuffer"]();

		expect(reported()).toEqual([
			"buffering: URL condition not matched",
			"buffering: URL condition not matched",
		]);
	});

	it("never sends data when sampling is false regardless of event triggers", () => {
		// a regression test: the buffered data was sent when the event trigger fired
		// before the sample rate was taken into account, and then would immediately stop
		const { recorder, rrweb, start, fake } = setup();
		start({ eventTriggers: ["$exception"], sampleRate: "0.00", triggerMatchType: "all" });

		expect(recorder.status).toBe("buffering");
		expect(recorder["_buffer"].data).toHaveLength(0);
		rrweb.emit(incremental(1) as never);
		rrweb.emit(incremental(2) as never);

		fake.capturedEvent("$exception");
		expect(recorder.status).toBe("disabled");
		expect(fake.sent).toEqual([]);
	});

	it("sends data when sampling is false and there is an event triggers in OR mode", () => {
		const { recorder, rrweb, start, fake } = setup();
		start({ eventTriggers: ["$exception"], sampleRate: "0.00", triggerMatchType: "any" });

		expect(recorder.status).toBe("buffering");
		rrweb.emit(incremental(1) as never);
		rrweb.emit(incremental(2) as never);

		fake.capturedEvent("$exception");
		expect(recorder.status).toBe("active");
		expect(fake.sent).toHaveLength(1);
	});

	it("clears buffer but keeps most recent meta event when trigger pending and receiving full snapshot", () => {
		const { recorder, rrweb, start } = setup();
		start({ eventTriggers: ["$exception"] });
		expect(recorder.status).toBe("buffering");

		const at = Date.now();
		rrweb.emit(incremental(1, at) as never);
		rrweb.emit(meta(at));
		rrweb.emit(custom("test", {}, at) as never);
		rrweb.emit(fullSnapshot({}, at));

		// Buffer should only data since (including) the meta event
		expect(recorder["_buffer"].data).toEqual([
			meta(at),
			custom("test", {}, at),
			fullSnapshot({}, at),
		]);
	});

	it("discards what it buffered for triggers that never matched as the page goes", () => {
		const { recorder, rrweb, start, fake } = setup();
		start({ eventTriggers: ["$exception"] });
		rrweb.emit(incremental(1) as never);

		recorder["_onBeforeUnload"]();

		expect(recorder["_buffer"].data).toHaveLength(0);
		expect(fake.sent).toEqual([]);
		expect(window.sessionStorage.length).toBe(0);
	});
});

describe("trigger activation re-entry guard", () => {
	it("defers reentrant URL activation until the event activation completes", () => {
		const { recorder, rrweb, start, fake } = setup();
		navigate("/unmatched");
		start({
			eventTriggers: ["test_event"],
			urlTriggers: [{ url: "/has-to-be-present", matching: "regex" }],
			triggerMatchType: "all",
		});
		expect(recorder.status).toBe("buffering");
		rrweb.emit(incremental(1) as never);
		const nestedUrlDecisions: unknown[] = [];
		let emissions = 0;
		vi.mocked(rrweb.record.addCustomEvent).mockImplementation((tag: string, payload: any) => {
			if (++emissions > 20) throw new Error("bounded recursion sentinel");
			if (tag === "$recording_started" && payload.reason === "event_trigger_matched") {
				navigate("/has-to-be-present/first");
				rrweb.emit(custom(tag, payload) as never);
				nestedUrlDecisions.push(fake.values[URL_TRIGGER_ACTIVATED_SESSION]);
			} else {
				rrweb.emit(custom(tag, payload) as never);
			}
		});

		fake.capturedEvent("test_event");
		expect(nestedUrlDecisions).toEqual([undefined]);
		expect(recorder["_isActivatingTrigger"]).toBe(false);
		expect(recorder.status).toBe("buffering");
		navigate("/has-to-be-present/second");
		rrweb.emit(incremental(1) as never);
		expect(fake.values[URL_TRIGGER_ACTIVATED_SESSION]).toBe("session-1");
		expect(recorder.status).toBe("active");
		recorder["_flushBuffer"]();
		expect(fake.sent.at(-1)?.events[0]?.properties.$session_id).toBe("session-1");
		expect(emissions).toBeLessThanOrEqual(20);
	});

	it("allows trigger activation to complete successfully with re-entry guard", () => {
		const { recorder, rrweb, start, fake } = setup();
		start({ eventTriggers: ["button_clicked"] });
		expect(recorder.status).toBe("buffering");
		rrweb.emit(incremental(1) as never);
		rrweb.emit(incremental(2) as never);

		fake.capturedEvent("button_clicked");

		expect(recorder.status).toBe("active");
		expect(fake.sent).toHaveLength(1);
	});
});

describe("linked flags", () => {
	it("uses the active snapshot interval immediately after a linked flag matches", () => {
		vi.useFakeTimers();
		const { recorder, rrweb, start, flags } = setup();
		start({ linkedFlag: "the-flag-key" });
		recorder["_options"].fullSnapshotIntervalMs = 30_000;

		flags.setFlags({ "the-flag-key": "literally-anything" });
		expect(recorder.status).toBe("active");

		vi.mocked(rrweb.record.takeFullSnapshot).mockClear();
		vi.advanceTimersByTime(30_000);
		expect(rrweb.record.takeFullSnapshot).toHaveBeenCalledTimes(1);
	});

	it("does not postpone the full snapshot when the linked flag stays truthy across reloads", () => {
		vi.useFakeTimers();
		const { recorder, rrweb, start, flags } = setup();
		start({ linkedFlag: "the-flag-key" });
		recorder["_options"].fullSnapshotIntervalMs = 30_000;

		flags.setFlags({ "the-flag-key": true });
		expect(recorder.status).toBe("active");
		vi.mocked(rrweb.record.takeFullSnapshot).mockClear();

		// flags reload repeatedly while the linked flag stays truthy; this must not
		// restart the interval and starve the periodic full snapshot
		vi.advanceTimersByTime(20_000);
		flags.setFlags({ "the-flag-key": true });
		vi.advanceTimersByTime(20_000);
		flags.setFlags({ "the-flag-key": true });

		// 40s of wall-clock have elapsed with a 30s interval, so the snapshot must have fired
		expect(rrweb.record.takeFullSnapshot).toHaveBeenCalledTimes(1);
	});

	it("stores the linked flag on flags response", () => {
		const { recorder, start, flags } = setup();
		start({ linkedFlag: "the-flag-key" });

		expect(recorder["_linkedFlagMatching"].linkedFlag).toEqual("the-flag-key");
		expect(recorder["_linkedFlagMatching"].linkedFlagSeen).toEqual(false);
		expect(recorder.status).toEqual("buffering");
		expect(flags.subscribers.size).toBe(1);

		flags.setFlags({ "the-flag-key": true });
		expect(recorder["_linkedFlagMatching"].linkedFlagSeen).toEqual(true);
		expect(recorder.status).toEqual("active");

		flags.setFlags({ different: true, keys: true });
		expect(recorder["_linkedFlagMatching"].linkedFlagSeen).toEqual(false);
		expect(recorder.status).toEqual("buffering");
	});

	it("does not react to flags that are present but false", () => {
		const { recorder, start, flags } = setup();
		start({ linkedFlag: "the-flag-key" });
		expect(recorder.status).toEqual("buffering");

		flags.setFlags({ "the-flag-key": false });
		expect(recorder["_linkedFlagMatching"].linkedFlagSeen).toEqual(false);
		expect(recorder.status).toEqual("buffering");
	});

	it("can handle linked flags with variants", () => {
		const { recorder, start, flags } = setup();
		start({ linkedFlag: { flag: "the-flag-key", variant: "test-a" } });

		expect(recorder["_linkedFlagMatching"].linkedFlag).toEqual({
			flag: "the-flag-key",
			variant: "test-a",
		});
		expect(recorder.status).toEqual("buffering");

		flags.setFlags({ "the-flag-key": "test-a" });
		expect(recorder["_linkedFlagMatching"].linkedFlagSeen).toEqual(true);
		expect(recorder.status).toEqual("active");

		flags.setFlags({ "the-flag-key": "control" });
		expect(recorder["_linkedFlagMatching"].linkedFlagSeen).toEqual(false);
		expect(recorder.status).toEqual("buffering");
	});

	it("can handle linked flags with any variants", () => {
		const { recorder, start, flags } = setup();
		// when the variant is any we only send the key
		start({ linkedFlag: "the-flag-key" });
		expect(recorder.status).toEqual("buffering");

		flags.setFlags({ "the-flag-key": "literally-anything" });
		expect(recorder["_linkedFlagMatching"].linkedFlagSeen).toEqual(true);
		expect(recorder.status).toEqual("active");

		flags.setFlags({ "not-the-flag-key": "literally-anything" });
		expect(recorder["_linkedFlagMatching"].linkedFlagSeen).toEqual(false);
		expect(recorder.status).toEqual("buffering");
	});

	it("reads flags already loaded when recording starts", () => {
		const { recorder, start, flags } = setup();
		flags.setFlags({ "the-flag-key": true });
		start({ linkedFlag: "the-flag-key" });
		expect(recorder.status).toEqual("active");
	});

	it("can be overriden", () => {
		const { recorder, start } = setup();
		start({ linkedFlag: "the-flag-key" });
		expect(recorder["_linkedFlagMatching"].linkedFlagSeen).toEqual(false);
		expect(recorder.status).toEqual("buffering");

		recorder.overrideLinkedFlag();

		expect(recorder["_linkedFlagMatching"].linkedFlagSeen).toEqual(true);
		expect(recorder.status).toEqual("active");
	});

	/**
	 * this is partly a regression test, with a running rrweb,
	 * if you don't pause while buffering
	 * the browser can be trapped in an infinite loop of pausing
	 * while trying to report it is paused
	 */
	it("can be paused while waiting for flag", () => {
		const { recorder, rrweb, start } = setup();
		navigate("/blocked");
		start({ linkedFlag: "the-flag-key", urlBlocklist: [{ matching: "regex", url: "/blocked" }] });

		expect(recorder["_linkedFlagMatching"].linkedFlag).toEqual("the-flag-key");
		expect(recorder.status).toEqual("buffering");

		rrweb.emit(incremental(1) as never);
		expect(recorder["_linkedFlagMatching"].linkedFlagSeen).toEqual(false);
		expect(recorder.status).toEqual("paused");

		recorder.overrideLinkedFlag();
		expect(recorder["_linkedFlagMatching"].linkedFlagSeen).toEqual(true);
		expect(recorder.status).toEqual("paused");

		navigate("/allowed");
		expect(recorder.status).toEqual("paused");

		rrweb.emit(incremental(1) as never);
		expect(recorder.status).toEqual("active");
	});

	it("waits, and says why, where no flags extension is installed", () => {
		const { recorder, start, fake } = setup({ flags: false });
		const warn = vi.spyOn(fake.client.logger, "warn");
		start({ linkedFlag: "the-flag-key" });
		expect(recorder.status).toEqual("buffering");
		expect(warn).toHaveBeenCalledWith(
			"recording waits for a linked flag, which needs the flags extension: install flags()",
		);
	});
});

describe("V2 Trigger Groups Integration", () => {
	const errors = {
		id: "error-group",
		name: "Error Tracking",
		sampleRate: 1.0,
		conditions: { matchType: "any", events: [{ name: "$exception" }] },
	};
	const groups = (...triggerGroups: Record<string, unknown>[]) => ({ version: 2, triggerGroups });
	const matched = (fake: ReturnType<typeof fakeClient>) =>
		(fake.values.session_props as { props: Record<string, unknown> } | undefined)?.props
			.$sdk_debug_replay_matched_recording_trigger_groups;

	it("describes pending conditions within trigger groups", () => {
		const { recorder, start } = setup();
		start(groups(errors));

		expect(recorder.status).toBe("buffering");
		expect((recorder["_strategy"] as any).getPendingTriggerConditions(recorder.sessionId)).toEqual([
			'trigger group "Error Tracking": event condition not matched',
		]);
	});

	it("uses the active snapshot interval immediately after a trigger group matches", () => {
		vi.useFakeTimers();
		const { recorder, rrweb, start, fake } = setup();
		start(groups(errors));
		recorder["_options"].fullSnapshotIntervalMs = 30_000;

		fake.capturedEvent("$exception");
		expect(recorder.status).toBe("sampled");

		vi.mocked(rrweb.record.takeFullSnapshot).mockClear();
		vi.advanceTimersByTime(30_000);
		expect(rrweb.record.takeFullSnapshot).toHaveBeenCalledTimes(1);
	});

	it("registers session properties when trigger group matches and is sampled", () => {
		const { recorder, start, fake } = setup();
		start(groups(errors));
		expect(recorder.status).toBe("buffering");

		fake.capturedEvent("$exception");

		expect(recorder.status).toBe("sampled");
		expect(matched(fake)).toEqual([
			{ id: "error-group", name: "Error Tracking", matched: true, sampled: true },
		]);
	});

	it("respects URL blocklist even when trigger group matches", () => {
		const { recorder, rrweb, start, fake } = setup();
		start({
			...groups({
				id: "all-events",
				name: "All Events",
				sampleRate: 1.0,
				conditions: { matchType: "any", events: [{ name: "$pageview" }] },
			}),
			urlBlocklist: [{ matching: "regex", url: "/admin" }],
		});
		expect(recorder.status).toBe("buffering");

		navigate("/admin");
		rrweb.emit(incremental(1) as never);
		fake.capturedEvent("$pageview");

		// Should be PAUSED, not SAMPLED (blocklist takes priority)
		expect(recorder.status).toBe("paused");
	});

	it("tracks multiple trigger groups with union behavior", () => {
		const { recorder, start, fake } = setup();
		start(
			groups(
				{ ...errors, id: "errors" },
				{
					id: "pageviews",
					name: "Pageview Tracking",
					sampleRate: 1.0,
					conditions: { matchType: "any", events: [{ name: "$pageview" }] },
				},
			),
		);

		fake.capturedEvent("$exception");
		expect(recorder.status).toBe("sampled");
		fake.capturedEvent("$pageview");
		expect(recorder.status).toBe("sampled");

		expect(matched(fake)).toEqual([
			expect.objectContaining({ id: "errors", sampled: true }),
			expect.objectContaining({ id: "pageviews", sampled: true }),
		]);
	});

	it("triggers immediately when trigger group has empty conditions", () => {
		const { recorder, start, fake } = setup();
		start(
			groups({
				id: "all-sessions",
				name: "All Sessions",
				sampleRate: 1.0,
				minDurationMs: 0,
				conditions: { matchType: "any" },
			}),
		);

		expect(recorder.status).toBe("sampled");
		expect(matched(fake)).toEqual([
			{ id: "all-sessions", name: "All Sessions", matched: true, sampled: true },
		]);
	});

	it("does not reuse a sampled-in trigger group decision when sampleRate is lowered to 0", () => {
		const group = { id: "all-sessions", name: "All Sessions", conditions: { matchType: "any" } };
		const first = setup();
		first.start(groups({ ...group, sampleRate: 1.0 }));
		expect(first.recorder.status).toBe("sampled");
		expect(first.fake.values[GROUP_SAMPLING_PREFIX + group.id]).toEqual({
			sessionId: "session-1",
			sampleRate: 1,
			sampled: true,
		});

		// the same tab's storage, the next page
		const next = new SessionRecorder(
			first.fake.client,
			{ compressEvents: false },
			true,
			fakeRrweb({ quiet: true }).record,
			ALL_PARTS,
		) as Recorder;
		next.start(
			resolveReplayConfig(
				{ endpoint: "/s/", ...groups({ ...group, sampleRate: 0.0 }) },
				{},
				first.fake.client.logger,
			) as ReplayConfig,
		);

		expect(next.status).toBe("disabled");
		expect(first.fake.values[GROUP_SAMPLING_PREFIX + group.id]).toEqual({
			sessionId: "session-1",
			sampleRate: 0,
			sampled: false,
		});
	});

	it.each([
		{ name: "missing sampleRate", storedDecision: { sampled: true } },
		{ name: "non-numeric sampleRate", storedDecision: { sampleRate: "1.0", sampled: true } },
	])("does not reuse a trigger group decision with $name", ({ storedDecision }) => {
		const group = { id: "all-sessions", name: "All Sessions", conditions: { matchType: "any" } };
		const { recorder, start, fake } = setup();
		fake.values[GROUP_SAMPLING_PREFIX + group.id] = { ...storedDecision, sessionId: "session-1" };

		start(groups({ ...group, sampleRate: 0.0 }));

		expect(recorder.status).toBe("disabled");
		expect(fake.values[GROUP_SAMPLING_PREFIX + group.id]).toEqual({
			sessionId: "session-1",
			sampleRate: 0,
			sampled: false,
		});
	});

	it("respects sampleRate < 1.0 and samples out when triggered", () => {
		const { recorder, start, fake } = setup();
		start(
			groups({
				id: "low-sample-group",
				name: "Low Sample Rate",
				sampleRate: 0.0,
				conditions: { matchType: "any", events: [{ name: "test_event" }] },
			}),
		);
		expect(recorder.status).toBe("buffering");

		fake.capturedEvent("test_event");

		// matched but sampled out = don't record, and the properties say so for debugging
		expect(recorder.status).toBe("disabled");
		expect(matched(fake)).toEqual([
			{ id: "low-sample-group", name: "Low Sample Rate", matched: true, sampled: false },
		]);
	});

	it("matchType all requires ALL conditions to match before triggering", () => {
		const { recorder, rrweb, start, fake } = setup();
		start(
			groups({
				id: "checkout-errors",
				name: "Checkout Errors",
				sampleRate: 1.0,
				conditions: {
					matchType: "all",
					events: [{ name: "error" }],
					urls: [{ url: "/checkout", matching: "regex" }],
				},
			}),
		);
		expect(recorder.status).toBe("buffering");

		navigate("/checkout");
		rrweb.emit(incremental(1) as never);
		// URL matches but no event yet - should still be buffering
		expect(recorder.status).toBe("buffering");

		fake.capturedEvent("error");
		expect(recorder.status).toBe("sampled");
		expect(matched(fake)).toEqual([
			{ id: "checkout-errors", name: "Checkout Errors", matched: true, sampled: true },
		]);
	});

	it("respects minDurationMs and delays full recording until duration passes", () => {
		const { recorder, rrweb, start, fake, shipped } = setup();
		start(
			groups({
				id: "long-session-group",
				name: "Long Sessions",
				sampleRate: 1.0,
				minDurationMs: 1500,
				conditions: { matchType: "any", events: [{ name: "test_event" }] },
			}),
		);
		expect(recorder.status).toBe("buffering");

		fake.capturedEvent("test_event");
		// status doesn't depend on minDuration, only buffer flushing
		expect(recorder.status).toBe("sampled");

		fake.sent.length = 0;
		const { sessionStartTimestamp } = fake.client.session;
		rrweb.emit(incremental(1, sessionStartTimestamp + 100) as never);

		expect(recorder["_sessionDuration"]).toBe(100);
		expect(recorder["_isBelowMinimumDuration"]()).toBe(true);
		expect(recorder["_buffer"].data).toHaveLength(1);
		recorder["_flushBuffer"]();
		expect(fake.sent).toEqual([]);

		rrweb.emit(incremental(1, sessionStartTimestamp + 1600) as never);
		expect(recorder["_sessionDuration"]).toBe(1600);
		expect(recorder["_isBelowMinimumDuration"]()).toBe(false);
		recorder["_flushBuffer"]();
		expect(shipped()).toEqual([
			incremental(1, sessionStartTimestamp + 100),
			incremental(1, sessionStartTimestamp + 1600),
		]);
	});

	it("blocks event trigger activation when per-event property filters fail", () => {
		const { recorder, start, fake } = setup();
		start(
			groups({
				id: "high-value-errors",
				name: "High Value Errors",
				sampleRate: 1.0,
				conditions: {
					matchType: "any",
					events: [
						{
							name: "purchase_error",
							properties: [{ key: "amount", type: "event", operator: "gt", value: "100" }],
						},
					],
				},
			}),
		);
		expect(recorder.status).toBe("buffering");

		fake.capturedEvent("purchase_error", { amount: 50 });
		expect(recorder.status).toBe("buffering");

		fake.capturedEvent("purchase_error", { amount: 200 });
		expect(recorder.status).toBe("sampled");
	});

	const highValueOrVip = groups({
		id: "high-value-or-vip",
		name: "High Value Or VIP Purchases",
		sampleRate: 1.0,
		conditions: {
			matchType: "any",
			events: [
				{
					name: "purchase",
					properties: [{ key: "amount", type: "event", operator: "gt", value: "100" }],
				},
				{
					name: "purchase",
					properties: [{ key: "tier", type: "person", operator: "exact", value: "vip" }],
				},
			],
		},
	});

	it("treats multiple same-name event entries as a disjunction of property filters", () => {
		const { recorder, start, fake } = setup();
		fake.values[PERSON_PROPERTIES_KEY] = { tier: "vip" };
		start(highValueOrVip);
		expect(recorder.status).toBe("buffering");

		// First clause (amount > 100) fails, but second clause (tier = vip) matches.
		fake.capturedEvent("purchase", { amount: 50 });
		expect(recorder.status).toBe("sampled");
	});

	it("does not activate when all same-name event clauses fail", () => {
		const { recorder, start, fake } = setup();
		fake.values[PERSON_PROPERTIES_KEY] = { tier: "free" };
		start(highValueOrVip);
		expect(recorder.status).toBe("buffering");

		fake.capturedEvent("purchase", { amount: 50 });
		expect(recorder.status).toBe("buffering");

		// A later event that matches the second clause should still activate.
		fake.values[PERSON_PROPERTIES_KEY] = { tier: "vip" };
		fake.capturedEvent("purchase", { amount: 50 });
		expect(recorder.status).toBe("sampled");
	});

	it("blocks trigger activation when group-level property filters fail", () => {
		const { recorder, start, fake } = setup();
		fake.values[PERSON_PROPERTIES_KEY] = { country: "DE" };
		start(
			groups({
				id: "us-only",
				name: "US Only",
				sampleRate: 1.0,
				conditions: {
					matchType: "any",
					events: [{ name: "$exception" }],
					properties: [{ key: "country", type: "person", operator: "exact", value: "US" }],
				},
			}),
		);
		expect(recorder.status).toBe("buffering");

		fake.capturedEvent("$exception");
		expect(recorder.status).toBe("buffering");

		fake.values[PERSON_PROPERTIES_KEY] = { country: "US" };
		fake.capturedEvent("$exception");
		expect(recorder.status).toBe("sampled");
	});

	it("checks both group-level and per-event properties (both must pass)", () => {
		const { recorder, start, fake } = setup();
		fake.values[PERSON_PROPERTIES_KEY] = { country: "US" };
		start(
			groups({
				id: "us-high-value",
				name: "US High Value",
				sampleRate: 1.0,
				conditions: {
					matchType: "any",
					events: [
						{
							name: "purchase",
							properties: [{ key: "amount", type: "event", operator: "gt", value: "100" }],
						},
					],
					properties: [{ key: "country", type: "person", operator: "exact", value: "US" }],
				},
			}),
		);
		expect(recorder.status).toBe("buffering");

		fake.capturedEvent("purchase", { amount: 50 });
		expect(recorder.status).toBe("buffering");

		fake.capturedEvent("purchase", { amount: 200 });
		expect(recorder.status).toBe("sampled");
	});

	it("stops checking triggers after initial buffer flush (performance optimization)", () => {
		const { recorder, rrweb, start, fake } = setup();
		start(
			groups({
				id: "group-1",
				name: "Group 1",
				sampleRate: 1.0,
				conditions: { matchType: "any", events: [{ name: "trigger_event" }] },
			}),
		);
		const matcher = (recorder["_strategy"] as any)._triggerGroupMatchers[0];
		const check = vi.spyOn(matcher, "checkEventTriggerConditions");

		fake.capturedEvent("trigger_event");
		expect(recorder.status).toBe("sampled");
		rrweb.emit(incremental(1) as never);
		expect(check).toHaveBeenCalledTimes(1);
		expect(recorder["_buffer"].data.length).toBeGreaterThan(0);
		recorder["_flushBuffer"]();
		expect(fake.sent.length).toBeGreaterThan(0);
		check.mockClear();

		expect((recorder["_strategy"] as any)._hasCompletedInitialFlush).toBe(true);
		const statusBefore = recorder.status;
		fake.capturedEvent("another_event");
		expect(recorder.status).toBe(statusBefore);
		expect(check).not.toHaveBeenCalled();
	});

	it("reads a group's flag as PostHog keeps it, `{ key, variant }`", () => {
		const { recorder, start, flags } = setup();
		start(
			groups({
				id: "beta",
				name: "Beta",
				sampleRate: 1.0,
				conditions: { matchType: "any", flag: { key: "beta", variant: "test" } },
			}),
		);
		expect(recorder.status).toBe("buffering");
		flags.setFlags({ beta: "control" });
		expect(recorder.status).toBe("buffering");
		flags.setFlags({ beta: "test" });
		expect(recorder.status).toBe("sampled");
	});
});

describe("startRecording's overrides", () => {
	it("records as if the URL trigger had matched, releasing the interaction hold", () => {
		const { recorder, start, fake } = setup();
		start({ urlTriggers: [{ url: "/never", matching: "regex" }] });
		expect(recorder.status).toBe("buffering");

		recorder.overrideTrigger("url");

		expect(recorder.status).toBe("active");
		expect(fake.values[URL_TRIGGER_ACTIVATED_SESSION]).toBe("session-1");
		expect(recorder.flushHoldReason).toBeUndefined();
	});

	it("records as if the event trigger had matched", () => {
		const { recorder, start } = setup();
		start({ eventTriggers: ["never"] });
		recorder.overrideTrigger("event");
		expect(recorder.status).toBe("active");
	});
});
