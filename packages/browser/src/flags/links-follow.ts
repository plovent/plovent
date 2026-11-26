/*
 * The page's links, and its own address, carrying a router's routes
 * (links.ts, API.md §5.62's `cookieless: "links"`): loaded only once a visit
 * carries routes, so a site whose routers carry none never loads it.
 *
 * - A followed link of the page's own origin carries them: a capture-phase
 *   `click` and `auxclick` listener on the document adds `plv_rt` to it
 *   before the page's own handlers read it, in place of any it had; never to
 *   another origin's, a download, a link within the page itself or anything
 *   but http(s). Only while it is followed: once the click is done, the
 *   browser having read where it leads, the link is as the page wrote it, so
 *   nothing that reads the page after (a copied link, a recording, a
 *   click's own analytics) finds the routes in it. An SVG link is read and
 *   written by its attribute, its `href` being no string.
 * - The page's own address carries them after a client-side navigation:
 *   a router that handles a link's click itself pushes its own address, not
 *   the link's, so after each change of the current history entry (the
 *   Navigation API's `currententrychange`; where the browser has none, the
 *   page's `pushState` and `replaceState`, and `popstate`) the current entry
 *   is given `plv_rt`, where it carries none or other routes, its state and
 *   the rest of its address kept, and a reload carries them on. Written a
 *   microtask after the change, once the router is done with it; never
 *   once the routes are forgotten.
 */

import { patch } from "../web/patch.ts";
import type { Carried, Following } from "./links.ts";

/**
 * links.ts's `ROUTE_LINKS_PARAM`, its own here: importing it would make the
 * flags' own module a chunk of its own for this one to share.
 */
const ROUTE_LINKS_PARAM = "plv_rt";

interface PageLike {
	location?: { href: string; origin: string };
	document?: Pick<Document, "addEventListener" | "removeEventListener">;
	history?: History;
	navigation?: Pick<EventTarget, "addEventListener" | "removeEventListener">;
	History?: { prototype: Pick<History, "replaceState"> };
	addEventListener?: (type: string, listener: () => void) => void;
	removeEventListener?: (type: string, listener: () => void) => void;
}

/** Follows the page's links and its navigations, with what the visit carries now, until stopped. */
export function follow(carriedNow: () => Carried | undefined): Following {
	const page = globalThis as PageLike;
	const { document, history, navigation } = page;
	const undo: (() => void)[] = [];
	let stopped = false;
	let due = false;

	/** What `plv_rt` holds: the routes carried now, form-encoded; none once none are. */
	const carried = (): string | undefined => {
		const now = carriedNow();
		return !stopped && now && Object.keys(now).length > 0
			? new URLSearchParams(Object.entries(now)).toString()
			: undefined;
	};

	/**
	 * The current history entry carrying the routes, where it carries none or
	 * others: its state and the rest of its address as they were, byte for
	 * byte. By the browser's own `replaceState`, past any client-side router's
	 * wrapper of it, so the router's own idea of the page is unchanged and no
	 * page view is counted for it.
	 */
	const address = (value: string): void => {
		try {
			const { pathname, search, hash } = page.location as Location;
			// The same routes, however the address spelled them: left as they are.
			const now = new URLSearchParams(search).get(ROUTE_LINKS_PARAM);
			if (now !== null && new URLSearchParams(now).toString() === value) return;
			const kept = search
				.slice(1)
				.split("&")
				.filter((part) => part !== "" && part.split("=")[0] !== ROUTE_LINKS_PARAM);
			kept.push(`${ROUTE_LINKS_PARAM}=${encodeURIComponent(value)}`);
			(page.History?.prototype.replaceState ?? history!.replaceState).call(
				history,
				history!.state,
				"",
				`${pathname}?${kept.join("&")}${hash}`,
			);
		} catch {
			// An address that cannot be changed: the links followed still carry the routes.
		}
	};

	/**
	 * A link followed: one to a page of the site's own origin carries the
	 * routes, in place of any it carried; another origin's, a download, a link
	 * within the page itself and anything but http(s) never.
	 */
	const decorate = (event: Event): void => {
		const value = carried();
		const target = event.target as { closest?: (selector: string) => unknown } | null;
		const anchor = target?.closest?.("a[href]") as
			| (Pick<Element, "getAttribute" | "setAttribute" | "hasAttribute"> & {
					href?: unknown;
					baseURI?: string;
			  })
			| null
			| undefined;
		const location = page.location;
		if (!value || !anchor || !location || anchor.hasAttribute("download")) return;
		const written = anchor.getAttribute("href");
		if (written === null) return;
		let url: URL;
		let here: URL;
		try {
			// An HTML link's `href` is where it leads, whole; an SVG link's is no string
			// (`SVGAnimatedString`), and its attribute is read against the document's base.
			url =
				typeof anchor.href === "string"
					? new URL(anchor.href, location.href)
					: new URL(written, anchor.baseURI || location.href);
			here = new URL(location.href);
		} catch {
			return;
		}
		if (url.origin !== location.origin || (url.protocol !== "http:" && url.protocol !== "https:"))
			return;
		// A link within the page: changing its address would load the page again.
		if (url.hash !== "" && url.pathname === here.pathname && url.search === here.search) return;
		url.searchParams.set(ROUTE_LINKS_PARAM, value);
		const followed = url.href;
		anchor.setAttribute("href", followed);
		// Once the click is done, the browser having read where the link leads as it was
		// dispatched: as the page wrote it, unless the page has written it again since.
		setTimeout(() => {
			if (anchor.getAttribute("href") === followed) anchor.setAttribute("href", written);
		});
	};

	/** The current entry carrying the routes, a microtask from now: after the router that changed it. */
	const keep = (): void => {
		if (stopped || due) return;
		due = true;
		queueMicrotask(() => {
			due = false;
			const value = carried();
			if (value) address(value);
		});
	};

	// Before the page's own handlers, a client-side router's among them, read the link.
	for (const type of ["click", "auxclick"]) {
		document?.addEventListener(type, decorate, true);
		undo.push(() => document?.removeEventListener(type, decorate, true));
	}
	if (navigation?.addEventListener) {
		// Every change of the current entry: pushed, replaced, or gone back or forward to.
		navigation.addEventListener("currententrychange", keep);
		undo.push(() => navigation.removeEventListener("currententrychange", keep));
	} else if (history) {
		for (const method of ["pushState", "replaceState"] as const) {
			// Unmarked, so the web context's page views still wrap them after this, and each
			// unwraps itself from under the other.
			undo.push(
				patch(
					history as unknown as Record<string, unknown>,
					method,
					(next) =>
						function (this: History, ...args: unknown[]) {
							const result = (next as (...args: unknown[]) => unknown).apply(this, args);
							keep();
							return result;
						},
					false,
				),
			);
		}
		page.addEventListener?.("popstate", keep);
		undo.push(() => page.removeEventListener?.("popstate", keep));
	}
	keep();

	return {
		keep,
		stop: () => {
			stopped = true;
			for (const done of undo.splice(0)) done();
		},
	};
}
