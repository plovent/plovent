# Compatibility

plovent accepts PostHog's SDKs, so that an existing setup can start
sending to it by changing its host. That is a way in, not a promise of parity
with PostHog. This file says what is promised, and it is the only place that
does.

**Where to point an SDK:** `https://<your host>/posthog`. PostHog's protocol is
served under that prefix, at PostHog's own paths and versions, and the rest of
the root is plovent's own API (API.md §3.1). Every SDK recorded here keeps
a path in its host setting, with two exceptions:
- posthog-ruby's capture keeps only the host, so it sends to `/batch/`, which
  also answers at the root; its flags keep the prefix;
- posthog-dotnet resolves its paths against `HostUrl`, which must end in `/`
  (`https://<your host>/posthog/`) to keep the prefix.

## What is promised

- **The SDKs and versions recorded below, and nothing more.** Each was
  recorded sending through its own transport, under PostHog's own compliance
  contracts, and every request is replayed through plovent on every
  `pnpm test`. Another version may well work; it is promised once it is
  recorded.
- **The features marked supported below.** The rest are answered so that an
  SDK carries on without them, and this file says so.
- **PostHog's changes are followed by choice.** When PostHog changes an SDK or
  a protocol, plovent decides whether to follow, and a changed SDK is
  promised when it has been recorded again.
- **plovent's own clients are the main path.** They speak Capture V1
  only, and are where what only plovent does will live. Today that is
  `@plovent/browser`, not yet published.

## What is not promised: freshness

An SDK that sends here is acknowledged as fast as PostHog acknowledges it, and
faster from most of the world. **The event does not become queryable as
quickly.** Events land in Parquet on a five-minute roll, so an event is
readable minutes after it is accepted, where PostHog's is readable in seconds.

This is a property of the architecture rather than a setting: the floor is
Cloudflare's minimum roll interval, and it exists to stop small files
overwhelming compaction. An SDK cannot tell the difference — `capture()`
returns the same way — so it is stated here rather than discovered later.

Reading has a matching five minutes: a dashboard answer is cached for that
long, and the window it asks for is rounded down to the same boundary. That
adds no staleness beyond the roll — data younger than a roll is not in the
table to be read — but it means **a number can be up to about five minutes
behind**, and that is the figure to quote rather than the roll interval alone.
[research/performance.md](research/performance.md) has the measurement and the
comparison.

## Recorded SDKs

<!-- recordings:start: generated from the recordings by conformance/compatibility.ts -->
| SDK | Build | Protocol | Runs in | Contracts passed / failed / skipped | Requests | Recorded |
|---|---|---|---|---|---|---|
| posthog-js | 1.435.6 (npm) | First (v0) | headless Chrome | 26 / 1 / 0 | 42 | 2026-10-01 |
| posthog-node | 5.55.0 (npm), by default | First (v0) | Node | 35 / 0 / 0 | 54 | 2026-10-01 |
| posthog-python | 7.62.0 (PyPI), by default | First (v0) | Python | 35 / 0 / 0 | 51 | 2026-10-01 |
| posthog-go | 1.28.1 (Go modules), by default | First (v0) | Go | 30 / 0 / 0 | 51 | 2026-10-01 |
| posthog-ruby | 3.26.2 (RubyGems), its async consumer, the default | First (v0) | Ruby | 30 / 0 / 0 | 46 | 2026-10-01 |
| posthog-php | 4.14.1 (Packagist), its libcurl consumer, the default | First (v0) | PHP | 30 / 0 / 0 | 46 | 2026-10-01 |
| posthog-dotnet | 2.15.7 (NuGet), by default | First (v0) | .NET | 30 / 0 / 0 | 46 | 2026-10-01 |
| posthog-rs | 0.27.0 (crates.io), by default | First (v0) | Rust | 29 / 0 / 1 | 44 | 2026-10-01 |
| posthog-node | 5.55.0 (npm), `POSTHOG_CAPTURE_MODE=v1` | Capture V1 | Node | 100 / 0 / 9 | 131 | 2026-10-01 |
| posthog-python | 7.62.0 (PyPI), `capture_mode="v1"` | Capture V1 | Python | 100 / 0 / 9 | 128 | 2026-10-01 |
| posthog-go | 1.28.1 (Go modules), `CaptureModeAnalyticsV1` | Capture V1 | Go | 95 / 0 / 9 | 127 | 2026-10-01 |
| posthog-rs | 0.27.0 (crates.io), its `capture-v1` feature | Capture V1 | Rust | 93 / 0 / 11 | 120 | 2026-10-01 |
| @posthog/browser | 0.0.3 at posthog-js `c7bf8ca`, **unreleased** | Capture V1 | headless Chrome | 90 / 2 / 12 | 117 | 2026-10-01 |
| @plovent/browser | 0.1.0, this repository's `packages/browser` | Capture V1 | headless Chrome | 90 / 2 / 12 | 117 | 2026-10-01 |
<!-- recordings:end -->

The first protocol is what every PostHog SDK sends by default, and the only
one posthog-js and the mobile SDKs speak; each SDK above is recorded speaking
it, as installed. Capture V1 is recorded from posthog-node, posthog-python,
posthog-go and posthog-rs, each in its opt-in mode; from `@posthog/browser` —
PostHog's unreleased browser client, recorded to hold plovent to what a
browser will send under it — and from plovent's own client. PostHog's
remaining SDKs — the mobile ones, Elixir and the deprecated Java client — send
the same first-protocol batches to `/batch/`, but are not recorded, so they are
supported rather than promised.

A contract an SDK failed is its own behaviour — how it retries, how it
compresses — and is noted in [conformance/](conformance/README.md); a
request from one is not replayed. Which contracts each SDK passed, by suite:

The first protocol:

<!-- contracts-v0:start: generated from the recordings by conformance/compatibility.ts -->
| Suite | posthog-js | posthog-node | posthog-python | posthog-go | posthog-ruby | posthog-php | posthog-dotnet | posthog-rs |
|---|---|---|---|---|---|---|---|---|
| `capture/batch_format` | 1 of 1 | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| `capture/compression` | — | 1 of 1 | 1 of 1 | 1 of 1 | 1 of 1 | 1 of 1 | 1 of 1 | 0 of 1 (1 skipped) |
| `capture/deduplication` | 6 of 6 | 6 of 6 | 6 of 6 | 6 of 6 | 6 of 6 | 6 of 6 | 6 of 6 | 6 of 6 |
| `capture/error_handling` | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| `capture/format_validation` | 8 of 8 | 8 of 8 | 8 of 8 | 8 of 8 | 8 of 8 | 8 of 8 | 8 of 8 | 8 of 8 |
| `capture/retry_behavior` | 8 of 9 (1 failed) | 9 of 9 | 9 of 9 | 9 of 9 | 9 of 9 | 9 of 9 | 9 of 9 | 9 of 9 |
| `capture_ai/identity` | — | 2 of 2 | 2 of 2 | — | — | — | — | — |
| `capture_ai/routing` | — | 2 of 2 | 2 of 2 | — | — | — | — | — |
| `capture_ai/timestamp_format` | — | 1 of 1 | 1 of 1 | — | — | — | — | — |
<!-- contracts-v0:end -->

Capture V1:

<!-- contracts-v1:start: generated from the recordings by conformance/compatibility.ts -->
| Suite | posthog-node | posthog-python | posthog-go | posthog-rs | @posthog/browser | @plovent/browser |
|---|---|---|---|---|---|---|
| `capture_ai/identity` | 2 of 2 | 2 of 2 | — | — | — | — |
| `capture_ai/routing` | 2 of 2 | 2 of 2 | — | — | — | — |
| `capture_ai/timestamp_format` | 1 of 1 | 1 of 1 | — | — | — | — |
| `capture_v1/batch_behavior` | 5 of 5 | 5 of 5 | 5 of 5 | 5 of 5 | 5 of 5 | 5 of 5 |
| `capture_v1/body_format` | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 |
| `capture_v1/compression` | 3 of 6 (3 skipped) | 3 of 6 (3 skipped) | 3 of 6 (3 skipped) | 1 of 6 (5 skipped) | 1 of 6 (2 failed, 3 skipped) | 1 of 6 (2 failed, 3 skipped) |
| `capture_v1/deduplication` | 6 of 6 | 6 of 6 | 6 of 6 | 6 of 6 | 6 of 6 | 6 of 6 |
| `capture_v1/endpoint_and_method` | 2 of 2 | 2 of 2 | 2 of 2 | 2 of 2 | 2 of 2 | 2 of 2 |
| `capture_v1/error_handling` | 1 of 1 | 1 of 1 | 1 of 1 | 1 of 1 | 1 of 1 | 1 of 1 |
| `capture_v1/event_format` | 21 of 21 | 21 of 21 | 21 of 21 | 21 of 21 | 21 of 21 | 21 of 21 |
| `capture_v1/event_options` | 6 of 12 (6 skipped) | 6 of 12 (6 skipped) | 6 of 12 (6 skipped) | 6 of 12 (6 skipped) | 6 of 12 (6 skipped) | 6 of 12 (6 skipped) |
| `capture_v1/geoip_and_historical_migration` | 3 of 3 | 3 of 3 | 3 of 3 | 3 of 3 | 1 of 3 (2 skipped) | 1 of 3 (2 skipped) |
| `capture_v1/header_behavior_on_retry` | 5 of 5 | 5 of 5 | 5 of 5 | 5 of 5 | 5 of 5 | 5 of 5 |
| `capture_v1/partial_batch_handling` | 13 of 13 | 13 of 13 | 13 of 13 | 13 of 13 | 13 of 13 | 13 of 13 |
| `capture_v1/required_headers` | 7 of 7 | 7 of 7 | 7 of 7 | 7 of 7 | 7 of 7 | 7 of 7 |
| `capture_v1/response_format_validation` | 6 of 6 | 6 of 6 | 6 of 6 | 6 of 6 | 6 of 6 | 6 of 6 |
| `capture_v1/retry_behavior` | 14 of 14 | 14 of 14 | 14 of 14 | 14 of 14 | 13 of 14 (1 skipped) | 13 of 14 (1 skipped) |
<!-- contracts-v1:end -->

## Features

| Feature                                                                 | With PostHog's SDKs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Events                                                                  | Supported, over either protocol: `/e/`, `/batch/` and `/i/v0/e/`, or `/i/v1/analytics/events`. A batch may decode to 8 MiB, or 10 over Capture V1. gzip, and over Capture V1 deflate, brotli and zstd too. An event that arrives late — an offline queue sent days on, or history imported with `historical_migration` — counts in past windows once the late index has read it, five to ten minutes after it arrives (API.md §3.8). |
| Identify, alias and merges; `$set`, `$set_once` and `$unset`            | Supported, with PostHog's person semantics                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Personless events, and a project's opt-out from person processing       | Supported                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Autocapture                                                             | Supported: the element chain is kept. `$elements_chain` and `$elements` are refused as a question's property, as PostHog deletes both from the properties: SQL reads the chain (API.md §5.2). plovent's own client autocaptures with `@plovent/browser/autocapture`, a port of posthog-js's, rage clicks included, and sends the chain alone; a click it captured is counted by an action matching the chain, end to end, in `conformance/plovent-browser-autocapture.test.ts`. Remote config sends PostHog's `autocapture_opt_out`, true only where the project's setting turns autocapture off (API.md §5.16), as PostHog's `test_autocapture_opt_out_toggle` has it; both clients then capture no clicks                                                                                                                                                                                                                                                                                                              |
| Page, device and campaign properties                                    | Kept as the SDK sends them, and copied onto the person as PostHog copies them. `$current_url`, `$host`, `$pathname`, `$referrer`, `$referring_domain`, the UTM tags, `$browser`, `$os` and `$device_type` are kept in columns of their own, so a question by one reads only it; an event read back has them in its `properties` all the same, an empty one included. One sent as a number comes back as its text. Location comes from Cloudflare, unless the event says `$geoip_disable`.                                                                                                                                                                                                                                                                                                                                                    |
| LLM analytics                                                           | Supported: `/i/v0/ai/batch/`, `/i/v1/ai/events`, and OpenTelemetry spans at `/i/v0/ai/otel`, up to 14 MiB a batch. An AI event (any whose name starts with `$ai_`, a custom one sent with `capture()` included) only reads its person, as in PostHog. `$ai_generation`, `$ai_embedding` and `$ai_evaluation` are stored with what they cost — input, output, request and web-search components, and the total — worked out from PostHog's price table, or kept as the SDK sent them. Prices are a snapshot: a model missing from the table is stored with no cost rather than a wrong one. As in PostHog, trace ids sent as numbers are stored as text, and a generation's `$ai_tools_called` is read from its output choices when the SDK did not send it. Capture is always on. Traces, one trace's tree and timeline, AI sessions and users are questions with `llm_analytics:read` (API.md §5.34), parked by default since 2026-10-08 (`ai_observability` in `PRODUCTS`, API.md §3.12), held to PostHog's tests but not yet run over traces an SDK sent. Evaluations are built (API.md §5.43), parked by default (`evaluations` in `PRODUCTS`), held to PostHog's tests but not yet run over generations an SDK sent: an LLM judge — on the deployment's Workers AI with no key, or a project's key for OpenAI, Anthropic, Gemini, Azure OpenAI, OpenRouter or an OpenAI-compatible API — Hog code, or sentiment on Clef, on each sampled generation, trace or session, each result an `$ai_evaluation` with PostHog's properties, read by `ai_evaluation_runs` and `ai_evaluation_summary`. Clusters and the playground are not built; prompts are below. |
| Prompts                                                                 | **Parked by default since 2026-10-08:** offered where `PRODUCTS` names `prompts` (API.md §3.12). Parked, the SDKs' fetch is a 404, which they read as no such prompt and fall back on. Supported for posthog-python 7.62.0 and `@posthog/ai` 8.13.3, each recorded fetching from plovent with its own `Prompts` (`conformance/prompts/`): by name, version and label, a JSON prompt, a prompt with references spliced in, its cache, fallback and misses, `get_all` over pages and by label, and refusals, every request replayed on each `pnpm test`. At PostHog's path under `/posthog`, `/api/environments/@current/llm_prompts/…?token=`, with a plovent token holding `llm_prompt:read` in the SDK's personal-key slot, where PostHog takes a `phx_` key; each answer kept a minute by the location (API.md §5.42). posthog-python from 7.8.0 and `@posthog/ai` from 7.7.0 fetch prompts; other versions are not recorded. No `$llm_prompt_fetched` event is captured |
| Groups                                                                  | Supported: events keep their groups, and `$groupidentify` keeps each group's properties, both readable in SQL. Questions filter and break down by a group's properties, count groups, and follow them through funnels, retention and lifecycle, by PostHog's `group_type_index`, `math_group_type_index` and `aggregation_group_type_index` (API.md §5.2). `$groupidentify` is not yet recorded from an SDK here. `$groups` itself is refused as a question's property, where PostHog keeps it among the properties but never offers it as one: SQL reads it (API.md §5.2)                                                                                                                                                                                   |
| Exceptions                                                              | Built, not yet recorded from the SDKs here: with the `ISSUES` object bound, each `$exception` is processed as PostHog's cymbal processes it — its frames read, its fingerprint the client's, a grouping rule's or cymbal's own, and its issue found or made — or dropped by a suppression rule or a suppressed issue, held to PostHog's tests and test data. Remote config turns posthog-js's autocapture on with `autocapture_exceptions_opt_in`, and sends the suppression rules it can apply itself. Minified JavaScript is resolved through its source map, as cymbal resolves it, held to its golden test: uploaded with posthog-cli (`sourcemap inject` and `upload`, at PostHog's paths, its key `phx_` and a token with `error_tracking:write`), else fetched from the script's URL; a script and map past 16 MB together are not read. Frames from Hermes, Java, Apple and native code are read and grouped, but left unresolved, as their symbol files are not read. An issue made, reopened or spiking reaches the project's internal destinations as the events PostHog's error tracking alerts ride on, with its spike detection's settings (API.md §5.22) |
| Feature flags                                                           | `/flags/` evaluates Rules v2 person flags as PostHog's service does, held to PostHog's own corpus, and answers v3 by default, with a legacy `v=2` projection for the SDKs, which all still ask for it; remote config says so once a project has a flag (FLAGS.md). Rules v1 is not accepted. String, number and object values, experiments and holdouts follow the contract, ahead of PostHog's evaluator; `v=2` renders a number or an object as its payload, as PostHog#107733 does. Cohorts, dynamic and static, are worked out as PostHog's service works them out, and the `v=2` feed carries PostHog's map of dynamic ones; a behavioural cohort is answered from tallies of each person's events kept as they arrive, as PostHog's realtime cohorts are, in every kind but a sequence, where PostHog's take two. Group flags assign by the key the request's `groups` names, give `missing_group_key` (`no_group_type` in `v=2`) without one, and read group properties from the stored group and the request, of any group type in any flag, as PostHog's mixed targeting does; each group type gets its index on first sight, as in PostHog, or by hand to keep a PostHog project's. `/flags/definitions` serves the contract's feed for local evaluation at `v=2`, and to today's SDKs, which ask with no version, PostHog's feed, empty of Rules v2 flags, so they ask `/flags`. Not yet recorded against the SDKs |
| Session replay                                                          | Supported with `SESSION_RECORDING` set, for posthog-js 1.435.6, recorded in headless Chrome: remote config turns recording on, the recorder it loads from `api_host` is served, and `/s/` keeps every event it sends, refused, answered and counted as PostHog's capture and replay consumer do. The iOS and Android SDKs' own golden `/s/` requests are kept the same way; those SDKs are not recorded running. Recordings are listed, played back as PostHog's player reads them, deleted, and erased with their person (REPLAY.md). Unset, remote config turns recording off, and an upload is answered `quota_limited`, which pauses it |
| Surveys                                                                 | **Parked by default since 2026-10-08:** offered where `PRODUCTS` names `surveys` (API.md §3.12). Parked, remote config turns surveys off and `/api/surveys/` answers none. Built, not yet recorded from posthog-js here: `/api/surveys/` answers the running surveys as PostHog's `hypercache-server` does, remote config's `surveys` turns them on for a project with `surveys_opt_in`, their targeting and internal flags are evaluated by `/flags` (with `only_evaluate_survey_feature_flags`), and a `survey shown` sets the person's `$survey_last_seen_date`; their answers are counted from `survey sent`, `survey dismissed` and `survey abandoned` (API.md §5.19). The hosted page an `external_survey` is is not served|
| Early access features                                                   | **Parked by default since 2026-10-08:** offered where `PRODUCTS` names `early_access_features` (API.md §3.12). Parked, `/api/early_access_features/` lists none. Built, not yet recorded from posthog-js here: `/api/early_access_features/` lists them as PostHog's view does, and a feature's flag answers `$feature_enrollment/<flag key>` first, which posthog-js sets and sends with `/flags` (API.md §5.20)                                                                                                                                                                                                                                                          |
| Web experiments                                                         | Built, not yet recorded from posthog-js here: `/api/web_experiments/` answers the drafts and running ones as PostHog's view does, each variant with its flag's share, and the experiment's flag splits people between its variants once it launches; posthog-js reads them with `disable_web_experiments: false` (API.md §5.21) |
| Product tours                                                           | Not yet: answered with none |
| Heatmaps                                                                | Built, not yet recorded from posthog-js here: with `HEATMAPS_OPT_IN` and the `heatmaps` stream, remote config turns heatmaps on, `$$heatmap` points and page views' scroll depths are kept, never as events, and API.md §5.17 answers them as PostHog's heatmaps API. plovent's own client sends them with `@plovent/browser/heatmaps`, a port of posthog-js's, its points followed through Capture V1 to the `heatmap` question in `conformance/plovent-browser-autocapture.test.ts` |
| Experiments                                                             | Built, not yet recorded against the SDKs: an experiment's results and its exposures chart (API.md §5.18) as PostHog's `ExperimentQuery` and `ExperimentExposureQuery` compute them, from each `$feature_flag_called` — its variant key, the Rules v2 contract's `$feature_flag_variant`, which `@plovent/browser` sends, else its `$feature_flag_response`, and its `$feature_flag_reason` telling a holdout or a miss from a split — or a custom exposure or activation event; number and object variants, and variants sharing a value, are told by their keys alone; means, funnels, ratios and retention, Bayesian or frequentist, sequential, CUPED, and breakdowns |
| Batch exports                                                           | **Parked by default since 2026-10-08:** offered where `PRODUCTS` names `batch_exports` (API.md §3.12). Built, not an SDK's to send: with the batch exports object, its Workflow and `ENCRYPTION_KEY` bound, the project's events are exported every interval to S3 or an S3-compatible store such as R2, as PostHog's batch exports write them: what was ingested in the interval, PostHog's columns as JSON lines (gzip or brotli) or Parquet (zstd, lz4, snappy, gzip or brotli), its file names, sizes and manifests, its retries, auto-pause and backfills; and its persons model, each distinct id with its person, everyone at once by PostHog's earliest backfill; and its unending backfill, which catches up and then hands the export on to its schedule (API.md §5.26). Other destinations are not built |
| Destinations                                                            | Built, not an SDK's to send: with the destinations object, the queue and `ENCRYPTION_KEY` bound, each event an SDK sends is run through the project's destinations, PostHog's hog functions, as PostHog's CDP runs them: their filters compiled to Hog as PostHog compiles them, their code run on PostHog's Hog VM, `fetch` retried as PostHog retries it, health and masking kept as PostHog keeps them, and PostHog's webhook, Zapier, Make, Brevo, Customer.io, Klaviyo, Loops, PagerDuty and other templates to start from (API.md §5.25). Transformations, site destinations and workflows are not run |
| Data warehouse imports                                                  | **Parked by default since 2026-10-08:** offered where `PRODUCTS` names `warehouse` (API.md §3.12). Built, not an SDK's to send: with the imports object, its Workflow, `ENCRYPTION_KEY` and a catalog token that writes bound, a Stripe source's tables are synced into Iceberg tables of the deployment's own catalog, as PostHog's data warehouse syncs them: its API for sources and their tables, its schedules, its full refresh, incremental and append syncs and their cursors, its retries and its messages; SQL reads each table by its name and by PostHog's dotted name (API.md §5.27). Other sources, webhooks and CDC are not built |
| Revenue analytics                                                       | **Parked by default since 2026-10-08:** offered where `PRODUCTS` names `revenue_analytics` (API.md §3.12). Built, not an SDK's to send: with the imports object and a catalog token that writes bound, PostHog's revenue settings and base currency, a Stripe source's revenue config, the exchange rates (PostHog's history, then each day's from the ECB, or from Open Exchange Rates with a key), a Stripe source's six revenue views and each revenue event's, which SQL reads by PostHog's names, with their `revenue_analytics.all` unions and `convertCurrency`, trends' `math_property_revenue_currency`, and the person and group properties `$virt_revenue` and `$virt_mrr` in questions' filters and breakdowns (API.md §5.35) |
| Saved insights and dashboards                                           | Built, not an SDK's to send: with the library object bound, a project's questions are saved as insights and put on dashboards as PostHog's are — its fields, search, soft deletes and restores, tiles, texts and their actions, duplication, a dashboard's filters laid over each question with PostHog's precedence — and answered as `/v0/query` answers them, a failing tile alone (API.md §5.28). Public sharing, templates, variables and PostHog's HogQL and table insights are not built |
| Insight alerts                                                          | Built, not an SDK's to send: with the library object and the `ALERT_CHECKS` Workflow bound, a saved trend or funnel is checked on PostHog's schedules against a threshold (absolute, or an increase or decrease) or a z-score, MAD, IQR or ensemble detector, as PostHog checks it, and firing, errors and auto-disables reach the project's internal destinations as PostHog's internal events (API.md §5.29). No email or Slack; PostHog's PyOD and AI detectors, and SQL and metrics alerts, are not built |
| Annotations, notebooks and recording playlists                          | Notebooks are parked by default since 2026-10-08: offered where `PRODUCTS` names `notebooks` (API.md §3.12). Built, not an SDK's to send: with the library object bound, PostHog's annotations (with the dated notes an insight's chart draws), notebooks in PostHog's markdown format (versioned saves and their conflicts, `contains`, PostgreSQL's English search, revisions) and recording playlists (collections, saved filters as `recordings` questions, "Frustration signals"), as PostHog keeps and checks them (API.md §5.30–§5.32). Notebooks' kernels, SQL and Python cells, AI widgets, live co-editing and sharing are not built |
| Dead clicks                                                             | Kept as events, and counted by the web stats table's frustration metrics (API.md §5.13). `CAPTURE_DEAD_CLICKS`, PostHog's `capture_dead_clicks`, turns them on in remote config. Not yet recorded from posthog-js here. plovent's own client captures them with `@plovent/browser/dead-clicks`, a port of posthog-js's, and one it captured is counted in the frustration metrics in `conformance/plovent-browser-autocapture.test.ts` |
| Console logs                                                            | Supported in recordings with `SESSION_RECORDING_CONSOLE_LOGS`, PostHog's `capture_console_log_opt_in`: counted, and with the `console_logs` stream each distinct line kept as PostHog keeps it, which `console_log_filters` finds recordings by (API.md §5.8). posthog-js 1.435.6's own lines, recorded in Chrome, are kept as PostHog keeps them, quotes and all; posthog-ios's are counted and stored empty, as in PostHog |
| OpenTelemetry logs                                                      | **Parked by default since 2026-10-08:** offered where `PRODUCTS` names `logs` (API.md §3.12). Parked, both paths answer 404, so exporters drop rather than retry, and remote config turns console capture off. Served at `/i/v1/logs`, and OTLP's `/v1/logs`, with the `LOGS` stream bound (API.md §5.23): OTLP/HTTP protobuf, JSON or JSON Lines, compressed or not, the token from `Authorization` or `?token=`, as PostHog's capture-logs takes them. Built against posthog-js 1.435.6's wire as its tests pin it (gzip as `text/plain`, `?token=`) and an OTLP request the official protobuf library encoded; no SDK's own traffic has been recorded yet. Remote config turns posthog-js's console capture on where the project asks |
| OpenTelemetry metrics                                                   | **Parked by default since 2026-10-08:** offered where `PRODUCTS` names `metrics` (API.md §3.12). Parked, both paths answer 404. Served at `/i/v1/metrics`, and OTLP's `/v1/metrics`, with the `METRICS` stream bound (API.md §5.24): OTLP/HTTP protobuf, JSON or JSON Lines, compressed or not, the token from `Authorization` or `?token=`, as PostHog's capture-logs takes them, each data point a row with PostHog's series fingerprint. Built against posthog-js 1.435.6's wire as its tests pin it (a delta `sum` for `count`, histograms with numeric bucket counts, gzip as `text/plain`, `?token=`), PostHog's own exporter's JSON, and an OTLP request the official protobuf library encoded; no SDK's own traffic has been recorded yet. Prometheus remote write is not served |
| OpenTelemetry traces                                                    | **Parked by default since 2026-10-08:** offered where `PRODUCTS` names `tracing` (API.md §3.12). Parked, both paths answer 404. Served at `/i/v1/traces`, and OTLP's `/v1/traces`, with the `TRACES` stream bound (API.md §5.38): OTLP/HTTP protobuf, JSON or JSON Lines, compressed or not, the token from `Authorization` or `?token=`, as PostHog's capture-logs takes them, each span a row, its person and session from posthog-js's `posthogDistinctId` and `sessionId`. Built against PostHog's own tests and real exports that the official protobuf library decoded; neither posthog-js's tracing nor a Cloudflare Worker's export has been recorded yet. Without the stream, refused with a 404, as PostHog's intake was, so an SDK drops the batch rather than retrying it |
| lz64, `?data=` requests, `/engage/`, `/track/`, `/capture/`, `/decide/` | Not accepted. No current SDK sends them.                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

How each route is decoded and answered is in
[ARCHITECTURE.md](ARCHITECTURE.md#2--the-worker-decodes-it).
