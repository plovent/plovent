import { ploventFetch } from "@plovent/vite/tanstack-start";
import handler from "@tanstack/react-start/server-entry";

/** The Worker's bindings this entry reads: its static assets (`assets.binding` in wrangler.jsonc). */
interface Env {
	ASSETS: { fetch(request: Request): Promise<Response> };
}

/**
 * Files the build writes beside the pages, which Start's router does not serve: the sitemap, and
 * the llms.txt Plovent's plugin writes from it. Cloudflare serves them before the Worker runs,
 * but the site's tools for agents read them through the Worker's own handler (`list_pages`), and
 * `/llms.txt` runs the Worker first (`run_worker_first`), so the Worker counts it.
 */
const BUILT_FILES = new Set(["/llms.txt", "/sitemap.xml"]);

// The Worker's entry (`main` in wrangler.jsonc): Start's own handler, wrapped so the Worker
// answers what runs before Start's router: a page's Markdown at `<path>.md`, `llms.txt` counted,
// and the site's tools for agents at `/_p/mcp` where `siteTools` turns them on. The middleware in
// src/start.ts is still what serves every page, Plovent's proxy at `/_p` and its page views.
export default {
	fetch: ploventFetch((request: Request, env: Env) =>
		BUILT_FILES.has(new URL(request.url).pathname)
			? env.ASSETS.fetch(request)
			: handler.fetch(request),
	),
};
