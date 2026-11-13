/**
 * Page views recorded on a server, end to end against Plovent's own router
 * and ingest: each is taken, counted cookieless under the day's hash of the
 * visitor's address and user agent, the same visitor and session from one
 * page to the next, and the same visitor as the browser library's cookieless
 * events from that browser. By the site's own server (`@plovent/worker`'s
 * `pageviews`), as each page is served (`"requests"`) and as each page's
 * beacon reports it (`"beacon"`); and, for a static site, by the deployment,
 * from the beacon's own script tag, through the capture Worker /start puts on
 * the site's domain (apps/capture).
 */

import { describe, expect, it } from "vitest";
import { MemorySink, NoopMeter } from "../packages/adapters/src/index.ts";
import { MemoryCookielessStore } from "../packages/cookieless/src/portable.ts";
import { handleRequest, type ServedPage } from "../packages/edge/src/index.ts";
import type { IngestDeps } from "../packages/ingest/src/index.ts";
import capture from "../apps/capture/src/index.ts";
import { MemoryPersonObjects, PersonLayer } from "../packages/person/src/portable.ts";
import { handle, settle, type WorkerOptions } from "../packages/worker/src/index.ts";

const TOKEN = "phc_plovent_worker_pageviews";
const PROJECT = "test";
const HOST = "https://plovent.example.test";
const SITE = "https://shop.example.test";
const VISITOR_ADDRESS = "203.0.113.42";
const AGENT =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";

/** An event as ingest stores it: the web's properties in columns of their own, the rest as JSON. */
type Stored = {
	event: string;
	distinct_id: string;
	session_id: string | null;
	properties: string;
	lib: string | null;
	pathname: string | null;
	referring_domain: string | null;
	browser: string | null;
	utm_source: string | null;
};

/** A deployment that counts cookieless visitors, in memory: the router, ingest, and the day's salts. */
function deployment() {
	const sink = new MemorySink();
	const objects = new MemoryPersonObjects({ overrides: () => {}, persons: () => {} });
	const deps: IngestDeps = {
		tenants: {
			byToken: async (asked) =>
				asked === TOKEN ? { project_id: PROJECT, enabled: true, quota: null } : null,
		},
		people: new PersonLayer({ objects: objects.get }),
		sink,
		meter: new NoopMeter(),
		clock: { now: () => Date.now() },
		// Where Cloudflare placed the visitor, as edge-self's deps say for each request: the
		// US, where no one is asked, so a view is kept whole (API.md §5.46).
		geo: { country: "US", region: null, city: null },
	};
	// Each page the site's server served, as the deployment counts it: what was counted, nothing else.
	const served: ServedPage[] = [];
	const cookieless = {
		store: new MemoryCookielessStore(),
		mode: async () => 2 as const,
		timezone: () => "UTC",
	};
	const answered: number[] = [];
	// The service binding: the site's Worker's request, as it sends it.
	const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		// Through the binding, as edge-self marks it: a visitor's request their site passed on.
		const response = await handleRequest(new Request(input, init), {
			deps,
			cookieless,
			passedOn: true,
			served: { count: (page) => served.push(page) },
			bots: { visitor: true },
		});
		answered.push(response.status);
		return response;
	}) as typeof globalThis.fetch;
	return {
		fetch,
		answered,
		events: () => sink.events as unknown as Stored[],
		served,
	};
}

/** What the visitor's browser sends the site: from their address, as Cloudflare passes it on. */
function fromVisitor(url: string, init: RequestInit = {}, headers: Record<string, string> = {}) {
	const request = new Request(url, {
		...init,
		headers: {
			"user-agent": AGENT,
			"accept-language": "en-US,en;q=0.9",
			"cf-connecting-ip": VISITOR_ADDRESS,
			...headers,
		},
	});
	Object.defineProperty(request, "cf", { value: { country: "US", timezone: "UTC" } });
	return request;
}

const page = (path: string, referrer?: string) =>
	fromVisitor(
		`${SITE}${path}`,
		{},
		{
			"sec-fetch-dest": "document",
			accept: "text/html",
			...(referrer ? { referer: referrer } : {}),
		},
	);

const html = (title: string) =>
	new Response(`<!doctype html><html><head><title>${title}</title></head><body></body></html>`, {
		headers: { "content-type": "text/html; charset=utf-8" },
	});

const propertiesOf = (event: Stored | undefined): Record<string, unknown> =>
	JSON.parse(String(event?.properties ?? "{}")) as Record<string, unknown>;

async function until(check: () => boolean, ms = 10_000) {
	const started = Date.now();
	while (!check()) {
		if (Date.now() - started > ms) throw new Error("timed out");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

const site = (fetch: typeof globalThis.fetch, pageviews: WorkerOptions["pageviews"]) =>
	({
		projectToken: TOKEN,
		host: HOST,
		pageviews,
		fetch,
		bootstrap: false,
		serverTiming: false,
		tracing: null,
		consent: false,
	}) satisfies WorkerOptions;

describe("pages served, counted as numbers", () => {
	it("counts each page the site's server served, a visitor who said no among them, with nothing of them", async () => {
		const deployed = deployment();
		const options = site(deployed.fetch, "beacon");
		await handle(page("/pricing?utm_source=mail"), () => html("Pricing"), options);
		const said = page("/docs");
		said.headers.set("cookie", "__ph_opt_in_out_" + TOKEN + "=0");
		await handle(said, () => html("Docs"), options);
		await settle();
		await until(() => deployed.served.length >= 2);
		expect(deployed.served).toEqual([
			{ project: PROJECT, host: new URL(SITE).host, path: "/pricing", country: "US" },
			{ project: PROJECT, host: new URL(SITE).host, path: "/docs", country: "US" },
		]);
		// Nothing of either was recorded as an event: the beacon's mode records no page served.
		expect(deployed.events()).toHaveLength(0);
	});
});

describe("page views recorded by the site's own server", () => {
	it("counts each page served as the visitor's, cookieless, one visitor and session across pages", async () => {
		const deployed = deployment();
		const options = site(deployed.fetch, "requests");
		await handle(page("/", "https://news.example.org/item"), () => html("Home"), options);
		await handle(page("/pricing", `${SITE}/`), () => html("Pricing"), options);
		await settle();
		await until(() => deployed.events().length >= 2);
		// Each page view's batch taken, and each page served counted, 204.
		expect(deployed.answered.every((status) => status === 200 || status === 204)).toBe(true);
		// By the page each is of: each is sent after its page's answer, so either may land first.
		const landed = deployed.events();
		expect(landed.map((event) => event.event)).toEqual(["$pageview", "$pageview"]);
		const first = landed.find((event) => event.pathname === "/");
		const second = landed.find((event) => event.pathname === "/pricing");
		// The day's hash, never the sentinel, and the same visitor on both pages.
		expect(first?.distinct_id).toMatch(/^cookieless_/u);
		expect(second?.distinct_id).toBe(first?.distinct_id);
		expect(String(propertiesOf(first).$device_id)).toMatch(/^cookielessd_/u);
		expect(propertiesOf(first).$cookieless_mode).toBe(true);
		expect(first?.session_id).toBeTruthy();
		expect(second?.session_id).toBe(first?.session_id);
		expect(first).toMatchObject({
			pathname: "/",
			referring_domain: "news.example.org",
			browser: "Chrome",
			lib: "plovent-worker",
		});
		expect(second).toMatchObject({ pathname: "/pricing", referring_domain: "shop.example.test" });
	});

	it("counts each view a page's beacon reports, with the screen it measured", async () => {
		const deployed = deployment();
		const options = site(deployed.fetch, "beacon");
		// The page itself is served with no view recorded; its beacon reports it.
		await handle(page("/docs"), () => html("Docs"), options);
		const reported = await handle(
			fromVisitor(
				`${SITE}/_p/v`,
				{
					method: "POST",
					body: JSON.stringify({
						u: `${SITE}/docs/install?utm_source=launch`,
						r: "https://www.google.com/",
						t: "Install",
						s: [1440, 900],
						v: [1280, 720],
					}),
				},
				{ "content-type": "text/plain;charset=UTF-8", origin: SITE },
			),
			() => html("never rendered"),
			options,
		);
		expect(reported.status).toBe(204);
		await settle();
		await until(() => deployed.events().length >= 1);
		const views = deployed.events();
		expect(views).toHaveLength(1);
		expect(views[0]?.distinct_id).toMatch(/^cookieless_/u);
		expect(views[0]).toMatchObject({ pathname: "/docs/install", utm_source: "launch" });
		expect(propertiesOf(views[0])).toMatchObject({
			title: "Install",
			$search_engine: "google",
			$screen_width: 1440,
			$viewport_height: 720,
		});
	});

	it("is the same visitor as the browser library's cookieless events from that browser", async () => {
		const deployed = deployment();
		await handle(page("/"), () => html("Home"), site(deployed.fetch, "requests"));
		await settle();
		// An event as the browser library sends one before consent: the sentinel, with the page's host and agent.
		await deployed.fetch(
			new Request(`${HOST}/posthog/e/`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"user-agent": AGENT,
					"cf-connecting-ip": VISITOR_ADDRESS,
				},
				body: JSON.stringify({
					api_key: TOKEN,
					event: "signed_up",
					distinct_id: "$posthog_cookieless",
					properties: {
						$cookieless_mode: true,
						$host: "shop.example.test",
						$raw_user_agent: AGENT,
						$timezone: "UTC",
					},
				}),
			}),
		);
		await until(() => deployed.events().length >= 2);
		const [view, signedUp] = deployed.events();
		expect(signedUp?.event).toBe("signed_up");
		expect(signedUp?.distinct_id).toBe(view?.distinct_id);
		expect(view?.session_id).toBeTruthy();
		expect(signedUp?.session_id).toBe(view?.session_id);
	});
});

describe("a static site's page views, through the capture Worker on its domain", () => {
	/** The capture Worker on the site's `/_p/*`, bound to the deployment's `Site` entrypoint. */
	const onDomain = (deployed: ReturnType<typeof deployment>) => (request: Request) =>
		capture.fetch(request as Parameters<typeof capture.fetch>[0], {
			PLOVENT: { fetch: deployed.fetch } as unknown as Fetcher,
			CAPTURE_PATH: "/_p",
		});

	it("serves the beacon's script for the page's tag, from the site's own domain", async () => {
		const deployed = deployment();
		const served = await onDomain(deployed)(fromVisitor(`${SITE}/_p/beacon.js`));
		expect(served.status).toBe(200);
		expect(served.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
		const script = await served.text();
		expect(script).toContain("currentScript");
		expect(script).toContain("keepalive");
	});

	it("counts each view the tag's beacon reports, for the project its tag names, as the browser library's visitor", async () => {
		const deployed = deployment();
		const send = onDomain(deployed);
		const reported = (page: string, referrer: string) =>
			send(
				fromVisitor(
					`${SITE}/_p/v`,
					{
						method: "POST",
						body: JSON.stringify({
							k: TOKEN,
							u: `${SITE}${page}`,
							r: referrer,
							t: "Docs",
							z: "UTC",
							s: [1440, 900],
							v: [1280, 720],
						}),
					},
					{ "content-type": "text/plain;charset=UTF-8", origin: SITE },
				),
			);
		expect((await reported("/docs?utm_source=launch", "https://www.google.com/")).status).toBe(200);
		expect((await reported("/docs/install", `${SITE}/docs`)).status).toBe(200);
		// An event as the browser library sends one before consent, from the same browser.
		await deployed.fetch(
			new Request(`${HOST}/posthog/e/`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"user-agent": AGENT,
					"cf-connecting-ip": VISITOR_ADDRESS,
				},
				body: JSON.stringify({
					api_key: TOKEN,
					event: "signed_up",
					distinct_id: "$posthog_cookieless",
					properties: {
						$cookieless_mode: true,
						$host: "shop.example.test",
						$raw_user_agent: AGENT,
					},
				}),
			}),
		);
		await until(() => deployed.events().length >= 3);
		const [first, second, signedUp] = deployed.events();
		expect([first?.event, second?.event]).toEqual(["$pageview", "$pageview"]);
		expect(first?.distinct_id).toMatch(/^cookieless_/u);
		expect(second?.distinct_id).toBe(first?.distinct_id);
		expect(signedUp?.distinct_id).toBe(first?.distinct_id);
		expect(second?.session_id).toBe(first?.session_id);
		expect(signedUp?.session_id).toBe(first?.session_id);
		expect(first).toMatchObject({
			lib: "plovent-beacon",
			pathname: "/docs",
			utm_source: "launch",
			referring_domain: "www.google.com",
			browser: "Chrome",
		});
		expect(propertiesOf(first)).toMatchObject({
			title: "Docs",
			$search_engine: "google",
			$screen_width: 1440,
		});
	});

	it("refuses a view that names no project, and one another site's page sent", async () => {
		const deployed = deployment();
		const send = onDomain(deployed);
		const body = (extra: Record<string, unknown>) =>
			JSON.stringify({ u: `${SITE}/`, r: "", t: "Home", ...extra });
		const named = await send(
			fromVisitor(`${SITE}/_p/v`, { method: "POST", body: body({}) }, { origin: SITE }),
		);
		expect(named.status).toBe(400);
		const elsewhere = await send(
			fromVisitor(
				`${SITE}/_p/v`,
				{ method: "POST", body: body({ k: TOKEN }) },
				{ origin: "https://elsewhere.example.org" },
			),
		);
		expect(elsewhere.status).toBe(400);
		expect(deployed.events()).toHaveLength(0);
	});
});
