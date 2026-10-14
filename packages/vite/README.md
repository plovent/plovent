# @plovent/vite

plovent's Vite plugin, for TanStack Start and any other Vite app on
Cloudflare. In a production build of the client it:

1. **uploads the source maps** for error tracking: hidden maps turned on, a
   chunk id in each chunk, each chunk and its map uploaded to the deployment
   as a symbol set (API.md §5.22), and the maps deleted, so they are never
   served;
2. **works out the release** from git, makes it on the deployment, and pins
   it in the entry chunks, so each exception names the release it came from;
3. **starts plovent's browser client**, [`@plovent/browser`](../browser), in
   every page.

Server environments (the Worker, SSR) get the release, and what the site's
server needs to run [`@plovent/worker`](../worker) (`virtual:plovent/server`):
Cloudflare keeps a Worker's own logs, traces and errors, and plovent tells it
which visitor each request served (below).

```ts
// vite.config.ts, TanStack Start on Cloudflare
import { cloudflare } from "@cloudflare/vite-plugin";
import { plovent } from "@plovent/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
	plugins: [plovent(), cloudflare({ viteEnvironment: { name: "ssr" } }), tanstackStart(), react()],
});
```

For Astro, use [`@plovent/astro`](../astro), which wraps this plugin.

## Settings

From the environment, the process's or the project's `.env` files (read as
Vite reads its own; only `PLOVENT_*`), or from options, which win:

| Variable | Option | What it is |
| --- | --- | --- |
| `PLOVENT_HOST` | `host` | The deployment's URL |
| `PLOVENT_PROJECT_TOKEN` | `projectToken` | The project's public token, which pages send events with |
| `PLOVENT_API_TOKEN` | `sourcemaps.apiToken` | A token holding `error_tracking:write`, for the uploads. Keep it in the build's secrets only: it is sent to the deployment in a header and printed nowhere |
| `PLOVENT_PROJECT` | `project` | For a deployment serving several projects, which one uploads go to (`X-Plovent-Project`) |
| `PLOVENT_RELEASE_NAME`, `_VERSION`, `_BUILD` | `release` | The release, where git cannot say |

Without `PLOVENT_API_TOKEN` a build uploads nothing, turns no maps on and
injects nothing, and says so; capture still starts. Without a host or a
project token, nothing is captured, and the build says that too.

Other options:

- `capture: false`: start the client yourself.
- `capture.inject: false`: import `virtual:plovent/client` yourself.
- `capture.dev: true`: send events from `vite dev` (by default the client
  starts opted out there).
- `capture.options`: `createPostHog`'s own options, such as
  `personProfiles`, `capturePageview` or `debug`.
- `capture.errors`, `capture.flags`, `capture.replay`, `capture.autocapture`,
  `capture.heatmaps`, `capture.deadClicks`, `capture.tracing`,
  `capture.cookie`: `true` (the default), `false`, or the options of
  `@plovent/browser`'s `errors`, `flags`, `sessionReplay`, `autocapture`,
  `heatmaps`, `deadClicks`, `tracingHeaders` and `identityCookie` extensions,
  from its `./errors`, `./flags`, `./replay`, `./autocapture`, `./heatmaps`,
  `./dead-clicks`, `./tracing` and `./cookie` entries. Each is installed
  unless it is `false`. Tracing headers and the identity cookie are what the
  site's server knows its visitors by (below); the page starts as the visitor
  its server wrote into it, else as the cookie's, so a visitor keeps one id
  across the site's subdomains. Replay records only where
  the deployment's remote config asks, and its recorder loads only once a
  session is recorded. Autocapture captures clicks, changes, submits and rage
  clicks where remote config lets it, as plovent's does; heatmaps and dead
  clicks only where the project turns them on (`HEATMAPS_OPT_IN`,
  `CAPTURE_DEAD_CLICKS`), unless their `enabled` option says. Each loads what
  does the work only then.
- `server: false`: give the site's server nothing (`virtual:plovent/server`
  is then null, and the middleware does nothing). `server.bootstrap`:
  `false`, or `{ timeoutMs, flagKeys }` (500 ms, every flag);
  `server.serverTiming: false` names no Ray ID.
- `sourcemaps: false`: leave the build's maps alone.
- `sourcemaps.deleteAfterUpload`: delete the maps once the upload is done,
  whether it succeeded or not, so a failed upload never leaves them to be
  served. By default only when the plugin turned them on; an app's own maps
  are kept.
- `sourcemaps.failOnError: true`: fail the build when the upload fails. By
  default it warns; either way the maps are deleted as above, and that
  build's frames do not resolve to their source.

## The site's server

Cloudflare already keeps a Worker's logs and traces, and groups its errors
in Workers Issues with no SDK. plovent tells it which visitor each request
served, and links back, with [`@plovent/worker`](../worker) around every
request: TanStack Start's request middleware, from
`@plovent/vite/tanstack-start`.

```ts
// src/start.ts
import { createMiddleware, createStart } from "@tanstack/react-start";
import { ploventRequest } from "@plovent/vite/tanstack-start";

export const startInstance = createStart(() => ({
	requestMiddleware: [createMiddleware().server(ploventRequest)],
}));
```

It is configured from the build: the project token, the deployment and the
release (`virtual:plovent/server`). For each request it:

- **sets the visitor on the request's span, by random ids only:** `user.id`,
  the visitor's anonymous id, and `session.id`, which Issues shows beside
  each error, with `plovent.release`, `plovent.commit`, `plovent.identified`
  and `plovent.window_id`; read from the tracing headers on the page's own
  requests, or the identity cookie on a page's first request. Never the
  distinct id, which may be an email: Cloudflare keeps what it is given
  until it expires, and no erasure reaches it there (see
  [`@plovent/worker`'s privacy notes](../worker/README.md#privacy));
- **writes a returning visitor's flags into their page**, asked of the
  deployment while the page renders, at most 500 ms, so the page starts with
  them and asks `/flags` nothing (a first visit is served as it is, and the
  browser asks);
- **names the Ray ID** in `Server-Timing: cf-ray;desc="…"`, which a session
  recording keeps with each request.

Turn on Workers traces and Issues in the site's own `wrangler.jsonc`, where
`user.id` and `session.id` then show. To give Cloudflare nothing of the
visitor, leave the middleware out of `requestMiddleware`:

```jsonc
{
	"observability": {
		"traces": { "enabled": true },
		"issues": { "enabled": true }
	}
}
```

The span API (`tracing.getActiveSpan()` from `cloudflare:workers`) is in
workerd since 2026-09-04, announced on 2026-09-25; on an older runtime nothing
is set, and the rest still runs. The middleware never fails a request.

## Source maps and chunk ids

The client's `build.sourcemap` is set to `"hidden"` when the app left it
unset. Set to `true` or `"hidden"`, the app's maps are uploaded and kept;
`false` or `"inline"` leaves nothing to upload, and the build says so.

Each client chunk with a map starts with this line, posthog-cli's snippet
with plovent's globals (`<chunk id>` and `<release id>` JSON strings). Where a
chunk's dynamic imports have dependencies to preload, Vite writes its own
`const __vite__mapDeps=…` line after the plugins' banners, so the snippet is
then the second line; it runs the same, and the map stays right:

```js
!function(){try{var e="undefined"!=typeof window?window:"undefined"!=typeof global?global:"undefined"!=typeof globalThis?globalThis:"undefined"!=typeof self?self:{},n=(new e.Error).stack;n&&(e._ploventChunkIds=e._ploventChunkIds||{},e._ploventChunkIds[n]=<chunk id>)}catch(e){}}();
```

An entry chunk's also pins the release, first loaded chunk winning:

```js
!function(){try{var e="undefined"!=typeof window?window:"undefined"!=typeof global?global:"undefined"!=typeof globalThis?globalThis:"undefined"!=typeof self?self:{};e._ploventReleaseId=e._ploventReleaseId||<release id>;var n=(new e.Error).stack;n&&(e._ploventChunkIds=e._ploventChunkIds||{},e._ploventChunkIds[n]=<chunk id>)}catch(e){}}();
```

Each chunk then ends with `//# chunkId=<chunk id>`, and its map carries
`"chunk_id"`, as posthog-cli writes them, so a chunk injected here and one
injected by posthog-cli resolve alike.

- **The chunk id** is a UUIDv5 of the chunk's own bytes in posthog-cli's
  namespace, so an unchanged chunk keeps its id, and its symbol set is
  uploaded once: a second build of the same code uploads nothing.
- **Where it goes**: under Rolldown, Vite 8's bundler, as PostHog's Rollup
  plugin does it, a placeholder line is added as `postBanner`, after
  minification and with the map shifted by Rolldown, and swapped for the
  snippet; the line holds no mappings, so the map stays valid. Under Rollup,
  the snippet goes at the chunk's end, which moves no code.
- **A chunk without a map**, such as Vite's preload helper, gets nothing.
- **Entry chunks are renamed per release**, as they carry its id; other
  chunks keep their names, and the browser's cache, while their code does.

## The release

Its name is the git repository's (from `origin`'s URL, else the directory's),
its version the commit, unless options or variables say otherwise; a build
number is kept in the version as `version+build`. GitHub Actions' and
Vercel's variables are read as posthog-cli reads them; the repository
itself next; then Workers Builds' and Pages' commit variables. A remote's
credentials, query and fragment are never sent. The release is found again by
the SHA-512 of its name and version, its `hash_id`, as posthog-cli finds it,
so the plugin and the CLI land on the same release.

Symbol sets are not bound to it: each exception names its own release, so
an unchanged chunk is one set across releases.

## Modules

- `virtual:plovent/client` — `plovent`, the page's client, a promise in a
  browser and undefined elsewhere; and `release`. One client per page,
  however many bundles import it (`window.__plovent`). Imported into the
  client's entries for you in a build: a JavaScript entry, such as TanStack
  Start's client entry, gets the import at its end, and an HTML page a
  module script.
- `virtual:plovent/release` — `release`, `{ name, version, commit, branch,
  id }` or null; `id` in the browser only. `import.meta.env.PLOVENT_RELEASE`
  is the version.
- `virtual:plovent/bootstrap` — `bootstrapScript(value)`: a script's text,
  safe to inline, that leaves what a server evaluated for the request in
  `window.__PLOVENT_BOOTSTRAP__`, where the client and the flags extension
  read it as they start. `value` is `{ distinctId, isIdentified?, response?,
  featureFlags? }`: the visitor the server evaluated for, and either
  `fetchFlags`'s answer (from `@plovent/browser/flags`) or flag values alone.
  The client takes the visitor on a first visit only, and the flags only while
  it is that visitor, so nothing flickers and a returning visitor is kept.

  `@plovent/worker` writes it for you (above); by hand:

  ```ts
  import { fetchFlags } from "@plovent/browser/flags";
  import { readIdentityCookie } from "@plovent/browser/cookie";
  import { bootstrapScript } from "virtual:plovent/bootstrap";

  // On the server, for the request's visitor: the identity cookie's.
  const distinctId = readIdentityCookie(request.headers.get("cookie"), projectToken)?.distinctId;
  const response = await fetchFlags({
    apiHost: `${host}/posthog`, // the deployment's origin, as the client's apiHost
    projectToken,
    distinctId,
  });
  const script = bootstrapScript({ distinctId, response });
  // …then put `<script>${script}</script>` in the page's head.
  ```

- `virtual:plovent/server` — the site's server's `@plovent/worker` options,
  from the build: `{ projectToken, host, release, bootstrap, serverTiming }`,
  or null in the client and with `server: false`. The public token only: never
  the API token.
- `@plovent/vite/tanstack-start` — `ploventRequest`, the request middleware
  above, which reads `virtual:plovent/server`.

Add `"@plovent/vite/client"` to tsconfig's `compilerOptions.types` for their
types.

## Weight

The client is `@plovent/browser`'s core and web context; event delivery loads
on the first event. Measured on a page with one small script (this package's
tests' page), with `capture: false` against the default and no extensions:
20.2 KB gzipped more at page load (62 KB raw), and 7.1 KB gzipped more on the
first event. The plugin's own module is a few hundred bytes of it.

The extensions add, gzipped, measured bundled and minified with esbuild: errors about
2 KB, flags about 6 KB and replay about 5 KB at page load, and autocapture,
heatmaps and dead clicks about 1 KB each, about 15 KB the six together, with
the core and web context about 36 KB in all. The rest loads only when used:
errors' processing, the stack parsers with it, about 6 KB when the page is
next idle or on the first exception; replay's recorder, about 38 KB, once a
session is recorded, and each of its parts only where the recording uses it
(console logs about 3 KB, network capture about 6 KB, JSON-LD about 3 KB,
trigger groups about 3 KB), fflate's synchronous gzip, about 4 KB, when the
page is idle once recording has started; autocapture's capturing part, about
7 KB, once remote config lets it capture; dead clicks' detector, about 8 KB,
and heatmaps' collector, about 11 KB with the detector it marks dead clicks
with, only while each is on, about 15 KB the three, as they share their DOM
code and one detector. Tracing headers add about 1.2 KB and the identity
cookie about 1.4 KB at page load, about 39 KB in all with the other six. Turn
off what a site does not use. The site's server adds `@plovent/worker`, about
2.5 KB gzipped, to the Worker.

## Tests

`src/builds.test.ts` builds a TanStack Start site on Cloudflare's Vite plugin
and a plain Vite page with Vite's own CLI, in child processes, uploading to
plovent's own API handlers served from the test process; then it runs each
snippet as a page would, and processes an exception from the built page
through plovent's error tracking against what was uploaded. The release, the
upload's dedupe, a refused token, a build without a token, and an app's own
maps are covered too, as are the errors, flags, replay, autocapture, heatmaps
and dead clicks extensions in the client, with replay's recorder, and what
does autocapture's, heatmaps' and dead clicks' work, each in a chunk of its
own that nothing imports statically. The TanStack Start site runs
`ploventRequest`, and its built Worker is started in workerd (wrangler's
`unstable_startWorker`): a returning visitor's page comes with their flags,
a first visit's as it is, and each with its Ray ID. The sites build against
`@plovent/browser`'s `dist/`, rebuilt first whenever its source is newer.
