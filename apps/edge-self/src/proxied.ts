/**
 * A visitor's capture that their site serves from its own address
 * (`@plovent/worker`'s `proxyCapture`), passed on through the `Site`
 * entrypoint: the visitor's, not the site's, so held to the limits a request
 * from the internet is, and placed where Cloudflare placed the visitor, as
 * their site's server said.
 */

/**
 * The header a site's server marks a visitor's request with when it serves
 * capture from its own address: where Cloudflare placed the visitor
 * (`VisitorPlace`), as JSON, URI-encoded. Read only through the `Site`
 * entrypoint, which only a Worker on this account can hold; over the
 * internet it means nothing.
 */
export const PROXIED_HEADER = "x-plovent-visitor";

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
	let place: VisitorPlace = {};
	try {
		const parsed: unknown = JSON.parse(decodeURIComponent(marked));
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
			place = parsed as VisitorPlace;
	} catch {
		// no place, then: as a request whose country Cloudflare doesn't know
	}
	const headers = new Headers(request.headers);
	headers.delete(PROXIED_HEADER);
	if (typeof place.country === "string") headers.set("cf-ipcountry", place.country);
	else headers.delete("cf-ipcountry");
	const visitor = new Request(request, { headers });
	VISITOR_PLACES.set(visitor, place);
	return visitor;
}

/** Where Cloudflare placed the request's visitor: as their site's server said, for one it passed on. */
export function placeOf(request: Request): IncomingRequestCfProperties | undefined {
	const place = VISITOR_PLACES.get(request);
	return (place ?? request.cf) as IncomingRequestCfProperties | undefined;
}
