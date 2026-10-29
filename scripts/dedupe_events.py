# /// script
# requires-python = ">=3.12"
# dependencies = ["pyspark==4.1.3"]
#
# [tool.uv]
# exclude-newer = "7 days"
# ///
"""
Drops events stored twice: each event once, the copy that arrived first.

    uv run scripts/dedupe_events.py --account <id> --bucket <bucket> \\
        --token-file infra/.catalog-token [--lookback-days 7] [--threshold 0.001] [--dry-run]

Needs a JVM (Java 17 or 21). The daily job runs it after erasures, before the
rollup's compaction, in the container (`containers/daily/`).
`scripts/test_dedupe_events.py` runs it against a local table.

## Why

Ingest drops a copy it recognises before it is stored. What it can't see is
still stored twice: Pipelines writing a batch into the table again (its sink
promises at least once), an import or a backfill run over a range already
there, a copy that reached ingest after its check forgot the first. A
question that counts events counts each copy (`dedupe` is off by default:
reading `event_id` costs the counts table and the rollup their shortcuts), so
the copies are dropped where they are stored.

## What it counts, and what it keeps

Over the settled days of a lookback (`--lookback-days`, 7 unless set), each
event — a project's `event_id` — is kept once: the copy that arrived first,
by `__ingest_ts`, then `ingested_at`, then `timestamp`; copies alike in all
three are one kept and the rest dropped. The table is partitioned by the day
of `__ingest_ts`, so a copy that arrived after midnight sits in the next
day's partition, and is counted, and dropped, there. A copy whose first is
older than the lookback is not seen.

Each day reports its rows and its copies. A day is rewritten only where its
copies are more than `--threshold` of its rows (0.001, a tenth of a percent,
unless set): rewriting a day of events, the largest table, costs a day's
worth of files, and a few copies cost a question less. Two events of
different projects that share an id are both kept.

## What it changes, and what it must not

Only settled days: Pipelines writes a row under the moment it received it,
so a past day gains nothing once it is over, and today is left until it is.
The lookback is read at one snapshot, and each day is overwritten from it,
validated serializably against that snapshot: an erasure, a compaction's
commit or a sink's write landing meanwhile fails that day's write, which the
next run tries again. A day over the threshold left unrewritten fails the
run, which the deployment's health check reports (`GET /v0/health`) until a
run succeeds.

## What it doesn't fix

What ingest made from a copy before it was stored: the rollup, the 15-minute
counts, the first-seen table (which drops its own copies,
`compact_firsts.py`), destinations' deliveries, guardrails' tallies and the
meter. Those were counted when the copy arrived; this fixes the events.
"""

from __future__ import annotations

import argparse
import datetime as dt
import os
import sys
from pathlib import Path

TABLE = "events"
KEY = ["project_id", "event_id"]
# The order copies are kept in: the first to arrive.
ARRIVAL = ["__ingest_ts", "ingested_at", "timestamp"]

# A day of `__ingest_ts` is left this long after it ends: Pipelines stamps a row
# with the moment it received it, and a batch received at 23:59 can take a roll
# or two to be committed.
SETTLE = dt.timedelta(hours=2)
LOOKBACK_DAYS = 7
THRESHOLD = 0.001


def latest_snapshot(spark, table: str) -> int | None:
    rows = spark.sql(
        f"SELECT snapshot_id FROM {table}.snapshots ORDER BY committed_at DESC LIMIT 1"
    ).collect()
    return rows[0][0] if rows else None


def window(now: dt.datetime, lookback_days: int) -> tuple[dt.datetime, dt.datetime]:
    """The settled days a run looks over: [from, to), whole days of `__ingest_ts`."""
    to = (now - SETTLE).replace(hour=0, minute=0, second=0, microsecond=0)
    return to - dt.timedelta(days=lookback_days), to


def between(start: dt.datetime, end: dt.datetime) -> str:
    return (
        f"__ingest_ts >= TIMESTAMP_NTZ '{start:%Y-%m-%d %H:%M:%S}' "
        f"AND __ingest_ts < TIMESTAMP_NTZ '{end:%Y-%m-%d %H:%M:%S}'"
    )


def within(day: dt.date) -> str:
    start = dt.datetime.combine(day, dt.time())
    return between(start, start + dt.timedelta(days=1))


def repeated(spark, source: str, start: dt.datetime, end: dt.datetime):
    """
    Each event stored more than once in the window, with its first copy's
    arrival (`first`, a struct of `ARRIVAL`). Read from the narrow columns
    alone, so finding copies costs no more than counting rows.
    """
    key = ", ".join(KEY)
    arrival = ", ".join(ARRIVAL)
    return spark.sql(
        f"""SELECT {key}, count(*) AS copies, min(struct({arrival})) AS first
            FROM (SELECT {key}, {arrival} FROM {source} WHERE {between(start, end)})
            GROUP BY {key} HAVING count(*) > 1"""
    )


def copies_by_day(
    spark, source: str, repeats, start: dt.datetime, end: dt.datetime
) -> list[tuple[dt.date, int, int]]:
    """Every settled day of the window: (day, rows, copies to drop)."""
    rows = {
        r["d"]: r["n"]
        for r in spark.sql(
            f"SELECT to_date(__ingest_ts) AS d, count(*) AS n FROM {source} "
            f"WHERE {between(start, end)} GROUP BY 1"
        ).collect()
    }
    repeats.createOrReplaceTempView("repeated_events")
    key = ", ".join(KEY)
    on = " AND ".join(f"s.{c} = r.{c}" for c in KEY)
    order = ", ".join(f"s.{c}" for c in ARRIVAL)
    # Each copy of a repeated event, numbered from the first to arrive: all but
    # the first are dropped, wherever they sit.
    dropped = {
        r["d"]: r["n"]
        for r in spark.sql(
            f"""SELECT to_date(__ingest_ts) AS d, count(*) AS n FROM (
                  SELECT s.__ingest_ts,
                         row_number() OVER (PARTITION BY {", ".join(f"s.{c}" for c in KEY)} ORDER BY {order}) AS copy
                  FROM (SELECT {key}, {", ".join(ARRIVAL)} FROM {source} WHERE {between(start, end)}) s
                  JOIN repeated_events r ON {on}
                ) WHERE copy > 1 GROUP BY 1"""
        ).collect()
    }
    return sorted((d, n, dropped.get(d, 0)) for d, n in rows.items())


def kept_rows(spark, source: str, repeats, day: dt.date):
    """One day's rows to keep: every event not repeated, and a repeated one only where its first copy is."""
    from pyspark.sql import Window
    from pyspark.sql import functions as F

    rows = spark.sql(f"SELECT * FROM {source} WHERE {within(day)}")
    columns = rows.columns
    small = F.broadcast(repeats.select(*KEY, "first"))
    alone = rows.join(small, KEY, "left_anti")
    first_here = small.where(F.to_date(F.col("first.__ingest_ts")) == F.lit(day))
    order = Window.partitionBy(*KEY).orderBy(*ARRIVAL)
    firsts = (
        rows.join(first_here, KEY)
        .withColumn("copy", F.row_number().over(order))
        .where("copy = 1")
        .select(*columns)
    )
    return alone.unionByName(firsts)


def dedupe_day(spark, table: str, snapshot: int, repeats, day: dt.date, expected: int) -> dict:
    """Overwrites one day's partition with its rows, each event once. Returns what it did."""
    from pyspark.sql import functions as F

    source = f"{table} VERSION AS OF {snapshot}"
    rows = kept_rows(spark, source, repeats, day)
    # Ordered by arrival, as Pipelines wrote them: a question finds its rows by
    # `__ingest_ts` first. A file per ~200,000 rows keeps each one large.
    files = max(1, min(24, expected // 200_000))
    (
        rows.repartitionByRange(files, "__ingest_ts")
        .sortWithinPartitions("__ingest_ts", "project_id")
        .writeTo(table)
        .option("distribution-mode", "none")
        .option("validate-from-snapshot-id", str(snapshot))
        .option("isolation-level", "serializable")
        .overwrite(F.expr(within(day)))
    )
    after = spark.sql(
        f"""SELECT count(*) AS n, count(DISTINCT {", ".join(KEY)}) AS ids
            FROM {table} WHERE {within(day)}"""
    ).collect()[0]
    if after["n"] != expected:
        raise RuntimeError(f"{day}: meant to keep {expected} rows and the day holds {after['n']}")
    return {"day": f"{day}", "rows_after": after["n"], "events": after["ids"]}


def dedupe(
    spark,
    table: str,
    now: dt.datetime,
    lookback_days: int = LOOKBACK_DAYS,
    threshold: float = THRESHOLD,
    dry_run: bool = False,
) -> int:
    """Counts each settled day's copies, and drops them where there are enough. Returns an exit code."""
    snapshot = latest_snapshot(spark, table)
    if snapshot is None:
        print("events: the table has never been written")
        return 0
    source = f"{table} VERSION AS OF {snapshot}"
    start, end = window(now, lookback_days)
    repeats = repeated(spark, source, start, end).persist()
    days = copies_by_day(spark, source, repeats, start, end)
    over = []
    for day, rows, copies in days:
        if copies == 0:
            print(f"events: {day} has {rows} rows, no copies")
            continue
        share = copies / rows
        rewrite = share > threshold
        print(
            f"events: {day} has {rows} rows, {copies} copies ({share:.4%})"
            + ("" if rewrite else f", under {threshold:.4%}: left")
        )
        if rewrite:
            over.append((day, rows, copies))
    if not over:
        return 0
    if dry_run:
        print("dry run: nothing changed")
        return 0

    failed = 0
    for day, rows, copies in over:
        try:
            done = dedupe_day(spark, table, snapshot, repeats, day, rows - copies)
            print(f"events: {done['day']} rewritten, {rows} rows to {done['rows_after']}")
        except Exception as error:  # noqa: BLE001 — one day failing is not every day failing
            failed += 1
            print(
                f"events: {day} not rewritten, {copies} copies left for the next run: {error}",
                file=sys.stderr,
            )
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
        "--lookback-days",
        type=int,
        default=int(os.environ.get("DEDUPE_LOOKBACK_DAYS") or LOOKBACK_DAYS),
        help=f"Settled days to look over, and how far back a copy's first is looked for: {LOOKBACK_DAYS} unless set",
    )
    parser.add_argument(
        "--threshold",
        type=float,
        default=float(os.environ.get("DEDUPE_THRESHOLD") or THRESHOLD),
        help=f"A day is rewritten where its copies are more than this share of its rows: {THRESHOLD} unless set",
    )
    parser.add_argument(
        "--dry-run", action="store_true", help="Say what would be dropped; change nothing"
    )
    args = parser.parse_args()

    from r2_spark import session

    token = Path(args.token_file).read_text().strip()
    spark = session(args.account, args.bucket, token, "plovent-dedupe-events")
    table = f"r2.{args.namespace}.{TABLE}"
    if not spark.catalog.tableExists(table):
        print("events: no events table here")
        return 0
    now = dt.datetime.now(dt.UTC).replace(tzinfo=None)
    return dedupe(spark, table, now, args.lookback_days, args.threshold, args.dry_run)


if __name__ == "__main__":
    sys.exit(main())
