/**
 * A page a site's own server served, counted (`@plovent/worker`'s
 * `servedPages`, API.md §5.46): `POST /posthog/served`, passed on by the
 * site's server through the `Site` entrypoint or with a proxy secret, never
 * from the internet. Counted as a plain number by project, host, path and
 * the visitor's country, for everyone the site served: one who said no,
 * whose browser sends Global Privacy Control, or whose page runs no script
 * among them. Nothing that tells one visitor from another is kept: no id,
 * no hash, no address, no user agent, which the request carries only so
 * that a bot's page is left out, as the project's filter reads it
 * (`screenEvent`). The analytics' gap, against what a page's script
 * counted, is then a number rather than a guess.
 */

import { countryCode } from "@plovent/cookieless/portable";
import { errorResponse, rateLimited } from "@plovent/wire-posthog";
import { boundedText } from "./beacon.ts";
import { botRequestOf, screenEvent } from "./bots.ts";
import type { EdgeOptions } from "./router.ts";

/** Where a page served is counted: `/posthog/served`. */
export const SERVED_PATH = "/served";

/** A page served, as it is counted: whose, where, and the visitor's country, nothing else. */
export interface ServedPage {
	project: string;
	host: string;
	/** Its path, without a query. */
	path: string;
	/** Where Cloudflare placed the visitor; null where it could not. */
	country: string | null;
}

/** Where pages served are counted: the deployment's dataset. */
export interface ServedCounter {
	count(page: ServedPage): void;
}

/** The most of a count's body read: a token, a host and a path are no more. */
const SERVED_MAX_BYTES = 4096;

/** A host as a URL gives one, its port among it. */
const HOST = /^[a-z0-9.-]{1,253}(:\d{1,5})?$/iu;

/** A page's path: from the root, at most 1,000 characters. */
const PATH = /^\/[^\s?#]{0,999}$/u;

/**
 * A page served, counted where the deployment counts them (`served`), and
 * answered 204, counted or not: one a bot was served is not. Refused: 405
 * for anything but a `POST`, 403 for one no site's server passed on, or a
 * proxy's for another project, 400 for what is no count, 401 for a token
 * no project has, and 429 past the project's rate limits or its visitor's
 * address's, which their capture is held to (API.md §3.10).
 */
export async function servedPage(request: Request, options: EdgeOptions): Promise<Response> {
	if (request.method !== "POST") return errorResponse(request, 405, "Method not allowed");
	if (!options.passedOn) {
		return errorResponse(request, 403, "A page served is counted by the site's own server");
	}
	const text = await boundedText(request, SERVED_MAX_BYTES);
	let body: Record<string, unknown> | undefined;
	try {
		const parsed: unknown = text === undefined ? undefined : JSON.parse(text);
		body =
			typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
				? (parsed as Record<string, unknown>)
				: undefined;
	} catch {
		body = undefined;
	}
	const token = body?.api_key;
	const host = body?.host;
	const path = body?.path;
	if (
		typeof token !== "string" ||
		typeof host !== "string" ||
		typeof path !== "string" ||
		!HOST.test(host) ||
		!PATH.test(path)
	) {
		return errorResponse(request, 400, "Not a page served");
	}
	const tenant = await options.deps.tenants.byToken(token);
	if (!tenant?.enabled) return errorResponse(request, 401, "Unknown project");
	if (options.proxiedFor !== undefined && tenant.project_id !== options.proxiedFor) {
		return errorResponse(request, 403, "The proxy secret is another project's");
	}
	// Held to the limits a page's capture is, counted as one event: no count costs less to send.
	const limited = options.limits ? await options.limits.admit(tenant, request, 1) : null;
	if (limited) return rateLimited(request, limited.retryAfter);
	const counted = () => new Response(null, { status: 204 });
	// A bot's page is left out, read as the browser's own request is: its user agent and headers.
	const screened = screenEvent(
		{ event: "$pageview", properties: { $lib: "plovent-browser" } },
		botRequestOf(request, true, options.network ?? null, options.bots?.cloudflare ?? null),
	);
	if (screened && screened.reasons.length > 0) return counted();
	options.served?.count({
		project: tenant.project_id,
		host: host.toLowerCase(),
		path,
		country: countryCode(options.deps.geo?.country),
	});
	return counted();
}
