/*
 * A router's routes, carried in the site's own links (API.md §5.62, a
 * router's `cookieless: "links"`): for a visitor counted cookieless before
 * they answer, the route an ad landed them on, and what it showed them, goes
 * from page to page in the page address alone, one query parameter,
 * `plv_rt`, on the links to the site's own pages as they are followed.
 * Nothing is kept on the device: the parameter is read from the address
 * the page was opened at, held in memory while the page is open, and added
 * to a link of the page's own origin as it is clicked. An answer ends it:
 * a no forgets it, the address's own parameter removed; a yes seals it into
 * the carried visit, and then forgets it alike.
 */

/** The page address's parameter the routes are carried in. */
export const ROUTE_LINKS_PARAM = "plv_rt";

/** The most routers a visit's links carry, as `/flags` reads them. */
const MOST_CARRIED = 16;

type Carried = Record<string, string>;

interface PageLike {
	location?: { href: string; origin: string };
	document?: {
		addEventListener?: (type: string, listener: (event: Event) => void, capture: boolean) => void;
		removeEventListener?: (
			type: string,
			listener: (event: Event) => void,
			capture: boolean,
		) => void;
	};
	history?: {
		replaceState?: (data: unknown, unused: string, url: string) => void;
		state?: unknown;
	};
}

const page = (): PageLike => globalThis as PageLike;

/** The routes the page's own links carry: undefined until first read of its address. */
let carried: Carried | undefined;
let listening = false;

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

/** What `/flags` answered the visit's links carry, laid over what they carried, and carried on. */
export function carryLinks(answered: Readonly<Record<string, unknown>>): void {
	carried = { ...carriedLinks(), ...readCarried(Object.entries(answered)) };
	if (Object.keys(carried).length > 0) listen();
}

/** The routes forgotten: nothing carried on, and the page's own address without them. */
export function forgetLinks(): void {
	carried = {};
	unlisten();
	try {
		const { location, history } = page();
		if (!location || !history?.replaceState) return;
		const url = new URL(location.href);
		if (!url.searchParams.has(ROUTE_LINKS_PARAM)) return;
		url.searchParams.delete(ROUTE_LINKS_PARAM);
		history.replaceState(history.state, "", url.href);
	} catch {
		// An address that cannot be changed keeps it; nothing reads it after an answer.
	}
}

/** Nothing carried on, and nothing read: the address is read again when next asked. */
export function releaseLinks(): void {
	carried = undefined;
	unlisten();
}

/**
 * A link followed: one to a page of the site's own origin carries the
 * routes, in place of any it carried; another origin's, a download, a link
 * within the page itself and anything but http(s) never.
 */
function decorate(event: Event): void {
	if (!carried || Object.keys(carried).length === 0) return;
	const target = event.target as { closest?: (selector: string) => unknown } | null;
	const anchor = target?.closest?.("a[href]") as
		| { href: string; hasAttribute(name: string): boolean }
		| null
		| undefined;
	const location = page().location;
	if (!anchor || !location || anchor.hasAttribute("download")) return;
	let url: URL;
	let here: URL;
	try {
		url = new URL(anchor.href, location.href);
		here = new URL(location.href);
	} catch {
		return;
	}
	if (url.origin !== location.origin || (url.protocol !== "http:" && url.protocol !== "https:"))
		return;
	// A link within the page: changing its address would load the page again.
	if (url.hash !== "" && url.pathname === here.pathname && url.search === here.search) return;
	url.searchParams.set(ROUTE_LINKS_PARAM, new URLSearchParams(Object.entries(carried)).toString());
	anchor.href = url.href;
}

function listen(): void {
	const document = page().document;
	if (listening || !document?.addEventListener) return;
	listening = true;
	// Before the page's own handlers, a client-side router's among them, read the link.
	document.addEventListener("click", decorate, true);
	document.addEventListener("auxclick", decorate, true);
}

function unlisten(): void {
	const document = page().document;
	if (!listening || !document?.removeEventListener) return;
	listening = false;
	document.removeEventListener("click", decorate, true);
	document.removeEventListener("auxclick", decorate, true);
}
