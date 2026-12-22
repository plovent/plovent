# Session replay

**Status: built, 2026-10-01: recordings are taken, stored, summarized,
listed, played back, deleted and erased, remote config and the recorder's
scripts are served, and posthog-js recording in Chrome is replayed through
it (§7).** The recording side:
what PostHog's SDKs send, stored, listed, played back and erased. A person
watches one on the auth Worker's player, since 2026-10-16 (§5, API.md §9). It
is also what v3's replay review needs.

The aim is that an SDK moved from PostHog to Plovent records exactly as it
did: the same requests answered the same way, and a recording that holds the
same events, counted the same way. So each rule here is PostHog's own, from
its code and tests at the commits below, and every departure is written down.

## 1. What this follows

| Source | Version | For |
| --- | --- | --- |
| PostHog's capture, `rust/capture` (`/s` in `CAPTURE_MODE=recordings`) | master `6e7cc9f`, 2026-10-01 | What `/s/` accepts, refuses and answers |
| PostHog's replay consumer, `nodejs/src/ingestion/pipelines/sessionreplay/` | the same commit | Each event's checks, the clock-skew correction, the block format, and every per-block count |
| `session_replay_events`, `posthog/session_recordings/sql/` | the same commit | The columns, and how a session's blocks add up |
| PostHog's recordings API, `posthog/session_recordings/` and the Node `recording-api` | the same commit | Listing, metadata, playback, deletion and retention |
| PostHog's remote config, `posthog/models/remote_config.py` | the same commit | The `sessionRecording` block |
| posthog-js, `packages/browser` | 1.435.6 (`c7bf8ca`); main `80b9e5f` changes nothing here | What the browser sends, how it loads the recorder, how it reads answers |
| posthog-ios 3.87.0, posthog-android 3.71.4, posthog-flutter 5.50.13 | their releases; the golden `/s/` requests unchanged at posthog-ios 4.5.10 and posthog-android 4.3.12 | What mobile sends |
| PostHog's player, `common/replay-shared/src/` (`snapshot-processing/`, `segmenter.ts`) | master `7010e51`, 2026-10-16 | How the player reads a recording's events, which window it shows, and what skipping inactivity skips |

Nothing under PostHog's `ee/` is read.

## 2. Decisions

1. **Per session, not per request.** PostHog's capture folds a request into
   one message for its *first* event's session, window and distinct id;
   later events add only their snapshots. posthog-js before 1.430.2
   (2026-09-11) mixed sessions and windows in one request, so PostHog files
   those snapshots under the wrong session. Here each event goes to its own
   session, and each line keeps its own window. Every event's `$session_id`
   is checked as PostHog checks the first one's.
2. **A block per request and session, written to R2 at once.** PostHog's
   consumer buffers sessions for 10 s and packs them into shared S3 batch
   files, located by byte range. A Worker has no long-lived consumer to
   buffer in, and a Durable Object per session would bill its time awake
   for about what the writes cost. So each request writes one object per
   session it carries: about a write every 3 s while someone is active,
   posthog-js's flush interval. At $4.50 a million writes that is roughly
   $0.0002 for a 50-request recording, against PostHog's $0.0017 to $0.0027
   a recording at 100k to 1M a month.
   Buffering can come later without changing the layout.
3. **PostHog's block lines, gzipped.** A block is the JSONL PostHog writes,
   `[windowId, event]` a line, every event's timestamp already corrected.
   PostHog compresses blocks with raw Snappy and, on its cloud, encrypts
   them a session at a time. Here they are gzip, which Workers compress
   natively, and R2 encrypts at rest in the customer's own account.
4. **One summary row per block**, in an Iceberg table, `session_replay_events`,
   summed per session at read time: PostHog's table is an
   AggregatingMergeTree read the same way. Every count is PostHog's, block
   by block, including that active time is segmented within a block and
   then summed.
5. **Settings per project, from the deployment.** Recording, its retention
   (30 days, 90, a year or 5 years) and console-log capture are PostHog's
   team settings; here they are the project's, from the Worker's
   configuration as other project settings are: a site's own entry in
   `PROJECTS` (API.md §3.2), else the deployment's vars. Off unless set.
6. **The recorder is served from here.** posthog-js loads
   `{api_host}/static/{version}/lazy-recorder.js`, then
   `/static/lazy-recorder.js?v={version}`. Both are its npm release's
   `dist/` files, which this serves for any version, cached for good, with
   CORS: a site that proxies PostHog to avoid blockers must not depend on
   PostHog's asset host either.
7. **Erasing a person erases their recordings.** PostHog deletes recordings
   with a person only when asked to. A recording is personal data, so here
   erasure takes them too.
8. **Console lines are rows of their own,** as PostHog's `log_entries`
   are, for searching recordings by what their console said (§4, §5). The
   message is PostHog's, exactly: a line's strings joined by spaces, each
   cut to 2,999 characters. posthog-js sends each argument as its JSON, so
   a string keeps its quotes (`"a log line"`), and posthog-iOS sends a
   string where PostHog reads a list, so its lines are stored empty and
   counted; as in PostHog. Three departures:
   - **Every line is kept.** PostHog's table is a ReplacingMergeTree keyed
     by session and time, so its merges keep one of the lines of a
     session's millisecond, whichever came last; posthog-js often writes a
     warning and an error in the same one. Here each is kept.
   - **They go with the recording.** PostHog keeps a line 90 days, whatever
     the recording's retention, and deletes none with a recording or a
     person. Here a line carries its recording's retention, and is hidden
     when the recording is deleted or its person erased.
   - **A filter with no value is refused,** where PostHog matches every
     line; `{"key": "message", "operator": "is_set"}` asks for any line.
9. **Not in this pass:** network payload capture's settings; PostHog's ML
   features; its replay overflow and new-session gate, which protect a
   shared Kafka; per-session encryption keys.

## 3. `/posthog/s/`

As PostHog's capture takes it, unless §2 says otherwise.

- **Methods:** `POST`, and `OPTIONS` for CORS. PostHog's capture also takes
  `GET`, its legacy `?data=` form, which no current SDK sends.
- **Body:** at most 25 MiB sent. Decoded as the other capture routes decode:
  gzip by its magic bytes (posthog-js sends gzip as `text/plain` with no
  header), `?compression=base64` form bodies, plain JSON. At most 16 MiB
  once decoded: posthog-js splits a buffer at about 6.3 MiB, and three
  seconds of one session rarely carry two.
- **Envelope:** a JSON array of events, or one event. Each event: `event`
  (any name), `properties.$session_id`, `properties.$snapshot_data` (an
  array, or one object), and the rest as PostHog reads them. The token is
  the first event's `properties.token`, `token`, `$token` or `api_key`.
- **Refused, as PostHog refuses:** an empty body or array (400); no token
  (401); no distinct id (400); a `$session_id` that is missing, not a
  string, over 70 bytes, or not `[A-Za-z0-9-]` (400); an event without
  `$snapshot_data`, or with one neither array nor object (400). Over the
  size limits, 413.
- **Kept:** each event's rrweb events with a numeric `timestamp` above 0.
  Each is moved by the request's clock skew, `sent_at` against arrival,
  rounded to 5 minutes. A session whose events start or end 7 days or more
  from now is dropped, and one with nothing left too.
- **Answered:** 200 `{"status":"Ok"}`, or 204 with `beacon=1`. Over quota,
  or with recording off, 200 `{"status":"Ok","quota_limited":["recordings"]}`,
  which pauses posthog-js for 60 s; PostHog answers a disabled project 200 and
  drops the data downstream.

## 4. Storage

- **Objects:** `recordings/{retention}/{project}/{session}/{start}-{end}-{32 hex}`,
  `start` and `end` the block's first and last timestamps, 13 digits each,
  so a session's blocks list in order and say where each runs. Retention
  leads the key, so an R2 lifecycle rule a period expires them
  (`infra/provision.sh`).
- **Written once.** The 32 hex digits are the first `$snapshot` event's
  uuid, where it has one. posthog-js sends a failed request again with the
  same uuids, so a retry writes its blocks over themselves, and its rows,
  which name the same blocks, are read once a block. PostHog's consumer can
  write a block twice after a crash; this cannot.
- **Block:** gzip of `[windowId, event]` lines, each ending `\n`.
- **Deleted:** a `deleted` object beside a deleted session's blocks (§5).
- **`session_replay_events`:** a row per block, the columns PostHog's
  consumer sends less its ML ones, and `person_id`, which erasure finds a
  person's recordings by (§5): `session_id`, `project_id`,
  `distinct_id`, `person_id`, `first_timestamp`, `last_timestamp`, `block_key`,
  `first_url`, `urls`, `click_count`, `keypress_count`,
  `mouse_activity_count`, `active_milliseconds`, `console_log_count`,
  `console_warn_count`, `console_error_count`, `size`, `event_count`,
  `message_count`, `snapshot_source`, `snapshot_library`, `snapshot_mode`,
  `retention_period_days`, `is_deleted`; and `exposures`, Plovent's: the
  experiment arms its `$snapshot` events say the visitor was in, which
  `@plovent/browser`'s recorder sends as `$feature_variants` (API.md
  §5.17), null for posthog-js's.
- **`console_logs`:** a row per distinct level and message in a block, as
  PostHog's consumer writes a row per distinct line of a request, and only
  where the project captures console logs: `project_id`, `session_id`,
  `distinct_id`, `person_id`, `timestamp` (the line's, its skew corrected),
  `level` (`info`, `warn` or `error`, folded from the browser's as PostHog
  folds them), `message`, `block_key` and `retention_period_days`. Sent
  after the block is written and before its summary row, as PostHog's
  consumer flushes them. A retry sends a block's lines again, and they
  name the same block; a search asks which sessions have a line, so a line
  twice is found once. A deployment without the stream counts lines and
  keeps none.
- **Expiry,** as PostHog enforces it, at read: a session expires at the
  start of the day it began plus its retention. And from the tables: the
  daily job deletes a row, and a console line, once its stamped
  `retention_period_days` whole days have passed since the day it arrived,
  never before its session has expired (`scripts/expire_signals.py`).

## 5. Reading, deleting, erasing

PostHog's recordings API, in Plovent's `/v0` shape (API.md §5.8), held to
PostHog's tests: `test_session_recording_list_from_query.py`
(`test_basic_query`, `test_duration_metrics_stay_in_valid_range`),
`test_session_recordings.py` (`test_get_single_session_recording_metadata`)
and `test_session_recording_snapshots_api_blob_v2.py`.

- **The list** is the `recordings` question: a session a row, its blocks'
  rows summed as PostHog sums them (`packages/query/src/recordings.ts`).
  A block's row is read once however often it was written. Duration is
  whole seconds; inactive time is clamped at 0; the activity score is
  PostHog's, 0 to 100. Filters: the window, which defaults to PostHog's
  `-3d`; session ids; distinct ids or a person, ORed as PostHog ORs them;
  events in the session; actions, and events and actions with filters of
  their own; event, person and session properties, and the pages it
  visited (`visited_page`); the project's test account filters;
  PostHog's `console_log_filters`, on a console
  line's `level` and `message`; and PostHog's `having_predicates` on a
  session's length and counts. As PostHog's, `operand` asks for all of the
  events and a console line that holds every console filter, or any one
  of them: one line any filter. Lines are searched from a day before the
  window to a day after its end, where one is asked. Ordered by any of
  those, then the session id; paged by a cursor on that pair.
- **Its arrivals bound the read.** Rows arrive from a session's start until
  7 days after its last event, past which capture drops them, so a list
  reads the days of `__ingest_ts` from an hour before its window to 8 days
  after. One recording reads only the days R2 says its blocks were written.
- **Expiry,** as PostHog enforces it, at read: the start of the day the
  session began plus its retention. R2's lifecycle rule removes a block
  later than that, a period after it was written, so a recording is gone
  from the API before its blocks are gone from R2.
- **One recording** lists its blocks in R2 under every period, then reads
  its summary from the table. It is not found until its first rows land,
  within minutes of its first block: PostHog's are seconds behind.
- **Playback** is PostHog's `blob_v2` in two steps: the blocks, then a range
  of up to 100 of them, decompressed as JSONL or framed as stored. It reads
  R2 alone.
- **Its timeline** (API.md §5.8), Plovent's own, says what happened in it
  for an agent: its session's events from the table, its console warnings
  and errors from `console_logs`, and its failed requests from its blocks,
  in order. What its recorder masked it never says: the recorder's
  `$session_options`, a custom event in its first block, name the classes
  and selectors it masked by, and the project's settings what it was told;
  a recording without them says no text at all.
- **Watching** one is the auth Worker's page,
  `/recordings/{session_id}?project=…` (API.md §9): rrweb's own Replayer,
  the recorder's release, in the Worker's own assets. Its blocks come framed
  as stored, 20 a request, and are inflated in the browser as each arrives,
  each event that posthog-js or `@plovent/browser` compressed
  (`cv: "2024-10"`) as PostHog's player inflates it
  (`apps/auth/player/events.ts`); an event that would not inflate is left
  out, as PostHog's player leaves it. It plays from the first full snapshot
  while the rest arrives. A session of several windows shows the one active
  last, and skipping inactivity jumps over more than 5 s without activity in
  any, both as PostHog's player decides them (`segmenter.ts`). The recorded
  page is rebuilt in an iframe sandboxed `allow-same-origin` alone, so none
  of its scripts run; canvases show as first drawn. A mobile app's recording
  plays the same way: its wireframes and screenshots become rrweb's events
  through PostHog's mobile transformer (`apps/auth/player/mobile/`, ported
  at commit 904f80264e6788cdaf4514fd225b71e59b402632), and its screenshots
  are framed as PostHog's player frames them (`mobile/frames.ts`).
  The position's track marks the timeline's pages, problems and events and
  the stretches skipping jumps, and the panel beside it narrows by kind and
  by a search. Opened from one of the app's lists, the player goes back to
  it as it was, and on to its next recording, by what the list left in the
  tab's storage (`player/queue.ts`): session ids, and the list's address.
- **A preview** of one (`/recordings/{session_id}?preview=1`) is what the
  app's lists frame beside its name: its most telling moment, still until
  pointed at, then a few seconds around it (`player/preview.ts`). The moment
  is the click most came of, an error, a page or a form sent just by it, of
  the recording's first 20 blocks (`player/highlight.ts`), so each costs one
  request of blocks and no question; the app makes one as its row nears the
  screen, three at a time. It says the site's icon too, as the recorded page
  links it.
- **`ongoing`** is a block arriving in the last 5 minutes, as in PostHog.
  Pipelines' five-minute roll keeps a session's latest rows from the table
  until they commit, and with the two equal a session still recording reads
  as ongoing.

**Deleting a recording** (`DELETE /v0/recordings/{id}`):
1. Its rows, then its console lines, are hidden from every query with an
   equality delete on `session_id`, in each day R2 says its blocks were
   written (`hideSession`, the mechanism erasure uses,
   `packages/person/src/hide.ts`). Lines that cannot be hidden, as where a
   deployment keeps none, are said, and do not stop the deletion: a line
   whose session has no rows is in no list.
2. A marker is left beside its blocks, under each period it has: a block a
   request was still writing as it went lands beside the marker, and is not
   played.
3. Where its last block was written in the last 10 minutes, so that rows may
   still be on their way to the table, a row with `is_deleted` is written:
   PostHog's tombstone, which hides the session from any list that reads it.
4. Its blocks are deleted.

A failure part way leaves it to be deleted again: until its blocks are gone,
it still has blocks to find.

**Erasing a person** deletes their recordings, where PostHog does only when
asked (§2, 7). Each row carries `person_id`, the id its distinct id has as a
person of its own, which erasure names for every distinct id of the person.
So erasure finds a person's blocks by their rows, deletes them, and only
then hides those rows, and their console lines, by `person_id`
(`eraseRecordings`). That is not part
of hiding the person's other tables: a row whose block is still in R2 stays
visible, so the next look finds it. It looks three times: at the erasure;
at the second hiding, 10 minutes later, for rows that were on their way; and
when the daily batch reports back, before the queue forgets who the person
was. The batch rewrites hidden recording rows out of the files, as it does
every table's, and deletes none itself (`scripts/erase.py`): it cannot reach
R2's blocks.

**Playlists** (API.md §5.32) are PostHog's: a collection of recordings
pinned by hand, or a saved filter, a `recordings` question kept under a
name, in the project's library object. A playlist's recordings are that
question asked, a page at a time: a collection's pins as its `session_ids`,
over the days they started — learned, at pinning, from the blocks' listing
in R2, with when each expires, so a count leaves out what has expired —
within PostHog's year; a saved filter's own question. A pin is not checked
to exist, as PostHog's is not: a recording not recorded yet may be pinned,
and one deleted or expired no longer lists. Erasure leaves its pins, which
then find nothing.

**"Frustration signals"**, PostHog's synthetic collection
(`synthetic-frustrated`), is the sessions of the last 7 days with rage
clicks or errors: 3 a `$rageclick` and 2 an `$exception`, those scoring over
5, the highest first, at most 1,000, read from `events`
(`packages/query/src/frustrated.ts`), kept an hour. Its recordings are those
sessions' recordings over the last 8 days, newest first. Its query is
priced and refused over budget as a question is. PostHog's other synthetic
collections — watch history, comments, shared and exported recordings —
wait for users, comments, sharing and exports; "Expiring soon" for
recordings to order by their TTL.

## 6. Remote config and the recorder

- `sessionRecording` is `false` until a project records. Then it is PostHog's
  block (`remote_config.py` at `7ed26223`): `endpoint: "/s/"`,
  `consoleLogRecordingEnabled`, `recorderVersion: "v2"`, and the project's
  replay settings (API.md §5.16) as PostHog sends them: `sampleRate` as
  decimal text, `"1"` sent as `null`; `minimumDurationMilliseconds`;
  `linkedFlag`, its key or `{flag, variant}`; `urlTriggers`, `urlBlocklist`,
  `eventTriggers` and `triggerMatchType`; `networkPayloadCapture`;
  `masking`; `recordCanvas`, with PostHog's `canvasFps` 3 and
  `canvasQuality` `"0.4"`; and `version` 1, or 2 with `triggerGroups` where
  the project has them. Unset ones are `null` or empty, as a project
  without them gets them.
- **Plovent's floor for experiments' arms**: `experimentArms: {perDay,
  short}` beside PostHog's fields, which posthog-js does not read. `short`
  is each running experiment's flag (a person's, not paused) with the
  variants that have not yet had `perDay` recordings, 20, this UTC day,
  whatever their weights; `@plovent/browser`'s recorder records a session
  its `sampleRate` left out where the visitor is in one of them
  (`$feature_variants`), decided as a page starts so a recording begins
  with its first snapshot, its `$recording_started` reason
  `experiment_arm`. `/s/` counts each session it stores toward the arms its
  batches name (a cookieless visitor's none), each once, in the project's
  usage object, up to 20 an arm a day (`recording_arms`; the isolate adds
  them with the day's usage, at most every 10 s, and stops sending an arm
  it has heard is full), and the tenant carries the full ones to remote
  config. An arm can pass its 20 by what is recorded between an arm
  filling and remote config's five-minute cache turning, and by sessions
  the rate kept anyway, which count too; it is a floor, never a cap. None
  is asked past the project's budget, where it keeps only some visitors
  (API.md §3.10), nor where the integrator set its own `sampleRate`; the
  quota still refuses recordings past it. Version 2's trigger groups decide
  for themselves, without the floor.
- `capturePerformance` is `{network_timing: true, web_vitals: false,
  web_vitals_allowed_metrics: null}` where the project's
  `capture_performance_opt_in` is on, and `false` otherwise: Plovent keeps
  no web vitals.
- **One difference:** a trigger group's flag goes as `linkedFlag` does, its
  key or `{flag, variant}`. PostHog sends it as kept, `{id, key, variant}`,
  which posthog-js reads as no flag, so such a group never records.
- `/posthog/static/{version}/{name}.js` and `/posthog/static/{name}.js?v=`
  serve `posthog-js@{version}/dist/{name}.js`, fetched from jsDelivr and
  cached for good, since a version's files never change. Without a version
  there is no telling which file is meant, so neither is answered.

## 7. Build order

1. **The core [built]:** a request's checks, each event's, the clock skew,
   blocks and every count, held to PostHog's tests (`segmentation.test.ts`,
   `session-block-recorder.test.ts`, `parse-message-step.test.ts`,
   `session-console-log-recorder.test.ts`, capture's `recordings.rs`,
   `integration_s_endpoint.rs` and its fixture).
   `packages/replay`: 165 tests.
2. **The table [built]:** its schema, stream, sink and provisioning; and
   `console_logs`'s, with the lines a block carries
   (`session-console-log-recorder.test.ts`, `strings.test.ts`).
3. **`/s/` [built]:** the route, the blocks in R2, the rows
   (`packages/edge/test/recordings.test.ts`).
4. **Settings and remote config [built]:** `SESSION_RECORDING` and
   `SESSION_RECORDING_CONSOLE_LOGS`, and PostHog's block.
5. **The recorder's scripts [built].**
6. **The API [built]:** the `recordings` question, one recording, its
   snapshots, deleting one, and erasure (§5); the MCP server's
   `find_recordings` and `recording`. `packages/api/src/recordings.node.test.ts`,
   `packages/api/src/console-logs.node.test.ts` (PostHog's console filter
   tests),
   `packages/replay/src/playback.test.ts`, `packages/person/src/hide.test.ts`
   and `scripts/test_erase.py`.
7. **Recorded [built]:** posthog-js 1.435.6 recording in headless Chrome,
   and the iOS and Android SDKs' golden requests, replayed through Plovent
   (`conformance/session-replay.test.ts`, conformance/README.md). posthog-js
   asked for its recorder at `/static/1.435.6/lazy-recorder.js`.
8. **The player [built]**, 2026-10-16: the auth Worker's recordings pages
   (§5, API.md §9). Its reading of blocks and events held to PostHog's
   decompression tests, and both recorders' recordings read back whole
   through Plovent's own storage (`apps/auth/player/*.test.ts`); the pages'
   sign-in, scope, project and CSP in workerd (`apps/auth/src/recordings.test.ts`);
   and played in Chromium and WebKit under `wrangler dev`, a 50-minute
   recording of 150 blocks among them (`apps/auth/tests/player/check.mjs`).
