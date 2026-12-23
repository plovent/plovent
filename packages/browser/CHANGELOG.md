# @plovent/browser

## 0.2.3

- Part of the coordinated site package release.

## 0.2.2

- **Ids in order:** the ids the client makes in one millisecond (events', sessions', windows')
  count up, as posthog-js's do, where each was random and two of one millisecond fell in either
  order. A cookieless event is ordered against an identify of the same millisecond by them, so a
  flag read just before `identify`, sent after it, stays with the visitor who read it.

## 0.2.1

- **Events past blockers:** the client sends its events to `/i/v1/b`, where it sent PostHog's
  `/i/v1/analytics/events`. EasyPrivacy, on by default in uBlock Origin, Brave and AdGuard, blocks
  any address holding `/analytics/event`, a site's own `/_p` included, so a visitor with one sent
  no event at all. A deployment from before answers 404 there, and the client then sends the same
  batch to PostHog's path at once and keeps to it for the page, so nothing is lost on either.
- **Beacon:** the beacon's script tag names `/_p/v.js` in the docs, where it named
  `/_p/beacon.js`, which EasyPrivacy blocks under any address. The deployment serves both; the
  script reports beside itself, so a tag naming either works.

## 0.2.0

- **Counting before an answer:** the client reads which way the project counts a visitor who
  has not answered, `consent.before_answer` in remote config and in the page's bootstrap. Where
  it is `hash`, a deployment's default from 2026-12-12 (as PostHog's cookieless mode counts
  everyone), a cookieless event names what the page reads of the device (screen, viewport, time
  zone, language, user agent) and the `/flags` request its time zone, as PostHog's do. Where it
  is `by_country`, or a deployment from before says nothing, they name none of it, as before.
  Nothing is stored on the device before a yes either way.

## 0.1.1

- **Licence:** still Apache-2.0, now licensed by Principle Stash Inc., which the package names as its author and its `LICENSE` and `NOTICE` name as the licensor.
- **Session replay:** rrweb's recorder 2.2.2, from 2.1.6, bundled as before.

## 0.1.0

The first release.

- **The client:** a port of PostHog's next browser client, `@posthog/browser`, speaking
  Capture V1, so only the events that did not land are sent again. Every event carries
  posthog-js's page, device and campaign context, but for the browser, system and device,
  which the deployment names from the user agent and the page's `$browser_hints`, so no page
  carries the detection (a Plovent deployment from 2026-11-11 on); a single-page app's navigation is a
  `$pageview`, and a page hidden for good sends `$pageleave`. An anonymous visitor makes no
  person until they are identified. `apiHost` is required: it sends nothing anywhere it was
  not told to. What sends the events is part of the client, attached as it starts, where
  `@posthog/browser` loads it on the first event (`analytics: { load }` chooses nothing): no
  event waits for a download, a visit shorter than one sends its events, and those held to hear
  whether consent is required go, cookieless and by keepalive, as a page is hidden before the
  deployment answers. About 6.4 KB gzipped of what a page loads first that it loaded a moment
  later, and none of the script's (`plovent-browser.min.js`), which carried it already.
- **Extensions, each its own entry, each loading what does the work only when it is needed:**
  error tracking (`./errors`), feature flags from `/flags` v3 with `fetchFlags` for a server
  rendering the page (`./flags`; a bootstrap its server marks `partial`, and one for a visitor
  in groups, has `/flags` asked behind it as the page starts, its answer laid over; and
  `reportFlagCall`, a read's `$feature_flag_called` properties of a flag's record, and
  `reportShown`, a page's report of the variant its server rendered, with the feed that decided
  it, counted with the reads' own reports: each exposure once a visitor, flag, value and feed
  version a day), and `flags`
  from `./on-demand`, whose requests and refresh
  load only once a page must ask, for a site whose server writes every visitor's flags,
  session replay with rrweb's recorder (`./replay`),
  autocapture with rage clicks (`./autocapture`), heatmaps (`./heatmaps`), dead clicks
  (`./dead-clicks`), tracing headers for the site's own server (`./tracing`) and the identity
  cookie (`./cookie`).
- **Consent:** cookieless counting until a visitor says yes, asked only where the law asks,
  with `<plovent-consent>` (`./consent`), and the deployment's privacy notice (`./privacy`).
  Every tab open at a yes goes on as the same visitor, the answer kept in a cookie or in the
  device's storage. A visitor's own no is counted no more: nothing is sent, not even cookieless
  (what was captured under a yes still goes), and a yes after it on the same page starts a new
  visitor, not the one the page's bootstrap named; Global Privacy Control keeps nothing and asks
  nothing, but is counted cookieless, unless the project takes it as a no where consent is
  asked (`consent_privacy_signal`), where nothing is sent. Before a yes where one is asked, an event names nothing
  the page reads of the device (no screen, viewport or time zone), and the beacon reads none
  for anyone and sends nothing for a no.
- **Its classes' private members are shortened in the build** (`scripts/private-names.mjs`):
  a site's bundler shortens variables but never properties, and they were a sixth of the
  client. Only a `private` or `protected` `_name` that no string, test or bundled dependency
  also names, alike across every file the build writes; `pnpm test:mangled` runs the tests
  with them shortened.
- **One script for a `<script>` tag,** `dist/plovent-browser.min.js`, which sets
  `window.plovent` and loads each extension's module from beside itself as a page installs it.
  The client waits two seconds for those modules and no longer: past that it goes on, its page
  view sent at once, and an extension joins when its module arrives.
- **A page view's properties from its request** (`./page-view`, `pageViewProperties`), named
  as the web context names them, for a server that records page views itself. The browser,
  system and device are named from no more of the request's user agent than a page sends, its
  first 1,000 characters, so a header of any length costs the server nothing.
- **A page-view beacon** (`./beacon`, `pageviewBeacon`), about 1.2 KB gzipped: a page's views, and
  nothing else, reported to the site's own server, single-page navigations and the back-forward
  cache included; or, with the project's `token`, to the deployment, for a site with no server
  of its own. Each names its page, referrer and title, and nothing read of the device. The site's own events go the same way,
  cookieless: `capture(name, properties)` (the tag's `window.plovent.capture`, with a stub for
  calls made before it loads), or a click on an element carrying `data-plovent-event` and its
  `data-plovent-prop-*`; a name or property starting with `$` is the deployment's. Each send
  that fails, or that the server could not take, goes once more under the same id, which the
  deployment counts once. Its own script tag,
  `dist/plovent-beacon.min.js` (`<script defer src="/_p/beacon.js" data-token="phc_…">`), and
  that script as text for a server to serve (`./beacon-script`); `readBeacon` and `oneSite` in
  `./page-view`, for the server that records its views.
- **Replay on demand** (`./on-demand`, `sessionReplay`): its entry loaded only where the
  project records sessions, about 1 KB at page load in its place.
- **A router's tagged visit landed off its pages** (API.md §5.62): a flag record whose reason is
  `url_expanded` is reported once a visitor, flag and day as its `$feature_flag_called`, whichever
  answer brought it, for the router's match report; no result counts it.
- **A bandit's contextual policy** (API.md §5.59's contextual): a flag record's
  `metadata.policy` is reported with its `$feature_flag_called` as `$feature_flag_policy_version`,
  `$feature_flag_allocation`, `$feature_flag_propensity` and `$feature_flag_context` (nine
  digits), what the policy's training and its doubly robust reads take.
- **A bandit's weights version** (API.md §5.59): a flag record's `metadata.weights_version` is
  reported with its `$feature_flag_called` as `$feature_flag_weights_version`, which the
  bandit's results read before the id's own time: a visitor carried from a cookieless visit is
  split by their visit's version after their yes, whatever their new id says.
- **Experiment exposures to the site's other tools** (`./exposures`, `exposures()`): each
  experiment's variant the visitor is shown, read in the browser or rendered by the page's
  server, handed to the site's own `onExposure(experiment, variant, exposure)` hook and to opt-in
  recipes, each its own entry (`./exposures/gtm`, `./exposures/ga4`, `./exposures/segment`,
  `./exposures/statsig`, `./exposures/amplitude`, `./exposures/heap`, `./exposures/adobe`):
  once a visitor and variant, only exposures Plovent counts, and before a yes where consent
  is asked held in memory until the yes (`consent: "any"` to hear them at once). `load`
  imports the destinations at the first exposure. About 1.1 KB gzipped, each recipe about
  0.3 KB; nothing in the client or the flags.
- **Experiment arms on every event and recording** (a Plovent deployment from 2026-11-14 on):
  `$feature_variants`, each flag an experiment split the visitor in at its variant's key (a
  slot's object value too; no holdout, rollout miss or plain flag), on every event and every
  recording batch, which the deployment files heatmap points and recordings under; and the
  recorder keeps a session its sample rate left out where the visitor is in an arm remote
  config's `experimentArms` says is short of its day's recordings, decided as a page starts.
