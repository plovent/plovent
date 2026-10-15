// @vitest-environment jsdom
/*
 * Cookieless mode: what a page sends and keeps as posthog-js's
 * `cookieless_mode` has it, through plovent's client and Capture V1.
 *
 * Ported from PostHog (Apache-2.0, (c) PostHog Inc.), commit
 * 9a196f9143d4434a3f3c650a374c367240c33dff: posthog-js
 * packages/browser/src/__tests__/cookieless.test.ts, each case under its
 * name there. Changed for plovent: what is sent is read off the wire, as
 * Capture V1 carries it (`options.cookieless_mode`, no `session_id`), rather
 * than from `before_send`; posthog-js's `has_opted_in_capturing` is read as
 * the client's mode (`getConsent()`); and what the device keeps is asserted
 * whole, cookies, localStorage and sessionStorage, rather than one cookie.
 * Its `register()` and surveys cases have no counterpart here.
 */

import { analytics as createAnalytics } from "../src/analytics.ts";
import type { CaptureV1Event } from "../src/capture-v1.ts";
import { createPostHog } from "../src/core.ts";
import type { BrowserFetch, CorePostHogOptions, PostHog } from "../src/types.ts";
import type { SentRequest } from "./helpers.ts";

const HOST = "https://ingest.example.com";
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

/** What the page keeps on the device: every cookie, and every storage key. */
const kept = () => ({
	cookies: document.cookie,
	local: Object.keys(localStorage),
	session: Object.keys(sessionStorage),
});

const answering =
	(requests: SentRequest[]): BrowserFetch =>
	async (input, init = {}) => {
		const body =
			typeof init.body === "string"
				? (JSON.parse(init.body) as Record<string, unknown>)
				: undefined;
		requests.push({ url: new URL(String(input)), init, body });
		return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
	};

const clients: PostHog[] = [];

async function setup(options: Partial<CorePostHogOptions> = {}) {
	const requests: SentRequest[] = [];
	const posthog = await createPostHog({
		projectToken: "ph_cookieless",
		apiHost: HOST,
		navigator: { userAgent: USER_AGENT },
		remoteConfigLoader: false,
		fetch: answering(requests),
		extensions: [createAnalytics({ flushAt: 1, flushInterval: 0 })],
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
	return { posthog, sent };
}

/**
 * posthog-js sends no `$cookieless_carried`: plovent's, which a cookieless
 * visit sends as a yes carries it over (API.md §5.46). The ported cases hold
 * the rest to posthog-js's.
 */
const posthogs = (events: CaptureV1Event[]) =>
	events.filter(({ event }) => event !== "$cookieless_carried");

const expectCookieless = (event: CaptureV1Event | undefined): void => {
	expect(event?.distinct_id).toBe("$posthog_cookieless");
	expect(event?.options.cookieless_mode).toBe(true);
	expect(event?.session_id).toBeUndefined();
	expect(event?.window_id).toBeUndefined();
	expect(event?.properties.$device_id).toBeUndefined();
	expect(event?.properties.$anon_distinct_id).toBeUndefined();
	// What the deployment hashes the visitor by goes with it.
	expect(event?.properties.$raw_user_agent).toBe(USER_AGENT);
	expect(event?.properties.$host).toBe(location.host);
	expect(typeof event?.properties.$timezone).toBe("string");
};

const expectFull = (event: CaptureV1Event | undefined): void => {
	expect(event?.distinct_id).toMatch(UUID);
	expect(event?.options.cookieless_mode).toBeUndefined();
	expect(event?.session_id).toMatch(UUID);
	expect(event?.window_id).toMatch(UUID);
	expect(event?.properties.$device_id).toMatch(UUID);
};

describe("cookieless", () => {
	beforeEach(() => {
		clearDevice();
		Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
	});

	afterEach(async () => {
		await Promise.all(clients.splice(0).map((client) => client.shutdown(0)));
		clearDevice();
	});

	describe("always mode", () => {
		it("should not set any cookies", async () => {
			const { posthog, sent } = await setup({ cookielessMode: "always", capturePageview: false });
			expect(posthog.getConsent().mode).toBe("cookieless");
			posthog.capture("custom_event", { event: "prop" });

			const [event] = await sent();
			expect(event?.event).toBe("custom_event");
			expectCookieless(event);
			expect(kept()).toEqual({ cookies: "", local: [], session: [] });

			// should ignore cookie consent
			posthog.optIn();
			expect(posthog.getConsent().mode).toBe("cookieless");
			expect(kept()).toEqual({ cookies: "", local: [], session: [] });
		});

		it("should send the initial pageview event", async () => {
			const { posthog, sent } = await setup({ cookielessMode: "always" });
			const [event] = await sent();
			expect(event?.event).toBe("$pageview");
			expectCookieless(event);
			expect(kept()).toEqual({ cookies: "", local: [], session: [] });
			posthog.optIn();
			expect(posthog.getConsent().mode).toBe("cookieless");
		});
	});

	describe("on_reject mode", () => {
		it("should not send any events before opt in, then send non-cookieless events", async () => {
			const { posthog, sent } = await setup({ cookielessMode: "on_reject" });
			posthog.capture("eventBeforeOptIn"); // will be dropped
			expect(await sent()).toEqual([]);
			expect(posthog.getConsent().mode).toBe("off");

			posthog.optIn();

			const events = await sent();
			expect(events.map(({ event }) => event)).toEqual(["$opt_in", "$pageview"]);
			const [, pageview] = events;
			expectFull(pageview);
			expect(pageview?.properties.$anon_distinct_id).toBeUndefined();
			expect(Object.keys(localStorage)).toContain("ph_ph_cookieless_posthog_browser_v2");
		});

		it("should not send any events before opt out, then send cookieless events", async () => {
			const { posthog, sent } = await setup({ cookielessMode: "on_reject" });
			posthog.capture("eventBeforeOptOut"); // will be dropped
			expect(await sent()).toEqual([]);

			posthog.optOut();
			posthog.capture("eventAfterOptOut");

			const events = await sent();
			expect(events.map(({ event }) => event)).toEqual(["$pageview", "eventAfterOptOut"]);
			expectCookieless(events[0]);
			expectCookieless(events[1]);
			// Only the answer is kept (posthog-js: "it's stored in localStorage").
			expect(kept()).toEqual({
				cookies: "",
				local: ["__ph_opt_in_out_ph_cookieless"],
				session: [],
			});
		});

		it("should not send an initial pageview on opt out when capture_pageview is false", async () => {
			const { posthog, sent } = await setup({
				cookielessMode: "on_reject",
				capturePageview: false,
			});
			posthog.capture("eventBeforeOptOut"); // will be dropped
			posthog.optOut();
			expect(await sent()).toEqual([]);

			posthog.capture("eventAfterOptOut");
			const [event] = await sent();
			expect(event?.event).toBe("eventAfterOptOut");
			expectCookieless(event);
		});

		it("should pick up positive cookie consent on startup and start sending non-cookieless events", async () => {
			const options = { cookielessMode: "on_reject", capturePageview: false } as const;
			const { posthog: previous } = await setup(options);
			previous.optIn({ captureEventName: false });
			const { posthog, sent } = await setup(options);
			posthog.capture("eventWithStoredCookieConsentConfirm");
			const events = await sent();
			const event = events.find((one) => one.event === "eventWithStoredCookieConsentConfirm");
			expectFull(event);
			// The same visitor the first page kept.
			expect(event?.distinct_id).toBe(previous.distinctId);
		});

		it("should pick up negative cookie consent on startup and start sending cookieless events", async () => {
			const options = { cookielessMode: "on_reject", capturePageview: false } as const;
			const { posthog: previous } = await setup(options);
			previous.optOut();
			const { posthog, sent } = await setup(options);
			posthog.capture("eventWithStoredCookieConsentConfirm");
			const [event] = await sent();
			expect(event?.event).toBe("eventWithStoredCookieConsentConfirm");
			expectCookieless(event);
		});

		it("should reset when switching consent mode from opt out to opt in", async () => {
			const { posthog, sent } = await setup({
				cookielessMode: "on_reject",
				capturePageview: false,
			});
			posthog.optOut();
			posthog.capture("custom_event");
			posthog.optIn();
			posthog.capture("custom_event");

			const events = posthogs(await sent());
			expect(events.map(({ event }) => event)).toEqual(["custom_event", "$opt_in", "custom_event"]);
			expectCookieless(events[0]);
			expectFull(events[1]);
			expectFull(events[2]);
			expect(events[2]?.distinct_id).toBe(events[1]?.distinct_id);
		});

		it("should reset when switching consent mode from opt in to opt out", async () => {
			const { posthog, sent } = await setup({
				cookielessMode: "on_reject",
				capturePageview: false,
			});
			posthog.optIn();
			posthog.capture("custom_event");
			const identified = posthog.distinctId;
			posthog.optOut();
			posthog.capture("custom_event");

			const events = await sent();
			expect(events.map(({ event }) => event)).toEqual(["$opt_in", "custom_event", "custom_event"]);
			expect(events[1]?.distinct_id).toBe(identified);
			expectCookieless(events[2]);
			// What the yes kept is gone with the no: only the answer is left.
			expect(kept()).toEqual({
				cookies: "",
				local: ["__ph_opt_in_out_ph_cookieless"],
				session: [],
			});
		});

		it("should start in cookieless mode when optOutByDefault is set (regression for #2841)", async () => {
			const { posthog, sent } = await setup({ cookielessMode: "on_reject", optOutByDefault: true });
			expect(posthog.getConsent()).toMatchObject({ choice: "pending", mode: "cookieless" });

			posthog.capture("custom_event");
			const events = await sent();
			expect(events.map(({ event }) => event)).toEqual(["$pageview", "custom_event"]);
			expectCookieless(events[0]);
			expectCookieless(events[1]);
			expect(kept()).toEqual({ cookies: "", local: [], session: [] });
		});

		it("should switch from cookieless to non-cookieless on opt-in when optOutByDefault is set", async () => {
			const { posthog, sent } = await setup({ cookielessMode: "on_reject", optOutByDefault: true });
			posthog.optIn();
			posthog.capture("custom_event");

			const events = posthogs(await sent());
			expect(events.map(({ event }) => event)).toEqual(["$pageview", "$opt_in", "custom_event"]);
			expectCookieless(events[0]);
			expectFull(events[2]);
		});

		describe("cross-tab consent flip (cookieless sentinel leak)", () => {
			// One tab is opted out and capturing cookieless events while a second tab, sharing the
			// answer, opts in. The first never ran optIn(): the sentinel must never leak out of it.
			const optOutThenFlipConsentInAnotherTab = async () => {
				const options = { cookielessMode: "on_reject", capturePageview: false } as const;
				const tabA = await setup(options);
				tabA.posthog.optOut();
				expect(tabA.posthog.distinctId).toBe("$posthog_cookieless");

				const tabB = await setup(options);
				tabB.posthog.optIn({ captureEventName: false });
				const optedInDistinctId = tabB.posthog.distinctId;
				expect(optedInDistinctId).toMatch(UUID);
				return { tabA, optedInDistinctId };
			};

			it("does not leak the sentinel into $identify as $anon_distinct_id", async () => {
				const { tabA, optedInDistinctId } = await optOutThenFlipConsentInAnotherTab();
				await tabA.posthog.identify("real-user-123");

				const identify = (await tabA.sent()).find(({ event }) => event === "$identify");
				expect(identify?.distinct_id).toBe("real-user-123");
				expect(identify?.properties.$anon_distinct_id).toBe(optedInDistinctId);
				expect(tabA.posthog.distinctId).toBe("real-user-123");
			});

			it("heals the sentinel at capture time for a plain event", async () => {
				const { tabA, optedInDistinctId } = await optOutThenFlipConsentInAnotherTab();
				tabA.posthog.capture("custom_event");

				const event = (await tabA.sent()).find(({ event }) => event === "custom_event");
				expect(event?.distinct_id).toBe(optedInDistinctId);
				expect(event?.properties.$device_id).toBe(optedInDistinctId);
				expect(event?.options.cookieless_mode).toBeUndefined();
			});

			it("generates a fallback device id when the consent store is shared but persistence is not", async () => {
				const tabA = await setup({
					cookielessMode: "on_reject",
					capturePageview: false,
					persistenceKey: "tab-a",
				});
				tabA.posthog.optOut();
				const tabB = await setup({
					cookielessMode: "on_reject",
					capturePageview: false,
					persistenceKey: "tab-b",
				});
				tabB.posthog.optIn({ captureEventName: false });

				tabA.posthog.capture("custom_event");
				const event = (await tabA.sent()).find(({ event }) => event === "custom_event");
				expect(event?.distinct_id).toMatch(UUID);
				expect(event?.distinct_id).not.toBe(tabB.posthog.distinctId);
				expect(event?.properties.$device_id).toBe(event?.distinct_id);
			});
		});
	});
});
