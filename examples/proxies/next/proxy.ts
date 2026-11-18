// proxy.ts, beside `app/`: capture at /_p, passed on to Plovent with each visitor's address and place.
// Set PLOVENT_HOST (your deployment's URL) and PLOVENT_PROXY_SECRET (a proxy secret) in the project's
// environment variables, and `skipTrailingSlashRedirect: true` in next.config.ts.

/** What answers a hop, not the visitor's request: never passed on. */
const HOP = ["connection", "keep-alive", "transfer-encoding", "upgrade", "te", "host", "expect"];

export async function proxy(request: Request): Promise<Response> {
	const { PLOVENT_HOST, PLOVENT_PROXY_SECRET } = process.env;
	if (!PLOVENT_HOST || !PLOVENT_PROXY_SECRET)
		return new Response("Set PLOVENT_HOST and PLOVENT_PROXY_SECRET", { status: 503 });
	const url = new URL(request.url);
	// A page served and a form's submission are the site's own server's to say, never a visitor's to send.
	if (url.pathname === "/_p/served" || url.pathname === "/_p/form")
		return new Response("Said by the site's own server, never passed on", { status: 403 });
	const target = new URL(`/posthog${url.pathname.slice("/_p".length)}${url.search}`, PLOVENT_HOST);
	const given = (name: string) => request.headers.get(name) || undefined;
	const number = (name: string) => (given(name) ? Number(given(name)) : undefined);
	const city = given("x-vercel-ip-city");
	// Vercel's own, which it sets for every request and overwrites when a client sends them.
	const place = {
		country: given("x-vercel-ip-country"),
		regionCode: given("x-vercel-ip-country-region"),
		city: city && decodeURIComponent(city),
		continent: given("x-vercel-ip-continent"),
		postalCode: given("x-vercel-ip-postal-code"),
		latitude: number("x-vercel-ip-latitude"),
		longitude: number("x-vercel-ip-longitude"),
		timezone: given("x-vercel-ip-timezone"),
	};
	const headers = new Headers(request.headers);
	for (const name of [...HOP, "cookie", "authorization", "x-forwarded-for", "x-real-ip"])
		headers.delete(name);
	// A batch (/_p/i/v1/…) names its project in `Authorization` alone, a bearer: any other is the site's own.
	const bearer = given("authorization") ?? "";
	if (url.pathname.startsWith("/_p/i/v1/") && /^bearer [\x21-\x7e]{1,64}$/i.test(bearer))
		headers.set("authorization", bearer);
	headers.set("x-plovent-proxy", PLOVENT_PROXY_SECRET);
	headers.set("x-plovent-client-ip", given("x-real-ip") ?? "");
	headers.set("x-plovent-visitor", encodeURIComponent(JSON.stringify(place)));
	const bodied = request.method !== "GET" && request.method !== "HEAD";
	const answered = await fetch(target, {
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

export const config = { matcher: "/_p/:path*" };
