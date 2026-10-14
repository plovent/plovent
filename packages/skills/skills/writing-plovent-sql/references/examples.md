# Examples

Each query below runs as written, posted to `POST /v0/sql` with a `window`
such as `{"from": "-30d"}`. Change the event and property names to the
project's own: look them up first (`GET /v0/events`, `GET /v0/properties`).

## People a day, in a local time zone

```sql
SELECT
  date_trunc('day', (timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'Europe/Berlin') AS day,
  count(DISTINCT person_id) AS people
FROM events
WHERE event = '$pageview'
GROUP BY day
ORDER BY day
```

## Top pages, and how many people saw each

```sql
SELECT
  properties.$pathname AS page,
  count(*) AS views,
  count(DISTINCT person_id) AS people
FROM events
WHERE event = '$pageview'
GROUP BY page
ORDER BY views DESC
LIMIT 20
```

## A property as a number

```sql
SELECT
  date_trunc('week', timestamp) AS week,
  count(*) AS purchases,
  sum(try_cast(properties.price AS DOUBLE)) AS revenue,
  median(try_cast(properties.price AS DOUBLE)) AS median_price
FROM events
WHERE event = 'purchase'
GROUP BY week
ORDER BY week
```

## Events with the person as they are now

`person.properties` is the person as of each event; join `persons` for who
they are now.

```sql
SELECT
  p.properties.plan AS plan_now,
  count(*) AS purchases
FROM events AS e
JOIN persons AS p ON p.id = e.person_id
WHERE e.event = 'purchase'
GROUP BY plan_now
ORDER BY purchases DESC
```

## People, without events

`persons` alone needs no window.

```sql
SELECT
  date_trunc('month', created_at) AS month,
  count(*) AS people,
  count(*) FILTER (WHERE is_identified) AS identified
FROM persons
GROUP BY month
ORDER BY month
```

## Each person's first event, with a window function

```sql
WITH ranked AS (
  SELECT
    person_id,
    event,
    timestamp,
    row_number() OVER (PARTITION BY person_id ORDER BY timestamp) AS n
  FROM events
)
SELECT event AS first_event, count(*) AS people
FROM ranked
WHERE n = 1
GROUP BY first_event
ORDER BY people DESC
```

`QUALIFY` says the same without the CTE:

```sql
SELECT person_id, event AS first_event, timestamp
FROM events
QUALIFY row_number() OVER (PARTITION BY person_id ORDER BY timestamp) = 1
ORDER BY timestamp DESC
LIMIT 100
```

## Sessions

```sql
SELECT
  session_id,
  min(timestamp) AS started_at,
  extract(epoch FROM max(timestamp) - min(timestamp)) AS seconds,
  count(*) FILTER (WHERE event = '$pageview') AS pageviews
FROM events
WHERE session_id IS NOT NULL AND session_id <> ''
GROUP BY session_id
ORDER BY started_at DESC
LIMIT 100
```

## Signed up, then purchased within a week

For the standard conversion number, ask the `funnel` question. This is the
SQL for a model of it: each person's first sign-up and first purchase after.

```sql
WITH signups AS (
  SELECT person_id, min(timestamp) AS signed_up_at
  FROM events
  WHERE event = 'signed_up'
  GROUP BY person_id
),
purchases AS (
  SELECT e.person_id, min(e.timestamp) AS purchased_at
  FROM events AS e
  JOIN signups AS s ON s.person_id = e.person_id
  WHERE e.event = 'purchase' AND e.timestamp >= s.signed_up_at
  GROUP BY e.person_id
)
SELECT
  count(*) AS signed_up,
  count(*) FILTER (WHERE p.purchased_at < s.signed_up_at + INTERVAL '7 days') AS purchased_within_a_week
FROM signups AS s
LEFT JOIN purchases AS p ON p.person_id = s.person_id
```

`signups` is read twice here, so the events are too (§7 of the skill): price
it with `"dry_run": true` over a long window.

## Pipe syntax

The engine also takes SQL's pipe syntax, and a query may start with
`FROM`:

```sql
FROM events
|> WHERE event = '$pageview'
|> AGGREGATE count(*) AS views GROUP BY properties.$browser AS browser
|> ORDER BY views DESC
|> LIMIT 5
```

## Paging

There is no `OFFSET`. Order on a column, and start each page below the last
row's value:

```json POST /v0/sql
{
  "query": "SELECT uuid, event, timestamp FROM events WHERE timestamp < :before ORDER BY timestamp DESC LIMIT 1000",
  "window": { "from": "-1d" },
  "variables": { "before": "2026-10-03T00:00:00Z" }
}
```
