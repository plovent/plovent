# plovent

**Product analytics that closes the loop.** Ingest that PostHog's SDKs can send to, open Iceberg tables in your own Cloudflare account, and a decision layer that acts on what the data says — then proves it worked.

> Status: **In development: substantial backend coverage; complete UI workflows and production validation remain the delivery focus.** [The parity inventory](research/posthog-parity-2026-10-03.md) distinguishes built features from gaps and live validation. [ROADMAP.md](ROADMAP.md) sets the current priorities (since 2026-10-08, one workflow first: Vite sites on Cloudflare, TanStack Start and Astro first, run by an AI agent), and [the October 7 evidence note](research/platform-roadmap-evidence-2026-10-07.md) records the competitive findings. [ARCHITECTURE.md](ARCHITECTURE.md) explains the implemented data path; [DESIGN.md](DESIGN.md) records the thesis and decisions. [COMPATIBILITY.md](COMPATIBILITY.md) defines PostHog SDK support, and [API.md](API.md) describes the HTTP API.

---

## Why

The major analytics vendors now offer analysis, agents, flags and experiments around a closed product-development loop. Plovent's ambition is to make that workflow natural for websites on Cloudflare, with source/release context, authorized edge observations and product outcomes connected in the customer's own account.

The workflow we are building is:

```
observe ──► diagnose ──► act ──► prove ──┐
   ▲                                     │
   └─────────────────────────────────────┘
```

Every stage writes into the same table. An exposure is an event, a decision receipt is an event, a holdout assignment is an event. There is no second data model and no ETL between stages — which is why bolting a decision layer onto someone else's analytics never works well.

Three things make it buildable now: Cloudflare has the whole stack in one request path, calibrated decisions got cheap enough to personalize the long tail, and accepting PostHog's SDKs lets an existing setup start sending here by changing its host.

## What makes it different

- **Your data, your account, open format.** Events land as Iceberg tables in _your_ R2 bucket. PostHog's self-hosted build is [officially unsupported](https://posthog.com/docs/self-host/open-source/disclaimer), all paid features are Cloud-only, and their own docs steer you to Cloud above 300k events/month; a team at 10M+ events that wants its data in its own region has nowhere to go.
- **PostHog's SDKs are a way in.** Point `api_host` at `https://<your host>/posthog` and events keep flowing. What that promises — which SDKs, at which versions, with which features — is what [COMPATIBILITY.md](COMPATIBILITY.md) lists, from recordings of the SDKs themselves; plovent's own clients are the main path.
- **Runs on your Cloudflare account for tens of dollars.** The free build is genuinely complete, not crippled.
- **Never trained on your data.** No opt-out fine print.

**Historical analytics freshness.** The current data path lands events in batches rather than making every accepted event immediately queryable:

- **The configured file roll is 300 seconds.** The documented Iceberg sink minimum is 60 seconds; the five-minute choice reduces file count and associated costs.
- **Dashboard answers use five-minute caching and rounded query horizons.** Commit timing, refresh behavior and late-arrival indexing also affect observed freshness; these settings must be considered together.

Five minutes is a design setting, not a guaranteed end-to-end upper bound. [ROADMAP.md](ROADMAP.md#freshness-has-two-paths) proposes a separate arrival-triggered path for urgent errors/live reactions while retaining batched history; that path is planned. [The latency comparison](research/platform-roadmap-evidence-2026-10-07.md#4-freshness-and-the-proposed-urgent-path) separates SDK batching, ingestion, query freshness and alerts, and [performance.md](research/performance.md) preserves the architecture measurements and models.

## Repo layout

| Path                     | What                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/schema`        | Canonical event model, the `events` every surface is built from (API.md §3.11), stream schema, verified Cloudflare prices                                                                                                                                                                                                                                                                                     |
| `packages/wire-posthog`  | PostHog wire format: decode, clock-skew correction, normalize, responses                                                                                                                                                                                                                                                                             |
| `packages/ingest`        | Tenant-agnostic ingest pipeline and its ports                                                                                                                                                                                                                                                                                                        |
| `packages/person`        | `PersonDO`, the cached resolver that keeps it off the hot path, erasing a person from the objects that hold them, and hiding them from every table at once |
| `packages/adapters`      | Cloudflare port implementations: Pipelines sink, tenants, metering, the colo-local result cache                                                                                                                                                                                                                                                                                   |
| `packages/edge`          | The HTTP surface a PostHog SDK sees, shared by both deploy shapes                                                                                                                                                                                                                                                                                    |
| `packages/group`         | Groups: one Durable Object per company or workspace, written by `$groupidentify`                                                                                                                                                                                                                                                                     |
| `packages/ai-costs`      | What an LLM call cost: PostHog's price table and its cost rules, with exact decimal arithmetic and no dependencies                                                                                                                                                                                                                                   |
| `packages/query`         | The dashboard questions as SQL: funnels, retention, cohorts and trends, with what each one reads and costs, and the authenticated route that answers them                                                                                                                                                                                                                                           |
| `packages/flags`         | Feature flags (FLAGS.md): PostHog's Rules v2, evaluated and checked as PostHog does, held to its own corpus; each project's flags in a Durable Object; what `/flags` reads from a request |
| `packages/api`           | The v1 HTTP API (API.md): questions, lists, people, erasure, SQL and exports, tokens and scopes, and its OpenAPI document. Routed by one table of operations and the scope each needs (`operations.ts`), which the document is built from too |
| `apps/auth`              | Optional authorization server for MCP clients (API.md §9): Better Auth on D1; sign in with an account, a passkey, Cloudflare Access or an API token; tokens bound to `/v0/mcp`. And the pages people use: approving an agent's change requests, and watching session recordings in rrweb's player (apps/auth/README.md) |
| `packages/mcp`           | The MCP server at `/mcp`: MCP 2026-07-28 and the 2025 era's `initialize`, one tool per question kind or endpoint, each built from the OpenAPI document and answered by the API itself |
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
| `packages/browser`       | plovent's browser client: PostHog's Capture V1 client, ported, with the page, device and campaign context websites need; and, as extensions ported from posthog-js, error capture (`./errors`), feature flags (`./flags`, `/flags` v3, with a server's bootstrap) and session replay (`./replay`, rrweb's recorder loaded only once a session is recorded) |
| `packages/vite`          | `@plovent/vite`, the Vite plugin for sites on Cloudflare, TanStack Start first: the client's source maps uploaded for error tracking and deleted, chunk ids and the release pinned in the client, and `@plovent/browser` started in every page with errors, flags and replay |
| `packages/astro`         | `@plovent/astro`, the Astro integration (`astro add`): `@plovent/vite`'s plugin in Astro's build, the client started from a page script |
| `apps/edge-self`         | Self-deploy Worker — your sites, your Cloudflare account                                                                                                                                                                                                                                                                                             |
| `apps/site`              | The website: TanStack Start on a Worker. The landing page runs `@plovent/browser` live, answering its own requests in the page until there is a deployment, and shows each event's progress through the pipeline and into the dashboard demo. `pnpm --filter @plovent/site dev` |
| `commercial/edge-hosted` | Hosted Worker — many tenants, metering in the request path. **Not Apache-2.0**                                                                                                                                                                                                                                                                       |
| `bench`                  | Simulation and cost model: the benchmark nobody has published                                                                                                                                                                                                                                                                                        |
| `scripts/verify.sh`      | `pnpm verify`: the lockfile current and every version in line, lint and format (oxc for TypeScript, ruff for Python), types, the type-aware lint, every test, and the Spark scripts' tests on the daily job's Spark 4.1. Refuses to run without DuckDB, uv and Java 17+, rather than skip what needs them |
| `scripts/update-versions.ts` | `pnpm check:latest` says what is behind, and what holds anything back — a peer's range, Iceberg's Spark, Spark's Java, the test pool's runtime, the week every release waits; `pnpm update:latest` moves everything to the newest it may be, a release that fixes an advisory excepted from the week, installs, and runs `pnpm verify` |
| `scripts/check-versions.ts` | One version of everything: each package's from the pnpm catalog, exact; Spark, Iceberg, Java and Python as the daily job's image has them; ruff; Node, DuckDB and the Workers' compatibility date. Part of `pnpm verify` |
| `scripts/ruff.sh` | ruff, the Python linter and formatter, at the version `.ruff.toml` pins, which uv fetches only once it is a week old. `pnpm check` runs it, `pnpm fix` applies its fixes |
| `scripts/check-r2-sql.ts` | `pnpm check:r2-sql`: each behaviour of Basin SQL the code relies on, asked of Basin SQL itself, with the code that relies on it. Basin SQL is in beta, and changes |
| `scripts/setup-access.ts` | Sets up Cloudflare Access as a way to sign in to the auth Worker: an Access for SaaS OIDC application passing on IdP groups and issuing refresh tokens, a policy of who may sign in, One-time PIN if the account has no login method, and the Worker's three secrets. Run again, it changes only what differs. `--dry-run`, `--recreate` and `--remove` too |
| `scripts/check-deployment.ts` | `pnpm check:deployment`: a deployment's answers — pages, a 50,000-row page, people, SQL, an export, and an events list agreeing with SQL — against Basin SQL asked directly |
| `scripts/provision.ts`   | Generates the immutable Pipelines definitions from the schema                                                                                                                                                                                                                                                                                                                                                        |
| `scripts/erase.py`       | Erases people from every Iceberg table keyed by them, following merges, rewrites the files the deletes touch and retires spent delete files. Drains the erasure queue in the daily job                                                                                                                                                                                                                                                                                                        |
| `scripts/compact_rollup.py` | Regroups each settled day of the rollup into a row per person, day, event and arrival hour, which is what makes it worth reading for browser traffic                                                                                                                                                                                                                                                                                                                                       |
| `scripts/test_*.py`      | The Spark scripts' tests: `erase.py`, `compact_rollup.py`, `compact_firsts.py` and `rebuild_rollup.py`, each run unchanged against local Iceberg tables made from production's schemas (`spark_testing.py`), the Worker's equality deletes among them. Part of `pnpm verify` |
| `scripts/compact_firsts.py` | Drops the first-seen table's superseded rows and copies once a day settles, keeping each pair's first events, each once                                                                                                                                                                                                                                                                                                                                                                    |
| `containers/daily`      | The daily job as a Cloudflare Container: a JVM, Spark and the Iceberg jars around those three scripts, started by the Worker's cron                                                                                                                                                                                                                                                                                                                                                              |
| `conformance`            | Real SDK traffic in both capture protocols — posthog-js in Chrome, and posthog-node, -python, -go, -ruby, -php, -dotnet and -rs; PostHog's next browser client and plovent's own — recorded under PostHog's own compliance contracts and replayed through plovent. What it records is what [COMPATIBILITY.md](COMPATIBILITY.md) promises |
| `research`               | The three research passes this is built on                                                                                                                                                                                                                                                                                                           |

The core packages know nothing about how a tenant is identified or where its data lands. Both deploy targets bind the same ports. Extracting a self-deploy build out of a multi-tenant one later is the migration nobody finishes, so it is split from the first commit.

## Develop

```sh
pnpm install
pnpm test        # 3,579 tests, incl. PostHog's compliance contracts replayed (conformance/)
pnpm typecheck
pnpm check       # oxlint + oxfmt + dependency-cruiser + ruff
pnpm check:types # the lint rules that need a type checker (slower)
pnpm check:deps  # import rules alone: no cycles, layers, licence boundary
pnpm bench       # simulate the ingest path, print the DO touch ratio
pnpm provision   # generate infra/ and print the wrangler commands
```

Deploying needs the Pipelines resources first, because a stream's schema, a
pipeline's SQL and a sink's config are all create-only on Cloudflare:

```sh
pnpm provision --bucket my-events               # generates infra/
CATALOG_TOKEN=<r2 admin rw token> ./infra/provision.sh
./infra/verify.sh                               # checks what fails silently
# put the three stream IDs into apps/edge-self/wrangler.jsonc, then:
pnpm --filter @plovent/edge-self run deploy:direct   # the first deploy
pnpm deploy:edge-self                                # every one after
```

`pnpm deploy:edge-self` and `pnpm deploy:auth` (`scripts/deploy.ts`) upload
a version, check it at 0% of the traffic, and only then deploy it, putting
the previous version back where it fails; `wrangler rollback <version>`
undoes a deploy later. A Worker's first deploy, and one that adds or removes
a Durable Object class, is `run deploy:direct`. `ADMIN_TOKEN` is break-glass:
issue scoped tokens with it (API.md §3.2). `pnpm notifications` has
Cloudflare email the account when the deployment is unhealthy (API.md §4.8),
and [docs/recovery.md](docs/recovery.md) says how to get back what was lost.

The daily job runs in a Cloudflare Container. `sh scripts/push-daily-image.sh`
builds its image with Apple's `container`, or Docker where that is what runs,
pushes it to Cloudflare's registry and names it in `apps/edge-self/wrangler.jsonc`:
a deploy that names a pushed image builds nothing. The image is tagged with
the last commit to change what it is built from, and
`scripts/check-daily-image.ts` compares the two: edge-self's `deploy` refuses
an image older than its scripts, and `pnpm verify` warns about one.

One deployment serves several sites: list them in `PROJECTS` in
`wrangler.jsonc`, each with its own project token, and they share its streams
and tables, each with its own people, flags and saved things (API.md §3.2).

Since 2026-10-08 a deployment offers the loop alone unless it says
otherwise (ROADMAP.md, "Refocus, 2026-10-08"): the products built beyond it —
logs, metrics, tracing, the data warehouse, revenue analytics, data modeling,
batch exports, subscriptions, endpoints, notebooks, surveys, early access
features, AI observability's trace views, evaluations and prompts — are
parked. Name those to offer in `PRODUCTS` in `wrangler.jsonc`
(`"logs,surveys"`, or `"all"`), and give `pnpm provision --products` the same
so their tables are made (API.md §3.12).

`provision.sh` enables catalog compaction **before** the table exists and sets a
300-second roll interval rather than the 60-second minimum. Both are deliberate
and both are immutable: file count, not byte count, drives R2's Class B charge,
and an uncompacted table costs ~$1,023/month against ~$2.58 for identical data.
See [query-lab/R2-LAYER.md](query-lab/R2-LAYER.md).

## The number v0 exists to find

Nobody has published measured cost, ingest latency and query latency for a PostHog-compatible pipeline at 10M–250M events/month on Cloudflare. `bench/` produces that table.

The specific unknown was the **Durable Object touch ratio** — how many events actually need person-state coordination versus resolving from cache. The original cost model excluded that line and worried about it.

`pnpm bench` now answers it, and the answer is that it does not matter. The ratio
ranges from 0.006 to 0.741 touches per event across traffic shapes — a 120×
spread — but at $0.15 per million Durable Object requests, even the worst case
costs $27.62/month at 250M events. The realistic mixed profile costs **$1.53/month
at 100M events**. That models every event as wanting a person; under posthog-js's
default configuration, anonymous visitors' events are personless and write
nothing, but each new visitor is still looked up once, as PostHog does, so the
figure barely moves: 0.10 touches per event on the mixed profile.

So ingest on Cloudflare is as cheap as the thesis hoped, and **the cost question
is entirely on the read side**. If query costs land where the research feared —
30–150 GB scanned per 90-day dashboard window, $550–$2,750/month in Basin SQL scans —
then "runs entirely on Cloudflare" fails and the query layer needs a different
engine. That is v1's job.

`query-lab/` has now answered the read side too, against local Parquet. All four
dashboard shapes — funnel, retention, cohort, trend — are expressible inside
Basin SQL's documented surface — person queries resolving anonymous visitors
through PostHog-style overrides, as they must. Priced whole on 2026-10-03 (`pnpm
bench:month`): at 100M events/month, ingest, storage and 22k questions come to
**$24–$68/month** on Cloudflare, by window length (7 to 90 days). PostHog
charges $2,618–$5,713 for the same volume. The research feared $550–$2,750 in
scans alone and called it fatal, so **the kill criterion does not fire**. See
DESIGN.md §5.

The surprise is where the bytes are: identifiers are 68% of the table and
timestamps another 16%, while the `properties` JSON blob everyone assumes
dominates is only 14% — it is repetitive and compresses 28x, where
high-cardinality ids barely compress at all. `event_id`, which no dashboard query
reads, is a fifth of the table on its own.

Two things left to test against a real endpoint: whether Basin SQL prunes
columns (a 4.2x swing), and whether its budget gate admits the retention query
at scale.

## Licensing

**Apache-2.0**, except the `commercial/` directory. See [LICENSE](LICENSE),
[commercial/LICENSE](commercial/LICENSE), and [LICENSING.md](LICENSING.md) for
the reasoning.

The boundary rule:

> Everything you need to run plovent for yourself is Apache-2.0.
> Only what exists to run it as a service _for other people_ is commercial.

So ingest, the storage schema, person resolution, the query layer, the decision
loop and the lift dashboard are all open. The multi-tenant control plane,
billing and metered AI features are not. **A self-deployed plovent is a
complete product, not a trial** — if a feature is ever withheld to force an
upgrade, the boundary has been drawn in the wrong place.

Contributions are covered by a [CLA](CLA.md), so the project keeps the option to
relicense later. You keep the copyright in your contribution.

Built with close reference to PostHog's own code, and credited where it is
used: PostHog's repository is MIT outside its proprietary `ee/` directory, whose
code is never read or used. PostHog's SDK compliance harness and adapters are used
directly to test plovent against PostHog's own contracts — see
`conformance/` and `NOTICE`. Not derived from Hogflare, which carries no license
at all. "PostHog" is a trademark of PostHog Inc., used here only to describe
interoperability.
