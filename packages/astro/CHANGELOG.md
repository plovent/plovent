# @plovent/astro

## 0.4.1

- Pass the signed preview state through the bundled landing page examples.

## 0.4.0

- Sections renders forms saved in Pages. Pass preview to disable embedded submissions on signed previews.

## 0.3.1

- **Dependencies:** `@plovent/vite` 0.3.2 and `@plovent/worker` 0.3.1, for `@plovent/browser`
  0.2.2, whose ids count up within a millisecond. Nothing else changed.

## 0.3.0

- **The head check:** as the build ends (`astro:build:done`), each prerendered page in the
  client's output is read and `@plovent/vite`'s head check says what a search engine would
  trip on, a canonical held to the host of Astro's `site` where it is set; `noindex` is said
  in a production build alone. It warns and never fails the build unless
  `seo: { strict: true }`; `seo: false` turns it off. Pages with `prerender = false` are not
  seen.
- **Pages served and search crawls can be turned off:** `server: { servedPages: false }` and
  `server: { crawls: false }` reach the middleware and the Worker's entry through
  `@plovent/vite`. Both on unless set, as before.
- **Dependencies:** `@plovent/vite` and `@plovent/worker` 0.3.0.

## 0.2.1

- **Events past blockers:** through `@plovent/vite` 0.2.1, the client sends its events to
  `/_p/i/v1/b`, which EasyPrivacy does not block.
- **Dependencies:** `@plovent/vite` and `@plovent/worker` 0.2.1.

## 0.2.0

- **Campaign links on the site's own address:** `server: { links: true }`, or
  `links: { path, former }`, reaches the middleware through `@plovent/vite`, and
  `@plovent/worker` follows `/go/<key>` (or the path named). Off unless set.
- **Dependencies:** `@plovent/vite` and `@plovent/worker` 0.2.0.

## 0.1.1

- **Licence:** still Apache-2.0, now licensed by Principle Stash Inc., which the package names as its author and its `LICENSE` and `NOTICE` name as the licensor.
- **Dependencies:** `@plovent/vite` and `@plovent/worker` 0.1.1.

## 0.1.0

The first release.

- **The integration** (`astro add @plovent/astro`): `@plovent/vite`'s plugin in Astro's build,
  so source maps are uploaded and deleted and the release pinned; the client started from a
  page script in every page.
- **Middleware,** added ahead of the site's own, running `@plovent/worker` for every page
  rendered on demand: the visitor on the request's span, a returning visitor's flags in their
  page, and the Ray ID in `Server-Timing`.
- **Generative Slots:** `defineSlot` (`@plovent/astro/slots`), `Astro.locals.plovent.slot()`,
  which gives a slot experiment's variant's props where they fit the deployed slot, and
  `<Exposure slot>`, reporting `$slot` and `$slot_spec_hash`; the build's catalogue is the Vite
  plugin's. A slot's image props and `slotImage()` are `@plovent/vite/slots`' own, re-exported.
- **Slots on static pages:** `<Slot of={slot} props={…}>{(props) => …}</Slot>` renders a slot
  in its `<plovent-slot>` with its exposure, and, as the build prerenders a page, each live
  variant beside it (an island's serialised props with it) for the build to keep as fragments;
  `@plovent/astro/worker`, the site's Worker entry, serves such a page through
  `@plovent/worker`, which swaps in the visitor's variant, as Astro serves it without its
  middleware. A `<Slot>` within another's renders in the outer one's fragments as the code's
  own props alone.
- **Components** for what a site shows of consent: `ConsentBanner`, `PrivacyChoices` and
  `PrivacyNotice`.
- **Page views alone:** `capture: "beacon"` gives each page a page-view beacon of under a
  kilobyte in place of the client, prerendered pages among them, whose views the site's
  middleware records cookieless, or, for a static site, the deployment at the domain's `/_p`;
  `capture: "server"` puts no script in pages at all.
- **Variants on the server:** `Astro.locals.plovent.variant(key)` and `view()`, from the page's
  view, anyone's shown its variants, so `@plovent/worker` may keep the page for the next such
  visitor; `snapshot()`, the visitor's own, which makes the page theirs; each had only when a
  page asks. `<Exposure flag>` renders from the view and reports the visitor's own decision,
  their head's, in the browser where the page shows a variant.
  package too, so `pnpm exec plovent` runs in a site that has `@plovent/astro` alone.
