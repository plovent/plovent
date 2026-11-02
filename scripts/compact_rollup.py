# /// script
# requires-python = ">=3.12"
# dependencies = ["pyspark==4.1.3"]
#
# [tool.uv]
# exclude-newer = "7 days"
# ///
"""
Compacts the rollup: one row per person, day, event and hour of arrival.

    uv run scripts/compact_rollup.py --account <id> --bucket <bucket> \\
        --token-file infra/.catalog-token [--dry-run]

Needs a JVM (Java 17 or 21). The daily job runs it after erasures, in the
container (`containers/daily/`).

## Why

The rollup is built at ingest, one row per request, person, day and event —
exact, fresh, and for browser traffic no smaller than the events it replaces:
posthog-js sends a person's events a few at a time, so a request has almost
nothing to group. Measured (`bench/ROLLUP-INGEST.md`): 1.09 events a row, and a
funnel read from it costs 0.8x what raw events cost. Regrouped once a day by
arrival hour, the same traffic reads 2.9x less for a funnel or retention grid
and 23.5x less for a trend.

## What it changes, and what it must not

Each settled day of `__ingest_ts` — the partition — is rewritten in one atomic
overwrite of that partition: its rows regrouped by project, day, person, event
and the hour its events arrived in — a row of one event dated past that hour
kept apart, as ingest keeps it — `events` summed, `first_ts` the least,
`last_ts` the greatest, `slice` that hour, `__ingest_ts` the earliest, and
`sample_interval`, how many people its person stands for, the least: its
rows' `events` are weighted already, each event as many as it stands for. So every
arrival hour keeps exactly its events and its people: reconciliation, which
compares the rollup with the events table hour by hour of arrival, finds what
it found before, and a reader — whose arrival bounds fall on hours — reads the
same rows' worth. Only settled days are touched: Pipelines writes a row under
the moment it received it, so a past day gains nothing once it is over.

An erasure that commits between the read and the write would be undone by it,
its rows written back from the snapshot read. So the read is pinned to one
snapshot and the write validated from it, serializably: if anything was added
to or deleted from the day since, the overwrite fails and the day is compacted
the next time instead.
"""

from __future__ import annotations

import argparse
import datetime as dt
import sys
from pathlib import Path

from r2_spark import session

TABLE = "person_event_daily"
COLUMNS = [
    "__ingest_ts",
    "project_id",
    "day",
    "person_key",
    "event",
    "events",
    "first_ts",
    "last_ts",
    "slice",
    "sample_interval",
]
HOUR = "CAST(date_trunc('HOUR', slice) AS TIMESTAMP_NTZ)"
# A row of one event dated past the hour it arrived in stays apart, by its own
# time (`ROLLUP_SCHEMA`); every other row of the hour groups by the hour. Never
# null, so `count(DISTINCT ...)` below counts every group.
GROUP = (
    f"project_id, day, person_key, event, {HOUR}, "
    f"CASE WHEN first_ts >= {HOUR} + INTERVAL 1 HOUR THEN first_ts ELSE {HOUR} END"
)

# A day of `__ingest_ts` is left this long after it ends: Pipelines stamps a row
# with the moment it received it, and a batch received at 23:59 can take a roll
# or two to be committed.
SETTLE = dt.timedelta(hours=2)


def days_to_compact(spark, table: str, now: dt.datetime) -> list[tuple[dt.date, int, int]]:
    """Settled days whose rows would shrink: (day, rows, groups)."""
    cutoff = (now - SETTLE).replace(hour=0, minute=0, second=0, microsecond=0)
    rows = spark.sql(
        f"""SELECT to_date(__ingest_ts) AS d, count(*) AS n, count(DISTINCT {GROUP}) AS g
            FROM {table} WHERE __ingest_ts < TIMESTAMP_NTZ '{cutoff:%Y-%m-%d %H:%M:%S}'
            GROUP BY 1 ORDER BY 1"""
    ).collect()
    return [(r["d"], r["n"], r["g"]) for r in rows if r["n"] > r["g"]]


def compact_day(spark, table: str, day: dt.date) -> dict:
    """Rewrites one day's partition, regrouped. Returns what it did, in counts."""
    snapshot = spark.sql(
        f"SELECT snapshot_id FROM {table}.snapshots ORDER BY committed_at DESC LIMIT 1"
    ).collect()[0][0]
    start, end = f"{day:%Y-%m-%d} 00:00:00", f"{day + dt.timedelta(days=1):%Y-%m-%d} 00:00:00"
    within = f"__ingest_ts >= TIMESTAMP_NTZ '{start}' AND __ingest_ts < TIMESTAMP_NTZ '{end}'"
    source = f"{table} VERSION AS OF {snapshot}"

    before = spark.sql(
        f"SELECT count(*) AS n, sum(events) AS e FROM {source} WHERE {within}"
    ).collect()[0]
    grouped = spark.sql(
        f"""SELECT min(__ingest_ts) AS __ingest_ts, project_id, day, person_key, event,
                   CAST(sum(events) AS BIGINT) AS events, min(first_ts) AS first_ts,
                   max(last_ts) AS last_ts, CAST(date_trunc('HOUR', slice) AS TIMESTAMP_NTZ) AS slice,
                   min(sample_interval) AS sample_interval
            FROM {source} WHERE {within}
            GROUP BY {GROUP}"""
    ).select(*COLUMNS)
    # Files split by arrival hour, each sorted by arrival then person — the
    # order query-lab measured every column of the rollup compressing smallest.
    # Split, because a window reads the arrivals an hour either side of it:
    # written as one file, a day is opened whole for that one hour, and a
    # one-day window reads nearly two days — measured on the test deployment,
    # where compacting a day into one file made a funnel read more, not less.
    # A file per ~200,000 rows keeps each one large and the hours findable.
    files = max(1, min(24, before["n"] // 200_000))
    (
        grouped.repartitionByRange(files, "slice")
        .sortWithinPartitions("day", "slice", "person_key", "event")
        .writeTo(table)
        .option("distribution-mode", "none")
        .option("validate-from-snapshot-id", str(snapshot))
        .option("isolation-level", "serializable")
        .overwritePartitions()
    )
    after = spark.sql(
        f"SELECT count(*) AS n, sum(events) AS e FROM {table} WHERE {within}"
    ).collect()[0]
    if after["e"] != before["e"]:
        raise RuntimeError(
            f"{day}: {before['e']} events before and {after['e']} after — the table is not what was read"
        )
    return {
        "day": f"{day}",
        "rows_before": before["n"],
        "rows_after": after["n"],
        "events": after["e"],
    }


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
    args = parser.parse_args()

    token = Path(args.token_file).read_text().strip()
    spark = session(args.account, args.bucket, token, "plovent-compact-rollup")
    table = f"r2.{args.namespace}.{TABLE}"
    # Without the rollup's stream (`ROLLUP`), no table: nothing to compact, and no failure.
    if not spark.catalog.tableExists(table):
        print("rollup: no rollup table here")
        return 0
    now = dt.datetime.now(dt.UTC).replace(tzinfo=None)

    days = days_to_compact(spark, table, now)
    if not days:
        print("rollup: nothing to compact")
        return 0
    for day, rows, groups in days:
        print(f"rollup: {day} has {rows} rows, {groups} once regrouped")
    if args.dry_run:
        print("dry run: nothing changed")
        return 0

    failed = 0
    for day, _, _ in days:
        try:
            done = compact_day(spark, table, day)
            print(
                f"rollup: {done['day']} compacted, {done['rows_before']} rows to {done['rows_after']}, {done['events']} events kept"
            )
        except Exception as error:  # noqa: BLE001 — one day failing is not every day failing
            failed += 1
            print(f"rollup: {day} not compacted, left for the next run: {error}", file=sys.stderr)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
