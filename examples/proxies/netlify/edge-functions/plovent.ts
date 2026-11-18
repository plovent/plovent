// netlify/edge-functions/plovent.ts: capture at /_p, passed on to Plovent with each visitor's address and
// place. Set PLOVENT_HOST (your deployment's URL) and PLOVENT_PROXY_SECRET (a proxy secret) in the site's
// environment variables, scoped to Functions.
import type { Config, Context } from "@netlify/edge-functions";

export default async (request: Request, context: Context): Promise<Response> => {
	const host = Netlify.env.get("PLOVENT_HOST");
	const secret = Netlify.env.get("PLOVENT_PROXY_SECRET");
	if (!host || !secret)
		return new Response("Set PLOVENT_HOST and PLOVENT_PROXY_SECRET", { status: 503 });
	const url = new URL(request.url);
	// A page served and a form's submission are the site's own server's to say, never a visitor's to send.
	if (url.pathname === "/_p/served" || url.pathname === "/_p/form")
		return new Response("Said by the site's own server, never passed on", { status: 403 });
	const target = new URL(`/posthog${url.pathname.slice("/_p".length)}${url.search}`, host);
	const { geo } = context;
	const place = {
		country: geo.country?.code,
		regionCode: geo.subdivision?.code,
		city: geo.city,
		postalCode: geo.postalCode,
		latitude: geo.latitude,
		longitude: geo.longitude,
		timezone: geo.timezone,
	};
	const headers = new Headers(request.headers);
	for (const name of [
		"host",
		"cookie",
		"authorization",
		"x-forwarded-for",
		"x-nf-client-connection-ip",
	])
		headers.delete(name);
	// A batch (/_p/i/v1/…) names its project in `Authorization` alone, a bearer: any other is the site's own.
	const bearer = request.headers.get("authorization") ?? "";
	if (url.pathname.startsWith("/_p/i/v1/") && /^bearer [\x21-\x7e]{1,64}$/i.test(bearer))
		headers.set("authorization", bearer);
	headers.set("x-plovent-proxy", secret);
	headers.set("x-plovent-client-ip", context.ip);
	headers.set("x-plovent-visitor", encodeURIComponent(JSON.stringify(place)));
	const bodied = request.method !== "GET" && request.method !== "HEAD";
	const answered = await fetch(target, {
		method: request.method,
		headers,
		...(bodied ? { body: request.body } : {}),
		redirect: "manual",
	});
	const response = new Response(answered.body, answered);
	for (const name of ["content-encoding", "content-length", "set-cookie"])
		response.headers.delete(name);
	return response;
};

export const config: Config = { path: "/_p/*" };
