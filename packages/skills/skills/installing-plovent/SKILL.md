---
name: "installing-plovent"
description: "Install plovent in a Vite site on Cloudflare: TanStack Start with @plovent/vite, Astro with @plovent/astro. Covers the config to add, the PLOVENT_* variables and where each may live (the public project token in pages, the API token only in the build's secrets), what a production build then does (source maps uploaded and deleted, the release from git, plovent's browser client started in every page), the site's own server (the middleware that sets the visitor on Cloudflare's traces and Workers Issues, writes a returning visitor's flags into their page, and names the Ray ID), consent handled by default (a banner only where the law asks), connecting Workers Issues so the Worker's errors land in plovent under that visitor and session, how to confirm it worked, and what to check when stack frames stay minified. Read it before adding plovent to a project, when connecting Cloudflare's Workers Issues, or when its errors do not resolve to source."
license: "Apache-2.0"
metadata:
  "adapted-from": "PostHog's diagnosing-stacktrace-symbolication skill (MIT), products/error_tracking/skills at 019dfc5109, for the last section"
---

# Installing plovent in a Vite site on Cloudflare

Two packages do the work at build time:

- **`@plovent/vite`**, a Vite plugin, for TanStack Start and any other Vite
  app, Cloudflare's Vite plugin included.
- **`@plovent/astro`**, an Astro integration, which adds that plugin to
  Astro's build and starts the client from a page script.

In a production build of the client, they:

1. turn on hidden source maps, give each chunk a chunk id, upload each chunk
   and its map to the deployment as a symbol set, and delete the maps, so
   they are never served;
2. work out the release from git (the repository's name, the commit) and make
   it on the deployment, then pin it in the entry chunks, so each exception
   names the release it came from;
3. start plovent's browser client, `@plovent/browser`, in every page.

Server code, the Worker's among it, gets the release and plovent's
middleware (`@plovent/worker`), not the client. Cloudflare keeps the Worker's
own logs and traces, and groups its errors in Workers Issues with no SDK;
the middleware tells it which visitor each request served (section 4).
Connected to the deployment, those errors come into plovent too (section 5).

## 1. The variables

| Variable | What it is | Where it may live |
| --- | --- | --- |
| `PLOVENT_HOST` | The deployment's URL, such as `https://plovent.example.com` | Anywhere: `.env`, CI |
| `PLOVENT_PROJECT_TOKEN` | The project's public token, which pages send events with | Anywhere: it ends up in every page |
| `PLOVENT_API_TOKEN` | A token holding `error_tracking:write`, for the uploads | **Only** the build's secrets: CI, or an untracked `.env.local` |
| `PLOVENT_PROJECT` | For a deployment serving several projects, which one | Anywhere |

Issue the API token with one that may issue tokens (`token:write`), and
give it nothing else:

```json POST /v0/tokens
{ "label": "site builds", "scopes": ["error_tracking:write"] }
```

The answer holds the secret, `token`, once. Never put it in a tracked file,
and never in code: the plugin reads it from the environment, sends it to the
deployment in a header, and prints it nowhere. Without it a build still
captures events; it just uploads nothing, and says so.

`PLOVENT_RELEASE_NAME`, `PLOVENT_RELEASE_VERSION` and `PLOVENT_RELEASE_BUILD`
override the release where git cannot say: a build from a tarball, say.
GitHub Actions', Vercel's, Workers Builds' and Pages' own variables are read
too.

## 2. TanStack Start

```bash
pnpm add -D @plovent/vite
```

```ts
// vite.config.ts
import { cloudflare } from "@cloudflare/vite-plugin";
import { plovent } from "@plovent/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
	plugins: [plovent(), cloudflare({ viteEnvironment: { name: "ssr" } }), tanstackStart(), react()],
});
```

The client starts in every page of a production build without an import: the
plugin adds it to the client's entry. `vite dev` starts nothing on its own;
to work with the client there, import it in `src/routes/__root.tsx`:

```ts
import "virtual:plovent/client";
```

In `vite dev` it starts opted out, so nothing is sent from a laptop. Add
`"@plovent/vite/client"` to `compilerOptions.types` in tsconfig.json for the
virtual modules' types.

Then the site's server: add plovent's request middleware in `src/start.ts`
(create it if the app has none), configured from the build:

```ts
// src/start.ts
import { createMiddleware, createStart } from "@tanstack/react-start";
import { ploventRequest } from "@plovent/vite/tanstack-start";

export const startInstance = createStart(() => ({
	requestMiddleware: [createMiddleware().server(ploventRequest)],
}));
```

Keep it first among `requestMiddleware`, so it is around everything else.

## 3. Astro

```bash
pnpm astro add @plovent/astro
```

or by hand:

```js
// astro.config.mjs
import cloudflare from "@astrojs/cloudflare";
import plovent from "@plovent/astro";
import { defineConfig } from "astro/config";

export default defineConfig({ adapter: cloudflare(), integrations: [plovent()] });
```

The client starts from a page script in every page, in dev too, opted out
there. Astro inlines a small script into its page; an inlined script gets no
chunk id, since it runs at the page's URL and positions, so its frames stay
as the browser reports them.

The integration adds plovent's middleware itself, ahead of the site's own;
it runs for pages rendered on demand (`export const prerender = false`, or
`output: "server"`), never for prerendered ones. `plovent({ server: false })`
leaves it out.

## 4. The site's server: traces, Issues, flags

The middleware, for each request:

- sets the visitor on the request's span by random ids only, `user.id`
  (their anonymous id, never their distinct id, which may be an email) and
  `session.id`, which Workers Issues shows beside each error, with
  `plovent.release`; it reads them from the `x-plovent-*` headers the client
  adds to the page's own requests, or the `plovent_<project token>` cookie
  it keeps. Cloudflare keeps them until they expire, beyond any erasure, so
  plovent alone can say whose they are;
- writes a returning visitor's flags into their page's head, so the page
  starts with them (a first visit is served as it is): at most 150 ms,
  never for a project with no active flags, and not for a minute after the
  deployment failed to answer;
- reads the visitor's consent (section 6) and tells the page what it decided,
  reading no cookie of a visitor who must be asked and has not said yes;
- adds `Server-Timing: cf-ray;desc="<Ray ID>"`, which session recordings
  keep with each request, and on a page
  `plovent;dur=<ms>;desc="consent <how>, flags <what>"`, what its own step
  did: `flags local` where the site's server decides them itself from the
  project's local flags feed, never waiting on the deployment.

If the site and the deployment are on the same zone, the same account's
`workers.dev` included, Cloudflare answers the site's fetches of the
deployment with error 1042, and the server gets no flags, consent decision
or privacy notice. Add a service binding to the deployment in the site's
`wrangler.jsonc` (`"services": [{ "binding": "PLOVENT", "service": "<the
deployment's Worker>", "entrypoint": "Site" }]`) and name it: `plovent({ server: { binding:
"PLOVENT" } })`. Through the `Site` entrypoint the server also reads the
project's local flags feed with no token, and decides each page's flags
itself, never waiting. Elsewhere, set a token with `feature_flag:read` as
the `PLOVENT_FLAGS_TOKEN` secret (`wrangler secret put PLOVENT_FLAGS_TOKEN`)
for the same. Or add `global_fetch_strictly_public` to its
`compatibility_flags`, and the server asks `/flags` per page.

Turn on traces and Issues in the site's own `wrangler.jsonc`; without
traces there is no span to set. `issues` needs wrangler 4.134.0 or later: an
older one warns and drops it.

```jsonc
{
	"observability": {
		"traces": { "enabled": true },
		"issues": { "enabled": true }
	}
}
```

The span API needs a Workers runtime from 2026-09-25 on: keep
`compatibility_date` and wrangler current. On an older runtime the rest
still runs. The middleware never fails a request.

Options: `server: false` for none of it; `server: { bootstrap: false }` for
no flags in pages, or `{ bootstrap: { timeoutMs, flagKeys } }` to wait more
or less than 150 ms or ask for fewer; `server: { serverTiming: false }` for
no `Server-Timing`. In the client, `capture: { tracing: false }` sends no headers and
`capture: { cookie: false }` keeps no cookie; without them the server knows
no one.

## 5. The Worker's errors in plovent: connecting Workers Issues

Cloudflare groups the Worker's errors into issues itself. Connected, each
occurrence also lands in plovent as an event under the visitor and session
the middleware set on its span, beside the session's recording and the
browser's own exceptions. plovent makes no issues of its own from them.

1. In the Cloudflare dashboard, make an API token on the account with
   **Workers Observability: Read**, and nothing else.
2. Connect the project with it, using a plovent token that holds
   `project:write`:

   ```json PUT /v0/error_tracking/cloudflare
   { "account_id": "<the account's id: 32 hex characters>", "api_token": "<the Cloudflare token>" }
   ```

   plovent first asks Cloudflare whether the token reads the account's
   issues, and refuses one that cannot. It keeps the token sealed. The
   answer gives `webhook_url` and, this once, `webhook_secret`. Neither
   secret is answered again: keep them out of tracked files.
3. Under Cloudflare's Notifications, add a webhook destination with that URL
   and that secret, which Cloudflare sends as `cf-webhook-auth`. Its test
   message is answered `200` and recorded nowhere.
4. In Workers Issues, add an automation that notifies that destination. An
   occurrence threshold of 1 sends each new issue.

Each delivery is then recorded once as a `$cloudflare_issue` event. Its
occurrences are read back with the token, and each new one becomes a
`$cloudflare_issue_occurrence` event. Its person is the one the span's
`user.id`, an anonymous id, was merged into, and its session the span's
`session.id`, and it carries the error, the Worker's
version, the Ray ID, the trace id, the status and the URL. They show in an
exception's issue (`cloudflare.server_occurrences`, the same session or
person), in a recording's Cloudflare view, and under
`GET /v0/error_tracking/cloudflare/occurrences?session_id=…`. Guardrails
count them with `$exception`.

`GET /v0/error_tracking/cloudflare` says when Cloudflare last delivered
(`last_delivery_at`) and why a read last failed (`last_error`), such as a
revoked token. Setting it again replaces the token and keeps the secret,
unless a new `webhook_secret` is given. `DELETE` disconnects it, and what it
recorded stays. Cloudflare has not documented these deliveries
yet: plovent reads them as they were observed on 2026-10-09.

## 6. Consent: handled by default

Leave it on. With `capture.consent: "auto"`, the default:

- a visitor whose country requires consent (by default the EU, the EEA,
  the UK and Switzerland, and anyone plovent cannot place, as the project's
  settings decide) is counted cookieless until they say yes, with nothing
  read from or written to their device but their answer, and asked by a
  small banner, `<plovent-consent>`, whose code loads only then;
- everyone else is captured as before, and may opt out;
- Global Privacy Control is a no everywhere: counted cookieless, not asked.

Add a way to change the answer, as the law asks it be as easy to change as
to give: a "Privacy choices" button in the footer (`<PrivacyChoices />` from
`@plovent/vite/react`, or `@plovent/astro/components/PrivacyChoices.astro`,
or any element with `data-plovent-consent-open`). Publish the privacy notice
the deployment writes from what the project actually does
(`<PrivacyNotice required />` in Astro, so the page fails its build rather
than ship without it; `<PrivacyNotice />` from `@plovent/vite/react`, fed by
`privacyNotice()` from `virtual:plovent/privacy`, which throws where it
cannot be had), and point the banner at that page:
`capture: { consent: { banner: { privacyUrl: "/privacy" } } }`. The notice
names who runs the site and how to reach them once the project's settings
say: ask the site's owner, and set `privacy_controller` (a name) and
`privacy_contact` (an email address or an http(s) URL) with
`PATCH /v0/project/settings`. Never invent them. Until they are set, the
notice says `the site`, and an uploading build warns.

`"required"` asks everyone; `"none"` asks no one; `false` leaves consent to
the app. Say once, plainly, when it matters: these defaults follow the
common reading of the EU's rules, and are not legal advice.

## 7. Using it from code

```ts
import { plovent, release } from "virtual:plovent/client";

const client = await plovent; // undefined on a server, and where capture is off
client?.capture("signed_up", { plan: "pro" });
await client?.identify(user.id, { email: user.email });
```

`release` (`{ name, version, commit, branch }`, or null) and
`import.meta.env.PLOVENT_RELEASE` (the version) work on the server too.

Options, all optional: `capture: false` to start the client yourself;
`capture.options` for `createPostHog`'s own options (`personProfiles`,
`capturePageview`, `debug`); `sourcemaps: false` to leave maps alone;
`sourcemaps.failOnError` to fail a build whose upload fails; `release` to
name the release.

## 8. Confirm it worked

In the build:

1. It prints `plovent: source maps for <name>@<version>: N uploaded, M
   already held.` An unchanged build uploads nothing again.
2. The client's output has no `.map` file left.
3. Each client chunk starts with a line setting `_ploventChunkIds` and ends
   with `//# chunkId=<uuid>`; an entry's first line also sets
   `_ploventReleaseId`.

On the deployed site:

1. A page's response has `Server-Timing: cf-ray;desc="…"`, and its head
   starts with `<script>window.__PLOVENT_BOOTSTRAP__={…"consent":{"required":…`.
2. Where the visitor need not be asked, after a first page the browser holds
   the cookie `plovent_<project token>`, on the site's top domain. Where they
   must be asked, it holds nothing until they accept; the banner shows, and
   events go out with `options.cookieless_mode: true` and the distinct id
   `$posthog_cookieless`. Accepting sets `__ph_opt_in_out_<project token>=1`
   and the identity cookie; rejecting sets `=0` only.
3. In the Cloudflare dashboard, a trace of the Worker has `user.id` on its
   root span, and an issue's occurrences show `user.id` and `session.id`:
   random ids, never an email or the site's own user id.

On the deployment, which lists what it offers, error tracking among it:

```http
GET /v0
```

With a token that reads error tracking and nothing else:

```json POST /v0/tokens
{ "label": "checking uploads", "scopes": ["error_tracking:read"] }
```

the releases the builds made, newest first:

```http
GET /v0/error_tracking/releases
```

and a chunk's symbol set, by the chunk id at the end of its file:

```http
GET /v0/error_tracking/symbol_sets?ref=0e9b3c7a-5d1f-52a8-b6c4-e2d0f8a17593
```

## 9. When frames stay minified

Treat it as one pipeline: build, the files it wrote, the symbol set the
deployment holds, and the frame the page sent. Check them in that order.

To compare files, keep the maps: `plovent({ sourcemaps: { deleteAfterUpload:
false } })`. Delete them again before deploying, or they are served.

From an affected exception, take one minified frame: its `filename`,
`lineno`, `colno`, `function`, `chunk_id`, and any `resolve_failure`.

| Evidence | Likely cause | Next check |
| --- | --- | --- |
| No `chunk_id` on the frame | The page's script came from another build, or Astro inlined it | Compare the served file with the build's; inlined scripts never get one |
| No symbol set with that `ref` | The upload went to another host or project, or the build had no `PLOVENT_API_TOKEN` | The build's log line, `PLOVENT_HOST`, `PLOVENT_PROJECT` |
| `has_uploaded_file: false` | The upload did not finish | The build's warning; the sets left so, below; run it again |
| A `failure_reason` | The deployment could not read the set | Download it (`GET …/symbol_sets/{id}/download`) and compare |
| Resolved, but to the wrong place, or `Token not found` | The served file differs from the uploaded one: something changed it after the build | Compare the served bytes with the build's output |

Sets whose upload never finished:

```http
GET /v0/error_tracking/symbol_sets?status=invalid
```

The fixes, in the order they usually apply:

- Upload from the build that is deployed, not a later rebuild.
- Remove any step that rewrites the built JavaScript after the build.
- Keep `build.sourcemap` unset, or `"hidden"`: `false` and `"inline"` leave
  nothing to upload, and the build says so.
