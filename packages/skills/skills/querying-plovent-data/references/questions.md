# The question kinds

Each kind's fields, an example, and the shape of its answer. Every question
also takes the fields of the skill's §3: `window`, `timezone`, `filters`,
`filter_test_accounts`, `person_properties`, `dry_run`, `max_bytes` and
`refresh`. Over MCP, the tool of the kind's name takes the same body without
`kind`.

An action can stand wherever an event does: `{"action": 3}` in place of
`{"event": "…"}`, its id from `GET /v0/actions`. A group type stands in place
of people where a field names one by its index (`math_group_type_index`,
`aggregation_group_type_index`), from `GET /v0/group_types`.

## `trend`

Counts over time. 1 to 10 `series`, each an `event` (or `null` for every
event) with a `math`, its own `filters` and a `label`.

```json POST /v0/query
{
  "kind": "trend",
  "window": { "from": "-30d" },
  "interval": "day",
  "series": [
    { "event": "$pageview", "math": "dau", "label": "Visitors" },
    { "event": "purchase", "math": "sum", "math_property": "price", "label": "Revenue" }
  ],
  "filters": [{ "type": "person", "key": "plan", "operator": "exact", "value": "pro" }],
  "breakdowns": [{ "type": "event", "property": "$browser" }],
  "breakdown_limit": 10
}
```

| Field | | Default |
| --- | --- | --- |
| `series[].math` | What a period's value is (below) | `total` |
| `series[].math_property` | The property `sum`, `avg`, `min`, `max` and the percentiles read, as a number | |
| `series[].math_property_type` | `event_properties`, `person_properties`, or `session_properties` (`$session_duration`, `$pageview_count`, `$is_bounce`, …) | `event_properties` |
| `interval` | `hour`, `day`, `week`, `month`, or `total`: one value for the whole window | `day` |
| `breakdowns` | Up to three: `{"type": "event" or "person" or "session", "property"}`, a group's `{"type": "group", "group_type_index", "property"}`, or SQL, `{"type": "sql", "property": "concat(properties.$os, ' ', properties.$browser)"}`; or cohorts, alone | none |
| `breakdown_limit`, `breakdown_hide_other` | Values kept per series, ranked by total; the rest are one "other" line, unless hidden | 25, `false` |
| `formulas` | Up to 10 of `{"formula": "A / B", "label"}`: arithmetic over the series, `A` the first | none |
| `compare`, `compare_to` | The period before too, or the one `compare_to` names (`-1w`, `-1y`) | none |
| `cumulative` | Each period the running total to it | `false` |
| `smoothing_intervals` | Each period the average of it and the ones before it, this many in all | 1 |
| `days_of_week` | Only events on these days count, Monday 1 to Sunday 7 | every day |

**`math`**, as PostHog defines each:

| `math` | A period's value |
| --- | --- |
| `total` | Events |
| `dau` | Unique people in the period, whatever its length |
| `weekly_active`, `monthly_active` | Unique people active in the 7 or 30 days ending with the period |
| `unique_session` | Unique sessions; events without a session are not one |
| `first_time_for_user` | People whose first-ever event of this name falls in the period, if it passes the filters. Reads all history |
| `first_matching_event_for_user` | People whose first event of this name that passes the filters falls in the period. Reads all history |
| `sum`, `avg`, `min`, `max` | Of `math_property`; values that are not numbers are skipped |
| `median`, `p75`, `p90`, `p95`, `p99` | Of `math_property`, approximately |
| `avg_count_per_actor` … `p99_count_per_actor` | Events per person, averaged or ranked across people |
| `unique_group` | Unique groups of the type `math_group_type_index` names |
| `sql` | `math_sql`, an aggregate in Plovent's SQL, such as `sum(try_cast(properties.price AS DOUBLE))` |

**The answer:** `periods`, each period's start with its offset; and `series`,
one line per series and breakdown value: `series` (its index), `label`,
`math`, `breakdown` (`[value]`, `[null]` for events without the property, or
`null` and `other: true` for "other"), `values` (one per period, empty ones
0) and `total`, the math over the whole window. Formulas' lines are in
`formulas`; the period before's, in `previous`.

A trend that counts one event as a fraction of another:

```json POST /v0/query
{
  "kind": "trend",
  "window": { "from": "-14d" },
  "interval": "total",
  "series": [
    { "event": "$pageview", "math": "dau" },
    { "event": "signed_up", "math": "dau" }
  ],
  "formulas": [{ "formula": "B / A", "label": "Visitors who signed up" }]
}
```

## `funnel`

How many people went through 2 to 20 `steps`, in order, within a conversion
window.

```json POST /v0/query
{
  "kind": "funnel",
  "window": { "from": "-30d" },
  "steps": [
    { "event": "$pageview", "filters": [{ "type": "event", "key": "$pathname", "operator": "exact", "value": "/pricing" }] },
    { "event": "signed_up" },
    { "event": "purchase" }
  ],
  "conversion_window": { "value": 14, "unit": "day" }
}
```

| Field | | Default |
| --- | --- | --- |
| `steps[]` | An `event` or `action`, its `filters` and `label`; or `any`, 2 to 20 events or actions, any of which is the step. `optional: true` lets people go on without it | required |
| `conversion_window` | `value` and `unit`: `second`, `minute`, `hour`, `day`, `week` or `month` (31 days), measured from the first step | 14 days |
| `order` | `ordered`; `strict`, nothing between the steps; `unordered`, in any order | `ordered` |
| `exclusions` | Events that disqualify a person between `from_step` and `to_step` (1-based) | none |
| `view` | `steps`; `time_to_convert`, a histogram of times; or `trends`, conversion by the period people entered in | `steps` |
| `breakdowns`, `breakdown_attribution` | As for trends; which value a person counts under: `first_touch`, `last_touch`, `step` or `all_events` | none, `first_touch` |
| `aggregation_group_type_index` | Groups go through the funnel in place of people | none |

**The definition is PostHog's.** Every step-1 event starts an attempt; an
attempt reaches step *k* when step *k*'s event follows step *k*−1's within the
window; a person counts at every step up to the furthest any attempt reached.
Later steps must fall inside the question's window too.

**The answer:** `steps`, each with `step` (1-based), `event`, `label`,
`persons`, `conversion_rate` (from step 1), `step_conversion_rate` (from the
step before), and `average_seconds` and `median_seconds` from the step before.
Report both rates when the user asks about drop-off: they answer different
questions.

## `retention`

Of the people who did `target` in each period, how many did `returning` in
each period after.

```json POST /v0/query
{
  "kind": "retention",
  "interval": "week",
  "total_intervals": 6,
  "retention_type": "retention_first_time",
  "target": { "event": "signed_up" },
  "returning": { "event": "$pageview" }
}
```

| Field | | Default |
| --- | --- | --- |
| `target`, `returning` | Each an `event` (or `null` for any, or an `action`) and its `filters` | required |
| `retention_type` | `retention_recurring`: a cohort for every period a person did the target; `retention_first_time`: the period of their first target event that passes its filters; `retention_first_ever_occurrence`: the period of their first ever, left out if it fails them | `retention_recurring` |
| `interval`, `total_intervals` | `hour`, `day`, `week` or `month`; columns counting the cohort's own, 1 to 100 | `day`, 8 |
| `cumulative` | Retained at an interval when back at it or any later one | `false` |
| `breakdowns` | One property, or cohorts | none |

The first-time types read all of history. Without a `window`, the question
reads the last `total_intervals` periods, this one included.

**The answer:** `cohorts`, each with `period`, `persons` and `retained`,
where `retained[k]` is the people back at interval *k* and `retained[0]` the
cohort itself. A cohort near the window's end lists only the intervals that
have happened: there is no padding with zeros to read as churn.

## `stickiness`

How many people did an event in exactly 1 of the window's periods, in 2, and
so on.

```json POST /v0/query
{
  "kind": "stickiness",
  "window": { "from": "-30d" },
  "interval": "day",
  "series": [{ "event": "$pageview" }],
  "stickiness_criteria": { "operator": "gte", "value": 2 }
}
```

`stickiness_criteria` says how many times in a period makes a person active
in it (once, unless set); `computed_as: "cumulative"` counts those active in
that many periods or more. The answer is `intervals` (`[1, 2, …]`) and
`series`, each with `values[i]`, the people active in `intervals[i]` periods,
and `total`.

## `lifecycle`

In each period, the people who did an event and were new, returning or
resurrecting, and those who went dormant, counted negative.

```json POST /v0/query
{
  "kind": "lifecycle",
  "window": { "from": "-8w" },
  "interval": "week",
  "series": [{ "event": "$pageview" }]
}
```

One series. The answer is `periods` and `series`, one per status, in the
order new, returning, resurrecting, dormant, each with `values` and `total`.
Read it as a system: dormant growing faster than returning is a leaky bucket.

## `events`

The events themselves, newest first, a page at a time. Needs `event:read`.

```json POST /v0/query
{
  "kind": "events",
  "window": { "from": "-24h" },
  "event": "purchase",
  "columns": ["timestamp", "event", "distinct_id", "properties.price", "person.properties.email"],
  "limit": 100
}
```

`columns` are the `events` table's columns or property paths:
`properties.$browser`, `person.properties.email` (as of the event). `event`
takes one name or up to 50; `person_id` and `distinct_id` narrow it to one
person's or one id's. The answer is `columns`, `rows` and `next_cursor`: ask
again with `cursor` set to it for the next page, `null` on the last. The
window defaults to the last 24 hours.

## `persons`

People as they are now, a page at a time. Needs `person:read`.

```json POST /v0/query
{
  "kind": "persons",
  "filters": [{ "type": "person", "key": "plan", "operator": "exact", "value": "pro" }],
  "limit": 100
}
```

`search` finds text in `email` or `name`, or an exact person id. A `window`
keeps only people with an event in it. Each person has `id`, `properties`,
`created_at`, `is_identified` and `last_seen_at`.

## `actors`

Who is behind one number of another question: the question as it was asked,
and which number.

```json POST /v0/query
{
  "kind": "actors",
  "question": {
    "kind": "funnel",
    "window": { "from": "-30d" },
    "steps": [{ "event": "$pageview" }, { "event": "signed_up" }]
  },
  "step": 2,
  "dropped": true
}
```

| The question | Its number |
| --- | --- |
| `trend` | `series` (0 unless set), `period` (one of the answer's `periods`; none for `total`), `breakdown` or `other` |
| `funnel` | `step`, 1-based; `dropped: true` for those who reached the step before and not it |
| `retention` | `cohort` (one of the answer's periods) and `interval` |
| `stickiness` | `series` and `intervals` |
| `lifecycle` | `period` and `status` |

The answer is `actors`, each a person (`id`, `properties`, `created_at`,
`events`, `last_seen`) or a group, most events first, and `next_cursor`.
Needs `person:read`, or `group:read` where the number counts groups.

## `attribution`

Which visits a goal's conversions are credited to, across sessions: a
purchase on Friday by someone an ad brought on Monday.

```json POST /v0/query
{
  "kind": "attribution",
  "window": { "from": "-30d" },
  "conversion_goal": { "event": "purchase" },
  "breakdown": "utm_campaign",
  "lookback_days": 30,
  "order_by": { "model": "linear", "field": "conversions" }
}
```

| Field | What it does |
| --- | --- |
| `conversion_goal` | Required: an event or an action, with its own `filters` |
| `breakdown` | `channel_type` (unless said), `utm_source`, `utm_medium`, `utm_campaign`, `utm_term`, `utm_content`, `referring_domain`, `entry_pathname`, `link` (a campaign link's key), or `google_organic_landing` (the page a visit from Google's organic results landed on; other visits name nothing and keep their share) |
| `lookback_days` | How long before a conversion a visit can be credited, 1 to 90: the project's unless said, 90 unless set |
| `conversions` | `all` (unless said), or `first` for each person's earliest in the window |
| `value_property` | The conversion's property summed as value: `revenue` unless said, `null` for none |
| `exclude_direct`, `exclude_unattributed` | Leave out direct visits, or visits naming nothing for the breakdown, before credit is shared |
| `order_by` | `model` and `field` (`conversions` or `value`), greatest first |
| `limit`, `offset` | Rows a page, 100 unless said |

`window` is when the conversions happened; visits are read from the lookback
before it too. The answer's `rows` each have `breakdown_value`, `visitors`,
`sessions` (begun in the window), `influenced_conversions`, and for each of `first_touch`, `last_touch`,
`linear`, `time_decay` and `position_based` its `conversions`, `value` and
`conversion_rate`. A model's conversions sum over the rows to
`totals.attributed`; `influenced_conversions` overlap and do not.
`totals.unattributed` had no visit to credit, and `totals.unlinked` were no
one's.

Say which model a figure is from. Report it as credit, never as what a
channel caused: an experiment or a holdout measures that. A visitor counted
without cookies is a new person each day, so their credit reaches back a day
at most.

### Campaign links

A campaign link (the `links` tool lists them, `save_link` makes one) is a
short address that redirects to a page and adds its campaign tags and
`plv_l=<key>`. Tag what a launch shares with one link per place it is
shared, so each place can be told apart. Two figures answer for a link, and
they differ:

- **Clicks:** a `trend` of the event `$link_click`, broken down by the event
  property `$link_key`. Every follow is counted but for bots, previews and
  prefetches, wherever the link leads and whatever the visitor answered
  about consent. A click names no one: never count people by it.
- **Credit:** `attribution` with `"breakdown": "link"`. It credits the
  visits a link sent, so a link to a page the project does not measure (an
  app store, a partner's site) has clicks and no credit.

Your own link leads only to one of the project's hosts or one a person
listed (`links.agent_hosts`): 403 `agent_link_host` otherwise, and the fix
is a person's, never another address that redirects there. A link is never
deleted; archive one you made by mistake.

### Conversions from Google Search

`search_performance` with `"dimension": "page"` and a `conversion_goal`
sets each page's Google organic sessions and the conversions credited to
them (the project's model and lookback) beside its Search Console clicks,
as `row.landing`, over the same Pacific days. The join is by landing page
alone: Google passes no query to the site, so never credit a query with a
conversion, and say the page earned it.

### AI Overviews and AI Mode

`search_performance` with `"scope": "generative_ai"` reads Google's AI
Overviews and AI Mode figures, together as Google reports them, from May
18, 2026: clicks, impressions and CTR by `page` (unless said), `date`,
`country` or `device`. Google gives them no position (every `position` is
null) and no query: never ask one, and never say where a page ranked in an
AI Overview. Their clicks are already among the `overall` figures. A visit
from an AI Overview looks like any other from Google, so no conversion is
credited to it.

### The site audit

`site_audit` answers what Plovent's daily fetch of the project's own pages
found, each page as last fetched in the last 7 days: each finding's
`severity`, `fix` and up to 100 `urls` with a `detail`. Check `status`
first: `no_site_hosts` means the project names no host of its own, which a
person sets (`site_hosts`); `not_run` means no audit has fetched a page yet.
`last_run` says when it ran and how many pages it fetched of those the
sitemaps listed (`audit_pages_per_day` a day, 200 unless set), so a large
site's pages are covered over several days: say so before calling a site
clean. Ask `site_audit_page` with a `url` for one page's record. The audit
reads pages, never visitors, and is no measure of traffic: pair a finding
with `search_performance` for the page before saying it cost clicks.

Where a connected Search Console property covers the site, the same run
asks Google's URL Inspection about up to `inspect_per_day` URLs a day (100
unless set): the pages with the most impressions first, then those with
findings, then the sitemaps' other URLs, none again within 7 days unless
found something new of. Its findings sit among the rest: `not_indexed`
(the `detail` is Google's own reason; quote it), `unknown_to_google`,
`google_canonical_elsewhere` and `rich_result_invalid`. Google's word is
about the page as Google last crawled it (`last_crawl_time` in
`site_audit_page`'s `inspection`), which can be older than the audit's own
fetch. `last_run.inspection` says how many were asked and any property
refused (`problems`, each with what a person must do); `inspected: 0` with
no `inspection` means no property covers the site, so say Google's view is
unknown, not fine. SQL reads the answers as `search_url_inspection`.

Where a Bing Webmaster Tools key reads the site, Bing's own crawl issues
now sit among them too: `bing_crawl_error` (Bingbot got a 4xx, a 5xx, a DNS
failure or a timeout), `bing_robots_blocked` and `bing_malware`, of URLs on
the project's hosts; `bing_issues` counts them. Bing's word is as of its
last weekly read.

Where the project sets `indexnow` (off unless set; `PATCH
/v0/project/settings`), the same run posts the sitemap URLs it found new,
or whose `lastmod` moved, to IndexNow (Bing, Yandex and others; never
Google), the first run with it on posting nothing. `GET /v0/indexnow` says
the key files the site serves, what waits, and the last posts: an
`outcome` of `key_not_valid` (403) means the site isn't serving the key
file yet, so give the person its `key_location` to open, not a verdict on
the pages.

### Bing

`bing_performance` reads Bing Webmaster Tools' figures for one `site` (the
first read unless said; `sites` lists them): clicks, impressions, CTR and
`position` by `query` (unless said), `page` or `date`, over a window
(`-28d` unless said). Check `status` first: `not_connected` means no key is
connected, which a person does; `not_read` means its first read has not
finished. Bing updates these weekly and gives its top queries and pages
alone, so the days end on `last_day` and the totals are less than the
site's whole: say which days, and that they are weekly. `position` is
Bing's own average position of an impression, weighted by impressions;
never add it to Google's. SQL reads `bing_query_stats`, `bing_page_stats`,
`bing_crawl_stats` and `bing_crawl_issues`.

### AI visibility

`ai_visibility` answers whether answer engines cite the site when asked the
project's prompts, over a window (`-28d` unless said), kept to an `engine`
or a `prompt_id` where said. Check `status` first: `no_checks` means no key
is given or no prompt is active (giving a key is a person's, on
Connections), `not_configured` that the deployment runs none.
`citation_rate` is answers citing one of the project's own hosts over
answers given, a failed check in no rate; `brand_rate` the same for the
brand named. `prompts[].latest` says, by engine, whether its latest answer
cited the site (null where it failed); `domains` are the other sites cited
instead, `pages` the site's own cited, beside `ai_sessions` (visits
assistants sent there) and `search_crawls`. Each check is billed to the
owner's own account with the provider, within `ai_visibility_daily_usd` a
day: suggest prompts, never more checks. With MCP, `ai_visibility_prompts`
adds a prompt (as a buyer would ask an assistant) or archives one, within
`ai_visibility_prompts` active at once. SQL reads `ai_visibility_checks`, a
row a check, `citations` and `domains` as JSON text.

### What crawlers got

`crawls` answers what search engines' crawlers were answered by the site's
own `@plovent/worker`, over a window (`-7d` unless said), kept to a `host`
or a `crawler` (as its user agent names it, `Googlebot`) where said. Check
`status` first: `not_configured` means the deployment reads none, and zero
`requests` with `ok` usually means the site's Worker is older than the
release that counts crawls, not that no crawler came. `crawlers[].identity`
is `verified` where Cloudflare verified the bot, else `none`: a user agent
anyone may claim, so say a `none` Googlebot is unverified. `paths` has each
path's `last_status`, `errors` (4xx and 5xx), `redirects` with the latest
`redirect`, `noindex`, `canonical` (`self`, `none`, a path or another host)
and `in_sitemap` (null where the site audit has not run). `non_2xx` counts
redirects and 304s too: speak of `errors` when the question is what broke.
`missing` is pages people navigated to and found missing (404 or 410),
with `referrers`: an `internal` one is a broken link on the site's own
page, to fix there. `findings` (`crawl_error`, `noindex_in_sitemap`,
`broken_link`) are the place to start; quote their titles. Counts are of
requests, never visitors.

## Limits

| | Limit |
| --- | --- |
| Series in a trend | 10 |
| Funnel steps | 20 |
| Filters | 50 in a list, nested 3 deep |
| Breakdown values | 25 unless set, at most 1,000 |
| Cells in an answer | 100,000: periods × series × breakdown values, refused before the question runs |
| Rows in a page | 50,000; 100 unless set |
| A request's body | 64 KB |
