/*
 * A site on Workers, and plovent, served locally for the real-browser site
 * check (../plovent-site.js): one Worker under `wrangler dev`, which runs it
 * in workerd. The site's page is served through `@plovent/worker`'s
 * `handle`, as a site's middleware runs it: the visitor read from the
 * request, a returning visitor's flags asked of plovent and written into the
 * page's head (`HTMLRewriter`), and the request's Ray ID named in
 * `Server-Timing`. Cloudflare's edge names each request's Ray ID in `cf-ray`;
 * `wrangler dev` has no edge, so this Worker names one where there is none.
 * plovent's router answers at `/posthog` for a project with one flag,
 * `new-checkout`, and the site's server asks it in process. `/__echo` answers
 * with the tracing headers a request came with, and allows no headers across
 * origins, so a request that sent them there would fail its preflight;
 * `/__seen` is each request's method, path and tracing header,
 * `/__asked` what the site's server asked plovent, and `/__events` the events
 * plovent kept, cookieless ones through a stand-in for the deployment's
 * cookieless mode. `?consent=required` makes the page's client ask its
 * visitor first, with the banner. The browser library's scripts are the
 * Worker's static assets. Part of plovent (Apache-2.0).
 */

import { handleRequest } from "../../../../packages/edge/src/index.ts";
import { type FlagsPort, MemoryFlagStore } from "../../../../packages/flags/src/index.ts";
import { handle } from "../../../../packages/worker/src/index.ts";

const TOKEN = "phc_plovent_real_browsers";
// where the site's server finds plovent: in process, through `fetch` below
const PLOVENT = "http://plovent.internal";

const seen: Array<{ method: string; host: string; path: string; tracing: string | null }> = [];
const asked: Array<{ path: string; distinctId: unknown }> = [];
const events: Array<{
	event: string;
	distinctId: string;
	url: string | null;
	timestamp: number;
	properties: Record<string, unknown>;
}> = [];

const PAGE = `<!doctype html>
<html>
  <head>
    <title>plovent site</title>
    <script src="/plovent-browser.min.js"></script>
  </head>
  <body>
    <p id="checkout"></p>
    <script>
      // what the site's server wrote into the head, for a visitor it knew
      const bootstrap = window.__PLOVENT_BOOTSTRAP__
      window.bootstrapped = bootstrap ?? null
      // ?consent=required asks every visitor first, with the banner
      const asking = location.search.includes('consent=required')
      window.ready = plovent
        .createPostHog({
          projectToken: ${JSON.stringify(TOKEN)},
          apiHost: location.origin + '/posthog',
          // headless browsers say so in their user agent, which plovent drops otherwise
          disableBotDetection: true,
          ...(location.search.includes('storage=off') ? { storage: false } : {}),
          ...(asking ? { consent: 'required' } : {}),
          bootstrap,
          extensions: [
            plovent.identityCookie(),
            plovent.tracingHeaders({ traceparent: true }),
            plovent.flags({ bootstrap }),
          ],
        })
        .then((client) => {
          if (asking) plovent.consentBanner(client, { privacyUrl: '/privacy' })
          return (window.client = client)
        })
    </script>
  </body>
</html>`;

let flagStore: Promise<MemoryFlagStore> | undefined;
const store = () =>
	(flagStore ??= (async () => {
		const created = new MemoryFlagStore();
		await created.create(
			"new-checkout",
			{
				filters: {
					version: 2,
					return_type: "string",
					default_value: null,
					rules: [
						{ rule_type: "targeted_release", targeting: { properties: [] }, value: "one-page" },
					],
				},
			},
			"admin",
			Date.now(),
		);
		return created;
	})());

const port: FlagsPort = {
	definitions: async (at) => {
		const listed = await (await store()).list();
		return {
			flags: listed.flags,
			cohorts: listed.cohorts,
			groupTypes: listed.groupTypes,
			tallies: listed.tallies,
			tallyZone: listed.tallyZone,
			surveys: [],
			surveysOptIn: false,
			revision: listed.revision,
			read_at: at,
		};
	},
	person: async () => null,
	timezone: "UTC",
	geoip: {},
};

const deps = {
	tenants: {
		byToken: async (token: string) =>
			token === TOKEN ? { project_id: "p1", enabled: true, quota: null } : null,
	},
	// everyone is a person of their own, as in the router's tests
	people: {
		touches: 0,
		process: async (_project: string, distinctId: string, steps: unknown[]) => ({
			results: steps.map(() => ({ person_id: `person_${distinctId}`, properties: {}, created_at: 0 })),
			cached: false,
		}),
		lookup: async () => null,
	},
	sink: {
		// a canonical event's properties are JSON text, its URL a column of its own
		emit: async (
			emitted: Array<{ event: string; distinct_id: string; url: string | null; timestamp: number; properties: string }>,
		) => {
			events.push(
				...emitted.map(({ event, distinct_id, url, timestamp, properties }) => ({
					event,
					distinctId: distinct_id,
					url,
					timestamp,
					properties: JSON.parse(properties),
				})),
			);
			return undefined;
		},
	},
	meter: { record: () => {} },
	clock: { now: () => Date.now() },
	// PostHog's cookieless mode, a stand-in for @plovent/cookieless's: each event sent
	// cookieless kept under one name, standing for the day's hash, so the check sees it land.
	cookieless: {
		process: async (_tenant: unknown, wire: Array<{ distinct_id?: string; properties?: Record<string, unknown> }>) =>
			wire.map((event) => ({
				kind: "kept",
				event: event.properties?.$cookieless_mode === true ? { ...event, distinct_id: "cookieless_visit" } : event,
			})),
	},
};

const plovent = (request: Request) => handleRequest(request, { deps: deps as never, flags: () => port });

const rayId = () =>
	`${[...crypto.getRandomValues(new Uint8Array(8))].map((byte) => byte.toString(16).padStart(2, "0")).join("")}-LHR`;

export default {
	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname === "/__seen") return Response.json(seen);
		if (url.pathname === "/__asked") return Response.json(asked);
		if (url.pathname === "/__events") return Response.json(events);
		if (url.pathname === "/favicon.ico") return new Response(null, { status: 204 });
		seen.push({
			method: request.method,
			host: request.headers.get("host") ?? url.host,
			path: url.pathname,
			tracing: request.headers.get("x-plovent-distinct-id"),
		});
		if (url.pathname.startsWith("/posthog/")) return plovent(request);
		if (url.pathname === "/__echo") {
			// any origin, but no headers of its own: plovent's would fail the preflight
			const cors = { "access-control-allow-origin": "*" };
			if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
			const header = (name: string) => request.headers.get(name);
			return Response.json(
				{
					distinctId: header("x-plovent-distinct-id"),
					anonymousId: header("x-plovent-anonymous-id"),
					sessionId: header("x-plovent-session-id"),
					windowId: header("x-plovent-window-id"),
					traceparent: header("traceparent"),
				},
				{ headers: cors },
			);
		}
		if (url.pathname !== "/") return new Response("not found", { status: 404 });

		const atTheEdge = new Request(request, { headers: new Headers(request.headers) });
		if (!atTheEdge.headers.has("cf-ray")) atTheEdge.headers.set("cf-ray", rayId());
		return handle(
			atTheEdge,
			() => new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8" } }),
			{
				projectToken: TOKEN,
				host: PLOVENT,
				release: { name: "site", version: "1.0.0" },
				fetch: async (input, init) => {
					const asking = new Request(input, init);
					const body = (await asking.clone().json().catch(() => ({}))) as { distinct_id?: unknown };
					asked.push({ path: new URL(asking.url).pathname, distinctId: body.distinct_id });
					return plovent(asking);
				},
			},
		);
	},
};
