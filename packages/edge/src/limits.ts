/**
 * Holding a project's public ingest to its rate limits (API.md §3.10): its
 * capture, flags and replay, per project in each Cloudflare location and per
 * client address, with Workers Rate Limiting. A project token ships in the
 * page, so anyone can send with it; these say how fast.
 *
 * ## In units
 *
 * A Rate Limiting binding has one limit and one window, fixed in
 * `wrangler.jsonc`, and takes no weight; a project's limit may be more or
 * less than another's, and a request may carry a thousand events. So the
 * binding's own limit is a unit, `RATE_UNIT` requests a minute, and every
 * limit here is counted in it:
 * - **more than a unit** is that many keys of a unit each, a request counted
 *   on one of them at random: twelve thousand a minute is 120 keys;
 * - **less than a unit** is each request counted more than once: fifty a
 *   minute counts each twice against a key of a hundred;
 * - **a request of many events** counts once for each `EVENTS_PER_UNIT` it
 *   carries, so that the limit holds events where a request carries a
 *   thousand. A browser's batch, a hundred at most, counts once;
 * - **a request of many bytes** counts, against its address's limit, once
 *   for each `ROW_BYTES_PER_UNIT` of rows it makes where that is more: its
 *   own body as it is admitted, and with it what its events carried of their
 *   persons once they are stamped, which only ingest knows: what that adds
 *   to its count is taken from the address then (`charge`), for its next
 *   requests to be held to.
 *
 * ## What it is not
 *
 * The binding counts in each location on its own, and lets a burst through
 * before its count catches up: Cloudflare calls it "permissive, eventually
 * consistent, and intentionally designed to not be used as an accurate
 * accounting system". A brake on a flood from one place, then, not an
 * account; the project's daily quota is the account (`@plovent/adapters`'
 * `usage.ts`).
 *
 * Cloudflare advises against keying by address, which many people can
 * share; the limit per address is ten times a busy tab's, and its key is the
 * project's and the address's together, an IPv6 address by its /64, which
 * one machine can otherwise walk through without end.
 */

import type { Tenant } from "@plovent/ingest";

/** A Workers Rate Limiting binding, as Cloudflare types it. */
export interface RateLimitBinding {
	limit(options: { key: string }): Promise<{ success: boolean }>;
}

/**
 * The binding's own limit and window, `simple` in `wrangler.jsonc`: the unit
 * every limit is counted in. Changing it there without changing it here
 * changes every limit; `limits.test.ts` holds the two together.
 */
export const RATE_UNIT = 100;
export const RATE_PERIOD_SECONDS = 60;

/** Requests a minute a project's capture, flags and replay take in one location, unless it says. */
export const DEFAULT_RATE_LIMIT = 12_000;

/**
 * Requests a minute one client address may send a project in one location,
 * unless it says: twenty a second. A browser tab sends about one a second
 * at most — posthog-js and this repository's browser library flush events
 * every three seconds, a recording every two, flags as a page loads — so
 * this is a score of busy tabs behind one address. posthog's flags service
 * allows each address fifty a second where it limits them, against ten a
 * token (`FLAGS_IP_REPLENISH_RATE`, rust/feature-flags/src/config.rs at
 * 7010e51660).
 */
export const DEFAULT_CLIENT_RATE_LIMIT = 1_200;

/** Events one count of a request covers: a browser's whole batch. */
export const EVENTS_PER_UNIT = 100;

/**
 * Bytes of rows one count covers, against an address's limit: 250 KB, so a
 * hundred events of 2.5 KB each, an event and its person as posthog-js sends
 * them, count as they did, once; and an address at `DEFAULT_CLIENT_RATE_LIMIT`
 * makes 300 MB of rows a minute at most, 5 MB a second, where a thousand
 * small events of one person holding all they may were half a gigabyte a
 * request.
 */
export const ROW_BYTES_PER_UNIT = 250_000;

/** What a request of `events` events and `bytes` of rows counts against its address's limit. */
export function countsOf(events: number, bytes = 0): number {
	return Math.max(1, Math.ceil(events / EVENTS_PER_UNIT), Math.ceil(bytes / ROW_BYTES_PER_UNIT));
}

/** A request refused: by the project's limit or the client's, and when to try again, in seconds. */
export interface RateLimited {
	scope: "project" | "client";
	retryAfter: number;
}

/** What holds the routes to their limits: whether a request may go on, or why not. */
export interface IngestLimits {
	/** `bytes` is the request's body as decoded, where it carries events: counted beside them. */
	admit(
		tenant: Tenant,
		request: Request,
		events: number,
		bytes?: number,
	): Promise<RateLimited | null>;
	/**
	 * What a request's events carried of their persons once stamped, `stamped`
	 * bytes, counted against its address's limit after the fact: as many
	 * counts as they add to what its `events` and `bytes` were admitted for,
	 * none where those cover them. False once the address is past its limit.
	 * `address` is `addressOf`'s; null, a site's own server's, is never
	 * counted.
	 */
	charge?(
		tenant: Tenant,
		address: string | null,
		stamped: number,
		events: number,
		bytes?: number,
	): Promise<boolean>;
}

export interface RateLimitsOptions {
	/**
	 * Requests a minute in each location for a project that says nothing:
	 * `DEFAULT_RATE_LIMIT`; false for none.
	 */
	project?: number | false;
	/** And from each client address: `DEFAULT_CLIENT_RATE_LIMIT`; false for none. */
	client?: number | false;
	/** Which of a limit's keys a request is counted on: `Math.random`, unless a test says. */
	random?: () => number;
}

/**
 * The limits a deployment's binding holds: each project's own where it says,
 * a limit of false none, the defaults where it says nothing.
 */
export function rateLimits(
	binding: RateLimitBinding,
	options: RateLimitsOptions = {},
): IngestLimits {
	const random = options.random ?? Math.random;
	const project = options.project ?? DEFAULT_RATE_LIMIT;
	const client = options.client ?? DEFAULT_CLIENT_RATE_LIMIT;
	return {
		async admit(tenant, request, events, bytes = 0) {
			const counts = Math.max(1, Math.ceil(events / EVENTS_PER_UNIT));
			// The client first: an address over its own limit spends nothing of the project's.
			const address = clientAddress(request);
			const perClient = tenant.client_rate_limit ?? client;
			const ofClient = countsOf(events, bytes);
			if (
				address !== null &&
				perClient !== false &&
				!(await take(binding, `c:${tenant.project_id}:${address}`, perClient, ofClient, random))
			) {
				return { scope: "client", retryAfter: RATE_PERIOD_SECONDS };
			}
			const perProject = tenant.rate_limit ?? project;
			if (
				perProject !== false &&
				!(await take(binding, `p:${tenant.project_id}`, perProject, counts, random))
			) {
				return { scope: "project", retryAfter: RATE_PERIOD_SECONDS };
			}
			return null;
		},
		async charge(tenant, address, stamped, events, bytes = 0) {
			const perClient = tenant.client_rate_limit ?? client;
			if (address === null || perClient === false || !(stamped > 0)) return true;
			const counts = countsOf(events, bytes + stamped) - countsOf(events, bytes);
			return (
				counts <= 0 || take(binding, `c:${tenant.project_id}:${address}`, perClient, counts, random)
			);
		},
	};
}

/**
 * A share link's views and unlocks (API.md §5.47), counted on the same
 * binding in the same unit: each key the API's own (`share-link:…`,
 * `share-client:…`), so none shares a count with ingest's, and each request
 * counted once.
 */
export function shareLimiter(
	binding: RateLimitBinding,
	random: () => number = Math.random,
): {
	take(key: string, limit: number): Promise<boolean>;
	address(request: Request): string | null;
} {
	return {
		take: (key, limit) => take(binding, key, limit, 1, random),
		address: clientAddress,
	};
}

/**
 * Counts a request against a limit of `limit` a minute, `counts` times: on
 * one of the limit's keys of a unit each, or more than once a count where
 * the limit is under a unit. False once any count is refused.
 */
async function take(
	binding: RateLimitBinding,
	key: string,
	limit: number,
	counts: number,
	random: () => number,
): Promise<boolean> {
	const keys = Math.max(1, Math.round(limit / RATE_UNIT));
	const each = limit < RATE_UNIT ? Math.max(1, Math.round(RATE_UNIT / limit)) : 1;
	const shard = keys === 1 ? 0 : Math.min(keys - 1, Math.floor(random() * keys));
	for (let n = 0; n < counts * each; n++) {
		if (!(await binding.limit({ key: `${key}#${shard}` })).success) return false;
	}
	return true;
}

/**
 * The address a request came from, as its key: Cloudflare's
 * `CF-Connecting-IP`; an IPv6 address by its /64, which a single machine is
 * usually given whole. Null where there is none, as for a test's request or
 * a site's own Worker through a service binding.
 */
export function clientAddress(request: Request): string | null {
	return addressOf(request.headers.get("cf-connecting-ip"));
}

/** An address as its key, as `clientAddress` reads a request's: for one kept with a queued batch. */
export function addressOf(given: string | null | undefined): string | null {
	const ip = given?.trim();
	if (!ip) return null;
	if (!ip.includes(":")) return ip;
	const hextets = expandIpv6(ip);
	if (!hextets) return ip;
	// An IPv4 address carried in IPv6 is that address.
	if (hextets.slice(0, 5).every((h) => h === 0) && hextets[5] === 0xffff) {
		const [a = 0, b = 0] = hextets.slice(6);
		return `${a >> 8}.${a & 0xff}.${b >> 8}.${b & 0xff}`;
	}
	return `${hextets
		.slice(0, 4)
		.map((h) => h.toString(16))
		.join(":")}::/64`;
}

/** An IPv6 address's eight groups, `::` filled in, an IPv4 tail read as two; null for none. */
function expandIpv6(ip: string): number[] | null {
	let text = ip.toLowerCase();
	const v4 = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
	if (v4) {
		const [a = 0, b = 0, c = 0, d = 0] = v4.slice(1).map(Number);
		if ([a, b, c, d].some((octet) => octet > 255)) return null;
		const pair = `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
		text = `${text.slice(0, v4.index)}${pair}`;
	}
	const halves = text.split("::");
	if (halves.length > 2) return null;
	const read = (part: string | undefined) => (part ? part.split(":") : []);
	const head = read(halves[0]);
	const rest = halves.length === 2 ? read(halves[1]) : [];
	const groups = [...head, ...rest];
	if (!groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
	if (halves.length === 1 ? groups.length !== 8 : groups.length > 7) return null;
	const zeros = Array.from({ length: 8 - groups.length }, () => "0");
	return [...head, ...zeros, ...rest].map((g) => Number.parseInt(g, 16));
}
