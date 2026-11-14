/**
 * @vitest-environment jsdom
 *
 * The recorder against a stand-in client and rrweb: what posthog-js's
 * recorder does with each rrweb event (packages/browser/src/extensions/replay/
 * external/lazy-loaded-session-recorder.ts at
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a, MIT, (c) PostHog Inc.), held in
 * the terms this client sends them in: `$snapshot` events to `/s/`.
 */

import type { ReplayConfig, SessionReplayOptions } from "../../src/replay/config.ts";
import { SessionRecorder } from "../../src/replay/recorder.ts";
import { CONFIG, click, fakeClient, fakeRrweb, mutation } from "./support.ts";
import { ALL_PARTS } from "./parts-support.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function setup(
	config: Partial<ReplayConfig> = {},
	{
		options = {},
		visible = true,
		client = {},
	}: {
		options?: SessionReplayOptions;
		visible?: boolean;
		client?: Parameters<typeof fakeClient>[0];
	} = {},
) {
	const fake = fakeClient(client);
	const rrweb = fakeRrweb();
	const recorder = new SessionRecorder(
		fake.client,
		{ compressEvents: false, ...options },
		visible,
		rrweb.record,
		ALL_PARTS,
	);
	recorder.start({ ...CONFIG, ...config });
	return { ...fake, rrweb, recorder };
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2026-10-08T12:00:00Z"));
});

afterEach(() => {
	vi.useRealTimers();
});

describe("a fresh recording", () => {
	it("is held until the user interacts, then sent to /s/ as a $snapshot", async () => {
		const { recorder, rrweb, sent, touchSession } = setup();
		await vi.advanceTimersByTimeAsync(5000);
		expect(sent).toEqual([]);
		expect(recorder.flushHoldReason).toBe("no_interaction_since_recording_started");

		const at = Date.now();
		rrweb.emit(click(at));
		expect(touchSession).toHaveBeenCalledWith(at);
		await vi.advanceTimersByTimeAsync(2000);

		expect(sent).toHaveLength(1);
		const [request] = sent;
		expect(request?.path).toBe("/s/");
		expect(request?.init).toMatchObject({ method: "POST", compression: "gzip-js" });
		expect(request?.init.query?._).toBe(String(Date.now()));
		const [event] = request?.events ?? [];
		expect(event).toMatchObject({
			event: "$snapshot",
			distinct_id: "distinct-1",
			properties: {
				$session_id: "session-1",
				$window_id: "window-1",
				$lib: "plovent-browser",
				$lib_version: "9.9.9",
				distinct_id: "distinct-1",
				// `/s/` reads the token from the event, as PostHog's capture does
				token: "phc_token",
				$snapshot_host: "localhost",
			},
		});
		expect(event?.uuid).toMatch(UUID);
		const types = event?.properties.$snapshot_data.map(
			(snapshot: { type: number }) => snapshot.type,
		);
		expect(types?.slice(0, 2)).toEqual([4, 2]);
		expect(types?.at(-1)).toBe(3);
		expect(event?.properties.$snapshot_data).toContainEqual(
			expect.objectContaining({
				type: 5,
				data: { tag: "$recording_started", payload: { reason: "recording_initialized" } },
			}),
		);
	});

	it("names the visitor's experiment arms on each batch, by variant key, a preview's never", async () => {
		const flags = {
			name: "featureFlags",
			onFeatureFlags: () => ({ dispose: () => {} }),
			getAllFeatureFlags: () => [
				{
					key: "hero",
					value: { slot: "hero" },
					enabled: true,
					variant: undefined,
					variantKey: "b",
				},
				{ key: "theme", value: "dark", enabled: true, variant: "dark", variantKey: undefined },
				{
					key: "pricing",
					value: "bold",
					enabled: true,
					variant: "bold",
					variantKey: "bold",
					reason: { code: "preview" },
				},
			],
		};
		const { rrweb, sent } = setup({}, { client: { extensions: { featureFlags: flags } } });
		rrweb.emit(click(Date.now()));
		await vi.advanceTimersByTimeAsync(2000);
		expect(sent[0]?.events[0]?.properties.$feature_variants).toEqual({ hero: "b" });
	});

	it("ships on a clean unload of a page that was seen, by beacon", () => {
		const { sent } = setup();
		window.dispatchEvent(new Event("beforeunload"));
		expect(sent).toHaveLength(1);
		expect(sent[0]?.init).toMatchObject({ transport: "sendBeacon" });
		expect(sent[0]?.init.compression).toBeUndefined();
	});

	it("does not ship from a tab that was never seen", () => {
		const { sent } = setup({}, { visible: false });
		window.dispatchEvent(new Event("beforeunload"));
		expect(sent).toEqual([]);
	});
});

describe("privacy", () => {
	it("masks every input, and passwords always, by default", () => {
		const { rrweb } = setup();
		expect(rrweb.options).toMatchObject({
			maskAllInputs: true,
			maskInputOptions: { password: true },
			recordCrossOriginIframes: false,
			recordAfter: "DOMContentLoaded",
		});
	});

	it("keeps posthog-js's privacy classes as well as Plovent's", () => {
		const { rrweb } = setup();
		const block = rrweb.options?.blockClass as RegExp;
		const mask = rrweb.options?.maskTextClass as RegExp;
		expect(["ph-no-capture", "plovent-no-capture"].every((name) => block.test(name))).toBe(true);
		expect(block.test("no-capture")).toBe(false);
		expect(["ph-mask", "plovent-mask"].every((name) => mask.test(name))).toBe(true);
		expect(rrweb.options?.ignoreSelector).toBe(".plovent-ignore-input, .ph-ignore-input");
	});

	it("masks more where configured", () => {
		const { rrweb } = setup(
			{ maskTextSelector: "*", blockSelector: ".card", maskAllInputs: true },
			{ options: { maskInputOptions: { email: true, password: false } } },
		);
		expect(rrweb.options).toMatchObject({
			maskTextSelector: "*",
			blockSelector: ".card",
			// password stays masked whatever is asked
			maskInputOptions: { email: true, password: true },
		});
	});
});

describe("console logs", () => {
	it("are recorded only where remote config asks", () => {
		expect(setup().rrweb.options?.plugins).toEqual([]);
		const plugins = setup({ consoleLogs: true }).rrweb.options?.plugins ?? [];
		expect(plugins.map((plugin) => plugin.name)).toEqual(["rrweb/console@1"]);
	});
});

describe("sampling", () => {
	it("records nothing of a session sampled out, and says so", async () => {
		const { recorder, rrweb, sent, values } = setup({ sampleRate: 0 });
		expect(recorder.status).toBe("disabled");
		expect(values.sampled).toBe("!session-1");
		rrweb.emit(click());
		await vi.advanceTimersByTimeAsync(5000);
		expect(sent).toEqual([]);
	});

	it("records a session sampled in, and keeps the decision with the session", async () => {
		const { recorder, rrweb, sent, values } = setup({ sampleRate: 1 });
		expect(recorder.status).toBe("sampled");
		expect(values).toMatchObject({ sampled: "session-1", sample_rate: 1 });
		rrweb.emit(click());
		await vi.advanceTimersByTimeAsync(2000);
		expect(sent).toHaveLength(1);
	});

	it("records a session sampled out where its visitor is in an arm short of its day's recordings, and no other", async () => {
		const flagsIn = (variantKey: string) => ({
			name: "featureFlags",
			onFeatureFlags: () => ({ dispose: () => {} }),
			getAllFeatureFlags: () => [
				{ key: "hero", value: { slot: "hero" }, enabled: true, variant: undefined, variantKey },
			],
		});
		const shortArms = { hero: ["b"] };
		const kept = setup(
			{ sampleRate: 0, shortArms },
			{ client: { extensions: { featureFlags: flagsIn("b") } } },
		);
		expect(kept.recorder.status).toBe("sampled");
		expect(kept.values.sampled).toBe("session-1");
		kept.rrweb.emit(click());
		await vi.advanceTimersByTimeAsync(2000);
		expect(kept.sent).toHaveLength(1);
		expect(kept.sent[0]?.events[0]?.properties.$snapshot_data).toContainEqual(
			expect.objectContaining({
				type: 5,
				data: expect.objectContaining({
					tag: "$recording_started",
					payload: { reason: "experiment_arm" },
				}),
			}),
		);
		// The control has had its day's: left out, as the rate says.
		const left = setup(
			{ sampleRate: 0, shortArms },
			{ client: { extensions: { featureFlags: flagsIn("control") } } },
		);
		expect(left.recorder.status).toBe("disabled");
		// No flags, no arm.
		expect(setup({ sampleRate: 0, shortArms }).recorder.status).toBe("disabled");
	});

	it("records a session sampled out once sampling is overridden", async () => {
		const { recorder, rrweb, sent } = setup({ sampleRate: 0 });
		recorder.overrideSampling();
		expect(recorder.status).toBe("sampled");
		rrweb.emit(click());
		await vi.advanceTimersByTimeAsync(2000);
		expect(sent).toHaveLength(1);
	});
});

describe("minimum duration", () => {
	it("sends nothing until the session is long enough", async () => {
		const { rrweb, sent } = setup({ minimumDurationMs: 10_000 });
		rrweb.emit(click());
		await vi.advanceTimersByTimeAsync(4000);
		expect(sent).toEqual([]);
		await vi.advanceTimersByTimeAsync(7000);
		rrweb.emit(click());
		await vi.advanceTimersByTimeAsync(2000);
		expect(sent).toHaveLength(1);
		expect(sent[0]?.events[0]?.properties.$snapshot_data.length).toBeGreaterThan(3);
	});

	it("drops a recording that never got long enough when the page goes", () => {
		const { rrweb, sent } = setup({ minimumDurationMs: 10_000 });
		rrweb.emit(click());
		window.dispatchEvent(new Event("pagehide"));
		expect(sent).toEqual([]);
	});
});

describe("a new session", () => {
	it("ends the old recording and starts the new one with a full snapshot", async () => {
		const { rrweb, sent, setSession, snapshots } = setup();
		rrweb.emit(click());
		await vi.advanceTimersByTimeAsync(2000);
		expect(sent).toHaveLength(1);

		setSession({ sessionId: "session-2", sessionStartTimestamp: Date.now() });
		rrweb.emit(click());
		await vi.advanceTimersByTimeAsync(2000);

		const old = snapshots().filter(({ sessionId }) => sessionId === "session-1");
		const fresh = snapshots().filter(({ sessionId }) => sessionId === "session-2");
		expect(old.at(-1)?.snapshot).toMatchObject({
			type: 5,
			data: {
				tag: "$session_ending",
				payload: { currentSessionId: "session-1", nextSessionId: "session-2" },
			},
		});
		expect(fresh.map(({ snapshot }) => snapshot.type).slice(0, 2)).toEqual([4, 2]);
		expect(fresh.map(({ snapshot }) => snapshot)).toContainEqual(
			expect.objectContaining({
				type: 5,
				data: expect.objectContaining({ tag: "$session_starting" }),
			}),
		);
		expect(rrweb.stop).toHaveBeenCalledTimes(1);
	});

	it("is followed when the client starts one, without input", async () => {
		const { rrweb, setSession, snapshots } = setup();
		rrweb.emit(click());
		setSession({ sessionId: "session-2", sessionStartTimestamp: Date.now() });
		rrweb.emit(mutation());
		rrweb.emit(click());
		await vi.advanceTimersByTimeAsync(4000);
		expect(new Set(snapshots().map(({ sessionId }) => sessionId))).toEqual(
			new Set(["session-1", "session-2"]),
		);
	});
});

describe("idle", () => {
	it("pauses after five minutes without input, and heals with a full snapshot on return", async () => {
		const { rrweb, snapshots } = setup();
		rrweb.emit(click());
		await vi.advanceTimersByTimeAsync(2000);

		vi.setSystemTime(Date.now() + 5 * 60 * 1000 + 1);
		rrweb.emit(mutation());
		await vi.advanceTimersByTimeAsync(2000);
		const tags = () =>
			snapshots()
				.map(({ snapshot }) => snapshot)
				.filter((snapshot) => snapshot.type === 5)
				.map((snapshot) => (snapshot.data as { tag: string }).tag);
		expect(tags()).toContain("sessionIdle");

		// while idle, what is not input is dropped
		const before = snapshots().length;
		rrweb.emit(mutation());
		await vi.advanceTimersByTimeAsync(2000);
		expect(snapshots().length).toBe(before);

		rrweb.emit(click());
		await vi.advanceTimersByTimeAsync(2000);
		expect(tags()).toContain("sessionNoLongerIdle");
		expect(rrweb.record.takeFullSnapshot).toHaveBeenCalled();
	});
});

describe("sending", () => {
	it("pauses for a minute when recordings are quota limited, dropping what comes meanwhile", async () => {
		let limited = true;
		const { rrweb, sent } = setup(
			{},
			{
				client: {
					respond: () => ({
						statusCode: 200,
						json: limited ? { status: "Ok", quota_limited: ["recordings"] } : { status: "Ok" },
					}),
				},
			},
		);
		rrweb.emit(click());
		await vi.advanceTimersByTimeAsync(2000);
		expect(sent).toHaveLength(1);
		limited = false;

		rrweb.emit(click());
		await vi.advanceTimersByTimeAsync(2000);
		expect(sent).toHaveLength(1);

		await vi.advanceTimersByTimeAsync(60_000);
		rrweb.emit(click());
		await vi.advanceTimersByTimeAsync(2000);
		expect(sent).toHaveLength(2);
	});

	it("retries a failed batch with backoff, the same uuid each time", async () => {
		let failures = 2;
		const { rrweb, sent } = setup(
			{},
			{
				client: {
					respond: () =>
						failures-- > 0 ? { statusCode: 503 } : { statusCode: 200, json: { status: "Ok" } },
				},
			},
		);
		rrweb.emit(click());
		await vi.advanceTimersByTimeAsync(2000);
		expect(sent).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(4500);
		expect(sent).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(9000);
		expect(sent).toHaveLength(3);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(sent).toHaveLength(3);
		expect(new Set(sent.map((request) => request.events[0]?.uuid)).size).toBe(1);
	});

	it("does not retry a batch refused for good", async () => {
		const { rrweb, sent } = setup({}, { client: { respond: () => ({ statusCode: 400 }) } });
		rrweb.emit(click());
		await vi.advanceTimersByTimeAsync(60_000);
		expect(sent).toHaveLength(1);
	});

	it("sends nothing, and keeps nothing, once capture is no longer allowed", async () => {
		const { rrweb, sent, setCanCapture } = setup();
		rrweb.emit(click());
		setCanCapture(false);
		await vi.advanceTimersByTimeAsync(5000);
		expect(sent).toEqual([]);
	});

	it("names the distinct id the snapshots were taken under", async () => {
		const { rrweb, sent, setDistinctId } = setup();
		rrweb.emit(click());
		setDistinctId("someone-else");
		await vi.advanceTimersByTimeAsync(2000);
		expect(sent[0]?.events[0]?.distinct_id).toBe("distinct-1");
	});
});

describe("blocked URLs", () => {
	it("pause the recording, and leaving them resumes it with a full snapshot", async () => {
		const { recorder, rrweb, snapshots } = setup({
			urlBlocklist: [{ url: "/secret", matching: "regex" }],
		});
		rrweb.emit(click());
		window.history.pushState({}, "", "/secret/page");
		rrweb.emit(click());
		expect(recorder.status).toBe("paused");
		await vi.advanceTimersByTimeAsync(2000);
		const paused = snapshots().length;
		rrweb.emit(mutation());
		await vi.advanceTimersByTimeAsync(2000);
		expect(snapshots().length).toBe(paused);

		window.history.pushState({}, "", "/open");
		rrweb.emit(click());
		await vi.advanceTimersByTimeAsync(2000);
		expect(recorder.status).toBe("active");
		const tags = snapshots()
			.map(({ snapshot }) => snapshot)
			.filter((snapshot) => snapshot.type === 5)
			.map((snapshot) => (snapshot.data as { tag: string }).tag);
		expect(tags).toEqual(expect.arrayContaining(["recording paused", "recording resumed"]));
	});
});

describe("pageviews", () => {
	it("are marked in the recording, since rrweb does not see a single-page app navigate", async () => {
		const { rrweb, capturedEvent, snapshots } = setup();
		rrweb.emit(click());
		capturedEvent("$pageview", { $current_url: "https://example.com/next" });
		await vi.advanceTimersByTimeAsync(2000);
		expect(snapshots().map(({ snapshot }) => snapshot)).toContainEqual(
			expect.objectContaining({
				type: 5,
				data: { tag: "$pageview", payload: { href: "https://example.com/next" } },
			}),
		);
	});
});

describe("stopping", () => {
	it("stops rrweb and sends what it holds", async () => {
		const { recorder, rrweb, sent } = setup();
		rrweb.emit(click());
		recorder.stop();
		expect(rrweb.stop).toHaveBeenCalled();
		expect(recorder.isStarted).toBe(false);
		expect(sent).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(sent).toHaveLength(1);
	});

	it("discards what it holds when the project stops recording", async () => {
		const { recorder, rrweb, sent } = setup();
		rrweb.emit(click());
		recorder.discard();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(sent).toEqual([]);
	});
});

describe("remote config's experiment arms (API.md §5.8)", () => {
	it("reads the arms short of their day's recordings, and none over an integrator's own rate", async () => {
		const { resolveReplayConfig } = await import("../../src/replay/config.ts");
		const logger = { warn: () => {}, error: () => {}, info: () => {} } as never;
		const block = {
			endpoint: "/s/",
			sampleRate: "0.1",
			experimentArms: { perDay: 20, short: { hero: ["b", 3], bad: "x", none: [] } },
		};
		expect((resolveReplayConfig(block, {}, logger) as ReplayConfig).shortArms).toEqual({
			hero: ["b"],
		});
		expect(
			(resolveReplayConfig(block, { sampleRate: 0.5 }, logger) as ReplayConfig).shortArms,
		).toEqual({});
		expect(
			(resolveReplayConfig({ endpoint: "/s/" }, {}, logger) as ReplayConfig).shortArms,
		).toEqual({});
	});
});
