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
 *
 * And the host it was served on is one of the site's own, by the site's own
 * server's word (`siteHosts`, API.md §5.16): what the deployment later
 * fetches a page of where the project names no host itself. Taken from
 * nothing else: a request no site's server passed on is refused before its
 * host is read, and a page view's `$host` is anyone's to write.
 */

import { countryCode } from "@plovent/cookieless/portable";
import { errorResponse, rateLimited } from "@plovent/wire-posthog";
import { boundedText } from "./beacon.ts";
import { botRequestOf, screenEvent, userAgentBot } from "./bots.ts";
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

/**
 * What an agent asked of a site, as `@plovent/worker` counts it beside the
 * pages served (the internal plan's G2): a page's Markdown by
 * negotiation (`markdown`) or at its `.md` path (`md`), or `/llms.txt`
 * (`llms_txt`).
 */
export type AgentRequestKind = "markdown" | "md" | "llms_txt";

export const AGENT_REQUEST_KINDS: readonly AgentRequestKind[] = ["markdown", "md", "llms_txt"];

/**
 * How an agent's request is known to be its own: Cloudflare checked its
 * Web Bot Auth signature (`signed`: `botManagement.signedAgent`) or
 * verified the bot (`verified`: `botManagement.verifiedBot`), or it only
 * sent a Web Bot Auth signature nothing here checked (`claimed`: a
 * `Signature-Agent` and a `Signature-Input` tagged `web-bot-auth`), or none.
 */
export type AgentIdentity = "signed" | "verified" | "claimed" | "none";

/**
 * An agent's request, as it is counted: whose, where, its kind, and the
 * agent: the name its user agent gives where it names a bot (`GPTBot`,
 * `Claude-User`), Cloudflare's verified bot category, how it is known, and
 * the host its `Signature-Agent` names (its key directory's). Nothing of a
 * person: a browser's user agent names no bot, so it is kept as none.
 */
export interface AgentRequest extends ServedPage {
	kind: AgentRequestKind;
	/** The bot its user agent names, the catalog's spelling; null where it names none. */
	agent: string | null;
	/** Cloudflare's verified bot category, where it verified the bot. */
	category: string | null;
	identity: AgentIdentity;
	/** The host a Web Bot Auth `Signature-Agent` names; null where none is sent. */
	signatureAgent: string | null;
}

/** Where pages served are counted: the deployment's dataset. */
export interface ServedCounter {
	count(page: ServedPage): void;
	/** Where agents' requests are counted; absent, each is taken and counted nowhere. */
	agent?(request: AgentRequest): void;
}

/**
 * The host a Web Bot Auth `Signature-Agent` names, where the request also
 * carries a `Signature-Input` tagged `web-bot-auth`: its value a quoted
 * `https://` URL, as Cloudflare takes one
 * (developers.cloudflare.com/bots/reference/bot-verification/web-bot-auth/,
 * read 2026-11-18). Null for anything else.
 */
export function signatureAgentOf(headers: Headers): string | null {
	const agent = headers.get("signature-agent")?.trim() ?? "";
	const input = headers.get("signature-input") ?? "";
	if (!/;\s*tag\s*=\s*"web-bot-auth"/iu.test(input)) return null;
	const quoted = /^"(https:\/\/[^"\s]{1,200})"$/u.exec(agent)?.[1];
	if (!quoted) return null;
	try {
		const host = new URL(quoted).hostname.toLowerCase();
		return HOST.test(host) ? host : null;
	} catch {
		return null;
	}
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
	const kind = body?.kind;
	if (
		typeof token !== "string" ||
		typeof host !== "string" ||
		typeof path !== "string" ||
		!HOST.test(host) ||
		!PATH.test(path) ||
		(kind !== undefined && !AGENT_REQUEST_KINDS.includes(kind as AgentRequestKind))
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
	// The host is the site's own, whoever the page was for: its server said it served one there.
	options.siteHosts?.see(tenant.project_id, host);
	const bot = botRequestOf(
		request,
		true,
		options.network ?? null,
		options.bots?.cloudflare ?? null,
	);
	// An agent's request: counted bots and all, as it is an agent's, named by what it says of itself.
	if (kind !== undefined) {
		const verdict = bot.cloudflare;
		const said = bot.userAgent === null ? null : userAgentBot(bot.userAgent);
		const signatureAgent = signatureAgentOf(request.headers);
		const identity: AgentIdentity = verdict?.signedAgent
			? "signed"
			: verdict?.verifiedBot
				? "verified"
				: signatureAgent
					? "claimed"
					: "none";
		options.served?.agent?.({
			project: tenant.project_id,
			host: host.toLowerCase(),
			path,
			country: countryCode(options.deps.geo?.country),
			kind: kind as AgentRequestKind,
			// A name only a bot gives itself: an impossible browser's user agent names no one.
			agent: said && said.reason !== "ua_impossible" ? (said.name?.slice(0, 60) ?? null) : null,
			category: verdict?.verifiedBot || verdict?.signedAgent ? (verdict.category ?? null) : null,
			identity,
			signatureAgent,
		});
		return counted();
	}
	// A bot's page is left out, read as the browser's own request is: its user agent and headers.
	const screened = screenEvent(
		{ event: "$pageview", properties: { $lib: "plovent-browser" } },
		bot,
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
