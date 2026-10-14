# Product usage: retention, stickiness, lifecycle

Three lenses on one event: do people come back, how often do they use it,
and is the active base growing well. Adapted from PostHog's
`modeling-product-usage-metrics` skill.

| Lens | Asks | A row is |
| --- | --- | --- |
| Retention | Do people come back? | A cohort and a number of periods later: how many were back |
| Stickiness | How often do they use it? | A number of active periods: how many people had that many |
| Lifecycle | Is the growth healthy? | A period: new, returning, resurrecting and dormant people |

To see one, ask the `retention`, `stickiness` or `lifecycle` question (the
`querying-plovent-data` skill): PostHog's definitions, cached. Model a view
when the numbers must be reused or joined, as activation's lift joins
retention (`activation.md`).

## Rules before you model

1. **Choose the event deliberately.** Retention of `$pageview` and of the
   action that delivers the product's value tell different stories. Model the
   second.
2. **Match the period to the product.** Daily retention looks brutal for a
   product used weekly.
3. **Say what retained means**: back in that period (recurring, these
   recipes), or in it and every one before.
4. **One unit**, person or account, as the other models use.

## A weekly retention matrix

Each person's cohort is their first active week in the view's window; a cell
is how many of a cohort were active that many weeks later.

```json POST /v0/warehouse_saved_queries
{
  "name": "weekly_retention",
  "description": "People active each week after their first active week, by cohort, over the last 12 weeks",
  "query": {
    "kind": "sql",
    "query": "WITH activity AS (SELECT person_id, date_trunc('week', timestamp) AS week FROM events WHERE event = 'project_created' GROUP BY person_id, date_trunc('week', timestamp)), cohorts AS (SELECT person_id, min(week) AS cohort_week FROM activity GROUP BY person_id), sizes AS (SELECT cohort_week, count(*) AS cohort_size FROM cohorts GROUP BY cohort_week) SELECT c.cohort_week AS cohort_week, CAST((extract(epoch FROM a.week) - extract(epoch FROM c.cohort_week)) / 604800 AS BIGINT) AS weeks_later, max(s.cohort_size) AS cohort_size, count(DISTINCT a.person_id) AS retained, CAST(count(DISTINCT a.person_id) AS DOUBLE) / max(s.cohort_size) AS retention_rate FROM cohorts AS c JOIN activity AS a ON a.person_id = c.person_id AND a.week >= c.cohort_week JOIN sizes AS s ON s.cohort_week = c.cohort_week GROUP BY c.cohort_week, a.week",
    "window": { "from": "-12w" }
  }
}
```

The `retention` question's cohorts can be a person's first time ever
(`retention_first_time`); this view's are their first in the window, as a
retention question's are by default. Weeks here start on Monday.

## Stickiness

How many distinct days of the last 30 each person did the action, and how
many people had each count. The high counts are the power users.

```json POST /v0/warehouse_saved_queries
{
  "name": "project_stickiness",
  "description": "People by the number of days of the last 30 they created a project",
  "query": {
    "kind": "sql",
    "query": "WITH per_person AS (SELECT person_id, count(DISTINCT date_trunc('day', timestamp)) AS active_days FROM events WHERE event = 'project_created' GROUP BY person_id) SELECT active_days AS active_days, count(*) AS people FROM per_person GROUP BY active_days",
    "window": { "from": "-30d" }
  }
}
```

## Lifecycle

Each week's active people as new (first active that week), returning (active
the week before too) or resurrecting (back after a gap); and dormant, those
active the week before and not this one.

```json POST /v0/warehouse_saved_queries
{
  "name": "weekly_lifecycle",
  "description": "Each week's new, returning, resurrecting and dormant project creators, over the last 12 weeks",
  "query": {
    "kind": "sql",
    "query": "WITH activity AS (SELECT DISTINCT person_id, date_trunc('week', timestamp) AS week FROM events WHERE event = 'project_created'), classified AS (SELECT person_id, week, min(week) OVER (PARTITION BY person_id) AS first_week, lag(week) OVER (PARTITION BY person_id ORDER BY week) AS previous_week FROM activity), active AS (SELECT week, count(*) FILTER (WHERE week = first_week) AS new, count(*) FILTER (WHERE week <> first_week AND previous_week = week - INTERVAL '7 days') AS returning, count(*) FILTER (WHERE week <> first_week AND previous_week < week - INTERVAL '7 days') AS resurrecting FROM classified GROUP BY week), dormant AS (SELECT a.week + INTERVAL '7 days' AS week, count(*) AS dormant FROM activity AS a LEFT JOIN activity AS b ON b.person_id = a.person_id AND b.week = a.week + INTERVAL '7 days' WHERE b.person_id IS NULL GROUP BY a.week + INTERVAL '7 days') SELECT coalesce(a.week, d.week) AS week, coalesce(a.new, 0) AS new, coalesce(a.returning, 0) AS returning, coalesce(a.resurrecting, 0) AS resurrecting, 0 - coalesce(d.dormant, 0) AS dormant FROM active AS a FULL JOIN dormant AS d ON d.week = a.week",
    "window": { "from": "-12w" }
  }
}
```

- **The window's first week is everyone's first**: people active before it
  show as new there. The `lifecycle` question reads one period before its
  window to avoid that; here, leave the first week out, or widen the window
  by a week.
- **The last dormant row is next week's**, which has not happened yet.
- **Read it as a system**: dormant outpacing returning and resurrecting is a
  leaky bucket that growth hides; a jump in resurrecting is a win-back that
  worked.
