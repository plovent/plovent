// @vitest-environment jsdom
/*
 * The count cookie (API.md §5.46, `consent.count`): where the deployment
 * says a visitor not yet asked is counted by it, the client keeps a random
 * id in a session cookie, sends it with each cookieless event and `/flags`
 * request, sends it once more with the request that carries the visit at a
 * yes, and forgets it at an answer. Nothing is read of the device before a
 * yes where consent is asked. Elsewhere, and for a visitor kept on the
 * device, there is none.
 */

import { analytics as createAnalytics } from "../src/analytics.ts";
import { countCookie, countCookieName, readCountCookie } from "../src/cookie/count.ts";
import { createPostHog } from "../src/core.ts";
import { FeatureFlagsExtension, flags } from "../src/flags/index.ts";
import type { BrowserFetch, PostHog } from "../src/types.ts";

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
	more: { cookielessMode?: "always" } = {},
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

	it("is one id from the first request: the first /flags and the events before remote config send the id the cookie then keeps", async () => {
		for (const consent of ["required", "auto"] as const) {
			let hear = (): void => {};
			const heard = new Promise<void>((resolve) => {
				hear = resolve;
			});
			const { posthog, seen } = await setup(consent, "cookie", heard);
			posthog.capture("early");
			await settle();
			// Before the deployment has said how the visitor is counted: an id in memory, nothing kept.
			const first = seen.flags[0]?.count_id;
			expect(first, consent).toMatch(/^[A-Za-z0-9_-]{22}$/u);
			expect(countOf(), consent).toBeUndefined();
			expect(localStorage.length + sessionStorage.length, consent).toBe(0);
			if (consent === "required") {
				// Sent at once, cookieless, with the same id.
				const early = seen.events.find((event) => event.event === "early");
				expect(propertiesOf(early).$count_id).toBe(first);
			}
			hear();
			await settle();
			// Counted by the cookie: it keeps that same id, which every send carries from then on.
			expect(countOf(), consent).toBe(first);
			posthog.capture("later");
			await settle();
			for (const name of ["early", "later"]) {
				const event = seen.events.find((sent) => sent.event === name);
				expect(propertiesOf(event).$count_id, `${consent} ${name}`).toBe(first);
			}
			await posthog.getExtension(FeatureFlagsExtension)?.reloadFeatureFlags();
			for (const body of seen.flags) expect(body.count_id, consent).toBe(first);
			await posthog.shutdown(0);
			clearDevice();
		}
	});

	it("gives way to a count cookie the site's server set on the first page, before anything is sent", async () => {
		const server = "c2VydmVyLXNldC1jb3VudC1pZA";
		document.cookie = countCookie(TOKEN, server, false);
		let hear = (): void => {};
		const heard = new Promise<void>((resolve) => {
			hear = resolve;
		});
		const { posthog, seen } = await setup("required", "cookie", heard);
		posthog.capture("early");
		await settle();
		expect(seen.flags[0]?.count_id).toBe(server);
		hear();
		await settle();
		expect(countOf()).toBe(server);
		for (const event of seen.events) expect(propertiesOf(event).$count_id).toBe(server);
	});

	it("drops the id held in memory where the deployment counts the visitor otherwise, nothing stored", async () => {
		for (const count of ["pages", "hash", "none"]) {
			let hear = (): void => {};
			const heard = new Promise<void>((resolve) => {
				hear = resolve;
			});
			const { posthog, seen } = await setup("required", count, heard);
			await settle();
			// Sent before the word, which the deployment reads only where it counts by the cookie.
			expect(seen.flags[0]?.count_id, count).toMatch(/^[A-Za-z0-9_-]{22}$/u);
			hear();
			await settle();
			const before = { flags: seen.flags.length, events: seen.events.length };
			posthog.capture("viewed");
			await settle();
			await posthog.getExtension(FeatureFlagsExtension)?.reloadFeatureFlags();
			expect(countOf(), count).toBeUndefined();
			expect(document.cookie, count).not.toContain(countCookieName(TOKEN));
			expect(localStorage.length + sessionStorage.length, count).toBe(0);
			for (const event of seen.events.slice(before.events)) {
				expect(propertiesOf(event), count).not.toHaveProperty("$count_id");
			}
			expect(seen.flags.length).toBeGreaterThan(before.flags);
			for (const body of seen.flags.slice(before.flags)) {
				expect(body, count).not.toHaveProperty("count_id");
			}
			await posthog.shutdown(0);
			clearDevice();
		}
	});

	it("holds no id for a site that keeps nothing at all, nor for a visitor kept on the device", async () => {
		for (const [consent, more] of [
			["required", { cookielessMode: "always" }],
			["none", {}],
		] as const) {
			let hear = (): void => {};
			const heard = new Promise<void>((resolve) => {
				hear = resolve;
			});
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

	it("carries the id held in memory with the visit at a yes before the deployment said how it counts", async () => {
		let hear = (): void => {};
		const heard = new Promise<void>((resolve) => {
			hear = resolve;
		});
		const { posthog, seen } = await setup("required", "cookie", heard);
		await settle();
		const first = seen.flags[0]?.count_id;
		expect(first).toMatch(/^[A-Za-z0-9_-]{22}$/u);
		posthog.optIn({ captureEventName: false });
		await settle();
		const carrying = seen.flags.find((body) => body.cookieless_carry === true);
		expect(carrying?.count_id).toBe(first);
		hear();
		await settle();
		expect(countOf()).toBeUndefined();
		await posthog.getExtension(FeatureFlagsExtension)?.reloadFeatureFlags();
		expect(seen.flags.at(-1)).not.toHaveProperty("count_id");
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
