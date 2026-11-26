import { createFileRoute } from "@tanstack/react-router";

import { textResponse } from "../features/docs/llms.ts";

/**
 * Every page may be read and indexed, by crawlers and agents alike, but for
 * what only a signed-in person sees: the sign-in itself, an account's
 * screens under /start, and the docs' search.
 */
export const Route = createFileRoute("/robots.txt")({
	server: {
		handlers: {
			GET: ({ request }) =>
				textResponse(
					[
						"User-agent: *",
						"Allow: /",
						"Disallow: /auth/",
						"Disallow: /start/",
						"Disallow: /api/",
						"",
						`Sitemap: ${new URL(request.url).origin}/sitemap.xml`,
						"",
					].join("\n"),
				),
		},
	},
});
