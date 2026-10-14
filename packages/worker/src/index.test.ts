/**
 * `@plovent/worker` in Node: whom a request is for, what goes on its span,
 * the Ray ID in `Server-Timing`, and the flags a returning visitor's page is
 * written with. Writing them into the page needs `HTMLRewriter`, which is
 * workerd's: test/handle.test.ts.
 */

import { identityCookieName, serializeIdentityCookie } from "@plovent/browser/cookie";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import {
	ANONYMOUS_ID_HEADER,
	annotateSpan,
	bootstrapFor,
	DISTINCT_ID_HEADER,
	handle,
	isRandomId,
	SESSION_ID_HEADER,
	spanAttributes,
	type TracingLike,
	visitorOf,
	WINDOW_ID_HEADER,
	withRayTiming,
} from "./index.ts";

const TOKEN = "phc_worker_test";
const NOW = 1_760_000_000_000;
const RAY = "8d3f2c1b7a9e1234-LHR";

const cookieOf = (value: Parameters<typeof serializeIdentityCookie>[0]) =>
	`${identityCookieName(TOKEN)}=${encodeURIComponent(serializeIdentityCookie(value))}`;

const request = (headers: Record<string, string> = {}, init: RequestInit = {}) =>
	new Request("https://site.example.com/", { ...init, headers });

const flagsAnswer = () =>
	new Response(
		JSON.stringify({
			flags: { "new-checkout": { key: "new-checkout", enabled: true, variant: null } },
			errorsWhileComputingFlags: false,
			requestId: "r",
		}),
		{ headers: { "content-type": "application/json" } },
	);

// Random ids, as the browser library (v4) and posthog-js (v7) make them.
const ANONYMOUS = "4e8c1a7b-2f3d-4c5e-9a6b-7c8d9e0f1a2b";
const SESSION = "0199c0de-7a2b-7c3d-8e4f-5a6b7c8d9e10";
const WINDOW = "0199c0de-7a2b-7c3d-8e4f-5a6b7c8d9e11";
const EMAIL = "ada@example.com";

describe("visitorOf", () => {
	it("reads the page's tracing headers first, and whether they are identified from the cookie", () => {
		const visitor = visitorOf(
			request({
				[DISTINCT_ID_HEADER]: EMAIL,
				[ANONYMOUS_ID_HEADER]: ANONYMOUS,
				[SESSION_ID_HEADER]: SESSION,
				[WINDOW_ID_HEADER]: WINDOW,
				cookie: cookieOf({ distinctId: EMAIL, isIdentified: true, anonymousId: ANONYMOUS }),
			}),
			TOKEN,
			NOW,
		);
		expect(visitor).toEqual({
			distinctId: EMAIL,
			anonymousId: ANONYMOUS,
			isIdentified: true,
			sessionId: SESSION,
			windowId: WINDOW,
			source: "headers",
		});
		// No anonymous id header: the cookie's, where it is the same visitor's.
		expect(
			visitorOf(
				request({
					[DISTINCT_ID_HEADER]: EMAIL,
					cookie: cookieOf({ distinctId: EMAIL, isIdentified: true, anonymousId: ANONYMOUS }),
				}),
				TOKEN,
				NOW,
			)?.anonymousId,
		).toBe(ANONYMOUS);
		expect(
			visitorOf(
				request({
					[DISTINCT_ID_HEADER]: EMAIL,
					cookie: cookieOf({ distinctId: "someone-else", isIdentified: false }),
				}),
				TOKEN,
				NOW,
			)?.anonymousId,
		).toBeUndefined();
	});

	it("reads the identity cookie on a page's first request, its session only while it lives", () => {
		const live = cookieOf({
			distinctId: ANONYMOUS,
			isIdentified: false,
			sessionId: SESSION,
			sessionStartTimestamp: NOW - 60_000,
			lastActivityTimestamp: NOW - 60_000,
		});
		expect(visitorOf(request({ cookie: `theme=dark; ${live}` }), TOKEN, NOW)).toEqual({
			distinctId: ANONYMOUS,
			anonymousId: ANONYMOUS,
			isIdentified: false,
			sessionId: SESSION,
			source: "cookie",
		});
		const idle = cookieOf({
			distinctId: ANONYMOUS,
			isIdentified: false,
			sessionId: SESSION,
			sessionStartTimestamp: NOW - 3_600_000,
			lastActivityTimestamp: NOW - 3_600_000,
		});
		expect(visitorOf(request({ cookie: idle }), TOKEN, NOW)).toEqual({
			distinctId: ANONYMOUS,
			anonymousId: ANONYMOUS,
			isIdentified: false,
			source: "cookie",
		});
	});

	it("reads posthog-js's cookie for a site moving from it: an anonymous id only for an anonymous visitor", () => {
		const posthog = (fields: Record<string, unknown>) =>
			`ph_${TOKEN}_posthog=${encodeURIComponent(JSON.stringify(fields))}`;
		expect(
			visitorOf(
				request({
					cookie: posthog({
						distinct_id: EMAIL,
						$device_id: "0199c0de-7a2b-7c3d-8e4f-5a6b7c8d9e12",
						$user_state: "identified",
						$sesid: [NOW - 1_000, SESSION, NOW - 5_000],
					}),
				}),
				TOKEN,
				NOW,
			),
		).toEqual({
			distinctId: EMAIL,
			isIdentified: true,
			sessionId: SESSION,
			source: "posthog-cookie",
		});
		const anonymous = posthog({ distinct_id: ANONYMOUS, $user_state: "anonymous" });
		expect(visitorOf(request({ cookie: anonymous }), TOKEN, NOW)).toMatchObject({
			distinctId: ANONYMOUS,
			anonymousId: ANONYMOUS,
			isIdentified: false,
		});
		// A cookie that does not say: no anonymous id, as it may be an identified visitor's.
		expect(
			visitorOf(request({ cookie: posthog({ distinct_id: EMAIL }) }), TOKEN, NOW)?.anonymousId,
		).toBeUndefined();
		// and posthog-js's own headers, for a page still running it
		expect(
			visitorOf(request({ "x-posthog-distinct-id": ANONYMOUS, cookie: anonymous }), TOKEN, NOW),
		).toMatchObject({ distinctId: ANONYMOUS, anonymousId: ANONYMOUS, source: "headers" });
	});

	it("knows no one who opted out in posthog-js's consent cookie", () => {
		const cookie = `__ph_opt_in_out_${TOKEN}=0; ${cookieOf({ distinctId: ANONYMOUS, isIdentified: false })}`;
		expect(
			visitorOf(
				request({ cookie, [ANONYMOUS_ID_HEADER]: ANONYMOUS, [DISTINCT_ID_HEADER]: EMAIL }),
				TOKEN,
				NOW,
			),
		).toBeUndefined();
		// posthog-js reads `false` and `no` as denied too
		for (const denied of ["false", "no"]) {
			expect(
				visitorOf(request({ cookie: cookie.replace("=0;", `=${denied};`) }), TOKEN, NOW),
			).toBeUndefined();
		}
		// one who opted in is known as before
		expect(
			visitorOf(request({ cookie: cookie.replace("=0;", "=1;") }), TOKEN, NOW)?.anonymousId,
		).toBe(ANONYMOUS);
	});

	it("knows no one from a first visit, another project's cookie, or ids that are not ids", () => {
		expect(visitorOf(request(), TOKEN, NOW)).toBeUndefined();
		expect(
			visitorOf(
				request({ cookie: cookieOf({ distinctId: "v", isIdentified: false }) }),
				"phc_other_project",
				NOW,
			),
		).toBeUndefined();
		expect(
			visitorOf(request({ [DISTINCT_ID_HEADER]: "x".repeat(201) }), TOKEN, NOW),
		).toBeUndefined();
		expect(
			visitorOf(request({ [DISTINCT_ID_HEADER]: "a\u0085b\u009fc" }), TOKEN, NOW)?.distinctId,
		).toBe("abc");
	});
});

describe("isRandomId", () => {
	it("takes the browser library's and posthog-js's random UUIDs, and nothing else", () => {
		expect(isRandomId(ANONYMOUS)).toBe(true);
		expect(isRandomId(SESSION)).toBe(true);
		expect(isRandomId(ANONYMOUS.toUpperCase())).toBe(true);
		expect(isRandomId(crypto.randomUUID())).toBe(true);
		for (const id of [
			undefined,
			"",
			EMAIL,
			"visitor-1",
			"12345",
			// version 5, a name's hash, which anyone holding the name can make again
			"2ed6657d-e927-568b-95e1-2665a8aea6a2",
			// version 1, a time and a machine
			"6ba7b810-9dad-11d1-80b4-00c04fd430c8",
			`${ANONYMOUS}x`,
		]) {
			expect(isRandomId(id), String(id)).toBe(false);
		}
	});
});

describe("the span's attributes", () => {
	it("name the visitor by their anonymous id and session, as Issues reads them, and the release as plovent's", () => {
		expect(
			spanAttributes(
				{
					distinctId: EMAIL,
					anonymousId: ANONYMOUS,
					isIdentified: true,
					sessionId: SESSION,
					windowId: WINDOW,
					source: "headers",
				},
				{ name: "site", version: "1.4.0", commit: "abc123" },
			),
		).toEqual({
			"user.id": ANONYMOUS,
			"session.id": SESSION,
			"plovent.identified": true,
			"plovent.window_id": WINDOW,
			"plovent.release": "site@1.4.0",
			"plovent.commit": "abc123",
		});
		expect(spanAttributes(undefined, "1.4.0")).toEqual({ "plovent.release": "1.4.0" });
		expect(spanAttributes(undefined)).toEqual({});
	});

	it("never carry the distinct id, nor an id that is not random", () => {
		const visitors = [
			// identified, with no anonymous id known: a posthog-js page's
			{ distinctId: EMAIL, isIdentified: true, source: "posthog-cookie" as const },
			// a site that made its own anonymous ids, an email among them
			{ distinctId: EMAIL, anonymousId: EMAIL, isIdentified: false, source: "cookie" as const },
			{
				distinctId: "visitor-1",
				anonymousId: "visitor-1",
				isIdentified: false,
				sessionId: "session-1",
				windowId: "window-1",
				source: "headers" as const,
			},
		];
		for (const visitor of visitors) {
			const attributes = spanAttributes(visitor, "1.0");
			expect(attributes).toEqual({
				"plovent.identified": visitor.isIdentified,
				"plovent.release": "1.0",
			});
			expect(Object.values(attributes)).not.toContain(EMAIL);
		}
		// From the request itself: an email distinct id in the headers and the cookie
		const visitor = visitorOf(
			request({
				[DISTINCT_ID_HEADER]: EMAIL,
				[ANONYMOUS_ID_HEADER]: ANONYMOUS,
				[SESSION_ID_HEADER]: SESSION,
				cookie: cookieOf({ distinctId: EMAIL, isIdentified: true, anonymousId: ANONYMOUS }),
			}),
			TOKEN,
			NOW,
		);
		const attributes = spanAttributes(visitor);
		expect(attributes["user.id"]).toBe(ANONYMOUS);
		expect(JSON.stringify(attributes)).not.toContain("example.com");
	});

	it("are set on the active span, and never fail the request", async () => {
		const setAttributes = vi.fn();
		const tracing: TracingLike = { getActiveSpan: () => ({ isTraced: true, setAttributes }) };
		const visitor = visitorOf(
			request({ [DISTINCT_ID_HEADER]: ANONYMOUS, [ANONYMOUS_ID_HEADER]: ANONYMOUS }),
			TOKEN,
			NOW,
		);
		await annotateSpan(visitor, { tracing, release: "1.0" });
		expect(setAttributes).toHaveBeenCalledWith({
			"user.id": ANONYMOUS,
			"plovent.identified": false,
			"plovent.release": "1.0",
		});

		await expect(
			annotateSpan(visitor, {
				tracing: {
					getActiveSpan: () => {
						throw new Error("no span here");
					},
				},
			}),
		).resolves.toBeUndefined();
		// outside workerd there is no runtime tracing, and nothing is set
		await expect(annotateSpan(visitor)).resolves.toBeUndefined();
		const unused = vi.fn();
		await annotateSpan(visitor, { tracing: null });
		expect(unused).not.toHaveBeenCalled();
	});
});

describe("withRayTiming", () => {
	it("names the request's Ray ID in Server-Timing, beside what the response has", async () => {
		const response = withRayTiming(
			request({ "cf-ray": RAY }),
			new Response("ok", { status: 201, headers: { "server-timing": "db;dur=5" } }),
		);
		expect(response.status).toBe(201);
		expect(response.headers.get("server-timing")).toBe(`db;dur=5, cf-ray;desc="${RAY}"`);
		expect(await response.text()).toBe("ok");
	});

	it("leaves a response alone where the request has no Ray ID, or one that is not", () => {
		const original = new Response("ok");
		expect(withRayTiming(request(), original)).toBe(original);
		expect(withRayTiming(request({ "cf-ray": 'x";evil' }), original)).toBe(original);
	});
});

describe("bootstrapFor", () => {
	const visitor = { distinctId: "visitor-1", isIdentified: false, source: "cookie" } as const;

	it("is the visitor's flags as the page's bootstrap, asked of the deployment's /flags", async () => {
		const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => flagsAnswer());
		const script = await bootstrapFor(visitor, {
			projectToken: TOKEN,
			host: "https://plovent.example.com/",
			fetch: fetch as unknown as typeof globalThis.fetch,
		});
		const [asked] = fetch.mock.calls[0] ?? [];
		expect(asked instanceof Request ? asked.url : asked?.toString()).toBe(
			"https://plovent.example.com/posthog/flags/?v=3",
		);
		expect(script).toMatch(
			/^window\.__PLOVENT_BOOTSTRAP__=\{"distinctId":"visitor-1","isIdentified":false,"response":\{/,
		);
		const window: Record<string, unknown> = {};
		runInNewContext(script ?? "", { window });
		expect(window.__PLOVENT_BOOTSTRAP__).toMatchObject({
			distinctId: "visitor-1",
			response: { flags: { "new-checkout": { enabled: true } } },
		});
	});

	it("is nothing without a host, a visitor or an answer in time", async () => {
		const slow = vi.fn(
			(_input: RequestInfo | URL, init?: RequestInit) =>
				new Promise<Response>((resolve, reject) => {
					const timer = setTimeout(() => resolve(flagsAnswer()), 1_000);
					init?.signal?.addEventListener("abort", () => {
						clearTimeout(timer);
						reject(new Error("aborted"));
					});
				}),
		);
		const fetch = slow as unknown as typeof globalThis.fetch;
		expect(await bootstrapFor(visitor, { projectToken: TOKEN, fetch })).toBeUndefined();
		expect(
			await bootstrapFor(undefined, {
				projectToken: TOKEN,
				host: "https://plovent.example.com",
				fetch,
			}),
		).toBeUndefined();
		expect(
			await bootstrapFor(visitor, {
				projectToken: TOKEN,
				host: "https://plovent.example.com",
				fetch,
				bootstrap: { timeoutMs: 20 },
			}),
		).toBeUndefined();
		expect(
			await bootstrapFor(visitor, {
				projectToken: TOKEN,
				host: "https://plovent.example.com",
				fetch,
				bootstrap: false,
			}),
		).toBeUndefined();
	});
});

describe("handle", () => {
	it("serves the handler's response, with the Ray ID, whatever plovent could not do", async () => {
		const response = await handle(
			request({ "cf-ray": RAY, accept: "text/html" }),
			() =>
				new Response("<html><head></head></html>", { headers: { "content-type": "text/html" } }),
			{
				projectToken: TOKEN,
				host: "https://plovent.example.com",
				fetch: (() => Promise.reject(new Error("down"))) as unknown as typeof fetch,
				tracing: {
					getActiveSpan: () => {
						throw new Error("no tracing");
					},
				},
			},
		);
		expect(response.headers.get("server-timing")).toBe(`cf-ray;desc="${RAY}"`);
		expect(await response.text()).toBe("<html><head></head></html>");
	});

	it("asks for flags only for a known visitor's page", async () => {
		const fetch = vi.fn(async () => flagsAnswer());
		const options = {
			projectToken: TOKEN,
			host: "https://plovent.example.com",
			fetch: fetch as unknown as typeof globalThis.fetch,
			tracing: null,
		};
		const cookie = cookieOf({ distinctId: "visitor-1", isIdentified: false });
		await handle(
			request({ accept: "application/json", cookie }),
			() => new Response("{}"),
			options,
		);
		await handle(request({ accept: "text/html" }), () => new Response(""), options);
		await handle(
			request({ accept: "text/html", cookie }, { method: "POST" }),
			() => new Response(""),
			options,
		);
		expect(fetch).not.toHaveBeenCalled();
		await handle(request({ accept: "text/html", cookie }), () => new Response(""), options);
		expect(fetch).toHaveBeenCalledTimes(1);
	});
});
