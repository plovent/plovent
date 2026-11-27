import { ploventFetch } from "@plovent/vite/tanstack-start";
import handler from "@tanstack/react-start/server-entry";

// The Worker's entry (`main` in wrangler.jsonc): Start's own handler, wrapped so the Worker
// answers what runs before Start's router: a page's Markdown at `<path>.md`, `llms.txt` counted,
// and the site's tools for agents at `/_p/mcp` where `siteTools` turns them on, which read the
// build's llms.txt and sitemap from the static assets (`assets.binding`). The middleware in
// src/start.ts is still what serves every page and its page views, and Plovent's proxy at `/_p`
// where the plugin's `server` options turn it on.
export default { fetch: ploventFetch((request) => handler.fetch(request)) };
