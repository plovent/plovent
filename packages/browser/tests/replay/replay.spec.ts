/**
 * @vitest-environment jsdom
 *
 * The replay entry: it waits for remote config, loads the recorder only when
 * the project records, and drives it, as posthog-js's `SessionRecording`
 * does (packages/browser/src/extensions/replay/session-recording.ts at
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a, MIT, (c) PostHog Inc.). Then the
 * whole of it through `@plovent/browser`'s own client and transport.
 */

import type { EventPropertyContext } from "../../src/common/index.ts";
import { gunzipSync, strFromU8 } from "fflate";
import { createPostHog } from "../../src/core.ts";
import type { RecorderModule } from "../../src/replay/config.ts";
import { SessionReplay, sessionReplay } from "../../src/replay/index.ts";
import { SessionRecorder } from "../../src/replay/recorder.ts";
import { MemoryStorage } from "../helpers.ts";
import { click, fakeClient, fakeRrweb } from "./support.ts";

const RECORDING = {
	sessionRecording: {
		endpoint: "/s/",
		consoleLogRecordingEnabled: false,
		recorderVersion: "v2",
		sampleRate: null,
		minimumDurationMilliseconds: null,
		masking: null,
		urlBlocklist: [],
	},
};

/** A loader that builds the recorder over a stand-in rrweb, and counts its loads. */
function loader() {
	const rrweb = fakeRrweb();
	const load = vi.fn(async (): Promise<RecorderModule> => ({
		createRecorder: (client, options, visible, parts) =>
			new SessionRecorder(
				client,
				{ compressEvents: false, ...options },
				visible,
				rrweb.record,
				parts,
			),
	}));
	return { load, rrweb };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("sessionReplay", () => {
	it("waits for remote config, loading nothing", async () => {
		const { load } = loader();
		const replay = sessionReplay({ loadRecorder: load });
		const fake = fakeClient();
		void replay.setup(fake.client);
		await settle();
		expect(load).not.toHaveBeenCalled();
		expect(replay.status).toBe("awaiting_config");
	});

	it("never loads the recorder for a project that does not record", async () => {
		const { load } = loader();
		const replay = sessionReplay({ loadRecorder: load });
		const fake = fakeClient();
		void replay.setup(fake.client);
		fake.remoteConfig({ sessionRecording: false });
		fake.capturedEvent("$pageview");
		await settle();
		expect(load).not.toHaveBeenCalled();
		expect(replay.status).toBe("disabled");
	});

	it("loads the recorder once the project records, and records", async () => {
		const { load, rrweb } = loader();
		const replay = sessionReplay({ loadRecorder: load });
		const fake = fakeClient();
		void replay.setup(fake.client);
		fake.remoteConfig(RECORDING);
		expect(replay.status).toBe("lazy_loading");
		await settle();
		expect(load).toHaveBeenCalledTimes(1);
		expect(replay.started).toBe(true);
		expect(replay.status).toBe("active");
		expect(rrweb.record).toHaveBeenCalledTimes(1);
		replay.dispose?.();
	});

	it("keeps an unknown remote config from changing anything", async () => {
		const { load } = loader();
		const replay = sessionReplay({ loadRecorder: load });
		const fake = fakeClient();
		void replay.setup(fake.client);
		fake.remoteConfig(undefined);
		fake.remoteConfig({});
		await settle();
		expect(load).not.toHaveBeenCalled();
		expect(replay.status).toBe("awaiting_config");
	});

	it("stops, discarding, when remote config turns recording off", async () => {
		const { load, rrweb } = loader();
		const replay = sessionReplay({ loadRecorder: load });
		const fake = fakeClient();
		void replay.setup(fake.client);
		fake.remoteConfig(RECORDING);
		await settle();
		fake.remoteConfig({ sessionRecording: false });
		expect(rrweb.stop).toHaveBeenCalled();
		expect(replay.started).toBe(false);
		expect(fake.sent).toEqual([]);
	});

	it("never records with enabled: false", async () => {
		const { load } = loader();
		const replay = sessionReplay({ enabled: false, loadRecorder: load });
		const fake = fakeClient();
		void replay.setup(fake.client);
		fake.remoteConfig(RECORDING);
		await settle();
		expect(load).not.toHaveBeenCalled();
		expect(replay.status).toBe("disabled");
	});

	it("waits for consent, starting on the first event captured once it is given", async () => {
		const { load } = loader();
		const replay = sessionReplay({ loadRecorder: load });
		const fake = fakeClient();
		fake.setCanCapture(false);
		void replay.setup(fake.client);
		fake.remoteConfig(RECORDING);
		await settle();
		expect(load).not.toHaveBeenCalled();

		fake.setCanCapture(true);
		fake.capturedEvent("$pageview");
		await settle();
		expect(load).toHaveBeenCalledTimes(1);
		expect(replay.started).toBe(true);
		replay.dispose?.();
	});

	it("stops and starts on request", async () => {
		const { load, rrweb } = loader();
		const replay = sessionReplay({ loadRecorder: load });
		const fake = fakeClient();
		void replay.setup(fake.client);
		fake.remoteConfig(RECORDING);
		await settle();
		replay.stopRecording();
		expect(replay.started).toBe(false);
		expect(replay.status).toBe("disabled");
		// an event does not undo what was asked
		fake.capturedEvent("$pageview");
		expect(replay.started).toBe(false);
		replay.startRecording();
		expect(replay.started).toBe(true);
		expect(rrweb.record).toHaveBeenCalledTimes(2);
		replay.dispose?.();
	});

	it("overrides sampling on request", async () => {
		const { load } = loader();
		const replay = sessionReplay({ loadRecorder: load });
		const fake = fakeClient();
		void replay.setup(fake.client);
		fake.remoteConfig({ sessionRecording: { ...RECORDING.sessionRecording, sampleRate: 0 } });
		await settle();
		expect(replay.status).toBe("disabled");
		replay.startRecording({ sampling: true });
		expect(replay.status).toBe("sampled");
		replay.dispose?.();
	});

	it("says why a recorder that cannot load does not record, and does not retry", async () => {
		const load = vi.fn(async (): Promise<RecorderModule> => {
			throw new Error("blocked");
		});
		const replay = sessionReplay({ loadRecorder: load });
		const fake = fakeClient();
		const error = vi.spyOn(fake.client.logger, "error");
		void replay.setup(fake.client);
		fake.remoteConfig(RECORDING);
		await settle();
		fake.capturedEvent("$pageview");
		await settle();
		expect(load).toHaveBeenCalledTimes(1);
		expect(error).toHaveBeenCalledWith("could not load the session recorder", expect.any(Error));
		expect(replay.status).toBe("disabled");
		// and the session's events say so, as posthog-js's `$sdk_debug_recording_script_not_loaded`
		expect(fake.values.session_props).toMatchObject({
			sessionId: "session-1",
			props: { $sdk_debug_recording_script_not_loaded: true },
		});
	});

	it.each([
		["linked_flag", { linkedFlag: "the-flag" }, { linked_flag: true }],
		["url_trigger", { urlTriggers: [{ url: "/never", matching: "regex" }] }, { url_trigger: true }],
		["event_trigger", { eventTriggers: ["never"] }, { event_trigger: true }],
		["sampling", { sampleRate: 0 }, { sampling: true }],
		["all of them, with true", { linkedFlag: "the-flag", sampleRate: 0 }, true],
	] as const)(
		"overrides %s on request, as posthog-js's startSessionRecording does, even before the recorder loads",
		async (_name, block, overrides) => {
			const { load } = loader();
			const replay = sessionReplay({ loadRecorder: load });
			const fake = fakeClient();
			void replay.setup(fake.client);
			// asked before remote config, kept until a recorder records
			replay.startRecording(overrides);
			fake.remoteConfig({ sessionRecording: { ...RECORDING.sessionRecording, ...block } });
			await settle();
			expect(["active", "sampled"]).toContain(replay.status);
			replay.dispose?.();
		},
	);

	it("keeps the person's properties for trigger groups' person conditions, as flags keep them", async () => {
		const { load } = loader();
		const replay = sessionReplay({ loadRecorder: load });
		const fake = fakeClient();
		const identified = new Set<(info: Record<string, unknown>) => void>();
		const resets = new Set<() => void>();
		Object.assign(fake.client, {
			initialPersonProperties: { plan: "free" },
			onIdentify: (handler: (info: Record<string, unknown>) => void) => {
				identified.add(handler);
				return { dispose: () => void identified.delete(handler) };
			},
			onReset: (handler: () => void) => {
				resets.add(handler);
				return { dispose: () => void resets.delete(handler) };
			},
		});
		void replay.setup(fake.client);
		expect(fake.values.person_properties).toEqual({ plan: "free" });

		for (const handler of identified) {
			handler({ set: { plan: "pro" }, setOnce: { plan: "ignored", country: "US" } });
		}
		expect(fake.values.person_properties).toEqual({ plan: "pro", country: "US" });

		for (const handler of resets) handler();
		expect(fake.values.person_properties).toBeUndefined();
		replay.dispose?.();
		expect(identified.size).toBe(0);
	});

	/** The properties the replay adds to an event of this name, in the fake client's session. */
	const producerOf = (fake: ReturnType<typeof fakeClient>) => {
		const register = fake.client.registerDynamicEventProperties as unknown as {
			mock: { calls: Array<[(context: EventPropertyContext) => Record<string, unknown>]> };
		};
		const producer = register.mock.calls[0]?.[0];
		return (event: string) =>
			producer?.({
				event,
				uuid: "uuid-1",
				timestamp: new Date(),
				sessionId: fake.client.session.sessionId,
				windowId: fake.client.session.windowId,
			});
	};

	it("adds the recording's status to every event", async () => {
		const { load } = loader();
		const replay = sessionReplay({ loadRecorder: load });
		const fake = fakeClient();
		void replay.setup(fake.client);
		const properties = producerOf(fake);
		expect(properties("signed up")).toEqual({ $recording_status: "awaiting_config" });
		fake.remoteConfig(RECORDING);
		await settle();
		expect(properties("signed up")).toMatchObject({ $recording_status: "active" });
		replay.dispose?.();
	});

	it("adds the required debugging properties to every event, the rest to the SDK's own every 30 seconds", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			const { load } = loader();
			const replay = sessionReplay({ loadRecorder: load });
			const fake = fakeClient();
			void replay.setup(fake.client);
			fake.remoteConfig(RECORDING);
			await settle();
			const properties = producerOf(fake);

			// posthog-js's REQUIRED_REPLAY_PROPERTIES, and why the recording started, on any event
			const custom = properties("signed up");
			expect(custom).toMatchObject({
				$recording_status: "active",
				$session_recording_start_reason: "recording_initialized",
				$sdk_debug_replay_internal_buffer_length: expect.any(Number),
				$sdk_debug_replay_rrweb_error: false,
			});
			expect(custom).not.toHaveProperty("$sdk_debug_replay_internal_buffer_size");

			// the rest on the SDK's own events, but neither on $snapshot nor $feature_flag_called
			expect(properties("$feature_flag_called")).not.toHaveProperty(
				"$sdk_debug_replay_internal_buffer_size",
			);
			expect(properties("$pageview")).toHaveProperty("$sdk_debug_replay_internal_buffer_size");
			// then not again for 30 seconds
			expect(properties("$pageleave")).not.toHaveProperty("$sdk_debug_replay_internal_buffer_size");
			vi.setSystemTime(Date.now() + 30_000);
			expect(properties("$pageleave")).toHaveProperty("$sdk_debug_replay_internal_buffer_size");
			replay.dispose?.();
		} finally {
			vi.useRealTimers();
		}
	});

	it("is found by its name", () => {
		expect(sessionReplay().name).toBe(SessionReplay);
	});
});

describe("session replay through @plovent/browser", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("starts recording the moment consent is given, and stops the moment it is withdrawn", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
		const fetch = vi.fn(async (input: RequestInfo | URL) =>
			new URL(String(input)).pathname.endsWith("/config")
				? new Response(JSON.stringify({ supportedCompression: ["gzip-js"], ...RECORDING }), {
						status: 200,
					})
				: new Response('{"status":"Ok"}', { status: 200 }),
		);
		const { load, rrweb } = loader();
		const client = await createPostHog({
			projectToken: "phc_token",
			apiHost: "https://ingest.example.com/posthog",
			storage: new MemoryStorage(),
			fetch,
			navigator: false,
			optOutByDefault: true,
			extensions: [sessionReplay({ loadRecorder: load })],
		});
		await vi.advanceTimersByTimeAsync(10);
		const replay = client.getExtension(SessionReplay);
		expect(replay?.started).toBe(false);

		// no event is captured: consent alone starts it
		client.optIn();
		await vi.advanceTimersByTimeAsync(10);
		expect(replay?.started).toBe(true);
		expect(rrweb.record).toHaveBeenCalledTimes(1);

		client.optOut();
		expect(replay?.started).toBe(false);
		await vi.advanceTimersByTimeAsync(5000);
		expect(fetch.mock.calls.filter(([input]) => String(input).includes("/s/"))).toEqual([]);
		await client.shutdown(10);
	});

	it("records nothing cookieless, starts on a yes, and drops what it holds unsent on a no", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
		const fetch = vi.fn(async (input: RequestInfo | URL) =>
			new URL(String(input)).pathname.endsWith("/config")
				? new Response(JSON.stringify({ supportedCompression: ["gzip-js"], ...RECORDING }), {
						status: 200,
					})
				: new Response('{"status":"Ok"}', { status: 200 }),
		);
		const { load, rrweb } = loader();
		const client = await createPostHog({
			projectToken: "phc_token",
			apiHost: "https://ingest.example.com/posthog",
			fetch,
			navigator: false,
			consent: "required",
			extensions: [sessionReplay({ loadRecorder: load })],
		});
		client.capture("$pageview", { $current_url: "https://example.com/" });
		await vi.advanceTimersByTimeAsync(10);
		const replay = client.getExtension(SessionReplay);
		// posthog-js has no recorder in cookieless mode: nor does Plovent.
		expect(client.getConsent().mode).toBe("cookieless");
		expect(replay?.started).toBe(false);
		expect(load).not.toHaveBeenCalled();

		client.optIn({ captureEventName: false });
		await vi.advanceTimersByTimeAsync(10);
		expect(replay?.started).toBe(true);
		rrweb.emit(click());
		// What the tab held for its next page, under the visitor.
		const held = 'plovent_replay_pending_buffer_["phc_token"]';
		sessionStorage.setItem(held, "{}");

		client.optOut();
		expect(replay?.started).toBe(false);
		expect(sessionStorage.getItem(held)).toBeNull();
		await vi.advanceTimersByTimeAsync(5000);
		expect(fetch.mock.calls.filter(([input]) => String(input).includes("/s/"))).toEqual([]);
		await client.shutdown(10);
		document.cookie = "__ph_opt_in_out_phc_token=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/";
	});

	it("sends recordings to the deployment's /s/, gzipped as posthog-js's gzip-js, with its session", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
		const requests: Array<{ url: URL; init: RequestInit }> = [];
		const fetch = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
			const url = new URL(String(input));
			requests.push({ url, init });
			if (url.pathname.endsWith("/config")) {
				return new Response(JSON.stringify({ supportedCompression: ["gzip-js"], ...RECORDING }), {
					status: 200,
				});
			}
			return new Response('{"status":"Ok"}', { status: 200 });
		});
		const { load, rrweb } = loader();
		const client = await createPostHog({
			projectToken: "phc_token",
			apiHost: "https://ingest.example.com/posthog",
			storage: new MemoryStorage(),
			fetch,
			navigator: false,
			extensions: [sessionReplay({ loadRecorder: load })],
		});
		client.capture("$pageview", { $current_url: "https://example.com/" });
		await vi.advanceTimersByTimeAsync(10);
		const replay = client.getExtension(SessionReplay);
		expect(replay?.started).toBe(true);

		rrweb.emit(click());
		await vi.advanceTimersByTimeAsync(2000);
		// the browser's gzip finishes on its own clock
		const recording = await vi.waitFor(() => {
			const found = requests.find(({ url }) => url.pathname === "/posthog/s/");
			expect(found).toBeDefined();
			return found;
		});
		expect(recording?.url.searchParams.get("compression")).toBe("gzip-js");
		expect(recording?.url.searchParams.get("token")).toBe("phc_token");
		expect(Number(recording?.url.searchParams.get("_"))).toBeGreaterThan(0);
		expect((recording!.init.headers as Record<string, string>)["Content-Type"]).toBe("text/plain");
		const body = recording!.init.body as Blob;
		const [event] = JSON.parse(strFromU8(gunzipSync(new Uint8Array(await body.arrayBuffer()))));
		expect(event).toMatchObject({
			event: "$snapshot",
			distinct_id: client.distinctId,
			properties: {
				$session_id: client.session.sessionId,
				$window_id: client.session.windowId,
				$lib: "plovent-browser",
				token: "phc_token",
			},
		});
		await client.shutdown(10);
	});
});
