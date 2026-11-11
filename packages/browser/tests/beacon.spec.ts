// @vitest-environment jsdom
/**
 * `@plovent/browser/beacon`: a page's views reported to the site's own
 * server, as the page loads, as a single-page app moves to another path, and
 * as the page is shown again from the back-forward cache; nothing from a
 * browser driven by automation.
 */

import { pageviewBeacon } from "../src/beacon.ts";

type Sent = { path: string; body: Record<string, unknown> };

function beacons(): { sent: Sent[]; restore: () => void } {
	const sent: Sent[] = [];
	const original = navigator.sendBeacon;
	Object.defineProperty(navigator, "sendBeacon", {
		configurable: true,
		value: (path: string, body: string) => {
			sent.push({ path, body: JSON.parse(body) as Record<string, unknown> });
			return true;
		},
	});
	return {
		sent,
		restore: () =>
			Object.defineProperty(navigator, "sendBeacon", { configurable: true, value: original }),
	};
}

describe("a page's views, reported to the site's server", () => {
	let stop: (() => void) | undefined;
	let restore: (() => void) | undefined;

	beforeEach(() => {
		history.replaceState(null, "", "/start");
		document.title = "Start";
	});

	afterEach(() => {
		stop?.();
		stop = undefined;
		restore?.();
		restore = undefined;
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("reports the page as it loads: its URL, referrer, title, time zone, screen and viewport", () => {
		const reported = beacons();
		restore = reported.restore;
		stop = pageviewBeacon();
		expect(reported.sent).toEqual([
			{
				path: "/_p/v",
				body: {
					u: `${location.origin}/start`,
					r: document.referrer,
					t: "Start",
					z: Intl.DateTimeFormat().resolvedOptions().timeZone,
					s: [screen.width, screen.height],
					v: [innerWidth, innerHeight],
				},
			},
		]);
	});

	it("names the project where given a token, for the deployment to record it by", () => {
		const reported = beacons();
		restore = reported.restore;
		stop = pageviewBeacon({ path: "https://shop.example/_p/v", token: "phc_shop" });
		expect(reported.sent).toEqual([
			{ path: "https://shop.example/_p/v", body: expect.objectContaining({ k: "phc_shop" }) },
		]);
	});

	it("reports a single-page app's move to another path once its title has followed, and not a change of query alone", () => {
		vi.useFakeTimers();
		const reported = beacons();
		restore = reported.restore;
		stop = pageviewBeacon({ path: "/stats/v" });
		history.pushState(null, "", "/pricing");
		document.title = "Pricing";
		vi.advanceTimersByTime(100);
		history.replaceState(null, "", "/pricing?plan=pro");
		vi.advanceTimersByTime(100);
		expect(reported.sent.map(({ path, body }) => [path, body.u, body.t])).toEqual([
			["/stats/v", `${location.origin}/start`, "Start"],
			["/stats/v", `${location.origin}/pricing`, "Pricing"],
		]);
	});

	it("reports going back, and a page shown again from the back-forward cache", () => {
		vi.useFakeTimers();
		const reported = beacons();
		restore = reported.restore;
		stop = pageviewBeacon();
		history.pushState(null, "", "/next");
		vi.advanceTimersByTime(100);
		history.replaceState(null, "", "/start");
		window.dispatchEvent(new PopStateEvent("popstate"));
		vi.advanceTimersByTime(100);
		const shown = new Event("pageshow") as PageTransitionEvent;
		Object.defineProperty(shown, "persisted", { value: true });
		window.dispatchEvent(shown);
		// A first load's own `pageshow` is no restore.
		window.dispatchEvent(new Event("pageshow"));
		expect(reported.sent.map(({ body }) => new URL(String(body.u)).pathname)).toEqual([
			"/start",
			"/next",
			"/start",
			"/start",
		]);
	});

	it("waits for a prerendered page to be shown", () => {
		const reported = beacons();
		restore = reported.restore;
		Object.defineProperty(document, "prerendering", { configurable: true, value: true });
		try {
			stop = pageviewBeacon();
			expect(reported.sent).toHaveLength(0);
			document.dispatchEvent(new Event("prerenderingchange"));
			expect(reported.sent).toHaveLength(1);
		} finally {
			Object.defineProperty(document, "prerendering", { configurable: true, value: false });
		}
	});

	it("goes by fetch, with no cookies, where a beacon is refused", () => {
		Object.defineProperty(navigator, "sendBeacon", { configurable: true, value: () => false });
		const fetched = vi.fn(async () => new Response(null, { status: 204 }));
		vi.stubGlobal("fetch", fetched);
		try {
			stop = pageviewBeacon();
			expect(fetched).toHaveBeenCalledWith(
				"/_p/v",
				expect.objectContaining({ method: "POST", keepalive: true, credentials: "omit" }),
			);
		} finally {
			vi.unstubAllGlobals();
			Object.defineProperty(navigator, "sendBeacon", { configurable: true, value: undefined });
		}
	});

	it("reports nothing from a browser driven by automation", () => {
		const reported = beacons();
		restore = reported.restore;
		Object.defineProperty(navigator, "webdriver", { configurable: true, value: true });
		try {
			stop = pageviewBeacon();
			history.pushState(null, "", "/elsewhere");
			expect(reported.sent).toHaveLength(0);
		} finally {
			Object.defineProperty(navigator, "webdriver", { configurable: true, value: false });
		}
	});

	it("as a script tag, reports beside itself, with its tag's token", async () => {
		const reported = beacons();
		restore = reported.restore;
		const tag = document.createElement("script");
		tag.src = "https://shop.example/_p/beacon.js?v=1";
		tag.dataset.token = "phc_tagged";
		Object.defineProperty(document, "currentScript", { configurable: true, value: tag });
		const push = history.pushState;
		const replace = history.replaceState;
		try {
			vi.resetModules();
			await import("../src/beacon-tag.ts");
			expect(reported.sent).toEqual([
				{
					path: "https://shop.example/_p/v",
					body: expect.objectContaining({ k: "phc_tagged", u: `${location.origin}/start` }),
				},
			]);
		} finally {
			Object.defineProperty(document, "currentScript", { configurable: true, value: null });
			// The tag's beacon runs for good: history put back as it was for the tests after.
			history.pushState = push;
			history.replaceState = replace;
		}
	});

	it("as a script tag with no token, reports to the site's own server, naming no project", async () => {
		const reported = beacons();
		restore = reported.restore;
		const tag = document.createElement("script");
		tag.src = `${location.origin}/stats/beacon.js`;
		Object.defineProperty(document, "currentScript", { configurable: true, value: tag });
		const push = history.pushState;
		const replace = history.replaceState;
		try {
			vi.resetModules();
			await import("../src/beacon-tag.ts");
			expect(reported.sent).toHaveLength(1);
			expect(reported.sent[0]?.path).toBe(`${location.origin}/stats/v`);
			expect(reported.sent[0]?.body).not.toHaveProperty("k");
		} finally {
			Object.defineProperty(document, "currentScript", { configurable: true, value: null });
			// The tag's beacon runs for good: history put back as it was for the tests after.
			history.pushState = push;
			history.replaceState = replace;
		}
	});

	it("puts history back as it found it once stopped", () => {
		const push = history.pushState;
		const replace = history.replaceState;
		const reported = beacons();
		restore = reported.restore;
		const end = pageviewBeacon();
		expect(history.pushState).not.toBe(push);
		end();
		expect(history.pushState).toBe(push);
		expect(history.replaceState).toBe(replace);
	});
});
