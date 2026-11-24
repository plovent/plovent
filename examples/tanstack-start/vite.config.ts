import { cloudflare } from "@cloudflare/vite-plugin";
import { plovent } from "@plovent/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import comparisons from "./src/content/compare.json";

// The site's own origin, which its sitemap's links name, and so its llms.txt's.
const SITE_URL = process.env.SITE_URL ?? "https://example.com";

/** A page rendered on each request, listed in the sitemap: never prerendered for it. */
const onDemand = (path: string) => ({ path, prerender: { enabled: false } });

/**
 * A page prerendered at its own path, `landing.html` rather than `landing/index.html`: the static
 * assets answer `/landing`, as the sitemap lists it, where the folder's index would redirect it
 * to `/landing/`.
 */
const prerendered = (path: string) => ({
	path,
	prerender: { enabled: true, crawlLinks: false, autoSubfolderIndex: false },
});

export default defineConfig({
	plugins: [
		// The deployment and the project's token are in .env; the banner links to this site's notice.
		// llms.txt's heading: the home page renders on each request, so the build reads no title of it.
		plovent({
			capture: { consent: { banner: { privacyUrl: "/privacy" } } },
			llmsTxt: {
				name: "Plovent example",
				description: "A TanStack Start site on Cloudflare Workers, with Plovent installed.",
			},
		}),
		cloudflare({ viteEnvironment: { name: "ssr" } }),
		// The landing page is prerendered: Plovent's Worker shows it each visitor's slot variant.
		tanstackStart({
			// The site's pages, written into `sitemap.xml` by the build, which Plovent's plugin writes
			// llms.txt from. Landing pages made after the build are in their own (`/sitemap-pages.xml`).
			sitemap: { host: SITE_URL },
			// Pages from a table too (src/comparisons.ts): a table that fails its checks stops the build.
			// The landing route, `/lp/$slug`, never: a page made after the build has a slug it never knew.
			pages: [
				onDemand("/"),
				onDemand("/pricing"),
				onDemand("/docs/intro"),
				onDemand("/privacy"),
				prerendered("/landing"),
				...comparisons.map((row) => ({
					...prerendered(`/compare/${row.tool}`),
					// Out of search until a person reviewed it, so out of the sitemap too.
					sitemap: { exclude: !row.reviewed },
				})),
			],
		}),
		react(),
	],
});
