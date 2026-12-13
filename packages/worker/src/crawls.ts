/**
 * What a search engine's crawler was answered, and the pages not found a
 * person asked for, as the site's Worker counts them beside its pages
 * served (`crawls`, API.md §5.49). Read of the response as it goes out:
 * its status, a redirect's `Location`, `X-Robots-Tag` and a `Link`
 * canonical, and of an HTML page its robots meta tags and canonical link,
 * read by `HTMLRewriter` as the head streams past, the body neither held
 * nor slowed. A place is said as a path where it stays on the site's host,
 * else as its host: never a query or a fragment.
 */

/** What a crawl was answered, as the deployment counts it. */
export interface CrawlFacts {
	status: number;
	/** A redirect's `Location`: its path on the same host, else its host; null for none. */
	redirect: string | null;
	/** Whether the page said noindex; null where no HTML was read and no header said so. */
	noindex: boolean | null;
	/** `self`, `none`, a path on the same host or another host; null where none was read. */
	canonical: string | null;
}

/** How long a crawl's count waits for its page's head to stream past before it goes with what was read. */
const HEAD_WAIT_MS = 5_000;

/** The most of a place kept: the deployment's own limit on a path. */
const PLACE_MAX = 1000;

/** Directives `X-Robots-Tag` writes with a colon that name no user agent (Google's robots meta doc, read 2026-12-13). */
const COLON_DIRECTIVES = new Set([
	"unavailable_after",
	"max-snippet",
	"max-image-preview",
	"max-video-preview",
]);

/**
 * A URL as a place on the site (`base`'s host): its path where it is on the
 * same host, else its host, lower-cased; null for what is no `http(s)` URL.
 */
export function placeOf(value: string, base: URL): string | null {
	let url: URL;
	try {
		url = new URL(value.trim(), base);
	} catch {
		return null;
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") return null;
	if (url.host.toLowerCase() === base.host.toLowerCase()) {
		return url.pathname.slice(0, PLACE_MAX);
	}
	return url.host.toLowerCase().slice(0, 253);
}

/** A redirect's place (`placeOf`): a 3xx with a `Location`; null for anything else. */
export function redirectOf(response: Response, base: URL): string | null {
	if (response.status < 300 || response.status >= 400) return null;
	const location = response.headers.get("location");
	return location ? placeOf(location, base) : null;
}

/**
 * Whether `X-Robots-Tag` says noindex to `crawler` (its user agent's name,
 * lower-cased): `noindex` or `none`, unscoped or scoped to it
 * (`googlebot: noindex`), as Google reads the header.
 */
export function headerNoindex(value: string | null, crawler: string | null): boolean {
	if (!value) return false;
	let scope: string | null = null;
	for (const raw of value.split(",")) {
		let part = raw.trim().toLowerCase();
		const scoped = /^([a-z0-9_. -]+?)\s*:\s*(.*)$/u.exec(part);
		if (scoped && !COLON_DIRECTIVES.has(scoped[1] ?? "")) {
			scope = scoped[1] ?? null;
			part = (scoped[2] ?? "").trim();
		}
		if (scope !== null && scope !== crawler) continue;
		if (part === "noindex" || part === "none") return true;
	}
	return false;
}

/** Whether a meta tag says noindex to `crawler`: `robots`, or the crawler's own name, with `noindex` or `none`. */
export function metaNoindex(
	name: string | null,
	content: string | null,
	crawler: string | null,
): boolean {
	const named = name?.trim().toLowerCase();
	if (named !== "robots" && (crawler === null || named !== crawler)) return false;
	return (content ?? "")
		.toLowerCase()
		.split(",")
		.some((directive) => directive.trim() === "noindex" || directive.trim() === "none");
}

/** A canonical's place: `self` where it is the page's own host and path, else `placeOf`'s. */
export function canonicalOf(href: string, base: URL): string | null {
	const place = placeOf(href, base);
	return place === base.pathname ? "self" : place;
}

/** A `Link` header's canonical, where it names one (`<url>; rel="canonical"`). */
export function linkCanonical(value: string | null, base: URL): string | null {
	if (!value) return null;
	for (const link of value.split(/,(?=\s*<)/u)) {
		const target = /^\s*<([^>]*)>/u.exec(link)?.[1];
		const rel = /;\s*rel\s*=\s*"?([^";]*)"?/iu.exec(link)?.[1] ?? "";
		if (target !== undefined && rel.toLowerCase().split(/\s+/u).includes("canonical")) {
			return canonicalOf(target, base);
		}
	}
	return null;
}

const isHtmlType = (response: Response): boolean =>
	/^\s*(text\/html|application\/xhtml\+xml)\b/iu.test(response.headers.get("content-type") ?? "");

/**
 * A crawl's answer (`CrawlFacts`), and the response to serve in its place:
 * an HTML page's own, read as its head streams past where the runtime has
 * `HTMLRewriter` and `read` is set (a `GET`'s); else the response as it
 * was, the facts its status and headers give. The facts settle at the end
 * of the head, at the body, at the document's end, or after
 * `HEAD_WAIT_MS` with what was read by then; never before the response is
 * read, which the count waits on, never the response on it.
 */
export function crawlRead(
	response: Response,
	base: URL,
	crawler: string | null,
	read: boolean,
): { response: Response; facts: Promise<CrawlFacts> } {
	const header = headerNoindex(response.headers.get("x-robots-tag"), crawler);
	const linked = linkCanonical(response.headers.get("link"), base);
	const known: CrawlFacts = {
		status: response.status,
		redirect: redirectOf(response, base),
		noindex: header ? true : null,
		canonical: linked,
	};
	const Rewriter = (globalThis as { HTMLRewriter?: typeof HTMLRewriter }).HTMLRewriter;
	if (!read || !Rewriter || !response.body || !isHtmlType(response) || known.redirect !== null) {
		return { response, facts: Promise.resolve(known) };
	}
	let noindex = header;
	let canonical: string | null = null;
	let settle!: (facts: CrawlFacts) => void;
	let done = false;
	const facts = new Promise<CrawlFacts>((resolve) => {
		settle = resolve;
	});
	const finish = (): void => {
		if (done) return;
		done = true;
		// An HTML page with no canonical of its own says none, unless its `Link` header names one.
		settle({ ...known, noindex, canonical: canonical ?? linked ?? "none" });
	};
	const timer = setTimeout(finish, HEAD_WAIT_MS);
	const end = (): void => {
		clearTimeout(timer);
		finish();
	};
	try {
		const rewritten = new Rewriter()
			.on("meta[name]", {
				element(element) {
					if (done) return;
					if (metaNoindex(element.getAttribute("name"), element.getAttribute("content"), crawler)) {
						noindex = true;
					}
				},
			})
			.on("link[rel]", {
				element(element) {
					if (done || canonical !== null) return;
					const rel = (element.getAttribute("rel") ?? "").toLowerCase().split(/\s+/u);
					const href = element.getAttribute("href");
					if (rel.includes("canonical") && href) canonical = canonicalOf(href, base);
				},
			})
			.on("head", {
				element(element) {
					element.onEndTag(end);
				},
			})
			.on("body", { element: end })
			.onDocument({ end })
			.transform(response);
		return { response: rewritten, facts };
	} catch {
		clearTimeout(timer);
		return { response, facts: Promise.resolve(known) };
	}
}

/**
 * Where the link to a page not found was: the referring page's path where
 * it is the site's own (`sameSite`), else that site's host; null for none.
 */
export function referrerOf(
	referer: string | null,
	base: URL,
	sameSite: (one: string, other: string) => boolean,
): string | null {
	if (!referer) return null;
	let url: URL;
	try {
		url = new URL(referer);
	} catch {
		return null;
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") return null;
	if (sameSite(url.host, base.host)) return url.pathname.slice(0, PLACE_MAX);
	return url.host.toLowerCase().slice(0, 253);
}
