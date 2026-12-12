/**
 * `@plovent/worker` in Node: whom a request is for, what goes on its span,
 * the Ray ID in `Server-Timing`, and the flags a returning visitor's page is
 * written with. Writing them into the page needs `HTMLRewriter`, which is
 * workerd's: test/handle.test.ts.
 */

import { identityCookieName, serializeIdentityCookie } from "@plovent/browser/cookie";
import { localFeed, type StoredFlag } from "@plovent/flags";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	ANONYMOUS_ID_HEADER,
	annotateSpan,
	bootstrapFor,
	carriesCredentials,
	consentOf,
	consentRequirement,
	countryOf,
	deploymentFetch,
	DISTINCT_ID_HEADER,
	FLAGS_PAUSE_MS,
	firstVisitCookie,
	firstVisitor,
	flagsPlan,
	forgetConsentRequirements,
	handle,
	isRandomId,
	LOCAL_FEED_STALE_MS,
	LOCAL_FEED_TTL_MS,
	mayKeep,
	oneVisitors,
	privateCacheControl,
	projectConfig,
	SESSION_ID_HEADER,
	settle,
	spanAttributes,
	spanTraceId,
	storable,
	type TracingLike,
	variantVector,
	viewDigest,
	visitorOf,
	type WorkerOptions,
	WINDOW_ID_HEADER,
	withRayTiming,
} from "./index.ts";

const TOKEN = "phc_worker_test";
const NOW = 1_760_000_000_000;

/** A fetch's URL, however it was given. */
const urlOf = (input: unknown): string =>
	input instanceof Request ? input.url : input instanceof URL ? input.href : (input as string);

// What one test learnt of the deployment, or a pause it caused, is no other's.
afterEach(() => {
	forgetConsentRequirements();
	vi.useRealTimers();
});
const RAY = "8d3f2c1b7a9e1234-LHR";
const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";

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

const HOST = "https://plovent.example.com";
/** A flag on for everyone: a 100% rollout. */
const alwaysOn = (key: string, id = 1): StoredFlag => ({
	id,
	key,
	name: "",
	active: true,
	deleted: false,
	version: 1,
	evaluation_runtime: "all",
	evaluation_contexts: [],
	created_at: 0,
	updated_at: 0,
	created_by: "admin",
	filters: {
		version: 2,
		return_type: "boolean",
		default_value: false,
		rules: [
			{
				id: `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`,
				rule_type: "percentage_rollout",
				targeting: { properties: [] },
				rollout_percentage: 100,
				on_rollout_miss: "return_default",
				assignment_algorithm: "sha1_60_v1",
				seed: `seed-${id}`,
				value: true,
			},
		],
	},
});
/** The project's local flags feed, as `GET /v0/flags/local` gives it. */
const feedOf = (flags: StoredFlag[]) =>
	JSON.parse(
		JSON.stringify(
			localFeed(
				{ flags, groupTypes: {}, cookielessExperiments: {} },
				{
					id: "default",
					timezone: "UTC",
					weekStart: "sunday",
					consent: { required: ["DE"], unknown_country: true },
				},
			),
		),
	) as unknown;
/** Remote config, its consent rule among it. */
const configOf = (hasFeatureFlags = true) => ({
	hasFeatureFlags,
	consent: { required: false, country: "US", rule: { required: ["DE"], unknown_country: true } },
});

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

	it("knows a bot by what its request says for certain, and nothing else", () => {
		const cookie = cookieOf({ distinctId: ANONYMOUS, isIdentified: false, anonymousId: ANONYMOUS });
		const bot = visitorOf(
			request({
				cookie,
				"user-agent": "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
			}),
			TOKEN,
			NOW,
		);
		expect(bot).toMatchObject({ distinctId: ANONYMOUS, bot: true });
		const person = visitorOf(
			request({
				cookie,
				"user-agent":
					"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
			}),
			TOKEN,
			NOW,
		);
		expect(person).not.toHaveProperty("bot");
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

describe("a first visit's visitor, made here", () => {
	const consent = (choice: "granted" | "denied" | "pending", required: boolean | undefined) => ({
		choice,
		required,
		country: "US",
		mayRead: choice === "granted" || (choice === "pending" && required === false),
	});

	it("is a random id, version 7, as the browser library makes a new visitor's", () => {
		const made = firstVisitor(NOW);
		expect(isRandomId(made.distinctId)).toBe(true);
		expect(made.distinctId[14]).toBe("7");
		expect(made).toEqual({
			distinctId: made.distinctId,
			anonymousId: made.distinctId,
			isIdentified: false,
			source: "new",
		});
		expect(firstVisitor(NOW).distinctId).not.toBe(made.distinctId);
	});

	it("is kept only where the browser library would keep its own", () => {
		const page = request();
		// Consent handled: a yes, or no need to ask.
		expect(mayKeep(page, TOKEN, consent("granted", true))).toBe(true);
		expect(mayKeep(page, TOKEN, consent("pending", false))).toBe(true);
		expect(mayKeep(page, TOKEN, consent("pending", true))).toBe(false);
		// The rule not had yet: taken as asked.
		expect(mayKeep(page, TOKEN, consent("pending", undefined))).toBe(false);
		expect(mayKeep(page, TOKEN, consent("denied", false))).toBe(false);
		// Consent not handled: kept, but never for a no or a browser's privacy signal.
		expect(mayKeep(page, TOKEN, undefined)).toBe(true);
		expect(mayKeep(request({ cookie: `__ph_opt_in_out_${TOKEN}=0` }), TOKEN, undefined)).toBe(
			false,
		);
		expect(mayKeep(request({ "sec-gpc": "1" }), TOKEN, undefined)).toBe(false);
		expect(mayKeep(request({ "sec-gpc": "1" }), TOKEN, consent("pending", false))).toBe(false);
	});

	it("is kept in the identity cookie the browser library and the next page read", () => {
		const made = firstVisitor(NOW);
		const line = firstVisitCookie(made, TOKEN, "https://site.example.com/pricing");
		expect(line).toBe(
			`${cookieOf({ distinctId: made.distinctId, isIdentified: false })}; Path=/; Max-Age=31536000; SameSite=Lax; Secure`,
		);
		expect(visitorOf(request({ cookie: line.split(";")[0] as string }), TOKEN)).toMatchObject({
			distinctId: made.distinctId,
			anonymousId: made.distinctId,
			isIdentified: false,
			source: "cookie",
		});
		// Not `Secure` on a plain http page, which would not keep it.
		expect(firstVisitCookie(made, TOKEN, "http://localhost:8787/")).not.toContain("Secure");
	});
});

describe("a page showing a variant, kept by its variants", () => {
	it("is keyed by its variants, whatever order they come in, and the control's page by none", () => {
		expect(variantVector({})).toBe("");
		const one = variantVector({ hero: "bold", pricing: "annual" });
		expect(one).toBe(variantVector({ pricing: "annual", hero: "bold" }));
		expect(one).toMatch(/^[A-Za-z0-9_-]+$/u);
		expect(JSON.parse(Buffer.from(one, "base64url").toString())).toEqual([
			"hero:bold",
			"pricing:annual",
		]);
		expect(variantVector({ hero: "bold" })).not.toBe(one);
	});

	it("is keyed by its view too: what the page could render, in any order, and nothing else", async () => {
		const view = {
			experiments: {
				hero: { variant: "bold", value: { headline: "Ship faster", size: 2 } },
				pricing: { variant: "control", value: "control", control: true as const },
			},
		};
		const digest = await viewDigest(view);
		expect(digest).toMatch(/^[A-Za-z0-9_-]{22}$/u);
		// SHA-256 of the view as JSON with its keys sorted, its first 16 bytes.
		const { createHash } = await import("node:crypto");
		expect(digest).toBe(
			createHash("sha256")
				.update(
					'{"hero":{"value":{"headline":"Ship faster","size":2},"variant":"bold"},"pricing":{"control":true,"value":"control","variant":"control"}}',
				)
				.digest()
				.subarray(0, 16)
				.toString("base64url"),
		);
		// The same view however its keys come, and a field left undefined as one left out.
		expect(
			await viewDigest({
				experiments: {
					pricing: { control: true, value: "control", variant: "control", payload: undefined },
					hero: { value: { size: 2, headline: "Ship faster" }, variant: "bold" },
				},
			}),
		).toBe(digest);
		// Anything the page could render of it is another key.
		const edits = [
			{ ...view.experiments, hero: { variant: "bold", value: { headline: "Ship", size: 2 } } },
			{ ...view.experiments, hero: { ...view.experiments.hero, payload: { color: "red" } } },
			{ ...view.experiments, hero: { variant: "bolder", value: view.experiments.hero.value } },
			{
				...view.experiments,
				checkout: { variant: "control", value: "control", control: true as const },
			},
			{ hero: view.experiments.hero },
		];
		const digests = await Promise.all(edits.map((experiments) => viewDigest({ experiments })));
		expect(new Set([digest, ...digests]).size).toBe(edits.length + 1);
		expect(await viewDigest(undefined)).toBe(await viewDigest({ experiments: {} }));
	});

	it("is kept only where the handler lets a shared cache keep it", () => {
		const html = (headers: Record<string, string>, status = 200) =>
			new Response("<html></html>", {
				status,
				headers: { "content-type": "text/html; charset=utf-8", ...headers },
			});
		expect(storable(html({ "cache-control": "public, max-age=60" }))).toBe(true);
		expect(storable(html({ "cache-control": "s-maxage=60" }))).toBe(true);
		expect(storable(html({ "cache-control": "s-maxage=60", vary: "accept-encoding" }))).toBe(true);
		// A shared cache reads `s-maxage` over `max-age`.
		expect(storable(html({ "cache-control": "public, max-age=0, s-maxage=60" }))).toBe(true);
		for (const [what, response] of [
			["no caching said", html({})],
			["the browser's own", html({ "cache-control": "max-age=60" })],
			// Stale at once, which `caches.default` keeps not at all: Cloudflare's static assets' own.
			["stale at once", html({ "cache-control": "public, max-age=0, must-revalidate" })],
			[
				"stale at once to a shared cache",
				html({ "cache-control": "public, max-age=60, s-maxage=0" }),
			],
			["a lifetime no cache reads", html({ "cache-control": "public, max-age=soon" })],
			["private", html({ "cache-control": "private, s-maxage=60" })],
			["no-store", html({ "cache-control": "public, no-store" })],
			["no-cache", html({ "cache-control": "s-maxage=60, no-cache" })],
			["a cookie", html({ "cache-control": "public", "set-cookie": "a=1" })],
			["a Vary", html({ "cache-control": "public", vary: "Accept-Encoding, Cookie" })],
			["a 404", html({ "cache-control": "public" }, 404)],
			[
				"a nonce",
				html({ "cache-control": "public", "content-security-policy": "script-src 'nonce-a1'" }),
			],
			[
				"a nonce reported only",
				html({
					"cache-control": "public",
					"content-security-policy-report-only": "script-src 'nonce-a1'",
				}),
			],
			[
				"not a page",
				new Response("{}", {
					headers: { "content-type": "application/json", "cache-control": "public" },
				}),
			],
		] as const) {
			expect(storable(response), what).toBe(false);
		}
		expect(
			storable(html({ "cache-control": "public", "content-security-policy": "script-src 'self'" })),
		).toBe(true);
	});

	it("is given to no request carrying the site's own cookies or credentials", () => {
		const asked = (headers: Record<string, string>) =>
			new Request("https://site.example.com/", { headers });
		const token = "phc_x";
		for (const cookie of [
			"",
			`plovent_${token}=%7B%22d%22%3A%22a%22%7D`,
			`__ph_opt_in_out_${token}=1; ph_${token}_posthog=%7B%7D`,
			"__cf_bm=x; _cfuvid=y; cf_clearance=z; __cflb=w",
		]) {
			expect(carriesCredentials(asked(cookie ? { cookie } : {})), cookie).toBe(false);
		}
		for (const headers of [
			{ cookie: `plovent_${token}=x; session=1` } as Record<string, string>,
			{ cookie: "sid" },
			{ cookie: "_ga=GA1.1.1; session=1" },
			{ authorization: "Bearer t" },
		]) {
			expect(carriesCredentials(asked(headers)), JSON.stringify(headers)).toBe(true);
		}
	});

	it("passes over the well-known analytics and ad cookies a page's scripts set, and what the site says", () => {
		const asked = (cookie: string) =>
			new Request("https://site.example.com/", { headers: { cookie } });
		// As a paid visitor's browser carries them: Google's, Meta's, Microsoft's, HubSpot's and the rest.
		const analytics = [
			"_ga=GA1.1.123.456",
			"_ga_ABC123XYZ=GS1.1.1700000000.1.0.1700000000.0.0.0",
			"_gid=GA1.2.789.012",
			"_gat=1",
			"_gat_UA-1-1=1",
			"__utma=1.2.3.4.5.6",
			"_dc_gtm_UA-1-1=1",
			"_gcl_au=1.1.123.456",
			"_gcl_aw=GCL.1700000000.Cj0KCQ",
			"_fbp=fb.1.1700000000000.123",
			"_fbc=fb.1.1700000000000.IwAR",
			"_uetsid=abc",
			"_uetvid=def",
			"_clck=x|2|f|0|1",
			"_clsk=y|1700000000000|1|1|z",
			"_hjSessionUser_123=eyJ",
			"_hjSession_123=eyJ",
			"hubspotutk=0123456789abcdef",
			"__hstc=1.2.3",
			"__hssc=1.2.3",
			"__hssrc=1",
			"_ttp=abc",
			"ttcsid=1700000000000.1.1700000000000",
			"ttcsid_C123=1700000000000.1.1700000000000",
			"_rdt_uuid=1700000000000.abc",
			"_rdt_cid=abc",
			"li_fat_id=abc",
			"li_giant=abc",
			"_pin_unauth=dWlk",
			"_scid=abc",
			"_scid_r=abc",
			"_sctr=1|1700000000000",
			"ajs_anonymous_id=abc",
			"ajs_user_id=abc",
			"mp_0123456789abcdef_mixpanel=%7B%7D",
			"amp_a1b2c3=abc",
			"AMP_a1b2c3d4e5=abc",
			"AMP_MKTG_a1b2c3d4e5=abc",
			"_hp2_id.123=%7B%7D",
			"_hp2_ses_props.123=%7B%7D",
			"_pk_id.1.1fff=abc",
			"_pk_ses.1.1fff=1",
		];
		for (const cookie of analytics) expect(carriesCredentials(asked(cookie)), cookie).toBe(false);
		expect(carriesCredentials(asked(analytics.join("; ")))).toBe(false);
		// The site's own, and lookalikes of no analytics tool's, still count.
		for (const cookie of [
			"session=1",
			"_gaming=1",
			"li_at=1",
			"mp_session=1",
			"hub=1",
			"amplitude=1",
		]) {
			expect(carriesCredentials(asked(`_ga=GA1.1.1; ${cookie}`)), cookie).toBe(true);
		}
		// What the site passes over besides, or the cookies its handler reads, those alone counting.
		expect(carriesCredentials(asked("_ga=1; theme=dark"), { ignore: ["theme"] })).toBe(false);
		expect(carriesCredentials(asked("ab_seen=1; ab_x=2"), { ignore: ["ab_*"] })).toBe(false);
		expect(carriesCredentials(asked("ab_seen=1; theme=dark"), { ignore: ["ab_*"] })).toBe(true);
		const reads = { reads: ["sid", "auth_*"] };
		expect(carriesCredentials(asked("theme=dark; consent=yes; _fbp=1"), reads)).toBe(false);
		expect(carriesCredentials(asked("theme=dark; sid=abc"), reads)).toBe(true);
		expect(carriesCredentials(asked("auth_token=abc"), reads)).toBe(true);
		// Plovent's own never count, nor do credentials ever pass.
		expect(carriesCredentials(asked(`plovent_phc_x=1`), { reads: ["plovent_*"] })).toBe(false);
		expect(
			carriesCredentials(
				new Request("https://site.example.com/", { headers: { authorization: "Bearer t" } }),
				{
					reads: ["sid"],
				},
			),
		).toBe(true);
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
	it("name the visitor by their anonymous id and session, as Issues reads them, and the release as Plovent's", () => {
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
		expect(withRayTiming(request(), original, "0".repeat(32))).toBe(original);
		expect(withRayTiming(request(), original, 'x";evil')).toBe(original);
	});

	it("names the Worker's trace id beside it, and alone where there is no Ray ID", () => {
		expect(
			withRayTiming(request({ "cf-ray": RAY }), new Response("ok"), TRACE).headers.get(
				"server-timing",
			),
		).toBe(`cf-ray;desc="${RAY}", cf-trace;desc="${TRACE}"`);
		expect(withRayTiming(request(), new Response("ok"), TRACE).headers.get("server-timing")).toBe(
			`cf-trace;desc="${TRACE}"`,
		);
	});
});

describe("spanTraceId", () => {
	const span = (traceId: string | undefined) => ({
		setAttributes: () => undefined,
		spanContext: () => ({ traceId }),
	});

	it("is the active span's trace id, none where observability is off or the runtime has none", async () => {
		await expect(spanTraceId({ tracing: { getActiveSpan: () => span(TRACE) } })).resolves.toBe(
			TRACE,
		);
		// all zeros: observability off for the Worker
		await expect(
			spanTraceId({ tracing: { getActiveSpan: () => span("0".repeat(32)) } }),
		).resolves.toBeUndefined();
		// a runtime from before spanContext()
		await expect(
			spanTraceId({ tracing: { getActiveSpan: () => ({ setAttributes: () => undefined }) } }),
		).resolves.toBeUndefined();
		await expect(
			spanTraceId({
				tracing: {
					getActiveSpan: () => {
						throw new Error("no span here");
					},
				},
			}),
		).resolves.toBeUndefined();
		await expect(spanTraceId({ tracing: null })).resolves.toBeUndefined();
		await expect(spanTraceId()).resolves.toBeUndefined();
	});

	it("is named in the response's Server-Timing by handle()", async () => {
		const response = await handle(request({ "cf-ray": RAY }), () => new Response("ok"), {
			projectToken: TOKEN,
			consent: false,
			tracing: { getActiveSpan: () => span(TRACE) },
		});
		expect(response.headers.get("server-timing")).toBe(
			`cf-ray;desc="${RAY}", cf-trace;desc="${TRACE}"`,
		);
	});
});

describe("a page that is one visitor's", () => {
	it("says so in its Cache-Control, keeping what it said of anyone's own cache", () => {
		expect(privateCacheControl(null)).toBe("private");
		expect(privateCacheControl("")).toBe("private");
		expect(privateCacheControl("public, max-age=300")).toBe("private, max-age=300");
		expect(privateCacheControl("Public,S-MaxAge=600 , max-age=0, must-revalidate")).toBe(
			"private, max-age=0, must-revalidate",
		);
		expect(privateCacheControl("no-store")).toBe("private, no-store");
		expect(privateCacheControl("private, no-cache")).toBe("private, no-cache");
		// Not a directive of that name: kept.
		expect(privateCacheControl("publicity=1, max-age=5")).toBe("private, publicity=1, max-age=5");
	});

	it("leaves no field list on private, which would leave the rest shared, and cuts at no comma inside a list", () => {
		expect(privateCacheControl('private="set-cookie, x-user", max-age=60')).toBe(
			"private, max-age=60",
		);
		expect(privateCacheControl('no-cache="set-cookie, x-user", public, max-age=60')).toBe(
			'private, no-cache="set-cookie, x-user", max-age=60',
		);
		expect(privateCacheControl('ext="a \\", public", s-maxage=1')).toBe(
			'private, ext="a \\", public"',
		);
	});

	it("drops a CDN's own caching headers and weakens a strong ETag, the rest as it was", async () => {
		const response = oneVisitors(
			new Response("<html></html>", {
				status: 203,
				headers: {
					"content-type": "text/html",
					"cache-control": "public, max-age=300",
					"cdn-cache-control": "max-age=600",
					"vercel-cdn-cache-control": "max-age=600",
					"surrogate-control": "max-age=600",
					// Not a CDN's: kept.
					"x-cdn-cache-control-note": "kept",
					etag: '"abc"',
					"x-site": "kept",
				},
			}),
		);
		expect(response.status).toBe(203);
		expect(Object.fromEntries(response.headers)).toEqual({
			"content-type": "text/html",
			"cache-control": "private, max-age=300",
			"x-cdn-cache-control-note": "kept",
			etag: 'W/"abc"',
			"x-site": "kept",
		});
		expect(await response.text()).toBe("<html></html>");
		expect(
			oneVisitors(new Response(null, { headers: { etag: 'W/"abc"' } })).headers.get("etag"),
		).toBe('W/"abc"');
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
		expect(fetch.mock.calls.map(([asked]) => urlOf(asked))).toContain(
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

	it("asks /flags nothing for a bot's page: its browser, where it runs one, is shown the control there", async () => {
		const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => flagsAnswer());
		const script = await bootstrapFor(
			{ ...visitor, bot: true },
			{
				projectToken: TOKEN,
				host: "https://plovent.example.com/",
				fetch: fetch as unknown as typeof globalThis.fetch,
			},
		);
		expect(script).toBeUndefined();
		expect(fetch.mock.calls.filter(([asked]) => urlOf(asked).includes("/flags/"))).toEqual([]);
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
	it("serves the handler's response, with the Ray ID, whatever Plovent could not do", async () => {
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
		expect(response.headers.get("server-timing")).toMatch(
			new RegExp(
				`^cf-ray;desc="${RAY}", plovent;dur=\\d+\\.\\d;desc="consent assumed required, flags not asked"$`,
				"u",
			),
		);
		expect(await response.text()).toBe("<html><head></head></html>");
	});

	it("sends /flags the page, and what it read of the visitor's own request, which /flags cannot", async () => {
		const fetch = vi.fn(async () => flagsAnswer());
		const page = request({
			accept: "text/html",
			cookie: cookieOf({ distinctId: "visitor-1", isIdentified: false }),
			referer: "https://news.example/story/1",
			"accept-language": "fr-FR,fr;q=0.9",
		});
		const url = new URL(page.url);
		url.search = "?utm_source=news&fbclid=xyz";
		const asked = new Request(url, page);
		Object.defineProperty(asked, "cf", { value: { country: "FR", regionCode: "IDF" } });
		await handle(asked, () => new Response(""), {
			projectToken: TOKEN,
			host: "https://plovent.example.com",
			fetch: fetch as unknown as typeof globalThis.fetch,
			tracing: null,
			consent: false,
		});
		const call = fetch.mock.calls.find((made) =>
			String((made as unknown[])[0]).includes("/flags/"),
		) as unknown[];
		const body = JSON.parse((call[1] as RequestInit).body as string) as Record<string, unknown>;
		expect(body.page).toEqual({
			url: "https://site.example.com/?utm_source=news&fbclid=1",
			referrer: "https://news.example",
			returning: true,
		});
		expect(body.person_properties).toEqual({
			"$request.country": "FR",
			"$request.is_eu": true,
			"$request.region": "IDF",
			"$request.language": "fr",
			"$request.bot": false,
		});
		// Where the site's browser asks with `geoip_disable`, so does this, and sends no place.
		fetch.mockClear();
		await handle(asked, () => new Response(""), {
			projectToken: TOKEN,
			host: "https://plovent.example.com",
			fetch: fetch as unknown as typeof globalThis.fetch,
			tracing: null,
			consent: false,
			disableGeoip: true,
		});
		const unplaced = fetch.mock.calls.find((made) =>
			String((made as unknown[])[0]).includes("/flags/"),
		) as unknown[];
		const sent = JSON.parse((unplaced[1] as RequestInit).body as string) as Record<string, unknown>;
		expect(sent.geoip_disable).toBe(true);
		expect(sent.person_properties).toEqual({ "$request.language": "fr", "$request.bot": false });
	});

	it("asks for flags only for a visitor's page: a known one's, or a first visit's made here", async () => {
		const fetch = vi.fn(async () => flagsAnswer());
		const options = {
			projectToken: TOKEN,
			host: "https://plovent.example.com",
			fetch: fetch as unknown as typeof globalThis.fetch,
			tracing: null,
			// Flags alone: consent is the next block's.
			consent: false as const,
		};
		const cookie = cookieOf({ distinctId: "visitor-1", isIdentified: false });
		await handle(
			request({ accept: "application/json", cookie }),
			() => new Response("{}"),
			options,
		);
		await handle(request({ accept: "text/html" }), () => new Response(""), {
			...options,
			bootstrap: { firstVisit: false },
		});
		await handle(
			request({ accept: "text/html", cookie }, { method: "POST" }),
			() => new Response(""),
			options,
		);
		expect(fetch).not.toHaveBeenCalled();
		await handle(request({ accept: "text/html", cookie }), () => new Response(""), options);
		const flagCalls = () =>
			fetch.mock.calls
				.filter((call) => String((call as unknown[])[0]).includes("/flags/"))
				.map(
					(call) =>
						(
							JSON.parse(
								String((call as unknown[])[1] && ((call as unknown[])[1] as RequestInit).body),
							) as { distinct_id: string }
						).distinct_id,
				);
		expect(flagCalls()).toEqual(["visitor-1"]);
		// A first visit, where the site handles consent itself: no one is made unless it says so.
		await handle(request({ accept: "text/html" }), () => new Response(""), options);
		expect(flagCalls()).toHaveLength(1);
		// Said so: asked for the visitor made here.
		await handle(request({ accept: "text/html" }), () => new Response(""), {
			...options,
			bootstrap: { firstVisit: true },
		});
		expect(flagCalls()).toHaveLength(2);
		expect(isRandomId(flagCalls()[1])).toBe(true);
	});
});

describe("consent", () => {
	/** The deployment: remote config's `consent`, its rule among it, as API.md §5.46 has it; none from an older one. */
	const deployment = (
		rule: { required: boolean | string[]; unknown_country: boolean; signal?: string } | null,
	) => {
		const asked: string[] = [];
		const fetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = new URL(input instanceof Request ? input.url : input.toString());
			asked.push(`${url.pathname}${url.search}`);
			if (url.pathname.endsWith("/config")) {
				return Response.json(
					{
						supportedCompression: ["gzip-js"],
						...(rule ? { consent: { required: true, country: "NL", rule } } : {}),
					},
					{ headers: { "cache-control": "public, max-age=300" } },
				);
			}
			return flagsAnswer();
		});
		return { fetch: fetch as unknown as typeof globalThis.fetch, asked, calls: fetch };
	};
	const NOT_US = { required: ["DE", "FR", "GB"], unknown_country: true };
	/** The project's rule had, as a page before this one would have had it. */
	const known = async (options: { projectToken: string; host: string; fetch: typeof fetch }) => {
		projectConfig(options);
		await settle();
	};
	const page = (headers: Record<string, string> = {}) =>
		request({ accept: "text/html", "cf-ray": RAY, ...headers });
	const html = () =>
		new Response("<!doctype html><html><head><title>Site</title></head><body></body></html>", {
			headers: { "content-type": "text/html; charset=utf-8" },
		});
	const cookie = cookieOf({ distinctId: "visitor-1", isIdentified: false });

	afterEach(() => forgetConsentRequirements());

	it("reads the visitor's country as the deployment does, and the answer the browser library keeps", async () => {
		expect(countryOf(request({ "cf-ipcountry": "de" }))).toBe("DE");
		expect(countryOf(request({ "cf-ipcountry": "XX" }))).toBeNull();
		expect(countryOf(request({ "cf-ipcountry": "T1" }))).toBeNull();
		const { fetch } = deployment({ required: true, unknown_country: true });
		const options = { projectToken: TOKEN, host: HOST, fetch };
		expect(
			await consentOf(request({ cookie: `__ph_opt_in_out_${TOKEN}=1` }), options),
		).toMatchObject({
			choice: "granted",
			mayRead: true,
			required: undefined,
			decidedBy: "answered",
		});
		expect(
			await consentOf(request({ cookie: `__ph_opt_in_out_${TOKEN}=0` }), options),
		).toMatchObject({ choice: "denied", mayRead: false });
		// Global Privacy Control is a no, whatever was kept.
		expect(
			await consentOf(request({ cookie: `__ph_opt_in_out_${TOKEN}=1`, "sec-gpc": "1" }), options),
		).toMatchObject({ choice: "denied", signal: "gpc", mayRead: false });
	});

	it("reads the answer about advertising kept beside it, a no wherever the answer is", async () => {
		const { fetch } = deployment({ required: true, unknown_country: true });
		const options = { projectToken: TOKEN, host: HOST, fetch };
		const yes = `__ph_opt_in_out_${TOKEN}=1`;
		expect(
			await consentOf(request({ cookie: `${yes}; __ph_opt_in_out_${TOKEN}_ads=1` }), options),
		).toMatchObject({ choice: "granted", advertising: "granted" });
		expect(
			await consentOf(request({ cookie: `${yes}; __ph_opt_in_out_${TOKEN}_ads=0` }), options),
		).toMatchObject({ advertising: "denied" });
		expect(await consentOf(request({ cookie: yes }), options)).toMatchObject({
			advertising: "pending",
		});
		expect(
			await consentOf(
				request({ cookie: `__ph_opt_in_out_${TOKEN}=0; __ph_opt_in_out_${TOKEN}_ads=1` }),
				options,
			),
		).toMatchObject({ choice: "denied", advertising: "denied" });
		expect(
			await consentOf(
				request({ cookie: `${yes}; __ph_opt_in_out_${TOKEN}_ads=1`, "sec-gpc": "1" }),
				options,
			),
		).toMatchObject({ advertising: "denied" });
	});

	it("decides for any country by the project's rule, had once and kept: never waiting", async () => {
		const { fetch, asked } = deployment(NOT_US);
		const options = { projectToken: TOKEN, host: HOST, fetch };
		// The first page goes on at once: asked, until the rule is had behind it.
		expect(await consentOf(request({ "cf-ipcountry": "US", cookie }), options)).toMatchObject({
			choice: "pending",
			required: undefined,
			mayRead: false,
			decidedBy: "assumed required",
		});
		await settle();
		expect(await consentOf(request({ "cf-ipcountry": "US" }), options)).toMatchObject({
			choice: "pending",
			required: false,
			country: "US",
			mayRead: true,
			decidedBy: "cached",
		});
		expect(await consentOf(request({ "cf-ipcountry": "DE" }), options)).toMatchObject({
			required: true,
			mayRead: false,
		});
		// Unknown, by the rule's word on it.
		expect(await consentOf(request(), options)).toMatchObject({ country: null, required: true });
		expect(consentRequirement("JP", options)).toBe(false);
		// One ask, of no country: the rule is the same for every one.
		expect(asked).toEqual([`/posthog/array/${TOKEN}/config`]);
	});

	it("takes a visitor as asked where the deployment gives no rule", async () => {
		const { fetch } = deployment(null);
		const options = { projectToken: TOKEN, host: HOST, fetch };
		await known(options);
		expect(consentRequirement("US", options)).toBeUndefined();
		expect(await consentOf(request({ "cf-ipcountry": "US", cookie }), options)).toMatchObject({
			required: undefined,
			mayRead: false,
			decidedBy: "assumed required",
		});
	});

	it("leaves the deployment unasked where the site asks everyone, or no one", async () => {
		const { fetch, calls } = deployment({ required: true, unknown_country: true });
		expect(
			await consentOf(request(), {
				projectToken: TOKEN,
				host: HOST,
				fetch,
				consent: { ask: "required" },
			}),
		).toMatchObject({ required: true, mayRead: false, decidedBy: "set" });
		expect(
			await consentOf(request(), {
				projectToken: TOKEN,
				host: HOST,
				fetch,
				consent: { ask: "none" },
			}),
		).toMatchObject({ required: false, mayRead: true });
		expect(calls).not.toHaveBeenCalled();
	});

	it("reads no identity cookie of a visitor who must be asked, and tells the page what was decided", async () => {
		const { fetch, asked } = deployment(NOT_US);
		await known({ projectToken: TOKEN, host: HOST, fetch });
		const response = await handle(page({ "cf-ipcountry": "DE", cookie }), html, {
			projectToken: TOKEN,
			host: HOST,
			fetch,
			tracing: null,
			// What is asked, without the page served counted after it.
			servedPages: false,
		});
		const text = await response.text();
		if (typeof HTMLRewriter !== "undefined") {
			expect(text).toContain(
				'window.__PLOVENT_BOOTSTRAP__={"consent":{"required":true,"country":"DE"}};',
			);
		}
		// The rule was had once; no flags were asked, for no one was read.
		expect(asked).toEqual([`/posthog/array/${TOKEN}/config`]);
	});

	it("says how a visitor not yet answered is counted, from the local flags feed as kept, never waiting for it", async () => {
		const RULE = { required: ["GB", "FR", "DE"], unknown_country: true };
		const asked: string[] = [];
		const fetch = (async (input: RequestInfo | URL) => {
			const url = new URL(urlOf(input));
			asked.push(url.pathname);
			if (url.pathname === "/v0/flags/local") {
				return Response.json({ ...(feedOf([]) as object), consent: RULE });
			}
			return Response.json(
				{ hasFeatureFlags: false, consent: { required: false, country: "US", rule: RULE } },
				{ headers: { "cache-control": "public, max-age=300" } },
			);
		}) as typeof globalThis.fetch;
		const options = {
			projectToken: TOKEN,
			host: "https://count.plovent.example.com",
			fetch,
			flagsToken: "phx_local",
		};
		await known(options);
		const from = (country: string, headers: Record<string, string> = {}) =>
			consentOf(request({ "cf-ipcountry": country, ...headers }), options);
		const script = (consent: object) => `window.__PLOVENT_BOOTSTRAP__=${JSON.stringify(consent)};`;
		// What a request says of their consent names no counting: the feed is not its to read.
		expect((await from("GB")).count).toBeUndefined();
		expect(asked).not.toContain("/v0/flags/local");
		// Before the feed is had, the page is told whether to ask, and its browser hears the rest.
		expect(await bootstrapFor(undefined, options, await from("GB"))).toBe(
			script({ consent: { required: true, country: "GB" } }),
		);
		await settle();
		expect(asked).toContain("/v0/flags/local");
		// Had: each country as the feed's rule counts it, a strict one page by page.
		for (const [country, required, count] of [
			["GB", true, "cookie"],
			["FR", true, "hash"],
			["DE", true, "pages"],
			["US", false, "hash"],
		] as const) {
			// The feed's rule is from before `before_answer`: by country, as its deployment counts.
			expect(await bootstrapFor(undefined, options, await from(country)), country).toBe(
				script({ consent: { required, country, count, before_answer: "by_country" } }),
			);
		}
		// One that says it already is left as it says.
		expect(await bootstrapFor(undefined, options, { ...(await from("GB")), count: "none" })).toBe(
			script({ consent: { required: true, country: "GB", count: "none" } }),
		);
		// An answer, theirs or their browser's, leaves no counting to tell.
		const everyone = { ...options, consent: { ask: "required" as const } };
		const answers: Array<Record<string, string>> = [
			{ cookie: `__ph_opt_in_out_${TOKEN}=1` },
			{ cookie: `__ph_opt_in_out_${TOKEN}=0` },
			{ "sec-gpc": "1" },
		];
		for (const headers of answers) {
			const consent = await consentOf(request({ "cf-ipcountry": "GB", ...headers }), everyone);
			expect(await bootstrapFor(undefined, everyone, consent)).toBe(
				script({ consent: { required: true, country: "GB" } }),
			);
		}
		// Nor is it told where the site turns the feed off.
		expect(await bootstrapFor(undefined, { ...options, localFlags: false }, await from("GB"))).toBe(
			script({ consent: { required: true, country: "GB" } }),
		);
		await settle();
	});

	it("bootstraps a visitor who need not be asked, and one who said yes, but never the sentinel", async () => {
		const { fetch, asked } = deployment({ required: false, unknown_country: false });
		await known({ projectToken: TOKEN, host: HOST, fetch });
		const script = await bootstrapFor(
			{ distinctId: "visitor-1", isIdentified: false, source: "cookie" },
			{ projectToken: TOKEN, host: HOST, fetch },
			await consentOf(request({ "cf-ipcountry": "US", cookie }), {
				projectToken: TOKEN,
				host: HOST,
				fetch,
			}),
		);
		expect(script).toMatch(
			/"distinctId":"visitor-1".*"consent":\{"required":false,"country":"US"\}/,
		);
		const sentinel = await bootstrapFor(
			{ distinctId: "$posthog_cookieless", isIdentified: false, source: "cookie" },
			{ projectToken: TOKEN, host: HOST, fetch },
		);
		expect(sentinel).toBeUndefined();
		expect(asked.filter((path) => path.includes("/flags"))).toHaveLength(1);
		// Nor does a page's sentinel header name anyone.
		expect(
			visitorOf(request({ "x-plovent-distinct-id": "$posthog_cookieless" }), TOKEN, NOW),
		).toBeUndefined();
	});

	it("records no view of a visitor with Global Privacy Control where they are asked and the project takes it as a no, and does elsewhere", async () => {
		const { fetch, asked } = deployment({ ...NOT_US, signal: "refuse" });
		const options = {
			projectToken: TOKEN,
			host: HOST,
			fetch,
			pageviews: true,
			bootstrap: false,
			serverTiming: false,
			tracing: null,
		} as const;
		await known(options);
		const views = () => asked.filter((path) => path.startsWith("/posthog/batch"));
		await handle(page({ "sec-gpc": "1", "cf-ipcountry": "DE" }), html, options);
		await settle();
		expect(views()).toHaveLength(0);
		// Where no one is asked, the signal is counted, cookieless.
		await handle(page({ "sec-gpc": "1", "cf-ipcountry": "US" }), html, options);
		await settle();
		expect(views()).toHaveLength(1);
	});

	it("asks for the project's rule through the binding for such a visitor too, never the internet", async () => {
		const { fetch, asked } = deployment({ ...NOT_US, signal: "refuse" });
		// The internet, where a Worker on the deployment's own zone is answered error 1042.
		const internet = vi.fn(async () => new Response("error code: 1042", { status: 404 }));
		vi.stubGlobal("fetch", internet);
		try {
			const options = {
				projectToken: TOKEN,
				host: HOST,
				binding: "PLOVENT",
				env: { PLOVENT: { fetch } },
				pageviews: true,
				bootstrap: false,
				serverTiming: false,
				tracing: null,
			} as const;
			const views = () => asked.filter((path) => path.startsWith("/posthog/batch"));
			// A cold isolate's first page, from a browser that sends the signal: the rule is had behind it.
			await handle(page({ "sec-gpc": "1", "cf-ipcountry": "DE" }), html, options);
			await settle();
			expect(internet).not.toHaveBeenCalled();
			expect(asked.filter((path) => path.includes("/config"))).toHaveLength(1);
			// Had, it is the no the project takes the signal as: no view of the next page.
			const before = views().length;
			await handle(page({ "sec-gpc": "1", "cf-ipcountry": "DE" }), html, options);
			await settle();
			expect(views()).toHaveLength(before);
			expect(internet).not.toHaveBeenCalled();
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("names no one a browser's Global Privacy Control speaks for, nor reads their cookie", async () => {
		const { fetch, calls } = deployment({ required: false, unknown_country: false });
		const seen: Array<Record<string, unknown>> = [];
		const tracing: TracingLike = {
			getActiveSpan: () => ({
				setAttributes: (attributes) => {
					seen.push(attributes);
				},
			}),
		};
		await handle(page({ "sec-gpc": "1", "cf-ipcountry": "US", cookie }), html, {
			projectToken: TOKEN,
			host: HOST,
			fetch,
			tracing,
		});
		expect(calls).not.toHaveBeenCalled();
		expect(seen.flatMap((attributes) => Object.keys(attributes))).not.toContain("user.id");
	});
});

describe("a visitor carried from a cookieless visit (API.md §5.46)", () => {
	const SEALED = "c2.sealed-visit";

	it("is read with the sealed visit their identity cookie keeps, from the cookie or beside the headers", () => {
		const cookie = cookieOf({
			distinctId: ANONYMOUS,
			isIdentified: false,
			cookielessCarry: SEALED,
		});
		expect(visitorOf(request({ cookie }), TOKEN, NOW)).toMatchObject({
			distinctId: ANONYMOUS,
			cookielessCarry: SEALED,
		});
		expect(
			visitorOf(request({ cookie, [DISTINCT_ID_HEADER]: ANONYMOUS }), TOKEN, NOW),
		).toMatchObject({ source: "headers", cookielessCarry: SEALED });
		// Another visitor's headers take nothing of the cookie's.
		expect(
			visitorOf(request({ cookie, [DISTINCT_ID_HEADER]: "someone-else" }), TOKEN, NOW),
		).not.toHaveProperty("cookielessCarry");
	});

	it("has their flags asked with it, so the page answers as their browser does", async () => {
		const fetch = vi.fn(async () => flagsAnswer());
		await bootstrapFor(
			{ distinctId: ANONYMOUS, isIdentified: false, source: "cookie", cookielessCarry: SEALED },
			{ projectToken: TOKEN, host: "https://plovent.example.com", fetch: fetch as never },
		);
		const flagsCall = fetch.mock.calls.find((call) =>
			urlOf((call as unknown[])[0]).includes("/flags/"),
		) as unknown as [unknown, RequestInit];
		expect(JSON.parse(flagsCall[1].body as string)).toMatchObject({
			distinct_id: ANONYMOUS,
			cookieless_carry: SEALED,
		});
	});
});

describe("the flags in a page's head (guards)", () => {
	const visitor = { distinctId: "visitor-1", isIdentified: false, source: "cookie" } as const;
	/** A deployment: its remote config says whether the project has flags, and /flags answers. */
	const deployment = (hasFeatureFlags: boolean) =>
		vi.fn(async (input: RequestInfo | URL) =>
			urlOf(input).includes("/config")
				? Response.json(
						{ hasFeatureFlags, consent: { required: false, country: "US" } },
						{ headers: { "cache-control": "public, max-age=300" } },
					)
				: flagsAnswer(),
		);
	const flagCalls = (fetch: ReturnType<typeof deployment>) =>
		fetch.mock.calls.filter((call) => urlOf(call[0]).includes("/flags/")).length;

	it("asks /flags for no page of a project whose remote config says it has none", async () => {
		const fetch = deployment(false);
		const options = {
			projectToken: TOKEN,
			host: HOST,
			fetch: fetch as unknown as typeof globalThis.fetch,
		};
		// The first page asks, and learns beside it what the project has.
		expect(await bootstrapFor(visitor, options)).toContain("__PLOVENT_BOOTSTRAP__");
		await vi.waitFor(() => expect(flagsPlan(options)).toBe("none"));
		expect(await bootstrapFor(visitor, options)).toBeUndefined();
		expect(flagCalls(fetch)).toBe(1);
		// Once a project has flags, they are asked again.
		forgetConsentRequirements();
		const flagged = deployment(true);
		const later = { ...options, fetch: flagged as unknown as typeof globalThis.fetch };
		projectConfig(later);
		await settle();
		expect(flagsPlan(later)).toBe("ask");
		expect(await bootstrapFor(visitor, later)).toContain("new-checkout");
	});

	it("learns it from the consent ask too, with no request of its own", async () => {
		const fetch = deployment(false);
		const options = {
			projectToken: TOKEN,
			host: HOST,
			fetch: fetch as unknown as typeof globalThis.fetch,
		};
		consentRequirement("US", options);
		await settle();
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(await bootstrapFor(visitor, options)).toBeUndefined();
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it("waits 150 ms by default, then asks no more for a minute", async () => {
		const slow = vi.fn(
			(_input: RequestInfo | URL, init?: RequestInit) =>
				new Promise<Response>((resolve, reject) => {
					const timer = setTimeout(() => resolve(flagsAnswer()), 2_000);
					init?.signal?.addEventListener("abort", () => {
						clearTimeout(timer);
						reject(new Error("aborted"));
					});
				}),
		);
		const options = {
			projectToken: TOKEN,
			host: HOST,
			fetch: slow as unknown as typeof globalThis.fetch,
		};
		const started = performance.now();
		expect(await bootstrapFor(visitor, options)).toBeUndefined();
		const waited = performance.now() - started;
		expect(waited).toBeGreaterThanOrEqual(140);
		expect(waited).toBeLessThan(1_000);
		expect(flagsPlan(options)).toBe("paused");
		const fast = vi.fn(async () => flagsAnswer());
		const after = { ...options, fetch: fast as unknown as typeof globalThis.fetch };
		expect(await bootstrapFor(visitor, after)).toBeUndefined();
		expect(fast).not.toHaveBeenCalled();
		// A minute on, a page asks again.
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.now() + FLAGS_PAUSE_MS + 1);
		expect(flagsPlan(after)).toBe("ask");
		expect(await bootstrapFor(visitor, after)).toContain("new-checkout");
	});

	it("says in Server-Timing what Plovent's step did", async () => {
		const cookie = cookieOf({ distinctId: "visitor-1", isIdentified: false });
		const page = () =>
			new Response("<html><head></head></html>", { headers: { "content-type": "text/html" } });
		const fetch = deployment(false);
		const options = {
			projectToken: TOKEN,
			host: HOST,
			fetch: fetch as unknown as typeof globalThis.fetch,
			tracing: null,
			consent: false as const,
		};
		const timing = async () =>
			(await handle(request({ accept: "text/html", cookie }), page, options)).headers.get(
				"server-timing",
			);
		expect(await timing()).toMatch(/^plovent;dur=\d+\.\d;desc="flags asked"$/u);
		await vi.waitFor(() => expect(flagsPlan(options)).toBe("none"));
		expect(await timing()).toMatch(/desc="flags none"$/u);
		forgetConsentRequirements();
		const down = {
			...options,
			fetch: (async () => new Response("", { status: 503 })) as typeof globalThis.fetch,
		};
		await handle(request({ accept: "text/html", cookie }), page, down);
		expect(
			(await handle(request({ accept: "text/html", cookie }), page, down)).headers.get(
				"server-timing",
			),
		).toMatch(/desc="flags paused"$/u);
		// Not for what is not a page, nor with `serverTiming: false`.
		expect(
			(await handle(request({ accept: "application/json", cookie }), page, options)).headers.get(
				"server-timing",
			),
		).toBeNull();
		expect(
			(
				await handle(request({ accept: "text/html", cookie }), page, {
					...options,
					serverTiming: false,
				})
			).headers.get("server-timing"),
		).toBeNull();
	});
});

describe("a service binding to the deployment (error 1042)", () => {
	it("decides the page's flags from the feed the binding's Site entrypoint gives, never the internet", async () => {
		const bound = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = urlOf(input);
			if (url.includes("/v0/flags/local")) {
				// Through the binding no bearer is sent, nor needed.
				expect(new Headers(init?.headers).get("authorization")).toBeNull();
				return Response.json(feedOf([alwaysOn("new-checkout")]));
			}
			return url.includes("/config") ? Response.json(configOf()) : flagsAnswer();
		});
		const internet = vi.spyOn(globalThis, "fetch");
		try {
			const options = {
				projectToken: TOKEN,
				host: HOST,
				binding: "PLOVENT",
				env: { PLOVENT: { fetch: bound } },
				tracing: null,
			};
			const visit = () =>
				handle(
					request({
						accept: "text/html",
						"cf-ipcountry": "US",
						cookie: `__ph_opt_in_out_${TOKEN}=1; ${cookieOf({ distinctId: "visitor-1", isIdentified: false })}`,
					}),
					() =>
						new Response("<html><head></head></html>", {
							headers: { "content-type": "text/html" },
						}),
					options,
				);
			// A cold isolate's first page goes without, while the feed is had behind it.
			expect((await visit()).headers.get("server-timing")).toMatch(/flags cold"$/u);
			await settle();
			const response = await visit();
			expect(response.headers.get("server-timing")).toMatch(/flags local, feed \d+s old"$/u);
			if (typeof HTMLRewriter !== "undefined") {
				expect(await response.text()).toContain('"new-checkout"');
			}
			const asked = bound.mock.calls.map((call) => new URL(urlOf(call[0])).pathname);
			expect(asked).toContain("/v0/flags/local");
			expect(asked.filter((path) => path.startsWith("/posthog/flags"))).toEqual([]);
			expect(internet).not.toHaveBeenCalled();
		} finally {
			internet.mockRestore();
		}
	});

	it("asks over the internet, once said, where the binding has no Worker running here", async () => {
		const missing = {
			fetch: vi.fn(
				async () =>
					new Response(
						'Couldn\'t find a local dev session for the "Site" entrypoint of service "plovent-test" to proxy to',
						{ status: 503 },
					),
			),
		};
		const internet = vi
			.spyOn(globalThis, "fetch")
			.mockImplementation(async () => new Response("from the internet"));
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const viaBinding = await deploymentFetch({ binding: "PLOVENT", env: { PLOVENT: missing } });
			expect(await (await viaBinding("https://x.example/a")).text()).toBe("from the internet");
			expect(await (await viaBinding("https://x.example/b")).text()).toBe("from the internet");
			expect(warn).toHaveBeenCalledTimes(1);
			expect(String(warn.mock.calls[0]?.[0])).toContain("only local development does");
			// A 503 of the deployment's own is the deployment's answer.
			const down = {
				fetch: vi.fn(async () => Response.json({ type: "server_error" }, { status: 503 })),
			};
			const deployed = await deploymentFetch({ binding: "PLOVENT", env: { PLOVENT: down } });
			expect((await deployed("https://x.example/c")).status).toBe(503);
			expect(internet).toHaveBeenCalledTimes(2);
		} finally {
			internet.mockRestore();
			warn.mockRestore();
		}
	});

	it("is the binding's fetch, a given fetch over it, or the internet where the Worker has none", async () => {
		const bound = { fetch: vi.fn(async () => new Response("bound")) };
		const viaBinding = await deploymentFetch({ binding: "PLOVENT", env: { PLOVENT: bound } });
		expect(await (await viaBinding("https://x.example/")).text()).toBe("bound");
		const given = (async () => new Response("given")) as typeof fetch;
		expect(
			await deploymentFetch({ fetch: given, binding: "PLOVENT", env: { PLOVENT: bound } }),
		).toBe(given);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			expect(await deploymentFetch({ binding: "MISSING", env: {} })).toBe(globalThis.fetch);
			expect(String(warn.mock.calls[0]?.[0])).toContain("no service binding `MISSING`");
		} finally {
			warn.mockRestore();
		}
	});
});

describe("the local flags feed (API.md §5.46)", () => {
	const cookie = cookieOf({ distinctId: "visitor-1", isIdentified: false });
	const page = () =>
		new Response("<html><head></head></html>", { headers: { "content-type": "text/html" } });
	/** A deployment giving the feed to a bearer, with an ETag; `refuse` answers it so. */
	const deployment = (refuse?: number) => {
		let etag = 'W/"local-1"';
		const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = urlOf(input);
			if (url.includes("/v0/flags/local")) {
				if (refuse) return Response.json({ code: "refused" }, { status: refuse });
				expect(new Headers(init?.headers).get("authorization")).toBe("Bearer prc_flags");
				if (new Headers(init?.headers).get("if-none-match") === etag) {
					return new Response(null, { status: 304, headers: { etag } });
				}
				return Response.json(feedOf([alwaysOn("new-checkout")]), { headers: { etag } });
			}
			return url.includes("/config") ? Response.json(configOf()) : flagsAnswer();
		});
		return { fetch, change: (next: string) => (etag = next) };
	};
	const options = (fetch: unknown) => ({
		projectToken: TOKEN,
		host: HOST,
		fetch: fetch as typeof globalThis.fetch,
		flagsToken: "prc_flags",
		tracing: null,
		consent: false as const,
	});
	const timing = async (given: WorkerOptions) =>
		(await handle(request({ accept: "text/html", cookie }), page, given)).headers.get(
			"server-timing",
		);
	const feedAsks = (fetch: ReturnType<typeof deployment>["fetch"]) =>
		fetch.mock.calls.filter((call) => urlOf(call[0]).includes("/v0/flags/local"));
	/** The visitor the cookie names, as `visitorOf` reads them. */
	const visitorOfFeed = { distinctId: "visitor-1", isIdentified: false, source: "cookie" } as const;

	it("is had behind a cold isolate's first page, then decides every page with no call", async () => {
		const { fetch } = deployment();
		const given = options(fetch);
		expect(await timing(given)).toMatch(/desc="flags cold"$/u);
		await settle();
		for (let i = 0; i < 3; i++) expect(await timing(given)).toMatch(/flags local, feed 0s old"$/u);
		const script = await bootstrapFor(
			{ distinctId: "visitor-1", isIdentified: false, source: "cookie" },
			given,
		);
		const window: Record<string, unknown> = {};
		runInNewContext(script ?? "", { window });
		expect(window.__PLOVENT_BOOTSTRAP__).toMatchObject({
			distinctId: "visitor-1",
			response: { flags: { "new-checkout": { key: "new-checkout", value: true } } },
		});
		// Every flag answered here: the whole answer, with nothing left for the browser to ask.
		expect(window.__PLOVENT_BOOTSTRAP__).not.toHaveProperty("partial");
		expect(feedAsks(fetch)).toHaveLength(1);
		expect(fetch.mock.calls.filter((call) => urlOf(call[0]).includes("/posthog/flags/"))).toEqual(
			[],
		);
	});

	it("reads no place where the site's browser disables GeoIP, as /flags then reads none", async () => {
		const inFrance: StoredFlag = {
			...alwaysOn("in-france", 7),
			filters: {
				...alwaysOn("in-france", 7).filters,
				rules: [
					{
						...alwaysOn("in-france", 7).filters.rules[0],
						targeting: {
							properties: [
								{ type: "person", key: "$request.country", operator: "exact", value: "FR" },
							],
						},
					} as StoredFlag["filters"]["rules"][number],
				],
			},
		};
		const fetch = vi.fn(async (input: RequestInfo | URL) =>
			urlOf(input).includes("/v0/flags/local")
				? Response.json(feedOf([inFrance]))
				: Response.json(configOf()),
		);
		const given = { ...options(fetch), host: "https://geo.plovent.example.com" };
		const valueOf = async (more: Partial<WorkerOptions> = {}) => {
			let value: unknown;
			const asked = request({ accept: "text/html", cookie });
			Object.defineProperty(asked, "cf", { value: { country: "FR" } });
			await handle(
				asked,
				async (context) => {
					const snapshot = await context.snapshot();
					value = snapshot?.response?.flags["in-france"]?.value;
					return new Response("");
				},
				{ ...given, ...more },
			);
			return value;
		};
		await valueOf();
		await settle();
		expect(await valueOf()).toBe(true);
		expect(await valueOf({ disableGeoip: true })).toBe(false);
	});

	it("is used stale while it is had again, with its ETag, never waited for", async () => {
		const { fetch, change } = deployment();
		const given = options(fetch);
		await timing(given);
		await settle();
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.now() + LOCAL_FEED_TTL_MS + 1_000);
		// Stale: the page uses it, and it is asked again behind it, unchanged.
		expect(await timing(given)).toMatch(/flags local, feed 31s old"$/u);
		await settle();
		expect(await timing(given)).toMatch(/feed 0s old"$/u);
		expect(feedAsks(fetch)).toHaveLength(2);
		// Changed: had whole.
		change('W/"local-2"');
		vi.setSystemTime(Date.now() + LOCAL_FEED_TTL_MS + 1_000);
		await timing(given);
		await settle();
		expect(feedAsks(fetch)).toHaveLength(3);
	});

	it("is used stale only so long: past its bound a page goes without, as on a cold isolate, until it is had again", async () => {
		const { fetch } = deployment();
		const given = options(fetch);
		await timing(given);
		await settle();
		const had = Date.now();
		vi.useFakeTimers({ toFake: ["Date"] });
		// Within the bound: the page uses it, and it is had again behind it.
		vi.setSystemTime(had + LOCAL_FEED_TTL_MS + LOCAL_FEED_STALE_MS - 1_000);
		expect(await timing(given)).toMatch(/flags local, feed 329s old"$/u);
		await settle();
		expect(feedAsks(fetch)).toHaveLength(2);
		// Past it, as after a quiet night: a flag rolled back since is not served from the old feed.
		vi.setSystemTime(Date.now() + LOCAL_FEED_TTL_MS + LOCAL_FEED_STALE_MS);
		expect(await timing(given)).toMatch(/desc="flags cold"$/u);
		await settle();
		expect(feedAsks(fetch)).toHaveLength(3);
		expect(await timing(given)).toMatch(/flags local, feed 0s old"$/u);
	});

	it("goes without, as on a cold isolate, while a feed past its bound cannot be had again", async () => {
		let failing = false;
		const fetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = urlOf(input);
			if (!url.includes("/v0/flags/local")) return Response.json(configOf());
			return failing
				? new Response("unavailable", { status: 503 })
				: Response.json(feedOf([alwaysOn("new-checkout")]));
		});
		const given = options(fetch);
		await timing(given);
		await settle();
		const had = Date.now();
		vi.useFakeTimers({ toFake: ["Date"] });
		failing = true;
		// The deployment failing: the feed kept is used within its bound, asked again a minute apart.
		vi.setSystemTime(had + LOCAL_FEED_TTL_MS + 1_000);
		expect(await timing(given)).toMatch(/flags local, feed 31s old"$/u);
		await settle();
		vi.setSystemTime(had + LOCAL_FEED_TTL_MS + LOCAL_FEED_STALE_MS - 1_000);
		expect(await timing(given)).toMatch(/flags local, feed 329s old"$/u);
		await settle();
		// Past it, nothing is decided from it, and no page asks /flags in its place: the browser does.
		vi.setSystemTime(had + LOCAL_FEED_TTL_MS + LOCAL_FEED_STALE_MS + 1_000);
		for (let i = 0; i < 2; i++) expect(await timing(given)).toMatch(/desc="flags cold"$/u);
		expect(await bootstrapFor(visitorOfFeed, given)).toBeUndefined();
		await settle();
		expect(fetch.mock.calls.filter((call) => urlOf(call[0]).includes("/posthog/flags/"))).toEqual(
			[],
		);
		// Had again once the deployment answers, the pause over.
		failing = false;
		vi.setSystemTime(Date.now() + FLAGS_PAUSE_MS + 1_000);
		expect(await timing(given)).toMatch(/desc="flags cold"$/u);
		await settle();
		expect(await timing(given)).toMatch(/flags local, feed 0s old"$/u);
	});

	it("says its answer is partial where a flag needs what only /flags has, for the browser to ask behind it", async () => {
		// Only `/flags` has the stored person: left to the browser.
		const byEmail = {
			...alwaysOn("by-email", 2),
			filters: {
				version: 2,
				return_type: "boolean",
				default_value: false,
				rules: [
					{
						id: "00000000-0000-4000-8000-000000000002",
						rule_type: "targeted_release",
						targeting: {
							properties: [
								{ type: "person", key: "email", operator: "icontains", value: "@example.com" },
							],
						},
						value: true,
					},
				],
			},
		} as StoredFlag;
		const fetch = vi.fn(async (input: RequestInfo | URL) =>
			urlOf(input).includes("/v0/flags/local")
				? Response.json(feedOf([alwaysOn("new-checkout"), byEmail]))
				: Response.json(configOf()),
		);
		const given = options(fetch);
		await timing(given);
		await settle();
		const window: { __PLOVENT_BOOTSTRAP__?: { response?: { flags?: object } } } = {};
		runInNewContext((await bootstrapFor(visitorOfFeed, given)) ?? "", { window });
		expect(window.__PLOVENT_BOOTSTRAP__).toMatchObject({ distinctId: "visitor-1", partial: true });
		expect(Object.keys(window.__PLOVENT_BOOTSTRAP__?.response?.flags ?? {})).toEqual([
			"new-checkout",
		]);
	});

	it("falls back to /flags for each page where the deployment refuses it, said once", async () => {
		const { fetch } = deployment(403);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const given = options(fetch);
			await timing(given);
			await settle();
			expect(await timing(given)).toMatch(/flags asked"$/u);
			expect(await timing(given)).toMatch(/flags asked"$/u);
			expect(feedAsks(fetch)).toHaveLength(1);
			expect(warn).toHaveBeenCalledTimes(1);
			expect(String(warn.mock.calls[0]?.[0])).toContain('"entrypoint": "Site"');
		} finally {
			warn.mockRestore();
		}
	});

	it("is not read with neither a binding nor a token, nor where it is turned off", async () => {
		const { fetch } = deployment();
		const without = { ...options(fetch), flagsToken: undefined };
		expect(await timing(without)).toMatch(/flags asked"$/u);
		expect(await timing({ ...options(fetch), localFlags: false })).toMatch(/flags asked"$/u);
		await settle();
		expect(feedAsks(fetch)).toHaveLength(0);
	});

	it("says none for a project whose feed has no active flags", async () => {
		const fetch = vi.fn(async (input: RequestInfo | URL) =>
			urlOf(input).includes("/v0/flags/local")
				? Response.json(feedOf([{ ...alwaysOn("off"), active: false }]))
				: Response.json(configOf(false)),
		);
		const given = options(fetch);
		await timing(given);
		await settle();
		expect(await timing(given)).toMatch(/flags none, feed 0s old"$/u);
	});
});
