/**
 * The project's `links` settings (API.md §5.71, §5.16): where its site
 * serves its campaign links, the prefixes it served them under before, and
 * the hosts a limited credential's link may lead to beside the project's
 * own.
 *
 * Apart from `links.ts`, which reads bodies by the API's schema, so that the
 * settings and the schema both read these without a cycle.
 */

// ---------------------------------------------------------------------------
// The hosts a limited credential may link to (`links.agent_hosts`).

/** How many hosts a project lists for its agents' links. */
export const MAX_AGENT_HOSTS = 50;

const HOST_LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
/** A host name of two labels or more, as a URL writes one: lower case, no port. */
const HOST_NAME = new RegExp(`^${HOST_LABEL}(?:\\.${HOST_LABEL})+$`);

/**
 * One entry of `links.agent_hosts` as it is kept: a host name, lower case,
 * or `*.` and a host name for every name under it. Null where it is neither:
 * a scheme, a port, a path, a space, an address, or `*` alone.
 */
export function agentHostOf(entry: string): string | null {
	const text = entry.trim().toLowerCase();
	const name = text.startsWith("*.") ? text.slice(2) : text;
	if (name.length > 253 || !HOST_NAME.test(name)) return null;
	// An address is not a name: its last label is all digits.
	if (/^[0-9]+$/.test(name.slice(name.lastIndexOf(".") + 1))) return null;
	return text;
}

/** Whether a destination's host is one a list allows: named, or under a `*.` entry (never the bare name). */
export function hostAllowed(hostname: string, allowed: Iterable<string>): boolean {
	const host = hostname.toLowerCase();
	for (const entry of allowed) {
		if (entry.startsWith("*.") ? host.endsWith(entry.slice(1)) : host === entry) return true;
	}
	return false;
}

// ---------------------------------------------------------------------------
// Where the site serves its links (`links.site_path`).

/** How many prefixes a project remembers its site served links under. */
export const MAX_FORMER_PATHS = 20;

/** The first-party path a site's Worker proxies capture under, which no links path may sit in. */
const FIRST_PARTY = "/_p";

/**
 * A path a site serves its links under, as it is kept: `/go`, no slash after
 * it. Null where it is not one: no leading `/`, the root, a `?` or `#`, a
 * character a path does not hold bare, or one under the first-party path.
 */
export function sitePathOf(entry: string): string | null {
	const path = entry.trim().replace(/\/+$/u, "");
	if (path.length > 100 || !/^(?:\/[A-Za-z0-9._~-]+)+$/u.test(path)) return null;
	if (path === FIRST_PARTY || path.startsWith(`${FIRST_PARTY}/`)) return null;
	return path;
}

export interface LinksSettings {
	/** The path the site's own Worker serves links under, such as `/go`; null where it serves none. */
	site_path: string | null;
	/** The paths it served them under before, which its Worker still answers (`former`). */
	former_site_paths: string[];
	/** Hosts a limited credential's link may lead to, beside the project's own. */
	agent_hosts: string[];
}

/** The project's `links` settings as kept, each unset one its default; what does not read is dropped. */
export function linksSettingsOf(kept: unknown): LinksSettings {
	const given = (typeof kept === "object" && kept !== null ? kept : {}) as Record<string, unknown>;
	const texts = (value: unknown): string[] =>
		Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
	const path = typeof given.site_path === "string" ? sitePathOf(given.site_path) : null;
	const former = texts(given.former_site_paths)
		.map(sitePathOf)
		.filter((entry): entry is string => entry !== null && entry !== path);
	const hosts = texts(given.agent_hosts)
		.map(agentHostOf)
		.filter((entry): entry is string => entry !== null);
	return {
		site_path: path,
		former_site_paths: [...new Set(former)].slice(0, MAX_FORMER_PATHS),
		agent_hosts: [...new Set(hosts)].slice(0, MAX_AGENT_HOSTS),
	};
}

/**
 * The settings after a change, each of the three sent replacing its own. A
 * `site_path` changed from one path to another leaves the old one among the
 * former ones, so that the links already shared under it are not forgotten;
 * the new one is never among them.
 */
export function linksSettingsChanged(
	kept: LinksSettings,
	change: Partial<LinksSettings>,
): LinksSettings {
	const path = change.site_path === undefined ? kept.site_path : change.site_path;
	const former = [...(change.former_site_paths ?? kept.former_site_paths)];
	if (
		change.former_site_paths === undefined &&
		kept.site_path !== null &&
		path !== null &&
		path !== kept.site_path
	) {
		former.push(kept.site_path);
	}
	return linksSettingsOf({
		site_path: path,
		former_site_paths: former,
		agent_hosts: change.agent_hosts ?? kept.agent_hosts,
	});
}
