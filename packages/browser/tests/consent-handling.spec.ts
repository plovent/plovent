// @vitest-environment jsdom
/*
 * Plovent's consent handling (`consent`): asked only where the visitor's
 * country requires it, cookieless until a yes there, the answer kept in a
 * cookie the site's server reads, and nothing else kept on the device before
 * a yes or after a no. And the browser's own no, Global Privacy Control and
 * Do Not Track.
 *
 * The Do Not Track, Global Privacy Control and `$opt_in` cases are ported
 * from PostHog (Apache-2.0, (c) PostHog Inc.), commit
 * 9a196f9143d4434a3f3c650a374c367240c33dff: posthog-js
 * packages/browser/src/__tests__/consent.test.ts ("with do not track
 * setting", "with global privacy control setting", "opt out event" and the
 * persistence values of "common consent functions"). posthog-js's `reset()`
 * clears the stored answer; Plovent's, as browser-next's, keeps it, so those
 * cases are not ported.
 */

import { analytics as createAnalytics } from "../src/analytics.ts";
import type { CaptureV1Event } from "../src/capture-v1.ts";
import { type ConsentStatus, remoteConsentOf } from "../src/consent.ts";
import { identityCookie, identityCookieName } from "../src/cookie/index.ts";
import { createPostHog } from "../src/core.ts";
import { flags } from "../src/flags/index.ts";
import type { BrowserFetch, CorePostHogOptions, PostHog, RemoteConfig } from "../src/types.ts";
import { webAnalytics } from "../src/web/web.ts";
import type { SentRequest } from "./helpers.ts";

const HOST = "https://ingest.example.com";
const TOKEN = "ph_consent";
const CONSENT_COOKIE = `__ph_opt_in_out_${TOKEN}`;
const ADS_COOKIE = `${CONSENT_COOKIE}_ads`;
const STATE_KEY = `ph_${TOKEN}_posthog_browser_v2`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const USER_AGENT =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";

const clearDevice = (): void => {
	for (const cookie of document.cookie.split(";")) {
		const name = cookie.split("=")[0]?.trim();
		if (name) document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
	}
	localStorage.clear();
	sessionStorage.clear();
};

const cookieNames = (): string[] =>
	document.cookie
		.split(";")
		.map((cookie) => cookie.split("=")[0]?.trim() ?? "")
		.filter(Boolean)
		.sort();

/** What the page keeps on the device: every cookie's name, and every storage key. */
const kept = () => ({
	cookies: cookieNames(),
	local: Object.keys(localStorage).sort(),
	session: Object.keys(sessionStorage).sort(),
});
const NOTHING = { cookies: [], local: [], session: [] };

interface Deployment {
	/** Remote config's `consent`, and its rule where said; undefined answers without one. */
	consent?:
		| {
				required: boolean;
				country: string | null;
				rule?: Record<string, unknown>;
				count?: "hash" | "cookie" | "pages" | "none";
				before_answer?: unknown;
				advertising?: boolean;
				advertising_partners?: unknown;
				advertising_opt_out?: boolean;
		  }
		| undefined;
	/** Answer remote config only when this resolves. */
	hold?: Promise<void>;
	/** Fail remote config. */
	fail?: boolean;
}

const answering =
	(requests: SentRequest[], deployment: Deployment): BrowserFetch =>
	async (input, init = {}) => {
		const url = new URL(String(input));
		const body =
			typeof init.body === "string"
				? (JSON.parse(init.body) as Record<string, unknown>)
				: undefined;
		requests.push({ url, init, body });
		if (url.pathname.startsWith("/array/")) {
			await deployment.hold;
			if (deployment.fail) {
				return new Response("nope", { status: 503 });
			}
			const config: RemoteConfig = {
				supportedCompression: [],
				...(deployment.consent ? { consent: deployment.consent } : {}),
			};
			return Response.json(config);
		}
		return Response.json({});
	};

const clients: PostHog[] = [];

async function setup(options: Partial<CorePostHogOptions> = {}, deployment: Deployment = {}) {
	const requests: SentRequest[] = [];
	const posthog = await createPostHog({
		projectToken: TOKEN,
		apiHost: HOST,
		navigator: { userAgent: USER_AGENT },
		fetch: answering(requests, deployment),
		extensions: [createAnalytics({ flushAt: 1, flushInterval: 0 })],
		capturePageview: false,
		...options,
	});
	clients.push(posthog);
	const sent = async (): Promise<CaptureV1Event[]> => {
		await posthog.flush();
		return requests.flatMap((request) =>
			request.url.pathname === "/i/v1/analytics/events"
				? ((request.body?.batch as CaptureV1Event[]) ?? [])
				: [],
		);
	};
	return { posthog, requests, sent };
}

/** Until remote config has answered and the client has decided. */
const settled = async (posthog: PostHog): Promise<void> => {
	await posthog.getRemoteConfig();
	await new Promise((resolve) => setTimeout(resolve, 0));
};

const navigatorWith = (signals: Record<string, unknown>) => ({ userAgent: USER_AGENT, ...signals });

describe("consent handling", () => {
	beforeEach(() => {
		clearDevice();
		Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
	});

	afterEach(async () => {
		await Promise.all(clients.splice(0).map((client) => client.shutdown(0)));
		vi.restoreAllMocks();
		clearDevice();
	});

	describe('"auto": asked only where the deployment says consent is required', () => {
		it("counts a visitor who must be asked cookieless, keeps nothing, and asks", async () => {
			const { posthog, sent } = await setup(
				{ consent: "auto", capturePageview: true },
				{ consent: { required: true, country: "DE" } },
			);
			await settled(posthog);
			expect(posthog.getConsent()).toEqual({
				choice: "pending",
				signal: undefined,
				required: true,
				country: "DE",
				mode: "cookieless",
				ask: true,
				advertising: "pending",
				advertisingPartners: [],
				advertisingOptOut: false,
				visit: false,
			});
			posthog.capture("read_article");
			const events = await sent();
			expect(events.map(({ event }) => event)).toEqual(["$pageview", "read_article"]);
			for (const event of events) {
				expect(event.distinct_id).toBe("$posthog_cookieless");
				expect(event.options.cookieless_mode).toBe(true);
			}
			expect(kept()).toEqual(NOTHING);
		});

		it("captures a visitor who need not be asked as before, keeping them, and does not ask", async () => {
			const { posthog, sent } = await setup(
				{ consent: "auto", capturePageview: true },
				{ consent: { required: false, country: "US" } },
			);
			await settled(posthog);
			expect(posthog.getConsent()).toMatchObject({
				choice: "pending",
				required: false,
				country: "US",
				mode: "full",
				ask: false,
			});
			const [pageview] = await sent();
			expect(pageview?.distinct_id).toMatch(UUID);
			expect(pageview?.options.cookieless_mode).toBeUndefined();
			// The visitor is kept; the answer is not, as there is none.
			expect(kept().local).toEqual([STATE_KEY]);
			expect(kept().cookies).toEqual([]);
		});

		it("holds what is captured until it knows, then sends it in order, when it happened", async () => {
			let answer!: () => void;
			const hold = new Promise<void>((resolve) => {
				answer = resolve;
			});
			const { posthog, sent } = await setup(
				{ consent: "auto", capturePageview: true },
				{ consent: { required: true, country: "FR" }, hold },
			);
			const before = Date.now();
			posthog.capture("first");
			void posthog.identify("user-1");
			posthog.capture("second");
			expect(posthog.getConsent()).toMatchObject({ mode: "waiting", required: undefined });
			expect(posthog.canCapture).toBe(false);
			expect(await sent()).toEqual([]);
			expect(kept()).toEqual(NOTHING);

			await new Promise((resolve) => setTimeout(resolve, 20));
			answer();
			await settled(posthog);
			const events = await sent();
			expect(events.map(({ event }) => event)).toEqual([
				"$pageview",
				"first",
				"$identify",
				"second",
			]);
			// Cookieless, identified as posthog-js identifies a cookieless visitor.
			expect(events[1]?.distinct_id).toBe("$posthog_cookieless");
			expect(events[2]).toMatchObject({
				distinct_id: "user-1",
				properties: { $anon_distinct_id: "$posthog_cookieless" },
			});
			expect(events[3]).toMatchObject({
				distinct_id: "user-1",
				options: { cookieless_mode: true },
			});
			// Each at the time it was asked, not when the answer came.
			expect(Date.parse(events[1]?.timestamp ?? "")).toBeLessThan(before + 20);
			expect(kept()).toEqual(NOTHING);
		});

		it("asks when the deployment cannot say: its remote config failed, or has no word on consent", async () => {
			const failed = await setup({ consent: "auto" }, { fail: true });
			await settled(failed.posthog);
			expect(failed.posthog.getConsent()).toMatchObject({
				required: true,
				mode: "cookieless",
				ask: true,
			});

			const silent = await setup({ consent: "auto" }, {});
			await settled(silent.posthog);
			expect(silent.posthog.getConsent()).toMatchObject({
				required: true,
				mode: "cookieless",
				ask: true,
			});
			expect(kept()).toEqual(NOTHING);
		});

		it("decides at once from a remote config it was given, one with no word on consent as one that could not be had", async () => {
			// Given, so never asked for: nothing more will be heard, and nothing is waited for.
			const silent = await setup({ consent: "auto", remoteConfig: { supportedCompression: [] } });
			expect(silent.posthog.getConsent()).toMatchObject({
				required: true,
				mode: "cookieless",
				ask: true,
			});
			silent.posthog.capture("open");
			const [event] = await silent.sent();
			expect(event).toMatchObject({ event: "open", distinct_id: "$posthog_cookieless" });
			expect(silent.requests.some(({ url }) => url.pathname.startsWith("/array/"))).toBe(false);
			// With a loader beside it, which a config in hand never calls.
			const loader = vi.fn(async () => undefined);
			const beside = await setup({
				consent: "auto",
				remoteConfig: { supportedCompression: [] },
				remoteConfigLoader: loader,
			});
			expect(beside.posthog.getConsent()).toMatchObject({ required: true, mode: "cookieless" });
			expect(loader).not.toHaveBeenCalled();
			// One that says is taken at its word.
			const told = await setup({
				consent: "auto",
				remoteConfig: { supportedCompression: [], consent: { required: false, country: "US" } },
			});
			expect(told.posthog.getConsent()).toMatchObject({ required: false, mode: "full" });
			// And a browser's privacy signal is not held for a rule that will not come: counted.
			const signalled = await setup({
				consent: "required",
				navigator: navigatorWith({ globalPrivacyControl: true }),
				remoteConfig: { supportedCompression: [] },
			});
			expect(signalled.posthog.getConsent()).toMatchObject({
				choice: "denied",
				signal: "gpc",
				mode: "cookieless",
			});
		});

		it("counts a page left before the deployment answered cookieless", async () => {
			const { posthog, sent } = await setup(
				{ consent: "auto" },
				{ consent: { required: false, country: "US" }, hold: new Promise(() => {}) },
			);
			posthog.capture("bounce");
			window.dispatchEvent(new Event("pagehide"));
			expect(posthog.getConsent()).toMatchObject({ mode: "cookieless", required: true });
			const [event] = await sent();
			expect(event).toMatchObject({ event: "bounce", distinct_id: "$posthog_cookieless" });
			expect(kept()).toEqual(NOTHING);
		});

		it("starts with what the page's server decided, and lets the deployment correct it", async () => {
			// The server thought no one need be asked; the deployment knows the project asks here.
			const { posthog, sent } = await setup(
				{ consent: "auto", consentRequired: false },
				{ consent: { required: true, country: "DE" } },
			);
			expect(posthog.getConsent()).toMatchObject({ mode: "full", required: false });
			posthog.capture("early");
			expect(kept().local).toEqual([STATE_KEY]);
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			await settled(posthog);
			expect(posthog.getConsent()).toMatchObject({ mode: "cookieless", required: true, ask: true });
			// What it kept without a yes is gone; what it sent before it knew is sent.
			expect(kept()).toEqual(NOTHING);
			posthog.capture("later");
			const events = await sent();
			expect(events.map(({ event }) => event)).toEqual(["early", "later"]);
			expect(events[0]?.distinct_id).toMatch(UUID);
			expect(events[1]?.distinct_id).toBe("$posthog_cookieless");
			expect(warn).toHaveBeenCalledWith(
				"[plovent]",
				expect.stringContaining("disagree on whether this visitor must be asked"),
			);
		});

		it("takes the decision from the page's bootstrap too", async () => {
			const { posthog } = await setup(
				{ consent: "auto", bootstrap: { consent: { required: true, country: "NL" } } as never },
				{ consent: { required: true, country: "NL" }, hold: new Promise(() => {}) },
			);
			expect(posthog.getConsent()).toMatchObject({ mode: "cookieless", required: true, ask: true });
		});
	});

	describe("a yes and a no", () => {
		it('"required" asks everyone; a yes keeps the visitor from then on, records it, and keeps the answer', async () => {
			const { posthog, sent } = await setup({ consent: "required" });
			expect(posthog.getConsent()).toMatchObject({ mode: "cookieless", ask: true });
			posthog.capture("before");
			posthog.optIn();
			posthog.capture("after");

			const events = await sent();
			// The visit says it was carried over, still cookieless, before the yes (API.md §5.46).
			expect(events.map(({ event }) => event)).toEqual([
				"before",
				"$cookieless_carried",
				"$opt_in",
				"after",
			]);
			expect(events[0]?.distinct_id).toBe("$posthog_cookieless");
			expect(events[1]?.distinct_id).toBe("$posthog_cookieless");
			expect(events[2]?.distinct_id).toMatch(UUID);
			expect(events[3]).toMatchObject({
				distinct_id: events[2]?.distinct_id,
				session_id: expect.any(String),
			});
			expect(posthog.getConsent()).toMatchObject({ choice: "granted", mode: "full", ask: false });
			expect(kept().cookies).toEqual([CONSENT_COOKIE]);
			expect(document.cookie).toContain(`${CONSENT_COOKIE}=1`);
			expect(kept().local).toEqual([STATE_KEY]);
		});

		it("a later no captures nothing more and forgets what the device kept, the identity cookie included", async () => {
			const { posthog, sent } = await setup({
				consent: "none",
				extensions: [
					createAnalytics({ flushAt: 1, flushInterval: 0 }),
					webAnalytics(),
					identityCookie({ secure: false }),
				],
			});
			posthog.capture("while_kept");
			expect(kept().cookies).toEqual([identityCookieName(TOKEN)]);
			expect(kept().local).toEqual([STATE_KEY]);
			expect(kept().session.length).toBeGreaterThan(0);

			posthog.optOut();
			expect(posthog.getConsent()).toMatchObject({
				choice: "denied",
				mode: "off",
				ask: false,
			});
			// The answer alone: no advertising partners, so no question about them to answer.
			const answers = [CONSENT_COOKIE];
			expect(kept()).toEqual({ cookies: answers, local: [], session: [] });
			expect(document.cookie).toContain(`${CONSENT_COOKIE}=0`);

			// A no is counted no more, not even cookieless.
			posthog.capture("after_no");
			const events = await sent();
			expect(events.map(({ event }) => event)).toEqual(["while_kept"]);
			expect(kept()).toEqual({ cookies: answers, local: [], session: [] });
		});

		it("starts a new visitor at a yes after a no, not the one the page's bootstrap named, whom the no forgot", async () => {
			// The page's server read the returning visitor from their cookie, and named them.
			const returning = "0190a1b2-c3d4-7e5f-8a6b-0123456789ab";
			const { posthog, sent } = await setup({
				consent: "required",
				bootstrap: { distinctId: returning },
			});
			posthog.optIn({ captureEventName: false });
			posthog.capture("as_known");
			expect(posthog.distinctId).toBe(returning);

			posthog.optOut();
			expect(kept().local).toEqual([]);
			posthog.optIn({ captureEventName: false });
			posthog.capture("after_another_yes");

			const again = posthog.distinctId;
			expect(again).toMatch(UUID);
			expect(again).not.toBe(returning);
			expect(JSON.parse(localStorage.getItem(STATE_KEY) ?? "{}")).toMatchObject({
				distinctId: again,
			});
			const events = await sent();
			expect(events.find(({ event }) => event === "as_known")?.distinct_id).toBe(returning);
			expect(events.find(({ event }) => event === "after_another_yes")?.distinct_id).toBe(again);
		});

		it("carries an identified visitor over a yes", async () => {
			const { posthog, sent } = await setup({ consent: "required" });
			await posthog.identify("user-7");
			posthog.optIn({ captureEventName: false });
			posthog.capture("after");
			const events = await sent();
			const identifies = events.filter(({ event }) => event === "$identify");
			expect(identifies).toHaveLength(2);
			expect(identifies[0]?.properties.$anon_distinct_id).toBe("$posthog_cookieless");
			expect(identifies[1]?.properties.$anon_distinct_id).toMatch(UUID);
			expect(events.at(-1)).toMatchObject({ event: "after", distinct_id: "user-7" });
			expect(events.at(-1)?.options.cookieless_mode).toBeUndefined();
		});

		it("asks again once the answer is forgotten", async () => {
			const { posthog } = await setup({ consent: "required" });
			posthog.optIn({ captureEventName: false });
			expect(posthog.getConsent()).toMatchObject({ mode: "full", ask: false });
			posthog.resetConsent();
			expect(posthog.getConsent()).toMatchObject({
				choice: "pending",
				mode: "cookieless",
				ask: true,
			});
			expect(kept()).toEqual(NOTHING);
		});

		it("tells listeners of each change, once", async () => {
			const { posthog } = await setup({ consent: "required" });
			const heard: ConsentStatus[] = [];
			posthog.onConsent((status) => heard.push(status));
			posthog.optIn({ captureEventName: false });
			posthog.optIn({ captureEventName: false });
			posthog.optOut();
			expect(heard.map(({ choice, mode }) => `${choice}/${mode}`)).toEqual([
				"granted/full",
				"denied/off",
			]);
		});

		it("names nothing the page reads of the device before a yes where one is required", async () => {
			const { posthog, sent } = await setup({
				consent: "required",
				extensions: [createAnalytics({ flushAt: 1, flushInterval: 0 }), webAnalytics()],
			});
			posthog.capture("before");
			posthog.optIn({ captureEventName: false });
			posthog.capture("after");
			const events = await sent();
			const before = events.find(({ event }) => event === "before");
			const after = events.find(({ event }) => event === "after");
			expect(before?.distinct_id).toBe("$posthog_cookieless");
			for (const key of [
				"$screen_width",
				"$viewport_height",
				"$timezone",
				"$timezone_offset",
				"$raw_user_agent",
				"$browser_language",
			]) {
				expect(before?.properties, key).not.toHaveProperty(key);
				expect(after?.properties, key).toHaveProperty(key);
			}
			// The page's host still goes; the deployment takes the user agent from the request.
			expect(before?.properties.$host).toBe(location.host);
		});

		it("names what the page reads of the device where no yes is required", async () => {
			const { posthog, sent } = await setup({
				consent: "none",
				extensions: [createAnalytics({ flushAt: 1, flushInterval: 0 }), webAnalytics()],
			});
			posthog.capture("open");
			const [event] = await sent();
			expect(event?.properties).toHaveProperty("$screen_width");
			expect(event?.properties).toHaveProperty("$timezone");
		});

		it("names what the page reads of the device before a yes where the deployment counts as PostHog's cookieless mode does, and only once it says so", async () => {
			const DEVICE = [
				"$screen_width",
				"$viewport_height",
				"$timezone",
				"$timezone_offset",
				"$raw_user_agent",
				"$browser_language",
			];
			const before = async (
				options: Partial<CorePostHogOptions>,
				deployment: Deployment,
			): Promise<CaptureV1Event | undefined> => {
				const { posthog, sent } = await setup(
					{
						...options,
						extensions: [createAnalytics({ flushAt: 1, flushInterval: 0 }), webAnalytics()],
					},
					deployment,
				);
				await settled(posthog);
				posthog.capture("before");
				const [event] = await sent();
				expect(event?.distinct_id).toBe("$posthog_cookieless");
				expect(posthog.getConsent()).toMatchObject({ mode: "cookieless", required: true });
				return event;
			};
			// The deployment says the project counts so: what PostHog's cookieless mode sends is sent.
			for (const consent of ["auto", "required"] as const) {
				const hashed = await before(
					{ consent },
					{ consent: { required: true, country: "DE", count: "hash", before_answer: "hash" } },
				);
				for (const key of DEVICE)
					expect(hashed?.properties, `${consent} ${key}`).toHaveProperty(key);
				// Still nothing kept on the device.
				expect(kept()).toEqual(NOTHING);
			}
			// It says by country, says nothing of it (a deployment from before), or says what it
			// should not: nothing read of the device is named.
			for (const before_answer of ["by_country", undefined, "everything", true]) {
				const cut = await before(
					{ consent: "auto" },
					{
						consent: {
							required: true,
							country: "DE",
							count: "pages",
							...(before_answer === undefined ? {} : { before_answer }),
						},
					},
				);
				for (const key of DEVICE) {
					expect(cut?.properties, `${String(before_answer)} ${key}`).not.toHaveProperty(key);
				}
			}
			// The page's own server said it, from the feed it keeps: no word is waited for.
			const told = await before(
				{
					consent: "auto",
					bootstrap: {
						consent: { required: true, country: "DE", count: "hash", before_answer: "hash" },
					} as never,
				},
				{ fail: true },
			);
			for (const key of DEVICE) expect(told?.properties, key).toHaveProperty(key);
			// The deployment could not say, and the page's server said nothing: named by no one, nothing.
			const unsaid = await before({ consent: "auto" }, { fail: true });
			for (const key of DEVICE) expect(unsaid?.properties, key).not.toHaveProperty(key);
		});

		it("asks for a cookieless visitor's flags with the time zone their events name where the deployment counts as PostHog's cookieless mode does", async () => {
			const { requests } = await setup(
				{
					consent: "auto",
					extensions: [createAnalytics({ flushAt: 1, flushInterval: 0 }), flags()],
				},
				{ consent: { required: true, country: "DE", count: "hash", before_answer: "hash" } },
			);
			await vi.waitFor(() =>
				expect(requests.some(({ url }) => url.pathname === "/flags/")).toBe(true),
			);
			const asked = requests.find(({ url }) => url.pathname === "/flags/")?.body;
			expect(asked?.distinct_id).toBe("$posthog_cookieless");
			// The deployment hashes the visitor's day by the zone given, for their events and flags alike.
			expect(typeof asked?.timezone).toBe("string");
			expect(asked).not.toHaveProperty("count_id");
		});

		it("asks for a cookieless visitor's flags as their events are sent: the time zone only where they name it", async () => {
			/** The first `/flags` request's body, once the page has asked. */
			const flagsAsked = async (options: Partial<CorePostHogOptions>) => {
				const { requests } = await setup({
					...options,
					extensions: [createAnalytics({ flushAt: 1, flushInterval: 0 }), flags()],
				});
				await vi.waitFor(() =>
					expect(requests.some(({ url }) => url.pathname === "/flags/")).toBe(true),
				);
				return requests.find(({ url }) => url.pathname === "/flags/")?.body;
			};
			// Before a yes where one is required: nothing the page reads of the device, so the
			// deployment hashes the visitor's day by the project's time zone, as for their events.
			const asked = await flagsAsked({ consent: "required" });
			expect(asked?.distinct_id).toBe("$posthog_cookieless");
			expect(asked).not.toHaveProperty("timezone");
			// Where no yes is required and the visitor's browser says no for them: cookieless, and
			// its events name the time zone they are hashed by, so its flags do.
			const signalled = await flagsAsked({
				consent: "none",
				navigator: navigatorWith({ globalPrivacyControl: true }),
			});
			expect(signalled?.distinct_id).toBe("$posthog_cookieless");
			expect(typeof signalled?.timezone).toBe("string");
			// And a visitor kept on the device, as ever.
			const known = await flagsAsked({ consent: "none" });
			expect(known?.distinct_id).not.toBe("$posthog_cookieless");
			expect(typeof known?.timezone).toBe("string");
		});

		it("reads an answer given in another tab", async () => {
			const tabA = await setup({ consent: "required" });
			const tabB = await setup({ consent: "required" });
			tabB.posthog.optIn({ captureEventName: false });
			expect(tabA.posthog.getConsent()).toMatchObject({ choice: "granted", mode: "full" });
			tabA.posthog.capture("in_a");
			const [event] = await tabA.sent();
			expect(event?.distinct_id).toBe(tabB.posthog.distinctId);
		});

		it("makes every open tab the same visitor at a yes kept in storage", async () => {
			// Each tab reads its own copy of the device's storage, as Chrome keeps one per page:
			// another tab's writes reach it in order, a while after, each heard as it arrives.
			const device = new Map<string, string>();
			type TabView = {
				arriving: Array<[string, string | null]>;
				getItem(key: string): string | null;
				setItem(key: string, value: string): void;
				removeItem(key: string): void;
				subscribe(key: string, listener: () => void): { dispose(): void };
				arrive(): void;
			};
			const views: TabView[] = [];
			const tabView = (): TabView => {
				const copy = new Map(device);
				const arriving: Array<[string, string | null]> = [];
				const listeners = new Map<string, Set<() => void>>();
				const write = (key: string, value: string | null): void => {
					if (value === null) {
						copy.delete(key);
						device.delete(key);
					} else {
						copy.set(key, value);
						device.set(key, value);
					}
					for (const other of views) if (other !== view) other.arriving.push([key, value]);
				};
				const view = {
					arriving,
					getItem: (key: string) => copy.get(key) ?? null,
					setItem: (key: string, value: string) => write(key, value),
					removeItem: (key: string) => write(key, null),
					subscribe: (key: string, listener: () => void) => {
						const heard = listeners.get(key) ?? new Set();
						listeners.set(key, heard.add(listener));
						return { dispose: () => heard.delete(listener) };
					},
					/** Another tab's writes, one by one, each heard once it is in this tab's copy. */
					arrive: (): void => {
						for (const [key, value] of arriving.splice(0)) {
							if (value === null) copy.delete(key);
							else copy.set(key, value);
							for (const listener of listeners.get(key) ?? []) listener();
						}
					},
				};
				views.push(view);
				return view;
			};
			const storageA = tabView();
			const storageB = tabView();
			const options = { consent: "required", consentPersistence: "storage" } as const;
			const tabA = await setup({ ...options, storage: storageA });
			const tabB = await setup({ ...options, storage: storageB });

			tabB.posthog.optIn({ captureEventName: false });
			storageA.arrive();

			expect(tabA.posthog.getConsent()).toMatchObject({ choice: "granted", mode: "full" });
			expect(tabA.posthog.distinctId).toBe(tabB.posthog.distinctId);
			tabA.posthog.capture("in_a");
			tabB.posthog.capture("in_b");
			const [inA, inB] = [await tabA.sent(), await tabB.sent()];
			// The visit is carried once, by the tab the visitor said yes in.
			expect(inA.map(({ event }) => event)).toEqual(["in_a"]);
			expect(inB.map(({ event }) => event)).toEqual(["$cookieless_carried", "in_b"]);
			expect(inA[0]?.distinct_id).toBe(inB[1]?.distinct_id);
			storageB.arrive();
			expect(JSON.parse(device.get(STATE_KEY) ?? "{}").distinctId).toBe(tabB.posthog.distinctId);
		});

		it("keeps the answer in a strictly necessary first-party cookie: a year, Lax, the whole site", async () => {
			const writes: string[] = [];
			const descriptor = Object.getOwnPropertyDescriptor(
				Document.prototype,
				"cookie",
			) as PropertyDescriptor;
			vi.spyOn(document, "cookie", "set").mockImplementation((value: string) => {
				writes.push(value);
				descriptor.set?.call(document, value);
			});
			const { posthog } = await setup({ consent: "required" });
			posthog.optIn({ captureEventName: false });
			const line = writes.find((write) => write.startsWith(`${CONSENT_COOKIE}=`)) as string;
			expect(line).toMatch(new RegExp(`^${CONSENT_COOKIE}=1; expires=[^;]+; SameSite=Lax; path=/`));
			const expires = Date.parse(/expires=([^;]+)/.exec(line)?.[1] ?? "");
			expect(expires - Date.now()).toBeGreaterThan(364 * 86_400_000);
		});

		it("moves an answer kept in localStorage, as posthog-js kept it, into the cookie", async () => {
			localStorage.setItem(CONSENT_COOKIE, "1");
			const { posthog } = await setup({ consent: "required" });
			expect(posthog.getConsent()).toMatchObject({ choice: "granted", mode: "full" });
			expect(localStorage.getItem(CONSENT_COOKIE)).toBeNull();
			expect(document.cookie).toContain(`${CONSENT_COOKIE}=1`);
		});
	});

	describe("advertising: a second answer, asked where the project has ad platforms", () => {
		const ADS = {
			required: true,
			country: "DE",
			advertising: true,
			advertising_partners: ["Google Ads", "Meta"],
		};

		it("names the partners the deployment said, and none where it says nothing or none", async () => {
			const asked = await setup({ consent: "auto" }, { consent: ADS });
			await settled(asked.posthog);
			expect(asked.posthog.getConsent()).toMatchObject({
				ask: true,
				advertising: "pending",
				advertisingPartners: ["Google Ads", "Meta"],
			});
			clearDevice();
			const none = await setup(
				{ consent: "auto" },
				{ consent: { ...ADS, advertising: false, advertising_partners: ["Meta"] } },
			);
			await settled(none.posthog);
			expect(none.posthog.getConsent().advertisingPartners).toEqual([]);
			clearDevice();
			// A deployment from before says nothing: no question.
			const before = await setup(
				{ consent: "auto" },
				{ consent: { required: true, country: "DE" } },
			);
			await settled(before.posthog);
			expect(before.posthog.getConsent().advertisingPartners).toEqual([]);
		});

		it("says nothing on events until the visitor answers, then says their answer on every one", async () => {
			const { posthog, sent } = await setup({ consent: "auto" }, { consent: ADS });
			await settled(posthog);
			posthog.capture("before_answer");
			posthog.optIn({ captureEventName: false, advertising: true });
			posthog.capture("after_yes");
			posthog.setAdvertisingConsent(false);
			posthog.capture("after_ads_no");
			// The event's own word stands where Plovent's would be a yes, never where it is a no.
			posthog.capture("own_word", { ad_consent: "granted" });

			const events = await sent();
			const said = Object.fromEntries(
				events.map(({ event, properties }) => [event, properties?.ad_consent]),
			);
			expect("ad_consent" in (events[0]?.properties ?? {})).toBe(false);
			expect(said).toMatchObject({
				after_yes: true,
				after_ads_no: false,
				own_word: "granted",
			});
			expect(posthog.getConsent()).toMatchObject({ choice: "granted", advertising: "denied" });
			expect(document.cookie).toContain(`${ADS_COOKIE}=0`);
		});

		it("keeps the answer beside the consent cookie, for the site's server and the next page", async () => {
			const first = await setup({ consent: "auto" }, { consent: ADS });
			await settled(first.posthog);
			first.posthog.optIn({ captureEventName: false, advertising: true });
			expect(document.cookie).toContain(`${CONSENT_COOKIE}=1`);
			expect(document.cookie).toContain(`${ADS_COOKIE}=1`);
			await first.posthog.shutdown(0);

			const next = await setup({ consent: "auto" }, { consent: ADS });
			await settled(next.posthog);
			expect(next.posthog.getConsent()).toMatchObject({
				choice: "granted",
				advertising: "granted",
				ask: false,
			});
			next.posthog.capture("next_page");
			const [event] = await next.sent();
			expect(event?.properties?.ad_consent).toBe(true);
		});

		it("takes a yes to measuring alone as leaving advertising unanswered", async () => {
			const { posthog, sent } = await setup({ consent: "auto" }, { consent: ADS });
			await settled(posthog);
			posthog.optIn({ captureEventName: false });
			posthog.capture("measured");
			const [event] = await sent();
			expect("ad_consent" in (event?.properties ?? {})).toBe(false);
			expect(posthog.getConsent().advertising).toBe("pending");
			expect(kept().cookies).not.toContain(ADS_COOKIE);
		});

		it("takes a no to measuring as a no to advertising, and a yes to advertising as none while it stands", async () => {
			const { posthog } = await setup({ consent: "auto" }, { consent: ADS });
			await settled(posthog);
			posthog.optIn({ captureEventName: false, advertising: true });
			posthog.optOut();
			expect(posthog.getConsent()).toMatchObject({ choice: "denied", advertising: "denied" });
			expect(document.cookie).toContain(`${ADS_COOKIE}=0`);
			posthog.setAdvertisingConsent(true);
			expect(posthog.getConsent().advertising).toBe("denied");
		});

		it("takes a no before the deployment has named the partners as a no to an earlier advertising yes too", async () => {
			// Page 1: yes, with advertising ticked.
			const first = await setup({ consent: "required" }, { consent: ADS });
			await settled(first.posthog);
			first.posthog.optIn({ captureEventName: false, advertising: true });
			expect(document.cookie).toContain(`${ADS_COOKIE}=1`);
			await first.posthog.shutdown(0);

			// Page 2: a no from the privacy choices before remote config has answered, or without it.
			const second = await setup(
				{ consent: "required" },
				{ fail: true, hold: new Promise(() => {}) },
			);
			second.posthog.optOut();
			expect(second.posthog.getConsent()).toMatchObject({
				choice: "denied",
				advertising: "denied",
			});
			expect(document.cookie).toContain(`${ADS_COOKIE}=0`);
			await second.posthog.shutdown(0);

			// Page 3: a plain yes, on a banner that asks nothing of advertising: the old yes is gone.
			const third = await setup({ consent: "required" }, { fail: true });
			third.posthog.optIn({ captureEventName: false });
			third.posthog.capture("purchase");
			const [event] = await third.sent();
			expect(event?.properties?.ad_consent).toBe(false);
			expect(third.posthog.getConsent().advertising).toBe("denied");

			// A no with no answer about advertising kept, and no partners named, still writes none.
			clearDevice();
			const plain = await setup({ consent: "required" }, { fail: true });
			plain.posthog.optOut();
			expect(kept().cookies).not.toContain(ADS_COOKIE);
		});

		it("says a yes to advertising withdrawn by a no, once, for a visitor the deployment keeps a person of, and nothing for any other no", async () => {
			const withdrawing = await setup({ consent: "auto" }, { consent: ADS });
			await settled(withdrawing.posthog);
			withdrawing.posthog.optIn({ captureEventName: false, advertising: true });
			await withdrawing.posthog.identify("ada");
			withdrawing.posthog.optOut();
			withdrawing.posthog.capture("after_no");
			const last = (await withdrawing.sent()).at(-1);
			expect(last).toMatchObject({
				event: "$set",
				distinct_id: "ada",
				properties: { ad_consent: false, $set: { $ad_consent: false } },
			});
			await withdrawing.posthog.shutdown(0);
			clearDevice();

			// No person kept of them, an answer about advertising that was no yes, or none: nothing.
			for (const answer of [true, false, undefined]) {
				const { posthog, sent } = await setup({ consent: "auto" }, { consent: ADS });
				await settled(posthog);
				posthog.optIn({
					captureEventName: false,
					...(answer === undefined ? {} : { advertising: answer }),
				});
				if (answer !== true) await posthog.identify("ada");
				posthog.capture("viewed");
				posthog.optOut();
				expect((await sent()).map((event) => event.event)).not.toContain("$set");
				await posthog.shutdown(0);
				clearDevice();
			}
		});

		it("reads only names a sentence can hold", () => {
			expect(
				remoteConsentOf({
					consent: {
						...ADS,
						advertising_partners: ["Meta", 7, "", "x".repeat(61), null, "OpenAI"],
					},
				})?.partners,
			).toEqual(["Meta", "OpenAI"]);
			expect(
				remoteConsentOf({ consent: { ...ADS, advertising_partners: "Meta" } })?.partners,
			).toEqual([]);
		});

		it("reads where advertising is an opt-out, and only where the project has partners to ask about", async () => {
			expect(remoteConsentOf({ consent: { ...ADS, advertising_opt_out: true } })?.adOptOut).toBe(
				true,
			);
			expect(remoteConsentOf({ consent: { ...ADS } })?.adOptOut).toBe(false);
			expect(
				remoteConsentOf({ consent: { ...ADS, advertising: false, advertising_opt_out: true } })
					?.adOptOut,
			).toBe(false);
			const { posthog } = await setup(
				{ consent: "auto" },
				{ consent: { ...ADS, advertising_opt_out: true } },
			);
			await settled(posthog);
			expect(posthog.getConsent()).toMatchObject({
				advertising: "pending",
				advertisingOptOut: true,
			});
		});

		it("forgets the answer about advertising with the answer", async () => {
			const { posthog } = await setup({ consent: "auto" }, { consent: ADS });
			await settled(posthog);
			posthog.optIn({ captureEventName: false, advertising: false });
			posthog.resetConsent();
			expect(posthog.getConsent()).toMatchObject({ choice: "pending", advertising: "pending" });
			expect(kept().cookies).not.toContain(ADS_COOKIE);
		});

		it("tells listeners of a change to the answer about advertising alone", async () => {
			const { posthog } = await setup({ consent: "auto" }, { consent: ADS });
			await settled(posthog);
			posthog.optIn({ captureEventName: false });
			const heard: string[] = [];
			posthog.onConsent((status) => heard.push(status.advertising));
			posthog.setAdvertisingConsent(true);
			expect(heard).toEqual(["granted"]);
		});
	});

	describe("the browser's own no", () => {
		it("takes Global Privacy Control as a no wherever consent is handled: asks nothing, keeps nothing, and counts the visitor cookieless", async () => {
			const { posthog, sent } = await setup({
				consent: "none",
				navigator: navigatorWith({ globalPrivacyControl: true }),
			});
			expect(posthog.getConsent()).toMatchObject({
				choice: "denied",
				signal: "gpc",
				mode: "cookieless",
				ask: false,
			});
			expect(posthog.hasOptedOut()).toBe(true);
			// A yes cannot outweigh it, as posthog-js's DNT check comes first.
			posthog.optIn({ captureEventName: false });
			expect(posthog.getConsent()).toMatchObject({ mode: "cookieless", signal: "gpc" });
			posthog.capture("signal");
			const [event] = await sent();
			expect(event?.distinct_id).toBe("$posthog_cookieless");
			expect(kept().local).toEqual([]);
		});

		it("counts nothing more of a visitor with Global Privacy Control who says no themselves", async () => {
			const { posthog, sent } = await setup({
				consent: "required",
				navigator: navigatorWith({ globalPrivacyControl: true }),
			});
			posthog.optOut();
			expect(posthog.getConsent()).toMatchObject({ choice: "denied", mode: "off" });
			posthog.capture("after_their_no");
			expect(await sent()).toEqual([]);
		});

		it("takes Do Not Track as a no with consent handling, unless told not to", async () => {
			const dnt = await setup({ consent: "none", navigator: navigatorWith({ doNotTrack: "1" }) });
			expect(dnt.posthog.getConsent()).toMatchObject({ choice: "denied", signal: "dnt" });
			const ignored = await setup({
				consent: "none",
				respectDnt: false,
				navigator: navigatorWith({ doNotTrack: "1" }),
			});
			expect(ignored.posthog.getConsent()).toMatchObject({ choice: "pending", mode: "full" });
			// Global Privacy Control still counts.
			const gpc = await setup({
				consent: "none",
				respectDnt: false,
				navigator: navigatorWith({ globalPrivacyControl: true }),
			});
			expect(gpc.posthog.getConsent()).toMatchObject({ choice: "denied", signal: "gpc" });
		});

		describe("where the project takes Global Privacy Control as a no (`consent_privacy_signal`)", () => {
			const refusing = (required: boolean, country: string) => ({
				consent: { required, country, rule: { signal: "refuse" } },
			});

			it("sends nothing of a visitor with it who would be asked, nor keeps anything, nor asks", async () => {
				const { posthog, sent } = await setup(
					{
						consent: "auto",
						capturePageview: true,
						navigator: navigatorWith({ globalPrivacyControl: true }),
					},
					refusing(true, "FR"),
				);
				posthog.capture("before_it_knows");
				await settled(posthog);
				expect(posthog.getConsent()).toMatchObject({
					choice: "denied",
					signal: "gpc",
					required: true,
					mode: "off",
					ask: false,
				});
				posthog.capture("after");
				expect(await sent()).toEqual([]);
				expect(kept()).toEqual(NOTHING);
			});

			it("counts one with it cookieless where no one would ask them", async () => {
				const { posthog, sent } = await setup(
					{
						consent: "auto",
						capturePageview: true,
						navigator: navigatorWith({ globalPrivacyControl: true }),
					},
					refusing(false, "US"),
				);
				await settled(posthog);
				expect(posthog.getConsent()).toMatchObject({ signal: "gpc", mode: "cookieless" });
				const [pageview] = await sent();
				expect(pageview?.distinct_id).toBe("$posthog_cookieless");
			});

			it("holds what one with it captured until the deployment says what it means, then counts it where the project does", async () => {
				let answer!: () => void;
				const hold = new Promise<void>((resolve) => {
					answer = resolve;
				});
				const { posthog, sent } = await setup(
					{ consent: "required", navigator: navigatorWith({ globalPrivacyControl: true }) },
					{ consent: { required: true, country: "FR", rule: { signal: "count" } }, hold },
				);
				posthog.capture("early");
				expect(posthog.getConsent()).toMatchObject({ signal: "gpc", mode: "waiting" });
				expect(await sent()).toEqual([]);
				answer();
				await settled(posthog);
				expect(posthog.getConsent()).toMatchObject({ mode: "cookieless" });
				const events = await sent();
				expect(events.map(({ event }) => event)).toEqual(["early"]);
				expect(events[0]?.distinct_id).toBe("$posthog_cookieless");
			});

			it("counts one with it cookieless where the deployment says nothing of it, as a deployment from before", async () => {
				const { posthog, sent } = await setup(
					{ consent: "required", navigator: navigatorWith({ globalPrivacyControl: true }) },
					{ consent: { required: true, country: "FR" } },
				);
				posthog.capture("counted");
				await settled(posthog);
				expect(posthog.getConsent()).toMatchObject({ mode: "cookieless" });
				expect((await sent()).map(({ event }) => event)).toEqual(["counted"]);
			});
		});

		describe("as posthog-js's respect_dnt has it, without consent handling", () => {
			it("should respect do not track if explicitly set", async () => {
				const { posthog } = await setup({
					respectDnt: true,
					navigator: navigatorWith({ doNotTrack: "1" }),
				});
				expect(posthog.hasOptedOut()).toBe(true);
				expect(posthog.canCapture).toBe(false);
			});

			it("should not respect do not track if not explicitly set", async () => {
				const { posthog } = await setup({ navigator: navigatorWith({ doNotTrack: "1" }) });
				expect(posthog.hasOptedOut()).toBe(false);
			});

			it("should respect global privacy control if respect_dnt is explicitly set", async () => {
				const { posthog } = await setup({
					respectDnt: true,
					navigator: navigatorWith({ globalPrivacyControl: true }),
				});
				expect(posthog.hasOptedOut()).toBe(true);
				expect(posthog.getConsent().choice).toBe("denied");
			});

			it("should not respect global privacy control if respect_dnt is not explicitly set", async () => {
				const { posthog } = await setup({
					navigator: navigatorWith({ globalPrivacyControl: true }),
				});
				expect(posthog.hasOptedOut()).toBe(false);
			});

			it("should not treat globalPrivacyControl false as opted out", async () => {
				const { posthog } = await setup({
					respectDnt: true,
					navigator: navigatorWith({ globalPrivacyControl: false }),
				});
				expect(posthog.hasOptedOut()).toBe(false);
			});
		});
	});

	describe("opt in event, as posthog-js's", () => {
		// posthog-js sends no `$cookieless_carried`: Plovent's, which a cookieless visit sends as a
		// yes carries it over (API.md §5.46). These hold the rest to posthog-js's.
		const posthogs = (events: CaptureV1Event[]) =>
			events.filter(({ event }) => event !== "$cookieless_carried");

		it("should send opt in event if not disabled", async () => {
			const { posthog, sent } = await setup({ consent: "required" });
			posthog.optIn();
			expect(posthogs(await sent()).map(({ event }) => event)).toEqual(["$opt_in"]);
		});

		it("should send opt in event with overrides", async () => {
			const { posthog, sent } = await setup({ consent: "required" });
			posthog.optIn({ captureEventName: "override-opt-in", captureProperties: { foo: "bar" } });
			const [event] = posthogs(await sent());
			expect(event).toMatchObject({ event: "override-opt-in", properties: { foo: "bar" } });
		});

		it("should not send opt in event if false, and send the page's pageview after it otherwise", async () => {
			const quiet = await setup({ cookielessMode: "on_reject", capturePageview: true });
			quiet.posthog.optIn({ captureEventName: false });
			expect((await quiet.sent()).map(({ event }) => event)).toEqual(["$pageview"]);
		});

		it("sends none without consent handling, as browser-next", async () => {
			const { posthog, sent } = await setup({ optOutByDefault: true });
			posthog.optIn();
			posthog.capture("after");
			expect((await sent()).map(({ event }) => event)).toEqual(["after"]);
		});
	});
});
