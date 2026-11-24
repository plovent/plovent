---
name: "installing-plovent"
description: "Install Plovent in a site: TanStack Start with @plovent/vite, Astro with @plovent/astro, any other Vite site with @plovent/vite, anything else with one script tag. Covers the PLOVENT_* variables and where each may live (the public token in pages, the API token only in the build's secrets), the machine tokens to issue, never expiring, and revoking them, what a production build does (source maps uploaded and deleted, the release from git, the browser client in every page), the site's own server (the middleware that sets the visitor on Cloudflare's traces and Issues, writes a returning visitor's flags into their page and names the Ray ID; its service binding), the Content-Security-Policy, consent by default, connecting Workers Issues, flags and errors in code, confirming it worked, drafting the project's context for later agents (conversions, test accounts, a project skill), and frames left minified. Read it before adding Plovent to a site, connecting Workers Issues, or when errors do not resolve to source."
license: "Apache-2.0"
metadata:
  "adapted-from": "PostHog's diagnosing-stacktrace-symbolication skill (MIT), products/error_tracking/skills at 019dfc5109, for the last section"
---

# Installing Plovent in a site

Which package, by the site:

| The site | Install | Section |
| --- | --- | --- |
| TanStack Start | `pnpm add -D @plovent/vite` | 2 |
| Astro | `pnpm astro add @plovent/astro` | 3 |
| Any other Vite site | `pnpm add -D @plovent/vite` | 4 |
| Anything else | One script tag, `@plovent/browser`'s | 5 |

How much of Plovent the pages load, by what the site needs. Ask, or read it
from the site and its project, before choosing, and say which you chose:

| The site needs | Set | The page loads |
| --- | --- | --- |
| Page views, visitors and where they came from, and a few events of the site's own at most (a signup, a download): a blog, docs, a marketing site | `capture: "beacon"` | A beacon of under a kilobyte gzipped, which reports each view and event to the site's own server, or, for a static site, to the deployment at the domain's `/_p` |
| Anything more that happens in the page: identified visitors, errors, recordings, flags or experiments, autocapture, heatmaps, dead clicks, or funnels that follow a visitor over days | `capture` left as it is | The browser client, about 26 KB gzipped, and each feature's small entry, unless turned off (`capture.heatmaps: false`, …); replay's entry only where the project records sessions |
| Page views from pages the server renders on each request, with no script at all | `capture: "server"` | Nothing. Not for TanStack Start, whose own navigations ask the server for no page, nor for Astro's prerendered pages, which Astro serves without its middleware: the build warns of both |

With `"beacon"` or `"server"`, the site's server records each view,
cookieless, and sends it to the deployment as first-party capture goes: it
needs the service binding (`server: { binding: "PLOVENT" }`, section 6) on
the deployment's own account, else the Worker's `PLOVENT_PROXY_SECRET`.
`plovent` from `virtual:plovent/client` is then undefined in the browser
too. With `"beacon"`, `capture(name, properties)` from it sends an event of
the site's own, cookieless, as the beacon sends a view, and a click on an
element carrying `data-plovent-event="signup"` (its properties in
`data-plovent-prop-*`) sends one with no code at all; a name starting with
`$` is refused. The same `capture` goes through the client once the site
moves to it, which is the setting and a deploy.

A static site, with no Worker of its own, takes `capture: "beacon"` with
`server: false`: the deployment records its views, at the domain's `/_p`,
which the person serves from /start ("Serve capture from your domain"), for
the project `PLOVENT_PROJECT_TOKEN` names. A site with no build step takes
the beacon's tag, `<script defer src="/_p/beacon.js" data-token="phc_…">`.
Its pages served are Cloudflare's count, where the project names its hosts.

Two whole sites ship with this skill, installed as it says: copy from them,
and compare the site against them when something does not work. Plovent's
tests build both on every change, and check what each build carries of it.

- [references/examples/tanstack-start/](references/examples/tanstack-start/vite.config.ts):
  [vite.config.ts](references/examples/tanstack-start/vite.config.ts),
  the middleware in [src/start.ts](references/examples/tanstack-start/src/start.ts),
  the event, flag, experiment and errors in
  [src/plovent.ts](references/examples/tanstack-start/src/plovent.ts) and
  [src/routes/index.tsx](references/examples/tanstack-start/src/routes/index.tsx).
- [references/examples/astro/](references/examples/astro/astro.config.mjs):
  [astro.config.mjs](references/examples/astro/astro.config.mjs), and the
  same in [src/pages/index.astro](references/examples/astro/src/pages/index.astro).

Each has its `.env` (the deployment and the public token, both placeholders),
its `wrangler.jsonc`, and a privacy page the consent banner links to. Their
`package.json` names Plovent's packages as the repository links them
(`workspace:*`, `catalog:`): install with this section's commands instead.
TanStack Start's `src/routeTree.gen.ts` is left out; its router writes it.

`@plovent/vite` is a Vite plugin, Cloudflare's Vite plugin beside it or not;
`@plovent/astro` adds that plugin to Astro's build. In a production build of
the client, they:

1. turn on hidden source maps, give each chunk a chunk id, upload each chunk
   and its map to the deployment as a symbol set, and delete the maps, so
   they are never served;
2. work out the release from git (the repository's name, the commit) and make
   it on the deployment, then pin it in the entry chunks, so each exception
   names the release it came from;
3. start Plovent's browser client, `@plovent/browser`, in every page.

Server code, the Worker's among it, gets the release and Plovent's
middleware (`@plovent/worker`), not the client. Cloudflare keeps the Worker's
own logs and traces, and groups its errors in Workers Issues with no SDK;
the middleware tells it which visitor each request served (section 6).
Connected to the deployment, those errors come into Plovent too (section 8).

## 1. The deployment, the variables and the tokens

A site captures to a Plovent deployment, on the Cloudflare account of
whoever runs it: Workers Paid, which its Pipelines and its daily job's
Container need. The site itself can be on any plan. Ask the person for the
deployment's URL and the project's token; never guess either.

| Variable | What it is | Where it may live |
| --- | --- | --- |
| `PLOVENT_HOST` | The deployment's URL, such as `https://plovent.example.com` | Anywhere: `.env`, CI |
| `PLOVENT_PROJECT_TOKEN` | The project's public token, `phc_…`, which pages send events with | Anywhere: it ends up in every page |
| `PLOVENT_API_TOKEN` | A token on the `build` template (`error_tracking:write`, `release:write`, `experiment:read`), for the build's uploads; never an agent's | **Only** the build's secrets: CI, or an untracked `.env.local` |
| `PLOVENT_PROJECT` | For a deployment serving several projects, which one | Anywhere |

The deployment's config names each project's token: `PROJECT_TOKEN`, or the
site's entry in `PROJECTS`, whose projects `GET /v0` lists with their tokens
too.

Issue the API token with one that may issue tokens (`token:write`), give it
nothing else, and name the site in its label, so the list of tokens says
what each is for:

```json POST /v0/tokens
{ "label": "shop: CI source map uploads", "scopes": ["error_tracking:write"], "expires_at": null }
```

The answer holds the secret, `token`, once. Put it straight into CI's
secrets, keeping it out of the conversation where you can; never in a
tracked file, and never in code. The plugin reads it from the environment,
sends it to the deployment in a header, and prints it nowhere. On a laptop,
an untracked `.env.local` holds it; Cloudflare's Vite plugin, which TanStack
Start's and Astro's builds run, copies every `.env` file's variables into
the Worker's local secrets, `dist/server/.dev.vars`, which `vite dev` hands
the Worker and no deploy uploads: leave `dist/` out of anything shared. Without it a
build still captures events; it just uploads nothing, and says so.

**It never expires, by choice.** Tokens last 90 days unless issued with
`"expires_at": null`. This one is held by a machine, and when it ends,
nothing fails loudly: builds pass, upload no maps, and the site's errors
quietly stop resolving to source; nothing warns before a token ends. So it
is issued to last, holding one scope, and revoked by hand when the site or
its CI goes, or as soon as it may have leaked, into a log or a transcript.
The list shows every token by label, without its secret:

```http
GET /v0/tokens
```

and revoking one takes the `id` its issue answered:

```http
DELETE /v0/tokens/{id}
```

It stops working within the minute, and so does every token it issued.

A token that never expires can only be issued by one that never expires:
from one that does, the answer is 403 `outlives_issuer`. Then ask the
person to issue it with theirs (issuing scoped tokens is what `ADMIN_TOKEN`
is for) rather than dropping `expires_at`, which would end it with your own
token, unannounced.

`PLOVENT_RELEASE_NAME`, `PLOVENT_RELEASE_VERSION` and `PLOVENT_RELEASE_BUILD`
override the release where git cannot say: a build outside the repository,
say. GitHub Actions', Vercel's, Workers Builds' and Pages' own variables are
read too.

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

```ts no-check
import "virtual:plovent/client";
```

In `vite dev` it starts opted out, so nothing is sent from a laptop. Add
`"@plovent/vite/client"` to `compilerOptions.types` in tsconfig.json for the
virtual modules' types.

Then the site's server: add Plovent's request middleware in `src/start.ts`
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

or by hand, `pnpm add @plovent/astro` and:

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
as the browser reports them. `"@plovent/astro/client"` in tsconfig's
`compilerOptions.types` gives the virtual modules' types.

The integration adds Plovent's middleware itself, ahead of the site's own;
it runs for pages rendered on demand (`export const prerender = false`, or
`output: "server"`), never for prerendered ones. `plovent({ server: false })`
leaves it out.

## 4. Any other Vite site

```bash
pnpm add -D @plovent/vite
```

```ts
// vite.config.ts
import { plovent } from "@plovent/vite";
import { defineConfig } from "vite";

export default defineConfig({ plugins: [plovent()] });
```

A production build uploads its maps and pins its release as above, and adds
the client to each HTML page as a module script. A page served as a static
asset passes through no Worker of the site's, so its browser asks for its
flags, and whether its visitor must be asked for consent, as on a first
visit. Where the site's own Worker serves its pages (Cloudflare's Vite
plugin), Plovent's server part can go around them: `pnpm add
@plovent/worker`, and wrap the Worker's `fetch` with the build's options:

```ts
// the Worker's entry; `app` is what serves the site
import { handle } from "@plovent/worker";
import plovent from "virtual:plovent/server";

export default {
	fetch: (request, env, ctx) =>
		plovent
			? handle(request, () => app.fetch(request, env, ctx), plovent)
			: app.fetch(request, env, ctx),
};
```

## 5. Anything else: one script tag

A site with no Vite build, of any kind, takes the browser client as one
script, which sets `window.plovent`:

```html
<script src="https://cdn.jsdelivr.net/npm/@plovent/browser@0.1.0/dist/plovent-browser.min.js"></script>
<script>
	plovent
		.createPostHog({
			projectToken: "phc_…",
			apiHost: "https://plovent.example.com/posthog",
			consent: "auto",
			extensions: [
				plovent.errors(),
				plovent.flags(),
				plovent.sessionReplay(),
				plovent.autocapture(),
				plovent.heatmaps(),
				plovent.deadClicks(),
			],
		})
		.then((posthog) => {
			window.posthog = posthog;
			plovent.consentBanner(posthog, { privacyUrl: "/privacy" });
		});
</script>
```

`apiHost` is the deployment's URL and `/posthog`. Each extension's module
loads from beside the script as the client starts, so pin the version, as
here. jsDelivr serves what npm holds, as a third party that sees each
visitor's address and that the deployment's privacy notice does not name:
to keep it out, serve the same files, `dist/plovent-*.min.*` from
`@plovent/browser`, from the site itself and point the tag at them. This
path uploads no source maps and has no server part; `consent: "auto"` and
the banner are what the Vite plugin turns on by default (section 9).

## 6. The site's server: traces, Issues, flags

The middleware, for each request:

- sets the visitor on the request's span by random ids only, `user.id`
  (their anonymous id, never their distinct id, which may be an email) and
  `session.id`, which Workers Issues shows beside each error, with
  `plovent.release`; it reads them from the `x-plovent-*` headers the client
  adds to the page's own requests, or the `plovent_<project token>` cookie
  it keeps. Cloudflare keeps them until they expire, beyond any erasure, so
  Plovent alone can say whose they are;
- writes a returning visitor's flags into their page's head, so the page
  starts with them (a first visit is served as it is): at most 150 ms,
  never for a project with no active flags, and not for a minute after the
  deployment failed to answer;
- reads the visitor's consent (section 9) and tells the page what it decided,
  reading no cookie of a visitor who must be asked and has not said yes;
- adds `Server-Timing: cf-ray;desc="<Ray ID>"` and the Worker's trace id,
  `cf-trace;desc="<trace id>"`, which session recordings keep with each
  request, and on a page
  `plovent;dur=<ms>;desc="consent <how>, flags <what>"`, what its own step
  did: `flags local` where the site's server decides them itself from the
  project's local flags feed, never waiting on the deployment.

**On the deployment's own Cloudflare account, bind it.** A site on the
deployment's zone, the same account's `workers.dev` included, gets error
1042 from Cloudflare for every fetch of the deployment: no flags, consent
decision or privacy notice. A service binding to the deployment's `Site`
entrypoint goes over Cloudflare's network instead, and through it the
server reads the project's local flags feed with no token, deciding each
page's flags itself, never waiting. In the site's `wrangler.jsonc`, and
named to the plugin:

```jsonc
{ "services": [{ "binding": "PLOVENT", "service": "<the deployment's Worker>", "entrypoint": "Site" }] }
```

```ts
plovent({ server: { binding: "PLOVENT" } });
```

**On another account,** which no binding reaches, the server asks over the
internet. For the local flags feed there, issue a token holding
`feature_flag:read`, as the build's is and for the same reasons, never
expiring:

```json POST /v0/tokens
{ "label": "shop: the site's server, local flags", "scopes": ["feature_flag:read"], "expires_at": null }
```

and keep it as the Worker's secret, typed at wrangler's prompt, never in
`vars`: `wrangler secret put PLOVENT_FLAGS_TOKEN`. Without it, the server
asks `/flags` for each page instead.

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

## 7. A Content-Security-Policy

Where the site sends one, add the deployment's origin to `connect-src`: the
client sends its events there, asks it for its configuration and flags, and
uploads recordings to it. Nothing else changes for the Vite plugin and the
Astro integration, whose client is bundled into the site's own scripts, and
the middleware writes its bootstrap script under the page's nonce where the
policy has one. The script tag needs its origin, `https://cdn.jsdelivr.net`,
in `script-src` too, unless the site serves the files itself.

```text
connect-src 'self' https://plovent.example.com
```

## 8. The Worker's errors in Plovent: connecting Workers Issues

For a site on Workers: connecting Cloudflare's Workers Issues brings the Worker's own errors into Plovent, in [references/workers-issues.md](references/workers-issues.md).

## 9. Consent: handled by default

Leave it on. With `capture.consent: "auto"`, the default:

- a visitor whose country requires consent (by default the EU, the EEA,
  the UK and Switzerland, and anyone Plovent cannot place, per the project's
  settings) is asked by `<plovent-consent>` and, until they answer, counted
  with nothing read of their device and only what counting needs kept: by
  the hash of their address (its last part dropped) in France and
  Switzerland (`consent_hash_countries`), by a session cookie's random id,
  `plovent_count_<project token>`, in the UK, Italy, Spain and the
  Netherlands (`consent_cookie_countries`), and elsewhere (Germany,
  `consent_strict_countries`, `none` too) each event on its own;
- in the UK, France, the Netherlands and Switzerland
  (`consent_visit_countries`), an experiment keeps such a visitor's variant
  for their visit in a session cookie, `plovent_visit_<project token>`,
  holding only each experiment's id and the variant shown, as the law there
  allows A/B testing's statistics with a notice and an opt-out; elsewhere
  where consent is asked they see each experiment's control until they say
  yes;
- everyone else is captured as before, and may opt out;
- after a no, nothing is sent and the visitor is not asked again;
- Global Privacy Control means nothing kept and never asked, but still
  counted cookieless, as one who has not answered, unless the project sets
  `consent_privacy_signal: "refuse"`: then a no where consent is asked.

Add a way to change the answer, as the law asks it be as easy to change as
to give: a "Privacy choices" button in the footer (`<PrivacyChoices />` from
`@plovent/vite/react`, or `@plovent/astro/components/PrivacyChoices.astro`,
or any element with `data-plovent-consent-open`). Publish the privacy notice
the deployment writes from what the project actually does
(`<PrivacyNotice required />` in Astro, so the page fails rather than ship
without it: prerendered, every build must reach the deployment, so where
builds run offline, render it on demand, `export const prerender = false`,
and it fails as it renders instead; `<PrivacyNotice />` from `@plovent/vite/react`, fed by
`privacyNotice()` from `virtual:plovent/privacy`, which throws where it
cannot be had), and point the banner at that page:
`capture: { consent: { banner: { privacyUrl: "/privacy" } } }`. The notice
names who runs the site and how to reach them once the project's settings
say: ask the site's owner, and set `privacy_controller` (a name) and
`privacy_contact` (an email address or an http(s) URL) with
`PATCH /v0/project/settings`. Never invent them. Until they are set, the
notice says `the site`, and an uploading build warns.

`"required"` asks everyone; `"none"` asks no one; `false` leaves consent to
the app. Say once, plainly, when it matters: whether cookieless counting
needs consent varies by country (API.md §5.46); these defaults are a
careful reading, not legal advice, and the site's owner decides.

## 10. Using it from code

Flags, events and errors from the site's own code, in [references/from-code.md](references/from-code.md).

## 11. Confirm it worked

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

## 12. Leave context for the next agent

Once it works, draft what later agents need to know (conversions, test accounts, a project skill), as [references/context-for-agents.md](references/context-for-agents.md) says.

## 13. When frames stay minified

When an error's frames stay minified, what to check, in [references/minified-frames.md](references/minified-frames.md).
