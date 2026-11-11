/**
 * `@plovent/browser/beacon`: a page's views, and nothing else, reported to
 * the site's own server (`@plovent/worker`'s `pageviews: "beacon"`), or to
 * the deployment, as its `/posthog/v`, which a site serves from its own
 * domain as `/_p/v` (the capture Worker "Serve capture from your domain" on
 * /start puts there, or a proxy); either records each as a cookieless
 * `$pageview`. Under a kilobyte, for a site that wants its web analytics and
 * no more: no client, no storage, no cookie, no id of any kind. The server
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
 * Each names the page's URL, its referrer (`document.referrer`, which a
 * single-page app's own navigations keep, as the web context's tab does),
 * its title, the browser's time zone, the screen and viewport, and the
 * project's token where one is given, sent with `navigator.sendBeacon`,
 * else a `keepalive` fetch. A browser driven by automation
 * (`navigator.webdriver`) reports nothing, as the browser library's bot
 * filter sends nothing for it.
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

/** How long after a single-page app's navigation its view is reported, so its new title is read. */
const SETTLE_MS = 100;

/**
 * Reports the page's views to the site's own server, from now until the
 * returned function is called. Does nothing outside a browser.
 */
export function pageviewBeacon(options: BeaconOptions = {}): () => void {
	const path = options.path ?? "/_p/v";
	const page = typeof window === "undefined" ? undefined : window;
	if (!page || page.navigator.webdriver) return () => {};
	const { history, location, document } = page;
	let reported: string | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;

	const report = (): void => {
		if (reported === location.pathname) return;
		reported = location.pathname;
		// What is undefined, a token not given, JSON leaves out.
		const body = JSON.stringify({
			k: options.token,
			u: location.href,
			r: document.referrer,
			t: document.title,
			z: Intl.DateTimeFormat().resolvedOptions().timeZone,
			s: [page.screen.width, page.screen.height],
			v: [page.innerWidth, page.innerHeight],
		});
		try {
			if (page.navigator.sendBeacon?.(path, body)) return;
		} catch {
			// A beacon refused: a fetch, then.
		}
		void fetch(path, { method: "POST", body, keepalive: true, credentials: "omit" }).catch(
			() => {},
		);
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
		document.removeEventListener("prerenderingchange", report);
	};
}
