/**
 * A deployment's capture, served from a site's own domain: the Worker
 * "Serve from your domain" on /start puts on a route, `<domain>/_p/*`, for a
 * site that isn't a Worker of its own with Plovent's middleware (which
 * serves `/_p` itself). Each request is passed on through the service
 * binding to the deployment's `Site` entrypoint, as the visitor's, with
 * where Cloudflare placed them (`proxyCapture`, API.md §5.46): the browser
 * client's capture, and the page-view beacon's, its script for the page's
 * tag (`/_p/beacon.js`) and each view it reports (`/_p/v`), which the
 * deployment records for the project the tag names.
 */

import { proxyCapture } from "@plovent/worker";

interface Env {
	PLOVENT: Fetcher;
	/** The path the route serves, `/_p` unless the install said. */
	CAPTURE_PATH?: string;
}

export default {
	async fetch(request, env) {
		const answered = await proxyCapture(request, {
			binding: "PLOVENT",
			env: env as unknown as Record<string, unknown>,
			firstParty: { path: env.CAPTURE_PATH },
		});
		return answered ?? new Response(null, { status: 404 });
	},
} satisfies ExportedHandler<Env>;
