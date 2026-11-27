# Plovent example: Astro

A whole Astro site on Cloudflare Workers, with Plovent installed through
`@plovent/astro` as [the docs](https://plovent.com/docs/install) say. Copy
from it, and compare your site against it when something does not work.
Plovent's tests build it on every change, and it ships inside the
`installing-plovent` skill.

## What it shows

- **The install**: `plovent()` beside Cloudflare's adapter in
  `astro.config.mjs`, and `"main": "@plovent/astro/worker"` in
  `wrangler.jsonc`. The integration adds Plovent's middleware itself, for
  pages rendered on demand.
- **Consent**: `capture.consent.banner.privacyUrl` points the banner at
  `/privacy`, where `src/pages/privacy.astro` renders the deployment's
  notice (`<PrivacyNotice required />`, on demand); `<PrivacyChoices />` in
  `src/layouts/Layout.astro` opens the choice again.
- **Events, errors and flags in the browser**: the script of
  `src/pages/index.astro` reads `virtual:plovent/client`, sends `signed_up`,
  captures a caught error, and shows a flag (`isFeatureEnabled`) and an
  experiment's variant (`getFeatureFlag`); an uncaught error needs no code.
- **An experiment rendered on the server**: `src/pages/experiment.astro`
  reads `Astro.locals.plovent.variant(…)`, reports with `<Exposure flag>`,
  and says a shared cache may keep the page.
- **Slots**: `defineSlot` with a Valibot schema in `src/slots.ts`; read on
  demand with `Astro.locals.plovent.slot(…)` and `<Exposure slot>` in
  `src/pages/experiment.astro`; rendered with `<Slot>` on a prerendered
  page, `src/pages/landing.astro`, where the Worker swaps in a visitor's
  variant.
- **Landing pages made without a merge**: the section slots in
  `src/sections.ts` and their components in `src/components/`, rendered by
  `src/pages/lp/[slug].astro` (`Astro.locals.plovent.landing(…)`,
  `<Sections>`) and listed by `src/pages/sitemap-pages.xml.ts`.
- **Pages from a table**: `tableLoader` in `src/content.config.ts` checks the
  rows that `src/pages/compare/[tool].astro` builds.

Not set here: tools for agents (`siteTools`), and a service binding to the
deployment (`server.binding`), which a site on the deployment's own
Cloudflare account needs. `@plovent/worker` is not installed by itself:
`@plovent/astro`'s middleware and Worker entry run it.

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
(`workspace:*`, `catalog:`). In a site of your own, `pnpm astro add
@plovent/astro`, and `pnpm add @plovent/browser` for the page's script.

```sh
pnpm install && pnpm build   # at the repository's root: the packages it imports
cd examples/astro
pnpm dev                     # astro dev
pnpm build                   # astro build
pnpm preview                 # astro preview
pnpm exec wrangler deploy    # after a build: package.json has no deploy script
```

## Read first

`astro.config.mjs` and `wrangler.jsonc` are the install;
`src/pages/index.astro` is Plovent from the site's own code;
`src/pages/experiment.astro` is a variant and a slot decided on the server;
`src/slots.ts` and `src/pages/landing.astro` are a slot on a static page.

Next: [the docs](https://plovent.com/docs/install), `@plovent/astro`'s
[README](../../packages/astro/README.md) (also
[on npm](https://www.npmjs.com/package/@plovent/astro)), and
[the TanStack Start example](../tanstack-start/README.md).
