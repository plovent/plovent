# @plovent/vite

Plovent's Vite plugin, for TanStack Start and any other Vite app on
Cloudflare. In a production build of the client it:

1. **uploads the source maps** for error tracking: hidden maps turned on, a
   chunk id in each chunk, each chunk and its map uploaded to the deployment
   as a symbol set ([API.md §5.22][api]), and the maps deleted, so they are never
   served;
2. **works out the release** from git, makes it on the deployment, and pins
   it in the entry chunks, so each exception names the release it came from;
3. **starts Plovent's browser client**,
   [`@plovent/browser`](https://www.npmjs.com/package/@plovent/browser), in
   every page.

Server environments (the Worker, SSR) get the release, and what the site's
server needs to run
[`@plovent/worker`](https://www.npmjs.com/package/@plovent/worker)
(`virtual:plovent/server`): Cloudflare keeps a Worker's own logs, traces and
errors, and Plovent tells it which visitor each request served (below).

```bash
pnpm add -D @plovent/vite
```

```ts
// vite.config.ts, TanStack Start on Cloudflare
import { cloudflare } from "@cloudflare/vite-plugin";
import { plovent } from "@plovent/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
	plugins: [plovent(), cloudflare({ viteEnvironment: { name: "ssr" } }), tanstackStart(), react()],
});
```

Any other Vite site takes the plugin alone, `plugins: [plovent()]`, and
starts the client from a module script in each HTML page. For Astro, use
[`@plovent/astro`](https://www.npmjs.com/package/@plovent/astro), which wraps
this plugin; a site with no Vite build, `@plovent/browser`'s one script.

Its peers are Vite 8 and, for `@plovent/vite/tanstack-start`,
`@tanstack/react-start` 1.168 or later (1.169's changed server exports
included). It runs on every Node Vite 8 does
(20.19, and 22.12 on); a Node without zstd, before 22.15, uploads its source
maps uncompressed, and says so. The deployment it captures to runs on
Cloudflare's Workers Paid plan; the site can be on any.

## Settings

From the environment, the process's or the project's `.env` files (read as
Vite reads its own; only `PLOVENT_*`), or from options, which win:

| Variable | Option | What it is |
| --- | --- | --- |
| `PLOVENT_HOST` | `host` | The deployment's URL |
| `PLOVENT_PROJECT_TOKEN` | `projectToken` | The project's public token, which pages send events with |
| `PLOVENT_API_TOKEN` | `sourcemaps.apiToken` | A token on the `build` template (`error_tracking:write`, `release:write`, `experiment:read`), for the build's uploads. Keep it in the build's secrets only: it is sent to the deployment in a header and printed nowhere |
| `PLOVENT_PROJECT` | `project` | For a deployment serving several projects, which one uploads go to (`X-Plovent-Project`) |
| `PLOVENT_RELEASE_NAME`, `_VERSION`, `_BUILD` | `release` | The release, where git cannot say |

Without `PLOVENT_API_TOKEN` a build uploads nothing, turns no maps on and
injects nothing, and says so; capture still starts. Without a host or a
project token, nothing is captured, and the build says that too.

Issue `PLOVENT_API_TOKEN` with `"expires_at": null`, on the `build`
template ([API.md §3.2, §8][api]): `error_tracking:write` for source maps,
`release:write` for the slot catalogue and code references (a build's
alone, never an agent's: what slot variants are checked and flags
graduated against), and `experiment:read` for the slot variants
prerendered pages render. Name the template, not `error_tracking:write`
alone: every build sends its code references, slots or none, and a token
without `release:write` has each build warned 403. Only a site that turns
them off too (`codeReferences: false`, and no slots) can hold
`error_tracking:write` alone.

```json
{ "label": "shop: CI build uploads", "scopes": ["build"], "expires_at": null }
```

Tokens otherwise end after 90 days, and nothing says so when this one does:
builds still pass, and the site's errors stop resolving to source. Revoke it
by hand (`DELETE /v0/tokens/{id}`) when the site's CI goes, or as soon as it
may have leaked.

A site that sends a Content-Security-Policy adds the deployment's origin to
`connect-src`, where the client sends its events and asks for its flags;
the client itself is bundled into the site's own scripts.

Other options:

- `capture: "beacon"` or `capture: "server"`: page views alone, recorded by
  the site's own server, or for a static site by the deployment, with no
  browser library in the page. See [Page views alone](#page-views-alone).
- `capture: false`: start the client yourself.
- `capture.inject: false`: import `virtual:plovent/client` yourself.
- `capture.dev: true`: send events from `vite dev` (by default the client
  starts opted out there).
- `capture.options`: `createPostHog`'s own options, such as
  `personProfiles`, `capturePageview` or `debug`.
- `capture.errors`, `capture.flags`, `capture.replay`, `capture.autocapture`,
  `capture.heatmaps`, `capture.deadClicks`, `capture.tracing`,
  `capture.cookie`: `true` (the default), `false`, or the options of
  `@plovent/browser`'s `errors`, `flags`, `sessionReplay`, `autocapture`,
  `heatmaps`, `deadClicks`, `tracingHeaders` and `identityCookie` extensions,
  from its `./errors`, `./flags`, `./replay`, `./autocapture`, `./heatmaps`,
  `./dead-clicks`, `./tracing` and `./cookie` entries. Each is installed
  unless it is `false`, and tracing headers, which only a server of the
  site's own reads, are left out of a site with none (`server: false`)
  unless `capture.tracing` asks. Tracing headers and the identity cookie are what the
  site's server knows its visitors by (below); the page starts as the visitor
  its server wrote into it, else as the cookie's, so a visitor keeps one id
  across the site's subdomains. Replay records only where
  the deployment's remote config asks, and its recorder loads only once a
  session is recorded. Autocapture captures clicks, changes, submits and rage
  clicks where remote config lets it, as Plovent's does; heatmaps and dead
  clicks only where the project turns them on (`HEATMAPS_OPT_IN`,
  `CAPTURE_DEAD_CLICKS`), unless their `enabled` option says. Each loads what
  does the work only then.
- `capture.consent`: `"auto"` (the default), `"required"`, `"none"`, `false`,
  or `{ ask, banner }`. See [Consent and privacy](#consent-and-privacy).
- `capture.exposures`: a module of the site's (`"/src/exposures.ts"`, from
  the project's root) whose default export is the destinations each
  experiment's variant is handed to: `@plovent/browser/exposures`' recipes
  (`ga4()`, `gtm()`, `segment()`, `statsig()`, `amplitude()`, `heap()`,
  `adobe()`) or the site's own `onExposure` hook. The client installs
  `exposures` and imports the module at the visitor's first exposure, a
  variant `<Experiment>` or a slot rendered on the server as well as one
  read in the browser, so a page shown none loads none of it; each tool
  hears an experiment's variant once a visitor, and where consent is
  asked, only after the yes. None by default.

  ```ts
  // src/exposures.ts
  import { ga4 } from "@plovent/browser/exposures/ga4";
  import { segment } from "@plovent/browser/exposures/segment";

  export default [ga4(), segment()];
  ```
- `server: false`: give the site's server nothing (`virtual:plovent/server`
  is then null, and the middleware does nothing). `server.bootstrap`:
  `false`, or `{ timeoutMs, flagKeys, cache, firstVisit, variantCache }`
  (150 ms, every flag; as `@plovent/worker`'s `bootstrap`). A first visit is
  given an id and the identity cookie on its first page where consent is
  handled here; with `capture.consent: false`, where the site's own banner
  decides, only with `firstVisit: true`, and never with `capture: "beacon"`
  or `"server"`;
  `server.serverTiming: false` names no Ray ID, nor Plovent's step;
  `server.binding`: a service binding's name, which the site's server asks
  the deployment through (below); `server.servedPages: false` counts no
  page served, and `server.crawls: false` neither what search engines'
  crawlers were answered nor the pages not found (below).
- `sourcemaps: false`: leave the build's maps alone.
- `sourcemaps.deleteAfterUpload`: delete the maps once the upload is done,
  whether it succeeded or not, so a failed upload never leaves them to be
  served. By default only when the plugin turned them on; an app's own maps
  are kept.
- `sourcemaps.failOnError: true`: fail the build when the upload fails. By
  default it warns; either way the maps are deleted as above, and that
  build's frames do not resolve to their source.
- `seo: false`: no check of the prerendered pages' heads;
  `seo: { strict: true }`: fail the build on what it finds. See
  [The head check](#the-head-check).

## Page views alone

For a site that wants its web analytics and no more, the site's own server
records each page view, cookieless, and the page loads none of
`@plovent/browser`'s client:

- **`capture: "beacon"`**: each page reports its own views to the site's
  server with `@plovent/browser/beacon`, about 1.2 KB gzipped (about
  830 bytes with Brotli): its URL, referrer and title, nothing it would read
  of the device (no time zone, screen or viewport), and the
  project's token (`PLOVENT_PROJECT_TOKEN`, public as it is), as it loads,
  as a single-page app moves to another path, and as it is shown again from
  the back-forward cache. It reports to the first-party path's `/v`
  (`/_p/v`), where `@plovent/worker` records it (`pageviews: "beacon"`).
  Static pages count too, served by the Worker or not. A static site with
  no Worker of its own (`server: false`) has the deployment record them, by
  the token, once "Serve capture from your domain" on /start puts its
  capture Worker on the domain's `/_p`. Nothing starts in `vite dev`.
- **`capture: "server"`**: no script at all. The site's server records each
  page it serves (`pageviews: "requests"`), and so misses what it does not
  serve: a single-page app's own navigations (TanStack Start's after a
  visit's first, which the build warns of), a page restored from the
  back-forward cache, and a page from the Worker's static assets.

Either way each view is a cookieless `$pageview`: the deployment works out
who it is for the day from the visitor's address and user agent, as for the
browser library's events before consent, so nothing is kept on the visitor's
device. Where the project counts by country before an answer
(`consent_before_answer: "by_country"`) and a visitor would be asked for
consent, only what counting needs is kept, and in Germany each view on its
own; a visitor who said no is not
counted, and one whose browser sends Global Privacy Control is counted
cookieless as anyone is, unless the project takes it as a no where they
would be asked ([API.md §5.46][api]). The server sends it to the deployment as first-party capture goes,
so it needs the way there: `server.binding` on the deployment's own account,
else the Worker's `PLOVENT_PROXY_SECRET` (below); `vite dev` warns without
either. `virtual:plovent/client` gives `plovent` undefined in the browser
too, and the server starts no client: no flags written into pages and no
consent to ask, though a no in the consent cookie (`__ph_opt_in_out_<project
token>=0`) records nothing. What happens in the page — clicks, errors,
recordings, flags — needs the browser library: leave `capture` as it is.

## The site's server

Cloudflare already keeps a Worker's logs and traces, and groups its errors
in Workers Issues with no SDK. Plovent tells it which visitor each request
served, and links back, with
[`@plovent/worker`](https://www.npmjs.com/package/@plovent/worker) around every
request: TanStack Start's request middleware, from
`@plovent/vite/tanstack-start`. Any other Vite site's own Worker runs
`@plovent/worker`'s `handle` around its pages, with the options this plugin
gives it, `virtual:plovent/server`.

```ts
// src/start.ts
import { createMiddleware, createStart } from "@tanstack/react-start";
import { ploventRequest } from "@plovent/vite/tanstack-start";

export const startInstance = createStart(() => ({
	requestMiddleware: [createMiddleware().server(ploventRequest)],
}));
```

It is configured from the build: the project token, the deployment and the
release (`virtual:plovent/server`). For each request it:

- **sets the visitor on the request's span, by random ids only:** `user.id`,
  the visitor's anonymous id, and `session.id`, which Issues shows beside
  each error, with `plovent.release`, `plovent.commit`, `plovent.identified`
  and `plovent.window_id`; read from the tracing headers on the page's own
  requests, or the identity cookie on a page's first request. Never the
  distinct id, which may be an email: Cloudflare keeps what it is given
  until it expires, and no erasure reaches it there (see
  [`@plovent/worker`'s privacy notes](https://www.npmjs.com/package/@plovent/worker#privacy));
- **writes a returning visitor's flags into their page**, asked of the
  deployment while the page renders, at most 150 ms, so the page starts with
  them and asks `/flags` nothing (a first visit is served as it is, and the
  browser asks). Never where the project's remote config says it has no
  active flags (`hasFeatureFlags`, which it keeps per isolate as long as the
  deployment says, with the project's consent rule); and for a minute
  after the deployment failed to answer, or answered late, no page waits on
  it, and the browser asks itself;
- **reads the visitor's consent**: their answer from its cookie, Global
  Privacy Control (`Sec-GPC`) as a no, and for one who has not answered,
  whether they must be asked, decided here for their country by the
  project's rule, which its remote config carries and the Worker keeps per
  isolate: nothing is waited for, and before the rule is had the visitor is
  taken as one who must be asked. Their identity
  cookie is read only after a yes, or where no one need ask; and each page is
  told what was decided, so the browser starts with it;
- **names the Ray ID** in `Server-Timing: cf-ray;desc="…"`, and the Worker's
  trace id in `cf-trace;desc="…"`, which a session recording keeps with each
  request, and on a page Plovent's own step:
  `plovent;dur=<the consent decision's ms>;desc="consent <how>, flags local|cold|asked|none|paused|not asked"`.
  `asked` means the page's head waits for them, at most `timeoutMs`.

**A site on the deployment's own zone.** Cloudflare answers a Worker's fetch
of another Worker on its own zone, the same account's `workers.dev` among
them, with error 1042: the site's server would then have no flags, no
consent decision and no privacy notice. Give it a service binding to the
deployment, and name it:

```jsonc
// wrangler.jsonc
{ "services": [{ "binding": "PLOVENT", "service": "<the deployment's Worker>", "entrypoint": "Site" }] }
```

```ts
plovent({ server: { binding: "PLOVENT" } });
```

Remote config, flags and the privacy notice are then asked through it, on
Cloudflare's network, never over the internet; and through the `Site`
entrypoint the project's local flags feed comes with no token, so a page's
flags are decided in the site's own server and it never waits on the
deployment (`@plovent/worker`, "Decided here, never waited for"). Without a
binding, as from another Cloudflare account, a token with
`feature_flag:read` in the `PLOVENT_FLAGS_TOKEN` secret does the same over
the internet; issue it with `"expires_at": null`, as the build's. There,
`server: { firstParty: true }` serves capture at `/_p` all the same, with a
proxy secret (`capture:proxy`) in the `PLOVENT_PROXY_SECRET` secret: the
site's Worker passes each visitor's address and place on with it, and
`vite dev` warns where neither the binding nor the secret (in `.dev.vars`
or `.env`) is set. In local
development, where the deployment is not running beside the site, the
binding's calls go over the internet instead, said once. Or add
`global_fetch_strictly_public` to the site's `compatibility_flags`, which
sends them over the public internet instead.

Turn on Workers traces and Issues in the site's own `wrangler.jsonc`, where
`user.id` and `session.id` then show; `observability.issues.enabled` needs
wrangler 4.134.0 or later, and an older one warns and drops it. To give
Cloudflare nothing of the visitor, leave the middleware out of
`requestMiddleware`:

```jsonc
{
	"observability": {
		"traces": { "enabled": true },
		"issues": { "enabled": true }
	}
}
```

The span API (`tracing.getActiveSpan()` from `cloudflare:workers`) is in
workerd since 2026-09-04, announced on 2026-09-25; on an older runtime nothing
is set, and the rest still runs. The middleware never fails a request.

### Campaign links

`server: { links: true }` follows a campaign link on the site's own
address, `/go/<key>`, where it would otherwise answer on the deployment
(`@plovent/worker`, "Campaign links"): the deployment says where it lands
and counts the click. `links: { path: "/r", former: ["/go"] }` names the
path, and every path the site answered under before, so a changed path
breaks no link already shared. Set the project's `links.site_path` to the
same path. Off unless set.

### Pages served and search crawlers

The site's server counts each page it serves at the deployment as a plain
number by page, day and country, with nothing of the visitor
(`@plovent/worker`'s `servedPages`, read back as the Overview's "Pages
served, everyone"), and beside it what search engines' crawlers were
answered and the pages not found people navigated to (`crawls`, read on
the Search page's Crawlers tab). Both are on; `server: { crawls: false }`
counts no crawl or page not found, and `server: { servedPages: false }`
counts none of them.

### Agents: Markdown and `llms.txt`

The middleware answers a request whose `Accept` prefers `text/markdown`
with the page's Markdown, made from the page's own HTML (`@plovent/worker`,
"Markdown for agents"; `server: { markdown: false }` to turn it off,
`markdown: { contentSignal }` for the `Content-Signal` it carries,
`search=yes, ai-input=yes, ai-train=no` unless said). For `<path>.md` too,
and `llms.txt` counted, wrap the server entry's fetch handler, which runs
before Start's router. It serves the build's `llms.txt` and sitemap from
the static assets too, which Start's router never does, and which the
site's tools for agents read through this handler (`list_pages`):

```ts
// src/server.ts
import handler from "@tanstack/react-start/server-entry";
import { ploventFetch } from "@plovent/vite/tanstack-start";

export default { fetch: ploventFetch((request) => handler.fetch(request)) };
```

with the entry, the assets bound as `ASSETS`, and `llms.txt` run through
the Worker (else Cloudflare serves it before the Worker runs, uncounted,
with no line naming the MCP endpoint) in `wrangler.jsonc`:

```jsonc
{
	"main": "./src/server.ts",
	"assets": { "binding": "ASSETS", "run_worker_first": ["/llms.txt"] }
}
```

Only a GET or HEAD of `/llms.txt`, `/llms-full.txt` or a sitemap at the
site's root (`/sitemap.xml`, `/sitemap-index.xml`, `/sitemap-0.xml`) is
asked of the assets, first, as Cloudflare would serve it; where they have
no such file, or there is no binding, Start's handler answers, so a
sitemap the site makes in a route is its own.

The build writes `llms.txt` into the static output from its sitemap
(TanStack Start's `sitemap`, `sitemap.xml` or a sitemap index), never over
one of the site's own (`llmsTxt: false` to leave it out, `llmsTxt: { name,
description }` for its heading). TanStack Start writes `sitemap.xml` from
its `pages` once given the site's address, `tanstackStart({ sitemap: { host
}, pages })`; a page rendered on each request is listed with `prerender: {
enabled: false }`, else a build that prerenders any page prerenders it
too, and a prerendered one with `autoSubfolderIndex: false` in its
`prerender`, written as `landing.html`, so the static assets answer the
address the sitemap lists, `/landing`, where `landing/index.html` would
redirect it to `/landing/`. It is cheap, and read by coding agents and SEO tools; it is no
answer-engine optimization: Ahrefs found 97% of valid `llms.txt` files
never requested.

## The head check

Once a build has written its pages, the plugin reads each `.html` in the
client's output (TanStack Start's prerendered pages as its prerender ends,
a plain Vite site's `index.html` and other pages, Astro's through
`@plovent/astro`) and says, in one block as the build ends, what a search
engine would trip on:

- no `<title>`, or an empty one;
- no meta description;
- no canonical (`<link rel="canonical">`), or one to another host: the
  host most pages' canonicals name, or Astro's `site` where it is set;
- `noindex` (a `robots` or `googlebot` meta tag) in a production build
  (`vite build`'s default mode), never in another mode, as a staging
  build's often is;
- no `<h1>`, or more than one;
- JSON-LD (`<script type="application/ld+json">`) that does not parse;
- a title another page has.

Each kind is counted, and its first five pages named:

```
Plovent: the head check found something to fix on 3 of 12 prerendered pages (seo: false to stop looking, seo: { strict: true } to fail the build on it):
  no meta description (2): /about, /blog
  a title another page has (2): / ("Shop"), /pricing ("Shop")
```

It warns and never fails the build unless `seo: { strict: true }`;
`seo: false` turns it off. Error pages (`404.html`, `500.html`), TanStack
Start's single-page shell (`_shell.html`) and a redirect's page (a
`<meta http-equiv="refresh">`, as Astro writes one) are left out.

**Only what the build wrote is read.** A page rendered on each request (a
TanStack Start route that is not prerendered, an Astro page with
`prerender = false`) is never seen here. The deployment's daily site audit
fetches those from the site itself, as Google does ([API.md
§5.72][api]), and the site's Worker counts what search engines' crawlers
were answered (`@plovent/worker`'s `crawls`).

## Flags and experiments in React

`@plovent/vite/react` renders a page's experiments from its view: the
variants it shows as `@plovent/worker` decided them for the request, the
same for anyone shown those variants, and nothing of the visitor's. The
server renders with it, the browser hydrates with the same, dehydrated with
the page, and nothing is evaluated again on the way, so a variant rendered
on the server is the one that hydrates: no flicker and no hydration
mismatch. And as it names no one, `@plovent/worker` may keep the page and
serve it to the next visitor shown the same variants, their own head added
(its README, "Kept by its variants"): a landing page's variants are cached
as its control is.

```tsx
// src/routes/__root.tsx, with `ploventRequest` in src/start.ts (above)
import { PloventProvider, ploventContext } from "@plovent/vite/react";

export const Route = createRootRoute({ beforeLoad: ploventContext, component: Root });

function Root() {
	const { plovent } = Route.useRouteContext();
	return (
		<html lang="en">
			<head>
				<HeadContent />
			</head>
			<body>
				<PloventProvider bootstrap={plovent}>
					<Outlet />
				</PloventProvider>
				<Scripts />
			</body>
		</html>
	);
}
```

```tsx
import { Experiment, getVariant, useVariant } from "@plovent/vite/react";

const { variant, payload } = useVariant("pricing-test"); // at once, on the server and in the browser

<Experiment
	flag="hero-test"
	variants={{ control: <Hero />, bold: <BoldHero /> }}
	visible // optional: report once it is on screen, for an experiment below the fold
/>;

export const Route = createFileRoute("/pricing")({
	loader: (ctx) => ({ plan: getVariant(ctx, "pricing-test").variant }),
});
```

- **The view** (`PloventView`) is, by flag key, each running experiment's
  variant the page shows, and its value: the visitor's variant where an
  experiment split them to one, else the experiment's control, for a
  visitor in its control, outside its rollout, held out, a bot, or whose
  flag is left to the browser; as the page's cache key has them, so the
  view is a function of the page's variants and the feed alone. No distinct
  id, no consent, no reason, no flag that is no experiment's, nothing read
  of the request. `ploventRequest` puts it in the request's context
  (`serverContext.plovent.view()`), had the first time something asks, so a
  page that renders no variant waits for nothing; `ploventContext`, the
  root route's `beforeLoad`, puts it in the router's context, which
  TanStack Start dehydrates with the page and the browser hydrates without
  running `beforeLoad` again. Who the visitor is, and their own flags, the
  browser's client takes from the head the site's server writes for each
  request (`window.__PLOVENT_BOOTSTRAP__`), a kept page's too. At a
  navigation in the browser `ploventContext` runs again and gives the
  browser's flags as they are then, as a view of the experiments that split
  the visitor: a refresh behind the page applies from the next page on,
  never under one already shown. An experiment the visitor is in no arm of
  (a rollout's miss), which the server showed at its control from the feed,
  is shown at the same control (the view's `control: true`) while the
  browser's flags still have its flag, rather than the page's default, as
  the browser has no feed to know the control by; its flag gone from them
  (the experiment ended and its flag deleted), the page shows its default.
  An experiment launched since the page was served is not in its view, and
  shows the default to a visitor in no arm of it until the next full page.
- **What may be kept.** A page rendered from the view alone may be kept by
  `@plovent/worker`, where its handler says a shared cache may keep it
  (`Cache-Control: public` or `s-maxage`) and the request carries nothing of
  the site's own. A flag that is no experiment's (a rollout, a rule on the
  visitor) gives no variant from the view. A page that must render one on
  its server names it, `beforeLoad: (ctx) => ploventContext(ctx, { flags:
  ["beta-banner"] })`: its value is read from the visitor's own snapshot,
  which makes the page theirs, never kept for anyone else. Else read it in
  the browser, through the page's client, where it is shown.
- **`variant`** is the experiment's variant key, else, for a named flag,
  its value where it is a string or a boolean, else `true`, the value then
  being `payload`. It is undefined where the view has no value for the flag
  (a first visit the server could not decide, a flag that is no
  experiment's), and the page shows its default: `<Experiment>`'s
  `fallback`, else its `control` branch, else `false`'s.
- **Exposure.** `useVariant` and `getVariant` report nothing. `<Experiment>`
  reports `$feature_flag_called` once its branch is mounted in the browser,
  or seen with `visible` (an `IntersectionObserver`, loaded as a chunk of its
  own; the branch is wrapped in a `display: contents` element so its
  elements can be watched). It reports the visitor's own decision, the
  record of their snapshot in the page's head, with its reason and
  experiment, where it decided the variant shown, and the feed that decided
  it (`$feature_flag_feed_version`, the head's `feedVersion`): a visitor
  shown an experiment's control's page who is in no arm of it is not
  counted. Wherever their snapshot decided the variant, whichever branch
  shows it: `variants={{ test: <New /> }} fallback={<Old />}` reports the
  control's visitors, shown the fallback, as the control's, as Astro's
  `<Exposure>` does, so every arm is counted. Through the browser's flags
  (`reportShown`), which count it with their own reads' reports: once a
  visitor, flag, value and feed version a day, so a variant rendered on the
  server and read again in the browser is one exposure. Never where the
  view has no value for the flag, a bot shown the control (`bot_control`),
  an automated browser (`navigator.webdriver`), a page prerendered by
  Speculation Rules until it is shown (one only prefetched runs nothing
  until it is opened), or a preview (`preview` on the provider, a
  `__plovent_preview` link, or a page whose head shows a preview link's
  flags). A router's preload renders nothing, so it reports nothing either.
- **Astro**: `Astro.locals.plovent` (`@plovent/astro`) gives the view to an
  island: `<Island client:load bootstrap={await Astro.locals.plovent.view()}
  />`, with the island's content inside `<PloventProvider
  bootstrap={bootstrap}>`.

**Types.** `plovent types`, this package's command (and `@plovent/astro`'s,
which names the same one for an Astro site), writes the project's
flags and the variants each can give (`GET /v0/flags`, with a token holding
`feature_flag:read`: `PLOVENT_FLAGS_TOKEN`, else `PLOVENT_API_TOKEN`, and
`PLOVENT_HOST`, from the environment or `.env`) into
`src/plovent-flags.d.ts`, which the site's tsconfig includes with its
sources. From then on a key that is not a flag, or a branch that is not one
of its variants, fails the type check. `--out` names another file;
`--check` writes nothing and fails where the file is not current, for CI.

```sh
pnpm exec plovent types
```

**Brand.** `plovent brand` keeps the site's brand pack, `plovent/brand.json`,
which generated slot variants are linted against ([API.md §5.53][api]; the
`capturing-brand` skill writes the rest of it). `extract` reads the design
tokens out of the site's stylesheets, Tailwind 4's `@theme` blocks and
`:root`'s custom properties, as DTCG 2025.10 tokens, into the pack's
`tokens`, leaving the rest; `--check` fails where they are not current, for
CI. `check` holds the pack to its format and prints its hash; `push` uploads
it with `PLOVENT_API_TOKEN`, which needs `project:write`.

```sh
pnpm exec plovent brand extract
pnpm exec plovent brand check
pnpm exec plovent brand push
```

**Literal keys.** A flag's key is a string literal where it is read, so
that the code-reference manifest names every flag a site reads from its
source. The type checker refuses a key typed `string`, a template and a
union of keys; `@plovent/vite/lint`, an oxlint and ESLint plugin, refuses a
key held in a constant:

```jsonc
// .oxlintrc.json
{ "jsPlugins": ["@plovent/vite/lint"], "rules": { "plovent/literal-flag-key": "error" } }
```

## Generative Slots

A slot is a part of a page whose props a slot experiment may change, within
a schema the site declares. Each test variant
is the experiment's flag's value, `{ slot, v, schema, props, assets, brand,
checks }`, at most 8 KB as canonical JSON; its control's is `{ slot }`, the
code's own props.

```tsx
import { defineSlot } from "@plovent/vite/react";
import { z } from "zod";

export const Hero = defineSlot({
  key: "hero", // a string literal: the catalogue names it
  version: 1, // raised with a change its live variants cannot follow
  schema: z.object({ headline: z.string().max(80), cta: z.enum(["Start free", "Book a demo"]) }),
  locked: ["price"], // never a variant's
  // migrate: (from, props) => …, // an older version's variant made this version's
  Default: HeroView,
});

<Hero headline="Ship faster" cta="Start free" price="$9" />; // the code's props, the control's
```

- **Schemas** are Standard Schema that also export JSON Schema (Standard
  JSON Schema): Zod 4.2 and later as they are, Valibot through
  `toStandardJsonSchema()` of `@valibot/to-json-schema`, ArkType 2.1.28 and
  later. Raw JSON Schema is not taken: checking a variant against it would
  put a JSON Schema validator in every page, and the props would have no
  type.
- **Rendered from the page's view**, as `<Experiment>` is: the experiment
  whose value names the slot, its variant's props over the code's (`locked`
  ones always the code's), the same on the server and in the browser, so it
  hydrates with what was rendered. A variant shows only where it is the
  deployed slot's (`v` its version and `schema` its schema's hash, or an
  older version `migrate` brings forward), its props pass the schema
  synchronously, change no locked prop, and its value is at most 8 KB; else
  the code's props show and nothing is reported. A variant's exposure, and
  the control's, is reported as `<Experiment>`'s, with `$slot` and
  `$slot_spec_hash` (SHA-256 of the value's canonical JSON); `visible:
  true` in the definition waits until it is seen.
- **The catalogue.** A production build finds each `defineSlot({ key: "…" })`
  in the site's own modules, loads them in Node once the build is done
  (Vite's module runner, the site's aliases kept) to read each schema, and
  writes `plovent/slots.json` under the server's output (`dist/server/` for
  TanStack Start on Cloudflare and Astro; `.plovent/slots.json` for a site
  with no server), never with the client: each slot's version, JSON Schema
  (draft 2020-12), schema hash, locked props, whether it migrates, its file
  and line, and the routes that render it, from the build's module graph up
  to a TanStack Start route (`createFileRoute`'s path; a root route is `*`)
  or an Astro page. Best effort: a slot reached only through an import the
  graph cannot name has no route, and a module that loads only under the
  site's own plugins is left out, with a warning.
- **Sent with the build** to `POST /v0/slots/catalogue` (`PLOVENT_HOST`,
  and `PLOVENT_API_TOKEN` with `release:write`, the `build` template's,
  whether or not source maps are uploaded; `experiment:write` before
  2026-11-14, which no longer sends it). The deployment refuses a catalogue that would leave a
  live slot experiment's variants a schema they no longer fit, and the
  build fails in its words: raise the slot's version and give it `migrate`,
  end the experiment, or send it anyway with `slots: { force: true }` (or
  `PLOVENT_SLOTS_FORCE=1`), when those variants show the control. A token
  that may not send it is a warning (`slots: { failOnError: true }` fails
  the build); `slots: false` leaves the catalogue out.
- **The element.** A slot renders in `<plovent-slot data-slot="hero"
  data-spec="…" style="display:contents">`, which takes no box: `data-spec`
  is the spec hash of the value shown, empty for the code's own props with
  no experiment's.
- **The route map** (the catalogue's `routes`) goes to the site's Worker in
  `plovent/slots.js`, a module of the server's own build
  (`virtual:plovent/slot-data`, a chunk at that name, written whole once the
  catalogue is made; `slotData()` of `virtual:plovent/server` imports it).
  `@plovent/worker` leaves a slot experiment out of the view and variant
  vector of a page whose route renders none of its slot, so a route is kept
  as as many pages as its own experiments make, and the 16 a route may make
  are counted by them. A layout's route (TanStack Start's pathless
  `/_auth`, a parent's `/posts`) is written there as the routes the
  build's module graph puts within it, each its own page alone, so its slot
  is on its pages and no other; the site's base path (`base`, TanStack
  Start's `basepath`) goes with it, which the Worker reads paths below.
  Every experiment that is no slot's stays as before,
  and a slot the catalogue holds on no route is on every one. In
  development, and for a build with no catalogue, there is none: every
  experiment on every page.
- **Prerendered pages** are built for no one, so the build renders each
  slot's live variants into fragments as it prerenders them. As it starts,
  it asks the deployment for them (`GET /v0/slots/{key}`, a token with
  `experiment:read`, which `experiment:write` holds): every variant of a
  slot experiment not ended that renders with the slot as deployed, and its
  control. TanStack Start's prerender, run on a preview of the build, is
  sent with the build's id (`x-plovent-prerender`), so `ploventRequest`
  renders the page for no one with each variant beside the slot, in the
  same place and context, in a `<template data-plovent-fragment="<spec
  hash>">`; never for a request without it. Once the pages are written the
  build takes the templates out (the page left as the browser hydrates it),
  keeps them in `plovent/slots.js` by page, slot, spec hash and place (never
  with the client's assets), and writes into the Worker's deploy config
  (`dist/server/wrangler.json`) `assets.run_worker_first` for those pages
  and an `assets.binding` (`ASSETS` unless it names its own). A slot's
  fragments on a page are kept whole or not at all: every arm's, the
  control's too, at every place it is on the page, within 4 MB of
  fragments in all, else none of them, said in the build, and its
  experiment is shown there to no arm. A fragment holds no template of a
  slot within it, which renders there as the code's own props; the Worker
  then shows that slot as built wherever the one around it is swapped. A
  page left holding a template fails the build, and so does a prerender
  that never let the build take them out, the templates taken out of its
  pages as the process exits: no variant ships to visitors. The Worker
  then has such a page from its static assets, swaps in the fragment of the
  visitor's variant, the control's too, and writes the same value into the
  page's head (`window.__PLOVENT_BOOTSTRAP__.slots`).

  ```ts
  // vite.config.ts: a route TanStack Start prerenders
  tanstackStart({ pages: [{ path: "/landing", prerender: { enabled: true } }] });
  ```

- **The hydration rule:** the bootstrap is the only source of a slot's
  props in the browser. A slot whose page's view names no experiment of it
  (a prerendered page's) renders with what the head says was swapped into
  it, and reports that exposure; markup is never swapped without the head
  saying so. A variant with no fragment, made or changed since the build or
  refused by its schema there, is shown as the control and nothing is
  written: no exposure (`Server-Timing` says `slot_fragment_missing`);
  build and deploy again to render it.
- **Not rendered on demand.** Rendering such a variant in the Worker was
  measured: a renderer of the example's hero (React, `react-dom/server`,
  its Zod schema) is 694 KB minified, 169 KB gzipped (Zod 443 KB,
  `react-dom` 208 KB), and adds about 32 ms to a workerd isolate's start
  and 26 ms to its first request, nothing to the next; a TanStack Start
  Worker holds all of it already. Cheap enough, but not right: the fragment
  would be rendered without the props the page gave the slot in place
  (materialised only in the prerendered page) and outside the page's React
  context (its router, its providers), so it would not be what the browser
  hydrates.
- **A fragment is rendered in the page's tree**, beside the slot, so a
  `Default` that calls `useId` renders other ids in it than in place, and a
  page swapped with it mismatches as it hydrates: give such a slot its ids
  by prop. A slot within another's fragment renders none of its own.
- **A route rendered only in the browser** (`ssr: false`, a navigation)
  renders its slots there, from the page's view or the browser's flags, as
  any slot hydrates: no fragment, no swap, and nothing shown until the
  browser has the flags, as with `<Experiment>`.

### A slot's images

An image prop is `{ id?, src?, w, h, alt }`: the code's own props name a
file of the site's by `src`, a variant's an image uploaded to the project
(`POST /v0/slots/assets`, the MCP server's `put_asset`; [API.md §5.52][api]) by
`id`. Mark its schema with `SLOT_IMAGE`, so the deployment knows it, and
render it with `<SlotImage>` (React) or `slotImage()` (any framework's
`<img>`), which set its `width` and `height`, so nothing shifts as it loads:

```tsx
import { defineSlot, SlotImage, SLOT_IMAGE, SLOT_IMAGE_ALT_MAX, SLOT_IMAGE_ID } from "@plovent/vite/react";

const image = z
  .object({
    id: z.string().regex(SLOT_IMAGE_ID).optional(),
    src: z.string().optional(),
    w: z.int().positive(),
    h: z.int().positive(),
    alt: z.string().min(1).max(SLOT_IMAGE_ALT_MAX),
  })
  .meta(SLOT_IMAGE); // Valibot: v.pipe(v.object({...}), v.metadata(SLOT_IMAGE))

export const Hero = defineSlot({
  key: "hero",
  version: 1,
  schema: z.object({ headline: z.string().max(80), image }),
  lcp: true, // its image is the page's largest paint: the Worker preloads a variant's
  Default: ({ headline, image }) => (
    <header>
      <h1>{headline}</h1>
      <SlotImage image={image} priority />
    </header>
  ),
});

<Hero headline="Ship faster" image={{ src: "/hero.webp", w: 1600, h: 900, alt: "The team at a desk" }} />;
```

- **Served from the site:** an uploaded image is `/_p/a/<sha256>.<ext>`,
  which `@plovent/worker` serves from the deployment once a location and
  keeps a year, immutable.
- **Sizes:** `widths` (and `sizes`) ask Cloudflare Images for each width no
  wider than the image (`/cdn-cgi/image/width=…`), for a zone with Images
  transformations on (free to a monthly quota, then paid); off unless
  given. A slot with `lcp: { widths, sizes }` gives its image the same:
  `<SlotImage image={image} {...Hero.slot.lcp} priority />`.
- **Generated images** stand only where the prop's schema allows them,
  `.meta(SLOT_IMAGE_GENERATED)`: never the product, as a generated picture
  of it is a claim about it. Images show no text; copy is the props' own.
- ArkType's JSON Schema keeps no metadata: an `id` held to `SLOT_IMAGE_ID`
  marks the prop as well.

## Consent and privacy

Plovent handles consent for the site, by default (`capture.consent:
"auto"`):

- **Asked only where the law asks.** A visitor whose country requires
  consent, by default the EU, the EEA, the UK and Switzerland and anyone
  Plovent cannot place, as the project's settings decide, is counted
  cookieless until they say yes: PostHog's cookieless mode, a daily hash
  Plovent cannot reverse, with nothing read from or written to their device
  but the answer. They are asked with a small banner. Everyone else is
  captured as before, keeping the identity cookie, and can opt out from the
  site's "Privacy choices".
- **Global Privacy Control** keeps nothing and is never asked: the visitor
  is counted cookieless, unless the project takes it as a no where they
  would be asked (`consent_privacy_signal: "refuse"`), which counts nothing.
- **A yes** keeps the visitor from then on, replay and the identity cookie
  included; **a no** stops capture, and removes what was kept.

`"required"` asks everyone; `"none"` asks no one, but still honours an
opt-out and Global Privacy Control; `false` leaves consent to the app.

**The banner**, `<plovent-consent>`, shows only where a visitor must be
asked: Accept and Reject side by side, of equal weight, and a link to the
privacy page. It is not a modal, works with the keyboard and screen readers,
follows the page's theme (its `color-scheme`, or `--plovent-consent-*`
variables) and `prefers-reduced-motion`. Its code, about 3 KB gzipped, loads
only when it shows. Options: `capture.consent.banner: { privacyUrl, position,
text }`, or `false` to place your own. Without `privacyUrl` its link goes to
the deployment's own notice; point it at the site's privacy page.

**Privacy choices**: anything carrying `data-plovent-consent-open` opens the
banner, where the visitor can change their answer, as the law asks it be as
easy to change as to give. In React:

```tsx
import { ConsentBanner, PrivacyChoices, PrivacyNotice } from "@plovent/vite/react";

<PrivacyChoices />                         // a button, "Privacy choices"
<ConsentBanner position="bottom-right" />  // to place the banner yourself
<PrivacyNotice notice={notice} />          // the deployment's notice, in your page
```

**The privacy notice** is written by the deployment from what the project
actually does ([API.md §5.46][api]): who runs the site and how to reach them, what
is collected, the two cookies and when they are set, cookieless counting,
how long data is kept, Cloudflare as processor, and erasure.
`virtual:plovent/privacy` gives `privacyNotice()`, to fetch it in a loader
as the page renders, `noticeHtml()` to render its sections into the page's
own markup, and `privacyUrl`, the deployment's page of it.

`privacyNotice()` throws where the notice cannot be had, and says why (a
token the deployment has no project for, a deployment it cannot reach): a
privacy page then fails its static build, or errors, rather than shipping
without its notice. `privacyNotice({ required: false })` answers null
instead, with a warning, for a page that shows its own fallback; `format`
asks for `"html"` or `"markdown"`. On the site's server it asks through
`server.binding` where one is named.

Who runs the site, and how to reach them, are the project's settings
`privacy_controller` and `privacy_contact` (`PATCH /v0/project/settings`),
or its entry's in the deployment's `PROJECTS`. Until they are set, the
notice says only `the site`, and a build that uploads warns of it, once,
as it ends: it never fails for it.

```ts
// src/routes/privacy.tsx
import { createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { PrivacyNotice } from "@plovent/vite/react";
import { privacyNotice } from "virtual:plovent/privacy";

const notice = createServerFn().handler(() => privacyNotice());

export const Route = createFileRoute("/privacy")({
	loader: () => notice(),
	component: () => <PrivacyNotice notice={Route.useLoaderData()} />,
});
```

The site's server reads the answer too (above). These defaults follow the
common reading of the EU's ePrivacy and data protection rules; they are not
legal advice.

## Source maps and chunk ids

The client's `build.sourcemap` is set to `"hidden"` when the app left it
unset. Set to `true` or `"hidden"`, the app's maps are uploaded and kept;
`false` or `"inline"` leaves nothing to upload, and the build says so.

Each client chunk with a map starts with this line, posthog-cli's snippet
with Plovent's globals (`<chunk id>` and `<release id>` JSON strings). Where a
chunk's dynamic imports have dependencies to preload, Vite writes its own
`const __vite__mapDeps=…` line after the plugins' banners, so the snippet is
then the second line; it runs the same, and the map stays right:

```js
!function(){try{var e="undefined"!=typeof window?window:"undefined"!=typeof global?global:"undefined"!=typeof globalThis?globalThis:"undefined"!=typeof self?self:{},n=(new e.Error).stack;n&&(e._ploventChunkIds=e._ploventChunkIds||{},e._ploventChunkIds[n]=<chunk id>)}catch(e){}}();
```

An entry chunk's also pins the release, first loaded chunk winning:

```js
!function(){try{var e="undefined"!=typeof window?window:"undefined"!=typeof global?global:"undefined"!=typeof globalThis?globalThis:"undefined"!=typeof self?self:{};e._ploventReleaseId=e._ploventReleaseId||<release id>;var n=(new e.Error).stack;n&&(e._ploventChunkIds=e._ploventChunkIds||{},e._ploventChunkIds[n]=<chunk id>)}catch(e){}}();
```

Each chunk then ends with `//# chunkId=<chunk id>`, and its map carries
`"chunk_id"`, as posthog-cli writes them, so a chunk injected here and one
injected by posthog-cli resolve alike.

- **The chunk id** is a UUIDv5 of the chunk's own bytes in posthog-cli's
  namespace, so an unchanged chunk keeps its id, and its symbol set is
  uploaded once: a second build of the same code uploads nothing.
- **Where it goes**: under Rolldown, Vite 8's bundler, as PostHog's Rollup
  plugin does it, a placeholder line is added as `postBanner`, after
  minification and with the map shifted by Rolldown, and swapped for the
  snippet; the line holds no mappings, so the map stays valid. Under Rollup,
  the snippet goes at the chunk's end, which moves no code.
- **A chunk without a map**, such as Vite's preload helper, gets nothing.
- **Entry chunks are renamed per release**, as they carry its id; other
  chunks keep their names, and the browser's cache, while their code does.

## The release

Its name is the git repository's (from `origin`'s URL, else the directory's),
its version the commit, unless options or variables say otherwise; a build
number is kept in the version as `version+build`. GitHub Actions' and
Vercel's variables are read as posthog-cli reads them; the repository
itself next; then Workers Builds' and Pages' commit variables. A remote's
credentials, query and fragment are never sent. The release is found again by
the SHA-512 of its name and version, its `hash_id`, as posthog-cli finds it,
so the plugin and the CLI land on the same release.

Symbol sets are not bound to it: each exception names its own release, so
an unchanged chunk is one set across releases.

## Modules

- `virtual:plovent/client` — `plovent`, the page's client, a promise in a
  browser and undefined elsewhere; and `release`. One client per page,
  however many bundles import it (`window.__plovent`). Imported into the
  client's entries for you in a build: a JavaScript entry, such as TanStack
  Start's client entry, gets the import at its end, and an HTML page a
  module script. Its extensions are found with `getExtension`, by the
  names `@plovent/browser` exports (`FeatureFlagsExtension` from `./flags`,
  `ErrorsExtension` from `./errors`), so a site that reads flags or
  captures an exception by hand has `@plovent/browser` as its own
  dependency.
- `virtual:plovent/release` — `release`, `{ name, version, commit, branch,
  id }` or null; `id` in the browser only. `import.meta.env.PLOVENT_RELEASE`
  is the version.
- `virtual:plovent/bootstrap` — `bootstrapScript(value)`: a script's text,
  safe to inline, that leaves what a server evaluated for the request in
  `window.__PLOVENT_BOOTSTRAP__`, where the client and the flags extension
  read it as they start. `value` is `{ distinctId, isIdentified?, response?,
  featureFlags? }`: the visitor the server evaluated for, and either
  `fetchFlags`'s answer (from `@plovent/browser/flags`) or flag values alone.
  The client takes the visitor on a first visit only, and the flags only while
  it is that visitor, so nothing flickers and a returning visitor is kept.

  `@plovent/worker` writes it for you (above); by hand:

  ```ts
  import { fetchFlags } from "@plovent/browser/flags";
  import { readIdentityCookie } from "@plovent/browser/cookie";
  import { bootstrapScript } from "virtual:plovent/bootstrap";

  // On the server, for the request's visitor: the identity cookie's.
  const distinctId = readIdentityCookie(request.headers.get("cookie"), projectToken)?.distinctId;
  const response = await fetchFlags({
    apiHost: `${host}/posthog`, // the deployment's origin, as the client's apiHost
    projectToken,
    distinctId,
  });
  const script = bootstrapScript({ distinctId, response });
  // …then put `<script>${script}</script>` in the page's head.
  ```

- `virtual:plovent/server` — the site's server's `@plovent/worker` options,
  from the build: `{ projectToken, host, release, bootstrap, serverTiming,
  binding, firstParty, consent, pageviews, links, servedPages, crawls }`, or null in the client and with
  `server: false`. The public token only: never the API token.
- `virtual:plovent/consent` — the banner, `<plovent-consent>`
  (`defineConsentElement`, `mountConsent`, `openConsent`), and `options`, the
  plugin's for it: for a page that places it itself. In a server, the options
  alone.
- `virtual:plovent/privacy` — `privacyNotice(format?)`, the deployment's
  notice for the project (`json` by default, `html` or `markdown`), on a
  server or in a browser; `noticeHtml(notice)`; and `privacyUrl`.
- `@plovent/vite/react` — `PloventProvider`, `useVariant`, `Experiment`,
  `getVariant` and `ploventContext`; `ConsentBanner`, `PrivacyChoices` and
  `PrivacyNotice`; above.
- `@plovent/vite/variants` — the same reads without React: `getVariant`,
  `variantOf`, `recordOf`, `exposeVariant`, and the types (`PloventFlags`,
  which `plovent types` fills in, `FlagKey`, `VariantOf`, `LiteralKey`).
- `@plovent/vite/snapshot` — `pageSnapshot` and `snapshotOf`, a request's
  view and snapshot for the site's own server, which `ploventRequest` and
  `@plovent/astro`'s middleware use.
- `@plovent/vite/lint` — the lint plugin, `literal-flag-key`.
- `@plovent/vite/tanstack-start` — `ploventRequest`, the request middleware
  above, which reads `virtual:plovent/server`.

Add `"@plovent/vite/client"` to tsconfig's `compilerOptions.types` for their
types.

## Weight

The client is `@plovent/browser`'s core, web context and event delivery.
Delivery is part of the client, about 6.4 KB of it gzipped, rather than a
file loaded on the first event: nothing a page may send waits for a download,
and what is left as a page is hidden has its sender, which a visit shorter
than that download, or one whose download failed, had not. Measured on a page
with one small script (this package's tests' page), with `capture: false`
against the default and no extensions: 28.5 KB gzipped more at page load
(82 KB raw), and nothing more on the first event (2026-11-12; loaded on the
first event it was 22.2 KB, then 7.1 KB). The plugin's own module is a few
hundred bytes of it.

The extensions add, gzipped, measured bundled and minified with esbuild: errors about
2 KB, flags about 6 KB and replay about 1 KB at page load, and autocapture,
heatmaps and dead clicks about 1 KB each, about 11 KB the six together, with
the client about 38 KB in all at page load (measured 2026-11-12). Replay's
entry, about 4 KB more, loads only where the project records sessions
(`@plovent/browser/on-demand`). The rest loads only when used:
errors' processing, the stack parsers with it, about 6 KB when the page is
next idle or on the first exception; replay's recorder, about 38 KB, once a
session is recorded, and each of its parts only where the recording uses it
(console logs about 3 KB, network capture about 6 KB, JSON-LD about 3 KB,
trigger groups about 3 KB), fflate's synchronous gzip, about 4 KB, when the
page is idle once recording has started; autocapture's capturing part, about
7 KB, once remote config lets it capture; dead clicks' detector, about 8 KB,
and heatmaps' collector, about 11 KB with the detector it marks dead clicks
with, only while each is on, about 15 KB the three, as they share their DOM
code and one detector. Tracing headers add about 1.2 KB and the identity
cookie about 1.4 KB at page load, about 41 KB in all with the other six. Turn
off what a site does not use. Consent handling adds about 4 KB to the core;
the banner, about 3 KB, loads only where a visitor is asked. The site's server
adds `@plovent/worker` to the Worker.

With `capture: "beacon"`, a page loads the beacon alone: about 970 bytes
gzipped with the project's token, 1.8 KB minified. The tests' page, its own script and Vite's module preload
included, is under 1.5 KB gzipped in all. With `capture: "server"`, nothing.

## Tests

`src/builds.test.ts` builds a TanStack Start site on Cloudflare's Vite plugin
and a plain Vite page with Vite's own CLI, in child processes, uploading to
Plovent's own API handlers served from the test process; then it runs each
snippet as a page would, and processes an exception from the built page
through Plovent's error tracking against what was uploaded. The release, the
upload's dedupe, a refused token, a build without a token, and an app's own
maps are covered too, as are the errors, flags, replay, autocapture, heatmaps
and dead clicks extensions in the client, with replay's recorder, and what
does autocapture's, heatmaps' and dead clicks' work, each in a chunk of its
own that nothing imports statically. The TanStack Start site runs
`ploventRequest`, and its built Worker is started in workerd (wrangler's
`unstable_startWorker`), deciding its flags from the test deployment's local
feed: a returning visitor's page comes with their flags in its head,
rendered from its view by `useVariant`, a loader's `getVariant` and an
`<Experiment>`, and is kept by its variants and served to the next visitor
with their own head and nothing of the first's, a visitor carrying only
analytics cookies too; a first visit's as it is with the defaults, and each
with its Ray ID. `src/react.test.ts` renders an experiment on the server
from a view and hydrates it in jsdom with no mismatch, a page kept for one
visitor and hydrated by the next included, and checks that the exposure is
the visitor's own decision, their head's; `src/flag-types.test.ts` type-checks a site
against `plovent types`' file. `src/seo.test.ts` reads pages' heads as
data and checks fixture outputs, each problem, the summary, `strict` and
`seo: false`; the builds check the plain page's head as it is written and a
TanStack Start site's prerendered page's as its prerender ends. The sites build against
`@plovent/browser`'s `dist/`, rebuilt first whenever its source is newer.

In the repository, this package, `@plovent/astro` and `@plovent/worker` run
from their source, but their types are their built declarations, as a site
that installs them gets: `pnpm build` before typechecking what depends on
them (`pnpm verify` does).

## Licence and docs

Apache-2.0. The docs are at [plovent.com/docs](https://plovent.com/docs).

[api]: https://github.com/plovent/plovent/blob/main/API.md
