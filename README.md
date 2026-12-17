<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/wordmark-dark.png">
    <img src="docs/images/wordmark-light.png" alt="Plovent" width="300">
  </picture>
</h1>

<p align="center"><strong>Growth, analytics, and self-improving Cloudflare sites.</strong></p>

<p align="center">
<a href="https://plovent.com/start">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/deploy-dark.png">
    <img src="docs/images/deploy-light.png" alt="Deploy Plovent to your Cloudflare account" width="380">
  </picture>
</a>
</p>

<p align="center">
  <a href="https://plovent.com/docs">Docs</a> ·
  <a href="ARCHITECTURE.md">How it works</a> ·
  <a href="#-what-it-costs">What it costs</a> ·
  <a href="ROADMAP.md">Roadmap</a>
</p>

Plovent is an analytics and experimentation stack that runs in your own Cloudflare account. It shows you who visits and what they do, catches errors, records sessions, and runs feature flags and A/B tests. Your coding agent can use all of it too, so it can ship a change behind a flag and find out whether the change worked.

🔒 Your data never leaves your account. Events are stored as open Iceberg tables in your own R2 bucket.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/dashboard-dark.png">
    <img src="docs/images/dashboard-light.png" alt="The dashboard: events a day, page views, and what your agent changed within your limits" width="830">
  </picture>
</p>

> **Status: beta.** It has taken real sites' traffic since October 2026. [ROADMAP.md](ROADMAP.md) says what is on by default and what comes next.

## 💡 Motivation

We run a handful of sites on Cloudflare, and three things kept bothering us.

**Analytics is expensive, and the data isn't yours.** Product analytics is priced by the event and kept in the vendor's cloud. [PostHog](https://posthog.com) is the best of them, a cut above Amplitude, Mixpanel and the rest: open source, every product in one place, its prices on the page. It is still built for one company with one product. Its free plan holds one project and its paid plan six; unlimited projects come in a $250-a-month package, single sign-on and access roles in dearer ones up to Enterprise at a price you ask for; and every project's events add up to one bill, about $2,600 a month at 100 million. That hurts now that an agent can build a site in an afternoon and one person runs a portfolio of them. One Plovent deployment serves all your sites, each its own project, for what Cloudflare charges, and the data stays in your bucket.

**Cloudflare already has the parts.** If your site runs on Workers, the same account can take events (Workers), store them (Pipelines and R2), query them (SQL over Iceberg) and remember each visitor (Durable Objects). What's missing is the product on top. Plovent is that product, and it installs into your account in about two minutes.

**Agents can change a site, but can't tell if the change helped.** A coding agent can rewrite a headline in a minute. Knowing whether the new one is better takes measurement, a flag and an experiment, all in one place the agent can reach. Plovent puts them there, so the loop closes:

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/loop-dark.png">
    <img src="docs/images/loop-light.png" alt="The loop: observe what visitors do, diagnose where it goes wrong, act by shipping a change behind a flag, prove whether it helped, and round again" width="760">
  </picture>
</p>

Every step writes to the same events table, so "what changed, who saw it, and what did they do next" is one query.

## ☁️ What only Cloudflare makes possible

Plovent isn't a server app moved to the edge. It is put together from Cloudflare's own parts, and each one does a job that would otherwise be a service of yours to run:

- ⚡ **Workers: capture runs where your site already runs.** Events go to a Worker on the same network that serves your pages, from your site's own domain if you like. In your site's Worker, a visitor's flags are decided while the page renders, so the page arrives with them: no flicker, and no second request. A site that only wants page views can count them as each page is served, with no script at all.
- 🧠 **Durable Objects: who each visitor is, with no database server.** Small stateful objects beside the Worker remember which person a visitor is and which events they already sent, so an anonymous visitor becomes a known user and an event sent twice is counted once. That is the work of Postgres, Redis and Kafka in other stacks.
- 📬 **Queues: an answer means the batch is kept.** Capture answers once a batch is on a queue, so a spike or a slow moment further on doesn't lose events. Errors skip the line on a queue of their own.
- 🧊 **Pipelines, R2 and Basin SQL: a warehouse with nothing to size.** Events land as Iceberg tables in your bucket and are queried with SQL where they sit. There is no cluster, and R2 charges nothing for egress, so any other engine can read the same tables. This is a big part of why Plovent is, as far as we know, the most affordable analytics engine at scale: a year of 100 million events a month takes $0.44 a month to store.
- 📈 **Room for Wikipedia.** Nothing here is one machine to outgrow. By Cloudflare's own limits a single stream takes about 740,000 events a second, and every Wikimedia site together serves about 11 billion page views a month, some 4,300 a second. We have good reason to expect Plovent to carry traffic like that comfortably, and more so with sampling, which keeps a share of visitors and weights every answer to match. Our load tests sent millions of events through the real ingest path, and the price at 100 million a month is worked out from what Cloudflare billed for them.
- 🩺 **Workers AI: errors diagnosed inside your account.** A new error's likely cause and next step are written by a model running on Workers AI, held within Cloudflare's free daily allowance unless you raise it.
- 🕵️ **What no script can see.** Bots and AI crawlers never run your JavaScript. Cloudflare sees them anyway, and Plovent reads its counts for the AI bots report.
- 🔗 **One click from a visitor to Cloudflare's own record.** Every response carries its Ray ID, so a failed request in a session recording leads to what Cloudflare logged and traced for it, and an error in Cloudflare leads back to the visitor's session.
- 🚩 **Flags can stay in Cloudflare Flagship**, with Plovent measuring them ([FLAGS.md](FLAGS.md)).

## 🛋️ No server to babysit

You can get close to these prices by self-hosting an open-source analytics stack. Then you own a server: a database to size, disks to watch, upgrades to plan, backups to test, and a pager when it falls over on a busy day.

Plovent has none of that, because there is no machine:

- 🧩 **Nothing to patch or scale.** Cloudflare runs every part, and each one grows with your traffic on its own.
- 💤 **You pay for what it does.** A quiet site pays for almost nothing past Workers Paid. There is no instance idling at 3 a.m.
- ⏱️ **Two minutes to install, one button to update.** Sign in with Cloudflare, name it, and the install makes every piece in your account. A new release is offered on the same page, and your data and settings stay.
- 🧹 **Clean to leave.** The same page removes it. The tables in your bucket are open Iceberg, yours to keep.

## 🧰 What you get

- 📊 **Analytics**: page views, sources, trends, funnels, retention, paths, cohorts, dashboards, and SQL over your own tables.
- 🐛 **Error tracking**: source-mapped, tied to the release that shipped the bug, and in the live list within seconds.
- 🎬 **Session replay and heatmaps.**
- 🚩 **Feature flags and experiments**, with guardrails that stop a variant that is hurting. Flags can also stay in Cloudflare Flagship, with Plovent measuring them ([FLAGS.md](FLAGS.md)).
- 🍪 **Consent handled for you**: visitors are counted without cookies until they agree, and the banner only shows in countries whose law asks for one.
- 🤖 **A seat for your agent**: an MCP server and skills. The agent can investigate, and change flags and experiments within limits you set. Every change is recorded and can be undone.

Good to know:

- Dashboard numbers can be about five minutes behind, because events land in batches. Errors show up within seconds.
- Plovent sits beside Cloudflare's own logs, traces and monitors. It doesn't replace them.
- Your data is never used to train anything.

## 🚀 Quick start

1. **Create a deployment.** Go to [plovent.com/start](https://plovent.com/start), sign in with Cloudflare, name it and pick a region. It can take up to ten minutes. Your account needs Workers Paid ($5 a month). Prefer to do it by hand? See [docs/deploy.md](docs/deploy.md).
2. **Install it on your site** ([below](#-install-on-a-site)).
3. **Connect your agent** ([below](#-connect-an-agent)).

<p align="center">
<a href="https://plovent.com/start">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/deploy-dark.png">
    <img src="docs/images/deploy-light.png" alt="Deploy Plovent to your Cloudflare account" width="380">
  </picture>
</a>
</p>

This is everything the install makes, all of it in your account and under your name:

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/install-dark.png">
    <img src="docs/images/install-light.png" alt="What an install makes in your Cloudflare account: a Worker, Pipelines streams, an R2 bucket, queues, a sign-in Worker with D1, a daily container and three API tokens, with your sites sending events in" width="830">
  </picture>
</p>

## 📦 Install on a site

| Your site           | Install                                                                 | Details                                    |
| ------------------- | ----------------------------------------------------------------------- | ------------------------------------------ |
| <img src="docs/images/tanstack.png" alt="" height="18"> TanStack Start | `pnpm add -D @plovent/vite`, then `plovent()` in `vite.config.ts` and `ploventRequest` in `src/start.ts` | [packages/vite](packages/vite/README.md)   |
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/astro-dark.svg"><img src="docs/images/astro-light.svg" alt="" height="18"></picture> Astro | `pnpm astro add @plovent/astro`                                         | [packages/astro](packages/astro/README.md) |
| Any other Vite site | `pnpm add -D @plovent/vite`, then add `plovent()` to `vite.config.ts`    | [packages/vite](packages/vite/README.md)   |
| Anything else       | One script tag from `@plovent/browser`                                  | [packages/browser](packages/browser/README.md) |
| An Expo app         | `pnpm add @plovent/react-native`, then `getPloventExpoConfig` in `metro.config.js` and the config plugin in `app.json` | [packages/react-native](packages/react-native/README.md) |
| Flags in Cloudflare Flagship or OpenFeature | `pnpm add @plovent/openfeature`                 | [packages/openfeature](packages/openfeature/README.md) |

Each one needs two values: your deployment's URL (`PLOVENT_HOST`) and the project's public token (`PLOVENT_PROJECT_TOKEN`); an Expo app gives them to `createPlovent` as `apiHost` and `projectToken`.

There are complete example sites in [`examples/tanstack-start`](examples/tanstack-start) and [`examples/astro`](examples/astro). Copy from them. The full guides are at [plovent.com/docs](https://plovent.com/docs).

## 🤖 Connect an agent

Every deployment is an MCP server at `https://<host>/v0/mcp`. Make a token for the agent, then add the server:

```sh
curl https://<host>/v0/tokens -H "authorization: Bearer $ADMIN_TOKEN" --json '{ "label": "claude: my laptop" }'
claude mcp add --transport http plovent https://<host>/v0/mcp --header "Authorization: Bearer <token>"
```

The token lasts 90 days. By default it lets the agent read what an investigation needs and change flags and experiments within your project's limits. Anything past those limits waits for a person to approve it.

You can also leave out the header, and the client will sign you in through the browser instead. [API.md](API.md) §9 has the details.

## 💸 What it costs

Plovent itself is free. You pay Cloudflare for what your deployment uses, replay, errors and alerts included:

| A month of                                              | Plovent, on your Cloudflare bill              | PostHog, at list price |
| ------------------------------------------------------- | --------------------------------------------- | ---------------------- |
| 🌱 **A typical site**: 1M events, 5,000 recordings      | **about $7**, most of it the $5 Workers Paid  | inside its free tiers  |
| 🌿 **A busy site**: 10M events, 50,000 recordings       | **$28 to $33**                                | $497                   |
| 🌳 **A large one**: 100M events, 50,000 recordings      | **$219 to $270**                              | $2,791                 |

A million events is roughly 150,000 to 500,000 page views, by how much you capture on each. An account that already pays for Workers Paid adds about $2 for the typical site. Each range runs from questions that look back a week to ones that look back 90 days, and identifying every visitor adds about $58 at 100 million events.

<p align="center">
  <a href="https://plovent.com/#cost">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/prices-dark.png">
    <img src="docs/images/prices-light.png" alt="A month at 10 million events and 50,000 session recordings: Plovent $28.09 to $33.24 on your own Cloudflare bill, PostHog $497, Mixpanel Growth from $1,176" width="830">
  </picture>
  </a>
</p>

Each figure in the picture is read off that product's own pricing page, and the [calculator on plovent.com](https://plovent.com/#cost) lets you set your own volume.

Plovent's figures come from what Cloudflare billed for load tests of the real ingest path. They are a model, not a quote. `pnpm bench:month` prints the full breakdown, and [DESIGN.md](DESIGN.md) §5 has every measurement.

## 🛠️ Develop

```sh
pnpm install
pnpm test        # every test
pnpm typecheck
pnpm check       # lint, format, import rules, docs
pnpm verify      # everything a change must pass
```

Nothing here needs a Cloudflare account. [CONTRIBUTING.md](CONTRIBUTING.md) has the rest.

## 🗺️ Find your way around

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

## 🙏 Prior art

Plovent stands on two projects:

- **[PostHog](https://posthog.com)** showed that one open-source tool can cover analytics, replay, flags and experiments. Plovent accepts its SDKs' wire protocol, so a site already using them can switch by changing one host ([COMPATIBILITY.md](COMPATIBILITY.md)), and much of Plovent was written with close reference to its MIT-licensed code, credited in [NOTICE](NOTICE).
- **[Rybbit](https://github.com/rybbit-io/rybbit)** showed how small a tracking script can be and how simple self-hosted web analytics can feel. Its script size and its bot detection were the bar we measured ours against.

## ⚖️ Licensing

**Apache-2.0**, except the `commercial/` directory.

The rule: everything you need to run Plovent for yourself is open. Only what exists to run it as a service for other people is commercial. A self-deployed Plovent is the complete product, not a trial.

Contributions are covered by a [CLA](CLA.md); you keep the copyright in what you contribute. [LICENSING.md](LICENSING.md) explains the reasoning.
