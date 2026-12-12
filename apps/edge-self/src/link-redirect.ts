/**
 * A campaign link followed (API.md §5.71): `/l/<key>` for the deployment's
 * default project, `/l/<project>/<key>` for one it names, answered with a
 * redirect to the link's destination, its campaign tags added and the link
 * named in the landing address (`plv_l`), and counted as a click.
 *
 * - **The destination** is the link's own address, and only that: an
 *   `https:` address someone with `link:write` kept. What the request adds
 *   is query parameters the destination does not name already; it never
 *   changes where the redirect leads.
 * - **The click** is an event of no one (`$link_click`, under an id no other
 *   event shares, with no person, session, device or address): the link, the
 *   host it was followed on, the site it was followed from, and the country
 *   Cloudflare placed the request in. Its marks are the redirect's alone
 *   (`serverLinks` in `@plovent/ingest`), so a click counted is one this
 *   redirected.
 * - **Not counted, and redirected all the same**: a `HEAD`, a browser's
 *   prefetch or a preview, a bot by its user agent (a link preview's fetch
 *   among them), a request naming no user agent, and one past the limit for
 *   its address and link. Counting never delays or fails the redirect.
 *
 * A link is read from the project's library object and kept by each isolate
 * for a minute, a key that is no link's for ten seconds: a change reaches
 * every isolate within the minute.
 *
 * **On the site's own address** (`@plovent/worker`'s `links`), the site's
 * Worker takes the request and asks here where the link lands, at
 * `/posthog/link` (`linkIntake`): the same lookup, landing address and
 * click, and the Worker redirects. What it says of the request, whether it
 * is one to count and whose it was, is believed only where the Worker is
 * the one saying it, as a form's submission is (`form-intake.ts`): through
 * the `Site` entrypoint, with the visitor in the body; or over the
 * internet with its proxy secret and the body signed, for its secret's
 * project alone, the visitor the one its headers name. Anything else, a
 * visitor counting clicks of their own making, is refused.
 */

import { LINK_KEY, LINK_PARAM, LINK_PATH } from "@plovent/api";
import { clientAddress } from "@plovent/edge";
import { previewFetch, userAgentBot } from "@plovent/edge/bots";
import { LINK_CLICK_EVENT, LINKS_LIB } from "@plovent/ingest";
import { LINK_TAGS, type StoredLink } from "@plovent/library";
import { UNLINKED_PREFIX } from "@plovent/schema";
import type { WireEvent } from "@plovent/wire-posthog";
import { placeOf, proxiedProject } from "./proxied.ts";

/** Clicks counted a minute from one address on one link; past it they redirect uncounted. */
export const LINK_CLICKS_A_MINUTE = 30;

/** How long an isolate keeps a link it read, and a key it found no link under. */
export const LINK_KEPT_MS = 60_000;
export const LINK_MISSING_MS = 10_000;
/** How many keys an isolate keeps: the oldest goes for a new one past it. */
export const LINKS_KEPT = 1_000;

/** The longest landing address a request's own parameters may make: past it they are left out. */
const LANDING_MAX = 8_192;

/** A project a link is followed for: its id, and the token its clicks are stored under. */
export interface LinkProject {
	id: string;
	token: string;
}

/** A link as kept by an isolate, or the lack of one, and when it was read. */
export type KeptLinks = Map<string, { link: StoredLink | null; at: number }>;

const KEPT: KeptLinks = new Map();

export interface LinkDeps {
	/** The project an address names; the deployment's default for null. Null where it names none. */
	project(id: string | null): LinkProject | null;
	/** A project's link by its key, null for none; absent where the deployment keeps no library. */
	link?: ((project: string, key: string) => Promise<StoredLink | null>) | undefined;
	/** Counts once toward a limit a minute under a key; false past it. Absent: unlimited. */
	take?: ((key: string, limit: number) => Promise<boolean>) | undefined;
	/** Stores a click for the project, placed in `country` alone. */
	store(project: LinkProject, click: WireEvent, country: string | null): Promise<unknown>;
	waitUntil(promise: Promise<unknown>): void;
	now?: (() => number) | undefined;
	/** The links kept, an isolate's own unless given. */
	kept?: KeptLinks | undefined;
}

/** What is read of a request following a link, whoever took it. */
export interface LinkAsk {
	project: LinkProject;
	key: string;
	/** The request's own query, passed on where the destination names none of it. */
	query: URLSearchParams;
	/** The host the link was followed on. */
	host: string;
	/** The page it was followed from, as the request's `Referer` says; null for none. */
	referrer: string | null;
	country: string | null;
	userAgent: string | null;
	/** The address the limit counts by; null where there is none, and no limit then. */
	address: string | null;
	/** Whether the request is one to count at all: a `GET` that is no prefetch or preview. */
	counted: boolean;
}

/**
 * The project and key an address names: `/l/<key>` or `/l/<project>/<key>`.
 * Undefined for a path that is no link's at all, which is someone else's to
 * answer; null for one under `/l/` that names no key a link can have.
 */
export function linkPathOf(
	pathname: string,
): { project: string | null; key: string } | null | undefined {
	if (!pathname.startsWith(`${LINK_PATH}/`)) return undefined;
	const segments = pathname.slice(LINK_PATH.length + 1).split("/");
	if (segments.length > 2) return null;
	let decoded: string[];
	try {
		decoded = segments.map((segment) => decodeURIComponent(segment));
	} catch {
		return null;
	}
	// A key is kept in lower case; one typed otherwise is still its link's.
	const key = (decoded.at(-1) ?? "").toLowerCase();
	if (!LINK_KEY.test(key)) return null;
	const project = decoded.length === 2 ? (decoded[0] ?? "") : null;
	if (project === "") return null;
	return { project, key };
}

/**
 * Where a link lands: its destination, with each campaign tag it holds
 * where the destination names none of that tag already, then each of the
 * request's own parameters the result does not name (never `plv_l`), then
 * `plv_l`, the link's key, whatever the request said. The destination's
 * fragment is kept. Where the request's parameters would make an address
 * too long to follow, they are left out.
 */
export function landingOf(
	link: Pick<StoredLink, "url" | "key" | (typeof LINK_TAGS)[number]>,
	query: URLSearchParams,
): string {
	const tagged = new URL(link.url);
	for (const tag of LINK_TAGS) {
		const value = link[tag];
		if (value !== null && !tagged.searchParams.has(tag)) tagged.searchParams.set(tag, value);
	}
	const landing = new URL(tagged);
	const named = new Set(landing.searchParams.keys());
	for (const [name, value] of query) {
		if (name !== LINK_PARAM && !named.has(name)) landing.searchParams.append(name, value);
	}
	landing.searchParams.set(LINK_PARAM, link.key);
	if (landing.href.length <= LANDING_MAX) return landing.href;
	tagged.searchParams.set(LINK_PARAM, link.key);
	return tagged.href;
}

/** Whether a request is a browser fetching ahead of a click, or a preview of the page, not a visit. */
export function isPrefetch(headers: Headers): boolean {
	const purposes = [
		headers.get("purpose"),
		headers.get("sec-purpose"),
		headers.get("x-purpose"),
		headers.get("x-moz"),
	];
	return purposes.some((purpose) => /prefetch|prerender|preview/i.test(purpose ?? ""));
}

/** The site a link was followed from: its `Referer`'s host, or `$direct`. */
function referringDomain(referrer: string | null): string {
	if (!referrer) return "$direct";
	try {
		return new URL(referrer).hostname || "$direct";
	} catch {
		return "$direct";
	}
}

/**
 * The click a followed link is stored as: no one's, under an id of its own,
 * naming the link, where it was followed and from which site, and the
 * campaign tags the link holds, so clicks are counted by them too.
 */
export function clickOf(
	link: StoredLink,
	ask: Pick<LinkAsk, "host" | "referrer">,
	now: number,
): WireEvent {
	const tags: Record<string, string> = {};
	for (const tag of LINK_TAGS) {
		const value = link[tag];
		if (value !== null) tags[tag] = value;
	}
	return {
		event: LINK_CLICK_EVENT,
		distinct_id: `${UNLINKED_PREFIX}${crypto.randomUUID()}`,
		timestamp: new Date(now).toISOString(),
		properties: {
			...tags,
			$lib: LINKS_LIB,
			$link_id: link.id,
			$link_key: link.key,
			$link_host: ask.host,
			$link_url: link.url,
			$referring_domain: referringDomain(ask.referrer),
			$process_person_profile: false,
			$cookieless_unlinked: true,
		},
	};
}

/** A project's link under a key, as this isolate keeps it or the library says; null for none. */
async function linkFor(deps: LinkDeps, project: string, key: string): Promise<StoredLink | null> {
	if (!deps.link) return null;
	const kept = deps.kept ?? KEPT;
	const now = (deps.now ?? Date.now)();
	const name = `${project}\u0000${key}`;
	const found = kept.get(name);
	if (found && now - found.at < (found.link ? LINK_KEPT_MS : LINK_MISSING_MS)) return found.link;
	const link = await deps.link(project, key);
	kept.delete(name);
	if (kept.size >= LINKS_KEPT) {
		const oldest = kept.keys().next();
		if (!oldest.done) kept.delete(oldest.value);
	}
	kept.set(name, { link, at: now });
	return link;
}

/** Whether a click is counted: a request to count, from what names itself and is no bot, under its limit. */
async function counts(deps: LinkDeps, ask: LinkAsk): Promise<boolean> {
	if (!ask.counted || !ask.userAgent) return false;
	if (userAgentBot(ask.userAgent) || previewFetch(ask.userAgent)) return false;
	if (!deps.take || ask.address === null) return true;
	return deps.take(`link:${ask.project.id}:${ask.key}:${ask.address}`, LINK_CLICKS_A_MINUTE);
}

/**
 * A link followed: where it lands, its click counted behind the answer
 * where it is one to count; null for a key that is no link's. Counting
 * never fails it: what goes wrong there is logged and left.
 */
export async function followLink(deps: LinkDeps, ask: LinkAsk): Promise<{ url: string } | null> {
	const link = await linkFor(deps, ask.project.id, ask.key);
	if (!link) return null;
	const url = landingOf(link, ask.query);
	const now = (deps.now ?? Date.now)();
	deps.waitUntil(
		(async () => {
			try {
				if (await counts(deps, ask)) {
					await deps.store(ask.project, clickOf(link, ask, now), ask.country);
				}
			} catch (error) {
				console.warn(
					"link click not counted",
					error instanceof Error ? `${error.name}: ${error.message}` : "error",
				);
			}
		})(),
	);
	return { url };
}

const plain = (status: number, text: string, headers: Record<string, string> = {}) =>
	new Response(text, {
		status,
		headers: {
			"content-type": "text/plain;charset=UTF-8",
			"cache-control": "no-store",
			...headers,
		},
	});

/**
 * A request to a link's address on the deployment, answered: 302 to where
 * the link lands, never kept by a cache; 404 for a project or key that is
 * none; 405 for anything but `GET` and `HEAD`; 503 where the link could not
 * be read, to be followed again.
 */
export async function linkRedirect(
	request: Request,
	named: { project: string | null; key: string } | null,
	deps: LinkDeps,
	place: { country: string | null; address: string | null },
): Promise<Response> {
	if (request.method !== "GET" && request.method !== "HEAD") {
		return plain(405, "A link is followed with GET.\n", { allow: "GET, HEAD" });
	}
	const project = named ? deps.project(named.project) : null;
	if (!named || !project) return plain(404, "There is no such link.\n");
	const url = new URL(request.url);
	let followed: { url: string } | null;
	try {
		followed = await followLink(deps, {
			project,
			key: named.key,
			query: url.searchParams,
			host: url.host,
			referrer: request.headers.get("referer"),
			country: place.country,
			userAgent: request.headers.get("user-agent"),
			address: place.address,
			counted: request.method === "GET" && !isPrefetch(request.headers),
		});
	} catch (error) {
		console.error(
			"link unread",
			error instanceof Error ? `${error.name}: ${error.message}` : "error",
		);
		return plain(503, "This link could not be read just now. Try it again.\n", {
			"retry-after": "5",
		});
	}
	if (!followed) return plain(404, "There is no such link.\n");
	return new Response(null, {
		status: 302,
		headers: { location: followed.url, "cache-control": "no-store" },
	});
}

/** The most bytes a site's Worker sends to ask of one link. */
export const LINK_INTAKE_MAX_BYTES = 16 * 1024;

const refusal = (status: number, code: string, detail: string) =>
	Response.json(
		{
			type:
				status === 403
					? "permission_denied"
					: status === 404
						? "not_found"
						: status === 503
							? "unavailable"
							: "invalid_request",
			code,
			detail,
		},
		{ status, headers: { "cache-control": "no-store" } },
	);

/** A string of the body's, at most `most` characters; undefined for anything else. */
const said = (value: unknown, most: number): string | undefined =>
	typeof value === "string" && value.length <= most ? value : undefined;

/**
 * A link followed on a site's own address, asked of the deployment by the
 * site's Worker: `{ api_key, key, query, host, referrer, counted, visitor }`,
 * answered `{ url }`, where it lands, the click counted behind the answer
 * as one followed here is; 404 `no_link` for a key that is none, which the
 * Worker then leaves to the site's own page. Refused from anyone but the
 * site's Worker, 403.
 */
export async function linkIntake(
	request: Request,
	deps: Omit<LinkDeps, "project">,
	context: {
		/** Whether it came through the `Site` entrypoint as the site's own request. */
		bound: boolean;
		/** The project a token is, null for none. */
		project: (token: string) => Promise<LinkProject | null>;
	},
): Promise<Response> {
	if (request.method !== "POST")
		return new Response(null, { status: 405, headers: { allow: "POST" } });
	const proxied = proxiedProject(request);
	if (!context.bound && proxied === undefined)
		return refusal(
			403,
			"not_the_site",
			"where a link followed on a site lands is asked by the site's own Worker: follow the link itself",
		);
	const text = await request.text();
	if (text.length > LINK_INTAKE_MAX_BYTES)
		return refusal(413, "too_large", `the body is over ${LINK_INTAKE_MAX_BYTES} bytes`);
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		return refusal(400, "invalid_json", "a link followed is asked as JSON");
	}
	if (body === null || typeof body !== "object" || Array.isArray(body))
		return refusal(400, "invalid_json", "a link followed is asked as a JSON object");
	const record = body as Record<string, unknown>;
	const project = typeof record.api_key === "string" ? await context.project(record.api_key) : null;
	if (!project) return refusal(401, "invalid_api_key", "`api_key` is no project's token here");
	if (proxied !== undefined && proxied !== project.id)
		return refusal(403, "wrong_project", "the proxy secret is another project's");
	const key = said(record.key, 64)?.toLowerCase() ?? "";
	if (!LINK_KEY.test(key)) return refusal(404, "no_link", "there is no such link");
	const host = said(record.host, 255);
	if (!host) return refusal(400, "invalid_value", "`host` is the host the link was followed on");
	const visitor =
		record.visitor !== null && typeof record.visitor === "object"
			? (record.visitor as Record<string, unknown>)
			: {};
	// A trusted proxy names its visitor in its headers, as `fromTheInternet` took them; through
	// the binding the Worker's word is the body's.
	const overInternet = proxied !== undefined;
	const country = overInternet ? placeOf(request)?.country : visitor.country;
	const address = overInternet ? clientAddress(request) : (said(visitor.address, 64) ?? null);
	const userAgent = overInternet
		? request.headers.get("user-agent")
		: (said(visitor.user_agent, 4096) ?? null);
	let followed: { url: string } | null;
	try {
		followed = await followLink(
			{ ...deps, project: () => project },
			{
				project,
				key,
				query: new URLSearchParams(said(record.query, 8192) ?? ""),
				host,
				referrer: said(record.referrer, 4096) ?? null,
				country: typeof country === "string" && /^[A-Z]{2}$/u.test(country) ? country : null,
				userAgent,
				address,
				counted: record.counted === true,
			},
		);
	} catch (error) {
		console.error(
			"link unread",
			error instanceof Error ? `${error.name}: ${error.message}` : "error",
		);
		return refusal(503, "unavailable", "the link could not be read just now");
	}
	if (!followed) return refusal(404, "no_link", "there is no such link");
	return Response.json(followed, { headers: { "cache-control": "no-store" } });
}
