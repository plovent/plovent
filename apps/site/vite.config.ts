import { cloudflare } from "@cloudflare/vite-plugin";
import { plovent } from "@plovent/vite";
import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import { fumadocsMdx } from "fumadocs-mdx/vite";
import { defineConfig } from "vite";

export default defineConfig({
	server: { port: 3200 },
	// Fonts stay files: Vite would inline a small subset as a data: URL, which the
	// CSP's font-src 'self' (src/start.ts) blocks.
	build: { assetsInlineLimit: (file) => (/\.woff2?$/.test(file) ? false : undefined) },
	// Only code fumadocs-mdx generates imports its runtime, so the dependency scan
	// misses it. Found mid-session, it makes Vite re-bundle and reload, and the
	// render in flight meets two copies of React ("Invalid hook call"). tldts and
	// re2js come in the same way, through @plovent/worker, which the server's
	// middleware loads; they are its dependencies, not the site's, hence the
	// nested names.
	optimizeDeps: { include: ["fumadocs-mdx/runtime/macro"] },
	environments: {
		ssr: {
			optimizeDeps: {
				include: [
					"fumadocs-mdx/runtime/macro",
					"@plovent/vite > @plovent/worker > tldts",
					"@plovent/vite > @plovent/worker > re2js",
				],
			},
		},
	},
	plugins: [
		// Plovent's own capture, dogfooded against the test deployment: the
		// client's source maps uploaded and deleted, the release, and the
		// browser client started in every page; src/start.ts adds its server
		// middleware. The deployment and the project, PLOVENT_HOST and
		// PLOVENT_PROJECT_TOKEN, and PLOVENT_API_TOKEN, from .env.local or the
		// build's env: none of a deployment's own values in the repository.
		plovent({
			// The consent banner's privacy link: the site's page of the notice
			// (src/routes/privacy.tsx), not the deployment's.
			capture: { consent: { banner: { privacyUrl: "/privacy" } } },
			// Asked through wrangler.jsonc's service binding: flags decided here, from the local feed.
			server: { binding: "PLOVENT" },
		}),
		// The docs' MDX (content/docs), compiled for features/docs/docs.ts.
		fumadocsMdx(),
		tailwindcss(),
		cloudflare({ viteEnvironment: { name: "ssr" } }),
		tanstackStart(),
		// React Compiler through oxc's Rust port: one pass, no Babel.
		react({ compiler: true }),
	],
});
