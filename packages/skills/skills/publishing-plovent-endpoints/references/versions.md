# Versions

Adapted from PostHog's `managing-endpoint-versions` skill.

## How versions behave

| You do | It does |
| --- | --- |
| `PATCH` with a `query` unlike the latest version's | Makes the next version, which takes the one before's description, freshness and budget |
| `PATCH` with the same query, or none | Makes no version: the settings go to the current one |
| `PATCH` with `version` (in the body, or `?version=N`) | Changes that version's description, freshness, budget and `is_active`; never its query |
| `PATCH` with `is_active` and no `version` | Takes the whole endpoint offline, or back: every version at once |
| A run without `version` | Runs the latest version |
| A run with `version` | Runs that one, unless it is inactive |

The current version is always the highest. There is no pointer to move back:
the history only goes forward.

```http
GET /v0/endpoints/weekly_purchases/versions
```

Each version has its `version`, its query, and when it last ran
(`last_executed_at`), which every token's run stamps.

## Changing the query

A change goes live at once for every caller that does not pin a version.
There is no draft: test the new query with `POST /v0/sql` first, never on
the endpoint.

```json PATCH /v0/endpoints/weekly_purchases
{
  "query": {
    "kind": "sql",
    "query": "SELECT date_trunc('week', timestamp) AS week, count(*) AS purchases, count(DISTINCT person_id) AS buyers, sum(try_cast(properties.price AS DOUBLE)) AS revenue FROM events WHERE event = 'purchase' AND properties.$browser = :browser GROUP BY date_trunc('week', timestamp) ORDER BY week",
    "window": { "from": "-12w" },
    "variables": { "browser": { "type": "string", "default": "Chrome" } }
  }
}
```

Then run the new version by its number, and check it answers what callers
expect:

```json POST /v0/endpoints/weekly_purchases/run
{ "version": 2 }
```

**Tell callers to pin a version**, `"version": 2` in each run, and to move
the pin once they have checked a new one. An unpinned caller gets every
change the moment it is made.

## Rolling back

There is no going back to a version: a rollback is a new version with the
old query.

1. `GET /v0/endpoints/{name}/versions`, and find the version whose query was
   right.
2. `GET /v0/endpoints/{name}?version=N` for its `query`.
3. `PATCH` the endpoint with that query: a new version, the old query.
4. Run it, and take the broken version out of service (below).

Faster, where every caller can change: pin them to the good version until
the fix is ready.

## Settings on one version

```json PATCH /v0/endpoints/weekly_purchases
{ "version": 1, "data_freshness_seconds": 86400, "description": "The first version: purchases and buyers" }
```

`query` with `version` is refused: "Cannot change query when targeting a
specific version. Query changes create a new version."

## Retiring a version

```json PATCH /v0/endpoints/weekly_purchases
{ "version": 1, "is_active": false }
```

A run of it is then refused: "Version 1 is inactive and cannot be executed."
Every other version runs as before; `"is_active": true` brings it back.
Before retiring one, read its `last_executed_at` in the versions list, and
ask the user: a caller may still pin it.
