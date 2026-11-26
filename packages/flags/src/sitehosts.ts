/**
 * The hosts a project's site is served on, as its own server said (API.md
 * §5.16, §5.46): each host a page served was counted on (`@plovent/edge`'s
 * `served.ts`), which is taken only from the site's own server, through the
 * `Site` entrypoint or signed under a proxy secret, and never from a
 * visitor. So a host here is one the site's Worker answered on, where a
 * page view's `$host` is whatever the holder of the project's public token
 * wrote. What the deployment fetches a page of where the project names no
 * host itself (`@plovent/api`'s `seocheck.ts`, `ownHosts`).
 *
 * Kept by the project's flags object, beside its settings: at most
 * `SITE_HOSTS_KEPT` hosts, each with when it was first and last seen and on
 * how many days. Written when a host is new, or was last written a day ago
 * or more, never a request: every isolate remembers what it sent for a day
 * (`siteHostRegistry`), and the object writes nothing for a host it wrote
 * within the day. A host counts for `SITE_HOST_COUNTED_MS` after it was
 * last seen. Nothing of a visitor is kept: a host's name and three numbers.
 */

import type { FlagStore } from "./store.ts";

const DAY_MS = 86_400_000;

/** The most hosts kept for a project: as many as its `site_hosts` setting names. */
export const SITE_HOSTS_KEPT = 20;
/** A host is written again only once it was last written this long ago. */
export const SITE_HOST_SEEN_EVERY_MS = DAY_MS;
/** How long a host counts as the site's after a page was last served on it. */
export const SITE_HOST_COUNTED_MS = 30 * DAY_MS;

/** A host a site's own server served a page on. */
export interface SeenSiteHost {
	/** Lower case, no port. */
	host: string;
	/** When it was first written, epoch ms. */
	first_seen: number;
	/** When it was last written, epoch ms: within a day or two of the last page served on it. */
	last_seen: number;
	/** The days it was written on: one a day at most. */
	days: number;
}

/** Names private networks use, never the site's own on the internet. */
const PRIVATE_SUFFIXES = [
	".localhost",
	".local",
	".internal",
	".intranet",
	".lan",
	".home",
	".corp",
	".home.arpa",
	".arpa",
	".test",
	".invalid",
	".example",
];

/**
 * Why a host's name is never one the deployment fetches, whoever names it:
 * an address, a name with no domain, or a private network's; null for a
 * name on the internet. `name` is lower case, with no trailing dot.
 */
export function privateNameRefusal(name: string): string | null {
	// An address, IPv4 in any of its spellings (the URL parser writes them dotted) or IPv6.
	if (name.startsWith("[") || /^[0-9.]+$/u.test(name) || /^0x/iu.test(name)) {
		return "an address is never fetched, only the site's own name";
	}
	if (!name.includes(".") || name === "localhost") {
		return "a name with no domain is a private network's";
	}
	if (PRIVATE_SUFFIXES.some((suffix) => name.endsWith(suffix))) {
		return "a private network's name is never fetched";
	}
	return null;
}

/** A host's name as the `site_hosts` setting takes one: dotted labels, no port. */
const NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/u;

/**
 * A host as it is kept, lower case, where it is one the deployment could
 * fetch a page of: a name as `site_hosts` takes one, on the default port,
 * and no address, `localhost` or private network's name
 * (`privateNameRefusal`). Null for anything else: a development server's
 * `localhost:5173` is the site's own server's word too, and no page to fetch.
 */
export function vouchableHost(host: string): string | null {
	const name = host.trim().toLowerCase().replace(/\.$/u, "");
	if (name.length > 253 || !NAME.test(name)) return null;
	return privateNameRefusal(name) === null ? name : null;
}

/**
 * The hosts kept once `hosts` were seen at `now`, or null where nothing is
 * to write: each new one added, and one last written a day ago or more
 * marked seen again. Where `SITE_HOSTS_KEPT` are kept, a new one takes the
 * place of the one longest unseen, and only once that one no longer counts
 * (`SITE_HOST_COUNTED_MS`): hosts still served on are never pushed out by
 * newer ones.
 */
export function siteHostsAfter(
	kept: readonly SeenSiteHost[],
	hosts: readonly string[],
	now: number,
): SeenSiteHost[] | null {
	const rows = new Map(kept.map((row) => [row.host, { ...row }]));
	let changed = false;
	for (const given of hosts) {
		const host = vouchableHost(given);
		if (host === null) continue;
		const row = rows.get(host);
		if (row) {
			if (now - row.last_seen < SITE_HOST_SEEN_EVERY_MS) continue;
			row.last_seen = now;
			row.days += 1;
			changed = true;
			continue;
		}
		if (rows.size >= SITE_HOSTS_KEPT) {
			const oldest = [...rows.values()].reduce((a, b) => (b.last_seen < a.last_seen ? b : a));
			if (now - oldest.last_seen <= SITE_HOST_COUNTED_MS) continue;
			rows.delete(oldest.host);
		}
		rows.set(host, { host, first_seen: now, last_seen: now, days: 1 });
		changed = true;
	}
	return changed ? [...rows.values()] : null;
}

/**
 * The hosts that count at `now`, the main one first: those a page was
 * served on within `SITE_HOST_COUNTED_MS`, the one seen on the most days
 * first, then the one seen first. Each is read through `vouchableHost`
 * again, so nothing kept is trusted for having been kept.
 */
export function countedSiteHosts(seen: readonly SeenSiteHost[], now: number): SeenSiteHost[] {
	return seen
		.filter(
			(row) => vouchableHost(row.host) === row.host && now - row.last_seen <= SITE_HOST_COUNTED_MS,
		)
		.sort((a, b) => b.days - a.days || a.first_seen - b.first_seen || (a.host < b.host ? -1 : 1));
}

/** What keeps a project's hosts seen. */
export interface SiteHostRows {
	/** Sees `hosts` at `now`: how many were written, new or seen again. */
	see(hosts: readonly string[], now: number): number;
	/** Every host kept, in no order. */
	seen(): SeenSiteHost[];
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS site_hosts_seen (
	host TEXT PRIMARY KEY,
	first_seen INTEGER NOT NULL,
	last_seen INTEGER NOT NULL,
	days INTEGER NOT NULL
) WITHOUT ROWID;
`;

/** How many of `next` differ from what `kept` holds of them. */
const written = (kept: readonly SeenSiteHost[], next: readonly SeenSiteHost[]): SeenSiteHost[] => {
	const before = new Map(kept.map((row) => [row.host, row]));
	return next.filter((row) => before.get(row.host)?.last_seen !== row.last_seen);
};

/** A project's hosts seen, kept in SQLite: read whole, at most `SITE_HOSTS_KEPT` rows. */
export function sqlSiteHosts(sql: SqlStorage): SiteHostRows {
	sql.exec(SCHEMA);
	const seen = () =>
		sql
			.exec<{ host: string; first_seen: number; last_seen: number; days: number }>(
				"SELECT host, first_seen, last_seen, days FROM site_hosts_seen",
			)
			.toArray()
			.map((row) => ({
				host: row.host,
				first_seen: row.first_seen,
				last_seen: row.last_seen,
				days: row.days,
			}));
	return {
		seen,
		see(hosts, now) {
			const kept = seen();
			const next = siteHostsAfter(kept, hosts, now);
			if (next === null) return 0;
			const staying = new Set(next.map((row) => row.host));
			for (const row of kept) {
				if (!staying.has(row.host))
					sql.exec("DELETE FROM site_hosts_seen WHERE host = ?", row.host);
			}
			const changed = written(kept, next);
			for (const row of changed) {
				sql.exec(
					"INSERT INTO site_hosts_seen (host, first_seen, last_seen, days) VALUES (?, ?, ?, ?) ON CONFLICT (host) DO UPDATE SET last_seen = excluded.last_seen, days = excluded.days",
					row.host,
					row.first_seen,
					row.last_seen,
					row.days,
				);
			}
			return changed.length;
		},
	};
}

/** A project's hosts seen, kept in memory: for tests, and a deployment without the object. */
export function memorySiteHosts(): SiteHostRows {
	let kept: SeenSiteHost[] = [];
	return {
		seen: () => kept.map((row) => ({ ...row })),
		see(hosts, now) {
			const next = siteHostsAfter(kept, hosts, now);
			if (next === null) return 0;
			const changed = written(kept, next).length;
			kept = next;
			return changed;
		},
	};
}

/** What each isolate has sent, by project: the host, and when. */
const sent = new Map<string, Map<string, number>>();

/** The most hosts an isolate remembers for a project: past it, a new one waits for a place. */
const SENT_KEPT = 64;

/** Where a host a site's own server served a page on is sent to be kept. */
export interface SiteHostRegistry {
	see(projectId: string, host: string): void;
}

/**
 * A registry for one request: `store` reaches a project's object, and
 * `waitUntil` keeps the call alive after the response. A page served would
 * otherwise cost a call to the project's one object, so each isolate
 * remembers the hosts it has sent, a day each: a host costs one call a day
 * an isolate, made off the response path, and the object writes at most
 * once a day a host whatever it is sent. One that fails is sent again with
 * a later page. Only so many hosts are remembered a project, and one past
 * them is not sent until a place frees: a site answering on any name under
 * its domain costs the object no call a request.
 */
export function siteHostRegistry(
	store: (projectId: string) => Pick<FlagStore, "seeSiteHosts">,
	waitUntil: (promise: Promise<unknown>) => void,
	now: () => number = Date.now,
): SiteHostRegistry {
	return {
		see(projectId, given) {
			const host = vouchableHost(given);
			if (host === null) return;
			let known = sent.get(projectId);
			if (!known) {
				known = new Map();
				sent.set(projectId, known);
			}
			const at = now();
			const last = known.get(host);
			if (last !== undefined && at - last < SITE_HOST_SEEN_EVERY_MS) return;
			if (last === undefined && known.size >= SENT_KEPT) {
				for (const [name, when] of known) {
					if (at - when >= SITE_HOST_SEEN_EVERY_MS) known.delete(name);
				}
				if (known.size >= SENT_KEPT) return;
			}
			known.set(host, at);
			const remembered = known;
			waitUntil(
				store(projectId)
					.seeSiteHosts([host], at)
					.catch((error: unknown) => {
						if (remembered.get(host) === at) remembered.delete(host);
						console.error("site host not recorded, sent again with a later page served", error);
					}),
			);
		},
	};
}

/** Forgets what this isolate has sent, for tests. */
export function forgetSiteHostsSent(): void {
	sent.clear();
}
