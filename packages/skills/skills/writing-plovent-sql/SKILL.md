---
name: "writing-plovent-sql"
description: "Write SQL that Plovent's `POST /v0/sql` (the `sql` tool) accepts and its engine runs: the DataFusion dialect, the virtual tables `events`, `persons` and `groups`, property paths, windows and time zones, `:name` variables, what is refused and what to write instead, and what a query costs. Read it before writing SQL against Plovent, or translating HogQL or ClickHouse SQL into it."
license: "Apache-2.0"
metadata:
  "adapted-from": "PostHog's querying-posthog-data skill and its SQL guidelines (MIT), products/posthog_ai/skills at 019dfc5109"
---

# Writing Plovent SQL

`POST /v0/sql` runs one query over a project's data, with `sql:read`. Over
MCP it is the `sql` tool, and the `sql_schema` tool describes the tables.
The engine is Basin SQL, which is Apache DataFusion: PostgreSQL-flavoured
standard SQL, not HogQL and not ClickHouse.

Ask a question kind instead when one fits (the `querying-plovent-data`
skill): a trend, funnel or retention is PostHog's definition, cheaper, and
cached. Write SQL for what they cannot say: joins, CTEs, window functions,
synced tables, views, the revenue views, or rows a list cannot shape.

## 1. The request

```json POST /v0/sql
{
  "query": "SELECT properties.$browser AS browser, count(*) AS events FROM events WHERE event = '$pageview' GROUP BY browser ORDER BY events DESC LIMIT 10",
  "window": { "from": "-7d" }
}
```

| Field | | Default |
| --- | --- | --- |
| `query` | One query, at most 20,000 characters | required |
| `window` | Which events the `events` table holds: `{"from", "to"}`, as a question's; `{"from": "all"}` for all of history. Required whenever the query reads `events` | none |
| `timezone` | The zone the window's relative dates are read in | the project's |
| `variables` | A value for each `:name` placeholder (§6) | none |
| `limit` | Rows the answer shows, 1 to 50,000 | 100 |
| `dry_run`, `max_bytes` | Price the query and read nothing; refuse it above this many bytes | `false`, the deployment's limit |

**The answer** is `{"kind": "sql", "results": {"columns", "types", "rows",
"has_more"}, "meta"}`. `types` are `string`, `integer`, `float`, `boolean`,
`timestamp`, `date`, `decimal`, `list`, `struct`, `map`, `binary` or `null`.
Timestamps are UTC. `has_more` says there were rows past `limit`. `meta.sql`
is what the engine ran, the tables' definitions in front of your query.

**There is no cursor and no `OFFSET`.** Page by a column the query orders on:
`WHERE timestamp < '…' ORDER BY timestamp DESC LIMIT 1000`, the next page
starting below the last row's value. For everything at once, post the same
body, without `limit`, to `POST /v0/exports`: a file of JSON lines, up to
2 GiB, kept a day.

## 2. The tables

Never guess a table or a column: `GET /v0/schema` (the `sql_schema` tool)
lists every table this project has, with its columns.
[references/tables.md](references/tables.md) has them all.

| Table | One row per |
| --- | --- |
| `events` | Event in the window: `uuid`, `event`, `timestamp`, `distinct_id`, `person_id`, `properties`, `person_properties`, `session_id` and more |
| `persons` | Person as they are now: `id`, `created_at`, `properties`, `is_identified`, `last_seen_at`; by name, `revenue` and `mrr` |
| `groups` | Group as it is now: `type`, `key`, `properties`, `created_at` |
| A synced table | Row of an imported source, by its name (`stripe_charge`) or PostHog's dotted one (`stripe.charge`) |
| A view | Row of one of the project's views, by its name (the `modeling-plovent-views` skill) |
| `exchange_rate`, the revenue views | A currency's rate a day; revenue items, MRR, customers and the rest of revenue analytics |

`person_id` is the person an event belongs to now, merges applied. To count
people, count `DISTINCT person_id`. An event stored twice, as the pipeline
may deliver it, is two rows: count `DISTINCT uuid` where that matters.

## 3. Properties

Write a property the way HogQL does. The server rewrites the path into the
JSON function, or into the column ingest keeps the property in.

| Write | Reads |
| --- | --- |
| `properties.$browser`, `properties['$browser']` | The event's property as text, null when absent |
| `properties.a.b` | A key inside a JSON object, as text |
| `person.properties.email` | The person's property as of the event |
| `p.properties.email`, `p` being `persons` | The person's property now |
| `properties.$groups.company` | The event's key in the group type `company` |
| `try_cast(properties.price AS DOUBLE)` | A number, or null where the value is not one |

**Every property is text.** Cast it to compare or add it as a number:
`try_cast(properties.price AS DOUBLE) > 100`, not `properties.price > 100`,
which compares text.

**Big properties.** The engine's JSON functions refuse a document over
2,000 bytes and fail the whole query, and every `$exception` is over that,
as posthog-js events often are. The server rewrites every path and every
JSON function you write (`json_as_text`, `json_get_str`, `json_get_json`,
`json_contains`, `json_length`, `json_object_keys` and the rest) to keep
under it, so write them as usual, and know what reads as null past it:

- **A key named by a literal** reads exactly when its own member,
  `{"key": value}`, fits in 2,000 bytes, and as null when it does not.
  `json_get_json(properties, 'key')` reads a value of any size, as JSON.
- **A key from a column** (`json_as_text(properties, k)`) reads only from
  properties within 2,000 bytes. Name the key as a literal where you can.
- **`json_object_keys(properties)`** lists the keys of big properties only
  where the keys alone fit in 2,000 bytes. For which properties exist, ask
  `GET /v0/properties` (the `property_names` tool), which reads them all.
- **A value nested more than ten deep** cannot be stepped over: a key after
  it reads as null, as events stored before 2026-10-16 can have.

## 4. Time

- `timestamp` holds UTC. `date_trunc('day', timestamp)` cuts UTC days.
- **Local periods** need both conversions:
  `date_trunc('day', (timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Europe/Berlin')`.
  The shorter `timestamp AT TIME ZONE 'Europe/Berlin'` reads UTC as Berlin's
  wall time, and is wrong by the offset.
- **`date_trunc('week', …)` starts weeks on Monday.** Questions start them on
  the project's week start, Sunday unless set. Say which you used.
- The `window` bounds `events` before your `WHERE` runs. Narrow it there
  rather than with a `timestamp` condition alone: what the window leaves out
  is never read, and never billed.
- `now()` and intervals work as in PostgreSQL: `now() - INTERVAL '7 days'`.

## 5. Refused, and what to write instead

The server checks every query before the engine sees it. Each refusal says
where, with `extra.line` and `extra.column`.

| Refused | Write instead |
| --- | --- |
| `OFFSET` | Page by an ordered column (§1) |
| `UNNEST`, `arrayJoin` | Aggregate, or a question kind |
| `VALUES`, `SELECT 1` with no table | Read a table: every query reads one |
| `SELECT * EXCLUDE (…)` | Name the columns you want |
| A schema-qualified name, a table function, `WITH RECURSIVE`, `SELECT … INTO` | The tables of §2, by name |
| `?`, `$1` | `:name` placeholders and `variables` (§6) |
| A CTE named `events`, `persons`, `groups`, or starting `__` | Another name |
| Two output columns of one name | `AS` on each |
| ClickHouse's functions: `toStartOfDay`, `countIf`, `uniq`, `JSONExtractString`, `windowFunnel`… | DataFusion's: [references/rewrites.md](references/rewrites.md). The engine's error names the function |

## 6. Variables

A `:name` placeholder takes its value from `variables`, as an endpoint's run
does. A value never becomes SQL: it is written as the literal of its JSON
type, a string quoted with its quotes doubled. A list of strings fills the
whole of an `IN (…)`.

```json POST /v0/sql
{
  "query": "SELECT event, count(*) AS events FROM events WHERE event IN (:names) AND properties.$browser = :browser GROUP BY event ORDER BY events DESC",
  "window": { "from": "-7d" },
  "variables": { "names": ["$pageview", "signed_up"], "browser": "Chrome" }
}
```

A placeholder with no value is 400 at `variables.<name>`; a value with no
placeholder, too.

## 7. What a query costs

The engine bills compressed bytes read: $2.50 a TB, 10 GB a month included,
at least 10 MB a query. Every answer says what it read (`meta.scanned_bytes`)
and what it was expected to (`meta.estimate`); `"dry_run": true` prices a
query without running it. Over `max_bytes` is 422 `over_budget`; over the
token's hour, 429 `hourly_budget`.

- **Name only the columns you need.** The engine reads a column only where the
  query uses it; `SELECT *` reads every one, `properties` the widest.
- **Name the events.** `WHERE event = 'signed_up'` lets the engine skip files
  that hold none.
- **Keep the window tight.** It is the scan.
- **A CTE is read once for each reference.** A self-join of `events`, or a CTE
  of it read twice, reads the events twice. Aggregate first, then join the
  smaller results.
- **Substring search is a full scan** of the column over the window:
  `ILIKE '%term%'` reads every row. Look for exact values first
  (`GET /v0/properties/values`), and filter by `event` before searching.
- **`person_id` costs a join** with the person overrides; leave it out where
  `distinct_id` will do.

## 8. Examples

Each of these runs as written:
[references/examples.md](references/examples.md). They count, break down,
join events with people, rank with window functions, and cut local days.

## Files

| File | Read when |
| --- | --- |
| [references/tables.md](references/tables.md) | Writing a query: every table's columns, and how the virtual tables are read |
| [references/rewrites.md](references/rewrites.md) | Translating HogQL or ClickHouse SQL, or an error names a function |
| [references/examples.md](references/examples.md) | Starting a query from one that works |
