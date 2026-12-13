# @plovent/astro

Plovent's Astro integration, for Astro sites on Cloudflare. It adds
[`@plovent/vite`](https://www.npmjs.com/package/@plovent/vite)'s plugin to
Astro's build, so in a production build the client's source maps are uploaded
for error tracking and deleted, the release is worked out from git and pinned
in the client's entries, and Plovent's browser client starts in every page,
with error capture, feature flags, session replay, autocapture with rage
clicks, heatmaps, dead clicks, tracing headers and the identity cookie unless
they are turned off (`capture.errors`, `capture.flags`, `capture.replay`,
`capture.autocapture`, `capture.heatmaps`, `capture.deadClicks`,
`capture.tracing`, `capture.cookie`). The site's own server runs Plovent's
middleware (below). Replay's recorder loads only once a session is recorded,
and what does autocapture's, heatmaps' and dead clicks' work only once the
project turns each on; what each weighs is in the Vite plugin's README.
`capture.exposures` names a module of the site's whose destinations
(`@plovent/browser/exposures`' recipes for GA4, Tag Manager, Segment and the
rest, or the site's own hook) hear each experiment's variant the visitor is
shown, `<Exposure>`'s too, as the Vite plugin's README says.

```bash
pnpm astro add @plovent/astro
```

or by hand, `pnpm add @plovent/astro` and:

```js
// astro.config.mjs
import cloudflare from "@astrojs/cloudflare";
import plovent from "@plovent/astro";
import { defineConfig } from "astro/config";

export default defineConfig({ adapter: cloudflare(), integrations: [plovent()] });
```

It takes `@plovent/vite`'s options and variables (`PLOVENT_HOST`,
`PLOVENT_PROJECT_TOKEN`, `PLOVENT_API_TOKEN`, …); see its README.
`"@plovent/astro/client"` in tsconfig's `compilerOptions.types` gives the
virtual modules' types (`virtual:plovent/release`, …). Its peers are Astro
7.2 or later and `@astrojs/cloudflare` 14.2 or later. The deployment it
captures to runs on Cloudflare's Workers Paid plan; the site can be on any.

Issue `PLOVENT_API_TOKEN`, the build's, with `"expires_at": null`, on the
`build` template (`error_tracking:write`, `release:write` for the slot
catalogue and code references, `experiment:read`): tokens otherwise end after 90 days, and
nothing says so when this one does (the Vite plugin's README has why, and
how to revoke it). A site that sends a Content-Security-Policy adds the
deployment's origin to `connect-src`.

## Page views alone

For a site that wants its web analytics and no more, `plovent({ capture:
"beacon" })` gives each page a page-view beacon of about 1.2 KB gzipped in
place of the client, and the site's middleware records each view it reports,
cookieless, prerendered pages among them: Astro serves those from the
Worker's assets, without its middleware, but their beacons come to the
Worker. The middleware needs its way to the deployment: `server.binding` on
the deployment's own account, else the Worker's `PLOVENT_PROXY_SECRET`. A
static site, with no adapter, has the deployment record them instead, once
"Serve capture from your domain" on /start serves its domain's `/_p`. See the
Vite plugin's README, "Page views alone".

`capture: "server"` puts no script in pages at all, and counts only the pages
Astro renders on request (`export const prerender = false`, or `output:
"server"`): the build warns that a site with prerendered pages goes
uncounted.

## Where it differs from the Vite plugin alone

- **The client starts from a page script** (`injectScript("page", …)`),
  bundled with each page's own scripts, in `astro dev` too, where it starts
  opted out. `capture.inject: false` leaves it to you. With `capture:
  "beacon"`, the page script is the beacon; with `capture: "server"`, there
  is none.
- **Source maps**: Astro writes the client's `build.sourcemap` itself, so the
  integration reads what the site's own config asked for (`vite.build.
  sourcemap`), and turns hidden maps on when it asked for nothing.
- **Inlined scripts**: Astro inlines a small script into its page. Chunk ids
  go in after it does, so an inlined script gets none: it runs at the page's
  URL and positions, which no symbol set of its chunk would resolve. Its map
  is dropped.
- **Agents**: the middleware answers `Accept: text/markdown` with the page's
  Markdown, made from its own HTML (`server.markdown: false` to turn it
  off); `@plovent/astro/worker`, the Worker's entry, serves `<path>.md` and
  counts `llms.txt` (`@plovent/worker`'s `serveForAgents`). A prerendered
  page reaches neither unless wrangler's `assets.run_worker_first` names it.
  `llms.txt` is written as the build ends (`astro:build:done`) from
  `@astrojs/sitemap`'s sitemap, else the pages built where `site` is set,
  never over the site's own; `llmsTxt: false` leaves it out. It is cheap, and
  no answer-engine optimization: Ahrefs found 97% of valid ones never
  requested.
- **The head check** runs as the build ends (`astro:build:done`), over the
  prerendered pages Astro writes to the client's output (`dist/client/`
  with Cloudflare's adapter, static or not; `dist/` for a static site with
  none), not when
  Vite's build does, which is before Astro writes its pages. A canonical is
  held to the host of `site` where it is set. Pages with `prerender =
  false` are not seen. See the Vite plugin's README, "The head check":
  `seo: false` turns it off, `seo: { strict: true }` fails the build on it.
- **Server environments** (`ssr`, `prerender`) get the release
  (`virtual:plovent/release`) and the site's server's options
  (`virtual:plovent/server`), and none of the client.
- **Middleware:** the integration adds `@plovent/astro/middleware` ahead of
  the site's own (`order: "pre"`), so every page rendered on demand runs
  [`@plovent/worker`](https://www.npmjs.com/package/@plovent/worker): the
  visitor set on the request's span by random ids only, `user.id` (their
  anonymous id, never their distinct id) and `session.id`, which Cloudflare's
  Workers Issues and traces show; a returning visitor's flags written into
  their page's head, so it starts with them; and the Ray ID named in
  `Server-Timing`, which a session recording keeps. A prerendered page is left
  alone: it has no request. `server: false` adds no middleware, and so gives
  Cloudflare nothing of the visitor
  ([privacy](https://www.npmjs.com/package/@plovent/worker#privacy)). Turn on
  traces and Issues in the site's `wrangler.jsonc`
  (`observability.traces.enabled`, `observability.issues.enabled`, which needs
  wrangler 4.134.0 or later: an older one warns and drops it); see the Vite
  plugin's README. The flags are decided in the site's own server, never
  waited for, where it may read the project's local flags feed: through a
  service binding to the deployment's `Site` entrypoint, or with a token
  holding `feature_flag:read`, issued with `"expires_at": null`, in the
  `PLOVENT_FLAGS_TOKEN` secret. Otherwise they wait at most 150 ms, never for
  a project with no active flags, and not for a minute after the deployment
  failed to answer. Each page's `Server-Timing` says what Plovent's step did.
  On the deployment's own zone, the same account's `workers.dev` among them, a
  Worker's fetch of another gets Cloudflare's error 1042: give the site a
  service binding to the deployment's `Site` entrypoint and name it,
  `plovent({ server: { binding: "PLOVENT" } })`, or add
  `global_fetch_strictly_public` to its compatibility flags (the Vite plugin's
  README has both).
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

  A page that imports `@plovent/browser` itself needs it as a dependency of
  its own: `pnpm add @plovent/browser`.
- **Variants on the server:** the middleware gives a page rendered on demand
  its view as `Astro.locals.plovent` (typed by `@plovent/astro/client`): the
  experiments the page shows as decided for the request, each at the
  visitor's variant or its control, the same for anyone shown those
  variants and nothing of the visitor's. It is had the first time the page
  asks, so a page that reads no flag waits for nothing; a prerendered page
  has none, and every flag gives it no variant.

  ```astro
  ---
  import Exposure from "@plovent/astro/components/Exposure.astro";
  import Hero from "../components/Hero.tsx";

  export const prerender = false;
  const { variant } = await Astro.locals.plovent.variant("hero-test");
  // Anyone's shown its variants: `@plovent/worker` may keep it for the next such visitor.
  Astro.response.headers.set("cache-control", "public, s-maxage=300");
  ---
  {variant === "bold" ? <h1>Ship faster</h1> : <h1>Ship</h1>}
  <Exposure flag="hero-test" />
  <Hero client:load bootstrap={await Astro.locals.plovent.view()} />
  ```

  `variant(key)` gives `{ variant, payload }` as `@plovent/vite/react`'s
  `useVariant` does, from the view, and reports nothing; `view()` is the
  view itself, for a React island's `<PloventProvider bootstrap>` from
  `@plovent/vite/react`, whose `<Experiment>` reports its own; its props are
  the page's, so it hydrates with what the server rendered. A page rendered
  from these alone may be kept by `@plovent/worker` and served to the next
  visitor shown the same variants, their own head added (its README, "Kept
  by its variants"), where the page says a shared cache may keep it.
  `snapshot()` is the visitor's own, their id and every flag of theirs, for
  a flag that is no experiment's: a page that reads it is theirs, never
  kept for anyone else. `<Exposure flag>` renders from the view and reports
  the visitor's exposure in the browser once the page is shown, from their
  own decision, the snapshot in the page's head, where it decided the
  variant shown, with the feed that decided it, once a visitor, flag,
  variant and feed a day; never for a visitor shown the control's page who
  is in no arm, a bot shown the control, an automated browser or a preview.
  `plovent types` and the `literal-flag-key` lint are the Vite plugin's (its
  README). Its command, `plovent` (`plovent types`, `plovent brand`), is
  this package's too, so `pnpm exec plovent types` runs in a site that has
  `@plovent/astro` alone.
- **Generative Slots:** a slot is defined in a module of its own with
  `defineSlot` of `@plovent/astro/slots` (no component: the page renders
  it), and read with `Astro.locals.plovent.slot(slot, props)`, the code's
  own props the control's, which gives `{ props, state, flag, variant,
  specHash, exposed }` from the view: a slot experiment's variant's props
  over the code's where it fits the deployed slot, else the code's.
  `<Exposure slot={shown} />` reports it with `$slot` and `$slot_spec_hash`,
  and nothing for a variant that could not be shown. The build's catalogue,
  `dist/server/plovent/slots.json`, and its upload are the Vite plugin's
  (its README, "Generative Slots").

  ```astro
  ---
  import Exposure from "@plovent/astro/components/Exposure.astro";
  import { heading } from "../slots"; // defineSlot({ key: "heading", version: 1, schema })
  const shown = await Astro.locals.plovent.slot(heading, { title: "Sign up" });
  ---
  <h1>{shown.props.title}</h1>
  <Exposure slot={shown} />
  ```

- **A slot on a static page:** `<Slot>` renders a slot in its
  `<plovent-slot>` element with its exposure, its content a function of the
  props shown. On a page rendered on demand it renders the visitor's
  variant; on a prerendered page, the code's own props, and, as the build
  prerenders it, each live variant beside them, for the build to keep as the
  variant's fragment (an island's `<astro-island>` with the variant's props
  serialised on it), the Vite plugin's README says how. A `<Slot>` within
  another's content is rendered in the outer one's fragments as the code's
  own props alone, its variants taken out of them, and the Worker shows it
  as built wherever the outer one is swapped. Astro serves a
  prerendered page from the static assets without its middleware, so the
  site's Worker entry is `@plovent/astro/worker` (Astro's own, with
  `@plovent/worker` in front of the pages with slots), which swaps in the
  visitor's variant and writes its value into the page's head; a site with
  an entry of its own wraps its handler with `ploventFetch(handler)` from it.

  ```astro
  ---
  import Slot from "@plovent/astro/components/Slot.astro";
  import { heading } from "../slots";
  ---
  <Slot of={heading} props={{ title: "Sign up" }}>
    {(props) => <h1>{props.title}</h1>}
  </Slot>
  ```

  ```jsonc
  // wrangler.jsonc
  { "main": "@plovent/astro/worker" }
  ```

  Astro's CLI reads the site's `.env` and `.env.local` over the process's own
  environment, so a `PLOVENT_HOST` or `PLOVENT_API_TOKEN` a build machine
  sets is the one in those files where they name one.

## Consent and privacy

The integration handles consent as the Vite plugin does (`capture.consent`,
`"auto"` by default; see its README): a visitor whose country requires it is
counted cookieless and asked with `<plovent-consent>`, which loads only then;
everyone else is captured as before. Global Privacy Control keeps nothing
and is never asked: counted cookieless, unless the project takes it as a no
where consent is asked. Three components place what a site shows:

```astro
---
import ConsentBanner from "@plovent/astro/components/ConsentBanner.astro";
import PrivacyChoices from "@plovent/astro/components/PrivacyChoices.astro";
import PrivacyNotice from "@plovent/astro/components/PrivacyNotice.astro";
---

<PrivacyChoices>Privacy choices</PrivacyChoices>  <!-- in the footer -->
<ConsentBanner position="bottom-right" privacyUrl="/privacy" />
<PrivacyNotice />  <!-- on the privacy page -->
```

- `PrivacyChoices` is a button that opens the visitor's choices, as the law
  asks the choice be as easy to change as to give; any element carrying
  `data-plovent-consent-open` does the same.
- `ConsentBanner` places the banner and chooses its words; without it, the
  integration adds one where needed.
- `PrivacyNotice` renders the deployment's notice for the project, written
  from what it actually does, in the page's own markup: fetched as the page
  renders, or once at build time for a static page, and a link to the
  deployment's page of it where the deployment cannot be reached (nothing,
  with a warning, where it has no project with the site's token).
  `<PrivacyNotice required />` throws instead, saying why, so a privacy
  page fails its static build, or errors, rather than shipping without its
  notice: use it on the privacy page.
- Who runs the site, and how to reach them, are the project's settings
  `privacy_controller` and `privacy_contact` (`PATCH /v0/project/settings`),
  or its entry's in the deployment's `PROJECTS`; until they are set, the
  notice says only `the site`, and a build that uploads warns of it.

For a static site (no server), the browser asks the deployment whether a
visitor must be asked; on a server-rendered page the middleware tells it.
These defaults follow the common reading of the EU's ePrivacy and data
protection rules; they are not legal advice.

## Tests

`src/astro.test.ts` builds an Astro site on Cloudflare's adapter with Astro's
own CLI, in a child process, uploading to Plovent's own API handlers served
from the test process, and processes an exception from the built page
through Plovent's error tracking. It checks that what does autocapture's,
heatmaps' and dead clicks' work is in chunks nothing imports statically, and
starts the built Worker in workerd (wrangler's `unstable_startWorker`): a
returning visitor's page rendered on demand comes with their flags, a first
visit's as it is, each with its Ray ID. It uses `@plovent/vite`'s test
helpers.

## Licence and docs

Apache-2.0. The docs are at [plovent.com/docs](https://plovent.com/docs).
