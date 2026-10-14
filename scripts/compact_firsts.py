# /// script
# requires-python = ">=3.12"
# dependencies = ["pyspark==4.1.3"]
#
# [tool.uv]
# exclude-newer = "7 days"
# ///
"""
Compacts the first-seen table: each pair's first events, each once.

    uv run scripts/compact_firsts.py --account <id> --bucket <bucket> \\
        --token-file infra/.catalog-token [--dry-run]

Needs a JVM (Java 17 or 21). The daily job runs it after the rollup's
compaction, in the container (`containers/daily/`).
`scripts/test_compact_firsts.py` runs it against a local table.

## Why

`person_event_first` only grows. An event that arrives late and happened
first is written beside the row it supersedes, and a send that lands twice
leaves a copy (`packages/rollup/src/firsts.ts`). Readers take each person's
earliest, so neither changes an answer. Both cost reading, and every
first-time question reads the table's narrow columns whole: on the test
deployment it held 278,901 rows for 80,805 pairs.

## What it keeps

For each project, person key and event name: every row at the pair's earliest
timestamp — all of them, since events sharing that millisecond are PostHog's
to check against the filters — each event once, the copy that arrived first.
That is everything a reader or a check uses. A reader takes the earliest per
person; the ledger's check asks whether the table holds anything as early as
an hour's events.

## What it must not lose

A row is superseded by one written any day later, so what to drop can be in
any partition. The whole table is read at one snapshot, and each settled day
of `__ingest_ts` holding something to drop is overwritten from it, validated
serializably against that snapshot: an erasure or a mend committing meanwhile
fails that day's write, which the next run tries again. Today's rows, still
arriving, are left alone. Afterwards every pair's earliest is checked to be
what it was, with as many events at it.
"""

from __future__ import annotations

import argparse
import datetime as dt
import sys
from pathlib import Path

TABLE = "person_event_first"
PAIR = ["project_id", "person_key", "event"]

# A day of `__ingest_ts` is left this long after it ends: Pipelines stamps a row
# with the moment it received it, and a batch received at 23:59 can take a roll
# or two to be committed.
SETTLE = dt.timedelta(hours=2)


def latest_snapshot(spark, table: str) -> int | None:
    rows = spark.sql(
        f"SELECT snapshot_id FROM {table}.snapshots ORDER BY committed_at DESC LIMIT 1"
    ).collect()
    return rows[0][0] if rows else None


def kept_rows(spark, source: str):
    """The rows to keep: at their pair's earliest, one copy of each event, the first to arrive."""
    pair = ", ".join(PAIR)
    columns = spark.sql(f"SELECT * FROM {source}").columns
    # Copies are told apart among the rows at the earliest only: a copy of an
    # event whose time was corrected differently on a retried batch is not at
    # it, and must not be the one kept.
    return spark.sql(
        f"""SELECT {", ".join(columns)} FROM (
              SELECT *, row_number() OVER (PARTITION BY {pair}, event_id ORDER BY __ingest_ts, ingested_at) AS copy
              FROM (SELECT *, min(timestamp) OVER (PARTITION BY {pair}) AS earliest FROM {source})
              WHERE timestamp = earliest
            ) WHERE copy = 1"""
    )


def days_to_compact(
    spark, source: str, kept, now: dt.datetime, today: bool = False
) -> list[tuple[dt.date, int, int]]:
    """Settled days holding something to drop — today too, when asked: (day, rows, rows kept)."""
    cutoff = (now - SETTLE).replace(hour=0, minute=0, second=0, microsecond=0)
    if today:
        cutoff = now.replace(hour=0, minute=0, second=0, microsecond=0) + dt.timedelta(days=1)
    settled = f"__ingest_ts < TIMESTAMP_NTZ '{cutoff:%Y-%m-%d %H:%M:%S}'"
    rows = {
        r["d"]: r["n"]
        for r in spark.sql(
            f"SELECT to_date(__ingest_ts) AS d, count(*) AS n FROM {source} WHERE {settled} GROUP BY 1"
        ).collect()
    }
    kept_by_day = {
        r["d"]: r["n"]
        for r in kept.where(settled)
        .selectExpr("to_date(__ingest_ts) AS d")
        .groupBy("d")
        .count()
        .withColumnRenamed("count", "n")
        .collect()
    }
    return sorted(
        (d, n, kept_by_day.get(d, 0)) for d, n in rows.items() if kept_by_day.get(d, 0) < n
    )


def within(day: dt.date) -> str:
    start, end = f"{day:%Y-%m-%d} 00:00:00", f"{day + dt.timedelta(days=1):%Y-%m-%d} 00:00:00"
    return f"__ingest_ts >= TIMESTAMP_NTZ '{start}' AND __ingest_ts < TIMESTAMP_NTZ '{end}'"


def compact_day(spark, table: str, snapshot: int, kept, day: dt.date) -> dict:
    """Overwrites one day's partition with its kept rows. Returns what it did, in counts."""
    from pyspark.sql import functions as F

    rows = kept.where(within(day))
    expected = rows.count()
    # Sorted by when the events happened, so a file's `timestamp` bounds are
    # tight: what a first-time question's rows are found by.
    files = max(1, min(24, expected // 200_000))
    (
        rows.repartitionByRange(files, "timestamp")
        .sortWithinPartitions("timestamp", "person_key")
        .writeTo(table)
        .option("distribution-mode", "none")
        .option("validate-from-snapshot-id", str(snapshot))
        .option("isolation-level", "serializable")
        .overwrite(F.expr(within(day)))
    )
    after = spark.sql(f"SELECT count(*) AS n FROM {table} WHERE {within(day)}").collect()[0]["n"]
    if after != expected:
        raise RuntimeError(f"{day}: wrote {expected} rows and the day holds {after}")
    return {"day": f"{day}", "rows_after": after}


def lost_firsts(spark, source: str, table: str) -> int:
    """
    Pairs whose earliest is later than in `source`, or has fewer events at it:
    none, or rows were lost. A pair gone altogether was erased, and one with
    an earlier event now gained it; neither is a loss.
    """
    pair = ", ".join(PAIR)
    on = " AND ".join(f"s.{c} = f.{c}" for c in PAIR)

    def firsts(t: str) -> str:
        return f"""SELECT s.project_id, s.person_key, s.event, f.earliest, count(DISTINCT s.event_id) AS ids
            FROM {t} s
            JOIN (SELECT {pair}, min(timestamp) AS earliest FROM {t} GROUP BY {pair}) f
              ON {on} AND s.timestamp = f.earliest
            GROUP BY s.project_id, s.person_key, s.event, f.earliest"""

    return spark.sql(
        f"""SELECT count(*) AS n
            FROM ({firsts(source)}) was
            LEFT JOIN ({firsts(table)}) now USING ({pair})
            WHERE now.earliest > was.earliest OR (now.earliest = was.earliest AND now.ids < was.ids)"""
    ).collect()[0]["n"]


def compact(spark, table: str, now: dt.datetime, dry_run: bool = False, today: bool = False) -> int:
    """Compacts every settled day it can. Returns an exit code."""
    snapshot = latest_snapshot(spark, table)
    if snapshot is None:
        print("firsts: the table has never been written")
        return 0
    source = f"{table} VERSION AS OF {snapshot}"
    kept = kept_rows(spark, source).persist()
    days = days_to_compact(spark, source, kept, now, today)
    if not days:
        print("firsts: nothing to compact")
        return 0
    for day, rows, keep in days:
        print(f"firsts: {day} has {rows} rows, {keep} to keep")
    if dry_run:
        print("dry run: nothing changed")
        return 0

    failed = 0
    for day, rows, _ in days:
        try:
            done = compact_day(spark, table, snapshot, kept, day)
            print(f"firsts: {done['day']} compacted, {rows} rows to {done['rows_after']}")
        except Exception as error:  # noqa: BLE001 — one day failing is not every day failing
            failed += 1
            print(f"firsts: {day} not compacted, left for the next run: {error}", file=sys.stderr)
    lost = lost_firsts(spark, source, table)
    if lost:
        print(f"FIRSTS LOST: {lost} pairs' earliest events are not what they were", file=sys.stderr)
        return 1
    return 1 if failed else 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--account", required=True)
    parser.add_argument("--bucket", required=True)
    parser.add_argument(
        "--token-file", required=True, help="An R2 Data Catalog token with write access"
    )
    parser.add_argument("--namespace", default="plovent")
    parser.add_argument(
        "--dry-run", action="store_true", help="Say what would be compacted; change nothing"
    )
    parser.add_argument(
        "--today",
        action="store_true",
        help="Today's partition too, after a backfill rather than a day later: a row written "
        "to it meanwhile fails its overwrite, which is safe, and it is tried again tomorrow",
    )
    args = parser.parse_args()

    from r2_spark import session

    token = Path(args.token_file).read_text().strip()
    spark = session(args.account, args.bucket, token, "plovent-compact-firsts")
    table = f"r2.{args.namespace}.{TABLE}"
    if not spark.catalog.tableExists(table):
        print("firsts: no first-seen table here")
        return 0
    now = dt.datetime.now(dt.UTC).replace(tzinfo=None)
    return compact(spark, table, now, args.dry_run, args.today)


if __name__ == "__main__":
    sys.exit(main())
