# From PostHog's queries

A PostHog query becomes a Plovent question by renaming, for everything Plovent
supports; the rest is refused with an error naming the field. PostHog's MCP
tools send `Assistant*Query` shapes, strict subsets of the full kinds, so the
same mapping covers them.

## Kinds

| PostHog | Plovent |
| --- | --- |
| `TrendsQuery` | `trend` |
| `FunnelsQuery` | `funnel` |
| `RetentionQuery` | `retention` |
| `StickinessQuery`, `LifecycleQuery` | `stickiness`, `lifecycle` |
| `PathsV2Query` (Journeys) | `paths` |
| `PathsQuery` | `paths_v1` |
| `FunnelCorrelationQuery` | `funnel_correlation`, its `funnel` the funnel |
| `WebOverviewQuery`, `WebStatsTableQuery` | `web_overview`, `web_stats` |
| `EventsQuery` | `events` |
| `ActorsQuery` of an `InsightActorsQuery`, `FunnelsActorsQuery`, `StickinessActorsQuery` | `actors` |
| `HogQLQuery` | `POST /v0/sql`; ClickHouse's functions are not translated (the `writing-plovent-sql` skill) |

## Fields

| PostHog | Plovent |
| --- | --- |
| `dateRange.date_from`, `date_to` | `window.from`, `window.to`. A bare date as `to` includes that day, at every interval |
| `properties`, a list or a `PropertyGroupFilter` | `filters`; `{"type": "OR", "values": …}` is `{"any": …}` |
| `series[]`: `event`, `custom_name`, `math`, `math_property`, `properties` | `series[]`: `event`, `label`, `math`, `math_property`, `filters` |
| An `ActionsNode`'s `id` | `action` |
| A total-value `display` (`BoldNumber`, `ActionsPie`, `ActionsTable`, `WorldMap`, …) | `interval: "total"` |
| `breakdownFilter`: `breakdown_type` and `breakdown`, or `breakdowns[]` | `breakdowns` |
| `breakdown_limit`, `breakdown_hide_other_aggregation` | `breakdown_limit`, `breakdown_hide_other` |
| `$$_posthog_breakdown_null_$$`; `$$_posthog_breakdown_other_$$` | `[null]`; `other: true` |
| `trendsFilter.formulaNodes`; `ActionsLineGraphCumulative` | `formulas`; `cumulative: true` |
| `compareFilter`: `compare`, `compare_to` | `compare`, `compare_to` |
| `filterTestAccounts` | `filter_test_accounts` |
| A trend result's `data`, `days`, `count` | `values`, `periods`, and the sum of `values` |
| `funnelWindowInterval`, `funnelWindowIntervalUnit` | `conversion_window` |
| `funnelOrderType` | `order` |
| `exclusions[]`: `funnelFromStep`, `funnelToStep` (0-based) | `exclusions[]`: `from_step`, `to_step` (1-based) |
| `funnelVizType`; `binCount`; `hideIncompleteConversionWindowPeriods` | `view`; `bin_count`; `hide_incomplete_periods` |
| `breakdownAttributionType`, `breakdownAttributionValue` (0-based) | `breakdown_attribution`, `breakdown_attribution_step` (1-based) |
| A step's `order` (0-based), `count`, `average_conversion_time`, `median_conversion_time` | `step` (1-based), `persons`, `average_seconds`, `median_seconds` |
| `retentionType`, `totalIntervals`, `period` (`Day`), `targetEntity`, `returningEntity` | `retention_type`, `total_intervals`, `interval` (`day`), `target`, `returning` |
| A retention result's `values[k].count` | `retained[k]` |
| `EventsQuery`: `after`, `before`, `actionId`, `personId`, `nextCursor` | `window.from`, `window.to`, `action`, `person_id`, `cursor` |
| `refresh`: `blocking`, `force_blocking` | the default; `refresh: true` |
| `is_cached`, `last_refresh`, `resolved_date_range`, `hogql` | `meta.cached`, `meta.computed_at`, `meta.window`, `meta.sql` |
| `event_definitions`, `property_definitions`, `events/values` | `GET /v0/events`, `GET /v0/properties`, `GET /v0/properties/values` |

## Refused

- `samplingFactor`: the engine cannot sample.
- `compareFilter` on retention, lifecycle and paths, which PostHog's do not
  take either.
- Data warehouse nodes in a question: read a synced table with SQL.
- A group filter or breakdown without its `group_type_index`.
- The asynchronous `refresh` modes: an answer takes seconds, so there is
  nothing to poll.
- PostHog's deleted revenue analytics kinds (`RevenueAnalytics*Query`): read
  the revenue views with SQL.

## Numbers that differ on purpose

When a Plovent number differs from PostHog's for the same question, check
these before anything else:

- **A trend's `total`** is the math over the whole window. For `dau`, that is
  the window's unique people; PostHog's `count` adds each period's.
- **"Other"** counts a person once across its values; PostHog adds its
  values' results.
- **`gt`, `lt` compare numbers**, and text operators match literally (`%` and
  `_` are not wildcards).
- **A bare date as `to`** includes that day at every interval; PostHog
  includes it only for intervals longer than an hour.
- **Retention cells past the window's end** are left out, not zero.
- **`unique_session`** ignores events without a session.
- **Filters PostHog reads as matching everything** are refused here.
- **Funnels take at most 20 steps**, where PostHog allows 32.
