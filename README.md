# Plovent

**Growth, analytics, and self-improving Cloudflare sites.** Plovent runs in your own Cloudflare account. It measures what visitors do, lets your AI agent ship a change behind a flag, and proves whether the change worked. The data stays yours, as open Iceberg tables in your R2 bucket.

> Status: **beta.** It has run on Cloudflare since 2026-10-14 and taken real sites' traffic since 2026-10-15. [ROADMAP.md](ROADMAP.md) says what a deployment does by default, what is parked and what follows. [ARCHITECTURE.md](ARCHITECTURE.md) explains how it works, [DESIGN.md](DESIGN.md) why, with the measurements behind each decision. [API.md](API.md) is the HTTP API, and [COMPATIBILITY.md](COMPATIBILITY.md) what PostHog's SDKs are promised.

## Start

1. **Make a deployment.** At [plovent.com/start](https://plovent.com/start), sign in with Cloudflare, name it and choose where its data is kept: it is made in your account in about two minutes. The account must be on Workers Paid, $5 a month. Or make it by hand: [Deploy your own](#deploy-your-own).
2. **Install it on a site**: [TanStack Start, Astro, any other Vite site, or one script tag](#install-on-a-site).
3. **Connect your agent**: [the deployment is an MCP server](#connect-an-agent).

---

## Why

A site should be able to improve itself, and show that it did:

```
observe ──► diagnose ──► act ──► prove ──┐
   ▲                                     │
   └─────────────────────────────────────┘
```

Every stage writes into the same table. An exposure is an event, a decision receipt is an event, a holdout assignment is an event. There is no second data model and no ETL between stages, so what an agent changed, who saw it and what they did next are one question.

## What you get

- **Web and product analytics**: page views and sources, trends, funnels, retention, paths, cohorts, dashboards and SQL over your own tables.
- **Session replay**, and **heatmaps**: each variant's in an experiment, any other page's through the API or your agent.
- **Error tracking**: source-mapped, tied to the release and the code that shipped it. An exception is in the live list in seconds and can alert in seconds more.
- **Feature flags and experiments**, with guardrails that cut a losing variant. Flags can stay in Cloudflare Flagship, with Plovent measuring them ([FLAGS.md](FLAGS.md#where-cloudflare-flagship-fits)).
- **Consent handled**: before a visitor agrees they are counted without cookies, or not as a visitor at all where the law asks that. The banner is shown only in the countries whose law asks for one, and the privacy notice is generated from the project's settings.
- **An agent's seat**: an MCP server and skills, so your coding agent can investigate, change a flag or an experiment within the limits your project sets, and ask a person for what goes past them. Every change is recorded and can be reverted.
- **What machines read**: which AI bots and agents reach the site, an `llms.txt` written by the build, and each page served as Markdown to an agent that asks for it.

## What makes it different

- **Your data, your account, open format.** Events land as Iceberg tables in _your_ R2 bucket, which any engine that reads Iceberg can query.
- **PostHog's SDKs are a way in.** Point `api_host` at `https://<your host>/posthog` and events keep flowing. What that promises — which SDKs, at which versions, with which features — is what [COMPATIBILITY.md](COMPATIBILITY.md) lists, from recordings of the SDKs themselves; Plovent's own clients are the main path.
- **Runs on your Cloudflare account for tens of dollars** ([what it costs](#what-it-costs)). The free build is complete, not a trial.
- **Never trained on your data.**
- **Beside Cloudflare's own tools, not against them.** A Worker's logs, traces and errors stay in Cloudflare's [observability](https://developers.cloudflare.com/observability/) (Workers Logs, Traces, Issues, Monitors); Plovent adds who they happened to and what those people did next, and links each one back by Ray ID, trace and session.

**Historical analytics freshness.** The current data path lands events in batches rather than making every accepted event immediately queryable:

- **The configured file roll is 300 seconds.** The documented Iceberg sink minimum is 60 seconds; the five-minute choice reduces file count and associated costs.
- **Dashboard answers use five-minute caching and rounded query horizons.** Commit timing, refresh behavior and late-arrival indexing also affect observed freshness; these settings must be considered together.

Five minutes is a design setting, not a guaranteed end-to-end upper bound. [ROADMAP.md](ROADMAP.md#freshness-has-two-paths) describes the separate arrival-triggered path beside batched history: built for urgent errors (2026-11-07, API.md §5.22), planned for other live reactions.

## Repo layout

| Path                     | What                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/schema`        | Canonical event model, the `events` every surface is built from (API.md §3.11), stream schema, verified Cloudflare prices                                                                                                                                                                                                                                                                                     |
| `packages/wire-posthog`  | PostHog wire format: decode, clock-skew correction, normalize, responses                                                                                                                                                                                                                                                                             |
| `packages/ingest`        | Tenant-agnostic ingest pipeline and its ports                                                                                                                                                                                                                                                                                                        |
| `packages/person`        | `PersonDO`, each project's persons pooled in 1,024 objects; the cached resolver that keeps them off the hot path, erasing a person from the cells that hold them, and hiding them from every table at once |
| `packages/adapters`      | Cloudflare port implementations: Pipelines sink, tenants, metering, the colo-local result cache                                                                                                                                                                                                                                                                                   |
| `packages/edge`          | The HTTP surface a PostHog SDK sees, shared by both deploy shapes                                                                                                                                                                                                                                                                                    |
| `packages/group`         | `GroupDO`, each project's groups (a company, a workspace) pooled in 1,024 objects, written by `$groupidentify`                                                                                                                                                                                                                                       |
| `packages/ai-costs`      | What an LLM call cost: PostHog's price table and its cost rules, with exact decimal arithmetic and no dependencies                                                                                                                                                                                                                                   |
| `packages/query`         | The dashboard questions as SQL: funnels, retention, cohorts and trends, with what each one reads and costs, and the authenticated route that answers them                                                                                                                                                                                                                                           |
| `packages/flags`         | Feature flags (FLAGS.md): PostHog's Rules v2, evaluated and checked as PostHog does, held to its own corpus; each project's flags in a Durable Object; what `/flags` reads from a request |
| `packages/api`           | The v1 HTTP API (API.md): questions, lists, people, erasure, SQL and exports, tokens and scopes, and its OpenAPI document. Routed by one table of operations and the scope each needs (`operations.ts`), which the document is built from too |
| `apps/auth`              | Where people sign in and use the app (`apps/app`), at the deployment's own address through its binding, and the authorization server for MCP clients (API.md §9): Better Auth on D1; sign in with an account, a passkey, Cloudflare Access or an API token; tokens bound to `/v0/mcp`. And the pages people use: approving an agent's change requests, and watching session recordings in rrweb's player (apps/auth/README.md) |
| `apps/app`               | The app people use: Vite, TanStack Router and Query, Kumo. One static build, served at the root of each deployment's address by its auth Worker, its calls asked of the API as the person signed in (apps/auth/README.md, "The app") |
| `packages/mcp`           | The MCP server at `/v0/mcp`: MCP 2026-07-28 and the 2025 era's `initialize`, one tool per question kind or endpoint, each built from the OpenAPI document and answered by the API itself |
| `packages/sql`           | SQL over virtual tables of events, persons and groups: DataFusion's own parser as WebAssembly, the checks that keep a query to them, the rewrite, and what it costs |
| `packages/rollup`        | The pre-aggregated table's backfill job and watermark, and the reconciliation that checks it against the events table before it may answer                                                                                                                                                                                                                                              |
| `packages/replay`        | Session replay's recording side (REPLAY.md): `/s/` read as PostHog's capture reads it, each session's part as a block with PostHog's summary row, recordings played back and deleted |
| `packages/error-tracking` | Error tracking (API.md §5.22): `$exception` events made into issues as PostHog's cymbal makes them, frames resolved through source maps, issues, symbol sets and releases kept |
| `packages/hog`           | PostHog's Hog: its compiler, ported from the Rust parser and the bytecode compiler, held to their tests, and its TypeScript VM |
| `packages/destinations`  | Destinations (API.md §5.25): PostHog's hog functions, their filters compiled to Hog, matched at ingest, queued and run as PostHog's CDP runs them, with its templates, health and masking |
| `packages/batch-exports` | Batch exports (API.md §5.26): PostHog's events and persons models to S3 or R2, every interval, each run a Cloudflare Workflow; backfills, retries and the integrations holding credentials |
| `packages/warehouse`     | Imports (API.md §5.27): PostHog's data warehouse sources — Stripe first — synced on PostHog's schedules by a Workflow into Iceberg tables the Worker writes, which SQL reads by PostHog's names |
| `packages/library`       | What people save (API.md §5.28–§5.32): saved insights, dashboards and their tiles, alerts and their checks, annotations, notebooks and recording playlists, in one Durable Object per project, `LibraryDO`, whose alarm schedules the alerts; and PostgreSQL's English full-text search, for notebooks |
| `packages/alerts`        | Insight alerts (API.md §5.29): PostHog's config checks, extractors, comparator, schedules, quiet hours, state machine and its threshold, z-score, MAD, IQR and ensemble detectors, numerically as PostHog's; checks run as a Workflow from the library object's alarm |
| `packages/secrets`       | AES-256-GCM sealing under the `ENCRYPTION_KEY` secret, each secret bound to what holds it: destinations' secret inputs and integrations' key pairs |
| `packages/iceberg`       | Iceberg's files and commits, as far as a Worker needs them: Avro manifests, a streaming Parquet writer with every codec PostHog's exports offer, a REST catalog client, equality deletes committed with retries, and tables of the Worker's own made, appended to, overwritten and upserted                                                                                                                                                                                                             |
| `packages/browser`       | Plovent's browser client: PostHog's Capture V1 client, ported, with the page, device and campaign context websites need; and, as extensions ported from posthog-js, error capture (`./errors`), feature flags (`./flags`, `/flags` v3, with a server's bootstrap) and session replay (`./replay`, rrweb's recorder loaded only once a session is recorded) |
| `packages/vite`          | `@plovent/vite`, the Vite plugin for sites on Cloudflare, TanStack Start first: the client's source maps uploaded for error tracking and deleted, chunk ids and the release pinned in the client, and `@plovent/browser` started in every page with errors, flags and replay |
| `packages/astro`         | `@plovent/astro`, the Astro integration (`astro add`): `@plovent/vite`'s plugin in Astro's build, the client started from a page script |
| `packages/openfeature`   | `@plovent/openfeature`: experiments on flags another service keeps (API.md §5.18, `external`). `withExposures` around a Worker's Cloudflare Flagship binding, or `exposureHook` on an OpenFeature SDK, sends each split evaluation to Plovent as an exposure |
| `packages/worker`        | `@plovent/worker`, Plovent in a site's own Cloudflare Worker: which visitor each request serves, set on its span for Cloudflare's Issues and traces; a returning visitor's flags written into the page; pages served counted, and each page as Markdown and `llms.txt` for agents |
| `packages/cookieless`    | Counting before consent: PostHog's daily-salted hash, the countries each way of counting is used in, and the object that keeps the salts |
| `packages/dedupe`        | Ingest's deduplicator: an event an earlier request already took is dropped before anything is made of it |
| `packages/skills`        | The skills an agent reads, served over MCP and shipped in the site packages for TanStack Intent |
| `packages/ui`            | The design system: the theme, its fonts, and the typed layout and text primitives the site and the app compose |
| `apps/edge-self`         | Self-deploy Worker — your sites, your Cloudflare account                                                                                                                                                                                                                                                                                             |
| `apps/site`              | The website: TanStack Start on a Worker. The landing page runs `@plovent/browser` live, answering its own requests in the page until there is a deployment, and shows each event's progress through the pipeline and into the dashboard demo. `pnpm --filter @plovent/site dev` |
| `commercial/edge-hosted` | Hosted Worker — many tenants, metering in the request path. **Not Apache-2.0**                                                                                                                                                                                                                                                                       |
| `bench`                  | Simulation and cost model: the benchmark nobody has published                                                                                                                                                                                                                                                                                        |
| `dogfood`                | `pnpm dogfood`: a real coding agent, Claude Code headless, asked a golden set of tasks over MCP on a local deployment whose seeded answers are known; graded, its transcripts kept to read. Costs model usage, so never in `pnpm test` ([dogfood/README.md](dogfood/README.md)) |
| `scripts/verify.sh`      | `pnpm verify`: the lockfile current and every version in line, lint and format (oxc for TypeScript, ruff for Python), types, the type-aware lint, every test, and the Spark scripts' tests on the daily job's Spark 4.1. Refuses to run without DuckDB, uv and Java 17+, rather than skip what needs them |
| `scripts/update-versions.ts` | `pnpm check:latest` says what is behind, and what holds anything back — a peer's range, Iceberg's Spark, Spark's Java, the test pool's runtime, the week every release waits; `pnpm update:latest` moves everything to the newest it may be, a release that fixes an advisory excepted from the week, installs, and runs `pnpm verify` |
| `scripts/check-versions.ts` | One version of everything: each package's from the pnpm catalog, exact; Spark, Iceberg, Java and Python as the daily job's image has them; ruff; Node, DuckDB and the Workers' compatibility date. Part of `pnpm verify` |
| `scripts/ruff.sh` | ruff, the Python linter and formatter, at the version `.ruff.toml` pins, which uv fetches only once it is a week old. `pnpm check` runs it, `pnpm fix` applies its fixes |
| `scripts/check-r2-sql.ts` | `pnpm check:r2-sql`: each behaviour of Basin SQL the code relies on, asked of Basin SQL itself, with the code that relies on it. Basin SQL is in beta, and changes |
| `scripts/setup-access.ts` | Sets up Cloudflare Access as a way to sign in to the auth Worker: an Access for SaaS OIDC application passing on IdP groups and issuing refresh tokens, a policy of who may sign in, One-time PIN if the account has no login method, and the Worker's three secrets. Run again, it changes only what differs. `--dry-run`, `--recreate` and `--remove` too |
| `scripts/check-deployment.ts` | `pnpm check:deployment`: a deployment's answers — pages, a 50,000-row page, people, SQL, an export, and an events list agreeing with SQL — against Basin SQL asked directly |
| `scripts/provision.ts`   | Generates the immutable Pipelines definitions from the schema                                                                                                                                                                                                                                                                                                                                                        |
| `scripts/configure.ts`   | `pnpm configure`: a deployment's two Worker configs, written from `wrangler.example.jsonc` beside each, every id in them read from the account |
| `scripts/release-site-packages.ts` | `pnpm release:sites`: the site packages packed, checked and published to npm, each after those it depends on; `--dry-run` all but the upload |
| `scripts/erase.py`       | Erases people from every Iceberg table keyed by them, following merges, rewrites the files the deletes touch and retires spent delete files. Drains the erasure queue in the daily job                                                                                                                                                                                                                                                                                                        |
| `scripts/compact_rollup.py` | Regroups each settled day of the rollup into a row per person, day, event and arrival hour, which is what makes it worth reading for browser traffic                                                                                                                                                                                                                                                                                                                                       |
| `scripts/test_*.py`      | The Spark scripts' tests: `erase.py`, `dedupe_events.py`, `compact_rollup.py`, `compact_firsts.py` and `rebuild_rollup.py`, each run unchanged against local Iceberg tables made from production's schemas (`spark_testing.py`), the Worker's equality deletes among them. Part of `pnpm verify` |
| `scripts/dedupe_events.py` | Keeps each event once, the copy that arrived first, over the settled days of a lookback, rewriting a day only where its copies pass a threshold                                                                                                                                                                                                                                                                                                                                             |
| `scripts/compact_firsts.py` | Drops the first-seen table's superseded rows and copies once a day settles, keeping each pair's first events, each once                                                                                                                                                                                                                                                                                                                                                                    |
| `containers/daily`      | The daily job as a Cloudflare Container: a JVM, Spark and the Iceberg jars around those three scripts, started by the Worker's cron                                                                                                                                                                                                                                                                                                                                                              |
| `conformance`            | Real SDK traffic in both capture protocols — posthog-js in Chrome, and posthog-node, -python, -go, -ruby, -php, -dotnet and -rs; PostHog's next browser client and Plovent's own — recorded under PostHog's own compliance contracts and replayed through Plovent. What it records is what [COMPATIBILITY.md](COMPATIBILITY.md) promises |
| `examples`               | Example sites with Plovent installed as the docs say, TanStack Start and Astro on Workers, built by `examples/builds.test.ts`; and `pnpm trace`, events traced through the real ingest code |

The core packages know nothing about how a tenant is identified or where its data lands. Both deploy targets bind the same ports. Extracting a self-deploy build out of a multi-tenant one later is the migration nobody finishes, so it is split from the first commit.

## Install on a site

| The site | Install | Its README |
| --- | --- | --- |
| TanStack Start | `pnpm add -D @plovent/vite`, then `plovent()` in `vite.config.ts` and `ploventRequest` in `src/start.ts` | [packages/vite](packages/vite/README.md) |
| Astro | `pnpm astro add @plovent/astro` | [packages/astro](packages/astro/README.md) |
| Any other Vite site | `pnpm add -D @plovent/vite`, then `plovent()` in `vite.config.ts` | [packages/vite](packages/vite/README.md) |
| Anything else | `@plovent/browser`'s one script tag | [packages/browser](packages/browser/README.md) |
| A Worker whose flags are in Cloudflare Flagship, or any OpenFeature provider | `pnpm add @plovent/openfeature`, then `withExposures(env.FLAGS, …)` around the binding, or `exposureHook(…)` on the SDK: each split reaches Plovent as an exposure, for an experiment with `"external": true` | [packages/openfeature](packages/openfeature/README.md) |

Each takes the deployment's URL and the project's public token
(`PLOVENT_HOST`, `PLOVENT_PROJECT_TOKEN`), and a build uploads source maps
with a token holding `error_tracking:write`, issued with `"expires_at":
null`, in CI's secrets alone. A site on the deployment's own Cloudflare
account binds its `Site` entrypoint, and a site that sends a
Content-Security-Policy adds the deployment's origin to `connect-src`. The
`installing-plovent` skill (`packages/skills`) has all of it, for an agent,
and the website's docs (`apps/site/content/docs`), for a person.

`examples/tanstack-start` and `examples/astro` are those installs done as the
docs say, on Cloudflare Workers: capture with consent by default, a custom
event, errors caught by hand, a flag gating a component, an experiment's
variant rendered on the server, slots, landing pages made without a merge and
pages made from a table. Each has a README that says which file does what.
Copy from them. `examples/builds.test.ts` builds both offline,
and `pnpm check:docs` holds the docs' install snippets to them.

## Connect an agent

The deployment is an MCP server at `https://<host>/v0/mcp` (`packages/mcp`,
API.md §9). With a token on the `agent` template, the default, which reads
what an investigation needs, changes flags and experiments within the
project's limits, describes events and properties, sets up its own
alerts, and proposes project skills and destinations, each waiting for a
person's approval (API.md §3.2, §5.25, §5.29, §5.44, §5.45):

```sh
curl https://<host>/v0/tokens -H "authorization: Bearer $ADMIN_TOKEN" --json '{ "label": "claude: my laptop" }'
claude mcp add --transport http plovent https://<host>/v0/mcp --header "Authorization: Bearer <token>"
```

It lasts 90 days. Or, with the auth Worker deployed, leave out the header,
and the client signs a person in through it (OAuth): with an account (made
at `<auth host>/setup` with a token holding `token:write` and each scope
it gives; everything, `admin`, only with one that holds everything), a passkey,
Cloudflare Access (`scripts/setup-access.ts`) or an API token; the consent
page ticks the `agent` template. The deployment serves Plovent's skills
(`packages/skills/skills`) over MCP's Skills extension and the `skill`
tool, so an agent learns the API it is talking
to.

## Deploy your own

A deployment is two Workers on your Cloudflare account, which must be on
Workers Paid: Pipelines and Containers need it.
- **`apps/edge-self`**, the deployment: it takes events, answers the API
  and MCP, runs the hourly cron, and starts the daily job, a Container.
- **`apps/auth`**, the auth Worker: it signs people in, on D1, serves the
  app, and is the authorization server for MCP clients. Every deployment
  has one, answering at the deployment's own address: the deployment hands
  it a person's pages through its binding, and its own workers.dev address
  sends people there.

Each one's config is `wrangler.jsonc` in its directory, which the
repository does not hold: `wrangler.example.jsonc` beside each has every
value an account's own as a `{{placeholder}}`, and `pnpm configure` writes
yours from them.

You need the Node in `package.json`'s `devEngines` and pnpm; wrangler signed in to the account (`pnpm exec
wrangler login`); a `.env` with `CLOUDFLARE_ACCOUNT_ID`, and
`CLOUDFLARE_API_TOKEN` for pushing the daily job's image; Docker, or Apple's
`container`, to build it; and an R2 API token with Admin Read & Write, made
in the dashboard (R2 > Manage API tokens), in the gitignored
`infra/.catalog-token`. Below, the deployment is `my-plovent`, its bucket
`my-events`, and the account's workers.dev subdomain `<sub>`.

**1. The tables.** A stream's schema, a pipeline's SQL and a sink's config
are create-only on Cloudflare, so a generated script makes them, and you
read it first:

```sh
pnpm provision --bucket my-events   # writes infra/ for that bucket
./infra/provision.sh --dry-run      # what it will make
./infra/provision.sh                # the bucket, its catalog, and the loop's ten streams, sinks and pipelines
./infra/verify.sh                   # what fails silently: compaction, snapshot expiration, each sink's roll
```

`provision.sh` enables catalog compaction **before** the tables exist and
sets a 300-second roll interval rather than the 60-second minimum. Both are
deliberate and both are immutable: file count, not byte count, drives R2's
Class B charge, and an uncompacted table costs ~$1,023/month against ~$2.58
for identical data.

**2. The queues and the database** the Workers bind, made once, each with
`--jurisdiction eu` (or `us`, `fedramp`) where the deployment will have one,
as none can be given one later. Capture sends each batch to the ingest queue,
its exceptions ahead of the rest to the urgent one, whose dead letters the
Worker keeps in the bucket and sends again hourly (API.md §4.8); what it
sends on to destinations goes through theirs, whose dead letters it keeps
and queues again the same way (API.md §5.25):

```sh
pnpm exec wrangler queues create my-plovent-ingest
pnpm exec wrangler queues create my-plovent-ingest-urgent
pnpm exec wrangler queues create my-plovent-ingest-dlq --message-retention-period-secs 1209600
pnpm exec wrangler queues create my-plovent-destinations
pnpm exec wrangler queues create my-plovent-destinations-dlq --message-retention-period-secs 1209600
pnpm exec wrangler d1 create my-plovent-auth
```

**3. The configs**, every id in them read from the account:

```sh
pnpm configure --name my-plovent --bucket my-events --subdomain <sub>
```

It replaces a config naming another Worker only with `--force`. It
reads the ten streams' ids and the database's (wrangler, reading only),
makes the project's public token, and names the daily job's image as step 4
pushes it; `--url` and `--auth-url` in place of `--subdomain` put the two
on custom domains. Run it again after an update: it keeps your projects,
their tokens and the pushed image, and writes the rest from the examples,
new bindings among it, so make lasting changes of your own there.

**4. The daily job's image**, built for linux/amd64 and pushed to the
account's registry, then named in the config: a deploy that names a pushed
image builds nothing.

```sh
set -a; . ./.env; set +a
sh scripts/push-daily-image.sh
```

It is tagged with the last commit to change what it is built from, and
`scripts/check-daily-image.ts` compares the two: edge-self's deploy refuses
an image older than its scripts, and `pnpm verify` warns about one.

**5. The secrets**, a file a Worker, gitignored as every `.env.*` is:

```sh
{
  echo "ADMIN_TOKEN=$(openssl rand -hex 32)"
  echo "ERASURE_TOKEN=$(openssl rand -hex 32)"
  echo "ENCRYPTION_KEY=$(openssl rand -base64 32)"
  echo "MCP_STATE_SECRET=$(openssl rand -base64 32)"
  echo "R2_CATALOG_TOKEN=$(cat infra/.catalog-token)"
  echo "R2_SQL_TOKEN=$(cat infra/.catalog-token)"
} > infra/.env.my-plovent
echo "BETTER_AUTH_SECRET=$(openssl rand -base64 32)" > infra/.env.my-plovent-auth
pnpm --filter @plovent/edge-self exec wrangler secret bulk ../../infra/.env.my-plovent
pnpm --filter @plovent/auth exec wrangler secret bulk ../../infra/.env.my-plovent-auth
```

| Secret | Worker | What it is |
| --- | --- | --- |
| `ADMIN_TOKEN` | edge-self | The first token: every scope, never expires. Break-glass: issue scoped tokens with it, and put it away (API.md §3.2) |
| `R2_SQL_TOKEN` | edge-self | Basin SQL, which answers every question; the catalog token will do |
| `R2_CATALOG_TOKEN` | edge-self | The catalog, written to: the daily job, erasure's deletes, and questions priced before they run |
| `ERASURE_TOKEN` | edge-self | The daily job's report of the erasures it did (API.md §8) |
| `ENCRYPTION_KEY` | edge-self | 32 random bytes in base64, which seal destinations' secrets and integrations' keys (`packages/secrets`) |
| `MCP_STATE_SECRET` | edge-self | Signs change requests' state at `/v0/mcp`; `ADMIN_TOKEN` does until it is set (API.md §5.45) |
| `ACCOUNT_ANALYTICS_TOKEN` | edge-self, optional | A Cloudflare API token with Account Analytics Read, with which the health check counts the rows Pipelines dropped (API.md §4.8), and pages served are read, a site's Worker's count and Cloudflare's of the hosts the projects name in `cloudflare_hosts` that no Worker counts (API.md §5.46); and with Analytics Read on the zones the projects name in `cloudflare_zones`, the requests AI bots made of them (API.md §5.49) |
| `BETTER_AUTH_SECRET` | auth | 32 random bytes or more: Better Auth's own |

`wrangler secret bulk` makes a Worker, empty, where there is none yet (in a
terminal it asks first), so both exist before either is deployed. The two bind each other (the
deployment binds `AUTH`; the auth Worker binds the deployment's
`AuthPages` entrypoint as `API`, and its `Tokens` entrypoint as `TOKENS`),
and Cloudflare refuses a binding to a
Worker that does not exist: made this way, neither first deploy waits on
the other.

**6. The first deploy**, each Worker whole, as a first deploy must be: the
auth Worker's database first, then the deployment, whose `AuthPages` and
`Tokens` entrypoints the auth Worker names, then the auth Worker; then the quick
checks, which wait out the minute a new version takes to reach every
location.

```sh
pnpm --filter @plovent/auth exec wrangler d1 migrations apply my-plovent-auth --remote
pnpm --filter @plovent/edge-self run deploy:direct
pnpm --filter @plovent/auth run deploy:direct
pnpm check:deployment --quick --wait 180 --url https://my-plovent.<sub>.workers.dev
pnpm check:deployment --quick --wait 180 --auth --url https://my-plovent.<sub>.workers.dev
```

The second asks the auth Worker where people reach it, the deployment's own
address unless step 3 gave it another (`--auth-url`): its own workers.dev
host only redirects there.

**7. Tokens.** Issue yourself one with `ADMIN_TOKEN`, on the `admin`
template, and use that; put `ADMIN_TOKEN` away. An agent's is on the
`agent` template ([Connect an agent](#connect-an-agent)); a site's build
and server take theirs as their install says. Each lasts 90 days unless it
says otherwise, and none outlives the token that issued it but a proxy
secret, which lasts until revoked itself (API.md §3.2, §8).

```sh
ADMIN_TOKEN=$(sed -n 's/^ADMIN_TOKEN=//p' infra/.env.my-plovent)
curl https://my-plovent.<sub>.workers.dev/v0/tokens -H "authorization: Bearer $ADMIN_TOKEN" \
  --json '{ "label": "me", "scopes": ["admin"] }'
```

**Every deploy after** goes through `scripts/deploy.ts`:

```sh
pnpm deploy:edge-self --api-token-file <a token with project:read on every project>
pnpm deploy:auth --migrate
```

Each uploads a version, checks it at 0% of the traffic, and only then
deploys it, putting the previous version back where it fails; `wrangler
rollback <version>` undoes a deploy later. Deploy the deployment first
where both change, as the auth Worker names its `AuthPages` and `Tokens`
entrypoints. A
deploy that adds or removes a Durable Object class is
`run deploy:direct`, as a first one is, since Cloudflare takes no version
across one. `pnpm notifications` has Cloudflare email the account when the
deployment is unhealthy (API.md §4.8), [docs/recovery.md](docs/recovery.md)
says how to get back what was lost, and `infra/teardown.sh` takes a
deployment down, refusing any bucket, Worker or stream a config here binds,
and the backup of a bucket one binds.

**More, as wanted:**
- **Several sites:** list them in `PROJECTS` in `wrangler.jsonc`, each with
  its own project token; they share the deployment's streams and tables,
  each with its own people, flags and saved things (API.md §3.2).
- **Parked products:** since 2026-10-08 a deployment offers the loop alone
  unless it says otherwise (ROADMAP.md, "Refocus, 2026-10-08"): the data
  warehouse, revenue analytics, data modeling, batch exports, subscriptions,
  endpoints, notebooks, surveys, early access features, AI observability's
  trace views, evaluations and prompts are parked. Name those to offer in
  `PRODUCTS` in `wrangler.jsonc` (`"surveys,notebooks"`, or `"all"`), and
  give `pnpm provision --products` the same so their tables are made
  (API.md §3.12). Logs, metrics and traces are Cloudflare's: Workers Logs,
  Traces and OTLP export
  ([one observability platform](https://blog.cloudflare.com/one-observability-platform/)).
- **Where the data is kept**, Cloudflare's choice by default. Chosen before
  the first deploy, never after: `pnpm provision --bucket my-events
  --location weur` hints both buckets to a region (`wnam`, `enam`, `weur`,
  `eeur`, `apac`, `oc`; best effort, and only for a bucket made then), and
  `pnpm configure … --jurisdiction eu --location weur` sets `JURISDICTION`,
  which keeps every Durable Object (people, flags, tokens, saved things) in
  `eu`, `us` or `fedramp`, and `DATA_LOCATION`, which the privacy notice
  says; the queues and the database take the same `--jurisdiction` when
  step 2 makes them. The tables can only be hinted: Basin Catalog refuses a bucket with
  a jurisdiction. A deployment that changes its jurisdiction starts every object
  empty, so `configure` changes it only with `--force`. `wrangler dev` has
  no jurisdictions: set `JURISDICTION=` in `apps/edge-self/.dev.vars`.
- **A daily backup of the tables**, off by default: the tables' history is
  a week, and R2 keeps no versions, so a mistake found later is undone only
  from a copy. `pnpm provision --bucket my-events --backup`, then
  `./infra/provision.sh --backup-only` (a new deployment's whole
  `provision.sh` makes it too) for `my-events-backup` and the lifecycle
  rule that deletes each copy 21 days after it was written; uncomment
  `BACKUP` in `apps/edge-self/wrangler.example.jsonc`, `pnpm configure`
  again, and deploy. After each daily job the Worker copies the tables and
  the activity record's archive there; `GET /v0/health` says how the last
  copy went, and [docs/recovery.md](docs/recovery.md) §6 how to restore
  from it. An erased person leaves it within about 30 days.
- **Email**, off by default: alerts, subscriptions and change requests
  emailed through Cloudflare's Email Service, to addresses a project writes
  into its destinations and to no one else (API.md §5.25). Email Sending
  needs Workers Paid; 3,000 emails a month are included, then $0.35 a
  thousand. Onboard the domain you send from, which adds its SPF, DKIM and
  DMARC records (on `cf-bounce`, apart from any Email Routing records):
  `pnpm exec wrangler email sending enable example.com`, then check them
  with `wrangler email sending dns get example.com`. Uncomment
  `"send_email": [{ "name": "EMAIL" }]` and `EMAIL_FROM` (`"Plovent
  <alerts@example.com>"`, an address on that domain) in
  `apps/edge-self/wrangler.example.jsonc`, `pnpm configure` again, and
  deploy; `GET /v0` then says `features.email: true`. To hold the binding
  to that sender or to a list of recipients, add
  `allowed_sender_addresses` or `allowed_destination_addresses` to it.
  Discord and Microsoft Teams need nothing of the deployment: a
  destination takes the channel's incoming-webhook URL.
- **Cloudflare Access** as a way to sign in to the auth Worker:
  `node --experimental-strip-types scripts/setup-access.ts --allow-email you@example.com`.
  While it is set up, an account Access has let in signs in through Access
  alone (no password, passkey or emailed link), twelve hours a session, so
  someone removed from Access is out when their session ends. If Access
  breaks, turn it off in the auth Worker's config, or make a recovery link
  with `ADMIN_TOKEN` (apps/auth/README.md, "Through Access alone").

## Develop

```sh
pnpm install
pnpm test        # every test, incl. PostHog's compliance contracts replayed (conformance/)
pnpm typecheck
pnpm check       # oxlint + oxfmt + dependency-cruiser + ruff
pnpm check:types # the lint rules that need a type checker (slower)
pnpm check:deps  # import rules alone: no cycles, layers, licence boundary
pnpm bench       # simulate the ingest path, print the DO touch ratio
pnpm dogfood     # a real agent over MCP on the golden tasks, graded (costs model usage)
pnpm provision   # generate infra/ and print the wrangler commands
```

**The site packages** (`@plovent/browser`, `@plovent/worker`,
`@plovent/vite`, `@plovent/astro`, `@plovent/openfeature`) are published to
npm under the `plovent` organisation by `pnpm release:sites`
(`scripts/release-site-packages.ts`): each packed, its tarball checked and
published, in that order, each after those it names; `--dry-run` does all but
the upload. The first four name each other by exact version (`workspace:*`,
packed), so a release moves them together, and `@plovent/openfeature`, which
names none of them, with them: bump each `version` and add to each
`CHANGELOG.md` first, and a version npm has already is left as it is. To try
an unreleased change in a site outside this repository, `pnpm pack:sites`
packs the five into `.tarballs/`, and the site points pnpm's `overrides` in its
`pnpm-workspace.yaml` at them, each Plovent package it installs by its
tarball, as `"@plovent/browser": file:vendor/plovent-browser-0.1.0.tgz`.

## What it costs

A deployment's bill is Cloudflare's, paid by its owner. `bench/` models it from
what Cloudflare billed a load test of the real ingest path (2026-10-29/30),
and `pnpm bench:month` prints it:

- **Ingest** was billed $1.16 a million events, $1.86 with the queue in front
  of it that a deployment runs. Workers Logs, on for every request, are the
  largest line; Workers CPU is 2.7 ms an event.
- **A month whole**, at 100M events with a new visitor every ten events and
  every request logged: ingest, storage kept a year and 22k dashboard
  questions come to **$199–$242** with anonymous visitors, by window length
  (7 to 90 days), and **$256–$300** with every visitor identified, logs priced
  as Cloudflare bills them from 2026-12-01. PostHog's list price for the same
  volume is $2,618 anonymous and $5,713 identified.
- **Anonymous visitors make no person** under `@plovent/browser`'s default
  (`identified_only`), so their cost is the request's. Persons are kept many
  to an object, 1,024 objects a project: a new one writes 7.0 rows and keeps
  974 bytes.

It is a model, not a bill: session replay, error tracking and alerts add to
it, and real traffic's properties are likely larger than a load test's. The
site's calculator shows the month with recordings at each volume, and
[DESIGN.md](DESIGN.md) §5 has every measurement and what each leaves out.

Where the bytes are: identifiers are 68% of the events table and timestamps
another 16%, while the `properties` JSON is only 14%: it is repetitive and
compresses 28x, where high-cardinality ids barely compress at all.

## Licensing

**Apache-2.0**, except the `commercial/` directory. See [LICENSE](LICENSE),
[commercial/LICENSE](commercial/LICENSE), and [LICENSING.md](LICENSING.md) for
the reasoning.

The boundary rule:

> Everything you need to run Plovent for yourself is Apache-2.0.
> Only what exists to run it as a service _for other people_ is commercial.

So ingest, the storage schema, person resolution, the query layer, the decision
loop and the lift dashboard are all open. The multi-tenant control plane,
billing and metered AI features are not. **A self-deployed Plovent is a
complete product, not a trial** — if a feature is ever withheld to force an
upgrade, the boundary has been drawn in the wrong place.

Contributions are covered by a [CLA](CLA.md), so the project keeps the option to
relicense later. You keep the copyright in your contribution.

Built with close reference to PostHog's own code, and credited where it is
used: PostHog's repository is MIT outside its proprietary `ee/` directory, whose
code is never read or used. PostHog's SDK compliance harness and adapters are used
directly to test Plovent against PostHog's own contracts — see
`conformance/` and `NOTICE`. Not derived from Hogflare, which carries no license
at all. "PostHog" is a trademark of PostHog Inc., used here only to describe
interoperability.
