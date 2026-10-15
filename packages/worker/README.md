# @plovent/worker

plovent in a site's own Cloudflare Worker, around each request. Cloudflare
already keeps what the Worker does: its logs and traces, and its errors,
which [Workers Issues](https://developers.cloudflare.com/workers/observability/issues/)
groups with no SDK. What Cloudflare cannot know is which of the site's
visitors a request served. This package tells it, and links back:

- **Who was served, by random ids.** The visitor's anonymous id and session
  go on the request's span as `user.id` and `session.id`, the attributes
  Issues shows beside each occurrence of an error, so an error leads to the
  person and the session recording in plovent. Never their distinct id: see
  [Privacy](#privacy).
- **Flags without a flicker.** A returning visitor's flags are asked of
  plovent while their page renders and written into its head, so the page
  starts with them and asks `/flags` nothing.
- **The Ray ID.** Each response names its request's Ray ID in
  `Server-Timing`, which a session recording's network capture keeps, so a
  failed request in a recording leads to what Cloudflare kept of it.

[`@plovent/astro`](../astro) adds it as middleware, and
[`@plovent/vite`](../vite) as TanStack Start's request middleware
(`@plovent/vite/tanstack-start`), each configured from the build. Elsewhere:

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

From a tarball, until it is published: `pnpm pack:sites` in plovent's
repository packs it into its `.tarballs/`. Copy them into the site, say into
`vendor/`, point the package it depends on at its tarball,
`"@plovent/browser": file:vendor/plovent-browser-0.1.0.tgz` under
`overrides` in `pnpm-workspace.yaml`, then
`pnpm add ./vendor/plovent-worker-0.1.0.tgz`. A site on `@plovent/astro` or
`@plovent/vite` has it already.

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
first visit has none of these: no visitor. Nor does a visitor whose consent
cookie (`__ph_opt_in_out_<project token>`) says they opted out, or whose
browser sends Global Privacy Control; and the cookies are not read of a
visitor who must be asked and has not said yes (below).

## Consent

`handle` reads the visitor's consent as the site's browser library keeps it
(`consentOf`):

- **Their answer**, from its cookie, `__ph_opt_in_out_<project token>`: `1`,
  `true` or `yes` a yes; `0`, `false` or `no` a no, as posthog-js reads it.
  **Global Privacy Control** (`Sec-GPC: 1`) is a no, whatever the cookie says.
- **Whether they must be asked**, for one who has not answered, on a page's
  first request: asked of the deployment for their country
  (`consentRequirement`: remote config with `?country=`, from
  `request.cf.country` or `CF-IPCountry`), as the project's settings decide.
  Once a country an isolate, for as long as the answer says it may be kept
  (5 minutes), and at most `consent.timeoutMs` (300 ms) while the page
  renders. An answer for any other country than the visitor's, or none in
  time, is taken as required: the visitor is then asked.

Their identity cookie is read only after a yes, or where no one need ask.
The page is told what was decided, `__PLOVENT_BOOTSTRAP__.consent = {
required, country }`, so the browser starts with it rather than waiting to
hear. Flags are written in only for a visitor with an identity of their own:
the server never asks `/flags` for the sentinel, which the deployment would
hash as the server, not the visitor. Nothing here writes a cookie.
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
plovent reaches them. This helper gives Cloudflare random ids only, whose
one link to a person is plovent's:

- **Never the distinct id**, which may be an email or the site's own user
  id. `user.id` is the visitor's anonymous id: a random version 4 UUID the
  browser library made on their first visit, and again at each `reset()`
  and whenever a signed-in visitor is identified as someone else, merged
  into their person when they sign in. Not the device id, which a
  `reset()` keeps: on a shared device it would tie each later visitor to
  the first. Ids that are not random are not set at all: an email, a user
  id, or a UUID made from a name (versions 3 and 5), which anyone with the
  name can make again.
- **plovent maps them back, and an erasure stops it.** plovent finds the
  person through its own records: the anonymous id merged into the person,
  their events, recordings, and error tracking's joins. Erasing the person
  (API.md §7.4) deletes those records. What stays at Cloudflare until it
  expires is a random id that leads to no one through plovent. The
  erasure's answer names it (`external`).
- **What Cloudflare keeps for itself** is beyond this helper: each request's
  URL, user agent, country and headers such as `Accept-Language` are on its
  root span whatever is set. Keep personal data out of URLs.
- **How long.** As Cloudflare's documentation stated it on 2026-10-09,
  traces and Issues' occurrence details are kept 7 days, and Workers Logs
  3 days on the Free plan and 7 on Paid. From 2026-12-01, Free keeps logs
  7 days, and Paid may keep logs and traces longer, up to a year, where a
  site chooses it.
- **Opting out.** `@plovent/browser` keeps consent in the page's storage,
  which a server never sees, but on opting out it deletes its identity
  cookie and stops its tracing headers, so its visitor is no one: no
  attribute is set, and no flags are written into their page. posthog-js
  keeps consent in localStorage too, and its cookie and tracing headers go
  on after an opt-out. Only where it is set to keep consent in a cookie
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

Three guards keep a page from waiting on what it does not need:

- **No flags, no wait.** `/flags` is not asked for a project whose remote
  config says it has no active flags (`hasFeatureFlags`): what it said is
  kept per isolate as long as the deployment says it may be (5 minutes),
  learnt from the consent ask, or beside a page's first `/flags`
  (`projectHasFlags`). `flagsPlan(options)` says what the next page would do.
- **A minute's pause.** After `/flags` failed or ran out of time, no page
  asks it for a minute (`FLAGS_PAUSE_MS`), per isolate: their browsers ask.
- **Said in `Server-Timing`.** A page names plovent's step:
  `plovent;dur=<ms>;desc="flags <what>"`, the consent decision's
  milliseconds, and the flags `asked` (the head waits for them, at most
  `timeoutMs`), `none`, `paused` or `not asked`, as known when the headers
  go (`withPloventTiming`). `serverTiming: false` turns it off.

**On the deployment's own zone.** Cloudflare answers a Worker's fetch of
another Worker on its own zone, the same account's `workers.dev` among them,
with error 1042, so the site's server would get no consent decision and no
flags. Name a service binding to the deployment, `binding: "PLOVENT"` (from
`env`, `cloudflare:workers`' by default), and every call goes through it
(`deploymentFetch`); a binding the Worker lacks is said once, and the
internet used. Or add `global_fetch_strictly_public` to the site's
compatibility flags.

A framework that tracks which body is the page's own, as TanStack Start
does, is told of the new one through `derive(page, response)`
(`@plovent/vite/tanstack-start` passes TanStack's
`transferResponseBodyOwnership`).

## The Ray ID

`withRayTiming(request, response)` appends `cf-ray;desc="<Ray ID>"` to the
response's `Server-Timing`, where the request has a Ray ID (`cf-ray`), but
not to a WebSocket's upgrade. The browser exposes it on the page's own
navigation and same-origin requests, where `@plovent/browser`'s replay reads
it. `serverTiming: false` turns it off.

## Options

| Option | What it is |
| --- | --- |
| `projectToken` | The project's public token: whose cookie to read, and whose flags |
| `host` | The deployment's origin. Without it, no flags are written into pages |
| `release` | A version, or `{ name, version, commit }`, set on the span |
| `bootstrap` | `false`, or `{ timeoutMs, flagKeys }`. Default on where `host` is set |
| `serverTiming` | `false` names no Ray ID |
| `tracing` | `cloudflare:workers`' `tracing`, read from the runtime by default; `null` sets nothing |
| `fetch` | The `fetch` flags and consent are asked with: `binding`'s, else the global one, by default |
| `binding` | A service binding to the deployment, by name, such as `PLOVENT`: needed on its own zone, where a fetch gets error 1042 |
| `env` | The Worker's `env`, where `binding` is read from: `cloudflare:workers`' by default |
| `consent` | `{ ask, timeoutMs }`: `"auto"` (the default) asks the deployment for the visitor's country, `"required"` and `"none"` decide without asking; `false` reads the identity cookie whatever the answer, but for a no |
| `derive` | Told of a page whose body writing the bootstrap replaced |

It weighs about 3.7 KB gzipped in the Worker.

## Tests

`src/index.test.ts` runs in Node: the visitor from headers and cookies,
posthog-js's included, an opted-out visitor as no one, the span's
attributes, which take random ids only and never an email, the Ray ID and
the bootstrap's request. `test/handle.test.ts` runs in workerd
(`@cloudflare/vitest-pool-workers`): the bootstrap written into a streamed
page's head, under a CSP nonce, within its timeout, a Worker's own handler
around a page, and the attributes on a real span.
`conformance/plovent-cloudflare-issues.test.ts` follows a signed-in
visitor's anonymous id from a Cloudflare occurrence to their person, and
through an erasure. `conformance/plovent-worker-bootstrap.test.ts` runs a
returning visitor end to end against plovent's own router, and
`conformance/adapters/chrome/plovent-site.js` in Chrome and WebKit.
