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
				{ path: "/landing", prerender: { enabled: true, crawlLinks: false } },
				...comparisons.map((row) => ({
					path: `/compare/${row.tool}`,
					prerender: { enabled: true, crawlLinks: false },
					// Out of search until a person reviewed it, so out of the sitemap too.
					sitemap: { exclude: !row.reviewed },
				})),
			],
		}),
		react(),
	],
});
