/**
 * Which hosts a project's scripts' source maps may be fetched from (API.md
 * §5.22): those its `source_map_hosts` setting lists, where it lists any;
 * else the site of the page the exception came from, which the capture
 * request's `Origin` names — a browser sets it, and a page cannot change it.
 *
 * - **Listed**, a host is itself, and `*.` before a domain is the domain and
 *   every host under it: `*.example.com` reaches `example.com` and
 *   `cdn.example.com`.
 * - **The page's site** is its host, and every host of the same registrable
 *   domain, the Public Suffix List's (tldts): a page on `www.example.com`
 *   reaches `cdn.example.com`, not `example.github.io` from `other.github.io`.
 *   A third party's CDN is reached only where it is listed.
 * - **No page**, as for a server's request, which sends no `Origin`: none,
 *   until the setting lists them.
 *
 * Every refusal says why, on the frame.
 */

import { getDomain } from "tldts";

/** Why a URL may not be fetched for the project; undefined where it may. */
export type HostPolicy = (url: URL) => string | undefined;

/** A listed host, or `*.domain`, as it is matched: lower case, no trailing dot. */
function normal(host: string): string {
	return host.trim().toLowerCase().replace(/\.$/u, "");
}

/** Whether `host` is one a listed entry names. */
function listedHost(entries: readonly string[], host: string): boolean {
	return entries.some((entry) => {
		const wanted = normal(entry);
		if (!wanted.startsWith("*.")) return host === wanted;
		const domain = wanted.slice(2);
		return host === domain || host.endsWith(`.${domain}`);
	});
}

/**
 * A host's registrable domain, the list's private suffixes among the
 * suffixes: `mine.pages.dev` and `theirs.pages.dev` are two sites, as two
 * Workers' or GitHub pages' are. Null for an address or a bare name.
 */
function siteOf(host: string): string | null {
	return getDomain(host, { allowPrivateDomains: true }) ?? null;
}

/** The host of the page an origin names; null for none, or one that is no URL. */
function pageHost(origin: string | null): string | null {
	if (!origin) return null;
	try {
		return normal(new URL(origin).hostname);
	} catch {
		return null;
	}
}

/**
 * The hosts a project's maps may be fetched from: its `source_map_hosts`
 * where it has any, else the site of the page `origin` names.
 */
export function sourceMapHosts(
	listed: readonly string[] | undefined,
	origin: string | null,
): HostPolicy {
	const entries = (listed ?? []).filter((entry) => normal(entry) !== "");
	const page = pageHost(origin);
	const site = page ? siteOf(page) : null;
	return (url) => {
		if (url.protocol !== "https:" && url.protocol !== "http:") {
			return `${url.protocol} is not fetched, only http and https`;
		}
		const host = normal(url.hostname);
		if (entries.length > 0) {
			return listedHost(entries, host)
				? undefined
				: `${host} is not one of the hosts this project's source_map_hosts setting lists`;
		}
		if (page === null) {
			return "the exception came from no page, so its scripts' hosts are unknown: list them in the project's source_map_hosts setting";
		}
		if (host === page || (site !== null && siteOf(host) === site)) return undefined;
		return `${host} is not the site of the page the exception came from, ${page}: list it in the project's source_map_hosts setting`;
	};
}
