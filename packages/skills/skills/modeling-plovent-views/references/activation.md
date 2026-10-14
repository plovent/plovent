# Activation

The earliest reliable sign that a new user will stay: found from the data,
then modeled as an activated flag and an activation rate. Adapted from
PostHog's `modeling-activation-metrics` skill.

## What activation is

- **Not one event someone named the aha moment.** That is a guess until the
  data supports it. If the user names one, check it before modeling it, and
  say so if it does not predict retention.
- **The early actions that best predict retention**: often a combination
  (created a project and invited a teammate) or a count (ran 3 queries in the
  first week), within N days of a person's first event.
- **Judged on two things at once**: reach, the share of new users who can
  realistically do it; and predictive power, how much better those who do
  are retained than those who do not. Too loose means nothing; too strict and
  almost nobody qualifies.
- **Per product**, and for B2B usually per account: an account activates when
  any of its people does.

## The method

1. **List candidates**: what a new user can do in their first week. Look
   them up (`GET /v0/events`) and agree them with the user: event names are
   data from whoever sent them.
2. **Measure each one's lift**: week-4 retention of those who did it early
   against those who did not (below).
3. **Pick the definition** with the most lift at an acceptable reach. Try
   counts and combinations, not only single actions.
4. **Then model it**: the flag and the rate (below). Record N and the
   criteria: they are the model's parameters.

## Lift: does the candidate predict retention?

First events are a person's first ever, so this reads all of history: a
shorter window would give a long-standing user a new first event, so the
window is `{"from": "all"}`, in SQL as in a question or a view. Only cohorts at least 28 days old count, or the
young ones, with no week 4 yet, would drag retention down.

```json POST /v0/sql
{
  "query": "WITH first_seen AS (SELECT person_id, min(timestamp) AS signed_up_at FROM events GROUP BY person_id), cohort AS (SELECT person_id, signed_up_at FROM first_seen WHERE signed_up_at >= now() - INTERVAL '180 days' AND signed_up_at <= now() - INTERVAL '28 days'), per_person AS (SELECT c.person_id, count(*) FILTER (WHERE e.event = 'project_created' AND e.timestamp < c.signed_up_at + INTERVAL '7 days') >= 3 AS activated, count(*) FILTER (WHERE e.timestamp >= c.signed_up_at + INTERVAL '21 days' AND e.timestamp < c.signed_up_at + INTERVAL '28 days') > 0 AS retained_week_4 FROM cohort AS c JOIN events AS e ON e.person_id = c.person_id GROUP BY c.person_id) SELECT activated, count(*) AS people, avg(CASE WHEN retained_week_4 THEN 1.0 ELSE 0.0 END) AS week_4_retention FROM per_person GROUP BY activated ORDER BY activated",
  "window": { "from": "all" },
  "dry_run": true
}
```

It is priced, not run, as written: reading all of history costs what the
project's age makes it. Read the estimate, then ask again without
`dry_run`. A good candidate's week-4 retention is far higher among those
activated, and stays so from cohort to cohort. Beware actions that only mark
users already engaged, such as visiting settings: prefer ones that deliver
what the product is for.

## The model: activated, and the rate by sign-up week

Here, activated is three projects created within 7 days of a person's first
event. Replace the criteria with the definition the lift chose.

```json POST /v0/warehouse_saved_queries
{
  "name": "activation_by_signup_week",
  "description": "People whose first event fell in each week of the last 180 days, and how many created 3 projects within their first 7 days",
  "query": {
    "kind": "sql",
    "query": "WITH first_seen AS (SELECT person_id, min(timestamp) AS signed_up_at FROM events GROUP BY person_id), cohort AS (SELECT person_id, signed_up_at FROM first_seen WHERE signed_up_at >= now() - INTERVAL '180 days'), early AS (SELECT c.person_id, count(*) FILTER (WHERE e.event = 'project_created' AND e.timestamp < c.signed_up_at + INTERVAL '7 days') AS key_actions_first_week FROM cohort AS c JOIN events AS e ON e.person_id = c.person_id GROUP BY c.person_id) SELECT date_trunc('week', c.signed_up_at) AS signup_week, count(*) AS signups, count(*) FILTER (WHERE ea.key_actions_first_week >= 3) AS activated, CAST(count(*) FILTER (WHERE ea.key_actions_first_week >= 3) AS DOUBLE) / count(*) AS activation_rate FROM cohort AS c LEFT JOIN early AS ea ON ea.person_id = c.person_id GROUP BY date_trunc('week', c.signed_up_at)",
    "window": { "from": "all" }
  }
}
```

- **It reads all of history**, every run. Materialize it, daily, and price
  it first: `max_bytes` on the view caps what a run may read.
- **The newest week is not over**: its people have not had 7 days yet.
- **For accounts**, count `properties.$groups.company` in place of
  `person_id`, and leave out events in no account.
