---
name: "publishing-plovent-endpoints"
description: "Publish a Plovent query as an endpoint: a named, versioned copy of a question or SQL that an app runs at `/v0/endpoints/{name}/run` with its variables and a window, answered from a cache kept as long as the endpoint says. Covers whether to publish at all, names, SQL or a question, variables, freshness and budgets, versions and rollback, the token an app should hold, and reading usage, logs and cost. Read it before creating, changing or wiring up an endpoint (`POST /v0/endpoints`)."
license: "Apache-2.0"
metadata:
  "adapted-from": "PostHog's endpoint skills (MIT): creating-an-endpoint, managing-endpoint-versions and consuming-endpoints-from-client-code, products/endpoints/skills at 019dfc5109"
---

# Publishing Plovent endpoints

An endpoint is a name and a numbered history of versions, each a copy of one
query: a question, or SQL with `:name` variables. An app runs it at
`POST /v0/endpoints/{name}/run`, and the answer is kept for as long as the
endpoint's `data_freshness_seconds` says, so a busy endpoint mostly reads
nothing.

- **Reading and running** endpoints needs `endpoint:read`: over MCP, the
  `endpoints` (one by `name`), `endpoint_run` and `endpoint_usage` tools.
- **Making and changing** them is over HTTP only, with `endpoint:write` and
  what the query itself needs, `query:read` for a question and `sql:read`
  for SQL. The MCP server has no tool that writes an endpoint: make one with
  a token that may, or hand the request to a person who can.

## 1. Should this be an endpoint?

An endpoint is right when **another system** calls for the data, an app, a
partner, a pipeline; when the query is **settled**, not still being
explored; and when it is **reused** with different variables.

It is wrong for a number only the team looks at, which an insight on a
dashboard shows, and for a one-off answer, which `POST /v0/sql` gives. A
heavy query called often is a good endpoint, not a bad one: its cache serves
the repeats.

If it is unclear, ask what will call it and what it expects back.

## 2. The name

A letter, then letters, digits, `-` and `_`, at most 128, unique among the
project's endpoints. **It is the path callers depend on and cannot be
changed**: `name` is refused in a change. Prefer:

- descriptive to generic: `weekly_active_users_by_plan`, not `metrics`;
- snake case, as it reads in code;
- no version in it, as versions are the endpoint's own;
- no "endpoint" in it.

## 3. SQL or a question

- **SQL** (`{"kind": "sql", …}`), when the caller cares about the exact
  columns, or needs variables beyond a breakdown's value. The more flexible
  choice: the default for a new endpoint.
- **A question** (`trend`, `funnel`, `retention`, `stickiness`, `lifecycle`,
  `paths`, `web_overview`, `web_stats`), when publishing a number the team
  already asks. Its variables are its breakdowns' values (§4). From a saved
  insight, send `derived_from_insight`, its short id, without a `query`, and
  its question is copied.

The query is a **copy**: a later change to the insight, or to the SQL you
tested, does not reach the endpoint. Test the SQL with `POST /v0/sql` first
(the `writing-plovent-sql` skill).

## 4. Variables

Whatever should change from call to call is a variable; the rest is fixed in
the query.

**SQL** declares each `:name` placeholder in `variables`, with its type,
`string`, `number`, `boolean`, `date` or `list`, and its default. Every
placeholder must be declared and every declaration used.

```json POST /v0/endpoints
{
  "name": "weekly_purchases",
  "description": "Purchases each week, and the people who made them, for one browser",
  "data_freshness_seconds": 3600,
  "query": {
    "kind": "sql",
    "query": "SELECT date_trunc('week', timestamp) AS week, count(*) AS purchases, count(DISTINCT person_id) AS buyers FROM events WHERE event = 'purchase' AND properties.$browser = :browser GROUP BY date_trunc('week', timestamp) ORDER BY week",
    "window": { "from": "-12w" },
    "variables": { "browser": { "type": "string", "default": "Chrome" } }
  }
}
```

- **Give every variable a default**, so the endpoint can be run and tested
  as it stands. One without is required at every run.
- **A value is always a literal** of its type, never SQL: it is safe to take
  from callers. A `date` takes an ISO date, epoch milliseconds or a relative
  date, `-30d`; a `list` is 1 to 100 strings for the whole of an `IN (…)`.
- **Keep the columns stable.** A variable that changes the answer's shape
  belongs in a second endpoint.
- **A question's variables** are its breakdowns' values: `{"variables":
  {"$browser": "Chrome"}}` filters a trend broken down by `$browser` to
  Chrome. A run without one answers every value.
- **The window is the run's**: a run's `window` replaces the query's own, so
  callers choose the period without a variable for it.

## 5. Freshness and cost

`data_freshness_seconds` is how long a run's answer is kept and served to
every caller with the same variables and window: 900, 1,800, 3,600, 21,600,
43,200, 86,400 or 604,800, a day unless set. Lower is fresher and costs more
reads; higher is cheaper.

| `data_freshness_seconds` | When |
| --- | --- |
| 900 to 1,800 | A screen where staleness shows |
| 3,600 to 43,200 | Most product numbers |
| 86,400 to 604,800 | Reports, and anything over a long window |

Lean high unless the caller needs fresher. An answer from the cache reads
nothing and costs nothing, whichever token asks. A miss is priced as any
question or query: `max_bytes` on the endpoint caps what one run reads, and
each run counts toward the calling token's hourly budget.

## 6. The workflow

1. Confirm it should be an endpoint (§1) and agree the name (§2).
2. Write and test the query with `POST /v0/sql` or `POST /v0/query`.
3. Decide its variables and their defaults (§4), and its freshness (§5).
4. Create it, `POST /v0/endpoints`: 201, at version 1.
5. Run it with the variables a caller will send, and check the answer's
   shape:

```json POST /v0/endpoints/weekly_purchases/run
{
  "variables": { "browser": "Safari" },
  "window": { "from": "-4w" }
}
```

6. Hand over what the caller needs ([references/clients.md](references/clients.md)):
   the path, a token holding only `endpoint:read`, the request and the
   answer.

## 7. Afterwards

- **A change of query makes a new version**; changing the description,
  freshness or budget does not. Callers that pin a `version` are safe from
  the change: [references/versions.md](references/versions.md).
- **What runs cost**: `GET /v0/endpoint_usage` (the `endpoint_usage` tool),
  by hour or day: requests, answers from the cache, errors, bytes and
  dollars, and the slowest times, split by endpoint, version, token or
  status.
- **What failed**: `GET /v0/endpoints/{name}/logs`, the runs that failed or
  were refused, in PostHog's words, kept 7 days.
- **There is no materialization.** The answer cache serves repeated runs;
  `refresh: "direct"` is refused. For a heavy SQL endpoint, read a
  materialized view (the `modeling-plovent-views` skill).
- **Deleting** (`DELETE /v0/endpoints/{name}`) frees the name and cannot be
  undone; `is_active: false` takes it offline instead, and keeps it.

## Files

| File | Read when |
| --- | --- |
| [references/versions.md](references/versions.md) | Changing a published endpoint: versions, pinning, rolling back, retiring a version |
| [references/clients.md](references/clients.md) | Wiring an endpoint into an app: the token, the request, the answer, errors, and a typed client from its OpenAPI document |
