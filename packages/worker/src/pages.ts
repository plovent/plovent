/**
 * A landing page made without a merge, read by the site's own server (the
 * internal plan's F1, API.md §5.68): the site's one landing route asks
 * for its slug's page, and renders its sections with the site's own
 * components.
 *
 * - **The index** (`GET /v0/pages/local`): which version of which slug is
 *   live, a few dozen bytes a page, asked as the local flags feed is (the
 *   deployment's `Site` binding, or a token with `feature_flag:read`), kept
 *   per isolate and asked again behind the pages every 30 seconds. Unlike
 *   the flags feed it is waited for when none is kept, up to
 *   `PAGES_WAIT_MS`: the page cannot be rendered without it. Kept past its
 *   30 seconds it still answers for `PAGES_STALE_MS` where asking again
 *   fails; past that, nothing is said of any page (`unavailable`, which the
 *   route answers 503, never 404, so a live page is never told to search
 *   engines it is gone because the deployment did not answer).
 * - **A version's content** (`GET /v0/pages/local/{hash}`), by its hash:
 *   never changed, so kept per isolate, the most recent
 *   `PAGES_CONTENT_KEPT`, and checked against its hash before it is used, so
 *   a page is only ever what was approved.
 * - **A preview** (`?__plovent_page=<pg1. token>`): a version no visitor is
 *   shown, for whoever has a link signed under the project's preview key
 *   for this slug. Shown out of search and kept by no cache; a token that
 *   does not check shows the live page, as if there were none.
 *
 * Unpublished, a page is gone from the next index read: the route answers
 * the site's own 404.
 */

import {
	type LocalFeed,
	PAGE_PREVIEW_PARAMETER,
	type PageContent,
	type PageIndexEntry,
	pageHash,
	previewKeyOf,
	readPagePreview,
} from "./local.ts";

/** How long a kept index answers before it is asked again behind the pages. */
export const PAGES_TTL_MS = 30_000;
/** How long past that it still answers where asking again fails. */
export const PAGES_STALE_MS = 5 * 60_000;
/** How long a page waits for an index, or a version's content, none being kept. */
export const PAGES_WAIT_MS = 3_000;
/** Versions' contents kept per isolate. */
export const PAGES_CONTENT_KEPT = 64;

/** A landing page as the route renders it, or why there is none. */
export type LandingPage =
	| {
			readonly found: true;
			readonly slug: string;
			/** The live version's number; null for a preview's. */
			readonly version: number | null;
			readonly hash: string;
			readonly content: PageContent;
			/** Whether it is a preview link's version, which no visitor is shown. */
			readonly preview: boolean;
			/** Whether search engines may index it: never a preview. */
			readonly indexable: boolean;
			/** When it was published, ISO 8601; null for a preview. */
			readonly publishedAt: string | null;
			/** Headers the page's response carries: `X-Robots-Tag` where it is out of search, and a preview kept by no cache. */
			readonly headers: Readonly<Record<string, string>>;
	  }
	| {
			readonly found: false;
			/** `missing`: no page is live at the slug, a 404; `unavailable`: the deployment did not say, a 503. */
			readonly reason: "missing" | "unavailable";
			readonly status: 404 | 503;
			readonly headers: Readonly<Record<string, string>>;
	  };

/** How the deployment is asked, for one project. */
export interface PagesSource {
	/** The project's own key: what is kept is kept by it. */
	readonly key: string;
	/** The deployment asked at `path` (`/v0/pages/local…`), with its ETag where one is kept. */
	ask(path: string, etag?: string): Promise<Response>;
	/** The project's local flags feed, for its preview key: only a preview link asks it. */
	feed(): Promise<LocalFeed | undefined>;
	/** Keeps a refresh alive past the response. */
	background(task: Promise<unknown>): void;
}

interface KeptIndex {
	pages: Map<string, PageIndexEntry> | undefined;
	at: number;
	etag: string | undefined;
	asking: Promise<void> | undefined;
}

const indexes = new Map<string, KeptIndex>();
const contents = new Map<string, PageContent>();

/** Forgets every kept index and content: for tests. */
export const forgetLandingPages = (): void => {
	indexes.clear();
	contents.clear();
};

/** `promise`, or undefined once `ms` pass. */
const within = <T>(promise: Promise<T>, ms: number): Promise<T | undefined> =>
	Promise.race([
		promise,
		new Promise<undefined>((resolve) => {
			setTimeout(() => resolve(undefined), ms);
		}),
	]);

/** An index as the deployment sends it; undefined for anything else. */
function readIndex(body: unknown): Map<string, PageIndexEntry> | undefined {
	const pages = (body as { format?: unknown; pages?: unknown } | null)?.pages;
	if ((body as { format?: unknown } | null)?.format !== 1 || !Array.isArray(pages)) {
		return undefined;
	}
	const out = new Map<string, PageIndexEntry>();
	for (const one of pages) {
		const page = one as Partial<PageIndexEntry> | null;
		if (
			typeof page?.slug === "string" &&
			typeof page.hash === "string" &&
			/^[0-9a-f]{64}$/u.test(page.hash) &&
			typeof page.version === "number" &&
			typeof page.indexable === "boolean"
		) {
			out.set(page.slug, {
				slug: page.slug,
				version: page.version,
				hash: page.hash,
				indexable: page.indexable,
				published_at: typeof page.published_at === "string" ? page.published_at : "",
			});
		}
	}
	return out;
}

/** The index asked of the deployment, into `kept`; failing quietly, as what is kept still answers. */
async function refresh(kept: KeptIndex, source: PagesSource): Promise<void> {
	try {
		const response = await source.ask("/v0/pages/local", kept.pages ? kept.etag : undefined);
		if (response.status === 304 && kept.pages) {
			kept.at = Date.now();
			return;
		}
		if (!response.ok) return;
		const pages = readIndex(await response.json());
		if (!pages) return;
		kept.pages = pages;
		kept.etag = response.headers.get("etag") ?? undefined;
		kept.at = Date.now();
	} catch {
		// kept as it was
	} finally {
		kept.asking = undefined;
	}
}

/**
 * The project's index of live pages, kept per isolate: fresh, or stale and
 * asked again behind the page, or waited for where none is kept fresh
 * enough to answer. Undefined where the deployment did not answer in time.
 */
export async function pagesIndexOf(
	source: PagesSource,
): Promise<ReadonlyMap<string, PageIndexEntry> | undefined> {
	let kept = indexes.get(source.key);
	if (!kept) {
		kept = { pages: undefined, at: 0, etag: undefined, asking: undefined };
		indexes.set(source.key, kept);
	}
	const age = Date.now() - kept.at;
	const usable = kept.pages !== undefined && age < PAGES_TTL_MS + PAGES_STALE_MS;
	if (kept.pages && age < PAGES_TTL_MS) return kept.pages;
	kept.asking ??= refresh(kept, source);
	if (usable) {
		source.background(kept.asking);
		return kept.pages;
	}
	await within(kept.asking, PAGES_WAIT_MS);
	return kept.pages !== undefined && Date.now() - kept.at < PAGES_TTL_MS + PAGES_STALE_MS
		? kept.pages
		: undefined;
}

/** A version's content by its hash, kept once had, checked against its hash; undefined where it is not had. */
async function contentOf(source: PagesSource, hash: string): Promise<PageContent | undefined> {
	const at = `${source.key}\n${hash}`;
	const kept = contents.get(at);
	if (kept) {
		// Most recently read last: the least recent is dropped first.
		contents.delete(at);
		contents.set(at, kept);
		return kept;
	}
	const had = await within(
		(async () => {
			const response = await source.ask(`/v0/pages/local/${hash}`);
			if (!response.ok) return undefined;
			const body = (await response.json()) as { content?: unknown } | null;
			const content = body?.content as PageContent | undefined;
			// Only what was approved: content whose hash is the one asked for.
			if (!content || typeof content !== "object" || !Array.isArray(content.sections)) {
				return undefined;
			}
			return pageHash(content) === hash ? content : undefined;
		})().catch(() => undefined),
		PAGES_WAIT_MS,
	);
	if (!had) return undefined;
	contents.set(at, had);
	while (contents.size > PAGES_CONTENT_KEPT) {
		const oldest = contents.keys().next().value;
		if (oldest === undefined) break;
		contents.delete(oldest);
	}
	return had;
}

const NOINDEX = { "x-robots-tag": "noindex" } as const;
const PREVIEWED = { "x-robots-tag": "noindex", "cache-control": "private, no-store" } as const;
const UNAVAILABLE = { "retry-after": "30", "cache-control": "no-store" } as const;

/**
 * The page at `slug` as the request asks for it: its preview link's
 * version, where the request carries a link that checks for this slug;
 * else the live version; else why there is none.
 */
export async function readLandingPage(
	request: Request,
	slug: string,
	source: PagesSource,
	now: number = Date.now(),
): Promise<LandingPage> {
	const token = new URL(request.url).searchParams.get(PAGE_PREVIEW_PARAMETER);
	if (token) {
		const feed = await source.feed();
		const key = feed ? previewKeyOf(feed) : null;
		const grant = feed && key ? await readPagePreview(key, feed.project, token, now) : null;
		if (grant && typeof grant !== "string" && grant.slug === slug) {
			const content = await contentOf(source, grant.hash);
			if (content) {
				return {
					found: true,
					slug,
					version: null,
					hash: grant.hash,
					content,
					preview: true,
					indexable: false,
					publishedAt: null,
					headers: PREVIEWED,
				};
			}
		}
	}
	const index = await pagesIndexOf(source);
	if (!index) return { found: false, reason: "unavailable", status: 503, headers: UNAVAILABLE };
	const live = index.get(slug);
	if (!live) return { found: false, reason: "missing", status: 404, headers: {} };
	const content = await contentOf(source, live.hash);
	if (!content) return { found: false, reason: "unavailable", status: 503, headers: UNAVAILABLE };
	const indexable = live.indexable && content.indexable;
	return {
		found: true,
		slug,
		version: live.version,
		hash: live.hash,
		content,
		preview: false,
		indexable,
		publishedAt: live.published_at || null,
		headers: indexable ? {} : NOINDEX,
	};
}

const XML_ESCAPES: Readonly<Record<string, string>> = {
	"&": "&amp;",
	"<": "&lt;",
	">": "&gt;",
	'"': "&quot;",
	"'": "&apos;",
};

/**
 * A sitemap of the live landing pages that may be indexed, at `origin` and
 * the landing route's `prefix` (`/lp`): only those a person marked
 * indexable and a person approved, each with when it was published.
 */
export function landingSitemap(
	index: ReadonlyMap<string, PageIndexEntry> | readonly PageIndexEntry[],
	options: { readonly origin: string; readonly prefix: string },
): string {
	const pages = Array.isArray(index) ? index : [...(index as Map<string, PageIndexEntry>).values()];
	const base = options.origin.replace(/\/+$/u, "");
	const prefix = `/${options.prefix.replace(/^\/+|\/+$/gu, "")}`.replace(/^\/$/u, "");
	const urls = pages
		.filter((page) => page.indexable)
		.sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
		.map((page) => {
			const loc = `${base}${prefix}/${encodeURIComponent(page.slug)}`.replace(
				/[&<>"']/gu,
				(char) => XML_ESCAPES[char] ?? char,
			);
			const lastmod = page.published_at ? `<lastmod>${page.published_at}</lastmod>` : "";
			return `<url><loc>${loc}</loc>${lastmod}</url>`;
		});
	return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.join("")}</urlset>\n`;
}
