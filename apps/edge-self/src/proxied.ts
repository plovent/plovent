/**
 * A visitor's capture that their site serves from its own address, passed
 * on by the site: the visitor's, not the site's, so held to the limits a
 * request from the internet is, and placed where the site's server said the
 * visitor is. Two ways (API.md §5.46):
 *
 * - **Through the `Site` entrypoint** (`@plovent/worker`'s `proxyCapture`
 *   with a binding), which only a Worker on this account can hold:
 *   `proxiedVisitor`.
 * - **Over the internet, from a trusted proxy** (Next.js on Vercel, Netlify,
 *   nginx, a Worker on another account), which carries a proxy secret the
 *   project issued (`capture:proxy`) and names the visitor's address itself:
 *   `fromTheInternet`. Whoever holds the secret can make up visitors'
 *   addresses and countries for its project; revoking it ends that.
 */

import type { Caller } from "@plovent/api";
import { invalidProxySecret } from "@plovent/edge";
import {
	SITE_SIGNATURE_HEADER,
	SITE_SIGNED_MAX_BYTES,
	SITE_SIGNED_PATHS,
	siteSigned,
} from "@plovent/edge/sitesigned";

/**
 * A site's own server, asking through the `Site` entrypoint: its project's
 * local feeds (`siteFeed`) with no bearer, where a request over the internet
 * needs a token with `feature_flag:read` (API.md §5.46). Nothing else.
 */
export const SITE_CALLER: Caller = {
	id: "site",
	label: "a site's service binding",
	scopes: ["feature_flag:read"],
	projects: ["*"],
	template: "custom",
	limited: true,
};

/**
 * Whether a path is one of the feeds a site's own server keeps, asked
 * through the `Site` entrypoint as `SITE_CALLER`: its flags
 * (`/v0/flags/local`, API.md §5.46), and its landing pages, the index of
 * which version is live where and each version's content by its hash
 * (`/v0/pages/local`, `/v0/pages/local/{hash}`, §5.68). `@plovent/worker`
 * asks both the same way, with no token where it has the binding, so a site
 * installed with the binding alone serves its published pages.
 */
export const siteFeed = (pathname: string): boolean =>
	pathname === "/v0/flags/local" ||
	pathname === "/v0/pages/local" ||
	/^\/v0\/pages\/local\/[0-9a-f]{64}$/u.test(pathname);

/**
 * The header a site's server marks a visitor's request with when it serves
 * capture from its own address: where the visitor is (`VisitorPlace`), as
 * JSON, URI-encoded. Read through the `Site` entrypoint, which only a Worker
 * on this account can hold, and from a trusted proxy; from anyone else over
 * the internet it is dropped.
 */
export const PROXIED_HEADER = "x-plovent-visitor";

/** A trusted proxy's secret (`capture:proxy`): what makes its other two headers believed. */
export const PROXY_HEADER = "x-plovent-proxy";

/**
 * The visitor's address, as a trusted proxy says it: its own header, never
 * `X-Forwarded-For`, which every hop and any sender writes to.
 */
export const CLIENT_IP_HEADER = "x-plovent-client-ip";

/** The three, dropped from any request that is not believed in them. */
const PROXY_HEADERS = [PROXIED_HEADER, PROXY_HEADER, CLIENT_IP_HEADER] as const;

/**
 * What of `request.cf` a site's server passes on of its visitor, as
 * `@plovent/worker` sends it; and of Bot Management's verdict, where the
 * site's zone has it, only its score, whether the bot is verified, and a
 * verified bot's category (API.md §5.46), what the bot filter reads (§4.9).
 */
export type VisitorPlace = Partial<
	Pick<
		IncomingRequestCfProperties,
		| "country"
		| "region"
		| "regionCode"
		| "city"
		| "postalCode"
		| "continent"
		| "latitude"
		| "longitude"
		| "timezone"
		| "asn"
		| "asOrganization"
	> & { botManagement: { score?: number; verifiedBot?: boolean; verifiedBotCategory?: string } }
>;

/** Where Cloudflare placed each proxied visitor's request, as their site's server said. */
const VISITOR_PLACES = new WeakMap<Request, VisitorPlace>();

/** The project each trusted proxy's request is held to: its secret's. */
const PROXIED_PROJECTS = new WeakMap<Request, string>();

/** A place as its header carries it, JSON, URI-encoded or not; none where it is not one. */
function placeFrom(marked: string | null): VisitorPlace {
	if (marked === null) return {};
	try {
		const parsed: unknown = JSON.parse(decodeURIComponent(marked));
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
			return parsed as VisitorPlace;
	} catch {
		// no place, then: as a request whose country Cloudflare doesn't know
	}
	return {};
}

/** The headers, its country the place's: Cloudflare's own for the request is not the visitor's. */
function placedHeaders(request: Request, place: VisitorPlace): Headers {
	const headers = new Headers(request.headers);
	for (const name of PROXY_HEADERS) headers.delete(name);
	if (typeof place.country === "string") headers.set("cf-ipcountry", place.country);
	else headers.delete("cf-ipcountry");
	return headers;
}

/**
 * A visitor's request a site's server passed on, as one from the internet
 * that came from where they are; `refused` for one outside capture's paths,
 * so a visitor can't reach what the site's own server may ask through the
 * binding; undefined for the site's own.
 */
export function proxiedVisitor(request: Request): Request | "refused" | undefined {
	const marked = request.headers.get(PROXIED_HEADER);
	if (marked === null) return undefined;
	if (!new URL(request.url).pathname.startsWith("/posthog/")) return "refused";
	const place = placeFrom(marked);
	// Their address is `CF-Connecting-IP` as it came: the binding is the account's own.
	const visitor = new Request(request, { headers: placedHeaders(request, place) });
	VISITOR_PLACES.set(visitor, place);
	return visitor;
}

/** What says whether a proxy secret is live, and for which project: the token object, through its cache. */
export type ProxySecrets = (secret: string) => Promise<{ project: string } | null>;

/**
 * A request from the internet, as the deployment takes it (API.md §5.46).
 * One to `/posthog/…` carrying a live proxy secret is its visitor's: from
 * the address `x-plovent-client-ip` names, in `CF-Connecting-IP`; placed
 * where `x-plovent-visitor` says, its country in `CF-IPCountry`; with none
 * of Cloudflare's `cf` for the request, which is the proxy's; and held to
 * the secret's project. Its rate limits, its cookieless hash and the bot
 * filter then read the visitor where they read any request.
 *
 * A wrong secret is refused, 401 `invalid_proxy_secret`, and a live one
 * without a visitor's address 400, so that a misconfigured proxy is noticed
 * rather than its visitors run together. Anything else has the three
 * headers dropped, and is the request it was.
 *
 * What a site's server says in its own name, a page it served or a form's
 * submission it checked (`SITE_SIGNED_PATHS`), is taken only signed under
 * the secret (`@plovent/edge`'s `siteSigned`), as `@plovent/worker` signs
 * it: a generic proxy passes every `/_p/*` a visitor sends on with the
 * secret, so the secret alone would make a visitor's own count or verdict
 * the site's. Unsigned, 403 `unsigned_site_request`.
 */
export async function fromTheInternet(
	request: Request,
	secrets: ProxySecrets | undefined,
): Promise<Request | Response> {
	if (!PROXY_HEADERS.some((name) => request.headers.has(name))) return request;
	const secret = request.headers.get(PROXY_HEADER)?.trim();
	if (!secret || !new URL(request.url).pathname.startsWith("/posthog/")) {
		const headers = new Headers(request.headers);
		for (const name of PROXY_HEADERS) headers.delete(name);
		return new Request(request, { headers });
	}
	let live: { project: string } | null;
	try {
		live = secrets ? await secrets(secret) : null;
	} catch {
		// The token object could not be asked: the proxy sends again, as after any 503.
		return new Response("Temporarily unavailable", { status: 503 });
	}
	if (!live)
		return invalidProxySecret(
			request,
			secrets
				? "`x-plovent-proxy` is not a proxy secret this deployment issued, or it was revoked or has expired: issue one with `capture:proxy` (POST /v0/tokens)"
				: "this deployment keeps no tokens (no TOKENS binding), so trusts no proxy",
		);
	const address = addressOf(request.headers.get(CLIENT_IP_HEADER));
	if (!address)
		return Response.json(
			{
				type: "validation_error",
				code: "invalid_client_ip",
				detail:
					"a trusted proxy names its visitor's address in `x-plovent-client-ip`, an IPv4 or IPv6 address",
				attr: CLIENT_IP_HEADER,
			},
			{ status: 400 },
		);
	const place = trustedPlace(request.headers.get(PROXIED_HEADER));
	const headers = placedHeaders(request, place);
	headers.set("cf-connecting-ip", address);
	// What hops the request took to here are the proxy's: the bot filter reads it as sent directly.
	headers.delete("x-forwarded-for");
	headers.delete("x-real-ip");
	headers.delete(SITE_SIGNATURE_HEADER);
	const bodied = request.method !== "GET" && request.method !== "HEAD";
	const path = new URL(request.url).pathname;
	let signedBody: string | undefined;
	if (SITE_SIGNED_PATHS.includes(path)) {
		const text = bodied ? await boundedText(request, SITE_SIGNED_MAX_BYTES) : "";
		if (
			text === undefined ||
			!(await siteSigned(secret, path, text, request.headers.get(SITE_SIGNATURE_HEADER)))
		)
			return Response.json(
				{
					type: "authentication_error",
					code: "unsigned_site_request",
					detail:
						"a page served, a form's submission and a link followed on the site are the site's own server's word, signed under the proxy secret as `@plovent/worker` signs them: a proxy passes none of a visitor's on",
				},
				{ status: 403 },
			);
		signedBody = text;
	}
	// A new request, not a copy: a copy would keep Cloudflare's `cf`, the proxy's place.
	const visitor = new Request(request.url, {
		method: request.method,
		headers,
		// Streamed as it came: `duplex` is what Node asks of a streamed body, and workerd lets be.
		...(signedBody !== undefined
			? { body: signedBody }
			: bodied
				? { body: request.body, duplex: "half" }
				: {}),
		redirect: "manual",
	} as RequestInit);
	VISITOR_PLACES.set(visitor, place);
	PROXIED_PROJECTS.set(visitor, live.project);
	return visitor;
}

/**
 * The header a test deployment's requests may name a visitor's country in,
 * as Cloudflare would have placed them (API.md §5.46, "Testing from another
 * country"): two letters, or `XX` or nothing for a visitor not placed. Read
 * only where the deployment's own environment says
 * `PLOVENT_TEST_COUNTRY_HEADER: "1"`; anywhere else it is a header like any.
 */
export const TEST_COUNTRY_HEADER = "x-plovent-test-country";

/** Whether the deployment takes `TEST_COUNTRY_HEADER`: only where its environment says "1". */
export function takesTestCountry(env: { PLOVENT_TEST_COUNTRY_HEADER?: unknown }): boolean {
	return env.PLOVENT_TEST_COUNTRY_HEADER === "1" || env.PLOVENT_TEST_COUNTRY_HEADER === 1;
}

/**
 * A request placed in the country its `TEST_COUNTRY_HEADER` names, where the
 * deployment takes it (`takesTestCountry`): rebuilt without Cloudflare's
 * `cf`, its country in `CF-IPCountry` and its place, as a proxied visitor's
 * is, so consent, counting, `/flags`, remote config and ingest all read the
 * named country; its network and Bot Management's verdict stay Cloudflare's.
 * Any other request is the one it was.
 */
export function testPlaced(request: Request, takes: boolean): Request {
	const named = request.headers.get(TEST_COUNTRY_HEADER);
	if (!takes || named === null) return request;
	const code = named.trim().toUpperCase();
	const country = /^[A-Z]{2}$/.test(code) && code !== "XX" && code !== "T1" ? code : undefined;
	const cf = request.cf as Record<string, unknown> | undefined;
	const place = {
		...(country ? { country } : {}),
		...(typeof cf?.asn === "number" ? { asn: cf.asn } : {}),
		...(typeof cf?.asOrganization === "string" ? { asOrganization: cf.asOrganization } : {}),
		...(cf?.botManagement && typeof cf.botManagement === "object"
			? { botManagement: cf.botManagement }
			: {}),
	} as VisitorPlace;
	const headers = new Headers(request.headers);
	headers.delete(TEST_COUNTRY_HEADER);
	if (country) headers.set("cf-ipcountry", country);
	else headers.delete("cf-ipcountry");
	const bodied = request.method !== "GET" && request.method !== "HEAD";
	// A new request, not a copy: a copy would keep Cloudflare's `cf`, its real place.
	const placed = new Request(request.url, {
		method: request.method,
		headers,
		...(bodied ? { body: request.body, duplex: "half" } : {}),
		redirect: "manual",
	} as RequestInit);
	VISITOR_PLACES.set(placed, place);
	TEST_PLACED.add(placed);
	return placed;
}

/**
 * Requests placed by `TEST_COUNTRY_HEADER` alone: anyone's, from the
 * internet. The header stands in for the country Cloudflare would name,
 * and for nothing else.
 */
const TEST_PLACED = new WeakSet<Request>();

/**
 * Whether a site's own server passed the request on, through the `Site`
 * entrypoint or with a proxy secret: what may count a page served
 * (`@plovent/edge`'s `served.ts`). Never a request the test country header
 * placed: it carries a place of its own as a proxied visitor's does, and
 * came from whoever sent the header.
 */
export function passedOn(request: Request): boolean {
	return VISITOR_PLACES.has(request) && !TEST_PLACED.has(request);
}

/** A body as text, read no further than `max` bytes; undefined past it. */
async function boundedText(request: Request, max: number): Promise<string | undefined> {
	if (Number(request.headers.get("content-length") ?? Number.NaN) > max) return undefined;
	if (!request.body) return "";
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let length = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		length += value.byteLength;
		if (length > max) {
			await reader.cancel().catch(() => undefined);
			return undefined;
		}
		chunks.push(value);
	}
	const bytes = new Uint8Array(length);
	let at = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, at);
		at += chunk.byteLength;
	}
	return new TextDecoder().decode(bytes);
}

/** What of a trusted proxy's place is read: where the visitor is, their network, and Bot Management's verdict. */
const PLACE_KEYS = new Set([
	"country",
	"region",
	"regionCode",
	"city",
	"postalCode",
	"continent",
	"latitude",
	"longitude",
	"timezone",
	"asn",
	"asOrganization",
	"botManagement",
]);

/** A trusted proxy's place, its keys `VisitorPlace`'s alone. */
function trustedPlace(marked: string | null): VisitorPlace {
	return Object.fromEntries(
		Object.entries(placeFrom(marked)).filter(([key]) => PLACE_KEYS.has(key)),
	) as VisitorPlace;
}

/** An IPv4 or IPv6 address as given, trimmed; null for anything else. */
function addressOf(given: string | null): string | null {
	const text = given?.trim() ?? "";
	if (/^\d{1,3}(\.\d{1,3}){3}$/.test(text))
		return text.split(".").every((octet) => Number(octet) <= 255) ? text : null;
	if (!text.includes(":") || !/^[0-9A-Fa-f:.]+$/.test(text)) return null;
	// The URL parser holds an IPv6 address to RFC 4291's forms.
	return URL.canParse(`http://[${text}]/`) ? text : null;
}

/** The project a trusted proxy's request is held to: its secret's; undefined for any other request. */
export function proxiedProject(request: Request): string | undefined {
	return PROXIED_PROJECTS.get(request);
}

/** Where Cloudflare placed the request's visitor: as their site's server said, for one it passed on. */
export function placeOf(request: Request): IncomingRequestCfProperties | undefined {
	const place = VISITOR_PLACES.get(request);
	return (place ?? request.cf) as IncomingRequestCfProperties | undefined;
}
