# Calling an endpoint from an app

Adapted from PostHog's `consuming-endpoints-from-client-code` skill.

## The token

A run needs a token holding `endpoint:read`, and nothing more: it is the
project secret API key of PostHog's endpoints. Someone holding `token:write`
issues one for the app:

```json POST /v0/tokens
{ "label": "partner dashboard", "scopes": ["endpoint:read"] }
```

The answer holds the token once; it is never shown again. It is sent as
`Authorization: Bearer <token>`.

- **Never ship it in code that runs on people's devices**: a browser, a
  mobile app. Anyone can read it there. The app's own server holds it and
  calls the endpoint.
- `endpoint:read` also reads the endpoints' definitions, but nothing else of
  the project.
- 401 means the token is missing or not this deployment's; 403
  `missing_scope`, that it lacks `endpoint:read`.

## The request

`POST /v0/endpoints/{name}/run`, or a `GET` with the same fields as
parameters (`variables` and `window` as JSON). The project is the token's.

| Field | |
| --- | --- |
| `variables` | Each variable's value, by name: an SQL endpoint's declared ones, or a question's breakdown properties |
| `window` | The period, `{"from", "to"}`, in place of the query's own |
| `version` | The version to run; the latest unless sent. Pin it |
| `limit`, `offset` | SQL only: rows, 100 unless sent, and rows to skip, together at most 50,000 |
| `refresh` | `true` asks again even when an answer is kept |
| `dry_run`, `max_bytes` | Price the run and read nothing; refuse it above this many bytes |

A question published as an endpoint takes its breakdowns' values as its
variables:

```json POST /v0/endpoints
{
  "name": "visitors_by_browser",
  "description": "Unique visitors a day, by browser",
  "query": {
    "kind": "trend",
    "series": [{ "event": "$pageview", "math": "dau" }],
    "breakdowns": [{ "type": "event", "property": "$browser" }]
  }
}
```

```json POST /v0/endpoints/visitors_by_browser/run
{
  "variables": { "$browser": "Chrome" },
  "window": { "from": "-14d" }
}
```

## The answer

```json
{
  "endpoint": { "name": "visitors_by_browser", "version": 1, "version_created_at": "2026-10-04T12:00:00Z" },
  "execution_id": "…",
  "answer": { "kind": "trend", "results": { "periods": ["…"], "series": ["…"] }, "meta": { "cached": false } }
}
```

- `answer` is what `POST /v0/query` or `POST /v0/sql` would answer: an SQL
  endpoint's `results` are `columns`, `types`, `rows` and `has_more`.
- `endpoint.version` is the version that ran: log it.
- `answer.meta.cached` says the answer came from the cache.
- A failure is the error `/v0/query` or `/v0/sql` would give, with
  `extra.execution_id`: quote it when asking why.

## Errors to handle

| Status, `code` | Means | Do |
| --- | --- | --- |
| 404 `not_found` | No live, active endpoint of that name, or no such version (`extra.current_version`) | Check the name and the pinned version |
| 400 `invalid_value` | A variable it does not know ("Unknown variable(s): …"), a value of the wrong type, an inactive version | Fix the request |
| 422 `over_budget` | The run would read more than the endpoint's `max_bytes` | Narrow the `window` |
| 429 `hourly_budget`, `throttled` | The token's hour is spent, or the engine is busy | Wait for `Retry-After`, then try again |
| 502 `engine_failed` | The engine failed | Try again later |

## A typed client

`GET /v0/endpoints/{name}/openapi.json` (`?version=N`) is the endpoint's
OpenAPI 3.1 document: its run, `run_<name>`, its variables typed from their
declarations, those without a default required. A code generator turns it
into a client:

| Language | Tool | Run |
| --- | --- | --- |
| TypeScript | `@hey-api/openapi-ts` | `openapi-ts -i openapi.json -o ./generated` |
| Python | `openapi-generator-cli` | `openapi-generator-cli generate -i openapi.json -g python -o ./generated` |
| Go | `oapi-codegen` | `oapi-codegen -package=client openapi.json > client.go` |

```http
GET /v0/endpoints/visitors_by_browser/openapi.json
```

Generate it again when a new version changes the variables.
