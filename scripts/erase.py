# /// script
# requires-python = ">=3.12"
# dependencies = ["pyspark==4.1.3"]
#
# [tool.uv]
# exclude-newer = "7 days"
# ///
"""
Erases people from plovent's Iceberg tables: every table keyed by a person.

    # The daily batch: everything the Worker has queued, in one pass.
    uv run scripts/erase.py --account <id> --bucket <bucket> \\
        --token-file infra/.catalog-token \\
        --queue https://<worker>/_plovent/erase --queue-token-file <erasure token>

    # By hand, for particular people.
    uv run scripts/erase.py --account <id> --bucket <bucket> \\
        --token-file infra/.catalog-token --person-id <uuid> [--person-id ...] [--dry-run]

    # By hand, after a restore: every erasure done lately, applied again.
    uv run scripts/erase.py --account <id> --bucket <bucket> \\
        --token-file infra/.catalog-token \\
        --reapply https://<worker>/_plovent/erase --queue-token-file <erasure token> [--dry-run]

Needs a JVM (Java 17 or 21). Run it with `--dry-run` first: it says what it
would erase, table by table, and changes nothing.

## The batch

`POST /v0/persons/erase` wipes a person's Durable Objects at once and
queues them for the tables. With `--queue`, this claims everything queued,
erases it in one pass — one rewrite of each file, however many people were in
it — and reports back what it did, in counts, which is all the queue keeps
once a request is done. A request whose people are not all gone is not
reported: it is given back, and the next batch tries again, while the rest are
done. Run it daily; GDPR allows a month, and one rewrite for a day's erasures
is much cheaper than one each.

A claim is of no more requests than a run reports back inside its time: the
queue hands over its oldest (`CLAIM_REQUESTS` in packages/person/src/queue.ts),
and they are reported done `DONE_CHUNK` a call, so each call is answered well
inside its timeout and the ones before a call that fails stay done. A purge of
more people than one claim takes drains over the runs after.

The claim names the requests and how many person ids each holds; the ids
come after it from `/ids`, 10,000 a page, however many a person had. A run
handed fewer than the claim counted erases nobody and reports nothing. The
ids reach Spark as a view, not as text in the SQL: measured on a local Spark,
300,000 ids written into a query ran its driver out of memory, and a view of
600,000 took under a second a query.

## Three operations, not one

Measured on a real deployment (research/data-residency.md §6b):

1. **Hide.** A delete file hides the rows from R2 SQL and Spark at once. The
   Worker's erase route writes one itself — an equality delete per partition
   the person is in — so by the time this runs they are usually hidden
   already; this deletes whatever is still visible, such as events that were
   in flight when the route ran. Copy-on-write rewrites the files instead,
   which is steps 1 and 2 together.
2. **Rewrite** the data files that hold hidden rows, applying the deletes —
   in every table, whatever its delete mode, since the Worker's equality
   deletes are in all four. Without this the rows stay in the live files: all
   52,690 of an erased person's events were still in R2 a day later, masked
   only by the delete file and readable by anything that reads Parquet
   directly. Only those files: an equality delete applies to every older file
   in its partition, so rewriting what it applies to would rewrite the
   partition whole, where Iceberg's `_deleted` column finds the few files a
   person is actually in — measured, 2 of 8 on a day of the test deployment.
3. **Snapshot expiration** removes the files from before the rewrite. R2 Data
   Catalog's maintenance does it when enabled, and its retention is how long an
   erased person's bytes stay in R2: a number for the DPA. This script does not
   expire snapshots itself, so as not to race the catalog's own maintenance —
   which, measured, ran about every two hours rather than hourly.

The rewrite is the cost: erasing 27 events rewrote the 54.3 MB file they were
in. Batch erasures, a day's at a time, rather than running this per request.

## Only what the erasure reaches

A person id is made from a distinct id, so the same visitor back after their
erasure is a new person under the same id (API.md §7.4), and what they send
is theirs. Each request reaches what arrived by the moment it was asked for
and the in-flight window after it, which the claim says (`arrived_by`:
`arrivedBy` in packages/person/src/queue.ts), and `/ids` says whose request
each id is. A row is deleted only where it arrived by then, by the column
that says when its data arrived: `__ingest_ts`, when Pipelines took it, for
events, people's rows, heatmaps' points and recordings' rows; the events'
own arrival for what is made from them, however late the row was written:
`ingested_at` for firsts and revenue, and `slice`, the hour their arrival
began, for the rollup — so a rollup row is the erased person's where its
hour began by then, and a visitor back inside that same hour loses that
hour's row, which reconciliation finds short and mends from the events.
Someone merged into the person is erased with them where the merge arrived
by then, reaching as far. `--reapply` matches by the same columns and the
same time, kept with each tombstone.

So rows that keep arriving under an erased id hold nothing up: they are the
new person's, and are neither deleted nor counted as left. What is left is
counted by request, and a request with nothing left is reported done
whatever another's has: a row that Pipelines took in time and committed
after this deleted, say, keeps its own request for the next run, and the
run fails, having done the rest.

## Recordings: rewritten, never deleted here

A recording is blocks in R2, a row per block in `session_replay_events`, and
its console lines in `console_logs`. Only the Worker reaches the blocks, so it
erases a person's recordings itself: their blocks deleted, then their rows and
lines hidden, at the erasure, again with the second hiding, and again when
this reports back. This rewrites the
rows it hid out of the files, as it does every table's, and deletes none: a
row still visible is one whose block is still in R2, which the Worker finds
again by that row.

Rows are counted in the files, not in what a query sees: Iceberg's `_deleted`
column keeps hidden rows in a scan, marked, so "gone" below means gone from
every live data file, not merely hidden.

## Eight tables, and everyone merged into the person

`events` by `person_id`; `person_event_daily` by `person_key`, which the
rollup is keyed on — an erasure that missed it left all 52,690 of a person's
events there; `person_event_first`, each person's first events, by
`person_id` as events are; `person_overrides` on either side;
`person_distinct_ids`, each of their distinct ids, by `person_id`; and
`persons` by `id`; and `person_event_revenue`, each revenue event once, by
`person_id` as events are. A person that was merged into another is the
same human: an override re-points their events, so they are erased with
them. The count table holds no one, and is mended by reconciliation instead.

And `heatmaps`, whose points hold no person id: only their project and their
distinct id. The person id a distinct id has alone is made from the two
(`personIdFor` in packages/ingest/src/identity.ts: UUIDv5 of
`<project>:<distinct_id>`), and an erasure names that id for each of the
person's distinct ids. So a point is theirs where the id made from its own
project and distinct id is one being erased: made here in SQL, a SHA-1 a
row, on the nights there is someone to erase. By project, so another
project's visitor of the same distinct id keeps theirs — which the Worker's
own hiding, an equality delete on `distinct_id` alone, cannot tell apart, and
leaves to this.

## Only the tables there are

Every table but `events` is looked for first, and one that is not there is
left out, of the erasure and of its report: a stream the deployment never
made, as a parked product's often is. The test deployment has neither
`person_distinct_ids` (batch exports) nor `person_event_revenue` (revenue
analytics), and the run that assumed it had the first exited 1 before
erasing anyone. Whether a table is there decides it, not `PRODUCTS`: a
parked product's table that is there holds the person's rows from when it
was offered, and an erasure is owed wherever their rows are.

## A claim given back

A run that claimed requests and then failed gives its claim back on
`/release`, so the next run — tomorrow's, or one started with
`POST /v0/erasures/run` — takes them at once. A run that dies before it can,
killed at the daily job's 30 minutes say, leaves the claim to lapse after
its six hours' lease.

## Delete files are retired too

A delete file outlives the rows it deleted — Iceberg retires one only when
nothing older in its partition is left, and an equality delete holds the ids
it deletes. So once a partition's files hide no row, read at one pinned
snapshot, every delete file in it is removed from the table, and expiration
then takes them out of R2 with everything else. A partition where something
was hidden again meanwhile keeps its deletes for the next run.

## After a restore: `--reapply`

A table rolled back a snapshot, or written back from the daily backup
(docs/recovery.md), holds again the rows of everyone erased since the point
it went back to, and the queue forgot who they were when their erasure was
done. What it kept is their tombstones: SHA-256, over a salt of its own, of
each person id it erased by and of the rollup's and the heatmaps' keys made
from one (`tombstoneHashes` in packages/person/src/queue.ts), each with when
its erasure was done, for as long as a restore could bring the rows back.
`--reapply` reads them from the Worker a page at a time, with the salt, and
deletes from every table the rows whose own hash, made the same way of the
column the table keeps a person by, is one of them — recordings' rows and
console lines too, whose blocks the erasure deleted and no restore brings
back — then rewrites what it hid out of the files, as an erasure does.

Only what arrived before its erasure was done: nothing an erasure took out
arrived after, and a visitor who came back since is a new person under the
same id, whose rows stay. So a run where nothing was restored finds nothing,
and a second run after one that did finds nothing more. It names nobody and
can name nobody: it never holds an id, only whether a row's hash is kept.

## Where it runs

`containers/daily/` packs this, and `compact_rollup.py` after it, with a JVM
and the Iceberg jars as a Cloudflare Container, which the Worker's cron starts
every day at 03:00 UTC — so erasure needs nothing outside the deployment's own
account.

## Before this: the person's Durable Objects

`PersonDO` holds their properties and distinct ids, and only a Worker can reach
it. `POST /v0/persons/erase` with any of their distinct ids wipes those
objects and answers with the `--person-id`s to pass here — every id the tables
may know the person by.

"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import re
import sys
import time
import urllib.request
import uuid
from pathlib import Path

from r2_spark import session

TABLES = (
    "events",
    "person_event_daily",
    "person_event_first",
    "person_overrides",
    "person_distinct_ids",
    "persons",
    # Kept by reconciliation where the deployment streams revenue events
    # (`packages/rollup/src/revenue.ts`).
    "person_event_revenue",
    # Points, by the person id made from each one's project and distinct id.
    "heatmaps",
)

# Every deployment's: the one table not looked for first.
REQUIRED = ("events",)

# Hidden rows rewritten out of the files, but never deleted here: a
# recording's blocks are in R2, which only the Worker reaches, so it hides a
# recording's rows once their blocks are gone — and a row this deleted
# would leave its block where nothing could find it.
HIDDEN_ONLY = ("session_replay_events", "console_logs")


def person_key(person_id: str) -> str:
    """`personKeyFor` in packages/schema/src/person.ts: the XOR of the id's halves."""
    raw = uuid.UUID(person_id).bytes
    return bytes(a ^ b for a, b in zip(raw[:8], raw[8:])).hex()


# The TypeScript implementation's own test vectors: a key computed differently
# here would erase someone else's rollup rows, or nobody's.
assert person_key("0192f3a1-5b2c-7d3e-8f40-a1b2c3d4e5f6") == "8ed2521398f898c8"
assert person_key("932979b4-65c3-4424-8467-0b66ec27bc22") == "174e72d289e4f806"


# The namespace person ids are made in: `PERSON_ID_NAMESPACE` in packages/ingest/src/identity.ts.
PERSON_ID_NAMESPACE = uuid.UUID("932979b4-65c3-4424-8467-0b66ec27bc22")


def person_id_for(project: str, distinct_id: str) -> str:
    """`personIdFor` in packages/ingest/src/identity.ts: the person id a distinct id has alone."""
    return str(uuid.uuid5(PERSON_ID_NAMESPACE, f"{project}:{distinct_id}"))


def visitor_key(person_id: str) -> str:
    """
    A person id's 30 hex digits that are its hash's: without the version digit
    and the variant's, which UUIDv5 sets over the SHA-1 it is made from. What
    a heatmap's point is matched by (`HEATMAP_KEY`).
    """
    digits = uuid.UUID(person_id).hex
    return digits[:12] + digits[13:16] + digits[17:]


# The TypeScript implementation's own test vector (identity.test.ts).
assert person_id_for("1", "test") == "246f7a43-5507-564f-b687-793ee3c2dd79"
assert visitor_key("246f7a43-5507-564f-b687-793ee3c2dd79") == "246f7a43550764f687793ee3c2dd79"

# A heatmap's point's `visitor_key`, from its project and distinct id: the same
# digits of the same SHA-1, of the namespace's bytes and `<project>:<distinct_id>`.
_HEATMAP_SHA1 = (
    f"sha1(concat(unhex('{PERSON_ID_NAMESPACE.hex}'), "
    "CAST(concat(project_id, ':', distinct_id) AS BINARY)))"
)
HEATMAP_KEY = (
    f"concat(substr({_HEATMAP_SHA1}, 1, 12), substr({_HEATMAP_SHA1}, 14, 3), "
    f"substr({_HEATMAP_SHA1}, 18, 15))"
)


# Whose each person id is, and what their erasure reaches: its request, none
# for one erased by hand, and the time what is theirs arrived by, UTC.
Whose = dict[str, tuple[str, dt.datetime]]


def people(spark, view: str, whose: Whose) -> None:
    """
    These people as a view, which the SQL below reads by name: each one's id,
    rollup key and heatmaps' key, what their erasure reaches and whose request
    it is. Named apart from every table's columns, as a subquery reads its
    own names first.
    """
    spark.createDataFrame(
        [
            (i, person_key(i), visitor_key(i), by, request)
            for i, (request, by) in sorted(whose.items())
        ],
        "erased_id STRING, erased_key STRING, erased_visitor STRING, "
        "erased_by TIMESTAMP_NTZ, erased_request STRING",
    ).createOrReplaceTempView(view)


# The people being erased, as `people` makes them.
ERASED = "erased"

# Where each table keeps a person: its columns that do, as SQL; which of a
# person's forms they hold (`people`); and the column that says when the
# row's data arrived — the events' own arrival for what is made from them,
# however late the row was written, as expire_signals.py reads them. What an
# erasure deletes, and what `--reapply` matches, both by this.
KEPT_BY = {
    "events": (("person_id",), "id", "__ingest_ts"),
    "person_event_daily": (("person_key",), "key", "slice"),
    "person_event_first": (("person_id",), "id", "ingested_at"),
    "person_overrides": (("person_id", "from_person_id"), "id", "__ingest_ts"),
    "person_distinct_ids": (("person_id",), "id", "__ingest_ts"),
    "persons": (("id",), "id", "__ingest_ts"),
    "person_event_revenue": (("person_id",), "id", "ingested_at"),
    "heatmaps": ((HEATMAP_KEY,), "visitor", "__ingest_ts"),
    "session_replay_events": (("person_id",), "id", "__ingest_ts"),
    "console_logs": (("person_id",), "id", "__ingest_ts"),
}


def where(table: str) -> str:
    """The rows of `table` that belong to the people in `ERASED`, of those that arrived by what their erasure reaches."""
    columns, form, arrived = KEPT_BY[table]
    return " OR ".join(
        f"EXISTS (SELECT 1 FROM {ERASED} WHERE erased_{form} = {column} AND {arrived} <= erased_by)"
        for column in columns
    )


def left_by_request(spark, namespace: str, table: str) -> dict[str, int]:
    """The erased people's rows still in the table's live files, hidden or not, by whose request they are."""
    columns, form, arrived = KEPT_BY[table]
    match = " OR ".join(f"{column} = erased_{form}" for column in columns)
    # `_deleted` keeps the rows a delete file hides in the scan, as `count` does.
    rows = spark.sql(
        f"SELECT erased_request AS request, count(*) AS n, count_if(_deleted) AS hidden "
        f"FROM r2.{namespace}.{table} JOIN {ERASED} ON ({match}) AND {arrived} <= erased_by "
        f"GROUP BY erased_request"
    ).collect()
    return {row["request"]: row["n"] for row in rows}


# The tombstones a `--reapply` matches rows by, as a view: each hash, and what its erasure reached.
TOMBSTONES = "tombstones"


def tombstone_hash(salt: str, value: str) -> str:
    """`tombstoneHashes` in packages/person/src/queue.ts: SHA-256 of the salt and then the value, as hex."""
    return hashlib.sha256((salt + value).encode()).hexdigest()


# The TypeScript implementation's own test vector (queue.test.ts): made
# differently here, a row's hash would be nobody's tombstone.
assert (
    tombstone_hash("5a" * 32, "246f7a43-5507-564f-b687-793ee3c2dd79")
    == "2847fcb0ec80273cbc07aa1e87b79df62f0c4626ce4954b6453ebb992410a6f1"
)


def entombed(table: str, salt: str) -> str:
    """The rows of `table` a tombstone in `TOMBSTONES` matches, of those that arrived by what its erasure reached."""
    columns, _, arrived = KEPT_BY[table]
    return " OR ".join(
        f"EXISTS (SELECT 1 FROM {TOMBSTONES} WHERE tomb_hash = sha2(concat('{salt}', {column}), 256) "
        f"AND {arrived} <= tomb_at)"
        for column in columns
    )


def count_entombed(spark, namespace: str, table: str, salt: str) -> tuple[int, int]:
    """The rows a tombstone matches still in the table's live files: (visible, hidden by a delete file)."""
    row = spark.sql(
        f"SELECT count_if(NOT _deleted) AS visible, count_if(_deleted) AS hidden "
        f"FROM r2.{namespace}.{table} WHERE {entombed(table, salt)}"
    ).collect()[0]
    return row["visible"] or 0, row["hidden"] or 0


def tombstones_of(queue: str, token: str) -> tuple[str | None, list[dict]]:
    """Every tombstone the queue keeps, a page at a time, and the salt they were made with."""
    salt: str | None = None
    found: list[dict] = []
    after = None
    while True:
        page = queue_call(queue + "/tombstones", token, {"after": after})
        if page["salt"] is not None and salt not in (None, page["salt"]):
            raise RuntimeError("the queue's salt changed between its pages")
        salt = page["salt"] or salt
        found.extend(page["tombstones"])
        after = page["next"]
        if after is None:
            return salt, found


def reapply(spark, ns: str, salt: str, tombstones: list[dict], dry_run: bool) -> tuple[int, dict]:
    """
    Deletes again, from every table there is, the rows these tombstones
    match. Returns an exit code and what it found, in counts.
    """
    spark.createDataFrame(
        [
            (t["hash"], dt.datetime.fromtimestamp(t["at"] / 1000, dt.UTC).replace(tzinfo=None))
            for t in tombstones
        ],
        "tomb_hash STRING, tomb_at TIMESTAMP_NTZ",
    ).createOrReplaceTempView(TOMBSTONES)
    tables = present(spark, ns, tuple(KEPT_BY))
    before = {table: count_entombed(spark, ns, table, salt) for table in tables}
    report = {
        "tombstones": len(tombstones),
        "rows": {t: sum(n) for t, n in before.items()},
        "rewritten_files": 0,
        "delete_files_retired": 0,
    }
    for table in tables:
        visible, hidden = before[table]
        print(
            f"{table:22} {visible + hidden:>9} rows an erasure had taken out are back in its files"
        )
    if not any(report["rows"].values()):
        print("nothing an erasure took out is back: nothing to re-apply")
        return 0, report
    if dry_run:
        print("dry run: nothing changed")
        return 0, report
    for table in tables:
        visible, hidden = before[table]
        if visible > 0:
            spark.sql(f"DELETE FROM r2.{ns}.{table} WHERE {entombed(table, salt)}")
        if visible + hidden > 0:
            done = rewrite_hidden(spark, ns, table)
            report["rewritten_files"] += done["rewritten_files"]
            report["delete_files_retired"] += done["delete_files_retired"]
    after = {table: sum(count_entombed(spark, ns, table, salt)) for table in tables}
    left = {table: n for table, n in after.items() if n}
    if left:
        print(f"STILL IN THE FILES: {left}", file=sys.stderr)
        return 1, report
    print("gone again from every table's live files. The files from before leave R2")
    print("when snapshot expiration next runs; until then they are reachable by time travel.")
    return 0, report


def present(spark, namespace: str, tables: tuple[str, ...] = TABLES) -> tuple[str, ...]:
    """Those of `tables` this deployment has: `events`, and each of the rest it made."""
    return tuple(
        t for t in tables if t in REQUIRED or spark.catalog.tableExists(f"r2.{namespace}.{t}")
    )


def merged_into(spark, namespace: str, whose: Whose) -> Whose:
    """
    These people and every person merged into them, followed until nothing
    new turns up: each erased as far as whom they were merged into, and only
    by a merge that arrived by then. One since is the new person's own.
    """
    found = dict(whose)
    frontier = dict(whose)
    # Without overrides, nobody was merged into anyone.
    if not spark.catalog.tableExists(f"r2.{namespace}.person_overrides"):
        return found
    while frontier:
        people(spark, "frontier", frontier)
        # `_deleted` keeps rows a delete file hides: the route hides a
        # person's overrides at once, and the merges are still to be followed.
        rows = spark.sql(
            f"SELECT DISTINCT from_person_id, erased_request, erased_by, _deleted "
            f"FROM r2.{namespace}.person_overrides JOIN frontier ON person_id = erased_id "
            "WHERE __ingest_ts <= erased_by"
        ).collect()
        frontier = {}
        for person, request, by, _ in rows:
            # Reached twice, as far as the later reaches.
            known = frontier.get(person) or found.get(person)
            if known is None or known[1] < by:
                frontier[person] = (request, by)
        found.update(frontier)
    return found


def count(spark, namespace: str, table: str) -> tuple[int, int]:
    """The erased people's rows still in the table's live files: (visible, hidden by a delete file)."""
    # Selecting Iceberg's `_deleted` makes the scan keep rows a delete file
    # hides, marked, instead of dropping them.
    row = spark.sql(
        f"SELECT count_if(NOT _deleted) AS visible, count_if(_deleted) AS hidden "
        f"FROM r2.{namespace}.{table} WHERE {where(table)}"
    ).collect()[0]
    return row["visible"] or 0, row["hidden"] or 0


def delete_mode(spark, namespace: str, table: str) -> str:
    props = {r[0]: r[1] for r in spark.sql(f"SHOW TBLPROPERTIES r2.{namespace}.{table}").collect()}
    return props.get("write.delete.mode", "copy-on-write")


EPOCH = dt.date(1970, 1, 1)


def ntz(at: dt.datetime) -> str:
    return f"TIMESTAMP_NTZ '{at:%Y-%m-%d %H:%M:%S.%f}'"


def day_range(day: dt.date) -> str:
    """The rows of one partition: every table is laid out by `days(__ingest_ts)`."""
    start = dt.datetime.combine(day, dt.time())
    return f"(__ingest_ts >= {ntz(start)} AND __ingest_ts < {ntz(start + dt.timedelta(days=1))})"


def merged(ranges: list[tuple[dt.datetime, dt.datetime]]) -> list[tuple[dt.datetime, dt.datetime]]:
    """Overlapping ranges as one: fewer terms for the planner to test each file against."""
    out: list[list[dt.datetime]] = []
    for lo, hi in sorted(ranges):
        if out and lo <= out[-1][1]:
            out[-1][1] = max(out[-1][1], hi)
        else:
            out.append([lo, hi])
    return [(lo, hi) for lo, hi in out]


def rewrite_hidden(spark, namespace: str, table: str) -> dict:
    """
    Takes hidden rows out of the files, rewriting only the files that hold
    them, then retires every delete file that no longer hides anything.

    An equality delete — what the Worker writes — applies to every older file
    in its partition, so `rewrite_data_files` with a delete threshold would
    rewrite each such partition whole. Iceberg's `_deleted` column says which
    files actually hold hidden rows; they are selected by the arrival range
    their statistics give (`rewrite_data_files` takes no file list, and a file
    whose range overlaps is rewritten too, harmlessly). Then, at one pinned
    snapshot, a partition whose files hide no row keeps no delete file: each
    is removed, the ids in the Worker's with them.
    """
    t = f"r2.{namespace}.{table}"
    report = {
        "targeted_files": 0,
        "targeted_bytes": 0,
        "rewritten_files": 0,
        "rewritten_bytes": 0,
        "delete_files_retired": 0,
    }
    days = sorted(
        r[0]
        for r in spark.sql(
            f"SELECT DISTINCT partition.__ingest_ts_day FROM {t}.delete_files"
        ).collect()
    )
    if not days:
        return report
    scope = " OR ".join(day_range(d) for d in days)

    targets = spark.sql(
        f"""SELECT f.file_path AS path, f.partition.__ingest_ts_day AS day, f.file_size_in_bytes AS bytes,
                   f.readable_metrics.__ingest_ts.lower_bound AS lo, f.readable_metrics.__ingest_ts.upper_bound AS hi
            FROM {t}.files f JOIN (SELECT DISTINCT _file FROM {t} WHERE _deleted AND ({scope})) h
              ON f.file_path = h._file"""
    ).collect()
    report["targeted_files"] = len(targets)
    report["targeted_bytes"] = sum(r["bytes"] for r in targets)
    if targets:
        # A file without statistics is selected by its whole partition.
        ranges = merged(
            [
                (r["lo"], r["hi"])
                if r["lo"] and r["hi"]
                else (
                    dt.datetime.combine(r["day"], dt.time()),
                    dt.datetime.combine(r["day"] + dt.timedelta(days=1), dt.time()),
                )
                for r in targets
            ]
        )
        where = " OR ".join(
            f"(__ingest_ts >= {ntz(lo)} AND __ingest_ts <= {ntz(hi)})" for lo, hi in ranges
        )
        # The size bounds are opened wide so nothing else is selected for size:
        # compacting small files is the catalog's compaction's job.
        result = spark.sql(
            f"""CALL r2.system.rewrite_data_files(table => '{namespace}.{table}', where => "{where}",
                options => map('delete-file-threshold', '1', 'min-file-size-bytes', '0',
                               'max-file-size-bytes', '{2**40}'))"""
        ).collect()[0]
        report["rewritten_files"] = result["rewritten_data_files_count"]
        report["rewritten_bytes"] = result["rewritten_bytes_count"]
        # Iceberg 1.11's rewrite retires, in the same commit, the deletes it
        # leaves applying to nothing; the rest are retired below.
        report["delete_files_retired"] += result.asDict().get("removed_delete_files_count") or 0

    jvm = spark._jvm
    loaded = jvm.org.apache.iceberg.spark.Spark3Util.loadIcebergTable(spark._jsparkSession, t)
    loaded.refresh()
    snapshot = loaded.currentSnapshot()
    still = {
        r[0]
        for r in spark.sql(
            f"SELECT DISTINCT to_date(__ingest_ts) FROM {t} VERSION AS OF {snapshot.snapshotId()} "
            f"WHERE _deleted AND ({scope})"
        ).collect()
    }
    # Hidden rows left — deleted by something committed since the rewrite
    # began — keep that partition's deletes for the next run.
    clean = {(d - EPOCH).days for d in days if d not in still}
    retire = loaded.newRewrite().validateFromSnapshot(snapshot.snapshotId())
    integer = jvm.java.lang.Class.forName("java.lang.Integer")
    for manifest in snapshot.deleteManifests(loaded.io()):
        reader = jvm.org.apache.iceberg.ManifestFiles.readDeleteManifest(
            manifest, loaded.io(), loaded.specs()
        )
        try:
            files = reader.iterator()
            while files.hasNext():
                delete_file = files.next()
                if delete_file.partition().get(0, integer) in clean:
                    retire.deleteFile(delete_file.copy())
                    report["delete_files_retired"] += 1
        finally:
            reader.close()
    if report["delete_files_retired"]:
        retire.commit()
    return report


def queue_call(url: str, token: str, body: dict, timeout: int = 60) -> dict:
    request = urllib.request.Request(
        url,
        data=json.dumps(body).encode(),
        method="POST",
        headers={
            "authorization": f"Bearer {token}",
            "content-type": "application/json",
            # Cloudflare's edge refuses urllib's own user agent with a 403
            # before the Worker sees the request.
            "user-agent": "plovent-erase",
        },
    )
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return json.loads(response.read())


# `/done` looks for the people's recordings once more, a page of their ids at a
# time, before the queue forgets them: minutes, for a person of many ids.
DONE_TIMEOUT = 600

# Requests one `/done` call reports: each call's work is within one invocation
# of the Worker and its answer inside `DONE_TIMEOUT`, whatever the batch's size.
DONE_CHUNK = 500


def report_done(queue: str, token: str, requests: list[dict], report: dict) -> int:
    """
    Reports the batch's requests done, `DONE_CHUNK` a call, each with the
    batch's counts. Returns how many the queue recorded. A call that fails is
    raised: those reported before it stay done, and the rest are given back.
    """
    completed = 0
    for at in range(0, len(requests), DONE_CHUNK):
        done = queue_call(
            queue + "/done",
            token,
            {
                "ids": [request["id"] for request in requests[at : at + DONE_CHUNK]],
                "report": report,
            },
            timeout=DONE_TIMEOUT,
        )
        completed += done["completed"]
    return completed


def release(queue: str, token: str, batch: str) -> None:
    """
    Gives a failed run's claim back, so that the next run takes its requests at
    once rather than when the lease lapses. Tried once: should it fail, the
    lease lapses all the same.
    """
    try:
        given = queue_call(queue + "/release", token, {"batch": batch})
        print(f"queue: {given.get('released', 0)} erasures given back for the next run")
    except Exception as error:  # noqa: BLE001 — the lease lapses in six hours regardless
        print(
            f"queue: the claim was not given back, and lapses in six hours: {error}",
            file=sys.stderr,
        )


def claim(
    queue: str, token: str, projects: list[str] | None = None
) -> tuple[str, list[dict], Whose]:
    """
    Everything queued, or these projects' alone: the batch's name, the
    requests claimed, and their person ids, a page at a time, each with whose
    request it is and what that request reaches. Fewer ids than the claim
    counted is a fault, raised before anyone is erased, the claim given back:
    reported done, the queue would forget the rest.
    """
    claimed = queue_call(queue + "/claim", token, {"projects": projects} if projects else {})
    batch = claimed["batch"]
    requests = claimed["requests"]
    owed = sum(request["person_ids"] for request in requests)
    whose: Whose = {}
    handed = 0
    after = None
    try:
        reaches = {
            request["id"]: dt.datetime.fromtimestamp(request["arrived_by"] / 1000, dt.UTC).replace(
                tzinfo=None
            )
            for request in requests
        }
        while requests:
            page = queue_call(queue + "/ids", token, {"batch": batch, "after": after})
            if len(page["requests"]) != len(page["person_ids"]):
                raise RuntimeError("the queue did not say whose request each person id is")
            handed += len(page["person_ids"])
            for person, request in zip(page["person_ids"], page["requests"]):
                # Asked for twice: as far as the later reaches.
                known = whose.get(person)
                if known is None or known[1] < reaches[request]:
                    whose[person] = (request, reaches[request])
            after = page["next"]
            if after is None:
                break
        if handed != owed:
            raise RuntimeError(
                f"the queue handed over {handed} of the {owed} person ids it claimed"
            )
    except Exception:
        release(queue, token, batch)
        raise
    return batch, requests, whose


# A run of many people lists the first few by id, and counts the rest.
LISTED = 20


def erase(
    spark,
    ns: str,
    asked: list[str],
    dry_run: bool,
    whose: Whose | None = None,
    dirty: set[str] | None = None,
) -> tuple[int, dict]:
    """
    Erases these people and everyone merged into them: what arrived by what
    each one's erasure reaches (`whose`), or by now for one erased by hand.
    Returns an exit code and counts; the requests it left rows of are added
    to `dirty`, where given.
    """
    now = dt.datetime.now(dt.UTC).replace(tzinfo=None)
    merged = merged_into(
        spark, ns, {person: (whose or {}).get(person, ("", now)) for person in asked}
    )
    ids = sorted(merged)
    people(spark, ERASED, merged)
    print(f"people: {len(asked)} asked, {len(ids)} with those merged into them")
    for person in ids[:LISTED]:
        print(f"  {person}  key {person_key(person)}")
    if len(ids) > LISTED:
        print(f"  and {len(ids) - LISTED} more")

    # Those there are: a table never made is left out of the erasure and its report.
    tables = present(spark, ns)
    for table in TABLES:
        if table not in tables:
            print(f"{table:20} not here: never made, as a parked product's may not be")
    before = {table: count(spark, ns, table) if ids else (0, 0) for table in tables}
    modes = {table: delete_mode(spark, ns, table) for table in tables}
    for table in tables:
        visible, hidden = before[table]
        print(
            f"{table:20} {visible + hidden:>9} rows in its files, {hidden} of them already hidden   "
            f"delete mode: {modes[table]}"
        )
    report = {
        "people": len(ids),
        "rows": {t: sum(n) for t, n in before.items()},
        "already_hidden": {t: n[1] for t, n in before.items()},
        "targeted_files": 0,
        "targeted_bytes": 0,
        "rewritten_files": 0,
        "rewritten_bytes": 0,
        "delete_files_retired": 0,
    }
    if dry_run:
        print("dry run: nothing changed")
        return 0, report

    for table in tables:
        visible, _ = before[table]
        if visible > 0:
            spark.sql(f"DELETE FROM r2.{ns}.{table} WHERE {where(table)}")
            if modes[table] != "merge-on-read":
                # Copy-on-write already rewrote the files the rows were in.
                print(f"{table:20} deleted, copy-on-write: the files holding them were rewritten")
        done = rewrite_hidden(spark, ns, table)
        for key, value in done.items():
            report[key] += value
        if done["rewritten_files"]:
            print(
                f"{table:20} rewrote {done['rewritten_files']} files ({done['rewritten_bytes'] / 1e6:.1f} MB) "
                f"to reach the {done['targeted_files']} holding hidden rows ({done['targeted_bytes'] / 1e6:.1f} MB)"
            )
        if done["delete_files_retired"]:
            print(
                f"{table:20} retired {done['delete_files_retired']} delete files that hide nothing any more"
            )

    report["recordings_left"] = 0
    for table in HIDDEN_ONLY:
        if not spark.catalog.tableExists(f"r2.{ns}.{table}"):
            continue
        done = rewrite_hidden(spark, ns, table)
        for key, value in done.items():
            report[key] += value
        if done["rewritten_files"]:
            print(f"{table:20} rewrote {done['rewritten_files']} files holding hidden rows")
        # Rows the Worker has not hidden, because their blocks are not gone
        # yet: it looks again when this reports back.
        visible, _ = count(spark, ns, table) if ids else (0, 0)
        report["recordings_left"] += visible
        if visible:
            print(
                f"{table:20} {visible} rows of their recordings still visible: the Worker deletes "
                "their blocks and hides them when this reports back"
            )

    after = {table: left_by_request(spark, ns, table) if ids else {} for table in tables}
    left = {table: sum(by.values()) for table, by in after.items() if by}
    if left:
        print(f"STILL IN THE FILES: {left}", file=sys.stderr)
        if dirty is not None:
            dirty.update(request for by in after.values() for request in by)
        return 1, report
    if ids:
        print("gone from every table's live files. The files from before the rewrite leave R2")
        print("when snapshot expiration next runs; until then they are reachable by time travel.")
    return 0, report


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--account", required=True)
    parser.add_argument("--bucket", required=True)
    parser.add_argument(
        "--token-file", required=True, help="An R2 Data Catalog token with write access"
    )
    parser.add_argument("--namespace", default="plovent")
    who = parser.add_mutually_exclusive_group(required=True)
    who.add_argument("--person-id", action="append", dest="ids")
    who.add_argument("--queue", help="The Worker's /_plovent/erase, to drain its queue")
    who.add_argument(
        "--reapply",
        metavar="QUEUE",
        help="After a restore: the Worker's /_plovent/erase, whose tombstones of the erasures "
        "done lately are applied again to every table",
    )
    parser.add_argument("--queue-token-file", help="ERASURE_TOKEN, for --queue and --reapply")
    parser.add_argument(
        "--projects",
        help="With --queue, these projects' erasures alone, comma-separated: a run a token on "
        "some projects started (API.md §7.5). Every project's unless given",
    )
    parser.add_argument(
        "--dry-run", action="store_true", help="Say what would be erased; change nothing"
    )
    args = parser.parse_args()

    if args.reapply:
        if not args.queue_token_file:
            print("--reapply needs --queue-token-file", file=sys.stderr)
            return 2
        try:
            salt, tombstones = tombstones_of(
                args.reapply.rstrip("/"), Path(args.queue_token_file).read_text().strip()
            )
        except Exception as error:  # noqa: BLE001 — any failure to reach the queue ends the run
            print(f"could not read the queue's tombstones: {error}", file=sys.stderr)
            return 3
        if not tombstones or salt is None:
            print("the queue keeps no tombstone: no erasure done lately to re-apply")
            return 0
        # Written into SQL below: nothing but hashes of the shape the queue makes.
        hexes = re.compile(r"^[0-9a-f]{64}$")
        if not hexes.match(salt) or not all(hexes.match(t["hash"]) for t in tombstones):
            print("the queue handed over what is not a salt and its hashes", file=sys.stderr)
            return 2
        print(f"queue: {len(tombstones)} tombstones of erasures done lately")
        spark = session(
            args.account, args.bucket, Path(args.token_file).read_text().strip(), "plovent-reapply"
        )
        code, _ = reapply(spark, args.namespace, salt, tombstones, args.dry_run)
        return code

    claimed: list[dict] = []
    batch = ""
    queue = (args.queue or "").rstrip("/")
    queue_token = ""
    if args.queue:
        if not args.queue_token_file:
            print("--queue needs --queue-token-file", file=sys.stderr)
            return 2
        if args.dry_run:
            print(
                "a dry run cannot claim the queue: it would hold the requests for hours",
                file=sys.stderr,
            )
            return 2
        queue_token = Path(args.queue_token_file).read_text().strip()
        projects = [p for p in (args.projects or "").split(",") if p] or None
        try:
            batch, claimed, whose = claim(queue, queue_token, projects)
        except Exception as error:  # noqa: BLE001 — any failure to reach the queue ends the run
            print(f"could not claim the queue: {error}", file=sys.stderr)
            return 3
        asked = sorted(whose)
        scope = f" for {', '.join(projects)}" if projects else ""
        print(f"queue: {len(claimed)} erasures claimed{scope}, {len(asked)} person ids")
    else:
        asked = args.ids
        whose = {}

    # Whatever stops this run after its claim gives the claim back, for the next run.
    def give_back() -> None:
        if claimed:
            release(queue, queue_token, batch)

    # Validated before anything is asked: anything but a person id is a fault.
    for person in asked:
        try:
            uuid.UUID(person)
        except ValueError:
            print(f"not a person id: {person}", file=sys.stderr)
            give_back()
            return 2

    try:
        started = time.monotonic()
        token = Path(args.token_file).read_text().strip()
        spark = session(args.account, args.bucket, token, "plovent-erase")
        dirty: set[str] = set()
        code, report = erase(
            spark,
            args.namespace,
            [p.lower() for p in asked],
            args.dry_run,
            {person.lower(): reach for person, reach in whose.items()},
            dirty,
        )
        report["seconds"] = round(time.monotonic() - started)
        # The requests with nothing left are done, whatever another's has: one
        # with rows still in the files keeps its own for the next run, given
        # back, and the run fails. A run that failed and cannot say whose
        # gives them all back.
        clean = (
            [request for request in claimed if request["id"] not in dirty]
            if code == 0 or dirty
            else []
        )
        if clean:
            completed = report_done(queue, queue_token, clean, report)
            print(f"queue: {completed} erasures recorded as done")
        if len(clean) < len(claimed):
            give_back()
    except BaseException:
        give_back()
        raise
    return code


if __name__ == "__main__":
    sys.exit(main())
