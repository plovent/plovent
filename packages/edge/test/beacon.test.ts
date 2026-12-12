/**
 * A page's views as its beacon reports them, for a site with no server of
 * its own that records them (API.md §5.46): `/posthog/v`, through the
 * router into the sink, cookieless with the real `CookielessDO`, for the
 * project the beacon names; and the beacon's script for a page's own tag,
 * `/posthog/v.js` (and `/posthog/beacon.js`, its former name).
 */

import { MemorySink, NoopMeter, StaticTenantResolver } from "@plovent/adapters";
import { beaconScript } from "@plovent/browser/beacon-script";
import {
	type CookielessPolicy,
	DEFAULT_COOKIELESS_POLICY,
	forgetKeptSalts,
	objectCookielessStore,
} from "@plovent/cookieless";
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

/**
 * A deployment counting cookieless visitors, its events in memory, its
 * visitors placed in `country` (where consent is asked unless `US`), its
 * project's consent settings `policy`.
 */
function deployment(country = "US", policy: Partial<CookielessPolicy> = {}) {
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
		geo: { country, region: null, city: null },
	};
	const call = (request: Request) =>
		handleRequest(request, {
			deps,
			cookieless: {
				store: objectCookielessStore(env.COOKIELESS),
				mode: async () => 2,
				timezone: () => "UTC",
				policy: async () => ({ ...DEFAULT_COOKIELESS_POLICY, ...policy }),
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

describe("a visit before a yes, as PostHog's cookieless mode counts it (the default)", () => {
	it("is kept whole wherever the visitor is: the page's query, the whole referrer, the campaign and the device, under one daily visitor", async () => {
		for (const country of ["FR", "DE", "GB", "AT", "US"]) {
			const { call, sink } = deployment(country);
			const first = await call(beacon(view({ u: `${SITE}/pricing?utm_source=launch&gclid=abc` })));
			// No count cookie is made, and one a beacon kept from before is removed.
			expect(await first.json()).not.toHaveProperty("c");
			expect(
				await (await call(beacon(view({ c: "QW5vdGhlclZpc2l0c0Nvb2tpZQ", e: "signup" })))).json(),
			).toMatchObject({ c: null });
			const [viewed, signedUp] = sink.events;
			expect(sink.events).toHaveLength(2);
			expect(viewed).toMatchObject({
				url: `${SITE}/pricing?utm_source=launch&gclid=abc`,
				pathname: "/pricing",
				referrer: "https://news.example.org/item",
				referring_domain: "news.example.org",
				utm_source: "launch",
				country,
			});
			expect(viewed?.distinct_id).toMatch(/^cookieless_/u);
			expect(viewed?.distinct_id).not.toMatch(/^cookieless_unlinked_/u);
			expect(viewed?.session_id).toBeTruthy();
			expect(signedUp?.distinct_id).toBe(viewed?.distinct_id);
			expect(signedUp?.session_id).toBe(viewed?.session_id);
			const properties = JSON.parse(viewed?.properties ?? "{}") as Record<string, unknown>;
			expect(properties).toMatchObject({
				gclid: "abc",
				$screen_width: 1440,
				$viewport_height: 720,
				$timezone: "Europe/Paris",
			});
			expect(properties).not.toHaveProperty("$cookieless_unlinked");
			// What was hashed is never stored.
			expect(properties).not.toHaveProperty("$ip");
			expect(properties).not.toHaveProperty("$raw_user_agent");
		}
	});

	it("hashes the whole address: two visitors on one network are two", async () => {
		const { call, sink } = deployment("FR");
		await call(beacon(view(), { "cf-connecting-ip": "198.51.100.200" }));
		await call(beacon(view(), { "cf-connecting-ip": "198.51.100.7" }));
		expect(sink.events[1]?.distinct_id).not.toBe(sink.events[0]?.distinct_id);
	});

	it("reads no strict country: the lists by-country counting reads do nothing", async () => {
		const { call, sink } = deployment("DE", { strictCounting: "none", cookieCountries: ["DE"] });
		expect(await (await call(beacon(view()))).json()).not.toHaveProperty("c");
		expect(sink.events).toHaveLength(1);
		expect(sink.events[0]?.distinct_id).not.toMatch(/^cookieless_unlinked_/u);
	});

	it("is still not counted after the visitor's own no, nor with Global Privacy Control where the project takes it as one", async () => {
		const { call, sink } = deployment("DE");
		await call(beacon(view(), { cookie: `__ph_opt_in_out_${TOKEN}=0` }));
		expect(sink.events).toHaveLength(0);
		await call(beacon(view(), { "sec-gpc": "1" }));
		expect(sink.events).toHaveLength(1);
		const refusing = deployment("DE", { privacySignal: "refuse" });
		await refusing.call(beacon(view(), { "sec-gpc": "1" }));
		expect(refusing.sink.events).toHaveLength(0);
	});
});

/** A deployment whose project counts by country before an answer (`consent_before_answer: "by_country"`). */
const byCountry = (country = "US", policy: Partial<CookielessPolicy> = {}) =>
	deployment(country, { beforeAnswer: "by_country", ...policy });

describe("a visit before a yes, where the visitor must be asked and the project counts by country", () => {
	it("is cut to what counting needs: the page without its query, the referrer's site, no campaign, nothing of the device", async () => {
		const { call, sink } = byCountry("FR");
		await call(beacon(view()));
		await call(beacon(view({ e: "signup", p: { plan: "pro", utm_source: "mail" } })));
		const [viewed, signedUp] = sink.events;
		expect(sink.events).toHaveLength(2);
		for (const stored of [viewed, signedUp]) {
			expect(stored).toMatchObject({
				url: `${SITE}/pricing`,
				pathname: "/pricing",
				referrer: "https://news.example.org",
				referring_domain: "news.example.org",
				country: "FR",
			});
			expect(stored?.distinct_id).toMatch(/^cookieless_/u);
			expect(stored?.session_id).toBeTruthy();
			expect(stored?.utm_source ?? null).toBeNull();
			const properties = JSON.parse(stored?.properties ?? "{}") as Record<string, unknown>;
			for (const gone of ["utm_source", "$screen_width", "$viewport_height", "$timezone"]) {
				expect(properties).not.toHaveProperty(gone);
			}
		}
		expect(signedUp?.distinct_id).toBe(viewed?.distinct_id);
		expect(JSON.parse(signedUp?.properties ?? "{}")).toMatchObject({ plan: "pro" });
	});

	it("is counted event by event, with no visitor or session, in a strict country", async () => {
		const { call, sink } = byCountry("DE");
		await call(beacon(view()));
		await call(beacon(view({ u: `${SITE}/docs?ref=x` })));
		const [first, second] = sink.events;
		expect(sink.events).toHaveLength(2);
		expect(first?.distinct_id).toMatch(/^cookieless_unlinked_/u);
		expect(second?.distinct_id).toMatch(/^cookieless_unlinked_/u);
		expect(second?.distinct_id).not.toBe(first?.distinct_id);
		expect(first?.session_id || null).toBeNull();
		expect(second?.url).toBe(`${SITE}/docs`);
		expect(JSON.parse(first?.properties ?? "{}")).toMatchObject({ $cookieless_unlinked: true });
	});

	it("is not counted at all in a strict country where the project says so, nor in one it names", async () => {
		const none = byCountry("DE", { strictCounting: "none" });
		expect((await none.call(beacon(view()))).status).toBe(200);
		expect(none.sink.events).toHaveLength(0);
		const named = byCountry("AT", { strictCountries: ["AT"], strictCounting: "none" });
		await named.call(beacon(view()));
		expect(named.sink.events).toHaveLength(0);
		// Germany is the default's, not a list's that leaves it out: there it is counted as the
		// rest of the EU is, page by page, unless the project counts it by the hash.
		const listed = byCountry("DE", { strictCountries: [], strictCounting: "none" });
		await listed.call(beacon(view()));
		expect(listed.sink.events[0]?.distinct_id).toMatch(/^cookieless_unlinked_/u);
		const hashed = byCountry("DE", { strictCountries: [], hashCountries: ["DE"] });
		await hashed.call(beacon(view()));
		expect(hashed.sink.events[0]?.distinct_id).not.toMatch(/^cookieless_unlinked_/u);
	});

	it("is not counted where the visitor said no by the project's consent cookie, and is with Global Privacy Control", async () => {
		const { call, sink } = byCountry("FR");
		expect((await call(beacon(view(), { cookie: `__ph_opt_in_out_${TOKEN}=0` }))).status).toBe(200);
		expect(sink.events).toHaveLength(0);
		// Another project's no is not this one's.
		await call(beacon(view(), { cookie: "__ph_opt_in_out_phc_other=0" }));
		expect(sink.events).toHaveLength(1);
		// Global Privacy Control opts out of selling and sharing: counted, cookieless, cut as any.
		await call(beacon(view(), { "sec-gpc": "1" }));
		expect(sink.events).toHaveLength(2);
		expect(sink.events[1]?.url).toBe(`${SITE}/pricing`);
	});

	it("is not counted with Global Privacy Control where the visitor is asked and the project takes it as a no, and is elsewhere", async () => {
		const asked = byCountry("FR", { privacySignal: "refuse" });
		expect((await asked.call(beacon(view(), { "sec-gpc": "1" }))).status).toBe(200);
		expect(asked.sink.events).toHaveLength(0);
		// Without the signal, counted as any.
		await asked.call(beacon(view()));
		expect(asked.sink.events).toHaveLength(1);
		// Where no one is asked, the signal is counted, cookieless.
		const elsewhere = byCountry("US", { privacySignal: "refuse" });
		await elsewhere.call(beacon(view(), { "sec-gpc": "1" }));
		expect(elsewhere.sink.events).toHaveLength(1);
		expect(elsewhere.sink.events[0]?.distinct_id).toMatch(/^cookieless_/u);
	});

	it("is counted by the count cookie in a cookie country: made for the first view, kept by the beacon, whatever the address", async () => {
		const { call, sink } = byCountry("GB");
		const first = await call(beacon(view()));
		expect(first.status).toBe(200);
		const said = (await first.json()) as { c?: unknown };
		expect(said.c).toMatch(/^[A-Za-z0-9_-]{22}$/u);
		// The next view sends it back, from another address: the same visitor and session.
		const second = await call(
			beacon(view({ c: said.c, u: `${SITE}/docs` }), { "cf-connecting-ip": "198.51.100.7" }),
		);
		// Kept as it is: nothing to say.
		expect(await second.json()).not.toHaveProperty("c");
		const [viewed, again] = sink.events;
		expect(sink.events).toHaveLength(2);
		expect(viewed?.distinct_id).toMatch(/^cookieless_/u);
		expect(viewed?.distinct_id).not.toMatch(/^cookieless_unlinked_/u);
		expect(again?.distinct_id).toBe(viewed?.distinct_id);
		expect(again?.session_id).toBe(viewed?.session_id);
		// The id is counted by, never stored.
		for (const stored of sink.events) {
			expect(JSON.parse(stored?.properties ?? "{}")).not.toHaveProperty("$count_id");
		}
		// Another visit's cookie is another visitor.
		await call(beacon(view({ c: "QW5vdGhlclZpc2l0c0Nvb2tpZQ" })));
		expect(sink.events[2]?.distinct_id).not.toBe(viewed?.distinct_id);
	});

	it("keeps no count cookie where the visitor is counted otherwise, or sends their privacy signal, and tells a beacon that has one to remove it", async () => {
		const kept = "QW5vdGhlclZpc2l0c0Nvb2tpZQ";
		for (const country of ["US", "FR", "DE", "AT"]) {
			const { call } = byCountry(country);
			expect(await (await call(beacon(view()))).json()).not.toHaveProperty("c");
			expect(await (await call(beacon(view({ c: kept })))).json()).toMatchObject({ c: null });
		}
		// The privacy signal keeps nothing: counted page by page in a cookie country, as without an id.
		const { call, sink } = byCountry("GB");
		expect(await (await call(beacon(view(), { "sec-gpc": "1" }))).json()).not.toHaveProperty("c");
		expect(await (await call(beacon(view({ c: kept }), { "sec-gpc": "1" }))).json()).toMatchObject({
			c: null,
		});
		expect(sink.events).toHaveLength(2);
		for (const stored of sink.events) expect(stored?.distinct_id).toMatch(/^cookieless_unlinked_/u);
		// A project that counts the UK otherwise keeps none there.
		const hashed = byCountry("GB", { cookieCountries: [] });
		expect(await (await hashed.call(beacon(view()))).json()).not.toHaveProperty("c");
	});

	it("is placed in the visitor's time zone by Cloudflare where the beacon names none", async () => {
		const { call, sink } = byCountry("US");
		const sent = beacon({ k: TOKEN, u: `${SITE}/pricing`, r: "", t: "Pricing" });
		Object.defineProperty(sent, "cf", { value: { timezone: "America/Chicago" } });
		await call(sent);
		expect(JSON.parse(sink.events[0]?.properties ?? "{}")).toMatchObject({
			$timezone: "America/Chicago",
		});
	});
});

describe("a site's own events, as its beacon reports them to the deployment", () => {
	const ID = "0192f0c4-7a1b-4c3d-8e9f-a0b1c2d3e4f5";

	it("takes each under its own name, its properties beside the page's, as the visitor and session of the page's views", async () => {
		const { call, sink } = deployment();
		await call(beacon(view()));
		const answered = await call(
			beacon(
				view({
					e: "signup",
					p: {
						plan: "pro",
						seats: 3,
						$set: { email: "a@b.example" },
						$current_url: "https://x.example/",
					},
					i: ID,
				}),
			),
		);
		expect(answered.status).toBe(200);
		const [viewed, signedUp] = sink.events;
		expect(sink.events).toHaveLength(2);
		expect(signedUp).toMatchObject({
			event: "signup",
			event_id: ID,
			lib: "plovent-beacon",
			url: `${SITE}/pricing?utm_source=launch`,
			pathname: "/pricing",
		});
		expect(signedUp?.distinct_id).toBe(viewed?.distinct_id);
		expect(signedUp?.session_id).toBe(viewed?.session_id);
		const properties = JSON.parse(signedUp?.properties ?? "{}") as Record<string, unknown>;
		expect(properties).toMatchObject({
			plan: "pro",
			seats: 3,
			$cookieless_mode: true,
			title: "Pricing",
		});
		expect(properties).not.toHaveProperty("$set");
		expect(JSON.stringify(signedUp)).not.toContain("x.example");
	});

	it("keeps a view's own uuid where the beacon gave one, and makes one where it gave none", async () => {
		const { call, sink } = deployment();
		await call(beacon(view({ i: ID })));
		await call(beacon(view()));
		expect(sink.events[0]?.event_id).toBe(ID);
		expect(sink.events[1]?.event_id).toMatch(/^[0-9a-f-]{36}$/u);
		expect(sink.events[1]?.event_id).not.toBe(ID);
	});

	it("stores one whose name holds a NUL under the name without it, as any event's is", async () => {
		const { call, sink } = deployment();
		expect((await call(beacon(view({ e: "sign\0up" })))).status).toBe(200);
		expect(sink.events.map((event) => event.event)).toEqual(["sign\uFFFDup"]);
	});

	it("refuses an event named as the deployment's own, or with no name", async () => {
		const { call, sink } = deployment();
		for (const e of ["$identify", "$pageview", ""]) {
			expect((await call(beacon(view({ e })))).status).toBe(400);
		}
		expect(sink.events).toHaveLength(0);
	});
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
			country: "US",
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
								// The beacon's own zone, as posthog-js sends the page's: without it the event's
								// day is the project's, another salt from 23:00 to midnight UTC.
								$timezone: "Europe/Paris",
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

	it("names and counts a visitor by no more of their user agent than a client sends of one", async () => {
		// `watch` a quarter of a million characters over: read whole, naming its system took seconds.
		const long = `${UA} ${"watch".repeat(50_000)}`;
		const { call, sink } = deployment();
		const started = performance.now();
		expect((await call(beacon(view(), { "user-agent": long }))).status).toBe(200);
		expect(performance.now() - started).toBeLessThan(1_000);
		// The visitor a client that cut it would have been: named alike, the same id and session.
		await call(beacon(view({ u: `${SITE}/docs` }), { "user-agent": `${long.slice(0, 997)}...` }));
		const [whole, cut] = sink.events;
		expect(sink.events).toHaveLength(2);
		expect(whole).toMatchObject({ event: "$pageview", browser: "Chrome", os: "Mac OS X" });
		expect(whole?.distinct_id).toMatch(/^cookieless_/u);
		expect(cut?.distinct_id).toBe(whole?.distinct_id);
		expect(cut?.session_id).toBe(whole?.session_id);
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
		const answered = await call(new Request(`${DEPLOYMENT}/v.js`));
		expect(answered.status).toBe(200);
		expect(answered.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
		expect(answered.headers.get("cache-control")).toBe("public, max-age=86400");
		const text = await answered.text();
		expect(text).toBe(beaconScript);
		expect(text).toContain("currentScript");
		const head = await call(new Request(`${DEPLOYMENT}/v.js`, { method: "HEAD" }));
		expect(head.status).toBe(200);
		expect(await head.text()).toBe("");
		expect(
			(await call(new Request(`${DEPLOYMENT}/v.js`, { method: "POST", body: "x" }))).status,
		).toBe(405);
	});

	it("is still served under its former name, /beacon.js, which EasyPrivacy blocks, for a tag written before", async () => {
		const { call } = deployment();
		const answered = await call(new Request(`${DEPLOYMENT}/beacon.js`));
		expect(answered.status).toBe(200);
		expect(await answered.text()).toBe(beaconScript);
	});
});
