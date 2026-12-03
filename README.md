# Plovent

**Growth, analytics, and self-improving Cloudflare sites.**

Plovent is an analytics and experimentation stack that runs in your own Cloudflare account. It shows you who visits and what they do, catches errors, records sessions, and runs feature flags and A/B tests. Your coding agent can use all of it too, so it can ship a change behind a flag and find out whether the change worked.

Your data never leaves your account. Events are stored as open Iceberg tables in your own R2 bucket.

> **Status: beta.** It has taken real sites' traffic since October 2026. [ROADMAP.md](ROADMAP.md) says what is on by default and what comes next.

## Motivation

We run a handful of sites on Cloudflare, and three things kept bothering us.

**Analytics is expensive, and the data isn't yours.** Product analytics is priced by the event and kept in the vendor's cloud. At 100 million events a month the list prices run to thousands of dollars, for data you can only reach through someone else's API.

**Cloudflare already has the parts.** If your site runs on Workers, the same account can take events (Workers), store them (Pipelines and R2), query them (SQL over Iceberg) and remember each visitor (Durable Objects). What's missing is the product on top. Plovent is that product, and it installs into your account in about two minutes.

**Agents can change a site, but can't tell if the change helped.** A coding agent can rewrite a headline in a minute. Knowing whether the new one is better takes measurement, a flag and an experiment, all in one place the agent can reach. Plovent puts them there, so the loop closes:

```
observe ──► diagnose ──► act ──► prove ──┐
   ▲                                     │
   └─────────────────────────────────────┘
```

Every step writes to the same events table, so "what changed, who saw it, and what did they do next" is one query.

## What you get

- **Analytics**: page views, sources, trends, funnels, retention, paths, cohorts, dashboards, and SQL over your own tables.
- **Error tracking**: source-mapped, tied to the release that shipped the bug, and in the live list within seconds.
- **Session replay and heatmaps.**
- **Feature flags and experiments**, with guardrails that stop a variant that is hurting. Flags can also stay in Cloudflare Flagship, with Plovent measuring them ([FLAGS.md](FLAGS.md)).
- **Consent handled for you**: visitors are counted without cookies until they agree, and the banner only shows in countries whose law asks for one.
- **A seat for your agent**: an MCP server and skills. The agent can investigate, and change flags and experiments within limits you set. Every change is recorded and can be undone.

Good to know:

- Dashboard numbers can be about five minutes behind, because events land in batches. Errors show up within seconds.
- Plovent sits beside Cloudflare's own logs, traces and monitors. It doesn't replace them.
- Your data is never used to train anything.

## Quick start

1. **Create a deployment.** Go to [plovent.com/start](https://plovent.com/start), sign in with Cloudflare, name it and pick a region. It takes about two minutes. Your account needs Workers Paid ($5 a month). Prefer to do it by hand? See [docs/deploy.md](docs/deploy.md).
2. **Install it on your site** ([below](#install-on-a-site)).
3. **Connect your agent** ([below](#connect-an-agent)).

## Install on a site

| Your site           | Install                                                                 | Details                                    |
| ------------------- | ----------------------------------------------------------------------- | ------------------------------------------ |
| TanStack Start      | `pnpm add -D @plovent/vite`, then `plovent()` in `vite.config.ts` and `ploventRequest` in `src/start.ts` | [packages/vite](packages/vite/README.md)   |
| Astro               | `pnpm astro add @plovent/astro`                                         | [packages/astro](packages/astro/README.md) |
| Any other Vite site | `pnpm add -D @plovent/vite`, then add `plovent()` to `vite.config.ts`    | [packages/vite](packages/vite/README.md)   |
| Anything else       | One script tag from `@plovent/browser`                                  | [packages/browser](packages/browser/README.md) |
| Flags in Cloudflare Flagship or OpenFeature | `pnpm add @plovent/openfeature`                 | [packages/openfeature](packages/openfeature/README.md) |

Each one needs two values: your deployment's URL (`PLOVENT_HOST`) and the project's public token (`PLOVENT_PROJECT_TOKEN`).

There are complete example sites in [`examples/tanstack-start`](examples/tanstack-start) and [`examples/astro`](examples/astro). Copy from them. The full guides are at [plovent.com/docs](https://plovent.com/docs).

## Connect an agent

Every deployment is an MCP server at `https://<host>/v0/mcp`. Make a token for the agent, then add the server:

```sh
curl https://<host>/v0/tokens -H "authorization: Bearer $ADMIN_TOKEN" --json '{ "label": "claude: my laptop" }'
claude mcp add --transport http plovent https://<host>/v0/mcp --header "Authorization: Bearer <token>"
```

The token lasts 90 days. By default it lets the agent read what an investigation needs and change flags and experiments within your project's limits. Anything past those limits waits for a person to approve it.

You can also leave out the header, and the client will sign you in through the browser instead. [API.md](API.md) §9 has the details.

## What it costs

Plovent itself is free. You pay Cloudflare for what your deployment uses:

- **Small sites**: the $5 a month for Workers Paid is most of the bill.
- **100 million events a month**: about $200 to $300, depending on how many visitors are identified and how far back your queries look.

These come from what Cloudflare billed for load tests of the real ingest path. They are a model, not a quote: replay, error tracking and alerts add to it. `pnpm bench:month` prints the full breakdown, and [DESIGN.md](DESIGN.md) §5 has every measurement.

## Develop

```sh
pnpm install
pnpm test        # every test
pnpm typecheck
pnpm check       # lint, format, import rules, docs
pnpm verify      # everything a change must pass
```

Nothing here needs a Cloudflare account. [CONTRIBUTING.md](CONTRIBUTING.md) has the rest.

## Find your way around

| If you want to know                   | Read                                                 |
| ------------------------------------- | ---------------------------------------------------- |
| How it works, with diagrams           | [ARCHITECTURE.md](ARCHITECTURE.md)                   |
| Why it's built this way               | [DESIGN.md](DESIGN.md)                               |
| The HTTP API                          | [API.md](API.md)                                     |
| Feature flags                         | [FLAGS.md](FLAGS.md)                                 |
| Session replay                        | [REPLAY.md](REPLAY.md)                               |
| Which third-party SDKs work with it   | [COMPATIBILITY.md](COMPATIBILITY.md)                 |
| How to deploy by hand                 | [docs/deploy.md](docs/deploy.md)                     |
| How to recover lost data              | [docs/recovery.md](docs/recovery.md)                 |
| What each package and script is       | [docs/repo-layout.md](docs/repo-layout.md)           |

The short version of the layout: `packages/` holds the libraries, `apps/edge-self` is the Worker you deploy, `apps/auth` signs people in, `apps/app` is the dashboard, and `apps/site` is the website.

## Prior art

Plovent stands on two projects:

- **[PostHog](https://posthog.com)** showed that one open-source tool can cover analytics, replay, flags and experiments. Plovent accepts its SDKs' wire protocol, so a site already using them can switch by changing one host ([COMPATIBILITY.md](COMPATIBILITY.md)), and much of Plovent was written with close reference to its MIT-licensed code, credited in [NOTICE](NOTICE).
- **[Rybbit](https://github.com/rybbit-io/rybbit)** showed how small a tracking script can be and how simple self-hosted web analytics can feel. Its script size and its bot detection were the bar we measured ours against.

## Licensing

**Apache-2.0**, except the `commercial/` directory.

The rule: everything you need to run Plovent for yourself is open. Only what exists to run it as a service for other people is commercial. A self-deployed Plovent is the complete product, not a trial.

Contributions are covered by a [CLA](CLA.md); you keep the copyright in what you contribute. [LICENSING.md](LICENSING.md) explains the reasoning.
