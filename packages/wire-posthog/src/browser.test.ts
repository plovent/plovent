import { describe, expect, it } from "vitest";
import { cutUserAgent, withBrowserNamed } from "./browser.ts";

const CHROME_MAC =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const ANDROID_DESKTOP_MODE =
	"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36";

const sent = (properties: Record<string, unknown>) => ({
	event: "$pageview",
	uuid: "0195f3c9-7d1e-7000-8000-000000000001",
	properties,
});

describe("an event's browser, system and device, named where its client left them", () => {
	it("names them from the user agent, as the page would have, and keeps no hints", () => {
		const named = withBrowserNamed(
			sent({ $raw_user_agent: CHROME_MAC, $browser_hints: { vendor: "Google Inc." }, kept: 1 }),
		);
		expect(named.properties).toEqual({
			$raw_user_agent: CHROME_MAC,
			kept: 1,
			$browser: "Chrome",
			$browser_version: 120,
			$os: "Mac OS X",
			$os_version: "10.15.7",
			$device_type: "Desktop",
		});
		expect(named.uuid).toBe("0195f3c9-7d1e-7000-8000-000000000001");
	});

	it("reads what only the page could tell: Brave, and an Android tablet asking for desktop sites", () => {
		expect(
			withBrowserNamed(sent({ $raw_user_agent: CHROME_MAC, $browser_hints: { brave: true } }))
				.properties,
		).toMatchObject({ $browser: "Brave" });
		const tablet = withBrowserNamed(
			sent({
				$raw_user_agent: ANDROID_DESKTOP_MODE,
				$browser_hints: { platform: "Android", touch: 5, dpr: 1 },
				$screen_width: 1280,
				$screen_height: 800,
			}),
		);
		expect(tablet.properties?.$device_type).toBe("Tablet");
		const phone = withBrowserNamed(
			sent({
				$raw_user_agent: ANDROID_DESKTOP_MODE,
				$browser_hints: { platform: "Android", touch: 5, dpr: 2 },
				$screen_width: 1200,
				$screen_height: 800,
			}),
		);
		expect(phone.properties?.$device_type).toBe("Mobile");
		// Without the page's word, a desktop.
		expect(
			withBrowserNamed(sent({ $raw_user_agent: ANDROID_DESKTOP_MODE })).properties?.$device_type,
		).toBe("Desktop");
	});

	it("takes a hint of the wrong kind as none", () => {
		const named = withBrowserNamed(
			sent({
				$raw_user_agent: ANDROID_DESKTOP_MODE,
				$browser_hints: { brave: "yes", platform: 7, touch: "5", dpr: -1 },
				$screen_width: "1280",
			}),
		);
		expect(named.properties).toMatchObject({ $browser: "Chrome", $device_type: "Desktop" });
		expect(
			withBrowserNamed(sent({ $raw_user_agent: CHROME_MAC, $browser_hints: "x" })).properties,
		).toMatchObject({ $browser: "Chrome" });
	});

	it("keeps what an event names of itself, as posthog-js's do, and drops only the hints", () => {
		const posthogJs = sent({ $raw_user_agent: CHROME_MAC, $browser: "Safari", $os: "iOS" });
		expect(withBrowserNamed(posthogJs)).toBe(posthogJs);
		expect(
			withBrowserNamed(
				sent({ $raw_user_agent: CHROME_MAC, $browser: "Safari", $browser_hints: {} }),
			).properties,
		).toEqual({ $raw_user_agent: CHROME_MAC, $browser: "Safari" });
	});

	it("leaves an event with no user agent alone, as a server's", () => {
		const server = sent({ plan: "pro" });
		expect(withBrowserNamed(server)).toBe(server);
		const empty = sent({ $raw_user_agent: "" });
		expect(withBrowserNamed(empty)).toBe(empty);
		const none = { event: "e" };
		expect(withBrowserNamed(none)).toBe(none);
	});
});

describe("a user agent longer than a client sends one", () => {
	it("is cut as posthog-js cuts one, and one a client sent is whole", () => {
		expect(cutUserAgent(CHROME_MAC)).toBe(CHROME_MAC);
		expect(cutUserAgent("x".repeat(1_000))).toBe("x".repeat(1_000));
		expect(cutUserAgent("x".repeat(1_001))).toBe(`${"x".repeat(997)}...`);
		// What a client cut is what the deployment makes of the whole.
		const long = `${CHROME_MAC} ${"x".repeat(2_000)}`;
		const sentCut = `${long.substring(0, 997)}...`;
		expect(cutUserAgent(long)).toBe(sentCut);
		expect(cutUserAgent(sentCut)).toBe(sentCut);
	});

	// Each repeats a name one of the parser's patterns starts again from: read
	// whole, a quarter of a million characters took seconds, a megabyte over a minute.
	it.each([
		["iPad", "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "],
		["watch", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 "],
		["kfa)", "Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36 Chrome/120.0.0.0 "],
	])(
		"is named from its cut, in no time: %s a quarter of a million characters over",
		(name, start) => {
			const long = start + name.repeat(Math.ceil(250_000 / name.length));
			const started = performance.now();
			const named = withBrowserNamed(sent({ $raw_user_agent: long }));
			expect(performance.now() - started).toBeLessThan(500);
			// The names its cut gives, and the event's own user agent as it came.
			expect(named.properties).toEqual({
				...withBrowserNamed(sent({ $raw_user_agent: cutUserAgent(long) })).properties,
				$raw_user_agent: long,
			});
			expect(named.properties?.$os).toBeDefined();
		},
	);
});
