# The tables

`GET /v0/schema` (the `sql_schema` tool) answers what this project has: the
virtual tables, its synced tables (`warehouse_tables`), its revenue views
(`revenue_views`) and its views (`views`), each with its columns. Read it
rather than this page when they disagree: it is the deployment's own.

```http
GET /v0/schema
```

Every table keeps to the project, as HogQL's keep to `team_id`.

## `events`

One row per event in the request's `window`.

| Column | Type | Is |
| --- | --- | --- |
| `uuid` | string | The event's id |
| `event` | string | Its name |
| `timestamp` | timestamp | When it happened, in UTC, the clock's skew corrected |
| `distinct_id` | string | As the SDK sent it |
| `person_id` | string | The person the event belongs to now, merges applied |
| `properties` | JSON text | Its properties as sent |
| `person_properties` | JSON text | The person's properties as of the event |
| `session_id`, also `$session_id` | string | |
| `window_id`, also `$window_id` | string | |
| `elements_chain` | string | Autocapture's elements, in PostHog's format |
| `created_at` | timestamp | When plovent received it |
| `person_mode` | string | `full`, `propertyless` or `force_upgrade` |
| `current_url`, `host`, `pathname`, `referrer`, `lib`, `lib_version` | string | `$current_url`, `$host`, `$pathname`, `$referrer`, `$lib`, `$lib_version` |
| `browser`, `os`, `device_type` | string | `$browser`, `$os`, `$device_type` |
| `referring_domain`, `utm_source`, `utm_medium`, `utm_campaign`, `utm_term`, `utm_content` | string | `$referring_domain` and the UTM tags |
| `groups` | JSON text | `$groups`: each group type's key |
| `decision_id` | string | `$plovent_decision_id` |

Ingest keeps those properties in columns of their own. A path into
`properties` reads the column where there is one, so `properties.$browser`
and `browser` are the same value; and `properties` read whole puts them
back.

## `persons`

One row per person as they are now; people merged away or erased are left
out. Join it to `events` on `persons.id = events.person_id`.

| Column | Type |
| --- | --- |
| `id` | string |
| `created_at` | timestamp |
| `properties` | JSON text |
| `is_identified` | boolean |
| `last_seen_at` | timestamp: the hour of their latest event |
| `revenue`, `mrr` | decimal: their revenue and MRR now, in the project's base currency. Read by name: `*` leaves them out |

## `groups`

One row per group as it is now: `type` (the group type's name, such as
`company`), `key`, `properties` and `created_at`; and by name, `revenue` and
`mrr`. An event's key in a type is `properties.$groups.<type>`:

```sql
SELECT g.key AS company, g.properties.name AS name, count(*) AS events
FROM events AS e
JOIN groups AS g ON g.type = 'company' AND g.key = e.properties.$groups.company
GROUP BY g.key, g.properties.name
ORDER BY events DESC
LIMIT 20
```

## Synced tables

Each table a source imported (`/v0/external_data_sources`), by its name
(`stripe_charge`) and by PostHog's dotted name (`stripe.charge`), with its
columns as synced. They hold no events, so no window applies: they are read
whole, and priced whole.

## `exchange_rate` and the revenue views

- `exchange_rate`: `currency`, `date` and `rate`, each currency's units per US
  dollar each day, once the deployment has loaded rates.
- **The revenue views** of each Stripe source and each revenue event, by
  PostHog's names: `stripe.revenue_item_revenue_view`,
  `revenue_analytics.events.purchase.revenue_item_events_revenue_view`, and the
  rest. **`revenue_analytics.all.<kind>_revenue_view`** joins every source's
  rows of a kind: `revenue_item`, `mrr`, `customer`, `subscription`, `charge`
  and `product`. An event's views read the request's `window`, as `events`
  does; the MRR view reads its own.
- `convertCurrency(from, to, amount, date)` is HogQL's, written out over
  `exchange_rate`.

The `modeling-plovent-views` skill covers modeling on them.

## Views

Each of the project's views, by its name: a materialized one read from its
table, priced as a synced table; any other compiled with its own window,
whatever the request's. `"materialized": false` in the request reads every
view's query instead of its table.
