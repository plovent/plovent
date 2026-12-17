# Plovent roadmap

_What Plovent is built for first, what a deployment does by default, what is parked, and what follows. This is direction, not shipped capabilities or a calendar commitment: what is built is recorded in [API.md](API.md) and [COMPATIBILITY.md](COMPATIBILITY.md)._

## The product we are building

Plovent is the measurement and improvement layer for websites and products built on Cloudflare: understand acquisition and usage, investigate failures, make a change, and measure its effect, with the customer's data in their own account and open tables.

## Refocus, 2026-10-08: one workflow first

_Decided 2026-10-08._

The near-term goal is one workflow done well: sites and apps built with Vite on Cloudflare, starting with TanStack Start and Astro, with the developer's AI agent running the loop:

> Install → capture → see what broke and for whom → find the release and code → ship a fix behind a flag → measure → keep it or roll it back.

| Decision | What it means |
| --- | --- |
| **TanStack Start and Astro first** | The stacks of the sites we run ourselves. vinext (1.0 on 2026-09-28, [announcement](https://blog.cloudflare.com/vinext-nextjs-on-vite/)), and Next.js through it, are deprioritised: not planned soon (2026-10-09). |
| **Cloudflare's own observability is not ours to rebuild** | Since 2026-10-02 Cloudflare puts Workers logs, traces, custom alerts, dashboards and a SQL API in one platform, with an MCP server for agents ([announcement](https://blog.cloudflare.com/one-observability-platform/)), and since 2026-09-30 Workers' own errors are grouped and routed to coding agents by Issues, in open beta ([announcement](https://blog.cloudflare.com/real-time-issue-detection/)). Plovent links to them, by trace context, Ray ID and the user and session ids it sets on the Worker's spans, instead of competing. Plovent's part is what it lacks: product analytics, replay, source-mapped errors tied to releases, flags with experiments, and the measured verdict. |
| **Flagship keeps flags, Plovent measures them** | Decided 2026-11-10, after an audit of Cloudflare's observability in the dashboard: a site whose flags are in Cloudflare Flagship keeps them there, and Plovent records Flagship's evaluations as exposures and runs experiments on them (`external` flags, API.md §5.18). Plovent's own flags stay for PostHog SDKs' `/flags`, for targeting by Plovent's people, cohorts and groups, and for the agent loop's guarded rollouts ([FLAGS.md](FLAGS.md#where-cloudflare-flagship-fits)). The same audit retired Plovent's own logs, metrics and OpenTelemetry traces. |
| **Agent writes for flags and experiments** | Decided and built 2026-10-08, live on the test deployment since 2026-10-15, when an agent first ran the loop through MCP: an agent is just another user, with per-project limits on how fast and how far it widens exposure (defaults: a ladder of 1, 5, 10, 25 and 50%, 30 minutes apart, capped at 50%), on by default; every change, by an agent or a person, recorded and revertible (API.md §5.45). Approvals are an escalation a project may turn on: what its limits refuse an agent is asked of a person as a change request. Since 2026-10-21 an agent also sets up its own alerts and proposes project skills and destinations, each that would send anew waiting for a person's approval (API.md §5.44, §5.25, §5.29). Other writes stay closed until a design covers them. |
| **Breadth parked, not deleted** | Built products outside the loop are off by default through deployment features: not provisioned, and absent from the API's feature list and the MCP tool list. Any deployment can turn one on. Their code and tests stay. No new parity features meanwhile. |

**In the loop, validated live first:** capture from the browser and the Worker; web and product analytics; source-mapped errors with releases; web replay; flags and experiments, including the Flagship hook; annotations as deploy markers; alerts, delivered by webhook through destinations; MCP and Skills, trimmed to the loop's tools.

**Parked behind deployment features:** the data warehouse, Stripe sync and revenue analytics; data modeling; batch exports; subscriptions and endpoints; notebooks, surveys and early access; AI evaluations, prompts and AI observability.

**Retired, 2026-11-10:** Plovent's own logs, metrics, OpenTelemetry tracing and logs alerts, deleted rather than parked: Cloudflare's Workers Logs, Traces and OTLP export are the place for them ([announcement](https://blog.cloudflare.com/one-observability-platform/)). Plovent is supplementary to Cloudflare's observability, never a second copy of it.

## What follows

After the loop, in no promised order:

- **Links and attribution, built (2026-12-12).** Every visit records where it came from (UTM tags, referrer, channel type) and the ad click id it carried; a person keeps their first and latest touch; ad spend is read against the visits and revenue it sent, within the same session (API.md §5.64); and conversions are sent on to Meta, Google Ads, Microsoft Advertising and OpenAI (§5.63). An attribution answer credits a signup or sale to the visits that led to it, across sessions and days, within a stated window (90 days unless a project says otherwise), under first touch, last touch, linear, time decay and position based side by side (§5.70). Campaign links redirect from the deployment or the site's own address, add their campaign tags, count each click without naming a visitor, and are a breakdown of that answer; the app has a page for each (§5.71). Later: links on a short domain of their own, and a per-click id as an opt-in.
- **Search and SEO.** Search Console's clicks, impressions and positions beside the site's own analytics, and technical checks (canonical URLs, redirects, indexability, sitemaps, structured data). Search Console's query data is aggregate: no join from a search keyword to an individual visitor is made.
- **The parked products**, each as its workflow is validated on a live deployment.
- **Mobile replay playback.** posthog-ios and posthog-android upload wireframes and screenshots to `/s/`, and posthog-react-native records through them. Plovent stores these uploads as PostHog stores a mobile recording, and their golden requests, unchanged in posthog-ios 4.5 and posthog-android 4.3, are tested (REPLAY.md). Plovent's player does not offer them yet. Playing them needs a port of PostHog's mobile transformer (`@posthog/replay-shared`, `common/replay-shared/src/mobile/`, MIT), which turns a wireframe into rrweb's events. `@plovent/react-native` records nothing until then.
- **Live reactions for events other than errors, built (2026-12-15).** A live alert watches one event as it is stored and tells Slack, Discord, Microsoft Teams, email or a webhook within seconds when a count over up to an hour reaches a number, the event stops at an hour it usually arrives, it spikes against the hour before, or a property shows a value new in 90 days. Its counts are provisional, said so, and held to the committed table every hour; the app's Alerts page and an agent's MCP tools make and read them (API.md §5.29).

## Freshness has two paths

**Historical analytics:** retain economical batched landing in R2/Iceberg. The current 300-second roll is a configured tradeoff; the documented sink minimum is 60 seconds. Query horizons, caches, commit timing and late-arrival indexing also affect freshness. Five minutes is not an end-to-end guarantee.

**Urgent errors, built (2026-11-07):** an exception goes ahead of other events on its own queue, is linked to its issue in seconds, counted once however often it is retried, and its notice is kept in an outbox until sent, and sent only once its event is stored. Bounded incidents are kept per issue. Answers say how far the committed table reaches (`committed_through`), the issue list shows what arrived after it as provisional, and each settled hour's live counts are checked against the table. Symbolication waits 2 seconds at most and finishes asynchronously, and a stack stored before its map loaded is translated when read. Cloudflare's Worker issues are followed while they go on, and joined by Ray ID. Measured on plovent-test: an error in the live list in about 3 s, its alert in about 8 s, in the committed table in about 6 minutes. When an alert fires on an issue in the site's own code, a Workers AI model diagnoses it from the exception, stack, release, incident and Cloudflare logs, within the account's free allowance by default; the diagnosis is shown on the issue page. The details are in [API.md](API.md) §5.22.

**Other live reactions, built (2026-12-15):** the same pattern for events other than errors. An event a live alert watches goes ahead on the urgent queue (but for page views and the like, which would carry most of a site's events, and person operations, which must keep their order), is counted by arrival as it is stored, and its notice is kept in an outbox until sent; each reading says it is provisional and how far the committed table reaches, and each settled hour's live counts are checked against the table, a drift past 5% shown in the deployment's health. The details are in [API.md](API.md) §5.29.
