# Plovent: design decisions and evidence

> **This is the _why_.** For _how it works_ — diagrams, and one event traced
> through the real code — start with [ARCHITECTURE.md](ARCHITECTURE.md).

_Written 2026-09-17 and updated since. The measurements below are dated evidence, not a claim that every planned workflow is live. [ROADMAP.md](ROADMAP.md) says what a deployment does by default, what is parked and what follows._

---

## 1. The thesis

Product analytics was long an **open** loop. Tools were good at telling you what happened and did little to change what happens next, and the four arcs of the loop were separate products:

| Arc          | What it does                                            |
| ------------ | ------------------------------------------------------- |
| **Observe**  | Capture events, sessions, people                        |
| **Diagnose** | Find the friction in what was captured                  |
| **Act**      | Change the page, the copy, the flag, for _this_ visitor |
| **Prove**    | Show the change caused the lift                         |

**Plovent closes the loop, and proves it.** An event that reveals friction becomes a decision that changes the next visitor's experience, and the holdout proves whether it worked: inside one system, on one data model, in the customer's own Cloudflare account. Three things shape it:

- **How measurement connects to action.** Plovent attaches an interoperable record of changes, exposures, randomized assignments and measured outcomes to whichever agent made the change, in the customer's own account.
- **Where the data lives.** Open Iceberg tables in the customer's own R2 bucket, in their own Cloudflare account.
- **How little it takes.** One deploy into the account the site already pays for, with Cloudflare's services (Pipelines, R2, Basin SQL, Durable Objects, Workers AI) arriving as one product.

What makes this buildable now:

1. **Cloudflare has the whole stack.** Workers at the edge for sub-50ms decisions, Durable Objects for per-person state, Pipelines → R2 Iceberg for open storage, Basin SQL for queries, Workers AI + AI Gateway for inference, Browser Run for rasterizing replays. One team can run ingest, decisioning and inference in the same request.
2. **Decisions got cheap enough to personalize the long tail.** Calibrated typed decisions run at roughly $84 per million. At that price you personalize every page, not just the five that carry enough traffic to A/B test.
3. **PostHog's SDKs are the on-ramp, not the road.** Accepting their wire format unmodified turns "migrate your analytics" into "change one host setting". What that promises is scoped, not parity: the SDKs, versions and features [COMPATIBILITY.md](COMPATIBILITY.md) lists, which recordings of the SDKs themselves back. PostHog's changes are followed by choice, not obligation — its SDKs are its to change, and it changes them often — and Plovent's own clients, Capture V1 only, are the main path and the home of what only Plovent does.

---

## 2. The loop, concretely

```
              ┌──────────────────────────── the closed loop ─────────────────────────────┐
              │                                                                          │
              ▼                                                                          │
  ┌───────────────────────┐     ┌────────────────────┐     ┌───────────────────┐     ┌────────────────┐
  │  OBSERVE              │     │  DIAGNOSE          │     │  ACT              │     │  PROVE         │
  │                       │     │                    │     │                   │     │                │
  │ PostHog-compatible    │────►│ Replay review      │────►│ Contextual bandit │────►│ Persistent     │
  │ ingest → DO person    │     │ Friction scanners  │     │ over typed,       │     │ holdout        │
  │ state → Pipelines →   │     │ Anomaly detection  │     │ calibrated        │     │ Sequential     │
  │ R2 Iceberg            │     │ → structured       │     │ decisions         │     │ stats          │
  │                       │     │   findings         │     │ Flags, variants,  │     │ Lift dashboard │
  │ (customer's bucket)   │     │                    │     │ copy slots        │     │                │
  └───────────────────────┘     └────────────────────┘     └───────────────────┘     └────────────────┘
              ▲                                                                          │
              │                    exposures + conversions are events                    │
              └──────────────────────────────────────────────────────────────────────────┘
```

The loop closes because **every stage emits events into the same table**. An exposure is an event. A decision receipt is an event. A scanner observation is an event. A holdout assignment is an event. There is no second data model and no ETL between stages — which is exactly why bolting a decision layer onto someone else's analytics never works well.

---

## 3. Deployment shape: one core, two hosts

Everything tenant-specific is a **port**. The core packages know nothing about how a tenant is identified, where its data lands, or who pays.

```
packages/schema        ← canonical event model, Iceberg schema, cost constants
packages/wire-posthog  ← PostHog wire format: decode, normalize, respond
packages/ai-costs      ← PostHog's price table, what an LLM call cost
packages/ingest        ← tenant-agnostic pipeline + port interfaces
        │
        ├─── apps/edge-self    ← the customer's sites from env vars; their Cloudflare account
        └─── commercial/edge-hosted  ← many tenants from a registry; metering in the
                                      request path. Not Apache-2.0.
```

|                   | **edge-self**                                                                                                                                                     | **edge-hosted**                                 |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| Tenant resolution | The deployer's own projects, from `wrangler.jsonc` vars: one site or several, sharing streams and tables (API.md §3.2)                                            | API key → registry lookup (cached)              |
| Data lands in     | Customer's R2 bucket + Basin Catalog                                                                                                                              | Our R2, or customer's via delegated creds       |
| Metering          | None — customer pays Cloudflare directly                                                                                                                          | In the request path; quota + billing            |
| AI inference      | Customer's Workers AI binding or own keys via AI Gateway                                                                                                          | Ours, metered per unit of work                  |
| Licence           | Apache-2.0, free forever                                                                                                                                          | Commercial (`commercial/LICENSE`)               |

Building both from the first commit is deliberate: extracting a self-deploy build out of a multi-tenant one later is the migration nobody finishes.

### The hosted-tenancy problem

_Verified 2026-09-17; decided 2026-09-27: a table per tenant._ Two Cloudflare facts collide in the hosted shape, and neither affects self-deploy:

- **Iceberg tables cannot be partitioned by `project_id`** (see §4). One shared table means every tenant's query scans every tenant's files — wrong on cost and wrong on isolation.
- **Pipelines open-beta account limits are 20 streams, 20 sinks and 20 pipelines**, with 5 MB per ingest request and 1 GB/s per stream (Cloudflare's limits page, updated 2026-10-01, as read 2026-10-21; the per-stream rate was 5 MB/s before). A deployment was ten of each when this was decided. It is twelve now with every parked product, ten for the loop alone (`scripts/provision.ts`): events, persons, person overrides, person distinct ids, groups, the rollup, the 15-minute counts, the first-seen and revenue tables, recordings' summary rows and their console lines, and heatmaps. Logs, metrics and spans, five more, went with their retirement on 2026-11-10.

So a table per tenant — the correct answer on isolation — fit **two tenants per Cloudflare account** at ten streams each, and fits one at seventeen, until those limits lift. The candidate resolutions were:

1. **Table per tenant, many Cloudflare accounts.** Correct isolation, real operational weight, and account sprawl.
2. **Shared table, tenant filter at query time.** Trivial to build, but every query scans every tenant and the isolation story is a `WHERE` clause.
3. **Shared table for small tenants, dedicated table above a volume threshold.** Two code paths.
4. **Request a limit increase and pick (1).** Cloudflare documents a form for this. Cheapest if it works, and worth asking before building around it.

**Decided, 2026-09-27: a table per tenant** — (1), and (4).

- **Isolation.** A tenant's queries read only its files, and its erasure rewrites only its files.
- **Residency.** A tenant's tables can live in a bucket in its region. Today that is a location hint, since Basin Catalog refuses a jurisdictional bucket (measured 2026-09-22 and again 2026-10-21, [research/data-residency.md](research/data-residency.md)); a jurisdiction once it accepts one. Its person state can take a Durable Object jurisdiction now (`JURISDICTION`, 2026-10-21).
- **Migrations, tenant by tenant.** A stream's schema, a pipeline's SQL and a sink are immutable, so a change is a script run against each tenant's tables in turn. That lets a change reach a few tenants before the rest, and lets tenants run different versions: A/B tests among them.
- **The cost is accounts.** At seventeen streams a tenant, an account holds one tenant until Cloudflare raises its limits, so hosted needs the increase, or an account per tenant, from its second tenant on.
- The query layer filters every virtual table by project all the same, as HogQL filters by team: a second guard, not the isolation.

Self-deploy shares one set of tables among its deployer's own sites (API.md §3.2), every read filtered by project, so none of this applies: the isolation it needs is between someone's own sites, not between strangers. Another reason to ship that shape first while the hosted answer settles.

---

## 4. Ingest spine (v0)

```
  posthog-js / posthog-node          (unmodified, api_host = your Worker's /posthog)
         │
         ▼  POST /e/ /batch/ /i/v0/e/   /i/v1/analytics/events   /flags/   /s/
  ┌─────────────────────────────────────────────────────────────────────┐
  │  Ingest Worker                                                      │
  │   1. decode      gzip / deflate / form base64 / raw JSON, capped    │
  │   2. authenticate  token → tenant (port)                            │
  │   3. normalize   wire event → canonical Event                       │
  │   4. clock-skew  correct timestamp from sent_at                     │
  │   5. resolve     distinct_id → person_id                            │
  │   6. emit        canonical events to the sink (port)                │
  └─────────────────────────────────────────────────────────────────────┘
         │                                    │
         │ merges, first sight,               │ every event
         │ property writes that change        │
         ▼                                    ▼
  ┌──────────────────┐                ┌──────────────────┐
  │ PersonDO         │  overrides and │ Pipelines streams│
  │ one per person id│  persons, from │ events,          │
  │ SQLite-backed    │  an alarm      │ person_overrides,│
  │ PostHog's person │ ─────────────▶ │ persons          │
  │ rules: attach,   │                │        ▼         │
  │ merge, props     │                │ Basin Catalog    │
  │                  │                │ (Iceberg)        │
  └──────────────────┘                └──────────────────┘
         ▲                                    │
         │ cached per isolate and colo        ▼
         └───────────────────           Basin SQL / DuckDB
```

**The Durable Object is the cost risk.** One DO touch per identified event is the line the cost model in the original research explicitly excluded, and it is the single biggest unknown in the ingest economics. The design mitigates it: DOs are touched for merges (`$identify`, `$create_alias`, `$merge_dangerously`), first sight of a `distinct_id`, and property writes worth writing — PostHog's rule, under which a new `$current_url` or `$browser` alone is not. Steady-state events for a known person resolve from a cache read. And **personless events create and write nothing** — posthog-js marks every anonymous visitor's events `$process_person_profile: false` by default. As PostHog does, they look the visitor up, from cache first and then a read-only DO call that stores nothing; the answer, "no person" included, is cached. Without a person, the id is derived from the `distinct_id` by hashing, with PostHog's own derivation, which is the id any later person will have; where a distinct id ends up on someone else's person, a `person_overrides` row says so, as PostHog's `person_distinct_id_overrides` does. See [ARCHITECTURE.md](ARCHITECTURE.md) step 4. **Measuring the real ratio is v0's job.**

**Two protocols, and nothing older.** PostHog's SDKs speak its first capture protocol by default, and its clean replacement, Capture V1, behind an opt-in in four server SDKs and exclusively in its next browser client. Plovent accepts both, V1's AI endpoint included — PostHog's server serves `/i/v1/ai/events` and its SDKs have yet to move there from `/i/v0/ai/batch/` — and nothing older that a current SDK does not send. LLM analytics also arrive as OpenTelemetry spans, over PostHog's OTLP endpoint, and become the same `$ai_*` events. A browser can speak V1 today with Plovent's own client, `@plovent/browser`: a port of PostHog's unreleased `@posthog/browser`, which sends no page or device context, with posthog-js's web context added. PostHog's own server still carries a decade of forms: lz64 compression, `?data=` GET requests, per-event `offset` timestamps, Mixpanel-era `/engage/`, `/track/` and `/capture/`, `/decide/`. Each was checked against the source of all twelve PostHog SDK families and left out, and with lz64 went the one runtime dependency and an uncapped decompression path. What is kept of PostHog's semantics is kept because behaviour depends on it, not because PostHog has it: `person_created_at` is null where PostHog's non-nullable ClickHouse column forces a 1970 date, events store the `$set` the SDK sent rather than the server's copies of the event's own properties, which made a stored event's properties 72% larger on real posthog-js traffic, and persons carry no `$creator_event_uuid`. The conformance harness holds Plovent to both protocols, as eight SDKs send the first, and four server SDKs and the V1 browser clients the second (`conformance/`).

**The price table ships in the Worker.** PostHog's `llm-costs.json` is 377 KB on disk and about 14.7 KB gzipped in a bundle — it is mostly repeated keys, so it compresses hard. Shipping it means an LLM call is priced with no network call, no cache to warm and no per-request latency, which is the point of doing it at ingest at all. The price is that a price change is a deploy: the table is a snapshot of OpenRouter's catalog, taken byte for byte from PostHog so that refreshing it is a diff against their next snapshot rather than a merge (`pnpm refresh-ai-costs`). If staleness ever costs more than a deploy does, the table moves to KV or R2 with the bundled copy as the fallback; nothing in the package assumes where it came from.

**Person semantics are PostHog's, not ours.** Which merges happen, which are refused, whose id survives, how properties combine, and that an AI event only ever reads its person — all of it is ported from PostHog's ingestion code and checked against PostHog's own person-state tests, run through the whole pipeline into real Durable Objects. What Plovent changes is only the machinery: a merge is a short protocol across Durable Objects instead of one Postgres transaction.

### Canonical event

One row, one event, Iceberg-native. Hot fields are promoted to real columns; the long tail stays in a JSON blob so the schema never blocks an SDK change.

| Column                                | Type            | Notes                                                                                                                                        |
| ------------------------------------- | --------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `event_id`                            | `string`        | client `uuid`, or generated                                                                                                                  |
| `project_id`                          | `string`        | constant in self-deploy; partition key when hosted                                                                                           |
| `event`                               | `string`        | `$pageview`, `$identify`, …                                                                                                                  |
| `timestamp`                           | `timestamp`     | clock-skew corrected                                                                                                                         |
| `ingested_at`                         | `timestamp`     | server receive time                                                                                                                          |
| `distinct_id`                         | `string`        | as sent                                                                                                                                      |
| `person_id`                           | `string`        | the person at ingest; `person_overrides` corrects ids that later moved                                                                       |
| `session_id`                          | `string`        | `$session_id`                                                                                                                                |
| `window_id`                           | `string`        | `$window_id`                                                                                                                                 |
| `properties`                          | `string` (JSON) | everything else                                                                                                                              |
| `person_properties`                   | `string` (JSON) | snapshot at ingest                                                                                                                           |
| `person_created_at`                   | `timestamp`     | the person's creation as of the event; null when there is none, where PostHog's non-nullable ClickHouse column forces `1970-01-01T00:00:05Z` |
| `person_mode`                         | `string`        | `full`, `propertyless` or `force_upgrade`, as PostHog records it                                                                             |
| `elements_chain`                      | `string`        | autocapture                                                                                                                                  |
| `lib`, `lib_version`                  | `string`        | SDK provenance                                                                                                                               |
| `url`, `host`, `pathname`, `referrer` | `string`        | promoted from properties                                                                                                                     |
| `country`, `region`, `city`           | `string`        | from `cf` object, no third-party enrichment                                                                                                  |
| `decision_id`                         | `string`        | **nullable — the loop's join key**                                                                                                           |

`decision_id` is why this is not just another analytics schema. Every event that resulted from a decision carries the decision's id, so attribution from exposure to conversion is a join on one column rather than a session-stitching heuristic.

### People as they are now

An event's `person_properties` is the person as they were at that event, and a personless event has none. The person as they are now is a second question, and PostHog answers it from a person table beside its events; its person-property cohorts read it. Plovent's `persons` table is that table: one row per version of a person, each id's highest version current, and a person merged into another retired by PostHog's tombstone — one version on, `is_deleted`, no properties.

**It is fed from the Durable Object, not the Worker.** A person changes inside its PersonDO, so the change and the record that it must be delivered are one write there — an outbox, as for overrides — and nothing a Worker crash does can lose it. But the outbox holds no copies: the object remembers the version it last delivered, and whatever the person is now is pending. A person written ten times before delivery sends one row, and a reader of the latest version cannot tell. That is also what keeps the cost down. Delivery is an alarm, a billed request of its own, so a person write costs more than its touch; the alarm is set a minute out and carries every write in between. `pnpm bench` counts person writes as the upper bound: 0.055 per event on the mixed profile, beside 0.112 touches.

**`last_seen_at` is off by default, as in PostHog.** It is set when a person is created. Moving it on every event would turn every event from a known person into a write; PostHog moves it only for projects that turn it on, and only to the hour, and so does this — an active person costs one write an hour, and an event in an hour the cache already knows costs nothing.

**A project can opt out of persons altogether**, with PostHog's `person_processing_opt_out`: every event is processed as if it had asked for no person, identity events are dropped, and an event whose distinct id already had a person keeps that person's id without ever being upgraded to it.

### Delivery is at-least-once

`event_id` is the deduplication key, and **deduplication belongs to the
pre-aggregation pass in v1**, not to ingest.

The duplicate path is real, not theoretical. A batch large enough to need more
than one Pipelines `send()` can fail after some chunks have landed; the edge
returns 503, and posthog-js retries the whole batch with the same event uuids,
so the chunks that succeeded are written twice. Pipelines offers no idempotency
key and no transaction across `send()` calls, so it cannot be closed there.

The alternatives are worse. Returning 200 on partial failure silently loses the
remainder. Deduplicating at ingest requires per-event state, which takes the
Durable Object touch ratio from ~0.1 to ≥1.0 and erases the finding that ingest
is nearly free — we would be paying a real cost to avoid a rare duplicate that a
batch pass has to handle anyway.

So the contract is at-least-once, `PartialEmitError` reports how many events
landed before a failure so duplication is visible rather than inferred, and any
query counting raw events without accounting for `event_id` will over-count.

The one exception is an event too big for a Pipelines request on its own. No
retry can land it, and asking for it again would only loop, so it is dropped —
PostHog's `event_too_big` in v1, and 413 in the first protocol, where the
answer waits for ingest — and the rest of its batch is stored as usual.

### Capture answers once the batch is queued

Since 2026-11-01 capture puts each batch on a Cloudflare Queue and answers
once the queue has it, and the same Worker's queue consumer ingests it
([ARCHITECTURE.md](ARCHITECTURE.md) step 2): PostHog's shape, an answer that
means the batch is durable. The ingest lab (2026-10-30) chose it over
ingesting before the answer for reliability, not milliseconds: in an error
storm, ingesting inline timed out a thousand requests and lost 583–955
events, while the queue lost none and, once its consumer sent a batch's
events to the stream together, stored no copies; to ~10,000 requests a second
it answered in 82 ms at the median and 615 ms at p99. Answering before
anything is durable was faster, and out for that reason. So a Pipelines
failure is now the consumer's to retry, not the SDK's, and its copies are
what the deduplicator drops while it remembers, ten minutes, and the daily
copy repair after. The queue costs about $0.70 a million events at 1.7 events
a request (the sixth result below).

### Partitioning is not ours to choose

_Verified against Cloudflare docs, 2026-09-17._ Pipelines appends an `__ingest_ts` column and partitions every Basin Catalog table by `DAY(__ingest_ts)`. There is no custom partition spec: `--partitioning` is documented as raw-R2-sink-only, the Basin Catalog sink config has no partition field, and sinks cannot target a pre-existing Iceberg table — so creating the table with an external engine is not a way out either.

Two consequences the design has to absorb:

1. **Pruning is by ingest time, not event time.** A query over "last 7 days" of `timestamp` must widen its `__ingest_ts` predicate to cover late arrivals, then filter on `timestamp`. Omit the `__ingest_ts` predicate and there is no pruning at all — the query scans the whole table. Every generated query in the v1 query layer must carry one. How far to widen it is a choice between cost and PostHog's answer, which counts an event however late: an hour's lag, and past it the hours a small index says hold late events of the window (the late index, API.md §3.8, since 2026-09-30), so an old window reads only where its late events are.
2. **`project_id` cannot be a partition key**, which is the hosted-tenancy problem below.

Related immutability constraints, all verified: a stream's schema, a pipeline's SQL, and a sink's config are **create-only**. Changing any of them is a delete-and-recreate. So `schema.json` and `pipeline.sql` are generated from `packages/schema` and versioned in the repo, and `properties` stays a `string` rather than the `json` type until the benchmark shows what Basin SQL does with a `json` column. Guessing wrong is a table rebuild.

### Small files are the expensive trap, and it is a provisioning decision

Basin SQL's reads are billed twice: once by the engine per TB scanned, and once by R2 as Class B operations **per file touched**. The scan charge does not care how many files the data sits in. The Class B charge is nothing but file count.

Measured in [query-lab/R2-LAYER.md](query-lab/R2-LAYER.md), at 100M events/month and 22k queries over a 90-day window:

| Layout                   | Files in window | Class B cost/month |
| ------------------------ | --------------- | ------------------ |
| 60s roll, no compaction  | 129,600         | **$5,129**         |
| 300s roll, no compaction | 25,920          | **$1,023**         |
| Compacted to 128 MB      | 156             | **$2.58**          |

Same bytes, same queries, ~2,000x the cost. Two properties make this worse than it looks:

- **It is volume-independent.** Files are produced by the clock, not by traffic. At 10M events/month an uncompacted table still costs $5,129 — _more than PostHog charges for that volume_. It bites hardest at the small end.
- **It is immutable.** A sink's roll interval cannot be changed after creation, only deleted and recreated. It is a one-time decision with a recurring bill.

So the generated `infra/provision.sh` bakes in two choices: **compaction enabled at catalog level before the table exists**, so the table inherits it rather than depending on a later step that is easy to skip, and a **300-second roll interval** rather than the 60-second minimum, accepting a longer batch interval for roughly a fifth of the files before compaction. This is not an end-to-end freshness guarantee: commits, query horizons, caches and late-event indexing also matter. `infra/verify.sh` then checks compaction actually took, because a table with it off behaves correctly in every way except the invoice. The [roadmap's planned urgent path](ROADMAP.md#freshness-has-two-paths) reacts on event arrival separately from economical batch history.

By contrast **R2 itself is not a cost constraint**: storage for a year at 100M events/month is $0.44/month, and there is no egress charge.

**Ingest throughput does have a ceiling, and it is per stream.** Pipelines caps a stream at 1 GB/s (Cloudflare's limits page as updated 2026-10-01, read again 2026-11-12; 5 MB/s before, about 3,900 events/second), measured on the JSON records sent _in_ — about 1,354 bytes per realistic posthog-js event — not on the ~70 bytes each one compresses to in Parquet. That is roughly 740,000 events/second sustained. At 250M events/month with a 10x peak-to-average burst, peak load is about a thousandth of one stream (it was a quarter at 5 MB/s). What bounds a deployment sooner is its own Workers: a request carries 5 MB at most, and a consumer holds what an isolate can. (An earlier version of this document divided by the Parquet size and claimed ~190 billion events/month; that overstated the ceiling by about 19x.) Past a stream's limit the levers are more streams — 20 per account in the beta — and smaller records.

---

## 5. What v0 must answer

The original research named the one experiment that settles the economics, and nobody has published it:

> Measured cost, ingest latency and query latency for a PostHog-compatible pipeline at 10M–250M events/month on Cloudflare.

`bench/` exists to produce exactly that table. It generates realistic PostHog-shaped traffic — right ratio of anonymous to identified, right property sizes, right batch shapes — and measures:

- **Ingest latency** p50 / p95 / p99 at the edge, by batch size
- **Time to queryable** — event accepted → readable in Iceberg
- **DO touch ratio** — the number the cost model was missing
- **Real cost** — Workers requests, DO requests + duration + storage, Pipelines ingest/transform/sink GB, R2 storage + Class A/B, Basin SQL bytes scanned — resolved against verified list prices
- **Query latency and bytes scanned** for a funnel, a retention grid and a cohort over 100M+ rows

**Kill criterion.** The original research found that live dashboards querying raw events could scan 30–150 GB per 90-day window, putting a realistically active team at $550–$2,750/month in Basin SQL scans alone — most of the cost advantage, gone. If the benchmark confirms that and pre-aggregation cannot bring it down by an order of magnitude, the "runs entirely on Cloudflare" claim fails and the query layer needs a different engine. Better to learn that in week two than in month eight.

### First result: the Durable Object line is not the problem

> **Overturned 2026-11-01** by the sixth result: billed on Cloudflare, Durable
> Objects were most of ingest's cost. Requests are cheap; a person's rows
> written and kept storage are not, and the simulation priced neither.

`pnpm bench` simulates the ingest path in-process across seven traffic shapes. It cannot measure latency or billed cost, but the touch ratio is decided by the pipeline's logic and the traffic shape rather than by anything Cloudflare does, so it can be established before spending anything:

| Traffic shape                                                      | Returning | Events/session | DO touches per event |
| ------------------------------------------------------------------ | --------- | -------------- | -------------------- |
| Best case — small returning population, long sessions, big batches | 95%       | 40             | **0.006**            |
| Product — logged-in, returning users, long sessions                | 85%       | 20             | **0.047**            |
| Mixed — the default assumption                                     | 70%       | 8              | **0.112**            |
| Marketing site — mostly new visitors, short sessions               | 30%       | 3              | **0.249**            |
| Worst case — every visitor new, one event each, no batching        | 0%        | 1              | **0.741**            |
| Mixed, under posthog-js's defaults (anonymous events personless)   | 70%       | 8              | **0.102**            |
| Worst case, under posthog-js's defaults                            | 0%        | 1              | **0.741**            |

A 120× spread, which is why assuming a number here was never going to work. But the conclusion is the opposite of what the original research feared: **at $0.15 per million Durable Object requests, even the worst case is negligible.** At 250M events/month it is $27.62; at the mixed profile, $4.04. At 100M events the mixed profile costs **$1.53/month**.

So the "one DO touch per identified event" line that the original cost model excluded, and worried about, does not move the answer. Two things follow:

1. **The batching optimization earns its keep anyway.** Resolving one person per `distinct_id` per batch rather than per event is what turns a 50-event batch into one touch, and it is free to keep.
2. **The cost question is entirely on the read side.** Ingest is cheap on Cloudflare — as cheap as the original thesis hoped. What a deployment costs rests on what a dashboard costs to serve, which is v1's job and still unmeasured.

Caveats, pulling in opposite directions:

- **Lower bounds on cache behaviour.** The simulated cache never expires, where the real one is per-colo with a 5-minute TTL.
- **Configuration barely moves it.** The first five rows model every event as wanting a person — `person_profiles: 'always'`. Under posthog-js's default, `'identified_only'`, anonymous events are personless: nothing is written for them, but each new visitor is looked up once, which costs the same one touch a personful first event does. So the last two rows land where the first five do.

Duration, rows written and CPU time are not simulated at all. The deployed harness has to check all of it.

---

### Second result: query cost is not the killer either

`query-lab/` prototypes the v1 query layer against local Parquet with DuckDB.
Bytes come from Parquet column-chunk metadata, which is exactly what Basin SQL
bills on. Full method and caveats in [query-lab/README.md](query-lab/README.md);
results in [query-lab/RESULTS.md](query-lab/RESULTS.md).

**All four dashboard shapes — funnel, retention, cohort, trend — are expressible
inside Basin SQL's documented surface.** No UNNEST, no OFFSET, no named WINDOW
clause needed.

The surprise is where the bytes are:

|                                                                                 | Share of table |
| ------------------------------------------------------------------------------- | -------------- |
| Identifiers (`event_id`, `session_id`, `window_id`, `person_id`, `distinct_id`) | **67.5%**      |
| Timestamps (`timestamp`, `ingested_at`, `__ingest_ts`)                          | **15.5%**      |
| `properties` JSON blob                                                          | **14%**        |

The property bag everyone assumes dominates is the _small_ part: it is
repetitive and zstd crushes it 28x, while high-cardinality identifiers barely
compress at all. `event_id` alone — a column no dashboard query ever reads, kept
only as the deduplication key — is a fifth of the table.

Which makes column pruning worth 3.3x to 18.6x per query, and that swing decides
the bill:

| 100M events/month, 22k queries | Scan   | Cost             |
| ------------------------------ | ------ | ---------------- |
| If Basin SQL prunes columns    | 125 TB | **$312/month**   |
| If it reads whole files        | 529 TB | **$1,323/month** |

**Superseded 2026-10-01** by the fourth result below, which prices the whole
month with what was built since.

The research feared $550–$2,750/month. PostHog charges
$2,618 to $5,713 for the same volume, so even the pessimistic case is under
it. But there are 4.2x between the two cases, and which
one holds rests on one unverified fact.

These figures were revised upward, from $139 and $1,047, when the dataset's
identity was made realistic. Person ids are 36-character UUIDs, not the short
strings the first pass used, and they are the column every person query reads.
And anonymous visitors now browse under a device id before identifying, so
person queries resolve through `person_overrides`, as PostHog's do. That join is
on `person_id` rather than PostHog's `distinct_id`, which saves reading another
tenth of the table on every person query and gives the same answer (see
`PersonOverride`). Without it, the funnel counts 48% more people at its first
step and 11% fewer at its last.

Two consequences for v1:

1. ~~**Verifying column pruning is the highest-value thing to do with a real
   Basin SQL endpoint.**~~ **Done, 2026-09-21: it prunes, by 37.6x.** So the
   $312 column is the real one (since superseded: the fourth result below) and
   scan cost is settled. The same
   deployment confirmed retention is *admitted* rather than budget-gated,
   which was the other query-layer risk. It also found that Basin SQL's latency
   does not follow bytes at all — the same 2.89 MB scan took 14.8 s once and
   1.8 s later — so a result cache is worth more than further scan reduction.
   See [research/deployment-2026-09-21.md](research/deployment-2026-09-21.md).
2. ~~**Pre-aggregation may be an optimisation rather than a prerequisite.**~~
   **Reversed, 2026-09-20 — see below.** This said to wait for the endpoint
   before building it. That was right about cost and wrong about latency.

~~The remaining query-layer risk is not cost but **admission**.~~ **Tested
2026-09-21: retention ran, at 1M events.** `COUNT(DISTINCT)` and its join were
admitted rather than budget-gated. Both query-layer risks are retired; what
replaced them is a latency problem that is not about bytes at all (above).

---

### Third result: cheap and fast are different questions, so pre-aggregation was built early

The finding above — "pre-aggregation may be an optimisation rather than a
prerequisite" — measured **cost** and concluded about **latency**, which it had
not measured. [research/performance.md](research/performance.md) §5 closed that
gap: the same scans, at 100M events a month over a 90-day window, model out to a
**3–20 second funnel**. A bill worth paying and a dashboard nobody waits for.

So it was built before deploying rather than after. Two reasons for the timing,
and the second is the stronger: a Pipelines stream's schema is **create-only**,
so any column the pre-aggregation needs is free to add now and a
delete-and-recreate of every customer's table later.

**What was added.** A `person_key` column — `person_id` folded to sixteen hex
characters, see `personKeyFor` — on the events, overrides and persons tables;
and a `person_event_daily` table holding one row per project, day, person and
event name. Funnels, retention grids and trends are answered from it; cohorts
stay on raw events, which is the only table with the per-event person snapshot
they filter on.

**It is exact, not approximate.** A funnel already asked for `min(timestamp)`
per person per step and nothing finer, so the rollup reproduces it rather than
estimating it. Seven tests in `packages/query/src/run.test.ts` run each shape
against both tables over the same million events and require the answers to be
identical.

**What it actually bought**, measured in
[query-lab/ROLLUP.md](query-lab/ROLLUP.md):

| | Saving |
| --- | --- |
| trend | **25.5x** |
| funnel, retention — lab dataset | **1.3x** |
| funnel, retention — realistic session density | **~2.2x** |
| every person query on raw, from `person_key` alone | **1.35x** |

Those are for rows that also carry the hour their events arrived in, which is
what lets the rollup be checked against the events table (below). Before that
they were 32.4x and 1.4x: splitting by arrival hour makes a fifth more rows,
and reading `slice` costs a trend a little.

Two things worth saying plainly about that table. The trend — the commonest
dashboard widget — is transformed, because it never touches a person. The two
expensive shapes are improved rather than transformed, because a person-level
query's cost *is* the identifier, and a rollup shrinks it without removing it.
And **most of the funnel's saving came from `person_key`, not from the
aggregation**: the raw builders read it too now, and got 1.35x for nothing.

How far the aggregation itself goes depends entirely on how many events a
person sends on a day they are active. `query-lab`'s generator spreads a
person's events across the window instead of clustering them into sessions, so
its 1.04 events per rollup row is a floor; ROLLUP.md measures the curve from 1
to 32 events per person-hour rather than leaving it to be guessed. Rows built
at ingest are one per request rather than per hour — and **for browser traffic
that does not pay** ([bench/ROLLUP-INGEST.md](bench/ROLLUP-INGEST.md), the real
ingest pipeline over a day of sessions with real timelines). posthog-js sends
a person's events a few at a time, so a request has almost nothing to group:
1.09 events a row, and a funnel or retention grid reads **0.8x** what raw
events cost — more, not less — while a trend saves 1.4x. Clients that flush a
whole session do better (1.7x and 4.5x), a server SDK's big batches in between.
Compacted once a day into a row per person, day, event and arrival hour, the
same traffic gives **2.9x on person queries and 23.5x on trends**. So the rows
ingest writes are the rollup's fresh edge, and a daily compaction is what makes
it worth reading.

That compaction is built (`scripts/compact_rollup.py`, run by the daily job
after erasures): each settled day of `__ingest_ts` is rewritten in one atomic
partition overwrite, pinned to the snapshot it read and validated serializably,
so an erasure committed meanwhile makes it fail rather than be undone. Every
arrival hour keeps its events and its people, so reconciliation and the readers
see the same data. On the test deployment it took two days from 9,637 rows to
5,532 and from 1,503 to 1,003; every answer came back identical, and
reconciliation found exactly the hours it found before. At that size the bytes
read were mixed — a trend 35% less, a funnel 85% more — because a day written
as one file has to be opened whole for the hour of arrivals a window reaches
into it. At scale a day is split into files by arrival hour, one per ~200,000
rows, so file statistics still let a window skip what it does not read.

**Ingest fills it**, from the batch each request already holds, and only from
the events the sink stored — built beside the send instead, it counted events
too big to store and counted a retried batch twice. **A backfill job** in
`packages/rollup` covers events ingested before the rollup existed. It walks
the events table along `__ingest_ts` — the partition key — a slice at a time,
groups each slice through Basin SQL, and appends the result. A Durable Object
holds the watermark and a lease, so two overlapping ticks cannot roll the same
slice twice.

Three things about the job are worth knowing, because each is a way the rollup could
silently be wrong rather than visibly broken:

- **Basin SQL returned at most 10,000 rows, with no `OFFSET` and ordering only
  on partition keys**, so there was no way to page through a large answer. (By
  2026-09-26 the cap was gone and `ORDER BY` took any column; `OFFSET` is still
  refused. See `research/r2-sql-limits-2026-09-26.md`.) A slice
  that comes back exactly full has probably been truncated, and a truncated
  slice written to the rollup would under-count for ever. The job treats a full
  result as a failed slice, halves it and asks again — and if a slice at the
  minimum width is *still* full, it stops rather than write it. That constraint
  is why the job slices by time at all instead of rolling up a day.
- **A partition keeps receiving writes for a while after the events in it
  happened**, so the job stays `settle_ms` behind the present — 15 minutes
  against a 300-second roll. Too small and events are dropped from the rollup
  silently; too large and dashboards lag. It is the most consequential knob
  here.
- **Sends are at-least-once**, as everywhere else. The watermark moves only
  after a slice's rows have all landed, so a failure repeats the slice, and
  every row carries the `slice` it came from — which makes a duplicate an exact
  copy rather than a new contribution to `sum(events)`.

Rows add up rather than replace: a late arrival is a second row under the day it
happened, and every reader aggregates. `query-lab/rollup.sql` expresses the same
aggregate for the lab, so the two cannot drift.

**And nothing answers from it unchecked.** Trusted over a day it did not hold,
the rollup answered a funnel ten times too small on a real deployment — quickly,
and the cache kept it. Nothing in the table can say it is incomplete, so
reconciliation (`packages/rollup/src/reconcile.ts`) compares it with the events
table, hourly, and the query route lets it answer only where it agrees. The unit
is the hour events **arrived** in and the day they happened: every event
arrives in exactly one request, and the rollup rows built from that request
carry its arrival as their `slice`, on the same clock as each event's
`ingested_at`. Per-day counts would not do — which events a query counts for a
day depends on how late it lets them arrive — and the rollup's readers ask for
exactly the arrivals the raw query reads for the same reason. Within each cell,
event counts *and* distinct people must agree, so a rollup crediting the right
number of events to the wrong person is caught. On its first live run it found
the incomplete day, and the person an erasure had left in the rollup, and
confirmed the hour ingest had built exactly; see
[research/deployment-2026-09-21.md §11](research/deployment-2026-09-21.md).
An hour is checked a quarter of an hour after it ends, so a window running to
the present reads arrivals nothing has checked yet. For those the rollup answers
up to the last checked hour and raw events answer the rest, unioned in one
query and split on the arrival clock both tables share — exact, and measured
so against raw events on `query-lab`'s million and on the deployment.

### Fourth result: the whole bill, beside PostHog's

> **Superseded 2026-11-01** by the sixth result, which prices ingest from what
> Cloudflare billed the ingest lab. The questions' figures below stand; the
> ingest and storage ones were the simulation's and about a seventh of the bill.

`pnpm bench:month` (`bench/src/month.ts`), 2026-10-03, prices a month end to
end:

- **Ingest and storage** come from the simulation's rates per event, through
  the real ingest pipeline: 0.1 requests, 0.167 Durable Object calls, and 1,647
  bytes to Pipelines across its streams. They are priced at Cloudflare's list
  prices.
- **Questions** come from the product's own builders and estimate, which came
  within 5% of what Basin SQL read (API.md §3.9). They are priced over tables
  built to the test deployment's measured layout, scaled up.
- **The workload** is 22,000 questions a month, five shapes asked equally
  often, each window running to now: pageviews a day (the count table), people
  a day (the rollup), a two-step funnel, retention (the rollup), and pageviews
  broken down by `$browser`. None is answered from the cache, so it is an upper
  bound for that many questions.
- **The bill** is worked out as Cloudflare works one out (`bench/src/bill.ts`):
  each meter's free allowance taken once from the month's whole use, and the
  use past it rounded up to a whole unit where the product's pricing page says
  it bills so — R2's storage and operations (a GB-month, a million operations)
  and Durable Objects' requests. The rest bill what was used. It gives what
  Cloudflare's own R2 calculator gives (`bench/src/bill.test.ts`).

| Events/month | PostHog, anonymous | PostHog, identified | Here, 7-day windows | 30-day | 90-day |
| ------------ | ------------------ | ------------------- | ------------------- | ------ | ------ |
| 10M          | $324               | $1,080              | **$6**              | $7     | $10    |
| 100M         | $2,618             | $5,713              | **$24**             | $36    | $68    |
| 250M         | $4,868             | $8,518              | **$65**             | $95    | $173   |

PostHog's prices are its live billing API's on 2026-10-01, unchanged since April
2024. It charges nothing per query. Of ours, ingest and storage are $5, $20 and
$55, mostly Pipelines at volume; the rest is questions.

So the gap holds: 28–107x under PostHog's anonymous price, and 49–234x
under its identified one. Identified events cost PostHog 1.7–3.3x as much, and cost us
a few Durable Object calls. Two things decide where in those ranges a
deployment lands:

- **Breakdowns on properties without a column.** A property only the
  `properties` JSON holds is read by reading all of that column: twice for a
  breakdown, 13.5 GB of a 90-day window at 100M events. The same breakdown by
  a property with a column of its own reads 1 GB, and the month costs $68
  instead of $205. So which properties get a column is a cost decision, and a
  stream's schema is create-only.
  - **Built 2026-10-01: `$browser`, `$os` and `$device_type` have one each**,
    moved out of `properties` at ingest as `$current_url` is (`EVENTS_VIEW` in
    `packages/schema`). They are what web dashboards break down by.
  - **And `$referring_domain` and the five UTM tags**, the rest of what a web
    dashboard breaks down by. An event read back has every promoted property
    in its `properties`, as sent: SQL puts them back, since Basin SQL writes no
    JSON (`packages/query/src/properties.ts`).
  - **And `$host` and `$pathname`**, in the `host` and `pathname` columns,
    which had held the host and path parsed from `$current_url` and which
    nothing read. They now hold what the SDK sent, so an event that sent only
    a URL has neither, as in PostHog. Rows written before keep the parsed
    values.
  - A deployment made before needs its events and first-seen tables made
    again: new streams, sinks and tables, and the old rows copied in with the
    three moved (`scripts/promote_properties.py`).
  - **The test deployment was moved on 2026-10-01.** Each old table was
    renamed aside, its pipeline, sink and stream made again, and its rows
    copied, then checked row for row: 391,235 events and 176,002 first-seen
    rows, none missing, none extra. A week's pageviews broken down by
    `$browser` then read 1.26 MB where it had read 18.1 MB, and filtered to
    one browser 0.62 MB where it had read 9.1 MB **[M]**.
- **Overrides, which nothing removes.** The simulation makes 0.019 an event.
  Kept a year at 100M events a month, that is 22.6M rows, about 490 MB.
  - **Built 2026-10-01: a question reads only the overrides its rows can
    need** (`overridesSince` in `packages/query/src/common.ts`). Ingest stamps
    each event with the person its distinct id resolves to as it arrives, so
    an override older than a row's arrival never applies to it. The only
    exception is what the person cache still answered the old way: up to five
    minutes in each of its two levels.
  - So a question reads the overrides from the start of the day before its
    first arrival. A 7-day person question at 100M events then reads 96 MB
    instead of 572 MB. On Basin SQL the test deployment's overrides read 282,555
    bytes whole, and 10,242 from two days ago on (`pnpm check:r2-sql`).
  - Every series of a trend shares one bound: the earliest any of them needs.
  - These read every override: a first-time question, which reads all of
    history; cohorts; and a flag tally's seed.
  - One exception, as PostHog has it. v1 forces some distinct ids personless,
    and those events are never looked up (PostHog's
    `force_disable_person_processing`). An override older than the bound no
    longer moves them. PostHog's weekly squash rewrites events and deletes the
    overrides it applied, so the forced events that arrive after it keep their
    placeholder person too.

What this replaces: the $312 above priced raw-event scans by column sums, with
no rollup and no count table. The estimate now models what Basin SQL reads
beyond the columns: footers, manifests, and columns stored between the ones
read. And the builders read the derived tables where they can.

**And the features built since** (`bench/src/features.ts`, 2026-10-03):
the core's lines barely move — no feature runs on every event, and the one
addition, a ~110-byte row when a visitor is new or moves (for persons
exports), is sent from the person object's existing delivery alarm: 8 bytes
an event to Pipelines, 8 cents a month at 100M events. Each
feature costs only when used, and the month prints each one beside PostHog's
list price from its billing API, at a stated scenario scaled with events —
one recording in 200 events, an exception per thousand, one event in twenty to a webhook, an hourly export of every event,
a Stripe row synced per hundred events with three webhook deliveries each,
ten alerts (the figures are 2026-10-03's, when a GB of logs per million
events was among them; logs were retired on 2026-11-10):

| Events/month | Features here | PostHog for the same | Billed with the core, 7-day windows | PostHog, anonymous |
| ------------ | ------------- | -------------------- | ----------------------------------- | ------------------ |
| 10M          | $18           | $403                 | **$21**                             | $727               |
| 100M         | $149          | $2,020               | **$175**                            | $4,638             |
| 250M         | $369          | $4,073               | **$433**                            | $8,941             |

- **Replay is most of it**, and most of replay is R2 writes: a block a
  request, $112 of its $129 at 100M events. Buffering blocks (REPLAY.md §2)
  is the lever if recordings grow.
- **Batch exports, imports and error tracking are almost free here**, where
  PostHog prices per row or exception: $460 for an hourly export of 100M
  events, against $0.12.
- **Real-time alerts cost their Workflow steps**, $8 a million past the
  month's free 500,000: four steps a check, a check every two minutes, about
  $0.70 an alert a month.

Each feature's line there is its use at list price, before the allowances and
the rounding, which are the month's: the bill with the core takes them once.
At 10M events the allowances take $2 off the lines' sum; at 100M the rounding
puts about $4.50 on, the Stripe import's 23,600 writes (its syncs' and its
webhook drains') taking replay's 25 million Class A operations into a 26th
million. The scenario is a guess until the first
deployment's bill says otherwise.

It is a model, not a bill:

- The layout is the test deployment's. Its `properties` are load-generated and
  likely smaller than real ones.
- Left out are Durable Object duration, and the core's Class A and catalog
  operations: inside their free allowances at a five-minute roll, which the
  bill with the features takes as the whole of them. The daily container is
  priced with the features.
- PostHog's price includes hosting, operations and support. This is the
  Cloudflare bill of a deployment run by its owner.

### Fifth result: beside Amplitude and Mixpanel, and what the $5 plan covers

> **Superseded 2026-11-01** by the sixth result's table, the same volumes
> priced from what Cloudflare billed.

`pnpm bench:month`, 2026-10-04, also prices product analytics alone at nine
volumes, beside PostHog's list (identified events with its `enhanced_persons`
addon, from its billing API), Amplitude's Plus plan and Mixpanel's Growth plan.
Theirs are the plans their pricing pages' calculators draw on, read 2026-10-04
(`bench/src/rivals.ts`): the smallest plan that covers the month, billed a year
at a time, monthly in brackets. Both price every event alike, and neither has a
list price past its largest self-serve plan: 20M events a month for Mixpanel,
70M for Amplitude.

| Events/month | Here, 7-day windows | 90-day  | PostHog, anonymous | PostHog, identified | Amplitude Plus  | Mixpanel Growth |
| ------------ | ------------------- | ------- | ------------------ | ------------------- | --------------- | --------------- |
| 1M           | **$5.89**           | $6.01   | $0                 | $0                  | $0              | $0              |
| 2M           | **$5.89**           | $6.47   | $50                | $248                | $0              | $185 ($259)     |
| 5M           | **$5.89**           | $7.89   | $153               | $560                | $225 ($281)     | $438 ($613)     |
| 10M          | **$6.04**           | $10.40  | $324               | $1,080              | $576 ($720)     | $840 ($1,176)   |
| 20M          | **$6.82**           | $15.51  | $643               | $1,928              | $1,260 ($1,575) | $1,635 ($2,289) |
| 50M          | **$12.38**          | $33.99  | $1,528             | $3,893              | $3,312 ($4,140) | by quote        |
| 70M          | **$17.17**          | $47.38  | $1,964             | $4,621              | $4,692 ($5,865) | by quote        |
| 100M         | **$24.42**          | $67.56  | $2,618             | $5,713              | by quote        | by quote        |
| 250M         | **$65.24**          | $172.98 | $4,868             | $8,518              | by quote        | by quote        |

- **Below 2M events a month the others are free** and this is the Workers
  Paid plan's $5. The price gap opens above their free tiers.
- **From 5M to 50M, billed annually, Amplitude and Mixpanel both sit between
  PostHog's anonymous and identified prices**, Amplitude the cheaper of the
  two. By 70M Amplitude passes PostHog's identified price.

The plan's allowances are the account's, shared by every Worker and site it
runs. At the core's measured use, Durable Object requests run out first, at
about 6M events a month; then storage kept a year at 12M, Pipelines at 30M
and Workers requests at 100M. Past every allowance, ingest and storage cost
$0.23 a million events, and questions draw on R2 SQL's own 10 GB of scans a
month. **That sharing covers many sites** since 2026-10-04: a
self-deployment lists them in `PROJECTS` (API.md §3.2), and they share its
seventeen Pipelines streams, so a second site adds none to the twenty the
beta allows an account (§3), and nothing to the bill but its events.


### Sixth result: what Cloudflare billed, and the model redone

The ingest lab (2026-10-29/30, research/ingest-lab.md, local-only) sent
millions of events to a throwaway deployment and read what Cloudflare billed
from its billing analytics, meter by meter (`scripts/lab/cost.ts`). On the
chosen design, a queue in front of ingest, browsing visitors batched as
plovent-browser batches (lab-20261030192102, 6.5M events, 1.72 events a
request, every visitor new and a person), a million events cost:

| Meter                                                   | Billed  | The simulation had |
| ------------------------------------------------------- | ------- | ------------------ |
| Queue operations, 3 a request                           | $0.70   | —                  |
| Person objects: rows written (9.8 a new person), time   | $0.40   | —                  |
| Workers requests and CPU (2.7 ms an event)              | $0.24   | ~$0.03             |
| Deduplicator, 1.95 calls a request                      | $0.20   | —                  |
| Pipelines                                               | $0.12   | ✓                  |
| Issues, cookieless, flags and usage objects             | $0.15   | partly             |
| R2 writes                                               | $0.05   | ✓                  |
| **All of them**                                         | **$1.86** | **$0.23**        |
| Workers Logs, ~2 log events of ~1 KB an event            | +$0.58  | —                  |

And two meters the lab's own report left out. **Workers Logs**: a deployment
logs every invocation, its Durable Objects' too, and October's invoice
(IN-86595395) billed 93M log events for 91.2M invocations, $43.80, the
largest line, at $0.60 a million past 20M. From 2026-12-01 Observability bills
by volume instead: $0.25 a GB ingested past 50 GB and $0.10 a GB-month kept
past 10, which at plovent-test's 1,058 bytes a log event and seven days kept
is about $0.58 a million events. The invoice also showed Workers requests and
CPU and Queues rounded up to a whole million past their allowances, as
`bill.ts` now bills them. And **a person's SQLite database is
kept, about 40.5 KB each**, every table and index at least a page. The lab's
person objects held 122 GB after its ~3.0M visitors
(`durableObjectsSqlStorageGroups`), $24 a month for as long as they stay.
So persons are now kept many to an object (2026-11-01,
packages/person/src/cell.ts): each project's spread over 1,024 Durable Objects
by their ids, each person a cell of rows. Measured locally the same way, a new
person kept on its own came to 40,960 bytes and 12.0 rows written, agreeing
with the lab's bill, and as a cell 974 bytes and 7.0 rows: the figures the
model now takes, the rows the higher of the two ways to carry them over.

`bench/src/month-model.ts` now prices ingest from those rates (`MEASURED`), by
event, by request and by new person, through `bench/src/bill.ts`, which bills
Durable Objects' duration, rows and storage as their pricing page's examples
do. Two assumptions sit on top:

- **A new visitor every ten events**, where the lab's browsers sent 32: new
  visitors are what cost, so the cautious figure.
- **Anonymous or identified.** Under plovent-browser's default
  (`identified_only`) an anonymous visitor makes no person: its object is only
  looked up, which writes nothing. Identified, every visitor is a person, kept
  as long as the tables, twelve months.

Product analytics alone, ingest, storage kept a year, 22,000 questions, and
every request logged:

| Events/month | Anonymous, 7-day | 90-day   | Identified, 7-day | 90-day   | PostHog, anonymous | PostHog, identified |
| ------------ | ---------------- | -------- | ----------------- | -------- | ------------------ | ------------------- |
| 1M           | **$6.48**        | $6.61    | $6.48             | $6.61    | $0                 | $0                  |
| 5M           | **$10.03**       | $12.05   | $10.53            | $12.55   | $153               | $560                |
| 10M          | **$14.68**       | $19.07   | $16.53            | $20.92   | $324               | $1,080              |
| 100M         | **$199.05**      | $242.40  | $256.48           | $299.83  | $2,618             | $5,713              |

- **Anonymous traffic stays 11–22× under PostHog's anonymous price** from 5M
  events up, where it had been 28–107×. Past every allowance it costs $2.14 a
  million events: the queue $0.70 of it, logs $0.58. Sampling the logs is a
  lever, kept at every request for now (2026-11-01).
- **Identified traffic is 19–65× under PostHog's identified price** from 5M
  events up, with persons kept many to an object (below). Kept one to an object,
  as the lab ran them, persons' storage was $931 of about $1,190 at 100M events
  and identified traffic 5–10× under PostHog's; pooled, it is $21.60 of $256.
- **With the loop** (replay, errors, ten alerts and the scenario's other
  features, priced as before): $25 at 10M events against PostHog's $727, $360
  at 100M against $4,638.

What it still leaves out: replay's ingest, which the lab didn't send and which
stays the model's; the deduplicator's, cookieless and issues objects' storage,
under a GB on the lab; and real traffic's property sizes, which load
generation likely understates.

---

## 6. Sequencing

[ROADMAP.md](ROADMAP.md) says what a deployment does by default, what is parked behind deployment features and what follows. Replay rendering and analysis are unmeasured in cost and in efficacy: both are measured before any metered price is set.

---

## 7. Positioning and licence

- **Apache-2.0 + a proprietary `commercial/` directory, plus a contributor CLA from day one.** The full reasoning is in [LICENSING.md](LICENSING.md); the short version is that AGPL compels publishing modifications to a network service and does nothing about an unmodified copy run under another's name, which is a matter for trademark. The boundary rule: everything you need to run Plovent for yourself is Apache-2.0; only what exists to run it as a service for other people is commercial.
- **Licensed references, with component-level boundaries.** Never derived from Hogflare's unlicensed code. PostHog's MIT code (everything outside `ee/`) and the relevant SDK code are used where they define behaviour Plovent must reproduce — person id derivation, merge rules, the SDK compliance contracts — and credited in [NOTICE](NOTICE) and at each point of use. Permissively licensed build plugins such as Sentry's and Datadog's are studied too, subject to the exact component's license and attribution. Sentry's current server license and Dub's AGPL/commercial code do not share those plugin permissions. PostHog's `ee/` directory remains off limits. See [LICENSING.md](LICENSING.md#references-for-the-expanded-roadmap).
- **Ownership, not "EU-owned".** Plovent runs on Cloudflare, a US company, so it cannot claim to be EU-owned. Its honest version is ownership: the data sits in the customer's own Cloudflare account and bucket, with EU storage where they choose it, and that storage is location-hinted, not guaranteed (§8).
- **Never trained on your data.**

---

## 8. Known limits, carried forward

- **Basin SQL is more capable than the research assumed — but budget-gated.** _Re-verified 2026-09-17, and this is good news._ The limitations page now documents support for all standard JOIN types, window functions with `OVER` and `QUALIFY`, CTEs, subqueries, `GROUPING SETS`/`ROLLUP`/`CUBE`, and exact `COUNT(DISTINCT)`. The original research's fear that funnels and retention simply would not fit is **refuted** — the pieces are there.

   What replaces it is a subtler constraint: window functions, any `DISTINCT` aggregate, `MEDIAN`, `PERCENTILE_CONT`, `ARRAY_AGG` and `STRING_AGG` are **budget-gated up front** — Basin SQL estimates the memory needed before running and rejects with a 400 if the scan is too large. `OFFSET` is unsupported (cursor-paginate on an ordered column instead), `LIMIT` caps at 10,000 — the documented default of 500 was not applied when measured on 2026-09-22, which returned all 52,461 rows of an unlimited query — and `UNNEST` works in Pipelines SQL but **not** in Basin SQL — so unnest at ingest, never at query time. The v1 question is therefore not "can it express a funnel" but "how much pre-aggregation does it take to stay inside the budget," which is a much better question to be facing.

   _Found 2026-10-15, undocumented:_ **its JSON functions refuse a document over 2,000 bytes, and fail the whole query.** Every `$exception` is over it, and posthog-js events often are, so error tracking failed outright on the test deployment. Reads now keep under it (`packages/query/src/json.ts`): a document past it is cut down to the member asked for by a regular expression first, exact for any value a document of its own fits, and null otherwise, never wrong; ingest writes flat members first so none is out of reach. It costs a regular expression per read of a big document, and a value over 2,000 bytes can only be read raw. If Cloudflare lifts or raises the cap, the reads simplify; `scripts/check-r2-sql.ts` watches it ([research/r2-sql-limits-2026-09-26.md](research/r2-sql-limits-2026-09-26.md)).

- **Erasure works, cheaply — with a JVM.** _Tested 2026-09-22 against 1M real events._ Basin SQL is `SELECT`-only, but Basin Catalog's REST surface is writable, and **Basin SQL honours Iceberg merge-on-read delete files**. Spark erased a person's **52,690 events by writing an 83 KB delete file in 21 s**, and Basin SQL immediately returned 0 for them and exactly 52,690 fewer rows overall. The copy-on-write path, for contrast, rewrote **55 MB to erase 688 events**. So hiding a person is a feature rather than a subsystem, and its cost does not grow with the size of the files a person sits in — but hiding is not erasing (below). The catch is the dependency, and an attempt to remove it failed. Spark writes *position* deletes, which name `(file, row)` for every deleted row and therefore require reading the data files — a real Iceberg reader, so a JVM. *Equality* deletes would need no scan at all and could run in a Worker. A hand-built one looked ignored by Basin SQL and by Spark when it was committed; **both honour it** — checked again on 2026-09-22, Basin SQL and a Spark session with its table cache off each returned 0 of the 637 rows it names, which are still in the files. The likeliest cause of the first result is a stale read, since Spark caches a table's metadata by default. So the step that hides a person can leave the JVM; the rewrite that removes them cannot yet. **And a delete is not an erasure.** Cloudflare documents that deleted data is not removed from R2 until **snapshot expiration** runs, and it is **disabled by default** — measured on our own bucket, which still held 178.8 MB across 30 Parquet files, every pre-delete original among them, after the rows had vanished from Basin SQL. Erasure is therefore two operations, and the second one's defaults (`older-than-days 30`, `retain-last 5`) mean an erased person persists for thirty days unless configured otherwise. That is inside GDPR's one-month response window, but it is a number that belongs in a DPA rather than a surprise. **And for merge-on-read even expiration is not enough** — measured 2026-09-22 after it ran: the copy-on-write erasures were physically gone, but all 52,690 merge-on-read rows were still in a live data file, masked by the delete file and readable by anything that reads Parquet directly. Merge-on-read erasure is three operations — hide, rewrite the files with deletes against them, expire — so its real advantage is that the expensive rewrite can be deferred and batched, not avoided. Whether Cloudflare's compaction applies delete files when it rewrites was unmeasured, so the rewrite belongs in the erasure job — _measured since, 2026-09-23: it does; merging a partition, it dropped the rows the Worker's equality delete hid, so compaction removes hidden people before the job when it gets there first, and never brings them back._ **Nor does erasure reach the rollup:** the same person still has all 52,690 events in `person_event_daily`, so every table keyed by the person — `events`, `person_event_daily`, `person_overrides`, `persons` — is in scope. **Nor everyone the person was:** an anonymous visitor merged into them keeps their own pre-merge `person_id` on their events, and the override still points those at the erased person — 17 such events outlived the test erasure. **Erasure is now two steps, both built and run against the test deployment:** `POST /v0/persons/erase` (at `/_plovent/erase` until 2026-09-26) wipes the person's Durable Objects — the survivor's, and the object of every distinct id that points at it — and names every id the tables know them by; `scripts/erase.py` then follows the merges, deletes from all four tables and rewrites the files the deletes touched. Run end to end on 2026-09-22, the live data file held none of the five people erased, the pre-rewrite files leave at the next maintenance — which ran about every two hours, not hourly — and the one cost is the rewrite: **27 events erased meant rewriting the 54.3 MB file they sat in**, which is why erasures belong in a batch. **And it runs itself, on the deployment's own Cloudflare account.** The route queues each erasure for the tables (`ErasureDO`, which keeps the person ids only until they are done, then counts alone); a Cloudflare Container holding the JVM (`containers/daily/`) is started by the Worker's cron once a day, drains the queue in one pass — one rewrite however many people — and reports back; run on the test deployment, it erased a queued person's 505 events and 9 rollup rows in 183 seconds, cold start included. Every run also retires the delete files that no longer apply to anything (Iceberg 1.11's `removeDanglingDeleteFiles`), which on the test bucket took the two hand-built equality deletes, and the erased id in them, out of the table. A batch's own position deletes stay referenced until the next batch retires them — Iceberg keeps a rewrite's starting sequence number, the safe default — and hold file paths and row numbers, never ids. What remains is Durable Object caches in other colos, which can serve an erased person for up to five minutes. **And since 2026-09-23 the hiding needs no JVM:** the route commits an equality delete to each table itself — a Parquet file of the person's ids per partition they are in, and a catalog commit — and Basin SQL returned none of the person, in any of the four tables, on the first query after the route answered, 7–15 s after it was called; events still in Pipelines at that moment are hidden by the hourly cron's second pass. An equality delete applies to every older file in its partition, so the batch finds the files that actually hold hidden rows with Iceberg's `_deleted` column and rewrites only those — measured, a quarter of a day's files for the average person — then retires the deletes itself. The timeline an erased person's data follows, store by store, is drafted for a DPA in [research/dpa-erasure.md](research/dpa-erasure.md). See [research/data-residency.md](research/data-residency.md) §6b.
- **EU residency is storage-only, and weaker than the word implies.** Measured 2026-09-22: Basin Catalog refuses a jurisdiction-restricted bucket, so the events table can only be *location-hinted* to the EU, not jurisdictionally guaranteed. Durable Objects do take a jurisdiction, so person state can be pinned — since 2026-10-21 every object is, where `JURISDICTION` is set (`apps/edge-self/src/jurisdiction.ts`), and `pnpm provision --location` hints the buckets; measured again that day, the catalog still refuses. And a Worker executes wherever the request lands — pinning *processing* needs Cloudflare's Enterprise-only Data Localization Suite. Say "EU storage", never "EU data residency" unqualified. See [research/data-residency.md](research/data-residency.md) §1.
