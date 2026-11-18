import { landingPages, landingSitemap } from "@plovent/vite/tanstack-start";
import { createFileRoute } from "@tanstack/react-router";

// The landing pages a person marked indexable and approved, for search engines: add it to
// robots.txt or the site's sitemap index. A draft, a preview or a page out of search is never in it.
export const Route = createFileRoute("/sitemap-pages.xml")({
	server: {
		handlers: {
			GET: async ({ request }) =>
				new Response(
					landingSitemap(await landingPages(), {
						origin: new URL(request.url).origin,
						prefix: "/lp",
					}),
					{
						headers: { "content-type": "application/xml", "cache-control": "public, max-age=300" },
					},
				),
		},
	},
});
