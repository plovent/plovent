import { createFileRoute } from "@tanstack/react-router";

import { textResponse } from "../features/docs/llms.ts";
import { source } from "../features/docs/source.ts";

/** The pages outside the docs that anyone may read. */
const PAGES = ["/", "/start", "/docs", "/privacy", "/terms"];

const escape = (text: string) => text.replace(/[&<>"']/gu, (c) => `&#${c.charCodeAt(0)};`);

/** The sitemap: the site's own pages and every page of the docs, at this origin. */
export const Route = createFileRoute("/sitemap.xml")({
	server: {
		handlers: {
			GET: ({ request }) => {
				const origin = new URL(request.url).origin;
				const paths = new Set([...PAGES, ...source.getPages().map((page) => page.url)]);
				const urls = [...paths].map((path) => `<url><loc>${escape(origin + path)}</loc></url>`);
				return textResponse(
					`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>\n`,
					"application/xml",
				);
			},
		},
	},
});
