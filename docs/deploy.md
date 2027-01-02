# Deploy your own, by hand

Most people install from [plovent.com/start](https://plovent.com/start), which signs in with Cloudflare and takes these steps for you. This is the same route by hand.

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
./infra/provision.sh                # the bucket, its catalog, and twelve streams, sinks and pipelines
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
pnpm exec wrangler queues create my-plovent-evaluations
pnpm exec wrangler queues create my-plovent-destinations-dlq --message-retention-period-secs 1209600
pnpm exec wrangler d1 create my-plovent-auth
```

**3. The configs**, every id in them read from the account:

```sh
pnpm configure --name my-plovent --bucket my-events --subdomain <sub>
```

It replaces a config naming another Worker only with `--force`. It
reads the selected streams' ids and the database's (wrangler, reading only),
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

Once you have a token with `project:read` on every project, repeat the API
check with `--api-token-file infra/.api-token --products all` or your selected
list. It checks the running Worker's feature flags in `GET /v0` and fails if a
requested product is unavailable. Token-authenticated edge deployments check
the configured products before sending traffic and again after switching.

**7. Tokens.** Issue yourself one with `ADMIN_TOKEN`, on the `admin`
template, and use that; put `ADMIN_TOKEN` away. An agent's is on the
`agent` template ([Connect an agent](../README.md#connect-an-agent)); a site's build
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
deployment is unhealthy (API.md §4.8), [recovery.md](recovery.md)
says how to get back what was lost, and `infra/teardown.sh` takes a
deployment down, refusing any bucket, Worker or stream a config here binds,
and the backup of a bucket one binds.

Every `wrangler dev`, deploy, version upload and dry run of the deployment
builds it first (`apps/edge-self/scripts/build.mjs`, the config's
`build`), into modules: capture and flags in the main module, the rest
loaded when first used, so that Cloudflare takes its startup (API.md
§4.8). `pnpm --filter @plovent/edge-self exec wrangler check startup`
profiles it locally; `wrangler versions upload` prints Cloudflare's own
figure, without the version taking traffic.

**More, as wanted:**
- **Several sites:** list them in `PROJECTS` in `wrangler.jsonc`, each with
  its own project token; they share the deployment's streams and tables,
  each with its own people, flags and saved things (API.md §3.2).
- **Product selection.** New installs include all twelve products in API.md §3.12.
  To install a subset, pass the same `--products surveys,notebooks` (for example)
  to both `pnpm provision` and `pnpm configure`. Use `--products ""` for only
  core analytics. Skip the evaluations queue when excluding evaluations.
  Reconfiguration preserves a Worker's selection unless overridden. Before
  expanding a core install with an existing catalog, run `pnpm provision
  --bucket my-events --products batch_exports,revenue_analytics` with just
  the missing products, inspect `./infra/provision.sh --products-only --dry-run`,
  then run `./infra/provision.sh --products-only`. Create the evaluations queue
  if needed and pass the full desired list to `pnpm configure --products`. Batch exports use
  `person_distinct_ids` and revenue analytics uses `person_event_revenue`.
  Logs, metrics and traces are Cloudflare's: Workers Logs,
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
  copy went, and [recovery.md](recovery.md) §6 how to restore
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

## End-to-end checks

Use a dedicated test deployment. Install Google Chrome and run these commands
from the repository root.

```sh
pnpm e2e --api-token-file infra/.api-token
pnpm e2e:release --release <release-directory> --bucket my-events --token-file infra/.catalog-token
```

The first command reads the configured deployment from
`apps/edge-self/wrangler.jsonc`. It creates a synthetic visitor, flags and an
experiment, waits for events to reach the tables, and reads back replay frames.
Allow several minutes for the pipelines. It removes its flags, experiment and
recordings, resolves its issues, and checks that erasure hides the visitor's
events. Anonymous heatmap points expire with the table. See `scripts/e2e.ts`
for token scopes and cleanup of interrupted runs.

The second command takes a trusted local directory containing `release.json`
from `pnpm release`. It builds the site middleware, submits forms in Chrome
and checks product workflows against the packaged Worker in local storage.
Chrome opens all twelve product screens, submits eight creation forms,
pages through notebooks, reads a saved note, runs an endpoint and pauses
a batch export. The harness checks the dashboard's allowed routes and
write fields. It supplies local credentials outside the browser, so these
checks do not exercise live sign-in.
It compares a saved endpoint with a direct R2 SQL count. The test bucket
must have events in the default project between 24 hours and 10 minutes ago.
The notification test routes a single webhook to a temporary HTTP receiver
on this machine. Stripe and catalog responses are fixtures. Turnstile uses
a fixture by default. Add `--live-turnstile` to load Cloudflare's widget in
Chrome and use Siteverify with Cloudflare's public test keys. The form and
its answers stay local. These checks leave the deployed Worker unchanged.
