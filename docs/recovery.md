# Recovering a deployment

How to put back what a deployment lost or broke, place by place: the
Workers' code, the Durable Objects, the auth Worker's D1 database, the
Iceberg tables, and what R2 and Pipelines keep, the daily backup among it.
Each is run by hand, by whoever runs the deployment, signed in as wrangler
is. Written 2026-10-16 from Cloudflare's documentation as it stood then;
nothing here has been rehearsed on the test deployment yet, but the restore
from the backup on local tables (`research/follow-ups.md`).

Read §1 before any restore.

## 1. First: a restore undoes erasures

Every restore below puts data back as it was at a point in time. An erasure
made after that point (API.md §7.4) is undone with it: the person's objects,
rows, files and recordings come back.

- **So restore as little as you can, to a point after the last erasure.** One
  object, one table, rather than everything. `GET /v0/erasures`'s `recent`
  says when each completed.
- **After any restore of a table** (§5's rollback, §6's from the backup),
  and before anyone reads it, apply the erasures done since again:

  ```sh
  uv run scripts/erase.py --account <account> --bucket <bucket> --token-file infra/.catalog-token \
    --reapply https://<worker>/_plovent/erase --queue-token-file <ERASURE_TOKEN file> [--dry-run]
  ```

  Once the daily job reports an erasure done, the queue keeps not who it
  was but their tombstones: a SHA-256, over a salt of the queue's own, of
  each person id it erased by and of the rollup's and heatmaps' keys made
  from one, with what the erasure reached: what arrived by ten minutes
  after it was asked for (API.md §7.4). `--reapply` reads them and
  deletes, from every table erasure reaches — events, the rollup, firsts,
  revenue, `persons`, overrides, distinct ids, heatmaps, recordings' rows
  and console lines — each row whose own hash is one of them and that
  arrived by then, as the daily job deleted them, then rewrites the files, as an
  erasure does. A visitor who came back since, a new person under the same
  id, keeps their rows. It says what it found, table by table; where
  nothing was restored it finds nothing, and run twice it finds nothing
  more. A dry run changes nothing.
- **How long that holds.** Tombstones are kept as long as a restore could
  bring the rows back: 8 days after the erasure was done (the tables' week
  of snapshots and a day), or with the daily backup its copies' days and
  R2's day besides, 30 at the default 21. The same days bound every restore
  here, so one within them is covered. Not covered: an erasure done before
  the deployment ran a version that keeps tombstones (none before
  2026-11-12 does), and a restore from a copy of your own older than those
  days. For those, send the erasure again with
  `POST /v0/persons/erase`, once for *each* distinct id the first erasure
  answered (`erased.distinct_ids`: keep that answer with the controller's
  record of the request): one id no longer finds the rest, as the person's
  objects, which tied their ids together, were wiped.
- **What tombstones do not reach: Durable Objects.** They undo a restore
  of the tables alone. A `PERSON` pool restored past an erasure (§3) holds
  the person again, their properties, distinct ids and merges: nothing can
  look a cell up by a hash, so the erasure is sent again by each of their
  distinct ids, as above, which wipes the cells and hides and queues the
  rest. Rows a restored cell sends to the tables before that are taken out
  by the next `--reapply`. A project's flags or issues object restored past
  one brings back a static cohort's member or an error's link to them, and
  is put right the same way. Recordings' blocks are in neither a snapshot
  nor the backup: none comes back.
- **Tell the controller** where a restore went back past an erasure: the
  DPA's timeline assumes none.
- **Never restore the cookieless salts** (the `COOKIELESS` object `salts`): a
  salt brought back ties stored hashes to addresses again
  (`research/dpa-erasure.md` §5).
- **Never restore the token object** (`TOKENS`, `tokens`): it brings back
  every token revoked since. Issue new ones instead (API.md §8).
- **Nor the erasure queue** (`ERASURE_QUEUE`, `queue`): it loses the
  erasures asked for since.

## 2. A deploy that went wrong: the Worker's code

`pnpm deploy:edge-self` and `pnpm deploy:auth` (`scripts/deploy.ts`) check a
version at 0% of the traffic and put the previous one back themselves where
it fails. For a problem found later:

```sh
pnpm --filter @plovent/edge-self exec wrangler deployments list
pnpm --filter @plovent/edge-self exec wrangler rollback <version-id> --message "<why>"
```

A rollback is a new deployment of that version at 100%, at once, its code
and configuration as they were. Any of the last 100 versions. It does not
roll back:

- **A Durable Object class added, renamed or deleted** since: Cloudflare
  refuses a rollback across one. `HealthDO`, added 2026-10-16, is one: no
  rollback goes back before it.
- **What the bindings hold**: Durable Objects' storage, D1's rows, R2's
  objects, Pipelines' streams (below). A version that binds something since
  deleted cannot be rolled back to.
- **The cron**: triggers are the Worker's, not a version's. `wrangler
  triggers deploy` from the config you want.

During a deploy's check, while two versions share the deployment, `wrangler
secret put` deploys a version of its own at once: use `wrangler versions
secret put`, or wait.

## 3. Durable Objects: point-in-time recovery

Each object's SQLite storage, its key-value storage included, can be put
back to any point in the last 30 days, by the object itself
(`ctx.storage.getBookmarkForTime`, `onNextSessionRestoreBookmark`, then
`ctx.abort()` to restart restored). The call returns a bookmark from just
before the restore: restoring to that undoes it. It is per object, not per
namespace, and not available in local development.

**Try the product's own undo first.** A flag, experiment or cohort changed:
`POST /v0/activity/{id}/revert` (API.md §5.45). An insight, dashboard,
notebook or playlist deleted: its restore (§5.28, §5.31, §5.32). These keep
the record, and never touch erasures.

**Which object holds what**, by the name its namespace gives it:

| Object | Name | Holds |
| --- | --- | --- |
| `FLAGS` | `flags:<project>` | Flags, cohorts, experiments, surveys, the project's settings, the activity record, evaluations |
| `LIBRARY` | `library:<project>` | Insights, dashboards, alerts, subscriptions, annotations, notebooks, playlists, endpoints, skills, prompts |
| `ISSUES` | `issues:<project>`; `issue-shard:32:<slot>:<project>`, 32 a project | The project's error tracking rules and settings, symbol sets, the Cloudflare connection; each shard, the issues that live in it |
| `DESTINATIONS` | `destinations:<project>` | Destinations' health, logs and metrics |
| `WAREHOUSE`, `BATCH_EXPORTS` | `warehouse:<project>`, `batch-exports:<project>` | Imports and views; batch exports |
| `ROLLUP_CURSOR`, `HEALTH` | `cursor`, `health` | Rebuilt by the cron as it runs: never worth restoring |
| `PERSON` | `pp:1024:<slot>:<project>`, 1,024 pools a project | Each pool, about a thousandth of the project's people: their properties, distinct ids and merges. Restoring one puts every person in it back as they were, so it undoes each erasure, merge and property change of any of them since, not one person's, and no tombstone finds a cell: each person erased since is erased again by their distinct ids (§1); the tables already hold what they sent |
| `GROUP` | `gp:1024:<slot>:<project>`, 1,024 pools a project | Each pool's groups' properties, which the tables already hold: restoring one puts every group in it back |
| `TOKENS`, `COOKIELESS`, `ERASURE_QUEUE` | `tokens`, `salts`, `queue` | Never: §1 |

**No object takes a restore yet** (`research/follow-ups.md`). One takes a
method, deployed for the restore and removed after:

```ts
// In the object's class (FlagsDO, LibraryDO and the rest are subclassed in
// apps/edge-self/src/index.ts, where it can go):
async restoreTo(at: number): Promise<void> {
	const bookmark = await this.ctx.storage.getBookmarkForTime(at);
	const undo = await this.ctx.storage.onNextSessionRestoreBookmark(bookmark);
	// The way back, should this be wrong: restoring to `undo` reverses it.
	console.log("restored", JSON.stringify({ object: this.ctx.id.name, to: bookmark, undo }));
	this.ctx.abort("restored to an earlier point");
}

// And in the Worker's fetch, before the API: ADMIN_TOKEN's, as a break-glass use.
if (pathname === "/_plovent/restore" && request.method === "POST" && env.ADMIN_TOKEN && authorized(request, env.ADMIN_TOKEN)) {
	const { name, at } = (await request.json()) as { name: string; at: string };
	// The object restarts as it restores, so the call itself fails: that is the restore.
	await env.FLAGS.getByName(name).restoreTo(Date.parse(at)).catch(() => undefined);
	return new Response(null, { status: 202 });
}
```

Then, with the object's name and the time to go back to:

```sh
pnpm --filter @plovent/edge-self exec wrangler tail plovent-test --format json > restore.log &
curl -X POST https://<worker>/_plovent/restore -H "authorization: Bearer $(cat <admin token file>)" \
  -d '{"name": "flags:default", "at": "2026-10-16T09:00:00Z"}'
```

Keep the `undo` bookmark the log line holds, take both pieces of code out
again, and deploy. Whether an object's alarm comes back with its storage is
not documented: `GET /v0/health` shows an alarm that should be set and is
not, and the object's next write sets it again.

## 4. D1: the auth Worker's database

Time Travel puts the whole database back to any minute of the last 30 days
(7 on Workers Free), in place:

```sh
pnpm --filter @plovent/auth exec wrangler d1 time-travel info plovent-test-auth --timestamp=<unix seconds>
pnpm --filter @plovent/auth exec wrangler d1 time-travel restore plovent-test-auth --bookmark=<bookmark>
```

The restore prints the bookmark from before it: restoring to that undoes it.
Queries in flight are cancelled. What it means here:

- **People, passkeys, sessions, OAuth clients, consents and refresh tokens**
  come back as they were, and accounts made since are gone. A person deleted
  for a revoked API token comes back, and goes again at their next consent
  or token: the token is still revoked (API.md §9).
- **Access tokens issued since stay good** until their hour ends: the MCP
  endpoint checks signatures, not the database.
- **The signing keys** (`jwks`) come back too: past a rotation, tokens
  signed with the newer key fail at the endpoint until they expire.
- **Migrations**: `d1_migrations` comes back with the rest, so one applied
  since is waiting again: `pnpm deploy:auth --migrate`, or `wrangler d1
  migrations apply plovent-test-auth --remote`.

## 5. The tables: Iceberg snapshots

Every commit to a table makes a snapshot: Pipelines' appends, the daily
job's rewrites, the Worker's equality deletes. `infra/provision.sh` has the
catalog expire snapshots older than 7 days, keeping the last: a week to go
back in. Spark reaches them, as the daily job's scripts do, with a catalog
token that can write (`scripts/r2_spark.py`):

```python
# uv run --python 3.12 --with pyspark==4.1.3 python, from the repository's root
from scripts.r2_spark import session
spark = session("<account>", "<bucket>", open("infra/.catalog-token").read().strip(), "restore")
spark.sql("SELECT committed_at, snapshot_id, operation FROM plovent.events.snapshots ORDER BY committed_at").show(50, False)
spark.sql("SELECT count(*) FROM plovent.events TIMESTAMP AS OF '2026-10-16 09:00:00'").show()
spark.sql("CALL r2.system.rollback_to_snapshot('plovent.events', <snapshot_id>)")
```

`rollback_to_snapshot` (or `rollback_to_timestamp`) makes the older snapshot
current; the newer ones stay until they expire, so `set_current_snapshot`
goes forward again within the week.

- **Past an erasure**, rows the daily job removed or the Worker hid come
  back into every query: run §1's `scripts/erase.py --reapply` after it,
  before anyone reads the table.
- **Past Pipelines' appends**, the rows that arrived since are gone from the
  table: nothing sends them again.
- **The derived tables** (`person_event_daily`, `event_counts_15m`,
  `person_event_first`, `person_event_revenue`) are rebuilt rather than
  rolled back: `scripts/rebuild_rollup.py`, and the cron's reconciliation.
- **Cached answers** keep the newer state for up to an hour (API.md §3.8).

## 6. R2, and the daily backup

R2 keeps no versions: an object deleted or written over is gone, and none of
what the deployment keeps there can be brought back from R2 itself:
recordings' blocks (`recordings/`, which lifecycle rules expire), source maps
(`symbolsets/`), exports (`exports/`, a day), the activity record's archive
(`activity/<project>/`), and the tables' files, which the catalog manages
(§5). Past the tables' week of history, only the daily backup brings back
the last two, where the deployment keeps one.

A copy kept elsewhere, with rclone or `aws s3 sync` and an R2 token, is the
controller's own, and outside every erasure (`research/dpa-erasure.md` §3).
A bucket lock would keep objects from being deleted at all, which is what an
erasure and a recording's expiry do: never lock `recordings/`.

### The daily backup

Off unless a second bucket is bound as `BACKUP` (`apps/edge-self/src/backup.ts`).
After each day's run of the daily job, once its erasures' rewrite is in, the
Worker copies every object under the catalog's prefix (`__r2_data_catalog/`:
every table, its metadata, manifests, data and delete files) and the
activity record's archive (`activity/`) to the same key in the backup
bucket, over the two bindings, streamed, its metadata kept. Not
`recordings/`, `exports/` or `symbolsets/`, nor what queues and batch
exports stage. A copy is made where the backup's is missing or six days
old; nothing deletes from the backup but its lifecycle rule,
which deletes each copy `BACKUP_RETENTION_DAYS` after it was written: 21
unless set, and at most 21, which keeps an erased person out of it within
the month (`research/dpa-erasure.md` §1). A run goes a page an alarm of the
daily job's object, and ends in its heartbeat, `backup` in `GET /v0/health`,
with what it copied; two days without one that went well is an error the
hourly check logs, and Workers Issues emails (API.md §4.8).

**What it holds.** Every file in the live bucket has a copy, made again
whenever it is six days old. So a file that has left the live bucket keeps
its last copy for `BACKUP_RETENTION_DAYS` less up to seven days after it
left: 14 days at least at the default 21, and 21 at most. A file leaves
once no snapshot younger than 7 days names it: a week after it was
replaced, on a table written every day; within hours, on one written
rarely, whose last snapshot was already older. So any state from the last
two weeks can be restored whole from the backup, whatever the table; an
older one only where each of its files was copied late enough, which a dry
run of the copy below says before anything is written.

**Turning it on**, for a deployment made with `pnpm provision --bucket my-events`:

```sh
pnpm provision --bucket my-events --backup   # --backup 14 for copies that last 14 days
./infra/provision.sh --backup-only           # my-events-backup, and its lifecycle rule
./infra/verify.sh                            # the rule there, among what fails silently
```

Then uncomment `BACKUP` in `apps/edge-self/wrangler.example.jsonc`, with
`BACKUP_RETENTION_DAYS` in `vars` where it is not 21, run `pnpm configure`
again, and deploy (`pnpm deploy:edge-self`: a binding added is a version
like any other). The first run copies everything; each after, what is new,
and each live file again every six days. Never bind the live bucket as
`BACKUP`: its rule would delete the tables, and the Worker refuses a run
over one object in both, as `provision.sh` refuses the name. One backup
bucket a deployment; `infra/teardown.sh` refuses a deployment's backup as
it refuses its bucket, and deletes none.

### Restoring a table from the backup

Read §1 first: a state from before an erasure brings the person back, and
the erasure has to be sent again before anyone reads it.

Why this way. A state the backup is needed for has expired from the table's
metadata, so `rollback_to_snapshot` (§5) cannot reach it, and Basin Catalog
documents no way to register a metadata file or point a table at one. So its
files are copied back to their own keys in the live bucket, it is read
through a catalog of its own, and its rows are written into the table in one
commit, a day of arrival at a time: the table keeps its id, the Pipelines
sink that writes to it, its compaction and its snapshot expiration, and what
arrived since on other days stays. The restore is itself rolled back, within
the week, as any commit is (§5). Proven on local tables,
`scripts/test_restore_from_backup.py`; not yet on Basin.

The scripts read the S3 API's keys from `R2_ACCESS_KEY_ID` and
`R2_SECRET_ACCESS_KEY`, or make them from the catalog token,
`infra/.catalog-token`, as Cloudflare documents: the token's id and the
SHA-256 of its value. That token has to reach both buckets: one made for
all of the account's buckets does, one scoped to the live bucket alone
does not. Nothing secret is printed.

1. **The state to go back to**, the newest written before the damage, by
   the table's name (asked of the catalog) or its directory:

   ```sh
   node --experimental-strip-types scripts/restore-from-backup.ts points --bucket my-events \
     --table plovent.events --before 2026-10-09T00:00:00Z
   ```

2. **Its files, copied back** where the live bucket lacks them: the metadata
   file, its snapshot's manifest list and manifests, and every data and
   delete file they read, nothing else. A state whose files are in neither
   bucket is refused; choose a later one. The copy writes a record of what it
   put back, for step 4:

   ```sh
   node --experimental-strip-types scripts/restore-from-backup.ts copy --bucket my-events \
     --metadata <key, as points named it> --dry-run
   node --experimental-strip-types scripts/restore-from-backup.ts copy --bucket my-events \
     --metadata <key>
   ```

3. **Its rows, written back.** A dry run reads the state and says, day of
   arrival by day, its rows and the table's, and which days differ, by a
   fingerprint of their rows as well as their count; days after the state's
   last arrived since, and are not offered. Put back the days that differ,
   each whole, or with `--all` the whole table, which loses everything
   since:

   ```sh
   uv run scripts/restore_table.py --account <account> --bucket my-events --table plovent.events \
     --metadata s3://my-events/<key> --dry-run
   uv run scripts/restore_table.py --account <account> --bucket my-events --table plovent.events \
     --metadata s3://my-events/<key> --days 2026-10-01,2026-10-02
   ```

   Rows that arrive on a day while it is put back are lost with it: Pipelines
   writes to today's day, so put back past days only, or pause ingest.

4. **What was copied back, deleted again**, once written back: the catalog
   never deletes a file no snapshot named. Never one the table's current
   state reads:

   ```sh
   node --experimental-strip-types scripts/restore-from-backup.ts clean --bucket my-events \
     --record restore-<table>-v<version>.json --table plovent.events
   ```

5. **Then**, as after a rollback (§5): the derived tables' rows for those
   days rebuilt (`scripts/rebuild_rollup.py`, and the cron's
   reconciliation), cached answers allowed their hour, the erasures done
   since applied again (§1's `scripts/erase.py --reapply`, which
   `restore_table.py` and `clean` end by printing), and §8's checks.

### Restoring the activity record's archive

Its chunks are written once and never changed, so a chunk the live bucket
lost is copied back as it was, a project's or every one's:

```sh
node --experimental-strip-types scripts/restore-from-backup.ts activity --bucket my-events \
  [--project <id>] --dry-run
```

## 7. Pipelines

A row a stream accepted and then dropped, for not fitting its schema, is
gone: nothing replays it, and the SDK that sent it had its 200. `GET
/v0/health` names the pipeline and the cause (`rows_dropped`, API.md §4.8),
and the hourly check logs it, so a schema mismatch is found in an hour rather
than never. A stream deleted takes what it held: `infra/teardown.sh` refuses
the streams a deployed config binds.

## 8. After any of it

```sh
pnpm check:deployment --quick --url https://<worker> --api-token-file <file>
pnpm check:deployment --quick --auth --url https://<worker>   # its AUTH_URL: the deployment's own address unless it was given another
```

Then `GET /v0/health` for the heartbeats, and §1's `scripts/erase.py
--reapply` where a table was restored, with the erasures sent again by
distinct id where a Durable Object was.
