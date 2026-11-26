// @vitest-environment jsdom
/*
 * The count cookie (API.md §5.46, `consent.count`): where the deployment
 * says a visitor not yet asked is counted by it, the client keeps a random
 * id in a session cookie, sends it with each cookieless event and `/flags`
 * request, sends it once more with the request that carries the visit at a
 * yes, and forgets it at an answer. Nothing is read of the device before a
 * yes where consent is asked. Elsewhere, and for a visitor kept on the
 * device, there is none.
 *
 * Nothing that links the visitor leaves the page before the deployment has
 * said so: no id is drawn or sent before its word, and the first events and
 * the first `/flags` request wait for it, about three seconds at most, or
 * until the page is hidden or left, then go without one. None is lost.
 */

import { analytics as createAnalytics } from "../src/analytics.ts";
import { countCookie, countCookieName, readCountCookie } from "../src/cookie/count.ts";
import { createPostHog } from "../src/core.ts";
import { FeatureFlagsExtension, flags } from "../src/flags/index.ts";
import { WORD_WAIT_MS } from "../src/posthog.ts";
import type { BrowserFetch, CorePostHogOptions, PostHog } from "../src/types.ts";

const HOST = "https://ingest.example.com";
const TOKEN = "ph_count";
const SEALED = "c2.sealed-visit";

interface Seen {
	flags: Record<string, unknown>[];
	events: Record<string, unknown>[];
}

/** A deployment that counts this visitor as `count` says, and seals any carry; its config once `heard` resolves. */
const deployment =
	(seen: Seen, count: string, heard?: Promise<void>): BrowserFetch =>
	async (input, init = {}) => {
		const url = new URL(String(input));
		const text = typeof init.body === "string" ? init.body : "";
		if (url.pathname.startsWith("/array/")) {
			await heard;
			return Response.json({
				supportedCompression: [],
				consent: { required: true, country: "GB", count },
			});
		}
		if (url.pathname.startsWith("/flags")) {
			const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
			seen.flags.push(body);
			return Response.json({
				flags: {},
				errorsWhileComputingFlags: false,
				...(body.cookieless_carry === true ? { cookielessCarry: SEALED } : {}),
			});
		}
		if (text) {
			const parsed = JSON.parse(text) as unknown;
			const batch = Array.isArray(parsed)
				? parsed
				: ((parsed as { batch?: unknown[] }).batch ?? [parsed]);
			for (const event of batch) seen.events.push(event as Record<string, unknown>);
		}
		return Response.json({});
	};

const clients: PostHog[] = [];

async function setup(
	consent: "required" | "none" | "auto",
	count = "cookie",
	heard?: Promise<void>,
	more: Partial<CorePostHogOptions> = {},
) {
	const seen: Seen = { flags: [], events: [] };
	const posthog = await createPostHog({
		projectToken: TOKEN,
		apiHost: HOST,
		navigator: { userAgent: "Mozilla/5.0 Chrome/141.0.0.0", language: "en-GB" } as never,
		fetch: deployment(seen, count, heard),
		...more,
		extensions: [createAnalytics({ flushAt: 1, flushInterval: 0 }), flags()],
		capturePageview: false,
		consent,
	});
	clients.push(posthog);
	return { posthog, seen };
}

const settle = async () => {
	for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 10));
};

/** A word that comes when `hear` is called. */
const word = () => {
	let hear = (): void => {};
	const heard = new Promise<void>((resolve) => {
		hear = resolve;
	});
	return { heard, hear };
};

const countOf = () => readCountCookie(document.cookie, TOKEN);
const propertiesOf = (event: Record<string, unknown> | undefined) =>
	(event?.properties ?? {}) as Record<string, unknown>;

const clearDevice = (): void => {
	for (const cookie of document.cookie.split(";")) {
		const name = cookie.split("=")[0]?.trim();
		if (name) document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
	}
	localStorage.clear();
	sessionStorage.clear();
};

describe("the count cookie", () => {
	beforeEach(clearDevice);
	afterEach(async () => {
		await Promise.all(clients.splice(0).map((client) => client.shutdown(0)));
		clearDevice();
	});

	it("is kept where the deployment counts the visitor by it, and its id sent with each event and /flags request", async () => {
		const { posthog, seen } = await setup("auto");
		await settle();
		posthog.capture("viewed");
		await settle();
		const id = countOf();
		expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/u);
		const viewed = seen.events.find((event) => event.event === "viewed");
		expect((viewed?.options as { cookieless_mode?: unknown } | undefined)?.cookieless_mode).toBe(
			true,
		);
		expect(propertiesOf(viewed).$count_id).toBe(id);
		await posthog.getExtension(FeatureFlagsExtension)?.reloadFeatureFlags();
		expect(seen.flags.at(-1)?.count_id).toBe(id);
		// A session cookie: no expiry, the page's host alone.
		expect(countCookie(TOKEN, "abcdefghijklmnopqrstuv", true)).toBe(
			`${countCookieName(TOKEN)}=abcdefghijklmnopqrstuv; Path=/; SameSite=Lax; Secure`,
		);
	});

	it("reads nothing of the device before a yes where consent is asked", async () => {
		const { posthog, seen } = await setup("auto");
		await settle();
		posthog.capture("viewed");
		await settle();
		const viewed = seen.events.find((event) => event.event === "viewed");
		expect(viewed).toBeDefined();
		const properties = propertiesOf(viewed);
		for (const key of [
			"$raw_user_agent",
			"$browser_language",
			"$browser_hints",
			"$screen_width",
			"$timezone",
		]) {
			expect(properties, key).not.toHaveProperty(key);
		}
		expect(properties.$host).toBeDefined();
	});

	it("is forgotten at a no, and its id never sent after it", async () => {
		const { posthog, seen } = await setup("auto");
		await settle();
		posthog.capture("viewed");
		await settle();
		expect(countOf()).toBeDefined();
		const before = seen.flags.length;
		posthog.optOut();
		await settle();
		expect(countOf()).toBeUndefined();
		await posthog.getExtension(FeatureFlagsExtension)?.reloadFeatureFlags();
		for (const body of seen.flags.slice(before)) expect(body).not.toHaveProperty("count_id");
	});

	it("goes with the request that carries the visit at a yes, then is done with", async () => {
		const { posthog, seen } = await setup("auto");
		await settle();
		posthog.capture("viewed");
		await settle();
		const id = countOf();
		posthog.optIn({ captureEventName: false });
		await settle();
		expect(countOf()).toBeUndefined();
		const carrying = seen.flags.find((body) => body.cookieless_carry === true);
		expect(carrying?.count_id).toBe(id);
		await posthog.getExtension(FeatureFlagsExtension)?.reloadFeatureFlags();
		expect(seen.flags.at(-1)).not.toHaveProperty("count_id");
	});

	it("sends nothing before the deployment's word: the first /flags and the events wait for it, then carry the id the cookie keeps", async () => {
		for (const consent of ["required", "auto"] as const) {
			const { heard, hear } = word();
			const { posthog, seen } = await setup(consent, "cookie", heard);
			posthog.capture("early");
			await settle();
			// Before the deployment has said how the visitor is counted: no id, drawn or sent,
			// nothing kept, and nothing that would name the visitor asked or sent.
			expect(seen.flags, consent).toEqual([]);
			expect(seen.events, consent).toEqual([]);
			expect(countOf(), consent).toBeUndefined();
			expect(localStorage.length + sessionStorage.length, consent).toBe(0);
			hear();
			await settle();
			// Counted by the cookie: its id goes with what waited, and with every send after.
			const id = countOf();
			expect(id, consent).toMatch(/^[A-Za-z0-9_-]{22}$/u);
			expect(seen.flags, consent).toHaveLength(1);
			posthog.capture("later");
			await settle();
			for (const name of ["early", "later"]) {
				const event = seen.events.find((sent) => sent.event === name);
				expect(propertiesOf(event).$count_id, `${consent} ${name}`).toBe(id);
			}
			await posthog.getExtension(FeatureFlagsExtension)?.reloadFeatureFlags();
			for (const body of seen.flags) expect(body.count_id, consent).toBe(id);
			await posthog.shutdown(0);
			clearDevice();
		}
	});

	it("keeps what waited as it was asked: when it happened, and in its order", async () => {
		const { heard, hear } = word();
		const { posthog, seen } = await setup("required", "cookie", heard);
		const at = new Date();
		posthog.capture("first", { n: 1 }, { uuid: "0199a3c1-0000-7000-8000-000000000001" });
		void posthog.identify("ada");
		posthog.capture("second");
		await settle();
		await settle();
		expect(seen.events).toEqual([]);
		hear();
		await settle();
		expect(seen.events.map((event) => event.event)).toEqual(["first", "$identify", "second"]);
		const [first, , second] = seen.events;
		expect(first?.uuid).toBe("0199a3c1-0000-7000-8000-000000000001");
		expect(Math.abs(Date.parse(String(first?.timestamp)) - at.getTime())).toBeLessThan(50);
		// Asked before the identify, sent as who they were then.
		expect(first?.distinct_id).toBe("$posthog_cookieless");
		expect(second?.distinct_id).toBe("ada");
	});

	it("goes on without the word once its time has run out, the page is hidden or left, or the client is shut down, losing nothing", async () => {
		for (const ending of ["time", "hidden", "pagehide", "shutdown", "many"] as const) {
			vi.useFakeTimers();
			Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
			const { heard, hear } = word();
			const { posthog, seen } = await setup("required", "cookie", heard);
			posthog.capture("early");
			await vi.advanceTimersByTimeAsync(WORD_WAIT_MS - 1);
			expect(seen.events, ending).toEqual([]);
			expect(seen.flags, ending).toEqual([]);
			if (ending === "time") {
				await vi.advanceTimersByTimeAsync(1);
			} else if (ending === "hidden") {
				Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
				document.dispatchEvent(new Event("visibilitychange"));
			} else if (ending === "pagehide") {
				window.dispatchEvent(new Event("pagehide"));
			} else if (ending === "shutdown") {
				void posthog.shutdown(1000);
			} else {
				// More than the client holds: the wait ends, and none of them is dropped.
				for (let i = 0; i < 99; i++) posthog.capture(`held ${i}`);
				expect(seen.events, ending).toEqual([]);
				posthog.capture("one more");
			}
			await vi.advanceTimersByTimeAsync(100);
			// Sent with no id: page by page, as a visitor the deployment cannot place.
			const early = seen.events.find((event) => event.event === "early");
			expect(early, ending).toBeDefined();
			expect(propertiesOf(early), ending).not.toHaveProperty("$count_id");
			expect(early?.distinct_id, ending).toBe("$posthog_cookieless");
			if (ending === "many") {
				expect(seen.events.filter((event) => String(event.event).startsWith("held"))).toHaveLength(
					99,
				);
			}
			if (ending !== "shutdown") {
				expect(seen.flags, ending).toHaveLength(1);
				expect(seen.flags[0], ending).not.toHaveProperty("count_id");
				expect(countOf(), ending).toBeUndefined();
				// The word, come late, is still heard: counted by the cookie from then on.
				hear();
				await vi.advanceTimersByTimeAsync(100);
				posthog.capture("later");
				await vi.advanceTimersByTimeAsync(100);
				const later = seen.events.find((event) => event.event === "later");
				expect(countOf(), ending).toMatch(/^[A-Za-z0-9_-]{22}$/u);
				expect(propertiesOf(later).$count_id, ending).toBe(countOf());
			}
			await posthog.shutdown(0);
			vi.useRealTimers();
			Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
			clearDevice();
		}
	});

	it("waits for no one where the site's server said how the visitor is counted, in the page's bootstrap", async () => {
		const { heard, hear } = word();
		const { posthog, seen } = await setup("auto", "cookie", heard, {
			bootstrap: { consent: { required: true, country: "GB", count: "cookie" } } as never,
		});
		posthog.capture("early");
		await settle();
		const id = countOf();
		expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/u);
		expect(seen.flags[0]?.count_id).toBe(id);
		expect(propertiesOf(seen.events.find((event) => event.event === "early")).$count_id).toBe(id);
		hear();
		await settle();
		expect(countOf()).toBe(id);
		await posthog.shutdown(0);
		clearDevice();

		// A server that says they must be asked, and not how they are counted: the word is waited for.
		const later = word();
		const waiting = await setup("auto", "pages", later.heard, {
			bootstrap: { consent: { required: true, country: "DE" } } as never,
		});
		waiting.posthog.capture("early");
		await settle();
		expect(waiting.seen.flags).toEqual([]);
		expect(waiting.seen.events).toEqual([]);
		later.hear();
		await settle();
		expect(waiting.seen.flags).toHaveLength(1);
		expect(waiting.seen.events.map((event) => event.event)).toEqual(["early"]);
	});

	it("starts at once on a page whose server said how the visitor is counted: with no id where they are counted page by page or by the hash, with the cookie's where by the cookie", async () => {
		// As `@plovent/worker` writes a page's bootstrap where it keeps the local flags feed
		// (`consent.count` beside `required` and `country`); the country is this harness's.
		for (const consent of ["auto", "required"] as const) {
			for (const count of ["pages", "hash", "none", "cookie"] as const) {
				const what = `${consent}, ${count}`;
				const { heard, hear } = word();
				const { posthog, seen } = await setup(consent, count, heard, {
					bootstrap: { consent: { required: true, country: "GB", count } } as never,
				});
				posthog.capture("early");
				posthog.capture("next");
				await settle();
				// Before the deployment's word: `/flags` asked once, and every event sent, in order.
				expect(seen.flags, what).toHaveLength(1);
				expect(
					seen.events.map((event) => event.event),
					what,
				).toEqual(["early", "next"]);
				for (const event of seen.events) {
					expect(
						(event.options as { cookieless_mode?: unknown } | undefined)?.cookieless_mode,
						what,
					).toBe(true);
				}
				const id = countOf();
				if (count === "cookie") {
					// The id drawn as the first of them goes, kept in the cookie, and carried by each.
					expect(id, what).toMatch(/^[A-Za-z0-9_-]{22}$/u);
					expect(seen.flags[0]?.count_id, what).toBe(id);
					for (const event of seen.events) expect(propertiesOf(event).$count_id, what).toBe(id);
				} else {
					// No id made, kept or sent.
					expect(id, what).toBeUndefined();
					expect(seen.flags[0], what).not.toHaveProperty("count_id");
					for (const event of seen.events) {
						expect(propertiesOf(event), what).not.toHaveProperty("$count_id");
					}
				}
				// The deployment's word, saying the same, changes nothing and asks nothing again.
				hear();
				await settle();
				expect(seen.flags, what).toHaveLength(1);
				expect(seen.events, what).toHaveLength(2);
				expect(countOf(), what).toBe(id);
				await posthog.shutdown(0);
				clearDevice();
			}
		}
	});

	it("gives way to a count cookie the site's server set on the first page, before anything is sent", async () => {
		const server = "c2VydmVyLXNldC1jb3VudC1pZA";
		document.cookie = countCookie(TOKEN, server, false);
		const { heard, hear } = word();
		const { posthog, seen } = await setup("required", "cookie", heard);
		posthog.capture("early");
		await settle();
		expect(seen.flags[0]?.count_id).toBe(server);
		hear();
		await settle();
		expect(countOf()).toBe(server);
		for (const event of seen.events) expect(propertiesOf(event).$count_id).toBe(server);
	});

	it("sends no id, ever, where the deployment counts the visitor otherwise, and stores nothing", async () => {
		for (const count of ["pages", "hash", "none"]) {
			const { heard, hear } = word();
			const { posthog, seen } = await setup("required", count, heard);
			posthog.capture("early");
			await settle();
			expect(seen.flags, count).toEqual([]);
			expect(seen.events, count).toEqual([]);
			hear();
			await settle();
			posthog.capture("viewed");
			await settle();
			await posthog.getExtension(FeatureFlagsExtension)?.reloadFeatureFlags();
			expect(countOf(), count).toBeUndefined();
			expect(document.cookie, count).not.toContain(countCookieName(TOKEN));
			expect(localStorage.length + sessionStorage.length, count).toBe(0);
			expect(seen.events.map((event) => event.event)).toEqual(["early", "viewed"]);
			for (const event of seen.events) {
				expect(propertiesOf(event), count).not.toHaveProperty("$count_id");
			}
			expect(seen.flags.length).toBeGreaterThan(0);
			for (const body of seen.flags) expect(body, count).not.toHaveProperty("count_id");
			await posthog.shutdown(0);
			clearDevice();
		}
	});

	it("removes a count cookie the page holds where the deployment says the visitor is counted otherwise", async () => {
		const server = "c2VydmVyLXNldC1jb3VudC1pZA";
		document.cookie = countCookie(TOKEN, server, false);
		const { heard, hear } = word();
		const { posthog, seen } = await setup("required", "pages", heard);
		await settle();
		hear();
		await settle();
		expect(countOf()).toBeUndefined();
		const before = { flags: seen.flags.length, events: seen.events.length };
		posthog.capture("viewed");
		await settle();
		await posthog.getExtension(FeatureFlagsExtension)?.reloadFeatureFlags();
		for (const event of seen.events.slice(before.events)) {
			expect(propertiesOf(event)).not.toHaveProperty("$count_id");
		}
		for (const body of seen.flags.slice(before.flags)) expect(body).not.toHaveProperty("count_id");
	});

	it("holds no id for a site that keeps nothing at all, nor for a visitor kept on the device", async () => {
		for (const [consent, more] of [
			["required", { cookielessMode: "always" }],
			["none", {}],
		] as const) {
			const { heard, hear } = word();
			const { posthog, seen } = await setup(consent, "cookie", heard, more);
			posthog.capture("early");
			await settle();
			hear();
			await settle();
			expect(countOf(), consent).toBeUndefined();
			for (const event of seen.events) expect(propertiesOf(event)).not.toHaveProperty("$count_id");
			for (const body of seen.flags) expect(body).not.toHaveProperty("count_id");
			await posthog.shutdown(0);
			clearDevice();
		}
	});

	it("sends what waited as the cookieless visitor it was asked of, with no id, at an answer before the word", async () => {
		for (const answer of ["yes", "no"] as const) {
			const { heard, hear } = word();
			const { posthog, seen } = await setup("required", "cookie", heard);
			posthog.capture("early");
			await settle();
			expect(seen.events, answer).toEqual([]);
			if (answer === "yes") posthog.optIn({ captureEventName: false });
			else posthog.optOut();
			posthog.capture("after");
			await settle();
			// Captured before the answer: never under the visitor a yes keeps, nor lost to a no.
			const early = seen.events.find((event) => event.event === "early");
			expect(early?.distinct_id, answer).toBe("$posthog_cookieless");
			expect(propertiesOf(early), answer).not.toHaveProperty("$count_id");
			const after = seen.events.find((event) => event.event === "after");
			if (answer === "yes") {
				expect(after?.distinct_id).not.toBe("$posthog_cookieless");
				// No id was sent, so none goes with the visit carried.
				const carrying = seen.flags.find((body) => body.cookieless_carry === true);
				expect(carrying).toBeDefined();
				expect(carrying).not.toHaveProperty("count_id");
			} else {
				expect(after).toBeUndefined();
				expect(seen.flags).toEqual([]);
			}
			hear();
			await settle();
			expect(countOf(), answer).toBeUndefined();
			for (const event of seen.events) {
				expect(propertiesOf(event), answer).not.toHaveProperty("$count_id");
			}
			await posthog.shutdown(0);
			clearDevice();
		}
	});

	it("is not kept where the deployment counts the visitor otherwise, nor for a visitor kept on the device", async () => {
		for (const [consent, count] of [
			["auto", "pages"],
			["auto", "hash"],
			["none", "cookie"],
		] as const) {
			const { posthog, seen } = await setup(consent, count);
			await settle();
			posthog.capture("viewed");
			await settle();
			expect(countOf(), `${consent} ${count}`).toBeUndefined();
			for (const event of seen.events) expect(propertiesOf(event)).not.toHaveProperty("$count_id");
			for (const body of seen.flags) expect(body).not.toHaveProperty("count_id");
			await posthog.shutdown(0);
			clearDevice();
		}
	});
});
