/**
 * A page's views as its beacon reports them, for a site with no server of
 * its own that records them (API.md §5.46): `/posthog/v`, through the
 * router into the sink, cookieless with the real `CookielessDO`, for the
 * project the beacon names; and the beacon's script for a page's own tag,
 * `/posthog/beacon.js`.
 */

import { MemorySink, NoopMeter, StaticTenantResolver } from "@plovent/adapters";
import { beaconScript } from "@plovent/browser/beacon-script";
import { forgetKeptSalts, objectCookielessStore } from "@plovent/cookieless";
import type { IngestDeps, PersonRef } from "@plovent/ingest";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { handleRequest } from "../src/router.ts";

const TOKEN = "phc_beacon_test";
const DEPLOYMENT = "https://ingest.example.test/posthog";
const SITE = "https://www.shop.example";
const UA =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";
const ADDRESS = "203.0.113.42";

let projects = 0;
beforeEach(() => forgetKeptSalts());

/** A deployment counting cookieless visitors, its events in memory. */
function deployment() {
	const sink = new MemorySink();
	const project = `beacon-${++projects}-${Math.floor(Math.random() * 1e9)}`;
	const deps: IngestDeps = {
		tenants: new StaticTenantResolver(TOKEN, project),
		people: {
			touches: 0,
			process: async (_p, distinctId, steps) => ({
				results: steps.map((): PersonRef => ({
					person_id: `person-${distinctId}`,
					properties: {},
					created_at: 0,
				})),
				cached: true,
			}),
			lookup: async () => null,
		},
		sink,
		meter: new NoopMeter(),
		clock: { now: () => Date.now() },
		// Where Cloudflare placed the visitor's request.
		geo: { country: "FR", region: "Île-de-France", city: "Paris" },
	};
	const call = (request: Request) =>
		handleRequest(request, {
			deps,
			cookieless: {
				store: objectCookielessStore(env.COOKIELESS),
				mode: async () => 2,
				timezone: () => "UTC",
			},
			// A visitor's request, read for bots by the project's filter, as the deployment's are.
			bots: { visitor: true },
		});
	return { call, sink };
}

/** A page's beacon, as the browser sends it: text, from the visitor, the page's origin on it. */
function beacon(
	body: Record<string, unknown> | string,
	headers: Record<string, string | null> = {},
): Request {
	const sent: Record<string, string> = {
		"content-type": "text/plain;charset=UTF-8",
		"cf-connecting-ip": ADDRESS,
		"user-agent": UA,
		"accept-language": "fr-FR,fr;q=0.9",
		origin: SITE,
	};
	for (const [name, value] of Object.entries(headers)) {
		if (value === null) delete sent[name];
		else sent[name] = value;
	}
	return new Request(`${DEPLOYMENT}/v`, {
		method: "POST",
		body: typeof body === "string" ? body : JSON.stringify(body),
		headers: sent,
	});
}

const view = (extra: Record<string, unknown> = {}) => ({
	k: TOKEN,
	u: `${SITE}/pricing?utm_source=launch`,
	r: "https://news.example.org/item",
	t: "Pricing",
	z: "Europe/Paris",
	s: [1440, 900],
	v: [1280, 720],
	...extra,
});

describe("a page's views, as its beacon reports them to the deployment", () => {
	it("takes each as a cookieless page view, for the project the beacon names", async () => {
		const { call, sink } = deployment();
		const answered = await call(beacon(view()));
		expect(answered.status).toBe(200);
		expect(answered.headers.get("access-control-allow-origin")).toBe(SITE);
		const [stored] = sink.events;
		expect(sink.events).toHaveLength(1);
		expect(stored?.event).toBe("$pageview");
		expect(stored?.distinct_id).toMatch(/^cookieless_/u);
		expect(stored?.session_id).toBeTruthy();
		// The web's properties in columns of their own, as ingest keeps them; the rest as JSON.
		expect(stored).toMatchObject({
			lib: "plovent-beacon",
			url: `${SITE}/pricing?utm_source=launch`,
			host: "www.shop.example",
			pathname: "/pricing",
			referrer: "https://news.example.org/item",
			referring_domain: "news.example.org",
			utm_source: "launch",
			browser: "Chrome",
			os: "Mac OS X",
			// Counted without cookies, so placed in its country alone.
			country: "FR",
			region: null,
			city: null,
		});
		const properties = JSON.parse(stored?.properties ?? "{}") as Record<string, unknown>;
		expect(properties).toMatchObject({
			$cookieless_mode: true,
			title: "Pricing",
			$timezone: "Europe/Paris",
			$browser_language: "fr-FR",
			$screen_width: 1440,
			$viewport_height: 720,
		});
		// The address and user agent hashed, never kept.
		expect(JSON.stringify(stored)).not.toContain(ADDRESS);
	});

	it("is the same visitor and session from page to page, and as posthog-js's cookieless events", async () => {
		const { call, sink } = deployment();
		await call(beacon(view()));
		await call(beacon(view({ u: `${SITE}/docs`, r: `${SITE}/pricing` })));
		await call(
			new Request(`${DEPLOYMENT}/e/`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"cf-connecting-ip": ADDRESS,
					"user-agent": UA,
					origin: SITE,
				},
				body: JSON.stringify({
					api_key: TOKEN,
					batch: [
						{
							event: "signed_up",
							properties: {
								distinct_id: "$posthog_cookieless",
								$cookieless_mode: true,
								$host: "www.shop.example",
								$raw_user_agent: UA,
							},
						},
					],
				}),
			}),
		);
		const [first, second, signedUp] = sink.events;
		expect(sink.events).toHaveLength(3);
		expect(second?.distinct_id).toBe(first?.distinct_id);
		expect(signedUp?.distinct_id).toBe(first?.distinct_id);
		expect(second?.session_id).toBe(first?.session_id);
		expect(signedUp?.session_id).toBe(first?.session_id);
	});

	it("takes a page of the site's other host, www. or not, and one sent with no origin", async () => {
		const { call, sink } = deployment();
		expect((await call(beacon(view(), { origin: "https://shop.example" }))).status).toBe(200);
		expect((await call(beacon(view(), { origin: null }))).status).toBe(200);
		expect(sink.events).toHaveLength(2);
	});

	it("refuses what is no beacon, one too long, one naming no project, and another site's", async () => {
		const { call, sink } = deployment();
		const refused = [
			beacon("not json"),
			beacon({ ...view(), u: "javascript:alert(1)" }),
			beacon({ ...view(), t: "x".repeat(20_000) }),
			beacon({ ...view(), k: undefined }),
			beacon(view(), { origin: "https://elsewhere.example" }),
		];
		for (const request of refused) expect((await call(request)).status).toBe(400);
		expect((await call(new Request(`${DEPLOYMENT}/v`))).status).toBe(405);
		expect(sink.events).toHaveLength(0);
	});

	it("refuses a project that isn't the deployment's, as any batch naming it", async () => {
		const { call, sink } = deployment();
		const answered = await call(beacon(view({ k: "phc_someone_else" })));
		expect(answered.status).toBe(401);
		expect(sink.events).toHaveLength(0);
	});

	it("marks a view from a bot, as the project's bot filter does any of its events", async () => {
		const { call, sink } = deployment();
		const answered = await call(
			beacon(view(), {
				"user-agent": "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
			}),
		);
		expect(answered.status).toBe(200);
		expect(sink.events.map((event) => event.event)).toEqual(["$bot_pageview"]);
	});
});

describe("the beacon's script, for a page's own tag", () => {
	it("is served as a script, cached for a day", async () => {
		const { call } = deployment();
		const answered = await call(new Request(`${DEPLOYMENT}/beacon.js`));
		expect(answered.status).toBe(200);
		expect(answered.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
		expect(answered.headers.get("cache-control")).toBe("public, max-age=86400");
		const text = await answered.text();
		expect(text).toBe(beaconScript);
		expect(text).toContain("currentScript");
		const head = await call(new Request(`${DEPLOYMENT}/beacon.js`, { method: "HEAD" }));
		expect(head.status).toBe(200);
		expect(await head.text()).toBe("");
		expect(
			(await call(new Request(`${DEPLOYMENT}/beacon.js`, { method: "POST", body: "x" }))).status,
		).toBe(405);
	});
});
