/**
 * `@plovent/astro`: plovent for an Astro site on Cloudflare. It adds
 * `@plovent/vite`'s plugin to Astro's Vite build, so the client's source maps
 * are uploaded for error tracking and the release goes with its exceptions,
 * and starts plovent's browser client, `@plovent/browser`, in every page with
 * a page script (`injectScript`).
 * Astro's server environments, the Worker's among them, get the release, and
 * plovent's middleware (`@plovent/astro/middleware`): the visitor set on each
 * request's span for Cloudflare's Issues and traces, a returning visitor's
 * flags written into their page, and each response's Ray ID named for
 * recordings. See README.md.
 */

import { type PloventOptions, plovent as vitePlugin } from "@plovent/vite";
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
	return {
		name: "@plovent/astro",
		hooks: {
			"astro:config:setup": ({ config, updateConfig, injectScript, addMiddleware }) => {
				const capture = options.capture;
				const injects =
					capture !== false && (typeof capture !== "object" || capture.inject !== false);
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
