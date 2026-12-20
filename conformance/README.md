# conformance

Plovent, tested against **PostHog's own compliance contracts**, using
**real SDK traffic**, in both of PostHog's capture protocols: the first one,
which every PostHog SDK sends by default, and **Capture V1**
(`POST /i/v1/analytics/events`), its clean-slate replacement. What these
recordings show is what [COMPATIBILITY.md](../COMPATIBILITY.md) promises.

PostHog keeps its SDKs in agreement with a language-agnostic
[test harness](https://github.com/PostHog/posthog-sdk-test-harness): each SDK
runs through an HTTP adapter against a mock PostHog server, and declarative
contracts check what it sends. Its `capture` suite pins down the first
protocol's batches, and `capture_ai` the AI endpoint. Its `capture_v1` suite —
104 contracts, in `contracts/capture_analytics_v1_tests.yaml` — pins down
Capture V1: the
endpoint, the required headers, the `{created_at, batch}` envelope, the event
fields and `options`, the per-event results in the response, and which
failures are retried.

The harness tests SDKs, not servers, so it cannot be pointed at Plovent.
But its mock keeps every request it receives, byte for byte, and the response
it gave. So we run it unmodified, keep those bytes, and replay them through
Plovent.

```sh
pnpm test                    # includes conformance/replay.test.ts
./conformance/record.sh      # re-record every SDK
```

`replay.test.ts` replays each recorded request through Plovent and checks
it against the contract that produced it; its header says exactly what it
checks.

## The corpus

<!-- recordings:start: generated from the recordings by conformance/compatibility.ts -->
| SDK | Build | Protocol | Runs in | Contracts passed / failed / skipped | Requests | Recorded |
|---|---|---|---|---|---|---|
| posthog-js | 1.435.6 (npm) | First (v0) | headless Chrome | 26 / 1 / 0 | 42 | 2026-10-01 |
| posthog-node | 5.55.0 (npm), by default | First (v0) | Node | 35 / 0 / 0 | 54 | 2026-10-01 |
| posthog-python | 7.62.0 (PyPI), by default | First (v0) | Python | 35 / 0 / 0 | 51 | 2026-10-01 |
| posthog-go | 1.28.1 (Go modules), by default | First (v0) | Go | 30 / 0 / 0 | 51 | 2026-10-01 |
| posthog-ruby | 3.26.2 (RubyGems), its async consumer, the default | First (v0) | Ruby | 30 / 0 / 0 | 46 | 2026-10-01 |
| posthog-php | 4.14.1 (Packagist), its libcurl consumer, the default | First (v0) | PHP | 30 / 0 / 0 | 46 | 2026-10-01 |
| posthog-dotnet | 2.15.7 (NuGet), by default | First (v0) | .NET | 30 / 0 / 0 | 46 | 2026-10-01 |
| posthog-rs | 0.27.0 (crates.io), by default | First (v0) | Rust | 29 / 0 / 1 | 44 | 2026-10-01 |
| posthog-node | 5.55.0 (npm), `POSTHOG_CAPTURE_MODE=v1` | Capture V1 | Node | 100 / 0 / 9 | 131 | 2026-10-01 |
| posthog-python | 7.62.0 (PyPI), `capture_mode="v1"` | Capture V1 | Python | 100 / 0 / 9 | 128 | 2026-10-01 |
| posthog-go | 1.28.1 (Go modules), `CaptureModeAnalyticsV1` | Capture V1 | Go | 95 / 0 / 9 | 127 | 2026-10-01 |
| posthog-rs | 0.27.0 (crates.io), its `capture-v1` feature | Capture V1 | Rust | 93 / 0 / 11 | 120 | 2026-10-01 |
| @posthog/browser | 0.0.3 at posthog-js `c7bf8ca`, **unreleased** | Capture V1 | headless Chrome | 90 / 2 / 12 | 117 | 2026-10-01 |
| @plovent/browser | 0.1.0, this repository's `packages/browser` | Capture V1 | headless Chrome | 90 / 2 / 12 | 117 | 2026-10-01 |
| posthog-react-native | 5.4.2 (npm), by default | Capture V1 | Node, React Native stood in | 92 / 0 / 12 | 116 | 2026-12-17 |
| @plovent/react-native | 0.1.0, this repository's `packages/react-native` | Capture V1 | Node, React Native stood in | 90 / 0 / 14 | 115 | 2026-12-17 |
<!-- recordings:end -->

All sixteen are **wire** recordings: the SDK's own transport sent every byte,
with its own queue, retries, backoff and compression.

Replayed through Plovent, every request of the 979 contracts that passed
and sent anything is accepted; every event is stored with the uuid, name and
distinct id PostHog's mock read; the contracts' own assertions hold on the
stored events; and wherever a contract did not script the mock's answer,
Plovent's per-event answer is exactly the mock's.

Each corpus file records the harness commit it was made with and, for every
contract, the harness's own verdict, the contract's steps, every request —
method, path, query, headers, raw body — and the mock's response to it: status,
headers and body. Under Capture V1 the response is part of the protocol: it
carries a result per event, `ok`, `warning`, `drop` or `retry`, and the SDK's
next request depends on it.

Requests from a contract the SDK itself failed are kept but are not requests
Plovent must accept. Contracts that did not run are listed as skipped,
with the reason:

- **Capabilities the adapter does not advertise** — the harness's own rule,
  from each contract's `requires`:
  - Under Capture V1, no SDK sends deflate, brotli or zstd, so
    `sends_deflate_content_encoding`, `sends_br_content_encoding` and
    `sends_zstd_content_encoding` are skipped. posthog-rs's adapter takes its
    compression from `COMPRESSION` at start-up, which `record.sh` leaves
    unset, so its two gzip contracts are skipped too; every other SDK gzips.
  - The six `event_options` contracts that need the `event_options`
    capability (harness 1.11.0): that an SDK passes each option on unchanged,
    an unknown one or a lenient boolean included, and how an option and its
    legacy `$` property combine. No adapter we run advertises it yet. The
    server's reading of lenient options is tested from PostHog's own cases
    (`packages/wire-posthog/src/v1.test.ts`).
- **Settings the SDK has no option for.** Neither browser client has a
  retry-count, historical-migration or GeoIP-disable option, so `max_retries_respected`,
  `historical_migration_set_in_body` and `geoip_disable_injected_into_properties`
  are skipped (`record.sh`, `--skip-if-init`). The adapter refuses those
  settings rather than ignoring them, so a contract cannot pass by accident.

One contract failed that is not about a server: posthog-js's
`respects_retry_after_header`. posthog-js never retries a 429 — its retry
queue retries only status 0 and 5xx (`retry-queue.ts`) — so the second request
the contract expects is never sent. It is why Plovent answers an
over-quota project with a 200 and never a 429: to posthog-js, a 429 is a
silent drop.

### posthog-js

posthog-js 1.435.6, the browser SDK websites run today, in the first protocol,
the only one it speaks. `adapters/chrome/posthog-js.js` runs the published
bundle in headless Chrome with its own queue, retries and compression, and
proxies what it sends to the harness's mock byte for byte. Its traffic is gzip
labelled `text/plain`, with no `Content-Encoding` header and no `compression`
parameter, to `/e/`: nothing in the request says it is gzip, which is why this
recording matters. The adapter's header explains each difference from
PostHog's own browser adapter, which runs posthog-js in jsdom with compression
off and sends events itself.

Two of its wire paths are not in the corpus: `sendBeacon` on page unload, and
the uncompressed JSON and form-encoded base64 it falls back to when remote
config cannot be fetched. Both are covered by hand-written tests in
`packages/wire-posthog`.

### posthog-python

posthog-python 7.62.0 from PyPI, in the first protocol, its default. The
adapter is PostHog's own (`adapters/python/adapter.py`, from the SDK's
repository at its 7.62.0 tag), run by `uv` with the SDK pinned in the script's
header; it wraps the SDK's `batch_post` to note each request, and the SDK's
own transport sends it. Its AI events go to `/i/v0/ai/batch/`.

It is recorded in Capture V1 too, its client made with `capture_mode="v1"`
(the adapter's `CAPTURE_MODE=v1`). Its AI events still go to
`/i/v0/ai/batch/` then, as posthog-node's do.

### posthog-go, posthog-ruby, posthog-php, posthog-dotnet and posthog-rs

Each in the first protocol, its default, under PostHog's own adapter from that
SDK's repository, vendored beside the published package it drives:

| SDK                   | Adapter                                | Pinned by                     |
| --------------------- | -------------------------------------- | ----------------------------- |
| posthog-go 1.28.1     | `adapters/go/main.go`                  | `go.mod`                      |
| posthog-ruby 3.26.2   | `adapters/ruby/adapter.rb`             | `Gemfile`                     |
| posthog-php 4.14.1    | `adapters/php/{adapter.php,server.py}` | `composer.json`               |
| posthog-dotnet 2.15.7 | `adapters/dotnet/Program.cs`           | `SdkComplianceAdapter.csproj` |
| posthog-rs 0.27.0     | `adapters/rust/src/main.rs`            | `Cargo.toml`                  |

Each adapter's header says what was changed, and each SDK's licence sits
beside it. PostHog's adapters reference their own checkout of the SDK; ours
reference the released package, which is what a customer installs. Three of
them needed nothing else: Go, Ruby and .NET. PHP's adapter is two processes —
a Python controller driving a PHP worker over a pipe — so its controller is
vendored too, pointed at this directory's `vendor/`. posthog-rs advertises its
compression from its own start-up configuration rather than per client, so the
gzip contract is recorded as skipped rather than run against a client that
cannot answer it.

posthog-go and posthog-rs are recorded in Capture V1 too: posthog-go with
`CaptureModeAnalyticsV1` (the adapter's `CAPTURE_MODE=v1`), and posthog-rs
built with its `capture-v1` feature, into its own target directory, when its
adapter reports itself as `posthog-rs-v1`. Neither sends AI events in it.

The one SDK family left unrecorded that has an adapter is posthog-elixir: it
needs an Erlang runtime, which this machine does not have. The mobile SDKs
(Android, iOS, Flutter, React Native) would need emulators.

### posthog-node

posthog-node 5.55.0 is recorded twice: as installed, in the first protocol,
and with `POSTHOG_CAPTURE_MODE=v1`, in Capture V1 — its source says V1 becomes
the default later. The adapter is PostHog's own (`adapters/node/adapter.js`),
which advertises `capture_v0` or `capture_v1`, and `capture_ai_v0`, so the
matching suites run.

Not everything it sends is V1. `$ai_*` events stay on the v0 transport in V1
mode "until AI v1 is designed" (`packages/node/src/capture-v1/routing.ts`): a
plain `capture()` of one goes to `/batch/`, and `captureAi()` to
`/i/v0/ai/batch/`, both with the v0 `{api_key, sent_at, batch}` body. Those 5
requests are in the corpus under `capture_ai/`. Plovent also serves
PostHog's V1 AI endpoint, `/i/v1/ai/events`, but no released SDK sends there
yet, so nothing here exercises it; its tests are ported from PostHog's server.
For the same reason the harness's `capture_ai_v1` suite (1.11.0) is not
recorded: no adapter we run advertises it.

### @posthog/browser

@posthog/browser is PostHog's next browser client, `packages/browser-next` in
the posthog-js monorepo, and the only browser client that speaks Capture V1.
posthog-js itself — what websites run today — speaks only v0. @posthog/browser
is **private, unreleased and marked experimental** (0.0.3): there is no npm
package, its API and its traffic may change before it ships, and nothing in
this recording is what a website sends today. It is here because it is the
only way to hold Plovent to what a browser will send under V1.

`adapters/chrome/build.mjs` builds it from source at a pinned commit: it
fetches just the four packages it needs (`browser-next`, and the workspace
packages it imports: `browser-common`, `core`, `types`) into `.posthog-js/`,
and bundles them with esbuild into one script, reproducing the version defines
of PostHog's rslib config. To rebuild at another commit, change `COMMIT` in
`build.mjs` and re-record. Neither the checkout nor the bundle is committed.

`adapters/chrome/adapter.js` serves that bundle to a page in headless Chrome
and drives the client through its public API. How each harness action maps
onto it, and why, is in the adapter's header; in short, `init` is
`createPostHog` with analytics loaded eagerly, `capture` is `identify` then
`capture`, `flush` is `flush()`, and `reset` discards the page.

Its two failures are the same behaviour: `sends_gzip_content_encoding` and
`compressed_body_is_decompressible` send one small event, and the client only
compresses a body of 1 KiB or more (`CAPTURE_V1_COMPRESSION_THRESHOLD_BYTES`
in `capture-v1.ts`). Every gzipped request in the recording is at least 1,047
bytes before compression; every plain one at most 739.

What its events look like, compared with posthog-node's: `session_id` and
`window_id` at the root of every event; properties carry only `$device_id` and
`$groups` beyond what the caller set — no page, browser or device context,
which the client leaves to optional extensions; no `$lib` or `$lib_version`,
since both SDKs move their identity into the `PostHog-Sdk-Info` header, which
this one sends as `posthog-js/0.0.3`.

### @plovent/browser

Plovent's own browser client, `packages/browser`: a port of
@posthog/browser with what a website needs added from posthog-js — its page,
device and campaign context on every event, pageviews on single-page
navigation, `$pageleave`, and person profiles for anonymous visitors. It is
recorded to hold the port to the contracts its original passes.

`adapters/chrome/build.mjs plovent` bundles it from this repository's
source, and the Chrome adapter drives it exactly as it drives @posthog/browser
(`CLIENT=plovent`), with two differences, both of them how the client
ships: it requests remote config itself, rather than through the adapter's
loader, and its web context is on.

Its verdicts are @posthog/browser's, contract for contract: the same two
failures, from the same 1 KiB compression threshold, which the port keeps; and
the same six skips. Its events differ as a website's would: they carry
`$current_url`, `$browser`, `$os` and the rest of posthog-js's context, and the
`PostHog-Sdk-Info` header says `plovent-browser/0.1.0`.

`adapters/chrome/check-web.mjs` checks the web context itself in headless
Chrome, which the contracts do not: a page opened from a search result with
campaign parameters, a `pushState` navigation, and the tab closing must arrive
as posthog-js would send them — two `$pageview`s and a `$pageleave`, with the
URL, referrer, search keyword, campaign, device, title and previous-page
properties.

```sh
cd conformance/adapters && node chrome/build.mjs plovent && node chrome/check-web.mjs
```

The real-browser checks below run @plovent/browser's one script in the
browsers `adapters/chrome/browsers.js` launches, one after the other:
Chrome (`CHROME_PATH`, else the usual places), driven by puppeteer-core;
release Firefox (`FIREFOX_PATH`, else the usual places), driven by
puppeteer-core over WebDriver BiDi, with a profile that changes none of its
privacy defaults; and Playwright's WebKit, from Playwright's cache
(`PLAYWRIGHT_CORE`, else apps/site's playwright; nothing is downloaded).
`BROWSERS=chrome,firefox,webkit` picks them, in order, and Playwright's
`chromium` may be named too. On macOS Firefox is started through
LaunchServices (`open`): started from an agent's shell, it never opens its
BiDi port. Each prints JSON, a browser that did not launch reported as
skipped. Run them outside a sandbox, after building the library:

```sh
(cd packages/browser && node scripts/build.mjs)
cd conformance/adapters && node chrome/plovent-replay.js
```

Two things these local runs show that a deployment would not: Firefox
exposes `Server-Timing` to secure contexts only, so the site check's pages
on `http://*.plovent.test` read no Ray ID there, where `localhost`'s do; and
Playwright's WebKit, sent through the site check's forward proxy, drops what
a page sends as it unloads, so a closed tab's `$pageleave` is checked by
`plovent-clicks.js`, which needs no proxy.

`adapters/chrome/plovent-replay.js` checks @plovent/browser's session replay
in real browsers, against Plovent's edge router under `wrangler dev` on
another origin (`chrome/plovent-replay/worker.ts`). It checks that the one
script imports its recorder from beside it and that `/s/` takes a gzipped
`text/plain` POST with no CORS preflight. It reads back what Plovent kept:
console lines, network requests, a canvas, a masked input, and each
request's Ray ID, read from the `Server-Timing` the page and its API are
served with, as `@plovent/worker` names it, with no headers recorded. Then
it plays the recording back with upstream rrweb's Replayer.

`adapters/chrome/plovent-clicks.js` checks @plovent/browser's autocapture,
heatmaps and dead clicks the same way, against a project with heatmaps and
dead clicks on (`chrome/plovent-clicks/worker.ts`). Each extension imports
its module from beside the script, and that what does its work once remote
config turns it on. A click becomes `$autocapture` with its element chain
and no `$elements` list, three fast clicks a `$rageclick`, and a click that
changes nothing a `$dead_click`; the points reach the heatmaps table by
type, never as events. Heatmaps and dead clicks share the page's one
dead-click detector. The tab is closed at the end, and its `$pageleave`
arrives: Firefox cuts short the first `pagehide` listener of a closing tab.

```sh
cd conformance/adapters && node chrome/plovent-clicks.js
```

`adapters/chrome/plovent-errors.js` checks error tracking with what a build
with `@plovent/vite` leaves in a page: Plovent under `wrangler dev` with
ingest's error tracking and the API a build uploads to
(`chrome/plovent-errors/worker.ts`); a release made, a chunk built by
esbuild with the chunk-id snippet and comment, and its source map uploaded
as the chunk's symbol set, as the plugin does. Each browser throws from the
chunk uncaught, rejects a promise in it, and captures one by hand: each
`$exception` carries `$release_id` and `$cf_ray`, its frames in the chunk
carry the chunk's id from the stack that browser formats its own way, and
they resolve through the symbol set to the line that threw. The page's
handlers are in the chunk too, so every frame resolves, as in a bundled
site, and the same error is one issue in every browser; a frame in a page's
inline script, which nothing resolves, is told by its browser's own name
for it, and would split them.

```sh
(cd packages/vite && node ../../scripts/build-package.mjs)
cd conformance/adapters && node chrome/plovent-errors.js
```

`adapters/chrome/plovent-consent.js` checks the consent banner as a keyboard
and assistive technology meet it, on a site's page served by the check,
with a stand-in client that says what the visitor's consent is, in light,
dark and forced colours (Firefox launched once for each; WebKit has none),
and under a site's own `--plovent-consent-*`: axe-core finds nothing; the
accessibility tree (Chrome's own, or Playwright's ARIA snapshot in WebKit);
the live region said once, after the banner is in the page; the first Tab
reaches it, no focused control of the page is hidden behind it, Enter and
Space answer it, Escape closes it opened and focus goes back, and Tab
leaves it; it fits at 200% zoom, 320 pixels wide, and at 400%; and the
contrast of its text, buttons and focus ring. Each result lists its
`problems`; none, on 2026-10-16.

```sh
cd conformance/adapters && node chrome/plovent-consent.js
```

`adapters/chrome/plovent-live.js` visits live sites, once in each browser,
each URL tagged `?qa=browsers`: the cookies the site's server set on the
page, the cookies and storage the page leaves (names and attributes, never
values), the visitor's consent as the page's client sees it, the hosts it
sent to, and its errors. Visits only: nothing is clicked or answered. A
browser driven by WebDriver says so (`navigator.webdriver`), so Plovent's bot
filter keeps the client from capturing on a live site.

```sh
cd conformance/adapters && BROWSERS=firefox node chrome/plovent-live.js https://example.com
```

`adapters/chrome/plovent-site.js` checks a site on Workers with
`@plovent/worker`: one Worker under `wrangler dev`
(`chrome/plovent-site/worker.ts`) serving the site's page through `handle`
and Plovent's router at `/posthog`, given two subdomains by a forward proxy
in the check. A first visit keeps the visitor in the identity cookie, on the
site's top domain; the page's own requests (fetch and XHR) carry the tracing
headers and `traceparent`, a request to another origin none, and nothing
goes with a preflight. The next page, on the other subdomain, is served with
the visitor's flags by the site's server and starts as the same visitor,
asking `/flags` nothing; opting out removes the cookie, and storage off sets
none. Each page's Ray ID is read from its navigation timing. Then consent,
with the real client asking first and the banner loaded from beside the
script: nothing kept and events cookieless before an answer, the visitor's
click on Accept or Reject, the answer's cookie with its attributes and
lifetime, the identity cookie after a yes and none after a no, and the next
page not asking again.

```sh
cd conformance/adapters && node chrome/plovent-site.js
```

### React Native: posthog-react-native and @plovent/react-native

posthog-react-native 5.x sends Capture V1 by default, and so does
@plovent/react-native, this repository's client for Expo and React Native
apps (`packages/react-native`), which is @plovent/browser's core on a device.
`adapters/react-native/adapter.js` runs either in Node, whole, with its own
queue, retries and fetch, against a stand-in for React Native
(`adapters/react-native/device.js`): an iPhone in the foreground.
posthog-react-native, pinned in `adapters/package.json`, finds the stand-in
as `react-native`; @plovent/react-native, built first (`pnpm --filter
@plovent/react-native build`), is given it as its host, as its own tests give
one. Neither finds Expo's modules, AsyncStorage or PostHog's native plugin,
and neither has `CompressionStream`, which Hermes, React Native and Expo lack,
so each sends uncompressed JSON as it does on a device, and the adapter claims
no encoding. As with the browser clients, each client is pointed at the
adapter, which forwards the exact bytes to the mock and answers remote config
with Plovent's own handler; the app's life, flags and error autocapture are
off, so the contracts' events are the first; and each starts identified, so
that a new distinct id per event adds no `$identify`: @plovent/react-native
from a kept state, posthog-react-native by keeping the id and its person mode
as its `identify()` keeps them.

posthog-react-native passes every contract it runs, and skips
`max_retries_respected`: it resends between flushes, backing off, with no
retry count to set. @plovent/react-native's verdicts are @plovent/browser's,
but for the browser's two compression failures, which it skips as it claims
no encoding; it sends
to `/i/v1/b`, which the mock does not serve, and on the 404 sends the same
batch at once to PostHog's path, as to a deployment from before `/i/v1/b`,
which is what is recorded. Its events say the app and the device under
posthog-react-native's names; posthog-react-native's also carry `$lib`,
`$is_identified`, `$active_feature_flags` and `$recording_status` as
properties, and @plovent/react-native's `$device_id` and `$timezone`.

`plovent-react-native.test.ts` checks the client end to end through
Plovent's own router (its own project, `vitest.react-native.config.ts`, with
the core as the package's build takes it in): its events under its name with
the app, the device and the app's life; a client's flags from `/flags`, one
targeting the app's version; a Hermes error from cymbal's `raw_stack.txt`
made an issue, its frames resolved through the composed map uploaded under the
bundle's chunk id and the issue tied to the app's release; and what it
captured offline sent at the next launch as it was captured, with a batch sent
again after a lost answer dropped as a copy by its uuid, kept for the three
days a saved queue may send it again.

## Session replay

PostHog's harness has no session replay contracts, so replay is recorded on
its own (REPLAY.md §7), in `session-replay/`, and replayed by
`session-replay.test.ts`:

- **posthog-js 1.435.6 recording in headless Chrome**
  (`adapters/chrome/session-replay.js`, `pnpm --dir conformance/adapters
  session-replay`). A page loads `array.js` with `api_host` at its own
  `/posthog`; Plovent's remote config turns recording on, Plovent's script
  route serves the recorder posthog-js asks for
  (`/static/1.435.6/lazy-recorder.js`), from the installed package in place
  of jsDelivr. The page is clicked, typed into, scrolled, logs to its console
  and loads a second page in the same tab; every request to `/s/` is kept as
  sent: two, one session and one window. Replayed at the time each was sent,
  every one is answered as PostHog's capture answers it, every rrweb event is
  stored in order and unchanged, the clicks, console lines and pages are
  counted as the page made them, and the API plays it back.
- **The iOS and Android SDKs' golden requests**, from their own snapshot
  tests, byte for byte, with their licences beside them: posthog-ios at
  `9269f84`, posthog-android at `9812772`. Not recordings of the SDKs
  running: test vectors of the request each sends. Android's test builds its
  event without `$snapshot_source`, which capture reads as `web`, as
  PostHog's does; it is also replayed with the `mobile` its replay
  integration sets.

## Exceptions

PostHog's harness has no error tracking contracts either, so exceptions are
recorded on their own, in `exceptions/`, and replayed by
`exceptions.test.ts`, with error tracking bound as a deployment binds it:

- **posthog-js 1.435.6 in headless Chrome**
  (`adapters/chrome/posthog-exceptions.js`, `pnpm --dir conformance/adapters
  posthog-exceptions`). A page loads `array.js` with `api_host` at its own
  `/posthog`; Plovent's remote config turns exception autocapture on, and its
  script route serves `/static/1.435.6/exception-autocapture.js`. The page's
  own TypeScript, minified by esbuild with its map named on its last line and
  not uploaded, throws twice from a click, rejects a promise no one handles
  and calls `posthog.captureException`. Replayed, every exception is kept,
  each frame resolved through the map fetched from the script's URL to the
  file, line, column and function its author wrote; fingerprints are
  cymbal's `v2`, the two throws share one issue and the other errors are
  apart. The same page on a project with a suppression rule made through the
  API, served as remote config serves it, sends only what the rule does not
  match.
- **posthog-node 5.55.0** (`adapters/node/posthog-exceptions.js`,
  `pnpm --dir conformance/adapters posthog-node-exceptions`), two processes
  of its own: `captureException` twice, then an error thrown from a timer;
  and a promise rejected that no one handles. Each is sent by its own
  transport before the process exits. Every frame is kept as cymbal keeps a
  Node frame without a chunk id, and the two captures, their messages apart,
  share one issue.

## Cookieless mode

PostHog's harness has no cookieless contracts either, so posthog-js's
cookieless modes are recorded on their own, in `cookieless/`, by
`adapters/chrome/posthog-cookieless.js` (`pnpm --dir conformance/adapters
posthog-cookieless`), and replayed by `cookieless.test.ts`. posthog-js
1.435.6 loads `array.js` with `api_host` at the page's own `/posthog`,
Plovent's remote config turning flags on, for five visitors, each in a
browser context of their own: `cookieless_mode: 'always'` over two pages,
with a flag read and an event of the site's own; the same, identified by
`identify` and anonymous again on their next page; `'on_reject'` refused,
counted cookieless over two pages, then accepted, and a third page; accepted
before anything was sent cookieless; and refusing by default
(`opt_out_capturing_by_default`) over two pages, then accepted. Every request
is kept with its bytes, 55 of them.

Replayed at the time each was sent, each visitor from an address of their
own, on a day of PostHog's hash and on a day of the current scheme: every
event under the sentinel is stored under its visitor's daily hash (PostHog's
exact id on PostHog's day), with PostHog's `$device_id` and a session of the
server's, without its address or user agent and otherwise as sent; `/flags`
evaluates each cookieless request under the id its visitor's events are
under; the identify joins the visitor's hash to the person, and anonymous
again they are someone new, the flag read just before the identify, which
posthog-js sends after it, the visitor's who read it (where PostHog, counting
identifies as they arrive, makes it the next visitor's); a yes switches to posthog-js's cookie identity,
linked to nothing, as PostHog links nothing. Counting by country, the same
traffic from France is hashed with the address cut and its events cut to what
counting needs, capture and `/flags` alike, and from Germany each event is
kept on its own.

## Heatmaps

PostHog's harness has no heatmaps contracts, so heatmaps are recorded on their
own, in `heatmaps/`, by `adapters/chrome/posthog-heatmaps.js`
(`pnpm --dir conformance/adapters posthog-heatmaps`), and replayed by
`heatmaps.test.ts`. posthog-js 1.435.6 loads `array.js` with `api_host` at
the page's own `/posthog`, Plovent answering in memory
(`adapters/chrome/memory-deployment.js`) for a project opted into heatmaps,
so its remote config turns them on. A page 3000 px tall is clicked at known
places, on an element that scrolls with it and one fixed to the viewport,
rage clicked, rested on, scrolled and left by a link; the second page is
scrolled and left by the History API. Replayed at the time each was sent,
every point is where posthog-js's `_getProperties` puts it, every capture is
answered as PostHog's capture answers it, the rows kept are those PostHog's
ingestion makes (`extract-heatmap-data-step.ts`), scroll depths among them,
none as events, and the `heatmap` and `scroll_depth` questions answer as
PostHog's heatmaps API's queries do.

## Web experiments

Recorded on their own too, in `web-experiments/`, by
`adapters/chrome/posthog-web-experiments.js`
(`pnpm --dir conformance/adapters posthog-web-experiments`), and replayed by
`web-experiments.test.ts`. A running experiment and a draft are made through
the API, as a person makes them; posthog-js 1.435.6, with
`disable_web_experiments: false`, visits the page in a browser context of its
own until one visitor is in the control and another in the test variant, then
follows a preview link of the draft. What the store kept, the experiments and
their flags, is kept beside the requests, as each flag's split is drawn by a
seed the store makes at random. Replayed, `/api/web_experiments/` answers as
PostHog's view and `/flags` as PostHog's flags service, the page each visitor
saw is the one posthog-js's `_applyTransforms` makes of their variant, and
the `$feature_flag_called` it sent for each experiment's flag is kept with
the variant and counted as an exposure.

Both run Plovent in the recorder's own process, through
`memory-deployment.js`, and Chrome under its own user agent with `Headless`
taken out of it: posthog-js takes headless Chrome for a bot, and leaves a
bot's page as it is.

## Prompts

PostHog's harness has no prompt contracts either, and prompts are fetched,
not captured: the SDK asks Plovent and reads what it is answered. So
`record-prompts.ts` serves Plovent's own router over HTTP on 127.0.0.1, with
the prompts a scenario reads (`prompts.fixture.ts`), and each SDK's own
`Prompts`, driven by an adapter of ours, fetches from it through its own
transport, a step at a time (API.md §5.42):

- **posthog-python 7.62.0**, the version the capture recordings pin, by
  `adapters/python/prompts.py`, run by `uv` with the SDK pinned in its header;
- **`@posthog/ai` 8.13.3**, the newest a week old on 2026-10-07, by
  `adapters/node/prompts.js`, pinned in `adapters/package.json`.

Each fetches by name, version and label; a JSON prompt; a prompt with a
reference spliced in; from its own cache; a miss, with a fallback and
without; `get_all` over two pages and by label; and with a token lacking
`llm_prompt:read`, one never issued, and another project's token. Every
request is kept under its step, with Plovent's answer and what the SDK made
of it, in `prompts/<sdk>@<version>.json`. `prompts.test.ts` replays every
request through a deployment built the same way, at the URL it was sent to,
and requires the same answer, ids aside; and holds each step's outcome to
what the SDK should have made of it.

```sh
RECORD_PROMPTS=1 pnpm exec vitest run --project core conformance/prompts.test.ts
```

It records under vitest, which serves the router's `cloudflare:workers` from
the tests' stand-in; `RECORD_PROMPTS=posthog-python` or `posthog-ai` records
one.

## How recording works

`record.sh` runs each SDK in turn. For each, it starts the adapter on its own
port, checks the adapter reports the SDK it expects, runs the harness via
`record.py`, and stops the adapter by PID.

The SDKs are recorded pointed at the mock's root, and replayed at the same
paths under `/posthog/`, where Plovent serves PostHog's protocol.

`record.py` runs the harness exactly as PostHog does, from a checkout pinned to
a specific commit, and takes nothing released in the last week (`exclude-newer`,
held by `scripts/check-versions.ts`). The pin is harness 1.13.1, taken the day
it was released, 2026-10-01, by decision rather than a week on; its own
dependencies still wait the week. The corpus was recorded with it. It runs it with two
wrappers: one tags each request the mock records
with the contract in flight, and one keeps each contract's steps and result —
or, for a contract that sets an option the SDK lacks, records it as skipped
instead of running it. Contracts run one at a time so that tagging is
unambiguous. No Docker is needed: `uv` fetches the harness's pinned Python
and runs the Python adapter, Node runs the others, and the Chrome adapters
drive an installed Chrome (`CHROME_PATH` to override).

Things learned the hard way, recorded so nobody relearns them:

- PostHog's mock only gunzips a body when a `Content-Encoding` header says to.
  posthog-js's traffic sends none, so `record.py` sniffs the gzip magic bytes
  for the mock, as PostHog's capture server does; the corpus keeps the raw
  bytes either way.
- posthog-js only compresses once remote config says the server takes gzip,
  and the mock has no remote config. The Chrome adapter answers
  `/array/<token>/config` with Plovent's own handler, so the recording
  is of posthog-js in production mode.
- posthog-js drops every event from a detected bot, and headless Chrome is
  detected three ways (user agent, Client Hints brands, `navigator.webdriver`).
  The adapter sets posthog-js's own `opt_out_useragent_filter`, whose only
  payload effect is an added `$browser_type: "bot"` property.
- Closing a page makes posthog-js flush what it still holds, and that traffic
  would land in the next contract. The Chrome adapter gives each page its own
  path prefix and drops requests from a discarded one.
- posthog-js depends on `core-js`, whose install script pnpm blocks until
  someone decides; `adapters/pnpm-workspace.yaml` declines it, as it only
  prints a banner.

- @posthog/browser only gzips once remote config lists `gzip-js`, and it has no
  remote-config request of its own: the integrator passes a
  `remoteConfigLoader`. The adapter's loader fetches `/array/<token>/config`,
  which it answers with Plovent's own handler — so the recording is of
  the client in production mode, and checks that Plovent's remote config
  turns gzip on. Even then it only compresses a body of at least 1 KiB, so a
  batch of one small event goes uncompressed.
- It drops every event from a detected bot, and headless Chrome is detected
  twice over — `HeadlessChrome` in the user agent, and `navigator.webdriver`.
  The adapter sets its `disableBotDetection`, which does not touch the payload.
- The contracts set a distinct id per event; the client has one identity, and
  `identify()` from an anonymous one emits `$identify`. From an identified one
  it switches silently, so each page starts with an identified state.
- A proxy that forwards request bytes must not use `express.raw()`: body-parser
  gunzips any body labelled `Content-Encoding: gzip` — every compressed V1
  request — and with `inflate: false` refuses it with a 415. The adapter reads
  the raw stream.
- An adapter left running from an earlier recording will answer in place of
  the next one. `record.py --expect-sdk` refuses to record if the adapter is
  not the SDK it was asked for, and `record.sh` stops each adapter even when a
  recording fails.
- The SDKs under test are pinned to versions often only hours old, which
  the project's week's wait refuses to install. `adapters/pnpm-workspace.yaml`
  exempts PostHog's own npm packages by name, and nothing else; the Python
  adapter's uv header exempts `posthog` the same way
  (`exclude-newer-package`). Go, Ruby, PHP, .NET and Rust take no such wait.

## Credit

The harness is MIT, © 2025 PostHog Inc. (`LICENSE-posthog-sdk-test-harness`).
The node adapter is Apache-2.0, © 2020 Posthog / Hiberly, Inc. and © 2015
Mixpanel, Inc., and the Python adapter is MIT, © 2023 PostHog (part of
Hiberly Inc) and © 2013 Segment Inc.; each says so, and what was changed, at
the top of the file. The Chrome adapters, the build script and the web check
are Plovent's; the @posthog/browser source they build is MIT, © PostHog
Inc., and is fetched at record time rather than vendored. The golden requests
in `session-replay/` are MIT, © 2023 PostHog, from posthog-ios and
posthog-android. See the repository's `NOTICE`.
