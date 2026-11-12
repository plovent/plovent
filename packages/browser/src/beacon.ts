/**
 * `@plovent/browser/beacon`: a page's views and its own events, and nothing
 * else, reported to the site's own server (`@plovent/worker`'s `pageviews`),
 * or to the deployment, as its `/posthog/v`, which a site serves from its
 * own domain as `/_p/v` (the capture Worker "Serve capture from your domain"
 * on /start puts there, or a proxy); either records each as a cookieless
 * event. Under a kilobyte, for a site that wants its web analytics and no
 * more: no client, no storage, no cookie, no id of any kind. The server
 * works out who the visitor is for the day from their address and user
 * agent, as for the browser library's cookieless events.
 *
 * A view is reported:
 * - as the page loads, or, for a page prerendered in case it was shown,
 *   once it is (`prerenderingchange`);
 * - when a single-page app moves to another path (`pushState`,
 *   `replaceState` and `popstate`, as the web context's `history_change`
 *   captures them), a moment later, once its title has followed;
 * - when the page is shown again from the back-forward cache (`pageshow`),
 *   which asks the server for nothing.
 *
 * An event of the site's own is reported by `capture`, or by a click on an
 * element, or inside one, that names it: `data-plovent-event="signup"`, its
 * properties from its `data-plovent-prop-*` attributes
 * (`data-plovent-prop-plan="pro"` is `plan: "pro"`). A name may not start
 * with `$`, nor a property's, which the server refuses and leaves out.
 *
 * Each names the page's URL, its referrer (`document.referrer`, which a
 * single-page app's own navigations keep, as the web context's tab does),
 * its title, the project's token where one is given, and an id of its own,
 * and nothing it would read of the device (no screen, viewport or time
 * zone, which EU regulators count as access to it: the server places the
 * visitor's time zone from their request), sent with a
 * `keepalive` fetch, the site's own cookies with it where it goes to the
 * site (a consent cookie its server reads), none elsewhere. A send that
 * fails, or that the server could not take (a 5xx or 429), is sent once
 * more a few seconds later while the page is open, under the same id, so
 * the deployment counts it once. Nothing is kept for later: what has not
 * gone when the page closes is lost. Nothing is reported for a visitor who
 * said no (the browser library's consent cookie, `__ph_opt_in_out_<token>`
 * at `0`, read where the beacon names its project), whose browser says no
 * for them (Global Privacy Control), or whose browser is driven by
 * automation (`navigator.webdriver`), as the browser library's bot filter
 * sends nothing for it; the server that records it refuses the first two
 * as well.
 */

export interface BeaconOptions {
	/** Where page views go: the first-party path's `/v`, or a URL. Default `/_p/v`. */
	readonly path?: string;
	/**
	 * The project's token, sent with each view: what the deployment, which
	 * takes several projects' views, records it by. A site's own server
	 * records its own project's, whatever a view names.
	 */
	readonly token?: string | undefined;
}

/** An event of the site's own: its name, and its properties. */
interface Own {
	readonly e: string;
	readonly p?: Readonly<Record<string, unknown>> | undefined;
}

/** How long after a single-page app's navigation its view is reported, so its new title is read. */
const SETTLE_MS = 100;

/** How long after a failed send it is sent again, once. */
const RETRY_MS = 3_000;

/** The attribute that names a click's event, and the prefix its properties' attributes share. */
const EVENT_ATTRIBUTE = "data-plovent-event";
const PROPERTY_PREFIX = "data-plovent-prop-";

/** What the page's beacon sends with: the one started, while it runs. */
let sending: ((own?: Own) => void) | undefined;

/**
 * Reports an event of the site's own, as the page's beacon reports its
 * views: once, cookieless, with the page it happened on. A name starting
 * with `$` is the deployment's, and refused; a property whose name does,
 * left out, as is one that is not a string, number, boolean or null.
 * Nothing happens where no beacon runs.
 */
export function capture(event: string, properties?: Readonly<Record<string, unknown>>): void {
	sending?.({ e: event, p: properties });
}

/**
 * Reports the page's views to the site's own server, from now until the
 * returned function is called, and what `capture` and its clicks name.
 * Does nothing outside a browser.
 */
export function pageviewBeacon(options: BeaconOptions = {}): () => void {
	const path = options.path ?? "/_p/v";
	const page = typeof window === "undefined" ? undefined : window;
	const browser = page?.navigator as (Navigator & { globalPrivacyControl?: boolean }) | undefined;
	if (!page || browser?.webdriver || browser?.globalPrivacyControl) return () => {};
	const { history, location, document } = page;
	let reported: string | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;

	// A no the visitor gave the browser library, read at each send: it may come after the page loads.
	const refused = `; __ph_opt_in_out_${options.token}=0;`;
	const send = (own?: Own): void => {
		if (options.token && `; ${document.cookie};`.includes(refused)) return;
		// One id for the send and its retry, for the deployment to count once: none outside a secure page.
		const id = page.crypto?.randomUUID?.();
		// What is undefined, a token not given, JSON leaves out.
		const body = JSON.stringify({
			...own,
			i: id,
			k: options.token,
			u: location.href,
			r: document.referrer,
			t: document.title,
		});
		// The site's cookies only where it goes to the site's own server, which reads a consent cookie.
		const post = (): Promise<void> =>
			fetch(path, { method: "POST", body, keepalive: true, credentials: "same-origin" }).then(
				(answer) => {
					if (answer.status > 499 || answer.status === 429) throw answer;
				},
			);
		post().catch(() => {
			if (id) setTimeout(() => post().catch(() => {}), RETRY_MS);
		});
	};
	const report = (): void => {
		if (reported === location.pathname) return;
		reported = location.pathname;
		send();
	};
	const later = (): void => {
		clearTimeout(timer);
		timer = setTimeout(report, SETTLE_MS);
	};
	const restored = (event: PageTransitionEvent): void => {
		if (!event.persisted) return;
		reported = undefined;
		report();
	};
	const clicked = (event: Event): void => {
		const named = (event.target as Element | null)?.closest?.(`[${EVENT_ATTRIBUTE}]`);
		const name = named?.getAttribute(EVENT_ATTRIBUTE);
		if (!named || !name) return;
		const properties: Record<string, string> = {};
		for (const { name: attribute, value } of named.attributes) {
			if (attribute.startsWith(PROPERTY_PREFIX)) {
				properties[attribute.slice(PROPERTY_PREFIX.length)] = value;
			}
		}
		send({ e: name, p: properties });
	};

	const push = history.pushState;
	const replace = history.replaceState;
	const pushed: History["pushState"] = function (this: History, ...args) {
		push.apply(this, args);
		later();
	};
	const replaced: History["replaceState"] = function (this: History, ...args) {
		replace.apply(this, args);
		later();
	};
	history.pushState = pushed;
	history.replaceState = replaced;
	page.addEventListener("popstate", later);
	page.addEventListener("pageshow", restored);
	// Before the page's own handlers, so a click that leaves the page, or stops there, still says so.
	document.addEventListener("click", clicked, true);
	sending = send;
	const prerendering = (document as { prerendering?: boolean }).prerendering === true;
	if (prerendering) {
		document.addEventListener("prerenderingchange", report, { once: true });
	} else {
		report();
	}

	return () => {
		clearTimeout(timer);
		// Put back only where no one has wrapped them since.
		if (history.pushState === pushed) history.pushState = push;
		if (history.replaceState === replaced) history.replaceState = replace;
		page.removeEventListener("popstate", later);
		page.removeEventListener("pageshow", restored);
		document.removeEventListener("click", clicked, true);
		document.removeEventListener("prerenderingchange", report);
		if (sending === send) sending = undefined;
	};
}
