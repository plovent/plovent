// @vitest-environment jsdom
/**
 * The web context, end to end through the full client in jsdom: what every
 * event carries, pageviews on load and on single-page navigation, and
 * $pageleave on the way out — as posthog-js sends them.
 */

import type { CaptureV1Event } from "../../src/capture-v1.ts";
import { createPostHog } from "../../src/index.ts";
import type { PostHogOptions } from "../../src/types.ts";
import { userAgentProperties } from "../../src/web/user-agent-properties.ts";
import { createFetch, MemoryStorage, type SentRequest } from "../helpers.ts";

const HOST = "https://ingest.example.com";
const CHROME_MAC =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

async function page(options: Partial<PostHogOptions> = {}) {
	const requests: SentRequest[] = [];
	const posthog = await createPostHog({
		projectToken: "ph_test",
		apiHost: HOST,
		storage: new MemoryStorage(),
		remoteConfigLoader: false,
		analytics: { load: "eager", flushAt: 1, flushInterval: 0 },
		fetch: createFetch(requests),
		...options,
	});
	const sent = (): CaptureV1Event[] =>
		requests.flatMap((request) =>
			request.url.pathname === "/i/v1/analytics/events"
				? ((request.body?.batch as CaptureV1Event[]) ?? [])
				: [],
		);
	const named = (name: string) => sent().filter((event) => event.event === name);
	return { posthog, requests, sent, named };
}

let referrer = "";

beforeEach(() => {
	Object.defineProperty(navigator, "userAgent", { value: CHROME_MAC, configurable: true });
	Object.defineProperty(document, "referrer", { get: () => referrer, configurable: true });
	referrer = "";
	document.title = "Home";
	history.replaceState(null, "", "/");
	sessionStorage.clear();
});

describe("every event", () => {
	it("carries posthog-js's page, device and browser context", async () => {
		const { posthog, named } = await page({ capturePageview: false });
		posthog.capture("clicked");
		await posthog.flush();

		const [event] = named("clicked");
		expect(event?.properties).toMatchObject({
			$current_url: "http://localhost:3000/",
			$host: "localhost:3000",
			$pathname: "/",
			$raw_user_agent: CHROME_MAC,
			$browser_language: navigator.language,
			$browser_language_prefix: navigator.language.split("-")[0],
			$screen_height: screen.height,
			$screen_width: screen.width,
			$viewport_height: innerHeight,
			$viewport_width: innerWidth,
			$timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
			$timezone_offset: new Date().getTimezoneOffset(),
			$referrer: "$direct",
			$referring_domain: "$direct",
			$session_entry_url: "http://localhost:3000/",
			$session_entry_host: "localhost:3000",
			$session_entry_pathname: "/",
			$session_entry_referrer: "$direct",
			$session_entry_referring_domain: "$direct",
		});
		// Capture V1 carries these itself.
		for (const legacy of ["$lib", "$lib_version", "$insert_id", "$time", "token"]) {
			expect(event?.properties).not.toHaveProperty(legacy);
		}
		// The deployment names the browser, system and device from the user agent and the page's hints.
		for (const derived of ["$browser", "$browser_version", "$os", "$os_version", "$device_type"]) {
			expect(event?.properties).not.toHaveProperty(derived);
		}
		expect(userAgentProperties(CHROME_MAC, event?.properties.$browser_hints ?? {})).toMatchObject({
			$browser: "Chrome",
			$browser_version: 120,
			$os: "Mac OS X",
			$os_version: "10.15.7",
			$device_type: "Desktop",
		});
		await posthog.shutdown();
	});

	it("carries the current pageview id", async () => {
		const { posthog, named } = await page();
		posthog.capture("clicked");
		await posthog.flush();
		expect(named("clicked")[0]?.properties.$pageview_id).toBe(named("$pageview")[0]?.uuid);
		await posthog.shutdown();
	});

	it("carries none of it with the web context turned off", async () => {
		const { posthog, sent } = await page({ web: false });
		posthog.capture("clicked");
		await posthog.flush();
		// The core's own initial pageview still happens; nothing adds context.
		expect(sent().map((event) => event.event)).toEqual(["$pageview", "clicked"]);
		for (const event of sent()) {
			expect(event.properties).not.toHaveProperty("$current_url");
			expect(event.properties).not.toHaveProperty("$browser");
			expect(event.properties).not.toHaveProperty("title");
		}
		await posthog.shutdown();
	});
});

describe("the referrer and campaign", () => {
	it("keep the tab’s first referrer, with its search engine and keyword", async () => {
		referrer = "https://www.google.com/search?q=plovent";
		const { posthog, named } = await page({ capturePageview: false });
		posthog.capture("first");
		referrer = "https://example.org/elsewhere";
		posthog.capture("second");
		await posthog.flush();

		for (const event of named("first").concat(named("second"))) {
			expect(event.properties).toMatchObject({
				$referrer: "https://www.google.com/search?q=plovent",
				$referring_domain: "www.google.com",
				$search_engine: "google",
				ph_keyword: "plovent",
			});
		}
		await posthog.shutdown();
	});

	it("keep the last URL’s campaign parameters for the rest of the tab", async () => {
		history.replaceState(null, "", "/?utm_source=newsletter&utm_campaign=launch&gclid=abc");
		const { posthog, named } = await page({ capturePageview: false });
		posthog.capture("landed");
		history.replaceState(null, "", "/pricing");
		posthog.capture("browsed");
		history.replaceState(null, "", "/?utm_source=ads");
		posthog.capture("returned");
		await posthog.flush();

		expect(named("landed")[0]?.properties).toMatchObject({
			utm_source: "newsletter",
			utm_campaign: "launch",
			gclid: "abc",
		});
		expect(named("browsed")[0]?.properties).toMatchObject({
			utm_source: "newsletter",
			utm_campaign: "launch",
		});
		// A new set replaces the old one whole, as posthog-js's register() of all of them does.
		expect(named("returned")[0]?.properties.utm_source).toBe("ads");
		expect(named("returned")[0]?.properties).not.toHaveProperty("utm_campaign");
		await posthog.shutdown();
	});

	it("are forgotten at reset, as posthog-js clears its session persistence", async () => {
		referrer = "https://www.google.com/search?q=plovent";
		history.replaceState(null, "", "/?utm_source=newsletter");
		const { posthog, named } = await page({ capturePageview: false });
		posthog.capture("before");
		posthog.reset();
		referrer = "";
		history.replaceState(null, "", "/pricing");
		posthog.capture("after");
		await posthog.flush();

		expect(named("before")[0]?.properties).toMatchObject({
			utm_source: "newsletter",
			$search_engine: "google",
		});
		expect(named("after")[0]?.properties).toMatchObject({ $referrer: "$direct" });
		expect(named("after")[0]?.properties).not.toHaveProperty("utm_source");
		expect(named("after")[0]?.properties).not.toHaveProperty("$search_engine");
		await posthog.shutdown();
	});

	it("are forgotten at reset when a recording's input, not an event, starts the new session", async () => {
		referrer = "https://www.google.com/search?q=plovent";
		history.replaceState(null, "", "/?utm_source=newsletter");
		let touch: ((timestamp?: number) => unknown) | undefined;
		const { posthog, named } = await page({
			capturePageview: false,
			extensions: [
				{
					name: "recording-input",
					setup: (client) => {
						touch = client.touchSession;
					},
				},
			],
		});
		posthog.capture("before");
		posthog.reset();
		referrer = "";
		history.replaceState(null, "", "/pricing");
		// session replay counts a click in the recording before any event is captured
		touch?.();
		posthog.capture("after");
		await posthog.flush();

		expect(named("before")[0]?.properties).toMatchObject({ utm_source: "newsletter" });
		expect(named("after")[0]?.properties).toMatchObject({ $referrer: "$direct" });
		expect(named("after")[0]?.properties).not.toHaveProperty("utm_source");
		expect(named("after")[0]?.properties).not.toHaveProperty("$search_engine");
		await posthog.shutdown();
	});

	it("mask click ids when asked", async () => {
		history.replaceState(null, "", "/?gclid=abc&utm_source=ads");
		const { posthog, named } = await page({
			capturePageview: false,
			web: { maskPersonalDataProperties: true },
		});
		posthog.capture("landed");
		await posthog.flush();
		expect(named("landed")[0]?.properties).toMatchObject({
			$current_url: "http://localhost:3000/?gclid=<masked>&utm_source=ads",
			gclid: "<masked>",
			utm_source: "ads",
		});
		await posthog.shutdown();
	});

	it("stay out of sessionStorage when the client keeps nothing in storage", async () => {
		history.replaceState(null, "", "/?utm_source=newsletter");
		const { posthog, named } = await page({ capturePageview: false, storage: false });
		posthog.capture("landed");
		await posthog.flush();
		expect(named("landed")[0]?.properties.utm_source).toBe("newsletter");
		expect(sessionStorage.length).toBe(0);
		await posthog.shutdown();
	});
});

describe("pageviews", () => {
	it("the first carries the title and its own uuid as its pageview id", async () => {
		document.title = "Pricing";
		const { posthog, named } = await page();
		await posthog.flush();
		const [pageview] = named("$pageview");
		expect(pageview?.properties).toMatchObject({ title: "Pricing", $pageview_id: pageview?.uuid });
		expect(pageview?.properties).not.toHaveProperty("$prev_pageview_id");
		await posthog.shutdown();
	});

	it("a single-page app's navigation is one, with the previous page's", async () => {
		const { posthog, named } = await page();
		history.pushState(null, "", "/pricing");
		await posthog.flush();

		const [first, second] = named("$pageview");
		expect(second?.properties).toMatchObject({
			navigation_type: "pushState",
			$current_url: "http://localhost:3000/pricing",
			$pathname: "/pricing",
			$pageview_id: second?.uuid,
			$prev_pageview_id: first?.uuid,
			$prev_pageview_pathname: "/",
			$prev_pageview_duration: expect.any(Number),
		});
		await posthog.shutdown();
	});

	it("a navigation that keeps the path is not one", async () => {
		const { posthog, named } = await page();
		history.pushState(null, "", "/?tab=2");
		history.replaceState(null, "", "/#section");
		await posthog.flush();
		expect(named("$pageview")).toHaveLength(1);
		await posthog.shutdown();
	});

	it("with capturePageview: false, there are none, and no $pageleave", async () => {
		const { posthog, sent } = await page({ capturePageview: false });
		history.pushState(null, "", "/pricing");
		dispatchEvent(new Event("pagehide"));
		await posthog.flush();
		expect(sent()).toEqual([]);
		await posthog.shutdown();
	});

	it("with capturePageview: true, only the first", async () => {
		const { posthog, named } = await page({ capturePageview: true });
		history.pushState(null, "", "/pricing");
		await posthog.flush();
		expect(named("$pageview")).toHaveLength(1);
		await posthog.shutdown();
	});

	it("a new session starts the chain again", async () => {
		const { posthog, named } = await page();
		posthog.reset();
		history.pushState(null, "", "/pricing");
		await posthog.flush();

		const [, afterReset] = named("$pageview");
		expect(afterReset?.properties.$pathname).toBe("/pricing");
		expect(afterReset?.properties).not.toHaveProperty("$prev_pageview_id");
		expect(afterReset?.properties).not.toHaveProperty("$prev_pageview_duration");
		// And the new session's entry is this page.
		expect(afterReset?.properties.$session_entry_pathname).toBe("/pricing");
		await posthog.shutdown();
	});

	it("after shutdown, history is left as it was", async () => {
		const pushState = history.pushState;
		const { posthog } = await page();
		expect(history.pushState).not.toBe(pushState);
		await posthog.shutdown();
		expect(history.pushState).toBe(pushState);
	});
});

describe("$pageleave", () => {
	it("goes out with the queue as the page is hidden, with the last page’s duration", async () => {
		const { posthog, requests } = await page({
			analytics: { load: "eager", flushAt: 100, flushInterval: 0 },
		});
		posthog.capture("clicked");
		dispatchEvent(new Event("pagehide"));

		const teardown = requests.find((request) => request.init.keepalive);
		const events = (teardown?.body?.batch as CaptureV1Event[] | undefined) ?? [];
		expect(events.map((event) => event.event)).toEqual(["$pageview", "clicked", "$pageleave"]);
		expect(events[2]?.properties).toMatchObject({
			$pageview_id: events[0]?.uuid,
			$prev_pageview_id: events[0]?.uuid,
			$prev_pageview_pathname: "/",
			$prev_pageview_duration: expect.any(Number),
		});
		await posthog.shutdown();
	});

	it("gets a second chance where Firefox cut the first listener short, under the same id", async () => {
		// Firefox cuts short the first `pagehide` listener of a tab being closed,
		// with no exception to catch: here, the first $pageleave throws, which ends
		// its listener as the cut does.
		const { posthog, requests } = await page({
			analytics: { load: "eager", flushAt: 100, flushInterval: 0 },
		});
		const capture = posthog.capture.bind(posthog);
		const asked: Array<string | undefined> = [];
		let cut = false;
		vi.spyOn(posthog, "capture").mockImplementation((event, properties, options) => {
			if (event === "$pageleave") {
				asked.push(options?.uuid);
				if (!cut) {
					cut = true;
					throw new Error("cut short");
				}
			}
			capture(event, properties, options);
		});
		const reported = (event: ErrorEvent) => event.preventDefault();
		addEventListener("error", reported);
		try {
			dispatchEvent(new Event("pagehide"));
		} finally {
			removeEventListener("error", reported);
		}

		const teardown = requests.find((request) => request.init.keepalive);
		const events = (teardown?.body?.batch as CaptureV1Event[] | undefined) ?? [];
		expect(events.map((event) => event.event)).toEqual(["$pageview", "$pageleave"]);
		expect(asked).toHaveLength(2);
		expect(asked[1]).toBe(asked[0]);
		expect(events[1]?.uuid).toBe(asked[0]);
		await posthog.shutdown();
	});

	it("is captured once where the first listener finished", async () => {
		const { posthog, requests } = await page({
			analytics: { load: "eager", flushAt: 100, flushInterval: 0 },
		});
		const leavesIn = (index: number) =>
			(
				(requests.filter((request) => request.init.keepalive)[index]?.body?.batch as
					| CaptureV1Event[]
					| undefined) ?? []
			).filter((event) => event.event === "$pageleave");
		dispatchEvent(new Event("pagehide"));
		expect(leavesIn(0)).toHaveLength(1);

		// A page restored from the back-forward cache leaves again: the queue still
		// holds the first, which the teardown does not take, and a second joins it.
		dispatchEvent(new Event("pageshow"));
		dispatchEvent(new Event("pagehide"));
		const again = leavesIn(1);
		expect(again).toHaveLength(2);
		expect(again[0]?.uuid).toBe(leavesIn(0)[0]?.uuid);
		expect(again[1]?.uuid).not.toBe(again[0]?.uuid);
		await posthog.shutdown();
	});
});
