# @plovent/worker

## 0.4.0

- Form submissions support a custom confirmation message. The built-in page looks it up by form ID and can be refreshed safely.

## 0.3.1

- **Dependencies:** `@plovent/browser` 0.2.2, whose ids count up within a millisecond. Nothing
  else changed.

## 0.3.0

- **What search crawlers got:** each `GET` or `HEAD` by a search engine's crawler (Cloudflare's
  verified `Search Engine Crawler` or `Search Engine Optimization` bot, else a user agent naming
  one, such as Googlebot or bingbot) is counted at the deployment beside the pages served, with
  its status, a redirect's target (its path on the host, else its host), and of an HTML page
  whether it said noindex and where its canonical points, read by `HTMLRewriter` as the head
  streams past, the page neither held nor slowed. Counted once, by `serveForAgents` where the
  fetch handler is wrapped, else by `handle`.
- **Pages not found:** a person's navigation answered 404 or 410 is counted with where the link
  to it was: the referring page's path on the site, else the other site's host. Nothing of the
  person is sent.
- **`crawls: false`** counts neither; on wherever `servedPages` is. Needs a deployment that takes
  the `crawl` and `missing` counts: an older one refuses them, and the Worker drops the refusal.
- **IndexNow's key file:** where the project sets `indexnow`, `GET` and `HEAD /<key>.txt` are
  answered with its IndexNow key as plain text, from the local flags feed (read for it where
  `localFlags` is off too, and waited for up to two seconds on a cold isolate, on that path
  alone), in `handle` and `serveForAgents` alike, so search engines can check the deployment's
  posts of the site's changed pages. Any other path, and the path while IndexNow is off, is the
  site's own. Needs a deployment whose feed carries the key; an older one carries none, and
  nothing changes.

## 0.2.1

- **Events past blockers:** bundles `@plovent/browser` 0.2.1, whose client sends its events to
  `/_p/i/v1/b`, a path no default blocker list holds; the Worker already passes anything under
  `/_p` on to the deployment. Needs a deployment that answers `/posthog/i/v1/b`, or the client
  falls back to PostHog's path for the page.
- **Dependencies:** `@plovent/browser` 0.2.1.

## 0.2.0

- **Campaign links on the site's own address:** `links: true` follows `/go/<key>`, or
  `links: { path, former }` under a path of the site's own, with every path it answered under
  before still followed. The deployment says where a link lands and counts its click; a key
  that is no link's is the site's own page, and a deployment that cannot be reached sends the
  visitor to the front page. A visitor's own post to `/_p/link` is refused, as one to
  `/_p/served` is. Off unless set. Needs a deployment that answers `/posthog/link`.
- **Counting before an answer:** the Worker counts a cookieless first page as the local flags
  feed's rule says the project does (`before_answer`): by the daily hash of the whole address
  for every country where it is `hash`, a deployment's default from 2026-12-12, with no count
  cookie made; by country, as before, where it is `by_country` or a feed from a deployment
  before the setting says nothing. The page's bootstrap says which beside `consent.count`
  (`consent.before_answer`), and `VisitorConsent` carries it as `beforeAnswer`. Update this
  package before a deployment that counts by the hash: 0.1.1 and earlier count by country
  whatever the project says.
- **Dependencies:** `@plovent/browser` 0.2.0.

## 0.1.1

- **Licence:** still Apache-2.0, now licensed by Principle Stash Inc., which the package names as its author and its `LICENSE` and `NOTICE` name as the licensor.
- **Dependencies:** re2js 2.10.0 and tldts 7.6.3, from 2.9.1 and 7.4.13; `@plovent/browser` 0.1.1.

## 0.1.0

The first release.

- **`handle`, around each request of a site's own Worker:** the visitor set on the request's
  span by random ids only, `user.id` and `session.id`, for Cloudflare's traces and Workers
  Issues; a returning visitor's flags written into their page's head; and the request's Ray
  ID named in `Server-Timing`, which a session recording keeps. It never fails a request.
- **Flags decided in the Worker** from the project's local flags feed, through a service
  binding to the deployment's `Site` entrypoint or with a `feature_flag:read` token, so a page
  never waits on the deployment; else asked of `/flags` for at most 150 ms. A flag that needs
  the stored person, a cohort or a stored group is left to the browser, and the page says so
  (`partial`), so its browser asks `/flags` behind what was decided. A feed that could not be
  had again for five minutes decides no more pages until it is, so a flag rolled back
  meanwhile is not served from it.
- **A page written for one visitor says it is theirs:** where their flags, or what their
  country asks of consent, may be written into a page, it goes out `Cache-Control: private`,
  without a CDN's own caching headers and with a weak `ETag`, so no shared cache in front of
  the Worker gives it to the next visitor. `bootstrap: { cache: "keep" }` leaves the headers
  as the site set them.
- **A first visit decided at the edge** (`bootstrap.firstVisit`, on by default where consent is
  handled here; with `consent: false` only when `true`, and never with `pageviews`): a visitor
  with no identity cookie, where they may be kept on their device (a yes, or no need to ask by
  their country; never a no, Global Privacy Control or a bot), is given an id here, a UUIDv7,
  their page written with it and its flags, and the identity cookie set with it on that
  response, so their first page shows the variant every page after it does. The browser
  library takes the same visitor up, and its identity cookie replaces the server's copy on the
  page's host. A first visit that must be asked first is given no id: their page is decided
  for their visit's daily hash, as their browser's `/flags` decides it, from the project's own
  salts of the days, which the feed carries through the `Site` entrypoint or with a
  `feature_flag:read` token alike, each derived from the deployment's daily salt for the
  project alone, never the daily salt itself, so a `visit_days` experiment shows its variant
  on the first page; strict countries are held in every control.
- **A page renders with its variants, and is kept by them:** flags decided from the local feed
  are decided before the handler is called, and `handle` gives it them (`PageContext`: the
  experiments shown other than their control, their vector, the page's view, anyone's shown its
  variants, every running experiment at its variant or control, and the visitor's own snapshot,
  its head's, which names the feed that decided it, `feedVersion`). A page showing a variant
  that the handler lets a shared cache keep, rendered from its variants or view alone (never
  where the handler read the visitor's own snapshot, before returning or as it streamed), under
  no nonce, for a request carrying no credentials and no cookie of the site's own (Plovent's,
  Cloudflare's and the well-known analytics and ad cookies, `ANALYTICS_COOKIES`, are not;
  `bootstrap.variantCacheCookies` passes over more, or names the only ones the handler reads),
  is kept in the location's cache under its variants, its view's digest (`viewDigest`, so a
  flag edit changing what it could render is a page of its own at once, and another flag's
  edit leaves it kept) and deploy (the release,
  its commit and the build's own id, `buildId`), its query without the ad click ids, and served
  to the next such visitor shown the same without the handler, their own head and cookie added
  on the way out; the control's page is the handler's, as it was. Past 16 pages besides the control's a route could make, none is kept,
  said once in words (`bootstrap.variantCache`).
- **`$request.*` read of the page's own request** for the flags decided here, with
  `returning` said (the identity cookie named them, or a first visit's), and sent to `/flags`
  as `page` and `person_properties` where it is asked; never a cache's key. `disableGeoip`
  reads no place, as `/flags` reads none for a browser asking with `geoip_disable`.
- **Routers** (API.md §5.62): a router a route decided for is in the page's variants and its
  view (`router: true`), its holdout's control too, and its slot is its (`slotSwaps` swaps a
  router's variant first), the slot's experiment showing that visitor its control; a router no
  route decided for is out of both. The ad's own ids (`plv_*`) are read of the page as
  `$request.ad_group` and its kin; only the variants, never what was read of the request, key
  a kept page. `pagePath` and `routeMatches` are `@plovent/flags`', re-exported.
- **Generative Slots** (`slots`, `@plovent/vite`'s `plovent/slots.js`): a slot experiment whose
  slot the build's route map puts on other routes is left out of a page's view and variant
  vector, and of the pages its route is counted to make; a prerendered page with slots is had
  from the static assets (`ASSETS`) and shown the visitor's variant of each by the fragment the
  build rendered for its spec hash, swapped into its `<plovent-slot>`, with the same value in
  the head's `slots`; a variant with no fragment shows the control, writes nothing, and says
  `slot_fragment_missing` in `Server-Timing`. Routes are read below the site's base path
  (`slots.base`), TanStack Start's route ids as the paths they render (a pathless layout's
  `_auth`, a group's `(app)` and an un-nested `posts_` read, `{$id}`, `{-$lang}` and
  `file-{$id}.json` too), a route that is no index route as its subtree (a layout's), and one not
  read as every page; a slot within another that is swapped is swapped nowhere and written
  nowhere in the head (`slot_nested`), as the fragment around it renders it as built; a slot
  whose fragments the build left out of a page has its experiment left out of that page.
- **A slot's images**: served from the site at `/_p/a/<sha256>.<ext>`, had once a
  location from the deployment (`GET /v0/slots/assets/{id}`), checked against their name and
  kept a year, immutable; and a slot defined with `lcp` given a `<link rel="preload"
  as="image" fetchpriority="high">` of its variant's image in the head. `@plovent/worker/slot-images`
  is the pure part: `slotImage`, `slotImagePreload`, `slotImagePreloads`, `SLOT_IMAGE`.
- **Preview links** (`?__plovent_preview=<token>`, API.md §5.46): a link's token, checked
  with the project's preview key from the local feed, shows its flag's variant over the
  visitor's own (in `variants` and the bootstrap's `preview`, its reason `preview`, a draft
  experiment's too), kept across the site's pages by an hour's `plovent_preview` cookie, which
  opening the link sets before a 303 to the page without its token, so the token stays out of
  the address bar, history, referrers and `$current_url` (once only: no loop without
  cookies); the
  page is never the variant cache's, is `private, no-store` and `X-Robots-Tag: noindex`, and
  shows a small bar to hide or exit (`?__plovent_preview=exit`). A forged or lapsed token is
  ignored, and `Server-Timing` says why.
- **The props editor's frame** (API.md §5.67): an editor's session (a `pe1.` token the API
  makes for a person signed in to the app) is kept in a partitioned `plovent_edit` cookie of
  the app's frame alone; its page shows the slot's variant as a preview's, lets the app's
  origin alone frame it (`frame-ancestors`, the rest of the page's policy kept,
  `X-Frame-Options` dropped), and loads `/_p/editor.js` under the page's nonce, served to the
  session alone: outlines of the page's `<plovent-slot>` elements in a closed shadow root, and
  which one is clicked told to the app's origin alone. It changes nothing of the page and reads
  no cookie or storage.
- **A bot is never shown a variant:** a page whose request says for certain it is a bot's (a
  user agent naming a crawler, an AI agent's fetcher, an automated browser or an HTTP library,
  or Cloudflare's verified bot) has every experiment's control decided from the feed
  (`bot_control`), and never asks `/flags`, whose answer to its browser is the same. Releases
  decide for it as for anyone.
- **Consent read as the browser library keeps it:** the visitor's answer, Global Privacy
  Control as a no, and whether they must be asked, by their country and the project's rule.
- **Page views without the browser library** (`pageviews`): each a cookieless `$pageview`
  recorded by the site's own server and sent to the deployment as first-party capture goes, as
  the page's own beacon of about 1.2 KB reports it (`"beacon"`), only from a page of the site
  (its `Origin`) and named `$lib: "plovent-beacon"`, or as each page is served, with no script at
  all (`"requests"`), which answers a beacon's view and drops it rather than pass it on to be
  counted again. Either way the beacon's own events (`capture`, a click's `data-plovent-event`)
  are recorded under their names, their properties beside the page's, the beacon's id their
  uuid. A visitor who said no (the consent cookie) is never recorded, whoever handles consent;
  Global Privacy Control is recorded cookieless, as anyone is, unless the project takes it as a
  no where the visitor would be asked (`consent_privacy_signal`, its rule as kept).
- **Capture from the site's own address** (`firstParty`, `proxyCapture`): served at `/_p` and
  passed on to the deployment through the service binding, or over the internet with a proxy
  secret, with each visitor's address and place. The site's cookies and its own `Authorization`
  stay at the site; a batch's project token, which PostHog's Capture V1 carries in
  `Authorization` alone (`/_p/i/v1/…`), goes on with it, so `@plovent/browser`'s events are
  taken there as they are sent directly. A page served (`/_p/served`) is never passed on, 403:
  that count is this Worker's own to send.
- **Pages served, for everyone** (`servedPages`, on unless `false`): each page served counted
  at the deployment as a plain number by page, day and country, a visitor who said no among
  them, with nothing of them kept, so that the analytics' gap is seen.
- **Forms** (`/_p/f/<form>`, API.md §5.65): a plain HTML form posted to the site's own
  address, its honeypot and Turnstile token checked here and handed to the deployment; a
  `_next` or redirect written in any script sent on percent-encoded. A visitor's `/_p/form` is
  never passed on, 403.
- **What this Worker says in its own name is signed** over the internet: a page served and a
  form's submission go with `x-plovent-site-signature`, an HMAC of the path and body under a
  key the proxy secret derives, which the deployment asks of both, so a generic proxy holding
  the same secret can't pass a visitor's own count or verdict on as the site's. A visitor's
  signature header is never passed on with their capture.
