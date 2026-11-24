/*
 * A router's routes, carried in the site's own links (API.md §5.62, a
 * router's `cookieless: "links"`): for a visitor counted cookieless before
 * they answer, the route an ad landed them on, and what it showed them, goes
 * from page to page in the page address alone, one query parameter,
 * `plv_rt`, on the links to the site's own pages as they are followed.
 * Nothing is kept on the device: the parameter is read from the address
 * the page was opened at, held in memory while the page is open, added to a
 * link of the page's own origin as it is clicked, and kept in the page's own
 * address after a client-side navigation, so a reload carries it too. An
 * answer ends it: a no forgets it, the address's own parameter removed; a
 * yes seals it into the carried visit, and then forgets it alike.
 *
 * What `/flags` needs is here: reading the address, and what is carried.
 * What the page's links and address do with it is links-follow.ts, a chunk
 * loaded only once a visit carries routes, so a site whose routers carry
 * none never loads it.
 */

/** The page address's parameter the routes are carried in. */
export const ROUTE_LINKS_PARAM = "plv_rt";

/** The most routers a visit's links carry, as `/flags` reads them. */
const MOST_CARRIED = 16;

export type Carried = Record<string, string>;

/** What links-follow.ts gives back: the address kept carrying the routes now, and stopping. */
export interface Following {
	readonly keep: () => void;
	readonly stop: () => void;
}

interface PageLike {
	location?: { href: string; pathname: string; search: string; hash: string };
	history?: {
		replaceState?: (data: unknown, unused: string, url: string) => void;
		state?: unknown;
	};
}

const page = (): PageLike => globalThis as PageLike;

/** The routes the page's own links carry: undefined until first read of its address. */
let carried: Carried | undefined;

/** What keeps the page's links, and its address, carrying the routes (links-follow.ts), once loaded. */
let following: Following | undefined;

/** A router's id and `route.token`, as `/flags` reads them; anything else left out. */
function readCarried(entries: Iterable<[string, unknown]>): Carried {
	const read: Carried = {};
	for (const [id, value] of entries) {
		if (Object.keys(read).length >= MOST_CARRIED) break;
		if (!/^[1-9]\d{0,14}$/u.test(id) || typeof value !== "string" || value.length > 300) continue;
		const dot = value.indexOf(".");
		if (dot <= 0 || dot === value.length - 1) continue;
		if (!/^[A-Za-z0-9_-]+$/u.test(value.slice(0, dot))) continue;
		read[id] = value;
	}
	return read;
}

/** The routes the page's address carries; none where it carries none or is no URL. */
function fromAddress(): Carried {
	try {
		const href = page().location?.href;
		if (!href) return {};
		const value = new URL(href).searchParams.get(ROUTE_LINKS_PARAM);
		return value ? readCarried(new URLSearchParams(value)) : {};
	} catch {
		return {};
	}
}

/** The routes the visit carries now, for `/flags`' `links`: its address's, and what was answered since. */
export function carriedLinks(): Carried {
	carried ??= fromAddress();
	return { ...carried };
}

/**
 * The page's links, and its address after a client-side navigation, carry
 * the routes from here on: what does it a chunk of its own, loaded only by a
 * visit that carries routes. A chunk that does not load leaves the links
 * without them, and nothing else: flags and events go on as before.
 */
function follow(): void {
	if (following) return following.keep();
	import("./links-follow.ts").then(
		(module) => {
			if (!following && Object.keys(carried ?? {}).length > 0)
				following = module.follow(() => carried);
		},
		() => {
			// Asked for again by the next answer that carries any.
		},
	);
}

/** What `/flags` answered the visit's links carry, laid over what they carried, and carried on. */
export function carryLinks(answered: Readonly<Record<string, unknown>>): void {
	carried = { ...carriedLinks(), ...readCarried(Object.entries(answered)) };
	if (Object.keys(carried).length > 0) follow();
}

function unfollow(): void {
	following?.stop();
	following = undefined;
}

/**
 * The routes forgotten: nothing carried on, and the page's own address
 * without them, the rest of it as it was; by the page's own `replaceState`,
 * so a client-side router hears it and does not put them back.
 */
export function forgetLinks(): void {
	carried = {};
	unfollow();
	try {
		const { location, history } = page();
		const query = location!.search.slice(1);
		const kept = query.split("&").filter((part) => part.split("=")[0] !== ROUTE_LINKS_PARAM);
		if (kept.join("&") === query) return;
		history!.replaceState!(
			history!.state,
			"",
			`${location!.pathname}${kept.length > 0 ? `?${kept.join("&")}` : ""}${location!.hash}`,
		);
	} catch {
		// An address that cannot be changed keeps it; nothing reads it after an answer.
	}
}

/** Nothing carried on, and nothing read: the address is read again when next asked. */
export function releaseLinks(): void {
	carried = undefined;
	unfollow();
}
