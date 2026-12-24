# @plovent/vite

## 0.4.1

- Pass the signed preview state through the bundled landing page examples.

## 0.4.0

- LandingSections renders forms saved in Pages. Pass preview to disable embedded submissions on signed previews.

## 0.3.2

- **Dependencies:** `@plovent/browser` 0.2.2, whose ids count up within a millisecond, so a
  cookieless flag read just before `identify` stays with the visitor who read it; and
  `@plovent/worker` 0.3.1. Nothing else changed.

## 0.3.1

- **Dependencies:** the release and source map uploads are `@plovent/cli` 0.1.0's, a new
  dependency; what a build uploads, and how, is unchanged. `@plovent/browser` 0.2.1 and
  `@plovent/worker` 0.3.0, as before.

## 0.3.0

- **The head check:** once a build has written its pages (TanStack Start's prerendered pages as
  its prerender ends), each `.html` in the client's output is read, and one block says each
  page with no title or an empty one, no meta description, no canonical or one to another
  host, `noindex` in a production build, no `<h1>` or more than one, JSON-LD that does not
  parse, or a title another page has, each kind counted with its first five pages. It warns
  and never fails the build unless `seo: { strict: true }`; `seo: false` turns it off. Pages
  rendered on each request are not seen.
- **Pages served and search crawls can be turned off:** `server: { servedPages: false }` and
  `server: { crawls: false }` are passed to `@plovent/worker`, which counts no page served, or no
  crawl and page not found. Both on unless set, as before.
- **Dependencies:** `@plovent/browser` 0.2.1 and `@plovent/worker` 0.3.0.

## 0.2.1

- **Events past blockers:** the client of `@plovent/browser` 0.2.1 sends its events to
  `/_p/i/v1/b`, which EasyPrivacy does not block.
- **Dependencies:** `@plovent/browser` and `@plovent/worker` 0.2.1.

## 0.2.0

- **Campaign links on the site's own address:** `server: { links: true }`, or
  `links: { path, former }`, passed to `@plovent/worker`, which follows `/go/<key>` (or the
  path named) to where the deployment says the link lands. Off unless set.
- **Dependencies:** `@plovent/browser` and `@plovent/worker` 0.2.0.

## 0.1.1

- **Licence:** still Apache-2.0, now licensed by Principle Stash Inc., which the package names as its author and its `LICENSE` and `NOTICE` name as the licensor.
- **Dependencies:** `@plovent/browser` and `@plovent/worker` 0.1.1.

## 0.1.0

The first release.

- **The plugin, for TanStack Start and any other Vite site:** in a production build, the
  client's source maps uploaded to the deployment for error tracking and deleted, so they are
  never served; a chunk id in each chunk, as posthog-cli writes them; the release worked out
  from git and pinned in the entry chunks; and `@plovent/browser` started in every page, with
  errors, flags, replay, autocapture, heatmaps, dead clicks, tracing headers and the identity
  cookie unless turned off; tracing headers, which only the site's own server reads, are left
  out of a site with none (`server: false`). It runs on every Node that Vite 8 does: the maps
  go compressed with zstd where Node has it (22.15 and later), and as they are where it has
  not, which the build says.
- **The site's server:** `virtual:plovent/server` gives `@plovent/worker` its options from the
  build, and `@plovent/vite/tanstack-start`'s `ploventRequest` runs it as TanStack Start's
  request middleware, on 1.168 and on 1.169 and later alike (1.169 no longer exports
  `transferResponseBodyOwnership`, which the middleware calls only where there is one).
- **Consent and privacy,** handled by default: the banner only where a visitor must be asked,
  and `ConsentBanner`, `PrivacyChoices` and `PrivacyNotice` for React (`@plovent/vite/react`).
- **Page views alone:** `capture: "beacon"` (a page-view beacon of about 1.2 KB, a
  single-page app's own navigations included) and `capture: "server"` (no script at all), each
  view recorded cookieless by the site's own server, with no browser library in the page; or, for
  a static site with `capture: "beacon"`, by the deployment at the domain's `/_p`, for the
  project the beacon names. `capture` from `virtual:plovent/client` sends an event of the
  site's own in every mode: through the client, or with `capture: "beacon"`, the beacon.
- **Replay's entry loads only where the project records sessions** (`@plovent/browser/on-demand`):
  about 4 KB gzipped less at page load for a project that records none.
- **The brand pack** (`plovent brand extract`, `check` and `push`): the site's design tokens read
  from its stylesheets' `@theme` and `:root` as DTCG 2025.10 into `plovent/brand.json`, the pack
  checked as the deployment checks it, and uploaded to `PUT /v0/brand`; the `capturing-brand`
  skill ships beside the others.
- **Generative Slots' catalogue** (`defineSlot`, `@plovent/vite/react` and `@plovent/vite/slots`):
  a slot renders the code's props or a slot experiment's variant of them, from the page's view,
  only where the variant is the deployed slot's and passes its Standard Schema (Zod 4.2+,
  Valibot's `toStandardJsonSchema`, ArkType), its exposure carrying `$slot` and
  `$slot_spec_hash`; a production build writes `plovent/slots.json` (schemas, hashes, locked
  props, routes) under the server's output and sends it to `POST /v0/slots/catalogue`, failing
  in the deployment's words where it would strand live variants (`slots: { force }` overrides).
- **A router's slot** (API.md §5.62): `resolveSlot` shows a slot from the router that decided
  it first (a view's `router`, a record's reason `router`), and from a slot experiment's
  control a router decided for (`routed`) last, warning of none of them.
- **Generative Slots on prerendered pages and the route map:** a slot renders in
  `<plovent-slot data-slot data-spec>` (`display: contents`); a build asks the deployment for
  its live slot variants, TanStack Start's prerender (and Astro's) renders each beside the slot
  in a template, and the build takes them out into `plovent/slots.js` beside the Worker, with
  the catalogue's route map, and runs the Worker first for those pages
  (`assets.run_worker_first`, `assets.binding`). The browser renders a slot of a page whose view
  names none of its experiments from what the head says the Worker swapped in
  (`__PLOVENT_BOOTSTRAP__.slots`), and reports that exposure. A slot's fragments on a page are
  kept whole or not at all, the control's with every variant's (else its experiment is shown
  there to no arm); a fragment holds no template of a slot within it; a page left holding one,
  or a prerender that never let them be taken out, fails the build. A layout's route is written
  for the Worker as the routes the build's module graph puts within it, and the site's base path
  goes with them. The variants a prerender renders are held while each of its pages streams and
  cleared once the last is read.
- **A slot's images**: an image prop's schema marked with `SLOT_IMAGE` (Zod's `.meta()`,
  Valibot's `v.metadata()`), its id held to `SLOT_IMAGE_ID`; `slotImage()` and `<SlotImage>`
  (`@plovent/vite/react`) write its `<img>` with width and height, and with `widths` a `srcset`
  of Cloudflare Images' sizes; `defineSlot({ lcp })` puts the slot in the catalogue and the
  Worker's slot data, whose variant's image the Worker preloads.
- **Experiment exposures to the site's other tools** (`capture.exposures`): a module of the
  site's whose default export is `@plovent/browser/exposures`' destinations (its recipes for
  Tag Manager, GA4, Segment, Statsig, Amplitude, Heap and Adobe, or the site's own hook),
  imported at the visitor's first exposure, so a variant `<Experiment>`, a slot or Astro's
  `<Exposure>` rendered on the server reaches them as one read in the browser does.
- **Flags and experiments in React, from the page's view** (`@plovent/vite/react`):
  `PloventProvider`, `useVariant`, `<Experiment>` and loaders' `getVariant` read the variant the
  server rendered with, the same on the server and in the browser, so nothing flickers and
  nothing mismatches; `ploventRequest` hands the render the page's view, the experiments it shows
  at the visitor's variant or their control, anyone's shown those variants and nothing of the
  visitor's, and `ploventContext` puts it in the router's context, so `@plovent/worker` keeps
  the page and serves it to the next visitor shown the same, who hydrates with the same; at a
  navigation in the browser, a visitor in no arm of an experiment is shown the control the server
  showed them (the view's `control: true`), not the page's default. A flag
  that is no experiment's renders on the server only where named (`ploventContext`'s `flags`),
  read from the visitor's snapshot, which makes the page theirs. `<Experiment>` reports the
  visitor's own decision, their head's, with the feed that decided it
  (`$feature_flag_feed_version`), once its branch is shown (or seen, `visible`), whichever branch
  shows the variant it decided, the fallback for one with no branch of its own, counted with the
  browser's own reads once a visitor, flag, value and feed version a day; never where the view
  has no value, for a visitor shown the control's page in no arm, a bot, an automated browser, a
  prerendered page until it is shown, or a preview. `plovent types` writes the project's flags and variants as types, and
  `@plovent/vite/lint`'s `literal-flag-key` refuses a key that is not a literal.
