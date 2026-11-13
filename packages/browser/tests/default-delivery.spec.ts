// @vitest-environment jsdom
/*
 * The default client's delivery (`@plovent/browser`, src/index.ts): part of
 * the client, attached as it starts, so that no import stands between an
 * event and the network (automatic-analytics.ts says why).
 *
 * Each test hides the page in the same turn an event is captured, or
 * released from waiting to hear whether consent is required, with no turn of
 * the event loop between in which a load could finish: what goes then goes
 * by what is already there, by keepalive. Loaded on the first event, as
 * upstream loads it, none of it was sent.
 */

import type { CaptureV1Event } from "../src/capture-v1.ts";
import { createPostHog } from "../src/index.ts";
import type { BrowserFetch, PostHog, PostHogOptions, RemoteConfig } from "../src/types.ts";

const HOST = "https://ingest.example.com";
const TOKEN = "ph_delivery";
const USER_AGENT =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";
const COOKIELESS = "$posthog_cookieless";

const clearDevice = (): void => {
	for (const cookie of document.cookie.split(";")) {
		const name = cookie.split("=")[0]?.trim();
		if (name) document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
	}
	localStorage.clear();
	sessionStorage.clear();
};

/** What the page keeps on the device: its cookies, and its storage keys. */
const kept = () => ({
	cookies: document.cookie
		.split(";")
		.map((cookie) => cookie.split("=")[0]?.trim() ?? "")
		.filter(Boolean),
	local: Object.keys(localStorage),
	session: Object.keys(sessionStorage),
});
const NOTHING = { cookies: [], local: [], session: [] };

/** A batch as the deployment got it: whether by keepalive, and its events. */
interface Batch {
	keepalive: boolean;
	events: CaptureV1Event[];
}

const clients: PostHog[] = [];

/**
 * The default client, and the batches a deployment gets from it. Remote
 * config is `config`, or is awaited where it is a promise: one that never
 * settles is a deployment that has not answered.
 */
async function setup(
	options: Partial<PostHogOptions> = {},
	config: RemoteConfig | Promise<RemoteConfig> = { supportedCompression: [] },
) {
	const batches: Batch[] = [];
	const fetch: BrowserFetch = async (input, init = {}) => {
		const url = new URL(String(input));
		if (url.pathname === "/i/v1/analytics/events") {
			batches.push({
				keepalive: init.keepalive === true,
				events: (JSON.parse(String(init.body)) as { batch: CaptureV1Event[] }).batch,
			});
		}
		return Response.json(url.pathname.startsWith("/array/") ? await config : {});
	};
	const posthog = await createPostHog({
		projectToken: TOKEN,
		apiHost: HOST,
		navigator: { userAgent: USER_AGENT },
		fetch,
		capturePageview: false,
		web: false,
		...options,
	});
	clients.push(posthog);
	const names = () => batches.map(({ events }) => events.map(({ event }) => event));
	return { posthog, batches, names };
}

const hidePage = (): void => {
	window.dispatchEvent(new Event("pagehide"));
};

describe("the default client's delivery", () => {
	beforeEach(() => {
		clearDevice();
		Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
	});

	afterEach(async () => {
		await Promise.all(clients.splice(0).map((client) => client.shutdown(0)));
		vi.restoreAllMocks();
		clearDevice();
	});

	it.each([
		["by default", undefined],
		['with upstream\'s `load: "lazy"`, which chooses nothing', { load: "lazy" as const }],
		['with upstream\'s `load: "eager"`', { load: "eager" as const }],
	])(
		"sends an event captured as the page is hidden, by keepalive, with nothing to load first: %s",
		async (_name, analytics) => {
			const { posthog, batches, names } = await setup(analytics ? { analytics } : {});
			posthog.capture("bounce");
			// Not yet: twenty events, or three seconds.
			expect(batches).toEqual([]);
			hidePage();
			expect(names()).toEqual([["bounce"]]);
			expect(batches[0]?.keepalive).toBe(true);
		},
	);

	it("hears of the page hiding after every extension has: its view and its leaving go together", async () => {
		// The web context captures `$pageleave` as the page hides; the delivery's listener, set
		// after it, sends what is left with that among it.
		const { batches, names } = await setup({ capturePageview: true, web: {} });
		expect(batches).toEqual([]);
		hidePage();
		expect(names()).toEqual([["$pageview", "$pageleave"]]);
		expect(batches[0]?.keepalive).toBe(true);
	});

	it("is there before the first event, the page's listeners for going offline and hiding with it", async () => {
		const listening = vi.spyOn(globalThis, "addEventListener");
		await setup();
		expect(listening.mock.calls.map(([event]) => event)).toEqual(
			expect.arrayContaining(["online", "offline", "pagehide"]),
		);
	});

	describe('waiting to hear whether consent is required (`consent: "auto"`)', () => {
		const never = new Promise<RemoteConfig>(() => {});

		it("sends what it held as the page hides before the deployment answers, cookieless and by keepalive", async () => {
			const { posthog, batches } = await setup({ consent: "auto" }, never);
			posthog.capture("bounce");
			expect(posthog.getConsent()).toMatchObject({ mode: "waiting" });
			expect(batches).toEqual([]);
			hidePage();
			expect(batches).toHaveLength(1);
			expect(batches[0]?.keepalive).toBe(true);
			expect(batches[0]?.events).toMatchObject([
				{ event: "bounce", distinct_id: COOKIELESS, options: { cookieless_mode: true } },
			]);
			// As a visitor who has not been asked is counted: nothing kept, nothing read of the device.
			expect(batches[0]?.events[0]?.properties).not.toHaveProperty("$device_id");
			expect(batches[0]?.events[0]?.properties).not.toHaveProperty("$timezone");
			expect(kept()).toEqual(NOTHING);
		});

		it("sends the page's own view and its leaving that way, of a visit that ends first", async () => {
			const { posthog, batches, names } = await setup(
				{ consent: "auto", capturePageview: true, web: {} },
				never,
			);
			expect(posthog.getConsent()).toMatchObject({ mode: "waiting" });
			hidePage();
			expect(names()).toEqual([["$pageview", "$pageleave"]]);
			expect(batches[0]?.keepalive).toBe(true);
			for (const event of batches[0]?.events ?? []) {
				expect(event.distinct_id).toBe(COOKIELESS);
			}
			expect(kept()).toEqual(NOTHING);
		});

		it("keeps what it sent as it was where the deployment answers late: the same id, cookieless still", async () => {
			let answer!: (config: RemoteConfig) => void;
			const late = new Promise<RemoteConfig>((resolve) => {
				answer = resolve;
			});
			const { posthog, batches } = await setup({ consent: "auto" }, late);
			posthog.capture("bounce");
			hidePage();
			const [sent] = batches[0]?.events ?? [];
			expect(sent).toMatchObject({ event: "bounce", distinct_id: COOKIELESS });
			// The page was kept (the back-forward cache), and the deployment says no one need be asked.
			answer({ supportedCompression: [], consent: { required: false, country: "US" } });
			await posthog.getRemoteConfig();
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(posthog.getConsent()).toMatchObject({ mode: "full", required: false });
			posthog.capture("later");
			await posthog.flush();
			const all = batches.flatMap(({ events }) => events);
			// Teardown gives nothing up, so the queue sends it once more, as it was: one event to the
			// deployment, which keeps one of an id.
			for (const copy of all.filter(({ event }) => event === "bounce")) {
				expect(copy).toMatchObject({ uuid: sent?.uuid, distinct_id: COOKIELESS });
			}
			expect(all.find(({ event }) => event === "later")?.distinct_id).not.toBe(COOKIELESS);
		});

		it("sends a visitor's with Global Privacy Control as the rule not yet heard has it sent: cookieless, the deployment's to drop", async () => {
			// Held until the deployment says what the signal means; a page hidden first counts it,
			// and the deployment, which reads the signal off the request, keeps nothing of it where
			// the project refuses it (`cookieless_privacy_signal`, API.md §5.46).
			const { posthog, batches } = await setup(
				{ consent: "auto", navigator: { userAgent: USER_AGENT, globalPrivacyControl: true } },
				never,
			);
			posthog.capture("bounce");
			expect(batches).toEqual([]);
			hidePage();
			expect(batches[0]?.events).toMatchObject([{ event: "bounce", distinct_id: COOKIELESS }]);
			expect(kept()).toEqual(NOTHING);
		});

		it("sends nothing of a visitor who said no, held or not", async () => {
			const { posthog, batches } = await setup({ consent: "auto" }, never);
			posthog.capture("held");
			posthog.optOut();
			posthog.capture("after_no");
			hidePage();
			expect(batches).toEqual([]);
			expect(posthog.getConsent()).toMatchObject({ choice: "denied", mode: "off" });
		});
	});
});
