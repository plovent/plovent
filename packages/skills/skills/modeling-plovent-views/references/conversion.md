# Conversion

What share of the people who did A went on to do B, and then C, within N
days. Adapted from PostHog's `modeling-conversion-metrics` skill.

## First, the question

To see a funnel, ask the `funnel` question (the `querying-plovent-data`
skill): it is PostHog's definition, every attempt counted, with breakdowns,
exclusions, times to convert and conversion over time. Model a view when the
conversion must be reused: joined to other models, read by an endpoint, or
fed into revenue or activation.

## The model

Four things define a conversion. Pin each down with the user:

- **The steps**, in order: `signed_up`, then `project_created`, then
  `purchase`.
- **The conversion window**: a person counts as converted only when the
  steps fall within N days of their first. No window, no funnel: a sign-up to
  paid funnel might be 30 days, a checkout funnel 30 minutes.
- **The unit**: a person, or an account.
- **The order**: in order with anything between, which these recipes are; a
  strict order, or any order, which the `funnel` question answers.

Report two numbers, and say which is which:

- **Overall conversion**: reached step *k* over entered step 1, the headline.
- **Step to step**: reached step *k* over reached step *k*−1, which shows
  where people drop off.

## A conversion, by the week people entered

Each person enters at their first sign-up in the view's window; each later
step is their first after the step before, within 14 days of entering.

```json POST /v0/warehouse_saved_queries
{
  "name": "signup_conversion",
  "description": "Sign-up to project to purchase within 14 days of signing up, by the week people signed up",
  "query": {
    "kind": "sql",
    "query": "WITH entered AS (SELECT person_id, min(timestamp) AS entered_at FROM events WHERE event = 'signed_up' GROUP BY person_id), created AS (SELECT n.person_id, min(e.timestamp) AS created_at FROM entered AS n JOIN events AS e ON e.person_id = n.person_id WHERE e.event = 'project_created' AND e.timestamp >= n.entered_at AND e.timestamp < n.entered_at + INTERVAL '14 days' GROUP BY n.person_id), purchased AS (SELECT c.person_id, min(e.timestamp) AS purchased_at FROM created AS c JOIN entered AS n ON n.person_id = c.person_id JOIN events AS e ON e.person_id = c.person_id WHERE e.event = 'purchase' AND e.timestamp >= c.created_at AND e.timestamp < n.entered_at + INTERVAL '14 days' GROUP BY c.person_id) SELECT date_trunc('week', n.entered_at) AS week, count(*) AS entered, count(c.person_id) AS created_project, count(p.person_id) AS purchased, CAST(count(c.person_id) AS DOUBLE) / count(*) AS step_1_to_2, CAST(count(p.person_id) AS DOUBLE) / NULLIF(count(c.person_id), 0) AS step_2_to_3, CAST(count(p.person_id) AS DOUBLE) / count(*) AS overall FROM entered AS n LEFT JOIN created AS c ON c.person_id = n.person_id LEFT JOIN purchased AS p ON p.person_id = n.person_id GROUP BY date_trunc('week', n.entered_at)",
    "window": { "from": "-90d" }
  }
}
```

Laid out, the same query reads:

```sql
WITH entered AS (
  SELECT person_id, min(timestamp) AS entered_at
  FROM events
  WHERE event = 'signed_up'
  GROUP BY person_id
),
created AS (
  SELECT n.person_id, min(e.timestamp) AS created_at
  FROM entered AS n
  JOIN events AS e ON e.person_id = n.person_id
  WHERE e.event = 'project_created'
    AND e.timestamp >= n.entered_at
    AND e.timestamp < n.entered_at + INTERVAL '14 days'
  GROUP BY n.person_id
),
purchased AS (
  SELECT c.person_id, min(e.timestamp) AS purchased_at
  FROM created AS c
  JOIN entered AS n ON n.person_id = c.person_id
  JOIN events AS e ON e.person_id = c.person_id
  WHERE e.event = 'purchase'
    AND e.timestamp >= c.created_at
    AND e.timestamp < n.entered_at + INTERVAL '14 days'
  GROUP BY c.person_id
)
SELECT
  date_trunc('week', n.entered_at) AS week,
  count(*) AS entered,
  count(c.person_id) AS created_project,
  count(p.person_id) AS purchased,
  CAST(count(c.person_id) AS DOUBLE) / count(*) AS step_1_to_2,
  CAST(count(p.person_id) AS DOUBLE) / NULLIF(count(c.person_id), 0) AS step_2_to_3,
  CAST(count(p.person_id) AS DOUBLE) / count(*) AS overall
FROM entered AS n
LEFT JOIN created AS c ON c.person_id = n.person_id
LEFT JOIN purchased AS p ON p.person_id = n.person_id
GROUP BY date_trunc('week', n.entered_at)
```

- **It counts each person's first attempt.** The `funnel` question counts
  the furthest any of their attempts reached, so its numbers can be higher:
  say which the user is reading.
- **Entering is the first sign-up in the window**, not ever; a person who
  signed up before it and again inside it enters at the second.
- **It reads the events once for every reference to them**, here four
  times, and `entered` three times over. Price it (`dry_run`) and
  materialize it daily rather than read it inline.
- **The last two weeks are not over yet**: people who entered then may still
  convert. Leave them out of a trend, or say so.

## By a first-touch property

Attribution decides the number: here, each person's channel is the one on
their first sign-up. State which you used.

```json POST /v0/warehouse_saved_queries
{
  "name": "signup_conversion_by_channel",
  "description": "People who signed up, and who purchased within 14 days, by the UTM source of their first sign-up",
  "query": {
    "kind": "sql",
    "query": "WITH firsts AS (SELECT person_id, timestamp AS entered_at, properties.utm_source AS channel, row_number() OVER (PARTITION BY person_id ORDER BY timestamp) AS n FROM events WHERE event = 'signed_up'), purchased AS (SELECT DISTINCT f.person_id FROM firsts AS f JOIN events AS e ON e.person_id = f.person_id WHERE f.n = 1 AND e.event = 'purchase' AND e.timestamp >= f.entered_at AND e.timestamp < f.entered_at + INTERVAL '14 days') SELECT coalesce(f.channel, '(none)') AS channel, count(*) AS entered, count(p.person_id) AS converted, CAST(count(p.person_id) AS DOUBLE) / count(*) AS conversion_rate FROM firsts AS f LEFT JOIN purchased AS p ON p.person_id = f.person_id WHERE f.n = 1 GROUP BY coalesce(f.channel, '(none)')",
    "window": { "from": "-90d" }
  }
}
```

## For accounts

Count an account in place of a person: its key in the group type, such as
`properties.$groups.company`, in place of `person_id`, and leave out events
in no account (`WHERE properties.$groups.company IS NOT NULL`). Any person in
the account doing a step moves the account on.
