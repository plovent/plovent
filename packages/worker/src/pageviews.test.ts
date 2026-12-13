/**
 * Page views recorded on the site's server (`pageviews`): which responses
 * are views, the cookieless `$pageview` each sends to the deployment's
 * `/posthog/batch/`, the way it takes there, and the page served unchanged
 * whatever happens. The title read from a streamed page is workerd's
 * (`HTMLRewriter`): test/handle.test.ts.
 */

import { SITE_SIGNATURE_HEADER, siteSigned } from "@plovent/edge/sitesigned";
import { localFeed } from "@plovent/flags";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	CLIENT_IP_HEADER,
	forgetConsentRequirements,
	handle,
	PAGEVIEW_LIBRARY,
	PROXY_HEADER,
	settle,
	titleText,
	VISITOR_HEADER,
	type WorkerOptions,
	wantsPageview,
} from "./index.ts";

const TOKEN = "phc_pageviews";
const CHROME =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const PAGE = "<!doctype html><html><head><title>Pricing</title></head><body>hi</body></html>";

const html = (status = 200, type = "text/html; charset=utf-8") =>
	new Response(status === 204 ? null : PAGE, { status, headers: { "content-type": type } });

const pageRequest = (
	url = "https://shop.example.com/pricing?utm_source=newsletter",
	headers: Record<string, string> = {},
	init: { method?: string; cf?: Record<string, unknown> } = {},
) => {
	const request = new Request(url, {
		method: init.method ?? "GET",
		headers: {
			"sec-fetch-dest": "document",
			accept: "text/html,application/xhtml+xml",
			"user-agent": CHROME,
			"accept-language": "en-GB,en;q=0.9",
			referer: "https://www.google.com/",
			"cf-connecting-ip": "203.0.113.7",
			cookie: "session=secret",
			...headers,
		},
	});
	Object.defineProperty(request, "cf", {
		value: init.cf ?? { country: "GB", city: "London", timezone: "Europe/London", asn: 2856 },
	});
	return request;
};

/** The deployment: what it was sent, and an answer for each. */
function deployment() {
	const sent: Request[] = [];
	const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		sent.push(new Request(input, init));
		return Response.json({ status: 1 });
	}) as typeof globalThis.fetch;
	return {
		fetch,
		/** The page views it was sent. */
		views: () => sent.filter((request) => new URL(request.url).pathname === "/posthog/batch/"),
		/** Everything it was sent. */
		sent: () => sent,
	};
}

const quiet: Partial<WorkerOptions> = {
	bootstrap: false,
	serverTiming: false,
	tracing: null,
	consent: { ask: "none" },
};

afterEach(() => {
	forgetConsentRequirements();
	vi.restoreAllMocks();
});

describe("which responses are page views", () => {
	it("is a GET for the page itself, answered with HTML and a 2xx", () => {
		expect(wantsPageview(pageRequest(), html())).toBe(true);
		expect(wantsPageview(pageRequest(), html(200, "application/xhtml+xml"))).toBe(true);
		// From a browser that sends no fetch metadata, by what it accepts.
		const plain = pageRequest(undefined, { "sec-fetch-dest": "" });
		plain.headers.delete("sec-fetch-dest");
		expect(wantsPageview(plain, html())).toBe(true);
	});

	it("is not a frame's page, a fetch, a prefetch or prerender, a POST, a redirect or an error", () => {
		expect(wantsPageview(pageRequest(undefined, { "sec-fetch-dest": "iframe" }), html())).toBe(
			false,
		);
		expect(wantsPageview(pageRequest(undefined, { "sec-fetch-dest": "empty" }), html())).toBe(
			false,
		);
		expect(wantsPageview(pageRequest(undefined, { "sec-purpose": "prefetch" }), html())).toBe(
			false,
		);
		expect(
			wantsPageview(pageRequest(undefined, { "sec-purpose": "prefetch;prerender" }), html()),
		).toBe(false);
		expect(wantsPageview(pageRequest(undefined, { purpose: "prefetch" }), html())).toBe(false);
		expect(wantsPageview(pageRequest(undefined, { "x-moz": "prefetch" }), html())).toBe(false);
		expect(wantsPageview(pageRequest(undefined, {}, { method: "POST" }), html())).toBe(false);
		expect(wantsPageview(pageRequest(), html(301))).toBe(false);
		expect(wantsPageview(pageRequest(), html(404))).toBe(false);
		expect(wantsPageview(pageRequest(), html(500))).toBe(false);
		expect(wantsPageview(pageRequest(), html(204))).toBe(false);
		expect(wantsPageview(pageRequest(), html(200, "application/json"))).toBe(false);
		const json = pageRequest(undefined, { accept: "application/json" });
		json.headers.delete("sec-fetch-dest");
		expect(wantsPageview(json, html())).toBe(false);
	});
});

describe("a title as document.title reads it", () => {
	it("decodes character references and collapses whitespace", () => {
		expect(
			titleText("  Fish &amp; Chips\n\t&#8212; &#x2014; &lt;b&gt; &quot;x&quot; &apos;y&#39; "),
		).toBe("Fish & Chips — — <b> \"x\" 'y'");
		expect(titleText("&nbsp;&unknown; &#0; &#x110000;")).toBe(" &unknown; &#0; &#x110000;");
	});
});

describe("a page's view recorded on the site's server", () => {
	it("sends a cookieless $pageview to the deployment, with the page, referrer and browser, as the visitor's", async () => {
		const { fetch, views } = deployment();
		const before = Date.now();
		const response = await handle(pageRequest(), () => html(), {
			projectToken: TOKEN,
			host: "https://plovent.example.com",
			pageviews: true,
			fetch,
			...quiet,
		});
		expect(response.status).toBe(200);
		expect(await response.text()).toBe(PAGE);
		await settle();
		const [view] = views();
		expect(view?.method).toBe("POST");
		expect(view?.url).toBe("https://plovent.example.com/posthog/batch/");
		expect(view?.headers.get("content-type")).toBe("application/json");
		// The visitor's, as first-party capture passes theirs on: never the site's cookies.
		expect(view?.headers.get("cookie")).toBeNull();
		expect(view?.headers.get("user-agent")).toBe(CHROME);
		expect(view?.headers.get("cf-connecting-ip")).toBe("203.0.113.7");
		expect(JSON.parse(decodeURIComponent(view?.headers.get(VISITOR_HEADER) ?? ""))).toEqual({
			country: "GB",
			city: "London",
			timezone: "Europe/London",
			asn: 2856,
		});
		const body = (await view?.json()) as {
			api_key: string;
			batch: Array<Record<string, unknown> & { properties: Record<string, unknown> }>;
		};
		expect(body.api_key).toBe(TOKEN);
		expect(body.batch).toHaveLength(1);
		const [event] = body.batch;
		expect(event).toMatchObject({ event: "$pageview", distinct_id: "$posthog_cookieless" });
		expect(event?.uuid).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
		);
		expect(Date.parse(String(event?.timestamp))).toBeGreaterThanOrEqual(before - 1);
		expect(event?.properties).toMatchObject({
			$current_url: "https://shop.example.com/pricing?utm_source=newsletter",
			$host: "shop.example.com",
			$pathname: "/pricing",
			$referrer: "https://www.google.com/",
			$referring_domain: "www.google.com",
			$search_engine: "google",
			utm_source: "newsletter",
			$browser: "Chrome",
			$os: "Mac OS X",
			$device_type: "Desktop",
			$raw_user_agent: CHROME,
			$browser_language: "en-GB",
			$timezone: "Europe/London",
			$lib: PAGEVIEW_LIBRARY,
			$cookieless_mode: true,
			$process_person_profile: false,
			token: TOKEN,
		});
		// Node has no HTMLRewriter: no title, and the page's body untouched.
		expect(event?.properties).not.toHaveProperty("title");
	});

	it("carries the visitor's count cookie's id, which the deployment counts them by where it counts them so", async () => {
		const { fetch, views } = deployment();
		const id = "countcookie-00000001";
		await handle(
			pageRequest(undefined, { cookie: `plovent_count_${TOKEN}=${id}; session=secret` }),
			() => html(),
			{
				projectToken: TOKEN,
				host: "https://plovent.example.com",
				pageviews: true,
				fetch,
				...quiet,
			},
		);
		await settle();
		const body = (await views()[0]?.json()) as {
			batch: Array<{ properties: Record<string, unknown> }>;
		};
		expect(body.batch[0]?.properties.$count_id).toBe(id);
		// None sent, none carried; nor one that is no id.
		for (const cookie of ["session=secret", `plovent_count_${TOKEN}=short`]) {
			const other = deployment();
			await handle(pageRequest(undefined, { cookie }), () => html(), {
				projectToken: TOKEN,
				host: "https://plovent.example.com",
				pageviews: true,
				fetch: other.fetch,
				...quiet,
			});
			await settle();
			const sent = (await other.views()[0]?.json()) as {
				batch: Array<{ properties: Record<string, unknown> }>;
			};
			expect(sent.batch[0]?.properties).not.toHaveProperty("$count_id");
		}
	});

	it("goes over the internet with the proxy secret where no binding reaches, the visitor's address in its own header", async () => {
		const { fetch, views } = deployment();
		vi.stubGlobal("fetch", fetch);
		try {
			await handle(
				pageRequest(undefined, { "cf-ray": "abc-LHR", "x-forwarded-for": "10.0.0.1" }),
				() => html(),
				{
					projectToken: TOKEN,
					host: "https://plovent.example.com",
					pageviews: true,
					proxySecret: "phs_secret",
					firstParty: false,
					...quiet,
				},
			);
			await settle();
		} finally {
			vi.unstubAllGlobals();
		}
		const [view] = views();
		expect(view?.headers.get(PROXY_HEADER)).toBe("phs_secret");
		expect(view?.headers.get(CLIENT_IP_HEADER)).toBe("203.0.113.7");
		// Cloudflare's headers there would describe the Worker's own request.
		expect(view?.headers.get("cf-connecting-ip")).toBeNull();
		expect(view?.headers.get("cf-ray")).toBeNull();
		expect(view?.headers.get("x-forwarded-for")).toBeNull();
	});

	it("calls a `fetch` it was given as the runtime's own is called: never as a method of anything", async () => {
		// workerd's `fetch`, handed over as `fetch: fetch`, refuses a call with any other `this`.
		const sent: Request[] = [];
		const runtime = function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
			if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
			const request = new Request(input, init);
			sent.push(request);
			return Promise.resolve(
				new URL(request.url).pathname === "/posthog/form"
					? Response.json({
							status: "accepted",
							id: "018f0000-0000-7000-8000-000000000001",
							record: true,
							redirect: null,
							form_name: "Contact",
							fields: ["name"],
						})
					: Response.json({ status: 1 }),
			);
		} as typeof globalThis.fetch;
		const given: WorkerOptions = {
			projectToken: TOKEN,
			host: "https://plovent.example.com",
			proxySecret: "phx_secret",
			fetch: runtime,
			pageviews: true,
			env: {},
			...quiet,
		};
		await handle(pageRequest(), () => html(), given);
		await handle(
			new Request("https://shop.example.com/_p/f/contact", {
				method: "POST",
				headers: {
					"content-type": "application/x-www-form-urlencoded",
					origin: "https://shop.example.com",
					"sec-fetch-mode": "navigate",
					"user-agent": CHROME,
				},
				body: "name=Ada",
			}),
			() => html(),
			given,
		);
		await settle();
		const paths = sent.map((request) => new URL(request.url).pathname);
		// The page's view and its count, then the form's intake and its `form_submitted`.
		expect(paths.filter((path) => path === "/posthog/batch/")).toHaveLength(2);
		expect(paths).toContain("/posthog/served");
		expect(paths).toContain("/posthog/form");
	});

	it("records nothing unless asked, nor for what is no view", async () => {
		const { fetch, views } = deployment();
		const options = { projectToken: TOKEN, host: "https://plovent.example.com", fetch, ...quiet };
		await handle(pageRequest(), () => html(), options);
		await handle(pageRequest(undefined, { "sec-purpose": "prefetch" }), () => html(), {
			...options,
			pageviews: true,
		});
		await handle(pageRequest(), () => html(404), { ...options, pageviews: true });
		await handle(
			pageRequest("https://shop.example.com/api/cart", {
				"sec-fetch-dest": "empty",
				accept: "*/*",
			}),
			() => Response.json({}),
			{ ...options, pageviews: true },
		);
		await settle();
		expect(views()).toHaveLength(0);
	});

	it("counts no visitor who said no by the consent cookie, whoever handles consent, and one with Global Privacy Control cookieless", async () => {
		const { fetch, views } = deployment();
		const said = { cookie: `__ph_opt_in_out_${TOKEN}=0` };
		const options = {
			projectToken: TOKEN,
			host: "https://plovent.example.com",
			pageviews: true,
			fetch,
			bootstrap: false,
			serverTiming: false,
			tracing: null,
		} as const;
		for (const consent of [{ ask: "none" } as const, false as const]) {
			await handle(pageRequest(undefined, said), () => html(), { ...options, consent });
		}
		await settle();
		expect(views()).toHaveLength(0);
		// Global Privacy Control is an opt-out of selling and sharing: the view keeps nothing anyway.
		await handle(pageRequest(undefined, { "sec-gpc": "1" }), () => html(), {
			...options,
			consent: false,
		});
		await settle();
		expect(views()).toHaveLength(1);
		// Another project's no is not this one's.
		await handle(pageRequest(undefined, { cookie: "__ph_opt_in_out_phc_other=0" }), () => html(), {
			...options,
			consent: false,
		});
		await settle();
		expect(views()).toHaveLength(2);
	});

	it("says once where it has no way to the deployment, and serves the page all the same", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const options = {
			projectToken: TOKEN,
			host: "https://plovent.example.com",
			pageviews: true,
			env: {},
			...quiet,
		};
		const first = await handle(pageRequest(), () => html(), options);
		await handle(pageRequest(), () => html(), options);
		await settle();
		expect(first.status).toBe(200);
		expect(await first.text()).toBe(PAGE);
		const said = warn.mock.calls.filter(([message]) => String(message).includes("page views"));
		expect(said).toHaveLength(1);
		expect(String(said[0]?.[0])).toContain("PLOVENT_PROXY_SECRET");
	});

	it("serves the page whatever the deployment answers", async () => {
		const failing = (async () => {
			throw new Error("down");
		}) as typeof globalThis.fetch;
		const response = await handle(pageRequest(), () => html(), {
			projectToken: TOKEN,
			host: "https://plovent.example.com",
			pageviews: true,
			fetch: failing,
			...quiet,
		});
		await settle();
		expect(response.status).toBe(200);
		expect(await response.text()).toBe(PAGE);
	});
});

describe("each page served, counted as a number", () => {
	const counted = (sent: Request[]) =>
		sent.filter((request) => new URL(request.url).pathname === "/posthog/served");
	const options = (fetch: typeof globalThis.fetch): WorkerOptions => ({
		projectToken: TOKEN,
		host: "https://plovent.example.com",
		fetch,
		...quiet,
	});

	it("counts each page served, a visitor who said no among them, by its host and path alone", async () => {
		const { fetch, sent } = deployment();
		await handle(
			pageRequest("https://shop.example.com/pricing?utm_source=mail"),
			() => html(),
			options(fetch),
		);
		await handle(
			pageRequest("https://shop.example.com/docs", { cookie: `__ph_opt_in_out_${TOKEN}=0` }),
			() => html(),
			options(fetch),
		);
		await settle();
		const pages = counted(sent());
		expect(pages).toHaveLength(2);
		expect(await Promise.all(pages.map((request) => request.json()))).toEqual([
			{ api_key: TOKEN, host: "shop.example.com", path: "/pricing" },
			{ api_key: TOKEN, host: "shop.example.com", path: "/docs" },
		]);
		// The visitor's headers go for the bot filter and their place, their cookies left behind.
		expect(pages[1]?.headers.get("cookie")).toBeNull();
		expect(pages[0]?.headers.get("user-agent")).toBe(CHROME);
	});

	it("over the internet, signs each count under the proxy secret, as a proxy passing a visitor's on never could", async () => {
		const { fetch, sent } = deployment();
		await handle(pageRequest("https://shop.example.com/pricing"), () => html(), {
			...options(fetch),
			proxySecret: "phx_secret",
		});
		await settle();
		const [page] = counted(sent());
		const body = (await page?.text()) ?? "";
		const signature = page?.headers.get(SITE_SIGNATURE_HEADER) ?? null;
		expect(await siteSigned("phx_secret", "/posthog/served", body, signature)).toBe(true);
		expect(await siteSigned("phx_secret", "/posthog/served", `${body} `, signature)).toBe(false);
		expect(await siteSigned("phx_secret", "/posthog/form", body, signature)).toBe(false);
	});

	it("counts nothing that is no page view, nor anything where told not to", async () => {
		const { fetch, sent } = deployment();
		await handle(
			pageRequest(undefined, { "sec-purpose": "prefetch" }),
			() => html(),
			options(fetch),
		);
		await handle(pageRequest(), () => html(404), options(fetch));
		await handle(pageRequest(), () => html(), { ...options(fetch), servedPages: false });
		await settle();
		// The 404 is a page not found, counted as one (`crawls`), never as a page served.
		const bodies = await Promise.all(counted(sent()).map((request) => request.json()));
		expect(bodies).toEqual([expect.objectContaining({ kind: "missing", status: 404 })]);
	});
});

describe("a page's view reported by its beacon", () => {
	const beacon = (body: unknown, url = "https://shop.example.com/_p/v", headers = {}) => {
		const request = new Request(url, {
			method: "POST",
			body: typeof body === "string" ? body : JSON.stringify(body),
			headers: {
				"content-type": "text/plain;charset=UTF-8",
				"sec-fetch-dest": "empty",
				"user-agent": CHROME,
				"accept-language": "fr-FR,fr;q=0.9",
				"cf-connecting-ip": "198.51.100.4",
				referer: "https://shop.example.com/pricing",
				...headers,
			},
		});
		Object.defineProperty(request, "cf", { value: { country: "FR", timezone: "Europe/Paris" } });
		return request;
	};
	const options = (fetch: typeof globalThis.fetch): WorkerOptions => ({
		projectToken: TOKEN,
		host: "https://plovent.example.com",
		pageviews: "beacon",
		fetch,
		...quiet,
	});

	it("records the page it names, its referrer, title, time zone, screen and viewport, as the visitor's", async () => {
		const { fetch, views } = deployment();
		const next = vi.fn(() => html());
		const response = await handle(
			beacon({
				// Another project's token, as a tag may name: this Worker's own records it.
				k: "phc_someone_else",
				u: "https://shop.example.com/pricing?utm_medium=social",
				r: "https://news.ycombinator.com/",
				t: "Pricing",
				z: "America/Toronto",
				s: [1512, 982],
				v: [1280, 720],
			}),
			next,
			options(fetch),
		);
		expect(response.status).toBe(204);
		expect(next).not.toHaveBeenCalled();
		await settle();
		const [view] = views();
		expect(view?.headers.get("cf-connecting-ip")).toBe("198.51.100.4");
		const body = (await view?.json()) as {
			api_key: string;
			batch: Array<{ properties: Record<string, unknown> }>;
		};
		expect(body.api_key).toBe(TOKEN);
		expect(body.batch[0]?.properties).toMatchObject({
			$lib: "plovent-beacon",
			token: TOKEN,
			$current_url: "https://shop.example.com/pricing?utm_medium=social",
			$pathname: "/pricing",
			$referrer: "https://news.ycombinator.com/",
			$referring_domain: "news.ycombinator.com",
			utm_medium: "social",
			title: "Pricing",
			$screen_width: 1512,
			$screen_height: 982,
			$viewport_width: 1280,
			$viewport_height: 720,
			$browser_language: "fr-FR",
			// The browser's own, as the browser library's is, over where Cloudflare placed them.
			$timezone: "America/Toronto",
			$cookieless_mode: true,
		});
	});

	it("carries the count cookie's id the beacon read, where the request's own cookies do not", async () => {
		const id = "a2VwdF9ieV90aGVfYmVhY29u";
		const { fetch, views } = deployment();
		await handle(beacon({ u: "https://shop.example.com/", c: id }), () => html(), options(fetch));
		await settle();
		const body = (await views()[0]?.json()) as {
			batch: Array<{ properties: Record<string, unknown> }>;
		};
		expect(body.batch[0]?.properties.$count_id).toBe(id);
		// One that is no id is left out.
		const other = deployment();
		await handle(
			beacon({ u: "https://shop.example.com/", c: "short" }),
			() => html(),
			options(other.fetch),
		);
		await settle();
		const sent = (await other.views()[0]?.json()) as {
			batch: Array<{ properties: Record<string, unknown> }>;
		};
		expect(sent.batch[0]?.properties).not.toHaveProperty("$count_id");
	});

	it("reads no further than a beacon's bound, whatever the request says of its length", async () => {
		const { fetch, views } = deployment();
		const endless = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.enqueue(new Uint8Array(4096).fill(0x20));
			},
		});
		const unbounded = new Request("https://shop.example.com/_p/v", {
			method: "POST",
			body: endless,
			duplex: "half",
		} as RequestInit);
		Object.defineProperty(unbounded, "cf", { value: {} });
		expect((await handle(unbounded, () => html(), options(fetch))).status).toBe(400);
		const declared = beacon({ u: "https://shop.example.com/" }, undefined, {
			"content-length": "100000",
		});
		expect((await handle(declared, () => html(), options(fetch))).status).toBe(400);
		await settle();
		expect(views()).toHaveLength(0);
	});

	it("takes it at the site's own first-party path", async () => {
		const { fetch, views } = deployment();
		const response = await handle(
			beacon({ u: "https://shop.example.com/" }, "https://shop.example.com/stats/v"),
			() => html(),
			{ ...options(fetch), firstParty: { path: "/stats/" } },
		);
		expect(response.status).toBe(204);
		await settle();
		expect(views()).toHaveLength(1);
	});

	it("refuses what is no beacon, names another site's page, or another site's page sent", async () => {
		const { fetch, views } = deployment();
		for (const body of [
			"not json",
			"[]",
			{ r: "https://example.com/" },
			{ u: "https://elsewhere.example.org/" },
			{ u: "javascript:alert(1)" },
			"x".repeat(20_000),
		]) {
			const response = await handle(beacon(body), () => html(), options(fetch));
			expect(response.status).toBe(400);
		}
		const sentElsewhere = beacon({ u: "https://shop.example.com/" }, undefined, {
			origin: "https://elsewhere.example.org",
		});
		expect((await handle(sentElsewhere, () => html(), options(fetch))).status).toBe(400);
		await settle();
		expect(views()).toHaveLength(0);
	});

	it("takes the site's page from its other host, www. or not, as its page sends it", async () => {
		const { fetch, views } = deployment();
		const response = await handle(
			beacon({ u: "https://www.shop.example.com/" }, undefined, {
				origin: "https://www.shop.example.com",
			}),
			() => html(),
			options(fetch),
		);
		expect(response.status).toBe(204);
		await settle();
		expect(views()).toHaveLength(1);
	});

	it("records no view of a visitor whose consent cookie says no, where the site handles consent", async () => {
		const { fetch, views } = deployment();
		const said = beacon({ u: "https://shop.example.com/" }, undefined, {
			cookie: `__ph_opt_in_out_${TOKEN}=0`,
		});
		const response = await handle(said, () => html(), { ...options(fetch), consent: false });
		expect(response.status).toBe(204);
		await settle();
		expect(views()).toHaveLength(0);
	});

	it("records an event of the site's own under its name, its properties beside the page's, the beacon's id its uuid", async () => {
		const { fetch, views } = deployment();
		const id = "0192f0c4-7a1b-4c3d-8e9f-a0b1c2d3e4f5";
		const response = await handle(
			beacon({
				e: "signup",
				p: { plan: "pro", $set: { email: "a@b.example" } },
				i: id,
				u: "https://shop.example.com/pricing",
				t: "Pricing",
			}),
			() => html(),
			options(fetch),
		);
		expect(response.status).toBe(204);
		await settle();
		const body = (await views()[0]?.json()) as {
			batch: Array<{ event: string; uuid: string; properties: Record<string, unknown> }>;
		};
		expect(body.batch[0]).toMatchObject({ event: "signup", uuid: id });
		expect(body.batch[0]?.properties).toMatchObject({
			plan: "pro",
			$pathname: "/pricing",
			$lib: "plovent-beacon",
			$cookieless_mode: true,
		});
		expect(body.batch[0]?.properties).not.toHaveProperty("$set");
	});

	it("records the site's own events where every page served is counted, and drops only the views", async () => {
		const { fetch, views } = deployment();
		const requests = { ...options(fetch), pageviews: "requests" as const };
		const viewed = await handle(beacon({ u: "https://shop.example.com/" }), () => html(), requests);
		const signedUp = await handle(
			beacon({ e: "signup", u: "https://shop.example.com/" }),
			() => html(),
			requests,
		);
		expect([viewed.status, signedUp.status]).toEqual([204, 204]);
		await settle();
		const recorded = await Promise.all(
			views().map(
				async (view) =>
					((await view.json()) as { batch: Array<{ event: string }> }).batch[0]?.event,
			),
		);
		expect(recorded).toEqual(["signup"]);
		// Another site's page is refused still, the view a request recorded or not.
		const elsewhere = await handle(
			beacon({ e: "signup", u: "https://evil.example/" }),
			() => html(),
			requests,
		);
		expect(elsewhere.status).toBe(400);
	});

	it("records no event of a visitor whose consent cookie says no, where the site handles consent", async () => {
		const { fetch, views } = deployment();
		const said = beacon({ e: "signup", u: "https://shop.example.com/" }, undefined, {
			cookie: `__ph_opt_in_out_${TOKEN}=0`,
		});
		const response = await handle(said, () => html(), { ...options(fetch), consent: false });
		expect(response.status).toBe(204);
		await settle();
		expect(views()).toHaveLength(0);
	});

	it("refuses an event named as the deployment's own", async () => {
		const { fetch, views } = deployment();
		const response = await handle(
			beacon({ e: "$identify", u: "https://shop.example.com/" }),
			() => html(),
			options(fetch),
		);
		expect(response.status).toBe(400);
		await settle();
		expect(views()).toHaveLength(0);
	});

	it("records no page request where the beacon reports views, and takes no beacon where it does not", async () => {
		const { fetch, views, sent } = deployment();
		await handle(pageRequest("https://shop.example.com/pricing"), () => html(), options(fetch));
		await settle();
		expect(views()).toHaveLength(0);
		// In "requests" mode, every page served is recorded: a beacon is answered and dropped, never
		// passed on with first-party capture, as the deployment would record it again.
		const response = await handle(beacon({ u: "https://shop.example.com/" }), () => html(), {
			...options(fetch),
			pageviews: "requests",
			binding: undefined,
			firstParty: true,
		});
		await settle();
		expect(response.status).toBe(204);
		expect(views()).toHaveLength(0);
		// The page served before it was counted as a number; the beacon was sent nowhere.
		expect(sent().map((request) => new URL(request.url).pathname)).toEqual(["/posthog/served"]);
	});
});

describe("the count cookie, on a page whose view is recorded here (API.md §5.46)", () => {
	const COUNT_NAME = `plovent_count_${TOKEN}`;
	/** The project's local flags feed: no flags, its consent rule asking in these countries. */
	const FEED = JSON.parse(
		JSON.stringify(
			localFeed(
				{ flags: [], groupTypes: {}, cookielessExperiments: {} },
				{
					id: "default",
					timezone: "UTC",
					weekStart: "sunday",
					consent: { required: ["GB", "IT", "FR", "BE", "DE"], unknown_country: true },
				},
			),
		),
	) as unknown;
	/** The deployment, giving the feed to a bearer as well. */
	const withFeed = () => {
		const had = deployment();
		const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			if (url.pathname === "/v0/flags/local") return Response.json(FEED);
			return had.fetch(input, init);
		}) as typeof globalThis.fetch;
		return { ...had, fetch };
	};
	const options = (
		fetch: typeof globalThis.fetch,
		pageviews: WorkerOptions["pageviews"],
	): WorkerOptions => ({
		projectToken: TOKEN,
		host: "https://plovent.example.com",
		flagsToken: "prc_flags",
		pageviews,
		fetch,
		bootstrap: false,
		serverTiming: false,
		tracing: null,
	});
	const at = (country: string, headers: Record<string, string> = {}) =>
		pageRequest("https://shop.example.com/pricing", headers, {
			cf: { country, timezone: "Europe/London" },
		});
	/** The isolate with the feed had, as after its first page. */
	const warm = async (given: WorkerOptions) => {
		await (await handle(at("US"), () => html(), given)).text();
		await settle();
	};
	const countSet = (response: Response) =>
		/plovent_count_[^=]+=([A-Za-z0-9_-]{22});/u.exec(response.headers.get("set-cookie") ?? "")?.[1];
	const propertiesOf = async (view: Request | undefined) => {
		if (!view) return {};
		const body = (await view.json()) as { batch: Array<{ properties: Record<string, unknown> }> };
		return body.batch[0]?.properties ?? {};
	};

	it("is made where the visitor is counted by it, set on the page, and carried by the view recorded with it", async () => {
		const { fetch, views } = withFeed();
		const given = options(fetch, "requests");
		await warm(given);
		const before = views().length;
		const response = await handle(at("GB"), () => html(), given);
		await response.text();
		const id = countSet(response);
		expect(id).toBeDefined();
		expect(response.headers.get("set-cookie")).toContain(
			`${COUNT_NAME}=${id}; Path=/; SameSite=Lax; Secure`,
		);
		// This visitor's page alone.
		expect(response.headers.get("cache-control")).toContain("private");
		await settle();
		expect((await propertiesOf(views()[before])).$count_id).toBe(id);
	});

	it("is made by a Worker taking its pages' beacons, which then send it, one visitor from the first page", async () => {
		const { fetch, views } = withFeed();
		const given = options(fetch, "beacon");
		await warm(given);
		const response = await handle(at("IT"), () => html(), given);
		await response.text();
		const id = countSet(response);
		expect(id).toBeDefined();
		await settle();
		// The page's own view is its beacon's: sent with the cookie the page set.
		const view = new Request("https://shop.example.com/_p/v", {
			method: "POST",
			body: JSON.stringify({ u: "https://shop.example.com/pricing", c: id }),
			headers: {
				"content-type": "text/plain;charset=UTF-8",
				"user-agent": CHROME,
				"cf-connecting-ip": "203.0.113.7",
				cookie: `${COUNT_NAME}=${String(id)}`,
			},
		});
		Object.defineProperty(view, "cf", { value: { country: "IT", timezone: "Europe/Rome" } });
		expect((await handle(view, () => html(), given)).status).toBe(204);
		await settle();
		const recorded = views();
		expect((await propertiesOf(recorded.at(-1))).$count_id).toBe(id);
	});

	it("is not made where the visitor is counted otherwise, already has one, answered, is a bot, or nothing is recorded here", async () => {
		const { fetch } = withFeed();
		const given = options(fetch, "requests");
		await warm(given);
		const cases: Array<[string, Request, WorkerOptions]> = [
			["France: by the hash", at("FR"), given],
			["Belgium: page by page", at("BE"), given],
			["Germany: strict", at("DE"), given],
			["the US: not asked", at("US"), given],
			["unplaced", at(""), given],
			["has one", at("GB", { cookie: `${COUNT_NAME}=c2VydmVyLXNldC1jb3VudC1pZA` }), given],
			["said yes", at("GB", { cookie: `__ph_opt_in_out_${TOKEN}=1` }), given],
			["said no", at("GB", { cookie: `__ph_opt_in_out_${TOKEN}=0` }), given],
			["Global Privacy Control", at("GB", { "sec-gpc": "1" }), given],
			[
				"a bot",
				at("GB", { "user-agent": "Googlebot/2.1 (+http://www.google.com/bot.html)" }),
				given,
			],
			["page views off", at("GB"), { ...given, pageviews: false }],
			["no one asked, as the site says", at("GB"), { ...given, consent: { ask: "none" } }],
		];
		for (const [what, request, told] of cases) {
			const response = await handle(request, () => html(), told);
			await response.text();
			expect(response.headers.get("set-cookie") ?? "", what).not.toContain("plovent_count_");
		}
		await settle();
	});

	it("is not made before the feed is had, which says how each country is counted", async () => {
		const { fetch } = withFeed();
		const response = await handle(at("GB"), () => html(), options(fetch, "beacon"));
		await response.text();
		expect(response.headers.get("set-cookie")).toBeNull();
		await settle();
	});
});
