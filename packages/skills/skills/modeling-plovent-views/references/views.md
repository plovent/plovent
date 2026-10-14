# Views, runs and lineage: the API

PostHog's saved queries, under `/v0/warehouse_saved_queries`, PostHog's
names and words. Reads need `warehouse_view:read`; writes
`warehouse_view:write`, and making a view, changing its query or cadence,
materializing or running it need `sql:read` too.

## Views

| Route | Does |
| --- | --- |
| `POST /v0/warehouse_saved_queries` | Makes one, 201. A live view of the name is changed instead, 200 |
| `GET /v0/warehouse_saved_queries` | Lists the live ones, newest first: `search` (in the name), `limit`, `offset`, `include_columns` |
| `GET …/{id}` | Reads one |
| `PATCH …/{id}` | Changes one |
| `DELETE …/{id}` | Deletes one, 204; refused while anything reads it |
| `POST …/{id}/materialize` | Materializes it, `{"sync_frequency"}` (`24hour` unless sent), and starts its first run |
| `POST …/{id}/revert_materialization` | Reads it inline again; its table is dropped an hour later |
| `POST …/{id}/run` | Runs it now, `{"full_refresh": true}` to rebuild; a run already going is joined |
| `POST …/{id}/cancel`, `…/resume` | Cancels its running jobs; resumes it after a suspension |
| `POST …/{id}/ancestors`, `…/descendants` | What it reads, and what reads it, `{"level"}` deep |
| `GET …/{id}/run_history`, `…/logs` | Its five newest runs; its runs' log lines, kept 30 days |
| `POST /v0/warehouse_saved_queries/check_incremental` | Whether a query can be incremental, without running it |

**What a view takes:**

| Field | |
| --- | --- |
| `name` | Lower-case letters, digits and `_`, dot-separated, each part starting with a letter or `_`, at most 128. Not `system` or under it, not starting `__`, not a table's or another view's name |
| `query` | `{"kind": "sql", "query", "window", "timezone"}`: plovent SQL, at most 20,000 characters; `window` required when it reads `events` |
| `description` | At most 4,000 characters |
| `sync_frequency` | The cadence, once materialized |
| `max_bytes` | What one slice of a run may read, at most the deployment's limit |
| `incremental` | Below |

**What it answers:** `id`, `name`, `query`, `description`, `columns`
(`[{name, type}]`), `sync_frequency`, `is_materialized`, `status`,
`last_run_at`, `latest_error`, `latest_history_id`, `suspended`,
`incremental`, `incremental_state`, `created_by`, `created_at`, `updated_at`;
and `max_bytes`, `table` (`generation`, `rows`, `bytes`, `materialized_at`),
`owes_rebuild`, `lineage_issue` and `sync_frequency_bounds`. `status`,
`last_run_at` and `latest_error` are the newest run's, or `Modified` while an
edit is newer than it.

**Refusals you will meet, in PostHog's words:**

- "A table or view with this name already exists. Choose a different name."
- "Invalid query: …", where it does not compile, a table it does not have
  among the reasons.
- "Model contains a cycle", where a view would read itself through others.
- "The query was modified by someone else.", a `PATCH` of `query` without the
  current `latest_history_id` as `edited_history_id` (or `soft_update: true`).
- "Can't rename orders yet. These read from it: …", and 400 `has_dependents`
  for a delete.
- "Variables like :code are not allowed in views".
- `missing_field` at `query.window`, a view reading `events` without one.

## Runs

A run is a workflow over its views in an order where nothing runs before
what it reads, one view at a time. Each view's run is a job: `status`,
`rows_materialized`, `error`, `created_at`, `last_run_at`, and what it was
estimated to read and cost (`scanned_bytes`, `billed_bytes`, `cost_usd`),
and its `trigger` (`manual`, `schedule` or `erasure`).

| Route | Does |
| --- | --- |
| `GET /v0/data_modeling_jobs` | Runs, newest first: `saved_query_id`, `status`, `limit` (10 unless sent), `offset` |
| `GET /v0/data_modeling_jobs/running`, `…/recent`, `…/{id}` | What runs now; each view's newest; one |
| `GET /v0/data_modeling_nodes` | Every view and every table one reads, `view`, `matview` or `table`, with its newest run |
| `GET /v0/data_modeling_nodes/lineage?saved_query_id=…` | A view, what it reads, what reads it, and the edges |
| `POST /v0/data_modeling_nodes/{id}/run` | Runs it and everything `upstream` or `downstream` of it, `{"direction"}` |

- **A full refresh writes a new generation** of the view's table; the view
  reads it, and the one before is dropped an hour later.
- **A refusal ends a run at once**: the engine's, a budget's, a row a column
  cannot hold. Anything else is tried three times.
- **Five failures in a row suspend the view**: "This model has been suspended
  after 5 consecutive failed materializations." A success, an edit, a revert
  or `resume` clears it.
- **One slice writes at most 2 GiB.** Past that a run fails: make the view
  incremental, or narrower.

## Incremental views

For a big view over events: each run reads only the rows whose key is at or
past the last run's watermark, less a lookback, and upserts them on the
unique key, where a materialized view otherwise rebuilds its whole table.

```json
{
  "incremental": {
    "enabled": true,
    "incremental_key": "day",
    "unique_key": ["day", "event"],
    "lookback_seconds": 86400
  }
}
```

- `incremental_key`: the output column whose advancing value marks rows as
  new, `timestamp` or `date_trunc` of it at best: then each run's window
  starts there too, and older files are never read.
- `unique_key`: the output columns that tell rows apart; every grouped column
  when the query groups.
- **The query must allow it**: no `EXCEPT` or `INTERSECT`; no top-level
  `LIMIT`, `OFFSET` or `ORDER BY`; no `HAVING`, window function, `QUALIFY`,
  `ROLLUP`, `CUBE` or `GROUPING SETS`; no pipe syntax; and a window whose
  start does not move: `{"from": "all"}`, a date or an instant, never `-90d`.
- **Check it first**: `POST /v0/warehouse_saved_queries/check_incremental`
  with `query`, `window`, and the keys, answers `eligible`, the candidate
  keys, `blockers` and `warnings`, and runs nothing.

```json POST /v0/warehouse_saved_queries/check_incremental
{
  "query": "SELECT date_trunc('day', timestamp) AS day, event AS event, count(*) AS events FROM events GROUP BY date_trunc('day', timestamp), event",
  "window": { "from": "2026-01-01" },
  "incremental_key": "day",
  "unique_key": ["day", "event"]
}
```

## Cadence

A view's cadence is its own `sync_frequency` or the finest of what reads it,
whichever is finer, never finer than what it reads delivers: `events`,
`persons` and `groups` stream; a synced table delivers at its sync's cadence;
`exchange_rate` daily. Views of one cadence run together, at a time spread
through the period by the project. A node is `behind_schedule` when its rows
are older than twice its cadence.
