// A landing page made without a merge, read by the site's own server (API.md
// §5.68): the index kept per isolate and asked again behind the pages, waited
// for where none is kept, answering `unavailable` (503) rather than `missing`
// where the deployment does not answer; a version's content checked against
// its hash before it is used; a preview link shown for its slug alone, out of
// search and kept by no cache; and a sitemap of the pages a person marked
// indexable.

import { mintPagePreview, pageHash, previewKeyFor } from "@plovent/flags";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalFeed, PageContent, PageIndexEntry } from "./local.ts";
import {
	forgetLandingPages,
	type LandingPage,
	landingSitemap,
	PAGES_STALE_MS,
	PAGES_TTL_MS,
	type PagesSource,
	readLandingPage,
} from "./pages.ts";

const NOW = Date.parse("2026-11-18T12:00:00Z");
const KEY = new Uint8Array(32).fill(7);

const content = (headline: string, indexable = false): PageContent => ({
	title: `Spring: ${headline}`,
	description: "",
	canonical: null,
	indexable,
	sections: [{ slot: "section.hero", props: { headline, cta: "Start free" } }],
});

const LIVE = content("Live", true);
const DRAFT = content("Draft");

/** A stand-in deployment: an index, contents by hash, and every path asked. */
function deployment(
	index: PageIndexEntry[],
	stored: PageContent[] = [LIVE, DRAFT],
	options: { tamper?: boolean } = {},
) {
	const asked: string[] = [];
	let down = false;
	let pages = index;
	const background: Promise<unknown>[] = [];
	const source = async (): Promise<PagesSource> => {
		const projectKey = await previewKeyFor(KEY, "shop");
		const feed = {
			project: "shop",
			previewKey: Buffer.from(projectKey).toString("base64url"),
		} as unknown as LocalFeed;
		return {
			key: "shop",
			ask: async (path) => {
				asked.push(path);
				if (down) throw new Error("the deployment did not answer");
				if (path === "/v0/pages/local") {
					return Response.json({ format: 1, pages }, { headers: { etag: 'W/"pages-1"' } });
				}
				const hash = path.slice("/v0/pages/local/".length);
				const found = stored.find((one) => pageHash(one) === hash);
				if (!found) return new Response("no", { status: 404 });
				const sent = options.tamper ? { ...found, title: "Changed on the way" } : found;
				return Response.json({ hash, content: sent });
			},
			feed: async () => feed,
			background: (task) => {
				background.push(task);
			},
		};
	};
	return {
		asked,
		source,
		settle: () => Promise.all(background),
		down: () => {
			down = true;
		},
		publish: (next: PageIndexEntry[]) => {
			pages = next;
		},
	};
}

const live = (slug: string, body: PageContent, indexable = body.indexable): PageIndexEntry => ({
	slug,
	version: 1,
	hash: pageHash(body),
	indexable,
	published_at: "2026-11-18T11:00:00.000Z",
});

const visit = (path: string) => new Request(`https://shop.example${path}`);

/** What a page shows, where it shows one. */
const shown = (page: LandingPage) => (page.found ? page.content : null);

beforeEach(() => {
	forgetLandingPages();
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(NOW);
});
afterEach(() => {
	vi.useRealTimers();
});

describe("a landing page, read by the site's server", () => {
	it("is the live version at its slug, its index kept and asked again only past 30 seconds", async () => {
		const d = deployment([live("spring", LIVE)]);
		const source = await d.source();
		const page = await readLandingPage(visit("/lp/spring"), "spring", source);
		expect(page).toMatchObject({
			found: true,
			slug: "spring",
			version: 1,
			preview: false,
			indexable: true,
			content: LIVE,
			headers: {},
		});
		await readLandingPage(visit("/lp/spring"), "spring", source);
		expect(d.asked.filter((one) => one === "/v0/pages/local")).toHaveLength(1);
		// The content, never changed, asked once.
		expect(d.asked.filter((one) => one !== "/v0/pages/local")).toHaveLength(1);
		// Unpublished: past 30 seconds the stale index answers once more, asking again behind it.
		d.publish([]);
		vi.setSystemTime(NOW + PAGES_TTL_MS + 1);
		expect((await readLandingPage(visit("/lp/spring"), "spring", source)).found).toBe(true);
		await d.settle();
		expect(await readLandingPage(visit("/lp/spring"), "spring", source)).toMatchObject({
			found: false,
			reason: "missing",
			status: 404,
		});
	});

	it("is out of search where a person did not mark it indexable", async () => {
		const d = deployment([live("draft", DRAFT)]);
		const page = await readLandingPage(visit("/lp/draft"), "draft", await d.source());
		expect(page).toMatchObject({
			found: true,
			indexable: false,
			headers: { "x-robots-tag": "noindex" },
		});
	});

	it("is unavailable, a 503 and never a 404, where the deployment did not answer and nothing fresh enough is kept", async () => {
		const d = deployment([live("spring", LIVE)]);
		const source = await d.source();
		d.down();
		expect(await readLandingPage(visit("/lp/spring"), "spring", source)).toMatchObject({
			found: false,
			reason: "unavailable",
			status: 503,
			headers: { "retry-after": "30" },
		});
		// Kept once had, it answers through a failure for five minutes past its 30 seconds, then not.
		const up = deployment([live("spring", LIVE)]);
		const upSource = await up.source();
		await readLandingPage(visit("/lp/spring"), "spring", upSource);
		up.down();
		vi.setSystemTime(NOW + PAGES_TTL_MS + PAGES_STALE_MS - 1000);
		expect((await readLandingPage(visit("/lp/spring"), "spring", upSource)).found).toBe(true);
		await up.settle();
		vi.setSystemTime(NOW + PAGES_TTL_MS + PAGES_STALE_MS + 1000);
		expect((await readLandingPage(visit("/lp/spring"), "spring", upSource)).found).toBe(false);
	});

	it("never renders content that is not the hash the index names", async () => {
		const d = deployment([live("spring", LIVE)], [LIVE], { tamper: true });
		expect(await readLandingPage(visit("/lp/spring"), "spring", await d.source())).toMatchObject({
			found: false,
			reason: "unavailable",
		});
	});

	it("shows a preview link's version for its slug alone, out of search and kept by no cache", async () => {
		const d = deployment([live("spring", LIVE)]);
		const source = await d.source();
		const key = await previewKeyFor(KEY, "shop");
		const token = await mintPagePreview(key, {
			project: "shop",
			slug: "spring",
			hash: pageHash(DRAFT),
			expiresAt: NOW + 3_600_000,
		});
		const previewed = await readLandingPage(
			visit(`/lp/spring?__plovent_page=${token}`),
			"spring",
			source,
		);
		expect(previewed).toMatchObject({
			found: true,
			preview: true,
			indexable: false,
			version: null,
			content: DRAFT,
			headers: { "x-robots-tag": "noindex", "cache-control": "private, no-store" },
		});
		// On another slug's page, or forged, or lapsed: the live page, as if there were no link.
		const other = await readLandingPage(
			visit(`/lp/autumn?__plovent_page=${token}`),
			"autumn",
			source,
		);
		expect(other).toMatchObject({ found: false, reason: "missing" });
		const forged = `${token.slice(0, -4)}AAAA`;
		expect(
			shown(await readLandingPage(visit(`/lp/spring?__plovent_page=${forged}`), "spring", source)),
		).toEqual(LIVE);
		vi.setSystemTime(NOW + 3_600_000);
		expect(
			shown(await readLandingPage(visit(`/lp/spring?__plovent_page=${token}`), "spring", source)),
		).toEqual(LIVE);
		// A draft no visitor is shown is had by no one without the link.
		const missing = await readLandingPage(visit("/lp/draft"), "draft", source);
		expect(missing.found).toBe(false);
	});
});

describe("the landing pages' sitemap", () => {
	it("lists the live pages a person marked indexable, with when they were published", () => {
		const xml = landingSitemap([live("spring", LIVE), live("draft", DRAFT), live("a&b", LIVE)], {
			origin: "https://shop.example/",
			prefix: "/lp/",
		});
		expect(xml).toContain(
			"<loc>https://shop.example/lp/spring</loc><lastmod>2026-11-18T11:00:00.000Z</lastmod>",
		);
		expect(xml).toContain("<loc>https://shop.example/lp/a%26b</loc>");
		expect(xml).not.toContain("/lp/draft");
		expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
	});
});
