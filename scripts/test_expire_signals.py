# /// script
# requires-python = ">=3.12"
# dependencies = ["pyspark==4.1.3"]
#
# [tool.uv]
# exclude-newer = "7 days"
# ///
"""
`expire_signals.py`, against local Iceberg tables in a temporary directory.

    uv run scripts/test_expire_signals.py

Needs a JVM (Java 17 or 21). On the daily job's Spark, against tables made
as production's are (`spark_testing.py`). Part of `pnpm verify`.

Logs that arrived on each side of the cutoff, in both their tables: those
before the day 14 days ago go, a partition at a time, with no file
rewritten; the rest stay. Metrics the same, by the day 30 days ago, and
neither signal's run touches the other's tables. A dry run changes nothing;
a deployment without the tables is passed over.

And logs stamped with their days at intake: each day's expired tiers go, a
day whose every tier has expired whole, with no file rewritten, and a day
partly expired by its tiers' rows; none kept past the cap, but spans'
attribute counts, which keep traces' days; a row with no stamp keeping
`--days`.
"""

from __future__ import annotations

import datetime as dt
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import expire_signals
from spark_testing import check, session
from spark_testing import create as create_table
from spark_testing import insert as insert_rows

NOW = dt.datetime(2026, 10, 2, 12, 0)  # noqa: DTZ001 - UTC without a zone, as the tables keep time

# Arrivals: the cutoff is 2026-09-18 00:00, the start of the day 14 days ago.
ARRIVALS = [
    ("old", "2026-09-10 08:00:00"),
    ("last-expired", "2026-09-17 23:59:59"),
    ("first-kept", "2026-09-18 00:00:00"),
    ("recent", "2026-10-02 11:00:00"),
]


def left(spark, table: str, column: str) -> set[str]:
    return {r[0] for r in spark.sql(f"SELECT {column} FROM r2.ns.{table}").collect()}


def left_in(spark, namespace: str, table: str, column: str) -> set[str]:
    return {r[0] for r in spark.sql(f"SELECT {column} FROM r2.{namespace}.{table}").collect()}


def added_files(spark, namespace: str, table: str) -> list[int]:
    """Each snapshot's added data files, oldest first: none for a delete of whole files."""
    rows = spark.sql(
        f"SELECT summary FROM r2.{namespace}.{table}.snapshots ORDER BY committed_at"
    ).collect()
    return [int(row["summary"].get("added-data-files", "0")) for row in rows]


def data_files_rewritten(spark, table: str) -> int:
    """Files a delete added: none, where it drops partitions whole."""
    rows = spark.sql(
        f"SELECT summary FROM r2.ns.{table}.snapshots ORDER BY committed_at DESC LIMIT 1"
    ).collect()
    return int(rows[0]["summary"].get("added-data-files", "0"))


def main() -> int:
    with tempfile.TemporaryDirectory(prefix="expire-signals-") as warehouse:
        spark = session(warehouse, "test-expire-signals")
        check(
            "nothing to do where there are no tables",
            expire_signals.expire(spark, "ns", NOW, 14),
            0,
        )

        create_table(spark, "ns", "logs")
        create_table(spark, "ns", "log_attributes")
        insert_rows(
            spark,
            "ns",
            "logs",
            [
                {
                    "__ingest_ts": at,
                    "uuid": uuid,
                    "timestamp": at,
                    "observed_timestamp": at,
                    "body": uuid,
                }
                for uuid, at in ARRIVALS
            ],
        )
        insert_rows(
            spark,
            "ns",
            "log_attributes",
            [
                {"__ingest_ts": at, "time_bucket": at, "attribute_key": uuid, "attribute_count": 1}
                for uuid, at in ARRIVALS
            ],
        )

        check(
            "the cutoff is the start of the day 14 days ago",
            expire_signals.cutoff(NOW, 14),
            dt.datetime(2026, 9, 18),  # noqa: DTZ001
        )
        check("a dry run", expire_signals.expire(spark, "ns", NOW, 14, dry_run=True), 0)
        check("changes nothing", len(left(spark, "logs", "uuid")), 4)

        check("a run", expire_signals.expire(spark, "ns", NOW, 14), 0)
        check(
            "keeps the records that arrived since",
            left(spark, "logs", "uuid"),
            {"first-kept", "recent"},
        )
        check(
            "and their attributes counted",
            left(spark, "log_attributes", "attribute_key"),
            {"first-kept", "recent"},
        )
        check("drops the days whole, rewriting no file", data_files_rewritten(spark, "logs"), 0)
        check("again, nothing more", expire_signals.expire(spark, "ns", NOW, 14), 0)
        check("and leaves the rest", left(spark, "logs", "uuid"), {"first-kept", "recent"})

        # Metrics: the cutoff is 2026-09-02 00:00, the start of the day 30 days ago.
        check(
            "metrics without their tables: nothing to do",
            expire_signals.expire(spark, "ns", NOW, 30, signal="metrics"),
            0,
        )
        create_table(spark, "ns", "metrics")
        create_table(spark, "ns", "metric_attributes")
        points = [
            ("old", "2026-08-25 08:00:00"),
            ("last-expired", "2026-09-01 23:59:59"),
            ("first-kept", "2026-09-02 00:00:00"),
            ("recent", "2026-10-02 11:00:00"),
        ]
        insert_rows(
            spark,
            "ns",
            "metrics",
            [
                {"__ingest_ts": at, "uuid": uuid, "timestamp": at, "observed_timestamp": at}
                for uuid, at in points
            ],
        )
        insert_rows(
            spark,
            "ns",
            "metric_attributes",
            [
                {
                    "__ingest_ts": at,
                    "time_bucket": at,
                    "last_seen": at,
                    "attribute_key": uuid,
                    "attribute_count": 1,
                }
                for uuid, at in points
            ],
        )
        check(
            "the metrics' cutoff is the start of the day 30 days ago",
            expire_signals.cutoff(NOW, 30),
            dt.datetime(2026, 9, 2),  # noqa: DTZ001
        )
        check("a metrics run", expire_signals.expire(spark, "ns", NOW, 30, signal="metrics"), 0)
        check(
            "keeps the points that arrived since",
            left(spark, "metrics", "uuid"),
            {"first-kept", "recent"},
        )
        check(
            "and their attributes counted",
            left(spark, "metric_attributes", "attribute_key"),
            {"first-kept", "recent"},
        )
        check(
            "and leaves the logs as they were",
            left(spark, "logs", "uuid"),
            {"first-kept", "recent"},
        )

        # Traces: spans alone, their attribute counts being logs'. Cutoff as logs'.
        check(
            "traces without their table: nothing to do",
            expire_signals.expire(spark, "ns", NOW, 14, signal="traces"),
            0,
        )
        create_table(spark, "ns", "spans")
        spans = [
            ("old", "2026-09-10 08:00:00"),
            ("last-expired", "2026-09-17 23:59:59"),
            ("first-kept", "2026-09-18 00:00:00"),
            ("recent", "2026-10-02 11:00:00"),
        ]
        insert_rows(
            spark,
            "ns",
            "spans",
            [
                {
                    "__ingest_ts": at,
                    "uuid": uuid,
                    "timestamp": at,
                    "end_time": at,
                    "observed_timestamp": at,
                }
                for uuid, at in spans
            ],
        )
        check("a traces run", expire_signals.expire(spark, "ns", NOW, 14, signal="traces"), 0)
        check(
            "keeps the spans that arrived since",
            left(spark, "spans", "uuid"),
            {"first-kept", "recent"},
        )
        check(
            "and leaves the logs' attribute counts to logs",
            left(spark, "log_attributes", "attribute_key"),
            {"first-kept", "recent"},
        )

        # Stamped logs: the 14-day cutoff is 2026-09-18, the 30-day 2026-09-02, the 60-day 2026-08-03.
        create_table(spark, "tiers", "logs")
        create_table(spark, "tiers", "log_attributes")
        # fmt: off
        stamped = [
            ("aug20-14", "2026-08-20 09:00:00", 14),
            ("aug20-90", "2026-08-20 10:00:00", 90),  # Capped at 30: gone with its day.
            ("sep10-14", "2026-09-10 09:00:00", 14),
            ("sep10-30", "2026-09-10 10:00:00", 30),
            ("sep10-none", "2026-09-10 11:00:00", None),  # `--days`: 14.
            ("sep25-14", "2026-09-25 09:00:00", 14),
        ]
        counted = [
            ("log-aug20", "2026-08-20 09:00:00", 14, "log"),
            ("span-aug20", "2026-08-20 09:00:00", 60, "span"),  # Traces' days: the cap does not reach.
            ("resource-aug10", "2026-08-10 09:00:00", 90, "resource"),
        ]
        # fmt: on
        insert_rows(
            spark,
            "tiers",
            "logs",
            [
                {
                    "__ingest_ts": at,
                    "uuid": uuid,
                    "timestamp": at,
                    "observed_timestamp": at,
                    "retention_days": days,
                }
                for uuid, at, days in stamped
            ],
        )
        insert_rows(
            spark,
            "tiers",
            "log_attributes",
            [
                {
                    "__ingest_ts": at,
                    "time_bucket": at,
                    "attribute_key": key,
                    "attribute_type": kind,
                    "attribute_count": 1,
                    "retention_days": days,
                }
                for key, at, days, kind in counted
            ],
        )
        check(
            "stamped: a dry run",
            expire_signals.expire(spark, "tiers", NOW, 14, dry_run=True, max_days=30),
            0,
        )
        check("changes nothing", len(left_in(spark, "tiers", "logs", "uuid")), 6)
        check(
            "stamped: a run under a cap of 30",
            expire_signals.expire(spark, "tiers", NOW, 14, max_days=30),
            0,
        )
        check(
            "keeps each day's tiers yet to expire, and nothing past the cap",
            left_in(spark, "tiers", "logs", "uuid"),
            {"sep10-30", "sep25-14"},
        )
        check(
            "drops a day whose every tier expired whole, rewriting no file",
            added_files(spark, "tiers", "logs")[-2],
            0,
        )
        check(
            "and takes a day's expired tiers out of it",
            added_files(spark, "tiers", "logs")[-1] > 0,
            True,
        )
        check(
            "keeps spans' attribute counts their own days, past logs' cap",
            left_in(spark, "tiers", "log_attributes", "attribute_key"),
            {"span-aug20"},
        )
        check(
            "again, nothing more",
            expire_signals.expire(spark, "tiers", NOW, 14, max_days=30),
            0,
        )
        check(
            "and leaves the rest",
            left_in(spark, "tiers", "logs", "uuid"),
            {"sep10-30", "sep25-14"},
        )
        spark.stop()
    return 0


if __name__ == "__main__":
    sys.exit(main())
