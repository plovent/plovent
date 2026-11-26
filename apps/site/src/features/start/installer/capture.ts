/**
 * "Serve from your domain": a deployment's capture served from one of the
 * account's own domains, for a site that isn't a Worker with Plovent's
 * middleware (which serves `/_p` itself). The release's capture Worker
 * (apps/capture), `<name>-capture`, bound to the deployment's `Site`
 * entrypoint, on a route, `<domain>/_p/*`: the site's script tag then sends
 * to `https://<domain>/_p`, its own address, and the deployment takes each
 * request as the visitor's (API.md §5.46). A service binding reaches only a
 * Worker on its own account, so only the deployment's account's domains can.
 * Done at once, in the callback, as it is two calls: no install runs it.
 * The domain is told to Cloudflare alone: it is not made one of the
 * project's own hosts (its `site_hosts` setting, API.md §5.16), which takes
 * full access to the deployment, and this holds Cloudflare's sign-in and no
 * token of the deployment's. The screen says the command instead
 * (install.ts's `siteHostsCommand`).
 */

import { CaptureRefused } from "../cloudflare.ts";
import { CAPTURE_TAG, partsOf } from "../install.ts";
import type { Release, ReleaseStore } from "./release.ts";
import { ApiError, type Rest } from "./rest.ts";
import { nothingMade, upload } from "./steps.ts";

/** Where the capture Worker serves, on the domain. */
export const CAPTURE_PATH = "/_p";

/** A call under `/zones`, outside the account, as the grant's token makes it (`Rest.zone`). */
export type ZoneCall = Rest["zone"];

interface Zone {
	id: string;
	name: string;
	status: string;
	account: { id: string };
}

interface DnsRecord {
	name: string;
	type: string;
	proxied?: boolean;
}

interface Route {
	id: string;
	pattern: string;
	script?: string | null;
}

/** The domain a person typed, as a zone's name: no scheme, path or `www.`'s difference made. */
export function domainOf(typed: string): string | undefined {
	const host = typed
		.trim()
		.toLowerCase()
		.replace(/^[a-z]+:\/\//u, "")
		.replace(/[/?#].*$/u, "")
		.replace(/\.$/u, "");
	return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/u.test(host) ? host : undefined;
}

/**
 * Puts the deployment `name`'s capture on `domain`'s `/_p`: its capture
 * Worker uploaded (again, where it is there), then the route made, or
 * pointed at it where one has the pattern. The zone is the one whose name
 * `domain` is, or ends with, on the deployment's own account.
 */
export async function serveCapture(
	{
		api,
		zones,
		store,
		release,
		fetch,
	}: {
		api: Rest;
		zones: ZoneCall;
		store: ReleaseStore;
		release: Release;
		fetch: typeof globalThis.fetch;
	},
	name: string,
	domain: string,
): Promise<{ host: string; path: string; script: string }> {
	if (!release.capture)
		throw new CaptureRefused("capture-release", "This release can't serve capture from a domain");
	const zone = await zoneOf(zones, api.accountId, domain);
	await proxiedOn(zones, zone, domain);
	const script = partsOf(name).capture;
	if ((await ownerOf(api, script)) === "other")
		throw new CaptureRefused(
			"worker-taken",
			`A Worker named ${script} is there already, and Plovent didn't make it`,
		);
	await upload(
		{
			api,
			install: { id: `capture-${name}`, name, location: "auto" },
			release,
			store,
			made: nothingMade(),
			kept: {},
			mayMakeTokens: false,
			save: async () => {},
			fetch,
		},
		release.capture,
		script,
		{ secrets: {}, vars: { CAPTURE_PATH }, tags: [CAPTURE_TAG] },
	);
	const pattern = `${domain}${CAPTURE_PATH}/*`;
	const routes = await zones<Route[]>("GET", `/${zone.id}/workers/routes`);
	const held = routes.find((route) => route.pattern === pattern);
	if (held && held.script && held.script !== script)
		throw new CaptureRefused("route-taken", `${pattern} already runs the Worker ${held.script}`);
	if (held) await zones("PUT", `/${zone.id}/workers/routes/${held.id}`, { pattern, script });
	else await zones("POST", `/${zone.id}/workers/routes`, { pattern, script });
	return { host: domain, path: CAPTURE_PATH, script };
}

/**
 * Whose a Worker of the capture Worker's name is: none where there is none,
 * the installer's own where it bears its tag (`CAPTURE_TAG`), someone else's
 * otherwise, which is neither uploaded over nor removed.
 */
async function ownerOf(api: Rest, script: string): Promise<"none" | "ours" | "other"> {
	const scripts = await api.get<{ id: string; tags?: string[] | null }[]>("/workers/scripts");
	const found = scripts.find((one) => one.id === script);
	if (!found) return "none";
	return found.tags?.includes(CAPTURE_TAG) ? "ours" : "other";
}

/** The account's zone `domain` is on: its own, or the one it is a subdomain of. */
async function zoneOf(zones: ZoneCall, accountId: string, domain: string): Promise<Zone> {
	const labels = domain.split(".");
	for (let at = 0; at < labels.length - 1; at++) {
		const name = labels.slice(at).join(".");
		const found = await zones<Zone[]>(
			"GET",
			`?name=${encodeURIComponent(name)}&account.id=${encodeURIComponent(accountId)}`,
		);
		const zone = found.find((one) => one.name === name && one.account.id === accountId);
		if (!zone) continue;
		if (zone.status !== "active")
			throw new CaptureRefused("domain-pending", `${zone.name} isn't active on Cloudflare yet`);
		return zone;
	}
	throw new CaptureRefused("domain-elsewhere", `${domain} isn't a domain on this account`);
}

/**
 * That `domain`'s DNS record on `zone` is proxied: a Workers route runs only
 * on a proxied hostname, in front of any origin (developers.cloudflare.com/
 * workers/configuration/routing/routes), so a DNS-only one would leave
 * `/_p` the origin's 404. The domain's own A, AAAA or CNAME records, else a
 * wildcard's that covers it, as Cloudflare answers a name with no record of
 * its own.
 */
async function proxiedOn(zones: ZoneCall, zone: Zone, domain: string): Promise<void> {
	const records = (name: string) =>
		zones<DnsRecord[]>(
			"GET",
			`/${zone.id}/dns_records?name=${encodeURIComponent(name)}&per_page=100`,
		).then((all) => all.filter((record) => ["A", "AAAA", "CNAME"].includes(record.type)));
	let found = await records(domain);
	if (found.length === 0 && domain !== zone.name)
		found = await records(`*.${domain.split(".").slice(1).join(".")}`);
	if (found.length === 0)
		throw new CaptureRefused("domain-unresolved", `${domain} has no A, AAAA or CNAME record`);
	if (found.some((record) => !record.proxied))
		throw new CaptureRefused("domain-unproxied", `${domain}'s DNS record isn't proxied`);
}

/** How many of an account's zones are asked for at a time, Cloudflare's most, and the most pages read. */
const ZONES_A_PAGE = 50;
const ZONE_PAGES = 40;

/**
 * Takes the deployment `name`'s capture off every domain it serves, as
 * removing the deployment does: the routes running its capture Worker, on
 * whichever of the account's zones the grant may read, then the Worker.
 * Routes it can't reach, where the grant has no zone scopes, are left:
 * Cloudflare doesn't say what a route does once its Worker is gone, so
 * removing asks for them. Only its own: a Worker of that name the installer
 * didn't make (`ownerOf`) stays, its routes with it.
 */
export async function stopCapture(
	{ api, zones }: { api: Rest; zones: ZoneCall | undefined },
	name: string,
): Promise<string[]> {
	const script = partsOf(name).capture;
	const removed: string[] = [];
	if ((await ownerOf(api, script)) !== "ours") return removed;
	// Without the zone scopes Cloudflare refuses each call: the routes are then left, and said so by nothing.
	const refused = (error: unknown) =>
		error instanceof ApiError && (error.status === 401 || error.status === 403);
	if (zones) {
		// Every page of the account's zones: a route on its sixtieth domain is its own as on its first.
		const listed: Zone[] = [];
		for (let page = 1; page <= ZONE_PAGES; page++) {
			const some = await zones<Zone[]>(
				"GET",
				`?account.id=${encodeURIComponent(api.accountId)}&per_page=${ZONES_A_PAGE}&page=${page}`,
			).catch((error: unknown) => {
				if (refused(error)) return [];
				throw error;
			});
			listed.push(...some);
			// A page short of full is the last.
			if (some.length < ZONES_A_PAGE) break;
		}
		for (const zone of listed) {
			const routes = await zones<Route[]>("GET", `/${zone.id}/workers/routes`).catch(
				(error: unknown) => {
					if (refused(error)) return [];
					throw error;
				},
			);
			for (const route of routes.filter((one) => one.script === script)) {
				try {
					await zones("DELETE", `/${zone.id}/workers/routes/${route.id}`);
					removed.push(`route ${route.pattern}`);
				} catch (error) {
					if (!refused(error)) throw error;
				}
			}
		}
	}
	await api.delete(`/workers/scripts/${script}`);
	removed.push(`Worker ${script}`);
	return removed;
}
