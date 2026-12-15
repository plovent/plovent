# How Plovent works

This is the _how_: what the pieces are, and what happens to one event from the
moment a visitor's browser sends it to the moment you can query it. For the
_why_ — the thesis, the decisions and the measurements behind them — see
[DESIGN.md](DESIGN.md).

[ROADMAP.md](ROADMAP.md) says what a deployment does by default, what is parked and
what follows, links and SEO among it. Those plans do not change the
implemented paths documented here. In particular, the current historical path
uses a configured 300-second roll, not a guaranteed five-minute end-to-end SLA.

Every output quoted below is real. It comes from `pnpm trace`, which pushes
posthog-js-shaped events through the production code and prints each stage. Run
it yourself alongside this page.

> The diagrams are [Mermaid](https://mermaid.js.org). They render on GitHub and
> in any Markdown preview with Mermaid support (in VS Code, the _Markdown
> Preview Mermaid Support_ extension); in a plain editor you will see their
> source.

---

## The one-minute version

A visitor's browser runs **`@plovent/browser`**, Plovent's own client, which
`@plovent/vite` or `@plovent/astro` starts in every page of the site, or one
script tag loads. **PostHog's SDKs are a way in too**: posthog-js or a server
SDK pointed at the deployment carries on, and
[COMPATIBILITY.md](COMPATIBILITY.md) lists what each is promised. A
**Cloudflare Worker** receives each
batch, puts it on a **Cloudflare Queue** and answers, as PostHog's capture puts
a batch on Kafka. The same Worker consumes the queue: it drops an event an
earlier request already delivered (**DedupeDO**), works out which
**person** the visitor is (with help from **Durable Objects**, following
PostHog's own person rules), reshapes the events into one canonical row
format, and hands them to **Basin Pipelines**. Pipelines writes
them as **Parquet files into an R2 bucket** and registers them as **Iceberg
tables**: `events`; a small `person_overrides` table that records which person
each merged distinct id belongs to; `persons`, each person as they are now;
`groups`; recordings' `session_replay_events` and `console_logs`; `heatmaps`;
and three tables derived from events, which answer what they can more cheaply
(`person_event_daily`, `event_counts_15m`, `person_event_first`). Those ten
are every deployment's. A parked product's table is made only where the
deployment offers the product, as `person_distinct_ids`, which person each
distinct id belongs to now, is for a persons batch export.
**Basin SQL** queries them, for the API, the MCP server and the app people
use, which are built on the same questions ([API.md](API.md)).

Everything runs in the customer's own Cloudflare account. Nothing leaves it
but what a project sends on itself: a destination's deliveries, an export.

The walk-through below follows one event sent by posthog-js in PostHog's first
protocol, which is what `pnpm trace` pushes through the code. An event from
`@plovent/browser` arrives by Capture V1 (step 2, "The second protocol") and
goes the same way from the queue on.

```mermaid
flowchart LR
    sdk["@plovent/browser<br/>or a PostHog SDK,<br/>on your website"]

    subgraph account["Your Cloudflare account"]
        worker["Ingest Worker"]
        queue[["Ingest queue"]]
        dedupe[("DedupeDO<br/>64 pools a project")]
        cache[("Cache<br/>isolate and colo")]
        person[("PersonDO<br/>1,024 pools a project")]
        pipes["Pipelines<br/>stream, then sink"]
        parquet[("R2 bucket<br/>Parquet files,<br/>one partition per day")]
        catalog["Basin Catalog<br/>Iceberg metadata"]
        engine["Basin SQL<br/>query engine"]
        dash["API, MCP server<br/>and the app"]
    end

    sdk -->|"a batch: Capture V1,<br/>or POST /e/, gzip"| worker
    worker -->|"the batch, then 200"| queue
    queue -->|"100 messages a batch"| worker
    worker -->|"sent before?"| dedupe
    worker -->|"who is this?"| cache
    cache -.->|"on a miss"| person
    worker -->|"canonical events"| pipes
    person -.->|"overrides and persons,<br/>from an alarm"| pipes
    pipes -->|"writes files"| parquet
    pipes -->|"commits snapshots"| catalog
    parquet --> engine
    catalog --> engine
    engine --> dash
```

| Box                    | What it does                                                                                                                                     | Cloudflare product                    | Code                                      |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------- | ----------------------------------------- |
| @plovent/browser       | Plovent's own browser client, speaking Capture V1. Started in every page by `@plovent/vite` or `@plovent/astro`, or loaded by one script tag    | —                                     | `packages/browser`, `packages/vite`, `packages/astro` |
| A PostHog SDK          | posthog-js or a server SDK, unmodified but for where it sends. What each is promised is [COMPATIBILITY.md](COMPATIBILITY.md)                     | —                                     | `conformance`                             |
| Ingest Worker          | Decodes every batch and queues it; consuming the queue, identifies, normalizes and forwards it                                                   | Workers                               | `packages/edge`, `packages/ingest`        |
| Ingest queue           | Holds each batch from the answer until it is stored: what makes an answer mean the batch is durable                                             | Queues                                | `apps/edge-self/src/ingest-queue.ts`      |
| DedupeDO               | Remembers the events each visitor sent in the last ten minutes, so one sent again is dropped before anything is made of it                      | Durable Objects                       | `packages/dedupe`                         |
| Cache                  | Remembers which person a visitor is, so most events never reach a Durable Object                                                                 | Cache API, plus memory in the isolate | `packages/person/src/resolver.ts`         |
| PersonDO               | The durable record of identity: which person a distinct id belongs to, and that person's properties                                              | Durable Objects (SQLite)              | `packages/person/src/`                    |
| Pipelines              | Accepts rows and writes them out as Parquet, one stream a table: events from the Worker, person overrides and persons from PersonDO             | Basin Pipelines                       | `packages/adapters/src/sink-pipelines.ts` |
| R2 bucket              | Stores the Parquet files. Just object storage.                                                                                                   | R2                                    | —                                         |
| Basin Catalog          | Tracks which files make up the table, as Iceberg metadata                                                                                        | Basin Catalog                         | `scripts/provision.ts`                    |
| Basin SQL              | Runs SQL over the tables                                                                                                                         | Basin SQL                             | `packages/query`, `packages/sql`          |
| API, MCP server, app   | Ask the dashboard questions and SQL of the tables, for scripts, agents and people                                                                | Workers                               | `packages/api`, `packages/mcp`, `apps/app` |

Three of those are easy to conflate. **R2** only stores bytes. **Basin Catalog**
turns a pile of Parquet files into a table. **Basin SQL** is the engine that
queries it. They are billed separately, and it matters — see
[DESIGN.md](DESIGN.md) on small files.

---

## One event, end to end

Acme runs a website at `acme.dev`. Their integration is one setting:

```js
posthog.init("phc_acme_demo", {
	api_host: "https://plovent.acme.workers.dev/posthog", // ← the only change
});
```

A new visitor arrives from Hacker News and lands on `/pricing`. posthog-js
captures a `$pageview` on its own. Here is everything that happens to it.

```mermaid
sequenceDiagram
    autonumber
    participant B as posthog-js
    participant W as Ingest Worker
    participant Q as Ingest queue
    participant P as Pipelines
    participant R as R2 and Catalog

    B->>W: POST /e/, gzip body, Content-Type text/plain
    Note over W: decode — sniff 0x1f 0x8b, gunzip, parse
    W->>Q: send(batch)
    Q-->>W: durable
    W-->>B: 200, status 1
    Q->>W: a consumer batch, up to 100 messages
    Note over W: tenant — token becomes project "acme"
    Note over W: person — personless, so derive the id<br/>no cache read, no Durable Object
    Note over W: normalize — promote hot fields, fix clock skew
    W->>P: send([record]), once for the consumer batch
    P-->>W: accepted
    Note over W,Q: acknowledged
    Note over P,R: within the 300 second roll interval
    P->>R: write a Parquet file, commit an Iceberg snapshot
```

### 1 · The browser sends a batch

posthog-js wraps events in an envelope, gzips it, and POSTs it to `/e/` under
its host, `/posthog/e/` here: Plovent serves PostHog's protocol under
`/posthog/`, at PostHog's own paths, and the root is its own API's. This is
the body before gzip, exactly as `pnpm trace` builds it:

```json
{
	"api_key": "phc_acme_demo",
	"batch": [
		{
			"uuid": "01a0b4d4-09a8-7ce3-a863-f51b6baf9d16",
			"event": "$pageview",
			"properties": {
				"token": "phc_acme_demo",
				"distinct_id": "01a0b4d3-1f48-7263-a4db-e41488fb8721",
				"$device_id": "01a0b4d3-1f48-7263-a4db-e41488fb8721",
				"$session_id": "01a0b4d3-1f48-73f3-af1e-cebbd1410ab4",
				"$window_id": "01a0b4d3-1f48-744f-b7b0-2c80d38b26dd",
				"$current_url": "https://acme.dev/pricing?utm_source=hn",
				"$host": "acme.dev",
				"$pathname": "/pricing",
				"$referrer": "https://news.ycombinator.com/",
				"$referring_domain": "news.ycombinator.com",
				"utm_source": "hn",
				"$browser": "Chrome",
				"$browser_version": 140,
				"$os": "Mac OS X",
				"$device_type": "Desktop",
				"$screen_width": 1512,
				"$screen_height": 982,
				"$lib": "web",
				"$lib_version": "1.434.0",
				"$is_identified": false,
				"$process_person_profile": false
			},
			"timestamp": "2026-09-18T14:03:09.870Z"
		}
	],
	"sent_at": "2026-09-18T14:03:10.120Z"
}
```

Worth noticing:

- **`distinct_id` is the visitor's identity**, and for an anonymous visitor it is
  a random id posthog-js minted on first load (a UUIDv7). It lives _inside_
  `properties`. Server SDKs such as posthog-node put it at the top level
  instead, so the decoder checks both — the top level first, as PostHog does.
- **The token is in the payload, not a header.** It identifies the project. It
  is not a secret — it ships in the page's JavaScript — and grants nothing but
  the ability to write events.
- **The wire format is 477 bytes of gzip** with `Content-Type: text/plain` and
  no other hint that it is compressed. That matters in the next step.
- **`$process_person_profile: false`** — posthog-js defaults to only building
  person profiles for identified users. Remember this; it comes back in step 4.

### 2 · The Worker decodes it

`handleRequest` ([packages/edge/src/router.ts:116](packages/edge/src/router.ts#L116))
takes `/posthog/` off the path and routes `/e/` to capture, which calls
`decodeRequest`
([packages/wire-posthog/src/decode.ts:74](packages/wire-posthog/src/decode.ts#L74)).

The subtle part: modern posthog-js sends gzip **without saying so** — no
`Content-Encoding` header, and it deliberately strips the `?compression=`
parameter. PostHog's own server gave up trusting the hint for the same reason.
So the decoder looks at the first two bytes, and `0x1f 0x8b` means gzip
([decode.ts:118](packages/wire-posthog/src/decode.ts#L118)). Everything else —
headers, parameters — is treated as a hint. The body is read, and inflated, a
chunk at a time and abandoned past its ceiling, so a few kilobytes of gzip
that would inflate to gigabytes are refused after the first few megabytes.

posthog-js only compresses at all once the server's remote config says it
accepts gzip; without that it falls back to plain JSON. Plovent's remote
config says so, and `conformance/` checks it in a real browser.

It then recognises which of three envelope shapes this is:

| Shape                                | Sent by                                         |
| ------------------------------------ | ----------------------------------------------- |
| `{ api_key, batch: [...], sent_at }` | posthog-js when it compresses, every server SDK |
| `[ {...}, {...} ]`                   | posthog-js when it does not                     |
| `{ event, properties, ... }`         | PostHog's documented capture API, `/i/v0/e/`    |

What no current SDK sends is not accepted, though PostHog's own server still
takes it: lz64 compression (replaced by gzip in 2020), `?data=` GET requests,
per-event `offset` timestamps, and the Mixpanel-era `/engage/`, `/track/` and
`/capture/` paths, nor `/decide/`, the old name for `/flags/`. Each was checked
against the source of every current PostHog SDK before it went.

#### Then it queues the batch, and answers

The decoded batch is checked against its project — known, enabled, under its
day's quota, as step 3 would — and sent to the ingest queue with what ingest
reads of the request: where it came from, the address, user agent and network
that cookieless mode hashes, and when the edge took it
([apps/edge-self/src/ingest-queue.ts](apps/edge-self/src/ingest-queue.ts)).
The SDK is answered 200 once the queue has all of it, so an answer means the
batch is durable, as PostHog's capture answers once Kafka has it; a send that
fails is a 503, which the SDK sends again. A batch over a message's 128 KB
goes as several, split by its events, and an event too big for a message on
its own is written to the bucket and its message names it. Past one queue's
5,000 messages a second, the queue is sharded, `INGEST_QUEUE_1`… each batch to
one at random.

A batch's exceptions go ahead of the rest. Where `INGEST_URGENT` is bound, its
`$exception` events are sent there as a batch of their own, the rest of the
request with them, and consumed the same way, 25 at a time without waiting to
fill a batch, so an error is ingested, linked to its issue and told of while a
backlog of other events waits behind it. Their table, ingest and dead letters
are the ingest queue's. An exception the urgent queue refuses goes on the
ingest queue, and without the binding every event does. Split from its batch,
an exception can be ingested before an `$identify` sent with it; the person's
override puts it on the identified person either way. The events a project's
live alerts watch go there too, 20 names a project at most, read from the
definitions copy the isolate already holds, so an alert on sign-ups is judged
in seconds whatever waits behind it ([API.md](API.md) §5.29).

Steps 3 to 6 then run in the queue's consumer, the same Worker, a batch of up
to 100 messages at once (in slices, one after another, where they hold more
than 16 MiB between them: batches spilled to the bucket, which are never all
read at once), each ingested as its request would have been, on its
clock: an event's time is corrected against when the edge took it, not when
the queue let it go. What a consumer batch's messages share they share: the
deduplicator's objects, its exceptions' links to their issues, one send to
the stream, and each distinct id's person, written once for every message
that names it, its steps in their order (`PersonGathering`), so a server SDK
sending one id's events a request each costs its person's pool one write a
batch, not a hundred. A message is acknowledged once ingest has taken all of
it, and tried again, backing off from 2 seconds to 5 minutes, where the stream
left any unsent: what landed the first time is a copy the second, which the
deduplicator drops. On its 21st try, about 70 minutes on, it is kept in the
bucket under `ingest/dead/`, with why, its project warned, and the hourly cron
sends it back onto the queue: 3 times on one version of the Worker, 3 again on
the next, so one failed by a bug is stored once its fix is deployed, and
deleted `DEAD_LETTER_DAYS` after it died, 28 unless set (1 to 90), as PostHog's
dead-letter table keeps 4 weeks;
erasing a person takes their events out of any kept (`dead-letters.ts`; API.md
§4.8), and marks their distinct ids erased, as hashes, for as long as a batch
from before could still arrive, which the consumer drops (`erased.ts`; API.md
§7.4). The dead-letter queue, which the Worker
consumes too, keeps what the consumer couldn't, a crash or a timeout, the same
way. PostHog's ingestion stalls instead, Kafka handing a batch over until it
goes, and dead-letters only what can never be read; a queue that gives up after
its retries has to be able to send again. This is the ingest lab's arm d, chosen for
what it lost: nothing, where ingesting before the answer timed out and lost
events under an error storm (DESIGN.md, sixth result).

Inline ingest — steps 3 to 6 before the answer — is what the router does
without a queue, as the conformance harness and hosted ingest run it.

#### The second protocol

PostHog is replacing all of this with a clean one of its own, Capture V1, which
posthog-node, posthog-python, posthog-go and posthog-rs already speak behind an
opt-in, and its next browser client speaks exclusively. Plovent accepts
it too ([handleV1Capture](packages/edge/src/router.ts#L181), ported from
PostHog's `rust/capture/src/v1/`):

|                                            | First protocol                  | Capture V1                                                            |
| ------------------------------------------ | ------------------------------- | --------------------------------------------------------------------- |
| Endpoint                                   | `/e/`, `/batch/`, `/i/v0/e/`    | `POST /i/v1/analytics/events`                                         |
| AI events' own endpoint                    | `/i/v0/ai/batch/`               | `POST /i/v1/ai/events`                                                |
| Token                                      | in the body                     | `Authorization: Bearer`                                               |
| Compression                                | sniffed, often unlabelled       | declared in `Content-Encoding`                                        |
| Each event must have                       | an event name and a distinct id | also a uuid and an RFC 3339 timestamp                                 |
| Session, window, `$process_person_profile` | in `properties`                 | beside them, then put back                                            |
| The answer                                 | 200 for the batch               | 200 with a result per event: `ok`, `drop` with the reason, or `retry` |

The per-event answer is the point. When the Pipelines sink takes some of a
batch and fails on the rest, a v1 client is told to send back exactly the
events that did not land; the first protocol can only ask for the whole batch
again, which writes the rest twice. Distinct ids that mean an integration bug —
`null`, `undefined`, `anonymous` and the like — are kept, but processed without
a person, as PostHog does. Every encoding PostHog takes is taken: gzip and
deflate through the Worker's `DecompressionStream`, brotli and zstd through its
`node:zlib`, each inflated only as far as the body's ceiling. An event's
options are read as PostHog's PR #108097 reads them, ahead of its merge:
`"no"`, `"off"` or `0` for false, and an event from the cookieless placeholder,
`$posthog_cookieless`, dropped as `cookieless_mode_required` unless it says
`cookieless_mode: true`, since every such visitor would merge into one person.
Two divergences, both for a Worker's 128 MB: a body may be 10 MiB, not 50 (14
on the AI endpoint), and a zstd frame may ask for a 16 MiB window, not 128.

LLM analytics events — any event whose name starts with `$ai_`, as PostHog's
ingestion and billing now count them, so a custom one sent with `capture()`
too — have an endpoint of their own in each protocol. posthog-node and
posthog-python send them to `/i/v0/ai/batch/` — posthog-node in V1 mode too,
"until AI v1 is designed" — which here is `/batch/` under another name, where
PostHog's server refuses a batch holding any event that is not an AI event.
The V1 one, `/i/v1/ai/events`, is where PostHog's server already takes them:
the same protocol, answering `drop` with `misrouted_event` for any other
event. No SDK sends there yet, and `/i/v0/ai/batch/` goes once they do.

The OpenTelemetry exporters in `@posthog/ai`, posthog-python and posthog-go
send spans instead, as OTLP to `/i/v0/ai/otel`
([handleOtlp](packages/edge/src/router.ts#L286), ported from PostHog's
`rust/capture/src/otel/` and the conversion its ingestion applies, in
`nodejs/src/ingestion/pipelines/ai/otel/`). Protobuf and JSON are both read,
without a protobuf library. Each span that carries a `gen_ai.*`, `ai.*`,
`traceloop.*` or `pydantic_ai.*` attribute becomes an `$ai_generation`,
`$ai_embedding`, `$ai_span` or `$ai_trace` event whose attributes are mapped to
`$ai_*` properties, by the pydantic-ai, Traceloop or Vercel AI conventions
where the span follows one; every other span is dropped. The answers are
OTLP's, where only 429, 502, 503 and 504 are retried: `{}` for success, 400 for
a request that can never succeed — over quota among them, as PostHog answers it
— and 503 when the sink fails. One change from PostHog: a span's event id is
derived from the project token and the span's own ids, not drawn at random, so
an exporter's retry writes the same events and `event_id` deduplicates them.
Spans that name no user share one stand-in id per request and go without a
person.

An app's own logs, metrics and traces are not Plovent's: Cloudflare's
Workers Logs, Traces and OTLP export keep them
([one observability platform](https://blog.cloudflare.com/one-observability-platform/)),
and `/i/v1/logs`, `/i/v1/metrics`, `/i/v1/traces` and `/v1/…` answer 404.

Browsers have a V1 client too. PostHog's is `@posthog/browser`, private and
unreleased; Plovent has its own, `@plovent/browser`
(`packages/browser`), a port of it with what a website needs that it leaves
out — posthog-js's page, device and campaign context on every event, the
page's title and the previous page's on each `$pageview`, a `$pageview` on
single-page navigation, `$pageleave`, and person profiles for anonymous
visitors — and a site switching to it from posthog-js keeps its visitors, whose
identity it takes from where posthog-js left it. Sites that run posthog-js
carry on as they are: nothing about the first protocol changes for them. What
Plovent promises about PostHog's SDKs, and does not, is in
[COMPATIBILITY.md](COMPATIBILITY.md).

Output of this stage:

```json
{
	"token": "phc_acme_demo",
	"sent_at": "2026-09-18T14:03:10.120Z",
	"events": "1 event(s)",
	"bytes": 477
}
```

### 3 · It finds the project

The token becomes a project id. In self-deploy the projects are configured in
`wrangler.jsonc`: one, from `PROJECT_TOKEN` and `PROJECT_ID`, or several sites,
listed in `PROJECTS` (API.md §3.2). So this is a map lookup
(`StaticProjectRegistry`, [packages/adapters/src/projects.ts](packages/adapters/src/projects.ts)),
read and checked once an isolate. The hosted build looks tokens up in KV
instead — the only place the two builds differ; see
[How the code is organized](#how-the-code-is-organized).

The project also carries PostHog's per-project person switches, each off unless
set, as in PostHog: `FLAG_CALLED_PERSONLESS` (a `$feature_flag_called` creates
no person), `PERSON_PROCESSING_OPT_OUT` (no event creates or updates one) and
`PERSON_LAST_SEEN_AT_ENABLED` (every event moves its person's `last_seen_at`).
A site in `PROJECTS` sets its own, by their lower-case names; where it says
nothing, the deployment's var holds. Step 4 says what each does.

An unknown token is rejected with `401`. It is the only reason an otherwise
valid batch is refused outright.

### 4 · It works out who the person is

Every stored event carries a `person_id` — the stable identity of the human
behind it, which survives them logging in on a new device. Working that out is
the only part of ingest that needs shared state, and the part designed hardest
to avoid it.

The rules are PostHog's own, ported from its ingestion code and checked against
its own person-state tests (`packages/person/src/posthog-person-state.test.ts`).
A visitor takes one of three paths:

```mermaid
flowchart TD
    start(["A batch arrives"]) --> group["Group its events by distinct_id<br/>one visitor at a time, their events in order"]
    group --> personless{"Is every event from this visitor<br/>personless?<br/>$process_person_profile: false"}
    personless -->|"yes, e.g. any anonymous visitor<br/>under posthog-js defaults"| lookup{"Does the distinct_id<br/>already have a person?<br/>cache first, then a read-only<br/>PersonDO lookup"}
    lookup -->|"no — remembered as no"| derive["Derive the person id<br/>from the distinct_id"]
    lookup -->|yes| existing["That person's id;<br/>force_upgrade if it predates<br/>the event by over a minute,<br/>unless the project opted out"]
    derive --> done(["person_id and a person snapshot<br/>for every event in the group"])
    existing --> done
    personless -->|no| layer["Hand the visitor's events to the person layer"]
    layer --> cached{"Cached person, no merge,<br/>and nothing worth<br/>writing?"}
    cached -->|yes| done
    cached -->|no| objects["PersonDO: create on first sight,<br/>apply $set, $set_once, $unset,<br/>run PostHog's merge rules"]
    objects --> done
```

This is `ingest` ([packages/ingest/src/pipeline.ts:101](packages/ingest/src/pipeline.ts#L101))
using the person layer ([packages/person/src/layer.ts](packages/person/src/layer.ts)).
Identity is kept in **cells**, one per person id — the id derived from a
distinct id — each holding three things
([packages/person/src/core.ts](packages/person/src/core.ts)):

- **which person that distinct id belongs to**;
- **the person born on that distinct id**, if one was: its properties, whether
  it is identified, when it was created and last seen, and every distinct id it
  owns;
- **an outbox**: overrides not yet delivered, and the version of the person
  the `persons` table has not had yet — see step 6.

So a visitor seen under one id is one cell and one touch. A person with
several ids keeps its state in one place, and each id's cell points there.

A **PersonDO** is a pool of cells: each project's are spread over 1,024 of
them by the person id's leading bits, the pool named for its project and slot
([packages/person/src/do.ts](packages/person/src/do.ts)). A cell was once a
Durable Object of its own, and SQLite gives every table and index a page, so a
person kept about 40.5 KB however little it held; in a pool it keeps about
its rows, ~1 KB ([packages/person/src/cell.ts](packages/person/src/cell.ts)).
Each call is one cell's and atomic, as an object's was; cells sharing a pool
queue behind each other for the milliseconds a call takes, and the pool's
alarm delivers every cell's outbox together. The number of pools never
changes: objects cost nothing to exist, and changing it would move every cell.

Like every Durable Object here, a pool keeps its cells in its own SQLite, which
Cloudflare holds to [limits](https://developers.cloudflare.com/durable-objects/platform/limits/)
of its own: 100 values bound to a statement, 32 arguments to a function, 100 KB
a statement, 2 MB a row, 50 bytes a LIKE pattern. A long list is bound in parts
or as one JSON array (`packages/schema/src/sql-limits.ts`); a document merged
from many writes is weighed whole before each (`rowOverflow`), and a write past
2 MB refused, or for a tally dropped; a person's properties, and a group's, are
held to PostHog's 512 KB, far within a row, an update past it refused whole as
PostHog rejects one, and listed as PostHog lists it, an ingestion warning
(API.md §3.10, §4.7); text a remote system or an event writes is cut where it is made; and
the Node tests run on a `node:sqlite` held to the same limits
(`packages/destinations/src/sql.fixture.ts`). A local workerd keeps looser ones
of its own, 127 arguments and 2.2 MB rows, which neither it nor Miniflare can be
told otherwise, so its test projects and `pnpm dev` set `SQL_LIMITS_STRICT`: each
object then runs its SQL through a check that refuses what Cloudflare would, in
workerd's own words (`objectSql`, `packages/schema/src/sql-strict.ts`), and a
deployment, where Cloudflare keeps the limits itself, leaves it unset.

**Our visitor takes the first path.** Every event says
`$process_person_profile: false` — posthog-js sends that for any anonymous
visitor under its default `person_profiles: 'identified_only'` — and PostHog's
protocol says a server must create no person for such an event. PostHog still
asks whether the distinct id already has one, so this does too: the cache
first, then the visitor's cell, read-only. A pool creates no tables until
something is written, so a lookup for a stranger stores nothing at all.
The answer — here, "no person" — is cached, so the visitor's next batch in this
colo costs nothing. The trace prints:

```
Person resolution for distinct_id 01a0b4d3-1f48-7263-a4db-e41488fb8721:
  every event says $process_person_profile: false → personless
  nothing is created or written. As PostHog does, the visitor is looked up:
  no person yet — an answer the cache now remembers — so the id is derived:
    personIdFor("acme", distinct_id)
    = UUIDv5(932979b4-65c3-4424-8467-0b66ec27bc22, "acme:01a0b4d3-1f48-7263-a4db-e41488fb8721")
    = 7ba06681-f3b4-528b-a662-b0feaba43ac3
  PostHog's own derivation, byte for byte (packages/ingest/src/identity.ts).
  Durable Object: anonymous id's cell      lookup → none
  Durable Object touches this request: 1
```

Had the lookup found a person — a returning user whose server code sends a
personless event, say — the event would carry that person's id, with
`person_mode` `force_upgrade` if the person was created more than a minute
before the event. PostHog records the same, and counts those as personful.

An AI event — any whose name starts with `$ai_`, a custom one sent with
`capture()` included, as under PostHog's prefix rule — only ever reads its
person, whichever endpoint it came in by, as PostHog's AI lane does: it takes
the person and a snapshot of their properties when there is one, and the id
the distinct id would get when not, but never creates or changes a person and
is never a `force_upgrade`; the `$set` and `$set_once` it carries are dropped
rather than stored as writes that never happened.

A `$groupidentify` writes a group rather than a person: a cell per group — a
company, a workspace — whose properties its `$group_set` merges into, key by
key, and whose versions go to the `groups` table, the highest per type and key
being the group as it is now. A **GroupDO** is a pool of them, 1,024 a project
as for persons, a group's cell named and placed by 128 bits of SHA-256 of its
type and key ([packages/group/src/pool.ts](packages/group/src/pool.ts)): a
group on an object of its own kept 8,192 bytes however little it held, and in
a pool keeps about its row, ~265 bytes for a company
([packages/group/src/cell.ts](packages/group/src/cell.ts)). A value that has not changed writes
nothing, as in PostHog, because a company is named far more often than it
changes. An event that only names a group in `$groups` writes none of it; a
personless event carries no groups at all, as PostHog drops their columns.

A project can also opt out of person processing altogether, with PostHog's
`person_processing_opt_out`: every event is then treated as if it had said
`$process_person_profile: false`. Nothing creates or updates a person,
`$identify` and the other identity events are dropped as the contradiction they
become, and an event whose distinct id already has a person — from before the
opt-out — takes that person's id but is never a `force_upgrade`: it is
personless because the project said so, not because an SDK had not caught up.

Two of a person's details are PostHog's too. Every event records its person's
`person_created_at` — null when there is none, where PostHog stamps
`1970-01-01T00:00:05Z` only because its ClickHouse column cannot be null. And
a person's `last_seen_at` is the hour it was created; in a project with
`PERSON_LAST_SEEN_AT_ENABLED`, each event moves it forward to the event's hour,
unless the event says `$update_person_last_seen_at: false`. That is a person
write, but at most once an hour per active person: an event in an hour the
cache already knows touches nothing.

#### Why a derived id is safe

With no person to name, the event's `person_id` is a **UUIDv5 of the project and
the distinct_id** — PostHog's derivation exactly, namespace and all
([packages/ingest/src/identity.ts](packages/ingest/src/identity.ts)). What makes
that safe is that a person is always _created_ under the same derivation, from
the distinct id it is born on, never at random. So a visitor who is anonymous
today and gets a real person tomorrow keeps the same `person_id` across both.

The exception is a distinct id that ends up on a person born on **another** id —
the anonymous side of an `$identify`, say. Its derived id is then not its
person's, so the person layer writes an **override**: a row in
`person_overrides` saying which person that distinct id's events belong to.
Readers take the override where there is one. PostHog does the same with its
`person_distinct_id_overrides` table; the next section shows one being written.

Because PostHog's derivation is used byte for byte, a project whose id is a
PostHog team id gets the person ids PostHog gives. Data moved from PostHog keeps
its persons.

#### Why it matters

On a typical site most traffic is anonymous, and under posthog-js's defaults it
costs one read-only lookup per visitor per colo every five minutes — and stores
nothing. The other paths stay cheap by design as well: **one visitor per batch
at a time**, so a 50-event batch from one visitor is one touch, not fifty; and
**the cache absorbs repeat visitors** whose events are not worth a write. What
is worth a write follows PostHog: the server copies `$current_url`, `$browser`
and the like onto the person from every event (step 5), but a change to one of
those alone is not written — only alongside something that matters.

`pnpm bench` measures 0.006 to 0.25 touches per event across traffic shapes —
about $1.53/month at 100M events — and 0.10 on the mixed profile under
posthog-js's defaults, where a lookup for a new anonymous visitor costs the same
one touch a personful first event does.

### 5 · It normalizes the event

`normalize` ([packages/wire-posthog/src/normalize.ts:81](packages/wire-posthog/src/normalize.ts#L81))
turns the SDK's free-form property bag into one row of the canonical schema
([packages/schema/src/event.ts](packages/schema/src/event.ts)). Fields that
queries touch constantly are **promoted** to real columns, so a query never has
to parse JSON to find them. Everything else stays in a JSON string, so a new
SDK property never needs a schema change.

First, though, the properties are prepared exactly as PostHog's server prepares
them ([prepare.ts](packages/wire-posthog/src/prepare.ts), ported from PostHog's
`normalizeEvent`): top-level `$set` folded in, a UUID `$session_id` lowercased,
`$os` filled from `$os_name`, and device, page and campaign properties —
`$browser`, `$current_url`, `utm_source` and two dozen more — copied into `$set`
as the latest touch and into `$set_once` as `$initial_*`, the first touch. That
is where a person's `$initial_referrer` and `$browser` come from.

| On the wire                             | In the row                  | How                                                                                                                                                                                                                                              |
| --------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `uuid`                                  | `event_id`                  | copied; generated if missing. The dedupe key.                                                                                                                                                                                                    |
| —                                       | `project_id`                | from the token, step 3                                                                                                                                                                                                                           |
| `properties.distinct_id` (or top-level) | `distinct_id`               | trimmed, NUL-safe, max 200 chars — as PostHog does                                                                                                                                                                                               |
| —                                       | `person_id`                 | step 4                                                                                                                                                                                                                                           |
| —                                       | `person_created_at`         | step 4: the person's creation, as of the event; null with no person                                                                                                                                                                              |
| `timestamp` + `sent_at`                 | `timestamp`                 | **clock-skew corrected**, below                                                                                                                                                                                                                  |
| —                                       | `ingested_at`               | server clock                                                                                                                                                                                                                                     |
| `$session_id`, `$window_id`             | `session_id`, `window_id`   | promoted                                                                                                                                                                                                                                         |
| `$current_url`                          | `url`                       | promoted                                                                                                                                                                                                                                         |
| `$host`, `$pathname`                    | `host`, `pathname`          | promoted, as the SDK sent them, not parsed from the URL                                                                                                                                                                                                           |
| `$browser`, `$os`, `$device_type`       | same names                  | promoted                                                                                                                                                                                                                                         |
| `$referring_domain`, `utm_*`            | same names                  | promoted                                                                                                                                                                                                                                         |
| `$referrer`, `$lib`, `$lib_version`     | same names                  | promoted                                                                                                                                                                                                                                         |
| —                                       | `country`, `region`, `city` | from `request.cf` — Cloudflare's own geo, no third party — unless the event says `$geoip_disable`, as server SDKs do by default: their request comes from a server, not the user                                                                 |
| `$set`, `$set_once`, `$unset`           | `properties`                | applied to the person in step 4, **and kept** on the event as PostHog keeps them — what the SDK sent, not the copies the server makes of the event's own properties — except on personless events and `$groupidentify`, where PostHog drops them |
| `$process_person_profile`               | `person_mode`               | `full`, `propertyless` or `force_upgrade`; PostHog keeps the same column. The property itself stays only on personless events, as `false`                                                                                                        |
| `$anon_distinct_id`                     | `properties`                | kept, as PostHog keeps it. Where its events belong is recorded properly in `person_overrides`                                                                                                                                                    |
| everything else                         | `properties`                | JSON string                                                                                                                                                                                                                                      |
| `$plovent_decision_id`            | `decision_id`               | reserved for the decision layer, v2                                                                                                                                                                                                              |

**The clock-skew correction** is worth seeing with numbers. This visitor's
laptop clock is three seconds fast:

```
event timestamp (client clock)   2026-09-18T14:03:09.870Z
sent_at         (client clock)   2026-09-18T14:03:10.120Z
server received                  2026-09-18T14:03:07.120Z
client was 3s fast, so stored as 2026-09-18T14:03:06.870Z
```

`sent_at` is when the client _thought_ it sent the request. The gap between
that and the server's clock is the client's error, so subtracting it from the
event's timestamp recovers when it really happened
([packages/wire-posthog/src/clock.ts:61](packages/wire-posthog/src/clock.ts#L61)).
Events claiming to be more than 23 hours in the future are clamped; events in
the distant past are kept, because backfills are legitimate.

The resulting row, trimmed to the interesting fields:

```json
{
	"event_id": "01a0b4d4-09a8-7ce3-a863-f51b6baf9d16",
	"project_id": "acme",
	"event": "$pageview",
	"timestamp": 1789740186870,
	"distinct_id": "01a0b4d3-1f48-7263-a4db-e41488fb8721",
	"person_id": "7ba06681-f3b4-528b-a662-b0feaba43ac3",
	"person_properties": "{}",
	"person_created_at": null,
	"person_mode": "propertyless",
	"session_id": "01a0b4d3-1f48-73f3-af1e-cebbd1410ab4",
	"url": "https://acme.dev/pricing?utm_source=hn",
	"host": "acme.dev",
	"pathname": "/pricing",
	"referrer": "https://news.ycombinator.com/",
	"country": "GB",
	"browser": "Chrome",
	"os": "Mac OS X",
	"device_type": "Desktop",
	"referring_domain": "news.ycombinator.com",
	"utm_source": "hn",
	"properties": "{\"$browser_version\":140,\"$screen_width\":1512, …, \"$process_person_profile\":false}",
	"decision_id": null
}
```

**A costed AI event is priced here too.** `$ai_generation`, `$ai_embedding`
and `$ai_evaluation` carry a model, a provider and token counts;
`packages/ai-costs` turns those into `$ai_input_cost_usd`,
`$ai_output_cost_usd`, `$ai_request_cost_usd`, `$ai_web_search_cost_usd` and
`$ai_total_cost_usd`, from PostHog's price table — a snapshot of OpenRouter's
catalog, which ships in the Worker so that a cost needs no network call. Costs
go on a copy of the event, never on the one the SDK sent, so replaying a batch
stores the same numbers. Three rules are PostHog's: a cost the client already
worked out is kept rather than overruled, a side is priced only where that side
reported tokens, so an aborted stream is not recorded as a free call, and the
arithmetic is exact, because six components summed as doubles drift in the
digits a spend dashboard adds up. A model the table does not have is stored
with no cost rather than a wrong one.

**An AI event's trace is made readable on the same copy**, by two more of
PostHog's AI steps (`nodejs/src/ingestion/pipelines/ai/process-ai-event.ts`
and `tools/`), in `packages/ai-costs` beside the costs. First, on any `$ai_`
event, `$ai_trace_id`, `$ai_parent_id`, `$ai_span_id`, `$ai_generation_id`
and `$ai_session_id` sent as numbers or booleans become text, and an object
or a list there is dropped, so that a trace's events find each other
however an SDK typed their ids. Then, after its cost, a `$ai_generation`
gets `$ai_tools_called` and `$ai_tool_call_count`, the tools its model
called, read from `$ai_output_choices` in each provider's shape, unless the
SDK sent them. The trace views read both (API.md §5.34). PostHog's
`$ai_error_normalized` and its model parameters are not written: nothing
here reads them.

### 6 · It hands the row to Pipelines

`toRecord` ([packages/adapters/src/sink-pipelines.ts:87](packages/adapters/src/sink-pipelines.ts#L87))
converts the timestamps to RFC 3339 strings — Pipelines can accept numbers, but
then it has to guess whether they are seconds, milliseconds or microseconds, and
that is not a guess worth taking on the column every query sorts by. Then
`env.STREAM.send([record])` hands it to the Pipelines binding.

Overrides and persons take a different road. The Worker never handles them:
each PersonDO keeps an **outbox**, filled in the same write as the change it
records. An override goes in with every mapping change. For the person, the
object only remembers which version it last delivered, so whatever the person
is now is pending until it is sent. A write that leaves something pending sets
an alarm a minute out, unless one is set already, and the alarm sends the
overrides to the `person_overrides` stream, `env.OVERRIDES`, the person's
latest version to the `persons` stream, `env.PERSONS`, and the distinct id's
home — whose it is now, version 0 the person born on it — to the
`person_distinct_ids` stream, `env.PERSON_DISTINCT_IDS`, as the person's is,
its latest only. So a burst of writes to one person — an identify, then the
properties that follow — is one alarm and one row. Either can arrive after the events it concerns — Pipelines rolls every
stream every five minutes anyway — but neither can be lost: if a stream
refuses, the alarm tries again a minute later, for as long as it takes.

The alarm is a billed request of its own, so a person write costs more than its
touch. `pnpm bench` counts the writes: on the mixed profile, at most 0.055
alarms per event beside 0.11 touches, and fewer in practice, since one alarm
carries a minute's writes.

Pipelines accepts at most 5 MB per call, so a large batch is split into chunks
and sent in order ([sink-pipelines.ts:123](packages/adapters/src/sink-pipelines.ts#L123)).
An event bigger than that on its own — a long LLM prompt, or a person with
large properties, whose snapshot every event carries — can never be sent, so it
is not tried. It is dropped, as PostHog drops an event its Kafka broker refuses: the SDK was
answered when the queue took it, and the consumer stores the rest of its
batch. Ingested inline, without a queue, a v1 client is told `drop`,
`event_too_big`, and a first-protocol client gets 413 once the rest of its
batch is stored.

Delivery is **at-least-once**. If the second of two chunks fails, the queue's
consumer tries the whole message again, so the first chunk's events are
written twice unless the deduplicator still remembers them (ten minutes);
inline, a first-protocol client is answered 503 and retries the whole batch. That is accepted deliberately — preventing it
at ingest would need per-event state and would cost more than the rare duplicate
— and `event_id` is the key the query layer deduplicates on. A v1 client is
told which events did not land and resends only those.

### 7 · It answers the SDK

```
HTTP 200  {"status":1}
Access-Control-Allow-Origin: https://acme.dev
```

The status code is an instruction to the SDK, not just a report, so it has to be
chosen carefully:

| Situation                                     | Response                   | What posthog-js does next                                                                                                                                     |
| --------------------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Accepted                                      | `200 {"status":1}`         | Drops it from its retry queue                                                                                                                                 |
| Project over quota                            | `200` with `quota_limited` | Pauses sending for 60 seconds, keeps the events                                                                                                               |
| Unknown token                                 | `401`                      | **Discards the events for good**                                                                                                                              |
| Project disabled                              | `403`                      | **Discards the events for good**                                                                                                                              |
| Malformed payload                             | `400`                      | **Discards the events for good**                                                                                                                              |
| Payload too large                             | `413`                      | posthog-node halves its batch and retries; posthog-python drops it, so the ceilings sit above its largest batches — 8 MiB decoded, 14 MiB on the AI endpoints |
| The queue refuses it, or anything unexpected  | `503`                      | Retries with backoff                                                                                                                                          |

A 4xx is permanent data loss — posthog-js has no dead-letter queue — so the
Worker only returns one for something that will never become acceptable.
Anything that might be transient is a 503. Pipelines being down is no longer
the SDK's to retry: the batch is on the queue, and the consumer retries it.

The CORS origin is echoed rather than `*`, because the SDK sends credentials,
and a wildcard is invalid alongside them.

### 8 · The event lands in R2

Pipelines buffers rows and, every **300 seconds**, writes what it has as a
Parquet file into the R2 bucket, then commits a new **Iceberg snapshot** to the
Basin Catalog so the file becomes part of the table. So an event is
queryable within about five minutes of being sent.

```mermaid
flowchart TB
    bucket[("R2 bucket")] --> table["Iceberg table plovent.events<br/>tracked by Basin Catalog"]
    table --> d1["partition: __ingest_ts day 2026-09-17"]
    table --> d2["partition: __ingest_ts day 2026-09-18"]
    table --> dn["one partition per day"]
    d2 --> f1["Parquet data file, zstd"]
    d2 --> f2["Parquet data file, zstd"]
    f1 --> cols["column chunks, each readable on its own<br/>event_id, event, timestamp, person_id,<br/>distinct_id, properties, and so on"]
```

Three things about this layout matter for everything downstream:

- **Pipelines chooses the partitioning, not us.** It adds an `__ingest_ts`
  column and partitions by its day. A query that wants to skip old data must
  filter on `__ingest_ts`, not on the event's own `timestamp`.
- **Parquet stores each column separately.** A query that reads four columns
  reads only those four columns' bytes. Measured over a million events in
  this layout, that is worth 6 to 15 times less data scanned per dashboard
  query.
- **File count costs money.** Every file a query touches is a billed R2
  operation, and a five-minute roll produces 288 files a day. Catalog
  **compaction** merges them into 128 MB files in the background. It is enabled
  before the table exists, by `infra/provision.sh`, and it is the difference
  between about $3 and about $1,000 a month — see [DESIGN.md](DESIGN.md).

### 9 · You read it back

Basin SQL queries the table with ordinary SQL, and `packages/query` writes it:
the four dashboard shapes — funnel, retention, cohort, trend — built from a
spec, each with the columns it reads, which is what the scan is billed on. A
question is a value, so the same one can be estimated before it is asked and
run against DuckDB in a test. `pnpm trace` writes its events to a local Parquet
file and uses DuckDB as a stand-in, running the same kind of query:

```sql
SELECT event, left(person_id, 8) AS person, person_mode, person_created_at, pathname
FROM events ORDER BY timestamp;
```

```
┌──────────────────┬──────────┬───────────────┬────────────────────────┬──────────┐
│      event       │  person  │  person_mode  │   person_created_at    │ pathname │
├──────────────────┼──────────┼───────────────┼────────────────────────┼──────────┤
│ $pageview        │ 7ba06681 │ propertyless  │ NULL                   │ /pricing │
│ signup_started   │ 7ba06681 │ propertyless  │ NULL                   │ /signup  │
│ $identify        │ 274ed2df │ full          │ 2026-09-18 14:05:06.87 │ /signup  │
│ signup_completed │ 274ed2df │ full          │ 2026-09-18 14:05:06.87 │ /welcome │
│ $pageleave       │ 274ed2df │ force_upgrade │ 2026-09-18 14:05:06.87 │ /pricing │
└──────────────────┴──────────┴───────────────┴────────────────────────┴──────────┘
```

Our `$pageview` is the first row: no person yet, so no creation time. The other four come from the visitor signing up, which is the
next section — and the `person` column is where it gets interesting.

---

## When the visitor becomes a user

The visitor signs up. Acme's code calls:

```js
posthog.capture("signup_started", { plan: "pro" });
posthog.identify("user_42", { email: "ada@acme.dev", plan: "pro" });
posthog.capture("signup_completed");
```

`identify` is the moment an anonymous visitor becomes a known user, and the
system has to remember that the anonymous id and `user_42` are **the same
human** — without ever confusing two different humans for one.

```mermaid
sequenceDiagram
    participant S as posthog-js
    participant W as Worker
    participant A as PersonDO of the anonymous id
    participant U as PersonDO of user_42
    participant O as person_overrides
    participant P as persons

    S->>W: $pageview as the anonymous id, personless
    W->>A: lookup — no person, nothing stored
    Note over W: derive person 7ba06681, and cache the "no"
    S->>W: signup_started as the anonymous id, personless
    Note over W: cached "no" — derive 7ba06681 again, no Durable Object
    S->>W: $identify as user_42, carrying $anon_distinct_id
    W->>A: lookup — no person
    W->>U: lookup — no person
    Note over W: neither has a person, so PostHog's rule:<br/>one is born on user_42, identified, with both ids
    W->>U: createForMerge — person 274ed2df, with $set and $set_once
    W->>A: attach — the anonymous id now belongs to 274ed2df
    Note over A: the override is written in the same write,<br/>into this object's outbox
    A-->>O: alarm delivers: anonymous id → 274ed2df, version 1
    U-->>P: alarm delivers: person 274ed2df, version 0
    S->>W: signup_completed as user_42
    Note over W: cache hit, person 274ed2df, no Durable Object
    S->>W: $pageleave as the anonymous id, a late beacon, personless
    W->>A: lookup — belongs to 274ed2df
    W->>U: read — person 274ed2df, created two minutes ago
    Note over W: person 274ed2df, force_upgrade
```

What `pnpm trace` reports for each request:

| Request                         | Durable Object touches                                            | Stored `person_id` | `person_mode` |
| ------------------------------- | ----------------------------------------------------------------- | ------------------ | ------------- |
| `$pageview`, anonymous          | 1 — a lookup that finds nothing and stores nothing                | `7ba06681…`        | propertyless  |
| `signup_started`, anonymous     | **0** — the "no" was cached                                       | `7ba06681…`        | propertyless  |
| `$identify` as `user_42`        | 4 — two lookups, create, attach                                   | `274ed2df…`        | full          |
| `signup_completed` as `user_42` | **0** — cache hit                                                 | `274ed2df…`        | full          |
| `$pageleave`, anonymous, late   | 2 — the identify moved the anonymous id, so it is looked up again | `274ed2df…`        | force_upgrade |

Seven touches for the whole journey, four of them on the single request where a
stranger became a known user. The late beacon is PostHog's behaviour too: it
asked to be personless, but its distinct id already belonged to a person
created more than a minute before it, so it carries that person and is counted
as personful.

### What an identify does depends on who already has a person

This is PostHog's merge table, ported from its merge service and tested against
its own scenarios. The event's distinct id is the target; `$anon_distinct_id`
(or `alias`, for `$create_alias` and `$merge_dangerously`) is the other.

| Who has a person already              | What happens                                                                                                                          | Whose id the person keeps |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| Neither                               | A person is born on the target, identified, with both ids                                                                             | the target's              |
| Only the other                        | The target is **attached to the other's person**. Nothing is merged                                                                   | the other's               |
| Only the target                       | The other is attached to the target's person                                                                                          | the target's              |
| Both, the same person                 | Nothing                                                                                                                               | —                         |
| Both, different, other not identified | The other person is merged into the target's: target wins property conflicts, the older `created_at` is kept, every distinct id moves | the target's              |
| Both, different, other identified     | **Refused** — unless the event is `$merge_dangerously`                                                                                | —                         |

Merged or not, the target's person is marked identified — except when the two
ids are the same, or either is an illegal placeholder such as `null`,
`undefined` or a blank string, which PostHog never merges.

Two consequences are easy to get wrong:

**The identified user can inherit the anonymous visitor's id.** If the anonymous
visitor already had a person — because the site sends everything with a person,
or because they set a property while anonymous — `user_42` joins that person,
and the person keeps the anonymous-born id. PostHog does exactly this.

**The refusal only protects persons that both exist.** If Alice identified on a
shared laptop and Bob then identifies there without `posthog.reset()`, and Bob
has never been seen before, Bob is _attached_ to Alice's person — the
anonymous id belongs to Alice, and Bob has no person to protect. PostHog behaves
the same way, which is why its SDKs say to call `reset()` on logout. If Bob
already has a person, the merge is refused and the two stay apart.

### The merge is recorded, not applied retroactively

The two anonymous events sent before the identify carry `7ba06681`, the id
derived from the anonymous distinct_id, because when they were ingested that
visitor had no person — and Iceberg rows are never edited in place. So "what did
`user_42` do?", asked by stored `person_id` alone, returns 3 of 5 events.

The identify wrote an override, which lands in its own table:

```
┌──────────────────────────────────────┬─────────────┬──────────┬─────────┐
│             distinct_id              │ from_person │  person  │ version │
├──────────────────────────────────────┼─────────────┼──────────┼─────────┤
│ 01a0b4d3-1f48-7263-a4db-e41488fb8721 │ 7ba06681    │ 274ed2df │       1 │
└──────────────────────────────────────┴─────────────┴──────────┴─────────┘
```

Reading through it, the highest version winning:

```sql
WITH overrides AS (
  SELECT from_person_id, arg_max(person_id, version) AS person_id
  FROM person_overrides GROUP BY from_person_id
)
SELECT count(*) AS events
FROM events e
LEFT JOIN overrides o ON e.person_id = o.from_person_id
WHERE coalesce(o.person_id, e.person_id) = /* user_42's person */ '274ed2df-…';
-- 5
```

That is DuckDB standing in for Basin SQL, whose aggregate names differ. It is
PostHog's model: events are stamped with a person at ingest, and
`person_distinct_id_overrides` corrects the ones whose distinct id moved.
Overrides are written exactly where a mapping changed — an attach, or each
distinct id a merge moved — so a refused merge writes none, and a merge that
moved three ids writes three.

One difference from PostHog, in the join. PostHog joins overrides on
`distinct_id`. Every event here carries some distinct id's derived id — its own,
when it had no person, or its person's, which is the id derived from the
distinct id that person was born on — and the override records that id as
`from_person_id`. So the join is on `person_id`, which a person query reads
anyway, instead of making every person query read `distinct_id` too.
The two were checked to give the same funnel, and the saving measured: a
tenth of the table on every person query.

### People as they are now

Each event carries its person's properties as they were at that event — and a
personless event carries none. The person as they are now is in the third
table, `persons`: PostHog's person table, a row per version of a person that a
PersonDO delivers. Each id's highest version is current. A person merged into
another gets a last version that retires it, PostHog's tombstone: one version
on, `is_deleted`, properties emptied, because the survivor holds them now.

```sql
-- People as they are now: each id's highest version, unless it was merged away.
SELECT left(id, 8) AS person, properties->>'email' AS email, properties->>'plan' AS plan,
       is_identified, version, created_at, last_seen_at
FROM persons
QUALIFY row_number() OVER (PARTITION BY id ORDER BY version DESC) = 1 AND NOT is_deleted;
```

```
┌──────────┬──────────────┬─────────┬───────────────┬─────────┬────────────────────────┬─────────────────────┐
│  person  │    email     │  plan   │ is_identified │ version │       created_at       │    last_seen_at     │
├──────────┼──────────────┼─────────┼───────────────┼─────────┼────────────────────────┼─────────────────────┤
│ 274ed2df │ ada@acme.dev │ pro     │ true          │       0 │ 2026-09-18 14:05:06.87 │ 2026-09-18 14:00:00 │
└──────────┴──────────────┴─────────┴───────────────┴─────────┴────────────────────────┴─────────────────────┘
```

Through the overrides first, it reaches every event, including the ones sent
before anyone knew who this was:

```sql
SELECT e.event, e.person_properties->>'plan' AS plan_then, p.properties->>'plan' AS plan_now
FROM events e
LEFT JOIN overrides o ON e.person_id = o.from_person_id
LEFT JOIN people p ON p.id = coalesce(o.person_id, e.person_id)
ORDER BY e.timestamp;
```

```
┌──────────────────┬───────────┬──────────┐
│      event       │ plan_then │ plan_now │
├──────────────────┼───────────┼──────────┤
│ $pageview        │ NULL      │ pro      │
│ signup_started   │ NULL      │ pro      │
│ $identify        │ pro       │ pro      │
│ signup_completed │ pro       │ pro      │
│ $pageleave       │ NULL      │ pro      │
└──────────────────┴───────────┴──────────┘
```

`overrides` and `people` are the two latest-version selections above; `pnpm
trace` prints the query whole. Which column is right depends on the question —
what a person was when they acted, or what they are now — and PostHog's
person-property cohorts use the second.

### Across Durable Objects, without a transaction

PostHog runs each merge in one Postgres transaction. Here the persons involved
live in different Durable Objects, so a merge is a short protocol instead
([layer.ts](packages/person/src/layer.ts)). Every step is atomic inside its own
object. The source person's `mergeAway` is the commit point: once it has run,
that person belongs to the target and nothing can merge it anywhere else. Every
other step can safely run again. When a step finds the world changed under it —
an id got a person meanwhile, a person merged elsewhere — the merge starts over
from fresh lookups, a bounded number of times, and is then dropped, which is
PostHog's answer to a merge that keeps losing a race.

Two races can still meet a merge after it commits, and both are closed. The
survivor can itself be merged away while ids are still moving to it, so the
merge reads the survivor afterwards and, if it has gone, follows it and moves
the ids again. And an id can be attached to a person that merges away before the
event's own writes land, so it is moved on to wherever those writes did land.
Both are tested by forcing the race at the exact call where it bites
(`packages/person/src/layer.test.ts`). Anything a crash leaves half done — a
home still naming a person merged away — is repaired the next time that
distinct id is seen, with an override.

**Touch counting is honest.** A merge fans out to several objects, and the
pipeline reads the resolver's own counter rather than counting its own calls,
so a fan-out is never under-reported.

---

## How the code is organized

The ingest logic knows nothing about Cloudflare, or about which customer it is
serving. Everything specific to a deployment reaches it through **ports** —
small interfaces it depends on — and each deploy shape plugs in its own
implementations.

```mermaid
flowchart TB
    self["apps/edge-self<br/>your sites, your account<br/>Apache-2.0"]
    hosted["commercial/edge-hosted<br/>many projects, our account<br/>commercial licence"]

    subgraph shared["Shared by both deploy shapes"]
        edge["packages/edge<br/>HTTP routes and responses"]
        person["packages/person<br/>PersonDO, PostHog's person rules,<br/>the cached resolver"]
        adapters["packages/adapters<br/>Pipelines sink, tenants, meters"]
    end

    ingest["packages/ingest<br/>the pipeline and its ports"]
    wire["packages/wire-posthog<br/>decode, clock skew, normalize"]
    aicosts["packages/ai-costs<br/>PostHog's price table,<br/>what an LLM call cost"]
    schema["packages/schema<br/>the Event type, stream schema, prices"]

    self --> shared
    hosted --> shared
    edge --> ingest
    edge --> wire
    person --> ingest
    adapters --> ingest
    ingest --> wire
    ingest --> aicosts
    wire --> schema
    ingest --> schema
```

Arrows point at what a package depends on. Every package also imports its
types from `schema`; those arrows are left out to keep this readable.
`ai-costs` is the one package that depends on nothing at all, `schema`
included: it takes a properties bag and gives it costs, so it can be read,
tested and replaced without the rest of the pipeline.

Everything below the two apps is shared by both. Everything below the shared
row is plain TypeScript with no Cloudflare dependency at all — which is why
`pnpm trace` and `pnpm bench` can run the real pipeline in Node.

The ports, and what each deploy shape plugs into them:

| Port             | Question it answers                                                                        | Self-deploy                                      | Hosted                      |
| ---------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------ | --------------------------- |
| `TenantResolver` | Which project is this token, and which person switches does it have?                       | your sites and their switches from `wrangler.jsonc` | KV lookup, cached        |
| `PersonResolver` | Which person are these events, and what do they do to it? Does this visitor have a person? | `DOPersonResolver`                               | `DOPersonResolver`          |
| `EventSink`      | Where do rows go?                                                                          | `PipelinesSink`, your stream                     | `PipelinesSink`, our stream |
| `Meter`          | Who pays?                                                                                  | nobody — `NoopMeter`                             | Analytics Engine            |
| `Clock`          | What time is it?                                                                           | system clock                                     | system clock                |
| `DestinationDispatcher` | Which of the project's destinations does each stored event go to?                   | `destinationDispatcher`, onto your queue         | the same, onto ours         |

So the _entire_ difference between the free self-deployed build and the hosted
one is these lines:

```ts
// apps/edge-self/src/capture.ts
tenants: StaticProjectRegistry.fromVars(env),
meter:   new NoopMeter(),

// commercial/edge-hosted/src/index.ts
tenants: new KVTenantResolver(env.TENANTS),
meter:   new AnalyticsEngineMeter(env.USAGE),
```

Everything else — decoding, identity, normalization, the sink — is the same
code. Person overrides and persons are not ports at all: PersonDO sends them to
the `OVERRIDES` and `PERSONS` stream bindings itself, in both builds. That is
deliberate: it is what stops the self-deployed build from quietly falling
behind the paid one.

---

## What is built, and what a deployment offers

The walk-through above is the ingest spine. What is built on it is below, by
area: where its code is, and whether a deployment offers it by default or it
is parked, built and tested but off unless the deployment names it in
`PRODUCTS` (API.md §3.12; [ROADMAP.md](ROADMAP.md)). [API.md](API.md) has each
in full, section by section.

|                                                            | Status                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Query layer** — funnels, retention, cohorts, dashboards  | The API ([API.md](API.md)) answers trends, funnels (ordered, strict and unordered, with exclusions, time to convert and conversion over time), retention, stickiness, lifecycle, paths, and web analytics' overview and tables over sessions, on PostHog's definitions, over Basin SQL, at `POST /v0/query`, any of them naming one of PostHog's actions in place of an event, and counting a group type's groups in place of people: every math, PostHog's filters, groups' properties among them, a breakdown, any IANA time zone, the first-time retention types and `all` as a date, each question priced from the tables' manifests before it runs and refused over its budget. The SQL is built in `packages/query`, checked through DuckDB against the definitions worked directly, and funnels against ports of PostHog's own funnel functions. Answers are cached for the roll interval. Three tables derived from events answer what they can — the rollup, a count of events per quarter hour (counts in any time zone), and each person's first event of each name (first-time questions without reading all history) — and each only where hourly reconciliation has checked it against the events table and found it to agree, because the rollup, trusted blindly, was measured ten times wrong; a window running to the present gets them up to the last checked hour and raw events after it, in one query. A window reads what arrived within an hour of its end, and past that the hours a late index, kept every five minutes by the rollup's Durable Object on its own alarm, says hold its late events, so an event counts however late it arrives, five to ten minutes after, as PostHog counts it (API.md §3.8). People are there too: a person by distinct id or id, read from their objects; lists of events and of persons, and a person's events, paged by a cursor on the last row and streamed from Basin SQL into the response, up to 50,000 rows a page; and erasure. And SQL over virtual tables of events, persons and groups (`packages/sql`): parsed by DataFusion's own parser, compiled to WebAssembly and run in the Worker, checked so it reads nothing else, rewritten in place, priced, and streamed; or everything it answers, into a file in R2 kept a day. And an MCP server at `/v0/mcp`, on MCP 2026-07-28 and the 2025 era alike, whose every tool the API answers (API.md §9), signed in to by API token or, through the auth Worker (`apps/auth`), by OAuth. The app people use (`apps/app`), which the auth Worker serves at the deployment's own address, asks the same API. Saved insights and dashboards are kept in each project's `LibraryDO` (`packages/library`) and answered through the same questions, a dashboard's filters laid over each tile's (API.md §5.28); insight alerts are checked on the object's alarm, each check a Workflow (`AlertCheckWorkflow`) asking the insight's question as `/v0/query` does and telling the project's internal destinations (§5.29); annotations, notebooks (parked; markdown, saved at versions, searched by PostgreSQL's English full-text search ported to TypeScript) and recording playlists live beside them (§5.30–§5.32). |
| **Decision layer** — flags, experiments, bandits, holdouts | Flags: PostHog's Rules v2, person flags evaluated as PostHog's service does, experiments and holdouts assigned by the contract, managed at `/v0/flags`, with cohorts at `/v0/cohorts`, a static cohort's people kept on their person objects, behavioural cohorts answered from tallies of each person's events that their object keeps, counted at ingest and seeded from the events table by the project's flags object, and group flags assigning by the group's key, each group type indexed on first sight (FLAGS.md). Experiments' results are PostHog's (API.md §5.18): exposures from `$feature_flag_called`, Bayesian or frequentist lift, sequential tests, CUPED and breakdowns. A bandit moves an experiment's split toward its better variants (§5.59), and a global holdout measures the cumulative lift of everything shipped against visitors who got none of it (§5.55). Surveys, parked, are PostHog's (API.md §5.19): kept in the same object, each with the flags that target it, served to posthog-js at `/api/surveys/`, and their answers counted from the events. Early access features (§5.20, parked) and web experiments (§5.21) are PostHog's too, kept there with the flags they gate and split. Another service's flags, such as Cloudflare Flagship's, are read the same way: `@plovent/openfeature`'s hook sends each split's exposure, and an experiment on an `external` flag takes its variants and `weights` from the question (§5.18). `decision_id` is already a column so exposures join to conversions.                                                                                                                                                                                                                                                                  |
| **Session replay**                                         | In the loop ([REPLAY.md](REPLAY.md)): `/posthog/s/` keeps each session's part of a request as a block in R2, a summary row in `session_replay_events` and its console lines in `console_logs`, as PostHog's capture and replay consumer do; `/v0` lists recordings, by their console lines too, plays them back and deletes them, and erasure takes them. posthog-js recording in Chrome is replayed through it in conformance. Unset, `/s/` tells the SDK to stop uploading.                                                                                                                                                                                                                                                                                           |
| **Error tracking**                                         | In the loop ([API.md](API.md) §5.22), with an urgent path beside the historical one (exceptions on their own queue, idempotent links, a notice outbox, incidents, provisional rows and `committed_through`; live in about 3 s, alerted in about 8 s): ingest processes each `$exception` as PostHog's cymbal does (`packages/error-tracking`) before it is stored — frames read, fingerprint chosen, issue found or made in its shard, one of 32 a project (`IssuesDO`, SQLite), rules applied — and the API keeps PostHog's issues, fingerprints and suppression, grouping and severity rules, and answers its issue list from the events. Minified JavaScript resolves through source maps, uploaded by `@plovent/vite`'s build or with posthog-cli, or fetched from the script's URL, their files in R2 (`SYMBOL_SETS`), each frame's result kept in the project's issues object. |
| **Batch exports**                                          | Parked, `batch_exports` ([API.md](API.md) §5.26): PostHog's batch exports of the `events` and `persons` models to S3 or an S3-compatible store such as R2 (`packages/batch-exports`); the persons model reads `persons` and `person_distinct_ids`, which PersonDO delivers each distinct id's home to. Each project's exports, runs, backfills, logs and integrations live in its `BatchExportsDO`, whose alarm is the schedule; each run is a Cloudflare Workflow (`BatchExportRunWorkflow`) that reads the interval's events from Basin SQL a slice at a time, stages them as lines in `TABLES`, and streams them to the destination in multipart uploads signed with the integration's key pair, opened with `ENCRYPTION_KEY`, as JSON lines or as Parquet from Plovent's own streaming writer (`packages/iceberg`); its steps retried as PostHog's activities are. A persons backfill from the beginning of time, PostHog's earliest, goes a page of distinct ids a step, a file a page, after the daily job has seeded `person_distinct_ids` once on a deployment older than the table. |
| **Destinations**                                           | In the loop, whose alerts they deliver ([API.md](API.md) §5.25): PostHog's hog functions, `destination`s, kept in the project's flags object beside the actions and settings their filters compile with (`packages/destinations`, with PostHog's Hog compiler and VM in `packages/hog`). Once a batch is stored, ingest matches each event to them through the `DestinationDispatcher` port, from the same copy of the definitions flags read, and queues each match, without its inputs; a Cloudflare Queue's consumer in the same Worker admits each project's batch (health and masking, in its `DestinationsDO`), renders the inputs, opening the secrets sealed with `ENCRYPTION_KEY`, runs the code and its `fetch`es as PostHog's CDP does, and keeps its logs and counts there for 90 days. |
| **Data warehouse imports**                                 | Parked, `warehouse` ([API.md](API.md) §5.27): PostHog's data warehouse sources, Stripe for now (`packages/warehouse`). Each project's sources, their tables, syncs and logs live in its `WarehouseDO`, whose alarm is the tables' schedules; each sync is a Cloudflare Workflow (`WarehouseSyncWorkflow`) that reads Stripe with the source's key, opened with `ENCRYPTION_KEY`, about 2,000 rows a step, and writes them as Parquet into an Iceberg table of the `TABLES` catalog's `warehouse` namespace, committing to the catalog itself with `R2_CATALOG_TOKEN` (`packages/iceberg`): each batch appended, or merged on its key with equality deletes, or the table replaced at the end; its steps retried as PostHog's import activity is. SQL reads each synced table through a CTE of its columns. |
| **Group analytics**                                        | Kept: a `$groupidentify` writes its group — a cell per group, many to a Durable Object, its properties merged as PostHog merges them — and the `groups` table holds each version, of which the highest per type and key is current. Events carry the groups they name, and each group type gets its index on first sight, which group flags name and read a group's cell for (FLAGS.md). Questions filter by a group's properties and count a group type's groups in place of people, and SQL reads `groups` as a virtual table (API.md §5.2, §6.2).                                                                  |

Known limits of what is built:

- **An event sent twice is dropped at ingest, within a window.** `DedupeDO`
  (`packages/dedupe`) knows each event by its uuid for ten minutes, three
  days for a mobile SDK that saves its queue, so a retry, a page closing
  with its batch in flight or a queue message tried again is stored once. It
  fails open: where it does not answer, the event is stored, and a copy can
  land, as one can where Pipelines delivers a row twice. Once a day has
  settled the daily job keeps each event's first copy
  (`scripts/dedupe_events.py`), and until then the questions where a number
  decides something, an alert's or an experiment's, read each event once by
  its `event_id` (API.md §5.6).
- **The hosted build still writes every tenant into one table.** Decided
  2026-09-27: each tenant gets tables of its own, for isolation, residency
  and migrations rolled out tenant by tenant; not built yet. At seventeen
  streams a deployment, Pipelines' limits fit one tenant an account until
  raised — see [DESIGN.md](DESIGN.md) §3. A self-deployment's own sites
  share one set of tables instead (API.md §3.2).
- **Erasure is immediate in the objects and in queries, daily in the files.**
  `POST /v0/persons/erase` first records the erasure in a queue
  (`ErasureDO`), which keeps the person's ids and arrival hours in rows of
  their own, however many. Then it wipes their Durable Objects and hides
  them from every table with an equality delete per partition they are in —
  measured, Basin SQL returned none of them on the first query after the
  route answered — and events still in Pipelines at that moment are hidden
  by the next hourly cron. A person of more than 1,000 ids keeps every
  invocation inside its 10,000 subrequests: the route wipes their own object
  and 999 more, the queue's alarm the rest, 1,000 an invocation (minutes for
  tens of thousands), and the hiding still holds at once, its statements to
  Basin SQL cut at 1 MB. The batch takes an erasure once its objects are all
  wiped, the ids 10,000 a page. Their rows leave the tables' files at
  the next daily job, in the 03:00 UTC hour unless `DAILY_JOB_HOUR` says
  another, and R2 once snapshot expiration passes the files from before it:
  seven days as provisioned, at a maintenance run measured every 1¼ to 2
  hours. Another colo's person cache can serve them for up to
  five minutes. An answer cached before the erasure is not read after it: each
  is keyed by the project's erasure epoch, which the erasure moves, at once
  in the location that took the request and within a minute in any other
  (API.md §7.4). See [DESIGN.md](DESIGN.md) §8.
- **The measurements quoted are one real deployment's**, taken from one place:
  [DESIGN.md](DESIGN.md) has each, and what it leaves out.

---

## Try it

```sh
pnpm trace       # this page, live: events through the real code, stage by stage
pnpm test        # every test: the real PersonDO in workerd against PostHog's
                 # own person-state scenarios, forced races between merges, and
                 # PostHog's compliance contracts replayed from real
                 # posthog-js, posthog-node and posthog-python traffic, in both
                 # protocols, and the V1 browser clients' (conformance/)
pnpm bench       # Durable Object touches per event across traffic shapes
```
