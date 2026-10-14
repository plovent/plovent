/**
 * What plovent's client does differently from @posthog/browser: the host
 * it must be given, the library it names, person profiles, the remote config
 * it loads, and what property producers are told. The ported tests run with
 * these switched off or defaulted (see tests/support/); these hold them.
 */

import { analytics as createAnalytics } from "../src/analytics.ts";
import type { CaptureV1Event } from "../src/capture-v1.ts";
import { createPostHog } from "../src/core.ts";
import type {
	CorePostHogOptions,
	EventPropertyContext,
	PostHog,
	RemoteConfig,
} from "../src/types.ts";
import { version } from "../src/version.ts";
import { createFetch, MemoryStorage, type SentRequest } from "./helpers.ts";

const HOST = "https://ingest.example.com";

/** A client that delivers each event as soon as it is captured, and the V1 events it sent. */
async function client(options: Partial<CorePostHogOptions> = {}) {
	const requests: SentRequest[] = [];
	const posthog = await createPostHog({
		projectToken: "ph_test",
		apiHost: HOST,
		capturePageview: false,
		storage: false,
		navigator: false,
		remoteConfigLoader: false,
		fetch: createFetch(requests),
		extensions: [createAnalytics({ flushAt: 1, flushInterval: 0 })],
		...options,
	});
	const sent = (): CaptureV1Event[] =>
		requests.flatMap((request) =>
			request.url.pathname === "/i/v1/analytics/events"
				? ((request.body?.batch as CaptureV1Event[]) ?? [])
				: [],
		);
	return { posthog, requests, sent };
}

const personOption = (event: CaptureV1Event | undefined) => event?.options.process_person_profile;

describe("the host", () => {
	afterEach(() => vi.restoreAllMocks());

	it.each([
		["missing", undefined],
		["empty", ""],
		["not a URL", "ingest.example.com"],
		["not http", "ftp://ingest.example.com"],
	])(
		"without one (%s), says so on the console, and captures and sends nothing",
		async (_name, apiHost) => {
			const error = vi.spyOn(console, "error").mockImplementation(() => {});
			const { posthog, requests } = await client({ apiHost: apiHost as string });

			expect(error).toHaveBeenCalledOnce();
			expect(error.mock.calls[0]?.[0]).toMatch(/^\[plovent\] apiHost is required/);
			expect(posthog.canCapture).toBe(false);
			posthog.capture("lost");
			await posthog.flush();
			expect(await posthog.sendRequest("/anything")).toMatchObject({ statusCode: 0 });
			expect(requests).toEqual([]);
			await posthog.shutdown();
		},
	);

	it("sends to the host it was given, without a trailing slash", async () => {
		const { posthog, requests } = await client({ apiHost: `${HOST}/` });
		posthog.capture("kept");
		await posthog.flush();
		expect(requests.map((request) => request.url.origin + request.url.pathname)).toEqual([
			`${HOST}/i/v1/analytics/events`,
		]);
		await posthog.shutdown();
	});
});

describe("the library", () => {
	it("names itself in the SDK header and to extensions", async () => {
		const { posthog, requests } = await client();
		posthog.capture("named");
		await posthog.flush();
		expect(requests[0]?.init.headers).toMatchObject({
			"PostHog-Sdk-Info": `plovent-browser/${version}`,
		});
		expect(posthog.library).toEqual({ name: "plovent-browser", version });
		await posthog.shutdown();
	});
});

// posthog-js's person_profiles, from _hasPersonProcessing and
// _requirePersonProcessing in packages/browser/src/posthog-core.ts.
describe("person profiles", () => {
	it("by default, an anonymous visitor creates no person", async () => {
		const { posthog, sent } = await client();
		posthog.capture("anonymous");
		await posthog.flush();
		expect(personOption(sent()[0])).toBe(false);
		await posthog.shutdown();
	});

	it("identify creates one, from the $identify on", async () => {
		const { posthog, sent } = await client();
		posthog.capture("before");
		await posthog.identify("user-1");
		posthog.capture("after");
		await posthog.flush();
		expect(sent().map((event) => [event.event, personOption(event)])).toEqual([
			["before", false],
			["$identify", undefined],
			["after", undefined],
		]);
		await posthog.shutdown();
	});

	it("joining a group creates one", async () => {
		const { posthog, sent } = await client();
		await posthog.group("company", "acme");
		posthog.capture("grouped");
		await posthog.flush();
		expect(sent().map((event) => [event.event, personOption(event)])).toEqual([
			["$groupidentify", undefined],
			["grouped", undefined],
		]);
		await posthog.shutdown();
	});

	it("lasts across page loads, and ends at reset", async () => {
		const storage = new MemoryStorage();
		const first = await client({ storage });
		await first.posthog.identify("user-1");
		await first.posthog.shutdown();

		const second = await client({ storage });
		second.posthog.capture("returning");
		second.posthog.reset();
		second.posthog.capture("after reset");
		await second.posthog.flush();
		expect(second.sent().map((event) => [event.event, personOption(event)])).toEqual([
			["returning", undefined],
			["after reset", false],
		]);
		await second.posthog.shutdown();
	});

	it("an identified visitor from an earlier page load has one", async () => {
		const storage = new MemoryStorage();
		const id = "0193f2c0-0000-7000-8000-000000000002";
		// Identified state as @posthog/browser writes it.
		storage.setItem(
			"ph_ph_test_posthog_browser_v2",
			JSON.stringify({
				version: 1,
				deviceId: id,
				anonymousId: id,
				distinctId: "user-1",
				isIdentified: true,
				groups: {},
				extensionData: {},
			}),
		);
		const { posthog, sent } = await client({ storage });
		posthog.capture("returning");
		await posthog.flush();
		expect(sent()[0]?.distinct_id).toBe("user-1");
		expect(personOption(sent()[0])).toBeUndefined();
		await posthog.shutdown();
	});

	it("'always' processes every event", async () => {
		const { posthog, sent } = await client({ personProfiles: "always" });
		posthog.capture("anonymous");
		await posthog.flush();
		expect(personOption(sent()[0])).toBeUndefined();
		await posthog.shutdown();
	});

	it("'never' processes none, and ignores identify", async () => {
		const { posthog, sent } = await client({ personProfiles: "never" });
		const anonymous = posthog.distinctId;
		await posthog.identify("user-1");
		await posthog.group("company", "acme");
		posthog.capture("still anonymous");
		await posthog.flush();
		expect(posthog.distinctId).toBe(anonymous);
		expect(sent().map((event) => [event.event, personOption(event)])).toEqual([
			["still anonymous", false],
		]);
		await posthog.shutdown();
	});

	it("an event may say for itself", async () => {
		const { posthog, sent } = await client();
		posthog.capture("asks for a person", { $process_person_profile: true });
		await posthog.flush();
		expect(personOption(sent()[0])).toBe(true);
		await posthog.shutdown();
	});

	it("an unknown setting is the default", async () => {
		const { posthog, sent } = await client({ personProfiles: "sometimes" as "always" });
		posthog.capture("anonymous");
		await posthog.flush();
		expect(personOption(sent()[0])).toBe(false);
		await posthog.shutdown();
	});
});

describe("remote config", () => {
	// As plovent's server answers it, "gzip" and all.
	const remoteConfig = { supportedCompression: ["gzip", "gzip-js"] } as unknown as RemoteConfig;

	it("is loaded from /array/<token>/config on the host, and turns gzip on", async () => {
		const requests: Array<{ url: URL; init: RequestInit }> = [];
		const posthog = await createPostHog({
			projectToken: "ph_test",
			apiHost: HOST,
			capturePageview: false,
			storage: false,
			navigator: false,
			extensions: [createAnalytics({ flushAt: 1, flushInterval: 0 })],
			fetch: async (input, init = {}) => {
				const url = new URL(String(input));
				requests.push({ url, init });
				return url.pathname.startsWith("/array/")
					? new Response(JSON.stringify(remoteConfig), { status: 200 })
					: new Response("{}", { status: 200 });
			},
		});
		expect(await posthog.getRemoteConfig()).toEqual(remoteConfig);
		posthog.capture("compressed", { padding: "x".repeat(2_000) });
		await posthog.flush();

		expect(requests[0]?.url.pathname).toBe("/array/ph_test/config");
		expect(requests[0]?.init.method).toBe("GET");
		const capture = requests.find((request) => request.url.pathname === "/i/v1/analytics/events");
		expect(capture?.init.headers).toMatchObject({ "Content-Encoding": "gzip" });
		await posthog.shutdown();
	});

	it("is not loaded when it is given", async () => {
		const requests: SentRequest[] = [];
		const posthog = await createPostHog({
			projectToken: "ph_test",
			apiHost: HOST,
			capturePageview: false,
			storage: false,
			navigator: false,
			remoteConfig,
			fetch: createFetch(requests),
			extensions: [createAnalytics({ flushAt: 1, flushInterval: 0 })],
		});
		expect(await posthog.getRemoteConfig()).toEqual(remoteConfig);
		posthog.capture("event");
		await posthog.flush();
		expect(requests.map((request) => request.url.pathname)).toEqual(["/i/v1/analytics/events"]);
		await posthog.shutdown();
	});

	it("is not loaded when the loader is false", async () => {
		const { posthog, requests } = await client({ remoteConfigLoader: false });
		expect(await posthog.getRemoteConfig()).toBeUndefined();
		posthog.capture("event");
		await posthog.flush();
		expect(requests.map((request) => request.url.pathname)).toEqual(["/i/v1/analytics/events"]);
		await posthog.shutdown();
	});

	it("is ignored when the host answers with something else", async () => {
		const posthog = await createPostHog({
			projectToken: "ph_test",
			apiHost: HOST,
			capturePageview: false,
			storage: false,
			navigator: false,
			fetch: async () => new Response("not found", { status: 404 }),
		});
		expect(await posthog.getRemoteConfig()).toBeUndefined();
		await posthog.shutdown();
	});
});

describe("property producers", () => {
	it("are told the event, its uuid, timestamp and session", async () => {
		const { posthog, sent } = await client({ personProfiles: "always" });
		const contexts: EventPropertyContext[] = [];
		posthog.registerDynamicEventProperties((context) => {
			contexts.push(context);
			return { seen: context.event };
		});
		const timestamp = new Date("2026-09-19T10:00:00.000Z");
		posthog.capture("told", {}, { uuid: "0193f2c0-0000-7000-8000-000000000001", timestamp });
		await posthog.flush();

		const [event] = sent();
		expect(contexts).toEqual([
			{
				event: "told",
				uuid: "0193f2c0-0000-7000-8000-000000000001",
				timestamp,
				sessionId: event?.session_id,
				windowId: event?.window_id,
			},
		]);
		expect(event?.properties.seen).toBe("told");
		await posthog.shutdown();
	});

	it("are told when a reset starts a new session", async () => {
		const { posthog } = await client();
		const reasons: Array<EventPropertyContext["newSessionReason"]> = [];
		posthog.registerDynamicEventProperties((context) => {
			reasons.push(context.newSessionReason);
			return {};
		});
		posthog.capture("first");
		posthog.capture("second");
		posthog.reset();
		posthog.capture("after reset");
		expect(reasons).toEqual([undefined, undefined, "reset"]);
		await posthog.shutdown();
	});

	it("without an argument still work, as PostHog writes them", async () => {
		const { posthog, sent } = await client();
		posthog.registerDynamicEventProperties(() => ({ plain: true }));
		posthog.capture("event");
		await posthog.flush();
		expect(sent()[0]?.properties.plain).toBe(true);
		await posthog.shutdown();
	});
});

describe("the analytics extension", () => {
	it("is still required for delivery through the core entrypoint", async () => {
		const requests: SentRequest[] = [];
		const posthog: PostHog = await createPostHog({
			projectToken: "ph_test",
			apiHost: HOST,
			capturePageview: false,
			storage: false,
			navigator: false,
			remoteConfigLoader: false,
			fetch: createFetch(requests),
		});
		posthog.capture("buffered");
		await posthog.flush();
		expect(requests).toEqual([]);
		await posthog.shutdown();
	});
});

// posthog-js keeps its visitor under ph_<token>_posthog, in localStorage and a
// cookie (posthog-persistence.ts, storage.ts). A site switching from it keeps
// its visitors.
describe("a visitor posthog-js left behind", () => {
	const POSTHOG_JS_KEY = "ph_ph_test_posthog";
	const stored = (value: Record<string, unknown>) => {
		const storage = new MemoryStorage();
		storage.setItem(POSTHOG_JS_KEY, JSON.stringify(value));
		return storage;
	};
	const withCookie = (cookie: string) => {
		vi.stubGlobal("document", { cookie });
	};

	afterEach(() => vi.unstubAllGlobals());

	it("keeps an identified visitor, their device and their groups", async () => {
		const storage = stored({
			distinct_id: "user-1",
			$device_id: "device-1",
			$user_state: "identified",
			$groups: { company: "acme" },
		});
		const { posthog, sent } = await client({ storage, personProfiles: "identified_only" });
		expect(posthog.distinctId).toBe("user-1");
		posthog.capture("signed_in");
		await posthog.flush();
		expect(sent()[0]).toMatchObject({ distinct_id: "user-1" });
		expect(sent()[0]?.properties).toMatchObject({
			$device_id: "device-1",
			$groups: { company: "acme" },
		});
		// Identified, so nothing asks for no person.
		expect(personOption(sent()[0])).toBeUndefined();
	});

	it("keeps an identified visitor identified, with no groups to go on", async () => {
		const storage = stored({
			distinct_id: "user-2",
			$device_id: "device-2",
			$user_state: "identified",
		});
		const { posthog, sent } = await client({ storage, personProfiles: "identified_only" });
		posthog.capture("signed_in");
		await posthog.flush();
		expect(personOption(sent()[0])).toBeUndefined();
	});

	it("keeps an anonymous visitor anonymous", async () => {
		const storage = stored({
			distinct_id: "anon-1",
			$device_id: "anon-1",
			$user_state: "anonymous",
		});
		const { posthog, sent } = await client({ storage, personProfiles: "identified_only" });
		posthog.capture("looked");
		await posthog.flush();
		expect(sent()[0]).toMatchObject({ distinct_id: "anon-1" });
		expect(personOption(sent()[0])).toBe(false);
	});

	it("takes the cookie's identity over localStorage's, as posthog-js does", async () => {
		withCookie(
			`other=1; ${POSTHOG_JS_KEY}=${encodeURIComponent(
				JSON.stringify({ distinct_id: "from-cookie", $device_id: "d", $user_state: "identified" }),
			)}`,
		);
		const storage = stored({
			distinct_id: "from-local",
			$device_id: "d",
			$user_state: "anonymous",
		});
		const { posthog } = await client({ storage });
		expect(posthog.distinctId).toBe("from-cookie");
	});

	it("finds a visitor kept in a cookie alone", async () => {
		withCookie(`${POSTHOG_JS_KEY}=${encodeURIComponent(JSON.stringify({ distinct_id: "c-1" }))}`);
		const { posthog } = await client({ storage: new MemoryStorage() });
		expect(posthog.distinctId).toBe("c-1");
	});

	it("reads it only while it has no visitor of its own", async () => {
		const storage = stored({ distinct_id: "first", $device_id: "first" });
		await client({ storage });
		storage.setItem(
			POSTHOG_JS_KEY,
			JSON.stringify({ distinct_id: "second", $device_id: "second" }),
		);
		const { posthog } = await client({ storage });
		expect(posthog.distinctId).toBe("first");
	});

	it.each([
		["not JSON", "{"],
		["no distinct id", JSON.stringify({ $device_id: "d" })],
		["an empty one", JSON.stringify({ distinct_id: "" })],
	])("starts a new visitor when what it left is %s", async (_name, value) => {
		const storage = new MemoryStorage();
		storage.setItem(POSTHOG_JS_KEY, value);
		const { posthog } = await client({ storage });
		expect(posthog.distinctId).toMatch(/^[0-9a-f-]{36}$/);
	});

	it("stays anonymous across loads when its distinct id is not its device id", async () => {
		const storage = stored({
			distinct_id: "anon-1",
			$device_id: "device-9",
			$user_state: "anonymous",
		});
		await client({ storage, personProfiles: "identified_only" });
		const { posthog, sent } = await client({ storage, personProfiles: "identified_only" });
		posthog.capture("looked");
		await posthog.flush();
		expect(sent()[0]).toMatchObject({ distinct_id: "anon-1" });
		expect(personOption(sent()[0])).toBe(false);
	});

	it("is found once storage can be read, if it could not be at first", async () => {
		const storage = stored({ distinct_id: "late-1", $device_id: "late-1" });
		const getItem = storage.getItem.bind(storage);
		let refusals = 1;
		storage.getItem = (key: string) => {
			if (key.endsWith("_browser_v2") && refusals-- > 0) {
				throw new Error("storage not ready");
			}
			return getItem(key);
		};
		const { posthog } = await client({ storage });
		expect(posthog.distinctId).toBe("late-1");
	});

	it("is not looked for by a client that persists nothing", async () => {
		const cookie = vi.fn(() => "");
		vi.stubGlobal("document", {
			get cookie() {
				return cookie();
			},
		});
		await client({ storage: false });
		expect(cookie).not.toHaveBeenCalled();
	});

	it("looks under the name posthog-js derives from the token", async () => {
		const storage = new MemoryStorage();
		storage.setItem("ph_phcPLaSLbEQ_posthog", JSON.stringify({ distinct_id: "munged" }));
		const { posthog } = await client({ storage, projectToken: "phc+a/b=" });
		expect(posthog.distinctId).toBe("munged");
	});
});
