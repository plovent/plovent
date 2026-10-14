# Revenue

MRR, ARR, gross revenue and revenue by customer, modeled on the revenue
views. Adapted from PostHog's `modeling-revenue-metrics` skill.

## Where revenue comes from

Two ways, both feeding the same revenue views:

- **A billing source**: a Stripe source synced as a data warehouse source
  (`/v0/external_data_sources`), its revenue analytics on.
- **Revenue events**: events the project sends with an amount, named in its
  settings (`revenue_analytics.events`). Changing the settings needs
  `project:write`; agree it with the user first.

```json PATCH /v0/project/settings
{
  "base_currency": "USD",
  "revenue_analytics": {
    "events": [
      {
        "event": "purchase",
        "revenue_property": "price",
        "currency": { "static": "USD" },
        "currency_aware_decimal": false,
        "subscription_property": "subscription_id"
      }
    ]
  }
}
```

## Model on the views, never the raw tables

Every source has six views, and `revenue_analytics.all` joins each kind of
all of them. They already recognize revenue over its period, convert every
amount to the project's base currency, and keep one schema however the
source changes. Do not derive revenue from raw Stripe tables again.
`GET /v0/schema` lists them as `revenue_views`.

| View | One row per | Use it for |
| --- | --- | --- |
| `revenue_analytics.all.revenue_item_revenue_view` | Invoice line, or revenue event | Gross revenue, recurring revenue over time, revenue by product or customer. Start here |
| `revenue_analytics.all.mrr_revenue_view` | Customer and subscription | MRR now: a snapshot, not a history |
| `revenue_analytics.all.customer_revenue_view` | Customer | Their name, email, country, cohort; the person they are |
| `revenue_analytics.all.subscription_revenue_view` | Subscription | Its plan, status, start and end |
| `revenue_analytics.all.charge_revenue_view` | Charge | Charges as charged; prefer revenue items |
| `revenue_analytics.all.product_revenue_view` | Product | The product's name |

A revenue item's columns: `amount` in the base currency and `currency`, the
base; `original_amount` and `original_currency` as charged; `timestamp`,
`is_recurring`, `customer_id`, `subscription_id`, `product_id`,
`invoice_id`, `coupon`, `source_label`, and `group_0_key` to `group_4_key`,
the accounts it belongs to.

## Gotchas

1. **An event's MRR is empty without `subscription_property`.** Gross revenue
   from events with no MRR is what the settings ask for, not a fault: say so
   rather than fixing it.
2. **`mrr_revenue_view` is now**, not history. For MRR over time, add up each
   month's recurring revenue items, as below, or materialize a snapshot of
   the view on a schedule.
3. **`amount` is already in the base currency.** Use it. `convertCurrency`
   is for another currency: `convertCurrency(original_currency, 'EUR',
   original_amount, timestamp)`.
4. **An event's revenue views read the window of the query that reads
   them**, as `events` does, so a view over them keeps one; the MRR view
   reads its own.
5. **Refunds are never taken off**, as PostHog's views take none: a refunded
   charge counts what it captured, and credit notes and disputes are not
   read. Say so when the user compares a total with their billing system's
   net revenue.
6. **People and accounts.** A Stripe customer is a person through
   `posthog_person_distinct_id` in its metadata; without it, revenue is the
   customer's alone. In SQL, `persons.revenue` and `persons.mrr` are each
   person's now.

## Recipes

### MRR and ARR, a month each

Recurring revenue recognized each month, from the revenue items:

```json POST /v0/warehouse_saved_queries
{
  "name": "monthly_recurring_revenue",
  "description": "Recurring revenue recognized each month, its ARR run rate, and the customers paying it",
  "query": {
    "kind": "sql",
    "query": "SELECT date_trunc('month', timestamp) AS month, sum(amount) AS mrr, sum(amount) * 12 AS arr_run_rate, count(DISTINCT customer_id) AS paying_customers, sum(amount) / NULLIF(count(DISTINCT customer_id), 0) AS revenue_per_customer FROM revenue_analytics.all.revenue_item_revenue_view WHERE is_recurring GROUP BY date_trunc('month', timestamp)",
    "window": { "from": "-12m" }
  }
}
```

### Gross revenue, recurring and one-time

```json POST /v0/warehouse_saved_queries
{
  "name": "monthly_gross_revenue",
  "description": "All revenue recognized each month, split into recurring and one-time",
  "query": {
    "kind": "sql",
    "query": "SELECT date_trunc('month', timestamp) AS month, sum(amount) AS gross_revenue, sum(CASE WHEN is_recurring THEN amount ELSE 0 END) AS recurring_revenue, sum(CASE WHEN is_recurring THEN 0 ELSE amount END) AS one_time_revenue FROM revenue_analytics.all.revenue_item_revenue_view GROUP BY date_trunc('month', timestamp)",
    "window": { "from": "-12m" }
  }
}
```

Materialize both daily: revenue changes a day at a time, and they are read
far more often than that.

### Revenue by customer

Each customer's revenue, with who they are:

```sql
SELECT
  ri.customer_id AS customer_id,
  max(c.name) AS customer_name,
  max(c.country) AS country,
  sum(ri.amount) AS revenue,
  count(DISTINCT ri.subscription_id) AS subscriptions
FROM revenue_analytics.all.revenue_item_revenue_view AS ri
LEFT JOIN revenue_analytics.all.customer_revenue_view AS c ON c.id = ri.customer_id
GROUP BY ri.customer_id
ORDER BY revenue DESC
LIMIT 100
```

### MRR now

```sql
SELECT
  source_label,
  count(DISTINCT customer_id) AS customers,
  sum(mrr) AS mrr
FROM revenue_analytics.all.mrr_revenue_view
GROUP BY source_label
```

## Definitions

- **MRR**: recurring revenue recognized in a month: each invoice line's
  amount spread over the months of its period.
- **ARR**: MRR × 12, a run rate, not a year's revenue.
- **Gross revenue**: recurring and one-time revenue together.
- **Revenue per customer** (ARPA): revenue over the customers who paid it in
  the period.
- **New, expansion, contraction and churned MRR** compare a customer's MRR in
  a month with the month before: from 0, up, down, to 0. Model it over the
  monthly view, a customer's month joined to the one before.
