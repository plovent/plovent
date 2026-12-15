# @plovent/auth

Where people sign in and use Plovent: the app (`apps/app`), the
recordings and approval pages, and the deployment's authorization server, for
MCP clients that sign a person in rather than hold an API token (API.md §9).
Better Auth and its MCP plugin, on D1, in a Worker of its own beside the
deployment's (`apps/edge-self`), since Better Auth is 640 KB gzipped and
ingest's cold starts should not carry it. Every deployment has one, at the
deployment's own address (`AUTH_URL`): the deployment's Worker hands it the
routes below through its binding, a browser opening any of the app's routes
and the app's calls made with a session rather than a token
(`apps/edge-self/src/app-page.ts`), so a person, their passkeys and their
assistant see one address. This Worker's own workers.dev address sends
people there.

A client finds it from the MCP endpoint's 401, registers (by Client ID
Metadata Document, or Dynamic Client Registration where
`ALLOW_DYNAMIC_REGISTRATION` is on), sends the person here to sign in and
consent, and redeems the code with PKCE for an hour's JWT bound to `/v0/mcp`,
which the endpoint checks against this Worker's key set alone. The approval
page, `/approve`, is here too (API.md §5.45).

| Route | What it is |
| --- | --- |
| `/sign-in` | Sign in by account, passkey, Cloudflare Access or an API token |
| `/consent` | What an MCP client may do as the person (API.md §9) |
| `/account`, `/setup` | The person's account: a passkey and a password, and a new password for a person signed in by a link; making accounts, with a token that may manage tokens |
| `/approve?request=…&project=…` | A change request an agent made, for the person to approve or deny (API.md §5.45) |
| `/recordings/{session_id}?project=…` | The player: a session recording, and what happened in it (API.md §9) |
| `/recordings?project=…` | The project's recordings, newest first |
| `/`, and any other path none of these | The app (`apps/app`), for a person signed in; signing in lands here |
| `/v0`, `/v0/query` | The app's calls: discovery and questions, asked of the API as the person |
| `/welcome#<code>` | Where the owner's link, or a recovery link, lands: signed in once, on pressing Sign in, then a passkey or a password |
| `/api/auth/*` | Better Auth, its OAuth provider and JWKS; `/api/auth/ways-in` says whether the person signed in is set up to sign in again, and `/api/auth/agents` how many agents they've connected, for the app's first steps |

## Ways in

- **An account**: email and password, and passkeys once added. Sign-up is
  closed: an account is made at `/setup` with a token that holds
  `token:write`, given the most it may grant and the projects it acts on:
  no scope the token does not hold itself (403), as the API issues no token
  more than its issuer has. It holds exactly what it is given: everything
  only by its name, `admin`, from a token that holds everything (A cap, and
  everything, below).
- **Cloudflare Access**, as an OIDC provider, where it is set up
  (`scripts/setup-access.ts`): who passes is Access's to say, and their scopes
  and projects follow their IdP groups, asked again at every refresh. Its
  discovery document is kept in each isolate for an hour
  (`src/access-discovery.ts`), so a request asks Access nothing unless it
  signs someone in; the ID token is checked against Access's JWKS. Better
  Auth's `/api/auth/unlink-account` is not offered (404): unlinked from
  Access, someone it let in would be asked of it no more. An account Access
  let in signs in through Access alone, twelve hours a session (below).
- **The owner's link**: the install's done screen asks `POST
  /api/auth/owner-link` with `ADMIN_TOKEN` as the person opens their
  dashboard, making the deployment's first account, holding everything,
  stored marked so (A cap, and everything, below), for
  the email they signed in to Cloudflare with, and a link to `/welcome` that
  signs in once, within fifteen minutes. Its code rides in the fragment and
  is kept only as its hash, and is spent when the person presses Sign in
  there, never as the page loads: a mail scanner that opens a link and runs
  its page's scripts spends nothing. There they add a passkey or a password
  (`POST /api/auth/password`), either only by a session begun within the
  day, as Better Auth holds a passkey's registration (403, "Session is not
  fresh"): a session kept, or stolen, past a day plants no way in, and its
  person signs in again first. `ADMIN_TOKEN` makes it only while no one can
  sign in by a password, a passkey or Access; a token with full access may
  make one at any time, for an account no one has a way into yet
  (`src/owner-link.ts`).
- **A link emailed to them**, for a person who forgot their password or
  lost their passkey: the sign-in page's "Lost your passkey or password?"
  asks `POST /api/auth/sign-in/email-link` with their email, and the link,
  of the owner's kind, goes to that address alone, signing in once within
  fifteen minutes, in which they may set a new password (their other
  sessions signed out) or add a passkey. The answer is `{ "sent": true }`
  whether the account exists or not, and as soon: an account's link is made
  and sent after it (the request's `waitUntil`), so neither the answer nor
  how long it took says who has one. An account is emailed one a minute at
  most, besides the `/sign-in/*` rate limit, and one Access let in none
  (below). Only where the Worker has email
  (an `EMAIL` binding and `EMAIL_FROM`, `wrangler.example.jsonc`): otherwise
  404, and not offered.
- **A recovery link**, from whoever runs the deployment, for a
  deployment without email, or a person who can't read theirs: `POST
  /api/auth/recovery-link` with `{ "token", "email" }` makes a link to
  `/welcome` as the owner's is, signing in once within fifteen minutes,
  where they may set a new password (their other sessions signed out, and
  what their assistants were granted ended with them: an agent is let in
  again) or add a passkey. Only `ADMIN_TOKEN` may ask, by whoever runs the
  deployment: no other token, however much it holds. An account Access let
  in is signed in by it too, once, with nothing to add (Through Access
  alone, below).
  - **Where the Worker has email** (an `EMAIL` binding and `EMAIL_FROM`,
    `wrangler.example.jsonc`), the link is emailed to the account's own
    address alone, and the answer says only `"emailed": true`: whoever holds
    `ADMIN_TOKEN` never holds the link, so a leaked one takes over no
    account by itself. A person who lost their email too is not let back
    in this way. A send that fails cancels its link (502), never hands it
    back instead.
  - **Where it has none**, the link is the answer (`"emailed": false`), so a
    deployment without email can still let someone back in.
  - Either way the account page says when the last was made, for thirty
    days, and each is logged as an error, a Workers Issue (whose alert fires
    once an issue, not once a link). It changes no scopes, and makes no
    account.
- **An API token**: the person is signed in as the token, granting no more
  than it holds, for an hour at a time, with no refresh. The token is checked
  by the API and never stored. They add no passkey or password of their
  own (403, and `/account` offers neither): either would sign them in once
  the token no longer does.

**Set up before going on.** Someone with no Access, passkey or password,
as the owner is first signed in by their link, is held at `/account` until
they add one: the app's page, the recordings
pages, an approval and consenting to an assistant send them there, and the
app's calls, its proxy secrets' and a decision are refused 403
(`not_set_up`). The welcome and account pages show Open Plovent once they
have. Held there past a day from signing in, they add neither (above): they
sign out and are sent a link again, by email or by whoever runs the
deployment. People signed in as a token sign in with it and are never held.

**Through Access alone.** While Access is set up for the deployment
(`ACCESS_DISCOVERY_URL`, `ACCESS_CLIENT_ID` and `ACCESS_CLIENT_SECRET`), an
account Access has let in signs in through Access, and only through it
(`src/access.ts`):
- **No other way in.** A password or a passkey it has, from before Access
  first let it in, signs it in no more (403, once the password or passkey
  has been checked: "Let in by Cloudflare Access, you sign in through
  Access."). None is added: no password set, replaced or changed, no passkey
  registered (403). No sign-in link is emailed it, the answer the same as
  for an address with no account. `/account` says they sign in through
  Access, and offers nothing else.
- **Twelve hours a session** (`ACCESS_SESSION_MS`), from sign-in, and never
  longer for being used; any other account's session lasts seven days from
  its last day of use, as before. Then the person goes back through Access,
  which is where a removal takes effect: **someone removed from Access keeps
  a session they have until its twelve hours end**, and their assistants
  what they were granted until its next refresh asks Access, within the
  hour a token lasts. A session begun before the account was Access's, or
  before this rule (2026-11-12), ends at its twelve hours when it is next
  kept on, at once where they are past.
- **The break-glass**, for an Access that is broken or set up wrongly:
  whoever runs the deployment turns Access off in the Worker's config (any
  of its three secrets deleted, `wrangler secret delete
  ACCESS_DISCOVERY_URL` say, or `scripts/setup-access.ts --remove`), and
  each account's own password and passkeys are its ways in again, its
  assistants' refreshes refused until Access is back; or makes a recovery
  link with `ADMIN_TOKEN` (above), which signs an account Access let in
  once, for a session of twelve hours at most that may do what any of its
  sessions may, and add no password or passkey.
- An account Access never let in is as it was. Where Access is set up, the
  Worker reads whether an account has Access's link when it signs in and
  when its session is kept on, once a day; Access itself is asked nothing.

**Recovering.** Any of these links leaves the session recovering for
fifteen minutes, in which `POST /api/auth/password` replaces a password
forgotten (`{ "replaced": true }`), signs out the account's other
sessions, and ends what its assistants were granted, their consents and
OAuth tokens, which a refresh would otherwise renew with no session: an
assistant is let in again at its next sign-in. At other times a password,
once set, is not set again (409).

**A cap, and everything.** A person's cap is the scopes stored for them
(`user.scopes`, in D1), and they hold exactly those: a scope the API adds
later reaches no one. But a cap given everything is stored with a mark, `*`,
among its scopes, and holds every scope there is now, erasing a person in
the app (`person:write`) among them (`capOf`, `src/scopes.ts`). The mark is
no scope, and is stored only where everything was given:
- by the owner's link;
- to an account whose maker names `admin` (the last box at `/setup`; or
  `all_access`) with a token that holds everything itself (`*`; 403
  otherwise, and `*` is no name: 400);
- to someone Access lets in, where `ACCESS_SCOPES` or a group of theirs
  names `admin`;
- to a person signed in as an API token that holds `*` with full access,
  though never a refresh token, which a cap holds only where
  `offline_access` is stored.

Full access and the app's own writes (`token:write`, `project:write`) are
not everything, however a cap comes by them: named at `/setup`, held by an
API token, or what a person's Access groups come to together. Until
2026-11-12 the three were read as everything, and gave every read and
write, erasure among them.

**Caps stored before 2026-11-12** carry no mark, and are read by what is
stored. No migration, and nothing to run:
- **The owner's**, from the owner's link since 2026-11-05, and an account
  made `admin` since (`POST /api/auth/accounts`, or every box of `/setup`
  ticked, which stored the same): everything, as before. Each was stored
  with every scope there was then, ending `… token:write project:write
  full_access offline_access`: the app's writes named before full access,
  as nothing is stored now.
- **Any other account**: exactly its scopes. One named full access and the
  app's writes with less than every scope (a viewer's reads and the three,
  say) reads and changes no further than them, and erases no one.
- **Someone Access lets in, or signed in as an API token**: exactly their
  scopes until they next sign in (an assistant's next refresh, for Access),
  which stores them again, marked where everything is theirs. Till then
  they erase no one.
- An owner's from before 2026-11-05 never held the app's writes, and was
  never read as everything.

To give an account everything, whoever runs the deployment adds the mark
to what is stored (an account's alone: Access and a token's sign-in store
theirs again each time):

```sh
pnpm exec wrangler d1 execute <deployment>-auth --remote \
  --command "UPDATE user SET scopes = scopes || ' *' WHERE email = 'ada@example.com'"
```

**Not `ADMIN_TOKEN`.** It is the deployment's break-glass credential (API.md
§3.2): it never expires and reaches everything. Here it signs no one in
itself, and makes nothing but the first owner's account and, as the last
resort, a recovery link; for anything else, issue yourself a token with it
(`POST /v0/tokens`, the `admin` template for everything) and use that.

**A token sign-in lasts only while the token does.** Nothing of the token is
kept, so before anything is granted or shown to a person signed in as one —
consent, a token issued or refreshed, an approval, the app's page and each
of its calls, a recordings page and what its player fetches — the API is
asked again, by the token's id, through the `TOKENS` service binding to the
deployment's `Tokens` entrypoint. Revoked or expired since (revoking a token
revokes the tokens it issued too), their person is deleted with their
sessions, consents and OAuth tokens, and they are refused (a page sends
them to sign in again; a call answers 401, the app's `not_signed_in`); the
API unable to say, refused for now (503) and kept. Anyone else is asked
nothing more.
A JWT already issued lasts out its hour: the MCP endpoint checks keys, not
people.

## Rate limits

Every request from the internet is counted by the address Cloudflare saw it
from, `cf-connecting-ip` (an IPv6 address by its /64), in D1's `rateLimit`
table, so that every isolate counts the same:

| What | How many |
| --- | --- |
| Signing in with a password, a token or Access, or asking for an emailed link (`/sign-in/*`) | 3 in 10 seconds, an address and path (Better Auth's own) |
| Registering a client | 10 an hour (`REGISTRATIONS_PER_HOUR`) |
| Redeeming or refreshing a token | 20 a minute; authorizing 30 (the OAuth provider's own) |
| Anything else | 100 in 10 seconds |

Past it, 429 with `X-Retry-After`. A request without `cf-connecting-ip`
comes through a service binding, the deployment's own Worker fetching the
key set, and is not counted. Better Auth turns rate limiting on only where
`NODE_ENV` says production, which a Worker's never does: it is on here
explicitly.

## Set up

With the deployment's Worker, as README.md's "Deploy your own" says: its
config is written from `wrangler.example.jsonc` by `pnpm configure`, which
reads the D1 database's id from the account. For this Worker alone:

```sh
cd apps/auth
pnpm exec wrangler d1 create <deployment>-auth                  # before pnpm configure
pnpm exec wrangler d1 migrations apply <deployment>-auth --remote
openssl rand -base64 32 | pnpm exec wrangler secret put BETTER_AUTH_SECRET
pnpm run deploy:direct                                          # the first deploy
```

`wrangler.jsonc` binds the deployment's Worker twice, by entrypoint: `API`,
its `AuthPages` entrypoint, which says what a token is and answers the pages'
calls, a person's, so none is recorded as an agent's (API.md §5.48); and
`TOKENS`, its `Tokens` entrypoint. The deployment's
Worker binds this one back (`AUTH`), and Cloudflare refuses a binding to a
Worker that does not exist. Putting each Worker's secrets first makes both,
empty, as `wrangler secret` makes a Worker where there is none, so on a new
account neither first deploy waits on the other: the deployment's, then
this one.

The schema is Better Auth's, written from the Worker's own options by
`node --experimental-strip-types scripts/migrations.ts` as the next file of
`migrations/`, holding only what the ones before lack. 0003 is the rate
limits' table.

## Deploy

```sh
pnpm deploy:auth --migrate
```

`scripts/deploy.ts`: the waiting D1 migrations applied first (`--migrate`;
each adds, so the running version is unaffected), then the new version
uploaded, checked at 0% of the traffic through a version override — its
OAuth metadata, key set and sign-in page — for up to three minutes while it
reaches every location, and only then deployed; checked again, and the
previous version put back if it fails. Deploy the deployment's Worker first
where both change: this one names its `AuthPages` and `Tokens` entrypoints.

To undo a deploy: `pnpm --filter @plovent/auth exec wrangler rollback
<version> --message "<why>"`, the version the deploy printed. D1 is not rolled
back with it: a migration only adds, so an earlier version reads it as before.
D1 Time Travel restores the database itself (`docs/recovery.md`).

## The app

`src/app.ts` serves the app (`apps/app`), built by Vite and copied into
`dist/public/` by `scripts/build.mjs`, which wrangler runs before `dev` and
`deploy`. Every request is the Worker's first (`run_worker_first`), as the
app's page needs a person signed in, but its hashed scripts, styles and
fonts under `/_app/`, kept a year, and the player's under `/assets/`.

- **The page** is the app's one `index.html` at `/` and every path that is
  none of the Worker's own pages, letters, digits, `-` and `_` (the app's
  install page is `/install`, as `/setup` is the Worker's), its meta tags
  filled: the deployment's origin, and `/sign-in` to sign in again. It asks
  the API at this origin's `/v0`, and warns a person not yet set up to sign
  in again (`/api/auth/ways-in`), linking their account (`/account`). Its CSP
  lets in this origin alone, and inline styles, which its charts set custom
  properties with.
- **Its calls** pass to the API as the person, as the recordings pages' do:
  a token of their own for each, five minutes long, its audience `/v0`,
  `purpose: "app"`, carrying the person's reads and projects. The API takes
  it on `GET /v0`, `POST /v0/query`, and reading flags (`GET /v0/flags`, one
  by its key, and its `activity`) and experiments (`GET /v0/experiments`, one
  by its id, and its `results`; their shared metrics and holdouts, `GET
  /v0/experiment_saved_metrics` and `/v0/experiment_holdouts`, each one by
  its id), an issue's AI diagnosis, event names,
  annotations and the bot audit, and, since 2026-11-10, property names
  (`GET /v0/properties`), SQL (`POST /v0/sql`), saved insights (`GET
  /v0/insights`, one by its id or short id, and its `answer`) and dashboards
  (`GET /v0/dashboards`, one by its id), and, since 2026-12-15, alerts
  (`GET /v0/alerts`, one by its id, its `live` reading and its
  `destinations`), and error tracking's channels, threshold and spike
  detection (`GET /v0/error_tracking/destinations`, `/threshold_config`,
  `/spike_detection_config`), alone (`APP_READS` in
  `@plovent/api/app-calls`, `apps/edge-self/src/app-page.ts`).
  A call from another site, by `Sec-Fetch-Site`, or a question that is not
  JSON is refused; a lapsed session answers 401, and the page sends the
  person to sign in and back.
- **Its changes** (`src/changes.ts`, since 2026-11-10): an issue resolved,
  suppressed or reopened and its severity set (`PATCH
  /v0/error_tracking/issues/{id}`, `status` and `severity` alone), an issue
  diagnosed again (`POST …/{id}/diagnosis`), and a flag turned on or off
  (`POST /v0/flags/{key}/enable`, `/disable`, with `expected_version` and
  `reason` alone); and, since the same day, an insight saved (`POST
  /v0/insights`: `name`, `description`, `question` and `display`), changed
  or deleted (`PATCH /v0/insights/{id}`, those and `deleted`), a dashboard
  made or duplicated (`POST /v0/dashboards`: `name`, `description`,
  `use_dashboard`, `duplicate_tiles`), renamed, described, filtered,
  arranged or deleted (`PATCH /v0/dashboards/{id}`: `name`, `description`,
  `filters`, `tiles` and `deleted`), an insight put on it (`POST
  …/{id}/create_insight_tile`, `insight`), a note put on it or changed
  (`…/create_text_tile`, `body` and `layouts`; `…/update_text_tile`,
  `tile_id` and `body`) and a tile taken off (`POST …/{id}/delete_tile`,
  `tile_id`); an experiment changed or deleted (`PATCH
  /v0/experiments/{id}`: `name`, `description`, `metrics`,
  `metrics_secondary`, `variants`, `rollout_percentage`, `cookieless`,
  `max_duration_days`, `running_time_calculation`, `saved_metrics`,
  `holdout_id`, `stats`, `baseline`, `version` and `deleted`), made a draft
  again (`POST …/{id}/reset`), copied (`POST …/{id}/duplicate`, `name` and
  `feature_flag_key`), archived (`POST …/{id}/archive`,
  `disable_feature_flag`, which needs `feature_flag:write` too) or brought
  back (`POST …/{id}/unarchive`), and its shared metrics and holdouts made,
  changed or deleted (`POST /v0/experiment_saved_metrics`, `PATCH` and
  `DELETE …/{id}`: `name`, `description` and `metric`;
  `/v0/experiment_holdouts` alike: `name`, `description` and
  `exclusion_percentage`), with `experiment:write`; and, since 2026-12-15,
  a live alert made or changed (`POST /v0/alerts`, `PATCH
  /v0/alerts/{id}`: `name`, `enabled`, `calculation_interval`, `live`,
  `skip_weekend`, `schedule_restriction`, `snoozed_until`,
  `notify_resolve` and `renotify_interval_minutes`), any alert deleted or
  tested (`DELETE /v0/alerts/{id}`, `POST …/{id}/test-delivery`), with
  `alert:write`, and a channel of its own added or taken off (`POST
  …/{id}/destinations`: `type`, `webhook_url` and `email_addresses`;
  `POST …/{id}/destinations/delete`, `hog_function_ids`), with
  `hog_function:write` too; and error tracking's channels made, changed,
  tested or deleted (`POST /v0/error_tracking/destinations`: `type`,
  `name`, `events`, `webhook_url`, `email_addresses` and `inputs`; `PATCH`
  and `DELETE …/{id}`; `POST …/{id}/test`), with `hog_function:write`,
  never another hog function, and its threshold (`PATCH
  /v0/error_tracking/threshold_config`: `enabled`, `occurrences`,
  `visitors` and `window_minutes`) and spike detection (`PATCH
  …/spike_detection_config`: `threshold`, `multiplier` and
  `snooze_duration_minutes`), with `error_tracking:write`. A change's body is at most 64 KB,
  as a question's is, so SQL saved as an insight fits. Each with a token of
  its own, five minutes long, its audience `/v0`, `purpose: "app_change"`,
  carrying of `error_tracking:write`, `feature_flag:write`,
  `insight:write`, `dashboard:write`, `alert:write`, `hog_function:write`
  and `full_access` what the person's cap holds; an alert's change carries
  too what its question reads, `query:read` and `sql:read` where held, on
  that route alone. The API takes it on those routes alone, as the
  person: without full access, held to the project's agent policy as an
  assistant they signed in is, so a suppression, or a flag past the
  policy's limits, or a change to an insight or a dashboard someone else
  made, becomes a change request (202) where the project has approvals on,
  and the page links to it. The page offers a change only
  where its `plovent-changes` meta tag names the scope (`none` for a
  person who holds neither). From the page alone, as proxy secrets are:
  `Sec-Fetch-Site`, the deployment's own `Origin`, and a JSON body naming
  no other field (400).
- **Its proxy secrets** (`src/proxy-secrets.ts`,
  API.md §8): `GET /v0/tokens`, `POST /v0/tokens` from `{ "label": "…" }`
  and an `expires_at` where it names one (never, unless it does), sent on
  as `"scopes": ["capture:proxy"]`, and `DELETE
  /v0/tokens/{id}`, for a person whose cap holds `token:write` and
  `project:write` (403 `missing_scope` otherwise, and the Install screen
  shows the API's way instead). Each with a token of its own, five minutes
  long, its audience `/v0/tokens`, `purpose: "proxy_secrets"`, which the API
  takes for proxy secrets alone. A change must carry the deployment's own
  `Origin` besides `Sec-Fetch-Site`, as the approval page's decision does.
  A cap holds those two, which OAuth never offers, where `/setup` names
  them, or `admin`, and its maker's token holds them; for the owner and
  someone signed in as a token, where the token holds them; for Access,
  where `ACCESS_SCOPES` or a group gives them. Holding them, with full
  access or without, is not holding everything (A cap, and everything,
  above).
- The deployment's own Worker sends a browser opening its `/` here; anything
  else asking it `/` is told its health, as before.

## The recordings pages

`src/recordings.ts` serves the pages; `player/` is the browser side. The
player is rrweb's own Replayer, the recorder's release (2.1.6, which moves
with `@rrweb/record` in `pnpm-workspace.yaml`), bundled with the player and
fflate's gunzip into the Worker's own assets by `scripts/build-player.mjs`:
`dist/public/assets/recordings.js` and `.css`, served at `/assets/`, never
from a CDN. `wrangler dev` and `wrangler deploy` run the build first
(`wrangler.jsonc`'s `build`); so does the tests' config.

- **As the person.** Each call the pages make asks the API with a token of
  their own: five minutes long, `purpose: "recordings"`, its audience
  `/v0/recordings`, carrying `session_recording:read` and the person's
  projects. A person whose cap lacks the scope, or who does not act on the
  project, is told so, and no token is made. The API reads recordings with
  it and nothing else.
- **In the browser.** The blocks come as the API stores them, gzip behind
  their lengths, through `/recordings/{id}/snapshots`, and are inflated as
  each arrives (`player/blocks.ts`), each compressed event as PostHog's
  player inflates it (`player/events.ts`). The page yields every 50 ms, and
  plays from the first full snapshot while the rest arrives.
- **CSP.** A nonce for the one module script, no `unsafe-eval`, and
  `frame-ancestors 'none'`. The recorded page is rebuilt in an iframe
  sandboxed `allow-same-origin` alone, with no script of it running, and it
  inherits the page's CSP: what a recorded page shows is let in, from any
  https origin, and nothing it could run.

## Watching it

`observability.issues` is on: an uncaught exception, a failed request or a
logged error becomes a Workers Issue, which the account's notification policy
emails (`scripts/notifications.ts`).

## Tests

`pnpm vitest run --project auth`: in workerd, on D1, the whole authorization
an MCP client drives, by each way in, against a stand-in API holding a few
tokens and a stand-in `Tokens` entrypoint whose tokens a test revokes; the
consent and approval pages; and the rate limits, by address.

```sh
pnpm --filter @plovent/auth typecheck   # the Worker, and player/ as browser code
pnpm exec vitest run --project auth     # in workerd, on D1, against a stand-in API
node apps/auth/tests/player/check.mjs   # the recordings pages in Chromium, under wrangler dev
```

The real-browser check runs this Worker and a stand-in API holding real
recordings (`tests/player/api.ts`) under `wrangler dev` on port 8931, with
Playwright's Chromium from `apps/site`; `PLAYER_CHECK_BROWSER=webkit` runs it
in WebKit. Setting the Worker up (D1, secrets, Cloudflare Access) is in
`wrangler.jsonc` and API.md §9.
