/**
 * Which hosts a project's scripts' source maps may be fetched from (API.md
 * §5.22): those the project names as its own, and no other. Its
 * `source_map_hosts` setting names them, and so do the hosts its site is
 * served on, the deployment's `cloudflare_hosts` for it.
 *
 * - **Named**, a host is itself, and `*.` before a domain is the domain and
 *   every host under it: `*.example.com` reaches `example.com` and
 *   `cdn.example.com`.
 * - **A project that names none fetches nothing**: its stacks are resolved
 *   from the symbol sets uploaded to it alone.
 * - **The page a request came from**, which its `Origin` names, narrows
 *   this and never widens it: a request from a page that is not on one of
 *   the project's hosts fetches nothing. Anyone holding the project's public
 *   token may send any `Origin`, so it says nothing of whose a host is; a
 *   request with none, a server's, is held to the project's hosts alone.
 *
 * Every refusal says why, on the frame.
 */

/** Why a URL may not be fetched for the project; undefined where it may. */
export type HostPolicy = (url: URL) => string | undefined;

/** A named host, or `*.domain`, as it is matched: lower case, no trailing dot. */
function normal(host: string): string {
	return host.trim().toLowerCase().replace(/\.$/u, "");
}

/** Whether `host` is one a named entry names. */
function namedHost(entries: readonly string[], host: string): boolean {
	return entries.some((entry) => {
		const wanted = normal(entry);
		if (!wanted.startsWith("*.")) return host === wanted;
		const domain = wanted.slice(2);
		return host === domain || host.endsWith(`.${domain}`);
	});
}

/** The host of the page an origin names; null for none, or one that is no URL. */
function pageHost(origin: string | null): string | null {
	if (!origin) return null;
	try {
		return normal(new URL(origin).hostname) || null;
	} catch {
		return null;
	}
}

/**
 * The hosts a project's maps may be fetched from: those its
 * `source_map_hosts` lists and those its site is served on (`served`, its
 * `cloudflare_hosts`), and only for a request that came from a page on one
 * of them, or from no page.
 */
export function sourceMapHosts(
	listed: readonly string[] | undefined,
	origin: string | null,
	served: readonly string[] = [],
): HostPolicy {
	const entries = [...(listed ?? []), ...served].filter((entry) => normal(entry) !== "");
	const page = pageHost(origin);
	return (url) => {
		if (url.protocol !== "https:" && url.protocol !== "http:") {
			return `${url.protocol} is not fetched, only http and https`;
		}
		if (entries.length === 0) {
			return "this project names no host of its own, so no source map is fetched for it: list its scripts' hosts in its source_map_hosts setting, or upload its source maps";
		}
		const host = normal(url.hostname);
		if (!namedHost(entries, host)) {
			return `${host} is not one of this project's hosts: list it in the project's source_map_hosts setting`;
		}
		if (page !== null && !namedHost(entries, page)) {
			return `the exception came from a page on ${page}, which is not one of this project's hosts: list it in the project's source_map_hosts setting`;
		}
		return undefined;
	};
}
