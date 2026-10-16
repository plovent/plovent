# Recovering a deployment

How to put back what a deployment lost or broke, place by place: the
Workers' code, the Durable Objects, the auth Worker's D1 database, the
Iceberg tables, and what R2 and Pipelines keep. Each is run by hand, by
whoever runs the deployment, signed in as wrangler is. Written 2026-10-16
from Cloudflare's documentation as it stood then; nothing here has been
rehearsed on the test deployment yet (`research/follow-ups.md`).

Read §1 before any restore.

## 1. First: a restore undoes erasures

Every restore below puts data back as it was at a point in time. An erasure
made after that point (API.md §7.4) is undone with it: the person's objects,
rows, files and recordings come back.

- **plovent cannot redo it for you.** Once the daily job reports an erasure
  done, the queue keeps when and how many, not who (`research/dpa-erasure.md`
  §1). `GET /v0/erasures`'s `recent` says when each completed.
- **So restore as little as you can, to a point after the last erasure.** One
  object, one table, rather than everything.
- **Where a restore must go back past an erasure,** send the erasure again,
  with `POST /v0/persons/erase` and the distinct id the controller's own
  record of the request holds, before anyone reads the restored data. Tell
  the controller: the DPA's timeline assumes no restore.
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
| `ISSUES` | `issues:<project>` | Error tracking's issues and rules, symbol sets, the Cloudflare connection |
| `DESTINATIONS` | `destinations:<project>` | Destinations' health, logs and metrics |
| `WAREHOUSE`, `BATCH_EXPORTS` | `warehouse:<project>`, `batch-exports:<project>` | Imports and views; batch exports |
| `ROLLUP_CURSOR`, `HEALTH` | `cursor`, `health` | Rebuilt by the cron as it runs: never worth restoring |
| `PERSON`, `GROUP` | one an id | A person, a group: many objects, and the tables already hold what they sent |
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
  back into every query (§1).
- **Past Pipelines' appends**, the rows that arrived since are gone from the
  table: nothing sends them again.
- **The derived tables** (`person_event_daily`, `event_counts_15m`,
  `person_event_first`, `person_event_revenue`) are rebuilt rather than
  rolled back: `scripts/rebuild_rollup.py`, and the cron's reconciliation.
- **Cached answers** keep the newer state for up to an hour (API.md §3.8).

## 6. R2

R2 keeps no versions: an object deleted or written over is gone, and none of
what the deployment keeps there can be brought back from R2 itself:
recordings' blocks (`recordings/`, which lifecycle rules expire), source maps
(`symbolsets/`), exports (`exports/`, a day), the activity record's archive
(`activity/<project>/`), and the tables' files, which the catalog manages
(§5).

A copy kept elsewhere, with rclone or `aws s3 sync` and an R2 token, is the
controller's own, and outside every erasure (`research/dpa-erasure.md` §3).
A bucket lock would keep objects from being deleted at all, which is what an
erasure and a recording's expiry do: never lock `recordings/`.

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
pnpm check:deployment --quick --auth --url https://<auth worker>
```

Then `GET /v0/health` for the heartbeats, and §1's erasures sent again where
a restore went back past them.
