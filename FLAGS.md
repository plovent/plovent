# Feature flags

**Status: Rules v2 is built, 2026-09-28, and cohorts and group flags,
2026-09-30** (§6 marks what is). It replaced the first slice, built on Rules v1 the same day. This is the first slice of
the decision layer (DESIGN.md §2 and §6, stage v2). PostHog's SDKs already
ask `/flags` on every page.

The aim is that an SDK moved from PostHog to Plovent gets the same
values for the same people: the same rollout buckets and the same variants.
So flags are evaluated as PostHog evaluates Rules v2, from PostHog's own code
and test vectors. Where PostHog has no evaluator yet, this one follows the
contract's written rules, and says so here. Every departure is written down.

## Where Cloudflare Flagship fits

_Decided 2026-11-10: Plovent sits beside Cloudflare, not against it._
On Cloudflare, [Flagship](https://developers.cloudflare.com/flagship/) is the
flag service, and a site that already keeps its flags there keeps them there.
Plovent is the measurement on top: `@plovent/openfeature` records each of
Flagship's evaluations as an exposure (an OpenFeature hook, or a wrapper of
Flagship's Workers binding), and an experiment reads them as an `external`
flag's (API.md §5.18, "Another service's flag"), with the same metrics,
sample-ratio check and verdict as one of Plovent's own.

Plovent's own flags, below, are for what Flagship cannot do: a site whose
PostHog SDKs ask `/flags` already, and a flag that targets what only Plovent
knows (its people's properties, cohorts and groups, a cookieless visitor held
in control), or that the agent loop widens and rolls back on its own (the
ladder, guardrails and agent policy, which drive Plovent's flags alone).

## 1. What this follows

| Source | Version | For |
| --- | --- | --- |
| PostHog's `/flags` service, `rust/feature-flags` in `PostHog/posthog` (MIT; nothing under `ee/` is read) | master `c298eda5`, 2026-09-28 | Evaluation (`flags/evaluate_v2.rs`, `flags/config_v2`), property matching, request parsing, the v2 response |
| PostHog's flag writer, `products/feature_flags/backend/facade` | the same commit | Server-owned ids and seeds (`config_writes.py`), and the checks and error codes of a written config (`config_validation.py`) |
| PostHog's group flags: `hashed_identifier` and `PropertyContext` in `flags/flag_matching.rs`, and group type indexes in ingestion (`addGroupProperties`, `nodejs/src/ingestion/common/steps/event-processing/groups.ts`) | the same commit; ingestion at master, 2026-09-30 | Assigning by a group's key, a group's properties beside the person's, and each group type's index on first sight (§4) |
| PostHog's cohorts: `cohorts/cohort_operations.rs` in the flags service, the definitions builder (`products/feature_flags/backend/local_evaluation.py`), and person merges (`nodejs/src/common/persons/repositories/postgres-person-repository.ts`) | the same commit; the merge code at master, 2026-09-30 | Membership (§4), the feed's `cohorts` map (§5), and a static cohort's people moving with a merge |
| The Rules v2 contract, `contracts/feature_flag_rules_v2` in PostHog's SDK test harness (MIT) | package 2.3.1, harness 1.13.1 (`e32f08b`, 2026-10-01), vendored in `conformance/flag-rules` | The config schema and registry; the hash vectors; the person boolean corpus and the string, number and object corpus; the v3 response and definitions feed schemas, presence matrix and fixtures |
| PostHog's pull requests | #105889 and #105890 merged 2026-09-25; #107732 and #107733 open | The writer and v2 serving; the v3 response, and string values |
| posthog-js | 1.434.2 | What the browser sends |

## 2. Decisions

1. **Rules v2 only.** Flags are PostHog's config version 2, and Rules v1's
   `filters` are refused with a 400 that says so. PostHog is moving to v2:
   - it froze v1 behind a test corpus because "Feature Flag Rules v2 will
     refactor shared evaluation paths" (PostHog#96161);
   - it serves v2 flags from 2026-09-25 and writes them behind two internal
     flags;
   - its writer notes plan a v1-to-v2 converter.

   Decided 2026-09-28: store and accept v2 only; build on/off flags held to
   PostHog's corpus now; build variants, experiments and holdouts from the
   contract's written rules; re-check against PostHog's corpus when it
   publishes one.
2. **More than PostHog serves, less than the contract allows.**
   - PostHog's service evaluates boolean person flags with targeted and
     percentage rules. Here there are also:
     - string, number and object values (open in PostHog#107733, and
       contract 2.3.0, harness 1.13.0, 2026-09-30);
     - experiment rules with holdouts, from the contract alone;
     - flag dependencies: the contract's `flag` property with Rules v1's
       `flag_evaluates_to` meaning;
     - cohorts: the contract's `cohort` property, with the membership
       PostHog's Rules v1 evaluator works out (§4), behavioural ones
       answered from tallies of each person's events kept as they arrive,
       in more of PostHog's kinds than its realtime cohorts take;
     - group flags, from the contract and PostHog's Rules v1 evaluator (§4).
   - Refused when written, with code `unsupported`: a cohort a flag names
     that asks what tallies cannot answer, such as a sequence (§4);
     questions work those out.
3. **Explicit property matching**, PostHog's `property_matching_version: 2`.
   `exact` compares values rather than truthiness, so a filter value of
   `false` does not match `"banana"`.
4. **Remote evaluation first.** The definitions feed that lets server SDKs
   evaluate locally comes after.
5. **Definitions live in one Durable Object per project.**
   - Evaluation reads them through the location's cache, kept for 30
     seconds, so a change reaches every location within 30 seconds.
   - Thirty seconds is how often PostHog's server SDKs poll definitions
     (`THIRTY_SECONDS` in posthog-node 5.52.4).
   - The same object keeps the project's actions (API.md §5.14), which
     questions read and flags do not: a change to one leaves the flags'
     revision, and their cache, alone.
6. **The server owns rule ids and assignment seeds**, as PostHog's writer
   does (§5). A client sends them back and never chooses them.
7. **v3 is the response**, and the default for everything from here on
   (2026-09-29). The `v=2` record is a legacy projection for PostHog's SDKs,
   to be deleted when they ask for v3 (§3).
8. **Scopes are `feature_flag:read` and `feature_flag:write`**,
   `cohort:read` and `cohort:write` for cohorts, and `group:read` for group
   types, and `group:write` to set them: PostHog's names, as API.md §3.2
   has it wherever PostHog has the object.
9. **A static cohort's people are kept on each person's own object**
   (2026-09-30), as PostHog keeps them by person (`cohortpeople`), not by
   distinct id:
   - `/flags` reads the person's object anyway, so a flag naming a static
     cohort costs it no further call, and no call to the project's one
     object;
   - a merge carries them to the survivor, as PostHog moves its rows;
   - erasing the person erases them.

   The project's object records who was added, by person id, to count and
   list them.
10. **Group types get their indexes on first sight** (2026-09-30), as in
    PostHog, whose ingestion gives each type an event's `$groups` names the
    next index, 0 to 4: a group flag names its type by index, and PostHog's
    SDKs send groups by name. The indexes are kept in the project's object.
    Ingestion tells it of each type an isolate has not seen before, off the
    response path, so an event pays nothing for it. They can also be set by
    hand, so a project moved from PostHog keeps PostHog's indexes and its
    group flags line up (§5). Questions name group types by the same indexes
    (API.md §5.2).

## 3. `POST /flags`

Every path here is PostHog's, served under `/posthog/` (API.md §3.1): an SDK
pointed at `https://<host>/posthog` asks `/posthog/flags/`.

**What SDKs send.** posthog-js sends `POST /flags/?v=2`, adding
`only_evaluate_survey_feature_flags=true` when it only wants survey flags. Its
body is JSON:
- `token` and `distinct_id`;
- `person_properties`, `groups` and `group_properties`;
- `timezone`, `flag_keys`, `evaluation_contexts` and `disable_flags`.

The harness holds server SDKs to `?v=2` with `token`, `distinct_id`,
`person_properties`, `groups`, `group_properties`, `geoip_disable` and
`flag_keys_to_evaluate`. They send no `Authorization` header.

**What is accepted.** Taken as PostHog's service takes it, and no further:
- **Body:** JSON, gzipped or not; gzip is recognised by `Content-Encoding`,
  `?compression` or its magic bytes. Also posthog-js's fallback, the body
  base64 in a form field, `data=`.
- **Aliases:** `token` or `api_key`; `flag_keys` or `flag_keys_to_evaluate`;
  `evaluation_contexts` or `evaluation_environments`.
- **`distinct_id`:** a string or a number, and an empty one is allowed. It is
  cut to 200 characters, and it is required unless `disable_flags` is set.
- **Not accepted:** `/decide`, and responses older than `v=2`. No current
  SDK asks for them.

**What is answered: v3.** A request that names no version, or `v=3` or
later, gets the Rules v2 record (PostHog#107732). The envelope is
`flags`, `errorsWhileComputingFlags`, `requestId` and `evaluatedAt`. Each
record is:
- `key`, and one typed `value`;
- `reason{code, condition_index, description}`, with the contract's own
  codes;
- `metadata{id, version, config_version: 2, description, payload,
  has_experiment}`. The deciding rule's `rule_type` and `rule_id` join it,
  with `experiment_id`, `variant_key` and `holdout_id` where the contract's
  presence matrix requires them.

A failed flag's value is null, and `failed` is added. Seeds are never sent.
Whatever of ours reads flags reads v3: Plovent's own browser client
(`@plovent/browser/flags`, and `fetchFlags` for a server rendering the
page) does, and the dashboard and the MCP tool will when they come.

**The legacy v2 projection**, for `v=2` only, is kept because every PostHog
SDK still asks for it: even `@posthog/core` 1.55.2 builds `/flags/?v=2` and
reads `variant ?? enabled`. It goes as soon as they ask for v3. Its record is `key`, `enabled`, `variant`,
`reason{code, condition_index, description}` and `metadata{id, version,
description, payload, has_experiment}`, with `failed` added only when true.
A Rules v2 flag projects into it as PostHog's service projects one
(`get_match_v2`, and PostHog#107733 for strings):
- **The value:** `true` is enabled; a string is enabled, with the string as
  `variant`; `false` and a default left to the caller are off. `payload` is
  always null: values replace payloads.
- **The reason:**

  | Rules v2 reason | v2 `reason.code` | `condition_index` |
  | --- | --- | --- |
  | `targeting_match`, `experiment_split` | `condition_match` | the rule's |
  | `rollout_miss` | `out_of_rollout_bound` | the rule's |
  | `holdout` | `holdout_condition_value` | the rule's |
  | `experiment_paused` | `experiment_paused` | the rule's |
  | `cookieless_control`, `bot_control`, `arm_cut`, `global_holdout` | as they are | the rule's |
  | `no_rule_match` | `no_condition_match` | null |
  | `error` | `flag_evaluation_error`, or `database_unavailable` when the person could not be read; `failed` | null |
  | `dependency_error` | `dependency_error`, `failed` | null |

  PostHog has projected only the first three rows and errors. Rules v1 has
  no word for a paused experiment, a control given unsplit or a dependency
  error, so those are sent as they are.
- **What it loses:** the rule, the experiment, the variant's key and the
  holdout. An experiment run through a PostHog SDK reports an arm by its
  value, so two arms with one value cannot be told apart.

Beyond the records:
- **Remote config is folded in only when asked**, with `config=true`.
  PostHog's service also folds it in when a request sends neither `v` nor
  `config`, for clients older than any served here. posthog-js 1.434 does
  not ask, and reads remote config from `/array/<token>/config`.
- **`requestId`** is the request's `X-Request-Id` when that is a UUID, as in
  PostHog.
- **Only active flags are answered.** An inactive or deleted flag is absent,
  not false.
- **`disable_flags`** answers `flags: {}`.
- **A missing or unknown token** is a 401, as PostHog's service answers.

**Which flags are evaluated:**
- the ones `flag_keys` names, and every flag those depend on;
- only flags whose `evaluation_runtime` is `all` or matches the caller. The
  caller is detected as PostHog does, from `evaluation_runtime`, then the
  User-Agent, then browser-only headers; Plovent's own SDKs' User-Agents
  are read as PostHog's are (`plovent-react-native/…` is a client, as
  `posthog-react-native/…` is);
- only flags sharing a tag with `evaluation_contexts`, when the request names
  any;
- only surveys' targeting flags, whose keys start `survey-targeting-`, when
  posthog-js asks with `only_evaluate_survey_feature_flags`, as PostHog's
  service does.

An empty `v` is no `v`, as PostHog reads it.

**Whom rules assign:** the request's `distinct_id`. As in PostHog, a device
id, hash key overrides and experience continuity do not apply to Rules v2.
Plovent's one exception (API.md §5.46): a request carrying a cookieless
visit sealed when its visitor said yes (`cookieless_carry`) is hashed by the
visit's daily hash, a person's rules only, and held in the control of the
experiments that held the visit out; a cookieless visitor (the sentinel) is
held in the control of a running experiment that holds them out, and of
every running one in a country that reads the rule strictly
(`consent_strict_countries`), the reason `cookieless_control`. A bot, where a browser library's request says for
certain that it is one, is shown every experiment's control, unsplit, the
reason `bot_control`, and decided for by releases as anyone is; a server's
or an app's SDK is never read by its own user agent (API.md §5.46). Whether
a site's pages keep to it, and to Google's other rules for tests (a
variant's canonical, no `noindex`, no permanent redirect, tests removed
once done), is checked by `POST /v0/experiments/{id}/seo_check` and the MCP
server's `check_experiment_seo` (API.md §5.39). A slot experiment's flag
(API.md §5.52) returns objects, the slot's props: its experiment rule names
the slot in its `metadata` (`{"slot": "hero"}`), and every write of its
values, through the flags API too, is checked against the site's deployed
slot catalogue; it evaluates as any experiment does. A variant an agent
proposes (`POST /v0/slots/{key}/proposals`) is gated before it can launch:
its page rendered against the control for accessibility, overflow and
layout shift, its checks kept with the draft, and a variant whose checks
failed never launched.

**Person properties** are the request's `person_properties`, and the person's
stored ones when a flag reads a property the request did not send.
- **Read**, the stored person with the request's properties over them is
  the whole person, so a property missing from it is missing. Not read, the
  request's properties are all there is, and every property a flag reads is
  among them.
- **Unreadable:** each flag that needed the person fails, reason
  `database_unavailable` in v2 and `error` in v3, and the answer says there
  were errors, as in PostHog. What depends on such a flag fails with
  `dependency_error`.
- `distinct_id` is added unless the request sets it.
- `$os` and `$os_name` fill in for each other.
- A missing `$initial_*` property is filled from its current value, as PostHog
  does to cover the lag before ingestion writes it.

**GeoIP.** Unless `geoip_disable` is set, missing `$geoip_*` properties come
from Cloudflare's own location of the request (`request.cf`), where PostHog
uses MaxMind. Like PostHog, this locates the server, not the person, when a
server SDK calls. The region is PostHog's first subdivision,
`$geoip_subdivision_1_code` and `_name` (Cloudflare's `regionCode` and
`region`), since 2026-11-14, as PostHog's flags service fills them
(`rust/common/geoip/src/lib.rs` at e060b5d349); like it, no second
subdivision, latitude or longitude.

**Request properties, `$request.*` [built 2026-11-14].** Plovent's: a rule
may read the request its flags are asked for, as well as the person, for a
page that answers its visitor by where they came from, where they are or
what they use (routers, API.md §5.62). A rule names one as a
person property, `$request.<name>`. Each is the request's alone, worked out
for it and never kept, on the person or anywhere: a rule reads it from the
request's own map, never from the stored person, so it never waits on a
read of them, and one the request lacks is missing (a positive operator
fails, a negative one holds), never unknown. A person with a property of the
same name, `$set` by an event, is not read for it.

| Property | What it is | Where it is learned |
| --- | --- | --- |
| `utm_source`, `utm_medium`, `utm_campaign`, `utm_term`, `utm_content` | the page's UTM tags, as given | the page's URL |
| `click_id_kind` | which ad click id the URL has, never its value: `gclid`, `gbraid`, `wbraid`, `dclid`, `gclsrc`, `msclkid`, `fbclid`, `ttclid`, `li_fat_id`, `twclid`, `rdt_cid`, `sccid`, `epik`, `qclid`, `oppref`, `irclid`, `igshid` or `_kx`, the first in that order | the page's URL |
| `ad_group`, `campaign`, `asset_group`, `ad`, `ad_set` | the ad's own ids from Plovent's tracking suffix: `plv_ag`, `plv_c`, `plv_asg`, `plv_ad` and `plv_as` (Google's `{adgroupid}`, `{campaignid}` and `{assetgroupid}`, Meta's `{{ad.id}}` and `{{adset.id}}`); letters, digits, `_`, `-`, `.` and `:`, up to 128, an unexpanded template none; a visit with any is `paid` | the page's URL |
| `referrer_host` | the referrer's host, lower case | the page's referrer |
| `referrer_class` | `paid`, `search`, `social`, `video`, `shopping`, `ai`, `email`, `referral`, `internal`, `direct` or `other` | the URL and the referrer |
| `path` | the page's path | the page's URL |
| `returning` | whether the visitor was here before | the caller, where it knows |
| `country`, `region` | the visitor's country (ISO 3166-1, upper case) and its first subdivision (`TX`, `IDF`) | Cloudflare's location of the visitor's request |
| `is_eu` | whether that country is one of the EU's 27 | the same |
| `language` | the primary language the browser wants most (`de` of `de-AT,de;q=0.9`) | `Accept-Language` |
| `device` | `mobile`, `tablet`, `desktop`, `console` or `wearable`, as posthog-js names `$device_type` from the user agent; a desktop user agent with `Sec-CH-UA-Mobile: ?1` is `mobile` | `User-Agent` |
| `bot` | whether the request is a bot's, as `bot_control` reads it (above) | the visitor's request |

- **`referrer_class`** is the visit's channel: PostHog's default channel
  type (`posthog/hogql/database/schema/channel_type.py`, the same table and
  rules the questions' channel type runs, `@plovent/query`'s
  `defaultChannelType`, held to the SQL), taken to its family: every paid
  type, Cross Network and Display are `paid`; Organic Search, Social, Video
  and Shopping are `search`, `social`, `video` and `shopping`; AI, Email,
  Referral and Direct are themselves; Push, SMS, Audio, Affiliate and Unknown
  are `other`. Plovent's beyond it: an ad's own click id (all of the above
  but `fbclid`, `igshid`, `irclid` and `_kx`, which shared links, email and
  affiliates carry) makes it `paid`, where PostHog's rules count only
  `gclid` and `gad_source`; and a page reached from its own site, `www.` or
  not, with no tag or click id, is `internal`. A project's own channel rules
  do not apply.
- **Routers** (API.md §5.62) are experiments whose rules are routes on
  these properties alone, evaluated before every other flag: a route that
  decides gives its slot's experiment the visitor's control, unsplit
  (`routed`); its holdout, an experiment holdout every route names, is
  shown the control and counted (`router`); a request tagged by an ad
  landing off the router's target routes decides none (`url_expanded`).
- **Where they come from.** The page's are worked out from `page` in the
  body, `{url, referrer, returning}`, Plovent's, from any caller: it is what
  the caller says of its own page. The visitor's request's (`country`,
  `region`, `is_eu`, `language`, `device`, `bot`) are read only of a browser
  library's own request, as `bot_control`'s are (`askedFromBrowser`, above):
  a server's or an app's SDK's headers and address are its own, never its
  visitor's, so for one only what it sends counts; nor is a site's server
  through the `Site` entrypoint read. A visitor's request their site's
  Worker passes on is placed where the Worker says. `geoip_disable` leaves
  out the country, region and `is_eu`.
- **Sent itself.** Any caller may send any of them in `person_properties`,
  `"$request.utm_campaign": "spring"`, over what was read of its request,
  which is over what its page gives: the way a PostHog SDK on a site's
  server passes its visitor's. They are kept apart from the person's
  properties, so a cohort never reads them.
- **Plovent's browser library** sends `page` with every `/flags` request:
  the URL without its fragment, every query value but a UTM tag's,
  `gad_source`'s and a `plv_` one's sent as `1` (so a click id goes by its
  name, and nothing else of the query leaves the page), and the referrer's
  scheme and host; and `returning` where it knows: true for a visitor it
  read back from the device, its own or posthog-js's, false for a first
  visit's, made in the browser or taken from the page's server (its
  bootstrap), and left out for a cookieless visitor or where nothing is
  kept.
- **A site's own Worker** (`@plovent/worker`) fills them for the flags it
  answers from the local feed, from its page's own request, with
  `requestPropertiesOf` (`@plovent/flags`' `request.ts`), so a rule on
  `$request.utm_campaign` decides on the landing request with no stored
  person. Its page is read as the browser library sends its own, and
  `returning` is said: true where the visitor's identity cookie or headers
  named them, false for a first visit's visitor it made. Where it asks
  `/flags` instead, its request being a server's, it sends the page as
  `page` and what it read of the visitor's own request in
  `person_properties`.
- **Never a cache's key.** No value of one is part of any cache key or
  kept: what a cache may be keyed by is the flags' answer, never what
  decided it.
- **PostHog** has no request namespace. Its flags service fills the
  `$geoip_*` person properties from the request's address for every caller,
  a server SDK's own address included, unless sent or `geoip_disable`d
  (`rust/feature-flags/src/handler/properties.rs` at e060b5d349); and a page
  is targeted by posthog-js's (1.435.6)
  `setAllPersonProfilePropertiesAsPersonPropertiesForFlags`,
  which copies the page's `$current_url`, `$referrer`, UTM tags and click
  ids, their values included, into the person properties posthog-js keeps
  on the device and sends with every `/flags` request after. Those are
  served here as PostHog serves them, as person properties.

## 4. Evaluation

The citations are into `rust/feature-flags/src` at `c298eda5`, and into the
contract.

**The hash**, `sha1_60_v1`: SHA-1 of prefix, identifier and salt, with no
separator. The first 60 bits are divided by 2⁶⁰−1, both in binary64
(`flags/flag_matching_utils.rs`).
- **Rollouts and variants** take the rule's seed and a dot as the prefix,
  with salt `""` for the rollout and `"variant"` for the variant. A flag
  converted from Rules v1 with its key as the seed hashes byte for byte as
  v1 did.
- **Holdouts** take the holdout's seed as it is, with salt `""`. Rules v1's
  holdouts all hash `holdout-`, and that is the seed a converted one keeps.
- **The identifier** is the distinct id's first 200 Unicode scalar values,
  not normalized.
- **An empty identifier is never assigned.** It is outside every rollout,
  100% included, and never reaches a holdout or a variant.
- **A rollout** takes everyone at 100% without hashing. Otherwise a person is
  in when hash ≤ percentage ÷ 100, so 0% takes only a hash of exactly 0.
- **Variants:** the first whose running share exceeds the hash, the shares
  added in binary64 in stored order. When rounding leaves the hash past the
  last boundary, the last variant.

**Rules** are tried in stored order (`flags/evaluate_v2.rs`).
- **A rule applies** when every one of its properties holds. They are
  checked in order, and the first that does not hold, or fails, stops the
  rule. `negation` inverts a conclusive result, once.
- **`targeted_release`** gives its value: `targeting_match`.
- **`percentage_rollout`** gives its value to the people inside its rollout:
  `targeting_match`. Someone outside goes on to the next rule
  (`on_rollout_miss: continue`), or gets the default (`return_default`,
  reason `rollout_miss`).
- **`experiment`**, from the contract's written rules. PostHog has no
  evaluator for these yet; the order is this server's, and is checked
  against PostHog's when it has one:
  1. paused, everyone the rule targets gets the default:
     `experiment_paused`;
  2. a bot gets the control, unsplit: `bot_control`; so does a cookieless
     visitor the experiment holds out, `cookieless_control` (API.md
     §5.46);
  3. an empty identifier misses the rollout, as above;
  4. a member of the holdout gets the default: `holdout`;
  5. someone outside the rollout misses it, as a percentage rule's miss;
  6. one the project's global holdout holds out (API.md §5.55: their
     distinct id's MD5 bucket in the round's salt, never a cookieless
     visitor's daily id) gets the control, unsplit and uncounted, its key
     and the round: `global_holdout`; an experiment shipped before the
     round started holds no one, its winner everyone's (`released`), and
     one shipped in it shows held people its control until the round ends;
  7. everyone else gets a variant's value: `experiment_split`, with the
     variant's key; where the experiment's guardrails cut that variant, the
     control instead, unsplit and uncounted, the control's key and the cut
     variant's: `arm_cut` (API.md §5.45), a running experiment's cut read
     beside its cookieless treatment and an ended one's, until a person
     restores it or a ship replaces the split, from `endedCuts`. No one
     else moves.
- **No rule decides:** the default, `no_rule_match`. A null default leaves
  the value to the SDK caller.

**Errors fail the flag**, where Rules v1 read them as false. Each is raised
only if evaluation reaches it:
- `missing_context`: the person's properties could not be read, or a map
  that may be partial lacks the property;
- `invalid_property`: a number or version comparison with something that is
  not one;
- `invalid_regex`: a pattern that does not compile, even under negation.

**Dependencies:** a `flag` property names another flag's key, with
`flag_evaluates_to`.
- `true` holds for any value but `false` and none, `false` for those, and a
  string for that value.
- Flags are evaluated after what they depend on.
- A flag given its caller's default reads as off, and so does one that is
  inactive or for the other runtime.
- A flag that is gone, in a cycle, or failed gives `dependency_error` to a
  rule that reaches it.

**Cohorts:** a `cohort` property names a cohort by id, with `key: "id"`.
It holds when the person is `in` the cohort, the default, or `not_in` it;
`negation` then inverts it as any property's. A cohort's filters are worked
out as PostHog's flags service works them out
(`cohorts/cohort_operations.rs`):
- **A group** is AND or OR over its conditions and groups, in order, and
  nests 64 deep at most, PostHog's guard. An empty AND holds; an empty OR
  does not.
- **A person condition** is matched as a flag's property is, but a property
  missing, or a comparison that cannot be made, is no match rather than an
  error (`unwrap_or(false)`); `negation` then inverts it.
- **A cohort condition** is another cohort's membership, `in` or `not_in`,
  then negated.
- **A static cohort** is the people added to it, read from the person's
  object in the same call as their properties (§2, decision 9).
- A flag naming a cohort always reads the stored person, whatever the
  request sends: membership reads every property the person has. Without
  them all, or without knowing who is in a static cohort, a flag fails with
  `missing_context`, where PostHog refuses to evaluate the same.
- A cohort missing, or a cycle among cohorts, anywhere a cohort needs gives
  `dependency_error`, whichever condition comes first, as PostHog's
  dependency graph fails it before evaluating anything.
- Each cohort is worked out once a request, however many flags name it.

**Group flags:** a config with `aggregation_group_type_index` assigns groups
of that type, not people, as the contract has it and PostHog's Rules v1
evaluator does.
- **Its group** is the key the request's `groups` names for the type the
  index names: a string, or a number taken as its text
  (`hashed_identifier`). That key is the identifier every hash of the flag
  takes, cut to 200 Unicode scalar values like a distinct id.
- **A request that names no group of the type** gets `missing_group_key`,
  before any rule: no value, so the SDK caller's default, and not a failure.
  An empty key, a key that is neither text nor a number, and an index no
  group type has yet count as none. `v=2` calls it `no_group_type`, off, as
  PostHog's Rules v1 does, and a flag depending on it reads it as off.
- **Person and cohort properties** in a group flag read the person, as a
  person flag's do: the contract's own group config mixes them in, and
  PostHog routes each filter to its own properties (`PropertyContext`).

**Group properties**, in any flag, are PostHog's mixed targeting: a `group`
property reads the group of the type its `group_type_index` names, or of a
group flag's own type when it names none (`group_filter_index`).
- **The group** is the one the request's `groups` names for that type. Its
  properties are the stored group's, from its cell, with those the
  request sends in `group_properties` over them, key by key. The stored
  group is read only when a group property reads a key the request did not
  send, once per group a request; a group never identified has none, and a
  read that fails fails the flags that needed it (`group_unavailable`).
- **A request that names no group of the type** is in none: its properties
  are known to be missing, so a positive operator fails and a negative one
  holds, as PostHog keeps it (`filter_needs_partial_props`). In a person
  flag, that is all it means; only a group flag's own type gives
  `missing_group_key`.
- **An index no group type has yet** fails with `missing_context`, where
  PostHog fails closed: the request may name the group under a type this
  copy of the definitions does not know yet.
- **Naming no type in a person flag**, a group property reads no group, as
  PostHog's would; the writer refuses it, since it can only ever read
  nothing.

**Request properties**, `$request.*` (§3), are matched as a person's are,
from the request's own map: all it has, so one missing is missing, never
`missing_context`, and the stored person is never read for one.

**Operators** (`properties/property_matching.rs`):
- **Missing properties.** A missing property fails every positive operator
  and matches every negative one: `is_not`, and every `not_*`. A filter
  without a value fails.
- **`exact`, `is_not`:** case-insensitive over the values' text; an array of
  filter values is any-of.
- **`icontains`, `starts_with`, `ends_with`,** each with its `not_`: ASCII
  case-insensitive.
- **`regex`, `not_regex`:** unanchored and case-sensitive.
- **`gt`, `gte`, `lt`, `lte`:** compared as numbers, numeric strings
  included.
- **`semver_*`:** a leading `v` is stripped, missing parts are padded to
  three, and leading zeros are dropped. Covers
  eq/neq/gt/gte/lt/lte/tilde/caret/wildcard. A property that is not a
  version fails; a filter that is not one is an error.
- **`is_set`, `is_not_set`:** the key is present, null included.
- **`is_date_before`, `is_date_after`, `is_date_exact`:** epoch seconds or
  date strings, with naive ones read in the project's time zone. Relative
  dates are `-?N[hdwmy]`, and the sign is ignored: `3d` means three days
  ago.

**Known differences.** Each is a gap in a feature, not a different hash:
- **Numbers as text.** A JSON number is compared as its text. PostHog keeps
  `1.0` as written, where JavaScript reads it as `1`.
- **Regular expressions** run on RE2 (re2js, a JavaScript port of it), where
  PostHog runs Rust's `fancy-regex`. RE2 matches in time linear in the text,
  so no pattern can hold `/flags`, whatever it nests: `(a|aa)+$` over 100,000
  characters takes milliseconds.
  - RE2's syntax is the one Rust's `regex` crate shares, which `fancy-regex`
    extends: inline flags anywhere, `(?P<name>…)`, `\A` and `\z` read as
    PostHog's do.
  - What only `fancy-regex` has, lookaround and backreferences, does not
    compile here, so such a flag is refused when written. PostHog runs those
    under a limit on backtracking, and errs past it.
  - `\w`, `\d` and `\s` are ASCII in RE2, and Unicode in Rust's `regex`;
    `\pL` and its kin are Unicode in both.
- **Dates** take ISO 8601 forms. PostHog's last-resort parser also takes
  looser forms.

## 5. Definitions, and managing them

**A flag** is kept in PostHog's field names:
- `id`, an integer per project, which SDKs are sent as `metadata.id`;
- `key`, unique among undeleted flags;
- `name`, `filters`, `active`, `deleted`;
- `version`, which each change increments;
- `evaluation_runtime` and `evaluation_contexts`;
- `created_at`, `updated_at` and `created_by`.

**`filters`** is the contract's config: `version: 2`, `return_type`
(`boolean` or `string`), `default_value`, and up to 100 `rules`.
- **Every rule** has an `id`, a `rule_type`, `targeting.properties` (up to
  100), and optionally a `description` and `metadata` (up to 4 KiB, which
  evaluation ignores).
- **`targeted_release`** has a `value`.
- **`percentage_rollout`** has a `value`, `rollout_percentage`,
  `on_rollout_miss`, `assignment_algorithm` (`sha1_60_v1`), a `seed`, and
  optionally `assign_by: person`.
- **`experiment`** has the same assignment fields, and an `experiment_id`,
  `paused`, 2 to 20 `variants` of `{key, weight, value}`, and optionally a
  `holdout` of `{id, seed, exclusion_percentage}`.
  - The weights add up to exactly 100, in hundredths.
  - `experiment_id` is the writer's own integer, by which an `experiment`
    question names the rule (API.md §5.18). A saved experiment's flag's
    rule, a web one's among them, has the experiment's id, and the
    experiment names the rule by its server `id` (API.md §5.39, §5.21);
    while one runs, none of the flag's variants can go, nor the flag, as
    PostHog refuses both.
  - `paused` is how a saved experiment is paused: the people the rule
    targets get the flag's default, where PostHog turns the whole flag off.
- **Values** are of the return type (contract 2.3.0):
  - a boolean;
  - a non-empty string, and, written, not `$false`, which events store for
    a flag that is off (PostHog#107733's writer);
  - a number within ±(2^53 − 1), zero, negatives, decimals and exponents
    included;
  - an object, not an array, nested 20 levels deep at most, its numbers in
    the same range at any depth.

  The return type cannot change once the flag is made. v3 carries the value
  as it is; `v=2` gives a number or an object as on, with no variant and the
  value as JSON in `metadata.payload`, as the contract's legacy rendering
  has it, so PostHog's SDKs read it through their payload accessors. Zero
  and the empty object are values, so they are on, and read as on by a flag
  that depends on them.
- **Percentages** are 0 to 100, with at most two decimal places.

**Ids and seeds** are the server's, as in PostHog's writer
(`resolve_identity`):
- A rule sent without an `id` is new, and gets one. A rule may send back an
  id its flag has, and nothing else.
- A rule keeps its seed while it keeps its id and its type. A new rule, or
  one whose type changes, gets a new seed, which starts its assignment
  afresh.
- A seed may be sent back, never changed: resetting an assignment is its own
  operation, and not built.
- **A holdout's seed** is shared by every rule in the project with that
  holdout's id, so each holds out the same people. This is this server's
  choice; PostHog keeps holdouts as objects of their own, as API.md §5.39
  does too: a holdout's share is written to every rule naming it, and a
  deleted one is taken out of them.
- `assignment_algorithm` is filled in when it is left out: it has one value.

**Checked when written**, with every problem listed, codes as PostHog's
writer gives them. The API sends the first as the error, and all of them in
`extra.problems` when there are more.
- the contract's shape and semantic constraints;
- a regular expression RE2 compiles (§4);
- each dependency is a flag here, and none leads back to this one;
- each cohort a property names is here;
- `return_type` cannot change once the flag is made;
- a request property (§3) is one there is, a person property's, compared as
  text (no number, version or date operator) or, `returning`, `is_eu` and
  `bot`, by `exact`, `is_not`, `is_set` or `is_not_set` alone; `exact` and
  `is_not` with values it can have: one of its few for `click_id_kind`,
  `referrer_class` and `device`, two letters for `country`, true or false.
  A cohort's person condition cannot name one: a cohort is of people.

A flag made without `filters` is off for everyone.

**The endpoints:**

| Method and path | Scope | What it does |
| --- | --- | --- |
| `GET /v0/flags` | `feature_flag:read` | Every flag not deleted |
| `POST /v0/flags` | `feature_flag:write` | Makes a flag |
| `GET /v0/flags/{key}` | `feature_flag:read` | One flag |
| `PATCH /v0/flags/{key}` | `feature_flag:write` | Changes it, and increments its version; `expected_version`, where sent, must be the one kept (409), and `agent_access` opens a person's flag to agents for its rollout |
| `DELETE /v0/flags/{key}` | `feature_flag:write` | Deletes it, which frees its key; refused while others depend on it |
| `POST /v0/flags/{key}/rollout`, `/enable`, `/disable` | `feature_flag:write` | One rule's rollout, or the flag on or off, and nothing else of it, each taking the version read: what agents write by, held to the project's agent policy where the credential is limited (API.md §3.2: the `agent` template, and any credential without full access), past which its write becomes a change request someone with full access or the approver role decides, never whoever asked, where the project has approvals on; a `dry_run` says whom it would reach (API.md §5.45) |
| `GET /v0/flags/{key}/blast_radius`; `POST /v0/blast_radius` | `feature_flag:read`; the second `query:read` too | Whom it reaches now, rule by rule, and whom a condition would: PostHog's user blast radius, counted over the persons table, up to about five minutes behind (API.md §5.45) |
| `GET /v0/flags/{key}/activity` | `activity_log:read` | Every change to it, who made it, and the flag before and after (API.md §5.45) |
| `GET`, `POST /v0/flags/{key}/guardrails` | `feature_flag:read`; `feature_flag:write` to set | What guards its widening — exceptions per exposed one, its rollout against those it misses, alerts named for it — and its watch: a breach returns each rule's rollout to where it was before the widening began, or turns it off, recorded as `system` (API.md §5.45) |

Remote config's `hasFeatureFlags` turns true once the project has an active
flag, so SDKs stop skipping `/flags`.

**A survey's own flags** — its targeting flag, the internal flag that
leaves out whoever answered or dismissed it, and its sampling flag — are
written with the survey and turned on or off with it (API.md §5.19). As
PostHog's are, they are left out of `GET /v0/flags` and of the definitions
servers evaluate locally, and `only_evaluate_survey_feature_flags=true`
asks `/flags` for them alone: every key starting `survey-targeting-`.

**An early access feature's flag** answers whoever opted in or out first
(API.md §5.20): two rules, marked `metadata.feature_enrollment`, on
`$feature_enrollment/<flag key>`, true for `true` and false for any other
value it holds, written and taken out as the feature's stage moves. PostHog
keeps this as a Rules v1 field, `feature_enrollment`, checked before every
condition; Rules v2 has none. While a feature gates it, its flag cannot be
deleted or made a group flag.

**A saved experiment's flag** (API.md §5.39), a web one's among them
(§5.21), is made with it, off, one experiment rule for everyone whose
variants are the experiment's; or it is a flag of the project's, whose
experiment rule the experiment adopts as it is. Launching the experiment
turns the flag on and the rule unpaused, and keeps the rule's split as the
experiment's; pausing it pauses the rule; shipping a variant gives it the
whole split. Each is written in the one transaction that writes the
experiment. While the experiment runs, the flags API cannot take a variant
out of its rule or delete the flag, as PostHog's refuses both; no survey or
early access feature can take it.

**Group types** are kept in the same object, by index, 0 to 4: each type
ingestion sees takes the lowest index free (§2, decision 10). `GET
/v0/group_types` lists them (scope `group:read`, PostHog's), and the `v=2`
feed carries them as `group_type_mapping`. A group flag may name an index no
type has yet: until one does, it gives `missing_group_key`.

`PUT /v0/group_types` (scope `group:write`) sets them by hand, all at once,
as a project moved from PostHog has them, gaps and all. PostHog has no such
call: its indexes are only ever given on first sight.
- Every type events have named keeps an index, perhaps another: the
  isolates that sent it will not send it again.
- An index a type holds cannot pass to another while a flag names it, as
  its group type or a group property's: that would change what the flag
  targets without a change to the flag (409). An index no type holds may be
  given one whatever names it, which is how a flag moved first finds its
  type.

**A cohort** is kept in PostHog's field names, in the same object as the
flags, with ids of its own sequence:
- `id`, `name`, `description`, `is_static`, `deleted`;
- `filters`, a dynamic cohort's: `{"properties": group}`, a group being
  `{"type": "AND" | "OR", "values": [...]}` of groups, `person` conditions
  (`key`, `operator`, `value`, `negation`) and `cohort` conditions (`key:
  "id"`, `value`, `operator` `in` or `not_in`, `negation`);
- `count`, a static cohort's people as added; null for a dynamic one, whose
  people are whoever matches when a flag asks;
- `version`, which each change increments;
- `created_at`, `updated_at` and `created_by`;
- `realtime`, for one that asks what people did while a flag names it:
  whether its tallies are `ready`, and `since` when events are counted as
  they arrive (below); null otherwise. The API's alone.

**Behavioural conditions** (`type: "behavioral"`) ask what the person did,
in PostHog's kinds and fields (`posthog/hogql_queries/hogql_cohort_query.py`):
- `performed_event`, and `performed_event_multiple` with a count (`operator`
  `gt`, `gte`, `lt`, `lte` or `exact`, and `operator_value`);
- `performed_event_first_time`: their first such event ever;
- `performed_event_sequence`: then `seq_event` within `seq_time_value`
  `seq_time_interval`s;
- `performed_event_regularly`: `operator` `operator_value` times a period of
  `time_value` `time_interval`s, in `min_periods` of the last
  `total_periods`;
- `stopped_performing_event`, and `restarted_performing_event`: split at the
  last `seq_time_value` `seq_time_interval`s.

Their window is `time_value` `time_interval`s back from now, or from
`explicit_datetime` (to `explicit_datetime_to`), with the intervals `hour`
to `year`: PostHog also takes `minute`, which its dates read as a month.
`event_filters` narrow the events counted, where PostHog applies them:
`performed_event`, `performed_event_multiple`, `performed_event_first_time`
and `stopped_performing_event`.

**An action** may stand for the event, as PostHog's: `"event_type":
"actions"` with the action's id as `key`, and for a sequence's next one,
`seq_event_type` and `seq_event` (API.md §5.14). Its events are any that
any of its steps matches, its `event_filters` on top. The action is read as
it is wherever the cohort is read, so a change to it reaches its cohorts'
questions at once and their flags' tallies as they are made again; a
cohort cannot be made naming an action that is not there, and an action
cannot be deleted while a cohort names it. An action whose step filters by a
group's property is not read in a cohort yet: a question filtering by the
cohort answers `not_implemented`, and a flag does not tally it.

Questions work them out from the events table as they run (API.md §5.2).

**In flags, they are answered from tallies** of the person's events, which
the person's own object keeps, and `/flags` reads in the one read that
brings their properties (`behaviour.ts`). PostHog's flags service reads such
cohorts where a separate pipeline has worked their people out ahead
("realtime cohorts", `docs/internal/realtime-cohorts`); here each person's
answer is worked out when a flag asks. A tally counts one event, narrowed
by the condition's event filters:
- a *trail* keeps the latest such event and, where a condition needs them,
  the earliest ever and the count on each day of the project's zone, for
  400 days;
- a *span* counts them between two fixed instants: a window of
  `explicit_datetime` dates.

Conditions that ask the same of the same events share one. A tally of an
action's events matches each event as it arrives against the action's
steps by the patterns its SQL runs (`match.ts`), as PostHog's
`action_to_expr` reads an action, in its queries and compiled to bytecode
for its CDP filters. A step reading a person property, a cohort or a date
is not counted for flags (questions read it).
Each is answered as the question's SQL answers it, its windows resolved by
the same code on the same clock, and held to it through DuckDB:
- `performed_event`: the latest is in the window, or the span has one;
- `performed_event_multiple`: the window's days counted, or the span's
  count, then compared; none is never a match, as in the SQL, whose groups
  hold only people with one;
- `performed_event_first_time`: the earliest ever is in the window;
- `stopped_performing_event`: the latest is in the window, before its
  recent end;
- `restarted_performing_event`: the latest is in the recent end, the
  earliest before it, and no day between them has one;
- `performed_event_regularly`: each period's days counted.

No flag may name a cohort that asks, directly or through another cohort:
- `performed_event_sequence`, which needs the time of every event;
- a count by the hour: `performed_event_multiple`,
  `restarted_performing_event` or `performed_event_regularly` in `hour`s;
- a window reaching back more than 400 days;
- a window from a relative `explicit_datetime` with an end, or to a
  relative `explicit_datetime_to`;
- event filters comparing dates, or reading a property kept in a column
  that holds no one value.

PostHog's realtime cohorts take `performed_event` and
`performed_event_multiple`, the second over whole days, and a flag in
PostHog cannot name one until it is ready.

**Each event is counted once:**
- The project's object keeps a tally while a flag needs one, from an
  *incarnation* a minute after the write that made it, when every copy of
  the definitions ingest reads has it (§2, decision 4).
- Each stored event with a person, ingested from then on, is counted as it
  arrives, off the response path, on the person's object.
- Those ingested before are counted from the events table, a page of
  people at a time, by the project's object's alarm, fifteen minutes after
  the incarnation, once they have all landed there (the rollup's wait);
  each person the persons table has held, through their merges, since a
  visitor who never became one has no object.
- Until that is done the tally is not ready, and a flag that needs it fails
  with `missing_context`: `realtime` on the cohort says when it is, and
  `/flags` follows within the 30 seconds a copy of the definitions is kept.
  Each of a cohort's tallies is ready on its own, so for those seconds one
  flag can answer while another on the same events still fails.
- A merge joins two people's tallies; erasure takes them with the rest.

**Every day, each tally is made again**, to count what its incarnation
missed:
- A new incarnation begins a minute on, counted live beside the one
  answering, which answers still.
- Its seed reads every event again, fifteen minutes after, as the tables now
  put them on people. So it counts:
  - an event whose count never reached its person's object, a fold that
    failed twice;
  - a visitor's events from before they became a person: until then no
    object counted them, and the table put them on no one.
- Once it is ready it answers in the old one's place, and the old one goes.
  A person's object keeps the two newest incarnations of each tally.
- It costs a tally's seed each day: every page of its events read again,
  and a call to each person who has any. `TALLY_RENEW_HOURS` sets how often,
  24 unless set, and 0 turns it off. At 750 people an alarm, a tally of a
  hundred thousand people takes over an hour.
- PostHog's realtime cohorts lose such state until a backfill, which only a
  change to the cohort brings.

**An event is counted by when it is dated, whenever it arrives**, as
PostHog counts it:
- One dated after it arrived (ingest keeps a time up to 23 hours ahead)
  waits on the person's object, and counts once its time comes, as a
  window ending at now takes it. A window between two dates takes it at
  once, as a question's does.
- The earliest, which a first time and a restart read, is taken over every
  event, as the question takes it.

**A zone change costs no flag an answer.** Flags answer in the zone their
tallies count days in. When the project's zone changes, the tallies that
count days are begun in the new zone beside the old, and flags answer in
the old until every one is ready, a quarter of an hour on; then in the
new, and the old zone's go. `realtime` says how far flags can answer in the
zone they answer in.

**Where a tally and the question can differ:**
- For up to a day, and until its seed is done: an event whose count reached
  no object, and a visitor's events from before they became a person, as
  above.
- For five to ten minutes, an event that arrived more than an hour after a
  window closed. A flag counts it as it arrives, as PostHog does. A question
  reads it once the late index has read it (API.md §3.8), and until then
  only what arrived within its lag. Windows that close before now are a
  period of `performed_event_regularly`, and one between two dates.
- For the quarter of an hour a zone change takes, as above: flags answer in
  the old zone, questions in the new.

**Checked when written:**
- a dynamic cohort has filters, and a static one has none; neither can
  become the other;
- the filters' shape, operators and values, as a flag property's, with RE2
  for patterns; PostHog's legacy `"property"` group type is not taken;
- a behavioural condition has the fields its kind needs, its dates in a
  form a question takes and its event filters ones it can run;
- each cohort a condition names is here, and none leads back to this one;
- a cohort cannot be deleted while a flag or another cohort names it, nor
  come to ask what tallies cannot answer while a flag names it (409); nor
  can an action a cohort names be deleted, or changed to ask what tallies
  cannot answer while a flag names the cohort.

**A static cohort's people** are added and taken out by person id, or by any
distinct id of theirs, up to 100 a call: each costs its person's object a
call, and a Worker's calls are counted.
- Each is changed on whoever they are now: one merged away is changed on
  the survivor.
- What names nobody comes back in `not_found`, as PostHog skips the ids it
  cannot find.
- The list and `count` are as added: a merge after adding can leave the id
  someone had then. Taking someone out by that id takes out both.
- Deleting a cohort drops its list. The people's objects keep its id, which
  nothing can name again.

| Method and path | Scope | What it does |
| --- | --- | --- |
| `GET /v0/cohorts` | `cohort:read` | Every cohort not deleted |
| `POST /v0/cohorts` | `cohort:write` | Makes a cohort, dynamic or static |
| `GET /v0/cohorts/{id}` | `cohort:read` | One cohort |
| `PATCH /v0/cohorts/{id}` | `cohort:write` | Changes its name, description or filters; a limited credential's change to the filters of one a running flag reads becomes a change request, or is refused (API.md §5.45) |
| `DELETE /v0/cohorts/{id}` | `cohort:write` | Deletes it; refused while a flag or cohort names it |
| `GET /v0/cohorts/{id}/persons` | `cohort:read` | A static cohort's people, by person id, a page at a time |
| `POST /v0/cohorts/{id}/persons` | `cohort:write` | Adds people to a static cohort; by a limited credential, only where no running flag reads it (API.md §5.45) |
| `POST /v0/cohorts/{id}/persons/remove` | `cohort:write` | Takes them out, likewise |

Each change to a cohort is kept in the activity record (API.md §5.45), its
people added and taken out among them, with whom the running flags reading
it reach: more, fewer or none.

**Definitions for local evaluation**, `GET /posthog/flags/definitions`, asked as
PostHog's server SDKs ask it: the project's token as `?token=`, and a token of
the API's with `feature_flag:read` as the bearer, where PostHog takes a
personal API key.
- **`v=2` gets the contract's feed** (`definitions_v2.schema.json`): every
  flag not deleted, inactive ones too, each with its whole config, seeds
  included, since a local evaluator cannot assign without them. PostHog's
  notes call it the "future definitions route"; no SDK asks for it yet.
  - Its `cohorts` is PostHog's map: each dynamic cohort the flags name,
    directly or through another cohort, by id, as its group of conditions.
  - A static cohort is left out, as PostHog leaves it out: an SDK cannot
    know who was added, so it asks `/flags`.
- **No version gets PostHog's feed as every current SDK reads it**, which
  holds Rules v1 flags only: PostHog leaves out every other flag and whatever
  depends on one (PostHog#104948). Here that is an empty feed, so each SDK
  asks `/flags` for every flag. That ends the loop a 404 sets off in
  posthog-node, which asks again on every flag. A Rules v2 flag in this feed
  would be read wrongly: posthog-node reads a config without `groups` as
  false.
- An ETag spares a poll that finds nothing new, with a 304, as in PostHog. A
  token for another project is a 403, which posthog-node stops on.
- Every feed in the tests is held to the contract's feed, entry and config
  schemas, and those to its 32 definitions fixtures first.

**The local flags feed**, `GET /v0/flags/local`, is Plovent's own beside it
(API.md §5.46): the flags as `/flags` evaluates them, for a site's own server
(`@plovent/worker`) to decide its pages' flags with `/flags`' own code
(`answerLocally`, `answerFrom`), never asking per page. Held to `/flags` by
a test over random flags, rollouts, experiments, countries and visitors,
record for record (`packages/worker/src/local.test.ts`), and end to end with
a carried visit (`conformance/plovent-browser-cookieless-experiment.test.ts`).
It also carries the project's preview key (`previewKey`), with which the
site's server checks a preview link.

**Preview links** (API.md §5.46), Plovent's own: `POST
/v0/flags/{key}/preview` (`feature_flag:read`, or the MCP server's
`preview_url`) makes a link to the site's page that shows one variant of the
flag's experiment rules, a draft's too, to whoever opens it, until it lapses
(an hour unless asked, a week at most). Its token is signed with the
project's preview key and grants nothing else. `/flags` itself never sees
it: the site's Worker checks it and writes the variant into the page's
bootstrap as `preview`, its record's reason `preview`, which the browser
library lays over whatever `/flags` answers for as long as the page lives,
and never reports as an exposure. No one is split by it, so no experiment
counts it. A PostHog SDK has no such thing; posthog-js's nearest is a
toolbar override, set in a signed-in browser.

## 6. Build order

1. **The evaluator [built]**: `packages/flags`, pure, held to the contract
   vendored in `conformance/flag-rules`, each file checked against the
   contract's checksum index:
   - every hash vector bit for bit, every threshold and variant boundary,
     and every seed parity row;
   - all 135 cases of the person boolean corpus, in its eight families, with
     the hash evidence each records;
   - all 40 config fixtures. The 32 invalid ones are refused, each for its
     own fault but an unknown version, refused first as not built; the 8
     valid ones are accepted.
   - all 49 cases of the string, number and object corpus (contract 2.3.0),
     in its three families; and each value's legacy rendering, through
     `/flags?v=2` (`packages/edge/test/flags.test.ts`).

   PostHog's property-matching tests, ported from its Rust
   (`properties.test.ts`): 51 test functions, 353 tests, all passing. Rust's
   tests of lookaround and backreferences keep PostHog's answers and assert
   RE2's instead: the pattern does not compile. Where PostHog's engine stops
   a backtracking pattern at 10,000 steps and errs, RE2 answers at once, and
   a test holds it to that. Tests for `between` and `person_metadata`, which
   Rules v2 does not have, were left out.

   Experiments, holdouts, dependencies and the writer's ids and seeds are
   tested against the contract's written rules (`evaluate.test.ts`,
   `config.test.ts`), each stage of an experiment rule on its own: targeting
   first, the pause, the holdout, enrolling, and the split, with the
   contract's white-box seam driving each hash to its edges. The writer's
   checks use the registry's own examples where it gives them.

   Mutation-checked: 32 mutations, each caught by a test. Among them:
   negation, the pause and where it stands, the holdout and where it stands,
   the empty identifier, both hash prefixes, the variant salt and boundary,
   the final variant, the miss policy, partial and unreadable properties,
   the regex error, the three kinds of dependency, seed and holdout
   identity, unique variant keys, weights, decimals, and the v2 and v3
   projections.
2. **Definitions [built]**: the Durable Object, and `/v0/flags` in the
   operation table and the OpenAPI document.
3. **`/flags` [built]**: v3 by default, and the legacy `v=2` projection.
   Every v3 record in the tests is held to the contract's producer schemas,
   its map keys and the seed ban, and those checks to the contract's 150
   response fixtures first. `/posthog/flags/definitions` [built] serves the
   contract's feed for local evaluation, and PostHog's empty one to the SDKs
   of today (§5).
4. **Live, on the test deployment, 2026-09-28 [partly]:**
   - **Flags made through `/v0/flags`:** a targeted boolean flag, and a
     string flag whose experiment splits 50/50 with a 10% holdout. The
     server gave each rule its id and seeds. Rules v1 `filters` were refused
     with a 400 saying so.
   - The Rules v1 flags made earlier were deleted first, and the object's
     table lost its Rules v1 column; ids carried on from where they were.
   - **`/flags`:** `v=2` gave `condition_match` with the string as the
     variant; `v=3` gave `targeting_match` and `experiment_split` with the
     rule, experiment and variant key. No seed was in either.
   - **posthog-node 5.52.4** received `true` for the targeted flag, and
     `false` without the plan in the request; `compact`, the experiment's
     value, for the string flag, and no payload; both through `getAllFlags`.
   - **The contract's rules written again in Python**, with its own SHA-1,
     agreed with the live `v=3` for 200 of 200 distinct ids: 21 held out,
     84 control and 95 test.
   - **Still to do:** posthog-js in a real browser, and recording the
     harness's `feature_flags` suite.

5. **Cohorts [built, 2026-09-30]:** `cohort` properties in flags, cohorts in
   the project's object and `/v0/cohorts`, static cohorts' people on the
   person objects, and the feed's `cohorts` map (§4, §5).
   - Membership is tested against PostHog's semantics: groups, negation of
     each kind of condition, comparisons that cannot be made, static
     cohorts, and a cohort missing or in a cycle wherever it stands
     (`cohorts.test.ts`).
   - The project's object is held to the same store cases as the in-memory
     store, in workerd (`packages/api/src/flagstore.test.ts`), and the
     person object to membership, merges and erasure (`do.test.ts`).
   - Mutation-checked: 17 mutations, each caught.
   - **Live, 2026-09-30 (cohorts):** a person made by an event with `$set`, a dynamic
     cohort on `plan` and a static one they were added to by distinct id,
     and three flags naming them (`in`, and `not_in`). `/flags` gave each
     the value its cohort called for, for the person and for a stranger,
     with a property sent in the request winning over the stored one. Taken
     out of the static cohort, the person's flags changed on the next call.
     The feed carried the dynamic cohort and not the static one, a
     behavioural cohort was refused, and deleting a cohort a flag named was
     a 409.

6. **Group flags [built, 2026-09-30]:** the contract's group configs,
   accepted whole; assignment by the group's key; `missing_group_key`, and
   `no_group_type` in `v=2`; group properties from the stored group and the
   request; and group type indexes from ingestion, in the project's object,
   `/v0/group_types` and the feed (§4, §5).
   - Tested against the contract's group configs, and PostHog's rules for
     the key, the properties and the indexes (`groups.test.ts`); the
     project's object in workerd; the group cell's read; the ingest
     pipeline's report of each batch's types; and `/flags` in v3, under the
     contract's producer schemas, and in `v=2`.
   - Mutation-checked: 16 mutations, each caught.
   - **Live, 2026-09-30:** an event naming a `company` in `$groups` gave the
     type index 0, and its `$groupidentify` set the group's plan. A group
     flag on the group's plan was on for the group, read from its object,
     and off with the request sending another plan. A 50% group rollout gave
     five people of the group one answer. Without a group, both flags gave
     `missing_group_key`, and `no_group_type` in `v=2`; a company never
     identified had no plan. The feed carried `{"0": "company"}`.

7. **Mixed targeting, and group types set by hand [built, 2026-09-30]:**
   group properties of any group type, in any flag, as PostHog reads them;
   and `PUT /v0/group_types` (§4, §5).
   - Tested for a group named, not named, of a type no index names, and a
     property naming no type; one read per group a request; and setting the
     mapping on the project's object in workerd, gaps, moves and refusals
     included.
   - Mutation-checked: 12 mutations, each caught.
   - **Live, 2026-09-30:** a person flag with a `company` group property was
     on for a person naming a pro company, and off naming none. Setting the
     same mapping changed nothing, leaving out `company` was a 400, and
     moving the index the flag named was a 409 that left the mapping as it
     was.

8. **Number and object values [built, 2026-09-30]:** the contract's value
   domain, the writer's checks, and v3 and `v=2` rendering (§5).
   - Tested for the range, depth, arrays and `$false`, and through `/flags`
     in v3, under the contract's producer schemas, and `v=2`
     (`typed.test.ts`).
   - Mutation-checked: 7 mutations, each caught.

9. **Behavioural cohorts, and cohorts in questions [built, 2026-09-30]:**
   PostHog's seven behavioural kinds in cohorts, and `cohort` filters in
   every question, worked out as the question runs (API.md §5.2).
   - Membership held, through DuckDB, to the same worked out from the
     question model's made-up events: every kind of condition, groups,
     nesting, merges, and each behavioural kind, with a count, a first time,
     same-instant sequences and restarts; and every question kind with a
     cohort filter, against its definitions (`cohorts.test.ts`, and the
     builders' own tests).
   - Basin SQL runs every kind (probed 2026-09-30), with two refusals DuckDB
     does not share, which `scripts/check-r2-sql.ts` now watches:
     - an `IN (SELECT …)` in a select list, where a funnel's steps and a
       retention's entities stand: there a cohort is joined instead, once;
     - a `NOT IN (SELECT …)` over a key that may be NULL, as an aggregate's
       always may, and since 2026-12-05 `(x IN (…)) IS NOT TRUE` with it,
       which was how "not in" was written: it is `NOT EXISTS` over the keys
       as a derived table now, the same answer.
   - Mutation-checked: 17 mutations, each caught.
   - **Live, 2026-09-30:** a cohort of who viewed a page in the last 30
     days, refused to a flag; the week's daily active people, 12,358, split
     into 4,866 in it and 7,492 not, the personless among them; a funnel
     whose first step it filters, a retention whose target it filters, and
     a list of its people all answered. Number and object flags gave `0` and
     their object in v3, and on, with the value as the payload, in `v=2`.

10. **Realtime behavioural cohorts in flags [built, 2026-09-30]:** tallies
    of each person's events on their object, counted at ingest and seeded
    from the events table, and every behavioural kind but a sequence
    answered from them (§4).
    - Held, through DuckDB, to the question's SQL over its made-up events,
      in a zone with a clock change inside the windows: each kind a flag
      can answer, seeded whole, and seeded in part with the rest counted
      live; and a flag on such a cohort through `/flags`, failing until its
      tally is ready (`behaviour.test.ts`).
    - Each event counted once, seeded or live, wherever the cut falls, and a
      seed read in pages as in one read, with production's lag on the
      table's ingest times.
    - The event filters held to the SQL on every operator (`match.test.ts`);
      the person object's folds, merges and erasure (`do.test.ts`); the
      project object's tallies and its seeding alarm, paging, retrying and
      waiting for the events to land, in workerd (`flagstore.test.ts`); and
      ingest handing on what was stored (`pipeline.test.ts`).
    - Mutation-checked: 33 mutations, each caught.
    - Basin SQL runs a seed's page, by person and a zone's day (probed
      2026-09-30: 1,000 rows in 2 to 6 seconds), and
      `scripts/check-r2-sql.ts` now watches it.
    - **Live, 2026-09-30:** two cohorts on a new event, done in the last
      week and done twice, and a flag naming each. Their tallies began
      counting a minute after the flags were written, both flags failed
      until the seed, and the seed ran fifteen minutes after that, on time.
      Then:
      - one person who did it once before the incarnation and once after
        was in both: one counted from the table, one live, two in all;
      - one who did it once after was in the first only; one who did
        something else, and a stranger, in neither;
      - one who did it after the seed was in the first on their next
        `/flags`, within a second, and in the second after doing it again;
      - a question on each cohort named the same people, once the last
        events had landed in the table, five minutes later.

      Run twice, the second time with the seed reading only people the
      persons table holds, to the same answers. In the first, for a few
      seconds after the seed, one flag answered while the other still
      failed: a copy of the definitions had been read between its two
      tallies turning ready.

11. **Tallies made again every day [built, 2026-09-30]:** a new incarnation
    of each, seeded beside the one answering, then in its place (§4).
    - Held, through DuckDB, to the question's SQL: a first incarnation that
      lost a count in eight, and was seeded when half the people were
      visitors yet, missed people in most conditions; made again, it
      picked out exactly the question's people in each
      (`behaviour.test.ts`).
    - The project's object renews a day on, seeds the new incarnation while
      the old answers, drops the old once it is ready, and renews nothing
      when told not to, in workerd (`flagstore.test.ts`); a person's
      object keeps the two newest, counted live in one call
      (`do.test.ts`).
    - Mutation-checked: 14 mutations, each caught.
    - **Live, 2026-09-30,** with `TALLY_RENEW_HOURS` at 0.1 for the run: a
      cohort of who did a new event, and a flag naming it. After the
      tally's incarnation, a visitor did it without a person, then
      identified; and a person did it.
      - Once the first incarnation was seeded, the person was in, counted
        live. The visitor, now a person, was out: no object had counted
        their event, and it was ingested after the first seed's cut.
      - The tally was made again as soon as the first was ready, and its
        seed was ready sixteen minutes later. Then the visitor was in too,
        the person still, and a stranger not.

12. **Events dated ahead, and zone changes [built, 2026-09-30]:** an event
    dated after it arrived counts once its time comes, and flags answer in
    the old zone until the new zone's tallies are ready (§4).
    - Held, through DuckDB, to the question's SQL: every kind, now in the
      middle of the made-up events, half the pageviews and purchases
      arriving five hours before their time (`behaviour.test.ts`).
    - Questions count such events too, by when they are dated: each read of
      a window reaches back the 23 hours an event may be dated ahead of its
      arrival, and is priced by the files' event times as Basin SQL reads them
      (API.md §3.8, §3.9). Trends by the day and by the hour held to their
      definitions with a third of pageviews arriving 20 hours early, from
      the events, the rollup, the count table and the first-seen table
      (`trends.test.ts`); mutation-checked, 6 mutations, each caught.
      **Live, 2026-09-30:** an event dated three hours ahead was counted by
      a question whose window began two hours after it arrived, once it
      had landed.
    - Each window's rule for such an event, the plan for a zone change, and
      answering in the tallies' zone rather than the project's; the project
      object moving from UTC to Tokyo in workerd (`flagstore.test.ts`).
    - Mutation-checked: 13 mutations, each caught.
    - **Live, 2026-09-30:** a cohort of who did a new event in the week, and
      a flag naming it, once seeded:
      - an event dated three minutes ahead left its person out until its
        time came, and in after;
      - an event dated now put its person in on the next `/flags`;
      - moved from UTC to Tokyo, the flag answered all three people rightly
        at every one of 36 asks over 17 minutes. It went on in UTC's
        tallies until Tokyo's were seeded, sixteen minutes on, and in
        Tokyo's after.
13. **Late arrivals, in questions too [built, 2026-09-30]:** a question
    reads what arrived within its lag, and the hours past it that the late
    index found its window's late events in (API.md §3.8). So a flag and a
    question agree on an event however late it arrived, once the index has
    read it: five to ten minutes after.
    - The index is walked along arrivals, as reconciliation walks them,
      every five minutes on the rollup object's own alarm: what has arrived
      since the last settled hour, and each hour settled once, a quarter of
      an hour after it ends. Not on a cron, whose trigger changed to every
      five minutes never fired (API.md §3.8). It keeps each hour's late events by the day they happened,
      with the earliest, on `RollupDO` (`packages/rollup/src/late.ts`). A
      window reads an hour not yet settled as far as it was read, so a
      cached answer refreshes as more of it is. Which hours a window reads is `holds`
      (`packages/query/src/late.ts`); the object's SQL answers as it does
      over 60 windows of 400 random cells (`late-store.test.ts`).
    - Held through DuckDB to the definitions, with a quarter of pageviews
      arriving three days late and every signup a month late: trends from
      raw events, the rollup, the count table and the first-seen table, in
      windows ending on a day and inside one, split at a checked hour or
      not; a range reaching into the lag counting nothing twice; cohorts
      (`trends.test.ts`, `cohorts.test.ts`). SQL, lists, exports and
      discovery read them too.
    - The derived tables' last edge, events dated ahead, is closed with it:
      an event dated past the hour it arrived in keeps a rollup row of its
      own in every writer — ingest, the backfill, a mend, a rebuild,
      compaction — and the count table's partial last quarter comes from
      raw events.
    - Mutation-checked: 32 mutations, each caught; six only once a test
      was added or tightened.
    - Basin SQL prunes each of OR'd arrival ranges: two days OR'd read 8.46 MB
      against 8.44 MB and 22.5 KB apart, and an hour of another day added
      about 30 KB. Four more drift checks guard the new shapes.
    - **Live, 2026-09-30 to 10-01:** the index's first run walked every hour
      from the first arrival, 2026-09-25, and found no late events. Then an
      event dated 2026-09-27 and an import of three dated 09-20 and 09-21
      were sent at 23:11. Questions over those days — from the count table,
      from raw events, from the rollup, and SQL — read none of them for the
      hour until the cron indexed their arrival hour at 00:15, and all of
      them on the first ask after: the event once, the import's two people
      a day each.
    - **Live, 2026-10-01, walked every five minutes:** the object's alarm
      walked on each five-minute mark (`read_to` 02:20:00, then 02:25:00).
      An event dated 2026-09-27 and an import sent at 02:13:28 were counted
      6.7 and 8.2 minutes later: the walk after they landed, and a minute's
      memory of the answer before it for one of them.

After that, each its own slice:
- the writer's warnings: the registry's five codes, such as a rule no one
  can reach;
- resetting an assignment;
- importing PostHog's Rules v1 flags, converted with each key as its seed;
- flags in Plovent's own browser client, on v3 alone: built 2026-10-08
  (`@plovent/browser/flags`), its `$feature_flag_called` carrying the
  contract's reason code, variant key and experiment id, which
  `experiment_exposures` counts (`conformance/plovent-browser-flags.test.ts`).
  Experiments read an exposure's variant key since 2026-10-09, the
  contract's `$feature_flag_variant`, so number and object variants, and
  variants sharing a value, are split (API.md §5.18; experiments as objects
  are §5.39's). The browser sends the contract's names since 2026-10-09:
  `$feature_flag_variant`, the config version, the rule's id and type and
  the holdout, with a response only a boolean or a non-empty string. Still
  to do: `$experiment_exposure`;
- deleting the `v=2` projection, once PostHog's SDKs ask for v3;
- an MCP read tool;
- recording the harness's `feature_flags` suite, and posthog-js in a real
  browser.

**To re-check when PostHog publishes them:** its experiment and holdout
evaluation, and any corpus for them; PostHog#107733 as merged; `/flags?v=3`
(PostHog#107732); and how it projects an experiment into `v=2`.
