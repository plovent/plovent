# Filters and breakdowns

A question's `filters` are PostHog's property filters, unchanged. A list of
them must all match:

```json
{ "type": "event", "key": "$browser", "operator": "exact", "value": ["Chrome", "Safari"] }
```

`{"any": [ … ]}` matches when one member does and `{"all": [ … ]}` when every
one does. Groups nest three deep, 50 filters to a list. PostHog's
`{"type": "OR", "values": [ … ]}` is `{"any": [ … ]}`.

```json POST /v0/query
{
  "kind": "trend",
  "window": { "from": "-7d" },
  "series": [{ "event": "$pageview" }],
  "filters": [
    { "any": [
      { "type": "event", "key": "$browser", "operator": "exact", "value": "Chrome" },
      { "type": "event", "key": "$pathname", "operator": "starts_with", "value": "/docs" }
    ] },
    { "type": "person", "key": "email", "operator": "not_icontains", "value": "@example.com" }
  ]
}
```

## Types

| `type` | Filters on |
| --- | --- |
| `event` | The event's properties |
| `person` | The person's properties: as of the event, or as of now with `"person_properties": "current"` |
| `session` | A property of the event's session: `$session_duration`, `$channel_type`, `$entry_pathname`, `$is_bounce` and the rest; for trends, funnels and web analytics |
| `group` | A property of the event's group of the type `group_type_index` names, as the group is now |
| `cohort` | The people of a cohort as they are now: `{"type": "cohort", "key": "id", "value": 5}`, `operator` `in` or `not_in` |
| `event_metadata` | The event's own fields: `event`, `timestamp`, `distinct_id`, `person_id`, `person_mode`, `$group_0` to `$group_4` |
| `person_metadata` | `created_at`: when the event's person was first seen |
| `element` | What was clicked: `selector`, `tag_name`, `href` or `text` |
| `behavioral` | Whether the person did an event in a window: `{"type": "behavioral", "value": "performed_event", "key": "signed_up", "time_value": 30, "time_interval": "day"}` |
| `sql` | A boolean expression in plovent's SQL over the event, its `key`: `try_cast(properties.$screen_width AS DOUBLE) > 1200` |

## Operators

| `operator` | Matches when the property… | `value` |
| --- | --- | --- |
| `exact`, `is_not` | Equals, or does not equal, the value or any of a list | Text, a number or a boolean, or a list |
| `icontains`, `not_icontains` | Contains, or does not contain, the text, ignoring case | Text, or a list |
| `starts_with`, `ends_with`, `not_starts_with`, `not_ends_with` | Starts or ends with the text, ignoring case | Text, or a list |
| `regex`, `not_regex` | Matches the RE2 expression; no lookaround or backreferences | Text, or a list |
| `gt`, `gte`, `lt`, `lte` | Is a number above, at least, below or at most the value | A number |
| `between`, `not_between` | Is a number from `min` to `max`, inclusive | `[min, max]` |
| `is_set`, `is_not_set` | Is present and not null, or is not | none |
| `is_date_before`, `is_date_after`, `is_date_exact` | Is a date before, after or at the value | An instant, relative ones included |
| `semver_gt`, `semver_lt`, `semver_tilde`, `semver_caret`, … | Compares as a version `X.Y.Z` | A version |

A filter without an `operator` is `exact`.

**What to expect, as in PostHog:**

- A missing property fails every positive operator and passes every negative
  one (`is_not`, `not_icontains`, `not_regex`, `is_not_set`, …).
- A list is any of its values for a positive operator, none of them for a
  negative one.
- Values compare as text: `13` matches `"13"`, `true` matches `"true"`. An
  empty string counts as set.

**Where plovent differs on purpose:**

- `gt`, `lt` and their kin compare numbers: `"10" > "9"` holds.
- Text operators match literally: `%` and `_` are themselves, never
  wildcards.
- What PostHog would read as matching everything is refused: an empty list,
  an unknown type, an incomplete filter, text for `gt`, a regular expression
  with lookaround. The error's `attr` names the filter.

**Refused as event properties:** `$groups`, `$elements_chain` and
`$elements`. Filter a group with a `group` filter, an event's key in a group
type with `event_metadata`'s `$group_N`, and what was clicked with `element`.

## Breakdowns

Up to three, on a trend or a funnel; one on a retention. Each line is a
combination of their values.

| Breakdown | Is |
| --- | --- |
| `{"type": "event", "property": "$browser"}` | An event property; `person` and `session` likewise |
| `{"type": "group", "group_type_index": 0, "property": "industry"}` | A property of the event's group, as the group is now |
| `{"type": "event_metadata", "property": "distinct_id"}` | One of the event's own fields |
| `{"type": "sql", "property": "concat(properties.$os, ' ', properties.$browser)"}` | An expression in plovent's SQL, as text |
| `{"type": "cohort", "cohorts": [5, "all"]}` | A line per cohort, `all` for everyone; alone, never beside another breakdown |

Each property breakdown may take `normalize_url` (trailing `/`, `?` and `#`
trimmed) and, on a trend, `histogram_bin_count`, the property as a number in
that many bins.

- **The top `breakdown_limit` values** (25 unless set, at most 1,000) are kept
  per series, ranked by total; the rest are one line with `other: true`.
  `breakdown_hide_other: true` leaves it out.
- **`[null]`** is the events without the property; empty strings join it, and
  values are cut at 400 characters, as PostHog's are.
- **"Other" is the math over its values' events together**, so a person under
  two of its values counts once in its `dau`. PostHog adds the values'
  results, counting such a person twice.
- **A breakdown reads its events twice**, to rank and to count: price it first
  (`dry_run`) over a long window.

## Cohorts, groups and actions

- **A cohort** is its people as they are now, whatever `person_properties`
  says. `GET /v0/cohorts` lists them by id.
- **Group analytics:** `GET /v0/group_types` names each type by its index. A
  filter or breakdown on a group names it with `group_type_index`; a trend
  counts groups with `"math": "unique_group"` and `math_group_type_index`; a
  funnel, retention or lifecycle with `aggregation_group_type_index`. An event
  in no group of the type has none of its properties, and is left out where
  groups are counted.
- **An action** is a name for the events any of its steps matches:
  `{"action": 3}` stands wherever an event does, `GET /v0/actions` lists
  them. A series' own `filters` hold on top of the action's.
