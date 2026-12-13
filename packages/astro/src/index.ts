/**
 * `@plovent/astro`: Plovent for an Astro site on Cloudflare. It adds
 * `@plovent/vite`'s plugin to Astro's Vite build, so the client's source maps
 * are uploaded for error tracking and the release goes with its exceptions,
 * and starts Plovent's browser client, `@plovent/browser`, in every page with
 * a page script (`injectScript`): or, with `capture: "beacon"`, only a
 * page-view beacon of about 1.2 KB, whose views the site's server
 * records, or, for a static site, the deployment, which serves its `/_p`.
 * Astro's server environments, the Worker's among them, get the release, and
 * Plovent's middleware (`@plovent/astro/middleware`): the visitor set on each
 * request's span for Cloudflare's Issues and traces, a returning visitor's
 * flags written into their page, and each response's Ray ID named for
 * recordings. See README.md.
 */

import { fileURLToPath } from "node:url";
import {
	finishSlotFragments,
	type PloventOptions,
	plovent as vitePlugin,
	reportHeads,
	writeLlmsTxt,
} from "@plovent/vite";
import type { AstroIntegration } from "astro";
import { middlewareFile } from "./middleware-file.ts";

export type {
	CaptureOptions,
	PloventOptions,
	Release,
	ServerOptions,
	SourcemapOptions,
} from "@plovent/vite";

export default function plovent(options: PloventOptions = {}): AstroIntegration {
	let root: string | undefined;
	let site: string | undefined;
	/** The build's mode: `noindex` is a problem in a production build's pages alone. */
	let mode = "production";
	return {
		name: "@plovent/astro",
		hooks: {
			"astro:build:setup": ({ vite }) => {
				mode = vite.mode ?? mode;
			},
			// The prerendered pages written, in the client's output, static or not: their slots'
			// fragments taken out of them, for the Worker; `llms.txt` from the sitemap, else the
			// pages built, where the site has none of its own; and their heads checked.
			"astro:build:done": async ({ dir, pages, logger }) => {
				if (root) await finishSlotFragments(root);
				if (options.llmsTxt !== false) {
					const built = site
						? pages.map((page) => new URL(`/${page.pathname}`.replace(/\/+/gu, "/"), site).href)
						: [];
					try {
						const done = await writeLlmsTxt(
							fileURLToPath(dir.href),
							typeof options.llmsTxt === "object" ? options.llmsTxt : {},
							built,
						);
						if (done.written) logger.info(done.message);
					} catch (error) {
						logger.warn(`llms.txt not written: ${(error as Error).message}`);
					}
				}
				if (options.seo !== false) {
					await reportHeads(fileURLToPath(dir.href), options.seo ?? {}, {
						production: mode === "production",
						site,
						info: (message) => logger.info(message),
						warn: (message) => logger.warn(message),
					});
				}
			},
			"astro:config:setup": ({ config, updateConfig, injectScript, addMiddleware, logger }) => {
				// Vite's root, which the plugin keys the build's slots by: the site's, without a trailing slash.
				root = fileURLToPath(config.root.href).replace(/[\\/]+$/u, "");
				site = config.site;
				const capture = options.capture;
				// A page script for the client, or for the page-view beacon; none where the server
				// records each page it serves.
				const injects =
					capture !== false &&
					capture !== "server" &&
					(typeof capture !== "object" || capture.inject !== false);
				// Astro serves a prerendered page from the Worker's assets, without its middleware.
				if (capture === "server" && config.output !== "server") {
					logger.warn(
						`capture: "server" counts the pages Astro renders on request, and this site's prerendered pages are served without its middleware, so they go uncounted. capture: "beacon" counts every page, with a script of about 1.2 KB.`,
					);
				}
				updateConfig({
					vite: {
						plugins: [
							vitePlugin(options, {
								injectsCapture: true,
								// Astro writes the client's build.sourcemap itself; what the
								// site asked for is in its own config's vite block, if anywhere.
								appSourcemap: { value: config.vite?.build?.sourcemap },
								// Astro inlines small scripts into its pages.
								inlinesScripts: true,
								// Astro's pages are written after Vite's build: llms.txt is written here, then,
								// and their heads checked.
								writesLlmsTxt: true,
								checksHeads: true,
							}),
						],
					},
				});
				// A module script in every page, bundled with the page's own.
				if (injects) injectScript("page", `import "virtual:plovent/client";`);
				// The site's own server: ahead of the site's middleware, so it is around all of it.
				// By its file, which resolves wherever the site has this package: beside this one,
				// with its extension, `.ts` in the repository and `.js` once built.
				if (options.server !== false) {
					addMiddleware({ entrypoint: middlewareFile(import.meta.url), order: "pre" });
				}
			},
		},
	};
}
