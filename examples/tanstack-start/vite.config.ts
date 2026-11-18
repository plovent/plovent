import { cloudflare } from "@cloudflare/vite-plugin";
import { plovent } from "@plovent/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import comparisons from "./src/content/compare.json";

export default defineConfig({
	plugins: [
		// The deployment and the project's token are in .env; the banner links to this site's notice.
		plovent({ capture: { consent: { banner: { privacyUrl: "/privacy" } } } }),
		cloudflare({ viteEnvironment: { name: "ssr" } }),
		// The landing page is prerendered: Plovent's Worker shows it each visitor's slot variant.
		tanstackStart({
			// Pages from a table too (src/comparisons.ts): a table that fails its checks stops the build.
			// The landing route, `/lp/$slug`, never: a page made after the build has a slug it never knew.
			pages: [
				{ path: "/landing", prerender: { enabled: true, crawlLinks: false } },
				...comparisons.map((row) => ({
					path: `/compare/${row.tool}`,
					prerender: { enabled: true, crawlLinks: false },
				})),
			],
		}),
		react(),
	],
});
