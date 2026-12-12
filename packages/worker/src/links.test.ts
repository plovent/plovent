/**
 * Campaign links followed on the site's own address (`links.ts`, API.md
 * §5.71): which requests are a link's, the deployment asked where it lands
 * as the site's own word, the visitor redirected, a former path still
 * followed, and nothing a link does failing the site.
 */

import { SITE_SIGNATURE_HEADER, siteSigned } from "@plovent/edge/sitesigned";
import { describe, expect, it, vi } from "vitest";
import {
	CLIENT_IP_HEADER,
	handle,
	LINK_WAIT_MS,
	LINKS_PATH,
	PROXY_HEADER,
	proxyCapture,
	VISITOR_HEADER,
	type WorkerOptions,
} from "./index.ts";
import { isPrefetch, landingOf, linkAsked, linkPathsOf, linkPrefix } from "./links.ts";

const TOKEN = "phc_links";
const HOST = "https://plovent.example";
const CHROME = "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/141.0.0.0 Safari/537.36";

type Json = Record<string, unknown>;

/** The deployment: what it was asked, and its answer to each link. */
function deployment(
	answer: (body: Json) => Response | Promise<Response> = (body) =>
		body.key === "spring"
			? Response.json({ url: `https://www.example.com/pricing?plv_l=${String(body.key)}` })
			: Response.json({ code: "no_link" }, { status: 404 }),
) {
	const sent: { path: string; headers: Headers; body: Json; text: string }[] = [];
	const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		const text = await request.text();
		const body = text ? (JSON.parse(text) as Json) : {};
		const path = new URL(request.url).pathname;
		sent.push({ path, headers: request.headers, body, text });
		return path === "/posthog/link" ? answer(body) : Response.json({ status: 1 });
	}) as typeof globalThis.fetch;
	return { sent, fetch, asked: () => sent.filter((one) => one.path === "/posthog/link") };
}

function get(path: string, headers: Record<string, string> = {}, method = "GET"): Request {
	const request = new Request(`https://www.example.com${path}`, {
		method,
		headers: {
			"cf-connecting-ip": "203.0.113.9",
			"user-agent": CHROME,
			referer: "https://news.example.org/item?id=7",
			cookie: "session=secret",
			...headers,
		},
	});
	Object.defineProperty(request, "cf", { value: { country: "DE" } });
	return request;
}

const page = () => new Response("the site's own page", { status: 200 });

function options(
	d: ReturnType<typeof deployment>,
	more: Partial<WorkerOptions> = {},
): WorkerOptions {
	return {
		projectToken: TOKEN,
		host: HOST,
		fetch: d.fetch,
		consent: false,
		bootstrap: false,
		servedPages: false,
		env: {},
		links: true,
		...more,
	};
}

describe("the paths links are followed under", () => {
	it("are /go where turned on, the path named, and each former path after it, once", () => {
		expect(LINKS_PATH).toBe("/go");
		expect(linkPathsOf(undefined, "/_p")).toEqual({ paths: [], refused: [] });
		expect(linkPathsOf(false, "/_p")).toEqual({ paths: [], refused: [] });
		expect(linkPathsOf(true, "/_p").paths).toEqual(["/go"]);
		expect(linkPathsOf({}, "/_p").paths).toEqual(["/go"]);
		expect(linkPathsOf({ path: "/r/", former: ["/go", "/links/out", "/r"] }, "/_p").paths).toEqual([
			"/r",
			"/go",
			"/links/out",
		]);
	});

	it("are refused, each with why, where they could take the site's pages or capture's routes", () => {
		for (const path of [
			"/",
			"go",
			"",
			"/go?x",
			"/go#x",
			"/a//b",
			"/a/../b",
			"/a b",
			"/_p",
			"/_p/l",
			7,
		]) {
			expect(linkPrefix(path, "/_p"), String(path)).toHaveProperty("why");
		}
		expect(linkPrefix("/_px", "/_p")).toEqual({ path: "/_px" });
		const read = linkPathsOf({ path: "/", former: ["/go", "/_p/x"] }, "/_p");
		expect(read.paths).toEqual(["/go"]);
		expect(read.refused.map((one) => one.path)).toEqual(["/", "/_p/x"]);
	});

	it("take a GET or a HEAD to one key under them, and nothing else", () => {
		const paths = ["/r", "/go"];
		expect(linkAsked(get("/go/spring"), paths)).toBe("spring");
		expect(linkAsked(get("/r/Spring-9_a?ref=x"), paths)).toBe("spring-9_a");
		expect(linkAsked(get("/go/spring", {}, "HEAD"), paths)).toBe("spring");
		for (const path of [
			"/go",
			"/go/",
			"/go/a/b",
			"/go/-a",
			"/go/a%20b",
			"/go/%E0%A4%A",
			"/gone/a",
			"/x/go/a",
		]) {
			expect(linkAsked(get(path), paths), path).toBeUndefined();
		}
		expect(linkAsked(get("/go/spring", {}, "POST"), paths)).toBeUndefined();
		expect(linkAsked(get("/go/spring"), [])).toBeUndefined();
	});

	it("read a prefetch or a preview from the request's headers, and a landing only as an https address", () => {
		expect(isPrefetch(new Headers({ "sec-purpose": "prefetch;prerender" }))).toBe(true);
		expect(isPrefetch(new Headers({ purpose: "preview" }))).toBe(true);
		expect(isPrefetch(new Headers({ accept: "text/html" }))).toBe(false);
		expect(landingOf({ url: "https://www.example.com/a?b=1#c" })).toBe(
			"https://www.example.com/a?b=1#c",
		);
		for (const answer of [
			null,
			{},
			{ url: 7 },
			{ url: "/relative" },
			{ url: "http://a.example/" },
			{ url: "javascript:alert(1)" },
		]) {
			expect(landingOf(answer)).toBeUndefined();
		}
	});
});

describe("a link followed on the site", () => {
	it("asks the deployment as the site's own word, and redirects where it says, kept by no cache", async () => {
		const d = deployment();
		const response = await handle(get("/go/Spring?ref=mail&utm_content=footer"), page, options(d));
		expect(response.status).toBe(302);
		expect(response.headers.get("location")).toBe("https://www.example.com/pricing?plv_l=spring");
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(response.headers.get("set-cookie")).toBeNull();
		const [asked] = d.asked();
		expect(d.sent).toHaveLength(1);
		expect(asked?.body).toEqual({
			api_key: TOKEN,
			key: "spring",
			query: "ref=mail&utm_content=footer",
			host: "www.example.com",
			referrer: "https://news.example.org/item?id=7",
			counted: true,
			visitor: { address: "203.0.113.9", country: "DE", user_agent: CHROME },
		});
		// Through the binding, no visitor's header, which would make it a visitor's own claim; nor their cookies.
		expect(asked?.headers.get(VISITOR_HEADER)).toBeNull();
		expect(asked?.headers.get("cookie")).toBeNull();
		expect(asked?.headers.get(SITE_SIGNATURE_HEADER)).toBeNull();
	});

	it("says a HEAD, a prefetch and a preview are none to count, and redirects them all the same", async () => {
		const d = deployment();
		const asks: Request[] = [
			get("/go/spring", {}, "HEAD"),
			get("/go/spring", { "sec-purpose": "prefetch" }),
			get("/go/spring", { purpose: "prefetch" }),
			get("/go/spring", { "x-purpose": "preview" }),
		];
		for (const request of asks) {
			const response = await handle(request, page, options(d));
			expect(response.status).toBe(302);
			expect(response.headers.get("location")).toContain("plv_l=spring");
		}
		expect(d.asked().map((one) => one.body.counted)).toEqual([false, false, false, false]);
	});

	it("is off unless turned on, and leaves every other request to the site", async () => {
		const d = deployment();
		const off = await handle(get("/go/spring"), page, options(d, { links: undefined }));
		expect(await off.text()).toBe("the site's own page");
		expect((await handle(get("/go/spring"), page, options(d, { links: false }))).status).toBe(200);
		for (const path of ["/", "/go", "/go/a/b", "/pricing"]) {
			expect(await (await handle(get(path), page, options(d))).text(), path).toBe(
				"the site's own page",
			);
		}
		const posted = await handle(get("/go/spring", {}, "POST"), page, options(d));
		expect(await posted.text()).toBe("the site's own page");
		expect(d.asked()).toHaveLength(0);
	});

	it("leaves a key that is no link's to the site's own page", async () => {
		const d = deployment();
		const response = await handle(get("/go/about"), page, options(d));
		expect(response.status).toBe(200);
		expect(await response.text()).toBe("the site's own page");
		expect(d.asked()).toHaveLength(1);
	});
});

describe("a path changed", () => {
	const moved = { links: { path: "/r", former: ["/go"] } };

	it("still follows a link under the old path, straight to its destination and asked of the deployment once", async () => {
		const d = deployment();
		const old = await handle(get("/go/spring"), page, options(d, moved));
		expect(old.status).toBe(302);
		// One hop: to where the link lands, never to its address under the new path first.
		expect(old.headers.get("location")).toBe("https://www.example.com/pricing?plv_l=spring");
		expect(d.asked()).toHaveLength(1);
		const current = await handle(get("/r/spring"), page, options(d, moved));
		expect(current.headers.get("location")).toBe(old.headers.get("location"));
		expect(d.asked().map((one) => one.body.key)).toEqual(["spring", "spring"]);
	});

	it("leaves a key that is no link's under the old path to the site's own page, and follows nothing under a path never named", async () => {
		const d = deployment();
		expect(await (await handle(get("/go/about"), page, options(d, moved))).text()).toBe(
			"the site's own page",
		);
		expect(await (await handle(get("/l/spring"), page, options(d, moved))).text()).toBe(
			"the site's own page",
		);
		expect(d.asked()).toHaveLength(1);
	});

	it("follows links under the paths that are ones where another named is refused, and says which", async () => {
		const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
		const d = deployment();
		const given = options(d, { links: { path: "/_p/links", former: ["/go"] } });
		expect((await handle(get("/go/spring"), page, given)).status).toBe(302);
		expect(await (await handle(get("/_p/links/spring"), page, given)).text()).not.toBe("");
		expect(warned.mock.calls.flat().join("\n")).toContain("`/_p/links`");
		warned.mockRestore();
	});
});

describe("nothing a link does fails the site", () => {
	it("sends the visitor to the front page where the deployment fails, refuses or answers what is no address", async () => {
		const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
		const answers: Array<() => Response | Promise<Response>> = [
			() => new Response("down", { status: 503 }),
			() => Response.json({ code: "not_the_site" }, { status: 403 }),
			() => Response.json({ url: "http://insecure.example/" }),
			() => Response.json({ url: "javascript:alert(1)" }),
			() => new Response("not json"),
			() => {
				throw new Error("unreachable");
			},
		];
		for (const answer of answers) {
			const d = deployment(answer);
			const response = await handle(get("/go/spring?x=1"), page, options(d));
			expect(response.status).toBe(302);
			expect(response.headers.get("location")).toBe("https://www.example.com/");
			expect(response.headers.get("cache-control")).toBe("no-store");
		}
		warned.mockRestore();
	});

	it("waits three seconds at most for the deployment", async () => {
		expect(LINK_WAIT_MS).toBe(3_000);
		let signal: AbortSignal | undefined;
		const fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			signal = new Request(input, init).signal;
			return Promise.reject(new DOMException("timed out", "TimeoutError"));
		}) as typeof globalThis.fetch;
		const response = await handle(get("/go/spring"), page, {
			...options(deployment()),
			fetch,
		});
		expect(response.headers.get("location")).toBe("https://www.example.com/");
		expect(signal).toBeInstanceOf(AbortSignal);
	});

	it("leaves the request to the site where nothing reaches the deployment, and says what to set", async () => {
		const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
		const response = await handle(get("/go/spring"), page, {
			projectToken: TOKEN,
			consent: false,
			bootstrap: false,
			servedPages: false,
			env: {},
			links: true,
		});
		expect(await response.text()).toBe("the site's own page");
		expect(warned.mock.calls.flat().join("\n")).toContain("links has no way to the deployment");
		warned.mockRestore();
	});
});

describe("the way to the deployment", () => {
	it("over the internet carries the proxy secret, the visitor's address and the body's signature", async () => {
		const d = deployment();
		const response = await handle(
			get("/go/spring"),
			page,
			options(d, { proxySecret: "phx_secret" }),
		);
		expect(response.status).toBe(302);
		const [asked] = d.asked();
		expect(asked?.headers.get(PROXY_HEADER)).toBe("phx_secret");
		expect(asked?.headers.get(CLIENT_IP_HEADER)).toBe("203.0.113.9");
		expect(asked?.headers.get("user-agent")).toBe(CHROME);
		expect(asked?.headers.get("cookie")).toBeNull();
		expect(asked?.headers.get("referer")).toBeNull();
		const signature = asked?.headers.get(SITE_SIGNATURE_HEADER) ?? null;
		expect(await siteSigned("phx_secret", "/posthog/link", asked?.text ?? "", signature)).toBe(
			true,
		);
		expect(await siteSigned("phx_secret", "/posthog/form", asked?.text ?? "", signature)).toBe(
			false,
		);
		expect(await siteSigned("phx_other", "/posthog/link", asked?.text ?? "", signature)).toBe(
			false,
		);
	});

	it("is never a visitor's to reach through capture: their own count of a click is refused", async () => {
		const d = deployment();
		const sneaked = await proxyCapture(
			new Request("https://www.example.com/_p/link", { method: "POST", body: "{}" }),
			{ firstParty: true, fetch: d.fetch, host: HOST },
		);
		expect(sneaked?.status).toBe(403);
		expect(d.sent).toHaveLength(0);
	});
});
