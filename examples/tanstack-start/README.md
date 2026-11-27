# Plovent example: TanStack Start

A whole TanStack Start site on Cloudflare Workers, with Plovent installed
through `@plovent/vite` as [the docs](https://plovent.com/docs/install) say.
Copy from it, and compare your site against it when something does not work.
Plovent's tests build it on every change, and it ships inside the
`installing-plovent` skill.

## What it shows

- **The install**: `plovent()` in `vite.config.ts`, `ploventRequest` as the
  request middleware in `src/start.ts`, and the Worker's entry wrapped in
  `ploventFetch` in `src/server.ts`, which serves each page's Markdown at
  `<path>.md` and counts `llms.txt`, written by the build from the sitemap
  (`llmsTxt` and `tanstackStart({ sitemap, pages })` in `vite.config.ts`).
- **Consent**: `capture.consent.banner.privacyUrl` points the banner at
  `/privacy`, where `src/routes/privacy.tsx` renders the deployment's notice
  (`<PrivacyNotice>`); `<PrivacyChoices />` in `src/routes/__root.tsx` opens
  the choice again.
- **Events, errors and a flag in the browser**: `capture`,
  `captureException` and `useBrowserFlag` in `src/plovent.ts`, over
  `virtual:plovent/client`; `src/routes/index.tsx` sends `signed_up`, a
  caught error and an uncaught one, and shows what the flag gates.
- **An experiment rendered on the server**: `ploventContext` and
  `<PloventProvider>` in `src/routes/__root.tsx`, `useVariant` and
  `<Experiment>` in `src/routes/index.tsx`, a page a shared cache may keep.
- **Slots**: `defineSlot` with a Zod schema and a locked prop in
  `src/hero.tsx`, rendered on demand, under layouts (`src/routes/docs.tsx`,
  `src/routes/_marketing.tsx`), and on a prerendered page
  (`src/routes/landing.tsx`) where the Worker swaps in a visitor's variant.
- **Landing pages made without a merge**: the section slots in
  `src/sections.tsx`, rendered by `src/routes/lp.$slug.tsx` (`landingPage`,
  `<LandingSections>`) and listed by `src/routes/sitemap-pages[.]xml.ts`.
- **Pages from a table**: `tablePages` in `src/comparisons.ts` checks the
  rows that `src/routes/compare.$tool.tsx` renders.

Not set here: tools for agents (`siteTools`), and a service binding to the
deployment (`server.binding`), which a site on the deployment's own
Cloudflare account needs. `@plovent/worker` is not installed by itself:
`@plovent/vite/tanstack-start` runs it.

## Run it

You need a deployment: [plovent.com/start](https://plovent.com/start) makes
one, or [Deploy your own](../../README.md#deploy-your-own). `.env.example`
names what the site takes from it: `PLOVENT_HOST`, the deployment's URL, and
`PLOVENT_PROJECT_TOKEN`, the project's public token (`phc_…`). Copy it to
`.env`; in a checkout of this repository, where `.env` already holds the
tests' placeholders, use `.env.local`, which git ignores and which wins.
`PLOVENT_API_TOKEN`, which uploads a build's source maps, goes in CI's
secrets or `.env.local` only; without it a build uploads nothing.

`package.json` names Plovent's packages as this repository links them
(`workspace:*`, `catalog:`). In a site of your own, `pnpm add -D
@plovent/vite`, and `pnpm add @plovent/browser` for `src/plovent.ts`.

```sh
pnpm install && pnpm build   # at the repository's root: the packages it imports
cd examples/tanstack-start
pnpm dev                     # vite dev
pnpm build                   # vite build
pnpm preview                 # vite preview
pnpm typecheck               # tsc --noEmit
pnpm exec wrangler deploy    # after a build: package.json has no deploy script
```

## Read first

`vite.config.ts`, `src/start.ts` and `src/server.ts` are the install;
`wrangler.jsonc` names the Worker's entry, its assets and its observability;
`src/routes/__root.tsx`, `src/plovent.ts` and `src/routes/index.tsx` are
Plovent from the site's own code; `src/hero.tsx` is a slot.

Next: [the docs](https://plovent.com/docs/install), `@plovent/vite`'s
[README](../../packages/vite/README.md) (also
[on npm](https://www.npmjs.com/package/@plovent/vite)), and
[the Astro example](../astro/README.md).
