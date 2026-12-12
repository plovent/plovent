# @plovent/browser

Plovent's browser client. It speaks PostHog's Capture V1
(`POST /i/v1/analytics/events`), which answers for every event, so only the
events that did not land are sent again.

It is a port of PostHog's next browser client, `@posthog/browser`
(posthog-js `packages/browser-next`, MIT), which is private and unreleased.
The port adds what a website needs and `@posthog/browser` leaves out, taken
from posthog-js:

- every event carries posthog-js's page, device and browser context
  (`$current_url`, `$host`, `$pathname`, `$screen_*`, `$viewport_*`,
  `$timezone`, `$browser_language`, …), the tab's referrer, search keyword and
  campaign parameters, and the session's `$session_entry_*`. The browser,
  system and device (`$browser`, `$os`, `$device_type` and the rest) are left
  to the deployment, which names them from `$raw_user_agent` and the few
  hints only the page knows (`$browser_hints`: `navigator.vendor`, Brave, and
  an Android tablet's touch points), so no page carries the 5 KB of detection;
- a `$pageview` carries its `title` and the previous page's `$prev_pageview_*`,
  and a single-page app's navigation is a `$pageview`
  (`capturePageview: 'history_change'`, the default);
- `$pageleave` when the page is hidden for good, with the last page's
  duration and scroll;
- posthog-js's person profiles: an anonymous visitor's events create no
  person until they are identified or join a group
  (`personProfiles: 'identified_only'`, the default).

```ts
import { createPostHog } from "@plovent/browser";

const posthog = await createPostHog({
	projectToken: "phc_…",
	apiHost: "https://ingest.example.com/posthog", // your plovent deployment, PostHog's protocol
});
posthog.capture("signed_up", { plan: "pro" });
await posthog.identify("user-42", { email: "person@example.com" });
```

Or, without a bundler:

```html
<script src="plovent-browser.min.js"></script>
<script>
	plovent
		.createPostHog({ projectToken: "phc_…", apiHost: "https://ingest.example.com/posthog" })
		.then((posthog) => (window.posthog = posthog));
</script>
```

`pnpm add @plovent/browser` adds it; it depends on no other Plovent
package. A site on `@plovent/vite` or `@plovent/astro` has it already,
through them. The script and the modules it loads are `dist/plovent-*.min.*`,
on npm's CDNs too, pinned to a version:
`https://cdn.jsdelivr.net/npm/@plovent/browser@0.1.0/dist/plovent-browser.min.js`.
A CDN is a third party, which sees each visitor's address and which the
deployment's privacy notice does not name; the same files served from the
site itself keep it out.

For page views and a few events of the site's own, the beacon has a tag of
its own, `plovent-beacon.min.js` (about 1.2 KB gzipped), which a
deployment serves as `/posthog/beacon.js`, and so a site's domain as
`/_p/beacon.js` where its capture is served there. It reports each view
beside itself, to `/_p/v`, for the project its tag names:

```html
<script defer src="/_p/beacon.js" data-token="phc_…"></script>
```

An event of the site's own goes by a click on an element that names it, with
no script of the site's, or by `plovent.capture`; a call made before the
deferred tag runs is kept by a stub in the page ahead of it:

```html
<script>window.plovent=window.plovent||{q:[],capture:function(){this.q.push(arguments)}}</script>
<script defer src="/_p/beacon.js" data-token="phc_…"></script>

<button data-plovent-event="signup" data-plovent-prop-plan="pro">Start</button>
<script>plovent.capture("newsletter_joined", { list: "weekly" });</script>
```

Each is counted as the beacon's views are, cookieless: no identify, no
flags, and no visitor past the day. Where the deployment counts the
visitor by the count cookie ([API.md §5.46][api]: where the project counts
by country, in the UK, Italy, Spain and the Netherlands unless it says), its answer gives the beacon an id to
keep in `plovent_count_<project token>`, a session cookie holding nothing
else, which each later send carries; elsewhere, and for a visitor whose
browser sends Global Privacy Control, it keeps none, and a no removes it. A name may not start with `$`, nor a
property's. Each send that fails is sent once more, under the same id, so
the deployment counts it once; nothing is stored for later.

`apiHost` is required: the client sends nothing anywhere it was not told to.
Its API is `@posthog/browser`'s, so code written for one runs on the other.
The script, about 31 KB gzipped, carries the client, and `plovent.errors()`,
`plovent.flags()`, `plovent.sessionReplay()`, `plovent.autocapture()`,
`plovent.heatmaps()`, `plovent.deadClicks()`, `plovent.tracingHeaders()` and
`plovent.identityCookie()` for its `extensions`: each imports its module from
beside the script as the client sets it up (`plovent-errors.min.mjs`,
`plovent-flags.min.mjs`, `plovent-replay.min.mjs`,
`plovent-autocapture.min.mjs`, `plovent-heatmaps.min.mjs`,
`plovent-dead-clicks.min.mjs`, `plovent-tracing.min.mjs`,
`plovent-cookie.min.mjs`), and they their own lazy parts from beside
themselves in turn (`plovent-errors-processing.min.mjs`,
`plovent-recorder.min.mjs`, `plovent-replay-*.min.mjs`,
`plovent-autocapture-capture.min.mjs`, `plovent-heatmaps-collector.min.mjs`,
`plovent-dead-clicks-detector.min.mjs`, and `plovent-flags-links.min.mjs`,
which keeps a router's routes in the site's links and address, loaded only
by a visit that carries some). Serve them all from the same place as the
script. `createPostHog` resolves once its extensions have loaded;
until then, `captureException` waits for errors to load, a flag reads as not
loaded, replay as waiting, and autocapture, heatmaps and dead clicks as off.
A module that has not come in two seconds is waited for no longer, nor are
the ones after it: the client goes on without them, its page view is sent at
once, and each extension is set up when its module arrives, if it does
(`debug: true` says which was slow). A request that hung held the page view,
and every event after it, for as long as it hung.

## Entry points

| Import                             | What it is                                                                           |
| ---------------------------------- | ------------------------------------------------------------------------------------ |
| `@plovent/browser`           | The client, with event delivery and the web context installed                        |
| `@plovent/browser/core`      | The client alone: events are buffered until an `analytics()` extension delivers them |
| `@plovent/browser/analytics` | `analytics()`, event delivery for `@plovent/browser/core`                            |
| `@plovent/browser/web`       | `webAnalytics()`, the web context as an extension                                    |
| `@plovent/browser/replay`    | `sessionReplay()`: session replay, its recorder and each of its parts loaded only when a recording uses them |
| `@plovent/browser/errors`    | `errors()`: exceptions, uncaught and by hand, for error tracking, their processing loaded when the page is idle |
| `@plovent/browser/flags`     | `flags()`: feature flags from `/flags` v3; `fetchFlags()` for a server rendering the page; `reportFlagCall()`, a read's `$feature_flag_called` properties of a flag's record |
| `@plovent/browser/autocapture` | `autocapture()`: clicks, changes and submits as `$autocapture`, and rage clicks, the part that captures loaded once the project allows it |
| `@plovent/browser/heatmaps`  | `heatmaps()`: click, rage click, dead click and mouse points for heatmaps, their collector loaded only while they are on |
| `@plovent/browser/dead-clicks` | `deadClicks()`: clicks that change nothing, as `$dead_click`, the detector loaded only while they are on |
| `@plovent/browser/tracing`   | `tracingHeaders()`: the visitor, session and window on the page's own requests, for the site's server |
| `@plovent/browser/cookie`    | `identityCookie()`: the visitor and session in a first-party cookie, for the site's server; `readIdentityCookie()` |
| `@plovent/browser/consent`   | `<plovent-consent>`, the consent banner: `mountConsent()`, `openConsent()`. The client's `consentBanner()` loads it only where it is needed |
| `@plovent/browser/privacy`   | The deployment's privacy notice: `fetchPrivacyNotice()`, and `noticeHtml()` to render it into a page; safe on a server |
| `@plovent/browser/exposures` | `exposures()`: each experiment's variant the visitor is shown, a server-rendered page's too, handed to the site's own `onExposure` hook and other tools once a visitor and variant, held until consent permits; each tool's recipe its own entry, `./exposures/gtm`, `./exposures/ga4`, `./exposures/segment`, `./exposures/statsig`, `./exposures/amplitude`, `./exposures/heap`, `./exposures/adobe` |
| `@plovent/browser/on-demand` | `sessionReplay()`, its entry loaded only where the project's remote config records sessions or the page asks it to record: for a page that installs replay whatever its project uses |
| `@plovent/browser/beacon`    | `pageviewBeacon()`: a page's views, and the site's own events (`capture()`, a click's `data-plovent-event`), and nothing else, reported to the site's own server (`@plovent/worker`'s `pageviews`) or, with the project's `token`, to the deployment (`/posthog/v`, a domain's `/_p/v`), in about 1.2 KB |
| `@plovent/browser/page-view` | `pageViewProperties()`: a page view's properties from the page's request, named as the web context names them, for a server that records page views itself (`@plovent/worker`'s `pageviews`); `readBeacon()`, a beacon's body read, and `oneSite()`; safe on a server |
| `@plovent/browser/beacon-script` | `beaconScript`: the beacon as a page's own script tag, `plovent-beacon.min.js`, as text, for a server to serve it (the deployment's `/posthog/beacon.js`) |

Event delivery is part of the client: what sends, its queue (a thousand
events, 8 MB, an hour), and what sends by keepalive what is left as the page
is hidden, attached as the client starts. `@posthog/browser` loads it on the
first event, about 7 KB gzipped later; here it is with the client from the
start, about 6.4 KB of what a page loads first, so that nothing a page may
send waits for a download. Loaded later, a visit shorter than the download
sent nothing; events held to hear whether consent is required
(`consent: "auto"`), released as the page was hidden, had no sender; and a
download that failed left the page without one, since Chrome asks for a
module that failed no second time in a page (Chromium 153; WebKit 26.6 asks
again). `analytics: { load }`, upstream's choice of when, is taken and
chooses nothing. A page left before the deployment says whether its visitor
must be asked is counted cookieless, as one who has not answered is, by what
it sends as it is hidden.

## Session replay

```ts
import { createPostHog } from "@plovent/browser";
import { sessionReplay } from "@plovent/browser/replay";

const posthog = await createPostHog({
	projectToken: "phc_…",
	apiHost: "https://ingest.example.com/posthog",
	extensions: [sessionReplay()],
});
```

It records once the deployment's remote config says the project records
(`SESSION_RECORDING`), with upstream rrweb, and sends to Plovent's `/s/` as
posthog-js does: `$snapshot` events, their full snapshots and mutations
compressed as posthog-js compresses them (`cv: "2024-10"`), each request
gzipped as `gzip-js` where the browser can, retried as the client's own
deliveries are, and paused a minute when Plovent answers `quota_limited`
([REPLAY.md §3][replay]). A request refused over a rate limit, 429, is dropped, as
posthog-js drops it and as the client's own events are, rather than sent
again into the window that refused it ([API.md §3.10][api]). It is a port of posthog-js's recorder (packages/browser,
`lazy-loaded-session-recorder.ts`, MIT), and it behaves as that does:

- **Lazy, in parts:** the entry adds about 5 KB gzipped. The recorder,
  rrweb with it, about 38 KB gzipped, is a chunk the entry imports only when
  a session is to be recorded, never for a project that does not record. Each
  of its optional parts is a chunk of its own, which the entry loads, in
  parallel with the recorder and before rrweb starts, only where the
  recording uses it: console logs (about 3 KB), network capture (about 6 KB),
  JSON-LD (about 3 KB) and trigger groups (about 3 KB beyond the recorder).
  fflate's synchronous gzip (about 4 KB) loads when the page is next idle once
  recording has started, off the path to the first snapshot: until it has,
  the browser's own gzip compresses what is sent, and a closing page's beacon
  goes in gzip's container uncompressed, so it must fit the budget as it is.
  On a browser without its own gzip, fflate loads before rrweb starts. A part
  a page cannot load, say for a content blocker, is left out of the
  recording, but for trigger groups, without which nothing is recorded. The
  one script imports the entry, the recorder and the parts from beside
  itself.
- **Private by default:** every input is masked, passwords always; elements
  with `plovent-no-capture` (or posthog-js's `ph-no-capture`) are left out,
  and `plovent-mask` (or `ph-mask`) masks an element's text. `maskAllText`,
  `maskTextSelector`, `blockSelector` and `maskInputFn` mask more; remote
  config's masking applies where these are not set.
- **Sessions:** a recording belongs to the client's session and window; a
  user's input counts as activity, as an event does, so a session stays alive
  while someone uses the page. A new session ends the old recording and
  starts the next with a full snapshot, linked by `$session_ending` and
  `$session_starting` events. Five minutes without input pause it.
- **Held until someone is there:** a recording is sent once the user first
  interacts, or as a page that was seen closes, so a tab no one looked at is
  not recorded. What a closing page sends goes as a beacon, gzipped, within
  the browser's 64 KB budget for it (`unloadBudgetBytes`).
- **Minimum duration:** what a recording holds until the project's minimum
  is met, a closing page parks in the tab's sessionStorage, and the next page
  in the tab sends it with its own once the minimum is met
  (`sessionStorage: false` parks nothing). `strictMinimumDuration` measures
  what was recorded rather than the session's age, as posthog-js's does.
- **Remote config:** sample rate (decided once a session), minimum duration,
  URL blocklist, console logs, network capture and canvas; and posthog-js's
  triggers, URL and event triggers and a linked flag, matched `any` or `all`
  as the project says, or its trigger groups, each with its own sample rate.
  A linked flag needs `flags()` among the extensions. `sampleRate`,
  `minimumDurationMilliseconds`, `urlBlocklist` and `captureConsoleLogs`
  override it.
- **Network:** where the project turns it on, each request's timing, and its
  headers and bodies, as posthog-js's network plugin records them: headers
  that carry credentials and bodies of more than 1 MB are left out, and
  nothing sent to Plovent itself is kept. `capturePerformance`,
  `recordHeaders` and `recordBody` set to `false` turn them off whatever the
  project says; `maskCapturedNetworkRequestFn` masks each request, and every
  URL a recording keeps. Each request's Cloudflare Ray ID (`cf-ray`) is kept
  whether or not headers are, so a failed request in a recording leads to
  its Worker's logs and traces: from the response's headers where the page
  can read them, else from `Server-Timing: cf-ray;desc="…"`, which
  `@plovent/worker` adds to each response, and the browser exposes for the
  page itself and its requests to its own origin. Its trace id is kept too
  (`traceId`): the Worker's, from `Server-Timing: cf-trace;desc="…"`, else
  the `traceparent` the tracing headers sent with it.
- **URLs:** `maskPersonalDataProperties` (with `customPersonalDataProperties`)
  masks campaign parameters that can be personal data in the URLs a
  recording keeps, and `disableCaptureUrlHashes` leaves out their fragments.
- **Canvas:** where the project turns it on, what canvases draw, as WebP
  frames; `captureCanvas` sets the frame rate and quality.
- **JSON-LD:** `captureJsonLd` keeps the page's schema.org JSON-LD as
  `$json_ld` events.
- **Consent:** opting in mid-page starts recording at once; opting out stops
  it, and nothing held is sent.
- **Controls:** `client.getExtension(SessionReplay)` has `status`,
  `startRecording()`, `stopRecording()` and `addCustomEvent()`.
  `startRecording({ sampling: true, linked_flag: true, url_trigger: true, event_trigger: true })`
  records the session whatever those say. Every event carries
  `$recording_status`, and a recorded session's events
  `$session_recording_start_reason`; posthog-js's `$sdk_debug_*` properties
  ride on `$` events, at most every 30 seconds.

## Error tracking

```ts
import { createPostHog } from "@plovent/browser";
import { errors, ErrorsExtension } from "@plovent/browser/errors";

const posthog = await createPostHog({
	projectToken: "phc_…",
	apiHost: "https://ingest.example.com/posthog",
	extensions: [errors()],
});
posthog.getExtension(ErrorsExtension)?.captureException(error, { step: "payment" });
```

It sends what posthog-js sends: a `$exception` event whose
`$exception_list` holds each exception's type, value, mechanism and stack
frames, delivered over Capture V1, where Plovent's ingest groups it into an
issue and resolves its frames ([API.md §5.22][api]). It is a port of posthog-js's
exception autocapture and error tracking (packages/browser
`posthog-exceptions.ts` and `exception-autocapture`, packages/core
`error-tracking`, MIT, at `524cc47`), with posthog-js's tests:

- **What it captures:** uncaught errors and unhandled rejections when the
  deployment's remote config turns exception autocapture on, as Plovent's
  does unless the project set `autocapture_exceptions_opt_in` false (on by
  default, where PostHog's is off; [API.md §5.16][api]). `capture: true`
  captures both whatever it says, `false` neither, and `{ unhandledErrors,
  unhandledRejections, consoleErrors }` picks. `captureException(error,
  properties)` captures one by hand, always.
- **Chunk ids and releases:** a frame in a chunk `@plovent/vite` built
  carries the chunk's id, read from `_ploventChunkIds` (and posthog-cli's
  `_posthogChunkIds`), so Plovent resolves it through the source map
  uploaded for that chunk; each exception carries the release the build
  pinned (`_ploventReleaseId`, else `_posthogReleaseId`) as `$release_id`.
- **Rules:** remote config's suppression rules drop matching exceptions in
  the browser, as posthog-js does, and so are errors thrown by browser
  extensions, unless `captureExtensionExceptions`.
- **A rate limit:** autocapture keeps ten exceptions of a type, then one
  more every ten seconds (`rateLimiterBucketSize`, `rateLimiterRefillRate`).
  `captureException` is not limited.
- **The Ray ID:** each exception names the Ray ID of the request that served
  the page as `$cf_ray`, read from the document's `Server-Timing`, where the
  site's Worker runs `@plovent/worker`, so Plovent's issue leads to what
  Cloudflare kept of that request; one passed to `captureException` wins.
  There is no `$trace_id`: an exception belongs to no one request the page
  made, and the Worker cannot read its own trace's id yet.
- **The anonymous id:** each exception carries the visitor's anonymous id
  as `$anonymous_id`, the random id `@plovent/worker` names them by on the
  Worker's spans, so Plovent joins its issue to their errors at Cloudflare
  even once they have signed in; one passed to `captureException` wins.

It adds about 2 KB gzipped to the client: the handlers, which go in at once.
What they catch is built into `$exception_list`, rate limited and sent by
its processing, about 6 KB gzipped more, the stack parsers with it, a chunk
the extension loads when the page is next idle, or on the first exception if
that comes sooner. What is caught before processing has loaded waits for it,
a hundred at most, and goes with the time it was caught; `ready()` resolves
once it has loaded. The trade-off: an exception raised as a page closes,
before processing has loaded, can be lost, as the chunk may not arrive
before the page goes; past the first idle moment it is loaded already. Not
yet: posthog-js's exception steps.

## Feature flags

```ts
import { createPostHog } from "@plovent/browser";
import { FeatureFlagsExtension, flags } from "@plovent/browser/flags";

const posthog = await createPostHog({
	projectToken: "phc_…",
	apiHost: "https://ingest.example.com/posthog",
	extensions: [flags()],
});
const featureFlags = posthog.getExtension(FeatureFlagsExtension);
featureFlags?.onFeatureFlags(() => {
	featureFlags.isFeatureEnabled("new-checkout"); // true, false, or undefined for no such flag
	featureFlags.getFeatureFlagValue("layout"); // a typed value: { columns: 3 }
});
```

It asks Plovent's `/flags` for v3 ([FLAGS.md §3][flags]), one typed value a flag (a
boolean, a string, a number, an object or null) with its reason and
metadata, and never PostHog's legacy `?v=2`. It is a port of posthog-js's
feature flags client (packages/browser-common `feature-flags.ts` and
browser-next's `flags.ts`, MIT, at `524cc47`), with posthog-js's tests:

- **Reads:** `isFeatureEnabled(key, { defaultValue })`,
  `getFeatureFlagValue(key)`, `getFeatureFlag(key)` (the whole result: the
  value, the variant, the experiment's variant key, the payload, the reason
  and the metadata), `getFeatureFlagPayload(key)` and `getAllFeatureFlags()`.
  With `{ fresh: true }` a read answers from this page's `/flags` answer
  only, not one kept from an earlier page.
- **Exposures:** a read reports `$feature_flag_called` once a flag and value
  a day (UTC; once a session too, with `deduplicateCallsPerSession`), which
  Plovent's experiments count (`experiment_exposures`). A page whose server
  rendered a variant reports it through `reportShown(key, record,
  properties)` (`@plovent/vite`'s `<Experiment>` and `@plovent/astro`'s
  `<Exposure>` do), from the record its snapshot holds and naming the feed
  that decided it (`$feature_flag_feed_version`, the bootstrap's
  `feedVersion`): counted with the reads' own, once a flag, value and feed
  version a day, a read naming no feed counting as any, so a variant
  rendered on the server and read again in the browser is one exposure,
  and a variant a changed feed decides again is another. Each carries the Rules v2 contract's
  context as `/flags` decided it: `$feature_flag_reason_code`,
  `$feature_flag_config_version`, and, where the server's metadata has them,
  `$feature_flag_rule_id`, `$feature_flag_rule_type`,
  `$feature_flag_experiment_id`, `$feature_flag_variant` (the variant's key)
  and `$feature_flag_holdout_id`. `$feature_flag_response` is a boolean or a
  non-empty string, as the contract's first event release has it: a number
  or an object is reported as `true`, as PostHog's SDKs report one, its
  variant told by its key; a flag without a value as `false`.
  `{ sendEvent: false }` reports nothing, and so does posthog-js's spelling,
  `{ send_event: false }`, on `getFeatureFlag`, `getFeatureFlagValue` and
  `isFeatureEnabled` alike (where both are given, `sendEvent` holds);
  `getFeatureFlagPayload` and `getAllFeatureFlags` never report.
- **When it asks:** on setup, unless the page's server evaluated the flags
  for this visitor (below); after `identify`, `group` and `reset`, and
  `setPersonPropertiesForFlags` and `setGroupPropertiesForFlags`, which add
  properties `/flags` evaluates with before ingestion has them; on
  `reloadFeatureFlags()`, which resolves once the answer is in; and every
  five minutes, less often while nobody uses the page
  (`refreshIntervalMs`). `onFeatureFlags` hears every change.
- **Kept** with the client's state, so the next page starts with the last
  answer; with `storage: false`, in memory only.

It adds about 6 KB gzipped to the client at load, what asks `/flags` and
keeps the answer current (its retry, circuit breaker and refresh) included,
so a page with nothing to read asks at once rather than after one more
download: a first visit is such a page on every site, a server writing only a
returning visitor's flags. For a site whose server writes every visitor's
flags, `flags` from `@plovent/browser/on-demand` leaves that part, about
2.5 KB, to load only once a page must ask: when the visitor changes, a
refresh falls due or the site asks. (With `@plovent/browser/flags`, a
site's bundler still writes the file that import names, `remote-….js`: a
few dozen bytes passing on what the client already carries, which no page
loads.) Not here: posthog-js's early access features, survey flags and the
toolbar's overrides.

### A server-rendered page

The server rendering a page can ask first, so the page starts with the
flags it was rendered with. On Workers, `@plovent/worker` does it for a
returning visitor, whom it knows by their identity cookie (below), and
`@plovent/vite` and `@plovent/astro` install it; by hand:

```ts
// On the server: in TanStack Start, Astro or a Worker. About 0.6 KB gzipped.
import { fetchFlags } from "@plovent/browser/flags";

const response = await fetchFlags({ apiHost, projectToken, distinctId });
// Written into the page as window.__PLOVENT_BOOTSTRAP__ = { distinctId, isIdentified: false, response }

// In the browser
const bootstrap = window.__PLOVENT_BOOTSTRAP__;
const posthog = await createPostHog({
	projectToken,
	apiHost,
	bootstrap,
	extensions: [flags({ bootstrap })],
});
```

The bootstrap (`FlagsBootstrap`) is `{ distinctId?, isIdentified?,
featureFlags?, response? }`: `response` is a `/flags` v3 answer as
`fetchFlags` returns it, used whole, reasons and all; `featureFlags`, values
alone, where there is none. The client takes its visitor on a first visit
only, and its flags only while the client is the visitor they were
evaluated for, so a returning visitor keeps their own until `/flags`
answers. `fetchFlags` imports nothing of the browser client, never throws,
and answers `undefined` where it could not ask.

A bootstrapped page asks `/flags` nothing until it refreshes, but for two
it cannot be the whole answer for. One its server marks `partial: true`, as
`@plovent/worker` does where it decides a page's flags itself and leaves out
those that need the stored person, a cohort or a stored group: the page
starts with what it was given, over what the client kept of the flags left
out, and `/flags` is asked behind it, its answer laid over both. And a
visitor in groups, which a server that knows them by their cookie does not
know: their page starts with the bootstrap, and `/flags` is asked behind it
with the groups.

## Experiment exposures to other tools

A site that reads its analytics elsewhere as well (Google Analytics, Segment,
Amplitude) can hand each experiment's variant the visitor is shown to those
tools, so their own reports break down by it:

```ts
import { createPostHog } from "@plovent/browser";
import { flags } from "@plovent/browser/flags";
import { exposures } from "@plovent/browser/exposures";
import { ga4 } from "@plovent/browser/exposures/ga4";
import { segment } from "@plovent/browser/exposures/segment";

const posthog = await createPostHog({
  apiHost,
  projectToken,
  extensions: [
    flags(),
    exposures({
      // The site's own hook: (experiment, variant, exposure).
      onExposure: (experiment, variant) => console.log(experiment, variant),
      destinations: [ga4(), segment()],
    }),
  ],
});
```

- **What is an exposure:** what Plovent counts as one, a `$feature_flag_called`
  naming the variant an experiment split the visitor into
  (`$feature_flag_variant`, its reason `experiment_split`). A bot, a cookieless
  visitor or the global holdout shown the control, a cut arm's control, a
  holdout, a rollout's miss, a preview and a plain flag are none. It is heard
  from the client's own events, so a variant read in the browser and one the
  page's server rendered (`@plovent/vite`'s `<Experiment>` and slots, Astro's
  `<Exposure>`, which report it through `reportShown`) are heard alike.
- **Once a visitor and variant:** each destination hears each experiment's
  variant once, kept with the client's state (`$exposures_forwarded`), and
  again only for another person (one identified as someone else, or after
  `reset()`). An anonymous visitor identified is the same visitor.
- **Consent:** a destination hears an exposure only once the client keeps
  the visitor (`consent: "granted"`, the default). One counted cookieless,
  before a yes where consent is asked, is held in memory, never on the
  device, and handed over at the yes; a no, or the page going away first,
  drops it. `consent: "any"` hears it at once, for a destination that keeps
  nothing of the visitor or asks for consent itself (Tag Manager with
  Google's consent mode). A visitor who said no is captured not at all, so
  nothing of them is heard.
- **Lazy:** `exposures({ load: () => import("./exposures.ts") })` imports
  the destinations at the first exposure, so a page shown none loads none
  of them. `@plovent/vite` and `@plovent/astro` install it so from a module
  the site names (`capture.exposures`).

| Recipe | What the tool is handed |
| ------ | ----------------------- |
| `gtm()` | `dataLayer.push({ event: "experiment_viewed", experiment_id, variant_id, exp_variant_string })`, for a tag the site configures |
| `ga4()` | `gtag("event", "experience_impression", { exp_variant_string: "PLOVENT-<flag>-<variant>" })`, as Google's guide for testing partners has it; through the data layer as gtag's own snippet queues it where the page has no `gtag` yet |
| `segment()` | `analytics.track("Experiment Viewed", { experiment_id, experiment_name, variation_id, variation_name })`, Segment's A/B testing spec |
| `statsig()` | `Statsig.instance().logEvent({ eventName: "experiment_viewed", value: <flag>, metadata })`: Statsig has no event for another tool's exposures |
| `amplitude()` | `amplitude.track("$exposure", { flag_key, variant, experiment_key })`, as Amplitude Experiment counts one: it sets `[Experiment] <flag>` on the user |
| `heap()` | `heap.track("Experiment Viewed", …)`, Segment's names |
| `adobe()` | `adobeDataLayer.push({ event: "experiment-viewed", experiment: { id, variant, ploventId } })`, for a rule in Adobe's Tags |

`experiment_id` is Plovent's id of the experiment where the flag's record
names one, else its flag; a variant is named by its key. Each recipe takes
the tool's instance (`segment({ analytics })`, `amplitude({ client })`, …)
or reads the page's global, waiting up to ten seconds for the tool's script
to make it; `name` and `consent` too. The entry adds about 1.1 KB gzipped
to a page that installs it, each recipe about 0.3 KB; the client and the
flags carry none of it. Server-side, the deployment's Segment, Amplitude and
Mixpanel exposure destinations forward the same exposures from the events
stored ([API.md][api], "Exposure forwarding").

## Autocapture

```ts
import { createPostHog } from "@plovent/browser";
import { autocapture } from "@plovent/browser/autocapture";

const posthog = await createPostHog({
	projectToken: "phc_…",
	apiHost: "https://ingest.example.com/posthog",
	extensions: [autocapture()],
});
```

It captures what posthog-js's autocapture does: clicks, changes and submits
as `$autocapture`, with the element and its ancestors as `$elements_chain`,
which Plovent's actions match by selector, text, `href` and URL ([API.md
§5.14][api]); three clicks in a second in the same place as `$rageclick`; and, with
`captureCopiedText`, a cut, copy or paste as `$copy_autocapture`, with what
was cut or copied, never what was pasted. It is a port of
posthog-js's autocapture (packages/browser `autocapture.ts`, browser-common's
`autocapture-utils.ts`, and `rageclick.ts`, MIT, at `524cc47`), with
posthog-js's tests:

- **Remote config:** it waits for the project's, which may opt the project
  out (`autocapture_opt_out`), as posthog-js does.
  `waitForRemoteConfig: false` starts at once, for a client that loads none.
  What the project said is kept, so the next page starts as this one left off,
  whether or not the part that captures loaded: once the project opts out, no
  later page fetches it.
- **Private by default:** an input's value is never captured, nor a
  password or hidden field's details, values that look like card or social
  security numbers, or the text and attributes of what is inside
  `plovent-sensitive` (or `ph-sensitive`). Elements with
  `plovent-no-capture` (or `ph-no-capture`) and their children are left out;
  `plovent-no-autocapture` (or `ph-no-autocapture`, and `data-` attributes of
  either) leaves an element out of autocapture only, `plovent-no-rageclick`
  of rage clicks. `maskAllText`, `maskAllElementAttributes` and
  `elementAttributeIgnorelist` mask more. Unlike posthog-js, whose checks
  stop below `<body>`, Plovent reads either class on `<html>` or `<body>`
  as covering the whole page, dialogs rendered straight into `<body>`
  among it: `plovent-sensitive` there keeps each click, with every
  element's text and attributes dropped, and `plovent-no-capture` there
  captures none. It never leaves out less than posthog-js.
- **Your properties:** `data-plovent-capture-attribute-<name>` (or posthog-js's
  `data-ph-capture-attribute-<name>`) on an element adds `<name>` to its event.
- **Where:** `urlAllowlist`, `urlIgnorelist`, `domEventAllowlist`,
  `elementAllowlist`, `cssSelectorAllowlist` and `cssSelectorIgnorelist` pick
  what is captured; `rageclick: false` turns rage clicks off, and an object
  tunes them (`thresholdPx`, `timeoutMs`, `clickCount`,
  `cssSelectorIgnorelist`, `contentIgnorelist`, `ignoreTextSelection`).
- **The chain alone:** Plovent's remote config asks for the chain as a string
  (`elementsChainAsString`), so posthog-js's `$elements` list is not sent.

It adds about 1 KB gzipped to the client. The part that captures, about 7 KB
gzipped, is a chunk the extension imports once the project's remote config
lets it capture, or when the page is next idle where the last page's did.

## Heatmaps

```ts
import { heatmaps } from "@plovent/browser/heatmaps";

createPostHog({ projectToken, apiHost, extensions: [heatmaps()] });
```

Where visitors click, rage click, dead click and rest the mouse, as points:
each where it was, the viewport, and whether the element was fixed, never
the element or its text. They are buffered and sent every five seconds as
one `$$heatmap` event, and as the page closes; Plovent keeps them as points
of its `heatmaps` table, never as events, and answers the `heatmap` question
from them ([API.md §5.17][api]). Scroll depth needs nothing more: every page view
carries the last page's (`$prev_pageview_max_scroll`), which Plovent keeps as
`scrolldepth` points. It is a port of posthog-js's heatmaps (packages/browser
`heatmaps.ts`, MIT, at `524cc47`), with posthog-js's tests:

- **When:** where the project records heatmaps (`HEATMAPS_OPT_IN`, remote
  config's `heatmaps`), kept for the next page; `enabled: true` or `false`
  decides whatever the project says.
- **Options:** `flushIntervalMilliseconds`, `rageclick` (as autocapture's),
  `scrollRootSelector`, `disableCaptureUrlHashes`, and
  `maskPersonalDataProperties` (with `customPersonalDataProperties`) for the
  click ids in the pages' URLs.

It adds about 1 KB gzipped to the client. The collector, with the
dead-click detector it marks dead clicks with, about 11 KB gzipped, is loaded
only while heatmaps are on. With dead clicks on too, the two share the page's
one detector (below).

## Dead clicks

```ts
import { deadClicks } from "@plovent/browser/dead-clicks";

createPostHog({ projectToken, apiHost, extensions: [deadClicks()] });
```

A click after which nothing happens, no change to the page, no scroll and no
selection, is captured as `$dead_click` with the element it landed on, as
autocapture's are, and web analytics' frustration metrics count it ([API.md
§5.13][api]); a touch swipe after which nothing happens, as `$dead_swipe`. It is a
port of posthog-js's dead clicks autocapture (packages/browser
`extensions/dead-clicks-autocapture.ts` and its detector, MIT, at `524cc47`),
with posthog-js's tests:

- **When:** where the project captures them (`CAPTURE_DEAD_CLICKS`, remote
  config's `captureDeadClicks`), kept for the next page; `enabled: true` or
  `false` decides whatever the project says. Unlike posthog-js, the
  thresholds below can be tuned while the project still decides.
- **Options:** `mutationThresholdMs` (2.5 s), `scrollThresholdMs`,
  `selectionChangeThresholdMs`, `captureClicksWithModifierKeys`,
  `captureDeadSwipes`, `swipeThresholdPx`, `maxDeadSwipesPerPageLoad`,
  `cssSelectorIgnorelist` (unset, `plovent-no-deadclick` and
  `plovent-no-capture`, and posthog-js's `ph-` classes), and autocapture's
  masking.

It adds about 1 KB gzipped to the client; the detector, about 8 KB gzipped,
is a chunk loaded only while dead clicks are on. With autocapture and
heatmaps, the three add about 2 KB up front and about 15 KB once on.

- **One detector a page:** heatmaps and dead clicks subscribe to the same
  detector (`shareDeadClicksDetector`), where posthog-js starts one each: one
  mutation observer and one set of listeners, each click judged once, and a
  click dead or alive alike for both. Dead clicks' thresholds are the ones it
  runs with; heatmaps never take swipes. It starts with the first subscriber
  and stops with the last. Sharing costs about 0.3 KB gzipped in the detector
  chunk.

## Tracing headers

```ts
import { tracingHeaders } from "@plovent/browser/tracing";

createPostHog({ projectToken, apiHost, extensions: [tracingHeaders()] });
```

The page's requests to its own host carry who sent them, so the site's
server (`@plovent/worker`) can set them on its trace: `x-plovent-distinct-id`,
`x-plovent-anonymous-id`, `x-plovent-session-id` and `x-plovent-window-id`.
The Worker puts the random ones on its spans, never the distinct id. It is a
port of posthog-js's tracing headers (`entrypoints/tracing-headers.ts`, MIT,
at `524cc47`), with its tests: `fetch` and `XMLHttpRequest` are wrapped, and
requests to Plovent itself carry none.

- **Named for Plovent,** not posthog-js's `x-posthog-*`: a server that reads
  Plovent's headers can tell them from a posthog-js page's. `@plovent/worker`
  reads both, so a site moving from posthog-js keeps its traces.
- **Only the page's own host, unless told** (`hosts`, hostnames): a custom
  header on a request to another origin makes the browser ask that origin
  first (a CORS preflight), which fails where the origin does not allow it.
  posthog-js sends them to none unless told; the site's own server is the
  point of them, so Plovent sends them there by default. `hosts: []` sends
  none.
- **A W3C `traceparent`** goes on the same requests, sampled, with a new
  trace id each, where the request has none of its own; `traceparent: false`
  sends none. Cloudflare's traces join it where the zone's **Incoming trace
  context** accepts it, and ignore it where it rejects it, the default
  ([Cloudflare's docs](https://developers.cloudflare.com/observability/traces/configuration/#incoming-trace-context)).
  A session recording keeps each request's trace id: the one the site's
  Worker names in `Server-Timing` (`cf-trace`, which `@plovent/worker` adds),
  Cloudflare's own, else the one sent.
- **No visitor, no headers:** nothing is sent while the visitor has opted
  out; the session and window ids only once they exist.

It adds about 1.2 KB gzipped to the client.

## Identity cookie

```ts
import { identityCookie, readIdentityCookie } from "@plovent/browser/cookie";

createPostHog({
	projectToken,
	apiHost,
	// another subdomain's visitor, on their first page here
	bootstrap: window.__PLOVENT_BOOTSTRAP__ ?? readIdentityCookie(document.cookie, projectToken),
	extensions: [identityCookie()],
});
```

The visitor and their session in a first-party cookie, so the site's server
knows them on the first request of a page: `@plovent/worker` reads it to set
the visitor on the request's trace and to write a returning visitor's flags
into their page. The client keeps its state in localStorage as before; the
cookie is a copy of the little a server needs.

- **Name:** `plovent_<project token>`, with `+`, `/` and `=` spelled out
  (`PL`, `SL`, `EQ`), as posthog-js names its cookie `ph_<token>_posthog`.
- **Value:** JSON with short keys, URI-encoded: `{"d": distinct id, "i": 1
  where identified, "a": the anonymous id where it is not the distinct id,
  "s": session id, "st": its start, "la": its last activity}`, about 240
  bytes with UUIDs. The anonymous id is random, made on the first visit, at
  each `reset()`, and when a signed-in visitor is identified as someone
  else, so it is never an earlier person's; the Worker puts it on its
  spans, never the distinct id.
  A visitor whose distinct id is over 200 characters has none, and a line
  over 3,686 bytes is not written.
- **Attributes:** posthog-js's: `path=/`, `SameSite=Lax`, `Secure` on https,
  a year (`days`), and the site's top domain that takes cookies
  (`domain=.example.com`, probed as posthog-js probes it), so every
  subdomain's server reads the same visitor; `crossSubdomain: false` keeps it
  to the page's host, as do herokuapp.com, vercel.app and netlify.app
  subdomains. Not `HttpOnly`: the page writes it.
- **When:** written as the client starts and when its visitor or session
  changes; for activity alone, at most once a minute. Safari caps a cookie a
  script writes at seven days (Intelligent Tracking Prevention), so there a
  visitor keeps it while they come back within a week.
- **Never** where storage is off (`storage: false`) or the visitor opted
  out: the cookie is removed as they opt out, and not written again until
  they opt in. With consent handling (below), it is neither read nor written
  while the client captures cookieless, and removed on a no.

It adds about 1.4 KB gzipped to the client.

## Consent and privacy

```ts
import { consentBanner, createPostHog } from "@plovent/browser";

const plovent = await createPostHog({ projectToken, apiHost, consent: "auto" });
consentBanner(plovent, { privacyUrl: "/privacy" });
```

`consent` turns on Plovent's consent handling, which asks a visitor only
where the law asks for it, keeps nothing on the device of one who has not
said yes, and counts nothing of one who said no themselves. `@plovent/vite` and
`@plovent/astro` turn it on for you.

Whether counting without cookies before a yes needs consent itself depends
on the country, and is disputed: EU regulators apply the device rule
(ePrivacy Art. 5(3)) to recognizing a device and to scripts reading it
(the EDPB's Guidelines 2/2023), France's CNIL exempts audience measurement
that meets its conditions, and Germany's regulators read it strictly. The
project chooses (`consent_before_answer`, [API.md §5.46][api]). Unless it
says, a visitor is counted before a yes as PostHog's cookieless mode
counts everyone: by the daily hash, their events kept whole, which is not
those regulators' reading. Where it says `by_country`, what is counted
before a yes is cut to what counting needs, and the visitor is counted as
their country's regulator accepts ("Counted by country"): by the daily
hash, the address cut, in France and Switzerland; by the count cookie in
the UK, Italy, Spain and the Netherlands; page by page, with no visitor
id, anywhere else the law asks, Germany among it. This is what the
library does, not legal advice.

- **Cookieless until a yes.** Before the visitor agrees, events go out in
  PostHog's cookieless mode: posthog-js's sentinel for a distinct id,
  Capture V1's `cookieless_mode: true` option (posthog-js's
  `$cookieless_mode` property, which Capture V1 sends as the option, as
  posthog-js does; stored events carry `$cookieless_mode: true`), no
  device, session or window id, and the page's
  host and user agent, which Plovent hashes with a salt it deletes after
  the day ([API.md §5.46][api]). The visitor is counted, by a daily id no one can
  reverse, and nothing is written to their device but the answer's cookie.
  Where they are asked and the project counts by country, an event names
  nothing the page reads of the device (no screen, viewport, time zone,
  user agent, language or client hints: the deployment names the browser
  from the request), and the deployment keeps the page's address without
  its query, the referrer's site alone, and no campaign. Where the
  deployment, or the page's bootstrap, says the project counts as
  PostHog's cookieless mode does (`consent.before_answer: "hash"`, the
  project's default), an event names what PostHog's does of the device,
  and the deployment keeps it whole; until one of them says, and where
  neither does (a deployment from before the setting among them), nothing
  of the device is named. Where remote config's `consent.count` is
  `cookie`, the library keeps the count cookie, `plovent_count_<project
  token>`, a session cookie holding a random id and nothing else, and sends
  its id with each cookieless event (`$count_id`) and flags request
  (`count_id`), which the deployment counts the visitor by in place of the
  hash; an answer removes it, a yes once the request carrying the visit has
  sent it. Until remote config says how the visitor is counted, the library
  makes no id and sends none: nothing that links a visitor leaves the page
  before the deployment has answered. Its first events and its first
  `/flags` request wait for that word instead (remote config, one small
  request cached for five minutes), about three seconds at most, or until
  the page is hidden or left or the client shut down, and then go with the
  id the cookie keeps, or with none where the visitor is counted
  otherwise or the word did not come; held as they were asked (their time,
  their order), none is dropped, and a word that comes late is still
  heard. A count cookie the site's server set on the first page has placed
  the visitor already, so its id goes at once, as does everything where
  the page's bootstrap says how they are counted (`consent.count`); a
  visitor who has answered, `cookielessMode: "always"` and a site without
  `consent` wait for nothing. Where no
  visitor is made of them (page by page, as in a strict
  country, `consent_strict_countries`), each event is kept on its own, with
  no visitor or session, or none at all. Replay does not record, the identity cookie is not set, tracing
  headers carry no id, and flags are asked for the sentinel, which Plovent
  evaluates as the day's hash, and kept in memory only; asked with no time
  zone where the visitor's events name none, so the day both are hashed by
  is the same.
- **Asked only where required.** `"auto"` asks where the visitor's country
  requires consent, as the deployment's remote config says
  (`consent.required`): by default the EU, the EEA, the UK and Switzerland,
  and anyone it cannot place, as the project's settings decide. Elsewhere the
  visitor is captured as without consent handling, and may opt out.
  `"required"` asks everyone; `"none"` asks no one. Until the client knows,
  it holds what is captured (in memory) and keeps nothing, and its first
  `/flags` request waits too, so flags are asked once, as who the visitor
  then is: with their visit's variants, their links' routes and their count
  id where they must be asked, as the visitor the device keeps where they
  need not be. A page its server rendered usually tells it at once
  (`@plovent/worker`'s `__PLOVENT_BOOTSTRAP__.consent`); one that hears
  nothing in about three seconds, or is hidden or left first, is counted
  cookieless, as a visitor Plovent cannot place, and what it held is sent
  then.
- **A yes** (`optIn()`) records `$opt_in`, and keeps the visitor on the
  device from then on, as a new client would: their own state if they had
  one, else a new one, identified as they were in the page. A new one is
  carried from the cookieless visit, so nothing they were shown moves: the
  flags held stand, the next `/flags` asks the deployment to seal the visit
  (`cookieless_carry`), and its answer is kept with their state and in the
  identity cookie, so every request after, and the site's server, buckets
  them as the visit was. The visit sends `$cookieless_carried`, still
  cookieless, before the yes, so that an experiment counting visit days
  counts it once. posthog-js resets instead, and its visitor's buckets can
  move ([API.md §5.46][api]).
- **A no** (`optOut()`) stops capture: nothing more is sent, not even
  cookieless. It forgets what was kept: the client's state, its tab's
  window and campaign data, the identity cookie, and a recording held for
  the next page. What was captured under the yes still goes, as it was
  collected with consent. A yes after it, on the same page, starts a new
  visitor: the one the page's server named (`bootstrap`) was forgotten with
  the rest. `resetConsent()` forgets the answer, so the visitor is asked
  again.
- **Global Privacy Control** is a no wherever consent is handled, and so is
  Do Not Track unless `respectDnt: false`: nothing is kept on the device and
  the visitor is not asked (their choices, opened, say why), but they are
  counted cookieless, as a visitor who has not answered is, cut to what
  counting needs where consent is asked. Global Privacy Control is an
  opt-out of selling and sharing (California's CCPA, and the states that
  follow it), not of a site counting its own visits; Brave and DuckDuckGo
  send it by default. A project that takes it as a no where consent is
  asked (`consent_privacy_signal: "refuse"`, which remote config carries)
  has nothing sent there: the client holds such a visitor's events until
  the deployment says, then drops or sends them. The visitor's own no stops capture. Without `consent`, `respectDnt: true` makes both
  an opt-out, as posthog-js's `respect_dnt` does.
- **The answer** is kept in a first-party cookie, `__ph_opt_in_out_<token>`,
  `1` or `0`: `SameSite=Lax`, a year, `Secure` on https, and shared across
  the site's subdomains, so the site's server reads it too. It is strictly
  necessary, and holds nothing else. An answer posthog-js kept in
  localStorage is moved into it. `consentPersistence: "storage"` keeps it in
  localStorage instead. Safari caps it at seven days, as it caps every
  cookie a script writes, and it is written only as the visitor answers: a
  visitor there is asked again a week on.

`getConsent()` says where things stand: the visitor's `choice` (`granted`,
`denied` or `pending`), the browser `signal` a no is, whether consent is
`required` for them and their `country`, how the client captures (`mode`:
`full`, `cookieless`, `off`, or `waiting` to hear), and whether to `ask`
them now. `onConsent(listener)` hears each change. posthog-js's own modes are
there too: `cookielessMode: "always"` keeps nothing ever, and `"on_reject"`
captures nothing until an answer, cookieless after a no (and before an
answer, with `optOutByDefault`), as posthog-js's do: with Plovent's `consent`
as well, `"on_reject"` is the one way to count a no.

What is kept when:

| | Before an answer, where asked | After a yes, or where no one is asked | After a no | With Global Privacy Control |
| --- | --- | --- | --- | --- |
| The answer's cookie | — | `1`, after a yes | `0` | — |
| The visitor's state (localStorage) | — | kept | removed | — |
| The tab's window and campaign data (sessionStorage) | — | kept | removed | — |
| The identity cookie (`identityCookie()`) | — | kept, with the sealed visit a yes carried | removed | — |
| Events | cookieless; cut to what counting needs where the project counts by country | with the visitor | none | cookieless, as before an answer; none where consent is asked and the project refuses it |

### The banner

`<plovent-consent>` asks one plain question, with Accept and Reject of the
same size, style and place, and a line linking the site's privacy page. It
is not a modal: it sits in a corner, blocks nothing, and takes no focus when
it appears by itself. Opened from a "Privacy choices" link or button
(anything with `data-plovent-consent-open`), it takes focus, closes with
Escape, and gives focus back. For the keyboard and screen readers:

- **First in the page.** The banner `consentBanner` places is the body's
  first element, so one Tab reaches it, and a screen reader reading the page
  meets it first, wherever it sits on screen. One a site places itself stays
  where it was put.
- **Said once.** A live region says the banner as it appears by itself, a
  tenth of a second after it is in the page: what a live region holds as it
  enters the page is commonly not said. Nothing is said when the visitor
  opens it, as focus moving into it says it.
- **Never over what has focus.** While it covers the page, the page's
  scroller gets its height as `scroll-padding-bottom`, so a control the
  keyboard focuses beneath it is scrolled above it (WCAG 2.4.11, technique
  C43); one at the page's end, with nothing left to scroll, gets room made
  below it. Both go as the banner does.
- **Focus back.** Answered from the keyboard, it gives focus back where it
  came from, not to the top of the page.
- **Any size.** At 400% zoom it keeps within the viewport and scrolls
  inside itself; its buttons are 44 pixels high.

It follows the page's theme through system colours (`Canvas`, `CanvasText`,
which follow its `color-scheme`) and CSS variables
(`--plovent-consent-background`, `-color`, `-border`, `-button-background`,
`-button-hover`, `-button-color`, `-focus`, `-radius`, `-font`, `-width`,
`-shadow`, `-z-index`), and parts (`::part(banner)`, `message`, `note`,
`link`, `actions`, `button`, `accept`, `reject`, `close`); its fade is off
under `prefers-reduced-motion`. Its focus ring is its text's colour unless
`-focus` says otherwise. A background set alone, the banner's or the
buttons', gets black or white text, whichever reads on it, where the browser
has `contrast-color()` (Chrome, Firefox and Safari do); a text colour set
alone is the site's to pair with a background, or the page's dark scheme can
put it on a dark banner. Its words are attributes (`message`,
`accept-label`, `reject-label`, `privacy-label`, …) or `text`; `position` is
`bottom-left` (the default), `bottom-right`, `bottom` or `inline`.

`consentBanner(client, options)` loads it only when the client says the
visitor must be asked, or they open their choices: about 4 KB gzipped, which
a page whose visitors are never asked never downloads. In a `<script>` page,
`plovent.consentBanner(client)` loads `plovent-consent.min.mjs` from beside
the script.

### The privacy notice

```ts
import { fetchPrivacyNotice, noticeHtml } from "@plovent/browser/privacy";

const notice = await fetchPrivacyNotice({ host, projectToken }); // on a server, or at build time
const html = noticeHtml(notice); // its sections in the page's own markup
```

The deployment writes the notice from what the project actually does ([API.md
§5.46][api]): what is collected, the cookie and when it is set, counting before
consent, how long each kind of data is kept, who processes it and where, and
how erasure works. `privacyNoticeUrl()` is the deployment's own page of it,
to link to.

These defaults follow the common reading of the EU's ePrivacy and data
protection rules; they are not legal advice.

The consent handling adds about 4 KB gzipped to the client, the banner
aside.

## What it does not do yet

Surveys; and the first page posthog-js remembers for a person's `$initial_*`
properties.
Without it, those come from the first event that has a person — for an
anonymous visitor, the page where they were identified — as Plovent's
server copies them from events.

## Where it differs from `@posthog/browser`

- `apiHost` is required; there is no default host.
- It names itself `plovent-browser` in the PostHog-Sdk-Info header.
- Remote configuration is fetched from `/array/<project token>/config` unless
  it is supplied, so compression turns on without integrator code.
  `remoteConfigLoader: false` turns the request off.
- Property producers are told which event they are building
  (`EventPropertyContext`); producers written for `@posthog/browser`, which
  take no argument, still work.
- Person profiles, as above.

Both clients keep their state in `ph_<project token>_posthog_browser_v2`, so
a site can move between them without losing its visitors. A site moving from
posthog-js keeps its visitors too: while this client has no state of its own,
it takes the visitor posthog-js left under `ph_<project token>_posthog`, in
localStorage or its cookie — distinct id, device id, whether they were
identified, and their groups. Only the identity comes across, not the session,
and a posthog-js set up with its own `persistence_name` is not found. An
opt-out made under posthog-js (`__ph_opt_in_out_<project token>`) still holds.

## Development

```sh
pnpm --filter @plovent/browser build   # dist/: ESM, CommonJS, one script, types
pnpm vitest run --project browser             # the tests, some in jsdom
pnpm --filter @plovent/browser test:mangled   # the tests, private names shortened as built
```

The build shortens the classes' private members (`scripts/private-names.mjs`),
as a site's bundler never does: a `private` or `protected` `_name` that no
string, test or bundled dependency also names. A member a test reaches by its
name (`vi.spyOn(x, "_flush")`) keeps it; `test:mangled` runs the tests as the
build ships them, so one read around its class shows there.

The tests are `@posthog/browser`'s and posthog-js's, ported case by case, plus
`tests/plovent.spec.ts` and `tests/web/web.test.ts` for what this port
adds; `tests/replay/` holds posthog-js's replay tests and the recorder's
own, and `conformance/plovent-browser-replay.test.ts` records a page with
real rrweb through Plovent's own `/s/`, end to end. `tests/errors/` and
`tests/flags/` hold posthog-js's error tracking and feature flags tests,
flags' on `/flags` v3; `conformance/plovent-browser-errors.test.ts` follows a
thrown error to its issue, its frames resolved through an uploaded symbol
set, and `conformance/plovent-browser-flags.test.ts` reads `/flags` v3 and
counts an exposure in the `experiment_exposures` question. `tests/dom/`,
`tests/autocapture/`, `tests/heatmaps/` and `tests/dead-clicks/` hold
posthog-js's autocapture, rage click, heatmaps and dead clicks tests, and
`tests/dom/lazy-loading.spec.ts` checks that no entry pulls their parts up
front; `conformance/plovent-browser-autocapture.test.ts` clicks a page and
counts the click by an action, the point in the `heatmap` question and the
dead click in web stats' frustration metrics. `conformance/` records it under PostHog's Capture V1 compliance
contracts in headless Chrome, and `conformance/adapters/chrome/check-web.mjs`
checks its web context there. `tests/consent-ui/` holds the banner's tests,
axe-core over its shadow root among them.

In real browsers, by hand: the scripts in `conformance/adapters/chrome/`
run the one script against Plovent under `wrangler dev`, in Chrome, release
Firefox (over WebDriver BiDi) and Playwright's WebKit (`browsers.js`;
`BROWSERS` picks): `plovent-site.js` (the identity cookie, tracing headers,
flags from the site's server, and consent with the banner),
`plovent-replay.js`, `plovent-clicks.js` (autocapture, heatmaps, dead
clicks, and the `$pageleave` of a closed tab), `plovent-errors.js` (chunk
ids and releases, frames resolved through an uploaded symbol set) and
`plovent-consent.js` (the banner with a keyboard and assistive technology:
axe-core, its accessibility tree, the live region, zoom, colour schemes and
forced colours, contrast). `plovent-live.js` visits a live site and says
what it keeps on the device, and who set it. [conformance/README.md][conformance] says how
to run each; checked on 2026-10-16 in Chrome 155, Firefox 154 and WebKit
26.6.

## Licence and docs

Apache-2.0. The docs are at [plovent.com/docs](https://plovent.com/docs).

[api]: https://github.com/plovent/plovent/blob/main/API.md
[flags]: https://github.com/plovent/plovent/blob/main/FLAGS.md
[replay]: https://github.com/plovent/plovent/blob/main/REPLAY.md
[conformance]: https://github.com/plovent/plovent/blob/main/conformance/README.md
