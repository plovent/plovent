# Dimension tables

Short tables of one row per entity, a plan, a country, an account, that the
other models join to slice by. Adapted from PostHog's
`modeling-dimension-tables` skill.

## In three moves

1. **Source it.** From a system of record synced as a data warehouse source
   (`/v0/external_data_sources`), such as the app's database or Stripe's
   products; from people or groups as they are now; or derived from events,
   such as the countries seen.
2. **Shape it.** Name each column cleanly with `AS`, and make it one row per
   key: a key twice multiplies every row of a fact table joined to it,
   silently.
3. **Read it by joining.** Plovent has no saved joins: a model or query joins
   the dimension on its key, `LEFT JOIN plan_dimension AS d ON d.plan = …`.
   The column names are what everything joins on, so keep them stable.

Materialize a dimension on a slow cadence, `7day` or `30day`: it changes
rarely and is read constantly.

**Currency is built in.** `exchange_rate` holds a rate for every currency and
day, and `convertCurrency(from, to, amount, date)` uses it, as HogQL's does.
Do not build a rate table of your own.

## People as they are now

One row per person, their properties now, for joining to events' `person_id`:

```json POST /v0/warehouse_saved_queries
{
  "name": "person_dimension",
  "description": "Each person now: their plan and when they were first seen",
  "query": {
    "kind": "sql",
    "query": "SELECT id AS person_id, properties.plan AS plan, created_at AS first_seen_at, is_identified AS is_identified FROM persons"
  }
}
```

It reads no events, so it keeps no window. Read it beside events:

```json POST /v0/sql
{
  "query": "SELECT d.plan AS plan, count(*) AS purchases FROM events AS e JOIN person_dimension AS d ON d.person_id = e.person_id WHERE e.event = 'purchase' GROUP BY d.plan ORDER BY purchases DESC",
  "window": { "from": "-30d" }
}
```

## Countries seen

Derived from events: one row per country code.

```json POST /v0/warehouse_saved_queries
{
  "name": "country_dimension",
  "description": "Each country events came from in the last 90 days, by its ISO code",
  "query": {
    "kind": "sql",
    "query": "SELECT upper(properties.$geoip_country_code) AS country_code, max(properties.$geoip_country_name) AS country_name, count(*) AS events_seen FROM events WHERE properties.$geoip_country_code IS NOT NULL AND properties.$geoip_country_code <> '' GROUP BY upper(properties.$geoip_country_code)",
    "window": { "from": "-90d" }
  }
}
```

## Accounts

One row per group of a type, as the group is now:

```json POST /v0/warehouse_saved_queries
{
  "name": "company_dimension",
  "description": "Each company now: its name, plan and when it was created",
  "query": {
    "kind": "sql",
    "query": "SELECT key AS company_key, properties.name AS name, properties.plan AS plan, created_at AS created_at FROM groups WHERE type = 'company'"
  }
}
```

An event's company is `properties.$groups.company`: join on it.

## From a synced lookup

A table synced from the app's database may hold a key more than once, a row
per change. Keep each key's newest:

```sql
SELECT plan_id, plan_name, monthly_price
FROM plans
QUALIFY row_number() OVER (PARTITION BY plan_id ORDER BY updated_at DESC) = 1
```

`plans` stands for the synced table's name, which `GET /v0/schema` lists
under `warehouse_tables`.
