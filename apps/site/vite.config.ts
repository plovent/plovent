import { cloudflare } from "@cloudflare/vite-plugin";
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
	// render in flight meets two copies of React ("Invalid hook call").
	optimizeDeps: { include: ["fumadocs-mdx/runtime/macro"] },
	environments: { ssr: { optimizeDeps: { include: ["fumadocs-mdx/runtime/macro"] } } },
	plugins: [
		// The docs' MDX (content/docs), compiled for features/docs/docs.ts.
		fumadocsMdx(),
		tailwindcss(),
		cloudflare({ viteEnvironment: { name: "ssr" } }),
		tanstackStart(),
		// React Compiler through oxc's Rust port: one pass, no Babel.
		react({ compiler: true }),
	],
});
