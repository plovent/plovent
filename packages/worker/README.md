# @plovent/worker

Plovent in a site's own Cloudflare Worker, around each request. Cloudflare
already keeps what the Worker does: its logs and traces, and its errors,
which [Workers Issues](https://developers.cloudflare.com/workers/observability/issues/)
groups with no SDK. What Cloudflare cannot know is which of the site's
visitors a request served. This package tells it, and links back:

- **Who was served, by random ids.** The visitor's anonymous id and session
  go on the request's span as `user.id` and `session.id`, the attributes
  Issues shows beside each occurrence of an error, so an error leads to the
  person and the session recording in Plovent. Never their distinct id: see
  [Privacy](#privacy).
- **Flags without a flicker.** A visitor's flags are decided while their
  page renders and written into its head, so the page starts with them and
  asks `/flags` nothing: a returning visitor's, and a first visit's, given
  an id here where they may be kept on their device.
- **The Ray ID.** Each response names its request's Ray ID in
  `Server-Timing`, which a session recording's network capture keeps, so a
  failed request in a recording leads to what Cloudflare kept of it.
- **Page views without the browser library** (`pageviews`). For a site
  that wants its web analytics and no more, each page's view is a cookieless
  `$pageview` recorded by the site's own server: as a script of under a
  kilobyte reports it, or with no script at all, as each page is served.

[`@plovent/astro`](https://www.npmjs.com/package/@plovent/astro) adds it as
middleware, and [`@plovent/vite`](https://www.npmjs.com/package/@plovent/vite)
as TanStack Start's request middleware (`@plovent/vite/tanstack-start`), each
configured from the build; a site on either has it already. Elsewhere,
`pnpm add @plovent/worker`, and:

```ts
import { handle } from "@plovent/worker";

export default {
	fetch: (request, env, ctx) =>
		handle(request, () => app.fetch(request, env, ctx), {
			projectToken: "phc_…", // public
			host: "https://plovent.example.com", // the deployment
			release: { name: "shop", version: "1.4.0", commit: "abc123" },
		}),
};
```

Nothing here ever fails a request: what cannot be done is left undone, and
the handler's response is served.

Any other Vite site's own Worker can take its options from the build, as
the other two do: `import options from "virtual:plovent/server"` (with
`@plovent/vite`'s plugin), null where the server is to do nothing.

## Who the visitor is

`visitorOf(request, projectToken)` reads, in order:

1. **The tracing headers** `@plovent/browser`'s `tracingHeaders()` adds to the
   page's own requests: `x-plovent-distinct-id`, `x-plovent-anonymous-id`,
   `x-plovent-session-id` and `x-plovent-window-id`. posthog-js's
   `x-posthog-*` are read too, for a page still running it. A header cannot
   say the visitor is identified; the cookie, where it names the same
   visitor, can.
2. **The identity cookie** `@plovent/browser`'s `identityCookie()` keeps, on
   a page's own first request, which carries no headers:
   `plovent_<project token>`, with the anonymous id of a visitor who signed
   in. Its session only while it is alive by the client's rules: 30 minutes
   idle, 24 hours at most.
3. **posthog-js's cookie**, `ph_<project token>_posthog`, for a site moving
   from it. It keeps no anonymous id for a visitor who signed in.

Ids are stripped of control characters, and one over 200 characters is no
id; posthog-js's cookieless sentinel, `$posthog_cookieless`, is no one's. A
first visit has none of these: no visitor, unless one is made here
([A first visit's page](#a-first-visits-page)). Nor does a visitor whose consent
cookie (`__ph_opt_in_out_<project token>`) says they opted out, or whose
browser sends Global Privacy Control; and the cookies are not read of a
visitor who must be asked and has not said yes (below).

## Consent

`handle` reads the visitor's consent as the site's browser library keeps it
(`consentOf`):

- **Their answer**, from its cookie, `__ph_opt_in_out_<project token>`: `1`,
  `true` or `yes` a yes; `0`, `false` or `no` a no, as posthog-js reads it.
  **Global Privacy Control** (`Sec-GPC: 1`) is a no, whatever the cookie says:
  no one is named, and no cookie of theirs read.
- **Whether they must be asked**, for one who has not answered, on a page's
  first request: decided here, for their country (`request.cf.country` or
  `CF-IPCountry`), by the project's rule (`consentRequirement`), which its
  remote config carries (`consent.rule`) and the Worker keeps per isolate
  for as long as the deployment says it may be kept (5 minutes), had again
  behind the pages. Nothing is waited for: before the rule is had, on a cold
  isolate's first pages, the visitor is taken as one who must be asked, and
  their browser decides.

Their identity cookie is read only after a yes, or where no one need ask.
The page is told what was decided, `__PLOVENT_BOOTSTRAP__.consent = {
required, country }`, so the browser starts with it rather than waiting to
hear. Where the Worker keeps the local flags feed
([A returning visitor's page](#a-returning-visitors-page)),
it says `count` beside them for a visitor who has not answered: how they
are counted before they answer (`hash`, `cookie` or `pages`, as remote
config's `consent.count`), by the feed's consent rule and strict countries
(`countingOf`), whether or not the project has flags; and `before_answer`,
which way the project counts (`hash`, as PostHog's cookieless mode counts
everyone, the project's default, under which `count` is `hash` for every
country; or `by_country`, which a feed from a deployment before the
setting is read as). The browser then
holds nothing back to hear it: its first events and its first `/flags`
request go at once, with the count cookie's id where it counts them and
with none elsewhere, where they would wait for remote config, one request.
The feed is read as kept, never waited for: before it is had, on a cold
isolate's first pages, or where the Worker may read none (no `Site`
binding and no `PLOVENT_FLAGS_TOKEN`, or `localFlags: false`), the page
says `required` and `country` alone and the browser waits as before. A
strict country's is said `pages` whatever the project's
`consent_strict_counting`, which the feed does not carry: no id is made
either way, and remote config, read behind the page, says which. It is the
visitor's country's, as `required` is, so the page it is written into is
one visitor's, `Cache-Control: private`, and a page kept by its variants
([A page showing a variant](#a-page-showing-a-variant)) is kept without
it. `bootstrapFor` says it too; `consentOf` alone, which reads no feed,
leaves `count` undefined.

Flags are written in only for a visitor with an identity of their own:
the server never asks `/flags` for the sentinel, which the deployment would
hash as the server, not the visitor. Nothing here writes a cookie but a
first visit's identity cookie, where they may be kept
([A first visit's page](#a-first-visits-page)).
`consent: { ask: "required" }` or `"none"` decides without asking;
`consent: false` reads the cookie whatever the answer, but for a no.

## On the span

`annotateSpan(visitor, options)` sets, on `tracing.getActiveSpan()` from
`cloudflare:workers` (the request's root span):

| Attribute | What it is |
| --- | --- |
| `user.id` | The visitor's anonymous id, which Issues shows per occurrence |
| `session.id` | Their session, where it is alive |
| `plovent.identified` | Whether the visitor has signed in |
| `plovent.window_id` | The browser tab, where the page said |
| `plovent.release` | `name@version`, or the version alone |
| `plovent.commit` | The release's commit |

`user.id`, `session.id` and `plovent.window_id` are set only where they are
random ids, version 4 or 7 UUIDs as the browser library and posthog-js make
them (`isRandomId`); where one is not, or is unknown, it is left off.

Turn on traces and Issues in the site's `wrangler.jsonc`:

```jsonc
{
	"observability": {
		"traces": { "enabled": true },
		"issues": { "enabled": true }
	}
}
```

The span API (`tracing.getActiveSpan()` and `setAttributes`) is in workerd
since 2026-09-04, and Cloudflare announced it on 2026-09-25. On an older
runtime, or outside Workers, nothing is set and nothing fails. Locally,
workerd gives no span for the invocation itself (`getActiveSpan()` is
undefined outside a span the code started) and records nothing, so what
Issues and traces show is checked on a deployment; the tests check the
attributes reach a real span (`test/handle.test.ts`).

## Privacy

Cloudflare keeps what a Worker's spans carry, in its traces and its Workers
Issues occurrences, until they expire, and what the Worker logs in Workers
Logs. Nothing deletes a single record there sooner, so no erasure in
Plovent reaches them. This helper gives Cloudflare random ids only, whose
one link to a person is Plovent's:

- **Never the distinct id**, which may be an email or the site's own user
  id. `user.id` is the visitor's anonymous id: a random UUID (version 7; 4
  from its first releases) the
  browser library made on their first visit, and again at each `reset()`
  and whenever a signed-in visitor is identified as someone else, merged
  into their person when they sign in. Not the device id, which a
  `reset()` keeps: on a shared device it would tie each later visitor to
  the first. Ids that are not random are not set at all: an email, a user
  id, or a UUID made from a name (versions 3 and 5), which anyone with the
  name can make again.
- **Plovent maps them back, and an erasure stops it.** Plovent finds the
  person through its own records: the anonymous id merged into the person,
  their events, recordings, and error tracking's joins. Erasing the person
  ([API.md §7.4][api]) deletes those records. What stays at Cloudflare until it
  expires is a random id that leads to no one through Plovent. The
  erasure's answer names it (`external`).
- **What Cloudflare keeps for itself** is beyond this helper: each request's
  URL, user agent, country and headers such as `Accept-Language` are on its
  root span whatever is set. Keep personal data out of URLs.
- **How long.** As Cloudflare's documentation stated it on 2026-10-09,
  traces and Issues' occurrence details are kept 7 days, and Workers Logs
  3 days on the Free plan and 7 on Paid. From 2026-12-01, Free keeps logs
  7 days, and Paid may keep logs and traces longer, up to a year, where a
  site chooses it.
- **Opting out.** `@plovent/browser` keeps the visitor's answer in a
  first-party cookie where it handles consent (`consent`, the default with
  `@plovent/vite` and `@plovent/astro`), which the Worker reads (above), and
  in the page's storage otherwise, which a server never sees. Either way,
  on opting out it deletes its identity cookie and stops its tracing
  headers, so its visitor is no one: no attribute is set, and no flags are
  written into their page. posthog-js keeps consent in localStorage, and
  its cookie and tracing headers go on after an opt-out. Only where it is
  set to keep consent in a cookie
  (`opt_out_capturing_persistence_type: 'cookie'`, under the default name
  `__ph_opt_in_out_<project token>`) does the server see it, and then its
  visitor is no one too.
- **posthog-js pages.** posthog-js sends no anonymous id once a visitor has
  signed in, so their spans get `session.id` and no `user.id`.
- **Logs are the site's own.** Workers Logs keep what the Worker writes to
  the console. Never log a distinct id, an email, the identity cookie or a
  request's `Cookie` header: Cloudflare keeps the line until it expires.
- **Turning it off.** `@plovent/astro`'s `server: false` adds no
  middleware. With TanStack Start, leave `ploventRequest` out of
  `requestMiddleware`. With `handle`, `tracing: null` keeps the flags and
  the Ray ID and sets nothing on a span. Or keep Workers traces and Issues
  off in `wrangler.jsonc`, or sample them (`head_sampling_rate`).

## A returning visitor's page

For a `GET` of a page (`Sec-Fetch-Dest: document`, or an `Accept` of
`text/html`) from a known visitor whose identity may be read (above), with
`host` set, `handle` asks the
deployment's `/flags` for them (`bootstrapFor`, which is `fetchFlags` from
`@plovent/browser/flags`) while the handler renders. `injectBootstrap` then
writes `<script>window.__PLOVENT_BOOTSTRAP__=…</script>` first into the
page's `<head>` as it streams (`HTMLRewriter`), under the page's CSP nonce
where its `Content-Security-Policy` has one. The head waits at most
`bootstrap.timeoutMs` (150) for the flags; past it, or on any failure, the
page goes without, and the browser asks as on a first visit.
`bootstrap.flagKeys` asks for fewer; `bootstrap: false` turns it off.

**The page is one visitor's, and says so.** A page that may be written with
a bootstrap, a visitor's id and flags or what their country asks of consent
and how it counts them,
goes out with `Cache-Control: private` (`oneVisitors`): what the handler set
is kept but for `public` and `s-maxage`, a page that set nothing says
`private`, the headers a CDN reads first are dropped (`CDN-Cache-Control`,
a vendor's own such as `Cloudflare-CDN-Cache-Control`, `Surrogate-Control`),
and a strong `ETag` is made weak, the body being no longer the bytes it
named. So no shared cache, another CDN in front of the Worker or the site's
own `caches.default` around `handle`, gives one visitor's page to the next.
The headers go before the head is written, so a page whose flags were asked
and then failed is private too. A page nothing can be written into keeps its
headers: a first visit where consent is not handled, or before the project's
rule is had; and, with no consent to tell, a known visitor's where the
project has no flags, the feed is not had yet, or `/flags` failed a moment
ago.
Cloudflare's own cache does not sit in
front of a Worker, so most sites see no change; `bootstrap: { cache: "keep"
}` leaves the headers as the handler set them, for a site sure that nothing
shared stores its pages.

**Decided here, never waited for.** Where the Worker may read the project's
local flags feed, `GET /v0/flags/local` ([API.md §5.46][api]), a page's flags are
decided in the Worker itself, by the deployment's own code, as PostHog's
server libraries evaluate locally:

- **Who may read it.** Through a service binding to the deployment's `Site`
  entrypoint (below), with no token: only the account's own Workers can
  hold one. Or over the internet with a token holding `feature_flag:read`
  (PostHog's `local_evaluation` preset), `env`'s `PLOVENT_FLAGS_TOKEN` by
  default, a secret: `wrangler secret put PLOVENT_FLAGS_TOKEN`. Issue it
  with `"expires_at": null` ([API.md §8][api]): tokens otherwise end after 90 days,
  and when this one did, nothing would say so, as each page would quietly
  go back to asking `/flags`. Revoke it by hand when the site goes.
- **Kept per isolate, refreshed behind the pages.** Had the first time a
  page wants it, and again every 30 seconds (`LOCAL_FEED_TTL_MS`,
  posthog-node's polling interval), with its ETag; a page uses what is kept
  meanwhile, and never waits for a refresh. A cold isolate's first pages go
  without while it is had, and their browsers ask. So do the pages of a feed
  kept five minutes past its 30 seconds (`LOCAL_FEED_STALE_MS`, as long as
  the deployment answers its own copy of a project's flags stale): on a site
  no one asked a page of for longer, or behind a deployment that would not
  give the feed again, a flag rolled back since is not served from it, and
  nothing is decided here until it is had again.
- **The same answer as `/flags`.** The flags, their rollouts, experiments
  and a carried visit's buckets (`k` in the identity cookie, opened with the
  project's own key, which the feed gives) are decided by `/flags`' code, for
  the request the page would have sent, placed where the visitor is. A flag
  that needs the stored person, a cohort or a stored group, and every flag
  depending on one, is left out for the browser to ask: never a call per
  page from here. The page says so (`partial: true` in its bootstrap), so
  the browser starts with what was decided, keeps what it held of the flags
  left out, and asks `/flags` behind it, its answer laid over. A visitor in
  groups, which the cookie does not name, is asked for by their browser the
  same way.
- **Where it cannot be read** — no binding nor token, a binding to the
  deployment's default entrypoint, a deployment without it, or
  `localFlags: false` — each page asks `/flags` while it renders, as below,
  said once.

The consent decision waits for nothing either: the project's rule
(`consent.rule` in its remote config) is kept as the feed is, and decides
for any country (`consentRequirement`). Before it is had, a visitor who has
not answered is taken as one who must be asked: their cookie is not read,
and their browser decides.

Without the feed, three guards keep a page from waiting on what it does not
need:

- **No flags, no wait.** `/flags` is not asked for a project whose remote
  config says it has no active flags (`hasFeatureFlags`): what it said is
  kept per isolate as long as the deployment says it may be (5 minutes),
  had behind the pages (`projectConfig`). `flagsPlan(options)` says what
  the next page would do.
- **A minute's pause.** After `/flags` failed or ran out of time, no page
  asks it for a minute (`FLAGS_PAUSE_MS`), per isolate: their browsers ask.
- **At most 150 ms** (`bootstrap.timeoutMs`).
- **Not for a bot.** A page's request that says for certain it is a bot's
  (a user agent naming a crawler, an AI agent's fetcher, an automated
  browser or an HTTP library, or Cloudflare's verified bot) never asks
  `/flags`; its browser, where it runs one, is shown every
  experiment's control by `/flags` itself. With the feed, its flags are
  decided here as for anyone, but that every experiment shows it its
  control (`bot_control`): a test never shows a crawler a variant.

**Said in `Server-Timing`.** A page names Plovent's step:
`plovent;dur=<ms>;desc="consent <how>, flags <what>[, feed <age>s old]"`:
the consent decision's milliseconds; how it was had (`cached`, `assumed
required` before the rule is kept, `answered`, `set` by the site, or `not
asked`); and the flags `local` (decided here, with the feed's age), `cold`
(the feed not had yet), `asked` (the head waits for `/flags`, at most
`timeoutMs`), `none`, `paused`, `bot` or `not asked` (`withPloventTiming`).
`serverTiming: false` turns it off.

**A service binding to the deployment.** Cloudflare answers a Worker's
fetch of another Worker on its own zone, the same account's `workers.dev`
among them, with error 1042, so the site's server would get no consent
decision and no flags. Bind the deployment's `Site` entrypoint in the
site's wrangler config, and name the binding, `binding: "PLOVENT"` (from
`env`, `cloudflare:workers`' by default):

```jsonc
{ "services": [{ "binding": "PLOVENT", "service": "<the deployment's Worker>", "entrypoint": "Site" }] }
```

Every call then goes through it (`deploymentFetch`), on Cloudflare's network,
and the local flags feed needs no token. A binding the Worker lacks is said
once, and the internet used. In local development, where the deployment's
Worker is not running beside the site's, the binding answers that it has
no Worker here, and the deployment is asked over the internet instead, said
once (`bindingFetch`); deployed, a binding always has its Worker. Or add
`global_fetch_strictly_public` to the site's compatibility flags.

A framework that tracks which body is the page's own and asks to be told of
a new one is told through `derive(page, response)`: TanStack Start up to
1.168 is (`@plovent/vite/tanstack-start` passes its
`transferResponseBodyOwnership` where it has one); from 1.169 it tells by
the page's body being read, and nothing is passed.

## A first visit's page

A page asked for with no identity cookie is decided here too, so a landing
page's first visitor sees their variant in the first response, with no
flicker (`bootstrap.firstVisit`, on by default):

- **Only where they may be kept** on their device, as the browser library
  would keep its own visitor (`mayKeep`): they said yes, or need not be
  asked by their country and the project's rule. Never a visitor who said
  no, whose browser sends Global Privacy Control, a bot, one who must be
  asked first, nor anyone before the project's rule is had.
- **Where the site handles consent itself** (`consent: false`), nothing
  here knows whether its own banner was answered, so no one is made unless
  the site says so (`bootstrap: { firstVisit: true }`, for a site that
  needs no consent, or answers for its visitors); a no and Global Privacy
  Control still are no one's. And never where page views are recorded here
  (`pageviews`, `@plovent/vite`'s `capture: "beacon"` or `"server"`),
  which are cookieless by the site's choice (`makesFirstVisitors`).
- **An id made here** (`firstVisitor`): a UUIDv7, as `@plovent/browser`
  makes a new visitor's. Their flags are decided for it as a returning
  visitor's are, and the bootstrap names it.
- **Kept in the identity cookie** on that response (`firstVisitCookie`):
  `plovent_<project token>`, `Path=/`, a year, `SameSite=Lax`, `Secure` on
  https, on the page's own host. The next page knows them by it before any
  script runs. The browser library takes the same visitor up, from the
  bootstrap or the cookie (`createPostHog`'s `bootstrap`, which a first
  visit starts as), and its `identityCookie()`, writing the copy it shares
  across the site's subdomains, deletes the host's own. A site wiring the
  client by hand gives it `bootstrap: window.__PLOVENT_BOOTSTRAP__ ??
  readIdentityCookie(document.cookie, token)`, as `@plovent/vite` does.
- **Only where flags are decided here or asked.** Where the project has no
  flags, or the feed is not had yet, nothing is made, and the browser makes
  its own visitor as before.
- **The page is theirs alone**, `Cache-Control: private`, whatever
  `bootstrap.cache` says: no one else may be given their id.
  `Server-Timing` says `visitor new`.

A first visit that **must be asked first**, and has not answered, is given
no id and nothing is kept: their page is decided as their browser's
`/flags` decides a cookieless visitor's, for their visit's daily hash
(`cookielessIdOf`), and written for posthog-js's sentinel, which their
browser is. An experiment that keeps visits (`visits`, [API.md §5.46][api]) shows
them a variant on the first page where the project keeps visits (the UK,
France, the Netherlands and Switzerland unless it says): drawn at random,
never by their daily id or anything of their device, and kept for the
visit in the session cookie `plovent_visit_<project token>`, which the
page sets and `/flags` reads after it. One that holds them (`control`)
gives its control, as does every one elsewhere and, where the project
counts by country, in a strict country (Germany by default); one saved with the older `visit_days`, which is no
longer taken, runs as `visits`. The page is decided as the visitor is counted
before an answer (`countingOf`, [API.md §5.46][api]): by the hash of their whole
address, wherever they are, unless the project counts by country; where it does, by the count cookie's id in
a cookie country (the UK, Italy, Spain and the Netherlands unless the
project says), the one their browser sent or one made here, which the page
then sets as `plovent_count_<project token>` (a session cookie holding a
random id and nothing else); by the hash of their address, its last part
dropped, in a hash country (France and Switzerland); and, where no visitor
is made of them (elsewhere the law asks, or unplaced), for the sentinel,
every experiment that keeps no visits holding them. The hash is worked out here, by `/flags`' own code, from
the project's own salts of the days, which the local feed carries through
the deployment's `Site` entrypoint or with a `feature_flag:read` token alike:
each derived from the deployment's daily salt for this project alone, so it
hashes no other project's visitors. Where the feed has no salt for the
visitor's day (cookieless mode off, a day salted before the deployment's
salts were each project's, or a deployment from before 2026-11-14 read with a
token), the page is told what was decided of consent, as before. What the Worker cannot see
(the browser's own time zone, a site's `$cookieless_extra`, a stateful
visitor's identifies that day) it goes without, so for those the page may
differ from what the browser's `/flags` answers. `Server-Timing` says
`visitor cookieless`.

`bootstrap: { firstVisit: false }` leaves first visits to the browser;
`true` makes them where the site handles consent itself.

## A page showing a variant

Where a page's flags are decided here, from the local feed, they are decided
before the handler is called, and `handle` gives it them (`PageContext`), so
the page renders with the variants its head is written with:

```ts
handle(request, (page) => app.fetch(request, env, { ...ctx, plovent: page }), options);
// page.variants: { "hero-test": "bold" }, the experiments shown other than their control
// page.vector:   those, as one key; "" for the control's page
// page.view():   { experiments: { "hero-test": { variant: "bold", value: "bold" },
//                  "pricing": { variant: "control", value: "control", control: true } } }
// page.snapshot(): what the head is written with, `window.__PLOVENT_BOOTSTRAP__`
```

`page.view()` (`PageView`) is what a page renders its experiments from:
each running experiment among `bootstrap.flagKeys` (every one in the feed
where none are named), at the visitor's variant where it is one of
`page.variants`, else at its control (`control: true`), with the variant's
value. It is a function of the page's variants and the feed alone, the
page's cache key, and holds nothing of the visitor's (no distinct id, consent, reason, flag
that is no experiment's, or `$request.*` value), so a page rendered from it
is anyone's shown its variants; `@plovent/vite`'s `ploventContext` and
`@plovent/astro`'s `Astro.locals.plovent` render from it, and dehydrate it
for the browser to hydrate with. Where the flags were asked of `/flags` it
is the experiments that split the visitor, and the page is never kept.
The snapshot is the visitor's own, written into their head with
`feedVersion`, the version of the local feed that decided it (its ETag's),
which their exposures name.

Flags asked of `/flags` (no local feed) are had while the page renders, and
give it no variants: it renders the control's, and the browser shows the
variant.

**What a page's flags read of its request.** A rule on `$request.*`
([FLAGS.md §3][flags]: the page's UTM tags and click id's kind, its referrer, the
visitor's country, language and device, whether they are returning or a
bot) is decided from the page's own request, as `/flags` decides its
browser's: from the local feed here, or, asking `/flags`, with the page as
`page` and what was read of the visitor's request in `person_properties`.
`returning` is true for a visitor their identity cookie named, false for a
first visit's. Where the site's browser asks `/flags` with `geoip_disable`,
`disableGeoip: true` makes the Worker read no place either (no `$geoip_*`,
no `$request.country`, `region` or `is_eu`), as `/flags` then reads none,
so the first page and the browser agree. None of it is ever part of the page's cache key: only its
variants are.

**Kept by its variants** (`bootstrap.variantCache`, on by default). A page
showing a variant that is genuinely anyone's shown those variants is kept
in the location's cache (`caches.default`) under
`<origin>/__pv/<vector>.<view>[@<deploy>]/<path>?<query>`, and the next
visitor shown the same variants is served it without the handler. The
vector is the experiments shown other than their control, `key:variant`,
sorted, as JSON, base64url (`variantVector`), as Vercel's precompute and
Contentful's rewrites key a variant's page by the variants in its path. The
view is the digest of what the page could render of them (`viewDigest`):
`page.view()`'s experiments, each with its variant, value, payload and
control, as JSON with sorted keys, SHA-256, its first 16 bytes base64url.
So a flag edit that changes what a kept page could render (a variant's
value, an experiment launched or ended among the page's) makes it a page of
its own as soon as the edited feed is had (30 seconds at most), never the
old page for its `s-maxage`; an edit that changes none of it (a rollout, an
experiment outside `bootstrap.flagKeys`) leaves the page kept. A page is
kept only where all of this holds:

- **The handler says it may be shared** (`storable`): a 200 of HTML,
  `public` or `s-maxage`, none of `private`, `no-store` or `no-cache`, a
  lifetime for a shared cache (`s-maxage`, else `max-age`) that is not
  none, no `Set-Cookie`, a `Vary` of the encoding at most. That is the
  handler's opt-in; nothing else is kept. `public, max-age=0`, what
  Cloudflare's static assets send by default, is stale at once and
  `caches.default` would keep none of it, so it is not kept, and
  `Server-Timing` says nothing of keeping it.
- **It was rendered from the variants alone**: from `page.variants` or
  `page.view()`. A handler that read the visitor's snapshot
  (`page.snapshot()`: their id and every flag of theirs), before returning
  or while the page streamed, made the page theirs, and it is never kept.
  It is decided once the whole page is had. `@plovent/vite`'s
  `ploventContext` and `@plovent/astro`'s `Astro.locals.plovent` read the
  view, so their pages are kept; one that names a flag that is no
  experiment's to render on its server (`ploventContext`'s `flags`, or
  `Astro.locals.plovent.snapshot()`) reads the snapshot, and is its
  visitor's own.
- **The request carries nothing of the site's own** (`carriesCredentials`):
  no `Authorization`, and no cookie of the site's. Plovent's own
  (`plovent_<token>`, `__ph_opt_in_out_<token>`, posthog-js's
  `ph_<token>_posthog`) and Cloudflare's (`__cf_bm`, `_cfuvid`,
  `cf_clearance`, `__cflb`) are not, nor are the well-known analytics and
  ad cookies a page's scripts set and no server renders by
  (`ANALYTICS_COOKIES`): Google Analytics' (`_ga`, `_ga_*`, `_gid`,
  `_gat*`, `__utm*`), Google Tag Manager's (`_dc_gtm_*`) and Google Ads'
  (`_gcl_*`), Meta's (`_fbp`, `_fbc`), Microsoft's UET (`_uet*`) and
  Clarity (`_clck`, `_clsk`), Hotjar's (`_hj*`), HubSpot's (`hubspotutk`,
  `__hs*`), TikTok's (`_ttp`, `ttcsid*`), Reddit's (`_rdt_uuid`,
  `_rdt_cid`), LinkedIn's Insight Tag (`li_fat_id`, `li_giant`),
  Pinterest's (`_pin_unauth`), Snap's (`_scid*`, `_sctr`), Segment's
  (`ajs_*`), Mixpanel's (`mp_*_mixpanel`), Amplitude's (`amp_*`, `AMP_*`),
  Heap's (`_hp2_*`) and Matomo's (`_pk_*`), so a paid landing page's
  visitors, nearly all of whom carry some, are still served it.
  `bootstrap.variantCacheCookies` adjusts it: `{ ignore: ["theme",
  "ab_*"] }` passes over more of the site's own that its pages are not
  rendered by, and `{ reads: ["session", "auth_*"] }` names the cookies
  its handler does read, when only those count (a name ending in `*` is a
  prefix). A handler that reads one of the analytics cookies (to send
  Meta's Conversions API an event as it renders, say) names it in
  `reads`. A request with a session cookie is neither served a kept page
  nor has its page kept, as a shared cache passes such a request by
  (Varnish's built-in rule): a signed-in visitor gets their own page, and
  the handler's sign-in checks and redirects run for them.
- **No script runs under a nonce**: not where the Worker is given one
  (`nonce`), its policy names one (`'nonce-…'` in `Content-Security-Policy`
  or its `-Report-Only`), or an element of the page carries one, as a
  policy set outside this writes: a nonce is one request's.

What is the visitor's own, their bootstrap and a first visit's identity
cookie, is added on the way out, per request, and never kept. Each deploy
keeps its own, so none is served a page kept by the one before, whose
hashed assets are gone: the key's `<deploy>` is the release's name and
version, its commit, and the build's own id (`buildId`), those given;
`@plovent/vite` gives the commit and a new build id each build. A Worker
of its own should give `release` a commit, or `buildId`, that changes with
each deploy: a version alone may be a `package.json`'s.

The key's query leaves out the ad click ids (`gclid`, `fbclid`, `msclkid`
and the rest of `$request.click_id_kind`'s), each one click's own: kept by
them, no paid visitor would be served a kept page and every click would
write one. No page is rendered by a click's id, and one that writes it (a
canonical link of its own address, say) is never kept. A campaign's UTM
tags stay in the key: a campaign has few values, each kept once, and a
page may be rendered by them.
`Server-Timing` says `variant hit`, or `variant miss` for a page rendered
to be kept once whole.

- **The control's page is the handler's**, as it was: never kept here,
  whatever caches it before.
- **At most 16 pages besides the control's a route** (`MAX_VARIANT_PAGES`):
  where a route's running experiments could make more (the product of
  their variants, less the control's), none is kept, said once in words,
  and `Server-Timing` says `variant over cap`. A route's experiments are
  those of `bootstrap.flagKeys`, else every one in the feed, until a build
  says which flags each route reads.

## Generative Slots

A site's build says which routes render each of its slots, and renders each
live slot variant of a prerendered page into a fragment (`@plovent/vite`'s
README, "Generative Slots"); `slots` gives it `handle` (`SlotManifest`,
`plovent/slots.js` beside the Worker, which `@plovent/vite/tanstack-start`
and `@plovent/astro` pass on themselves):

```ts
handle(request, next, { ...options, slots: await slotData() });
```

- **The route map.** A slot experiment (one whose variants' values name a
  slot, `{ slot, … }`) whose slot the catalogue routes only elsewhere is
  left out of the page's view, its variants and vector, and the pages its
  route is counted to make (`offRouteFlags`), so a route is kept as as many
  pages as its own experiments make and `MAX_VARIANT_PAGES` counts those.
  Routes are read as TanStack Start and Astro write them, below the site's
  base path (`slots.base`: `/docs` of `/docs/pricing`; a path outside it
  is any page): `/posts/$id`, `{$id}`, `{-$lang}` (one segment or none),
  `file-{$id}.json`, `/docs/$` (the rest, none or more), a pathless
  layout's `_auth` and a group's `(app)` no part of the path, an un-nested
  `posts_` its parent's path, Astro's `/blog/[slug]`, `[lang]-[v]` and
  `[...rest]`, and `*` every route. An index route (`/posts/`, `/`) is its
  own page alone; any other may be a layout, so it is its subtree too
  (`/posts` of `/posts/42`, `/_auth` of every page), save where the build
  wrote it as its route tree's pages (`@plovent/vite`'s, `/_auth/` and
  `/_auth/dashboard/`). One written otherwise is taken to be any page, so
  a slot is never left out of one it may be on. Every experiment that is
  no slot's, and a slot the catalogue does not route, is on every page, as
  without it. A slot whose fragments the build left out of a prerendered
  page (`slots.left`) has its experiment left out of that page so too.
- **A prerendered page** with slots is had from the static assets (the
  binding `slots.binding` names, `ASSETS` unless it says; the Worker runs
  first for it), asked for whole (no `If-None-Match`), and each
  `<plovent-slot data-slot>` is given the fragment the build rendered for
  the spec hash of the value the page's view shows (`slotSwaps`, the
  control's too), place by place, its `data-spec` set (`swapSlots`,
  `HTMLRewriter`), and its `ETag` and `Last-Modified` dropped. The same
  value goes into the page's head, `window.__PLOVENT_BOOTSTRAP__.slots`
  (`{ [slot]: { flag, variant, value } }`), which the browser renders the
  slot with, so markup is never swapped without its props. A variant with no
  fragment (made or changed since the build, or refused by its schema
  there) is shown as built, the control, nothing is written and no exposure
  reported: `Server-Timing` says `slots hero slot_fragment_missing` (and
  `slots hero swapped` for one swapped), said once in words too. A slot
  within another that is swapped (`slots.nested`), whose fragment renders
  it as the code's own props, is swapped nowhere on the page and written
  nowhere in the head, so the browser hydrates the markup sent and reports
  it to no one: `slot_nested`. A page the framework wrote without the
  site's base (TanStack Start's prerender does) is found below it and had
  from the static assets at its file's path. A page so
  served is kept by its variants as any page, where its headers let a
  shared cache keep it (`s-maxage`; the static assets' own `max-age=0` keeps
  none), its view's digest covering each value, so each fragment.
- **A slot's images** ([API.md §5.52][api]) are served from the site, never
  from the deployment: `/_p/a/<sha256>.<ext>` (`SLOT_ASSET_PATH`, whatever
  `firstParty` says) is had once a location from the deployment's
  `GET /v0/slots/assets/<id>?token=<projectToken>`, through the `Site`
  binding or over the internet to `host` (no secret: the name is its bytes'
  hash), its bytes checked against the name (else 502, nothing kept), and
  kept a year in `caches.default`, `immutable`, `nosniff`. A route of the
  site's own at that path is never reached.
- **A slot holding the page's largest paint** (`defineSlot({ lcp })`, in
  the slot data as `lcp`) gets `<link rel="preload" as="image" href="/_p/a/<id>"
  fetchpriority="high">` first in the `<head>` of each page whose view shows
  a variant of it, on its route: that variant's first asset, with
  `imagesrcset` and `imagesizes` where the slot asks Cloudflare Images for
  `widths` (`slotImagePreloads`). Written on the way out, so a kept page
  has it too; none for the control, whose image is the code's own.
  `@plovent/worker/slot-images` holds the pure part (`slotImage`,
  `slotImagePreload`, `SLOT_IMAGE`), which `@plovent/vite/slots` re-exports.

## A preview link's page

A preview link (`POST /v0/flags/{key}/preview`, the MCP server's
`preview_url`, or the app's flag and experiment pages; [API.md §5.46][api]) is the
site's page with `__plovent_preview=<token>` in its query: it shows one
variant of a flag's experiment, a draft's too, to whoever opens it, so an
approver sees it on the real site with no account anywhere. The Worker
checks the token with the project's preview key, which the local flags
feed carries (through the `Site` binding or with `PLOVENT_FLAGS_TOKEN`), so
nothing is asked per page; on an isolate that has no feed yet, the
preview's page waits for it at most 2 seconds, where a visitor's page never
waits. Shown:

- **The variant over the visitor's own**: the handler is given it in
  `variants` (none where it is the control, whose page is the handler's),
  and the page's bootstrap carries it as `preview`, the record as `/flags`
  would have it, its reason `preview`. The visitor's other flags are
  decided as ever. The browser library lays it over whatever `/flags`
  answers, keeps none of it, puts none on an event's `$feature/…`, and
  reports no exposure; `<Experiment>` and `<Exposure>` read it and report
  nothing.
- **Kept across the site's pages** by the `plovent_preview` cookie
  (`HttpOnly`, `SameSite=Lax`, an hour, or the link's own lapse if sooner).
  Opening the link sets it and answers a 303 to the same page without
  `__plovent_preview` (its other query kept, `Referrer-Policy:
  no-referrer`), so the token never stays in the address bar, the history,
  a `Referer` or an event's `$current_url`. A token that shows nothing is
  redirected the same with no cookie. One redirect only: the page it lands
  on has no token, so a browser refusing the cookie sees the page as its
  own and is never sent round again.
- **Never the variant cache's**: neither served a kept page nor kept, nor
  any page asked with a preview's query or cookie.
- **Its own visitor's, out of search**: `Cache-Control: private, no-store`,
  `X-Robots-Tag: noindex`.
- **A bar** at the end of the body, fixed to the bottom of the viewport and
  out of the page's flow: "Previewing `flag` = `variant` · Exit". A
  non-modal `<dialog open>`, hidden by its button with no script
  (`method="dialog"`), styled under the page's nonce where it has one. Exit
  is the page with `__plovent_preview=exit`, answered with a 303 to the page
  without it and the cookie forgotten.

A token that is forged, for another project, names no variant the flag has,
or has lapsed shows nothing: the page is the visitor's own, as if it were
not there, and a cookie holding it is forgotten. `Server-Timing` says
`preview shown`, `invalid`, `expired`, or `unchecked` (no key in the feed,
or no feed in time).

## Page views without the browser library

`pageviews` records page views on the site's own server, each a cookieless
`$pageview`, for a site that wants its web analytics and no capture script
in its pages: `@plovent/astro`'s and `@plovent/vite`'s `capture: "beacon"`
and `capture: "server"` set it up. A page that runs the browser library's
capture as well would be counted twice.

- **`"beacon"`: each page reports its own view** to the first-party path's
  `/v` (`pageviewBeacon`), with `@plovent/browser/beacon`'s script, about a
  kilobyte: its URL, referrer and title, and nothing it would read of the
  device (no time zone, screen or viewport), and the count cookie's id
  where the visitor has one (`c`, carried as `$count_id` where the
  request's own cookies do not; this Worker answers none for a beacon, but
  sets the cookie on the page itself, below). Every
  view, a single-page app's own navigations, a page shown again from the
  back-forward cache and a prerendered page once shown among them, whether
  this Worker served the page or not, as a static page from the Worker's
  assets is not. Only a page of the site's own, whose host is the one the
  beacon came to, sent from a page of the site (its `Origin`), is taken,
  the one host or the other with or without `www.`; anything else is
  answered 400. It is recorded for this Worker's project, whatever project
  the beacon names. Crawlers that run no JavaScript send none. A site with
  no Worker of its own has the deployment record its beacon's views instead
  (`/posthog/v`, [API.md §5.46][api]).
- **`"requests"` (or `true`): each page this serves** is a view, with no
  script in the page at all (`wantsPageview`): a `GET` for the page itself
  (`Sec-Fetch-Dest: document`, or an `Accept` of `text/html` from a browser
  that sends no fetch metadata), answered with a 2xx and HTML. Not a page
  loaded in a frame, a redirect, an error page, or a prefetch or prerender
  (`Sec-Purpose`, and the older `Purpose`, `X-Purpose` and `X-Moz`), which
  may never be seen. Its title is read from the head as the page streams
  past (`HTMLRewriter`; at most 5 seconds' wait, else none). It cannot see
  a single-page app's own navigations, which ask the server for no page (a
  TanStack Start site's views after the first, an Astro site's with its
  client router), a page restored from the back-forward cache, a
  prerendered page later shown, or any page served without running the
  Worker: a static page from a Worker's assets, and an Astro site's
  prerendered pages, which Astro serves without its middleware. A beacon's
  view is answered 204 and dropped, not passed on to the deployment,
  which would count it again.
- **Cookieless.** The event names no one: posthog-js's sentinel,
  `$posthog_cookieless`, and `$cookieless_mode: true`, as the browser
  library sends a visitor's events before they may be kept on their device.
  The deployment works out their distinct id and session from a daily
  salted hash of their address and user agent ([API.md §5.46][api]), as for those
  events, so nothing is written on the visitor's device. Where the visitor
  must be asked and the project counts by country (`consent_before_answer:
  "by_country"`; unless it says, everyone is counted by that hash and the
  view kept whole), it keeps only what counting needs (the page without its
  query, the referrer's site, no campaign), and counts them as their
  country's regulator accepts: by that hash with the address's last part
  dropped in France and Switzerland, by the count cookie's id, which the
  view carries as `$count_id`, in the UK, Italy, Spain and the Netherlands
  (a visitor's page with no count cookie gets one made here and set on it,
  `plovent_count_<project token>`, which its view and its beacon's sends
  after it carry, so the first page counts too; by the local flags feed's
  rule and strict countries, flags or none, and not before the feed is had),
  and elsewhere the law asks, a strict country among them, each view on its
  own, with no visitor, or none. Whether such counting needs consent itself depends on the
  country ([API.md §5.46][api]). A visitor who said no, by the consent cookie, is
  never recorded, from a page served or from its beacon, whoever handles
  consent; one whose browser sends Global Privacy Control is recorded as
  anyone is, cookieless, as it opts out of selling and sharing, not of a
  site counting its own visits, unless the project takes it as a no where
  they would be asked (`consent_privacy_signal: "refuse"`, its rule as
  remote config carries it), when nothing is recorded.
- **What it carries**, named as the browser library's web context names
  them (`pageViewProperties` from `@plovent/browser/page-view`): the page's
  URL, host and path, and its title; the referrer and referring domain
  (`$direct` for none), the URL's campaign parameters and a search engine's
  keyword; the browser, its version, the system and device, from the user
  agent; the language asked for first; and the time zone Cloudflare placed
  the visitor in (the beacon sends none, nor a screen or viewport; one that
  did, an older one, is still read). `$lib` is `plovent-worker` for a page served,
  `plovent-beacon` for a beacon's view, as the deployment names those it
  records. Not how far the page was scrolled, how long it was viewed, or the
  page before it.
- **How it goes:** to the deployment's `/posthog/batch/`, as first-party
  capture does, through `binding`, else over the internet with
  `proxySecret`, with the visitor's address, user agent and where
  Cloudflare placed them, so it is counted, located and filtered for bots
  as theirs, once the page or beacon has been answered (`waitUntil`). Never
  over the internet without the secret, where the deployment would take the
  site's Worker for every visitor; with neither, it says what to set, once,
  and sends nothing. The page is served whatever happens.
- **What needs the browser library:** clicks, errors, recordings, flags in
  the page, and everything else that happens in it.

## Markdown for agents

A page's Markdown, made here from the HTML the site rendered for it, so it
says what the page says and nothing written for agents alone (`markdown`,
on unless `false`):

- **By negotiation.** A request whose `Accept` prefers `text/markdown` to
  `text/html` (a tie is Markdown's) is answered Markdown at the page's own
  URL, with `Vary: Accept`. Every HTML page gets `Vary: Accept` and a `Link`
  naming its Markdown.
- **At `<path>.md`** (`/pricing.md`, `/docs/index.md`), where the Worker's
  fetch handler is wrapped in `serveForAgents(request, handler, options)`,
  as a framework's middleware runs after its router: `@plovent/astro/worker`
  does it, and `@plovent/vite/tanstack-start`'s `ploventFetch` for a server
  entry. It answers with `X-Robots-Tag: noindex` and `Link: rel="canonical"`
  to the HTML, so no search engine indexes a copy. It also counts
  `/llms.txt` where the Worker serves it. A `.md` path with no page behind
  it (`<path>` answering anything but 200 HTML or Markdown) is the site's
  own: the handler is asked for it as it came, so a `README.md` or a
  Markdown route of the site's is served as before. A site that serves its
  own `.md` beside each page sets `markdown: { paths: false }`.
- **What it holds**, as Cloudflare's Markdown for Agents documents its own:
  frontmatter of the title, description and image the page's meta tags say;
  the page's `<main>` (else its body) without navigation, the site's header
  and footer, forms, scripts and styles; its JSON-LD as one fenced block at
  the end. At most 6 MiB of HTML (`maxBytes`), past which the HTML is served.
- **`Content-Signal`** on each Markdown response the page set none on:
  `search=yes, ai-input=yes, ai-train=no` unless `contentSignal` says
  (`false` for none). Cloudflare's converter's default is
  `ai-train=yes, search=yes, ai-input=yes`.
- **Experiments**: a bot's Markdown shows every experiment's control, as its
  HTML does; a person's browser asking for Markdown, its own variants. The
  variant cache keeps HTML alone, and a kept page's Markdown is made from it.
- **Counted** at the deployment beside pages served, by agent and how each
  was known (Cloudflare's signed agents and verified bots, a Web Bot Auth
  signature nothing checked): `web_ai_bots`' `agents`. Never a page view.

Only what reaches the Worker: a prerendered page served from the static
assets first needs `assets.run_worker_first`. On a Pro or higher zone,
Cloudflare's own converter (`content_converter`) is the other way; whether it
converts a Worker's response its docs do not say.

## Forms

A page's own HTML form, posted to the site's address, checked here and
kept in your account ([API.md §5.65][api]). Make the form at the deployment
(`POST /v0/forms`, or your agent's `save_form`), then:

```html
<form method="post" action="/_p/f/contact">
  <input name="email" type="email" required>
  <textarea name="message"></textarea>
  <input type="hidden" name="_next" value="/thanks">
  <input name="_gotcha" tabindex="-1" autocomplete="off" style="display:none">
  <div class="cf-turnstile" data-sitekey="0x…"></div>
  <button>Send</button>
</form>
```

- `_gotcha` is the honeypot: filled in, the submission is spam, kept apart
  and answered as any other.
- Turnstile is checked where the Worker has the widget's secret
  (`TURNSTILE_SECRET_KEY`, or `forms: { turnstileSecret }`): siteverify
  with the visitor's address and an idempotency key, its hostname held to
  the site's. The same token sent again is the same submission.
- Without script, the visitor is sent on (303) to `_next` or the form's
  `redirect`, both paths on the site. With neither set, a form built in
  the editor shows “Thanks, we got it” and a link back. A hand-written
  form without a layout returns the visitor to the original page.
  A `fetch` with `Accept: application/json` gets `{ok, id}`, or
  `{ok: false, error}`: `turnstile_failed`, `rate_limited`, `unknown_form`.
- Agents post to `/_p/f/<form>/agent`, with no Turnstile and a tighter rate.
- It goes to the deployment as first-party capture does, through `binding`
  or with `proxySecret`, which holds it to its rate and keeps it sealed.
- A person's submission is recorded as `form_submitted`, the form's id and
  its field names, never what was written: a conversion goal as it stands.

`forms: false` turns it off.

## Campaign links

A link you made at the deployment (`POST /v0/links`, or your agent's
`save_link`, [API.md §5.71][api]) followed on the site's own address,
`https://www.example.com/go/spring`, where it would otherwise answer on the
deployment's `/l/spring`:

```ts
handle(request, next, { ...options, links: true }); // /go/<key>
handle(request, next, { ...options, links: { path: "/r" } }); // /r/<key>
```

The Worker asks the deployment where the link lands, the way first-party
capture goes (the binding, or the proxy secret), and redirects there. The
deployment adds the link's campaign tags and counts the click, as an event
of no one: never a `HEAD`, a browser's prefetch, a preview or a bot. A key
that is no link's is left to the site's own page, and a deployment that
cannot be reached within three seconds sends the visitor to the site's
front page: a shared link never ends in an error.

**Changing the path keeps old links working.** List every path the site
answered under before in `former`:

```ts
links: { path: "/r", former: ["/go"] }
```

A link under a former path goes straight to its destination in one
redirect, counted once. Never drop a former path while links under it are
out: printed, posted or in someone's inbox. A path starts with `/`, is more
than `/`, and is not under the first-party path; one that is none is
ignored with a warning, and the others still answer.

Set the project's `links.site_path` to the same path (`PATCH
/v0/project/settings`), so each link lists its address on the site in
`short_urls`; the deployment remembers the paths it was set to before in
`links.former_site_paths`, which is the list to put in `former`. Off unless
set.

## IndexNow's key file

Where the project turns IndexNow on (its `indexnow` setting, [API.md
§5.72][api]), the deployment posts the site's changed sitemap pages to
IndexNow each day, and search engines check each post by fetching the
project's key from the site, at `https://<host>/<key>.txt`. The local flags
feed carries the key while it is on, and both `handle` and `serveForAgents`
answer `GET` and `HEAD /<key>.txt` with it as `text/plain`, on any host the
Worker serves. Nothing to set: it reads the feed through the `Site`
binding or with `PLOVENT_FLAGS_TOKEN`, as local flags do, even where
`localFlags` is `false`, and on a cold isolate waits up to two seconds for
it, on that path alone. Any other path, another key, and the same path
while IndexNow is off are the site's own. A Worker without the feed serves
no key file: IndexNow refuses the posts (403), and the app's Connections
page says so with the URL to check.

## The Ray ID and the trace id

`withRayTiming(request, response, traceId?)` appends `cf-ray;desc="<Ray ID>"`
to the response's `Server-Timing`, where the request has a Ray ID
(`cf-ray`), and `cf-trace;desc="<trace id>"` where it is given one, but not
to a WebSocket's upgrade. `handle` gives it the Worker's own
(`spanTraceId()`: `tracing.getActiveSpan().spanContext().traceId`, the id
Cloudflare keeps the request's trace and logs under, none where
observability is off), as
[Cloudflare suggests](https://developers.cloudflare.com/workers/observability/traces/custom-spans/)
returning it so a request can be looked up later. The browser exposes them on
the page's own navigation and same-origin requests, where `@plovent/browser`'s
replay reads them. `serverTiming: false` turns both off.

## Options

| Option | What it is |
| --- | --- |
| `projectToken` | The project's public token: whose cookie to read, and whose flags |
| `host` | The deployment's origin. Without it, no flags are written into pages |
| `release` | A version, or `{ name, version, commit }`, set on the span |
| `disableGeoip` | The visitor's place read by no flag, as `/flags` reads none for a browser asking with `geoip_disable`: for a site whose browser library disables GeoIP |
| `buildId` | This build's own id, new each build, which the variant cache's keys carry beside the release's name, version and commit: `@plovent/vite` sets one |
| `bootstrap` | `false`, or `{ timeoutMs, flagKeys, cache, firstVisit, variantCache }`. Default on where `host` is set. `cache: "keep"` leaves a written page's caching headers as they were; by default it is marked `private`. `firstVisit: false` leaves a first visit to the browser rather than give them an id here; with `consent: false` a first visit is given one only with `firstVisit: true`, and never with `pageviews`. `variantCache: false` renders every page showing a variant rather than keep one the handler lets be shared |
| `serverTiming` | `false` names no Ray ID |
| `tracing` | `cloudflare:workers`' `tracing`, read from the runtime by default; `null` sets nothing |
| `fetch` | The `fetch` flags and consent are asked with: `binding`'s, else the global one, by default |
| `binding` | A service binding to the deployment, by name, such as `PLOVENT`: needed on its own zone, where a fetch gets error 1042 |
| `env` | The Worker's `env`, where `binding` and `PLOVENT_FLAGS_TOKEN` are read from: `cloudflare:workers`' by default |
| `flagsToken` | A token with `feature_flag:read`, for the local flags feed over the internet: `env`'s `PLOVENT_FLAGS_TOKEN` by default |
| `localFlags` | Flags decided here from the local flags feed, where it can be read. Default `true`; `false` asks `/flags` for each page |
| `waitUntil` | What keeps a refresh behind the pages alive: `cloudflare:workers`' `waitUntil` by default |
| `consent` | `{ ask }`: `"auto"` (the default) decides for the visitor's country by the project's rule, as kept, `"required"` and `"none"` decide without it; `false` reads the identity cookie whatever the answer, but for a no |
| `derive` | Told of a page whose body writing the bootstrap replaced |
| `firstParty` | Capture served at `/_p`, or `{ path }`, and passed on to the deployment: through `binding`, else over the internet with `proxySecret`. Default on where either is set; `false` turns it off. With neither, it answers 503, saying what to set. The visitor's cookies and the site's own `Authorization` stay at the site; a batch's own goes on with it (`/_p/i/v1/…`: the project's public token as a bearer, which PostHog's Capture V1 names nowhere else) |
| `proxySecret` | A proxy secret (`capture:proxy`), for capture over the internet where no binding reaches, with each visitor's address and place: `env`'s `PLOVENT_PROXY_SECRET` by default. The deployment is `host`, else `env`'s `PLOVENT_HOST` |
| `pageviews` | Page views recorded here, each a cookieless `$pageview`, for pages that run no capture script (above): `"beacon"` as each page reports its own, `"requests"` (or `true`) as each is served; the beacon's own events recorded either way. Default off |
| `markdown` | Markdown versions of pages for agents (above): `{ negotiate, paths, contentSignal, maxBytes }`. Default on; `false` turns it off |
| `forms` | Forms posted to `/_p/f/<form>` (above): `{ turnstileSecret }`, else `env`'s `TURNSTILE_SECRET_KEY`. Default on; `false` turns it off |
| `links` | Campaign links followed on the site's own address (above): `true` for `/go/<key>`, or `{ path, former }`. Default off |
| `servedPages` | Each page served counted at the deployment as a plain number by page, day and country, for everyone, a visitor who said no among them, with nothing of the visitor kept (`POST /posthog/served`, read back as `web_served`, [API.md §5.46][api]). `false` to count none. On unless set, where there is a way to the deployment. A site with no such Worker, a static one's, is counted by Cloudflare instead, where its project names the host |
| IndexNow's key file | No option: `/<key>.txt` answered with the project's IndexNow key while its `indexnow` setting is on, from the local flags feed (above) |
| `crawls` | What search engines' crawlers were answered, counted at the deployment beside the pages served ([API.md §5.49][api], read back as `crawls`): each `GET` or `HEAD` by a crawler Cloudflare verified as a search engine's or an SEO tool's, or whose user agent names a search engine's (Googlebot, bingbot), with its status, a redirect's target (its path on the host, else its host) and, of an HTML page, whether it said noindex (`X-Robots-Tag`, a `robots` or the crawler's own meta tag) and its canonical (`self`, `none`, a path or a host), read by `HTMLRewriter` as the head streams past, the page neither held nor slowed. And each page not found (404 or 410) a person navigated to, with the referring page's path where it is the site's own, else its host, nothing of the person. Counted once: by `serveForAgents` where the fetch handler is wrapped, else by `handle`. `false` to count neither. On wherever `servedPages` is |

Bundled into a Worker with everything it imports, the deployment's own flag
evaluation among them, it weighs about 74 KB gzipped (measured 2026-11-10).

## Tests

`src/index.test.ts` runs in Node: the visitor from headers and cookies,
posthog-js's included, an opted-out visitor as no one, the span's
attributes, which take random ids only and never an email, the Ray ID and
the bootstrap's request. `src/pageviews.test.ts` runs in Node too: which
responses are page views, the cookieless `$pageview` sent for one, through
a binding or with the proxy secret, and the page served whatever happens.
`src/indexnow.test.ts` runs in Node: IndexNow's key file answered by
`handle` and `serveForAgents`, waited for on a cold isolate, and every
other request left to the site.
`test/preview.test.ts` runs a preview link's pages in workerd: the link
answered with its cookie and a redirect to the page without its token, the
variant over the visitor's own, the bar, its headers, the next page by the
cookie and the way out, a browser refusing the cookie sent round once, the variant cache never used, a
draft's variant and a control, a cold isolate, and every token that shows
nothing.
`test/handle.test.ts` runs in workerd (`@cloudflare/vitest-plugin`):
the bootstrap written into a streamed page's head, under a CSP nonce,
within its timeout, a page view's title read as its page streams past, a
Worker's own handler around a page, and the attributes on a real span.
`conformance/plovent-worker-pageviews.test.ts` records page views, as each
page is served and as its beacon reports it, against Plovent's own router
and ingest: each counted cookieless, one visitor and session across pages,
and the same visitor as the browser library's cookieless events.
`conformance/plovent-cloudflare-issues.test.ts` follows a signed-in
visitor's anonymous id from a Cloudflare occurrence to their person, and
through an erasure. `conformance/plovent-worker-bootstrap.test.ts` runs a
returning visitor end to end against Plovent's own router, and
`conformance/adapters/chrome/plovent-site.js` in Chrome, Firefox and WebKit.

## Licence and docs

Apache-2.0. The docs are at [plovent.com/docs](https://plovent.com/docs).

[api]: https://github.com/plovent/plovent/blob/main/API.md
[flags]: https://github.com/plovent/plovent/blob/main/FLAGS.md
