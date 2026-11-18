import { landingSitemap } from "@plovent/astro/pages";
import type { APIRoute } from "astro";

// The landing pages a person marked indexable and approved, for search engines: add it to
// robots.txt or the site's sitemap index. A draft, a preview or a page out of search is never in it.
export const prerender = false;

export const GET: APIRoute = async ({ locals, url }) =>
	new Response(
		landingSitemap(await locals.plovent.landingPages(), { origin: url.origin, prefix: "/lp" }),
		{ headers: { "content-type": "application/xml", "cache-control": "public, max-age=300" } },
	);
