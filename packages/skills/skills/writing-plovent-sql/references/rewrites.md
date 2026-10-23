# From HogQL and ClickHouse

Plovent's SQL is DataFusion's, which is close to PostgreSQL's. Some HogQL
habits already work: `count()`, `properties.$browser`, `person.properties.x`.
ClickHouse's own functions do not, and the server does not translate them:
the engine refuses the query, naming the function (`Invalid function
'tostartofday'`), and the API answers 422 `engine_refused`.

## Functions

| HogQL or ClickHouse | Plovent |
| --- | --- |
| `toStartOfHour(t)`, `toStartOfDay(t)`, `toStartOfMonth(t)` | `date_trunc('hour', t)`, `date_trunc('day', t)`, `date_trunc('month', t)` |
| `toStartOfWeek(t)` | `date_trunc('week', t)`: weeks from Monday |
| `toStartOfInterval(t, INTERVAL 15 minute)` | `date_bin(INTERVAL '15 minutes', t, TIMESTAMP '2000-01-01 00:00:00')` |
| `toDate(t)` | `CAST(t AS DATE)` |
| `toTimeZone(t, 'Europe/Berlin')` | `(t AT TIME ZONE 'UTC') AT TIME ZONE 'Europe/Berlin'` |
| `toHour(t)`, `toDayOfWeek(t)` | `extract(hour FROM t)`, `date_part('isodow', t)` (Monday 1 to Sunday 7) |
| `toUnixTimestamp(t)` | `extract(epoch FROM t)` |
| `dateDiff('second', a, b)` | `extract(epoch FROM b - a)` |
| `dateDiff('day', a, b)` | `CAST(b AS DATE) - CAST(a AS DATE)` |
| `formatDateTime(t, '%Y-%m')` | `to_char(t, '%Y-%m')` |
| `now() - INTERVAL 7 DAY` | `now() - INTERVAL '7 days'` |
| `countIf(c)` | `count(*) FILTER (WHERE c)` |
| `sumIf(x, c)`, `avgIf(x, c)` | `sum(x) FILTER (WHERE c)`, `avg(x) FILTER (WHERE c)` |
| `uniq(x)`, `uniqExact(x)` | `count(DISTINCT x)`, or `approx_distinct(x)` |
| `any(x)` | `min(x)` or `max(x)` |
| `argMin(x, t)`, `argMax(x, t)` | `first_value(x ORDER BY t)`, `last_value(x ORDER BY t)` |
| `quantile(0.9)(x)` | `approx_percentile_cont(x, 0.9)`, or exactly `percentile_cont(0.9) WITHIN GROUP (ORDER BY x)` |
| `median(x)` | `median(x)` |
| `if(c, a, b)`, `multiIf(…)` | `CASE WHEN c THEN a ELSE b END` |
| `toString(x)` | `CAST(x AS VARCHAR)` |
| `toFloat64OrNull(s)`, `toInt64OrNull(s)` | `try_cast(s AS DOUBLE)`, `try_cast(s AS BIGINT)` |
| `JSONExtractString(properties, 'plan')` | `properties.plan` |
| `match(s, 'regex')` | `regexp_like(s, 'regex')` |
| `position(s, 'x')` | `strpos(s, 'x')` |
| `splitByChar(',', s)[1]` | `split_part(s, ',', 1)` |
| `groupArray(x)` | `array_agg(x)` |
| `arrayStringConcat(groupArray(x), ',')` | `string_agg(x, ',')` |
| `lagInFrame(x)`, `leadInFrame(x)` | `lag(x)`, `lead(x)`, over a window |

## No equivalent

| HogQL or ClickHouse | Instead |
| --- | --- |
| `windowFunnel(…)` | The `funnel` question kind: PostHog's definition, attempts and conversion window included |
| `retention(…)` | The `retention` question kind |
| `arrayJoin(…)`, `ARRAY JOIN` | Refused, as `UNNEST` is. Aggregate, or ask a question kind |
| The `sessions` table | `events` grouped by `session_id`; or the `web_overview` question for sessions as PostHog counts them |
| `system.*` tables | The API's own routes: `GET /v0/insights`, `GET /v0/cohorts`, `GET /v0/actions`, … |
| `{variables.name}` | `:name` and `variables` |
| `{filters}` | Write the conditions into the query |

## Checked

Each function above that ClickHouse has under another name, in one query
Plovent's engine runs:

```sql
SELECT
  date_trunc('week', timestamp) AS week,
  date_bin(INTERVAL '15 minutes', min(timestamp), TIMESTAMP '2000-01-01 00:00:00') AS first_quarter_hour,
  to_char(min(timestamp), '%Y-%m') AS first_month,
  count(*) FILTER (WHERE event = 'signed_up') AS signups,
  approx_distinct(person_id) AS people_approximately,
  count(DISTINCT person_id) AS people,
  approx_percentile_cont(try_cast(properties.price AS DOUBLE), 0.9) AS p90_price,
  percentile_cont(0.9) WITHIN GROUP (ORDER BY try_cast(properties.price AS DOUBLE)) AS p90_price_exactly,
  first_value(event ORDER BY timestamp) AS first_event,
  last_value(event ORDER BY timestamp) AS last_event,
  count(*) FILTER (WHERE regexp_like(properties.$pathname, '^/docs')) AS docs_views,
  max(extract(epoch FROM timestamp)) - min(extract(epoch FROM timestamp)) AS seconds_spanned
FROM events
GROUP BY week
ORDER BY week
```
