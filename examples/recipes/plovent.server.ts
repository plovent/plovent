// plovent.server.ts: Plovent on a framework's server, copied into your app as it is. It decides each page's
// flags for its visitor while the page renders, hands the page a bootstrap the browser client starts
// from, so the server and the browser show the same variant, and serves capture at /_p on your domain.
// Next.js, Nuxt, SvelteKit and React Router wire it in a few lines each: /docs/guides/server-flags.
// Needs `@plovent/browser` (`pnpm add @plovent/browser`), whose flags and cookie modules are safe on a server,
// and plovent.ts beside it, which reads a variant the same way here and in the browser.

import {
	identityCookieName,
	readIdentityCookie,
	serializeIdentityCookie,
} from "@plovent/browser/cookie";
import { type FlagsBootstrap, type FlagsResponse, fetchFlags } from "@plovent/browser/flags";

export interface PloventConfig {
	/** Your deployment's URL: `PLOVENT_HOST`. */
	host: string;
	/** The project's public token, `phc_…`: `PLOVENT_PROJECT_TOKEN`. */
	projectToken: string;
	/**
	 * A proxy secret, `prx_…` (`PLOVENT_PROXY_SECRET`): with it, the deployment takes this server's
	 * `/flags` and capture requests as the visitor's own, from their address and place, so a flag
	 * targeting a country, the consent rule and the visitor's rate limit read them, not the server.
	 */
	proxySecret?: string | undefined;
	/**
	 * Give a first visit an id here, kept in the identity cookie, so their first page shows their
	 * variant. Only for a site that need not ask anyone before keeping an id on their device, or
	 * whose own banner has said yes: without it, a first visit is decided in the browser.
	 */
	firstVisit?: boolean | undefined;
	/** The flags to ask for, and what they depend on: all of them unless named. */
	flagKeys?: readonly string[] | undefined;
	/** How long a page waits for `/flags` before it goes without: 300 ms unless said. */
	timeoutMs?: number | undefined;
	/** The `fetch` to ask with; the global one unless given. */
	fetch?: typeof globalThis.fetch | undefined;
}

/** Where the visitor is, as your host tells you: Vercel's `x-vercel-ip-*`, Cloudflare's `request.cf`, … */
export interface VisitorPlace {
	country?: string | undefined;
	regionCode?: string | undefined;
	city?: string | undefined;
	postalCode?: string | undefined;
	continent?: string | undefined;
	latitude?: number | undefined;
	longitude?: number | undefined;
	timezone?: string | undefined;
}

/** A request's headers, as any framework gives them: only read. */
export interface HeadersLike {
	get(name: string): string | null;
}

/** A page's request, as the framework gives it, with what the host knows of the visitor. */
export interface PageRequest {
	url: string;
	headers: HeadersLike;
	/** The visitor's address, from your host: never `X-Forwarded-For`, which anyone can write. */
	ip?: string | undefined;
	place?: VisitorPlace | undefined;
}

/**
 * The visitor's address and place on Vercel, from its own headers, which it sets on every request
 * and overwrites when a client sends them. Elsewhere, read your host's: Cloudflare's `request.cf`
 * and `CF-Connecting-IP`, Netlify's `context.ip` and `context.geo`, or what your proxy sets.
 */
export function vercelVisitor(headers: HeadersLike): {
	ip: string | undefined;
	place: VisitorPlace;
} {
	const given = (name: string) => headers.get(name) || undefined;
	const city = given("x-vercel-ip-city");
	return {
		ip: given("x-real-ip"),
		place: {
			country: given("x-vercel-ip-country"),
			regionCode: given("x-vercel-ip-country-region"),
			city: city && decodeURIComponent(city),
			timezone: given("x-vercel-ip-timezone"),
		},
	};
}

/** Who a page is rendered for. */
export interface Visitor {
	distinctId: string;
	isIdentified: boolean;
	/** The cookieless visit they were carried from when they said yes, which `/flags` reads. */
	cookielessCarry?: string | undefined;
	/** Made here, on their first visit: their identity cookie is `PageFlags.setCookie`. */
	isNew: boolean;
}

/** What a page renders with. */
export interface PageFlags {
	/** The page's bootstrap: write `bootstrapScript(bootstrap)` into its head, and read variants of it. */
	bootstrap: FlagsBootstrap | undefined;
	/** A first visit's identity cookie, for the response's `Set-Cookie`. */
	setCookie?: string | undefined;
}

/** A request that says for certain it is a bot's: never shown a variant, nor given an id. */
const BOT =
	/bot\b|crawl|spider|slurp|facebookexternalhit|headless|lighthouse|python-requests|curl\/|wget\//iu;

/**
 * The visitor a page is for, where one may be named: the identity cookie `@plovent/browser`'s
 * `identityCookie()` keeps, which it writes only once the visitor may be kept on their device and
 * deletes when they say no. None for a browser sending Global Privacy Control, nor for a bot.
 */
export function visitorOf(headers: HeadersLike, config: PloventConfig): Visitor | undefined {
	if (headers.get("sec-gpc") === "1") return undefined;
	if (BOT.test(headers.get("user-agent") ?? "")) return undefined;
	const cookie = readIdentityCookie(headers.get("cookie"), config.projectToken);
	if (!cookie) return undefined;
	return {
		distinctId: cookie.distinctId,
		isIdentified: cookie.isIdentified,
		cookielessCarry: cookie.cookielessCarry,
		isNew: false,
	};
}

/** A random id, as the browser client makes a new visitor's: a UUID, version 7. */
export function uuidv7(at: number = Date.now()): string {
	const bytes = crypto.getRandomValues(new Uint8Array(16));
	let time = at;
	for (let index = 5; index >= 0; index--) {
		bytes[index] = time % 256;
		time = Math.floor(time / 256);
	}
	bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70;
	bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
	const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * The identity cookie for a visitor made here, as the browser client writes its own: on the page's
 * host, a year, `SameSite=Lax`, `Secure` on https. The client takes the visitor up from it.
 */
export function identityCookieFor(visitor: Visitor, config: PloventConfig, url: string): string {
	const value = serializeIdentityCookie({ distinctId: visitor.distinctId, isIdentified: false });
	const secure = new URL(url).protocol === "https:";
	return `${identityCookieName(config.projectToken)}=${encodeURIComponent(value)}; Path=/; Max-Age=31536000; SameSite=Lax${secure ? "; Secure" : ""}`;
}

/** The three headers a trusted proxy sends: the secret, the visitor's address, and their place. */
export function visitorHeaders(
	config: PloventConfig,
	ip: string | undefined,
	place: VisitorPlace | undefined,
): Record<string, string> {
	if (!config.proxySecret || !ip) return {};
	return {
		"x-plovent-proxy": config.proxySecret,
		"x-plovent-client-ip": ip,
		"x-plovent-visitor": encodeURIComponent(JSON.stringify(place ?? {})),
	};
}

/**
 * A first visit's own visitor, made here where the site says (`firstVisit`), with the identity cookie
 * to set: never for Global Privacy Control nor a bot. Undefined for anyone the request names already.
 */
export function firstVisitor(
	page: PageRequest,
	config: PloventConfig,
): { visitor: Visitor; setCookie: string } | undefined {
	if (!config.firstVisit || page.headers.get("sec-gpc") === "1") return undefined;
	if (BOT.test(page.headers.get("user-agent") ?? "")) return undefined;
	if (readIdentityCookie(page.headers.get("cookie"), config.projectToken)) return undefined;
	const visitor: Visitor = { distinctId: uuidv7(), isIdentified: false, isNew: true };
	return { visitor, setCookie: identityCookieFor(visitor, config, page.url) };
}

/**
 * A page's flags for its visitor, asked of `/flags` while it renders, at most `timeoutMs`: the
 * visitor given, else the identity cookie's, else one made here (`firstVisit`). Where there is no
 * one to decide for, or `/flags` did not answer in time, the page has no bootstrap: it renders every
 * experiment's control, and its browser asks.
 */
export async function pageFlags(
	page: PageRequest,
	config: PloventConfig,
	given?: Visitor,
): Promise<PageFlags> {
	let visitor = given ?? visitorOf(page.headers, config);
	let setCookie: string | undefined;
	if (!visitor) {
		const made = firstVisitor(page, config);
		visitor = made?.visitor;
		setCookie = made?.setCookie;
	}
	if (!visitor) return { bootstrap: undefined };
	const response = await flagsFor(visitor, page, config);
	// A visitor made here keeps their id whether or not `/flags` answered: the browser takes it up.
	const bootstrap: FlagsBootstrap | undefined =
		response || visitor.isNew
			? {
					distinctId: visitor.distinctId,
					isIdentified: visitor.isIdentified,
					...(response ? { response } : {}),
				}
			: undefined;
	return { bootstrap, setCookie };
}

/**
 * `/flags`' answer for a visitor, asked as their browser would ask it for the page, at most
 * `timeoutMs`; undefined where it did not answer in time.
 */
export function flagsFor(
	visitor: Visitor,
	page: Partial<PageRequest>,
	config: PloventConfig,
): Promise<FlagsResponse | undefined> {
	const extra = visitorHeaders(config, page.ip, page.place);
	const base = config.fetch ?? globalThis.fetch;
	const referrer = page.headers?.get("referer");
	return fetchFlags({
		apiHost: `${config.host.replace(/\/+$/u, "")}/posthog`,
		projectToken: config.projectToken,
		distinctId: visitor.distinctId,
		...(visitor.cookielessCarry ? { cookielessCarry: visitor.cookielessCarry } : {}),
		...(config.flagKeys ? { flagKeys: config.flagKeys } : {}),
		page: {
			...(page.url ? { url: page.url } : {}),
			...(referrer ? { referrer } : {}),
			returning: !visitor.isNew,
		},
		// Without a proxy secret, the deployment would place the visitor where this server is.
		...(extra["x-plovent-proxy"] ? {} : { disableGeoip: true }),
		timeoutMs: config.timeoutMs ?? 300,
		fetch: (input, init) =>
			base(input, { ...init, headers: { ...(init?.headers as Record<string, string>), ...extra } }),
	});
}

/** What answers a hop, not the visitor's request: never passed on. */
const HOP = ["connection", "keep-alive", "transfer-encoding", "upgrade", "te", "host", "expect"];

/**
 * The browser's capture, served at `/_p` on your domain and passed on to the deployment's
 * `/posthog` with the visitor's address and place, which the proxy secret vouches for. The site's
 * cookies and its own `Authorization` stay here; a batch's bearer, its project token, goes on.
 */
export async function proxyCapture(
	request: Request,
	config: PloventConfig,
	visitor: { ip: string | undefined; place?: VisitorPlace | undefined },
	prefix = "/_p",
): Promise<Response> {
	if (!config.proxySecret) return new Response("Set PLOVENT_PROXY_SECRET", { status: 503 });
	const url = new URL(request.url);
	// A page served and a form's submission are the site's own server's to say, never a visitor's to send.
	if (url.pathname === `${prefix}/served` || url.pathname === `${prefix}/form`)
		return new Response("Said by the site's own server, never passed on", { status: 403 });
	const target = new URL(
		`/posthog${url.pathname.slice(prefix.length)}${url.search}`,
		config.host.replace(/\/+$/u, ""),
	);
	const headers = new Headers(request.headers);
	for (const name of [...HOP, "cookie", "authorization", "x-forwarded-for", "x-real-ip"])
		headers.delete(name);
	// A batch (/_p/i/v1/…) names its project in `Authorization` alone, a bearer: any other is the site's own.
	const bearer = request.headers.get("authorization") ?? "";
	if (url.pathname.startsWith(`${prefix}/i/v1/`) && /^bearer [\x21-\x7e]{1,64}$/iu.test(bearer))
		headers.set("authorization", bearer);
	for (const [name, value] of Object.entries(visitorHeaders(config, visitor.ip, visitor.place)))
		headers.set(name, value);
	if (!headers.has("x-plovent-client-ip"))
		return new Response("No visitor's address to vouch for", { status: 400 });
	const bodied = request.method !== "GET" && request.method !== "HEAD";
	const answered = await (config.fetch ?? globalThis.fetch)(target, {
		method: request.method,
		headers,
		...(bodied ? { body: request.body, duplex: "half" } : {}),
		redirect: "manual",
	} as RequestInit);
	// Node's fetch has already decoded the body: its encoding and length are no longer the body's.
	const response = new Response(answered.body, answered);
	for (const name of ["content-encoding", "content-length", "set-cookie"])
		response.headers.delete(name);
	return response;
}
