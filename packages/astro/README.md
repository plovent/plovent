# @plovent/astro

plovent's Astro integration, for Astro sites on Cloudflare. It adds
[`@plovent/vite`](../vite)'s plugin to Astro's build, so in a production
build the client's source maps are uploaded for error tracking and deleted,
the release is worked out from git and pinned in the client's entries, and
plovent's browser client starts in every page, with error capture, feature
flags, session replay, autocapture with rage clicks, heatmaps, dead clicks,
tracing headers and the identity cookie unless they are turned off
(`capture.errors`, `capture.flags`, `capture.replay`, `capture.autocapture`,
`capture.heatmaps`, `capture.deadClicks`, `capture.tracing`,
`capture.cookie`). The site's own server runs plovent's middleware (below).
Replay's recorder loads only once a session is
recorded, and what does autocapture's, heatmaps' and dead clicks' work only
once the project turns each on; what each weighs is in the Vite plugin's
README.

```bash
pnpm astro add @plovent/astro
```

```js
// astro.config.mjs
import cloudflare from "@astrojs/cloudflare";
import plovent from "@plovent/astro";
import { defineConfig } from "astro/config";

export default defineConfig({ adapter: cloudflare(), integrations: [plovent()] });
```

It takes `@plovent/vite`'s options and variables (`PLOVENT_HOST`,
`PLOVENT_PROJECT_TOKEN`, `PLOVENT_API_TOKEN`, …); see its README.

## Where it differs from the Vite plugin alone

- **The client starts from a page script** (`injectScript("page", …)`),
  bundled with each page's own scripts, in `astro dev` too, where it starts
  opted out. `capture.inject: false` leaves it to you.
- **Source maps**: Astro writes the client's `build.sourcemap` itself, so the
  integration reads what the site's own config asked for (`vite.build.
  sourcemap`), and turns hidden maps on when it asked for nothing.
- **Inlined scripts**: Astro inlines a small script into its page. Chunk ids
  go in after it does, so an inlined script gets none: it runs at the page's
  URL and positions, which no symbol set of its chunk would resolve. Its map
  is dropped.
- **Server environments** (`ssr`, `prerender`) get the release
  (`virtual:plovent/release`) and the site's server's options
  (`virtual:plovent/server`), and none of the client.
- **Middleware:** the integration adds `@plovent/astro/middleware` ahead of
  the site's own (`order: "pre"`), so every page rendered on demand runs
  [`@plovent/worker`](../worker): the visitor set on the request's span by
  random ids only, `user.id` (their anonymous id, never their distinct id)
  and `session.id`, which Cloudflare's Workers Issues and traces show; a
  returning visitor's flags written into their page's head, so it starts
  with them; and the Ray ID named in `Server-Timing`, which a session
  recording keeps. A prerendered page is left alone: it has no request.
  `server: false` adds no middleware, and so gives Cloudflare nothing of
  the visitor ([privacy](../worker/README.md#privacy)). Turn on traces and
  Issues in the site's `wrangler.jsonc` (`observability.traces.enabled`,
  `observability.issues.enabled`); see the Vite plugin's README.
- **Flags without a flicker** come from the middleware for a returning
  visitor. To evaluate them yourself instead (`server: { bootstrap: false }`),
  in a page's frontmatter:

  ```astro
  ---
  import { readIdentityCookie } from "@plovent/browser/cookie";
  import { fetchFlags } from "@plovent/browser/flags";
  import { bootstrapScript } from "virtual:plovent/bootstrap";

  // The visitor, from the identity cookie the client keeps; none on a first visit.
  const distinctId = readIdentityCookie(Astro.request.headers.get("cookie"), projectToken)?.distinctId;
  const response = distinctId
    ? await fetchFlags({ apiHost: `${host}/posthog`, projectToken, distinctId })
    : undefined;
  ---
  {distinctId && <script is:inline set:html={bootstrapScript({ distinctId, response })} />}
  ```

`astro add` needs the package published; until it is, add it by hand.

## Tests

`src/astro.test.ts` builds an Astro site on Cloudflare's adapter with Astro's
own CLI, in a child process, uploading to plovent's own API handlers served
from the test process, and processes an exception from the built page
through plovent's error tracking. It checks that what does autocapture's,
heatmaps' and dead clicks' work is in chunks nothing imports statically, and
starts the built Worker in workerd (wrangler's `unstable_startWorker`): a
returning visitor's page rendered on demand comes with their flags, a first
visit's as it is, each with its Ray ID. It uses `@plovent/vite`'s test
helpers.
